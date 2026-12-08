// A9.2 — strict, pure input validation. Route type and environment are matched exactly (no trimming, no case folding, no
// alias) against A9.1's exported vocabularies and route registry; an unregistered pair is a VALIDATION_ERROR, never a
// candidate (correction 2). A malformed facility id follows the privacy-safe NOT_FOUND path (C2).

import { ROUTE_REGISTRY, environments, routeTypes } from '../claims-exchange-profile/claims-exchange-profile.types.ts'
import type { Environment, RouteType } from './route.types.ts'

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const ANY_CASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHA256_HEX = /^[0-9a-f]{64}$/
const ISO_UTC_MS = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{3}Z$/
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

export const isCanonicalUuid = (value: unknown): value is string => typeof value === 'string' && CANONICAL_UUID.test(value)
export const isSha256Hex = (value: unknown): value is string => typeof value === 'string' && SHA256_HEX.test(value)

// Calendar arithmetic only: the pure core reads no clock and constructs no Date (T059).
const isLeapYear = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

// A real calendar date in YYYY-MM-DD form (2026-02-30 is refused).
export function isDateOnly(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const parts = DATE_ONLY.exec(value)
  if (!parts) return false
  const [year, month, day] = [Number(parts[1]), Number(parts[2]), Number(parts[3])]
  if (year < 1 || month < 1 || month > 12 || day < 1) return false
  return day <= (month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month - 1])
}

// An ISO 8601 UTC instant with milliseconds that is also a real calendar instant (2026-02-30 is refused).
export function isIsoUtcInstant(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const parts = ISO_UTC_MS.exec(value)
  if (!parts || !isDateOnly(parts[1])) return false
  return Number(parts[2]) <= 23 && Number(parts[3]) <= 59 && Number(parts[4]) <= 59
}

export const isRouteType = (value: unknown): value is RouteType => typeof value === 'string' && (routeTypes as readonly string[]).includes(value)
export const isEnvironment = (value: unknown): value is Environment => typeof value === 'string' && (environments as readonly string[]).includes(value)

// The environments in which a route can yield a ROUTE_CANDIDATE: its registered environments except PRODUCTION, which
// is configuration-only in A9.2 (§2). Derived from A9.1's registry, never listed separately.
export function candidateEnvironmentsOf(routeType: RouteType): readonly Environment[] {
  return ROUTE_REGISTRY[routeType].environments.filter((environment) => environment !== 'PRODUCTION')
}

export type RouteRequest = { routeType: RouteType; environment: Environment }
export type RouteRequestCheck = { ok: true; value: RouteRequest } | { ok: false; code: 'VALIDATION_ERROR' }

// §3 step 1 — malformed, unknown or unregistered: VALIDATION_ERROR, decided before any owner read.
export function validateRouteRequest(routeType: unknown, environment: unknown): RouteRequestCheck {
  if (!isRouteType(routeType) || !isEnvironment(environment)) return { ok: false, code: 'VALIDATION_ERROR' }
  if (!ROUTE_REGISTRY[routeType].environments.includes(environment)) return { ok: false, code: 'VALIDATION_ERROR' }
  return { ok: true, value: { routeType, environment } }
}

// §3 step 2 — the facility id in canonical form, or null (the caller answers the identical NOT_FOUND).
export function canonicalFacilityId(value: unknown): string | null {
  return typeof value === 'string' && ANY_CASE_UUID.test(value) ? value.toLowerCase() : null
}

// §5 — the read takes nothing but its path: any query parameter or any non-empty body is refused.
// (Express builds req.query without a prototype, so only the presence of keys is judged.)
export function carriesQueryOrBody(query: unknown, body: unknown): boolean {
  const hasKeys = (value: unknown) => value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 0)
  return hasKeys(query) || hasKeys(body)
}
