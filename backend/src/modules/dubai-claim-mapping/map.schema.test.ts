import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  SYNTHETIC_PACKAGE,
  SYNTHETIC_PACKAGE_SHA256,
  escapeXmlText,
  externalRegistrySize,
  isXmlText,
  packageBytes,
  selectPackage,
  sha256Hex,
  validateMappedBytes,
  validatePackage,
  type PinnedSchema,
} from './map.schema.ts'
import { frozenDigestFailures, packageFailures } from './map.policy.ts'

// A9.4 D10, D11, R3 — the pinned synthetic package, the in-code registries, XML 1.0 characters and escaping, and the
// closed structural checker over the S1 golden bytes and planted defects (T041–T050, T074–T079). Synthetic only.

const FIXTURES = new URL('../../../../fixtures/a9/dubai/synthetic-only/', import.meta.url)
const golden = readFileSync(new URL('s1-golden-output.xml', FIXTURES))
const goldenText = golden.toString('utf8')

const issueOf = (text: string) => {
  const r = validateMappedBytes(Buffer.from(text, 'utf8'), SYNTHETIC_PACKAGE)
  return r.ok ? 'OK' : `${r.issue} ${r.path}`
}
const swap = (from: string, to: string) => {
  assert.equal(goldenText.split(from).length, 2, `exactly one occurrence of ${from}`)
  return goldenText.replace(from, to)
}

test('the pinned package bytes equal the fixture and hash to the pinned digest (T041, T042)', () => {
  const fixture = readFileSync(new URL('SBN-SYNTHETIC-DUBAI-CLAIM-1.package.json', FIXTURES))
  assert.ok(packageBytes(SYNTHETIC_PACKAGE).equals(fixture))
  assert.equal(sha256Hex(fixture), SYNTHETIC_PACKAGE_SHA256)
  const valid = validatePackage(SYNTHETIC_PACKAGE)
  assert.deepEqual(valid, {
    ok: true,
    identity: { packageId: 'SBN-SYNTHETIC-DUBAI-CLAIM-1', version: '1', source: 'SBN_SYNTHETIC_FIXTURE', sha256: SYNTHETIC_PACKAGE_SHA256, approvalStatus: 'SYNTHETIC_FIXTURE_ONLY' },
  })
})

test('a tampered in-memory copy of the package is refused at its first changed check (T043–T048)', () => {
  const tamper = (over: Partial<PinnedSchema>) => validatePackage({ ...SYNTHETIC_PACKAGE, ...over })
  // Any change at all moves the digest, which is checked first.
  assert.deepEqual(tamper({ jurisdiction: 'AE-AZ' }), { ok: false, check: 'DIGEST' })
  assert.deepEqual(tamper({ authority: 'DOH' }), { ok: false, check: 'DIGEST' })
  assert.deepEqual(tamper({ effectiveWindow: '2020-01-01/2020-12-31' }), { ok: false, check: 'DIGEST' })
  assert.deepEqual(tamper({ rightsDecision: 'APPROVED' }), { ok: false, check: 'DIGEST' })
  const structure = structuredClone(SYNTHETIC_PACKAGE.structure)
  if (!('children' in structure.content)) throw new Error('root has children')
  structure.content = { children: [...structure.content.children].reverse() }
  assert.deepEqual(tamper({ structure }), { ok: false, check: 'DIGEST' })
})

test('the server selects the package; EXTERNAL_SCHEMA has none (T049, T050)', () => {
  assert.equal(selectPackage('SYNTHETIC_FIXTURE', 'CLAIM_SUBMISSION'), SYNTHETIC_PACKAGE)
  assert.equal(selectPackage('EXTERNAL_SCHEMA', 'CLAIM_SUBMISSION'), null)
  assert.equal(externalRegistrySize(), 0)
})

