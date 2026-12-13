// A9.4 §5, §7 — one READ ONLY snapshot, owner readers only, no writes. Every read of one mapping shares one REPEATABLE
// READ transaction: A6.7's freeze and frozen bytes, CRG's submission coding status, A6.8's lifecycle, A9.2's route
// candidate for the frozen facility, A2.9's synthetic bindings and CRG's recorded rights. Nothing is locked, written,
// journaled or called outside. A database failure is thrown as the truthful operational error it is; no mapping is
// ever invented.

import type { DbClient } from '../../shared/database/database.types.ts'
import { withReadSnapshot } from '../../shared/database/read-snapshot.ts'
import { getSubmissionCodingProvenanceOf } from '../coding-validation/coding-validation.service.ts'
import { decodeFrozenPayload } from './map.decoder.ts'
import { mapFrozenClaim } from './map.mapper.ts'
import {
  readFreezeHead,
  readFrozenBytes,
  readLatestRights,
  readLifecycleState,
  readRouteCandidate,
  readSnapshotInstant,
  readSyntheticBindingRows,
  recomputedSeal,
} from './map.owner-readers.ts'
import {
  byFixedOrder,
  codingRightsOutcome,
  externalModeFailures,
  frozenDigestFailures,
  resolveSyntheticBinding,
  routeAndScopeFailures,
  sourceBindingSha256,
  withIdentityDigest,
  type BindingRow,
} from './map.policy.ts'
import { selectPackage, validatePackage } from './map.schema.ts'
import {
  CONTRACT_PAIR,
  DUBAI_MAP_CONTRACT,
  MAPPING_TABLE_VERSION,
  MESSAGES,
  ROUTE_CANDIDATE_CONTRACT,
  submissionContractVersions,
  type DubaiMappingRequest,
  type DubaiMappingResult,
  type Failure,
  type MappingErrorCode,
  type MappingOutcome,
  type MappingOutcomeDetail,
  type PayloadSchemaVersion,
  type RefusalStep,
  type SubmissionContractVersion,
  type Verdict,
} from './map.types.ts'
import { validateMappingRequest } from './map.validation.ts'

const refuse = (code: MappingErrorCode, step: RefusalStep): MappingOutcomeDetail => ({ ok: false, code, message: MESSAGES[code], step })

const isSubmissionContract = (value: string): value is SubmissionContractVersion => (submissionContractVersions as readonly string[]).includes(value)

// PRECONDITION: no authorization happens here. Call it only from an already authorized context; in A9.4 its only HTTP
// caller is the A9.4 route, after every permission check. outputBytes is returned to in-process callers only.
export async function prepareDubaiMappingOf(request: DubaiMappingRequest, tx: DbClient): Promise<MappingOutcome> {
  const outcome = await prepareDubaiMappingDetailOf(request, tx)
  if (outcome.ok) return outcome
  return { ok: false, code: outcome.code, message: outcome.message }
}

// D3, D5, D7, D8, D9 — every submission-scoped owner fact of one mapping, on the caller's transaction. The step-2 and
// step-3 refusals are answered here; the route candidate (D6) and the rights (D7) depend on the request and the decoded
// header and are read by the caller.
export type InputFacts = {
  submissionId: string
  claimId: string
  organizationId: string
  submissionContractVersion: SubmissionContractVersion
  payloadSchemaVersion: PayloadSchemaVersion
  payloadSha256: string
  frozenPayloadBytes: Uint8Array
  codingVerificationStatus: string
  lifecycleState: string
  bindingRows: BindingRow[]
  evaluatedAt: string
}
export type InputResolution = { ok: true; value: InputFacts } | { ok: false; code: MappingErrorCode; step: RefusalStep }

export async function resolveMappingInputsOf(submissionId: string, tx: DbClient): Promise<InputResolution> {
  const refused = (code: MappingErrorCode, step: RefusalStep): InputResolution => ({ ok: false, code, step })

  // Step 2 — the submission and its organization; missing is NOT_FOUND (the route answers a foreign one identically).
  const head = await readFreezeHead(submissionId, tx)
  if (!head) return refused('NOT_FOUND', 'S2_SUBMISSION')

  // Step 3 — the exact frozen bytes through A6.7, the digest recomputed here, the recomputed seal, the exact contract
  // pair, CRG's coding status and A6.8's lifecycle. Each contradiction is an integrity conflict, never repaired.
  const frozen = await readFrozenBytes(head.claimId, submissionId, tx)
  if (!frozen.ok) return refused('INTEGRITY_CONFLICT', frozen.reason === 'DIGEST' ? 'S3_PAYLOAD_DIGEST' : 'S3_EVIDENCE_PACKAGE')
  if (frozenDigestFailures(frozen.value.canonicalPayloadBytes, head.payloadSha256).length > 0) return refused('INTEGRITY_CONFLICT', 'S3_PAYLOAD_DIGEST')
  if (recomputedSeal(frozen.value) !== frozen.value.submission.evidencePackage.packageSealSha256) return refused('INTEGRITY_CONFLICT', 'S3_SEAL')
  if (!isSubmissionContract(head.submissionContractVersion) || CONTRACT_PAIR[head.submissionContractVersion] !== head.payloadSchemaVersion)
    return refused('INTEGRITY_CONFLICT', 'S3_CONTRACT_PAIR')
  const coding = await getSubmissionCodingProvenanceOf(submissionId, tx)
  if (!coding.ok) return refused('INTEGRITY_CONFLICT', 'S3_CODING_OWNER')
  const lifecycleState = await readLifecycleState(submissionId, tx)
  if (lifecycleState === null) return refused('INTEGRITY_CONFLICT', 'S3_LIFECYCLE_OWNER')

  return {
    ok: true,
    value: {
      submissionId,
      claimId: head.claimId,
      organizationId: head.organizationId,
      submissionContractVersion: head.submissionContractVersion,
      payloadSchemaVersion: head.payloadSchemaVersion as PayloadSchemaVersion,
      payloadSha256: head.payloadSha256,
      frozenPayloadBytes: frozen.value.canonicalPayloadBytes,
      codingVerificationStatus: coding.value.verificationStatus,
      lifecycleState,
      bindingRows: await readSyntheticBindingRows(head.organizationId, tx),
      evaluatedAt: await readSnapshotInstant(tx),
    },
  }
}

