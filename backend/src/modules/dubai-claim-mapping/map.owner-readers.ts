// A9.4 D3, D5, D6, D8, D9 — thin adapters over the owners' own exported, transaction-aware readers. Every read runs on
// the caller's one READ ONLY snapshot. There is no shadow SQL over an owner's table: each fact comes from the owner's
// reader (the only SQL here reads the snapshot's own transaction timestamp). Nothing is written or locked.

import { Prisma } from '../../../generated/prisma/client.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { packageSealSha256 } from '../claim-evidence/claim-evidence.hash.ts'
import { getCurrentLifecycle } from '../claim-lifecycle/claim-lifecycle.service.ts'
import { findFreezeById, findFreezeOwnership } from '../claim-submission/claim-submission.repository.ts'
import { getFrozenSubmission } from '../claim-submission/claim-submission.service.ts'
import { selectRouteCandidateOf } from '../claims-exchange-route/route.service.ts'
import { findLatestRights } from '../coding-release/coding-release.repository.ts'
import { findExternalIdentifiersByOrganizationId } from '../external-identifier/external-identifier.repository.ts'
import type { BindingRow } from './map.policy.ts'
import { DUBAI_AUTHORITY, DUBAI_JURISDICTION, SYNTHETIC_BINDING_SOURCE, type Environment, type RouteType } from './map.types.ts'

// The transaction timestamp of this snapshot, ISO UTC with milliseconds (as A9.2 reads it).
export async function readSnapshotInstant(tx: DbClient): Promise<string> {
  const [row] = await tx.$queryRaw<{ at: string }[]>(Prisma.sql`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`)
  return row.at
}

// D3 step 1 — the freeze's Claim and stored contract metadata, and its owning organization (A6.7's own readers).
export async function readFreezeHead(submissionId: string, tx: DbClient) {
  const record = await findFreezeById(submissionId, tx)
  if (!record) return null
  const ownership = await findFreezeOwnership(submissionId, tx)
  if (!ownership) return null
  return {
    claimId: record.claimId,
    organizationId: ownership.organizationId,
    submissionContractVersion: record.submissionContractVersion,
    payloadSchemaVersion: record.payloadSchemaVersion,
    payloadSha256: record.payloadSha256,
  }
}

// D3 step 2 — the exact frozen bytes through A6.7's documented "transaction-aware internal read for A6.8/A9". The owner
// verifies both stored digests and throws its own conflict on a mismatch; that is answered as a digest refusal, exactly
// as A7.1 revenue-evidence does. A submission without its evidence package is answered as null.
export type FrozenRead =
  | { ok: true; value: NonNullable<Awaited<ReturnType<typeof getFrozenSubmission>>> }
  | { ok: false; reason: 'DIGEST' | 'EVIDENCE_PACKAGE' }
export async function readFrozenBytes(claimId: string, submissionId: string, tx: DbClient): Promise<FrozenRead> {
  try {
    const frozen = await getFrozenSubmission(claimId, submissionId, tx)
    return frozen ? { ok: true, value: frozen } : { ok: false, reason: 'EVIDENCE_PACKAGE' }
  } catch (error) {
    if (error instanceof Error && /do not match their stored digests/.test(error.message)) return { ok: false, reason: 'DIGEST' }
    throw error
  }
}

// D3 step 3 — the package seal recomputed with A6.7's own exported function over the stored digests and identity.
export function recomputedSeal(frozen: Extract<FrozenRead, { ok: true }>['value']): string | null {
  const submission = frozen.submission
  try {
    return packageSealSha256(submission.payloadSha256, submission.evidencePackage.manifestSha256, {
      claimId: submission.claimId,
      draftAssessmentId: submission.draftAssessmentId,
      approvalReviewEventId: submission.approvalDecisionId,
      pricingRunId: submission.pricingRunId,
    })
  } catch {
    return null
  }
}

// D8 — A6.8's derived lifecycle state, copied verbatim; never a gate.
export async function readLifecycleState(submissionId: string, tx: DbClient): Promise<string | null> {
  const lifecycle = await getCurrentLifecycle(submissionId, tx)
  return lifecycle.ok ? lifecycle.value.state : null
}

// D5/D6 — A9.2 decides the route candidate for the FROZEN header facility on this same transaction.
export async function readRouteCandidate(facilityId: string, routeType: RouteType, environment: Environment, tx: DbClient) {
  return selectRouteCandidateOf(facilityId, routeType, environment, tx)
}

// D9 — the organization's A2.9 identifiers through A2.9's own reader. Only rows of the pinned synthetic source system are
// kept; every other identifier is discarded in memory and never read further.
export async function readSyntheticBindingRows(organizationId: string, tx: DbClient): Promise<BindingRow[]> {
  const rows = await findExternalIdentifiersByOrganizationId(organizationId, tx)
  return rows
    .filter((row) => row.sourceSystem === SYNTHETIC_BINDING_SOURCE)
    .map((row) => ({ id: row.id, sourceSystem: row.sourceSystem, externalValue: row.externalValue, facilityId: row.facilityId, payerId: row.payerId }))
}

// D7 / R4 — CRG's latest recorded rights decision per code system for AE-DU / DHA (CRG's own reader).
export async function readLatestRights(tx: DbClient): Promise<Map<string, string>> {
  const rows = await findLatestRights(DUBAI_JURISDICTION, DUBAI_AUTHORITY, tx)
  return new Map(rows.map((row) => [row.code_system, row.rights_status]))
}
