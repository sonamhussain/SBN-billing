// A9.6 — strict, pure request validation. Every value is matched exactly: no trimming, no case folding, no alias. The
// intent or attempt comes from the path; actor, membership, sequence, state, time, digests, route, profile, release,
// lineage and every owner fact come from the server, so any such field in a body is refused by name (T015, T096).

import { syntheticFixtureIds, type InvocationRequest, type SyntheticFixtureId } from './transport.types.ts'

const ANY_CASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

// An id in canonical lower-case form, or null.
export function canonicalId(value: unknown): string | null {
  return typeof value === 'string' && ANY_CASE_UUID.test(value) ? value.toLowerCase() : null
}

export type Check<T> = { ok: true; value: T } | { ok: false; message: string }

// Fields the server owns. They are refused by name, never by value.
export const serverOwned = [
  'id',
  'attemptId',
  'outboxIntentId',
  'intentId',
  'submissionId',
  'claimId',
  'organizationId',
  'facilityId',
  'actorUserId',
  'actorMembershipId',
  'recordedByUserId',
  'recordedByMembershipId',
  'sequence',
  'eventCode',
  'reasonCode',
  'status',
  'state',
  'disposition',
  'recordedAt',
  'createdAt',
  'preparedAt',
  'timestamp',
  'contractVersion',
  'routeType',
  'environment',
  'profileVersionId',
  'profileFingerprintSha256',
  'payloadSha256',
  'manifestSha256',
  'packageSealSha256',
  'preparedBytesSha256',
  'preparedBytesLength',
  'releaseEventId',
  'correctionLineageDigest',
  'crgCodingStatus',
  'mappingContract',
  'mappingDigest',
  'observedSha256',
  'syntheticFixtureId',
  'transportAuthorized',
  'externalTransactionId',
  'externalReceiptStatus',
  'idempotencyKey',
  'endpoint',
  'url',
  'credential',
  'secret',
  'payer',
  'payerId',
  'bytes',
  'payload',
] as const

function exactKeys(body: Record<string, unknown>, allowed: readonly string[]): string | null {
  const keys = Object.keys(body)
  const refused = serverOwned.filter((field) => keys.includes(field))
  if (refused.length > 0) return `${refused.join(', ')} cannot be supplied: the server owns them`
  const unknown = keys.filter((key) => !allowed.includes(key))
  if (unknown.length > 0) return `unknown field(s): ${unknown.join(', ')}`
  const missing = allowed.filter((key) => !keys.includes(key))
  if (missing.length > 0) return `required field(s): ${missing.join(', ')}`
  return null
}

// Prepare takes nothing but its path: no body, or an empty JSON object. Everything else is the server's.
export function validatePrepareBody(body: unknown): Check<null> {
  if (body === undefined) return { ok: true, value: null }
  if (!isPlainObject(body)) return { ok: false, message: 'prepare takes no body, or an empty JSON object' }
  const shape = exactKeys(body, [])
  if (shape) return { ok: false, message: shape }
  return { ok: true, value: null }
}

const isFixtureId = (value: unknown): value is SyntheticFixtureId => typeof value === 'string' && (syntheticFixtureIds as readonly string[]).includes(value)

// Exactly { priorEventId, fixtureId }. The server writes every event; the caller only names the latest event it read and
// the in-process fixture to answer.
export function validateInvocationBody(body: unknown): Check<InvocationRequest> {
  if (!isPlainObject(body)) return { ok: false, message: 'a { priorEventId, fixtureId } body is required' }
  const shape = exactKeys(body, ['priorEventId', 'fixtureId'])
  if (shape) return { ok: false, message: shape }
  const priorEventId = canonicalId(body.priorEventId)
  if (priorEventId === null) return { ok: false, message: 'priorEventId must be a UUID' }
  if (!isFixtureId(body.fixtureId)) return { ok: false, message: `fixtureId must be one of ${syntheticFixtureIds.join(', ')}` }
  return { ok: true, value: { priorEventId, fixtureId: body.fixtureId } }
}

// A read takes nothing but its path: any query parameter or any non-empty body is refused.
export function carriesQueryOrBody(query: unknown, body: unknown): boolean {
  const hasKeys = (value: unknown) => value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 0)
  return hasKeys(query) || hasKeys(body)
}
