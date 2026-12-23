import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PINNED_MANIFEST_SHA256, findTemplate, fixtureBytes, fixtureRegistry, manifestSha256Of, openRegistry, sha256Of, stagedSourceOf } from './remittance.fixture.ts'
import { parseFixture } from './remittance.parser.ts'

const SUBMISSION = '22222222-2222-4222-8222-222222222222'
const ATTEMPT = '33333333-3333-4333-8333-333333333333'

// The ten digests of Decision Record v2, section 4.4, written out here so that a change of template and pin together shows.
const RECORDED: Record<string, string> = {
  'S01-LINKED': '4bce3fcf4cf35606069b94248d432218a50af1434b6eef8b1646c56dc7e19aae',
  'S04-ALTERED-AMOUNT': 'c787dcf49105d7bac86cb9cddb5af94ff154771fd7ad6694ccdd5449b7688cea',
  'S07-DUPLICATE-LINE': '79d60242b79d84190cdc464656426c861a0bacc9f6014ec516c383cf3219ce86',
  'S08-UNKNOWN-VERSION': '838ac3ade0e576817052b8e503f59defc6bfe4f4c9225ab881dace6e037f0b6c',
  'S09-ZERO': '0994db7708d60a5fa063035e5196f7f64bb3ba3a604ab660b3b8f70e9f69e2dd',
  'S09-USD': '6351f4900da0c1e0611051c7cadb578877d26c03d23ee8d5aff8700dd753a258',
  'T016-MAX-LINES': '8343d3b210e1c885cda33b8c22800b0f56babc79ba955ad6ef31b45021ef46e0',
  'T041-MARKER': 'c66d8caa6143353d9a45777ac6408fdb8be209358f7003032f5694a0e7f69f5d',
  'T046-MAX-AMOUNT': '56166c433a11082bdcd5a6feda8ddbbf6f5f0f48fe76945d52c4a9c9c3edf0ff',
  'T054-LINE-GAP': '1942d5a40d6970353d6ff1f5c1109b10ec57f935701f9ec05c8b5f2c27940d1d',
}

test('the registry holds exactly the ten recorded templates and is pinned as a whole', () => {
  assert.deepEqual(Object.fromEntries(fixtureRegistry.templates.map((t) => [t.id, sha256Of(t.text)])), RECORDED)
  assert.equal(manifestSha256Of(fixtureRegistry), PINNED_MANIFEST_SHA256)
  assert.equal(openRegistry('SBN-SYN-REMIT-01'), fixtureRegistry)
  assert.equal(openRegistry('SBN-SYN-REMIT-02'), null)
  assert.equal(findTemplate(fixtureRegistry, 's01-linked'), null)
})

test('a changed template, count, order or source opens nothing', () => {
  const [first, ...others] = fixtureRegistry.templates
  const text = first.text.replace('250.00', '250.01')
  for (const templates of [
    [{ ...first, text }, ...others],
    [{ ...first, text, sha256: sha256Of(text) }, ...others],
    [{ ...first, declaredLines: 2 }, ...others],
    [...others, first],
    others,
  ]) {
    assert.equal(openRegistry('SBN-SYN-REMIT-01', { ...fixtureRegistry, templates }), null)
    const repinned = { ...fixtureRegistry, templates, manifestSha256: manifestSha256Of({ sourceId: fixtureRegistry.sourceId, templates }) }
    assert.equal(openRegistry('SBN-SYN-REMIT-01', repinned), null)
  }
  assert.equal(openRegistry('SBN-SYN-REMIT-01', { ...fixtureRegistry, sourceId: 'SBN-SYN-REMIT-02' }), null)
})

test('every template gives bytes the production parser accepts, with the declared lines', () => {
  for (const template of fixtureRegistry.templates) {
    const parsed = parseFixture(fixtureBytes(template, { fixtureId: template.id, messageId: 'REMIT-1', attemptId: ATTEMPT }, SUBMISSION))
    assert.ok(parsed.ok, template.id)
    if (template.id === 'S08-UNKNOWN-VERSION') assert.deepEqual(parsed.value, { kind: 'UNSUPPORTED_VERSION' })
    else {
      assert.ok(parsed.value.kind === 'FIXTURE')
      assert.equal(parsed.value.fixture.lines.length, template.declaredLines)
      assert.deepEqual([parsed.value.fixture.messageId, parsed.value.fixture.submissionId, parsed.value.fixture.attemptId], ['REMIT-1', SUBMISSION, ATTEMPT])
    }
  }
})

test('the staged source is deterministic and depends on every identity', () => {
  const body = { fixtureId: 'S01-LINKED', messageId: 'REMIT-1', attemptId: ATTEMPT }
  const digest = (submission: string, request: object) => {
    const staged = stagedSourceOf(submission, request)
    assert.ok(staged.ok)
    return staged.value.sourceSha256
  }
  assert.equal(digest(SUBMISSION, body), digest(SUBMISSION, { ...body }))
  const all = [digest(SUBMISSION, body), digest(ATTEMPT, body), digest(SUBMISSION, { ...body, messageId: 'REMIT-2' }), digest(SUBMISSION, { ...body, attemptId: SUBMISSION }), digest(SUBMISSION, { ...body, fixtureId: 'S04-ALTERED-AMOUNT' })]
  assert.equal(new Set(all).size, all.length)
  const unregistered = stagedSourceOf(SUBMISSION, { ...body, fixtureId: 'S01' })
  assert.ok(!unregistered.ok && unregistered.code === 'VALIDATION_ERROR')
})
