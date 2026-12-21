import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ATTEMPT_PLACEHOLDER,
  FIXTURE_SOURCE_ID,
  PINNED_MANIFEST_SHA256,
  envelopeFromTemplate,
  fixtureMarkers,
  fixtureTemplates,
  manifestSha256Of,
  matchTemplate,
  registryIntact,
} from './inbound.fixture.ts'
import { admitIngress, decodeCursor, encodeCursor, parseFixture, sha256Hex, validatePage } from './inbound.validation.ts'
import type { FixtureIngress } from './inbound.types.ts'

// A9.7 — strict ingress, fixture and page validation (T011–T017, T021–T028; R3; Q2–Q4). Synthetic values only.

const ATTEMPT = '0f8fad5b-d9cb-469f-a165-70867728950e'
const ingress = (over: Partial<FixtureIngress> = {}): FixtureIngress => ({
  fixtureSourceId: FIXTURE_SOURCE_ID,
  fixtureMessageId: 'MSG-UNIT-0001',
  sourceManifestSha256: PINNED_MANIFEST_SHA256,
  contentEncoding: 'identity',
  envelopeBytes: envelopeFromTemplate('S01-RECEIPT', ATTEMPT),
  ...over,
})
const code = (r: ReturnType<typeof admitIngress>) => (r.ok ? 'OK' : r.code)

test('R3 the manifest equals its pin; every template is distinct and slot templates hold one placeholder', () => {
  assert.equal(manifestSha256Of(), PINNED_MANIFEST_SHA256)
  assert.equal(registryIntact(), true)
  const shas = fixtureTemplates.map((t) => t.sha256)
  assert.equal(new Set(shas).size, shas.length)
  assert.deepEqual(
    fixtureTemplates.filter((t) => t.slotOffset === null).map((t) => t.id),
    ['S06-INVALID-UTF8', 'S06-NOT-JSON', 'T025-BAD-ATTEMPT-ID'],
  )
})

test('T011/T016 a pinned intact fixture is admitted with its exact SHA-256', () => {
  const r = admitIngress(ingress())
  assert.equal(r.ok, true)
  if (!r.ok) return
  assert.equal(r.value.templateId, 'S01-RECEIPT')
  assert.equal(r.value.envelopeSha256, sha256Hex(envelopeFromTemplate('S01-RECEIPT', ATTEMPT)))
  assert.deepEqual(r.value.fixture, { contract: 'SBN-SYN-ACK-1', attemptId: ATTEMPT, signalCode: 'SYN_ACK_RECEIPT', marker: 'CASE-001' })
})

test('T012/T013 unknown source, wrong or malformed manifest digest are refused', () => {
  for (const over of [{ fixtureSourceId: 'SBN-SYN-INBOUND-02' }, { fixtureSourceId: undefined }, { sourceManifestSha256: '0'.repeat(64) }, { sourceManifestSha256: PINNED_MANIFEST_SHA256.toUpperCase() }, { sourceManifestSha256: 7 }]) {
    assert.equal(code(admitIngress(ingress(over))), 'CLAIMS_INBOUND_SOURCE_REFUSED')
  }
})

test('T013/R3 an envelope matching no pinned template is refused', () => {
  const changed = envelopeFromTemplate('S01-RECEIPT', ATTEMPT)
  changed[changed.length - 3] = 0x32 // CASE-001 → CASE-002 under the S01 template: not pinned
  assert.equal(matchTemplate(changed), null)
  assert.equal(code(admitIngress(ingress({ envelopeBytes: changed }))), 'CLAIMS_INBOUND_SOURCE_REFUSED')
  const upper = envelopeFromTemplate('S01-RECEIPT', ATTEMPT.toUpperCase()) // slot not canonical lower case
  assert.equal(code(admitIngress(ingress({ envelopeBytes: upper }))), 'CLAIMS_INBOUND_SOURCE_REFUSED')
})

