// A9.4 §5 — the pure decision rules: the D9 synthetic-binding resolver (S1), the step-6 route and scope failures, the
// step-7 coding-rights rule (R4) and the R1/R2 digests. Pure: no database, clock, locale, network or environment.

import { createHash } from 'node:crypto'
import type { RouteCandidate } from '../claims-exchange-route/route.types.ts'
import { validatePackage, type PinnedSchema } from './map.schema.ts'
import {
  DUBAI_JURISDICTION,
  DUBAI_MAPPING_IDENTITY_KEYS,
  DUBAI_ROUTE_TYPE,
  SYNTHETIC_BINDING_SOURCE,
  failureCodes,
  type DubaiMappingIdentity,
  type Failure,
  type RouteType,
} from './map.types.ts'

const sha256Text = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')

export const byFixedOrder = (a: Failure, b: Failure) => failureCodes.indexOf(a.code) - failureCodes.indexOf(b.code)

// ---- step 3 / S4 — the frozen digest, recomputed (T022, T023) ----------------------------------------------------

// The SHA-256 of the exact frozen bytes must equal the stored, owner-verified digest. A9.4 recomputes it itself; a
// flipped byte (proved on a test-memory copy) is INTEGRITY_CONFLICT [PAYLOAD_DIGEST_MISMATCH], answered 409 at step 3.
export function frozenDigestFailures(bytes: Uint8Array, storedSha256: string): Failure[] {
  const actual = createHash('sha256').update(bytes).digest('hex')
  return actual === storedSha256 ? [] : [{ code: 'PAYLOAD_DIGEST_MISMATCH', path: null }]
}

// ---- D10 — a package that is not the exact pinned package (T043–T048) ---------------------------------------------

export function packageFailures(pkg: PinnedSchema): Failure[] {
  return validatePackage(pkg).ok ? [] : [{ code: 'SCHEMA_INVALID', path: null }]
}

// ---- D9 / S1 — synthetic bindings ---------------------------------------------------------------------------------

export const bindingRoles = ['PROVIDER', 'PAYER'] as const
export type BindingRole = (typeof bindingRoles)[number]

// The A2.9 facts a binding may use. Other identifiers of the organization are discarded before this point.
export type BindingRow = { id: string; sourceSystem: string; externalValue: string; facilityId: string | null; payerId: string | null }

export const BINDING_TARGET_TYPE: Readonly<Record<BindingRole, 'FACILITY' | 'PAYER'>> = { PROVIDER: 'FACILITY', PAYER: 'PAYER' }
export const BINDING_PATH: Readonly<Record<BindingRole, string>> = {
  PROVIDER: '/SyntheticClaim/provider/externalRef',
  PAYER: '/SyntheticClaim/payer/externalRef',
}

export type ResolvedBinding = { role: BindingRole; targetType: 'FACILITY' | 'PAYER'; targetId: string; a29RowId: string; sourceSystem: string; externalValue: string }
export type BindingResolution = { ok: true; binding: ResolvedBinding } | { ok: false; failure: Failure; matchingRows: number }

// S1 — the rule counts matching ROWS, never values: 1 → accepted; 0 → MISSING_FIELD; 2 or more → AMBIGUOUS_MAPPING,
// even when their values are identical. No first, latest or any other row is ever selected, and the outcome does not
// depend on the order the rows arrive in.
export function resolveSyntheticBinding(rows: readonly BindingRow[], role: BindingRole, targetId: string): BindingResolution {
  const matching = rows.filter(
    (row) => row.sourceSystem === SYNTHETIC_BINDING_SOURCE && (role === 'PROVIDER' ? row.facilityId === targetId : row.payerId === targetId),
  )
  if (matching.length === 0) return { ok: false, failure: { code: 'MISSING_FIELD', path: BINDING_PATH[role] }, matchingRows: 0 }
  if (matching.length > 1) return { ok: false, failure: { code: 'AMBIGUOUS_MAPPING', path: BINDING_PATH[role] }, matchingRows: matching.length }
  const [row] = matching
  return { ok: true, binding: { role, targetType: BINDING_TARGET_TYPE[role], targetId, a29RowId: row.id, sourceSystem: row.sourceSystem, externalValue: row.externalValue } }
}

// R1 — the fingerprint of the exact binding inputs. updatedAt is deliberately absent: a touch that leaves the value
// unchanged changes nothing; an edited value or a different row changes the digest.
export function sourceBindingSha256(provider: ResolvedBinding, payer: ResolvedBinding): string {
  const tuple = (b: ResolvedBinding) => [b.role, b.targetType, b.targetId, b.a29RowId, b.sourceSystem, b.externalValue]
  return sha256Text(JSON.stringify(['A9-DUBAI-MAP-1/BINDINGS', tuple(provider), tuple(payer)]))
}

