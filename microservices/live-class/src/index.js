/**
 * Live-class service — Cloudflare Worker, Durable Objects, Realtime SFU.
 *
 * One Worker serves every ScholasticCloud deployment, like the chat service.
 * Laravel decides who may enter which room (subject teacher hosts, the subject
 * roster joins) and signs a token saying so; everything after that — the room,
 * the waiting room, chat, media negotiation — happens here and at the SFU.
 *
 * Client routes — token is the join token Laravel signed:
 *   GET  /connect?token=              WebSocket into the room
 *   GET  /v1/ice                      ICE servers (STUN, and TURN when configured)
 *   POST /v1/sfu/session              new SFU session for this participant
 *   POST /v1/sfu/tracks               publish local / pull remote tracks
 *   POST /v1/sfu/renegotiate          answer an SFU offer
 *   POST /v1/sfu/close                close tracks
 *   POST /v1/transcribe               host only; 16 kHz WAV chunk -> text (Whisper)
 *
 * Server routes — bearer is the tenant secret, X-Live-Tenant names the tenant:
 *   POST /internal/rooms/:id/end         close the room, returns attendance
 *   GET  /internal/rooms/:id/attendance  attendance so far
 *   GET  /internal/rooms/:id/transcript  teacher transcript + chat, for Tala
 *   POST /internal/tts                   { text, lang } -> base64 mp3 (MeloTTS)
 */
import { LiveRoom } from './room.js'
import { authorizeTenantCall, roomName, verifyToken } from './auth.js'

export { LiveRoom }

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...CORS } })

const fail = (message, status) => json({ success: false, message }, status)

function withCors(response) {
  // A WebSocket upgrade response must be returned untouched.
  if (response.status === 101) return response
  const headers = new Headers(response.headers)
  for (const [k, v] of Object.entries(CORS)) headers.set(k, v)
  return new Response(response.body, { status: response.status, headers })
}

function roomStub(env, tenant, sessionId) {
  return env.LIVE_ROOM.get(env.LIVE_ROOM.idFromName(roomName(tenant, sessionId)), { locationHint: 'apac' })
}

/**
 * Forward to the room with the verified claims attached. A fresh request is
 * built so nothing a client sent in its own headers can pose as claims.
 */
function forward(env, claims, path, request, { upgrade = false } = {}) {
  const headers = new Headers({ 'X-Live-Claims': JSON.stringify(claims) })
  if (upgrade) headers.set('Upgrade', 'websocket')

  const init = { method: request.method, headers }
  if (!upgrade && request.method !== 'GET') {
    init.body = request.body
    headers.set('Content-Type', 'application/json')
  }

  return roomStub(env, claims.tenant, claims.session_id).fetch(new Request(`https://room${path}`, init))
}

/**
 * Text to speech for narrated replays, with Workers AI MeloTTS. Called by the
 * API (tenant secret), which stores the audio; the browser never calls this.
 */
async function speak(request, env) {
  if (!env.AI) return fail('Text to speech is not configured.', 503)

  let body
  try {
    body = await request.json()
  } catch {
    return fail('Bad request', 400)
  }
  const text = String(body?.text ?? '').trim().slice(0, 3000)
  if (!text) return fail('No text.', 422)
  const lang = typeof body?.lang === 'string' && /^[a-z]{2}$/.test(body.lang) ? body.lang : 'en'

  try {
    const result = await env.AI.run('@cf/myshell-ai/melotts', { prompt: text, lang })
    const audio = typeof result?.audio === 'string' ? result.audio : null
    if (!audio) return fail('No audio came back.', 502)
    return json({ success: true, data: { audio, format: 'mp3' } })
  } catch {
    return fail('Text to speech failed.', 502)
  }
}

const SFU_ROUTES = {
  '/v1/sfu/session': '/sfu/session',
  '/v1/sfu/tracks': '/sfu/tracks',
  '/v1/sfu/renegotiate': '/sfu/renegotiate',
  '/v1/sfu/close': '/sfu/close',
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
    if (url.pathname === '/' && request.method === 'GET') return json({ success: true, service: 'live-class' })

    // ── Room socket ──
    if (url.pathname === '/connect') {
      if (request.headers.get('Upgrade') !== 'websocket') return fail('Expected a WebSocket', 426)
      const claims = await verifyToken(url.searchParams.get('token'), env)
      if (!claims) return fail('Unauthorized', 401)
      return forward(env, claims, '/connect', request, { upgrade: true })
    }

    // ── Client API ──
    if (url.pathname.startsWith('/v1/')) {
      const bearer = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
      const claims = await verifyToken(bearer, env)
      if (!claims) return fail('Unauthorized', 401)

      if (url.pathname === '/v1/ice' && request.method === 'GET') {
        return withCors(await forward(env, claims, '/ice', request))
      }

      const target = SFU_ROUTES[url.pathname]
      if (target && request.method === 'POST') return withCors(await forward(env, claims, target, request))

      if (url.pathname === '/v1/transcribe' && request.method === 'POST') {
        // Raw WAV bytes, not JSON.
        const headers = new Headers({ 'X-Live-Claims': JSON.stringify(claims), 'Content-Type': 'audio/wav' })
        const stub = roomStub(env, claims.tenant, claims.session_id)
        return withCors(await stub.fetch(new Request('https://room/transcribe', { method: 'POST', headers, body: request.body })))
      }

      return fail('Not found', 404)
    }

    // ── Server API ──
    if (url.pathname === '/internal/tts') {
      if (request.method !== 'POST') return fail('Method not allowed', 405)
      if (!authorizeTenantCall(request, env)) return fail('Unauthorized', 401)
      return speak(request, env)
    }

    const internal = url.pathname.match(/^\/internal\/rooms\/([A-Za-z0-9-]{1,64})\/(end|attendance|transcript)$/)
    if (internal) {
      const caller = authorizeTenantCall(request, env)
      if (!caller) return fail('Unauthorized', 401)

      const [, sessionId, action] = internal
      if (action === 'end' && request.method !== 'POST') return fail('Method not allowed', 405)
      if (action !== 'end' && request.method !== 'GET') return fail('Method not allowed', 405)

      return roomStub(env, caller.id, sessionId).fetch(
        new Request(`https://room/internal/${action}`, { method: request.method }),
      )
    }

    return fail('Not found', 404)
  },
}
