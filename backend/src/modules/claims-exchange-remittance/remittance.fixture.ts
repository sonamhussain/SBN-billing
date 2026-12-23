// A9.9 §03 — the server-owned fixture registry. One trusted source, SBN-SYN-REMIT-01, holds the exact text of every
// envelope it may present, with three named places for the message, submission and attempt identifiers. A caller names a
// fixture; it can never supply bytes, an amount, a currency or a line.
//
// Every template carries its own SHA-256, as listed in Decision Record v2, and the manifest that lists them is pinned as a
// whole. Any change to a template, a declared line count or the source makes the registry refuse every request until the
// pins are deliberately updated and reviewed (fails closed).
//
// Every value here is synthetic: no patient, member, payer, bank, policy or credential value.

import { createHash } from 'node:crypto'
import { parseFixture } from './remittance.parser.ts'
import { FIXTURE_CONTRACT, FIXTURE_SOURCE_ID, REMIT_CONTRACT, SOURCE_KIND, failure, type Fixture, type RemitResult, type StageRequest } from './remittance.types.ts'
import { validateStageBody } from './remittance.validation.ts'

export type FixtureTemplate = { id: string; text: string; declaredLines: number; sha256: string }
export type FixtureRegistry = { sourceId: string; templates: readonly FixtureTemplate[]; manifestSha256: string }

export const sha256Of = (value: Uint8Array | string): string => createHash('sha256').update(value).digest('hex')

export const PLACES = { messageId: '{{MESSAGE_ID}}', submissionId: '{{SUBMISSION_ID}}', attemptId: '{{ATTEMPT_ID}}' } as const

const lineText = (lineRef: string, syntheticAmount: string) => `{"lineRef":"${lineRef}","syntheticAmount":"${syntheticAmount}"}`
const fixtureText = (lines: readonly string[], currency = 'AED', version: string = FIXTURE_CONTRACT) =>
  `{"fixtureVersion":"${version}","messageId":"${PLACES.messageId}","submissionId":"${PLACES.submissionId}","attemptId":"${PLACES.attemptId}","currency":"${currency}","lines":[${lines.join(',')}]}`

const ONE_LINE = [lineText('LINE-1', '250.00')]
const TWENTY_FIVE_LINES = Array.from({ length: 25 }, (_, i) => lineText(`LINE-${i + 1}`, '1.00'))

const template = (id: string, declaredLines: number, sha256: string, text: string): FixtureTemplate => ({ id, text, declaredLines, sha256 })

// S01–S09 are the package's scenarios; the others are boundary fixtures named after their acceptance check.
const TEMPLATES: readonly FixtureTemplate[] = [
  template('S01-LINKED', 1, '4bce3fcf4cf35606069b94248d432218a50af1434b6eef8b1646c56dc7e19aae', fixtureText(ONE_LINE)),
  template('S04-ALTERED-AMOUNT', 1, 'c787dcf49105d7bac86cb9cddb5af94ff154771fd7ad6694ccdd5449b7688cea', fixtureText([lineText('LINE-1', '250.01')])),
  template('S07-DUPLICATE-LINE', 2, '79d60242b79d84190cdc464656426c861a0bacc9f6014ec516c383cf3219ce86', fixtureText([...ONE_LINE, ...ONE_LINE])),
  template('S08-UNKNOWN-VERSION', 1, '838ac3ade0e576817052b8e503f59defc6bfe4f4c9225ab881dace6e037f0b6c', fixtureText(ONE_LINE, 'AED', 'SBN-SYN-REMIT-2')),
  template('S09-ZERO', 1, '0994db7708d60a5fa063035e5196f7f64bb3ba3a604ab660b3b8f70e9f69e2dd', fixtureText([lineText('LINE-1', '0.00')])),
  template('S09-USD', 1, '6351f4900da0c1e0611051c7cadb578877d26c03d23ee8d5aff8700dd753a258', fixtureText(ONE_LINE, 'USD')),
  template('T016-MAX-LINES', 25, '8343d3b210e1c885cda33b8c22800b0f56babc79ba955ad6ef31b45021ef46e0', fixtureText(TWENTY_FIVE_LINES)),
  template('T041-MARKER', 1, 'c66d8caa6143353d9a45777ac6408fdb8be209358f7003032f5694a0e7f69f5d', fixtureText([lineText('LINE-1', '731946205.37')])),
  template('T046-MAX-AMOUNT', 1, '56166c433a11082bdcd5a6feda8ddbbf6f5f0f48fe76945d52c4a9c9c3edf0ff', fixtureText([lineText('LINE-1', '999999999999999999.99')])),
  template('T054-LINE-GAP', 1, '1942d5a40d6970353d6ff1f5c1109b10ec57f935701f9ec05c8b5f2c27940d1d', fixtureText([lineText('LINE-9999', '250.00')])),
]

