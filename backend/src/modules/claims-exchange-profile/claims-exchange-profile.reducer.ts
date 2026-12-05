import {
  type DerivedScope,
  type DerivedVersion,
  type EventFacts,
  PROFILE_CONTRACT_VERSION,
  ROUTE_REGISTRY,
  type RouteType,
  type ScopeKey,
  TERMINAL_STATES,
  type VersionFacts,
  type VersionState,
  decisionCodes,
  environments,
  returnReasonCodes,
  routeTypes,
  suspensionReasonCodes,
} from './claims-exchange-profile.types.ts'

// A9.1 §6–§7 — the pure scope reducer. A scope (facility + route + environment) has one append-only event sequence,
// starting at 1 and contiguous. Every version is announced by its REGISTER_PROFILE event; the first version supersedes
// nothing, and every later version supersedes exactly the scope's latest version, which must be terminal (returned or
// suspended). A pending version can be reviewed once (approved or returned) by a reviewer independent of its
// registrant; a reviewed version can be suspended once. Returned and suspended versions are terminal. Nothing here
// reads a clock, a database or a permission: the same stored history always derives the same result, and any history
// that the rules could not have produced is refused as a whole.

export type Derivation = { ok: true; value: DerivedScope } | { ok: false; detail: string }

const has = (values: readonly string[], value: unknown) => typeof value === 'string' && values.includes(value)
const fail = (detail: string): Derivation => ({ ok: false, detail })

export function sameScope(a: ScopeKey, b: ScopeKey): boolean {
  return a.organizationId === b.organizationId && a.facilityId === b.facilityId && a.routeType === b.routeType && a.environment === b.environment
}

export function deriveScope(scope: ScopeKey, versions: VersionFacts[], events: EventFacts[]): Derivation {
  const byId = new Map<string, VersionFacts>()
  for (const version of versions) {
    if (byId.has(version.id)) return fail(`version ${version.id} appears twice`)
    if (version.contractVersion !== PROFILE_CONTRACT_VERSION) return fail(`version ${version.id} has an unknown contract`)
    if (!sameScope(version, scope)) return fail(`version ${version.id} belongs to another scope`)
    if (!has(routeTypes, version.routeType) || !has(environments, version.environment)) return fail(`version ${version.id} names an unknown route or environment`)
    if (!(ROUTE_REGISTRY[version.routeType as RouteType].environments as readonly string[]).includes(version.environment)) return fail(`version ${version.id} names an unregistered route and environment pair`)
    byId.set(version.id, version)
  }

  const ordered = [...events].sort((a, b) => a.sequence - b.sequence)
  const derived = new Map<string, DerivedVersion>()
  const chain: DerivedVersion[] = []
  let latest: DerivedVersion | null = null

  for (let index = 0; index < ordered.length; index += 1) {
    const event = ordered[index]
    if (event.sequence !== index + 1) return fail(`the scope's sequence is not contiguous at ${index + 1}`)
    if (event.contractVersion !== PROFILE_CONTRACT_VERSION) return fail(`event ${event.sequence} has an unknown contract`)
    if (!sameScope(event, scope)) return fail(`event ${event.sequence} belongs to another scope`)
    const version = byId.get(event.profileVersionId)
    if (!version) return fail(`event ${event.sequence} names a version outside this scope`)

    if (event.eventCode === 'REGISTER_PROFILE') {
      if (derived.has(version.id)) return fail(`version ${version.id} is registered twice`)
      if (event.priorEventId !== null || event.decisionCode !== null || event.reasonCode !== null) return fail(`event ${event.sequence} carries fields a registration never has`)
      if (event.actorUserId !== version.recordedByUserId || event.actorMembershipId !== version.recordedByMembershipId) return fail(`event ${event.sequence} is not registered by the version's recorder`)
      if (latest === null) {
        if (version.supersedesVersionId !== null) return fail(`the first version ${version.id} names a predecessor`)
      } else {
        if (version.supersedesVersionId !== latest.versionId) return fail(`version ${version.id} does not supersede the scope's latest version`)
        if (!TERMINAL_STATES.includes(latest.state)) return fail(`version ${version.id} supersedes a version that is not terminal`)
      }
      const next: DerivedVersion = {
        versionId: version.id,
        state: 'CONFIGURATION_PENDING',
        sequenceOfRegister: event.sequence,
        latestEventId: event.id,
        registeredByUserId: event.actorUserId,
        registeredByMembershipId: event.actorMembershipId,
        eventIds: [event.id],
      }
      derived.set(version.id, next)
      chain.push(next)
      latest = next
      continue
    }

    const target = derived.get(version.id)
    if (!target) return fail(`event ${event.sequence} precedes its version's registration`)
    if (target !== latest) return fail(`event ${event.sequence} acts on a version that is not the scope's latest`)
    if (event.priorEventId !== target.latestEventId) return fail(`event ${event.sequence} does not follow its version's latest event`)

    if (event.eventCode === 'REVIEW_CONFIGURATION') {
      if (target.state !== 'CONFIGURATION_PENDING') return fail(`event ${event.sequence} reviews a version that is not pending`)
      if (!has(decisionCodes, event.decisionCode)) return fail(`event ${event.sequence} has an unknown decision`)
      if (event.actorUserId === target.registeredByUserId || event.actorMembershipId === target.registeredByMembershipId) return fail(`event ${event.sequence} is a review by the registrant`)
      if (event.decisionCode === 'APPROVE_INTERNAL_CONFIGURATION') {
        if (event.reasonCode !== null) return fail(`event ${event.sequence} is an approval with a reason`)
        target.state = 'CONFIGURATION_REVIEWED'
      } else {
        if (!has(returnReasonCodes, event.reasonCode)) return fail(`event ${event.sequence} is a return without a return reason`)
        target.state = 'CONFIGURATION_RETURNED'
      }
    } else if (event.eventCode === 'SUSPEND_CONFIGURATION') {
      if (target.state !== 'CONFIGURATION_REVIEWED') return fail(`event ${event.sequence} suspends a version that is not reviewed`)
      if (event.decisionCode !== null || !has(suspensionReasonCodes, event.reasonCode)) return fail(`event ${event.sequence} is a suspension without a suspension reason`)
      target.state = 'CONFIGURATION_SUSPENDED'
    } else {
      return fail(`event ${event.sequence} has an unknown event code`)
    }
    target.latestEventId = event.id
    target.eventIds.push(event.id)
  }

  for (const version of versions) if (!derived.has(version.id)) return fail(`version ${version.id} has no registration`)

  return { ok: true, value: { scopeState: latest ? latest.state : 'NO_CONFIGURATION', chain, latest, lastSequence: ordered.length } }
}