test('T014/T015 a non-canonical message id is a validation error, never folded', () => {
  for (const id of ['', 'msg-unit-0001', ' MSG-1', 'MSG-1 ', '-MSG', 'MSG-', 'MSG_1', 'A'.repeat(65), 42]) {
    assert.equal(code(admitIngress(ingress({ fixtureMessageId: id }))), 'VALIDATION_ERROR')
  }
  assert.equal(code(admitIngress(ingress({ fixtureMessageId: 'A' }))), 'OK')
  assert.equal(code(admitIngress(ingress({ fixtureMessageId: 'A'.repeat(64) }))), 'OK')
})

test('T017 the fixture contract SBN-SYN-ACK-1 is required verbatim', () => {
  assert.equal(code(admitIngress(ingress({ envelopeBytes: envelopeFromTemplate('T017-WRONG-FORMAT', ATTEMPT) }))), 'CLAIMS_INBOUND_SOURCE_REFUSED')
})

test('T021/T022 empty refused; 8192 bytes admitted; 8193 refused', () => {
  assert.equal(code(admitIngress(ingress({ envelopeBytes: new Uint8Array(0) }))), 'CLAIMS_INBOUND_SOURCE_REFUSED')
  const max = envelopeFromTemplate('T022-MAX-BOUNDARY', ATTEMPT)
  assert.equal(max.length, 8192)
  assert.equal(code(admitIngress(ingress({ envelopeBytes: max }))), 'OK')
  const over = new Uint8Array(8193)
  over.set(max)
  over[8192] = 0x20
  assert.equal(code(admitIngress(ingress({ envelopeBytes: over }))), 'CLAIMS_INBOUND_SOURCE_REFUSED')
  for (const bad of ['text', [1, 2], null, undefined]) assert.equal(code(admitIngress(ingress({ envelopeBytes: bad }))), 'CLAIMS_INBOUND_SOURCE_REFUSED')
})

test('T023/T025/T026 malformed but pinned fixtures are admitted with no parsed identity', () => {
  for (const id of ['S06-INVALID-UTF8', 'S06-NOT-JSON', 'T025-EXTRA-KEY', 'T025-NESTED', 'T025-BAD-ATTEMPT-ID']) {
    const bytes = envelopeFromTemplate(id, ATTEMPT)
    const r = admitIngress(ingress({ envelopeBytes: bytes }))
    assert.equal(r.ok, true, id)
    if (!r.ok) continue
    assert.equal(r.value.fixture, null, id)
    assert.equal(r.value.envelopeSha256, sha256Hex(bytes), id)
    assert.deepEqual(r.value.bytes, bytes, id)
  }
})

test('T024/Q3 only contentEncoding identity passes', () => {
  for (const enc of ['gzip', 'deflate', 'br', 'IDENTITY', 'identity ', '', undefined, null]) {
    assert.equal(code(admitIngress(ingress({ contentEncoding: enc }))), 'CLAIMS_INBOUND_SOURCE_REFUSED')
  }
})

test('T028/Q2 markers pass only by exact membership in the pinned list', () => {
  assert.equal(fixtureMarkers.length, 999)
  assert.equal(fixtureMarkers[0], 'CASE-001')
  assert.equal(fixtureMarkers[998], 'CASE-999')
  for (const id of ['S01-RECEIPT', 'T028-CASE-500', 'T028-CASE-999']) assert.equal(code(admitIngress(ingress({ envelopeBytes: envelopeFromTemplate(id, ATTEMPT) }))), 'OK', id)
  for (const id of ['T028-CASE-000', 'T028-CASE-1000', 'T028-LOWER-CASE', 'T028-TRAILING-SPACE', 'T028-SHORT', 'T028-EMIRATES-ID-LIKE', 'T028-POLICY-REF', 'T028-MEMBER-REF', 'T028-AUTHORIZATION-REF']) {
    const bytes = envelopeFromTemplate(id, ATTEMPT)
    assert.notEqual(matchTemplate(bytes), null, `${id} is pinned, so the marker rule is what refuses it`)
    assert.equal(code(admitIngress(ingress({ envelopeBytes: bytes }))), 'CLAIMS_INBOUND_SOURCE_REFUSED', id)
  }
})

