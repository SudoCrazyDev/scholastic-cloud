import { useCallback, useEffect, useRef, useState } from 'react'
import { isAxiosError } from 'axios'
import { toast } from 'react-hot-toast'
import { LiveEdgeClient, liveClassService, type LiveClassSession } from '../../services/liveClassService'
import { SfuClient, type PublishKind } from '../../lib/liveClass/sfuClient'
import { RoomSocket } from '../../lib/liveClass/roomSocket'
import { Transcriber } from '../../lib/liveClass/transcriber'
import { loadBlur, openCamera, openMic, saveDevicePrefs, type DevicePrefs } from '../../lib/liveClass/devices'
import type { BlurredCamera } from '../../lib/liveClass/backgroundBlur'
import type { JoinPrefs } from './DeviceCheck'

/** A person in the room, as the room describes them. */
export interface RoomParticipant {
  pid: string
  name: string
  role: 'host' | 'student'
  media: { audio: boolean; video: boolean; screen: boolean }
  tracks: { audio: string | null; video: string | null; screen: string | null }
  sfuSessionId: string | null
  hand: boolean
}

export interface RoomSettings {
  waitingRoom: boolean
  locked: boolean
  chatEnabled: boolean
  spotlight: string | null
}

export interface RoomChatMessage {
  id: number
  pid: string
  name: string
  role: 'host' | 'student'
  text: string
  at: number
}

export interface RemoteMedia {
  audio?: MediaStream
  video?: MediaStream
  screen?: MediaStream
}

export type RoomPhase =
  | 'prejoin'
  | 'connecting'
  | 'waiting'
  | 'in'
  | 'ended'
  | 'removed'
  | 'denied'
  | 'replaced'
  | 'error'

/** A deck being shown. `notes` arrive only on the teacher's copy. */
export interface RoomPresentation {
  deckId: string
  title: string
  index: number
  slides: { title: string; bullets: string[]; notes?: string }[]
}

export interface PollResults {
  pollId: string
  counts: number[]
  answered: number
  students: number
}

export interface RoomPoll {
  id: string
  question: string
  choices: string[]
  open: boolean
  /** Teacher always; students only once the poll closes. */
  correct?: number | null
  results?: PollResults
  mine?: number | null
}

export interface TranscriptLine {
  id: number
  text: string
  at: number
}

/** Anything the room sends; which fields are present depends on `type`. */
interface RoomEvent {
  presentation: RoomPresentation | null
  index: number
  poll: RoomPoll | null
  results: PollResults
  mine: number | null
  pollId: string
  choice: number
  transcription: boolean
  transcript: TranscriptLine[]
  line: TranscriptLine
  type: string
  settings: RoomSettings
  self: RoomParticipant
  participants: RoomParticipant[]
  participant: RoomParticipant
  pid: string
  waiting: { pid: string; name: string }[]
  chat: RoomChatMessage[]
  message: RoomChatMessage | string
  sfu: boolean
  name: string
  emoji: string
  kind: 'audio' | 'video'
}

interface Pulled {
  mid: string
  sessionId: string
  trackName: string
  stream: MediaStream
}

const DEFAULT_SETTINGS: RoomSettings = { waitingRoom: true, locked: false, chatEnabled: true, spotlight: null }

/**
 * Everything a live class does in the browser: the room socket, the SFU
 * connection, what we publish, and what we pull.
 *
 * What we pull is decided in one place, syncPulls(), from who is in the room
 * and which tiles are on screen: everyone's audio, video only for visible
 * tiles, and any screen being shared. Pulling a camera nobody can see is the
 * single biggest waste of a student's mobile data.
 */
