/**
 * One live class.
 *
 * Holds every socket in the class and is the only thing that decides, moment to
 * moment, who is in the room: the waiting room, admissions, removals, the lock.
 * It also brokers every Cloudflare Realtime SFU call, so a browser can publish
 * only into its own SFU session and pull only tracks published in this room.
 *
 * Who may *try* to enter is decided earlier, by Laravel, from the subject
 * roster; the token says so and the Worker has verified it before anything
 * reaches here (the claims arrive in X-Live-Claims, set by the Worker).
 *
 * Uses the WebSocket Hibernation API: per-socket state lives in the socket's
 * attachment, so it survives the object being evicted between messages.
 */
import { DurableObject } from 'cloudflare:workers'
import { closeTracks, iceServers, newSession, newTracks, renegotiate, sfuConfigured } from './sfu.js'

const MAX_CHAT_LENGTH = 500
const CHAT_HISTORY = 100
const CHAT_BURST = 5
const CHAT_WINDOW_MS = 10_000
const REACTIONS = new Set(['👍', '👏', '😂', '❤️', '😮', '🎉', '✋'])

// Ended rooms keep their attendance and chat for a while, then forget them.
// Laravel has the attendance by then; the chat transcript is not kept.
const RETAIN_AFTER_END_MS = 7 * 24 * 3600 * 1000

