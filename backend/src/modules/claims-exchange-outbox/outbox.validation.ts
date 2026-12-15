// A9.5 D3 step A2, D6 — strict, pure request validation. Every value is matched exactly: no trimming, no case folding, no
// alias. The route/environment pair is judged by A9.2's own validator against A9.1's registry; an unregistered pair is
// a VALIDATION_ERROR. The submission or intent comes from the path; actor, membership, sequence, state, time, digests,
// profile, release and lineage come from the server, so any such field in a body is refused by name (T096, T097).

import { validateRouteRequest } from '../claims-exchange-route/route.validation.ts'
import { cancelReasons, humanHoldReasons, type CancelReason, type EventRequest, type HumanHoldReason, type IntentRequest } from './outbox.types.ts'

const ANY_CASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

// An id in canonical lower-case form, or null.
export function canonicalId(value: unknown): string | null {
  return typeof value === 'string' && ANY_CASE_UUID.test(value) ? value.toLowerCase() : null
}

export type Check<T> = { ok: true; value: T } | { ok: false; message: string }

// Fields the server owns. They are refused by name, never by value.
const serverOwned = [
  'id',
  'intentId',
  'submissionId',
  'claimId',
  'organizationId',
  'facilityId',
  'facilityRegulatoryProfileId',
  'actorUserId',
  'actorMembershipId',
  'recordedByUserId',
  'recordedByMembershipId',
  'sequence',
  'status',
  'state',
  'disposition',
  'registeredDisposition',
  'holdKind',
  'holdReason',
  'holdReasonCode',
  'recordedAt',
  'createdAt',
  'timestamp',
  'contractVersion',
  'profileVersionId',
  'profileFingerprintSha256',
  'payloadSha256',
  'manifestSha256',
  'packageSealSha256',
  'releaseEventId',
  'releaseLastSequence',
  'correctionLineageDigest',
  'mappingPackageId',
  'mappingDigest',
  'transportAuthorized',
  'idempotencyKey',
  'endpoint',
  'credential',
  'secret',
  'payer',
  'payerId',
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

// D3 A2 — exactly { routeType, environment }, a registered pair.
export function validateIntentBody(body: unknown): Check<IntentRequest> {
  if (!isPlainObject(body)) return { ok: false, message: 'a { routeType, environment } body is required' }
  const shape = exactKeys(body, ['routeType', 'environment'])
  if (shape) return { ok: false, message: shape }
  const route = validateRouteRequest(body.routeType, body.environment)
  if (!route.ok) return { ok: false, message: 'routeType and environment must be a registered pair' }
  return { ok: true, value: route.value }
}

const isHumanReason = (value: unknown): value is HumanHoldReason => typeof value === 'string' && (humanHoldReasons as readonly string[]).includes(value)
const isCancelReason = (value: unknown): value is CancelReason => typeof value === 'string' && (cancelReasons as readonly string[]).includes(value)

// D6 — exactly { priorEventId, eventCode, reasonCode }. REGISTER_INTENT is never a request: the server writes it.
export function validateEventBody(body: unknown): Check<EventRequest> {
  if (!isPlainObject(body)) return { ok: false, message: 'a { priorEventId, eventCode, reasonCode } body is required' }
  const shape = exactKeys(body, ['priorEventId', 'eventCode', 'reasonCode'])
  if (shape) return { ok: false, message: shape }
  const priorEventId = canonicalId(body.priorEventId)
  if (priorEventId === null) return { ok: false, message: 'priorEventId must be a UUID' }
  switch (body.eventCode) {
    case 'PLACE_INTERNAL_HOLD':
      if (!isHumanReason(body.reasonCode)) return { ok: false, message: `PLACE_INTERNAL_HOLD requires reasonCode, one of ${humanHoldReasons.join(', ')}` }
      return { ok: true, value: { priorEventId, eventCode: 'PLACE_INTERNAL_HOLD', reasonCode: body.reasonCode } }
    case 'CLEAR_INTERNAL_HOLD':
      if (body.reasonCode !== null) return { ok: false, message: 'CLEAR_INTERNAL_HOLD carries no reason: reasonCode must be null' }
      return { ok: true, value: { priorEventId, eventCode: 'CLEAR_INTERNAL_HOLD', reasonCode: null } }
    case 'CANCEL_INTENT':
      if (!isCancelReason(body.reasonCode)) return { ok: false, message: `CANCEL_INTENT requires reasonCode, one of ${cancelReasons.join(', ')}` }
      return { ok: true, value: { priorEventId, eventCode: 'CANCEL_INTENT', reasonCode: body.reasonCode } }
    default:
      return { ok: false, message: 'eventCode must be one of PLACE_INTERNAL_HOLD, CLEAR_INTERNAL_HOLD, CANCEL_INTENT' }
  }
}

// §7 — a read takes nothing but its path: any query parameter or any non-empty body is refused.
export function carriesQueryOrBody(query: unknown, body: unknown): boolean {
  const hasKeys = (value: unknown) => value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 0)
  return hasKeys(query) || hasKeys(body)
}
