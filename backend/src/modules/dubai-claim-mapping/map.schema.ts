// A9.4 D10/D11 — the one pinned synthetic schema package, its validation, and the closed structural checker.
//
// SBN-SYNTHETIC-DUBAI-CLAIM-1 is authored by SBN for tests. It is NOT derived from any DHA, DHPO or eClaimLink artifact:
// every element name, the namespace and the structure below are SBN's own synthetic vocabulary (T109). It is evaluated
// FOR the AE-DU / DHA / CLAIM_SUBMISSION scope, never claimed to come FROM DHA, and it is never "approved" (T049). The
// external registry is empty: no authentic package has been acquired, versioned, licensed or approved (T042, T080).
//
// The package's canonical bytes (sorted keys, compact UTF-8 JSON, the MAP-TABLE-1 structure included) are pinned by
// SHA-256 below and in the register (T041). There is no runtime file, URL or mutable registry (T050). Pure: no
// database, clock, locale, network or environment.

import { createHash } from 'node:crypto'
import { MAPPING_TABLE_VERSION, type MappingMode, type MessageFamily, type SchemaPackageIdentity } from './map.types.ts'

// ---- MAP-TABLE-1 structure (§6) ----------------------------------------------------------------------------------

export const textGrammars = ['uuid', 'hex64', 'date', 'position', 'decimal4', 'money', 'text', 'payloadVersion'] as const
export type TextGrammar = (typeof textGrammars)[number]

export type ElementSpec = {
  name: string
  nullable: boolean
  content: { text: TextGrammar } | { children: readonly ChildSpec[] }
}
export type ChildSpec = { element: ElementSpec; occurs: 'one' | 'many' }

const leaf = (name: string, text: TextGrammar, nullable = false): ChildSpec => ({ element: { name, nullable, content: { text } }, occurs: 'one' })
const group = (name: string, children: readonly ChildSpec[], occurs: 'one' | 'many' = 'one', nullable = false): ChildSpec => ({
  element: { name, nullable, content: { children } },
  occurs,
})

export const SYNTHETIC_NAMESPACE = 'urn:sbn:synthetic:a9-dubai-map:claim:1' as const
export const ROOT_ELEMENT = 'SyntheticClaim' as const

export const MAP_TABLE_1: ElementSpec = {
  name: ROOT_ELEMENT,
  nullable: false,
  content: {
    children: [
      group('submission', [leaf('submissionId', 'uuid'), leaf('payloadSha256', 'hex64'), leaf('payloadSchemaVersion', 'payloadVersion')]),
      group('header', [
        leaf('claimId', 'uuid'),
        leaf('encounterId', 'uuid'),
        leaf('serviceDate', 'date'),
        leaf('facilityId', 'uuid'),
        leaf('facilityRegulatoryProfileId', 'uuid'),
        leaf('jurisdictionCode', 'text'),
      ]),
      group('provider', [leaf('externalRef', 'text')]),
      group('commercial', [
        leaf('providerContractId', 'uuid'),
        leaf('payerId', 'uuid'),
        leaf('tpaId', 'uuid', true),
        leaf('networkId', 'uuid', true),
        leaf('insuranceProductId', 'uuid', true),
        leaf('currencyCode', 'text'),
      ]),
      group('payer', [leaf('externalRef', 'text')]),
      group('lines', [
        group(
          'line',
          [
            leaf('sequence', 'position'),
            leaf('serviceId', 'uuid', true),
            leaf('procedureCodeId', 'uuid', true),
            leaf('quantity', 'decimal4'),
            leaf('unitCode', 'text', true),
            group('modifiers', [{ element: { name: 'modifier', nullable: false, content: { text: 'text' } }, occurs: 'many' }]),
            leaf('unitTariffAmount', 'decimal4'),
            leaf('extendedAmount', 'money'),
            group('diagnosisRefs', [{ element: { name: 'claimDiagnosisId', nullable: false, content: { text: 'uuid' } }, occurs: 'many' }]),
          ],
          'many',
        ),
      ]),
      group('diagnoses', [group('diagnosis', [leaf('sequence', 'position'), leaf('roleCode', 'text'), leaf('diagnosisCodeId', 'uuid')], 'many')]),
      group(
        'coding',
        [
          leaf('manifestSha256', 'hex64'),
          group(
            'receipt',
            [leaf('receiptId', 'uuid'), leaf('codeSystem', 'text'), leaf('referenceDatasetVersionId', 'uuid'), leaf('membershipId', 'uuid'), leaf('sourceRowSha256', 'hex64')],
            'many',
          ),
        ],
        'one',
        true,
      ),
      group('financial', [leaf('totalExtendedAmount', 'money'), leaf('currencyCode', 'text')]),
    ],
  },
}

