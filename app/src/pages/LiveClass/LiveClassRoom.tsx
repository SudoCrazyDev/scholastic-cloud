import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import clsx from 'clsx'
import {
  ChevronLeft,
  ChevronRight,
  Hand,
  Lock,
  MessageSquare,
  Mic,
  MicOff,
  MonitorUp,
  PhoneOff,
  Presentation,
  Smile,
  Sparkles,
  Unlock,
  UserMinus,
  Users,
  Video,
  VideoOff,
  WifiOff,
} from 'lucide-react'
import { Button } from '../../components/button'
import { useLiveClassMutations } from '../../hooks/useLiveClasses'
import { useLiveRoom, type LiveRoom, type RoomParticipant } from './useLiveRoom'
import { PresentPanel, PresentationStage, StudentPollCard, TalaPanel } from './RoomPanels'

const REACTIONS = ['👍', '👏', '😂', '❤️', '😮', '🎉']

/** Tiles per page. Every camera tile on screen is video a student downloads. */
const usePageSize = () => {
  const [size, setSize] = useState(() => (window.innerWidth < 768 ? 4 : 9))
  useEffect(() => {
    const onResize = () => setSize(window.innerWidth < 768 ? 4 : 9)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  return size
}

/**
 * A live class.
 *
 * Pre-join (pick mic/camera, both off by default) → waiting room until the
 * teacher admits → the room. The room is a paged grid, a stage for a shared
 * screen, chat and participants panels, and for the teacher the controls a
 * class needs: admit, mute, remove, lock, end.
 */
const LiveClassRoom: React.FC = () => {
  const { id = '' } = useParams<{ id: string }>()
  const room = useLiveRoom(id)

  if (room.phase === 'prejoin') return <PreJoin onJoin={room.join} />
  if (room.phase === 'connecting') return <Centered title="Joining class…" />
  if (room.phase === 'waiting')
    return (
      <Centered
        title="Waiting for the teacher to let you in"
        body="Stay on this page. You will enter the class as soon as you are admitted."
        action={<LeaveLink onLeave={room.leave} />}
      />
    )
  if (room.phase === 'ended') return <Centered title="This class has ended." action={<BackLink />} />
  if (room.phase === 'removed') return <Centered title="You were removed from this class." action={<BackLink />} />
  if (room.phase === 'denied') return <Centered title="The teacher did not let you in." action={<BackLink />} />
  if (room.phase === 'replaced')
    return <Centered title="You opened this class somewhere else." body="This window has left the class." action={<BackLink />} />
  if (room.phase === 'error') return <Centered title="Could not join" body={room.error ?? undefined} action={<BackLink />} />

  return <InRoom room={room} sessionId={id} />
}

// ─── Pre-join ────────────────────────────────────────────────────────────────

const PreJoin: React.FC<{ onJoin: (prefs: { mic: boolean; cam: boolean }) => void }> = ({ onJoin }) => {
  const [mic, setMic] = useState(false)
  const [cam, setCam] = useState(false)
  const [preview, setPreview] = useState<MediaStream | null>(null)
  const videoRef = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    let cancelled = false
    let stream: MediaStream | null = null
    if (cam) {
      navigator.mediaDevices
        .getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 360 } } })
        .then(s => {
          if (cancelled) return s.getTracks().forEach(t => t.stop())
          stream = s
          setPreview(s)
        })
        .catch(() => setCam(false))
    } else {
      setPreview(null)
    }
    return () => {
      cancelled = true
      stream?.getTracks().forEach(t => t.stop())
    }
  }, [cam])

  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = preview
  }, [preview])

  return (
    <div className="mx-auto max-w-lg space-y-4 p-6">
      <h1 className="text-xl font-semibold text-gray-900 dark:text-white">Ready to join?</h1>
      <div className="flex aspect-video items-center justify-center overflow-hidden rounded-xl bg-gray-900">
        {preview ? (
          <video ref={videoRef} autoPlay playsInline muted className="h-full w-full -scale-x-100 object-cover" />
        ) : (
          <span className="text-sm text-gray-400">Camera is off</span>
        )}
      </div>
      <div className="flex justify-center gap-3">
        <RoundToggle on={mic} onClick={() => setMic(!mic)} label={mic ? 'Mute' : 'Unmute'} iconOn={<Mic />} iconOff={<MicOff />} />
        <RoundToggle on={cam} onClick={() => setCam(!cam)} label={cam ? 'Camera off' : 'Camera on'} iconOn={<Video />} iconOff={<VideoOff />} />
      </div>
      <p className="text-center text-xs text-gray-500">
        Your microphone and camera start off. Turning the camera off saves mobile data.
      </p>
      <Button
        type="button"
        fullWidth
        onClick={() => {
          preview?.getTracks().forEach(t => t.stop())
          onJoin({ mic, cam })
        }}
      >
        Join class
      </Button>
    </div>
  )
}

