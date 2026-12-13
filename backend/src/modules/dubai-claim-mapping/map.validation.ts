// A9.4 — strict, pure request validation (§5 step 1). Every value is matched exactly: no trimming, no case folding, no
// alias (as in A9.2 and A9.3). The route/environment pair is judged by A9.2's own validator against A9.1's registry. The
// schema package is never a request input: the server selects it from (mode, messageFamily) (D2, T050).

import { validateRouteRequest } from '../claims-exchange-route/route.validation.ts'
import { mappingModes, messageFamilies, type DubaiMappingRequest, type Environment, type MappingMode, type MessageFamily, type RouteType } from './map.types.ts'

const ANY_CASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const isMessageFamily = (value: unknown): value is MessageFamily => typeof value === 'string' && (messageFamilies as readonly string[]).includes(value)
export const isMappingMode = (value: unknown): value is MappingMode => typeof value === 'string' && (mappingModes as readonly string[]).includes(value)

// An id in canonical lower-case form, or null.
export function canonicalId(value: unknown): string | null {
  return typeof value === 'string' && ANY_CASE_UUID.test(value) ? value.toLowerCase() : null
}

export type ValidMappingRequest = { submissionId: string; messageFamily: MessageFamily; mode: MappingMode; routeType: RouteType; environment: Environment }
export type MappingRequestCheck = { ok: true; value: ValidMappingRequest } | { ok: false; code: 'VALIDATION_ERROR' }

// §5 step 1 — decided before any owner read.
export function validateMappingRequest(request: DubaiMappingRequest): MappingRequestCheck {
  const submissionId = canonicalId(request.submissionId)
  if (submissionId === null) return { ok: false, code: 'VALIDATION_ERROR' }
  if (!isMessageFamily(request.messageFamily)) return { ok: false, code: 'VALIDATION_ERROR' }
  if (!isMappingMode(request.mode)) return { ok: false, code: 'VALIDATION_ERROR' }
  const route = validateRouteRequest(request.routeType, request.environment)
  if (!route.ok) return { ok: false, code: 'VALIDATION_ERROR' }
  return { ok: true, value: { submissionId, messageFamily: request.messageFamily, mode: request.mode, routeType: route.value.routeType, environment: route.value.environment } }
}