// §7.1 — whether a new version may be registered in the scope, naming this predecessor.
export type Admission = { ok: true } | { ok: false; refusal: 'LIVE_VERSION_EXISTS' | 'PREDECESSOR_MISMATCH' | 'TRANSITION_REFUSED' | 'STALE' | 'NOT_INDEPENDENT'; detail: string }

export function admitRegistration(scope: DerivedScope, supersedesVersionId: string | null): Admission {
  const latest = scope.latest
  if (latest === null) {
    return supersedesVersionId === null ? { ok: true } : { ok: false, refusal: 'PREDECESSOR_MISMATCH', detail: 'the scope has no configuration, so a first version supersedes nothing' }
  }
  if (!TERMINAL_STATES.includes(latest.state)) return { ok: false, refusal: 'LIVE_VERSION_EXISTS', detail: `the scope already has a ${latest.state} version` }
  if (supersedesVersionId !== latest.versionId) return { ok: false, refusal: 'PREDECESSOR_MISMATCH', detail: "a new version supersedes exactly the scope's latest version" }
  return { ok: true }
}

export type VersionEventKind = 'REVIEW' | 'SUSPEND'

// §7.2 — the transition gate of one event on one version: the state first, then the named prior event, then the
// reviewer's independence. The service then judges custody, evidence and the regulatory profile.
export function admitVersionEvent(version: DerivedVersion, kind: VersionEventKind, priorEventId: string, actor: { userId: string; membershipId: string }): Admission {
  const allowed: Record<VersionEventKind, VersionState> = { REVIEW: 'CONFIGURATION_PENDING', SUSPEND: 'CONFIGURATION_REVIEWED' }
  if (version.state !== allowed[kind]) return { ok: false, refusal: 'TRANSITION_REFUSED', detail: `a ${version.state} version cannot be ${kind === 'REVIEW' ? 'reviewed' : 'suspended'}` }
  if (priorEventId !== version.latestEventId) return { ok: false, refusal: 'STALE', detail: "the named prior event is not the version's latest event" }
  if (kind === 'REVIEW' && (actor.userId === version.registeredByUserId || actor.membershipId === version.registeredByMembershipId))
    return { ok: false, refusal: 'NOT_INDEPENDENT', detail: 'a version is never reviewed by its registrant (user or membership)' }
  return { ok: true }
}
