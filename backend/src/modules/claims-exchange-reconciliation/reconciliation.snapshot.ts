// A9.8 §04, C2 and Decision Record v3 — the complete source checkpoint of one attempt. The caller supplies the A9.5 and
// A9.6 views and a page source, all read on ONE transaction; production passes only A9.7's own reader. A checkpoint is
// complete or refused: a partial page set is never hashed, counted or reported.

import { createHash } from 'node:crypto'
import type { INBOUND_CONTRACT, InboundEvidenceDto, InboundResult, InboundSignal, Page } from '../claims-exchange-inbound/inbound.types.ts'
import type { OUTBOX_CONTRACT, OutboxIntentView } from '../claims-exchange-outbox/outbox.types.ts'
import type { AttemptView, TRANSPORT_CONTRACT } from '../claims-exchange-transport/transport.types.ts'
import { classifyEvidence, isSignal } from './reconciliation.policy.ts'
import {
  CHECKPOINT_PAGE_LIMIT,
  MAX_CHECKPOINT_PAGES,
  SNAPSHOT_DOMAIN,
  SYNTHETIC_ENVIRONMENT,
  SYNTHETIC_ROUTE_TYPE,
  failure,
  type Checkpoint,
  type ReconResult,
} from './reconciliation.types.ts'

// The owners' contracts, pinned by value and checked against their own literal types at compile time.
const PINNED_OUTBOX = 'A9-OUTBOX-INTENT-1' satisfies typeof OUTBOX_CONTRACT
const PINNED_TRANSPORT = 'A9-TRANSPORT-ATTEMPT-1' satisfies typeof TRANSPORT_CONTRACT
const PINNED_INBOUND = 'A9-INBOUND-EVIDENCE-1' satisfies typeof INBOUND_CONTRACT

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const isUuid = (value: unknown): value is string => typeof value === 'string' && CANONICAL_UUID.test(value)
const isSequence = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0

const integrity = (check: string) => failure('CLAIMS_RECONCILIATION_INTEGRITY', check)
const incomplete = (check: string) => failure('CLAIMS_RECONCILIATION_EVIDENCE_INCOMPLETE', check)

export type EvidencePageSource = (page: { limit: number; after?: string }) => Promise<InboundResult<Page<InboundEvidenceDto>>>

// Every page of one A9.7 reader, or the first fault. `limitReached` is true only when the bound itself was exceeded.
export type PagesRead = { ok: true; items: InboundEvidenceDto[] } | { ok: false; refusal: ReturnType<typeof failure>; limitReached: boolean }
export async function readEveryPage(readPage: EvidencePageSource): Promise<PagesRead> {
  const items: InboundEvidenceDto[] = []
  const cursors = new Set<string>()
  let after: string | undefined
  const stop = (refusal: ReturnType<typeof failure>, limitReached = false): PagesRead => ({ ok: false, refusal, limitReached })
  for (let page = 1; page <= MAX_CHECKPOINT_PAGES; page += 1) {
    const read = await readPage(after === undefined ? { limit: CHECKPOINT_PAGE_LIMIT } : { limit: CHECKPOINT_PAGE_LIMIT, after })
    if (!read.ok) return stop(read.code === 'NOT_FOUND' || read.code === 'CLAIMS_INBOUND_INTEGRITY' ? integrity('INBOUND_OWNER') : incomplete('PAGE_REFUSED'))
    const answer = read.value as Page<InboundEvidenceDto> | null | undefined
    if (!answer || !Array.isArray(answer.items) || answer.items.length > CHECKPOINT_PAGE_LIMIT) return stop(incomplete('PAGE_SHAPE'))
    const { nextCursor } = answer
    if (nextCursor !== null && (typeof nextCursor !== 'string' || nextCursor === '')) return stop(incomplete('PAGE_SHAPE'))
    // A later page exists only because the owner saw a further record, so it is never empty.
    if (page > 1 && answer.items.length === 0) return stop(incomplete('PAGE_EMPTY'))
    if (nextCursor !== null && answer.items.length !== CHECKPOINT_PAGE_LIMIT) return stop(incomplete('PAGE_SHORT'))
    items.push(...answer.items)
    if (nextCursor === null) return { ok: true, items }
    if (cursors.has(nextCursor)) return stop(incomplete('CURSOR_REPEATED'))
    cursors.add(nextCursor)
    after = nextCursor
  }
  return stop(incomplete('PAGE_LIMIT'), true)
}

export type BoundSignal = { envelopeId: string; envelopeSha256: string; correlation: 'BOUND'; signal: InboundSignal }

// v3 section 2.2 — every item is judged on the fields the A9.7 reader really returns. Its organization and facility are
// held by A9.7's own reader and tenant-scoped keys, and are not derived again here.
export function boundSignalsOf(attemptId: string, items: readonly InboundEvidenceDto[]): ReconResult<BoundSignal[]> {
  const seen = new Set<string>()
  const signals: BoundSignal[] = []
  for (const item of items) {
    if (item === null || typeof item !== 'object') return integrity('ITEM_SHAPE')
    if (item.contractVersion !== PINNED_INBOUND) return integrity('ITEM_CONTRACT')
    if (item.attemptId !== attemptId) return integrity('ITEM_ATTEMPT')
    if (item.correlation !== 'BOUND' || item.quarantineReason !== null) return integrity('ITEM_CORRELATION')
    if (!isUuid(item.envelopeId)) return integrity('ITEM_ENVELOPE')
    if (typeof item.envelopeSha256 !== 'string' || !SHA256_HEX.test(item.envelopeSha256)) return integrity('ITEM_DIGEST')
    if (!isSignal(item.signal)) return integrity('ITEM_SIGNAL')
    if (seen.has(item.envelopeId)) return integrity('ITEM_DUPLICATE')
    seen.add(item.envelopeId)
    signals.push({ envelopeId: item.envelopeId, envelopeSha256: item.envelopeSha256, correlation: 'BOUND', signal: item.signal })
  }
  return { ok: true, value: signals }
}

