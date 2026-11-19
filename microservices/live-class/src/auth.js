/**
 * Tenant configuration and join-token verification.
 *
 * Same scheme as the chat service: Laravel signs an HS256 token with the
 * tenant's own secret, and the tenant named in the unverified payload only
 * chooses which secret to check against. Nothing here calls back to Laravel.
 */

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function base64UrlToBytes(value) {
  const base64 = String(value).replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function tenants(env) {
  try {
    return JSON.parse(env.LIVE_TENANTS || '{}')
  } catch {
    return {}
  }
}

export function tenantConfig(env, id) {
  if (typeof id !== 'string' || !id) return null
  return Object.prototype.hasOwnProperty.call(tenants(env), id) ? tenants(env)[id] : null
}

/** Length-independent comparison, so a wrong secret cannot be found by timing. */
export function secretsMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  let mismatch = 0
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return mismatch === 0
}

const ROLES = new Set(['host', 'student'])

/**
 * Verify a join token. Returns its claims, or null.
 *
 * A valid token names one room (`tenant` + `session_id`), one person and their
 * role in it. Laravel decided all three from the subject roster; this only
 * checks that Laravel said so.
 */
export async function verifyToken(token, env) {
  const parts = String(token || '').split('.')
  if (parts.length !== 3) return null

  const [header, payload, signature] = parts

  let claims
  try {
    claims = JSON.parse(decoder.decode(base64UrlToBytes(payload)))
  } catch {
    return null
  }

  const tenant = tenantConfig(env, claims?.tenant)
  if (!tenant?.secret) return null

  let valid = false
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(tenant.secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    )
    valid = await crypto.subtle.verify(
      'HMAC',
      key,
      base64UrlToBytes(signature),
      encoder.encode(`${header}.${payload}`),
    )
  } catch {
    return null
  }
  if (!valid) return null

  if (typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now()) return null
  if (!claims.session_id || !claims.participant_type || !claims.participant_id) return null
  if (!ROLES.has(claims.role)) return null

  return claims
}

/** Bearer auth for the server-to-server routes Laravel calls. */
export function authorizeTenantCall(request, env) {
  const id = request.headers.get('X-Live-Tenant')
  const bearer = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
  const tenant = tenantConfig(env, id)

  if (!tenant?.secret || !secretsMatch(bearer, tenant.secret)) return null

  return { id, tenant }
}

/** The room's Durable Object name. The tenant prefix keeps schools apart. */
export function roomName(tenant, sessionId) {
  return `${tenant}:${sessionId}`
}