const DEFAULT_SETTINGS = {
  waitingRoom: true,
  locked: false,
  chatEnabled: true,
  spotlight: null,
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const ok = data => json({ success: true, data })
const fail = (message, status) => json({ success: false, message }, status)

function pidOf(claims) {
  return `${claims.participant_type}:${claims.participant_id}`
}

export class LiveRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.sql = ctx.storage.sql

    this.sql.exec(`CREATE TABLE IF NOT EXISTS attendance (
      pid TEXT PRIMARY KEY,
      participant_type TEXT NOT NULL,
      participant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      first_joined_at INTEGER,
      last_left_at INTEGER,
      seconds INTEGER NOT NULL DEFAULT 0,
      joins INTEGER NOT NULL DEFAULT 0
    )`)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS people (pid TEXT PRIMARY KEY, state TEXT NOT NULL)`)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS chat (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pid TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL,
      text TEXT NOT NULL, at INTEGER NOT NULL
    )`)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sfu_sessions (session_id TEXT PRIMARY KEY, pid TEXT NOT NULL)`)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sfu_tracks (
      session_id TEXT NOT NULL, mid TEXT NOT NULL, PRIMARY KEY (session_id, mid)
    )`)
    // The teacher's speech only. Students are never transcribed.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS transcript (
      id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, at INTEGER NOT NULL
    )`)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS poll_answers (
      poll_id TEXT NOT NULL, pid TEXT NOT NULL, choice INTEGER NOT NULL, PRIMARY KEY (poll_id, pid)
    )`)
  }

  // ─── HTTP entry (from the Worker only) ─────────────────────────────────────

  async fetch(request) {
    const url = new URL(request.url)
    const claims = this.claimsFrom(request)

    if (url.pathname === '/internal/end') return this.end()
    if (url.pathname === '/internal/attendance') return ok({ attendance: this.attendanceRows(Date.now()) })
    if (url.pathname === '/internal/transcript') {
      return ok({ transcript: this.transcriptLines(), chat: this.chatHistory() })
    }

    if (!claims) return fail('Unauthorized', 401)

    if (await this.ended()) return fail('This class has ended.', 410)

    switch (url.pathname) {
      case '/connect':
        return this.connect(request, claims)
      case '/ice':
        return ok({ iceServers: await iceServers(this.env) })
      case '/sfu/session':
        return this.sfuSession(claims)
      case '/sfu/tracks':
        return this.sfuTracks(claims, await this.body(request))
      case '/sfu/renegotiate':
        return this.sfuRenegotiate(claims, await this.body(request))
      case '/sfu/close':
        return this.sfuClose(claims, await this.body(request))
      case '/transcribe':
        return this.transcribe(request, claims)
      default:
        return fail('Not found', 404)
    }
  }

  claimsFrom(request) {
    try {
      const raw = request.headers.get('X-Live-Claims')
      return raw ? JSON.parse(raw) : null
    } catch {
      return null
    }
  }

  async body(request) {
    try {
      return await request.json()
    } catch {
      return {}
    }
  }

  // ─── Joining ───────────────────────────────────────────────────────────────

  async connect(request, claims) {
    if (request.headers.get('Upgrade') !== 'websocket') return fail('Expected a WebSocket', 426)

    const pid = pidOf(claims)
    const isHost = claims.role === 'host'
    const settings = await this.settings()
    const standing = this.standing(pid)

    if (!isHost && standing === 'removed') return fail('You were removed from this class.', 403)

    // A locked room takes back the people it already let in, and nobody new.
    if (!isHost && settings.locked && standing !== 'admitted') return fail('This class is locked.', 423)

    // Same person, second tab or a reconnect: the newer connection wins.
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment()
      if (att?.pid === pid) {
        this.leave(ws, att, Date.now())
        this.safeClose(ws, 4000, 'Opened elsewhere')
      }
    }

    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)

    const admitted = isHost || standing === 'admitted' || !settings.waitingRoom
    const att = {
      pid,
      type: claims.participant_type,
      id: String(claims.participant_id),
      name: String(claims.name || 'Unknown').slice(0, 120),
      role: isHost ? 'host' : 'student',
      status: admitted ? 'admitted' : 'waiting',
      admittedAt: null,
      sfuSessionId: null,
      tracks: { audio: null, video: null, screen: null },
      media: { audio: false, video: false, screen: false },
      hand: false,
      chatTimes: [],
    }

    this.ctx.acceptWebSocket(server, [pid])
    server.serializeAttachment(att)

    if (admitted) {
      await this.admit(server, att, Date.now(), { announce: true })
    } else {
      this.send(server, { type: 'waiting', settings: this.publicSettings(settings) })
      this.toHosts({ type: 'waiting_list', waiting: this.waitingList() })
    }

    return new Response(null, { status: 101, webSocket: client })
  }

  /** Move a socket into the room proper, start their attendance clock, and tell everyone. */
  async admit(ws, att, now, { announce }) {
    att.status = 'admitted'
    att.admittedAt = now
    ws.serializeAttachment(att)

    this.setStanding(att.pid, 'admitted')
    this.sql.exec(
      `INSERT INTO attendance (pid, participant_type, participant_id, name, role, first_joined_at, joins)
       VALUES (?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(pid) DO UPDATE SET joins = joins + 1, name = excluded.name,
         first_joined_at = COALESCE(attendance.first_joined_at, excluded.first_joined_at)`,
      att.pid, att.type, att.id, att.name, att.role, now,
    )

    const settings = await this.settings()
    this.send(ws, {
      type: 'state',
      self: this.publicView(att),
      participants: this.admitted().filter(p => p.pid !== att.pid).map(p => this.publicView(p)),
      waiting: att.role === 'host' ? this.waitingList() : [],
      settings: this.publicSettings(settings),
      chat: this.chatHistory(),
      sfu: sfuConfigured(this.env),
      transcription: Boolean(this.env.AI),
      presentation: this.presentationFor(att.role, await this.ctx.storage.get('presentation')),
      poll: this.pollFor(att, await this.ctx.storage.get('poll')),
      transcript: att.role === 'host' ? this.transcriptLines().slice(-50) : [],
    })

    if (announce) this.broadcast({ type: 'participant_joined', participant: this.publicView(att) }, att.pid)
    this.toHosts({ type: 'waiting_list', waiting: this.waitingList() })
  }

  /** Stop someone's attendance clock. The socket itself is closed by the caller. */
  leave(ws, att, now) {
    if (!att) return
    if (att.status === 'admitted' && att.admittedAt) {
      const seconds = Math.max(0, Math.round((now - att.admittedAt) / 1000))
      this.sql.exec(
        `UPDATE attendance SET seconds = seconds + ?, last_left_at = ? WHERE pid = ?`,
        seconds, now, att.pid,
      )
    }
    att.status = 'gone'
    att.admittedAt = null
    try {
      ws.serializeAttachment(att)
    } catch {
      // Already closed.
    }
  }

  // ─── Socket events ─────────────────────────────────────────────────────────

  async webSocketMessage(ws, raw) {
    const att = ws.deserializeAttachment()
    if (!att || att.status === 'gone') return

    let msg
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw))
    } catch {
      return
    }
    if (!msg || typeof msg.type !== 'string') return

    if (msg.type === 'ping') return this.send(ws, { type: 'pong', at: Date.now() })

    // Someone in the waiting room can do nothing but wait.
    if (att.status !== 'admitted') return

    switch (msg.type) {
      case 'media':
        return this.onMedia(ws, att, msg)
      case 'chat':
        return this.onChat(ws, att, msg)
      case 'hand':
        att.hand = Boolean(msg.raised)
        ws.serializeAttachment(att)
        return this.broadcast({ type: 'participant_updated', participant: this.publicView(att) })
      case 'reaction':
        if (!REACTIONS.has(msg.emoji)) return
        return this.broadcast({ type: 'reaction', pid: att.pid, name: att.name, emoji: msg.emoji })
      case 'poll_answer':
        return this.onPollAnswer(ws, att, msg)
    }

    if (att.role !== 'host') return

    switch (msg.type) {
      case 'admit':
        return this.hostAdmit(msg.pid)
      case 'admit_all':
        return this.hostAdmitAll()
      case 'deny':
        return this.hostDeny(msg.pid)
      case 'remove':
        return this.hostRemove(msg.pid)
      case 'mute':
        return this.hostMute(msg.pid, msg.kind === 'video' ? 'video' : 'audio')
      case 'mute_all':
        return this.hostMuteAll()
      case 'lower_hand':
        return this.hostLowerHand(msg.pid)
      case 'settings':
        return this.hostSettings(msg)
      case 'present':
        return this.hostPresent(msg)
      case 'slide':
        return this.hostSlide(msg)
      case 'stop_presenting':
        await this.ctx.storage.delete('presentation')
        return this.broadcast({ type: 'presentation', presentation: null })
      case 'poll_start':
        return this.hostPollStart(msg)
      case 'poll_end':
        return this.hostPollEnd()
    }
  }

  // ─── Presenting a deck ─────────────────────────────────────────────────────

  /**
   * The deck travels as data over this socket, never as video: a few kilobytes
   * once, then a slide index. Speaker notes stay with the teacher.
   */
  async hostPresent(msg) {
    const deck = msg.deck
    if (!deck || !Array.isArray(deck.slides) || !deck.slides.length) return

    const slides = deck.slides.slice(0, 80).map(s => ({
      title: String(s?.title ?? '').slice(0, 200),
      bullets: (Array.isArray(s?.bullets) ? s.bullets : []).slice(0, 12).map(b => String(b).slice(0, 300)),
      notes: String(s?.notes ?? '').slice(0, 4000),
      image_url: typeof s?.image_url === 'string' && /^https:\/\//.test(s.image_url) ? s.image_url : null,
    }))

    const presentation = {
      deckId: String(deck.id ?? ''),
      title: String(deck.title ?? '').slice(0, 200),
      slides,
      index: 0,
    }
    await this.ctx.storage.put('presentation', presentation)

    for (const { ws, att } of this.entries()) {
      if (att.status === 'admitted') {
        this.send(ws, { type: 'presentation', presentation: this.presentationFor(att.role, presentation) })
      }
    }
  }

  async hostSlide(msg) {
    const presentation = await this.ctx.storage.get('presentation')
    if (!presentation) return
    const index = Math.max(0, Math.min(presentation.slides.length - 1, Number(msg.index) | 0))
    presentation.index = index
    await this.ctx.storage.put('presentation', presentation)
    this.broadcast({ type: 'slide', index })
  }

  presentationFor(role, presentation) {
    if (!presentation) return null
    if (role === 'host') return presentation
    return { ...presentation, slides: presentation.slides.map(({ notes, ...rest }) => rest) }
  }

  // ─── Live checks (polls) ───────────────────────────────────────────────────

  /**
   * A question put to the class right now. Students see the choices but not the
   * answer; the teacher sees the tally fill in. Answers are kept per person so a
   * changed answer replaces, never adds.
   */
  async hostPollStart(msg) {
    const p = msg.poll
    const choices = (Array.isArray(p?.choices) ? p.choices : []).slice(0, 6).map(c => String(c).slice(0, 200))
    const question = String(p?.question ?? '').trim().slice(0, 500)
    if (!question || choices.length < 2) return

    const correct = Number.isInteger(p.correct) && p.correct >= 0 && p.correct < choices.length ? p.correct : null
    const poll = { id: crypto.randomUUID(), question, choices, correct, open: true, startedAt: Date.now() }
    await this.ctx.storage.put('poll', poll)

    for (const { ws, att } of this.entries()) {
      if (att.status === 'admitted') this.send(ws, { type: 'poll', poll: this.pollFor(att, poll) })
    }
  }

  async onPollAnswer(ws, att, msg) {
    const poll = await this.ctx.storage.get('poll')
    if (!poll?.open || msg.pollId !== poll.id || att.role === 'host') return
    const choice = Number(msg.choice)
    if (!Number.isInteger(choice) || choice < 0 || choice >= poll.choices.length) return

    this.sql.exec(`INSERT OR REPLACE INTO poll_answers (poll_id, pid, choice) VALUES (?, ?, ?)`, poll.id, att.pid, choice)
    this.send(ws, { type: 'poll_answered', pollId: poll.id, choice })
    this.toHosts({ type: 'poll_results', results: this.pollResults(poll) })
  }

  async hostPollEnd() {
    const poll = await this.ctx.storage.get('poll')
    if (!poll?.open) return
    poll.open = false
    await this.ctx.storage.put('poll', poll)

    const results = this.pollResults(poll)
    for (const { ws, att } of this.entries()) {
      if (att.status !== 'admitted') continue
      this.send(ws, {
        type: 'poll_closed',
        poll: this.pollFor(att, poll),
        results,
        mine: this.myAnswer(poll.id, att.pid),
      })
    }
  }

  pollResults(poll) {
    const counts = poll.choices.map(() => 0)
    for (const row of this.sql.exec(`SELECT choice, COUNT(*) AS n FROM poll_answers WHERE poll_id = ? GROUP BY choice`, poll.id).toArray()) {
      if (row.choice < counts.length) counts[row.choice] = row.n
    }
    const students = this.admitted().filter(a => a.role !== 'host').length
    return { pollId: poll.id, counts, answered: counts.reduce((a, b) => a + b, 0), students }
  }

  myAnswer(pollId, pid) {
    return this.sql.exec(`SELECT choice FROM poll_answers WHERE poll_id = ? AND pid = ?`, pollId, pid).toArray()[0]?.choice ?? null
  }

  /** The poll as one person may see it: the answer only for the teacher, or once closed. */
  pollFor(att, poll) {
    if (!poll) return null
    const view = { id: poll.id, question: poll.question, choices: poll.choices, open: poll.open }
    if (att.role === 'host' || !poll.open) view.correct = poll.correct
    if (att.role === 'host') view.results = this.pollResults(poll)
    else view.mine = this.myAnswer(poll.id, att.pid)
    return view
  }

  // ─── Transcript (teacher only) ─────────────────────────────────────────────

  /**
   * One chunk of the teacher's microphone, as 16 kHz mono WAV, turned into text
   * with Workers AI Whisper. Only the host may send audio here: students —
   * minors — are never transcribed.
   */
  async transcribe(request, claims) {
    if (claims.role !== 'host') return fail('Only the teacher is transcribed.', 403)
    if (!this.env.AI) return fail('Transcription is not configured.', 503)
    if (!this.admittedSocket(pidOf(claims))) return fail('Not in the room.', 403)

    const audio = await request.arrayBuffer()
    if (audio.byteLength < 1000) return ok({ text: '' })
    if (audio.byteLength > 2_000_000) return fail('Audio chunk too large.', 413)

    let text = ''
    try {
      const result = await this.env.AI.run('@cf/openai/whisper-large-v3-turbo', {
        audio: bytesToBase64(new Uint8Array(audio)),
        task: 'transcribe',
        vad_filter: true,
      })
      text = String(result?.text ?? '').trim()
    } catch (e) {
      return fail('Transcription failed.', 502)
    }

    if (!text) return ok({ text: '' })

    const at = Date.now()
    const row = this.sql.exec(`INSERT INTO transcript (text, at) VALUES (?, ?) RETURNING id`, text, at).one()
    const line = { id: row.id, text, at }
    this.toHosts({ type: 'transcript', line })
    return ok(line)
  }

  transcriptLines() {
    return this.sql.exec(`SELECT id, text, at FROM transcript ORDER BY id`).toArray()
  }

  async webSocketClose(ws, code, reason) {
    this.onGone(ws)
    this.safeClose(ws, 1000, 'Bye')
  }

  async webSocketError(ws) {
    this.onGone(ws)
  }

  onGone(ws) {
    const att = ws.deserializeAttachment()
    if (!att || att.status === 'gone') return

    const wasAdmitted = att.status === 'admitted'
    this.leave(ws, att, Date.now())

    if (wasAdmitted) this.broadcast({ type: 'participant_left', pid: att.pid }, att.pid)
    else this.toHosts({ type: 'waiting_list', waiting: this.waitingList() })
  }

  // ─── Participant actions ───────────────────────────────────────────────────

  onMedia(ws, att, msg) {
    // A reconnected socket starts with no SFU session on it; the client names
    // the one it still holds, and it is taken only if the room issued it to them.
    if (typeof msg.sfuSessionId === 'string' && this.ownsSession(att.pid, msg.sfuSessionId)) {
      att.sfuSessionId = msg.sfuSessionId
    }
    for (const kind of ['audio', 'video', 'screen']) {
      if (msg.media && typeof msg.media[kind] === 'boolean') att.media[kind] = msg.media[kind]
      if (msg.tracks && kind in msg.tracks) {
        const name = msg.tracks[kind]
        att.tracks[kind] = typeof name === 'string' && name.length <= 128 ? name : null
      }
    }
    ws.serializeAttachment(att)
    this.broadcast({ type: 'participant_updated', participant: this.publicView(att) })
  }

  async onChat(ws, att, msg) {
    const settings = await this.settings()
    if (!settings.chatEnabled && att.role !== 'host') {
      return this.send(ws, { type: 'error', message: 'The teacher has turned chat off.' })
    }

    const text = String(msg.text ?? '').trim().slice(0, MAX_CHAT_LENGTH)
    if (!text) return

    const now = Date.now()
    att.chatTimes = (att.chatTimes || []).filter(t => now - t < CHAT_WINDOW_MS)
    if (att.chatTimes.length >= CHAT_BURST) {
      return this.send(ws, { type: 'error', message: 'Slow down a little.' })
    }
    att.chatTimes.push(now)
    ws.serializeAttachment(att)

    const row = this.sql
      .exec(`INSERT INTO chat (pid, name, role, text, at) VALUES (?, ?, ?, ?, ?) RETURNING id`,
        att.pid, att.name, att.role, text, now)
      .one()
    this.sql.exec(`DELETE FROM chat WHERE id <= ?`, row.id - CHAT_HISTORY)

    this.broadcast({
      type: 'chat',
      message: { id: row.id, pid: att.pid, name: att.name, role: att.role, text, at: now },
    })
  }

  // ─── Host actions ──────────────────────────────────────────────────────────

  async hostAdmit(pid) {
    const now = Date.now()
    for (const { ws, att } of this.entries()) {
      if (att.pid === pid && att.status === 'waiting') await this.admit(ws, att, now, { announce: true })
    }
  }

  async hostAdmitAll() {
    const now = Date.now()
    for (const { ws, att } of this.entries()) {
      if (att.status === 'waiting') await this.admit(ws, att, now, { announce: true })
    }
  }

  hostDeny(pid) {
    for (const { ws, att } of this.entries()) {
      if (att.pid === pid && att.status === 'waiting') {
        this.send(ws, { type: 'denied' })
        this.leave(ws, att, Date.now())
        this.safeClose(ws, 4003, 'Not admitted')
      }
    }
    this.toHosts({ type: 'waiting_list', waiting: this.waitingList() })
  }

  async hostRemove(pid) {
    let removedSomeone = false
    for (const { ws, att } of this.entries()) {
      if (att.pid !== pid || att.role === 'host') continue
      removedSomeone = true
      this.send(ws, { type: 'removed' })
      this.leave(ws, att, Date.now())
      this.safeClose(ws, 4003, 'Removed')
    }
    if (!removedSomeone) return

    this.setStanding(pid, 'removed')
    await this.forceCloseTracksOf(pid)
    this.broadcast({ type: 'participant_left', pid })
  }

  hostMute(pid, kind) {
    for (const { ws, att } of this.entries()) {
      if (att.pid !== pid || att.role === 'host' || att.status !== 'admitted') continue
      att.media[kind] = false
      ws.serializeAttachment(att)
      this.send(ws, { type: 'force_mute', kind })
      this.broadcast({ type: 'participant_updated', participant: this.publicView(att) })
    }
  }

  hostMuteAll() {
    for (const { ws, att } of this.entries()) {
      if (att.role === 'host' || att.status !== 'admitted') continue
      att.media.audio = false
      ws.serializeAttachment(att)
      this.send(ws, { type: 'force_mute', kind: 'audio' })
      this.broadcast({ type: 'participant_updated', participant: this.publicView(att) })
    }
  }

  hostLowerHand(pid) {
    for (const { ws, att } of this.entries()) {
      if (att.pid !== pid) continue
      att.hand = false
      ws.serializeAttachment(att)
      this.broadcast({ type: 'participant_updated', participant: this.publicView(att) })
    }
  }

  async hostSettings(msg) {
    const settings = await this.settings()
    if (typeof msg.waitingRoom === 'boolean') settings.waitingRoom = msg.waitingRoom
    if (typeof msg.locked === 'boolean') settings.locked = msg.locked
    if (typeof msg.chatEnabled === 'boolean') settings.chatEnabled = msg.chatEnabled
    if ('spotlight' in msg) settings.spotlight = typeof msg.spotlight === 'string' ? msg.spotlight : null
    await this.ctx.storage.put('settings', settings)

    this.broadcast({ type: 'settings', settings: this.publicSettings(settings) })

    // Turning the waiting room off lets in whoever was already waiting.
    if (!settings.waitingRoom) await this.hostAdmitAll()
  }

  // ─── Ending ────────────────────────────────────────────────────────────────

  async end() {
    const now = Date.now()

    if (!(await this.ended())) {
      await this.ctx.storage.put('ended', now)

      for (const { ws, att } of this.entries()) {
        this.send(ws, { type: 'ended' })
        this.leave(ws, att, now)
        this.safeClose(ws, 4001, 'Class ended')
      }

      for (const { pid } of this.sql.exec(`SELECT DISTINCT pid FROM sfu_sessions`).toArray()) {
        await this.forceCloseTracksOf(pid)
      }

      await this.ctx.storage.setAlarm(now + RETAIN_AFTER_END_MS)
    }

    return ok({ attendance: this.attendanceRows(now), transcript: this.transcriptLines() })
  }

  async alarm() {
    await this.ctx.storage.deleteAll()
  }

  async ended() {
    return Boolean(await this.ctx.storage.get('ended'))
  }

  /** Attendance as Laravel stores it, counting the open segment of anyone still in. */
  attendanceRows(now) {
    const open = new Map()
    for (const { att } of this.entries()) {
      if (att.status === 'admitted' && att.admittedAt) open.set(att.pid, Math.round((now - att.admittedAt) / 1000))
    }

    return this.sql.exec(`SELECT * FROM attendance ORDER BY role, name`).toArray().map(row => ({
      participant_type: row.participant_type,
      participant_id: row.participant_id,
      name: row.name,
      role: row.role,
      first_joined_at: row.first_joined_at,
      last_left_at: open.has(row.pid) ? now : row.last_left_at,
      seconds_present: row.seconds + (open.get(row.pid) ?? 0),
      joins: row.joins,
      in_room: open.has(row.pid),
    }))
  }

  // ─── SFU brokering ─────────────────────────────────────────────────────────

  /** The live, admitted socket for this person, or null. */
  admittedSocket(pid) {
    for (const entry of this.entries()) {
      if (entry.att.pid === pid && entry.att.status === 'admitted') return entry
    }
    return null
  }

  ownsSession(pid, sessionId) {
    if (typeof sessionId !== 'string') return false
    const row = this.sql.exec(`SELECT pid FROM sfu_sessions WHERE session_id = ?`, sessionId).toArray()[0]
    return row?.pid === pid
  }

  async sfuSession(claims) {
    if (!sfuConfigured(this.env)) return fail('Video is not configured.', 503)

    const pid = pidOf(claims)
    const entry = this.admittedSocket(pid)
    if (!entry) return fail('Not in the room.', 403)

    const result = await newSession(this.env)
    if (!result.ok || !result.data?.sessionId) return fail('Could not start video.', 502)

    this.sql.exec(`INSERT OR REPLACE INTO sfu_sessions (session_id, pid) VALUES (?, ?)`, result.data.sessionId, pid)
    entry.att.sfuSessionId = result.data.sessionId
    entry.ws.serializeAttachment(entry.att)

    return ok({ sessionId: result.data.sessionId })
  }

  async sfuTracks(claims, body) {
    const pid = pidOf(claims)
    if (!this.admittedSocket(pid)) return fail('Not in the room.', 403)
    if (!this.ownsSession(pid, body.sessionId)) return fail('Not your session.', 403)

    const tracks = Array.isArray(body.tracks) ? body.tracks.slice(0, 64) : []
    if (!tracks.length) return fail('No tracks.', 422)

    // A remote track may only come from someone admitted into this same room.
    const admittedPids = new Set(this.admitted().map(a => a.pid))
    for (const track of tracks) {
      if (track.location === 'local') {
        if (typeof track.trackName !== 'string' || typeof track.mid !== 'string') return fail('Bad track.', 422)
        continue
      }
      if (track.location !== 'remote' || typeof track.sessionId !== 'string' || typeof track.trackName !== 'string') {
        return fail('Bad track.', 422)
      }
      const owner = this.sql.exec(`SELECT pid FROM sfu_sessions WHERE session_id = ?`, track.sessionId).toArray()[0]
      if (!owner || !admittedPids.has(owner.pid)) return fail('That track is not in this room.', 403)
    }

    const payload = { tracks: tracks.map(t => this.cleanTrack(t)) }
    if (body.sessionDescription) payload.sessionDescription = body.sessionDescription

    const result = await newTracks(this.env, body.sessionId, payload)
    if (!result.ok) return fail('Video request failed.', 502)

    for (const track of result.data?.tracks ?? []) {
      if (track?.mid) this.sql.exec(`INSERT OR IGNORE INTO sfu_tracks (session_id, mid) VALUES (?, ?)`, body.sessionId, track.mid)
    }

    return ok(result.data)
  }

  async sfuRenegotiate(claims, body) {
    const pid = pidOf(claims)
    if (!this.admittedSocket(pid)) return fail('Not in the room.', 403)
    if (!this.ownsSession(pid, body.sessionId)) return fail('Not your session.', 403)
    if (!body.sessionDescription) return fail('No description.', 422)

    const result = await renegotiate(this.env, body.sessionId, { sessionDescription: body.sessionDescription })
    if (!result.ok) return fail('Video request failed.', 502)
    return ok(result.data)
  }

  async sfuClose(claims, body) {
    const pid = pidOf(claims)
    if (!this.ownsSession(pid, body.sessionId)) return fail('Not your session.', 403)

    const tracks = (Array.isArray(body.tracks) ? body.tracks : [])
      .filter(t => typeof t?.mid === 'string')
      .map(t => ({ mid: t.mid }))
    if (!tracks.length) return fail('No tracks.', 422)

    const payload = { tracks, force: Boolean(body.force) }
    if (body.sessionDescription) payload.sessionDescription = body.sessionDescription

    const result = await closeTracks(this.env, body.sessionId, payload)
    if (!result.ok) return fail('Video request failed.', 502)

    for (const t of tracks) this.sql.exec(`DELETE FROM sfu_tracks WHERE session_id = ? AND mid = ?`, body.sessionId, t.mid)
    return ok(result.data)
  }

  /**
   * Stop media flowing to and from someone the room no longer holds — removed,
   * or the class ended. Best effort: a session the SFU has already dropped is fine.
   */
  async forceCloseTracksOf(pid) {
    if (!sfuConfigured(this.env)) return
    const sessions = this.sql.exec(`SELECT session_id FROM sfu_sessions WHERE pid = ?`, pid).toArray()
    for (const { session_id: sessionId } of sessions) {
      const mids = this.sql.exec(`SELECT mid FROM sfu_tracks WHERE session_id = ?`, sessionId).toArray()
      if (mids.length) {
        try {
          await closeTracks(this.env, sessionId, { tracks: mids.map(m => ({ mid: m.mid })), force: true })
        } catch {
          // Gone already.
        }
      }
      this.sql.exec(`DELETE FROM sfu_tracks WHERE session_id = ?`, sessionId)
      this.sql.exec(`DELETE FROM sfu_sessions WHERE session_id = ?`, sessionId)
    }
  }

  cleanTrack(t) {
    return t.location === 'local'
      ? { location: 'local', mid: t.mid, trackName: t.trackName }
      : { location: 'remote', sessionId: t.sessionId, trackName: t.trackName, ...(t.mid ? { mid: t.mid } : {}) }
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  entries() {
    const out = []
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment()
      if (att && att.status !== 'gone') out.push({ ws, att })
    }
    return out
  }

  admitted() {
    return this.entries().filter(e => e.att.status === 'admitted').map(e => e.att)
  }

  waitingList() {
    return this.entries()
      .filter(e => e.att.status === 'waiting')
      .map(e => ({ pid: e.att.pid, name: e.att.name }))
  }

  standing(pid) {
    return this.sql.exec(`SELECT state FROM people WHERE pid = ?`, pid).toArray()[0]?.state ?? null
  }

  setStanding(pid, state) {
    this.sql.exec(`INSERT OR REPLACE INTO people (pid, state) VALUES (?, ?)`, pid, state)
  }

  chatHistory() {
    return this.sql
      .exec(`SELECT id, pid, name, role, text, at FROM chat ORDER BY id DESC LIMIT 50`)
      .toArray()
      .reverse()
  }

  async settings() {
    return { ...DEFAULT_SETTINGS, ...((await this.ctx.storage.get('settings')) || {}) }
  }

  publicSettings(settings) {
    return {
      waitingRoom: settings.waitingRoom,
      locked: settings.locked,
      chatEnabled: settings.chatEnabled,
      spotlight: settings.spotlight,
    }
  }

  publicView(att) {
    return {
      pid: att.pid,
      name: att.name,
      role: att.role,
      media: att.media,
      tracks: att.tracks,
      sfuSessionId: att.sfuSessionId,
      hand: att.hand,
    }
  }

  send(ws, message) {
    try {
      ws.send(JSON.stringify(message))
    } catch {
      // Closed between lookup and send.
    }
  }

  /** To everyone admitted, optionally skipping one person. */
  broadcast(message, exceptPid = null) {
    const payload = JSON.stringify(message)
    for (const { ws, att } of this.entries()) {
      if (att.status !== 'admitted' || att.pid === exceptPid) continue
      try {
        ws.send(payload)
      } catch {
        // Closed.
      }
    }
  }

  toHosts(message) {
    for (const { ws, att } of this.entries()) {
      if (att.role === 'host' && att.status === 'admitted') this.send(ws, message)
    }
  }

  safeClose(ws, code, reason) {
    try {
      ws.close(code, reason)
    } catch {
      // Already closed.
    }
  }
}

function bytesToBase64(bytes) {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}
