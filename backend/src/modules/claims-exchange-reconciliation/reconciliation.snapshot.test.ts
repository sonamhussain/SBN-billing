import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { inboundSignals, type InboundEvidenceDto, type InboundSignal } from '../claims-exchange-inbound/inbound.types.ts'
import type { OutboxIntentView } from '../claims-exchange-outbox/outbox.types.ts'
import { attemptStates, type AttemptView } from '../claims-exchange-transport/transport.types.ts'
import { classifyEvidence, isDatabaseUnavailable, isSignal, openReasonOf } from './reconciliation.policy.ts'
import { assembleCheckpoint, readEveryPage, scopeOfAttempt, snapshotSha256, type EvidencePageSource, type SnapshotSource } from './reconciliation.snapshot.ts'

const uuid = (n: number, prefix = '00000000') => `${prefix}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const hex = (n: number) => n.toString(16).padStart(64, '0')
const ATTEMPT = uuid(1, 'aaaaaaaa')

const attempt = {
  contractVersion: 'A9-TRANSPORT-ATTEMPT-1',
  attemptId: ATTEMPT,
  outboxIntentId: uuid(2),
  organizationId: uuid(3),
  facilityId: uuid(4),
  claimId: uuid(5),
  submissionId: uuid(6),
  routeType: 'CONTROLLED_SYNTHETIC',
  environment: 'SYNTHETIC',
  state: 'INVOCATION_UNKNOWN',
  lastEventId: uuid(7),
  lastSequence: 2,
} as unknown as AttemptView
const intent = {
  contractVersion: 'A9-OUTBOX-INTENT-1',
  intentId: uuid(2),
  organizationId: uuid(3),
  facilityId: uuid(4),
  claimId: uuid(5),
  submissionId: uuid(6),
  routeType: 'CONTROLLED_SYNTHETIC',
  environment: 'SYNTHETIC',
  latestEventId: uuid(8),
  lastSequence: 3,
} as unknown as OutboxIntentView

const item = (n: number, signal: InboundSignal = 'RECEIPT_OBSERVED', patch: Record<string, unknown> = {}) =>
  ({ contractVersion: 'A9-INBOUND-EVIDENCE-1', envelopeId: uuid(n, 'eeeeeeee'), attemptId: ATTEMPT, correlation: 'BOUND', quarantineReason: null, signal, envelopeSha256: hex(n), ...patch }) as unknown as InboundEvidenceDto
const many = (count: number) => Array.from({ length: count }, (_, i) => item(i + 1))

// A page source in the A9.7 shape over a fixed list.
function pagesOf(items: InboundEvidenceDto[]): EvidencePageSource & { calls: number } {
  const source = Object.assign(
    async (page: { limit: number; after?: string }) => {
      source.calls += 1
      const start = page.after === undefined ? 0 : Number(page.after.slice(1))
      const end = start + page.limit
      return { ok: true as const, value: { items: items.slice(start, end), nextCursor: end < items.length ? `c${end}` : null } }
    },
    { calls: 0 },
  )
  return source as EvidencePageSource & { calls: number }
}
const assemble = (source: EvidencePageSource, scope = scopeOfAttempt(attempt)) => assembleCheckpoint(scope, attempt, intent, source)
const checkOf = async (source: EvidencePageSource) => {
  const result = await assemble(source)
  return result.ok ? 'OK' : `${result.code} ${result.check}`
}
const INCOMPLETE = 'CLAIMS_RECONCILIATION_EVIDENCE_INCOMPLETE'
const INTEGRITY = 'CLAIMS_RECONCILIATION_INTEGRITY'

describe('A9.8 classification and admission (C1, D02)', () => {
  test('the five classes are judged on known signals and unmapped evidence is never NO_BOUND_SIGNAL', () => {
    const of = (...signals: InboundSignal[]) => classifyEvidence(signals).evidenceCategory
    assert.equal(of(), 'NO_BOUND_SIGNAL')
    assert.equal(of('UNMAPPED_SIGNAL'), 'UNMAPPED_BOUND_ONLY')
    assert.equal(of('UNMAPPED_SIGNAL', 'UNMAPPED_SIGNAL'), 'UNMAPPED_BOUND_ONLY')
    assert.equal(of('RECEIPT_OBSERVED', 'UNMAPPED_SIGNAL'), 'ONE_BOUND_SIGNAL')
    assert.equal(of('RECEIPT_OBSERVED', 'RECEIPT_OBSERVED'), 'MULTIPLE_BOUND_SIGNALS')
    assert.equal(of('RECEIPT_OBSERVED', 'UNMAPPED_SIGNAL', 'FORMAT_REJECTION_OBSERVED'), 'MIXED_BOUND_SIGNALS')
    assert.deepEqual(classifyEvidence(['RECEIPT_OBSERVED', 'UNMAPPED_SIGNAL']), { boundSignalCount: 2, knownSignalCount: 1, unmappedBoundCount: 1, evidenceCategory: 'ONE_BOUND_SIGNAL' })
  })
  test('every A9.7 signal is judged and nothing else is a signal', () => {
    for (const signal of inboundSignals) assert.ok(isSignal(signal))
    for (const other of ['PAID', 'toString', '', null, undefined, 1]) assert.equal(isSignal(other), false)
  })
  test('only the uncertain states open a case, and an observation only with mixed known signals', () => {
    for (const state of attemptStates) {
      for (const category of ['NO_BOUND_SIGNAL', 'UNMAPPED_BOUND_ONLY', 'ONE_BOUND_SIGNAL', 'MULTIPLE_BOUND_SIGNALS', 'MIXED_BOUND_SIGNALS'] as const) {
        const expected = state === 'INVOCATION_UNKNOWN' || state === 'REFERRED_UNRESOLVED' ? state : state === 'SYNTHETIC_OBSERVED' && category === 'MIXED_BOUND_SIGNALS' ? 'MIXED_SYNTHETIC_SIGNALS' : null
        assert.equal(openReasonOf(state, category), expected, `${state} ${category}`)
      }
    }
  })
})

describe('A9.8 database unavailability (T100)', () => {
  const coded = (code: string, message = '') => Object.assign(new Error(message), { code })
  test('every shape of a lost or refused connection is recognized, on the error or its cause', () => {
    const shapes: unknown[] = [
      new Error('Client has encountered a connection error and is not queryable'),
      new Error('Connection terminated unexpectedly'),
      coded('ECONNREFUSED'),
      coded('P1001'),
      coded('P2028', 'Transaction API error'),
      new Error('driver', { cause: { kind: 'DatabaseNotReachable' } }),
      new Error('driver', { cause: { originalCode: '57P01' } }),
      new Error('outer', { cause: new Error('middle', { cause: coded('ECONNRESET') }) }),
    ]
    for (const shape of shapes) assert.equal(isDatabaseUnavailable(shape), true, String(shape))
  })
  test('a refusal, a constraint, a conflict or any other error is never called an outage', () => {
    const others: unknown[] = [
      null, undefined, 'ECONNREFUSED', new Error('boom'), coded('P2002'), coded('P2034'), coded('23505'), coded('55P03'),
      new Error('claims_exchange_reconciliation_transition: refused'),
      new Error('driver', { cause: { kind: 'TransactionWriteConflict', originalCode: '40001' } }),
    ]
    for (const other of others) assert.equal(isDatabaseUnavailable(other), false, String(other))
    const cyclic = new Error('cyclic')
    cyclic.cause = cyclic
    assert.equal(isDatabaseUnavailable(cyclic), false)
  })
})

describe('A9.8 source snapshot (§04)', () => {
  const source: SnapshotSource = {
    organizationId: uuid(3),
    facilityId: uuid(4),
    attemptId: ATTEMPT,
    outboxIntentId: uuid(2),
    outboxLastEventId: uuid(8),
    outboxLastSequence: 3,
    attemptLastEventId: uuid(7),
    attemptLastSequence: 2,
    boundSignals: [
      { envelopeId: uuid(2, 'ffffffff'), envelopeSha256: hex(2), correlation: 'BOUND', signal: 'UNMAPPED_SIGNAL' },
      { envelopeId: uuid(1, '0fffffff'), envelopeSha256: hex(1), correlation: 'BOUND', signal: 'RECEIPT_OBSERVED' },
    ],
  }
  const digest = (patch: Partial<SnapshotSource> = {}) => {
    const result = snapshotSha256({ ...source, ...patch })
    return result.ok ? result.value : result.code
  }
  test('the digest is the SHA-256 of the exact written-out material', () => {
    const material = `["A9-RECON-SNAPSHOT-1","${uuid(3)}","${uuid(4)}","${ATTEMPT}","${uuid(2)}","${uuid(8)}",3,"${uuid(7)}",2,[["${uuid(1, '0fffffff')}","${hex(1)}","BOUND","RECEIPT_OBSERVED"],["${uuid(2, 'ffffffff')}","${hex(2)}","BOUND","UNMAPPED_SIGNAL"]]]`
    assert.equal(digest(), createHash('sha256').update(material, 'utf8').digest('hex'))
  })
  test('arrival order is irrelevant and every source fact matters', () => {
    assert.equal(digest({ boundSignals: [...source.boundSignals].reverse() }), digest())
    const variants = [
      digest({ outboxLastSequence: 4 }),
      digest({ outboxLastEventId: uuid(9) }),
      digest({ attemptLastSequence: 3 }),
      digest({ attemptLastEventId: uuid(9) }),
      digest({ facilityId: uuid(9) }),
      digest({ boundSignals: source.boundSignals.slice(1) }),
      digest({ boundSignals: source.boundSignals.map((s) => ({ ...s, signal: 'PROCESSING_PENDING_OBSERVED' as const })) }),
    ]
    assert.equal(new Set([digest(), ...variants]).size, variants.length + 1)
  })
  test('a malformed input is refused, never hashed', () => {
    for (const patch of [
      { organizationId: uuid(3).toUpperCase().replace('0', 'A') },
      { attemptLastSequence: 0 },
      { outboxLastSequence: 1.5 },
      { attemptLastEventId: undefined as unknown as string },
      { boundSignals: [{ ...source.boundSignals[0], envelopeSha256: 'x' }] },
      { boundSignals: [{ ...source.boundSignals[0], signal: 'PAID' as InboundSignal }] },
    ])
      assert.equal(digest(patch), INTEGRITY)
  })
})

describe('A9.8 complete checkpoint (C2, Decision Record v3)', () => {
  test('0, 1, 100, 101 and 250 records are read completely', async () => {
    for (const [count, calls] of [[0, 1], [1, 1], [100, 1], [101, 2], [250, 3]]) {
      const source = pagesOf(many(count))
      const result = await assemble(source)
      assert.ok(result.ok)
      assert.deepEqual([result.value.boundSignalCount, source.calls], [count, calls])
      assert.deepEqual([result.value.sourceAttemptEventId, result.value.sourceAttemptSequence], [uuid(7), 2])
    }
  })
  test('exactly 10,000 records are complete and 10,001 are refused, never truncated', async () => {
    const full = await assemble(pagesOf(many(10_000)))
    assert.ok(full.ok && full.value.boundSignalCount === 10_000)
    assert.equal(await checkOf(pagesOf(many(10_001))), `${INCOMPLETE} PAGE_LIMIT`)
    const over = await readEveryPage(pagesOf(many(10_001)))
    assert.ok(!over.ok && over.limitReached)
  })
  test('a page that breaks the sequence is refused', async () => {
    const page = (items: InboundEvidenceDto[], nextCursor: unknown) => ({ ok: true as const, value: { items, nextCursor: nextCursor as string | null } })
    const scripted = (...answers: unknown[]): EvidencePageSource => {
      let i = 0
      return async () => answers[Math.min(i++, answers.length - 1)] as Awaited<ReturnType<EvidencePageSource>>
    }
    assert.equal(await checkOf(scripted(page(many(99), 'c1'), page(many(1), null))), `${INCOMPLETE} PAGE_SHORT`)
    assert.equal(await checkOf(scripted(page(many(100), 'c1'), page([], null))), `${INCOMPLETE} PAGE_EMPTY`)
    assert.equal(await checkOf(scripted(page(many(100), 'c1'))), `${INCOMPLETE} CURSOR_REPEATED`)
    assert.equal(await checkOf(scripted(page(many(101), null))), `${INCOMPLETE} PAGE_SHAPE`)
    assert.equal(await checkOf(scripted(page(many(1), undefined))), `${INCOMPLETE} PAGE_SHAPE`)
    assert.equal(await checkOf(scripted({ ok: false, code: 'VALIDATION_ERROR', message: '', check: null })), `${INCOMPLETE} PAGE_REFUSED`)
    assert.equal(await checkOf(scripted({ ok: false, code: 'CLAIMS_INBOUND_INTEGRITY', message: '', check: null })), `${INTEGRITY} INBOUND_OWNER`)
  })
  test('an item that is not this attempt’s BOUND evidence is refused', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ attemptId: uuid(9) }, 'ITEM_ATTEMPT'],
      [{ attemptId: null }, 'ITEM_ATTEMPT'],
      [{ correlation: 'QUARANTINED' }, 'ITEM_CORRELATION'],
      [{ quarantineReason: 'SCOPE_MISMATCH' }, 'ITEM_CORRELATION'],
      [{ contractVersion: 'A9-INBOUND-EVIDENCE-2' }, 'ITEM_CONTRACT'],
      [{ envelopeId: uuid(1, 'EEEEEEEE') }, 'ITEM_ENVELOPE'],
      [{ envelopeSha256: 'abc' }, 'ITEM_DIGEST'],
      [{ signal: 'PAID' }, 'ITEM_SIGNAL'],
    ]
    for (const [patch, check] of cases) assert.equal(await checkOf(pagesOf([item(1), item(2, 'RECEIPT_OBSERVED', patch)])), `${INTEGRITY} ${check}`)
    assert.equal(await checkOf(pagesOf([item(1), item(1)])), `${INTEGRITY} ITEM_DUPLICATE`)
  })
  test('the case, the attempt and the intent must name the same facts', async () => {
    const own = scopeOfAttempt(attempt)
    for (const key of Object.keys(own) as (keyof typeof own)[]) {
      const result = await assemble(pagesOf([]), { ...own, [key]: 'other' })
      assert.ok(!result.ok && result.code === INTEGRITY && result.check === `CASE_${key}`)
    }
    for (const key of ['organizationId', 'facilityId', 'claimId', 'submissionId', 'routeType', 'environment', 'intentId']) {
      const result = await assembleCheckpoint(own, attempt, { ...intent, [key]: 'other' } as unknown as OutboxIntentView, pagesOf([]))
      assert.ok(!result.ok && result.check === `INTENT_${key}`, key)
    }
  })
})
