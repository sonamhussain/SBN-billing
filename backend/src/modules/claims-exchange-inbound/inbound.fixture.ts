// A9.7 — the server-owned fixture registry (R3, Q2, Q3). One trusted source, SBN-SYN-INBOUND-01, whose manifest is
// pinned by SHA-256 in this file. The manifest lists the format literal, the four codes, the closed marker list
// CASE-001 … CASE-999, and the exact template of EVERY envelope the source may present.
//
// Template pinning: an intact envelope names an A9.6 attempt id, and A9.6 ids are created by the database at run time.
// A template is therefore the exact envelope bytes with the attempt id replaced by ATTEMPT_PLACEHOLDER at one fixed
// offset. An envelope is admitted only when it equals a template byte for byte apart from that 36-byte slot, and the
// slot holds a canonical lower-case UUID. A fixture without a slot (malformed, invalid UTF-8) is pinned exactly.
//
// Every value here is synthetic: no patient, member, payer, policy, authorization, credential or endpoint value. The
// T028 negative markers are synthetic look-alikes, kept only so that the marker rule — not a missing pin — is what
// refuses them.

import { createHash } from 'node:crypto'
import { CONTENT_ENCODING, FIXTURE_FORMAT, INBOUND_CONTRACT, SOURCE_AUTHORITY, knownSignalCodes } from './inbound.types.ts'

export const FIXTURE_SOURCE_ID = 'SBN-SYN-INBOUND-01' as const
export const ATTEMPT_PLACEHOLDER = '00000000-0000-0000-0000-000000000000' as const
export const SLOT_LENGTH = ATTEMPT_PLACEHOLDER.length // 36

// Q2 — the closed marker vocabulary: 999 literal entries, matched by exact membership only.
export const fixtureMarkers: readonly string[] = Object.freeze(Array.from({ length: 999 }, (_, i) => `CASE-${String(i + 1).padStart(3, '0')}`))

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

const envelopeText = (signalCode: string, marker: string, contract: string = FIXTURE_FORMAT): string =>
  `{"contract":"${contract}","attemptId":"${ATTEMPT_PLACEHOLDER}","signalCode":"${signalCode}","marker":"${marker}"}`

// The 8192-byte boundary fixture (T022): an intact envelope padded with trailing spaces, which JSON permits.
const boundaryText = (): string => {
  const base = envelopeText('SYN_ACK_RECEIPT', 'CASE-022')
  return base + ' '.repeat(8192 - utf8(base).length)
}

type TemplateSource = { id: string; text?: string; bytes?: Uint8Array }

// Every envelope the source may present. S01–S12 are the package's scenarios; T0xx are boundary fixtures.
const TEMPLATE_SOURCES: readonly TemplateSource[] = [
  { id: 'S01-RECEIPT', text: envelopeText('SYN_ACK_RECEIPT', 'CASE-001') },
  { id: 'S02-REJECT-FORMAT', text: envelopeText('SYN_REJECT_FORMAT', 'CASE-002') },
  { id: 'S03-REJECT-BUSINESS', text: envelopeText('SYN_REJECT_BUSINESS', 'CASE-003') },
  { id: 'S04-PENDING', text: envelopeText('SYN_STATUS_PENDING', 'CASE-004') },
  { id: 'S05-UNKNOWN-CODE', text: envelopeText('SYN_FUTURE_STATUS', 'CASE-005') },
  { id: 'S06-INVALID-UTF8', bytes: Uint8Array.from([0x7b, 0x22, 0x63, 0xff, 0xfe, 0x22, 0x7d]) }, // T023
  { id: 'S06-NOT-JSON', text: '{"contract":"SBN-SYN-ACK-1","attemptId":' },
  { id: 'S07-RECEIPT', text: envelopeText('SYN_ACK_RECEIPT', 'CASE-007') },
  { id: 'S08-RECEIPT', text: envelopeText('SYN_ACK_RECEIPT', 'CASE-008') },
  { id: 'S09-RECEIPT', text: envelopeText('SYN_ACK_RECEIPT', 'CASE-009') },
  { id: 'S10-RECEIPT', text: envelopeText('SYN_ACK_RECEIPT', 'CASE-010') },
  { id: 'S10-REJECT-FORMAT', text: envelopeText('SYN_REJECT_FORMAT', 'CASE-010') },
  { id: 'S11-RECEIPT', text: envelopeText('SYN_ACK_RECEIPT', 'CASE-011') },
  { id: 'S11-REJECT-BUSINESS', text: envelopeText('SYN_REJECT_BUSINESS', 'CASE-011') },
  { id: 'S12-RECEIPT', text: envelopeText('SYN_ACK_RECEIPT', 'CASE-012') },
  { id: 'T017-WRONG-FORMAT', text: envelopeText('SYN_ACK_RECEIPT', 'CASE-017', 'SBN-SYN-ACK-2') },
  { id: 'T022-MAX-BOUNDARY', text: boundaryText() },
  { id: 'T025-EXTRA-KEY', text: `{"contract":"SBN-SYN-ACK-1","attemptId":"${ATTEMPT_PLACEHOLDER}","signalCode":"SYN_ACK_RECEIPT","marker":"CASE-025","note":"x"}` },
  { id: 'T025-NESTED', text: `{"contract":"SBN-SYN-ACK-1","attemptId":"${ATTEMPT_PLACEHOLDER}","signalCode":"SYN_ACK_RECEIPT","marker":{"value":"CASE-025"}}` },
  { id: 'T025-BAD-ATTEMPT-ID', text: '{"contract":"SBN-SYN-ACK-1","attemptId":"not-a-uuid","signalCode":"SYN_ACK_RECEIPT","marker":"CASE-025"}' },
  { id: 'T028-CASE-500', text: envelopeText('SYN_ACK_RECEIPT', 'CASE-500') },
  { id: 'T028-CASE-999', text: envelopeText('SYN_ACK_RECEIPT', 'CASE-999') },
  { id: 'T028-CASE-000', text: envelopeText('SYN_ACK_RECEIPT', 'CASE-000') },
  { id: 'T028-CASE-1000', text: envelopeText('SYN_ACK_RECEIPT', 'CASE-1000') },
  { id: 'T028-LOWER-CASE', text: envelopeText('SYN_ACK_RECEIPT', 'case-001') },
  { id: 'T028-TRAILING-SPACE', text: envelopeText('SYN_ACK_RECEIPT', 'CASE-001 ') },
  { id: 'T028-SHORT', text: envelopeText('SYN_ACK_RECEIPT', 'CASE-01') },
  { id: 'T028-EMIRATES-ID-LIKE', text: envelopeText('SYN_ACK_RECEIPT', '784-0000-0000000-0') },
  { id: 'T028-POLICY-REF', text: envelopeText('SYN_ACK_RECEIPT', 'POL-000001') },
  { id: 'T028-MEMBER-REF', text: envelopeText('SYN_ACK_RECEIPT', 'MEM-000001') },
  { id: 'T028-AUTHORIZATION-REF', text: envelopeText('SYN_ACK_RECEIPT', 'PA-0000-0001') },
]

