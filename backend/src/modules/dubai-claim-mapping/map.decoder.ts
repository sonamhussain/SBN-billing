// A9.4 D4 — the versioned decoder of A6 frozen bytes. No A6 decoder exists; the owners have encoders only. The bytes
// are decoded as strict UTF-8, parsed, dispatched ONLY on the literal schemaVersion, and then re-encoded with the
// accepted A6 encoder of that version: the result must be byte-identical to the frozen bytes. The re-encode proves, in
// one step, that no field is unknown or missing (T067), that no decimal is malformed or converted through a float
// (T058) and that null stays distinct from missing (T059) — without copying the A6 schema here. No new canonical claim
// serializer is introduced, and no A6.6 contract changes. Pure: no database, clock, locale, network or environment.

import { PayloadEncodingError, encodeCanonicalPayload } from '../claim-payload/claim-payload.serializer.ts'
import type { CanonicalClaimPayloadV1 } from '../claim-payload/claim-payload.types.ts'
import { encodeCanonicalPayloadV2, type CanonicalClaimPayloadV2 } from '../claim-payload/claim-payload.v2.ts'

export type DecodedPayload =
  | { version: 'A6-PAYLOAD-1'; payload: CanonicalClaimPayloadV1; moneyScale: number }
  | { version: 'A6-PAYLOAD-2'; payload: CanonicalClaimPayloadV2; moneyScale: number }

// Why the bytes do not decode under their literal version. A path names a location, never a value.
export const decodeFailures = ['INVALID_UTF8', 'NOT_JSON_OBJECT', 'UNKNOWN_VERSION', 'MONEY_SCALE', 'REENCODE_REFUSED', 'REENCODE_MISMATCH'] as const
export type DecodeFailure = (typeof decodeFailures)[number]
export type DecodeResult = { ok: true; value: DecodedPayload } | { ok: false; reason: DecodeFailure; path: string | null }

const fail = (reason: DecodeFailure, path: string | null = null): DecodeResult => ({ ok: false, reason, path })

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

// The frozen total's own decimal places are the money scale (A6.3 minor units, 0–4). The owner encoder then re-checks
// every money field at exactly that scale. A malformed total has no scale.
const MONEY_TEXT = /^(0|[1-9]\d*)(?:\.(\d{1,4}))?$/
export function moneyScaleOf(total: unknown): number | null {
  if (typeof total !== 'string') return null
  const match = MONEY_TEXT.exec(total)
  return match ? (match[2] ?? '').length : null
}

// Strict UTF-8: a malformed sequence throws. ignoreBOM keeps a leading byte-order mark as text, so it is refused by the
// JSON parse (A6 never writes one).
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function decodeFrozenPayload(bytes: Uint8Array): DecodeResult {
  let text: string
  try {
    text = strictUtf8.decode(bytes)
  } catch {
    return fail('INVALID_UTF8')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return fail('NOT_JSON_OBJECT')
  }
  if (!isPlainRecord(parsed)) return fail('NOT_JSON_OBJECT')
  const version = parsed.schemaVersion
  if (version !== 'A6-PAYLOAD-1' && version !== 'A6-PAYLOAD-2') return fail('UNKNOWN_VERSION', '$.schemaVersion')
  const financial = parsed.financial
  const moneyScale = moneyScaleOf(isPlainRecord(financial) ? financial.totalExtendedAmount : undefined)
  if (moneyScale === null) return fail('MONEY_SCALE', '$.financial.totalExtendedAmount')
  let reencoded: Buffer
  try {
    reencoded =
      version === 'A6-PAYLOAD-1'
        ? encodeCanonicalPayload(parsed as unknown as CanonicalClaimPayloadV1, moneyScale).bytes
        : encodeCanonicalPayloadV2(parsed as unknown as CanonicalClaimPayloadV2, moneyScale).bytes
  } catch (error) {
    if (error instanceof PayloadEncodingError) return fail('REENCODE_REFUSED', error.path)
    throw error
  }
  if (!Buffer.from(bytes).equals(reencoded)) return fail('REENCODE_MISMATCH')
  return version === 'A6-PAYLOAD-1'
    ? { ok: true, value: { version, payload: parsed as unknown as CanonicalClaimPayloadV1, moneyScale } }
    : { ok: true, value: { version, payload: parsed as unknown as CanonicalClaimPayloadV2, moneyScale } }
}
