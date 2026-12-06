import type { ComponentType } from 'react'
import FacilitySetup from '../modules/facility/FacilitySetup.tsx'
import AuthSetup from '../modules/auth/AuthSetup.tsx'
import AuthorizationCheck from '../modules/access/AuthorizationCheck.tsx'
import AuditCheck from '../modules/audit/AuditCheck.tsx'
import ClinicianCheck from '../modules/clinician/ClinicianCheck.tsx'
import SpecialtyCheck from '../modules/specialty/SpecialtyCheck.tsx'
import PayerCheck from '../modules/payer/PayerCheck.tsx'
import TpaCheck from '../modules/tpa/TpaCheck.tsx'
import NetworkCheck from '../modules/network/NetworkCheck.tsx'
import ServiceCheck from '../modules/service/ServiceCheck.tsx'
import ProcedureCodeCheck from '../modules/procedure-code/ProcedureCodeCheck.tsx'
import DiagnosisCodeCheck from '../modules/diagnosis-code/DiagnosisCodeCheck.tsx'
import ExternalIdentifierCheck from '../modules/external-identifier/ExternalIdentifierCheck.tsx'
import RuleSourceCheck from '../modules/rule-source/RuleSourceCheck.tsx'
import RuleSourceVersionCheck from '../modules/rule-source-version/RuleSourceVersionCheck.tsx'
import SourceInterpretationCheck from '../modules/source-interpretation/SourceInterpretationCheck.tsx'
import RuleSourceRelationshipCheck from '../modules/rule-source-relationship/RuleSourceRelationshipCheck.tsx'
import RuleDefinitionCheck from '../modules/rule-definition/RuleDefinitionCheck.tsx'
import RuleVersionCheck from '../modules/rule-version/RuleVersionCheck.tsx'
import RuleApplicabilityCheck from '../modules/rule-applicability/RuleApplicabilityCheck.tsx'
import RuleSourceBindingCheck from '../modules/rule-source-binding/RuleSourceBindingCheck.tsx'
import FacilityRegulatoryProfileCheck from '../modules/facility-regulatory/FacilityRegulatoryProfileCheck.tsx'
import CommercialCoverageCheck from '../modules/commercial-coverage/CommercialCoverageCheck.tsx'
import ReferenceDatasetCheck from '../modules/reference-dataset/ReferenceDatasetCheck.tsx'
import RuleSourceScopeCheck from '../modules/rule-source-scope/RuleSourceScopeCheck.tsx'
import RuleResolutionCheck from '../modules/rule-resolution/RuleResolutionCheck.tsx'
import RulePackCheck from '../modules/rule-pack/RulePackCheck.tsx'
import PatientCheck from '../modules/patient/PatientCheck.tsx'
import ClinicianAssignmentCheck from '../modules/clinician-assignment/ClinicianAssignmentCheck.tsx'
import InsuranceMembershipCheck from '../modules/insurance-membership/InsuranceMembershipCheck.tsx'
import EncounterCheck from '../modules/encounter/EncounterCheck.tsx'
import EncounterDiagnosisCheck from '../modules/encounter-diagnosis/EncounterDiagnosisCheck.tsx'
import EncounterActivityCheck from '../modules/encounter-activity/EncounterActivityCheck.tsx'
import EncounterObservationCheck from '../modules/encounter-observation/EncounterObservationCheck.tsx'
import EncounterBillingContextCheck from '../modules/encounter-billing-context/EncounterBillingContextCheck.tsx'
import EvidenceArtifactCheck from '../modules/evidence-artifact/EvidenceArtifactCheck.tsx'
import EligibilityVerificationCheck from '../modules/eligibility-verification/EligibilityVerificationCheck.tsx'
import PriorAuthorizationCheck from '../modules/prior-authorization/PriorAuthorizationCheck.tsx'
import AuthorizationLineCheck from '../modules/authorization-line/AuthorizationLineCheck.tsx'
import PreClaimCommercialContextCheck from '../modules/pre-claim-commercial-context/PreClaimCommercialContextCheck.tsx'
import EvidenceCompletenessCheck from '../modules/evidence-completeness/EvidenceCompletenessCheck.tsx'
import ValidationRunCheck from '../modules/validation-run/ValidationRunCheck.tsx'
import PreClaimValidationCheck from '../modules/pre-claim-validation/PreClaimValidationCheck.tsx'
import PreClaimReadinessCheck from '../modules/pre-claim-readiness/PreClaimReadinessCheck.tsx'
import ClaimFoundationCheck from '../modules/claim/ClaimFoundationCheck.tsx'
import ClaimLineCheck from '../modules/claim-line/ClaimLineCheck.tsx'
import ClaimDiagnosisCheck from '../modules/claim-diagnosis/ClaimDiagnosisCheck.tsx'
import TariffRateCheck from '../modules/tariff-rate/TariffRateCheck.tsx'
import ClaimPricingCheck from '../modules/claim-pricing/ClaimPricingCheck.tsx'
import ClaimDraftCheck from '../modules/claim-draft/ClaimDraftCheck.tsx'
import ClaimReviewCheck from '../modules/claim-review/ClaimReviewCheck.tsx'
import ClaimPayloadCheck from '../modules/claim-payload/ClaimPayloadCheck.tsx'
import ClaimSubmissionCheck from '../modules/claim-submission/ClaimSubmissionCheck.tsx'
import ClaimLifecycleCheck from '../modules/claim-lifecycle/ClaimLifecycleCheck.tsx'
import ClaimCorrectionCheck from '../modules/claim-correction/ClaimCorrectionCheck.tsx'
import RevenueEvidenceCheck from '../modules/revenue-evidence/RevenueEvidenceCheck.tsx'
import EvidenceClassificationCheck from '../modules/evidence-classification/EvidenceClassificationCheck.tsx'
import EvidenceGateCheck from '../modules/evidence-gate/EvidenceGateCheck.tsx'
import EvidenceCaseCheck from '../modules/evidence-case/EvidenceCaseCheck.tsx'
import CasePrerequisiteCheck from '../modules/case-prerequisite/CasePrerequisiteCheck.tsx'
import ClosureBasisTraceCheck from '../modules/closure-basis-trace/ClosureBasisTraceCheck.tsx'
import RevenueTimelineCheck from '../modules/revenue-timeline/RevenueTimelineCheck.tsx'
import RevenueDeltaCheck from '../modules/revenue-delta/RevenueDeltaCheck.tsx'
import RevenueContinuityCheck from '../modules/revenue-continuity/RevenueContinuityCheck.tsx'
import ExceptionIntakeCheck from '../modules/exception-intake/ExceptionIntakeCheck.tsx'
import ExceptionTriageCheck from '../modules/exception-triage/ExceptionTriageCheck.tsx'
import ExceptionInvestigationCheck from '../modules/exception-investigation/ExceptionInvestigationCheck.tsx'
import CodingReleaseCheck from '../modules/coding-release/CodingReleaseCheck.tsx'
import ExceptionRemediationCheck from '../modules/exception-remediation/ExceptionRemediationCheck.tsx'
import ExceptionRemediationWorkCheck from '../modules/exception-remediation-work/ExceptionRemediationWorkCheck.tsx'
import ExceptionResolutionCheck from '../modules/exception-resolution/ExceptionResolutionCheck.tsx'
import ExceptionEscalationCheck from '../modules/exception-escalation/ExceptionEscalationCheck.tsx'
import ExceptionClosureCheck from '../modules/exception-closure/ExceptionClosureCheck.tsx'
import ClaimsExchangeProfileCheck from '../modules/claims-exchange-profile/ClaimsExchangeProfileCheck.tsx'