export type SnapshotSource = {
  organizationId: string
  facilityId: string
  attemptId: string
  outboxIntentId: string
  outboxLastEventId: string
  outboxLastSequence: number
  attemptLastEventId: string
  attemptLastSequence: number
  boundSignals: readonly BoundSignal[]
}

// §04 — A9-RECON-SNAPSHOT-1: SHA-256 over the UTF-8 JSON array, evidence in canonical lowercase envelope-UUID order
// (plain code-unit order; never arrival or locale order). A malformed input is refused, never hashed (T049).
export function snapshotSha256(source: SnapshotSource): ReconResult<string> {
  const ids = [source.organizationId, source.facilityId, source.attemptId, source.outboxIntentId, source.outboxLastEventId, source.attemptLastEventId]
  if (!ids.every(isUuid) || !isSequence(source.outboxLastSequence) || !isSequence(source.attemptLastSequence)) return integrity('SNAPSHOT_INPUT')
  if (!source.boundSignals.every((s) => isUuid(s.envelopeId) && SHA256_HEX.test(s.envelopeSha256) && s.correlation === 'BOUND' && isSignal(s.signal))) return integrity('SNAPSHOT_INPUT')
  const ordered = [...source.boundSignals].sort((a, b) => (a.envelopeId < b.envelopeId ? -1 : a.envelopeId > b.envelopeId ? 1 : 0))
  const material = [
    SNAPSHOT_DOMAIN,
    source.organizationId,
    source.facilityId,
    source.attemptId,
    source.outboxIntentId,
    source.outboxLastEventId,
    source.outboxLastSequence,
    source.attemptLastEventId,
    source.attemptLastSequence,
    ordered.map((s) => [s.envelopeId, s.envelopeSha256, s.correlation, s.signal]),
  ]
  return { ok: true, value: createHash('sha256').update(JSON.stringify(material), 'utf8').digest('hex') }
}

export type CaseScope = { organizationId: string; facilityId: string; attemptId: string; outboxIntentId: string; claimId: string; submissionId: string; routeType: string; environment: string }

export const scopeOfAttempt = (attempt: AttemptView): CaseScope => ({
  organizationId: attempt.organizationId,
  facilityId: attempt.facilityId,
  attemptId: attempt.attemptId,
  outboxIntentId: attempt.outboxIntentId,
  claimId: attempt.claimId,
  submissionId: attempt.submissionId,
  routeType: attempt.routeType,
  environment: attempt.environment,
})

// v3 section 2.1 — the identity chain: the case, the A9.6 attempt and the A9.5 intent name exactly the same facts. The
// answer is the first field that differs, or null.
export function identityMismatch(scope: CaseScope, attempt: AttemptView, intent: OutboxIntentView): string | null {
  if (attempt.contractVersion !== PINNED_TRANSPORT) return 'ATTEMPT_CONTRACT'
  if (intent.contractVersion !== PINNED_OUTBOX) return 'INTENT_CONTRACT'
  const own = scopeOfAttempt(attempt)
  for (const key of Object.keys(own) as (keyof CaseScope)[]) if (scope[key] !== own[key]) return `CASE_${key}`
  if (intent.intentId !== attempt.outboxIntentId) return 'INTENT_intentId'
  for (const key of ['organizationId', 'facilityId', 'claimId', 'submissionId', 'routeType', 'environment'] as const) if (intent[key] !== attempt[key]) return `INTENT_${key}`
  if (attempt.routeType !== SYNTHETIC_ROUTE_TYPE || attempt.environment !== SYNTHETIC_ENVIRONMENT) return 'ROUTE'
  return null
}

export async function assembleCheckpoint(scope: CaseScope, attempt: AttemptView, intent: OutboxIntentView, readPage: EvidencePageSource): Promise<ReconResult<Checkpoint>> {
  const mismatch = identityMismatch(scope, attempt, intent)
  if (mismatch !== null) return integrity(mismatch)
  const pages = await readEveryPage(readPage)
  if (!pages.ok) return pages.refusal
  const signals = boundSignalsOf(attempt.attemptId, pages.items)
  if (!signals.ok) return signals
  const digest = snapshotSha256({
    organizationId: attempt.organizationId,
    facilityId: attempt.facilityId,
    attemptId: attempt.attemptId,
    outboxIntentId: attempt.outboxIntentId,
    outboxLastEventId: intent.latestEventId,
    outboxLastSequence: intent.lastSequence,
    attemptLastEventId: attempt.lastEventId,
    attemptLastSequence: attempt.lastSequence,
    boundSignals: signals.value,
  })
  if (!digest.ok) return digest
  return {
    ok: true,
    value: { snapshotSha256: digest.value, ...classifyEvidence(signals.value.map((s) => s.signal)), sourceAttemptEventId: attempt.lastEventId, sourceAttemptSequence: attempt.lastSequence },
  }
}
