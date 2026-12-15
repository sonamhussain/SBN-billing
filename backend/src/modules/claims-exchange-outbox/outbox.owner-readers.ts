// A9.5 §2.3 — thin adapters over the owners' own exported, transaction-aware readers. Every read runs on the caller's
// transaction (the registration's SERIALIZABLE transaction, or one READ ONLY snapshot). No owner logic is re-implemented
// and no owner row is written: A6.7 owns the frozen bytes, digests and seal; A9.4 owns the strict decoder and the Dubai
// mapping; A6.8 the lifecycle; A6.9 the correction chain; A9.2 the route candidate; A9.1 the profile version; A2 and A4
// the facility, regulatory profile and encounter rows.

import type { DbClient } from '../../shared/database/database.types.ts'
import { packageSealSha256, sha256Hex } from '../claim-evidence/claim-evidence.hash.ts'
import { getCurrentLifecycle } from '../claim-lifecycle/claim-lifecycle.service.ts'
import { getCorrectionChain } from '../claim-correction/claim-correction.service.ts'
import { findLinkByCorrected, findLinkByPrior } from '../claim-correction/claim-correction.repository.ts'
import { findFreezeById, findFreezeOwnership } from '../claim-submission/claim-submission.repository.ts'
import { getFrozenSubmission } from '../claim-submission/claim-submission.service.ts'
import { findClaimById } from '../claim/claim.repository.ts'
import { findEncounterById } from '../encounter/encounter.repository.ts'
import { findFacilityById } from '../facility/facility.repository.ts'
import { findFacilityRegulatoryProfileById } from '../facility-regulatory/facility-regulatory.repository.ts'
import { getProfileVersionOn } from '../claims-exchange-profile/claims-exchange-profile.service.ts'
import { selectRouteCandidateOf } from '../claims-exchange-route/route.service.ts'
import { decodeFrozenPayload } from '../dubai-claim-mapping/map.decoder.ts'
import { prepareDubaiMappingOf } from '../dubai-claim-mapping/map.service.ts'
import type { Environment, RouteType } from './outbox.types.ts'

// D3 A3 — the freeze's immutable Claim, contract metadata and frozen bytes, and its owning organization (A6.7's own
// readers). The bytes never change, so this is safe to read before any lock (A4 only identifies the facility to lock).
export async function readSubmissionHead(submissionId: string, tx: DbClient) {
  const record = await findFreezeById(submissionId, tx)
  if (!record) return null
  const ownership = await findFreezeOwnership(submissionId, tx)
  if (!ownership) return null
  return {
    claimId: record.claimId,
    organizationId: ownership.organizationId,
    submissionContractVersion: record.submissionContractVersion,
    payloadSchemaVersion: record.payloadSchemaVersion,
    frozenPayloadBytes: Buffer.from(record.canonicalPayloadBytes),
  }
}

// D3 B3 (1) — the exact frozen bytes through A6.7's documented "transaction-aware internal read for A6.8/A9". The owner
// verifies both stored digests and throws its own conflict on a mismatch; that is answered as a digest refusal. A
// submission of another Claim, or without its evidence package, is answered as null by the owner.
export type FrozenSource = NonNullable<Awaited<ReturnType<typeof getFrozenSubmission>>>
export type FrozenRead = { ok: true; value: FrozenSource } | { ok: false; reason: 'DIGEST' | 'MISSING' }
export async function readFrozenSource(claimId: string, submissionId: string, tx: DbClient): Promise<FrozenRead> {
  try {
    const frozen = await getFrozenSubmission(claimId, submissionId, tx)
    return frozen ? { ok: true, value: frozen } : { ok: false, reason: 'MISSING' }
  } catch (error) {
    if (error instanceof Error && /do not match their stored digests/.test(error.message)) return { ok: false, reason: 'DIGEST' }
    throw error
  }
}

// D3 B3 (2) — the payload and manifest digests recomputed with A6.7's own sha256Hex, and the package seal recomputed with
// A6.7's own packageSealSha256 over the stored digests and identity. A malformed seal input is answered as null.
export function recomputedDigests(frozen: FrozenSource): { payloadSha256: string; manifestSha256: string; packageSealSha256: string | null } {
  const submission = frozen.submission
  let seal: string | null
  try {
    seal = packageSealSha256(submission.payloadSha256, submission.evidencePackage.manifestSha256, {
      claimId: submission.claimId,
      draftAssessmentId: submission.draftAssessmentId,
      approvalReviewEventId: submission.approvalDecisionId,
      pricingRunId: submission.pricingRunId,
    })
  } catch {
    seal = null
  }
  return { payloadSha256: sha256Hex(frozen.canonicalPayloadBytes), manifestSha256: sha256Hex(frozen.manifestBytes), packageSealSha256: seal }
}

