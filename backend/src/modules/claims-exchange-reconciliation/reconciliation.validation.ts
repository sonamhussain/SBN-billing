// A9.8 — strict, pure request validation. Every value is matched exactly: no trimming, no case folding, no alias. The
// attempt, case or facility comes from the path; actor, membership, sequence, state, time, reason of opening, digests,
// counts and every owner fact come from the server, so any such field in a body is refused (T019, T040, T101, T102).

import { QUEUE_DEFAULT_LIMIT, QUEUE_MAX_LIMIT, closeReasons, failure, holdReasons, type CloseReason, type EventRequest, type HoldReason, type QueuePage, type ReconResult } from './reconciliation.types.ts'

const ANY_CASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

// An id in canonical lower-case form, or null.
export function canonicalId(value: unknown): string | null {
  return typeof value === 'string' && ANY_CASE_UUID.test(value) ? value.toLowerCase() : null
}

const invalid = (check: string) => failure('VALIDATION_ERROR', check)
const hasExactly = (body: Record<string, unknown>, keys: readonly string[]) => Object.keys(body).length === keys.length && keys.every((key) => Object.hasOwn(body, key))

// T101 — opening takes nothing but its path: no body, or an empty JSON object. The reason is derived.
export function validateOpenBody(body: unknown): ReconResult<null> {
  if (body === undefined) return { ok: true, value: null }
  return isPlainObject(body) && Object.keys(body).length === 0 ? { ok: true, value: null } : invalid('OPEN_BODY')
}

// Codes by which a caller asks to send again. They are never events: 409 RETRY_NOT_AUTHORIZED (§06, D07).
export const resendRequestCodes = ['RETRY', 'RESEND', 'RETRY_INVOCATION', 'RESEND_CLAIM', 'REQUEST_RETRY', 'REQUEST_RESEND', 'NEW_ATTEMPT'] as const

const isHoldReason = (value: unknown): value is HoldReason => typeof value === 'string' && (holdReasons as readonly string[]).includes(value)
const isCloseReason = (value: unknown): value is CloseReason => typeof value === 'string' && (closeReasons as readonly string[]).includes(value)

// T102 — exactly { priorEventId, eventCode, reasonCode }. OPEN_CASE is never a request: the server writes it.
export function validateEventBody(body: unknown): ReconResult<EventRequest> {
  if (!isPlainObject(body) || !hasExactly(body, ['priorEventId', 'eventCode', 'reasonCode'])) return invalid('EVENT_BODY')
  const priorEventId = canonicalId(body.priorEventId)
  if (priorEventId === null) return invalid('PRIOR_EVENT')
  const { eventCode, reasonCode } = body
  if (typeof eventCode === 'string' && (resendRequestCodes as readonly string[]).includes(eventCode)) return failure('CLAIMS_RECONCILIATION_RETRY_NOT_AUTHORIZED', 'RESEND_REQUEST')
  switch (eventCode) {
    case 'PLACE_HUMAN_HOLD':
      return isHoldReason(reasonCode) ? { ok: true, value: { priorEventId, eventCode, reasonCode } } : invalid('REASON')
    case 'CLOSE_UNRESOLVED':
      return isCloseReason(reasonCode) ? { ok: true, value: { priorEventId, eventCode, reasonCode } } : invalid('REASON')
    case 'RECORD_SNAPSHOT':
    case 'RELEASE_HUMAN_HOLD':
    case 'REOPEN_NEW_EVIDENCE':
      return reasonCode === null ? { ok: true, value: { priorEventId, eventCode, reasonCode } } : invalid('REASON')
    default:
      return invalid('EVENT_CODE')
  }
}

// Whether a request carries a query parameter or a non-empty body.
export function carriesQueryOrBody(query: unknown, body: unknown): boolean {
  const hasKeys = (value: unknown) => value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 0)
  return hasKeys(query) || hasKeys(body)
}

// ---- the queue cursor ----------------------------------------------------------------------------------------------

// opened_at is a microsecond timestamptz, so the cursor carries the database's own microsecond UTC text: a millisecond
// value would repeat or skip cases opened within the same millisecond.
const CURSOR_BODY = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3})(\d{3})Z\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

export function encodeCursor(openedAt: string, id: string): string {
  return Buffer.from(`${openedAt}|${id}`, 'utf8').toString('base64url')
}

export function decodeCursor(value: string): { openedAt: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) return null
  const match = CURSOR_BODY.exec(Buffer.from(value, 'base64url').toString('utf8'))
  if (!match) return null
  const millisecond = new Date(`${match[1]}Z`)
  if (Number.isNaN(millisecond.getTime()) || millisecond.toISOString() !== `${match[1]}Z`) return null
  const openedAt = `${match[1]}${match[2]}Z`
  if (encodeCursor(openedAt, match[3]) !== value) return null // one canonical encoding only
  return { openedAt, id: match[3] }
}

// T105 — { after?: cursor, limit?: 1–100 }, each a single string. Nothing else; a bad value is refused, never clamped.
export function validateQueuePage(query: unknown): ReconResult<QueuePage> {
  if (query === undefined || query === null) return { ok: true, value: { after: null, limit: QUEUE_DEFAULT_LIMIT } }
  if (typeof query !== 'object' || Array.isArray(query)) return invalid('PAGE')
  const input = { ...query } as Record<string, unknown>
  if (Object.keys(input).some((key) => key !== 'after' && key !== 'limit')) return invalid('PAGE')
  let limit = QUEUE_DEFAULT_LIMIT
  if (input.limit !== undefined) {
    limit = typeof input.limit === 'string' && /^[1-9][0-9]{0,2}$/.test(input.limit) ? Number(input.limit) : NaN
    if (!(limit >= 1 && limit <= QUEUE_MAX_LIMIT)) return invalid('PAGE_LIMIT')
  }
  let after: QueuePage['after'] = null
  if (input.after !== undefined) {
    after = typeof input.after === 'string' ? decodeCursor(input.after) : null
    if (after === null) return invalid('PAGE_CURSOR')
  }
  return { ok: true, value: { after, limit } }
}
