// A9.9 — strict, pure request validation. Every value is matched exactly: no trimming, no alias, no default. The submission
// comes from the path; actor, organization, bytes, amounts, digests and time come from the server, so any such field in a
// body is refused (T086, T090).

import { CANONICAL_UUID, MESSAGE_ID } from './remittance.parser.ts'
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, failure, type InventoryPage, type RemitResult, type StageRequest } from './remittance.types.ts'

const FIXTURE_ID = /^[A-Z0-9][A-Z0-9-]{0,63}$/
const REQUEST_KEYS = ['fixtureId', 'messageId', 'attemptId'] as const satisfies readonly (keyof StageRequest)[]

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
const invalid = (check: string) => failure('VALIDATION_ERROR', check)

// A path id in canonical lower-case form, or null.
export function canonicalId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const id = value.toLowerCase()
  return CANONICAL_UUID.test(id) ? id : null
}

// Exactly { fixtureId, messageId, attemptId }. attemptId enters the hashed bytes, so it must already be canonical.
export function validateStageBody(body: unknown): RemitResult<StageRequest> {
  if (!isPlainObject(body) || Object.keys(body).length !== REQUEST_KEYS.length || !REQUEST_KEYS.every((key) => Object.hasOwn(body, key))) return invalid('BODY')
  const { fixtureId, messageId, attemptId } = body
  if (typeof fixtureId !== 'string' || !FIXTURE_ID.test(fixtureId)) return invalid('FIXTURE_ID')
  if (typeof messageId !== 'string' || !MESSAGE_ID.test(messageId)) return invalid('MESSAGE_ID')
  if (typeof attemptId !== 'string' || !CANONICAL_UUID.test(attemptId)) return invalid('ATTEMPT_ID')
  return { ok: true, value: { fixtureId, messageId, attemptId } }
}

// Whether a request carries a query parameter or a non-empty body.
export function carriesQueryOrBody(query: unknown, body: unknown): boolean {
  const hasKeys = (value: unknown) => value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 0)
  return hasKeys(query) || hasKeys(body)
}

// ---- the inventory cursor ------------------------------------------------------------------------------------------

// recorded_at is a microsecond timestamptz, so the cursor carries the database's own microsecond UTC text: a millisecond
// value would repeat or skip records written within the same millisecond.
const CURSOR_BODY = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3})(\d{3})Z\|([0-9a-f-]{36})$/

export const encodeCursor = (recordedAt: string, id: string): string => Buffer.from(`${recordedAt}|${id}`, 'utf8').toString('base64url')

export function decodeCursor(value: string): { recordedAt: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) return null
  const match = CURSOR_BODY.exec(Buffer.from(value, 'base64url').toString('utf8'))
  if (!match || !CANONICAL_UUID.test(match[3])) return null
  const millisecond = new Date(`${match[1]}Z`)
  if (Number.isNaN(millisecond.getTime()) || millisecond.toISOString() !== `${match[1]}Z`) return null
  const recordedAt = `${match[1]}${match[2]}Z`
  return encodeCursor(recordedAt, match[3]) === value ? { recordedAt, id: match[3] } : null // one canonical encoding only
}

// T103 — { after?: cursor, limit?: 1–100 }, each a single string. Nothing else; a bad value is refused, never clamped.
export function validateInventoryPage(query: unknown): RemitResult<InventoryPage> {
  if (query === undefined || query === null) return { ok: true, value: { after: null, limit: LIST_DEFAULT_LIMIT } }
  if (typeof query !== 'object' || Array.isArray(query)) return invalid('PAGE')
  const input = { ...query } as Record<string, unknown>
  if (Object.keys(input).some((key) => key !== 'after' && key !== 'limit')) return invalid('PAGE')
  let limit: number = LIST_DEFAULT_LIMIT
  if (input.limit !== undefined) {
    if (typeof input.limit !== 'string' || !/^[1-9][0-9]{0,2}$/.test(input.limit)) return invalid('PAGE_LIMIT')
    limit = parseInt(input.limit, 10)
    if (limit > LIST_MAX_LIMIT) return invalid('PAGE_LIMIT')
  }
  let after: InventoryPage['after'] = null
  if (input.after !== undefined) {
    after = typeof input.after === 'string' ? decodeCursor(input.after) : null
    if (after === null) return invalid('PAGE_CURSOR')
  }
  return { ok: true, value: { after, limit } }
}
