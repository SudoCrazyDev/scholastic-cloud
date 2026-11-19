import { api } from '../lib/api'

/** One live class as the API presents it. */
export interface LiveClassSession {
  id: string
  subject_id: string
  title: string
  status: 'live' | 'ended'
  host_name: string | null
  started_at: string | null
  ended_at: string | null
  /** The room could not be read when the class ended, so attendance is incomplete. */
  attendance_missing: boolean
  attendance_count?: number
  my_role?: 'host' | 'student'
  deck_id?: string | null
  has_summary?: boolean
  replay_published?: boolean
}

export interface LiveClassSubject {
  id: string
  title: string
  section: string | null
  grade_level: string | null
  student_count: number
  live_session: LiveClassSession | null
}

export type LiveClassOverview =
  | { configured: boolean; role: 'teacher'; subjects: LiveClassSubject[]; recent: LiveClassSession[] }
  | { configured: boolean; role: 'student'; live: LiveClassSession[]; replays: LiveClassSession[] }

/** What the API hands back on join: where the room is, and the token for it. */
export interface LiveClassTicket {
  service: string
  socket: string
  token: string
  expires_in: number
  role: 'host' | 'student'
}

export interface LiveClassAttendanceRow {
  participant_type: 'user' | 'student'
  participant_id: string
  name: string
  role: 'host' | 'student'
  first_joined_at: string | null
  last_left_at: string | null
  seconds_present: number
  joins: number
}

export interface LiveClassAttendanceReport {
  session: LiveClassSession
  attendance: LiveClassAttendanceRow[]
  absent: { student_id: string; name: string }[]
}

interface Envelope<T> {
  success: boolean
  data: T
  message?: string
}

/**
 * Live classes — the API half (who may enter, attendance) and the edge half
 * (the room's SFU broker), which is reached with the ticket's own token rather
 * than through lib/api.
 */
class LiveClassService {
  async overview(): Promise<LiveClassOverview> {
    const response = await api.get<Envelope<LiveClassOverview>>('/live-classes')
    return response.data.data
  }

  async start(subjectId: string): Promise<LiveClassSession> {
    const response = await api.post<Envelope<LiveClassSession>>(`/subjects/${subjectId}/live-classes`)
    return response.data.data
  }

  async show(sessionId: string): Promise<LiveClassSession> {
    const response = await api.get<Envelope<LiveClassSession>>(`/live-classes/${sessionId}`)
    return response.data.data
  }

  async join(sessionId: string): Promise<{ session: LiveClassSession; ticket: LiveClassTicket }> {
    const response = await api.post<Envelope<{ session: LiveClassSession; ticket: LiveClassTicket }>>(
      `/live-classes/${sessionId}/join`,
    )
    return response.data.data
  }

  async end(sessionId: string): Promise<LiveClassSession> {
    const response = await api.post<Envelope<LiveClassSession>>(`/live-classes/${sessionId}/end`)
    return response.data.data
  }

  async attendance(sessionId: string): Promise<LiveClassAttendanceReport> {
    const response = await api.get<Envelope<LiveClassAttendanceReport>>(`/live-classes/${sessionId}/attendance`)
    return response.data.data
  }
}

export const liveClassService = new LiveClassService()

// ─── Decks, Tala in class, summary, replay ────────────────────────────────────

export interface DeckSlide {
  title: string
  bullets: string[]
  /** Speaker notes — what the teacher says, and what narration reads. Teacher only. */
  notes?: string
  audio_url?: string | null
}

export interface LiveDeck {
  id: string
  subject_id: string
  topic_id: string | null
  title: string
  slide_count: number
  narrated_count: number
  updated_at: string | null
  slides?: DeckSlide[]
}

export interface LiveDeckList {
  decks: LiveDeck[]
  lessons: { id: string; title: string; quarter: number | null }[]
  can_use_tala: boolean
}

export interface QuestionGroup {
  theme: string
  count: number
  examples: string[]
  suggested_answer: string
}

export interface QuickCheck {
  question: string
  choices: string[]
  correct: number
  explanation: string
}

export interface LiveReplay {
  session: Pick<LiveClassSession, 'id' | 'subject_id' | 'title' | 'status' | 'host_name' | 'started_at' | 'ended_at'>
  summary: string | null
  published: boolean
  deck: LiveDeck | null
  transcript_lines: number
  my_role: 'host' | 'student'
}

class LiveDeckService {
  async list(subjectId: string): Promise<LiveDeckList> {
    const response = await api.get<Envelope<LiveDeckList>>(`/subjects/${subjectId}/live-decks`)
    return response.data.data
  }

  async create(subjectId: string, payload: { title: string; slides?: DeckSlide[]; topic_id?: string | null }) {
    const response = await api.post<Envelope<LiveDeck>>(`/subjects/${subjectId}/live-decks`, payload)
    return response.data.data
  }

  /** Tala writes a deck. Can take most of a minute. */
  async generate(subjectId: string, payload: { topic_id?: string | null; instructions?: string; slide_count?: number }) {
    const response = await api.post<Envelope<LiveDeck>>(`/subjects/${subjectId}/live-decks/generate`, payload, {
      timeout: 180_000,
    })
    return response.data.data
  }

