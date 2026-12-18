// A9.7 — strict, pure ingress and fixture validation. Every value is matched exactly: no trimming, no case folding, no
// alias, no decompression. The order is fixed (register, implementation choice 4): source → manifest digest → encoding
// → canonical message id → size → pinned template → UTF-8 and closed keys (failure is ADMITTED as MALFORMED_FIXTURE) →
// format literal and marker (failure is REFUSED). Nothing here touches the database, and no refusal echoes a value.

import { createHash } from 'node:crypto'
import { FIXTURE_SOURCE_ID, PINNED_MANIFEST_SHA256, fixtureMarkers, matchTemplate, registryIntact } from './inbound.fixture.ts'
import {
  CONTENT_ENCODING,
  FIXTURE_FORMAT,
  MAX_ENVELOPE_BYTES,
  MESSAGES,
  MIN_ENVELOPE_BYTES,
  PAGE_DEFAULT_LIMIT,
  PAGE_MAX_LIMIT,
  fixtureKeys,
  type AdmittedEnvelope,
  type FixtureIngress,
  type InboundResult,
  type PageRequest,
  type ParsedFixture,
} from './inbound.types.ts'

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const ANY_CASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHA256_HEX = /^[0-9a-f]{64}$/
// T014/T015 — ASCII upper-case letters, digits and inner hyphens, 1–64 characters. Variants are refused, never folded.
const MESSAGE_ID = /^[A-Z0-9](?:[A-Z0-9-]{0,62}[A-Z0-9])?$/
// A syntactically valid fixture code; an unknown but well-formed code is UNMAPPED_SIGNAL, not malformed.
const SIGNAL_CODE = /^[A-Z][A-Z0-9_]{0,63}$/

const refused = (): InboundResult<never> => ({ ok: false, code: 'CLAIMS_INBOUND_SOURCE_REFUSED', message: MESSAGES.CLAIMS_INBOUND_SOURCE_REFUSED })
const invalid = (): InboundResult<never> => ({ ok: false, code: 'VALIDATION_ERROR', message: MESSAGES.VALIDATION_ERROR })

export const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

// An id in canonical lower-case form, or null (path parameters).
export function canonicalId(value: unknown): string | null {
  return typeof value === 'string' && ANY_CASE_UUID.test(value) ? value.toLowerCase() : null
}

export type FixtureParse = { kind: 'INTACT'; fixture: ParsedFixture } | { kind: 'MALFORMED' } | { kind: 'REFUSED' }

// Step 7–8. UTF-8 (fatal, BOM kept so that it fails), JSON, a plain object with exactly the closed key set and string
// values, a canonical attempt UUID and a well-formed code → intact; anything else → MALFORMED. Then the format literal
// verbatim (T017) and the marker by exact membership in the pinned list (Q2) → otherwise REFUSED.
export function parseFixture(bytes: Uint8Array): FixtureParse {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return { kind: 'MALFORMED' }
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { kind: 'MALFORMED' }
  }
  if (!isPlainObject(value)) return { kind: 'MALFORMED' }
  const keys = Object.keys(value)
  if (keys.length !== fixtureKeys.length || !fixtureKeys.every((k) => keys.includes(k))) return { kind: 'MALFORMED' }
  if (!fixtureKeys.every((k) => typeof value[k] === 'string')) return { kind: 'MALFORMED' }
  const { contract, attemptId, signalCode, marker } = value as Record<(typeof fixtureKeys)[number], string>
  if (!CANONICAL_UUID.test(attemptId) || !SIGNAL_CODE.test(signalCode)) return { kind: 'MALFORMED' }
  if (contract !== FIXTURE_FORMAT) return { kind: 'REFUSED' }
  if (!fixtureMarkers.includes(marker)) return { kind: 'REFUSED' }
  return { kind: 'INTACT', fixture: { contract: FIXTURE_FORMAT, attemptId, signalCode, marker } }
}

