/*
 * Which microphone, camera and speaker a person chose, and the getUserMedia
 * calls that honour the choice. Remembered per browser so a teacher picks
 * their USB headset once, not every class.
 */

export interface DevicePrefs {
  micId: string
  camId: string
  speakerId: string
  blur: boolean
}

const KEY = 'scholastic.liveClass.devices'
const EMPTY: DevicePrefs = { micId: '', camId: '', speakerId: '', blur: false }

export function loadDevicePrefs(): DevicePrefs {
  try {
    const raw = localStorage.getItem(KEY)
    return raw ? { ...EMPTY, ...(JSON.parse(raw) as Partial<DevicePrefs>) } : EMPTY
  } catch {
    return EMPTY
  }
}

export function saveDevicePrefs(prefs: DevicePrefs) {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs))
  } catch {
    // Private mode or storage blocked: the choice just is not remembered.
  }
}

/** Chrome, Edge and Firefox can route audio to a chosen output; Safari cannot. */
export const canPickSpeaker = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype

export async function routeToSpeaker(el: HTMLMediaElement, speakerId: string) {
  if (!canPickSpeaker || !speakerId) return
  try {
    await (el as HTMLMediaElement & { setSinkId(id: string): Promise<void> }).setSinkId(speakerId)
  } catch {
    // The speaker was unplugged: the default output keeps playing.
  }
}

const AUDIO: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
const VIDEO: MediaTrackConstraints = { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 15, max: 24 } }

/**
 * Ask for the chosen device, and fall back to the default one if it has gone
 * (a headset unplugged since last class) rather than failing outright.
 * Permission errors are not retried: they would only fail again.
 */
async function withFallback(kind: 'audio' | 'video', base: MediaTrackConstraints, deviceId: string) {
  if (deviceId) {
    try {
      return await navigator.mediaDevices.getUserMedia({ [kind]: { ...base, deviceId: { exact: deviceId } } })
    } catch (e) {
      if (e instanceof DOMException && e.name === 'NotAllowedError') throw e
    }
  }
  return navigator.mediaDevices.getUserMedia({ [kind]: base })
}

export const openMic = (micId: string) => withFallback('audio', AUDIO, micId)
export const openCamera = (camId: string) => withFallback('video', VIDEO, camId)

/** Loaded on demand: the segmentation runtime is ~15 MB. */
export const loadBlur = () => import('./backgroundBlur').then(m => m.BlurredCamera)
