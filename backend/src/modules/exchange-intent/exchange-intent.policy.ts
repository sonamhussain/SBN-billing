// A9.3 §4–§6 — the pure core. No clock, no randomness, no I/O, no database. From facts the owners already published it
// decides three things and nothing else: whether a named source still describes the Encounter's current situation
// (by A5.3's own matcher, §4.3), whether a named prior-authorization version and its parent case are one consistent,
// owned relationship (§4.5), and which reasons and state the intent carries (§5 Phases B–D). It also classifies the
// synthetic staged-response labels (§6). Statuses, freshness, validity dates and references never enter it.

import { eligibilityContextMatches, type EligibilityContextFacts } from '../prior-authorization/prior-authorization.validation.ts'
import type { CandidateStatus } from '../claims-exchange-route/route.types.ts'
import {
  BLOCKING_REASONS,
  CLASSIFICATION_OF_LABEL,
  EXCHANGE_INTENT_CONTRACT,
  intentReasons,
  stagedLabels,
  type IntentKind,
  type IntentReason,
  type IntentState,
  type RouteType,
  type StagedClassification,
} from './exchange-intent.types.ts'

// ---- §4.3 exact owner context -------------------------------------------------------------------

// The Encounter's current facts (A4, through A5.3's findEncounterContext and findMembershipCommercialContext).
export type CurrentContext = {
  encounterId: string
  insuranceMembershipId: string | null
  serviceDate: Date
  facilityId: string
  clinicianId: string
  membership: { payerId: string; tpaId: string | null; networkId: string | null; insuranceProductId: string | null } | null
}

// The source's frozen facts: A5.2 freezes the seven; A5.3's parent case additionally freezes facility and clinician.
export type FrozenSourceContext =
  | { kind: 'ELIGIBILITY_CHECK'; facts: EligibilityContextFacts }
  | { kind: 'PRIOR_AUTH_CHECK'; facts: EligibilityContextFacts & { facilityId: string; clinicianId: string } }

// The seven facts are compared ONLY by A5.3's eligibilityContextMatches; A9.3 adds exact equality of the two further
// identities A5.3 freezes on a case. No membership selected means the current context cannot match anything.
export function sourceContextMatches(source: FrozenSourceContext, current: CurrentContext): boolean {
  if (current.insuranceMembershipId === null || current.membership === null) return false
  const currentFacts: EligibilityContextFacts = {
    encounterId: current.encounterId,
    insuranceMembershipId: current.insuranceMembershipId,
    payerId: current.membership.payerId,
    tpaId: current.membership.tpaId,
    networkId: current.membership.networkId,
    insuranceProductId: current.membership.insuranceProductId,
    serviceDate: current.serviceDate,
  }
  if (!eligibilityContextMatches(source.facts, currentFacts)) return false
  if (source.kind === 'PRIOR_AUTH_CHECK') return source.facts.facilityId === current.facilityId && source.facts.clinicianId === current.clinicianId
  return true
}

// ---- §4.5 exact prior-authorization parent verification ---------------------------------------------

export type VersionIdentity = { id: string; priorAuthorizationId: string; version: number }
export type ParentIdentity = { id: string; encounterId: string }
export type RelationshipCheck = { ok: true } | { ok: false; code: 'NOT_FOUND' | 'INTEGRITY_CONFLICT' }

// Identity and ownership only, never applicability. Until the parent is proved to be on the requested Encounter every
// refusal is the identical NOT_FOUND, so no caller learns that a version exists elsewhere; only an owned relationship
// that contradicts itself is an INTEGRITY_CONFLICT.
export function checkPriorAuthorizationRelationship(
  requestedEncounterId: string,
  version: VersionIdentity | null,
  parent: ParentIdentity | null,
  maxVersion: number | null,
): RelationshipCheck {
  if (version === null) return { ok: false, code: 'NOT_FOUND' }
  if (parent === null) return { ok: false, code: 'NOT_FOUND' }
  if (parent.encounterId !== requestedEncounterId) return { ok: false, code: 'NOT_FOUND' }
  if (parent.id !== version.priorAuthorizationId) return { ok: false, code: 'INTEGRITY_CONFLICT' }
  if (maxVersion === null || !Number.isInteger(maxVersion)) return { ok: false, code: 'INTEGRITY_CONFLICT' }
  if (!Number.isInteger(version.version) || version.version < 1 || version.version > maxVersion) return { ok: false, code: 'INTEGRITY_CONFLICT' }
  return { ok: true }
}

// ---- §5 Phases B–D -------------------------------------------------------------------------------------

export type PolicyFacts = {
  kind: IntentKind
  hasSelectedMembership: boolean
  sourceNamed: boolean
  // Only meaningful when a source is named: the §4.3 result.
  sourceContextMatches: boolean
  // Only meaningful when no source is named: the Encounter has at least one record of this kind.
  recordsOfKindExist: boolean
  candidateStatus: CandidateStatus
  routeType: RouteType
}

export type PolicyResult = { state: IntentState; reasons: IntentReason[] }

const SYNTHETIC_ROUTE: RouteType = 'CONTROLLED_SYNTHETIC'

// Every blocker is evaluated; none short-circuits another. The reasons are then deduplicated and emitted in the fixed
// intentReasons order, whatever order they were found in, and the state is derived from the complete set only.
export function planFromFacts(facts: PolicyFacts): PolicyResult {
  const found = new Set<IntentReason>()
  if (!facts.hasSelectedMembership) found.add('CONTEXT_MISMATCH') // B1
  if (facts.sourceNamed && !facts.sourceContextMatches) found.add('CONTEXT_MISMATCH') // B2
  if (!facts.sourceNamed && facts.recordsOfKindExist) found.add('MISSING_AUTHORITATIVE_BASIS') // B3
  if (facts.candidateStatus === 'NOT_SELECTABLE') found.add('ROUTE_NOT_SELECTABLE') // B4
  if (facts.routeType !== SYNTHETIC_ROUTE) {
    found.add('EXTERNAL_SCHEMA_UNVERIFIED') // B5
    found.add('RIGHTS_NOT_ESTABLISHED')
  }
  const reasons = intentReasons.filter((reason) => found.has(reason))
  return { state: stateOf(reasons), reasons }
}

// §5 Phase D — a pure function of the reason set.
export function stateOf(reasons: readonly IntentReason[]): IntentState {
  if (reasons.some((reason) => BLOCKING_REASONS.includes(reason))) return 'NOT_PREPARABLE'
  if (reasons.length > 0) return 'DEFERRED_EXTERNAL'
  return 'PREPARED_SYNTHETIC'
}

// ---- §6 synthetic staged-response classifier -----------------------------------------------------------

// Pure and unrecordable: no endpoint exposes it, and its output can never create, modify or link an A5 record.
export function classifyStagedResponse(label: unknown): { ok: true; value: StagedClassification } | { ok: false; code: 'VALIDATION_ERROR' } {
  if (typeof label !== 'string' || !(stagedLabels as readonly string[]).includes(label)) return { ok: false, code: 'VALIDATION_ERROR' }
  const known = label as (typeof stagedLabels)[number]
  return { ok: true, value: { contractVersion: EXCHANGE_INTENT_CONTRACT, label: known, classification: CLASSIFICATION_OF_LABEL[known], recordable: false } }
}
