/**
 * The live-class room socket, with reconnect.
 *
 * Phones move between Wi-Fi and mobile data mid-class, so a dropped socket is
 * routine: it reconnects with backoff, and the room treats the newer
 * connection as the same person (it remembers who was admitted).
 *
 * A few closes are final and must not reconnect — the class ended, the teacher
 * removed or did not admit this person, or the same account opened the class
 * somewhere else.
 */
export type RoomCloseReason = 'ended' | 'removed' | 'replaced' | 'failed'

const FINAL_CODES: Record<number, RoomCloseReason> = {
  4000: 'replaced',
  4001: 'ended',
  4003: 'removed',
}

const MAX_FAILED_OPENS = 6

export interface RoomSocketHandlers {
  onMessage: (message: Record<string, unknown>) => void
  onOpen?: () => void
  onReconnecting?: () => void
  onClosed: (reason: RoomCloseReason) => void
}

export class RoomSocket {
  private ws: WebSocket | null = null
  private stopped = false
  private failedOpens = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null

  private readonly url: string
  private readonly handlers: RoomSocketHandlers

  constructor(url: string, handlers: RoomSocketHandlers) {
    this.url = url
    this.handlers = handlers
  }

  open() {
    if (this.stopped) return
    const ws = new WebSocket(this.url)
    this.ws = ws
    let opened = false

    ws.onopen = () => {
      opened = true
      this.failedOpens = 0
      this.handlers.onOpen?.()
      this.pingTimer = setInterval(() => this.send({ type: 'ping' }), 25_000)
    }

    ws.onmessage = event => {
      try {
        const message = JSON.parse(String(event.data))
        if (message && typeof message.type === 'string') this.handlers.onMessage(message)
      } catch {
        // Not ours.
      }
    }

    ws.onclose = event => {
      if (this.pingTimer) clearInterval(this.pingTimer)
      this.pingTimer = null
      if (this.ws !== ws || this.stopped) return

      const final = FINAL_CODES[event.code]
      if (final) {
        this.stopped = true
        this.handlers.onClosed(final)
        return
      }

      if (!opened) this.failedOpens++
      if (this.failedOpens >= MAX_FAILED_OPENS) {
        this.stopped = true
        this.handlers.onClosed('failed')
        return
      }

      this.handlers.onReconnecting?.()
      const delay = Math.min(10_000, 500 * 2 ** this.failedOpens)
      this.retryTimer = setTimeout(() => this.open(), delay)
    }
  }

  send(message: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message))
  }

  close() {
    this.stopped = true
    if (this.retryTimer) clearTimeout(this.retryTimer)
    if (this.pingTimer) clearInterval(this.pingTimer)
    try {
      this.ws?.close(1000, 'Leaving')
    } catch {
      // Already closed.
    }
    this.ws = null
  }
}
