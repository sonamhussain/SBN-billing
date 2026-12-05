import { type BlockingReason, type CurrentUsability, ROUTE_REGISTRY, type RouteType, type UsabilityFacts, routeTypes } from './claims-exchange-profile.types.ts'

// A9.1 §3.2 and §8 — the pure regulatory selection and the read-time usability evaluator.
//
// USABLE_FOR_LATER_CONFORMANCE is internal readiness for later assessment only: the configuration was internally
// reviewed and nothing currently known blocks it. It never means that a credential exists or works, that external
// onboarding is complete, that an endpoint is reachable, that conformance has passed or that anything may be sent.
// It is computed on every read and never stored, cached or written back; it never changes the historical approval.

export type ProfileCandidate = { id: string; jurisdictionCode: string; regulatoryAuthorityCode: string }

// §3.1 — whether a regulatory profile fits the route's rule.
export function fitsRoute(routeType: string, profile: { jurisdictionCode: string; regulatoryAuthorityCode: string }): boolean {
  if (!(routeTypes as readonly string[]).includes(routeType)) return false
  const rule = ROUTE_REGISTRY[routeType as RouteType].regulatory
  return rule === null || (profile.jurisdictionCode === rule.jurisdictionCode && profile.regulatoryAuthorityCode === rule.regulatoryAuthorityCode)
}

// §3.2 — the route filter applied to the ACTIVE profiles covering the evaluation date (the caller reads those in its own
// snapshot). Zero, one or many: the caller fails closed on anything other than exactly one. No ordering is applied.
export function selectForRoute<T extends ProfileCandidate>(routeType: string, candidates: T[]): T[] {
  return candidates.filter((candidate) => fitsRoute(routeType, candidate))
}

export function evaluateUsability(facts: UsabilityFacts): { currentUsability: CurrentUsability; blockingReasons: BlockingReason[] } {
  const reasons: BlockingReason[] = []
  if (facts.state === 'CONFIGURATION_PENDING') reasons.push('NOT_REVIEWED')
  if (facts.state === 'CONFIGURATION_RETURNED') reasons.push('RETURNED')
  if (facts.state === 'CONFIGURATION_SUSPENDED') reasons.push('SUSPENDED')
  if (facts.environment === 'PRODUCTION') reasons.push('PRODUCTION_NOT_ENABLED')
  // Inclusive: evidence valid until a day is valid through that whole UTC day.
  if (facts.evidenceValidUntil !== null && facts.evidenceValidUntil < facts.evaluatedOn) reasons.push('EVIDENCE_EXPIRED')
  if (!facts.custodyValid) reasons.push('CUSTODY_INVALID')

  const bound = facts.boundProfile
  const selected = facts.selectedProfileIds
  const boundEligible =
    bound !== null &&
    bound.status === 'ACTIVE' &&
    bound.effectiveFrom <= facts.evaluatedOn &&
    (bound.effectiveTo === null || bound.effectiveTo >= facts.evaluatedOn) &&
    fitsRoute(facts.routeType, bound)
  // Usable only when today's selection is exactly one profile and it is the bound one. A different unique profile, or no
  // eligible profile at all, is NOT_CURRENT; more than one is AMBIGUOUS whether or not the bound one is among them.
  const notCurrent = !boundEligible || selected.length === 0 || (selected.length === 1 && selected[0] !== bound?.id)
  if (notCurrent) reasons.push('REGULATORY_PROFILE_NOT_CURRENT')
  if (selected.length > 1) reasons.push('REGULATORY_PROFILE_AMBIGUOUS')

  return { currentUsability: reasons.length === 0 ? 'USABLE_FOR_LATER_CONFORMANCE' : 'NOT_USABLE', blockingReasons: reasons }
}
