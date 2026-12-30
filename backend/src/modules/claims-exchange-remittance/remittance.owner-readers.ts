// A9.9 C1 — thin adapters over the owners' own exported, transaction-aware readers. No owner logic is re-implemented and no
// owner row is written. A6.7 owns the frozen bytes, digests and seal; A9.4 owns the strict decoder; A9.6 owns the attempt
// and its event reducer; A9.5 owns the intent and its event reducer.
//
// The submission is always the one the caller names. No list of a Claim's freezes, no correction chain and no "latest"
// lookup exists here, so a later freeze can never take the place of the submitted one.

import type { DbClient } from '../../shared/database/database.types.ts'
import { packageSealSha256, sha256Hex } from '../claim-evidence/claim-evidence.hash.ts'
import { findFreezeById, findFreezeOwnership } from '../claim-submission/claim-submission.repository.ts'
import { getFrozenSubmission } from '../claim-submission/claim-submission.service.ts'
import { findIntentById } from '../claims-exchange-outbox/outbox.repository.ts'
import { getOutboxIntentOf } from '../claims-exchange-outbox/outbox.service.ts'
import { findAttemptOwnership } from '../claims-exchange-transport/transport.repository.ts'
import { getTransportAttemptOf } from '../claims-exchange-transport/transport.service.ts'
import { decodeFrozenPayload } from '../dubai-claim-mapping/map.decoder.ts'
import { isFrozenVersionPair, isVersionPair } from './remittance.policy.ts'
import { SYNTHETIC_ENVIRONMENT, SYNTHETIC_ROUTE_TYPE, type FrozenIdentity, type OwnerHead } from './remittance.types.ts'

export type FrozenRead = { ok: true; value: FrozenIdentity } | { ok: false; reason: 'MISSING' } | { ok: false; reason: 'INTEGRITY'; check: string }
const broken = (check: string) => ({ ok: false as const, reason: 'INTEGRITY' as const, check })

// The pre-read, on the ordinary login. A6.7 recomputes both digests from the stored bytes and throws its own conflict on a
// mismatch; the package seal is recomputed here with A6.7's own function, and the facility is the frozen header's.
export async function readFrozenIdentity(submissionId: string, tx: DbClient): Promise<FrozenRead> {
  const ownership = await findFreezeOwnership(submissionId, tx)
  const record = await findFreezeById(submissionId, tx)
  if (!ownership || !record) return { ok: false, reason: 'MISSING' }
  let frozen: Awaited<ReturnType<typeof getFrozenSubmission>>
  try {
    frozen = await getFrozenSubmission(record.claimId, submissionId, tx)
  } catch (error) {
    if (error instanceof Error && (error as { code?: unknown }).code === 'CLAIM_SUBMISSION_CONFLICT') return broken('FREEZE_DIGEST')
    throw error
  }
  if (!frozen) return broken('FREEZE_PACKAGE')
  const { submission } = frozen
  if (!isVersionPair(submission.submissionContractVersion, submission.payloadSchemaVersion)) return broken('FREEZE_VERSIONS')
  const { manifestSha256, packageSealSha256: storedSeal } = submission.evidencePackage
  if (sha256Hex(frozen.canonicalPayloadBytes) !== submission.payloadSha256 || sha256Hex(frozen.manifestBytes) !== manifestSha256) return broken('FREEZE_DIGEST')
  const seal = packageSealSha256(submission.payloadSha256, manifestSha256, {
    claimId: submission.claimId,
    draftAssessmentId: submission.draftAssessmentId,
    approvalReviewEventId: submission.approvalDecisionId,
    pricingRunId: submission.pricingRunId,
  })
  if (seal !== storedSeal) return broken('FREEZE_SEAL')
  const decoded = decodeFrozenPayload(frozen.canonicalPayloadBytes)
  if (!decoded.ok || decoded.value.version !== submission.payloadSchemaVersion) return broken('FREEZE_PAYLOAD')
  return {
    ok: true,
    value: {
      submissionId: submission.submissionId,
      claimId: submission.claimId,
      organizationId: ownership.organizationId,
      facilityId: decoded.value.payload.header.facilityId,
      payloadSha256: submission.payloadSha256,
      manifestSha256,
      packageSealSha256: storedSeal,
      submissionContractVersion: submission.submissionContractVersion,
      payloadSchemaVersion: submission.payloadSchemaVersion,
      lineSequences: decoded.value.payload.lines.map((line) => line.sequence),
    },
  }
}

