import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseFixture, type ParseRefusal } from './remittance.parser.ts'

const SUBMISSION = '22222222-2222-4222-8222-222222222222'
const ATTEMPT = '33333333-3333-4333-8333-333333333333'
const base = () => ({
  fixtureVersion: 'SBN-SYN-REMIT-1',
  messageId: 'REMIT-0001',
  submissionId: SUBMISSION,
  attemptId: ATTEMPT,
  currency: 'AED',
  lines: [{ lineRef: 'LINE-1', syntheticAmount: '250.00' }],
})
const parseText = (text: string) => parseFixture(new TextEncoder().encode(text))
const parse = (value: unknown) => parseText(JSON.stringify(value))
const refused = (result: ReturnType<typeof parseFixture>, reason: ParseRefusal) => assert.deepEqual(result, { ok: false, reason })
const withAmount = (syntheticAmount: unknown) => parse({ ...base(), lines: [{ lineRef: 'LINE-1', syntheticAmount }] })

test('a canonical fixture is read exactly, and its amounts stay the same strings', () => {
  assert.deepEqual(parse(base()), { ok: true, value: { kind: 'FIXTURE', fixture: base() } })
  for (const amount of ['0.00', '250.00', '0.10', '731946205.37', '999999999999999999.99']) {
    const result = withAmount(amount)
    assert.ok(result.ok && result.value.kind === 'FIXTURE')
    assert.equal(result.value.fixture.lines[0].syntheticAmount, amount)
  }
})

test('every other amount form is refused', () => {
  for (const amount of ['-0.00', '+2.00', '1e3', '01.00', '1.2', '1.000', '1', '.50', '1,000.00', ' 1.00', '1.00 ', '1.00\n', '1000000000000000000.00', 'NaN', '', '٢.00']) refused(withAmount(amount), 'AMOUNT')
  for (const amount of [250, 0, null, true, ['1.00'], { value: '1.00' }]) refused(withAmount(amount), 'AMOUNT')
  refused(parseText(JSON.stringify(base()).replace('"250.00"', '250.00')), 'NOT_CANONICAL')
})

test('size, encoding and the byte order mark are checked before anything else', () => {
  const text = JSON.stringify(base())
  refused(parseFixture(new Uint8Array(8193)), 'TOO_LARGE')
  refused(parseFixture(new Uint8Array(8192).fill(0x20)), 'NOT_JSON')
  refused(parseFixture(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)])), 'BYTE_ORDER_MARK')
  refused(parseFixture(new Uint8Array([0xc3, 0x28])), 'INVALID_UTF8')
  refused(parseFixture(new Uint8Array(0)), 'NOT_JSON')
  refused(parseText('{"fixtureVersion":'), 'NOT_JSON')
})

test('only the one canonical text is accepted', () => {
  const text = JSON.stringify(base())
  refused(parseText(` ${text}`), 'NOT_CANONICAL')
  refused(parseText(text.replace(',"currency"', ', "currency"')), 'NOT_CANONICAL')
  refused(parseText(text.replace('"AED"', '"\\u0041ED"')), 'NOT_CANONICAL')
  refused(parseText(text.replace('"currency":"AED"', '"currency":"USD","currency":"AED"')), 'NOT_CANONICAL')
  refused(parseText(text.replace('"lineRef":"LINE-1"', '"lineRef":"LINE-2","lineRef":"LINE-1"')), 'NOT_CANONICAL')
  refused(parseText(text.replace('{"fixtureVersion"', '{"__proto__":1,"fixtureVersion"')), 'KEYS')
  for (const other of ['[]', 'null', '"text"', '1']) refused(parseText(other), 'NOT_AN_OBJECT')
})

test('the key sets are exact, in their fixed order', () => {
  refused(parse({ ...base(), paidAmount: '1.00' }), 'KEYS')
  const { currency: _currency, ...missing } = base()
  refused(parse(missing), 'KEYS')
  const { messageId, ...rest } = base()
  refused(parse({ ...rest, messageId }), 'KEYS')
  refused(parse({ ...base(), lines: [{ lineRef: 'LINE-1', syntheticAmount: '1.00', note: 'x' }] }), 'LINE_KEYS')
  refused(parse({ ...base(), lines: [{ syntheticAmount: '1.00', lineRef: 'LINE-1' }] }), 'LINE_KEYS')
  refused(parse({ ...base(), lines: ['LINE-1'] }), 'LINE_KEYS')
})

test('identities are matched exactly, never trimmed or folded', () => {
  for (const messageId of ['REMIT-', 'remit-1', 'REMIT-1 ', 'REMIT-a/b', `REMIT-${'a'.repeat(59)}`, 1]) refused(parse({ ...base(), messageId }), 'MESSAGE_ID')
  assert.ok(parse({ ...base(), messageId: `REMIT-${'a'.repeat(58)}` }).ok)
  refused(parse({ ...base(), submissionId: SUBMISSION.replace('8', 'G') }), 'SUBMISSION_ID')
  refused(parse({ ...base(), attemptId: 'ABCDEF00-0000-4000-8000-000000000000' }), 'ATTEMPT_ID')
  for (const currency of ['aed', 'EUR', '', null]) refused(parse({ ...base(), currency }), 'CURRENCY')
  for (const lineRef of ['LINE-0', 'LINE-01', 'LINE-10000', 'line-1', '1', 1]) refused(parse({ ...base(), lines: [{ lineRef, syntheticAmount: '1.00' }] }), 'LINE_REF')
})

test('one to twenty-five lines', () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => ({ lineRef: `LINE-${i + 1}`, syntheticAmount: '1.00' }))
  assert.ok(parse({ ...base(), lines: lines(25) }).ok)
  refused(parse({ ...base(), lines: lines(26) }), 'LINES')
  refused(parse({ ...base(), lines: [] }), 'LINES')
  refused(parse({ ...base(), lines: {} }), 'LINES')
})

test('an unknown version is told apart from a malformed one, and nothing behind it is read', () => {
  assert.deepEqual(parse({ ...base(), fixtureVersion: 'SBN-SYN-REMIT-2', lines: 'anything' }), { ok: true, value: { kind: 'UNSUPPORTED_VERSION' } })
  refused(parse({ ...base(), fixtureVersion: 1 }), 'VERSION')
  refused(parse({}), 'VERSION')
})
