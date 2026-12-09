// A9.3 §5 — one READ ONLY snapshot, owner readers only, no writes. Every read of one plan shares one REPEATABLE READ
// transaction: A4's Encounter and selected membership (through A5.3's minimal projections), the named A5.2 verification
// or A5.3 version and parent case, A4.3's commercial-coherence facts, the existence of records of the kind, and A9.2's
// route candidate on the same transaction. Nothing is locked, written, journaled or called outside. A database failure
// is thrown as the truthful operational error it is; no descriptor is ever invented.

import type { DbClient } from '../../shared/database/database.types.ts'
import { withReadSnapshot } from '../../shared/database/read-snapshot.ts'
import { selectRouteCandidateOf } from '../claims-exchange-route/route.service.ts'
import { findVerificationById, findVerificationsByEncounter } from '../eligibility-verification/eligibility-verification.repository.ts'
import {
  findAuthorizationById,
  findAuthorizationsByEncounter,
  findEncounterContext,
  findMaxVersionNumber,
  findMembershipCommercialContext,
  findVersionById,
} from '../prior-authorization/prior-authorization.repository.ts'
import { decideCommercialCoherence } from '../insurance-membership/insurance-membership.validation.ts'
import { findInsuranceProductOwnership, findNetworkOwnership, findPayerOwnership, findTpaOwnership } from '../insurance-membership/insurance-membership.repository.ts'
import { findProductNetworkByProductAndNetwork } from '../commercial-coverage/insurance-product.repository.ts'
import { routeFactsOf, toDescriptor } from './exchange-intent.adapter.ts'
import { checkPriorAuthorizationRelationship, planFromFacts, sourceContextMatches, type CurrentContext, type FrozenSourceContext } from './exchange-intent.policy.ts'
import { COMMERCIAL_INCOHERENCE_MESSAGE, MESSAGES, type IntentCode, type IntentPlan, type RefusalStep, type SourceRef } from './exchange-intent.types.ts'
import { canonicalId, validateIntentRequest } from './exchange-intent.validation.ts'

export type IntentInput = { kind: unknown; encounterId: unknown; routeType: unknown; environment: unknown; sourceId?: unknown }

// The refused Phase A step, kept for the acceptance suite; it never reaches a client.
export type IntentPlanDetail = IntentPlan | { ok: false; code: IntentCode; message: string; step: RefusalStep }

const refuse = (code: IntentCode, step: RefusalStep, message: string = MESSAGES[code]): IntentPlanDetail => ({ ok: false, code, message, step })

// PRECONDITION: no authorization happens here. Call it only from an already authorized context; in A9.3 its only caller
// is the A9.3 route, after every permission check.
export async function planExchangeIntentOf(input: IntentInput, tx: DbClient): Promise<IntentPlan> {
  const result = await planExchangeIntentDetailOf(input, tx)
  if (result.ok) return result
  return { ok: false, code: result.code, message: result.message }
}