// ---- the pinned package (D10) -------------------------------------------------------------------------------------

export type PinnedSchema = {
  approvalStatus: string
  authority: string
  effectiveWindow: string
  jurisdiction: string
  mappingTable: string
  messageFamily: string
  namespace: string
  packageId: string
  rightsDecision: string
  source: string
  structure: ElementSpec
  technicalStandard: string
  version: string
}

export const SYNTHETIC_PACKAGE: PinnedSchema = {
  approvalStatus: 'SYNTHETIC_FIXTURE_ONLY',
  authority: 'DHA',
  effectiveWindow: 'SYNTHETIC_ANY_SERVICE_DATE',
  jurisdiction: 'AE-DU',
  mappingTable: MAPPING_TABLE_VERSION,
  messageFamily: 'CLAIM_SUBMISSION',
  namespace: SYNTHETIC_NAMESPACE,
  packageId: 'SBN-SYNTHETIC-DUBAI-CLAIM-1',
  rightsDecision: 'SYNTHETIC_NO_EXTERNAL_RIGHTS',
  source: 'SBN_SYNTHETIC_FIXTURE',
  structure: MAP_TABLE_1,
  technicalStandard: 'SBN-SYNTHETIC-XML-1',
  version: '1',
}

// The SHA-256 of the package's canonical bytes, pinned here and in the register (T041).
export const SYNTHETIC_PACKAGE_SHA256 = 'c974dd082939e9a7b3b8de900a17289e10e1ed117f15ea5fdff6aa3561acbb5b'