test('XML 1.0 characters: controls, non-characters and lone surrogates are illegal (R3)', () => {
  for (const ok of ['', 'a\tb\nc\rd', 'µ €', '😀', '', '�']) assert.equal(isXmlText(ok), true, JSON.stringify(ok))
  for (const bad of ['\u0000', '\u0001', '\u001F', '￾', '￿', '\uD800', 'x\uDC00']) assert.equal(isXmlText(bad), false, JSON.stringify(bad))
})

test('escaping is one pass over the raw value (R3)', () => {
  assert.equal(escapeXmlText(`&<>"'\r\n`), '&amp;&lt;&gt;&quot;&apos;&#xD;\n')
  assert.equal(escapeXmlText('&amp;'), '&amp;amp;')
})

test('the checker accepts the golden bytes and returns every leaf (T074)', () => {
  const r = validateMappedBytes(golden, SYNTHETIC_PACKAGE)
  assert.ok(r.ok)
  assert.ok(r.leaves.includes('mL & <µ>'))
  assert.ok(r.leaves.includes("SYN-PAYER-'0001'"))
  assert.ok(r.leaves.includes(null))
})

test('the checker refuses each planted structural defect with its path (T075–T079)', () => {
  assert.equal(issueOf(swap('<encounterId>', '<encounterIdX>').replace('</encounterId>', '</encounterIdX>')), 'UNEXPECTED /SyntheticClaim/header/encounterIdX')
  assert.match(issueOf(swap('<serviceDate>2026-06-15</serviceDate>', '')), /^(MISSING|ORDER|UNEXPECTED) \/SyntheticClaim\/header/)
  assert.match(issueOf(swap('<jurisdictionCode>AE-DU</jurisdictionCode>', '<jurisdictionCode>AE-DU</jurisdictionCode><jurisdictionCode>AE-DU</jurisdictionCode>')), /^(DUPLICATE|UNEXPECTED) \/SyntheticClaim\/header/)
  assert.equal(issueOf(swap('xmlns="urn:sbn:synthetic:a9-dubai-map:claim:1"', 'xmlns="urn:other"')), 'NAMESPACE /SyntheticClaim')
  assert.equal(issueOf(swap('<serviceDate>2026-06-15</serviceDate>', '<serviceDate>2026-6-15</serviceDate>')), 'GRAMMAR /SyntheticClaim/header/serviceDate')
  assert.equal(issueOf(swap('<quantity>2.5000</quantity>', '<quantity>2.5</quantity>')), 'GRAMMAR /SyntheticClaim/lines/line[1]/quantity')
  assert.equal(issueOf(swap('<extendedAmount>0.00</extendedAmount>', '<extendedAmount>0.000</extendedAmount>')), 'GRAMMAR /SyntheticClaim/lines/line[2]/extendedAmount')
  assert.match(issueOf(goldenText.replace('</SyntheticClaim>', '')), /^MALFORMED /)
  assert.match(issueOf(swap('<currencyCode>AED</currencyCode></financial>', '<currencyCode>A\u0001D</currencyCode></financial>')), /^ILLEGAL_CHAR /)
  const bad = Buffer.concat([golden.subarray(0, 100), Buffer.from([0xff]), golden.subarray(100)])
  assert.equal((validateMappedBytes(bad, SYNTHETIC_PACKAGE) as { issue: string }).issue, 'INVALID_UTF8')
})

test('S4/T023: one flipped byte of a test-memory frozen copy is PAYLOAD_DIGEST_MISMATCH; packages refuse as SCHEMA_INVALID (T043–T048)', () => {
  const bytes = Buffer.from(golden)
  const stored = sha256Hex(bytes)
  assert.deepEqual(frozenDigestFailures(bytes, stored), [])
  bytes[10] ^= 0x01
  assert.deepEqual(frozenDigestFailures(bytes, stored), [{ code: 'PAYLOAD_DIGEST_MISMATCH', path: null }])
  assert.deepEqual(packageFailures(SYNTHETIC_PACKAGE), [])
  assert.deepEqual(packageFailures({ ...SYNTHETIC_PACKAGE, effectiveWindow: '2020-01-01' }), [{ code: 'SCHEMA_INVALID', path: null }])
})
