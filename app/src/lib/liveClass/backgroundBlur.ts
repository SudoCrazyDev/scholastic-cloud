import { ImageSegmenter, type MPMask } from '@mediapipe/tasks-vision'
import wasmLoaderPath from '@mediapipe/tasks-vision/vision_wasm_internal.js?url'
import wasmBinaryPath from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url'
import modelAssetPath from './selfie_segmenter.tflite?url'

/*
 * Background blur for a camera track.
 *
 * MediaPipe's selfie segmenter finds the person in each frame; the person is
 * drawn sharp over a blurred copy of the same frame, and the canvas is
 * captured as a new video track. That track is what gets published, so the
 * blur is applied before anything leaves the device and every viewer sees it.
 *
 * Everything is self-hosted (the Wasm runtime ships from the npm package, the
 * model sits next to this file) because school networks block CDNs often
 * enough to matter. This module is only ever loaded with a dynamic import(),
 * so the ~15 MB runtime is fetched the first time somebody turns blur on.
 */

const FPS = 15
const BLUR_PX = 14

let segmenterPromise: Promise<ImageSegmenter> | null = null

function loadSegmenter(): Promise<ImageSegmenter> {
  segmenterPromise ??= (async () => {
    const fileset = { wasmLoaderPath, wasmBinaryPath }
    const make = (delegate: 'GPU' | 'CPU') =>
      ImageSegmenter.createFromOptions(fileset, {
        baseOptions: { modelAssetPath, delegate },
        runningMode: 'VIDEO',
        outputConfidenceMasks: true,
        outputCategoryMask: false,
      })
    try {
      return await make('GPU')
    } catch {
      return make('CPU')
    }
  })().catch(e => {
    segmenterPromise = null
    throw e
  })
  return segmenterPromise
}

/**
 * Whether the canvas `filter` property actually blurs. Safari exposed the
 * property for years before honouring it, so presence proves nothing; draw a
 * hard edge through it and see whether the edge softened.
 */
let filterWorks: boolean | null = null
function canvasFilterWorks(): boolean {
  if (filterWorks !== null) return filterWorks
  try {
    const c = document.createElement('canvas')
    c.width = 9
    c.height = 1
    const ctx = c.getContext('2d', { willReadFrequently: true })!
    const src = document.createElement('canvas')
    src.width = 9
    src.height = 1
    const sctx = src.getContext('2d')!
    sctx.fillStyle = '#fff'
    sctx.fillRect(0, 0, 9, 1)
    sctx.fillStyle = '#000'
    sctx.fillRect(0, 0, 4, 1)
    ctx.filter = 'blur(2px)'
    ctx.drawImage(src, 0, 0)
    const [r] = ctx.getImageData(3, 0, 1, 1).data
    filterWorks = r > 10
  } catch {
    filterWorks = false
  }
  return filterWorks
}

/**
 * Timers in a hidden tab are throttled to once a second (and far less after
 * a few minutes). A teacher who switches tabs mid-class would freeze their own
 * camera for everyone, so the frame clock runs in a worker, which is not.
 */
function frameClock(fps: number, tick: () => void): () => void {
  try {
    const src = `let t;onmessage=e=>{clearInterval(t);if(e.data>0)t=setInterval(()=>postMessage(0),e.data)}`
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }))
    const worker = new Worker(url)
    URL.revokeObjectURL(url)
    worker.onmessage = tick
    worker.postMessage(Math.round(1000 / fps))
    return () => worker.terminate()
  } catch {
    const id = window.setInterval(tick, Math.round(1000 / fps))
    return () => window.clearInterval(id)
  }
}

export class BlurredCamera {
  /** The blurred track. Publish and preview this one, not the source. */
  readonly track: MediaStreamTrack

  private stopClock: () => void = () => undefined
  private stopped = false
  private busy = false
  private maskCanvas = document.createElement('canvas')
  private maskCtx: CanvasRenderingContext2D
  private maskImage: ImageData | null = null
  private smallCanvas = document.createElement('canvas')
  private useFilter = canvasFilterWorks()