export type FixtureTemplate = {
  id: string
  bytes: Uint8Array // with ATTEMPT_PLACEHOLDER in the slot, if any
  slotOffset: number | null // byte offset of the attempt id slot, or null for an exact fixture
  sha256: string // SHA-256 of `bytes`
}

function buildTemplate(source: TemplateSource): FixtureTemplate {
  const bytes = source.bytes ?? utf8(source.text ?? '')
  const placeholder = utf8(ATTEMPT_PLACEHOLDER)
  const offsets: number[] = []
  for (let i = 0; i + placeholder.length <= bytes.length; i++) {
    if (placeholder.every((b, k) => bytes[i + k] === b)) offsets.push(i)
  }
  if (offsets.length > 1) throw new Error(`fixture template ${source.id} holds more than one attempt slot`)
  return { id: source.id, bytes, slotOffset: offsets[0] ?? null, sha256: sha256Hex(bytes) }
}

export const fixtureTemplates: readonly FixtureTemplate[] = Object.freeze(TEMPLATE_SOURCES.map(buildTemplate))

// The manifest, serialized in this exact key order; its SHA-256 is the pinned identity of the source.
export const fixtureManifest = Object.freeze({
  sourceId: FIXTURE_SOURCE_ID,
  contract: INBOUND_CONTRACT,
  format: FIXTURE_FORMAT,
  sourceAuthority: SOURCE_AUTHORITY,
  contentEncoding: CONTENT_ENCODING,
  attemptPlaceholder: ATTEMPT_PLACEHOLDER,
  codes: knownSignalCodes,
  markers: fixtureMarkers,
  templates: fixtureTemplates.map((t) => ({ id: t.id, slot: t.slotOffset !== null, sha256: t.sha256 })),
})

export const manifestSha256Of = (): string => sha256Hex(utf8(JSON.stringify(fixtureManifest)))

// R3 — the pinned manifest digest. Any change to a template, code or marker changes the digest; the registry then
// refuses every envelope until this pin is deliberately updated and reviewed (fails closed).
export const PINNED_MANIFEST_SHA256 = 'd342871969cebdc17f0460eb9ccd2eecb4a8d12c6a835c6cacca678aeaa9038f'

export const registryIntact = (): boolean => manifestSha256Of() === PINNED_MANIFEST_SHA256

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// The template an envelope matches exactly (apart from a canonical UUID in the slot), or null. Pure.
export function matchTemplate(envelope: Uint8Array): FixtureTemplate | null {
  for (const template of fixtureTemplates) {
    if (envelope.length !== template.bytes.length) continue
    if (template.slotOffset === null) {
      if (envelope.every((b, i) => b === template.bytes[i])) return template
      continue
    }
    const start = template.slotOffset
    const end = start + SLOT_LENGTH
    let same = true
    for (let i = 0; i < envelope.length && same; i++) {
      if (i >= start && i < end) continue
      same = envelope[i] === template.bytes[i]
    }
    if (!same) continue
    const slot = String.fromCharCode(...envelope.subarray(start, end))
    if (CANONICAL_UUID.test(slot)) return template
  }
  return null
}

// The harness builds an envelope from a template id and an attempt id. Not used by the service.
export function envelopeFromTemplate(templateId: string, attemptId: string | null): Uint8Array {
  const template = fixtureTemplates.find((t) => t.id === templateId)
  if (!template) throw new Error(`unknown fixture template ${templateId}`)
  const bytes = Uint8Array.from(template.bytes)
  if (template.slotOffset !== null && attemptId !== null) bytes.set(utf8(attemptId), template.slotOffset)
  return bytes
}