// Sorted-key, compact UTF-8 JSON. Arrays keep their order (the structure's order is significant).
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
      .join(',')}}`
  return JSON.stringify(value)
}

export function packageBytes(pkg: PinnedSchema): Buffer {
  return Buffer.from(canonicalJson(pkg), 'utf8')
}

export const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

// The package fields a validation checks, each against its pinned value, in this order (T043–T048).
export const packageChecks = ['DIGEST', 'JURISDICTION', 'AUTHORITY', 'MESSAGE_FAMILY', 'EFFECTIVE_WINDOW', 'TECHNICAL_STANDARD', 'RIGHTS', 'APPROVAL_STATUS', 'IDENTITY'] as const
export type PackageCheck = (typeof packageChecks)[number]
export type PackageValidation = { ok: true; identity: SchemaPackageIdentity } | { ok: false; check: PackageCheck }

// D10 — refuses a package whose digest, jurisdiction, family, window, standard or rights are not the exact pinned
// values. Tampered test-memory copies prove T043–T048.
export function validatePackage(pkg: PinnedSchema): PackageValidation {
  const pinned = SYNTHETIC_PACKAGE
  if (sha256Hex(packageBytes(pkg)) !== SYNTHETIC_PACKAGE_SHA256) return { ok: false, check: 'DIGEST' }
  if (pkg.jurisdiction !== pinned.jurisdiction) return { ok: false, check: 'JURISDICTION' }
  if (pkg.authority !== pinned.authority) return { ok: false, check: 'AUTHORITY' }
  if (pkg.messageFamily !== pinned.messageFamily) return { ok: false, check: 'MESSAGE_FAMILY' }
  if (pkg.effectiveWindow !== pinned.effectiveWindow) return { ok: false, check: 'EFFECTIVE_WINDOW' }
  if (pkg.technicalStandard !== pinned.technicalStandard) return { ok: false, check: 'TECHNICAL_STANDARD' }
  if (pkg.rightsDecision !== pinned.rightsDecision) return { ok: false, check: 'RIGHTS' }
  if (pkg.approvalStatus !== pinned.approvalStatus) return { ok: false, check: 'APPROVAL_STATUS' }
  if (pkg.packageId !== pinned.packageId || pkg.version !== pinned.version || pkg.source !== pinned.source || pkg.namespace !== pinned.namespace || pkg.mappingTable !== pinned.mappingTable)
    return { ok: false, check: 'IDENTITY' }
  return { ok: true, identity: { packageId: pkg.packageId, version: pkg.version, source: pkg.source, sha256: SYNTHETIC_PACKAGE_SHA256, approvalStatus: pkg.approvalStatus } }
}

// The in-code registries. The server selects the package from (mode, messageFamily); the caller never names one.
// EXTERNAL_SCHEMA has no package: no authentic bundle exists (PROVISIONAL SCHEMA GATE).
const SYNTHETIC_REGISTRY: readonly PinnedSchema[] = [SYNTHETIC_PACKAGE]
const EXTERNAL_REGISTRY: readonly PinnedSchema[] = []

export function selectPackage(mode: MappingMode, messageFamily: MessageFamily): PinnedSchema | null {
  const registry = mode === 'SYNTHETIC_FIXTURE' ? SYNTHETIC_REGISTRY : EXTERNAL_REGISTRY
  const matches = registry.filter((pkg) => pkg.messageFamily === messageFamily)
  return matches.length === 1 ? matches[0] : null
}

export const externalRegistrySize = () => EXTERNAL_REGISTRY.length

// ---- XML 1.0 characters and escaping (R3) -------------------------------------------------------------------------

// The XML 1.0 Char production: #x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD] | [#x10000-#x10FFFF]. A lone surrogate
// is not well-formed Unicode and is refused first.
export function isXmlText(value: string): boolean {
  if (!value.isWellFormed()) return false
  for (const char of value) {
    const cp = char.codePointAt(0) as number
    const allowed = cp === 0x9 || cp === 0xa || cp === 0xd || (cp >= 0x20 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0x10ffff)
    if (!allowed) return false
  }
  return true
}

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;', '\r': '&#xD;' }
const UNESCAPES: Readonly<Record<string, string>> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&#xD;': '\r' }

// One pass over the raw source string; never applied to already-escaped text.
export function escapeXmlText(value: string): string {
  return value.replace(/[&<>"'\r]/g, (char) => ESCAPES[char])
}

// ---- the closed structural checker (D11, T074–T079) ---------------------------------------------------------------

export const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>' as const

export const checkIssues = ['INVALID_UTF8', 'ILLEGAL_CHAR', 'MALFORMED', 'MISSING', 'UNEXPECTED', 'DUPLICATE', 'ORDER', 'NAMESPACE', 'GRAMMAR'] as const
export type CheckIssue = (typeof checkIssues)[number]

// A passing check returns every leaf in document order: its unescaped text, or null for the null form.
export type CheckResult = { ok: true; leaves: (string | null)[] } | { ok: false; issue: CheckIssue; path: string }

type Parsed = { name: string; attributes: Record<string, string>; selfClosing: boolean; text: string | null; children: Parsed[] }

class Refusal extends Error {
  readonly issue: CheckIssue
  readonly path: string
  constructor(issue: CheckIssue, path: string) {
    super(issue)
    this.issue = issue
    this.path = path
  }
}

const NAME = /^[A-Za-z][A-Za-z0-9]*/
const ATTRIBUTE = /^ ([A-Za-z][A-Za-z0-9]*)="([^"<&]*)"/

function parseDocument(text: string): Parsed {
  if (!text.startsWith(XML_DECLARATION)) throw new Refusal('MALFORMED', '/')
  let at = XML_DECLARATION.length
  const parseElement = (path: string): Parsed => {
    if (text[at] !== '<') throw new Refusal('MALFORMED', path)
    at += 1
    const name = NAME.exec(text.slice(at))?.[0]
    if (!name) throw new Refusal('MALFORMED', path)
    at += name.length
    const here = `${path}/${name}`
    const attributes: Record<string, string> = {}
    for (;;) {
      const match = ATTRIBUTE.exec(text.slice(at, at + 512))
      if (!match) break
      if (Object.prototype.hasOwnProperty.call(attributes, match[1])) throw new Refusal('MALFORMED', here)
      attributes[match[1]] = match[2]
      at += match[0].length
    }
    if (text.startsWith('/>', at)) {
      at += 2
      return { name, attributes, selfClosing: true, text: null, children: [] }
    }
    if (text[at] !== '>') throw new Refusal('MALFORMED', here)
    at += 1
    const children: Parsed[] = []
    let content: string | null = null
    if (text[at] === '<' && text[at + 1] !== '/') {
      while (text[at] === '<' && text[at + 1] !== '/') children.push(parseElement(here))
    } else {
      const end = text.indexOf('<', at)
      if (end < 0) throw new Refusal('MALFORMED', here)
      content = unescapeText(text.slice(at, end), here)
      at = end
    }
    const close = `</${name}>`
    if (!text.startsWith(close, at)) throw new Refusal('MALFORMED', here)
    at += close.length
    return { name, attributes, selfClosing: false, text: content, children }
  }
  const root = parseElement('')
  if (at !== text.length) throw new Refusal('MALFORMED', '/')
  return root
}

// Only the escapes the serializer writes are accepted; a raw '>', quote, apostrophe or CR never appears in its text.
function unescapeText(raw: string, path: string): string {
  if (/[>"'\r]/.test(raw)) throw new Refusal('MALFORMED', path)
  const text = raw.replace(/&[^;]*;?/g, (entity) => {
    const replacement = UNESCAPES[entity]
    if (replacement === undefined) throw new Refusal('MALFORMED', path)
    return replacement
  })
  if (!isXmlText(text)) throw new Refusal('ILLEGAL_CHAR', path)
  return text
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const HEX64 = /^[0-9a-f]{64}$/
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const POSITION = /^[1-9]\d{0,14}$/
const DECIMAL4 = /^(0|[1-9]\d*)\.\d{4}$/
const MONEY_ANY = /^(0|[1-9]\d*)(?:\.(\d{1,4}))?$/
const moneyAt = (scale: number) => (scale === 0 ? /^(0|[1-9]\d*)$/ : new RegExp(`^(0|[1-9]\\d*)\\.\\d{${scale}}$`))

// Calendar arithmetic only: no Date is constructed.
const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
function isCalendarDate(value: string): boolean {
  const parts = DATE.exec(value)
  if (!parts) return false
  const [y, m, d] = [Number(parts[1]), Number(parts[2]), Number(parts[3])]
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
  return y >= 1 && m >= 1 && m <= 12 && d >= 1 && d <= (m === 2 && leap ? 29 : DAYS[m - 1])
}

function matchesGrammar(grammar: TextGrammar, value: string, moneyScale: number): boolean {
  switch (grammar) {
    case 'uuid':
      return UUID.test(value)
    case 'hex64':
      return HEX64.test(value)
    case 'date':
      return isCalendarDate(value)
    case 'position':
      return POSITION.test(value)
    case 'decimal4':
      return DECIMAL4.test(value)
    case 'money':
      return moneyAt(moneyScale).test(value)
    case 'text':
      return value.length > 0
    case 'payloadVersion':
      return value === 'A6-PAYLOAD-1' || value === 'A6-PAYLOAD-2'
  }
}

// `here` is the element's own safe path, e.g. /SyntheticClaim/lines/line[2]/quantity (names and positions, never values).
function checkElement(spec: ElementSpec, node: Parsed, here: string, moneyScale: number, leaves: (string | null)[], isRoot: boolean): void {
  const allowedAttributes = isRoot ? ['xmlns'] : spec.nullable ? ['null'] : []
  for (const key of Object.keys(node.attributes)) if (!allowedAttributes.includes(key)) throw new Refusal('UNEXPECTED', here)
  if (isRoot && node.attributes.xmlns !== SYNTHETIC_NAMESPACE) throw new Refusal('NAMESPACE', here)
  if (Object.prototype.hasOwnProperty.call(node.attributes, 'null')) {
    if (node.attributes.null !== 'true' || !node.selfClosing) throw new Refusal('MALFORMED', here)
    // A null element (leaf or group) contributes exactly one null leaf, so serializer and checker agree on positions.
    leaves.push(null)
    return
  }
  if (node.selfClosing) throw new Refusal('MALFORMED', here)
  if ('text' in spec.content) {
    if (node.children.length > 0) throw new Refusal('UNEXPECTED', here)
    const value = node.text ?? ''
    if (!matchesGrammar(spec.content.text, value, moneyScale)) throw new Refusal('GRAMMAR', here)
    leaves.push(value)
    return
  }
  if (node.text !== null && node.text !== '') throw new Refusal('MALFORMED', here)
  checkChildren(spec.content.children, node.children, here, moneyScale, leaves)
}

function checkChildren(specs: readonly ChildSpec[], nodes: Parsed[], path: string, moneyScale: number, leaves: (string | null)[]): void {
  const names = specs.map((child) => child.element.name)
  const unexpected = nodes.find((node) => !names.includes(node.name))
  if (unexpected) throw new Refusal('UNEXPECTED', `${path}/${unexpected.name}`)
  for (const child of specs) {
    const count = nodes.filter((node) => node.name === child.element.name).length
    if (child.occurs === 'one' && count > 1) throw new Refusal('DUPLICATE', `${path}/${child.element.name}`)
    if (child.occurs === 'one' && count === 0) throw new Refusal('MISSING', `${path}/${child.element.name}`)
  }
  let last = -1
  for (const node of nodes) {
    const index = names.indexOf(node.name)
    if (index < last) throw new Refusal('ORDER', `${path}/${node.name}`)
    last = index
  }
  const seen = new Map<string, number>()
  for (const node of nodes) {
    const spec = specs[names.indexOf(node.name)]
    const ordinal = (seen.get(node.name) ?? 0) + 1
    seen.set(node.name, ordinal)
    checkElement(spec.element, node, spec.occurs === 'many' ? `${path}/${node.name}[${ordinal}]` : `${path}/${node.name}`, moneyScale, leaves, false)
  }
}

// The money scale of a mapped document: the decimals of its own financial total.
function moneyScaleOfDocument(root: Parsed): number {
  const financial = root.children.find((node) => node.name === 'financial')
  const total = financial?.children.find((node) => node.name === 'totalExtendedAmount')?.text ?? null
  const match = total === null ? null : MONEY_ANY.exec(total)
  if (!match) throw new Refusal('GRAMMAR', `/${ROOT_ELEMENT}/financial/totalExtendedAmount`)
  return (match[2] ?? '').length
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// validateMappedBytes — re-parses the exact bytes with the package's closed grammar.
export function validateMappedBytes(bytes: Uint8Array, pkg: PinnedSchema): CheckResult {
  try {
    let text: string
    try {
      text = strictUtf8.decode(bytes)
    } catch {
      throw new Refusal('INVALID_UTF8', '/')
    }
    const root = parseDocument(text)
    if (root.name !== pkg.structure.name) throw new Refusal('UNEXPECTED', `/${root.name}`)
    const leaves: (string | null)[] = []
    checkElement(pkg.structure, root, `/${root.name}`, moneyScaleOfDocument(root), leaves, true)
    return { ok: true, leaves }
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, issue: error.issue, path: error.path }
    throw error
  }
}
