import { createHash } from 'node:crypto'

// A9.1 §10.1 — the frozen configuration fingerprint. The canonical text is these 16 lines in exactly this order, each
// `name=value`, joined by a single LF with no trailing LF. UUIDs are lowercase, dates YYYY-MM-DD, text exactly as
// stored, and null is `~` (no field may contain `~`). The credential and certificate references enter as presence only
// (`present` or `~`): their values never enter the fingerprint, so a public fingerprint cannot confirm a guessed
// reference. The recorder and every timestamp are excluded, so identical inputs give an identical fingerprint.
// The database recomputes the same text in its insert guard and refuses a mismatch.

export type FingerprintInput = {
  contractVersion: string
  organizationId: string
  facilityId: string
  facilityRegulatoryProfileId: string
  routeType: string
  environment: string
  endpointProfileReference: string
  credentialOwnerMembershipId: string
  credentialSecretReference: string | null
  certificateSecretReference: string | null
  onboardingEvidenceReference: string
  evidenceIssuer: string
  evidenceRetrievedOn: string
  evidenceChecksumSha256: string | null
  evidenceValidUntil: string | null
  supersedesVersionId: string | null
}

const NULL = '~'
const value = (text: string | null) => (text === null ? NULL : text)
const presence = (text: string | null) => (text === null ? NULL : 'present')

export function canonicalConfigurationText(input: FingerprintInput): string {
  return [
    `contract_version=${input.contractVersion}`,
    `organization_id=${input.organizationId.toLowerCase()}`,
    `facility_id=${input.facilityId.toLowerCase()}`,
    `facility_regulatory_profile_id=${input.facilityRegulatoryProfileId.toLowerCase()}`,
    `route_type=${input.routeType}`,
    `environment=${input.environment}`,
    `endpoint_profile_reference=${input.endpointProfileReference}`,
    `credential_owner_membership_id=${input.credentialOwnerMembershipId.toLowerCase()}`,
    `credential_secret_reference=${presence(input.credentialSecretReference)}`,
    `certificate_secret_reference=${presence(input.certificateSecretReference)}`,
    `onboarding_evidence_reference=${input.onboardingEvidenceReference}`,
    `evidence_issuer=${input.evidenceIssuer}`,
    `evidence_retrieved_on=${input.evidenceRetrievedOn}`,
    `evidence_checksum_sha256=${value(input.evidenceChecksumSha256)}`,
    `evidence_valid_until=${value(input.evidenceValidUntil)}`,
    `supersedes_version_id=${value(input.supersedesVersionId === null ? null : input.supersedesVersionId.toLowerCase())}`,
  ].join('\n')
}

export function configurationFingerprint(input: FingerprintInput): string {
  return createHash('sha256').update(canonicalConfigurationText(input), 'utf8').digest('hex')
}
