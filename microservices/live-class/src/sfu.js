/**
 * Cloudflare Realtime SFU, called from the room object only.
 *
 * The app token never reaches a browser. Each client asks its room to do SFU
 * work for it, and the room checks that the client is admitted and is touching
 * only its own SFU session, or pulling tracks published inside this same room.
 *
 * API: https://developers.cloudflare.com/realtime/sfu/https-api/
 */

const SFU_BASE = 'https://rtc.live.cloudflare.com/v1'

export function sfuConfigured(env) {
  return Boolean(env.REALTIME_APP_ID && env.REALTIME_APP_TOKEN)
}

async function call(env, method, path, body) {
  const response = await fetch(`${SFU_BASE}/apps/${env.REALTIME_APP_ID}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.REALTIME_APP_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

  let data = null
  try {
    data = await response.json()
  } catch {
    data = null
  }

  return { ok: response.ok, status: response.status, data }
}

export function newSession(env, body) {
  return call(env, 'POST', '/sessions/new', body ?? {})
}

export function newTracks(env, sessionId, body) {
  return call(env, 'POST', `/sessions/${encodeURIComponent(sessionId)}/tracks/new`, body)
}

export function renegotiate(env, sessionId, body) {
  return call(env, 'PUT', `/sessions/${encodeURIComponent(sessionId)}/renegotiate`, body)
}

export function closeTracks(env, sessionId, body) {
  return call(env, 'PUT', `/sessions/${encodeURIComponent(sessionId)}/tracks/close`, body)
}

/**
 * ICE servers for the browser. STUN always; TURN when a Realtime TURN key is
 * set, which school networks that block UDP need. TURN is free when used with
 * the SFU.
 */
export async function iceServers(env) {
  const stun = { urls: ['stun:stun.cloudflare.com:3478'] }
  if (!env.TURN_KEY_ID || !env.TURN_KEY_TOKEN) return [stun]

  try {
    const response = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.TURN_KEY_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: 4 * 3600 }),
      },
    )
    if (!response.ok) return [stun]

    const data = await response.json()
    // The endpoint answers with { iceServers: [...] }; older keys returned one
    // object rather than a list.
    const servers = Array.isArray(data?.iceServers) ? data.iceServers : data?.iceServers ? [data.iceServers] : []
    return servers.length ? servers : [stun]
  } catch {
    return [stun]
  }
}