// ─── In the room ─────────────────────────────────────────────────────────────

const InRoom: React.FC<{ room: LiveRoom; sessionId: string }> = ({ room, sessionId }) => {
  const navigate = useNavigate()
  const { end } = useLiveClassMutations()
  const pageSize = usePageSize()
  const [page, setPage] = useState(0)
  const [panel, setPanel] = useState<'chat' | 'people' | 'present' | 'tala' | null>(null)
  const [showReactions, setShowReactions] = useState(false)
  const [lastSeenChat, setLastSeenChat] = useState(0)

  const others = useMemo(
    () =>
      Object.values(room.participants).sort((a, b) => {
        if (a.role !== b.role) return a.role === 'host' ? -1 : 1
        if (a.hand !== b.hand) return a.hand ? -1 : 1
        return a.name.localeCompare(b.name)
      }),
    [room.participants],
  )

  const tiles: (RoomParticipant | 'self')[] = useMemo(() => ['self', ...others], [others])
  const pageCount = Math.max(1, Math.ceil(tiles.length / pageSize))
  const safePage = Math.min(page, pageCount - 1)
  const visibleTiles = tiles.slice(safePage * pageSize, safePage * pageSize + pageSize)

  const sharer = others.find(p => p.media.screen && room.remote[p.pid]?.screen)
  const spotlight = room.settings.spotlight ? room.participants[room.settings.spotlight] : undefined

  // Tell the room hook which cameras are on screen, so only those are pulled.
  useEffect(() => {
    const pids = visibleTiles.filter((t): t is RoomParticipant => t !== 'self').map(t => t.pid)
    if (spotlight) pids.push(spotlight.pid)
    room.setVisible(pids)
  }, [visibleTiles, spotlight, room])

  useEffect(() => {
    if (panel === 'chat') setLastSeenChat(room.chat.length)
  }, [panel, room.chat.length])
  const unreadChat = panel === 'chat' ? 0 : Math.max(0, room.chat.length - lastSeenChat)

  const leave = () => {
    room.leave()
    navigate('/live-classes')
  }

  const endClass = async () => {
    if (!window.confirm('End the class for everyone? Attendance will be saved.')) return
    await end.mutateAsync(sessionId)
    room.leave()
    navigate(`/live-classes/${sessionId}/attendance`)
  }

  return (
    <div className="flex h-[calc(100vh-4rem)] flex-col bg-gray-950 text-white">
      <header className="flex items-center justify-between gap-2 px-4 py-2">
        <div className="min-w-0">
          <h1 className="truncate text-sm font-semibold">{room.session?.title}</h1>
          <p className="text-xs text-gray-400">
            {others.length + 1} in class
            {room.settings.locked && ' · locked'}
          </p>
        </div>
        {room.reconnecting && (
          <span className="flex items-center gap-1 rounded bg-amber-600/30 px-2 py-1 text-xs text-amber-200">
            <WifiOff className="h-3.5 w-3.5" /> Reconnecting…
          </span>
        )}
        {!room.videoAvailable && <span className="text-xs text-amber-300">Video unavailable — chat only</span>}
      </header>

      <div className="flex min-h-0 flex-1">
        <main className="relative flex min-w-0 flex-1 flex-col gap-2 p-2">
          {(room.presentation || sharer || room.local.screenOn || spotlight) && (
            <div className="min-h-0 flex-[3]">
              {room.presentation ? (
                <PresentationStage room={room} />
              ) : sharer ? (
                <StageVideo stream={room.remote[sharer.pid]?.screen} label={`${sharer.name} is sharing`} />
              ) : room.local.screenOn ? (
                <StageVideo stream={room.local.screen ?? undefined} label="You are sharing your screen" />
              ) : spotlight ? (
                <Tile participant={spotlight} stream={room.remote[spotlight.pid]?.video} large />
              ) : null}
            </div>
          )}

          <div
            className={clsx(
              'grid min-h-0 flex-1 gap-2',
              visibleTiles.length <= 1 ? 'grid-cols-1' : visibleTiles.length <= 4 ? 'grid-cols-2' : 'grid-cols-3',
            )}
          >
            {visibleTiles.map(t =>
              t === 'self' ? (
                <Tile
                  key="self"
                  participant={room.self ?? undefined}
                  stream={room.local.video ?? undefined}
                  mirrored
                  selfMedia={{ audio: room.local.micOn, video: room.local.camOn }}
                  label="You"
                />
              ) : (
                <Tile key={t.pid} participant={t} stream={room.remote[t.pid]?.video} />
              ),
            )}
          </div>

          {pageCount > 1 && (
            <div className="flex items-center justify-center gap-3 text-xs text-gray-400">
              <button type="button" disabled={safePage === 0} onClick={() => setPage(safePage - 1)} className="disabled:opacity-30">
                <ChevronLeft className="h-5 w-5" />
              </button>
              Page {safePage + 1} of {pageCount}
              <button type="button" disabled={safePage >= pageCount - 1} onClick={() => setPage(safePage + 1)} className="disabled:opacity-30">
                <ChevronRight className="h-5 w-5" />
              </button>
            </div>
          )}

          <div className="pointer-events-none absolute bottom-4 left-4 space-y-1">
            {room.reactions.map(r => (
              <div key={r.key} className="animate-bounce rounded-full bg-black/60 px-3 py-1 text-sm">
                {r.emoji} <span className="text-xs text-gray-300">{r.name}</span>
              </div>
            ))}
          </div>

          {!room.isHost && <StudentPollCard room={room} />}
        </main>

        {panel && (
          <aside className="flex w-full max-w-xs flex-col border-l border-gray-800 bg-gray-900 max-md:absolute max-md:inset-y-0 max-md:right-0 max-md:z-20">
            {panel === 'chat' && <ChatPanel room={room} />}
            {panel === 'people' && <PeoplePanel room={room} others={others} />}
            {panel === 'present' && <PresentPanel room={room} />}
            {panel === 'tala' && <TalaPanel room={room} sessionId={sessionId} />}
          </aside>
        )}
      </div>

      {/* Everyone's audio plays, whichever tiles are on screen. */}
      {Object.entries(room.remote).map(([pid, media]) => (media.audio ? <RemoteAudio key={pid} stream={media.audio} /> : null))}

      <footer className="flex flex-wrap items-center justify-center gap-2 border-t border-gray-800 px-3 py-2">
        <RoundToggle on={room.local.micOn} onClick={room.toggleMic} label={room.local.micOn ? 'Mute' : 'Unmute'} iconOn={<Mic />} iconOff={<MicOff />} />
        <RoundToggle on={room.local.camOn} onClick={room.toggleCam} label={room.local.camOn ? 'Camera off' : 'Camera on'} iconOn={<Video />} iconOff={<VideoOff />} />
        {room.isHost && 'getDisplayMedia' in (navigator.mediaDevices ?? {}) && (
          <RoundToggle on={room.local.screenOn} onClick={room.toggleScreen} label="Share screen" iconOn={<MonitorUp />} iconOff={<MonitorUp />} highlightOn />
        )}
        <RoundToggle on={room.local.handRaised} onClick={room.toggleHand} label="Raise hand" iconOn={<Hand />} iconOff={<Hand />} highlightOn />
        <div className="relative">
          <RoundToggle on={showReactions} onClick={() => setShowReactions(!showReactions)} label="React" iconOn={<Smile />} iconOff={<Smile />} highlightOn />
          {showReactions && (
            <div className="absolute bottom-14 left-1/2 flex -translate-x-1/2 gap-1 rounded-full bg-gray-800 p-1 shadow-lg">
              {REACTIONS.map(e => (
                <button
                  key={e}
                  type="button"
                  className="rounded-full px-2 py-1 text-lg hover:bg-gray-700"
                  onClick={() => {
                    room.react(e)
                    setShowReactions(false)
                  }}
                >
                  {e}
                </button>
              ))}
            </div>
          )}
        </div>
        <RoundToggle
          on={panel === 'chat'}
          onClick={() => setPanel(panel === 'chat' ? null : 'chat')}
          label="Chat"
          iconOn={<MessageSquare />}
          iconOff={<MessageSquare />}
          highlightOn
          badge={unreadChat}
        />
        <RoundToggle
          on={panel === 'people'}
          onClick={() => setPanel(panel === 'people' ? null : 'people')}
          label="People"
          iconOn={<Users />}
          iconOff={<Users />}
          highlightOn
          badge={room.isHost ? room.waiting.length : 0}
        />
        {room.isHost && (
          <>
            <RoundToggle
              on={panel === 'present'}
              onClick={() => setPanel(panel === 'present' ? null : 'present')}
              label="Present a deck"
              iconOn={<Presentation />}
              iconOff={<Presentation />}
              highlightOn
            />
            <RoundToggle
              on={panel === 'tala'}
              onClick={() => setPanel(panel === 'tala' ? null : 'tala')}
              label="Tala"
              iconOn={<Sparkles />}
              iconOff={<Sparkles />}
              highlightOn
              badge={room.poll?.open ? room.poll.results?.answered ?? 0 : 0}
            />
          </>
        )}
        <button type="button" onClick={leave} className="ml-2 flex items-center gap-1 rounded-full bg-gray-700 px-4 py-2.5 text-sm hover:bg-gray-600">
          <PhoneOff className="h-4 w-4" /> Leave
        </button>
        {room.isHost && (
          <button
            type="button"
            onClick={endClass}
            disabled={end.isPending}
            className="flex items-center gap-1 rounded-full bg-red-600 px-4 py-2.5 text-sm hover:bg-red-500 disabled:opacity-50"
          >
            End class
          </button>
        )}
      </footer>
    </div>
  )
}