test('refusals echo nothing: the same fixed message for every refusal', () => {
  const messages = new Set(
    [ingress({ fixtureSourceId: 'X' }), ingress({ contentEncoding: 'gzip' }), ingress({ envelopeBytes: envelopeFromTemplate('T028-EMIRATES-ID-LIKE', ATTEMPT) })].map((i) => {
      const r = admitIngress(i)
      return r.ok ? '' : r.message
    }),
  )
  assert.equal(messages.size, 1)
  assert.doesNotMatch([...messages][0], /784|CASE|gzip|SBN/)
})

test('the caller cannot change admitted bytes after validation', () => {
  const bytes = envelopeFromTemplate('S01-RECEIPT', ATTEMPT)
  const r = admitIngress(ingress({ envelopeBytes: bytes }))
  assert.equal(r.ok, true)
  if (!r.ok) return
  bytes[0] = 0x20
  assert.equal(r.value.bytes[0], 0x7b)
})

test('parseFixture: closed keys, string values, canonical UUID, well-formed code', () => {
  const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o))
  const base = { contract: 'SBN-SYN-ACK-1', attemptId: ATTEMPT, signalCode: 'SYN_ACK_RECEIPT', marker: 'CASE-001' }
  assert.equal(parseFixture(enc(base)).kind, 'INTACT')
  assert.equal(parseFixture(enc({ ...base, signalCode: 'SYN_ANYTHING_NEW' })).kind, 'INTACT')
  for (const bad of [[], 'x', { ...base, extra: 1 }, { contract: 'SBN-SYN-ACK-1', attemptId: ATTEMPT, signalCode: 'SYN_ACK_RECEIPT' }, { ...base, attemptId: ATTEMPT.toUpperCase() }, { ...base, signalCode: 'syn_ack' }, { ...base, marker: 1 }]) {
    assert.equal(parseFixture(enc(bad)).kind, 'MALFORMED')
  }
  assert.equal(parseFixture(Uint8Array.from([0xef, 0xbb, 0xbf, ...enc(base)])).kind, 'MALFORMED') // BOM kept → not JSON
  assert.equal(parseFixture(enc({ ...base, marker: 'CASE-1000' })).kind, 'REFUSED')
  assert.equal(parseFixture(enc({ ...base, contract: 'SBN-SYN-ACK-2' })).kind, 'REFUSED')
  assert.equal(ATTEMPT_PLACEHOLDER.length, 36)
})

test('Q4 page: default 50, max 100, cursor in one canonical encoding', () => {
  assert.deepEqual(validatePage(undefined), { ok: true, value: { after: null, limit: 50 } })
  assert.deepEqual(validatePage({ limit: '100' }), { ok: true, value: { after: null, limit: 100 } })
  for (const bad of [{ limit: 0 }, { limit: 101 }, { limit: '1.5' }, { limit: '01' }, { limit: -1 }, { other: 1 }, { after: 'x' }, [], 'x']) {
    assert.equal(validatePage(bad).ok, false)
  }
  const cursor = encodeCursor('2026-12-18T10:00:00.123456Z', ATTEMPT)
  assert.deepEqual(decodeCursor(cursor), { recordedAt: '2026-12-18T10:00:00.123456Z', id: ATTEMPT })
  assert.equal(decodeCursor(encodeCursor('2026-12-18T10:00:00.123Z', ATTEMPT)), null) // microseconds required
  assert.equal(decodeCursor(encodeCursor('2026-02-30T10:00:00.123456Z', ATTEMPT)), null) // no impossible date
  assert.equal(validatePage({ after: cursor }).ok, true)
  assert.equal(decodeCursor(`${cursor}=`), null)
  assert.equal(decodeCursor(Buffer.from(`2026-12-18T10:00:00.123456Z|${ATTEMPT.toUpperCase()}`).toString('base64url')), null)
})