  private segmenter: ImageSegmenter
  private video: HTMLVideoElement
  private canvas: HTMLCanvasElement
  private ctx: CanvasRenderingContext2D

  private constructor(segmenter: ImageSegmenter, video: HTMLVideoElement, canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D) {
    this.segmenter = segmenter
    this.video = video
    this.canvas = canvas
    this.ctx = ctx
    this.maskCtx = this.maskCanvas.getContext('2d')!
    this.smallCanvas.width = Math.max(1, Math.round(canvas.width / 12))
    this.smallCanvas.height = Math.max(1, Math.round(canvas.height / 12))
    this.track = canvas.captureStream(FPS).getVideoTracks()[0]
    this.stopClock = frameClock(FPS, () => this.frame())
  }

  /**
   * Start blurring `source`. The caller keeps owning `source` and stops it
   * itself; stop() here ends only the blurred track.
   */
  static async create(source: MediaStreamTrack): Promise<BlurredCamera> {
    const segmenter = await loadSegmenter()

    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.srcObject = new MediaStream([source])
    await video.play()

    const settings = source.getSettings()
    const canvas = document.createElement('canvas')
    canvas.width = settings.width || video.videoWidth || 640
    canvas.height = settings.height || video.videoHeight || 360
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('No 2D canvas.')

    const blurred = new BlurredCamera(segmenter, video, canvas, ctx)
    source.addEventListener('ended', () => blurred.stop())
    return blurred
  }

  stop() {
    if (this.stopped) return
    this.stopped = true
    this.stopClock()
    this.track.stop()
    this.video.pause()
    this.video.srcObject = null
  }

  private frame() {
    if (this.stopped || this.busy || this.video.readyState < 2) return
    this.busy = true
    try {
      this.segmenter.segmentForVideo(this.video, performance.now(), result => {
        // The mask is only valid inside this callback.
        const mask = result.confidenceMasks?.[0]
        if (mask) this.paint(mask)
      })
    } catch {
      // A dropped frame; the previous one stays on the canvas.
    } finally {
      this.busy = false
    }
  }

  private paint(mask: MPMask) {
    const { canvas, ctx, video } = this
    const w = canvas.width
    const h = canvas.height

    // Confidence (0–1, 1 = person) into the alpha channel of a mask image.
    if (!this.maskImage || this.maskCanvas.width !== mask.width || this.maskCanvas.height !== mask.height) {
      this.maskCanvas.width = mask.width
      this.maskCanvas.height = mask.height
      this.maskImage = this.maskCtx.createImageData(mask.width, mask.height)
    }
    const conf = mask.getAsFloat32Array()
    const px = this.maskImage.data
    for (let i = 0; i < conf.length; i++) px[i * 4 + 3] = conf[i] * 255
    this.maskCtx.putImageData(this.maskImage, 0, 0)

    ctx.save()
    // The person: the mask, then the frame kept only where the mask is.
    ctx.globalCompositeOperation = 'copy'
    ctx.drawImage(this.maskCanvas, 0, 0, w, h)
    ctx.globalCompositeOperation = 'source-in'
    ctx.drawImage(video, 0, 0, w, h)

    // The background: a blurred frame underneath. Overdrawn past the edges so
    // the blur does not fade to black at the border.
    ctx.globalCompositeOperation = 'destination-over'
    if (this.useFilter) {
      ctx.filter = `blur(${BLUR_PX}px)`
      ctx.drawImage(video, -BLUR_PX * 2, -BLUR_PX * 2, w + BLUR_PX * 4, h + BLUR_PX * 4)
    } else {
      // No canvas filter (older Safari): shrink and stretch back, which blurs.
      const s = this.smallCanvas
      s.getContext('2d')!.drawImage(video, 0, 0, s.width, s.height)
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(s, 0, 0, w, h)
    }
    ctx.restore()
  }
}
