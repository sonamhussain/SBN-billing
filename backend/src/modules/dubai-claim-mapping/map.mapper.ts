// A9.4 §6 — the pure MAP-TABLE-1 mapping and the synthetic mapping serializer (D11). This is the synthetic MAPPING
// serializer only: it is not a canonical claim serializer, and it never changes an A6 contract.
//
// Every source path is a field of the decoded frozen payload, the frozen submission metadata, or one D9 synthetic
// binding. Nothing is read from a current Claim, line, diagnosis, membership or master (T028). The output carries ids,
// exact decimal strings and the synthetic binding values only — never a patient, member or policy value, a code value,
// a descriptor, the evidence or approval sections, or a reviewer id. Amounts and quantities are the exact frozen strings:
// no Number, parseFloat, arithmetic or locale formatting touches them (T058, T096). Pure: no database, clock, locale,
// network or environment.

import type { DecodedPayload } from './map.decoder.ts'
import { MAP_TABLE_1, XML_DECLARATION, escapeXmlText, isXmlText, sha256Hex, validateMappedBytes, type ElementSpec, type PinnedSchema } from './map.schema.ts'
import { failureCodes, type Failure, type PayloadSchemaVersion } from './map.types.ts'

// The validated facts the mapping is built from. The provider and payer references are the D9 bindings, resolved to
// exactly one row each before the mapping runs.
export type ValidatedFacts = {
  submission: { submissionId: string; payloadSha256: string; payloadSchemaVersion: PayloadSchemaVersion }
  decoded: DecodedPayload
  provider: { externalRef: string }
  payer: { externalRef: string }
}

export type MapResult = { ok: true; bytes: Buffer; sha256: string; byteLength: number } | { ok: false; failures: Failure[] }

// A value tree that mirrors MAP-TABLE-1: a leaf is a string or null; a group is a record of its children; a repeated
// child is an array; a null group is null.
type ValueTree = string | null | undefined | { readonly [name: string]: ValueTree | readonly ValueTree[] }

// The mapping table, field by field. Sequences are positive safe integers (positions), written in base 10.
export function valueTreeOf(facts: ValidatedFacts): ValueTree {
  const { payload } = facts.decoded
  const { header, commercial, financial } = payload
  return {
    submission: {
      submissionId: facts.submission.submissionId,
      payloadSha256: facts.submission.payloadSha256,
      payloadSchemaVersion: facts.submission.payloadSchemaVersion,
    },
    header: {
      claimId: header.claimId,
      encounterId: header.encounterId,
      serviceDate: header.serviceDate,
      facilityId: header.facilityId,
      facilityRegulatoryProfileId: header.facilityRegulatoryProfileId,
      jurisdictionCode: header.jurisdictionCode,
    },
    provider: { externalRef: facts.provider.externalRef },
    commercial: {
      providerContractId: commercial.providerContractId,
      payerId: commercial.payerId,
      tpaId: commercial.tpaId,
      networkId: commercial.networkId,
      insuranceProductId: commercial.insuranceProductId,
      currencyCode: commercial.currencyCode,
    },
    payer: { externalRef: facts.payer.externalRef },
    lines: {
      line: payload.lines.map((line) => ({
        sequence: positionText(line.sequence),
        serviceId: line.serviceId,
        procedureCodeId: line.procedureCodeId,
        quantity: line.quantity,
        unitCode: line.unitCode,
        modifiers: { modifier: line.modifierCodes },
        unitTariffAmount: line.unitTariffAmount,
        extendedAmount: line.extendedAmount,
        diagnosisRefs: { claimDiagnosisId: line.claimDiagnosisIds },
      })),
    },
    diagnoses: {
      diagnosis: payload.diagnoses.map((diagnosis) => ({
        sequence: positionText(diagnosis.sequence),
        roleCode: diagnosis.roleCode,
        diagnosisCodeId: diagnosis.diagnosisCodeId,
      })),
    },
    coding:
      facts.decoded.version === 'A6-PAYLOAD-2'
        ? {
            manifestSha256: facts.decoded.payload.coding.manifestSha256,
            receipt: [...facts.decoded.payload.coding.diagnoses, ...facts.decoded.payload.coding.lines].map((binding) => ({
              receiptId: binding.receiptId,
              codeSystem: binding.codeSystem,
              referenceDatasetVersionId: binding.referenceDatasetVersionId,
              membershipId: binding.membershipId,
              sourceRowSha256: binding.sourceRowSha256,
            })),
          }
        : null,
    financial: { totalExtendedAmount: financial.totalExtendedAmount, currencyCode: financial.currencyCode },
  }
}

