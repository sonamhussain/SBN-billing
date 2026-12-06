import { randomUUID } from 'node:crypto'
import { Prisma } from '../../../generated/prisma/client.ts'
import { prisma } from '../../shared/database/prisma.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { withReadSnapshot } from '../../shared/database/read-snapshot.ts'
import { lockRowForUpdate } from '../../shared/database/row-lock.ts'
import { concurrencyProbe } from '../../shared/testing/concurrency-probe.ts'
import { recordAuditEvent } from '../audit/audit.service.ts'
import { configurationFingerprint } from './claims-exchange-profile.fingerprint.ts'
import { admitRegistration, admitVersionEvent, deriveScope, type Admission } from './claims-exchange-profile.reducer.ts'
import {
  type EventRecord,
  type NewEvent,
  type RegulatoryProfileRow,
  type VersionRecord,
  findActorMembership,
  findExactEvent,
  findFacility,
  findFacilityProfiles,
  findMembership,
  findRegulatoryProfile,
  findScopeEvents,
  findScopeVersions,
  findVersion,
  grantsPermission,
  insertEvent,
  insertVersion,
  lockFacilityProfiles,
  lockGrantingRows,
  readEvaluationDate,
} from './claims-exchange-profile.repository.ts'
import {
  type BlockingReason,
  CREDENTIAL_VALIDITY,
  type ClaimsExchangeProfileVersionView,
  type ClaimsExchangeScopeView,
  type CurrentUsability,
  type DecisionCode,
  type DerivedScope,
  EXTERNAL_ONBOARDING,
  type Environment,
  type EventCode,
  PROFILE_CONTRACT_VERSION,
  type ProfileErrorCode,
  type ProfileResult,
  REGISTER_PERMISSION,
  REVIEW_PERMISSION,
  ROUTE_REGISTRY,
  type RouteType,
  SUSPEND_PERMISSION,
  type ScopeKey,
  TRANSMISSION_AUTHORITY,
} from './claims-exchange-profile.types.ts'
import { evaluateUsability, selectForRoute } from './claims-exchange-profile.usability.ts'
import { isEnvironment, isProfileUuid, isRegisteredPair, isRouteType, validateRegistration, validateReview, validateSuspension } from './claims-exchange-profile.validation.ts'

// A9.1 §11 — every write (R1 registration, R2 review, R3 suspension) is one SERIALIZABLE transaction, "lock then
// verify", in this exact order:
// 1. the facility row FOR UPDATE — the same row lock A2's regulatory writers take — always the first statement;
// 2. FOR SHARE on the actor's granting rows (membership_roles + role_permissions granting the event's permission);
// 3. for a registration and an approval, FOR SHARE on the custodian's granting rows (integrationProfile.register);
// 4. for a registration and an approval, FOR SHARE on every regulatory profile of the facility;
// 5. the scope history is re-read and every precondition evaluated on the locked rows;
// 6. the version and/or event, then exactly one audit row, then commit.
// A grant, membership role or regulatory profile changed and committed after this transaction's snapshot makes its
// FOR SHARE raise a serialization failure (40001); the transaction then starts again from step 1 on a fresh snapshot
// and gives the correct refusal or success. A change that starts after the locks waits for this commit. The database
// insert guards re-check every rule on the same rows. Retries are bounded (3); an unknown commit outcome is reconciled
// against the exact recorded event and never replayed blindly. Nothing here reads a vault, a secret or the network.

