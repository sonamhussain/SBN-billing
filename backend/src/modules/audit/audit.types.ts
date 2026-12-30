export const auditActionCodes = [
  'organization.updated',
  'facility.created',
  'facility.updated',
  'clinician.created',
  'clinician.updated',
  'specialty.created',
  'specialty.updated',
  'payer.created',
  'payer.updated',
  'tpa.created',
  'tpa.updated',
  'network.created',
  'network.updated',
  'service.created',
  'service.updated',
  'procedure_code.created',
  'procedure_code.updated',
  'diagnosisCode.created',
  'diagnosisCode.updated',
  'external_identifier.created',
  'external_identifier.updated',
  'rule_source.created',
  'rule_source.updated',
  'rule_source_version.created',
  'source_interpretation.created',
  'source_interpretation.updated',
  'rule_source_version.lifecycle_updated',
  'rule_source_version.published',
  'rule_source_version.verification_updated',
  'rule_source_version.activation_blocked',
  'rule_source_version.activated',
  'rule_source_version.suspended',
  'rule_source_version.resumed',
  'rule_source_version.retired',
  'rule_source_relationship.created',
  'rule_source_version.superseded',
  'rule_definition.created',
  'rule_definition.updated',
  'rule_version.created',
  'rule_version.updated',
  'rule_version.verification_updated',
  'rule_applicability.created',
  'rule_source_binding.created',
  'facility_regulatory_profile.created',
  'facility_regulatory_profile.updated',
  'facility_regulatory_profile.activated',
  'insurance_product.created',
  'insurance_product.updated',
  'product_network.created',
  'provider_contract.created',
  'provider_contract.updated',
  'contract_facility.created',
  'tariff_schedule.created',
  'tariff_schedule.updated',
  'tariff_schedule_version.created',
  'tariff_schedule_version.lifecycle_updated',
  'tariff_schedule_version.verification_updated',
  'rule_source_scope.created',
  // A3.9 — successful rule pack mutations only. The provenance composer writes no audit.
  'rule_pack.created',
  'rule_pack.updated',
  'rule_pack_version.created',
  'rule_pack_version.updated',
  'rule_pack_member.added',
  'rule_pack_member.removed',
  'rule_pack_version.verified',
  'rule_pack_version.activated',
  'rule_pack_version.superseded',
  // A4.1 — patient audit carries safe metadata only; demographics never enter AuditEvent.
  'patient.created',
  'patient.updated',
  // A4.2 — assignments are created and closed; there is no update or delete action.
  'clinicianFacilityAssignment.created',
  'clinicianFacilityAssignment.closed',
  'clinicianSpecialtyAssignment.created',
  'clinicianSpecialtyAssignment.closed',
  // A4.3 — membership audit names the context and which fields changed, never member/policy values.
  'insuranceMembership.created',
  'insuranceMembership.updated',
  // A4.4 — encounter audit proves THAT an encounter changed, never the patient, date, provider,
  // membership or context it holds.
  'encounter.created',
  'encounter.updated',
  // A4.5 — diagnosis audit proves THAT a link was added, moved or removed, never which diagnosis,
  // which encounter or any clinical text.
  'encounterDiagnosis.added',
  'encounterDiagnosis.reordered',
  'encounterDiagnosis.removed',
  // A4.6 — activity audit proves THAT an activity was captured or removed, never which service,
  // procedure, quantity, unit, modifier or encounter it holds.
  'encounterActivity.created',
  'encounterActivity.removed',
  // A4.7 — observation audit proves THAT a structured fact was recorded or removed, never its key,
  // value, unit, anchors or any clinical context.
  'encounterObservation.created',
  'encounterObservation.removed',

  // A5.1 - evidence identity and its immutable versions. There is no updated or removed
  // counterpart: a version is append-only, so the only thing that ever happens is a create.
  'evidence_artifact.created',
  'evidence_artifact_version.created',
  // A5.2 — recording an eligibility verification. There is no updated or deleted counterpart:
  // a correction is a new verification, and the database refuses the alternative.
  'eligibility_verification.created',
  // A5.3 — recording an authorization case and appending a lifecycle version. There is no
  // updated or deleted counterpart: a correction is a new version, and the database refuses
  // the alternative.
  'prior_authorization.created',
  'prior_authorization_version.created',
  // A5.4 — one event per captured authorization line. There is no updated or deleted counterpart:
  // a line set is captured once per version, and a correction is a new A5.3 version.
  'authorization_line.created',
  // A5.6 — attaching a requirement payload, and linking or removing an Encounter evidence link.
  // There is no updated or deleted counterpart for either: a payload is immutable, and a link is
  // corrected only by its one-way removal.
  'evidence_requirement.created',
  'encounter_evidence_link.created',
  'encounter_evidence_link.removed',
  // A5.7 — one event per complete validation run, never one per finding. A run is immutable, so
  // there is no updated or deleted counterpart.
  'validation_run.recorded',
  // A5.9 - one event per readiness assessment. An assessment is immutable, so there is no updated or
  // deleted counterpart, and reading the A6 handoff writes nothing.
  'pre_claim_readiness.recorded',
  // A6.1 - one event per created Claim. The source binding is immutable, so there is no updated or
  // deleted counterpart, and reading a Claim writes nothing.
  'claim.created',
  // A6.2 - one event per successful public mutation of a Claim's draft structure. Derived cleanup (pointer
  // removal and position compaction after a removal) belongs to that same event. Reads write nothing.
  'claim_line.added',
  'claim_line.reordered',
  'claim_line.removed',
  'claim_diagnosis.added',
  'claim_diagnosis.reordered',
  'claim_diagnosis.removed',
  'claim_line_diagnoses.changed',
  // A6.3 - a tariff rate is created or retired once; a pricing run is recorded once. No fee amount, code,
  // patient or payer value is ever copied into the audit snapshot, and reads write nothing.
  'tariff_rate.created',
  'tariff_rate.retired',
  'claim_pricing_run.created',
  // A6.4 - one event per recorded claim draft assessment, metadata only: no line, tariff, diagnosis,
  // patient or evidence value. An assessment is immutable, and previews and reads write nothing.
  'claim_draft.assessed',
  // A6.5 - one event per appended review decision, metadata only: ids, decision code, sequence and the
  // controlled reason code. No patient, diagnosis, code text, amount, fingerprint or free remark.
  'claim_review.approved',
  'claim_review.returned',
  'claim_review.rejected',
  'claim_review.revoked',
  // A6.7 - one event per immutable claim freeze (ClaimSubmission), metadata only: ids, contract versions,
  // counts, byte length and the payload digest. No raw bytes, patient, diagnosis, code text, amount or
  // evidence content. An identical replay, a refusal and every read write nothing.
  'claim_submission.frozen',
  // A6.8 - one event per appended internal lifecycle event of a frozen submission, metadata only: ids, event
  // and reason code, sequence, contract and time. No PHI, bytes, digest, amount or payer detail. Refusals and
  // reads write nothing.
  'claim_lifecycle.event_recorded',
  // A6.9 - one event per new correction link between two freezes of a Claim, metadata only: ids, reason
  // code, contract and time. No PHI, bytes, digest, amount or free text. A replay, a refusal and every read
  // write nothing.
  'claim_correction.linked',
  // A7.1 - one event per new revenue source evidence registration, metadata only: ids, the controlled kind,
  // the opaque reference, contract and time. No PHI, bytes, digest, amount or payer content. A replay, a
  // refusal and every read write nothing.
  'revenue_source_evidence.registered',
  // A7.2 - one event per new classification of a revenue source evidence record, metadata only: ids, the
  // controlled classification, outcome and reason codes, contract and time. No PHI, reference, digest, amount
  // or payer content. A replay, a refusal and every read write nothing.
  'evidence_classification.recorded',
  // A7.3 - one event per new internal adjudication-readiness result of a classification, metadata only: ids, the
  // controlled readiness and reason codes, contract and time. No fingerprint, PHI, reference, amount or payer
  // content. A replay, a refusal and every read write nothing.
  'adjudication_readiness.recorded',
  // A7.4 - one event per new case snapshot of a frozen submission, metadata only: ids, contract, the controlled
  // assembly code, counts, manifest digest and time. No PHI, payer value, amount or raw bytes. A replay, a refusal
  // and every read write nothing.
  'revenue_evidence_case.assembled',
  // A7.5 - one event per new closure-prerequisite assessment of an exact case snapshot, metadata only: ids, contract,
  // the controlled assessment and basis codes and time. No PHI, payer value, amount, digest or raw bytes. A replay, a
  // refusal and every read write nothing.
  'evidence_case_prerequisite.assessed',
  // A8.1 - one event per new exception intake of an exact source record, metadata only: ids, contract, the source kind
  // and contract, the controlled reason and time. No PHI, payer value, amount, digest, payload or narrative. A replay,
  // a refusal and every read write nothing.
  'exception_intake.recorded',
  // A8.2 - one event per committed triage or assignment event of an exception intake, metadata only: ids, contract,
  // sequence, the controlled event, category, priority and reason codes, the assigned membership and time. A refusal
  // and every read write nothing.
  'exception_triage.recorded',
  // A8.3 - one event per committed evidence link or finding of an exception investigation, metadata only: ids,
  // contract, sequence, the controlled event, evidence kind, record id, contract and basis code, the linked event, the
  // finding code, the acting membership and time. A refusal and every read write nothing.
  'exception_investigation.recorded',
  // A8.5 - one event per committed remediation proposal or review decision, metadata only: ids, contract, sequence, the
  // controlled event, action, rationale, decision and reason codes, the finding and proposal pointers, the acting
  // membership and time. A refusal and every read write nothing.
  'exception_remediation.recorded',
  // A8.6 - one event per committed remediation work report or verification, metadata only: ids, contract, sequence, the
  // controlled event, work, evidence-kind, verification and reason codes, the plan, evidence and report pointers, the
  // acting membership and time. A refusal and every read write nothing.
  'exception_remediation_work.recorded',
  // A8.7 - one event per committed internal resolution request or decision, metadata only: ids, contract, sequence, the
  // controlled event, reason, decision and return reason codes, the verification and request pointers, the acting
  // membership and time. A refusal and every read write nothing.
  'exception_resolution.recorded',
  // A8.8 - one event per committed escalation, acknowledgement, follow-up or return, metadata only: ids, contract,
  // sequence, the controlled event, reason, follow-up, source-kind and return reason codes, the nominated member, the
  // escalation, acknowledgement and source pointers, the acting membership and time. A refusal and every read write
  // nothing.
  'exception_escalation.recorded',
  // A8.9 - one event per committed internal closure, metadata only: ids, contract, sequence, the controlled event and
  // reason, the A8.7 decision and the typed basis with its owner contract, the acting membership and time. A refusal and
  // every read write nothing.
  'exception_closure.recorded',
  // A9.1: one accepted claims-exchange profile event (a registration, a review or a suspension). Metadata only: the
  // version and event ids, the event, decision and reason codes, the sequence, the route, the environment and the
  // configuration fingerprint. No reference value and no hash or presence of any credential or certificate reference.
  'claims_exchange_profile.recorded',
  // A9.5: one accepted claims-exchange outbox event (a registration, an internal hold, a clear or a cancel). Metadata only:
  // ids, codes, the sequence, the route, the environment, the profile version and fingerprint, the release event, the
  // lineage digest and transportAuthorized false. No claim bytes, mapped bytes, payload value or PHI.
  'claims_exchange_outbox.recorded',
  // A9.6: one accepted transport attempt event (CREATE_ATTEMPT, BEGIN_INVOCATION, RECORD_SYNTHETIC_OBSERVATION or
  // REFER_TO_A9_8). Metadata only: ids, codes, the sequence, the synthetic fixture id, digests, the pinned release event
  // and lineage digest, externalTransactionId null and transportAuthorized false. No claim bytes, payload value or PHI.
  'claims_exchange_transport.recorded',
  // A9.7: one recorded synthetic inbound envelope and its one normalization (BOUND or QUARANTINED). Metadata only: ids,
  // the source and message id, the envelope digest, the correlation, signal and reason codes, sourceAuthority
  // CONTROLLED_SYNTHETIC and transportAuthorized false. No envelope bytes, marker, fixture text, payer text or PHI.
  'claims_exchange_inbound.recorded',
  // A9.8: one recorded reconciliation case event (OPEN_CASE, RECORD_SNAPSHOT, PLACE_HUMAN_HOLD, RELEASE_HUMAN_HOLD,
  // CLOSE_UNRESOLVED or REOPEN_NEW_EVIDENCE). Metadata only: ids, codes, the sequence, the source checkpoint digest, the
  // A9.6 event head and the evidence counts, retryAuthorized false and externalOutcome NOT_ESTABLISHED. No envelope bytes,
  // signal names, payer text or PHI.
  'claims_exchange_reconciliation.recorded',
  // A9.9: one recorded synthetic remittance evidence envelope with its interpretation; metadata only, no amount.
  'claims_exchange_remittance.recorded',
] as const