export function useLiveRoom(sessionId: string) {
  const [phase, setPhase] = useState<RoomPhase>('prejoin')
  const [error, setError] = useState<string | null>(null)
  const [session, setSession] = useState<LiveClassSession | null>(null)
  const [role, setRole] = useState<'host' | 'student' | null>(null)
  const [self, setSelf] = useState<RoomParticipant | null>(null)
  const [participants, setParticipants] = useState<Record<string, RoomParticipant>>({})
  const [waiting, setWaiting] = useState<{ pid: string; name: string }[]>([])
  const [settings, setSettings] = useState<RoomSettings>(DEFAULT_SETTINGS)
  const [chat, setChat] = useState<RoomChatMessage[]>([])
  const [reactions, setReactions] = useState<{ key: number; name: string; emoji: string }[]>([])
  const [reconnecting, setReconnecting] = useState(false)
  const [videoAvailable, setVideoAvailable] = useState(true)
  const [remote, setRemote] = useState<Record<string, RemoteMedia>>({})
  const [presentation, setPresentation] = useState<RoomPresentation | null>(null)
  const [poll, setPoll] = useState<RoomPoll | null>(null)
  const [transcript, setTranscript] = useState<TranscriptLine[]>([])
  const [transcriptionAvailable, setTranscriptionAvailable] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const transcriberRef = useRef<Transcriber | null>(null)

  const [micOn, setMicOn] = useState(false)
  const [camOn, setCamOn] = useState(false)
  const [screenOn, setScreenOn] = useState(false)
  const [handRaised, setHandRaised] = useState(false)
  const [localVideo, setLocalVideo] = useState<MediaStream | null>(null)
  const [localScreen, setLocalScreen] = useState<MediaStream | null>(null)
  const [blurOn, setBlurOn] = useState(false)
  const [blurLoading, setBlurLoading] = useState(false)
  const [speakerId, setSpeakerId] = useState('')
  /** Chosen on the device check; the room keeps using them. */
  const devicePrefs = useRef<DevicePrefs>({ micId: '', camId: '', speakerId: '', blur: false })
  /** The camera as it comes off the device. localTracks.video is what is sent (blurred or not). */
  const rawCamera = useRef<MediaStreamTrack | null>(null)
  const blurRef = useRef<BlurredCamera | null>(null)

  const edgeRef = useRef<LiveEdgeClient | null>(null)
  const socketRef = useRef<RoomSocket | null>(null)
  const sfuRef = useRef<SfuClient | null>(null)
  const sfuStarting = useRef<Promise<void> | null>(null)
  const pulledRef = useRef(new Map<string, Pulled>())
  const inFlightRef = useRef(new Set<string>())
  const participantsRef = useRef(participants)
  const visibleRef = useRef(new Set<string>())
  const localTracks = useRef<Partial<Record<PublishKind, MediaStreamTrack>>>({})
  const mediaState = useRef({ audio: false, video: false, screen: false })
  const screenPublished = useRef(false)

  participantsRef.current = participants

  // ─── Publishing ────────────────────────────────────────────────────────────

  const announce = useCallback(() => {
    socketRef.current?.send({
      type: 'media',
      sfuSessionId: sfuRef.current?.session ?? null,
      media: mediaState.current,
      tracks: {
        audio: sfuRef.current?.isPublished('audio') ? 'audio' : null,
        video: sfuRef.current?.isPublished('video') ? 'video' : null,
        screen: screenPublished.current ? 'screen' : null,
      },
    })
  }, [])

  const releaseAll = useCallback(() => {
    pulledRef.current.clear()
    inFlightRef.current.clear()
    setRemote({})
  }, [])

  /** Bring up (or rebuild) the SFU connection and republish what we send. */
  const startMedia = useCallback(async () => {
    const edge = edgeRef.current
    if (!edge) return
    if (sfuStarting.current) return sfuStarting.current

    sfuStarting.current = (async () => {
      sfuRef.current?.close()
      sfuRef.current = null
      releaseAll()

      const ice = await edge.iceServers().catch(() => [{ urls: 'stun:stun.cloudflare.com:3478' }])
      const sfu = new SfuClient(edge, ice)
      await sfu.connect()
      sfuRef.current = sfu

      sfu.pc.onconnectionstatechange = () => {
        if (sfu.pc.connectionState === 'failed' && sfuRef.current === sfu) {
          toast('Reconnecting video…')
          void startMedia().then(() => syncPulls())
        }
      }

      await sfu.publish('audio', localTracks.current.audio ?? null)
      await sfu.publish('video', localTracks.current.video ?? null)
      if (localTracks.current.screen) {
        await sfu.publish('screen', localTracks.current.screen)
        screenPublished.current = true
      }
      announce()
    })()

    try {
      await sfuStarting.current
    } catch (e) {
      setVideoAvailable(false)
      toast.error('Video could not connect. Chat still works.')
      console.error(e)
    } finally {
      sfuStarting.current = null
    }
    // syncPulls is stable; declared below with the same refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [announce, releaseAll])

  // ─── Pulling ───────────────────────────────────────────────────────────────

  const setRemoteStream = (pid: string, kind: PublishKind, stream?: MediaStream) =>
    setRemote(prev => {
      const next = { ...prev, [pid]: { ...prev[pid], [kind]: stream } }
      if (!stream) delete next[pid][kind]
      return next
    })

  const syncPulls = useCallback(() => {
    const sfu = sfuRef.current
    if (!sfu?.session) return

    const wanted = new Map<string, { pid: string; kind: PublishKind; sessionId: string; trackName: string }>()
    for (const p of Object.values(participantsRef.current)) {
      if (!p.sfuSessionId) continue
      const want = (kind: PublishKind) => {
        const trackName = p.tracks[kind]
        if (trackName) wanted.set(`${p.pid}:${kind}`, { pid: p.pid, kind, sessionId: p.sfuSessionId!, trackName })
      }
      want('audio')
      if (p.media.video && visibleRef.current.has(p.pid)) want('video')
      if (p.media.screen) want('screen')
    }

    // Release what is no longer wanted, or was pulled from a session since replaced.
    for (const [key, pulled] of pulledRef.current) {
      const target = wanted.get(key)
      if (target && target.sessionId === pulled.sessionId && target.trackName === pulled.trackName) continue
      pulledRef.current.delete(key)
      const [pid, kind] = key.split(/:(?=[^:]+$)/) as [string, PublishKind]
      setRemoteStream(pid, kind)
      void sfu.release(pulled.mid)
    }

    for (const [key, target] of wanted) {
      if (pulledRef.current.has(key) || inFlightRef.current.has(key)) continue
      inFlightRef.current.add(key)

      sfu
        .pull(target.sessionId, target.trackName)
        .then(({ mid, track }) => {
          if (sfuRef.current !== sfu) return
          const stream = new MediaStream([track])
          pulledRef.current.set(key, { mid, sessionId: target.sessionId, trackName: target.trackName, stream })
          setRemoteStream(target.pid, target.kind, stream)
        })
        .catch(() => {
          // Their track went away between the update and the pull; the next
          // participant update will ask again if it comes back.
        })
        .finally(() => inFlightRef.current.delete(key))
    }
  }, [])

  const setVisible = useCallback(
    (pids: string[]) => {
      const next = new Set(pids)
      const same = next.size === visibleRef.current.size && [...next].every(p => visibleRef.current.has(p))
      if (same) return
      visibleRef.current = next
      syncPulls()
    },
    [syncPulls],
  )

  useEffect(() => {
    syncPulls()
  }, [participants, syncPulls])

  // ─── Room messages ─────────────────────────────────────────────────────────

  const onMessage = useCallback(
    (raw: Record<string, unknown>) => {
      const msg = raw as unknown as RoomEvent
      switch (msg.type) {
        case 'waiting':
          setPhase('waiting')
          if (msg.settings) setSettings(msg.settings)
          break
        case 'state': {
          setPhase('in')
          setReconnecting(false)
          setSelf(msg.self)
          const next: Record<string, RoomParticipant> = {}
          for (const p of msg.participants as RoomParticipant[]) next[p.pid] = p
          setParticipants(next)
          setWaiting(msg.waiting ?? [])
          setSettings(msg.settings ?? DEFAULT_SETTINGS)
          setChat(msg.chat ?? [])
          setPresentation(msg.presentation ?? null)
          setPoll(msg.poll ?? null)
          setTranscript(msg.transcript ?? [])
          setTranscriptionAvailable(Boolean(msg.transcription))
          setVideoAvailable(Boolean(msg.sfu))
          if (msg.sfu) {
            if (sfuRef.current) announce()
            else void startMedia()
          }
          break
        }
        case 'participant_joined':
        case 'participant_updated': {
          const p = msg.participant as RoomParticipant
          setSelf(prev => (prev && prev.pid === p.pid ? p : prev))
          setParticipants(prev => {
            if (self && p.pid === self.pid) return prev
            return { ...prev, [p.pid]: p }
          })
          break
        }
        case 'participant_left':
          setParticipants(prev => {
            const next = { ...prev }
            delete next[msg.pid]
            return next
          })
          break
        case 'waiting_list':
          setWaiting(msg.waiting ?? [])
          break
        case 'settings':
          setSettings(msg.settings)
          break
        case 'chat':
          setChat(prev => [...prev.slice(-199), msg.message as RoomChatMessage])
          break
        case 'reaction': {
          const key = Date.now() + Math.random()
          setReactions(prev => [...prev, { key, name: msg.name, emoji: msg.emoji }])
          setTimeout(() => setReactions(prev => prev.filter(r => r.key !== key)), 4000)
          break
        }
        case 'force_mute':
          if (msg.kind === 'video') void setCamera(false)
          else void setMic(false)
          toast(msg.kind === 'video' ? 'The teacher turned your camera off.' : 'The teacher muted you.')
          break
        case 'denied':
          setPhase('denied')
          break
        case 'removed':
          setPhase('removed')
          break
        case 'ended':
          setPhase('ended')
          break
        case 'error':
          toast.error(String(msg.message ?? 'Something went wrong.'))
          break
        case 'presentation':
          setPresentation(msg.presentation)
          break
        case 'slide':
          setPresentation(prev => (prev ? { ...prev, index: msg.index } : prev))
          break
        case 'poll':
          setPoll(msg.poll)
          break
        case 'poll_answered':
          setPoll(prev => (prev && prev.id === msg.pollId ? { ...prev, mine: msg.choice } : prev))
          break
        case 'poll_results':
          setPoll(prev => (prev && prev.id === msg.results.pollId ? { ...prev, results: msg.results } : prev))
          break
        case 'poll_closed':
          setPoll(msg.poll ? { ...msg.poll, results: msg.results, mine: msg.mine ?? msg.poll.mine } : null)
          break
        case 'transcript':
          setTranscript(prev => [...prev.slice(-299), msg.line])
          break
      }
    },
    // setMic/setCamera are stable callbacks declared below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [announce, startMedia, self],
  )

  const onMessageRef = useRef(onMessage)
  onMessageRef.current = onMessage

  // ─── Local devices ─────────────────────────────────────────────────────────

  const setMic = useCallback(
    async (on: boolean) => {
      if (on) {
        try {
          const stream = await openMic(devicePrefs.current.micId)
          localTracks.current.audio = stream.getAudioTracks()[0]
        } catch {
          toast.error('Microphone is blocked. Allow it in your browser settings.')
          return
        }
      } else {
        localTracks.current.audio?.stop()
        localTracks.current.audio = undefined
      }
      mediaState.current = { ...mediaState.current, audio: on }
      setMicOn(on)
      await sfuRef.current?.setTrack('audio', localTracks.current.audio ?? null)
      announce()
    },
    [announce],
  )

  /**
   * Wrap the raw camera in a blur. Returns null (and says why) if this device
   * cannot run it, or if the camera was turned off while the model loaded.
   */
  const startBlur = useCallback(async (raw: MediaStreamTrack): Promise<BlurredCamera | null> => {
    setBlurLoading(true)
    try {
      const Blurred = await loadBlur()
      const blurred = await Blurred.create(raw)
      if (rawCamera.current !== raw) {
        blurred.stop()
        return null
      }
      blurRef.current = blurred
      setBlurOn(true)
      return blurred
    } catch (e) {
      console.error(e)
      toast.error('Background blur is not available on this device.')
      devicePrefs.current = { ...devicePrefs.current, blur: false }
      setBlurOn(false)
      return null
    } finally {
      setBlurLoading(false)
    }
  }, [])

  const stopCameraTracks = useCallback(() => {
    blurRef.current?.stop()
    blurRef.current = null
    rawCamera.current?.stop()
    rawCamera.current = null
  }, [])

  const setCamera = useCallback(
    async (on: boolean) => {
      if (on) {
        let raw: MediaStreamTrack
        try {
          raw = (await openCamera(devicePrefs.current.camId)).getVideoTracks()[0]
        } catch {
          toast.error('Camera is blocked. Allow it in your browser settings.')
          return
        }
        stopCameraTracks()
        rawCamera.current = raw
        let sent = raw
        if (devicePrefs.current.blur) sent = (await startBlur(raw))?.track ?? raw
        localTracks.current.video = sent
        setLocalVideo(new MediaStream([sent]))
      } else {
        stopCameraTracks()
        localTracks.current.video = undefined
        setLocalVideo(null)
      }
      mediaState.current = { ...mediaState.current, video: on }
      setCamOn(on)
      await sfuRef.current?.setTrack('video', localTracks.current.video ?? null)
      announce()
    },
    [announce, startBlur, stopCameraTracks],
  )

  /** Blur on or off mid-class: swaps what the video slot sends, camera stays open. */
  const setBlur = useCallback(
    async (on: boolean) => {
      devicePrefs.current = { ...devicePrefs.current, blur: on }
      saveDevicePrefs(devicePrefs.current)
      const raw = rawCamera.current
      if (!raw || on === Boolean(blurRef.current)) {
        // Camera off: the choice applies the next time it turns on.
        setBlurOn(on)
        return
      }

      const previous = blurRef.current
      let sent: MediaStreamTrack = raw
      if (on) {
        const blurred = await startBlur(raw)
        if (!blurred) return
        sent = blurred.track
      } else {
        blurRef.current = null
        setBlurOn(false)
      }
      localTracks.current.video = sent
      setLocalVideo(new MediaStream([sent]))
      await sfuRef.current?.setTrack('video', sent)
      previous?.stop()
    },
    [startBlur],
  )

  const setScreen = useCallback(
    async (on: boolean) => {
      if (on) {
        let stream: MediaStream
        try {
          stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 8, max: 15 } }, audio: false })
        } catch {
          return
        }
        const track = stream.getVideoTracks()[0]
        track.onended = () => void setScreen(false)
        localTracks.current.screen = track
        setLocalScreen(stream)
        if (sfuRef.current) {
          await sfuRef.current.setTrack('screen', track)
          screenPublished.current = true
        }
      } else {
        localTracks.current.screen?.stop()
        localTracks.current.screen = undefined
        setLocalScreen(null)
        await sfuRef.current?.setTrack('screen', null)
      }
      mediaState.current = { ...mediaState.current, screen: on }
      setScreenOn(on)
      announce()
    },
    [announce],
  )

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  /*
   * The teacher's transcript follows their microphone: it runs while both the
   * transcript is switched on and the mic is live, and restarts on the new
   * track whenever the mic comes back on. Never runs for a student.
   */
  useEffect(() => {
    const track = localTracks.current.audio
    if (!transcribing || !micOn || role !== 'host' || !track || !edgeRef.current) {
      transcriberRef.current?.stop()
      transcriberRef.current = null
      return
    }

    const edge = edgeRef.current
    const transcriber = new Transcriber(async wav => {
      await edge.transcribe(wav)
    })
    transcriberRef.current = transcriber
    transcriber.start(track).catch(() => {
      toast.error('The transcript could not start in this browser.')
      setTranscribing(false)
    })

    return () => transcriber.stop()
  }, [transcribing, micOn, role])

  const teardown = useCallback(() => {
    transcriberRef.current?.stop()
    transcriberRef.current = null
    socketRef.current?.close()
    socketRef.current = null
    sfuRef.current?.close()
    sfuRef.current = null
    for (const track of Object.values(localTracks.current)) track?.stop()
    localTracks.current = {}
    stopCameraTracks()
    releaseAll()
  }, [releaseAll, stopCameraTracks])

  const join = useCallback(
    async (prefs: JoinPrefs) => {
      setPhase('connecting')
      setError(null)
      devicePrefs.current = { micId: prefs.micId, camId: prefs.camId, speakerId: prefs.speakerId, blur: prefs.blur }
      setBlurOn(prefs.blur)
      setSpeakerId(prefs.speakerId)
      try {
        const { session: s, ticket } = await liveClassService.join(sessionId)
        setSession(s)
        setRole(ticket.role)
        const edge = new LiveEdgeClient(ticket)
        edgeRef.current = edge

        if (prefs.mic) await setMic(true)
        if (prefs.cam) await setCamera(true)

        const socket = new RoomSocket(edge.socketUrl(), {
          onMessage: m => onMessageRef.current(m),
          onReconnecting: () => setReconnecting(true),
          onOpen: () => setReconnecting(false),
          onClosed: async reason => {
            if (reason === 'ended') setPhase('ended')
            else if (reason === 'removed') setPhase(p => (p === 'waiting' ? 'denied' : 'removed'))
            else if (reason === 'replaced') setPhase('replaced')
            else {
              const latest = await liveClassService.show(sessionId).catch(() => null)
              if (latest?.status === 'ended') setPhase('ended')
              else {
                setError('Could not reach the class. Check your connection and try again.')
                setPhase('error')
              }
            }
            teardown()
          },
        })
        socketRef.current = socket
        socket.open()
      } catch (e) {
        const status = isAxiosError(e) ? e.response?.status : undefined
        const message = isAxiosError<{ message?: string }>(e) ? e.response?.data?.message : undefined
        setError(
          status === 410
            ? 'This class has ended.'
            : status === 404
              ? 'You are not in this class.'
              : message || 'Could not join the class.',
        )
        setPhase(status === 410 ? 'ended' : 'error')
        teardown()
      }
    },
    [sessionId, setMic, setCamera, teardown],
  )

  useEffect(() => teardown, [teardown])

  // ─── Actions ───────────────────────────────────────────────────────────────

  const send = (message: Record<string, unknown>) => socketRef.current?.send(message)

  return {
    phase,
    error,
    session,
    role,
    isHost: role === 'host',
    self,
    participants,
    waiting,
    settings,
    chat,
    reactions,
    reconnecting,
    videoAvailable,
    remote,
    local: { micOn, camOn, screenOn, handRaised, video: localVideo, screen: localScreen, blurOn, blurLoading, speakerId },

    join,
    leave: () => {
      teardown()
    },
    setVisible,
    toggleMic: () => setMic(!micOn),
    toggleCam: () => setCamera(!camOn),
    toggleScreen: () => setScreen(!screenOn),
    toggleBlur: () => setBlur(!blurOn),
    toggleHand: () => {
      const next = !handRaised
      setHandRaised(next)
      send({ type: 'hand', raised: next })
    },
    react: (emoji: string) => send({ type: 'reaction', emoji }),
    sendChat: (text: string) => send({ type: 'chat', text }),

    admit: (pid: string) => send({ type: 'admit', pid }),
    admitAll: () => send({ type: 'admit_all' }),
    deny: (pid: string) => send({ type: 'deny', pid }),
    remove: (pid: string) => send({ type: 'remove', pid }),
    mute: (pid: string, kind: 'audio' | 'video' = 'audio') => send({ type: 'mute', pid, kind }),
    muteAll: () => send({ type: 'mute_all' }),
    lowerHand: (pid: string) => send({ type: 'lower_hand', pid }),
    updateSettings: (patch: Partial<RoomSettings>) => send({ type: 'settings', ...patch }),

    presentation,
    present: (deck: { id: string; title: string; slides: { title: string; bullets: string[]; notes?: string }[] }) =>
      send({ type: 'present', deck }),
    goToSlide: (index: number) => send({ type: 'slide', index }),
    stopPresenting: () => send({ type: 'stop_presenting' }),

    poll,
    startPoll: (p: { question: string; choices: string[]; correct: number | null }) => send({ type: 'poll_start', poll: p }),
    endPoll: () => send({ type: 'poll_end' }),
    answerPoll: (pollId: string, choice: number) => send({ type: 'poll_answer', pollId, choice }),
    dismissPoll: () => setPoll(null),

    transcript,
    transcriptionAvailable,
    transcribing,
    setTranscribing,
  }
}

export type LiveRoom = ReturnType<typeof useLiveRoom>
