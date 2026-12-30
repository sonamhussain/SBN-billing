// A9.9 §03, §05 — the strict, pure parser of one synthetic fixture. The bytes are at most 8 KiB, strict UTF-8 without a
// byte order mark, one JSON object in one canonical form: the exact keys in the exact order, no white space, no escape and
// no repeated key. Re-serializing the parsed value must give the same text, so nothing is silently dropped or normalized.
//
// Money: an amount is an exact decimal string and stays one. It is never converted to a number, rounded, summed or
// compared, and no refusal carries a value.

import {
  FIXTURE_CONTRACT,
  MAX_BYTES,
  MAX_ITEMS,
  fixtureCurrencies,
  type Fixture,
  type FixtureCurrency,
  type FixtureLine,
} from './remittance.types.ts'

export const TEST_AMOUNT = /^(0|[1-9]\d{0,17})\.\d{2}$/
export const MESSAGE_ID = /^REMIT-[A-Za-z0-9._-]{1,58}$/ // at most 64 characters, compared exactly
export const LINE_REF = /^LINE-[1-9][0-9]{0,3}$/
export const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const FIXTURE_KEYS = ['fixtureVersion', 'messageId', 'submissionId', 'attemptId', 'currency', 'lines'] as const satisfies readonly (keyof Fixture)[]
export const LINE_KEYS = ['lineRef', 'syntheticAmount'] as const satisfies readonly (keyof FixtureLine)[]

export const parseRefusals = [
  'TOO_LARGE',
  'BYTE_ORDER_MARK',
  'INVALID_UTF8',
  'NOT_JSON',
  'NOT_CANONICAL',
  'NOT_AN_OBJECT',
  'VERSION',
  'KEYS',
  'MESSAGE_ID',
  'SUBMISSION_ID',
  'ATTEMPT_ID',
  'CURRENCY',
  'LINES',
  'LINE_KEYS',
  'LINE_REF',
  'AMOUNT',
] as const
export type ParseRefusal = (typeof parseRefusals)[number]

// An unknown version is not a malformed fixture: its envelope is recorded, but nothing behind the version is interpreted.
export type ParseResult = { ok: true; value: { kind: 'FIXTURE'; fixture: Fixture } | { kind: 'UNSUPPORTED_VERSION' } } | { ok: false; reason: ParseRefusal }

const refuse = (reason: ParseRefusal): ParseResult => ({ ok: false, reason })
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const hasExactly = (value: Record<string, unknown>, keys: readonly string[]) => {
  const own = Object.keys(value)
  return own.length === keys.length && own.every((key, i) => key === keys[i])
}
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value)

export function parseFixture(bytes: Uint8Array): ParseResult {
  if (bytes.length > MAX_BYTES) return refuse('TOO_LARGE')
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return refuse('BYTE_ORDER_MARK')
  let text: string
  try {
    text = strictUtf8.decode(bytes)
  } catch {
    return refuse('INVALID_UTF8')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return refuse('NOT_JSON')
  }
  // A repeated key, white space, an escape or a non-canonical number does not survive this round trip.
  if (JSON.stringify(parsed) !== text) return refuse('NOT_CANONICAL')
  if (!isRecord(parsed)) return refuse('NOT_AN_OBJECT')
  if (typeof parsed.fixtureVersion !== 'string') return refuse('VERSION')
  if (parsed.fixtureVersion !== FIXTURE_CONTRACT) return { ok: true, value: { kind: 'UNSUPPORTED_VERSION' } }
  if (!hasExactly(parsed, FIXTURE_KEYS)) return refuse('KEYS')
  const { messageId, submissionId, attemptId, currency, lines } = parsed
  if (!matches(messageId, MESSAGE_ID)) return refuse('MESSAGE_ID')
  if (!matches(submissionId, CANONICAL_UUID)) return refuse('SUBMISSION_ID')
  if (!matches(attemptId, CANONICAL_UUID)) return refuse('ATTEMPT_ID')
  if (typeof currency !== 'string' || !(fixtureCurrencies as readonly string[]).includes(currency)) return refuse('CURRENCY')
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > MAX_ITEMS) return refuse('LINES')
  const read: FixtureLine[] = []
  for (const line of lines as unknown[]) {
    if (!isRecord(line) || !hasExactly(line, LINE_KEYS)) return refuse('LINE_KEYS')
    if (!matches(line.lineRef, LINE_REF)) return refuse('LINE_REF')
    if (!matches(line.syntheticAmount, TEST_AMOUNT)) return refuse('AMOUNT')
    read.push({ lineRef: line.lineRef, syntheticAmount: line.syntheticAmount })
  }
  return { ok: true, value: { kind: 'FIXTURE', fixture: { fixtureVersion: FIXTURE_CONTRACT, messageId, submissionId, attemptId, currency: currency as FixtureCurrency, lines: read } } }
}