export async function prepareDubaiMappingDetailOf(request: DubaiMappingRequest, tx: DbClient): Promise<MappingOutcomeDetail> {
  // Step 1 — request shape, before any owner read.
  const valid = validateMappingRequest(request)
  if (!valid.ok) return refuse('VALIDATION_ERROR', 'S1_REQUEST')
  const { submissionId, messageFamily, mode, routeType, environment } = valid.value

  // Steps 2–3 — the owner facts, or the first refusal.
  const inputs = await resolveMappingInputsOf(submissionId, tx)
  if (!inputs.ok) return refuse(inputs.code, inputs.step)
  const facts = inputs.value
  const head = { claimId: facts.claimId, organizationId: facts.organizationId, payloadSha256: facts.payloadSha256 }
  const { submissionContractVersion, payloadSchemaVersion, lifecycleState, evaluatedAt } = facts

  // The server selects the package from (mode, messageFamily); the caller never names one (T050).
  const selected = selectPackage(mode, messageFamily)
  const packageCheck = selected ? validatePackage(selected) : null

  const base = {
    contractVersion: DUBAI_MAP_CONTRACT,
    submissionId,
    claimId: head.claimId,
    organizationId: head.organizationId,
    submissionContractVersion,
    payloadSchemaVersion,
    payloadSha256: head.payloadSha256,
    messageFamily,
    mode,
    routeType,
    environment,
    routeCandidateContract: ROUTE_CANDIDATE_CONTRACT,
    schemaPackage: packageCheck?.ok ? packageCheck.identity : null,
    codingVerificationStatus: facts.codingVerificationStatus,
    lifecycleState,
    externalReady: false,
    transportAuthorized: false,
    evaluatedAt,
  } as const

  const answer = (fields: { facilityId: string | null; routeProfileVersionId: string | null; routeFingerprintSha256: string | null; verdict: Verdict; failures: Failure[] }): MappingOutcomeDetail => {
    const result: DubaiMappingResult = {
      contractVersion: base.contractVersion,
      submissionId: base.submissionId,
      claimId: base.claimId,
      organizationId: base.organizationId,
      facilityId: fields.facilityId,
      submissionContractVersion: base.submissionContractVersion,
      payloadSchemaVersion: base.payloadSchemaVersion,
      payloadSha256: base.payloadSha256,
      messageFamily: base.messageFamily,
      mode: base.mode,
      routeType: base.routeType,
      environment: base.environment,
      routeCandidateContract: base.routeCandidateContract,
      routeProfileVersionId: fields.routeProfileVersionId,
      routeFingerprintSha256: fields.routeFingerprintSha256,
      schemaPackage: base.schemaPackage,
      codingVerificationStatus: base.codingVerificationStatus,
      lifecycleState: base.lifecycleState,
      verdict: fields.verdict,
      failures: fields.failures,
      sourceBindingSha256: null,
      outputByteLength: null,
      outputSha256: null,
      identity: null,
      externalReady: false,
      transportAuthorized: false,
      evaluatedAt: base.evaluatedAt,
    }
    return { ok: true, value: { result, outputBytes: null } }
  }

  // Step 4 — strict decode under the literal version, proved by the owner re-encode (D4).
  const decoded = decodeFrozenPayload(facts.frozenPayloadBytes)
  if (!decoded.ok)
    return answer({ facilityId: null, routeProfileVersionId: null, routeFingerprintSha256: null, verdict: 'BLOCKED', failures: [{ code: 'UNSUPPORTED_PAYLOAD', path: decoded.path }] })
  if (decoded.value.version !== payloadSchemaVersion) return refuse('INTEGRITY_CONFLICT', 'S3_DECODED_VERSION')
  const { header, commercial } = decoded.value.payload

  // Step 5 — A9.2 decides the route candidate for the FROZEN facility on this same transaction.
  const selection = await readRouteCandidate(header.facilityId, routeType, environment, tx)
  if (!selection.ok) return refuse(selection.code === 'VALIDATION_ERROR' ? 'VALIDATION_ERROR' : 'INTEGRITY_CONFLICT', 'S5_ROUTE_OWNER')
  const candidate = selection.value
  const routeFields = { facilityId: header.facilityId, routeProfileVersionId: candidate.profileVersionId, routeFingerprintSha256: candidate.profileFingerprintSha256 }

  // Step 6 — route, usability and scope.
  const scope = routeAndScopeFailures(routeType, candidate, {
    organizationId: head.organizationId,
    facilityId: header.facilityId,
    jurisdictionCode: header.jurisdictionCode,
    facilityRegulatoryProfileId: header.facilityRegulatoryProfileId,
  })
  if (scope.length > 0) return answer({ ...routeFields, verdict: 'BLOCKED', failures: scope })

  // Step 7 — external mode: no approved external package exists (R4). Rights are read only for frozen code systems.
  if (mode === 'EXTERNAL_SCHEMA') {
    const frozenSystems = decoded.value.version === 'A6-PAYLOAD-2' ? [...decoded.value.payload.coding.diagnoses, ...decoded.value.payload.coding.lines].map((b) => b.codeSystem) : null
    const rights = codingRightsOutcome(frozenSystems, frozenSystems === null ? new Map() : await readLatestRights(tx))
    return answer({ ...routeFields, verdict: 'SOURCE_NOT_ESTABLISHED', failures: externalModeFailures(rights) })
  }

  // Synthetic mode needs its pinned package intact.
  if (!selected || !packageCheck?.ok) return answer({ ...routeFields, verdict: 'BLOCKED', failures: [{ code: 'SCHEMA_INVALID', path: null }] })

  // Step 8 — D9 synthetic bindings: rows are counted, never values (S1).
  const rows = facts.bindingRows
  const provider = resolveSyntheticBinding(rows, 'PROVIDER', header.facilityId)
  const payer = resolveSyntheticBinding(rows, 'PAYER', commercial.payerId)
  const bindingFailures = [provider, payer].flatMap((resolution) => (resolution.ok ? [] : [resolution.failure])).sort(byFixedOrder)
  if (!provider.ok || !payer.ok) return answer({ ...routeFields, verdict: 'BLOCKED', failures: bindingFailures })

  // Steps 9–10 — the pure mapping, the XML 1.0 character check, the package's structural check and the round trip.
  const mapped = mapFrozenClaim(
    {
      submission: { submissionId, payloadSha256: head.payloadSha256, payloadSchemaVersion },
      decoded: decoded.value,
      provider: { externalRef: provider.binding.externalValue },
      payer: { externalRef: payer.binding.externalValue },
    },
    selected,
  )
  if (!mapped.ok) return answer({ ...routeFields, verdict: 'BLOCKED', failures: mapped.failures })

  // A conformant mapping exists only on a usable candidate, which always carries its profile version and fingerprint.
  if (candidate.profileVersionId === null || candidate.profileFingerprintSha256 === null || routeType !== 'DUBAI_DHPO_ECLAIMLINK')
    return refuse('INTEGRITY_CONFLICT', 'S5_ROUTE_OWNER')
  const bindingDigest = sourceBindingSha256(provider.binding, payer.binding)
  const identity = withIdentityDigest({
    contractVersion: DUBAI_MAP_CONTRACT,
    mappingTableVersion: MAPPING_TABLE_VERSION,
    submissionId,
    payloadSchemaVersion,
    payloadSha256: head.payloadSha256,
    facilityId: header.facilityId,
    messageFamily,
    mode: 'SYNTHETIC_FIXTURE',
    routeType,
    environment,
    routeCandidateContract: ROUTE_CANDIDATE_CONTRACT,
    routeProfileVersionId: candidate.profileVersionId,
    routeFingerprintSha256: candidate.profileFingerprintSha256,
    schemaPackageId: packageCheck.identity.packageId,
    schemaPackageSha256: packageCheck.identity.sha256,
    sourceBindingSha256: bindingDigest,
    verdict: 'SYNTHETIC_CONFORMANT',
    outputSha256: mapped.sha256,
    outputByteLength: mapped.byteLength,
  })
  const conformant = answer({ ...routeFields, verdict: 'SYNTHETIC_CONFORMANT', failures: [] })
  if (!conformant.ok) return conformant
  return {
    ok: true,
    value: {
      result: { ...conformant.value.result, sourceBindingSha256: bindingDigest, outputByteLength: mapped.byteLength, outputSha256: mapped.sha256, identity },
      outputBytes: mapped.bytes,
    },
  }
}

// The HTTP entry: one read-only snapshot for the whole mapping.
export async function prepareDubaiMapping(request: DubaiMappingRequest): Promise<MappingOutcome> {
  return withReadSnapshot(undefined, (tx) => prepareDubaiMappingOf(request, tx))
}
