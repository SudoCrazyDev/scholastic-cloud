import type { LiveEdgeClient } from '../../services/liveClassService'

/**
 * One browser's connection to Cloudflare Realtime SFU, brokered by the room.
 *
 * A single RTCPeerConnection carries everything: our own audio, camera and
 * screen going up, and whatever we choose to pull coming down. The SFU is the
 * other end of every negotiation, so each change is a short offer/answer with
 * it rather than with any other person in the class.
 *
 * Every negotiation runs through one queue. Two at once on one peer connection
 * corrupts its state, and a class produces bursts — five people turning their
 * cameras on in the same second.
 *
 * Turning a camera off swaps the sender's track for null instead of tearing the
 * track down, so the name others pull stays the same and nothing renegotiates.
 */
export type PublishKind = 'audio' | 'video' | 'screen'

const BITRATE: Record<PublishKind, number | undefined> = {
  audio: undefined,
  // 360p is the target on school and mobile networks; see the module doc for
  // what this does to the bill.
  video: 450_000,
  screen: 1_200_000,
}

export class SfuClient {
  readonly pc: RTCPeerConnection
  private sessionId: string | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private senders = new Map<PublishKind, RTCRtpTransceiver>()
  private closed = false
  private readonly edge: LiveEdgeClient

  constructor(edge: LiveEdgeClient, iceServers: RTCIceServer[]) {
    this.edge = edge
    this.pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' })
  }

  get session(): string | null {
    return this.sessionId
  }

  async connect(): Promise<string> {
    this.sessionId = await this.edge.newSession()
    return this.sessionId
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job)
    this.queue = run.catch(() => undefined)
    return run
  }

  /** Has this kind been published (even with no track in it right now)? */
  isPublished(kind: PublishKind): boolean {
    return this.senders.has(kind)
  }

  /**
   * Publish a sender under a fixed track name. `track` may be null: the slot
   * exists from the start, and swapping a real track in later costs nothing.
   */
  publish(kind: PublishKind, track: MediaStreamTrack | null): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed || !this.sessionId) return

      const existing = this.senders.get(kind)
      if (existing) {
        await existing.sender.replaceTrack(track)
        return
      }

      const mediaKind = kind === 'audio' ? 'audio' : 'video'
      const maxBitrate = BITRATE[kind]
      const transceiver = this.pc.addTransceiver(track ?? mediaKind, {
        direction: 'sendonly',
        sendEncodings: maxBitrate ? [{ maxBitrate }] : undefined,
      })
      if (kind === 'screen' && track) track.contentHint = 'detail'

      const offer = await this.pc.createOffer()
      await this.pc.setLocalDescription(offer)

      const result = await this.edge.newTracks({
        sessionId: this.sessionId,
        sessionDescription: { type: 'offer', sdp: offer.sdp },
        tracks: [{ location: 'local', mid: transceiver.mid ?? '', trackName: kind }],
      })

      if (!result.sessionDescription) throw new Error('The SFU did not answer the publish.')
      await this.pc.setRemoteDescription(result.sessionDescription)
      this.senders.set(kind, transceiver)
    })
  }

  /** Swap what a published slot is sending. null sends nothing. */
  async setTrack(kind: PublishKind, track: MediaStreamTrack | null): Promise<void> {
    if (!this.senders.has(kind)) return this.publish(kind, track)
    await this.enqueue(async () => {
      await this.senders.get(kind)?.sender.replaceTrack(track)
    })
  }

  /** Pull one track someone else published in this room. */
  pull(remoteSessionId: string, trackName: string): Promise<{ mid: string; track: MediaStreamTrack }> {
    return this.enqueue(async () => {
      if (this.closed || !this.sessionId) throw new Error('Not connected.')

      const result = await this.edge.newTracks({
        sessionId: this.sessionId,
        tracks: [{ location: 'remote', sessionId: remoteSessionId, trackName }],
      })

      const info = result.tracks?.[0]
      if (!info || info.error || !info.mid) {
        throw new Error(info?.error?.errorDescription || 'That track is not available.')
      }

      if (result.requiresImmediateRenegotiation && result.sessionDescription) {
        await this.pc.setRemoteDescription(result.sessionDescription)
        const answer = await this.pc.createAnswer()
        await this.pc.setLocalDescription(answer)
        await this.edge.renegotiate(this.sessionId, { type: 'answer', sdp: answer.sdp })
      }

      const transceiver = this.pc.getTransceivers().find(t => t.mid === info.mid)
      if (!transceiver) throw new Error('The pulled track did not arrive.')

      return { mid: info.mid, track: transceiver.receiver.track }
    })
  }

  /** Stop pulling a track, so it stops costing bandwidth. */
  release(mid: string): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed || !this.sessionId) return
      const transceiver = this.pc.getTransceivers().find(t => t.mid === mid)
      if (!transceiver) return

      transceiver.stop()
      const offer = await this.pc.createOffer()
      await this.pc.setLocalDescription(offer)

      try {
        const result = (await this.edge.closeTracks(this.sessionId, [mid], {
          type: 'offer',
          sdp: offer.sdp,
        })) as { sessionDescription?: RTCSessionDescriptionInit }
        if (result?.sessionDescription) await this.pc.setRemoteDescription(result.sessionDescription)
      } catch {
        // The SFU already dropped it; nothing to undo locally.
      }
    })
  }

  close() {
    this.closed = true
    for (const transceiver of this.senders.values()) transceiver.sender.track?.stop()
    try {
      this.pc.close()
    } catch {
      // Already closed.
    }
  }
}