// ---- step 6 — route, usability and scope (D2, D5, D6) -------------------------------------------------------------

export type FrozenScope = { organizationId: string; facilityId: string; jurisdictionCode: string; facilityRegulatoryProfileId: string }

export function routeAndScopeFailures(routeType: RouteType, candidate: RouteCandidate, frozen: FrozenScope): Failure[] {
  const failures: Failure[] = []
  if (routeType !== DUBAI_ROUTE_TYPE) failures.push({ code: 'ROUTE_MISMATCH', path: null })
  if (candidate.status === 'NOT_SELECTABLE') failures.push({ code: 'PROFILE_UNUSABLE', path: null })
  const scopeMismatch =
    candidate.organizationId !== frozen.organizationId ||
    candidate.facilityId !== frozen.facilityId ||
    frozen.jurisdictionCode !== DUBAI_JURISDICTION ||
    (candidate.regulatoryProfileId !== null && candidate.regulatoryProfileId !== frozen.facilityRegulatoryProfileId)
  if (scopeMismatch) failures.push({ code: 'SCOPE_MISMATCH', path: null })
  return failures.sort(byFixedOrder)
}

// ---- step 7 — coding rights (D7, R4) -----------------------------------------------------------------------------

// CRG's own documented rule: a code system is authorized only when its latest recorded rights are exactly APPROVED;
// no decision means BLOCKED. A9.4 builds no rights engine; it applies that rule to the code systems FROZEN in the V2
// coding section. A V1 freeze freezes no code system, so its rights are unknown: never approved, never reported as
// blocked (C4).
export type RightsOutcome = 'KNOWN_AVAILABLE' | 'KNOWN_UNAVAILABLE' | 'UNKNOWN'
export function codingRightsOutcome(frozenCodeSystems: readonly string[] | null, latestRights: ReadonlyMap<string, string>): RightsOutcome {
  if (frozenCodeSystems === null) return 'UNKNOWN'
  return frozenCodeSystems.every((system) => latestRights.get(system) === 'APPROVED') ? 'KNOWN_AVAILABLE' : 'KNOWN_UNAVAILABLE'
}

// R4 — the external-mode failures, in the declared order: CODE_RIGHTS_BLOCKED only when rights are known unavailable,
// then SCHEMA_MISSING always (the external registry is empty).
export function externalModeFailures(rights: RightsOutcome): Failure[] {
  const failures: Failure[] = rights === 'KNOWN_UNAVAILABLE' ? [{ code: 'CODE_RIGHTS_BLOCKED', path: null }] : []
  failures.push({ code: 'SCHEMA_MISSING', path: null })
  return failures
}

// ---- R2 — the handoff identity -------------------------------------------------------------------------------------

export function withIdentityDigest(identity: Omit<DubaiMappingIdentity, 'mappingIdentitySha256'>): DubaiMappingIdentity {
  return { ...identity, mappingIdentitySha256: mappingIdentitySha256Of(identity) }
}

// SHA-256 of JSON.stringify of every identity value except the digest itself, as an array in DUBAI_MAPPING_IDENTITY_KEYS
// order.
export function mappingIdentitySha256Of(identity: Omit<DubaiMappingIdentity, 'mappingIdentitySha256'>): string {
  const values = DUBAI_MAPPING_IDENTITY_KEYS.filter((key) => key !== 'mappingIdentitySha256').map((key) => (identity as Record<string, unknown>)[key])
  return sha256Text(JSON.stringify(values))
}

// The documented A9.5 comparison (contract only; A9.5 owns its implementation): every field and the digest must equal
// the accepted identity, and the bytes must hash to outputSha256 with outputByteLength. A difference is a refusal.
export function identityMatches(accepted: DubaiMappingIdentity, regenerated: DubaiMappingIdentity, bytes: Uint8Array | null): boolean {
  if (bytes === null) return false
  const fieldsEqual = DUBAI_MAPPING_IDENTITY_KEYS.every((key) => accepted[key] === regenerated[key])
  const recomputed = mappingIdentitySha256Of(regenerated) === regenerated.mappingIdentitySha256
  const bytesHash = createHash('sha256').update(bytes).digest('hex')
  return fieldsEqual && recomputed && bytesHash === accepted.outputSha256 && bytes.length === accepted.outputByteLength
}
