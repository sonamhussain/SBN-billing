export const permissionCodes = [
  'organization.read',
  'organization.update',
  'facility.create',
  'facility.read',
  'facility.update',
  'audit.read',
  'clinician.create',
  'clinician.read',
  'clinician.update',
  'specialty.create',
  'specialty.read',
  'specialty.update',
  'payer.create',
  'payer.read',
  'payer.update',
  'tpa.create',
  'tpa.read',
  'tpa.update',
  'network.create',
  'network.read',
  'network.update',
  'service.create',
  'service.read',
  'service.update',
  'procedure_code.create',
  'procedure_code.read',
  'procedure_code.update',
  'diagnosisCode.create',
  'diagnosisCode.read',
  'diagnosisCode.update',
  'external_identifier.create',
  'external_identifier.read',
  'external_identifier.update',
  'rule_source.create',
  'rule_source.read',
  'rule_source.update',
  'rule_source_version.create',
  'rule_source_version.read',
  'source_interpretation.create',
  'source_interpretation.read',
  'source_interpretation.update',
  'rule_source_version.lifecycle',
  'rule_source_relationship.create',
  'rule_source_relationship.read',
  'rule_definition.create',
  'rule_definition.read',
  'rule_definition.update',
  'rule_version.create',
  'rule_version.read',
  'rule_version.update',
  'rule_version.verify',
  'rule_applicability.create',
  'rule_applicability.read',
  'rule_source_binding.create',
  'rule_source_binding.read',
  'rule_executability.evaluate',
  'facility_regulatory_profile.create',
  'facility_regulatory_profile.read',
  'facility_regulatory_profile.update',
  'facility_regulatory_profile.activate',
  'insurance_product.create',
  'insurance_product.read',
  'insurance_product.update',
  'product_network.create',
  'product_network.read',
  'provider_contract.create',
  'provider_contract.read',
  'provider_contract.update',
  'contract_facility.create',
  'contract_facility.read',
  'tariff_schedule.create',
  'tariff_schedule.read',
  'tariff_schedule.update',
  'tariff_schedule_version.create',
  'tariff_schedule_version.read',
  'tariff_schedule_version.lifecycle',
  'reference_dataset.read',
  'rule_source_scope.create',
  'rule_source_scope.read',
  'rule_resolution.read',
  // A3.9 — the only two new permissions. There is deliberately no rule_provenance.read.
  'rule_pack.read',
  'rule_pack.write',
  // A4.1 — Patient identity only. There is deliberately no patient.delete, patient.merge,
  // patient.external_id or patient.insurance permission.
  'patient.create',
  'patient.read',
  'patient.update',
  // A4.2 — one permission family covers both assignment types. There is deliberately no update or
  // delete permission: an assignment is created and closed, never rewritten.
  'clinicianAssignment.create',
  'clinicianAssignment.read',
  'clinicianAssignment.close',
  // A4.3 — insurance membership registration only. There is deliberately no delete, eligibility,
  // verify, primary/rank, authorization or claim permission.
  'insuranceMembership.create',
  'insuranceMembership.read',
  'insuranceMembership.update',
  // A4.4 — encounter registration and correction only. There is deliberately no delete,
  // eligibility, authorization, diagnosis, claim or submit permission.
  'encounter.create',
  'encounter.read',
  'encounter.update',
  // A4.5 — encounter diagnosis linkage: add, list, reorder and remove. There is deliberately no
  // delete, restore, primary/role, claim or coding-rule permission.
  'encounterDiagnosis.create',
  'encounterDiagnosis.read',
  'encounterDiagnosis.update',
  // A4.6 — encounter activity capture: add, list/get and remove. There is deliberately no delete,
  // restore, patch, pricing or claim permission.
  'encounterActivity.create',
  'encounterActivity.read',
  'encounterActivity.update',
  // A4.7 — encounter observations (typed structured facts): add, list/get and remove. There is
  // deliberately no delete, restore, patch, evaluate, execute or verify permission.
  'encounterObservation.create',
  'encounterObservation.read',
  'encounterObservation.update',

  // A4.9 - the canonical billing context is an AGGREGATE: one response carries patient
  // identity, the selected insurance membership and every active clinical/billing fact of an
  // encounter together. Reading any one of those through its own endpoint is a smaller
  // disclosure than reading all of them at once, so the aggregate gets its own code and
  // `encounter.read` alone must never open it. It is read-only: there is deliberately no
  // create, update or delete counterpart.
  'encounterBillingContext.read',

  // A5.1 - evidence identity and its immutable versions. There is deliberately no update,
  // delete or download permission: a version is append-only, a correction is a new version,
  // and A5.1 never transports evidence content.
  'evidenceArtifact.create',
  'evidenceArtifact.read',
  'evidenceArtifactVersion.create',
  // A5.2 — recording a verification and reading verification history. There is deliberately
  // no update, delete or execute-network permission: a correction is a new verification, and
  // real payer transport belongs to A9.
  'eligibilityVerification.create',
  'eligibilityVerification.read',
  // A5.3 — recording an authorization case, appending a lifecycle version, and reading
  // authorization history. There is deliberately no update, delete or execute-network
  // permission: a correction is a new version, and real payer transport belongs to A9.
  'priorAuthorization.create',
  'priorAuthorization.read',
  'priorAuthorizationVersion.create',
  // A5.4 — capturing a line set, reading lines, and evaluating scope. There is deliberately no
  // update, delete, claim or network permission: a correction is a new A5.3 version with a new
  // line set, and scope evaluation is read-only.
  'authorizationLine.create',
  'authorizationLine.read',
  'authorizationLine.evaluate',
  // A5.5 — resolving the pre-claim commercial context is one read-only aggregate permission. There
  // is deliberately no create, update, delete or pricing permission: nothing is persisted.
  'preClaimCommercialContext.read',
  // A5.6 — attaching a typed requirement payload to an own-organization documentation RuleVersion,
  // reading it, linking and removing exact evidence versions on an Encounter, and evaluating
  // completeness. There is deliberately no evidence-byte, claim or delete permission.
  'evidenceRequirement.create',
  'evidenceRequirement.read',
  'encounterEvidence.create',
  'encounterEvidence.read',
  'encounterEvidence.update',
  'evidenceCompleteness.evaluate',
  // A5.7 — reading recorded validation runs and their findings. There is deliberately no create,
  // execute, update or delete permission: runs are recorded only by the internal recorder that A5.8
  // will call, and A5.8 introduces the execution permission.
  'validationRun.read',
  // A5.8 - executing one deterministic pre-claim validation, which records a new immutable run. Admin
  // only; reading runs stays validationRun.read. There is no validationRun.create permission.
  'preClaimValidation.execute',
  // A5.9 - recording one immutable readiness assessment for an exact validation run (Admin only),
  // reading assessments, and reading the derived A6 handoff contract. There is no update, delete,
  // override or approval permission: readiness is never edited, and a handoff is never stored.
  'preClaimReadiness.evaluate',
  'preClaimReadiness.read',
  'preClaimA6Handoff.read',
  // A6.1 - creating one stable Claim identity from an exact READY_FOR_REVIEW readiness assessment (Admin
  // only) and reading Claims. There is no update, delete, approve or submit permission: the binding is
  // immutable, and approval and submission belong to later A6 owners.
  'claim.create',
  'claim.read',
  // A6.2 - building the draft line and diagnosis structure of a Claim from its bound handoff (Admin) and
  // reading it (Admin, Viewer). update covers reorder, one-way removal and line diagnosis pointers. There
  // is no price, approve, submit or transmit permission: later A6 owners hold those.
  'claimLine.create',
  'claimLine.read',
  'claimLine.update',
  'claimDiagnosis.create',
  'claimDiagnosis.read',
  'claimDiagnosis.update',
  // A6.3 - governed tariff rates under an UNVERIFIED tariff version (create/retire Admin, read Admin and
  // Viewer) and immutable draft pricing runs of a Claim (create Admin, read Admin and Viewer). There is no
  // approve, submit, patient-share or payment permission.
  'tariffRate.create',
  'tariffRate.read',
  'tariffRate.update',
  'claimPricing.create',
  'claimPricing.read',
  // A6.4 - recording one immutable claim draft assessment against an exact pricing run (Admin) and reading
  // assessments (Admin, Viewer). The read-only draft preview uses claim.read. There is no approve, sign,
  // submit or transmit permission: A6.5 and later owners hold those.
  'claimDraft.assess',
  'claimDraft.read',
  // A6.5 - reading review history and the derived review authority (Admin, Viewer), recording an approve,
  // return or reject decision (Admin), and revoking the latest approval (Admin). None of them submits,
  // serializes or transmits anything: A6.6 onward own those.
  'claimReview.read',
  'claimReview.decide',
  'claimReview.revoke',
  // A6.6 - previewing the read-only canonical payload of an exact Claim, draft assessment and approval
  // (Admin only). It submits, persists and transmits nothing: A6.7 onward own those.
  'claimCanonical.read',
  // A6.7 - freezing one approved, current canonical payload with its evidence package (Admin), reading
  // frozen metadata (Admin, Viewer) and reading the typed evidence manifest (Admin only). None of them
  // sends anything: later owners hold lifecycle and external connectivity.
  'claimFreeze.create',
  'claimFreeze.read',
  'claimFreezeEvidence.read',
  // A6.8 - appending an internal lifecycle event (hold, release hold, authorize release, withdraw) to a
  // frozen submission (Admin), and reading its history and derived disposition (Admin, Viewer). None of them
  // sends anything or sets a payer state: A9 owns delivery.
  'claimLifecycle.record',
  'claimLifecycle.read',
  // A6.9 - recording an immutable correction link between two freezes of a Claim (Admin), and reading a
  // Claim's correction history and one link (Admin, Viewer). None of them resubmits, sends or changes a
  // freeze or its lifecycle.
  'claimCorrection.link',
  'claimCorrection.read',
  // A7.1 - registering immutable revenue source evidence for a frozen submission (Admin), and reading a
  // submission's registrations and one registration (Admin, Viewer). None of them asserts an amount, a payer
  // verdict, a payment or a status, or changes a freeze, its lifecycle or its correction lineage.
  'revenueEvidence.create',
  'revenueEvidence.read',
  // A7.2 - recording the server-derived classification of a revenue source evidence record (Admin), and reading
  // a source's classifications and one classification (Admin, Viewer). None of them verifies a source, asserts
  // an amount, a payer verdict, a payment or a status, or changes a source record, freeze or lifecycle.
  'evidenceClassification.create',
  'evidenceClassification.read',
  // A7.3 - recording the server-derived internal adjudication readiness of a classification (Admin), and reading
  // a classification's readiness history and one result (Admin, Viewer). None of them adjudicates, pays, settles,
  // imports, verifies, approves or transmits anything, or changes a classification, source, freeze or lifecycle.
  'adjudicationReadiness.create',
  'adjudicationReadiness.read',
  // A7.4 - assembling the immutable case snapshot of a frozen submission (Admin), and reading a submission's cases
  // and one case (Admin, Viewer). None of them adjudicates, pays, settles, posts, sends or imports anything, or
  // changes a freeze, source, classification or readiness result.
  'evidenceCase.create',
  'evidenceCase.read',
  // A7.5 - recording the server-derived closure-prerequisite assessment of one exact case snapshot (Admin), and
  // reading a case's assessments and one assessment (Admin, Viewer). None of them adjudicates, pays, settles, posts,
  // reconciles or closes anything, or changes a case, readiness result, classification, source or freeze.
  'evidenceCasePrereq.create',
  'evidenceCasePrereq.read',
  // A8.1 - recording one owner-established exception intake for an exact source of one Claim (Admin), and reading a
  // Claim's intakes (Admin, Viewer). Neither assigns, resolves, closes, pays or denies anything, or changes a source.
  'exceptionIntake.create',
  'exceptionIntake.read',
  // A8.2 - recording one triage or assignment event of an exception intake (Admin), and reading its history and derived
  // disposition (Admin, Viewer). Neither investigates, resolves, closes, escalates, pays or changes the intake.
  'exceptionTriage.record',
  'exceptionTriage.read',
  // A8.3 - recording one evidence link or finding of an exception investigation (Admin; the service further requires
  // the current, eligible A8.2 assignee), and reading its history and derived summary (Admin, Viewer). Neither
  // assigns, resolves, closes, escalates, pays or changes the intake, its triage or any source.
  'exceptionInvestigation.record',
  'exceptionInvestigation.read',
  // CRG-01 Checkpoint A - reading the coding-release decision of one encounter's codes (Admin, Viewer). It never blocks a claim,
  // writes a finding or activates a release (Checkpoint B).
  'codingRelease.read',
  // A8.5 - proposing one controlled remediation action for an exception (Admin; the service further requires the current,
  // eligible A8.2 assignee), reviewing an outstanding proposal independently (Admin; never its own author), and reading
  // the remediation history and derived disposition (Admin, Viewer). None executes, corrects, resolves, closes,
  // escalates or pays anything.
  'exceptionRemediation.propose',
  'exceptionRemediation.review',
  'exceptionRemediation.read',
  // A8.6 - reporting the internal work done against an exception's approved remediation proposal (Admin; the service
  // further requires the current, eligible A8.2 assignee), verifying an outstanding report independently (Admin; never
  // its own reporter), and reading the work history and derived disposition (Admin, Viewer). None executes, corrects,
  // resolves, closes, escalates or pays anything.
  'exceptionRemediationWork.record',
  'exceptionRemediationWork.verify',
  'exceptionRemediationWork.read',
  // A8.7 - requesting an internal resolution of an exception against its independently verified remediation work
  // (Admin; the service further requires the current, eligible A8.2 assignee), confirming or returning that request
  // independently (Admin; never its own requester), and reading the resolution history and derived disposition (Admin,
  // Viewer). None executes, corrects, closes, escalates, pays or sends anything.
  'exceptionResolution.request',
  'exceptionResolution.decide',
  'exceptionResolution.read',
  // A8.8 - escalating an exception to one nominated member for internal review (Admin; the service further requires
  // the current, eligible A8.2 assignee), acknowledging it and recording typed follow-ups as that nominated member
  // (Admin), returning it to its owner as an independent reviewer (Admin; never the escalator, the nominated member or
  // the current assignee), and reading the escalation history and derived disposition (Admin, Viewer). None resolves,
  // closes, reassigns, executes, corrects, pays or sends anything.
  'exceptionEscalation.raise',
  'exceptionEscalation.handle',
  'exceptionEscalation.review',
  'exceptionEscalation.read',
  // A8.9 - confirming the internal closure of an exception on its confirmed A8.7 resolution (Admin; the service further
  // requires independence of the A8.7 requester and decider), and reading the closure history and its historical
  // reconstruction (Admin, Viewer). Neither reopens, adjudicates, pays, corrects or sends anything.
  'exceptionClosure.confirm',
  'exceptionClosure.read',
  // A9.1 - registering a claims-exchange configuration profile of a facility (Admin; also defines who may be its
  // credential custodian), reviewing it independently, suspending it, and reading it (Admin, Viewer). None of them
  // establishes a credential, external onboarding, connectivity or any permission to transmit.
  'integrationProfile.register',
  'integrationProfile.review',
  'integrationProfile.suspend',
  'integrationProfile.read',
  // A9.5 - registering a governed internal outbox intent for one frozen submission on one registered route (Admin),
  // governing it with an internal hold, clear or cancel event (Admin), and reading it (Admin, Viewer). None of them sends,
  // queues for delivery, authorizes transport or contacts a payer or regulator.
  'claimsOutbox.register',
  'claimsOutbox.govern',
  'claimsOutbox.read',
  // A9.6 - preparing one synthetic transport attempt for a STAGED_SYNTHETIC outbox intent (Admin), invoking the
  // in-process synthetic port for it (Admin), and reading the attempt and its events (Admin, Viewer). None of them sends,
  // contacts a payer or regulator, records an external transaction id or authorizes live transport.
  'claimsTransport.prepare',
  'claimsTransport.simulate',
  'claimsTransport.read',
  // A9.7 - reading the synthetic inbound evidence recorded for a transport attempt (Admin, Viewer). The read also needs
  // claimsTransport.read. There is no write permission: ingestion is an internal function with no public entry point.
  'claimsInbound.read',
  // A9.8 - reconciliation of an uncertain synthetic transport effect: opening a case and recording its administrative
  // events (Admin), and reading cases and the facility queue (Admin, Viewer). None authorizes a resend, a retry, a second
  // attempt or a payer outcome.
  'claimsReconciliation.open',
  'claimsReconciliation.record',
  'claimsReconciliation.read',
  // A9.9 - synthetic remittance evidence: staging one registered internal fixture, and reading the recorded metadata and
  // its reference-only A7 handoff. Neither posts, adjudicates, or writes an A7 record.
  'remittanceEvidence.stage',
  'remittanceEvidence.read',
] as const

export type PermissionCode = (typeof permissionCodes)[number]

export type AccessDecision =
  | { allowed: true; permissions: PermissionCode[] }
  | { allowed: false; reason: 'UNAUTHENTICATED' | 'NOT_MEMBER' | 'FORBIDDEN' }