// D3 A4 / B3 (3) — A9.4's strict decoder: strict UTF-8, JSON object, literal schemaVersion, then the A6.6 owner
// re-encode, byte-identical. The frozen header it yields identifies the facility (C2).
export function decodeFrozen(bytes: Uint8Array) {
  const decoded = decodeFrozenPayload(bytes)
  if (!decoded.ok) return null
  const { header } = decoded.value.payload
  return {
    version: decoded.value.version,
    facilityId: header.facilityId,
    facilityRegulatoryProfileId: header.facilityRegulatoryProfileId,
    jurisdictionCode: header.jurisdictionCode,
  }
}
export type FrozenHeader = NonNullable<ReturnType<typeof decodeFrozen>>

// SC3 — the Claim's CURRENT encounter facility (A6.1 Claim row, A4.4 encounter row).
export async function readCurrentEncounterFacility(claimId: string, tx: DbClient): Promise<string | null> {
  const claim = await findClaimById(claimId, tx)
  if (!claim) return null
  const encounter = await findEncounterById(claim.encounterId, tx)
  return encounter?.facilityId ?? null
}

// SC4/SC5 — the A2 facility and regulatory profile rows.
export async function readFacility(facilityId: string, tx: DbClient) {
  const facility = await findFacilityById(facilityId, tx)
  return facility ? { id: facility.id, organizationId: facility.organizationId } : null
}
export async function readRegulatoryProfile(profileId: string, tx: DbClient) {
  const profile = await findFacilityRegulatoryProfileById(profileId, tx)
  return profile ? { id: profile.id, facilityId: profile.facilityId } : null
}

// B5/R3 — A6.8's derived lifecycle and the exact event it rests on.
export async function readLifecycle(submissionId: string, tx: DbClient) {
  const lifecycle = await getCurrentLifecycle(submissionId, tx)
  return lifecycle.ok ? { state: lifecycle.value.state, lastEventId: lifecycle.value.lastEventId, lastSequence: lifecycle.value.lastSequence } : null
}

// B6/R3 — A6.9's ordered correction chain of the Claim.
export async function readCorrectionChain(claimId: string, tx: DbClient) {
  const chain = await getCorrectionChain(claimId, tx)
  return chain.ok ? chain.value.items : null
}

// B6 — the A6.9 links that name this submission at either end (each end is unique), under whatever Claim they are
// recorded. A link of another Claim naming it is an inconsistent history, never ignored.
export async function readLinksNaming(submissionId: string, tx: DbClient) {
  const asPrior = await findLinkByPrior(submissionId, tx)
  const asCorrected = await findLinkByCorrected(submissionId, tx)
  return { asPrior: asPrior ? { claimId: asPrior.claimId } : null, asCorrected: asCorrected ? { claimId: asCorrected.claimId } : null }
}

// SC6/SC7 — A9.2 decides the route candidate for the FROZEN header facility on this same transaction.
export async function readRouteCandidate(facilityId: string, routeType: RouteType, environment: Environment, tx: DbClient) {
  return selectRouteCandidateOf(facilityId, routeType, environment, tx)
}

// SC9 — A9.1's own view of one version of the facility (its route, environment and stored fingerprint).
export async function readProfileVersion(facilityId: string, versionId: string, tx: DbClient) {
  const version = await getProfileVersionOn(facilityId, versionId, tx)
  return version.ok
    ? { versionId: version.value.versionId, facilityId: version.value.facilityId, routeType: version.value.routeType, environment: version.value.environment, fingerprint: version.value.configurationFingerprintSha256 }
    : null
}

// B7 (D9) — Dubai only: A9.4 in EXTERNAL_SCHEMA mode, as a gate that selects the hold reason, never as authority.
// Nothing from its answer is stored or returned.
export async function readDubaiExternalSchema(submissionId: string, routeType: RouteType, environment: Environment, tx: DbClient) {
  return prepareDubaiMappingOf({ submissionId, messageFamily: 'CLAIM_SUBMISSION', mode: 'EXTERNAL_SCHEMA', routeType, environment }, tx)
}