// A position is a safe positive integer; anything else is left for the grammar check to refuse.
const positionText = (value: unknown): string | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? String(value) : undefined)

// T055/T056 — the frozen order is the claim order: sequences 1..N, contiguous, in order.
function contiguityFailures(decoded: DecodedPayload): Failure[] {
  const failures: Failure[] = []
  decoded.payload.lines.forEach((line, index) => {
    if (line.sequence !== index + 1) failures.push({ code: 'SCHEMA_INVALID', path: `/SyntheticClaim/lines/line[${index + 1}]/sequence` })
  })
  decoded.payload.diagnoses.forEach((diagnosis, index) => {
    if (diagnosis.sequence !== index + 1) failures.push({ code: 'SCHEMA_INVALID', path: `/SyntheticClaim/diagnoses/diagnosis[${index + 1}]/sequence` })
  })
  return failures
}

type Emitted = { text: string; leaves: (string | null)[]; missing: Failure[]; illegal: Failure[] }

function emit(spec: ElementSpec, value: ValueTree, path: string, out: Emitted, attributes = ''): void {
  if (value === undefined || (value === null && !spec.nullable)) {
    out.missing.push({ code: 'MISSING_FIELD', path })
    return
  }
  if (value === null) {
    out.text += `<${spec.name}${attributes} null="true"/>`
    out.leaves.push(null)
    return
  }
  if ('text' in spec.content) {
    if (typeof value !== 'string') {
      out.missing.push({ code: 'MISSING_FIELD', path })
      return
    }
    // R3 — the XML 1.0 character check runs on the raw source string, before escaping. Nothing is stripped or
    // replaced: an illegal character refuses the mapping with the path, never the value.
    if (!isXmlText(value)) out.illegal.push({ code: 'SCHEMA_INVALID', path })
    out.text += `<${spec.name}${attributes}>${escapeXmlText(value)}</${spec.name}>`
    out.leaves.push(value)
    return
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    out.missing.push({ code: 'MISSING_FIELD', path })
    return
  }
  const record = value as { readonly [name: string]: ValueTree | readonly ValueTree[] }
  out.text += `<${spec.name}${attributes}>`
  for (const child of spec.content.children) {
    const childValue = record[child.element.name]
    if (child.occurs === 'many') {
      if (!Array.isArray(childValue)) {
        out.missing.push({ code: 'MISSING_FIELD', path: `${path}/${child.element.name}` })
        continue
      }
      ;(childValue as readonly ValueTree[]).forEach((item, index) => emit(child.element, item, `${path}/${child.element.name}[${index + 1}]`, out))
    } else {
      emit(child.element, childValue as ValueTree, `${path}/${child.element.name}`, out)
    }
  }
  out.text += `</${spec.name}>`
}

const byFixedOrder = (a: Failure, b: Failure) => failureCodes.indexOf(a.code) - failureCodes.indexOf(b.code)

// mapFrozenClaim — pure. A required element without a frozen source is MISSING_FIELD (T060); an XML-illegal character
// is SCHEMA_INVALID (R3); the emitted bytes must pass the package's own checker, and every element's unescaped text
// must equal its exact source string (single escaping, unchanged meaning; T074).
export function mapFrozenClaim(facts: ValidatedFacts, pkg: PinnedSchema): MapResult {
  const out: Emitted = { text: XML_DECLARATION, leaves: [], missing: [], illegal: [] }
  emit(pkg.structure, valueTreeOf(facts), `/${pkg.structure.name}`, out, ` xmlns="${pkg.namespace}"`)
  if (out.missing.length > 0) return { ok: false, failures: out.missing.sort(byFixedOrder) }
  const order = contiguityFailures(facts.decoded)
  if (out.illegal.length > 0 || order.length > 0) return { ok: false, failures: [...out.illegal, ...order] }
  const bytes = Buffer.from(out.text, 'utf8')
  const check = validateMappedBytes(bytes, pkg)
  if (!check.ok) return { ok: false, failures: [{ code: 'SCHEMA_INVALID', path: check.path }] }
  const roundTrip = check.leaves.length === out.leaves.length && check.leaves.every((leaf, index) => leaf === out.leaves[index])
  if (!roundTrip) return { ok: false, failures: [{ code: 'SCHEMA_INVALID', path: `/${pkg.structure.name}` }] }
  return { ok: true, bytes, sha256: sha256Hex(bytes), byteLength: bytes.length }
}

// The structure this mapper writes is MAP-TABLE-1 (asserted by the unit tests and the acceptance suite).
export const MAPPED_STRUCTURE = MAP_TABLE_1
