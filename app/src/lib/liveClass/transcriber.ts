/**
 * The teacher's live transcript: their own microphone, cut into short chunks,
 * sent to the room, which runs Workers AI Whisper and keeps the text.
 *
 * Only ever started on the host's browser. Students are never transcribed.
 *
 * Audio is sent as 16 kHz mono 16-bit WAV — the one format every Whisper
 * deployment accepts without guessing a container. The browser's own sample
 * rate is used for capture (Firefox refuses to mix rates in one graph) and
 * downsampled here. Silent chunks are not sent at all: a teacher listening to a
 * student for a minute costs nothing.
 */

const TARGET_RATE = 16_000
const CHUNK_SECONDS = 12
const SILENCE_RMS = 0.012

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (ch) this.port.postMessage(ch.slice(0))
    return true
  }
}
registerProcessor('live-tap', Tap)
`

export class Transcriber {
  private ctx: AudioContext | null = null
  private node: AudioWorkletNode | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private buffers: Float32Array[] = []
  private length = 0
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly send: (wav: Blob) => Promise<void>

  constructor(send: (wav: Blob) => Promise<void>) {
    this.send = send
  }

  async start(track: MediaStreamTrack) {
    this.stop()
    const ctx = new AudioContext()
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }))
    try {
      await ctx.audioWorklet.addModule(url)
    } finally {
      URL.revokeObjectURL(url)
    }

    const source = ctx.createMediaStreamSource(new MediaStream([track]))
    const node = new AudioWorkletNode(ctx, 'live-tap')
    node.port.onmessage = (e: MessageEvent<Float32Array>) => {
      this.buffers.push(e.data)
      this.length += e.data.length
    }
    source.connect(node)

    this.ctx = ctx
    this.source = source
    this.node = node
    this.timer = setInterval(() => void this.flush(), CHUNK_SECONDS * 1000)
  }

  private async flush() {
    if (!this.ctx || this.length === 0) return
    const samples = new Float32Array(this.length)
    let offset = 0
    for (const b of this.buffers) {
      samples.set(b, offset)
      offset += b.length
    }
    this.buffers = []
    this.length = 0

    if (rms(samples) < SILENCE_RMS) return

    const wav = encodeWav(downsample(samples, this.ctx.sampleRate, TARGET_RATE), TARGET_RATE)
    try {
      await this.send(wav)
    } catch {
      // A missed chunk is a gap in the transcript, not a reason to stop.
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    void this.flush()
    try {
      this.source?.disconnect()
      this.node?.disconnect()
      void this.ctx?.close()
    } catch {
      // Already closed.
    }
    this.ctx = null
    this.node = null
    this.source = null
  }
}

function rms(samples: Float32Array): number {
  let sum = 0
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i]
  return Math.sqrt(sum / Math.max(1, samples.length))
}

function downsample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return samples
  const ratio = from / to
  const out = new Float32Array(Math.floor(samples.length / ratio))
  for (let i = 0; i < out.length; i++) {
    // Average the source samples this output sample covers — a cheap low-pass
    // that keeps speech intelligible without aliasing hiss.
    const start = Math.floor(i * ratio)
    const end = Math.min(samples.length, Math.floor((i + 1) * ratio))
    let sum = 0
    for (let j = start; j < end; j++) sum += samples[j]
    out[i] = sum / Math.max(1, end - start)
  }
  return out
}

function encodeWav(samples: Float32Array, rate: number): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2)
  const view = new DataView(buffer)
  const write = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
  }

  write(0, 'RIFF')
  view.setUint32(4, 36 + samples.length * 2, true)
  write(8, 'WAVE')
  write(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  write(36, 'data')
  view.setUint32(40, samples.length * 2, true)

  let offset = 44
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
  }

  return new Blob([buffer], { type: 'audio/wav' })
}
