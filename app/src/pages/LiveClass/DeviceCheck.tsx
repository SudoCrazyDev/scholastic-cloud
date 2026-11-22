import React, { useCallback, useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import { toast } from 'react-hot-toast'
import { Aperture, Loader2, Mic, MicOff, Video, VideoOff, Volume2 } from 'lucide-react'
import { Button } from '../../components/button'
import { Select } from '../../components/select'
import {
  canPickSpeaker,
  loadBlur,
  loadDevicePrefs,
  openCamera,
  openMic,
  routeToSpeaker,
  saveDevicePrefs,
  type DevicePrefs,
} from '../../lib/liveClass/devices'
import { RoundToggle } from './RoundToggle'

export interface JoinPrefs extends DevicePrefs {
  mic: boolean
  cam: boolean
}

/**
 * The check before joining: see yourself, watch the mic meter move, hear a
 * test chime, pick which device does what, and choose background blur.
 *
 * Mic and camera still start off — turning them on here is the test, and
 * whatever is on when Join is pressed is what the class gets.
 */
const DeviceCheck: React.FC<{ onJoin: (prefs: JoinPrefs) => void }> = ({ onJoin }) => {
  const [prefs, setPrefs] = useState<DevicePrefs>(loadDevicePrefs)
  const [mic, setMic] = useState(false)
  const [cam, setCam] = useState(false)
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const [preview, setPreview] = useState<MediaStream | null>(null)
  const [blurLoading, setBlurLoading] = useState(false)
  const [level, setLevel] = useState(0)
  const [chiming, setChiming] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)

  const update = (patch: Partial<DevicePrefs>) => setPrefs(p => ({ ...p, ...patch }))

  // Labels only appear once the browser has been given permission, so the
  // list is read again each time a device opens.
  const refreshDevices = useCallback(() => {
    navigator.mediaDevices
      ?.enumerateDevices()
      .then(setDevices)
      .catch(() => undefined)
  }, [])

  useEffect(() => {
    refreshDevices()
    navigator.mediaDevices?.addEventListener('devicechange', refreshDevices)
    return () => navigator.mediaDevices?.removeEventListener('devicechange', refreshDevices)
  }, [refreshDevices])

  // ─── Camera (and blur) ─────────────────────────────────────────────────────

  useEffect(() => {
    if (!cam) {
      setPreview(null)
      return
    }
    let cancelled = false
    let raw: MediaStream | null = null
    let blurred: { track: MediaStreamTrack; stop(): void } | null = null

    void (async () => {
      try {
        raw = await openCamera(prefs.camId)
      } catch {
        toast.error('Camera is blocked. Allow it in your browser settings.')
        setCam(false)
        return
      }
      if (cancelled) return raw.getTracks().forEach(t => t.stop())
      refreshDevices()

      let out = raw
      if (prefs.blur) {
        setBlurLoading(true)
        try {
          const BlurredCamera = await loadBlur()
          if (!cancelled) {
            blurred = await BlurredCamera.create(raw.getVideoTracks()[0])
            out = new MediaStream([blurred.track])
          }
        } catch (e) {
          console.error(e)
          toast.error('Background blur is not available on this device.')
          setPrefs(p => ({ ...p, blur: false }))
        } finally {
          setBlurLoading(false)
        }
      }
      if (cancelled) {
        blurred?.stop()
        raw.getTracks().forEach(t => t.stop())
        return
      }
      setPreview(out)
    })()

    return () => {
      cancelled = true
      blurred?.stop()
      raw?.getTracks().forEach(t => t.stop())
    }
  }, [cam, prefs.camId, prefs.blur, refreshDevices])

  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = preview
  }, [preview])

  // ─── Microphone meter ──────────────────────────────────────────────────────

  useEffect(() => {
    if (!mic) {
      setLevel(0)
      return
    }
    let cancelled = false
    let stream: MediaStream | null = null
    let ctx: AudioContext | null = null
    let raf = 0

    void (async () => {
      try {
        stream = await openMic(prefs.micId)
      } catch {
        toast.error('Microphone is blocked. Allow it in your browser settings.')
        setMic(false)
        return
      }
      if (cancelled) return stream.getTracks().forEach(t => t.stop())
      refreshDevices()

      ctx = new AudioContext()
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 512
      ctx.createMediaStreamSource(stream).connect(analyser)
      const buf = new Float32Array(analyser.fftSize)
      let shown = 0

      const tick = () => {
        analyser.getFloatTimeDomainData(buf)
        let sum = 0
        for (const v of buf) sum += v * v
        // Speech RMS sits around 0.02–0.2; scale so normal talking fills most of the bar.
        const next = Math.min(1, Math.sqrt(sum / buf.length) * 5)
        // Rise fast, fall slowly, and only re-render on a visible change.
        const smoothed = next > shown ? next : shown * 0.9 + next * 0.1
        if (Math.abs(smoothed - shown) > 0.02) setLevel(smoothed)
        shown = smoothed
        raf = requestAnimationFrame(tick)
      }
      tick()
    })()

    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      void ctx?.close()
      stream?.getTracks().forEach(t => t.stop())
    }
  }, [mic, prefs.micId, refreshDevices])

  // ─── Speaker test ──────────────────────────────────────────────────────────

  const playChime = async () => {
    setChiming(true)
    const ctx = new AudioContext()
    try {
      const dest = ctx.createMediaStreamDestination()
      const notes = [523.25, 659.25, 783.99, 1046.5]
      notes.forEach((freq, i) => {
        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        const start = ctx.currentTime + i * 0.22
        osc.type = 'sine'
        osc.frequency.value = freq
        gain.gain.setValueAtTime(0.0001, start)
        gain.gain.exponentialRampToValueAtTime(0.3, start + 0.02)
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.5)
        osc.connect(gain).connect(dest)
        osc.start(start)
        osc.stop(start + 0.55)
      })
      // Through an <audio> element, like the class itself, so the chosen
      // speaker is honoured the same way.
      const el = new Audio()
      el.srcObject = dest.stream
      await routeToSpeaker(el, prefs.speakerId)
      await el.play()
      await new Promise(r => setTimeout(r, 1400))
      el.pause()
    } catch {
      toast.error('Could not play the test sound.')
    } finally {
      void ctx.close()
      setChiming(false)
    }
  }

  // ─── Join ──────────────────────────────────────────────────────────────────

  const join = () => {
    preview?.getTracks().forEach(t => t.stop())
    saveDevicePrefs(prefs)
    onJoin({ ...prefs, mic, cam })
  }

  const options = (kind: MediaDeviceKind, fallback: string) =>
    devices
      .filter(d => d.kind === kind && d.deviceId)
      .map((d, i) => ({ value: d.deviceId, label: d.label || `${fallback} ${i + 1}` }))

  const cams = options('videoinput', 'Camera')
  const mics = options('audioinput', 'Microphone')
  const speakers = options('audiooutput', 'Speaker')

  return (
    <div className="mx-auto max-w-lg space-y-4 p-6">
      <div>
        <h1 className="text-xl font-semibold text-gray-900 dark:text-white">Check your camera and sound</h1>
        <p className="text-sm text-gray-500">Test everything here before you join. The class cannot see or hear you yet.</p>
      </div>

      <div className="relative flex aspect-video items-center justify-center overflow-hidden rounded-xl bg-gray-900">
        {preview ? (
          <video ref={videoRef} autoPlay playsInline muted className="h-full w-full -scale-x-100 object-cover" />
        ) : (
          <span className="text-sm text-gray-400">{cam ? 'Starting camera…' : 'Camera is off'}</span>
        )}
        {blurLoading && (
          <span className="absolute left-2 top-2 flex items-center gap-1 rounded bg-black/60 px-2 py-0.5 text-xs text-white">
            <Loader2 className="h-3 w-3 animate-spin" /> Loading background blur…
          </span>
        )}
      </div>

      <div className="flex justify-center gap-3">
        <RoundToggle on={mic} onClick={() => setMic(!mic)} label={mic ? 'Mute' : 'Unmute'} iconOn={<Mic />} iconOff={<MicOff />} />
        <RoundToggle on={cam} onClick={() => setCam(!cam)} label={cam ? 'Camera off' : 'Camera on'} iconOn={<Video />} iconOff={<VideoOff />} />
        <RoundToggle
          on={prefs.blur}
          onClick={() => update({ blur: !prefs.blur })}
          label={prefs.blur ? 'Stop blurring background' : 'Blur background'}
          iconOn={<Aperture />}
          iconOff={<Aperture />}
          highlightOn
          disabled={blurLoading}
        />
      </div>

      <div className="space-y-4 rounded-xl border border-gray-200 p-4 dark:border-gray-700">
        <Field label="Camera">
          <Select
            value={prefs.camId || cams[0]?.value || ''}
            onChange={e => update({ camId: e.target.value })}
            options={cams}
            placeholder={cams.length ? undefined : 'Turn the camera on to list cameras'}
            disabled={!cams.length}
          />
        </Field>

        <Field label="Microphone">
          <Select
            value={prefs.micId || mics[0]?.value || ''}
            onChange={e => update({ micId: e.target.value })}
            options={mics}
            placeholder={mics.length ? undefined : 'Turn the mic on to list microphones'}
            disabled={!mics.length}
          />
          <LevelMeter level={level} active={mic} />
          <p className="text-xs text-gray-500">
            {mic ? 'Say something — the bar should move as you speak.' : 'Turn the mic on to test it.'}
          </p>
        </Field>

        <Field label="Speaker">
          {canPickSpeaker && speakers.length > 0 && (
            <Select value={prefs.speakerId || speakers[0]?.value || ''} onChange={e => update({ speakerId: e.target.value })} options={speakers} />
          )}
          <div className="flex items-center gap-3">
            <Button type="button" variant="outline" size="sm" leftIcon={<Volume2 className="h-4 w-4" />} onClick={playChime} disabled={chiming}>
              {chiming ? 'Playing…' : 'Play test sound'}
            </Button>
            <span className="text-xs text-gray-500">You should hear a short chime.</span>
          </div>
        </Field>
      </div>

      <Button type="button" fullWidth onClick={join} disabled={blurLoading}>
        Join class
      </Button>
      <p className="text-center text-xs text-gray-500">Turning the camera off saves mobile data.</p>
    </div>
  )
}

const Field: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="space-y-1.5">
    <p className="text-sm font-medium text-gray-900 dark:text-white">{label}</p>
    {children}
  </div>
)

const SEGMENTS = 16

const LevelMeter: React.FC<{ level: number; active: boolean }> = ({ level, active }) => {
  const lit = Math.round(level * SEGMENTS)
  return (
    <div className="flex h-2.5 gap-0.5" role="meter" aria-label="Microphone level" aria-valuenow={Math.round(level * 100)} aria-valuemin={0} aria-valuemax={100}>
      {Array.from({ length: SEGMENTS }, (_, i) => (
        <span
          key={i}
          className={clsx(
            'flex-1 rounded-sm',
            !active || i >= lit ? 'bg-gray-200 dark:bg-gray-700' : i < SEGMENTS * 0.6 ? 'bg-green-500' : i < SEGMENTS * 0.85 ? 'bg-amber-400' : 'bg-red-500',
          )}
        />
      ))}
    </div>
  )
}

export default DeviceCheck