export type AttemptRead =
  | { kind: 'NOT_FOUND' } // missing, or of another organization: never told apart
  | { kind: 'OTHER_SUBMISSION' }
  | { kind: 'BROKEN'; check: string }
  | { kind: 'BOUND'; begun: boolean; attempt: OwnerHead; intent: OwnerHead }

// The attempt on the caller's transaction. Its organization is read alone and first: for another organization nothing more
// is read, so a damaged history there answers exactly like a missing attempt. Then A9.6 and A9.5 each reduce their full
// event history. Then (Decision Record v3, section 1):
//   W8a  the identities and digests are equal in the frozen identity, A9.5 and A9.6;
//   W8b  the version pair stored on the A9.5 intent is the freeze's. A9.5's reader answer does not carry it, so it is read
//        from A9.5's own exported record of the same intent in the same transaction;
//   W8c  the facts A6.7 does not have — route, environment, profile version and fingerprint, release event and correction
//        lineage — are equal between A9.5 and A9.6. They are the recorded facts A9.6 copied from the intent; whether they are
//        still current is not judged again.
// All three are judged before any interpretation, so a contradiction is a 409 for every outcome that names this attempt. The
// insert guard compares them again, but only for a linked envelope: a quarantined one does not store the attempt.
export async function readBoundAttempt(frozen: FrozenIdentity, attemptId: string, tx: DbClient): Promise<AttemptRead> {
  const ownership = await findAttemptOwnership(attemptId, tx)
  if (ownership?.organizationId !== frozen.organizationId) return { kind: 'NOT_FOUND' }
  const read = await getTransportAttemptOf(attemptId, tx)
  if (!read.ok) return { kind: 'BROKEN', check: 'ATTEMPT_OWNER' }
  const attempt = read.value
  if (attempt.submissionId !== frozen.submissionId) return { kind: 'OTHER_SUBMISSION' }
  const owner = await getOutboxIntentOf(attempt.outboxIntentId, tx)
  if (!owner.ok) return { kind: 'BROKEN', check: 'INTENT_OWNER' }
  const intent = owner.value
  if (attempt.attemptId !== attemptId || intent.intentId !== attempt.outboxIntentId) return { kind: 'BROKEN', check: 'OWNER_IDENTITY' }
  const facts = [attempt, intent]
  const same = facts.every(
    (fact) =>
      fact.organizationId === frozen.organizationId &&
      fact.facilityId === frozen.facilityId &&
      fact.claimId === frozen.claimId &&
      fact.submissionId === frozen.submissionId &&
      fact.payloadSha256 === frozen.payloadSha256 &&
      fact.manifestSha256 === frozen.manifestSha256 &&
      fact.packageSealSha256 === frozen.packageSealSha256,
  )
  if (!same) return { kind: 'BROKEN', check: 'IDENTITY_CHAIN' }
  const stored = await findIntentById(intent.intentId, tx)
  if (!stored || !isFrozenVersionPair(frozen, stored)) return { kind: 'BROKEN', check: 'VERSION_PAIR' }
  const sameRecorded =
    attempt.routeType === intent.routeType &&
    attempt.environment === intent.environment &&
    attempt.profileVersionId !== null &&
    attempt.profileVersionId === intent.profileVersionId &&
    attempt.profileFingerprintSha256 !== null &&
    attempt.profileFingerprintSha256 === intent.profileFingerprintSha256 &&
    attempt.releaseEventId === intent.releaseEventId &&
    attempt.correctionLineageDigest === intent.correctionLineageDigest
  if (!sameRecorded) return { kind: 'BROKEN', check: 'RECORDED_CHAIN' }
  if (facts.some((fact) => fact.routeType !== SYNTHETIC_ROUTE_TYPE || fact.environment !== SYNTHETIC_ENVIRONMENT)) return { kind: 'BROKEN', check: 'ROUTE' }
  return {
    kind: 'BOUND',
    begun: attempt.events.some((event) => event.eventCode === 'BEGIN_INVOCATION'),
    attempt: { id: attempt.attemptId, lastEventId: attempt.lastEventId, lastSequence: attempt.lastSequence },
    intent: { id: intent.intentId, lastEventId: intent.latestEventId, lastSequence: intent.lastSequence },
  }
}