export async function planExchangeIntentDetailOf(input: IntentInput, tx: DbClient): Promise<IntentPlanDetail> {
  // A1 — request shape, before any owner read.
  const request = validateIntentRequest(input.kind, input.routeType, input.environment, input.sourceId)
  if (!request.ok) return refuse('VALIDATION_ERROR', 'A1_REQUEST')
  const { kind, routeType, environment, sourceId } = request.value

  // A2 — the Encounter: malformed or missing is the identical NOT_FOUND.
  const encounterId = canonicalId(input.encounterId)
  if (encounterId === null) return refuse('NOT_FOUND', 'A2_ENCOUNTER')
  const encounter = await findEncounterContext(encounterId, tx)
  if (!encounter) return refuse('NOT_FOUND', 'A2_ENCOUNTER')
  const organizationId = encounter.patient.organizationId

  // A3/A4 — the named source, exactly, from its own owner; missing or on another Encounter is the identical NOT_FOUND.
  let frozen: FrozenSourceContext | null = null
  let sourceRef: SourceRef = { owner: 'A4.9', id: encounter.id }
  let relationship: ReturnType<typeof checkPriorAuthorizationRelationship> | null = null
  if (sourceId !== null && kind === 'ELIGIBILITY_CHECK') {
    const verification = await findVerificationById(sourceId, tx)
    if (!verification) return refuse('NOT_FOUND', 'A3_SOURCE_MISSING')
    if (verification.encounterId !== encounter.id) return refuse('NOT_FOUND', 'A4_SOURCE_FOREIGN')
    frozen = {
      kind,
      facts: {
        encounterId: verification.encounterId,
        insuranceMembershipId: verification.insuranceMembershipId,
        payerId: verification.payerId,
        tpaId: verification.tpaId,
        networkId: verification.networkId,
        insuranceProductId: verification.insuranceProductId,
        serviceDate: verification.serviceDate,
      },
    }
    sourceRef = { owner: 'A5.2', id: verification.id }
  }
  if (sourceId !== null && kind === 'PRIOR_AUTH_CHECK') {
    const version = await findVersionById(sourceId, tx)
    if (!version) return refuse('NOT_FOUND', 'A3_SOURCE_MISSING')
    const parent = await findAuthorizationById(version.priorAuthorizationId, tx)
    const maxVersion = parent ? await findMaxVersionNumber(parent.id, tx) : null
    relationship = checkPriorAuthorizationRelationship(
      encounter.id,
      { id: version.id, priorAuthorizationId: version.priorAuthorizationId, version: version.version },
      parent ? { id: parent.id, encounterId: parent.encounterId } : null,
      maxVersion,
    )
    if (!relationship.ok && relationship.code === 'NOT_FOUND') return refuse('NOT_FOUND', parent ? 'A4_SOURCE_FOREIGN' : 'A3_SOURCE_MISSING')
    if (parent && relationship.ok) {
      frozen = {
        kind,
        facts: {
          encounterId: parent.encounterId,
          insuranceMembershipId: parent.insuranceMembershipId,
          payerId: parent.payerId,
          tpaId: parent.tpaId,
          networkId: parent.networkId,
          insuranceProductId: parent.insuranceProductId,
          serviceDate: parent.serviceDate,
          facilityId: parent.facilityId,
          clinicianId: parent.clinicianId,
        },
      }
      sourceRef = {
        owner: 'A5.3',
        id: version.id,
        priorAuthorizationId: parent.id,
        version: version.version,
        laterVersionRecorded: maxVersion !== null && maxVersion > version.version,
      }
    }
  }

  // A5 — A9.2 decides the route on this same transaction; its refusals pass through, its answer is checked.
  const selection = await selectRouteCandidateOf(encounter.facilityId, routeType, environment, tx)
  if (!selection.ok) return refuse(selection.code, 'A5_ROUTE_OWNER')
  const route = routeFactsOf(selection.value, { organizationId, facilityId: encounter.facilityId, routeType, environment })
  if (!route.ok) return refuse('INTEGRITY_CONFLICT', 'A5_ROUTE_CONTRACT')

  // A6a — an owned version/parent relationship that contradicts itself.
  if (relationship && !relationship.ok) return refuse('INTEGRITY_CONFLICT', 'A6A_PARENT_VERSION')

  // A6b/A6c — the selected membership must exist, belong to the Encounter's Patient, and still satisfy A4.3's own
  // commercial-coherence decision, assembled through A4.3's own ownership readers (as A5.2, A5.3 and A5.5 do).
  let membership: CurrentContext['membership'] = null
  if (encounter.insuranceMembershipId !== null) {
    const selected = await findMembershipCommercialContext(encounter.insuranceMembershipId, tx)
    if (!selected || selected.patientId !== encounter.patientId) return refuse('INTEGRITY_CONFLICT', 'A6B_MEMBERSHIP')
    const coherence = decideCommercialCoherence({
      patientOrganizationId: organizationId,
      payerId: selected.payerId,
      payer: await findPayerOwnership(selected.payerId, tx),
      tpa: selected.tpaId ? await findTpaOwnership(selected.tpaId, tx) : ('not-supplied' as const),
      network: selected.networkId ? await findNetworkOwnership(selected.networkId, tx) : ('not-supplied' as const),
      product: selected.insuranceProductId ? await findInsuranceProductOwnership(selected.insuranceProductId, tx) : ('not-supplied' as const),
      productNetworkExists:
        selected.insuranceProductId && selected.networkId
          ? (await findProductNetworkByProductAndNetwork(selected.insuranceProductId, selected.networkId, tx)) !== null
          : ('not-applicable' as const),
    })
    if (!coherence.ok) return refuse('INTEGRITY_CONFLICT', 'A6C_COMMERCIAL_COHERENCE', COMMERCIAL_INCOHERENCE_MESSAGE)
    membership = { payerId: selected.payerId, tpaId: selected.tpaId, networkId: selected.networkId, insuranceProductId: selected.insuranceProductId }
  }

  // Phase B facts. Records of the kind matter only when no source is named (B3); only their existence is used.
  const current: CurrentContext = {
    encounterId: encounter.id,
    insuranceMembershipId: encounter.insuranceMembershipId,
    serviceDate: encounter.serviceDate,
    facilityId: encounter.facilityId,
    clinicianId: encounter.clinicianId,
    membership,
  }
  const recordsOfKindExist =
    sourceId === null
      ? kind === 'ELIGIBILITY_CHECK'
        ? (await findVerificationsByEncounter(encounter.id, tx)).length > 0
        : (await findAuthorizationsByEncounter(encounter.id, tx)).length > 0
      : false

  const plan = planFromFacts({
    kind,
    hasSelectedMembership: membership !== null,
    sourceNamed: sourceId !== null,
    sourceContextMatches: frozen !== null && sourceContextMatches(frozen, current),
    recordsOfKindExist,
    candidateStatus: route.value.status,
    routeType,
  })

  return {
    ok: true,
    value: toDescriptor({
      kind,
      state: plan.state,
      reasons: plan.reasons,
      organizationId,
      facilityId: encounter.facilityId,
      encounterId: encounter.id,
      route: route.value,
      routeType,
      environment,
      sourceRef,
    }),
  }
}

// The HTTP entry: one read-only snapshot for the whole plan.
export async function planExchangeIntent(input: IntentInput): Promise<IntentPlan> {
  return withReadSnapshot(undefined, (tx) => planExchangeIntentOf(input, tx))
}