// The manifest, serialized in this exact key order; its SHA-256 is the pinned identity of the source.
export const manifestSha256Of = (registry: Pick<FixtureRegistry, 'sourceId' | 'templates'>): string =>
  sha256Of(
    JSON.stringify({
      sourceId: registry.sourceId,
      contract: REMIT_CONTRACT,
      fixture: FIXTURE_CONTRACT,
      sourceKind: SOURCE_KIND,
      templates: registry.templates.map((t) => ({ id: t.id, declaredLines: t.declaredLines, sha256: t.sha256 })),
    }),
  )

export const PINNED_MANIFEST_SHA256 = '117ac563e0ad3ea3c8e628799ae8f57aa963ee23bbffbfaa9266f43db86f2352'

export const fixtureRegistry: FixtureRegistry = Object.freeze({ sourceId: FIXTURE_SOURCE_ID, templates: Object.freeze(TEMPLATES), manifestSha256: PINNED_MANIFEST_SHA256 })

// The one entry to the source: an unknown source id, a changed template or a changed manifest opens nothing.
export function openRegistry(sourceId: string, registry: FixtureRegistry = fixtureRegistry): FixtureRegistry | null {
  if (sourceId !== FIXTURE_SOURCE_ID || registry.sourceId !== sourceId) return null
  if (registry.templates.some((t) => sha256Of(t.text) !== t.sha256)) return null
  return registry.manifestSha256 === PINNED_MANIFEST_SHA256 && manifestSha256Of(registry) === PINNED_MANIFEST_SHA256 ? registry : null
}

export const findTemplate = (registry: FixtureRegistry, fixtureId: string): FixtureTemplate | null => registry.templates.find((t) => t.id === fixtureId) ?? null

// The exact bytes of one envelope. The three identifiers are validated before, so none can change the structure.
export function fixtureBytes(from: FixtureTemplate, request: StageRequest, submissionId: string): Uint8Array {
  const text = from.text
    .replace(PLACES.messageId, () => request.messageId)
    .replace(PLACES.submissionId, () => submissionId)
    .replace(PLACES.attemptId, () => request.attemptId)
  return new TextEncoder().encode(text)
}

// One request made into the exact envelope the source presents, built and parsed here. No database is involved.
export type StagedSource = { messageId: string; attemptId: string; sourceSha256: string; manifestSha256: string; byteLength: number; itemCount: number; fixture: Fixture | null }

// fixture is null when the envelope names a version this contract does not know: nothing behind it is interpreted.
export function stagedSourceOf(submissionId: string, body: unknown): RemitResult<StagedSource> {
  const request = validateStageBody(body)
  if (!request.ok) return request
  const registry = openRegistry(FIXTURE_SOURCE_ID)
  if (!registry) return failure('CLAIMS_REMITTANCE_INTEGRITY', 'REGISTRY')
  const template = findTemplate(registry, request.value.fixtureId)
  if (!template) return failure('VALIDATION_ERROR', 'UNREGISTERED_FIXTURE')
  const { messageId, attemptId } = request.value
  const bytes = fixtureBytes(template, request.value, submissionId)
  const parsed = parseFixture(bytes)
  if (!parsed.ok) return failure('CLAIMS_REMITTANCE_INTEGRITY', `SOURCE_${parsed.reason}`)
  const fixture = parsed.value.kind === 'FIXTURE' ? parsed.value.fixture : null
  if (fixture && (fixture.lines.length !== template.declaredLines || fixture.messageId !== messageId || fixture.submissionId !== submissionId || fixture.attemptId !== attemptId)) return failure('CLAIMS_REMITTANCE_INTEGRITY', 'SOURCE_DECLARATION')
  return { ok: true, value: { messageId, attemptId, sourceSha256: sha256Of(bytes), manifestSha256: registry.manifestSha256, byteLength: bytes.length, itemCount: template.declaredLines, fixture } }
}