// ─── Panels ──────────────────────────────────────────────────────────────────

const ChatPanel: React.FC<{ room: LiveRoom }> = ({ room }) => {
  const [text, setText] = useState('')
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight })
  }, [room.chat.length])

  const canPost = room.settings.chatEnabled || room.isHost

  return (
    <>
      <div className="flex items-center justify-between border-b border-gray-800 px-3 py-2">
        <h2 className="text-sm font-semibold">Class chat</h2>
        {room.isHost && (
          <label className="flex items-center gap-1 text-xs text-gray-400">
            <input type="checkbox" checked={room.settings.chatEnabled} onChange={e => room.updateSettings({ chatEnabled: e.target.checked })} />
            Students can chat
          </label>
        )}
      </div>
      <div ref={listRef} className="flex-1 space-y-2 overflow-y-auto p-3 text-sm">
        {room.chat.length === 0 && <p className="text-xs text-gray-500">No messages yet.</p>}
        {room.chat.map(m => (
          <div key={m.id}>
            <span className={clsx('font-medium', m.role === 'host' ? 'text-amber-300' : 'text-gray-200')}>{m.name}</span>{' '}
            <span className="text-xs text-gray-500">{new Date(m.at).toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' })}</span>
            <p className="whitespace-pre-wrap break-words text-gray-300">{m.text}</p>
          </div>
        ))}
      </div>
      <form
        className="border-t border-gray-800 p-2"
        onSubmit={e => {
          e.preventDefault()
          if (!text.trim()) return
          room.sendChat(text)
          setText('')
        }}
      >
        <input
          value={text}
          onChange={e => setText(e.target.value)}
          maxLength={500}
          disabled={!canPost}
          placeholder={canPost ? 'Message the class' : 'The teacher turned chat off'}
          className="w-full rounded-md border border-gray-700 bg-gray-800 px-3 py-2 text-sm text-white placeholder:text-gray-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
        />
      </form>
    </>
  )
}