// FE-01 — every existing engineering check, moved unchanged from the former Development Check page.
// Keep order stable by architecture phase: A1 -> A2 -> A3 -> A4 -> A5. A new backend *Check is registered
// here only; the check itself is never rewritten to fit the shell.

export type DeveloperCheck = {
  key: string
  label: string
  Component: ComponentType
}

export const developerChecks: DeveloperCheck[] = [
  { key: 'facility-setup', label: 'Facility setup', Component: FacilitySetup },
  { key: 'auth-setup', label: 'Auth setup', Component: AuthSetup },
  { key: 'authorization', label: 'Authorization', Component: AuthorizationCheck },
  { key: 'audit', label: 'Audit', Component: AuditCheck },
  { key: 'clinician', label: 'Clinician', Component: ClinicianCheck },
  { key: 'specialty', label: 'Specialty', Component: SpecialtyCheck },
  { key: 'payer', label: 'Payer', Component: PayerCheck },
  { key: 'tpa', label: 'TPA', Component: TpaCheck },
  { key: 'network', label: 'Network', Component: NetworkCheck },
  { key: 'service', label: 'Service', Component: ServiceCheck },
  { key: 'procedure-code', label: 'Procedure code', Component: ProcedureCodeCheck },
  { key: 'diagnosis-code', label: 'Diagnosis code', Component: DiagnosisCodeCheck },
  { key: 'external-identifier', label: 'External identifier', Component: ExternalIdentifierCheck },
  { key: 'rule-source', label: 'Rule source', Component: RuleSourceCheck },
  { key: 'rule-source-version', label: 'Rule source version', Component: RuleSourceVersionCheck },
  { key: 'source-interpretation', label: 'Source interpretation', Component: SourceInterpretationCheck },
  { key: 'rule-source-relationship', label: 'Rule source relationship', Component: RuleSourceRelationshipCheck },
  { key: 'rule-definition', label: 'Rule definition', Component: RuleDefinitionCheck },
  { key: 'rule-version', label: 'Rule version', Component: RuleVersionCheck },
  { key: 'rule-applicability', label: 'Rule applicability', Component: RuleApplicabilityCheck },
  { key: 'rule-source-binding', label: 'Rule source binding', Component: RuleSourceBindingCheck },
  { key: 'facility-regulatory-profile', label: 'Facility regulatory profile', Component: FacilityRegulatoryProfileCheck },
  { key: 'commercial-coverage', label: 'Commercial coverage', Component: CommercialCoverageCheck },
  { key: 'reference-dataset', label: 'Reference dataset', Component: ReferenceDatasetCheck },
  { key: 'rule-source-scope', label: 'Rule source scope', Component: RuleSourceScopeCheck },
  { key: 'rule-resolution', label: 'Rule resolution', Component: RuleResolutionCheck },
  { key: 'rule-pack', label: 'Rule pack', Component: RulePackCheck },
  { key: 'patient', label: 'Patient', Component: PatientCheck },
  { key: 'clinician-assignment', label: 'Clinician assignment', Component: ClinicianAssignmentCheck },
  { key: 'insurance-membership', label: 'Insurance membership', Component: InsuranceMembershipCheck },
  { key: 'encounter', label: 'Encounter', Component: EncounterCheck },
  { key: 'encounter-diagnosis', label: 'Encounter diagnosis', Component: EncounterDiagnosisCheck },
  { key: 'encounter-activity', label: 'Encounter activity', Component: EncounterActivityCheck },
  { key: 'encounter-observation', label: 'Encounter observation', Component: EncounterObservationCheck },
  { key: 'encounter-billing-context', label: 'Encounter billing context', Component: EncounterBillingContextCheck },
  { key: 'evidence-artifact', label: 'Evidence artifact', Component: EvidenceArtifactCheck },
  { key: 'eligibility-verification', label: 'Eligibility verification', Component: EligibilityVerificationCheck },
  { key: 'prior-authorization', label: 'Prior authorization', Component: PriorAuthorizationCheck },
  { key: 'authorization-line', label: 'Authorization line', Component: AuthorizationLineCheck },
  { key: 'pre-claim-commercial-context', label: 'Pre-claim commercial context', Component: PreClaimCommercialContextCheck },
  { key: 'evidence-completeness', label: 'Evidence completeness', Component: EvidenceCompletenessCheck },
  { key: 'validation-run', label: 'Validation run', Component: ValidationRunCheck },
  { key: 'pre-claim-validation', label: 'Pre-claim validation', Component: PreClaimValidationCheck },
  { key: 'pre-claim-readiness', label: 'Pre-claim readiness', Component: PreClaimReadinessCheck },
  { key: 'claim-foundation', label: 'Claim foundation', Component: ClaimFoundationCheck },
  { key: 'claim-line', label: 'Claim lines', Component: ClaimLineCheck },
  { key: 'claim-diagnosis', label: 'Claim diagnoses', Component: ClaimDiagnosisCheck },
  { key: 'tariff-rate', label: 'Tariff rates', Component: TariffRateCheck },
  { key: 'claim-pricing', label: 'Claim pricing', Component: ClaimPricingCheck },
  { key: 'claim-draft', label: 'Claim draft integrity', Component: ClaimDraftCheck },
  { key: 'claim-review', label: 'Claim review decisions', Component: ClaimReviewCheck },
  { key: 'claim-payload', label: 'Canonical claim payload', Component: ClaimPayloadCheck },
  { key: 'claim-submission', label: 'Frozen claim submissions', Component: ClaimSubmissionCheck },
  { key: 'claim-lifecycle', label: 'Internal claim lifecycle', Component: ClaimLifecycleCheck },
  { key: 'claim-correction', label: 'Claim correction lineage', Component: ClaimCorrectionCheck },
  { key: 'revenue-evidence', label: 'Revenue source evidence', Component: RevenueEvidenceCheck },
  { key: 'evidence-classification', label: 'Evidence classification', Component: EvidenceClassificationCheck },
  { key: 'evidence-gate', label: 'Evidence gate (adjudication readiness)', Component: EvidenceGateCheck },
  { key: 'evidence-case', label: 'Evidence case snapshots', Component: EvidenceCaseCheck },
  { key: 'case-prerequisite', label: 'Case closure prerequisites', Component: CasePrerequisiteCheck },
  { key: 'closure-basis-trace', label: 'Closure basis trace', Component: ClosureBasisTraceCheck },
  { key: 'revenue-timeline', label: 'Revenue evidence timeline', Component: RevenueTimelineCheck },
  { key: 'revenue-delta', label: 'Revenue evidence delta', Component: RevenueDeltaCheck },
  { key: 'revenue-continuity', label: 'Revenue evidence continuity', Component: RevenueContinuityCheck },
  { key: 'exception-intake', label: 'Exception intakes', Component: ExceptionIntakeCheck },
  { key: 'exception-triage', label: 'Exception triage', Component: ExceptionTriageCheck },
  { key: 'exception-investigation', label: 'Exception investigation', Component: ExceptionInvestigationCheck },
  { key: 'coding-release', label: 'Coding release check', Component: CodingReleaseCheck },
  { key: 'exception-remediation', label: 'Exception remediation', Component: ExceptionRemediationCheck },
  { key: 'exception-remediation-work', label: 'Exception remediation work', Component: ExceptionRemediationWorkCheck },
  { key: 'exception-resolution', label: 'Exception resolution', Component: ExceptionResolutionCheck },
  { key: 'exception-escalation', label: 'Exception escalation', Component: ExceptionEscalationCheck },
  { key: 'exception-closure', label: 'Exception closure', Component: ExceptionClosureCheck },
  { key: 'claims-exchange-profile', label: 'Claims exchange profile', Component: ClaimsExchangeProfileCheck },
]