export type AuditActionCode = (typeof auditActionCodes)[number]
export type AuditEntityType = 'ORGANIZATION' | 'FACILITY' | 'CLINICIAN' | 'SPECIALTY' | 'PAYER' | 'TPA' | 'NETWORK' | 'SERVICE' | 'PROCEDURE_CODE' | 'DIAGNOSIS_CODE' | 'EXTERNAL_IDENTIFIER' | 'RULE_SOURCE' | 'RULE_SOURCE_VERSION' | 'SOURCE_INTERPRETATION' | 'RULE_SOURCE_RELATIONSHIP' | 'RULE_DEFINITION' | 'RULE_VERSION' | 'RULE_APPLICABILITY' | 'RULE_SOURCE_BINDING' | 'FACILITY_REGULATORY_PROFILE' | 'INSURANCE_PRODUCT' | 'PRODUCT_NETWORK' | 'PROVIDER_CONTRACT' | 'CONTRACT_FACILITY' | 'TARIFF_SCHEDULE' | 'TARIFF_SCHEDULE_VERSION' | 'RULE_SOURCE_SCOPE' | 'RULE_PACK' | 'RULE_PACK_VERSION' | 'RULE_PACK_MEMBER' | 'PATIENT' | 'CLINICIAN_FACILITY_ASSIGNMENT' | 'CLINICIAN_SPECIALTY_ASSIGNMENT' | 'INSURANCE_MEMBERSHIP' | 'ENCOUNTER' | 'ENCOUNTER_DIAGNOSIS' | 'ENCOUNTER_ACTIVITY' | 'ENCOUNTER_OBSERVATION' | 'EVIDENCE_ARTIFACT' | 'EVIDENCE_ARTIFACT_VERSION' | 'ELIGIBILITY_VERIFICATION' | 'PRIOR_AUTHORIZATION' | 'PRIOR_AUTHORIZATION_VERSION' | 'AUTHORIZATION_LINE' | 'EVIDENCE_REQUIREMENT' | 'ENCOUNTER_EVIDENCE_LINK' | 'VALIDATION_RUN' | 'PRE_CLAIM_READINESS_ASSESSMENT' | 'CLAIM' | 'CLAIM_LINE' | 'CLAIM_DIAGNOSIS' | 'TARIFF_RATE' | 'CLAIM_PRICING_RUN' | 'CLAIM_DRAFT_ASSESSMENT' | 'CLAIM_REVIEW_DECISION' | 'CLAIM_SUBMISSION' | 'CLAIM_LIFECYCLE_EVENT' | 'CLAIM_CORRECTION_LINK' | 'REVENUE_SOURCE_EVIDENCE' | 'EVIDENCE_CLASSIFICATION' | 'ADJUDICATION_READINESS' | 'REVENUE_EVIDENCE_CASE' | 'EVIDENCE_CASE_PREREQUISITE' | 'EXCEPTION_INTAKE' | 'EXCEPTION_TRIAGE_EVENT' | 'EXCEPTION_INVESTIGATION_EVENT' | 'EXCEPTION_REMEDIATION_EVENT' | 'EXCEPTION_REMEDIATION_WORK_EVENT' | 'EXCEPTION_RESOLUTION_EVENT' | 'EXCEPTION_ESCALATION_EVENT' | 'EXCEPTION_CLOSURE_EVENT' | 'CLAIMS_EXCHANGE_PROFILE_EVENT' | 'CLAIMS_EXCHANGE_OUTBOX_EVENT' | 'CLAIMS_EXCHANGE_TRANSPORT_EVENT' | 'CLAIMS_EXCHANGE_INBOUND_ENVELOPE' | 'CLAIMS_EXCHANGE_RECONCILIATION_EVENT' | 'CLAIMS_EXCHANGE_REMITTANCE_ENVELOPE'

export type AuditWriteInput = {
  organizationId: string
  actorUserId: string
  actionCode: AuditActionCode
  entityType: AuditEntityType
  entityId: string
  beforeState: Record<string, unknown> | null
  afterState: Record<string, unknown> | null
}

export type AuditEventDto = {
  id: string
  actorUserId: string
  actionCode: string
  entityType: string
  entityId: string
  occurredAt: string
  beforeState: Record<string, unknown> | null
  afterState: Record<string, unknown> | null
}