const PeoplePanel: React.FC<{ room: LiveRoom; others: RoomParticipant[] }> = ({ room, others }) => (
  <div className="flex-1 overflow-y-auto">
    {room.isHost && (
      <div className="space-y-2 border-b border-gray-800 p-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">Waiting room ({room.waiting.length})</h2>
          {room.waiting.length > 1 && (
            <button type="button" className="text-xs text-primary-300 hover:underline" onClick={room.admitAll}>
              Admit all
            </button>
          )}
        </div>
        {room.waiting.map(w => (
          <div key={w.pid} className="flex items-center justify-between text-sm">
            <span className="truncate">{w.name}</span>
            <span className="flex gap-2">
              <button type="button" className="text-xs text-green-300 hover:underline" onClick={() => room.admit(w.pid)}>
                Admit
              </button>
              <button type="button" className="text-xs text-gray-400 hover:underline" onClick={() => room.deny(w.pid)}>
                Deny
              </button>
            </span>
          </div>
        ))}
        <div className="flex flex-wrap gap-3 pt-1 text-xs text-gray-400">
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={room.settings.waitingRoom} onChange={e => room.updateSettings({ waitingRoom: e.target.checked })} />
            Waiting room
          </label>
          <button type="button" className="flex items-center gap-1 hover:text-white" onClick={() => room.updateSettings({ locked: !room.settings.locked })}>
            {room.settings.locked ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
            {room.settings.locked ? 'Unlock class' : 'Lock class'}
          </button>
          <button type="button" className="flex items-center gap-1 hover:text-white" onClick={room.muteAll}>
            <MicOff className="h-3.5 w-3.5" /> Mute all
          </button>
        </div>
      </div>
    )}

    <div className="space-y-1 p-3">
      <h2 className="mb-1 text-sm font-semibold">In class ({others.length + 1})</h2>
      <PersonRow name={`${room.self?.name ?? 'You'} (you)`} participant={room.self ?? undefined} />
      {others.map(p => (
        <PersonRow key={p.pid} name={p.name} participant={p}>
          {room.isHost && p.role !== 'host' && (
            <span className="flex gap-1">
              {p.hand && (
                <IconButton title="Lower hand" onClick={() => room.lowerHand(p.pid)}>
                  <Hand className="h-3.5 w-3.5" />
                </IconButton>
              )}
              {p.media.audio && (
                <IconButton title="Mute" onClick={() => room.mute(p.pid, 'audio')}>
                  <MicOff className="h-3.5 w-3.5" />
                </IconButton>
              )}
              {p.media.video && (
                <IconButton title="Turn camera off" onClick={() => room.mute(p.pid, 'video')}>
                  <VideoOff className="h-3.5 w-3.5" />
                </IconButton>
              )}
              <IconButton
                title={room.settings.spotlight === p.pid ? 'Remove spotlight' : 'Spotlight'}
                onClick={() => room.updateSettings({ spotlight: room.settings.spotlight === p.pid ? null : p.pid })}
              >
                <Video className="h-3.5 w-3.5" />
              </IconButton>
              <IconButton
                title="Remove from class"
                onClick={() => window.confirm(`Remove ${p.name} from the class? They cannot rejoin.`) && room.remove(p.pid)}
              >
                <UserMinus className="h-3.5 w-3.5 text-red-300" />
              </IconButton>
            </span>
          )}
        </PersonRow>
      ))}
    </div>
  </div>
)

const PersonRow: React.FC<{ name: string; participant?: RoomParticipant; children?: React.ReactNode }> = ({ name, participant, children }) => (
  <div className="flex items-center justify-between gap-2 rounded px-1 py-1 text-sm hover:bg-gray-800">
    <span className="flex min-w-0 items-center gap-1.5">
      {participant?.hand && <Hand className="h-3.5 w-3.5 shrink-0 text-amber-300" />}
      <span className="truncate">{name}</span>
      {participant?.role === 'host' && <span className="text-xs text-amber-300">Teacher</span>}
    </span>
    <span className="flex items-center gap-2 text-gray-400">
      {participant && (participant.media.audio ? <Mic className="h-3.5 w-3.5" /> : <MicOff className="h-3.5 w-3.5" />)}
      {children}
    </span>
  </div>
)

const IconButton: React.FC<{ title: string; onClick: () => void; children: React.ReactNode }> = ({ title, onClick, children }) => (
  <button type="button" title={title} aria-label={title} onClick={onClick} className="rounded p-1 hover:bg-gray-700">
    {children}
  </button>
)

// ─── Media ───────────────────────────────────────────────────────────────────

const Tile: React.FC<{
  participant?: RoomParticipant
  stream?: MediaStream
  mirrored?: boolean
  large?: boolean
  label?: string
  selfMedia?: { audio: boolean; video: boolean }
}> = ({ participant, stream, mirrored, large, label, selfMedia }) => {
  const ref = useRef<HTMLVideoElement>(null)
  const videoOn = selfMedia ? selfMedia.video : Boolean(participant?.media.video)
  const audioOn = selfMedia ? selfMedia.audio : Boolean(participant?.media.audio)

  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream ?? null
  }, [stream])

  const name = label ?? participant?.name ?? ''
  const initials = (participant?.name ?? name)
    .split(' ')
    .map(s => s[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase()

  return (
    <div
      className={clsx(
        'relative flex min-h-0 items-center justify-center overflow-hidden rounded-lg bg-gray-800',
        large ? 'h-full' : 'aspect-video',
        participant?.hand && 'ring-2 ring-amber-400',
      )}
    >
      {stream && videoOn ? (
        <video ref={ref} autoPlay playsInline muted className={clsx('h-full w-full object-cover', mirrored && '-scale-x-100')} />
      ) : (
        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-gray-600 text-lg font-semibold">{initials || '?'}</div>
      )}
      <div className="absolute bottom-1 left-1 flex items-center gap-1 rounded bg-black/60 px-1.5 py-0.5 text-xs">
        {!audioOn && <MicOff className="h-3 w-3 text-red-300" />}
        {participant?.hand && <Hand className="h-3 w-3 text-amber-300" />}
        <span className="max-w-[10rem] truncate">{name}</span>
        {participant?.role === 'host' && !label && <span className="text-amber-300">· Teacher</span>}
      </div>
    </div>
  )
}

const StageVideo: React.FC<{ stream?: MediaStream; label: string }> = ({ stream, label }) => {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream ?? null
  }, [stream])
  return (
    <div className="relative h-full overflow-hidden rounded-lg bg-black">
      <video ref={ref} autoPlay playsInline muted className="h-full w-full object-contain" />
      <span className="absolute left-2 top-2 rounded bg-black/60 px-2 py-0.5 text-xs">{label}</span>
    </div>
  )
}