// Steps 1–8 before any database access. A malformed but pinned fixture is admitted with fixture null.
export function admitIngress(ingress: FixtureIngress): InboundResult<AdmittedEnvelope> {
  if (!isPlainObject(ingress)) return invalid()
  if (!registryIntact()) return refused() // fail closed: the manifest no longer equals its pin
  if (ingress.fixtureSourceId !== FIXTURE_SOURCE_ID) return refused() // T012
  if (typeof ingress.sourceManifestSha256 !== 'string' || !SHA256_HEX.test(ingress.sourceManifestSha256)) return refused()
  if (ingress.sourceManifestSha256 !== PINNED_MANIFEST_SHA256) return refused() // T013
  if (ingress.contentEncoding !== CONTENT_ENCODING) return refused() // T024 / Q3
  if (typeof ingress.fixtureMessageId !== 'string' || !MESSAGE_ID.test(ingress.fixtureMessageId)) return invalid() // T014/T015
  const bytes = ingress.envelopeBytes
  if (!(bytes instanceof Uint8Array)) return refused()
  if (bytes.length < MIN_ENVELOPE_BYTES || bytes.length > MAX_ENVELOPE_BYTES) return refused() // T021/T022
  const own = Uint8Array.from(bytes) // the caller can no longer change what is validated and stored
  const template = matchTemplate(own)
  if (template === null) return refused() // R3: not a pinned envelope
  const parse = parseFixture(own)
  if (parse.kind === 'REFUSED') return refused() // T017 / T028
  return {
    ok: true,
    value: {
      fixtureSourceId: FIXTURE_SOURCE_ID,
      fixtureMessageId: ingress.fixtureMessageId,
      manifestSha256: PINNED_MANIFEST_SHA256,
      bytes: own,
      envelopeSha256: sha256Hex(own),
      templateId: template.id,
      fixture: parse.kind === 'INTACT' ? parse.fixture : null,
    },
  }
}

// ---- Q4 pagination -------------------------------------------------------------------------------------------------

// recorded_at is a microsecond timestamptz, so the cursor carries the database's own microsecond UTC text (never a
// millisecond JavaScript Date, which would repeat or skip rows written within the same millisecond).
const CURSOR_BODY = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3})(\d{3})Z\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

export type Cursor = { recordedAt: string; id: string }

export function encodeCursor(recordedAt: string, id: string): string {
  return Buffer.from(`${recordedAt}|${id}`, 'utf8').toString('base64url')
}

export function decodeCursor(value: string): Cursor | null {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) return null
  const text = Buffer.from(value, 'base64url').toString('utf8')
  const match = CURSOR_BODY.exec(text)
  if (!match) return null
  const millisecond = new Date(`${match[1]}Z`)
  if (Number.isNaN(millisecond.getTime()) || millisecond.toISOString() !== `${match[1]}Z`) return null
  const recordedAt = `${match[1]}${match[2]}Z`
  if (encodeCursor(recordedAt, match[3]) !== value) return null // one canonical encoding only
  return { recordedAt, id: match[3] }
}

// A page request: { after?: cursor, limit?: 1–100 }. Nothing else; a bad value is a validation error, never clamped.
export function validatePage(input: unknown): InboundResult<PageRequest> {
  if (input === undefined || input === null) return { ok: true, value: { after: null, limit: PAGE_DEFAULT_LIMIT } }
  if (!isPlainObject(input)) return invalid()
  const keys = Object.keys(input)
  if (keys.some((k) => k !== 'after' && k !== 'limit')) return invalid()
  let limit = PAGE_DEFAULT_LIMIT
  if (input.limit !== undefined) {
    const raw = input.limit
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^[1-9][0-9]{0,2}$/.test(raw) ? Number(raw) : NaN
    if (!Number.isInteger(n) || n < 1 || n > PAGE_MAX_LIMIT) return invalid()
    limit = n
  }
  let after: string | null = null
  if (input.after !== undefined) {
    if (typeof input.after !== 'string' || decodeCursor(input.after) === null) return invalid()
    after = input.after
  }
  return { ok: true, value: { after, limit } }
}