  async show(deckId: string): Promise<LiveDeck> {
    const response = await api.get<Envelope<LiveDeck>>(`/live-decks/${deckId}`)
    return response.data.data
  }

  async update(deckId: string, payload: { title?: string; slides?: DeckSlide[] }) {
    const response = await api.put<Envelope<LiveDeck>>(`/live-decks/${deckId}`, payload)
    return response.data.data
  }

  async destroy(deckId: string) {
    await api.delete(`/live-decks/${deckId}`)
  }

  async narrate(deckId: string, index: number): Promise<{ index: number; audio_url: string }> {
    const response = await api.post<Envelope<{ index: number; audio_url: string }>>(
      `/live-decks/${deckId}/slides/${index}/narrate`,
      undefined,
      { timeout: 90_000 },
    )
    return response.data.data
  }

  async groupQuestions(sessionId: string): Promise<{ groups: QuestionGroup[] }> {
    const response = await api.post<Envelope<{ groups: QuestionGroup[] }>>(
      `/live-classes/${sessionId}/assist`,
      { action: 'questions' },
      { timeout: 120_000 },
    )
    return response.data.data
  }

  async quickCheck(sessionId: string, payload: { focus?: string; slide?: { title: string; bullets: string[] } | null }) {
    const response = await api.post<Envelope<QuickCheck>>(
      `/live-classes/${sessionId}/assist`,
      { action: 'quick_check', ...payload },
      { timeout: 120_000 },
    )
    return response.data.data
  }

  async summarize(sessionId: string): Promise<string> {
    const response = await api.post<Envelope<{ summary: string }>>(`/live-classes/${sessionId}/summary`, undefined, {
      timeout: 180_000,
    })
    return response.data.data.summary
  }

  async replay(sessionId: string): Promise<LiveReplay> {
    const response = await api.get<Envelope<LiveReplay>>(`/live-classes/${sessionId}/replay`)
    return response.data.data
  }

  async updateReplay(sessionId: string, payload: { deck_id?: string | null; summary?: string | null; published?: boolean }) {
    const response = await api.put<Envelope<LiveReplay>>(`/live-classes/${sessionId}/replay`, payload)
    return response.data.data
  }
}

export const liveDeckService = new LiveDeckService()

/** A call to the room's edge API failed. */
export class LiveEdgeError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

/**
 * The room's SFU broker at the edge. Every call carries the join token; the
 * room checks that the caller is admitted and touches only their own session.
 */
export class LiveEdgeClient {
  private readonly ticket: LiveClassTicket

  constructor(ticket: LiveClassTicket) {
    this.ticket = ticket
  }

  private async request<T>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
    const response = await fetch(`${this.ticket.service}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.ticket.token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

    let payload: Envelope<T> | null = null
    try {
      payload = (await response.json()) as Envelope<T>
    } catch {
      payload = null
    }

    if (!response.ok || !payload?.success) {
      throw new LiveEdgeError(payload?.message || 'The live class service did not answer.', response.status)
    }

    return payload.data
  }

  iceServers() {
    return this.request<{ iceServers: RTCIceServer[] }>('/ice', 'GET').then(d => d.iceServers)
  }

  newSession() {
    return this.request<{ sessionId: string }>('/sfu/session', 'POST', {}).then(d => d.sessionId)
  }

  newTracks(body: SfuTracksRequest) {
    return this.request<SfuTracksResponse>('/sfu/tracks', 'POST', body)
  }

  renegotiate(sessionId: string, sessionDescription: RTCSessionDescriptionInit) {
    return this.request<unknown>('/sfu/renegotiate', 'POST', { sessionId, sessionDescription })
  }

  closeTracks(sessionId: string, mids: string[], sessionDescription?: RTCSessionDescriptionInit) {
    return this.request<unknown>('/sfu/close', 'POST', {
      sessionId,
      tracks: mids.map(mid => ({ mid })),
      ...(sessionDescription ? { sessionDescription } : {}),
      force: false,
    })
  }

  /** Host only: one chunk of the teacher's mic as WAV, returned as text. */
  async transcribe(wav: Blob): Promise<{ id: number; text: string; at: number } | { text: '' }> {
    const response = await fetch(`${this.ticket.service}/transcribe`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.ticket.token}`, 'Content-Type': 'audio/wav' },
      body: wav,
    })
    const payload = (await response.json().catch(() => null)) as Envelope<{ id: number; text: string; at: number }> | null
    if (!response.ok || !payload?.success) {
      throw new LiveEdgeError(payload?.message || 'Transcription failed.', response.status)
    }
    return payload.data
  }

  socketUrl() {
    return `${this.ticket.socket}?token=${encodeURIComponent(this.ticket.token)}`
  }
}

export interface SfuTrackRequest {
  location: 'local' | 'remote'
  mid?: string
  trackName: string
  sessionId?: string
}

export interface SfuTracksRequest {
  sessionId: string
  sessionDescription?: RTCSessionDescriptionInit
  tracks: SfuTrackRequest[]
}

export interface SfuTracksResponse {
  requiresImmediateRenegotiation?: boolean
  sessionDescription?: RTCSessionDescriptionInit
  tracks?: { mid?: string; trackName?: string; sessionId?: string; error?: { errorCode?: string; errorDescription?: string } }[]
}