const RemoteAudio: React.FC<{ stream: MediaStream }> = ({ stream }) => {
  const ref = useRef<HTMLAudioElement>(null)
  useEffect(() => {
    if (!ref.current) return
    ref.current.srcObject = stream
    void ref.current.play().catch(() => undefined)
  }, [stream])
  return <audio ref={ref} autoPlay />
}

// ─── Small pieces ────────────────────────────────────────────────────────────

const RoundToggle: React.FC<{
  on: boolean
  onClick: () => void
  label: string
  iconOn: React.ReactNode
  iconOff: React.ReactNode
  /** For toggles where "on" is the notable state (hand, panels) rather than "off" (mic, camera). */
  highlightOn?: boolean
  badge?: number
}> = ({ on, onClick, label, iconOn, iconOff, highlightOn, badge }) => (
  <button
    type="button"
    title={label}
    aria-label={label}
    aria-pressed={on}
    onClick={onClick}
    className={clsx(
      'relative flex h-11 w-11 items-center justify-center rounded-full [&_svg]:h-5 [&_svg]:w-5',
      highlightOn
        ? on
          ? 'bg-primary-600 text-white'
          : 'bg-gray-700 text-white hover:bg-gray-600'
        : on
          ? 'bg-gray-700 text-white hover:bg-gray-600'
          : 'bg-red-600 text-white hover:bg-red-500',
    )}
  >
    {on ? iconOn : iconOff}
    {Boolean(badge) && (
      <span className="absolute -right-1 -top-1 rounded-full bg-red-500 px-1.5 text-[10px] font-semibold">{badge}</span>
    )}
  </button>
)

const Centered: React.FC<{ title: string; body?: string; action?: React.ReactNode }> = ({ title, body, action }) => (
  <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3 p-6 text-center">
    <h1 className="text-lg font-semibold text-gray-900 dark:text-white">{title}</h1>
    {body && <p className="max-w-md text-sm text-gray-500">{body}</p>}
    {action}
  </div>
)

const BackLink: React.FC = () => (
  <Link to="/live-classes" className="text-sm text-primary-600 hover:underline">
    Back to live classes
  </Link>
)

const LeaveLink: React.FC<{ onLeave: () => void }> = ({ onLeave }) => (
  <Link to="/live-classes" onClick={onLeave} className="text-sm text-gray-500 hover:underline">
    Leave
  </Link>
)

export default LiveClassRoom