class ProfileRefusal extends Error {
  readonly code: ProfileErrorCode
  constructor(code: ProfileErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

function refuse(code: ProfileErrorCode, message: string): never {
  throw new ProfileRefusal(code, message)
}

const NOT_FOUND_MESSAGE = 'facility or claims-exchange profile not found'
const FORBIDDEN_MESSAGE = 'permission denied'
const INTEGRITY_MESSAGE = "the scope's stored profile history is inconsistent; nothing was derived or recorded"
const MAX_ATTEMPTS = 3

const REFUSAL_CODE: Record<Exclude<Admission, { ok: true }>['refusal'], ProfileErrorCode> = {
  LIVE_VERSION_EXISTS: 'CLAIMS_EXCHANGE_PROFILE_LIVE_VERSION_EXISTS',
  PREDECESSOR_MISMATCH: 'CLAIMS_EXCHANGE_PROFILE_PREDECESSOR_MISMATCH',
  TRANSITION_REFUSED: 'CLAIMS_EXCHANGE_PROFILE_TRANSITION_REFUSED',
  STALE: 'CLAIMS_EXCHANGE_PROFILE_STALE',
  NOT_INDEPENDENT: 'CLAIMS_EXCHANGE_PROFILE_NOT_INDEPENDENT',
}

// A serialization failure, a deadlock or a competing writer's unique sequence: retried on a fresh transaction. A 40001
// raised at COMMIT reaches here from the pg driver adapter as a DriverAdapterError of kind TransactionWriteConflict.
const isRetryable = (error: unknown) =>
  (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2034' || error.code === 'P2002')) ||
  (error instanceof Error && error.name === 'DriverAdapterError' && (error.cause as { kind?: unknown } | undefined)?.kind === 'TransactionWriteConflict') ||
  (error instanceof Error && /could not serialize access|40001|deadlock detected|40P01|duplicate key value violates unique constraint|23505/.test(error.message))

// A lost connection or transaction leaves the outcome unknown: never written again blindly.
const isUnknownOutcome = (error: unknown) =>
  (error instanceof Prisma.PrismaClientKnownRequestError && ['P1001', 'P1002', 'P1008', 'P1017', 'P2028'].includes(error.code)) ||
  (error instanceof Error && /Connection terminated|ECONNRESET|server closed the connection|Transaction already closed|Transaction API error/i.test(error.message))

// The database guards are the backstop behind every service check; each refusal keeps its contract code.
const GUARD_CODES: [RegExp, ProfileErrorCode][] = [
  [/claims_exchange_profile_member/, 'FORBIDDEN'],
  [/claims_exchange_profile_custody/, 'CLAIMS_EXCHANGE_PROFILE_CUSTODY_INVALID'],
  [/claims_exchange_profile_evidence_expired/, 'CLAIMS_EXCHANGE_PROFILE_EVIDENCE_EXPIRED'],
  [/claims_exchange_profile_evidence_unverified/, 'CLAIMS_EXCHANGE_PROFILE_EVIDENCE_UNVERIFIED'],
  [/claims_exchange_profile_credential_missing/, 'CLAIMS_EXCHANGE_PROFILE_CREDENTIAL_REFERENCE_MISSING'],
  [/claims_exchange_profile_evidence:/, 'CLAIMS_EXCHANGE_PROFILE_INVALID'],
  [/claims_exchange_profile_regulatory/, 'CLAIMS_EXCHANGE_PROFILE_SCOPE_INCOMPATIBLE'],
  [/claims_exchange_profile_live/, 'CLAIMS_EXCHANGE_PROFILE_LIVE_VERSION_EXISTS'],
  [/claims_exchange_profile_predecessor/, 'CLAIMS_EXCHANGE_PROFILE_PREDECESSOR_MISMATCH'],
  [/claims_exchange_profile_stale/, 'CLAIMS_EXCHANGE_PROFILE_STALE'],
  [/claims_exchange_profile_independence/, 'CLAIMS_EXCHANGE_PROFILE_NOT_INDEPENDENT'],
  [/claims_exchange_profile_transition/, 'CLAIMS_EXCHANGE_PROFILE_TRANSITION_REFUSED'],
  [/claims_exchange_profile_(time|coherence|fingerprint|sequence|registration)|claims_exchange_profile_(versions|events) is append-only/, 'CLAIMS_EXCHANGE_PROFILE_CONFLICT'],
]
const guardCode = (error: unknown): ProfileErrorCode | null => (error instanceof Error ? (GUARD_CODES.find(([pattern]) => pattern.test(error.message))?.[1] ?? null) : null)

// ---- shared steps of a write ------------------------------------------------------------------------------------

type Actor = { userId: string; membershipId: string }

// Step 1 and the actor's own membership; step 2 its granting rows.
async function lockFacilityAndActor(facilityId: string, actorUserId: string, permission: string, tx: DbClient) {
  if (!(await lockRowForUpdate(tx, 'facilities', facilityId))) return refuse('NOT_FOUND', NOT_FOUND_MESSAGE)
  await concurrencyProbe('claimsExchangeProfile.facility_locked')
  const facility = (await findFacility(facilityId, tx)) ?? refuse('NOT_FOUND', NOT_FOUND_MESSAGE)
  const membership = await findActorMembership(facility.organizationId, actorUserId, tx)
  if (!membership) return refuse('NOT_FOUND', NOT_FOUND_MESSAGE)
  if ((await lockGrantingRows(membership.id, permission, tx)) === 0) return refuse('FORBIDDEN', FORBIDDEN_MESSAGE)
  await concurrencyProbe('claimsExchangeProfile.actor_locked')
  return { facility, actor: { userId: actorUserId, membershipId: membership.id } as Actor }
}

// Step 3 — custody (§5.1): a same-organization membership granting integrationProfile.register. A foreign, missing or
// non-granting membership is the same refusal, so a foreign membership's existence is never revealed.
async function lockCustodian(organizationId: string, custodianMembershipId: string, tx: DbClient): Promise<boolean> {
  const custodian = await findMembership(custodianMembershipId, tx)
  if (!custodian || custodian.organizationId !== organizationId) return false
  const granted = (await lockGrantingRows(custodianMembershipId, REGISTER_PERMISSION, tx)) > 0
  await concurrencyProbe('claimsExchangeProfile.custodian_locked')
  return granted
}

// Step 4 and §3.2 — today's route-filtered selection on the locked profiles.
async function lockedSelection(facilityId: string, routeType: string, onDate: string, tx: DbClient) {
  const profiles = await lockFacilityProfiles(facilityId, tx)
  await concurrencyProbe('claimsExchangeProfile.profiles_locked')
  return { profiles, selected: selectForRoute(routeType, activeOn(profiles, onDate)) }
}

const activeOn = (profiles: RegulatoryProfileRow[], onDate: string) =>
  profiles.filter((p) => p.status === 'ACTIVE' && p.effectiveFrom <= onDate && (p.effectiveTo === null || p.effectiveTo >= onDate))

// Step 5 — the scope's stored history through the pure reducer; an inconsistent history refuses everything.
async function scopeHistory(scope: ScopeKey, tx: DbClient): Promise<{ versions: VersionRecord[]; events: EventRecord[]; derived: DerivedScope }> {
  const versions = await findScopeVersions(scope, tx)
  const events = await findScopeEvents(scope, versions.map((v) => v.id), tx)
  const derived = deriveScope(scope, versions, events)
  if (!derived.ok) return refuse('CLAIMS_EXCHANGE_PROFILE_INTEGRITY', INTEGRITY_MESSAGE)
  return { versions, events, derived: derived.value }
}

const admitted = (admission: Admission) => {
  if (!admission.ok) refuse(REFUSAL_CODE[admission.refusal], `${admission.detail}; nothing was written`)
}

// Step 6 — one event and one metadata-only audit. No reference value and no hash or presence of a credential or
// certificate reference enters the audit.
async function appendEvent(event: NewEvent, fingerprint: string, tx: DbClient) {
  await insertEvent(event, tx)
  await concurrencyProbe('claimsExchangeProfile.inserted')
  await recordAuditEvent(
    {
      organizationId: event.organizationId,
      actorUserId: event.actorUserId,
      actionCode: 'claims_exchange_profile.recorded',
      entityType: 'CLAIMS_EXCHANGE_PROFILE_EVENT',
      entityId: event.id,
      beforeState: null,
      afterState: {
        versionId: event.profileVersionId,
        eventId: event.id,
        eventCode: event.eventCode,
        decisionCode: event.decisionCode,
        reasonCode: event.reasonCode,
        sequence: event.sequence,
        routeType: event.routeType,
        environment: event.environment,
        configurationFingerprintSha256: fingerprint,
      },
    },
    tx,
  )
  await concurrencyProbe('claimsExchangeProfile.audited')
}

// The bounded retry loop shared by R1–R3. `attempted` holds the exact event of the current attempt for reconciliation.
async function runWrite(
  facilityId: string,
  work: (tx: DbClient, attempted: { event: NewEvent | null }) => Promise<string>,
): Promise<ProfileResult<ClaimsExchangeProfileVersionView>> {
  for (let attempt = 1; ; attempt += 1) {
    const attempted: { event: NewEvent | null } = { event: null }
    try {
      const view = await prisma.$transaction(
        async (tx) => {
          const versionId = await work(tx, attempted)
          return readVersionView(facilityId, versionId, tx)
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 10_000, timeout: 60_000 },
      )
      // After the commit: a connection lost here leaves the client without an answer although the event is recorded.
      await concurrencyProbe('claimsExchangeProfile.committed')
      return view
    } catch (error) {
      if (error instanceof ProfileRefusal) return { ok: false, code: error.code, message: error.message }
      if (isRetryable(error)) {
        if (attempt < MAX_ATTEMPTS) continue
        return { ok: false, code: 'CLAIMS_EXCHANGE_PROFILE_CONFLICT', message: 'concurrent changes kept conflicting with this request; nothing was written' }
      }
      const guarded = guardCode(error)
      if (guarded) return { ok: false, code: guarded, message: 'the database refused the event; nothing was written' }
      if (isUnknownOutcome(error)) return reconcile(facilityId, attempted.event)
      throw error
    }
  }
}

// An unknown outcome: the exact attempted event (id, version, sequence, code, actor) is looked up on a fresh read. When
// it is recorded, its version is answered as recorded (no second event); otherwise 409.
async function reconcile(facilityId: string, event: NewEvent | null): Promise<ProfileResult<ClaimsExchangeProfileVersionView>> {
  const conflict = (message: string): ProfileResult<never> => ({ ok: false, code: 'CLAIMS_EXCHANGE_PROFILE_CONFLICT', message })
  if (!event) return conflict('the request failed before an event was written; nothing was recorded')
  try {
    return await withReadSnapshot(undefined, async (tx) => {
      const found = await findExactEvent(event, tx)
      if (!found) return conflict('the committed history does not hold this event; nothing was recorded')
      return readVersionView(facilityId, event.profileVersionId, tx)
    })
  } catch {
    return conflict("the outcome could not be established; read the scope's history before trying again")
  }
}

// ---- R1 — registration ----------------------------------------------------------------------------------------

export async function registerProfile(facilityId: string, body: unknown, actorUserId: string): Promise<ProfileResult<ClaimsExchangeProfileVersionView>> {
  if (!isProfileUuid(facilityId)) return { ok: false, code: 'NOT_FOUND', message: NOT_FOUND_MESSAGE }
  const request = validateRegistration(body)
  if (!request.ok) return request
  const r = request.value
  const facility = facilityId.toLowerCase()

  return runWrite(facility, async (tx, attempted) => {
    const { facility: owner, actor } = await lockFacilityAndActor(facility, actorUserId, REGISTER_PERMISSION, tx)
    const custodyValid = await lockCustodian(owner.organizationId, r.credentialOwnerMembershipId, tx)
    const onDate = await readEvaluationDate(tx)
    const { selected } = await lockedSelection(facility, r.routeType, onDate, tx)

    if (r.onboardingEvidence.retrievedOn > onDate) refuse('CLAIMS_EXCHANGE_PROFILE_INVALID', 'onboardingEvidence.retrievedOn is after today; nothing was written')
    if (selected.length === 0) refuse('CLAIMS_EXCHANGE_PROFILE_REGULATORY_PROFILE_MISSING', 'no ACTIVE regulatory profile of the facility fits the route today; nothing was written')
    if (selected.length > 1) refuse('CLAIMS_EXCHANGE_PROFILE_REGULATORY_PROFILE_AMBIGUOUS', 'more than one ACTIVE regulatory profile of the facility fits the route today; nothing was written')
    if (!custodyValid) refuse('CLAIMS_EXCHANGE_PROFILE_CUSTODY_INVALID', 'the custodian must be a membership of this organization granting integrationProfile.register; nothing was written')
    if (r.onboardingEvidence.validUntil !== null && r.onboardingEvidence.validUntil < onDate) refuse('CLAIMS_EXCHANGE_PROFILE_EVIDENCE_EXPIRED', 'the onboarding evidence has expired; nothing was written')

    const scope: ScopeKey = { organizationId: owner.organizationId, facilityId: facility, routeType: r.routeType, environment: r.environment }
    const history = await scopeHistory(scope, tx)
    admitted(admitRegistration(history.derived, r.supersedesVersionId))

    const versionId = randomUUID()
    const fingerprintInput = {
      contractVersion: PROFILE_CONTRACT_VERSION,
      organizationId: owner.organizationId,
      facilityId: facility,
      facilityRegulatoryProfileId: selected[0].id,
      routeType: r.routeType,
      environment: r.environment,
      endpointProfileReference: r.endpointProfileReference,
      credentialOwnerMembershipId: r.credentialOwnerMembershipId,
      credentialSecretReference: r.credentialSecretReference,
      certificateSecretReference: r.certificateSecretReference,
      onboardingEvidenceReference: r.onboardingEvidence.reference,
      evidenceIssuer: r.onboardingEvidence.issuer,
      evidenceRetrievedOn: r.onboardingEvidence.retrievedOn,
      evidenceChecksumSha256: r.onboardingEvidence.checksumSha256,
      evidenceValidUntil: r.onboardingEvidence.validUntil,
      supersedesVersionId: r.supersedesVersionId,
    }
    const fingerprint = configurationFingerprint(fingerprintInput)
    await insertVersion(
      { id: versionId, ...fingerprintInput, recordedByUserId: actor.userId, recordedByMembershipId: actor.membershipId, configurationFingerprintSha256: fingerprint },
      tx,
    )
    const event: NewEvent = {
      id: randomUUID(),
      profileVersionId: versionId,
      ...scope,
      sequence: history.derived.lastSequence + 1,
      eventCode: 'REGISTER_PROFILE',
      priorEventId: null,
      decisionCode: null,
      reasonCode: null,
      actorUserId: actor.userId,
      actorMembershipId: actor.membershipId,
      contractVersion: PROFILE_CONTRACT_VERSION,
    }
    attempted.event = event
    await appendEvent(event, fingerprint, tx)
    return versionId
  })
}

// ---- R2 — review, R3 — suspension ------------------------------------------------------------------------------

async function versionOfFacility(facilityId: string, versionId: string, tx: DbClient): Promise<VersionRecord> {
  const version = await findVersion(versionId, tx)
  if (!version || version.facilityId !== facilityId) return refuse('NOT_FOUND', NOT_FOUND_MESSAGE)
  return version
}

export async function reviewProfile(facilityId: string, versionId: string, body: unknown, actorUserId: string): Promise<ProfileResult<ClaimsExchangeProfileVersionView>> {
  if (!isProfileUuid(facilityId) || !isProfileUuid(versionId)) return { ok: false, code: 'NOT_FOUND', message: NOT_FOUND_MESSAGE }
  const request = validateReview(body)
  if (!request.ok) return request
  const r = request.value
  const facility = facilityId.toLowerCase()
  const versionKey = versionId.toLowerCase()
  const approving = r.decisionCode === 'APPROVE_INTERNAL_CONFIGURATION'

  return runWrite(facility, async (tx, attempted) => {
    const { facility: owner, actor } = await lockFacilityAndActor(facility, actorUserId, REVIEW_PERMISSION, tx)
    const version = await versionOfFacility(facility, versionKey, tx)
    // Steps 3–4 only for an approval.
    const custodyValid = approving ? await lockCustodian(owner.organizationId, version.credentialOwnerMembershipId, tx) : true
    const onDate = await readEvaluationDate(tx)
    const locked = approving ? await lockedSelection(facility, version.routeType, onDate, tx) : null

    const history = await scopeHistory(version, tx)
    const target = history.derived.chain.find((v) => v.versionId === version.id) ?? refuse('CLAIMS_EXCHANGE_PROFILE_INTEGRITY', INTEGRITY_MESSAGE)
    admitted(admitVersionEvent(target, 'REVIEW', r.priorEventId, actor))

    if (approving && locked) {
      if (!custodyValid) refuse('CLAIMS_EXCHANGE_PROFILE_CUSTODY_INVALID', 'the custodian no longer holds integrationProfile.register in this organization; nothing was written')
      if (version.evidenceValidUntil !== null && version.evidenceValidUntil < onDate) refuse('CLAIMS_EXCHANGE_PROFILE_EVIDENCE_EXPIRED', 'the onboarding evidence has expired; nothing was written')
      if (version.evidenceChecksumSha256 === null) refuse('CLAIMS_EXCHANGE_PROFILE_EVIDENCE_UNVERIFIED', 'an approval needs the onboarding evidence checksum; nothing was written')
      if (ROUTE_REGISTRY[version.routeType as RouteType].credentialReferenceRequiredForApproval && !version.hasCredentialReference)
        refuse('CLAIMS_EXCHANGE_PROFILE_CREDENTIAL_REFERENCE_MISSING', 'a Dubai route is approved only with a credential reference; nothing was written')
      if (locked.selected.length === 0) refuse('CLAIMS_EXCHANGE_PROFILE_REGULATORY_PROFILE_MISSING', 'no ACTIVE regulatory profile of the facility fits the route today; nothing was written')
      if (locked.selected.length > 1) refuse('CLAIMS_EXCHANGE_PROFILE_REGULATORY_PROFILE_AMBIGUOUS', 'more than one ACTIVE regulatory profile of the facility fits the route today; nothing was written')
      if (locked.selected[0].id !== version.facilityRegulatoryProfileId)
        refuse('CLAIMS_EXCHANGE_PROFILE_SCOPE_INCOMPATIBLE', "the version's bound regulatory profile is no longer the facility's one eligible profile today; nothing was written")
    }

    const event: NewEvent = {
      id: randomUUID(),
      profileVersionId: version.id,
      organizationId: version.organizationId,
      facilityId: version.facilityId,
      routeType: version.routeType,
      environment: version.environment,
      sequence: history.derived.lastSequence + 1,
      eventCode: 'REVIEW_CONFIGURATION',
      priorEventId: target.latestEventId,
      decisionCode: r.decisionCode,
      reasonCode: r.reasonCode,
      actorUserId: actor.userId,
      actorMembershipId: actor.membershipId,
      contractVersion: PROFILE_CONTRACT_VERSION,
    }
    attempted.event = event
    await appendEvent(event, version.configurationFingerprintSha256, tx)
    return version.id
  })
}

export async function suspendProfile(facilityId: string, versionId: string, body: unknown, actorUserId: string): Promise<ProfileResult<ClaimsExchangeProfileVersionView>> {
  if (!isProfileUuid(facilityId) || !isProfileUuid(versionId)) return { ok: false, code: 'NOT_FOUND', message: NOT_FOUND_MESSAGE }
  const request = validateSuspension(body)
  if (!request.ok) return request
  const r = request.value
  const facility = facilityId.toLowerCase()
  const versionKey = versionId.toLowerCase()

  return runWrite(facility, async (tx, attempted) => {
    const { actor } = await lockFacilityAndActor(facility, actorUserId, SUSPEND_PERMISSION, tx)
    const version = await versionOfFacility(facility, versionKey, tx)
    const history = await scopeHistory(version, tx)
    const target = history.derived.chain.find((v) => v.versionId === version.id) ?? refuse('CLAIMS_EXCHANGE_PROFILE_INTEGRITY', INTEGRITY_MESSAGE)
    admitted(admitVersionEvent(target, 'SUSPEND', r.priorEventId, actor))
    const event: NewEvent = {
      id: randomUUID(),
      profileVersionId: version.id,
      organizationId: version.organizationId,
      facilityId: version.facilityId,
      routeType: version.routeType,
      environment: version.environment,
      sequence: history.derived.lastSequence + 1,
      eventCode: 'SUSPEND_CONFIGURATION',
      priorEventId: target.latestEventId,
      decisionCode: null,
      reasonCode: r.reasonCode,
      actorUserId: actor.userId,
      actorMembershipId: actor.membershipId,
      contractVersion: PROFILE_CONTRACT_VERSION,
    }
    attempted.event = event
    await appendEvent(event, version.configurationFingerprintSha256, tx)
    return version.id
  })
}

// ---- reads (§8, §9.3, §11.4) ------------------------------------------------------------------------------------

async function usabilityOf(version: VersionRecord, state: DerivedScope['chain'][number]['state'], onDate: string, tx: DbClient): Promise<{ currentUsability: CurrentUsability; blockingReasons: BlockingReason[] }> {
  const custodian = await findMembership(version.credentialOwnerMembershipId, tx)
  const custodyValid = !!custodian && custodian.organizationId === version.organizationId && (await grantsPermission(custodian.id, REGISTER_PERMISSION, tx))
  const bound = await findRegulatoryProfile(version.facilityRegulatoryProfileId, tx)
  const selected = selectForRoute(version.routeType, activeOn(await findFacilityProfiles(version.facilityId, tx), onDate))
  return evaluateUsability({
    state,
    routeType: version.routeType,
    environment: version.environment,
    evaluatedOn: onDate,
    evidenceValidUntil: version.evidenceValidUntil,
    custodyValid,
    boundProfile: bound && bound.facilityId === version.facilityId ? bound : null,
    selectedProfileIds: selected.map((p) => p.id),
  })
}

// R4 on the CALLER's transaction: the version as recorded, its events, and its usability now.
async function readVersionView(facilityId: string, versionId: string, tx: DbClient): Promise<ProfileResult<ClaimsExchangeProfileVersionView>> {
  const version = await findVersion(versionId, tx)
  if (!version || version.facilityId !== facilityId) return { ok: false, code: 'NOT_FOUND', message: NOT_FOUND_MESSAGE }
  const facility = await findFacility(facilityId, tx)
  if (!facility || facility.organizationId !== version.organizationId) return { ok: false, code: 'CLAIMS_EXCHANGE_PROFILE_INTEGRITY', message: INTEGRITY_MESSAGE }
  const versions = await findScopeVersions(version, tx)
  const events = await findScopeEvents(version, versions.map((v) => v.id), tx)
  const derived = deriveScope(version, versions, events)
  if (!derived.ok) return { ok: false, code: 'CLAIMS_EXCHANGE_PROFILE_INTEGRITY', message: INTEGRITY_MESSAGE }
  const target = derived.value.chain.find((v) => v.versionId === version.id)
  const bound = await findRegulatoryProfile(version.facilityRegulatoryProfileId, tx)
  if (!target || !bound) return { ok: false, code: 'CLAIMS_EXCHANGE_PROFILE_INTEGRITY', message: INTEGRITY_MESSAGE }
  const onDate = await readEvaluationDate(tx)
  const usability = await usabilityOf(version, target.state, onDate, tx)
  const own = events.filter((e) => e.profileVersionId === version.id)
  return {
    ok: true,
    value: {
      contractVersion: PROFILE_CONTRACT_VERSION,
      versionId: version.id,
      facilityId: version.facilityId,
      routeType: version.routeType as RouteType,
      environment: version.environment as Environment,
      facilityRegulatoryProfile: { id: bound.id, jurisdictionCode: bound.jurisdictionCode, regulatoryAuthorityCode: bound.regulatoryAuthorityCode },
      endpointProfileReference: version.endpointProfileReference,
      credentialSecretReference: { present: version.hasCredentialReference },
      certificateSecretReference: { present: version.hasCertificateReference },
      credentialOwnerMembershipId: version.credentialOwnerMembershipId,
      onboardingEvidence: {
        reference: version.onboardingEvidenceReference,
        issuer: version.evidenceIssuer,
        retrievedOn: version.evidenceRetrievedOn,
        checksumSha256: version.evidenceChecksumSha256,
        validUntil: version.evidenceValidUntil,
      },
      supersedesVersionId: version.supersedesVersionId,
      recordedAt: version.recordedAt.toISOString(),
      recordedByMembershipId: version.recordedByMembershipId,
      configurationFingerprintSha256: version.configurationFingerprintSha256,
      state: target.state,
      events: own.map((e) => ({
        eventId: e.id,
        sequence: e.sequence,
        eventCode: e.eventCode as EventCode,
        decisionCode: e.decisionCode as DecisionCode | null,
        reasonCode: e.reasonCode,
        actorMembershipId: e.actorMembershipId,
        recordedAt: e.recordedAt.toISOString(),
      })),
      currentUsability: usability.currentUsability,
      blockingReasons: usability.blockingReasons,
      evaluatedOn: onDate,
      credentialValidity: CREDENTIAL_VALIDITY,
      externalOnboarding: EXTERNAL_ONBOARDING,
      transmissionAuthority: TRANSMISSION_AUTHORITY,
    },
  }
}

// R5 on the CALLER's transaction — the read-only A9.2 handoff. No reference value of any kind.
async function readScopeView(facilityId: string, routeType: RouteType, environment: Environment, tx: DbClient): Promise<ProfileResult<ClaimsExchangeScopeView>> {
  const facility = await findFacility(facilityId, tx)
  if (!facility) return { ok: false, code: 'NOT_FOUND', message: NOT_FOUND_MESSAGE }
  const scope: ScopeKey = { organizationId: facility.organizationId, facilityId, routeType, environment }
  const versions = await findScopeVersions(scope, tx)
  const events = await findScopeEvents(scope, versions.map((v) => v.id), tx)
  const derived = deriveScope(scope, versions, events)
  if (!derived.ok) return { ok: false, code: 'CLAIMS_EXCHANGE_PROFILE_INTEGRITY', message: INTEGRITY_MESSAGE }
  const onDate = await readEvaluationDate(tx)
  const latest = derived.value.latest
  let latestVersion: ClaimsExchangeScopeView['latestVersion'] = null
  if (latest) {
    const record = versions.find((v) => v.id === latest.versionId)
    if (!record) return { ok: false, code: 'CLAIMS_EXCHANGE_PROFILE_INTEGRITY', message: INTEGRITY_MESSAGE }
    const usability = await usabilityOf(record, latest.state, onDate, tx)
    latestVersion = { versionId: record.id, configurationFingerprintSha256: record.configurationFingerprintSha256, state: latest.state, ...usability }
  }
  return {
    ok: true,
    value: {
      contractVersion: PROFILE_CONTRACT_VERSION,
      facilityId,
      routeType,
      environment,
      scopeState: derived.value.scopeState,
      latestVersion,
      chain: derived.value.chain.map((v) => ({ versionId: v.versionId, sequenceOfRegister: v.sequenceOfRegister, state: v.state })),
      evaluatedOn: onDate,
      credentialValidity: CREDENTIAL_VALIDITY,
      externalOnboarding: EXTERNAL_ONBOARDING,
      transmissionAuthority: TRANSMISSION_AUTHORITY,
    },
  }
}

// The public reads, each from one READ ONLY snapshot: no lock, no audit, no network, no vault or secret access. The
// `…On` forms answer on a transaction the caller already holds (the acceptance suite reads a planted history on the
// same rolled-back transaction that planted it).
export async function getProfileVersionOn(facilityId: string, versionId: string, tx: DbClient): Promise<ProfileResult<ClaimsExchangeProfileVersionView>> {
  if (!isProfileUuid(facilityId) || !isProfileUuid(versionId)) return { ok: false, code: 'NOT_FOUND', message: NOT_FOUND_MESSAGE }
  return readVersionView(facilityId.toLowerCase(), versionId.toLowerCase(), tx)
}

export async function getProfileScopeOn(facilityId: string, routeType: unknown, environment: unknown, tx: DbClient): Promise<ProfileResult<ClaimsExchangeScopeView>> {
  if (!isProfileUuid(facilityId)) return { ok: false, code: 'NOT_FOUND', message: NOT_FOUND_MESSAGE }
  if (!isRouteType(routeType) || !isEnvironment(environment)) return { ok: false, code: 'CLAIMS_EXCHANGE_PROFILE_INVALID', message: 'unknown route type or environment' }
  if (!isRegisteredPair(routeType, environment)) return { ok: false, code: 'CLAIMS_EXCHANGE_PROFILE_ROUTE_NOT_REGISTERED', message: `${routeType} is not registered for ${environment}` }
  return readScopeView(facilityId.toLowerCase(), routeType, environment, tx)
}

export async function getProfileVersion(facilityId: string, versionId: string): Promise<ProfileResult<ClaimsExchangeProfileVersionView>> {
  return withReadSnapshot(undefined, (tx) => getProfileVersionOn(facilityId, versionId, tx))
}

export async function getProfileScope(facilityId: string, routeType: unknown, environment: unknown): Promise<ProfileResult<ClaimsExchangeScopeView>> {
  return withReadSnapshot(undefined, (tx) => getProfileScopeOn(facilityId, routeType, environment, tx))
}
