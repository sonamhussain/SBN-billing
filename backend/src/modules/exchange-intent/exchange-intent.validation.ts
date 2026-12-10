// A9.3 — strict, pure request validation (§5 A1). Kind, route type and environment are matched exactly (no trimming, no
// case folding, no alias); the route/environment pair is judged by A9.2's own validator against A9.1's registry. A
// malformed Encounter id follows the privacy-safe NOT_FOUND path (§5 A2); a malformed source id is a VALIDATION_ERROR.

import { validateRouteRequest } from '../claims-exchange-route/route.validation.ts'
import { intentKinds, type Environment, type IntentKind, type RouteType } from './exchange-intent.types.ts'

const ANY_CASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const isIntentKind = (value: unknown): value is IntentKind => typeof value === 'string' && (intentKinds as readonly string[]).includes(value)

// An id in canonical lower-case form, or null.
export function canonicalId(value: unknown): string | null {
  return typeof value === 'string' && ANY_CASE_UUID.test(value) ? value.toLowerCase() : null
}

export type IntentRequest = { kind: IntentKind; routeType: RouteType; environment: Environment; sourceId: string | null }
export type IntentRequestCheck = { ok: true; value: IntentRequest } | { ok: false; code: 'VALIDATION_ERROR' }

// §5 A1 — decided before any owner read. sourceId is optional: absent (undefined) means "no source named"; anything
// else must be a UUID.
export function validateIntentRequest(kind: unknown, routeType: unknown, environment: unknown, sourceId: unknown): IntentRequestCheck {
  if (!isIntentKind(kind)) return { ok: false, code: 'VALIDATION_ERROR' }
  const route = validateRouteRequest(routeType, environment)
  if (!route.ok) return { ok: false, code: 'VALIDATION_ERROR' }
  let source: string | null = null
  if (sourceId !== undefined) {
    source = canonicalId(sourceId)
    if (source === null) return { ok: false, code: 'VALIDATION_ERROR' }
  }
  return { ok: true, value: { kind, routeType: route.value.routeType, environment: route.value.environment, sourceId: source } }
}
