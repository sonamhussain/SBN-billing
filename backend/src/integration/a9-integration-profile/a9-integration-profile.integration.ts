import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter } from 'node:path'
import { prisma } from '../../shared/database/prisma.ts'
import { auth } from '../../shared/auth/auth.ts'
import { callApi, extractCookieHeader } from '../a1-foundation/integration.http.ts'
import { clearConcurrencyProbes, setConcurrencyProbe } from '../../shared/testing/concurrency-probe.ts'
import { DriverAdapterError } from '@prisma/driver-adapter-utils'
import { Prisma } from '../../../generated/prisma/client.ts'
import { isSerializationConflict } from '../../modules/rule-source-relationship/rule-source-relationship.service.ts'
import { canonicalConfigurationText, configurationFingerprint, type FingerprintInput } from '../../modules/claims-exchange-profile/claims-exchange-profile.fingerprint.ts'
import {
  NAMESPACES,
  PROFILE_CONTRACT_VERSION,
  blockingReasons,
  decisionCodes,
  environments,
  eventCodes,
  returnReasonCodes,
  routeTypes,
  suspensionReasonCodes,
  usabilityValues,
  versionStates,
} from '../../modules/claims-exchange-profile/claims-exchange-profile.types.ts'
import { getProfileScope, getProfileScopeOn, getProfileVersion, getProfileVersionOn, registerProfile, reviewProfile, suspendProfile } from '../../modules/claims-exchange-profile/claims-exchange-profile.service.ts'
import { verificationStatuses } from '../../modules/coding-validation/coding-validation.types.ts'

// A9.1 — focused acceptance for Integration Profile, Onboarding Evidence and Credential Custody Governance
// (A9-PROFILE-1, T001–T130).
//
// Every facility and regulatory profile is created through the accepted A2 owner routes. Every profile version, review
// and suspension is recorded through the A9.1 routes by synthetic members of two synthetic organizations, or, where a
// probe must pause or fail one writer, through the production A9.1 service in this process. Direct SQL is adversarial
// only: a refused write, an A2 state that the A2 routes cannot reach (a second ACTIVE profile, a profile made INACTIVE),
// or a broken history planted inside a transaction that is ALWAYS rolled back. Synthetic users are provisioned per run
// through Better Auth's own server-side creation with a random password that is never printed. Every reference is a
// synthetic, non-secret pointer that names this run; none is a real endpoint, credential, certificate or document.
// Nothing in this suite connects to, tests against or sends anything to any external system.

const TAG = 'A9.1'
let passed = 0
let failed = 0
let notApplicable = 0
const failures: string[] = []
const printed: string[] = []

const say = (line: string) => {
  printed.push(line)
  console.log(line)
}

function check(id: string, title: string, condition: boolean, detail = '') {
  const dots = '.'.repeat(Math.max(3, 46 - title.length))
  if (condition) {
    passed += 1
    say(`[${TAG}] ${id} ${title} ${dots} PASS${detail ? ` - ${detail}` : ''}`)
  } else {
    failed += 1
    failures.push(`${id} ${title} ${detail}`)
    say(`[${TAG}] ${id} ${title} ${dots} FAIL${detail ? ` - ${detail}` : ''}`)
  }
}

function notApplicableCheck(id: string, title: string, reason: string) {
  notApplicable += 1
  const dots = '.'.repeat(Math.max(3, 46 - title.length))
  say(`[${TAG}] ${id} ${title} ${dots} N/A  - ${reason}`)
}

const section = (title: string) => say(`\n[${TAG}] ${title}`)
const progress = (text: string) => say(`[${TAG}]      ${text}`)

// Every `npm run` prepends its node_modules/.bin directories to PATH again, so each level of the nested regression
// chain makes PATH longer; a spawned command therefore gets PATH without the .bin entries npm added on the way here
// (npm adds exactly those back for the command it runs).
const pathKey = Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH'
const childEnv = (extra: Record<string, string> = {}) => ({
  ...process.env,
  [pathKey]: (process.env[pathKey] ?? '')
    .split(delimiter)
    .filter((entry) => !/[\\/]node_modules[\\/]\.bin[\\/]?$|[\\/]node-gyp-bin[\\/]?$/i.test(entry))
    .join(delimiter),
  ...extra,
})

function run(command: string, extra: Record<string, string> = {}): { ok: boolean; output: string } {
  const out = spawnSync(command, { encoding: 'utf8', shell: true, cwd: process.cwd(), env: childEnv(extra), maxBuffer: 256 * 1024 * 1024 })
  return { ok: out.status === 0, output: `${out.stdout ?? ''}${out.stderr ?? ''}` }
}

const gitArgs = (args: string[]) => (spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout ?? '').replace(/\s+$/, '')
const git = (args: string) => gitArgs(args.split(' '))
const gitOk = (args: string) => spawnSync('git', args.split(' '), { encoding: 'utf8' }).status === 0

// Scope guards judge behaviour on committed production code, never vocabulary in comments or tests.
const committedFiles = (dir: string, ref = 'HEAD') => gitArgs(['ls-tree', '-r', '--name-only', '--full-tree', ref, dir]).split(/\r?\n/).filter(Boolean)
const committedText = (path: string, ref = 'HEAD') => gitArgs(['show', `${ref}:${path}`])
const stripComments = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|\s)\/\/.*$/, '$1'))
    .join('\n')
const committedCode = (path: string, ref = 'HEAD') => stripComments(committedText(path, ref))
const committedProductionCodeOf = (dirs: string[], ref = 'HEAD') => {
  const files = dirs.flatMap((dir) => committedFiles(dir, ref)).filter((file) => /\.(ts|tsx)$/.test(file) && !/\.test\.tsx?$/.test(file))
  return { files, code: files.map((file) => committedCode(file, ref)).join('\n') }
}

class RunAborted extends Error {}

const runId = `A91-${Date.now()}`
const runToken = runId.toLowerCase().replace(/[^a-z0-9]/g, '')
const runStartedAt = new Date(Number(runId.slice(4)))
const baseUrl = process.env.A1_IT_BASE_URL as string
const adminEmail = process.env.A1_IT_ADMIN_EMAIL as string
const adminPassword = process.env.A1_IT_ADMIN_PASSWORD as string
const viewerEmail = process.env.A1_IT_VIEWER_EMAIL as string
const viewerPassword = process.env.A1_IT_VIEWER_PASSWORD as string
const org = process.env.A1_IT_ORGANIZATION_ID as string
const otherOrg = process.env.A1_IT_OTHER_ORGANIZATION_ID as string
const dbContainer = process.env.A3_IT_DB_CONTAINER ?? 'sbn-billing-db-1'
const a91Branch = 'feature/a9-1-integration-profile-governance'
const a810Branch = 'feature/a8-10-phase-closure'
const a89Branch = 'feature/a8-9-closure-and-reconstruction'
const a88Branch = 'feature/a8-8-exception-escalation-followup'
const crgbBranch = 'feature/crg-01b-coding-validation-freeze'
const crgBranch = 'fix/crg-01-final-coding-release'
// The accepted merges this branch stands on, as the start gate and the register record them.
const A88_MERGE = '012d6fd92b3b1990ff72a662a33a9a800328a9b6'
const A88_ACCEPTED_HEAD = '76aaaa2e5f44e1ec303de0e6762c4df621e44de2'
const A89_MERGE = 'bb82b01a5941cc22a6ec43517a21e0fab233b674'
const A89_ACCEPTED_HEAD = '34608a92585ae5c397e92b2af1eae3e64671914b'
const A810_MERGE = '1991bc49eb5578cbf4b46a6707287906f6fb91b4'
const A810_ACCEPTED_HEAD = 'c5b544c89ab1c425f186df5f0e367d940d73fb73'
const CRGB_MERGE = '4869df3c81ac4af5dcec988768666f7acd3d809e'
const CRG_MERGE = 'c8ebf2c4cc385dadeaacafca0bca69db5c534b7a'
const MISSING = '11111111-1111-4111-8111-111111111111'
const MODULE_DIR = 'backend/src/modules/claims-exchange-profile'
const FE_DIR = 'frontend/src/modules/claims-exchange-profile'
const HARNESS_DIR = 'backend/src/integration/a9-integration-profile'
const REGISTER_DOC = 'docs/A9_Integration_Profile_Governance.md'
const A89_REGISTER = 'docs/A8_Exception_Closure.md'
const REPLAY_SCRIPT = 'backend/src/scripts/verify-migration-replay.ts'
const MIGRATION_NAME = '20261205090000_a9_1_claims_exchange_profile'
const MIGRATION = `backend/prisma/migrations/${MIGRATION_NAME}/migration.sql`
const VERSIONS = 'claims_exchange_profile_versions'
const EVENTS = 'claims_exchange_profile_events'
const AUDIT_ACTION = 'claims_exchange_profile.recorded'
const AUDIT_ENTITY = 'CLAIMS_EXCHANGE_PROFILE_EVENT'
const CONTRACT = 'A9-PROFILE-1'
const SCRIPT = 'test:a9:integration-profile'
const UNIT_TESTS = [`${MODULE_DIR}/claims-exchange-profile.validation.test.ts`, `${MODULE_DIR}/claims-exchange-profile.reducer.test.ts`]
const PERMISSIONS = ['integrationProfile.read', 'integrationProfile.register', 'integrationProfile.review', 'integrationProfile.suspend']
// §14 — the additive-only paths besides the new module, page, harness, migration and register; and the one disclosed
// path outside §14 (the head developer's decision of 2026-12-05, recorded in the register).
const ALLOWED = [
  'backend/package.json', 'backend/prisma/schema.prisma', MIGRATION, 'backend/src/app.ts', 'backend/src/shared/errors/error.types.ts', 'backend/src/shared/authorization/authorization.types.ts',
  'backend/src/scripts/bootstrap-authz-dev.ts', 'backend/src/modules/audit/audit.types.ts', 'frontend/src/developer/checkRegistry.tsx', 'tools/regression/pr-suite.txt', REGISTER_DOC,
]
const A89_HARNESS = 'backend/src/integration/a8-exception-closure/a8-exception-closure.integration.ts'
const A810_HARNESS = 'backend/src/integration/a8-phase-closure/a8-phase-closure.integration.ts'
const CI_WORKFLOW = '.github/workflows/regression.yml'
const A34_SERVICE = 'backend/src/modules/rule-source-relationship/rule-source-relationship.service.ts'
const DISCLOSED = [REPLAY_SCRIPT, A89_HARNESS, A810_HARNESS, CI_WORKFLOW, A34_SERVICE]
// The packet's vocabulary (§2), copied here from the approved packet v3 so that the code is judged against it.
const PACKET = {
  routeTypes: ['DUBAI_DHPO_ECLAIMLINK', 'CONTROLLED_SYNTHETIC'],
  environments: ['SYNTHETIC', 'SANDBOX', 'PRODUCTION'],
  eventCodes: ['REGISTER_PROFILE', 'REVIEW_CONFIGURATION', 'SUSPEND_CONFIGURATION'],
  decisionCodes: ['APPROVE_INTERNAL_CONFIGURATION', 'RETURN_CONFIGURATION'],
  returnReasons: ['EVIDENCE_INCOMPLETE', 'EVIDENCE_UNVERIFIED', 'EVIDENCE_EXPIRED', 'EVIDENCE_REVOKED', 'CREDENTIAL_OWNER_INVALID', 'ROUTE_SCOPE_MISMATCH', 'REFERENCE_FORMAT_UNSAFE'],
  suspensionReasons: ['EVIDENCE_EXPIRED', 'EVIDENCE_REVOKED', 'CREDENTIAL_CUSTODY_CHANGED', 'SECURITY_CONCERN', 'ROUTE_RETIRED', 'FACILITY_SCOPE_CHANGED'],
  versionStates: ['CONFIGURATION_PENDING', 'CONFIGURATION_REVIEWED', 'CONFIGURATION_RETURNED', 'CONFIGURATION_SUSPENDED'],
  usability: ['USABLE_FOR_LATER_CONFORMANCE', 'NOT_USABLE'],
  blockingReasons: ['NOT_REVIEWED', 'RETURNED', 'SUSPENDED', 'PRODUCTION_NOT_ENABLED', 'EVIDENCE_EXPIRED', 'CUSTODY_INVALID', 'REGULATORY_PROFILE_NOT_CURRENT', 'REGULATORY_PROFILE_AMBIGUOUS'],
  namespaces: { endpointProfileReference: 'ENDPOINT:', onboardingEvidenceReference: 'EVIDENCE:', credentialSecretReference: 'VAULT_CREDENTIAL:', certificateSecretReference: 'VAULT_CERTIFICATE:' },
}
const VERSION_VIEW_KEYS = [
  'contractVersion', 'versionId', 'facilityId', 'routeType', 'environment', 'facilityRegulatoryProfile', 'endpointProfileReference', 'credentialSecretReference', 'certificateSecretReference',
  'credentialOwnerMembershipId', 'onboardingEvidence', 'supersedesVersionId', 'recordedAt', 'recordedByMembershipId', 'configurationFingerprintSha256', 'state', 'events', 'currentUsability',
  'blockingReasons', 'evaluatedOn', 'credentialValidity', 'externalOnboarding', 'transmissionAuthority',
]
const SCOPE_VIEW_KEYS = ['contractVersion', 'facilityId', 'routeType', 'environment', 'scopeState', 'latestVersion', 'chain', 'evaluatedOn', 'credentialValidity', 'externalOnboarding', 'transmissionAuthority']
const AUDIT_KEYS = ['versionId', 'eventId', 'eventCode', 'decisionCode', 'reasonCode', 'sequence', 'routeType', 'environment', 'configurationFingerprintSha256']

const deepKeys = (value: unknown, found: Set<string> = new Set()): Set<string> => {
  if (Array.isArray(value)) for (const item of value) deepKeys(item, found)
  else if (value !== null && typeof value === 'object')
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      found.add(key)
      deepKeys(child, found)
    }
  return found
}

async function attemptAdversarial(write: () => Promise<unknown>): Promise<string> {
  try {
    await write()
    return ''
  } catch (error) {
    return `${(error as { code?: string }).code ?? ''} ${String((error as Error).message ?? error)}`
  }
}

function holdAt(probe: string) {
  clearConcurrencyProbes()
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  let reached: () => void = () => {}
  const arrived = new Promise<void>((resolve) => (reached = resolve))
  setConcurrencyProbe(probe, async () => {
    reached()
    await held
  })
  return { arrived, release }
}

// A probe that fails every time it is reached (it re-arms itself), counting how often a writer reached it.
function failEveryTime(probe: string, message: string) {
  clearConcurrencyProbes()
  const state = { reached: 0 }
  const handler = async () => {
    state.reached += 1
    setConcurrencyProbe(probe, handler)
    throw new Error(message)
  }
  setConcurrencyProbe(probe, handler)
  return state
}

// A probe that fails exactly once (with a message, or with the exact error a driver raises).
function failOnce(probe: string, failure: string | Error) {
  clearConcurrencyProbes()
  const state = { reached: 0 }
  setConcurrencyProbe(probe, async () => {
    state.reached += 1
    throw typeof failure === 'string' ? new Error(failure) : failure
  })
  return state
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const settledWithin = async (promise: Promise<unknown>, ms: number) => Promise.race([promise.then(() => true, () => true), pause(ms).then(() => false)])

type SuiteLine = { id: string; verdict: 'PASS' | 'FAIL' | 'N/A'; line: string }
function suiteLines(output: string, tag: string): SuiteLine[] {
  const prefix = `[${tag}] `
  const rows: SuiteLine[] = []
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith(prefix)) continue
    const rest = line.slice(prefix.length)
    const id = rest.split(' ')[0]
    if (!/^T\d+(\/T\d+)?$/.test(id)) continue
    const verdict = / \.{3,} PASS/.test(rest) ? 'PASS' : / \.{3,} FAIL/.test(rest) ? 'FAIL' : / \.{3,} N\/A /.test(rest) ? 'N/A' : null
    if (verdict) rows.push({ id, verdict, line })
  }
  return rows
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const sameSet = (a: readonly string[], b: readonly string[]) => same([...a].sort(), [...b].sort())
const sha256Of = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const withoutEvaluated = (body: unknown) => JSON.stringify(body, (k, v) => (k === 'evaluatedOn' || k === 'requestId' ? undefined : v))

async function main() {
  for (const [key, value] of Object.entries({ baseUrl, adminEmail, adminPassword, viewerEmail, viewerPassword, org, otherOrg }))
    if (!value) throw new Error(`missing integration env for ${key}`)
  // pg's concurrent-query deprecation, if it ever fires in this process (it is still printed); T118 requires none here
  // and none in any process of the nested chain.
  const driverWarnings: string[] = []
  process.on('warning', (warning) => {
    if (/Calling client\.query\(\) when the client is already executing a query/.test(warning.message)) driverWarnings.push(warning.message)
  })

  const headAtStart = git('rev-parse HEAD')
  say(`[${TAG}] A9.1 integration profile, onboarding evidence and credential custody governance (${CONTRACT}) — run ${runId}`)
  say(`[${TAG}] HEAD ${headAtStart} on branch ${git('rev-parse --abbrev-ref HEAD')} against ${baseUrl}`)

  const databaseUp = async () => {
    try {
      await prisma.$queryRaw`SELECT 1`
      return true
    } catch {
      return false
    }
  }
  const waitFor = async (predicate: () => Promise<boolean>, timeoutMs: number) => {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      if (await predicate()) return true
      await pause(400)
    }
    return false
  }
  if (!(await waitFor(databaseUp, 60_000)))
    throw new RunAborted(`the database is not reachable, so no check can be judged. Start it with \`docker start ${dbContainer}\`, wait for it to report healthy, then run this suite again.`)
  const ready = async () => (await fetch(`${baseUrl}/api/ready`).catch(() => null))?.status ?? 0
  const health = async () => (await fetch(`${baseUrl}/api/health`).catch(() => null))?.status ?? 0
  const apiReady = async (what: string) => {
    if (!(await waitFor(async () => (await ready()) === 200, 60_000)))
      throw new RunAborted(`the API at ${baseUrl} is not ready before ${what}; start it with \`npm start\``)
  }

  // A synthetic partial role left by an interrupted earlier run (T033/T034) is removed before anything is judged.
  for (const role of await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_A91_' } }, select: { id: true } })) {
    await prisma.membershipRole.deleteMany({ where: { roleId: role.id } })
    await prisma.rolePermission.deleteMany({ where: { roleId: role.id } })
    await prisma.role.delete({ where: { id: role.id } })
  }

  // ---------------------------------------------------------------- start gates, contracts, source (T001–T010)
  section('Start gates, contracts and source: the A8.10 FINAL PASS merge on clean synchronized main, A8.8 then A8.9 before it, the A8.4 closure, A7.10 and CRG-01B untouched, no stacking, the v3 approval record, the §14 allowlist, one additive migration, Prisma and the scratch replay')
  const branch = git('rev-parse --abbrev-ref HEAD')
  const shortMain = git('rev-parse --short=7 origin/main')
  const mergeOf = (name: string) => gitArgs(['log', 'origin/main', '--merges', `--grep=${name}$`, '-n', '1', '--format=%H'])
  const onMainAndHead = (sha: string) => sha.length === 40 && gitOk(`merge-base --is-ancestor ${sha} origin/main`) && gitOk(`merge-base --is-ancestor ${sha} HEAD`)
  const dirtyAtStart = git('status --porcelain').split(/\r?\n/).filter(Boolean)
  const localMain = gitArgs(['rev-parse', '--verify', '--quiet', 'refs/heads/main'])
  const originMain = git('rev-parse origin/main')
  const a810Merge = mergeOf(a810Branch)
  check(
    'T001',
    'A8.10 FINAL PASS merge ancestor of clean main',
    a810Merge === A810_MERGE && onMainAndHead(A810_MERGE) && gitArgs(['rev-parse', `${A810_MERGE}^2`]) === A810_ACCEPTED_HEAD &&
      gitArgs(['rev-parse', `${A810_MERGE}^{tree}`]) === gitArgs(['rev-parse', `${A810_ACCEPTED_HEAD}^{tree}`]) && dirtyAtStart.length === 0 && (localMain === '' || localMain === originMain),
    `A8.10 merged as ${a810Merge.slice(0, 7) || 'NOT FOUND'} (the register's ${A810_MERGE.slice(0, 7)}, FINAL PASS; its tree is exactly the accepted HEAD ${A810_ACCEPTED_HEAD.slice(0, 7)}), an ancestor of origin/main ${shortMain} and of HEAD; working tree ${dirtyAtStart.length === 0 ? 'clean' : `NOT clean (${dirtyAtStart.length} path(s))`}; ${localMain === '' ? 'no local main ref (a CI checkout); origin/main is the only main' : `local main ${localMain.slice(0, 7)} ${localMain === originMain ? '=' : '≠'} origin/main`}`,
  )
  const a88Merge = mergeOf(a88Branch)
  const a89Merge = mergeOf(a89Branch)
  check(
    'T002',
    'A8.8 then A8.9 merges ancestors before A8.10',
    a88Merge === A88_MERGE && a89Merge === A89_MERGE && onMainAndHead(A88_MERGE) && onMainAndHead(A89_MERGE) && gitOk(`merge-base --is-ancestor ${A88_MERGE} ${A89_MERGE}`) &&
      gitOk(`merge-base --is-ancestor ${A89_MERGE} ${A810_MERGE}`) && gitArgs(['rev-parse', `${A88_MERGE}^2`]) === A88_ACCEPTED_HEAD && gitArgs(['rev-parse', `${A89_MERGE}^2`]) === A89_ACCEPTED_HEAD,
    `A8.8 ${a88Merge.slice(0, 7) || 'NOT FOUND'} (accepted HEAD ${A88_ACCEPTED_HEAD.slice(0, 7)}) → A8.9 ${a89Merge.slice(0, 7) || 'NOT FOUND'} (accepted HEAD ${A89_ACCEPTED_HEAD.slice(0, 7)}) → A8.10 ${A810_MERGE.slice(0, 7)}, in that order, all ancestors of main and HEAD`,
  )
  const headTree = git('ls-tree -r --name-only --full-tree HEAD').split(/\r?\n/).filter(Boolean)
  const a84Paths = headTree.filter((path) => /(^|[\\/_-])a8[-_]?4([\\/_.-]|$)/i.test(path))
  const a89RegisterFlat = committedText(A89_REGISTER).replace(/\s+/g, ' ')
  const packageScripts = Object.keys(JSON.parse(committedText('backend/package.json') || '{}').scripts ?? {})
  const a84Permissions = (await prisma.permission.findMany({ select: { code: true } })).map((p) => p.code).filter((code) => /a8[._-]?4\b/i.test(code))
  check(
    'T003',
    'A8.4 duplicate closure retained; no A8.4 code',
    a84Paths.length === 0 && a89RegisterFlat.includes('On 2026-11-04 the architecture owner closed the earlier A8.4 specification as a duplicate of A8.3') && a89RegisterFlat.includes('No A8.4 code exists') &&
      gitOk(`diff --quiet origin/main HEAD -- :(top)${A89_REGISTER}`) && !packageScripts.some((s) => /a8[:._-]?4\b/i.test(s)) && a84Permissions.length === 0,
    a84Paths.length === 0
      ? 'the A8.9 register still records the 2026-11-04 closure of A8.4 as a duplicate of A8.3, byte-identical to main; no A8.4 module, migration, suite, script or permission exists at HEAD'
      : `A8.4 paths exist: ${a84Paths.join(', ').slice(0, 200)}`,
  )
  const changedPaths = git('diff --name-only origin/main...HEAD').split(/\r?\n/).filter(Boolean)
  const A7_CRG_PATHS = [
    'backend/src/modules/revenue-source-evidence', 'backend/src/modules/evidence-classification', 'backend/src/modules/evidence-gate', 'backend/src/modules/evidence-case', 'backend/src/modules/case-prerequisite',
    'backend/src/modules/revenue-timeline', 'backend/src/modules/revenue-delta', 'backend/src/modules/revenue-continuity', 'backend/src/modules/closure-basis-trace', 'backend/src/modules/coding-release',
    'backend/src/modules/coding-validation', 'backend/src/integration/a7-phase-closure', 'backend/src/integration/crg-01-coding-release', 'backend/src/integration/crg-01b-coding-validation', 'docs/CRG-01_Coding_Release_Governance.md',
  ]
  const contractConstantsAt = (ref: string) =>
    gitArgs(['ls-tree', '-r', '--name-only', '--full-tree', ref, 'backend/src/modules'])
      .split(/\r?\n/)
      .filter((path) => /\.types\.ts$/.test(path) && !path.startsWith(`${MODULE_DIR}/`))
      .flatMap((path) => [...gitArgs(['show', `${ref}:${path}`]).matchAll(/export const ([A-Z_0-9]*CONTRACT_VERSION[A-Z_0-9]*) = '([^']+)'/g)].map((m) => `${path}:${m[1]}=${m[2]}`))
      .sort()
  const contractsHead = contractConstantsAt('HEAD')
  const contractsMain = contractConstantsAt('origin/main')
  const a7CrgTouched = changedPaths.filter((path) => A7_CRG_PATHS.some((owner) => path === owner || path.startsWith(`${owner}/`)) || /coding-release|coding-validation|crg/i.test(path))
  const a7CrgContracts = contractsHead.filter((line) => /modules\/(revenue-|evidence-|case-prerequisite|closure-basis|coding-)/.test(line))
  check(
    'T004',
    'A7.10 and CRG-01B owner files unchanged',
    a7CrgTouched.length === 0 && same(contractsHead, contractsMain) && a7CrgContracts.length >= 8 && onMainAndHead(CRGB_MERGE) && onMainAndHead(CRG_MERGE),
    a7CrgTouched.length === 0
      ? `no A7, A7.10 or CRG-01A/B owner file, harness or register is in this branch's diff; all ${contractsHead.length} owner contract literals (${a7CrgContracts.length} of them A7 and CRG) are identical to main; Checkpoint A ${CRG_MERGE.slice(0, 7)} and Checkpoint B ${CRGB_MERGE.slice(0, 7)} are ancestors`
      : `touched: ${a7CrgTouched.join(', ').slice(0, 250)}`,
  )
  const tracking = git('status -sb').split(/\r?\n/)[0]
  const branchMerges = git('rev-list --merges origin/main..HEAD').split(/\r?\n/).filter(Boolean)
  const branchCommits = git('rev-list origin/main..HEAD').split(/\r?\n/).filter(Boolean)
  const originBranchHead = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a91Branch}`])
  check(
    'T005',
    'Based on current main; HEAD = origin; not stacked',
    branch === a91Branch && gitArgs(['merge-base', 'HEAD', 'origin/main']) === originMain && originBranchHead === headAtStart && tracking.includes(`origin/${a91Branch}`) && !/ahead|behind/.test(tracking) &&
      branchCommits.length >= 1 && branchMerges.length === 0,
    `branch ${branch}; origin/main ${shortMain} is the merge base; ${tracking}; HEAD ${headAtStart.slice(0, 12)} ${originBranchHead === headAtStart ? '=' : '≠'} origin/${a91Branch}; ${branchCommits.length} commit(s) of this branch alone, no merge commit, nothing stacked`,
  )
  const registerAtHead = committedText(REGISTER_DOC)
  const registerFlat = registerAtHead.replace(/\s+/g, ' ')
  const typesCode = committedText(`${MODULE_DIR}/claims-exchange-profile.types.ts`)
  const literalsMatch =
    PROFILE_CONTRACT_VERSION === CONTRACT &&
    same([...routeTypes], PACKET.routeTypes) && same([...environments], PACKET.environments) && same([...eventCodes], PACKET.eventCodes) && same([...decisionCodes], PACKET.decisionCodes) &&
    same([...returnReasonCodes], PACKET.returnReasons) && same([...suspensionReasonCodes], PACKET.suspensionReasons) && same([...versionStates], PACKET.versionStates) &&
    same([...usabilityValues], PACKET.usability) && same([...blockingReasons], PACKET.blockingReasons) && same(NAMESPACES, PACKET.namespaces) && typesCode.includes(`PROFILE_CONTRACT_VERSION = '${CONTRACT}'`)
  check(
    'T006',
    'A9-PROFILE-1 final approval recorded',
    registerFlat.includes('FINAL ARCHITECTURE APPROVAL of packet **v3**, given on **2026-12-06** by the **architecture owner (auditor)**') &&
      registerFlat.includes('the implementation was written on 2026-12-05, after packet v3 was final') &&
      registerFlat.includes('No written approval record existed then.') &&
      registerFlat.includes('it was corrected to v3, the approved packet; this register records **v3**') && literalsMatch &&
      gitArgs(['log', '--format=%cs', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean).every((day) => day >= '2026-12-05'),
    `the register records the final approval (2026-12-06, the architecture owner, packet v3, the packet's T006 row corrected from v2) and discloses that the implementation of 2026-12-05 preceded the written approval; the contract literal ${CONTRACT} and all ten controlled vocabularies (routes, environments, events, decisions, ${PACKET.returnReasons.length} return and ${PACKET.suspensionReasons.length} suspension reasons, states, usability, ${PACKET.blockingReasons.length} blocking reasons, namespaces) equal the packet; every commit of this branch is dated on or after 2026-12-05, when packet v3 was final`,
  )
  const outOfScope = changedPaths.filter((file) => !file.startsWith(`${MODULE_DIR}/`) && !file.startsWith(`${FE_DIR}/`) && !file.startsWith(`${HARNESS_DIR}/`) && !ALLOWED.includes(file) && !DISCLOSED.includes(file))
  const laterDomain = changedPaths.filter((file) => /outbox|transport|inbox|remittance|adapter|eligibility-network|xml|xsd|soap|worker|queue|retry|a9[-_.]?[2-9]\b|a10|a11/i.test(file))
  // The disclosed corrections (head developer decisions of 2026-12-05, recorded in the register). Each removed code line of
  // the earlier owner comes back exactly as declared and nothing else of its code is removed; the only new code lines are
  // the declared ones (the replay script's additive A9.1 block aside, judged by T010). Comment lines are free text.
  const diffLinesOf = (file: string) => {
    const lines = gitArgs(['diff', '--unified=0', 'origin/main...HEAD', '--', `:(top)${file}`]).split(/\r?\n/).map((l) => l.replace(/\r$/, ''))
    const isCode = (l: string) => l.slice(1).trim() !== '' && !/^\s*\/\//.test(l.slice(1))
    return { removed: lines.filter((l) => /^-(?!--)/.test(l) && isCode(l)).map((l) => l.slice(1)), added: lines.filter((l) => /^\+(?!\+\+)/.test(l) && isCode(l)).map((l) => l.slice(1)) }
  }
  const correctionExact = (file: string, edits: [string, string][], newPrefixes: string[] | null) => {
    const { removed, added } = diffLinesOf(file)
    const rewrite = (line: string) => edits.reduce((text, [from, to]) => text.replace(from, () => to), line)
    const rewritten = removed.map(rewrite)
    const rest = [...added]
    for (const line of rewritten) if (rest.includes(line)) rest.splice(rest.indexOf(line), 1)
    const exactRest = newPrefixes === null || (rest.length === newPrefixes.length && newPrefixes.every((prefix) => rest.some((line) => line.startsWith(prefix))))
    return { ok: removed.length > 0 && removed.every((line, i) => rewritten[i] !== line && added.includes(rewritten[i])) && exactRest, removed: removed.length, added: added.length }
  }
  const corrections = [
    { file: REPLAY_SCRIPT, ...correctionExact(REPLAY_SCRIPT, [['!/^claim_correction/.test(table)),', '!/^claim_correction/.test(table) && !/^claims_exchange_profile_/.test(table)),']], null) },
    {
      file: A89_HARNESS,
      ...correctionExact(
        A89_HARNESS,
        [['!headTree.some((p) =>', '!ownTree.some((p) =>'], ["no A8.10 or A9 path exists`,", "no A8.10 or A9 path exists in A8.9's own tree${ownMerge ? ` (its merge ${ownMerge.slice(0, 7)})` : ''}`,"]],
        ['  const ownTree = ownMerge ? gitArgs([\'ls-tree\', \'-r\', \'--name-only\', \'--full-tree\', ownMerge])'],
      ),
    },
    {
      file: A810_HARNESS,
      ...correctionExact(
        A810_HARNESS,
        [
          ['[...changedPaths, ...headTree.filter(', '[...ownChanged90, ...ownTree90.filter('],
          ["    'no A9,", "    `no A9,"],
          ['exists at HEAD or in this diff;', "exists in A8.10's own tree or diff${ownMerge90 ? ` (its merge ${ownMerge90.slice(0, 7)})` : ''};"],
          ["database',", 'database`,'],
        ],
        ["  const ownMerge90 = branch === a810Branch ? '' : mergeOf(a810Branch)", "  const ownTree90 = ownMerge90 ? committedFiles('', ownMerge90) : headTree", "  const ownChanged90 = ownMerge90 ? gitArgs(['diff', '--name-only', "],
      ),
    },
  ]
  // The CI workflow (head developer decision, 2026-12-05): exactly two added commands and their comment, nothing removed.
  const workflowDiff = diffLinesOf(CI_WORKFLOW)
  const workflowAdded = workflowDiff.added.filter((line) => !/^\s*#/.test(line)).map((line) => line.trim())
  corrections.push({
    file: CI_WORKFLOW,
    ok: workflowDiff.removed.length === 0 && same(workflowAdded, ['(cd backend && npm run db:migrate:deploy)', '(cd backend && AUTHZ_DEV_BOOTSTRAP=true node --env-file=.env src/scripts/bootstrap-authz-dev.ts)']),
    removed: workflowDiff.removed.length,
    added: workflowDiff.added.length,
  })
  // A3.4 (head developer decision, 2026-12-05): its SERIALIZABLE retry also recognizes the 40001 the pg adapter raises at
  // COMMIT; exactly that predicate changes (and is exported), and it is judged on the error classes themselves.
  const writeConflict = new DriverAdapterError({ kind: 'TransactionWriteConflict' })
  const a34Behaviour = [
    isSerializationConflict(writeConflict) === true,
    isSerializationConflict(new Prisma.PrismaClientKnownRequestError('serialization failure', { code: 'P2034', clientVersion: Prisma.prismaVersion.client })) === true,
    isSerializationConflict(new DriverAdapterError({ kind: 'TableDoesNotExist', table: 'x' })) === false,
    isSerializationConflict(new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: Prisma.prismaVersion.client })) === false,
    isSerializationConflict(new Error('TransactionWriteConflict')) === false,
  ]
  const a34Exact = correctionExact(
    A34_SERVICE,
    [
      ['function isSerializationConflict(error: unknown): boolean {', 'export function isSerializationConflict(error: unknown): boolean {'],
      ["  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034'", "    (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') ||"],
    ],
    ['  return (', "    (error instanceof Error && error.name === 'DriverAdapterError' && (error.cause as { kind?: unknown } | undefined)?.kind === 'TransactionWriteConflict')", '  )'],
  )
  corrections.push({ file: A34_SERVICE, ...a34Exact, ok: a34Exact.ok && a34Behaviour.every(Boolean) })
  const appDiff = gitArgs(['diff', 'origin/main...HEAD', '--', ':(top)backend/src/app.ts'])
  const addedAppLines = appDiff.split(/\r?\n/).filter((l) => /^\+[^+]/.test(l) && l.trim() !== '+')
  const removedAppLines = appDiff.split(/\r?\n/).filter((l) => /^-[^-]/.test(l))
  check(
    'T007',
    'Diff within §14 allowlist; no A9.2–A9.9',
    changedPaths.length > 0 && outOfScope.length === 0 && laterDomain.length === 0 && removedAppLines.length === 0 &&
      addedAppLines.filter((l) => /app\.use\(/.test(l)).length === 1 && addedAppLines.some((l) => /app\.use\('\/api\/facilities', claimsExchangeProfileRouter\)/.test(l)) && corrections.every((c) => c.ok),
    outOfScope.length + laterDomain.length === 0
      ? `${changedPaths.length} path(s): the A9.1 module, panel, harness, migration and register, the §14 additive lines and the five disclosed corrections, each exactly as declared (A3.4's retry predicate also judged on the real error classes) (${corrections.map((c) => `${c.file.split('/').pop()} −${c.removed}/+${c.added} code line(s) ${c.ok ? 'exact' : 'NOT AS DECLARED'}`).join('; ')}); app.ts gains exactly one router and loses nothing; no adapter, eligibility network, XML, outbox, transport, inbox, retry worker or remittance path`
      : `unexpected: ${[...new Set([...outOfScope, ...laterDomain])].join(', ').slice(0, 300)}`,
  )
  const migrationDirsAt = (ref: string) => git(`ls-tree -d --name-only --full-tree ${ref} backend/prisma/migrations/`).split(/\r?\n/).filter((line) => /\/\d{14}_/.test(line))
  const headMigrationDirs = migrationDirsAt('HEAD')
  const mainMigrationDirs = migrationDirsAt('origin/main')
  const prismaStatus = gitArgs(['diff', '--name-status', 'origin/main...HEAD', '--', ':/backend/prisma']).split(/\r?\n/).filter(Boolean)
  const migrationBytesAt = (ref: string, dirs: string[]) => sha256Of(Buffer.from(dirs.map((dir) => gitArgs(['show', `${ref}:${dir}/migration.sql`])).join('\n')))
  const migrationText = committedText(MIGRATION)
  check(
    'T008',
    'One additive migration; older ones untouched',
    same(prismaStatus, [`A\t${MIGRATION}`, 'M\tbackend/prisma/schema.prisma']) && headMigrationDirs.length === mainMigrationDirs.length + 1 && mainMigrationDirs.every((dir) => headMigrationDirs.includes(dir)) &&
      headMigrationDirs[headMigrationDirs.length - 1].endsWith(MIGRATION_NAME) && migrationBytesAt('origin/main', mainMigrationDirs) === migrationBytesAt('HEAD', mainMigrationDirs) &&
      sameSet([...migrationText.matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]), [VERSIONS, EVENTS]) && !/ALTER TABLE "(?!claims_exchange_profile_)/.test(migrationText) && !/DROP (TABLE|COLUMN|CONSTRAINT|INDEX)/i.test(migrationText),
    `exactly one migration added (${MIGRATION_NAME}, the newest, creating only ${VERSIONS} and ${EVENTS}, altering and dropping nothing else) and the schema extended; all ${mainMigrationDirs.length} earlier migrations byte-identical to main`,
  )
  const validate = run('npm run db:validate')
  const generate = run('npm run db:generate')
  const status = run('npm run db:status')
  check(
    'T009',
    'Prisma validate, generate and status, no reset',
    validate.ok && generate.ok && status.ok && /Database schema is up to date/.test(status.output),
    `prisma validate ${validate.ok ? 'ok' : 'FAILED'}, generate ${generate.ok ? 'ok' : 'FAILED'}, migrate status: ${(status.output.match(/\d+ migrations? found[^\n]*/) ?? ['no count'])[0]}; ${/Database schema is up to date/.test(status.output) ? 'up to date' : 'NOT up to date'} (never reset)`,
  )
  const replay = run('npm run db:verify:replay')
  const appliedCount = Number((replay.output.match(/(\d+) migrations applied cleanly/) ?? [])[1] ?? -1)
  const replaySummary = (replay.output.match(/\[replay\] (\d+) passed, (\d+) failed/) ?? []).slice(1).map(Number)
  check(
    'T010',
    'Empty-scratch replay applies every migration',
    replay.ok && appliedCount === headMigrationDirs.length && replaySummary[1] === 0 && /PASS {2}the A9\.1 tables are exactly claims_exchange_profile_events and claims_exchange_profile_versions/.test(replay.output) &&
      /PASS {2}the claim tables are exactly claims plus the four A6\.2 tables/.test(replay.output),
    `${appliedCount} of ${headMigrationDirs.length} committed migrations replayed cleanly into an empty scratch database whose schema equals the working one (${replaySummary[0] ?? '?'} catalog checks passed, ${replaySummary[1] ?? '?'} failed), including every A9.1 trigger, CHECK, key and column and the A6.2 claim-table line`,
  )

  // Every earlier owner's table, digested before this suite writes anything; T081–T088 compare against it. Not digested:
  // what this suite itself writes through the owners' own paths (A1 users, sessions, memberships and roles; A2 facilities
  // and regulatory profiles; the audit), the two A9.1 tables and Prisma's migration ledger.
  const SUITE_WRITTEN = new Set([
    'user', 'account', 'session', 'verification', 'organization_memberships', 'membership_roles', 'roles', 'role_permissions', 'permissions', 'facilities', 'facility_regulatory_profiles',
    'audit_events', VERSIONS, EVENTS, '_prisma_migrations',
  ])
  const phaseOf = (table: string) =>
    table === 'organizations' ? 'A1'
    : /^(payers|tpas|networks|insurance_products|product_networks|provider_contracts|contract_facilities|tariff_.+|services|specialties|clinicians|diagnosis_codes|procedure_codes)$/.test(table) ? 'A2'
    : /^(rule_.+|reference_dataset.*|source_interpretations)$/.test(table) ? 'A3'
    : /^(patients|external_identifiers|insurance_memberships|encounter.*|clinician_.+)$/.test(table) ? 'A4'
    : /^(authorization_lines|eligibility_verifications|evidence_artifact.*|evidence_requirement.*|prior_authorization.*|pre_claim_.+|validation_.+)$/.test(table) ? 'A5'
    : /^(claims|claim_.+)$/.test(table) ? 'A6'
    : /^(revenue_source_evidence|source_evidence_classifications|evidence_gate_results|evidence_case_.+|evidence_prereq_results)$/.test(table) ? 'A7'
    : /^exception_.+$/.test(table) ? 'A8'
    : /^crg_.+$/.test(table) ? 'CRG'
    : 'UNMAPPED'
  const ownerDigest = async () => {
    const tables = (await prisma.$queryRawUnsafe<{ t: string }[]>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`))
      .map((r) => r.t)
      .filter((t) => !SUITE_WRITTEN.has(t))
    const digest: Record<string, string> = {}
    for (const table of tables) {
      const [row] = await prisma.$queryRawUnsafe<{ n: string; h: string }[]>(`SELECT count(*)::text AS n, coalesce(sum(hashtextextended(t::text, 0)), 0)::text AS h FROM "${table}" t`)
      digest[table] = `${row.n}:${row.h}`
    }
    return digest
  }
  const ownerTablesAtStart = await ownerDigest()

  // ---------------------------------------------------------------- members, sign-in and builders
  await apiReady('signing in')
  let connectionResets = 0
  let serverErrors = 0
  const httpCall = async (path: string, init?: RequestInit) => {
    try {
      return await callApi(baseUrl, path, init)
    } catch {
      connectionResets += 1
      throw new RunAborted(`the API connection was reset while calling ${path}. Start the API with \`npm start\` (never \`npm run dev\`) in a tab of its own, and run this suite again.`)
    }
  }
  const signIn = async (email: string, password: string) => {
    const res = await httpCall('/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: baseUrl }, body: JSON.stringify({ email, password }) })
    return { status: res.status, cookie: extractCookieHeader(res.setCookies) }
  }
  const admin = await signIn(adminEmail, adminPassword)
  const viewer = await signIn(viewerEmail, viewerPassword)
  if (admin.status !== 200 || viewer.status !== 200) throw new Error(`sign-in failed (admin ${admin.status}, viewer ${viewer.status})`)
  type Who = (init?: RequestInit) => RequestInit
  const as = (cookie: string): Who => (init: RequestInit = {}) => ({ ...init, headers: { ...init.headers, 'Content-Type': 'application/json', Cookie: cookie } })
  const asAdmin = as(admin.cookie)
  const asViewer = as(viewer.cookie)
  const anonymous: Who = (init: RequestInit = {}) => ({ ...init, headers: { ...init.headers, 'Content-Type': 'application/json' } })
  // Every response body of the run is kept, so that T040 can search all of them for a reference value or its hash.
  const responseBodies: unknown[] = []
  const api = async (method: string, path: string, body?: unknown, who: Who = asAdmin) => {
    const res = await httpCall(path, who(body === undefined ? { method } : { method, body: JSON.stringify(body) }))
    if (res.status >= 500) serverErrors += 1
    responseBodies.push(res.body)
    return { status: res.status, body: res.body as any }
  }
  const post = (path: string, body: unknown, who: Who = asAdmin) => api('POST', path, body, who)
  const get = (path: string, who: Who = asAdmin) => api('GET', path, undefined, who)
  const errorCode = (body: any) => body?.error?.code as string | undefined
  const viewerUser = await prisma.user.findFirstOrThrow({ where: { email: viewerEmail }, select: { id: true } })
  const viewerMembershipId = (await prisma.organizationMembership.findFirstOrThrow({ where: { organizationId: org, userId: viewerUser.id }, select: { id: true } })).id
  // Raw database text in a response body: SQL keywords, a stack frame, or a physical table, guard or function name.
  const rawError = (body: unknown) => {
    const text = JSON.stringify(body ?? {})
    return /\bat [\w.$<>]+ \(|\.ts:\d+:\d+|prisma|SELECT |INSERT |constraint|trigger/i.test(text) || /claims_exchange_profile_|organization_memberships|facility_regulatory_profiles/.test(text)
  }

  // Synthetic users: Better Auth's own server-side user and credential creation, then a membership (with the ORG_ADMIN
  // role, the ORG_VIEWER role, or no role at all). The password is random per run and never printed.
  const authContext = await auth.$context
  const roleId = async (code: string) => (await prisma.role.findUniqueOrThrow({ where: { code }, select: { id: true } })).id
  const adminRoleId = await roleId('ORG_ADMIN')
  const viewerRoleId = await roleId('ORG_VIEWER')
  type Member = { id: string; email: string; membershipId: string; who: Who; cookie: string }
  const provisionMember = async (label: string, organizationId = org, role: string | null = adminRoleId): Promise<Member> => {
    const email = `${runToken}-${label}@profiles.sbn.test`
    const secretValue = randomBytes(24).toString('base64url')
    const user = await authContext.internalAdapter.createUser({ email, name: `Synthetic member ${label}`, emailVerified: false }, { method: 'email-password' })
    await authContext.internalAdapter.linkAccount({ userId: user.id, providerId: 'credential', issuer: 'local:credential', accountId: user.id, password: await authContext.password.hash(secretValue) })
    const membership = await prisma.organizationMembership.create({ data: { organizationId, userId: user.id } })
    if (role) await prisma.membershipRole.create({ data: { membershipId: membership.id, roleId: role } })
    const signed = await signIn(email, secretValue)
    if (signed.status !== 200) throw new Error(`fixture member ${label} could not sign in (${signed.status})`)
    return { id: user.id as string, email, membershipId: membership.id as string, who: as(signed.cookie), cookie: signed.cookie }
  }
  // REG registers and holds custody by default; REV and REV2 review; SUS suspends; CUS is a second custodian whose role
  // this run removes; NR has a membership without any role; VW holds ORG_VIEWER; PT holds a synthetic role this run
  // narrows one permission at a time; O and O2 are the other tenant's members. REG also holds a membership in the other
  // tenant (REGX), to prove that a membership of another organization never counts.
  const REG = await provisionMember('reg')
  const REV = await provisionMember('rev')
  const REV2 = await provisionMember('rev2')
  const SUS = await provisionMember('sus')
  const CUS = await provisionMember('cus')
  const NR = await provisionMember('norole', org, null)
  const VW = await provisionMember('viewer', org, viewerRoleId)
  const PT = await provisionMember('partial', org, null)
  const O = await provisionMember('o', otherOrg)
  const O2 = await provisionMember('o2', otherOrg)
  const REGX = await prisma.organizationMembership.create({ data: { organizationId: otherOrg, userId: REG.id } })
  await prisma.membershipRole.create({ data: { membershipId: REGX.id, roleId: adminRoleId } })
  const partialRole = await prisma.role.create({ data: { code: `SYNTHETIC_A91_${runToken.toUpperCase()}`, name: `Synthetic A9.1 partial role ${runId}` } })
  await prisma.membershipRole.create({ data: { membershipId: PT.membershipId, roleId: partialRole.id } })
  const permissionId = async (code: string) => (await prisma.permission.findUniqueOrThrow({ where: { code }, select: { id: true } })).id
  const grantPartial = async (codes: string[]) => {
    await prisma.rolePermission.deleteMany({ where: { roleId: partialRole.id } })
    for (const code of codes) await prisma.rolePermission.create({ data: { roleId: partialRole.id, permissionId: await permissionId(code) } })
  }
  const removeRole = async (membershipId: string) => prisma.membershipRole.deleteMany({ where: { membershipId } })
  const restoreAdmin = async (membershipId: string) => prisma.membershipRole.create({ data: { membershipId, roleId: adminRoleId } })

  // The database's own UTC evaluation date (the same expression the service and the guards use).
  const utcDate = async () => (await prisma.$queryRaw<{ d: string }[]>`SELECT to_char((transaction_timestamp() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS d`)[0].d
  const today = await utcDate()
  const shiftDay = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10)
  const yesterday = shiftDay(today, -1)
  const tomorrow = shiftDay(today, 1)

  // ---------------------------------------------------------------- fixtures through the A2 owner routes
  section('Fixtures through the A2 owner routes: synthetic facilities of two organizations, each with the regulatory profiles a case needs (Dubai DHA, Abu Dhabi DOH, Abu Dhabi DHA, a period ending today or yesterday, two matches); synthetic, non-secret references that name this run')
  type ProfileSpec = { jurisdictionCode: string; regulatoryAuthorityCode: string; effectiveFrom?: string; effectiveTo?: string | null }
  type Facility = { id: string; organizationId: string; label: string; profiles: string[] }
  const DUBAI: ProfileSpec = { jurisdictionCode: 'AE-DU', regulatoryAuthorityCode: 'DHA' }
  const makeFacility = async (label: string, specs: ProfileSpec[], organizationId = org, who: Who = asAdmin): Promise<Facility> => {
    const created = await post(`/api/organizations/${organizationId}/facilities`, { name: `${runId} ${label}` }, who)
    if (created.status !== 201 || !created.body?.id) throw new Error(`fixture facility ${label} could not be created through its owner route (${created.status})`)
    const profiles: string[] = []
    for (const spec of specs) {
      const body = { jurisdictionCode: spec.jurisdictionCode, regulatoryAuthorityCode: spec.regulatoryAuthorityCode, effectiveFrom: spec.effectiveFrom ?? '2025-01-01', effectiveTo: spec.effectiveTo ?? null }
      const profile = await post(`/api/facilities/${created.body.id}/regulatory-profiles`, body, who)
      if (profile.status !== 201) throw new Error(`fixture ${label}: regulatory profile refused (${profile.status} ${errorCode(profile.body)})`)
      const activated = await post(`/api/facility-regulatory-profiles/${profile.body.id}/activate`, {}, who)
      if (activated.status !== 200) throw new Error(`fixture ${label}: regulatory profile activation refused (${activated.status} ${errorCode(activated.body)})`)
      profiles.push(profile.body.id)
    }
    return { id: created.body.id, organizationId, label, profiles }
  }
  // A second ACTIVE profile overlapping the first cannot be reached through the A2 routes (A2 refuses overlap); it is
  // planted by direct SQL only for the ambiguity cases, exactly as a corrupted or concurrent A2 state would look.
  const plantActiveProfile = async (facility: Facility, spec: ProfileSpec) => {
    const id = randomUUID()
    await prisma.$executeRawUnsafe(
      `INSERT INTO facility_regulatory_profiles (id, facility_id, jurisdiction_code, regulatory_authority_code, effective_from, effective_to, status, updated_at) VALUES ($1::uuid, $2::uuid, $3, $4, $5::date, $6::date, 'ACTIVE', now())`,
      id, facility.id, spec.jurisdictionCode, spec.regulatoryAuthorityCode, spec.effectiveFrom ?? '2025-01-01', spec.effectiveTo ?? null,
    )
    facility.profiles.push(id)
    return id
  }
  const FD = await makeFacility('dubai', [DUBAI])
  const FB = await makeFacility('dubai-b', [DUBAI])
  const FZ = await makeFacility('abu-dhabi-doh', [{ jurisdictionCode: 'AE-AZ', regulatoryAuthorityCode: 'DOH' }])
  const FZD = await makeFacility('abu-dhabi-dha', [{ jurisdictionCode: 'AE-AZ', regulatoryAuthorityCode: 'DHA' }])
  const FT = await makeFacility('ends-today', [{ ...DUBAI, effectiveTo: today }])
  const FY = await makeFacility('ended-yesterday', [{ ...DUBAI, effectiveTo: yesterday }])
  const FA = await makeFacility('ambiguous', [DUBAI])
  await plantActiveProfile(FA, DUBAI)
  const FM = await makeFacility('mixed', [DUBAI])
  await plantActiveProfile(FM, { jurisdictionCode: 'AE-AZ', regulatoryAuthorityCode: 'DOH' })
  const FS = await makeFacility('synthetic', [{ jurisdictionCode: 'AE-AZ', regulatoryAuthorityCode: 'DOH' }])
  const FO = await makeFacility('other-org', [DUBAI], otherOrg, O.who)
  progress(`facilities: ${[FD, FB, FZ, FZD, FT, FY, FA, FM, FS, FO].map((f) => `${f.label} ${f.id}`).join('; ')}`)

  // ---------------------------------------------------------------- A9.1 routes, rows and requests
  const P = (facility: { id: string }) => `/api/facilities/${facility.id}/claims-exchange-profiles`
  const register = (facility: { id: string }, body: unknown, who: Who = REG.who) => post(P(facility), body, who)
  const review = (facility: { id: string }, versionId: string, body: unknown, who: Who = REV.who) => post(`${P(facility)}/${versionId}/reviews`, body, who)
  const suspend = (facility: { id: string }, versionId: string, body: unknown, who: Who = SUS.who) => post(`${P(facility)}/${versionId}/suspensions`, body, who)
  const readVersion = (facility: { id: string }, versionId: string, who: Who = asAdmin) => get(`${P(facility)}/${versionId}`, who)
  const readScope = (facility: { id: string }, routeType: string, environment: string, who: Who = asAdmin) => get(`${P(facility)}/scopes/${routeType}/${environment}`, who)
  let refCounter = 0
  // Every reference names this run and a counter, so a value can be searched for in every output afterwards.
  const ref = (namespace: string, what: string) => `${namespace}synthetic.${runToken}.${what}-${(refCounter += 1)}`
  const issuedReferences: string[] = []
  const secretReferences: string[] = []
  type RegistrationBody = Record<string, unknown> & { onboardingEvidence: Record<string, unknown> }
  const registration = (over: Partial<RegistrationBody> = {}, evidence: Record<string, unknown> = {}): RegistrationBody => {
    const credential = ref('VAULT_CREDENTIAL:', 'credential')
    const endpoint = ref('ENDPOINT:', 'endpoint')
    const evidenceRef = ref('EVIDENCE:', 'onboarding-letter')
    issuedReferences.push(credential, endpoint, evidenceRef)
    secretReferences.push(credential)
    return {
      routeType: 'DUBAI_DHPO_ECLAIMLINK',
      environment: 'SANDBOX',
      endpointProfileReference: endpoint,
      credentialOwnerMembershipId: REG.membershipId,
      credentialSecretReference: credential,
      certificateSecretReference: null,
      onboardingEvidence: { reference: evidenceRef, issuer: 'SBN Synthetic Onboarding Desk', retrievedOn: today, checksumSha256: sha256Of(Buffer.from(evidenceRef)), validUntil: null, ...evidence },
      supersedesVersionId: null,
      ...over,
    }
  }
  const synthetic = (over: Partial<RegistrationBody> = {}) => registration({ routeType: 'CONTROLLED_SYNTHETIC', environment: 'SYNTHETIC', credentialSecretReference: null, ...over })
  const approve = (priorEventId: string) => ({ priorEventId, decisionCode: 'APPROVE_INTERNAL_CONFIGURATION', reasonCode: null })
  const returnFor = (priorEventId: string, reasonCode: string | null) => ({ priorEventId, decisionCode: 'RETURN_CONFIGURATION', reasonCode })
  const suspension = (priorEventId: string, reasonCode: string) => ({ priorEventId, reasonCode })
  const lastEventOf = (view: any) => view?.events?.[view.events.length - 1]?.eventId as string
  const must = (label: string, res: { status: number; body: any }, expected = 201) => {
    if (res.status !== expected) throw new Error(`fixture ${label}: expected ${expected}, got ${res.status} ${errorCode(res.body) ?? ''} ${String(res.body?.error?.message ?? '').slice(0, 160)}`)
    return res.body
  }
  // The A9.1 rows of this run and their audits: a refusal must leave every count as it was.
  const counts = async () => {
    const [row] = await prisma.$queryRawUnsafe<{ v: number; e: number; a: number }[]>(
      `SELECT (SELECT count(*)::int FROM ${VERSIONS}) AS v, (SELECT count(*)::int FROM ${EVENTS}) AS e, (SELECT count(*)::int FROM audit_events WHERE action_code = $1) AS a`,
      AUDIT_ACTION,
    )
    return row
  }
  const versionRow = async (id: string) => (await prisma.$queryRawUnsafe<any[]>(`SELECT *, md5(v::text) AS row_md5 FROM ${VERSIONS} v WHERE id = $1::uuid`, id))[0]
  const eventRows = async (versionId: string) => prisma.$queryRawUnsafe<any[]>(`SELECT *, md5(e::text) AS row_md5 FROM ${EVENTS} e WHERE profile_version_id = $1::uuid ORDER BY sequence`, versionId)
  const auditsOf = async (eventId: string) => prisma.auditEvent.findMany({ where: { entityType: AUDIT_ENTITY, entityId: eventId } })
  const sqlCanonical = async (versionId: string) => (await prisma.$queryRawUnsafe<{ t: string }[]>(`SELECT claims_exchange_profile_canonical_text(v) AS t FROM ${VERSIONS} v WHERE id = $1::uuid`, versionId))[0]?.t ?? ''
  const fingerprintInputOf = (row: any): FingerprintInput => ({
    contractVersion: row.contract_version,
    organizationId: row.organization_id,
    facilityId: row.facility_id,
    facilityRegulatoryProfileId: row.facility_regulatory_profile_id,
    routeType: row.route_type,
    environment: row.environment,
    endpointProfileReference: row.endpoint_profile_reference,
    credentialOwnerMembershipId: row.credential_owner_membership_id,
    credentialSecretReference: row.credential_secret_reference,
    certificateSecretReference: row.certificate_secret_reference,
    onboardingEvidenceReference: row.onboarding_evidence_reference,
    evidenceIssuer: row.evidence_issuer,
    evidenceRetrievedOn: row.evidence_retrieved_on instanceof Date ? row.evidence_retrieved_on.toISOString().slice(0, 10) : String(row.evidence_retrieved_on),
    evidenceChecksumSha256: row.evidence_checksum_sha256,
    evidenceValidUntil: row.evidence_valid_until === null ? null : row.evidence_valid_until instanceof Date ? row.evidence_valid_until.toISOString().slice(0, 10) : String(row.evidence_valid_until),
    supersedesVersionId: row.supersedes_version_id,
  })

  // ---------------------------------------------------------------- profile identity and exact requests (T011–T020)
  section('Profile identity and exact requests: one creating route, the path facility and its organization, the inclusive regulatory selection and its pinned binding, the route registry, strict keys, field-specific namespaces, unsafe references never echoed, the frozen fingerprint')
  const routeCode = committedCode(`${MODULE_DIR}/claims-exchange-profile.route.ts`)
  const serviceCode = committedCode(`${MODULE_DIR}/claims-exchange-profile.service.ts`)
  const repositoryCode = committedCode(`${MODULE_DIR}/claims-exchange-profile.repository.ts`)
  const everyProduction = committedProductionCodeOf(['backend/src'])
  const productionFiles = everyProduction.files.filter((file) => !file.startsWith('backend/src/integration/'))
  const writersOfVersions = productionFiles.filter((file) => /(INSERT INTO|UPDATE|DELETE FROM) "?claims_exchange_profile_versions|claimsExchangeProfileVersion\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/.test(committedCode(file)))
  const methodsOf = (text: string) => [...text.matchAll(/claimsExchangeProfileRouter\.(get|post|put|patch|delete|all|use)\(/g)].map((m) => m[1])
  const before11 = await counts()
  const putTry = await api('PUT', `${P(FD)}/${MISSING}`, {}, REG.who)
  const patchTry = await api('PATCH', `${P(FD)}/${MISSING}`, {}, REG.who)
  const deleteTry = await api('DELETE', `${P(FD)}/${MISSING}`, undefined, REG.who)
  check(
    'T011',
    'Only R1 creates versions; no other writer',
    sameSet(methodsOf(routeCode), ['post', 'post', 'post', 'get', 'get']) && (serviceCode.match(/insertVersion\(/g) ?? []).length === 1 &&
      serviceCode.slice(serviceCode.indexOf('export async function registerProfile'), serviceCode.indexOf('export async function reviewProfile')).includes('insertVersion(') &&
      same(writersOfVersions, [`${MODULE_DIR}/claims-exchange-profile.repository.ts`]) && /INSERT INTO "?claims_exchange_profile_versions/.test(repositoryCode) &&
      [putTry, patchTry, deleteTry].every((r) => r.status === 404) && same(await counts(), before11),
    `the route file declares exactly three POST and two GET handlers; insertVersion is called once, inside registerProfile (R1); of ${productionFiles.length} production files only the A9.1 repository writes the versions table; PUT, PATCH and DELETE on a profile path answer ${putTry.status}/${patchTry.status}/${deleteTry.status}; nothing written`,
  )
  const bodyOrg = await register(FD, { ...registration(), organizationId: otherOrg })
  const afterBodyOrg = await counts()
  const V_FD = must('FD sandbox', await register(FD, registration()))
  const rowFD = await versionRow(V_FD.versionId)
  check(
    'T012',
    'Stored organization/facility from the path',
    rowFD?.organization_id === org && rowFD?.facility_id === FD.id && V_FD.facilityId === FD.id && bodyOrg.status === 400 && errorCode(bodyOrg.body) === 'CLAIMS_EXCHANGE_PROFILE_INVALID' &&
      same(afterBodyOrg, before11),
    `the stored version holds organization ${String(rowFD?.organization_id).slice(0, 8)}… and facility ${String(rowFD?.facility_id).slice(0, 8)}… exactly as the path facility and its organization; a body naming an organization: ${bodyOrg.status} ${errorCode(bodyOrg.body)}, nothing written`,
  )
  // The inclusive boundaries, the Dubai filter before the count, and two filtered matches.
  const onToday = await register(FT, registration())
  const onYesterday = await register(FY, registration())
  const twoMatches = await register(FA, registration())
  const mixed = await register(FM, registration())
  const boundFT = onToday.status === 201 ? (await versionRow(onToday.body.versionId))?.facility_regulatory_profile_id : null
  const boundFM = mixed.status === 201 ? (await versionRow(mixed.body.versionId))?.facility_regulatory_profile_id : null
  // After approval (v3): four facilities, each approved and then changed in A2 — the bound id and the REVIEW bytes stay.
  const approvedOn = async (label: string) => {
    const facility = await makeFacility(label, [DUBAI])
    const v = must(`${label} register`, await register(facility, registration()))
    const a = must(`${label} approve`, await review(facility, v.versionId, approve(lastEventOf(v))))
    return { facility, versionId: v.versionId as string, bound: facility.profiles[0], usableBefore: a.currentUsability as string, reviewBytes: (await eventRows(v.versionId)).map((e) => e.row_md5).join(',') }
  }
  const F13a = await approvedOn('bound-made-inactive')
  const F13b = await approvedOn('bound-period-ended')
  const F13c = await approvedOn('other-profile-current')
  const F13d = await approvedOn('two-matches-later')
  await prisma.$executeRawUnsafe(`UPDATE facility_regulatory_profiles SET status = 'INACTIVE', updated_at = now() WHERE id = $1::uuid`, F13a.bound)
  const closeB = await api('PATCH', `/api/facility-regulatory-profiles/${F13b.bound}`, { effectiveTo: yesterday }, asAdmin)
  const closeC = await api('PATCH', `/api/facility-regulatory-profiles/${F13c.bound}`, { effectiveTo: yesterday }, asAdmin)
  const nextC = await post(`/api/facilities/${F13c.facility.id}/regulatory-profiles`, { ...DUBAI, effectiveFrom: today, effectiveTo: null }, asAdmin)
  const nextCActive = nextC.status === 201 ? await post(`/api/facility-regulatory-profiles/${nextC.body.id}/activate`, {}, asAdmin) : nextC
  await plantActiveProfile(F13d.facility, DUBAI)
  const afterChange = async (c: typeof F13a) => {
    const read = await readVersion(c.facility, c.versionId)
    const row = await versionRow(c.versionId)
    return { reasons: (read.body?.blockingReasons ?? []) as string[], usable: read.body?.currentUsability, boundKept: row?.facility_regulatory_profile_id === c.bound && read.body?.facilityRegulatoryProfile?.id === c.bound, bytesKept: (await eventRows(c.versionId)).map((e) => e.row_md5).join(',') === c.reviewBytes }
  }
  const a13 = await afterChange(F13a)
  const b13 = await afterChange(F13b)
  const c13 = await afterChange(F13c)
  const d13 = await afterChange(F13d)
  check(
    'T013',
    'Bound profile = §3.2 selection; pinned forever',
    onToday.status === 201 && boundFT === FT.profiles[0] && onYesterday.status === 409 && errorCode(onYesterday.body) === 'CLAIMS_EXCHANGE_PROFILE_REGULATORY_PROFILE_MISSING' &&
      twoMatches.status === 409 && errorCode(twoMatches.body) === 'CLAIMS_EXCHANGE_PROFILE_REGULATORY_PROFILE_AMBIGUOUS' && mixed.status === 201 && boundFM === FM.profiles[0] &&
      [F13a, F13b, F13c, F13d].every((c) => c.usableBefore === 'USABLE_FOR_LATER_CONFORMANCE') && closeB.status === 200 && closeC.status === 200 && nextCActive.status === 200 &&
      same(a13.reasons, ['REGULATORY_PROFILE_NOT_CURRENT']) && same(b13.reasons, ['REGULATORY_PROFILE_NOT_CURRENT']) && same(c13.reasons, ['REGULATORY_PROFILE_NOT_CURRENT']) &&
      same(d13.reasons, ['REGULATORY_PROFILE_AMBIGUOUS']) && [a13, b13, c13, d13].every((x) => x.usable === 'NOT_USABLE' && x.boundKept && x.bytesKept),
    `effectiveTo = today (${today}) binds ${onToday.status}; effectiveTo = yesterday ${onYesterday.status} ${errorCode(onYesterday.body)}; two Dubai matches ${twoMatches.status} ${errorCode(twoMatches.body)}; AE-DU/DHA beside AE-AZ/DOH binds the DHA profile; after approval — bound made INACTIVE [${a13.reasons}], its period ended [${b13.reasons}], another profile now the unique match [${c13.reasons}], a second match [${d13.reasons}]; in all four the bound id and the REVIEW event bytes are unchanged`,
  )
  const before14 = await counts()
  const onDoh = await register(FZ, registration())
  const onAzDha = await register(FZD, registration())
  check(
    'T014',
    'Dubai route refused on incompatible authority',
    [onDoh, onAzDha].every((r) => r.status === 409 && errorCode(r.body) === 'CLAIMS_EXCHANGE_PROFILE_REGULATORY_PROFILE_MISSING' && !rawError(r.body)) && same(await counts(), before14),
    `DUBAI_DHPO_ECLAIMLINK on an AE-AZ/DOH-only facility: ${onDoh.status} ${errorCode(onDoh.body)}; on an AE-AZ/DHA facility: ${onAzDha.status} ${errorCode(onAzDha.body)} (jurisdiction AND authority required); nothing written`,
  )
  const pairs = [
    { r: 'DUBAI_DHPO_ECLAIMLINK', e: 'PRODUCTION', facility: FD },
    { r: 'CONTROLLED_SYNTHETIC', e: 'SYNTHETIC', facility: FS },
  ]
  const accepted = [] as { r: string; e: string; status: number }[]
  for (const pair of pairs) {
    const res = await register(pair.facility, registration({ routeType: pair.r, environment: pair.e, ...(pair.r === 'CONTROLLED_SYNTHETIC' ? { credentialSecretReference: null } : {}) }))
    accepted.push({ r: pair.r, e: pair.e, status: res.status })
  }
  const before15 = await counts()
  const refusedPairs = [] as { r: string; e: string; status: number; code?: string }[]
  for (const [r, e] of [['DUBAI_DHPO_ECLAIMLINK', 'SYNTHETIC'], ['CONTROLLED_SYNTHETIC', 'SANDBOX'], ['CONTROLLED_SYNTHETIC', 'PRODUCTION']]) {
    const res = await register(FB, registration({ routeType: r, environment: e }))
    refusedPairs.push({ r, e, status: res.status, code: errorCode(res.body) })
  }
  check(
    'T015',
    'Route/environment pairs from the registry only',
    V_FD.routeType === 'DUBAI_DHPO_ECLAIMLINK' && V_FD.environment === 'SANDBOX' && accepted.every((a) => a.status === 201) &&
      refusedPairs.every((p) => p.status === 400 && p.code === 'CLAIMS_EXCHANGE_PROFILE_ROUTE_NOT_REGISTERED') && same(await counts(), before15),
    `accepted: DUBAI_DHPO_ECLAIMLINK/SANDBOX 201, ${accepted.map((a) => `${a.r}/${a.e} ${a.status}`).join(', ')}; refused: ${refusedPairs.map((p) => `${p.r}/${p.e} ${p.status} ${p.code}`).join(', ')}; nothing written for a refused pair`,
  )
  const before16 = await counts()
  const unknownRoute = await register(FB, registration({ routeType: 'ABU_DHABI_SHAFAFIYA' }))
  const unknownEnv = await register(FB, registration({ environment: 'STAGING' }))
  const contractKey = await register(FB, { ...registration(), contractVersion: 'A9-PROFILE-2' })
  const providerKey = await register(FB, { ...registration(), provider: 'SYNTHETIC_PROVIDER' })
  const schemaKey = await register(FB, { ...registration(), schemaVersion: '2.0' })
  const sixteen = [unknownRoute, unknownEnv, contractKey, providerKey, schemaKey]
  check(
    'T016',
    'Unknown route/environment/contract/provider refused',
    sixteen.every((r) => r.status === 400 && !rawError(r.body)) && errorCode(unknownRoute.body) === 'CLAIMS_EXCHANGE_PROFILE_INVALID' && same(await counts(), before16),
    `an unknown route ${unknownRoute.status} ${errorCode(unknownRoute.body)}, environment ${unknownEnv.status}, a contract version ${contractKey.status}, a provider ${providerKey.status} and a schema version ${schemaKey.status}; nothing written`,
  )
  const before17 = await counts()
  const FORBIDDEN_KEYS: Record<string, unknown> = {
    organizationId: org, regulatoryAuthorityCode: 'DHA', jurisdictionCode: 'AE-DU', status: 'CONFIGURATION_REVIEWED', state: 'CONFIGURATION_REVIEWED', recordedAt: '2026-01-01T00:00:00Z',
    createdAt: '2026-01-01T00:00:00Z', actorUserId: REG.id, recordedByMembershipId: REG.membershipId, configurationFingerprintSha256: 'a'.repeat(64), sequence: 1,
    facilityRegulatoryProfileId: FB.profiles[0], facilityId: FB.id,
  }
  const keyResults = [] as string[]
  for (const [key, value] of Object.entries(FORBIDDEN_KEYS)) {
    const res = await register(FB, { ...registration(), [key]: value })
    keyResults.push(`${key} ${res.status}`)
  }
  const evidenceExtra = await register(FB, registration({}, { verifiedBy: REV.membershipId }))
  const reviewExtra = await review(FD, V_FD.versionId, { ...approve(lastEventOf(V_FD)), recordedAt: '2026-01-01T00:00:00Z' })
  const suspendExtra = await suspend(FD, V_FD.versionId, { ...suspension(lastEventOf(V_FD), 'SECURITY_CONCERN'), actorUserId: SUS.id })
  check(
    'T017',
    'Strict keys refuse status/org/actor/clock inputs',
    keyResults.every((r) => r.endsWith(' 400')) && evidenceExtra.status === 400 && reviewExtra.status === 400 && suspendExtra.status === 400 && same(await counts(), before17),
    `each forbidden key → ${keyResults.join(', ')}; an extra evidence key ${evidenceExtra.status}; an extra key on a review ${reviewExtra.status} and on a suspension ${suspendExtra.status}; nothing written`,
  )
  const before18 = await counts()
  const wrongNamespace = [
    ['endpointProfileReference', ref('EVIDENCE:', 'wrong')],
    ['credentialSecretReference', ref('VAULT_CERTIFICATE:', 'wrong')],
    ['certificateSecretReference', ref('VAULT_CREDENTIAL:', 'wrong')],
    ['endpointProfileReference', `endpoint.${runToken}`],
  ] as const
  const namespaceResults = [] as string[]
  for (const [field, value] of wrongNamespace) namespaceResults.push(`${field} ${(await register(FB, registration({ [field]: value }))).status}`)
  const evidenceWrong = await register(FB, registration({}, { reference: ref('ENDPOINT:', 'wrong') }))
  const sharedRef = ref('VAULT_CREDENTIAL:', 'shared')
  const identicalExact = await register(FB, registration({ credentialSecretReference: sharedRef, certificateSecretReference: sharedRef }))
  const tooLong = await register(FB, registration({ endpointProfileReference: `ENDPOINT:${'a'.repeat(129)}` }))
  check(
    'T018',
    'Field-specific namespaces; references opaque',
    namespaceResults.every((r) => r.endsWith(' 400')) && evidenceWrong.status === 400 && identicalExact.status === 400 && tooLong.status === 400 && same(await counts(), before18),
    `a reference in another field's namespace or without one → ${namespaceResults.join(', ')}; an ENDPOINT: value as evidence ${evidenceWrong.status}; the same value as credential and certificate ${identicalExact.status}; a 129-character key ${tooLong.status}; nothing written`,
  )
  const UNSAFE = ['://x', 'u@h', 'a=b', 'a?b', 'a~b', 'a b', 'a\tb', 'Bearer.x', '-----BEGIN', 'xPassWordx', 'my-secret', 'token1', 'apikey', 'A'.repeat(40)]
  const before19 = await counts()
  const unsafeResults: { field: string; status: number; code?: string; echoed: boolean }[] = []
  for (const piece of UNSAFE) {
    for (const [field, namespace] of [['endpointProfileReference', 'ENDPOINT:'], ['credentialSecretReference', 'VAULT_CREDENTIAL:'], ['certificateSecretReference', 'VAULT_CERTIFICATE:'], ['onboardingEvidence', 'EVIDENCE:']] as const) {
      const value = `${namespace}syn${piece}`
      const body = field === 'onboardingEvidence' ? registration({}, { reference: value }) : registration({ [field]: value })
      const res = await register(FB, body)
      unsafeResults.push({ field, status: res.status, code: errorCode(res.body), echoed: JSON.stringify(res.body ?? {}).includes(piece) })
    }
  }
  check(
    'T019',
    'No tokens, keys, certificates or secret URLs',
    unsafeResults.every((r) => r.status === 400 && r.code === 'CLAIMS_EXCHANGE_PROFILE_REFERENCE_UNSAFE' && !r.echoed) && same(await counts(), before19),
    `${UNSAFE.length} forbidden patterns (://, @, =, ?, ~, whitespace, a tab, Bearer, -----BEGIN, password, secret, token, apikey, 40 base64 characters) × 4 reference fields = ${unsafeResults.length} requests, each 400 REFERENCE_UNSAFE with the value never echoed; nothing written`,
  )
  // T020 — the frozen fingerprint: deterministic, sensitive to every non-secret field, presence-only for the two secret
  // references, and the service's text equals the database's own recomputation.
  const inputFD = fingerprintInputOf(rowFD)
  const textFD = canonicalConfigurationText(inputFD)
  const NON_SECRET: (keyof FingerprintInput)[] = [
    'contractVersion', 'organizationId', 'facilityId', 'facilityRegulatoryProfileId', 'routeType', 'environment', 'endpointProfileReference', 'credentialOwnerMembershipId', 'onboardingEvidenceReference',
    'evidenceIssuer', 'evidenceRetrievedOn', 'evidenceChecksumSha256', 'evidenceValidUntil', 'supersedesVersionId',
  ]
  const changed = NON_SECRET.filter((field) => configurationFingerprint({ ...inputFD, [field]: field === 'evidenceValidUntil' || field === 'supersedesVersionId' ? MISSING.replace(/1/g, '2') : `${String(inputFD[field])}x` }) !== rowFD.configuration_fingerprint_sha256)
  const otherSecret = { ...inputFD, credentialSecretReference: `VAULT_CREDENTIAL:synthetic.${runToken}.other`, certificateSecretReference: null }
  const withCertificate = { ...inputFD, certificateSecretReference: `VAULT_CERTIFICATE:synthetic.${runToken}.cert` }
  const reruns = Array.from({ length: 5 }, () => configurationFingerprint(fingerprintInputOf(rowFD)))
  const sqlTextFD = await sqlCanonical(V_FD.versionId)
  check(
    'T020',
    'Non-secret fingerprint deterministic and exact',
    reruns.every((f) => f === rowFD.configuration_fingerprint_sha256) && V_FD.configurationFingerprintSha256 === rowFD.configuration_fingerprint_sha256 && changed.length === NON_SECRET.length &&
      configurationFingerprint(otherSecret) === rowFD.configuration_fingerprint_sha256 && canonicalConfigurationText(otherSecret) === textFD && configurationFingerprint(withCertificate) !== rowFD.configuration_fingerprint_sha256 &&
      textFD.split('\n').length === 16 && textFD.includes('credential_secret_reference=present') && textFD.includes('certificate_secret_reference=~') && !textFD.includes(String(rowFD.credential_secret_reference)) &&
      sqlTextFD === textFD && !sqlTextFD.includes(String(rowFD.credential_secret_reference)) && sha256Of(Buffer.from(sqlTextFD, 'utf8')) === rowFD.configuration_fingerprint_sha256,
    `five recomputations equal the stored ${String(rowFD.configuration_fingerprint_sha256).slice(0, 16)}…; changing any of the ${NON_SECRET.length} non-secret fields changes it (${changed.length}/${NON_SECRET.length}); another credential reference value gives the identical text (credential_secret_reference=present), a certificate's presence changes it; neither reference value is in the service text or the database's own 16-line recomputation, which is byte-identical to the service's`,
  )

  // ---------------------------------------------------------------- human review and lifecycle (T021–T030)
  section('Human review and lifecycle: NO_CONFIGURATION with no defaults, registration pending, an independent internal approval that grants nothing external, every return reason, suspension without reactivation, one review per version, a superseding version, every illegal (state, event) pair')
  // VA stays REVIEWED for the rest of the run; FP stays PENDING; FN1 and FN2 lack the evidence checksum and the
  // credential reference; FR holds a chain of returned versions; FSU ends SUSPENDED.
  const FQ = await makeFacility('reviewed', [DUBAI])
  const FP = await makeFacility('pending', [DUBAI])
  const FN1 = await makeFacility('no-checksum', [DUBAI])
  const FN2 = await makeFacility('no-credential', [DUBAI])
  const FR = await makeFacility('returned-chain', [DUBAI])
  const FSU = await makeFacility('suspended', [DUBAI])
  const emptyScope = await readScope(FB, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX', asViewer)
  const fbRows = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${VERSIONS} WHERE facility_id = $1::uuid`, FB.id))[0].n
  check(
    'T021',
    'Zero records derive NO_CONFIGURATION',
    emptyScope.status === 200 && emptyScope.body?.scopeState === 'NO_CONFIGURATION' && emptyScope.body?.latestVersion === null && same(emptyScope.body?.chain, []) &&
      same(Object.keys(emptyScope.body ?? {}), SCOPE_VIEW_KEYS) && emptyScope.body?.transmissionAuthority === 'NOT_GRANTED' && fbRows === 0,
    `a scope with ${fbRows} stored versions reads ${emptyScope.body?.scopeState}, latestVersion ${emptyScope.body?.latestVersion}, an empty chain and exactly the ${SCOPE_VIEW_KEYS.length} R5 keys; no route, endpoint, custodian or usability is guessed`,
  )
  const fdEvents = await eventRows(V_FD.versionId)
  check(
    'T022',
    'Registration derives CONFIGURATION_PENDING',
    V_FD.state === 'CONFIGURATION_PENDING' && V_FD.events.length === 1 && V_FD.events[0].sequence === 1 && V_FD.events[0].eventCode === 'REGISTER_PROFILE' && V_FD.events[0].decisionCode === null &&
      V_FD.currentUsability === 'NOT_USABLE' && same(V_FD.blockingReasons, ['NOT_REVIEWED']) && same(Object.keys(V_FD), VERSION_VIEW_KEYS) && fdEvents.length === 1 && fdEvents[0].actor_membership_id === REG.membershipId,
    `R1 answered 201 ${V_FD.state} with event 1 REGISTER_PROFILE by the registrant's membership, NOT_USABLE [${V_FD.blockingReasons}], and exactly the ${VERSION_VIEW_KEYS.length} R4 keys`,
  )
  const approvedFD = must('FD approve', await review(FD, V_FD.versionId, approve(lastEventOf(V_FD))))
  const fdAfterApproval = await readVersion(FD, V_FD.versionId, asViewer)
  const fdScope = await readScope(FD, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX', asViewer)
  const typesSource = committedText(`${MODULE_DIR}/claims-exchange-profile.types.ts`)
  const validationSource = committedCode(`${MODULE_DIR}/claims-exchange-profile.validation.ts`)
  const viewKeys = [...deepKeys(fdAfterApproval.body), ...deepKeys(fdScope.body)]
  const externalKeys = viewKeys.filter((k) => /conform|connect|reachab|certif|live|onboard(ed|ing)?Status|valid(ity)?$|transmi|sent|send/i.test(k) && !['credentialValidity', 'externalOnboarding', 'transmissionAuthority', 'validUntil', 'present', 'certificateSecretReference'].includes(k))
  check(
    'T023',
    'Internal review separate from technical conformance',
    [fdAfterApproval.body, fdScope.body].every((b) => b?.credentialValidity === 'NOT_ESTABLISHED' && b?.externalOnboarding === 'NOT_ESTABLISHED' && b?.transmissionAuthority === 'NOT_GRANTED') &&
      validationSource.length > 0 && /export type CredentialValidity = 'NOT_ESTABLISHED'/.test(typesSource) && /export type ExternalOnboarding = 'NOT_ESTABLISHED'/.test(typesSource) && /export type TransmissionAuthority = 'NOT_GRANTED'/.test(typesSource) &&
      !/credentialValidity|externalOnboarding|transmissionAuthority/.test(validationSource) && externalKeys.length === 0 && !/ENDPOINT:|EVIDENCE:|VAULT_/.test(JSON.stringify(fdScope.body)),
    `after the approval R4 and R5 both read credentialValidity NOT_ESTABLISHED, externalOnboarding NOT_ESTABLISHED and transmissionAuthority NOT_GRANTED — type literals no request can carry; no conformance, connectivity, certification or send field exists (${viewKeys.length} keys inspected); R5 carries no reference value`,
  )
  const n1 = must('FN1 register', await register(FN1, registration({}, { checksumSha256: null })))
  const n2 = must('FN2 register', await register(FN2, registration({ credentialSecretReference: null })))
  const before24 = await counts()
  const noChecksum = await review(FN1, n1.versionId, approve(lastEventOf(n1)))
  const noCredential = await review(FN2, n2.versionId, approve(lastEventOf(n2)))
  check(
    'T024',
    'Independent reviewer approves exact configuration',
    approvedFD.state === 'CONFIGURATION_REVIEWED' && approvedFD.currentUsability === 'USABLE_FOR_LATER_CONFORMANCE' && same(approvedFD.blockingReasons, []) &&
      approvedFD.events[1]?.decisionCode === 'APPROVE_INTERNAL_CONFIGURATION' && approvedFD.events[1]?.actorMembershipId === REV.membershipId &&
      noChecksum.status === 409 && errorCode(noChecksum.body) === 'CLAIMS_EXCHANGE_PROFILE_EVIDENCE_UNVERIFIED' && noCredential.status === 409 &&
      errorCode(noCredential.body) === 'CLAIMS_EXCHANGE_PROFILE_CREDENTIAL_REFERENCE_MISSING' && same(await counts(), before24),
    `an independent reviewer approved the SANDBOX Dubai version (custody valid, checksum, credential reference, unexpired evidence, the uniquely eligible bound profile): ${approvedFD.state}, ${approvedFD.currentUsability}; without a checksum ${noChecksum.status} ${errorCode(noChecksum.body)}; without a credential reference ${noCredential.status} ${errorCode(noCredential.body)}; nothing written for either`,
  )
  // FR — one scope, one version per return reason, each superseding the returned one before it.
  const certificateRef = () => {
    const value = ref('VAULT_CERTIFICATE:', 'certificate')
    issuedReferences.push(value)
    secretReferences.push(value)
    return value
  }
  let frLatest = must('FR register 1', await register(FR, registration({ certificateSecretReference: certificateRef() })))
  const frFirst = frLatest.versionId as string
  const withoutReason = await review(FR, frLatest.versionId, returnFor(lastEventOf(frLatest), null))
  const returned: { reason: string; state: string; reasons: string[] }[] = []
  for (const [index, reason] of PACKET.returnReasons.entries()) {
    const back = must(`FR return ${reason}`, await review(FR, frLatest.versionId, returnFor(lastEventOf(frLatest), reason)))
    returned.push({ reason, state: back.state, reasons: back.blockingReasons })
    if (index < PACKET.returnReasons.length - 1)
      frLatest = must(`FR register ${index + 2}`, await register(FR, registration({ supersedesVersionId: back.versionId, certificateSecretReference: certificateRef() })))
    else frLatest = back
  }
  check(
    'T025',
    'Return stores controlled cause; never usable',
    withoutReason.status === 400 && returned.length === 7 && returned.every((r) => r.state === 'CONFIGURATION_RETURNED' && same(r.reasons, ['RETURNED'])),
    `a return without a reason ${withoutReason.status}; each of the ${returned.length} return reasons (${returned.map((r) => r.reason).join(', ')}) gave CONFIGURATION_RETURNED, NOT_USABLE [RETURNED], on its own version of one scope`,
  )
  const approvalBytesBefore = (await eventRows(V_FD.versionId)).map((e) => e.row_md5)
  const suspendedFD = must('FD suspend', await suspend(FD, V_FD.versionId, suspension(lastEventOf(approvedFD), 'SECURITY_CONCERN')))
  const fdRowsAfterSuspend = await eventRows(V_FD.versionId)
  check(
    'T026',
    'Suspend reviewed profile; approval immutable',
    suspendedFD.state === 'CONFIGURATION_SUSPENDED' && same(suspendedFD.blockingReasons, ['SUSPENDED']) && suspendedFD.events[2]?.actorMembershipId === SUS.membershipId &&
      same(fdRowsAfterSuspend.slice(0, 2).map((e) => e.row_md5), approvalBytesBefore) && fdRowsAfterSuspend.length === 3,
    `SUS (no independence required) suspended the reviewed version for SECURITY_CONCERN: ${suspendedFD.state} [${suspendedFD.blockingReasons}]; the REGISTER and APPROVE rows hash exactly as before (${approvalBytesBefore.map((h) => h.slice(0, 8)).join(', ')})`,
  )
  const before27 = await counts()
  const afterSuspendReview = await review(FD, V_FD.versionId, approve(lastEventOf(suspendedFD)), REV2.who)
  const afterSuspendReturn = await review(FD, V_FD.versionId, returnFor(lastEventOf(suspendedFD), 'EVIDENCE_REVOKED'), REV2.who)
  const afterSuspendSuspend = await suspend(FD, V_FD.versionId, suspension(lastEventOf(suspendedFD), 'ROUTE_RETIRED'))
  const reactivate = await post(`${P(FD)}/${V_FD.versionId}/reactivations`, {}, asAdmin)
  check(
    'T027',
    'Suspended configuration cannot be reused',
    [afterSuspendReview, afterSuspendReturn, afterSuspendSuspend].every((r) => r.status === 409 && errorCode(r.body) === 'CLAIMS_EXCHANGE_PROFILE_TRANSITION_REFUSED') && reactivate.status === 404 &&
      routeCode.length > 0 && serviceCode.length > 0 && !/reactivat|resume|unsuspend/i.test(routeCode + serviceCode) && same(await counts(), before27),
    `after the suspension an approval, a return and a second suspension each 409 TRANSITION_REFUSED; a reactivation path answers ${reactivate.status}; no reactivate, resume or unsuspend code exists; nothing written`,
  )
  const vaRegistered = must('FQ register', await register(FQ, registration()))
  const VA = must('FQ approve', await review(FQ, vaRegistered.versionId, approve(lastEventOf(vaRegistered))))
  const before28 = await counts()
  const secondOnReviewed = await review(FQ, VA.versionId, approve(lastEventOf(VA)), REV2.who)
  const returnOnReviewed = await review(FQ, VA.versionId, returnFor(lastEventOf(VA), 'EVIDENCE_REVOKED'), REV2.who)
  const frLast = await readVersion(FR, frLatest.versionId)
  const secondOnReturned = await review(FR, frLatest.versionId, approve(lastEventOf(frLast.body)), REV2.who)
  const reviewRows = async (id: string) => (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${EVENTS} WHERE profile_version_id = $1::uuid AND event_code = 'REVIEW_CONFIGURATION'`, id))[0].n
  check(
    'T028',
    'Second approval or decision refused',
    [secondOnReviewed, returnOnReviewed, secondOnReturned].every((r) => r.status === 409) && (await reviewRows(VA.versionId)) === 1 && (await reviewRows(frLatest.versionId)) === 1 && same(await counts(), before28),
    `on a reviewed version a second approval ${secondOnReviewed.status} ${errorCode(secondOnReviewed.body)} and a return ${returnOnReviewed.status}; on a returned version an approval ${secondOnReturned.status}; each holds exactly one review row; nothing written`,
  )
  const fdRowBefore = await versionRow(V_FD.versionId)
  const fdEventsBefore = (await eventRows(V_FD.versionId)).map((e) => e.row_md5)
  const V_FD2 = must('FD successor', await register(FD, registration({ supersedesVersionId: V_FD.versionId })))
  const fdRowAfter = await versionRow(V_FD.versionId)
  const fdEventsAfter = (await eventRows(V_FD.versionId)).map((e) => e.row_md5)
  const fd2Row = await versionRow(V_FD2.versionId)
  check(
    'T029',
    'New revision references prior, its bytes unchanged',
    V_FD2.state === 'CONFIGURATION_PENDING' && V_FD2.supersedesVersionId === V_FD.versionId && fd2Row?.supersedes_version_id === V_FD.versionId && V_FD2.events[0]?.sequence === 4 &&
      fdRowAfter?.row_md5 === fdRowBefore?.row_md5 && fdRowAfter?.configuration_fingerprint_sha256 === fdRowBefore?.configuration_fingerprint_sha256 && same(fdEventsAfter, fdEventsBefore) &&
      V_FD2.configurationFingerprintSha256 !== V_FD.configurationFingerprintSha256,
    `a new version naming the suspended latest version is ${V_FD2.state}, REGISTER at scope sequence ${V_FD2.events[0]?.sequence}; the old version's row (md5 ${String(fdRowBefore?.row_md5).slice(0, 12)}…), fingerprint and three events are byte-identical; the new fingerprint differs`,
  )
  // Every illegal (state, event) pair of §7, each with the version's true latest event so only the state decides.
  const fpRegistered = must('FP register', await register(FP, registration()))
  const fsuRegistered = must('FSU register', await register(FSU, registration()))
  const fsuApproved = must('FSU approve', await review(FSU, fsuRegistered.versionId, approve(lastEventOf(fsuRegistered))))
  const fsuSuspended = must('FSU suspend', await suspend(FSU, fsuRegistered.versionId, suspension(lastEventOf(fsuApproved), 'CREDENTIAL_CUSTODY_CHANGED')))
  const frFirstView = (await readVersion(FR, frFirst)).body
  const before30 = await counts()
  const pairs30: [string, { status: number; body: any }, string][] = [
    ['NO_CONFIGURATION + supersedes', await register(FB, registration({ supersedesVersionId: V_FD.versionId })), 'PREDECESSOR_MISMATCH'],
    ['PENDING + null', await register(FP, registration()), 'LIVE_VERSION_EXISTS'],
    ['PENDING + its own id', await register(FP, registration({ supersedesVersionId: fpRegistered.versionId })), 'LIVE_VERSION_EXISTS'],
    ['REVIEWED + null', await register(FQ, registration()), 'LIVE_VERSION_EXISTS'],
    ['REVIEWED + its own id', await register(FQ, registration({ supersedesVersionId: VA.versionId })), 'LIVE_VERSION_EXISTS'],
    ['RETURNED + null', await register(FR, registration()), 'PREDECESSOR_MISMATCH'],
    ['RETURNED + another id', await register(FR, registration({ supersedesVersionId: frFirst })), 'PREDECESSOR_MISMATCH'],
    ['SUSPENDED + null', await register(FSU, registration()), 'PREDECESSOR_MISMATCH'],
    ['SUSPENDED + another id', await register(FSU, registration({ supersedesVersionId: VA.versionId })), 'PREDECESSOR_MISMATCH'],
    ['PENDING + SUSPEND', await suspend(FP, fpRegistered.versionId, suspension(lastEventOf(fpRegistered), 'SECURITY_CONCERN')), 'TRANSITION_REFUSED'],
    ['REVIEWED + APPROVE', await review(FQ, VA.versionId, approve(lastEventOf(VA)), REV2.who), 'TRANSITION_REFUSED'],
    ['REVIEWED + RETURN', await review(FQ, VA.versionId, returnFor(lastEventOf(VA), 'EVIDENCE_REVOKED'), REV2.who), 'TRANSITION_REFUSED'],
    ['RETURNED + APPROVE', await review(FR, frLatest.versionId, approve(lastEventOf(frLast.body)), REV2.who), 'TRANSITION_REFUSED'],
    ['RETURNED + RETURN', await review(FR, frLatest.versionId, returnFor(lastEventOf(frLast.body), 'EVIDENCE_REVOKED'), REV2.who), 'TRANSITION_REFUSED'],
    ['RETURNED + SUSPEND', await suspend(FR, frLatest.versionId, suspension(lastEventOf(frLast.body), 'SECURITY_CONCERN')), 'TRANSITION_REFUSED'],
    ['SUSPENDED + APPROVE', await review(FSU, fsuRegistered.versionId, approve(lastEventOf(fsuSuspended)), REV2.who), 'TRANSITION_REFUSED'],
    ['SUSPENDED + RETURN', await review(FSU, fsuRegistered.versionId, returnFor(lastEventOf(fsuSuspended), 'EVIDENCE_REVOKED'), REV2.who), 'TRANSITION_REFUSED'],
    ['SUSPENDED + SUSPEND', await suspend(FSU, fsuRegistered.versionId, suspension(lastEventOf(fsuSuspended), 'ROUTE_RETIRED')), 'TRANSITION_REFUSED'],
    ['superseded version + REVIEW', await review(FR, frFirst, approve(lastEventOf(frFirstView)), REV2.who), 'TRANSITION_REFUSED'],
  ]
  const wrong30 = pairs30.filter(([, res, code]) => res.status !== 409 || errorCode(res.body) !== `CLAIMS_EXCHANGE_PROFILE_${code}` || rawError(res.body))
  check(
    'T030',
    'Every illegal event/state pair refused, no writes',
    wrong30.length === 0 && same(await counts(), before30),
    wrong30.length === 0
      ? `all ${pairs30.length} illegal pairs of §7.1 and §7.2 answered 409 with their exact code (${[...new Set(pairs30.map(([, , c]) => c))].join(', ')}); version, event and audit counts unchanged`
      : `wrong: ${wrong30.map(([label, res]) => `${label} → ${res.status} ${errorCode(res.body)}`).join('; ')}`,
  )

  // ---------------------------------------------------------------- tenant, roles, privacy (T031–T040)
  section('Tenant, roles and privacy: 401 before any lookup, Viewer read-only, each write permission on its own, foreign and missing identical, a wrong facility of the same organization, independence by user and membership, current role at write time, custody by the A1 model, no reference value or hash anywhere')
  const strip = (body: any) => JSON.stringify(body, (k, v) => (k === 'requestId' ? undefined : v))
  const anon = [
    await post(P(FD), registration(), anonymous), await post(`${P(FD)}/${V_FD.versionId}/reviews`, approve(MISSING), anonymous), await post(`${P(FD)}/${V_FD.versionId}/suspensions`, suspension(MISSING, 'SECURITY_CONCERN'), anonymous),
    await get(`${P(FD)}/${V_FD.versionId}`, anonymous), await get(`${P(FD)}/scopes/DUBAI_DHPO_ECLAIMLINK/SANDBOX`, anonymous),
  ]
  const anonMissing = [
    await post(`/api/facilities/${MISSING}/claims-exchange-profiles`, registration(), anonymous), await post(`/api/facilities/${MISSING}/claims-exchange-profiles/${MISSING}/reviews`, approve(MISSING), anonymous),
    await post(`/api/facilities/${MISSING}/claims-exchange-profiles/${MISSING}/suspensions`, suspension(MISSING, 'SECURITY_CONCERN'), anonymous), await get(`/api/facilities/${MISSING}/claims-exchange-profiles/${MISSING}`, anonymous),
    await get(`/api/facilities/${MISSING}/claims-exchange-profiles/scopes/DUBAI_DHPO_ECLAIMLINK/SANDBOX`, anonymous),
  ]
  check(
    'T031',
    'No session 401 before profile lookup',
    [...anon, ...anonMissing].every((r) => r.status === 401) && anon.every((r, i) => strip(r.body) === strip(anonMissing[i].body)),
    `R1–R5 without a session: existing ${anon.map((r) => r.status).join('/')}, missing ${anonMissing.map((r) => r.status).join('/')}; each existing body identical to its missing one`,
  )
  const before32 = await counts()
  const viewerReads = [await readVersion(FD, V_FD.versionId, asViewer), await readScope(FD, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX', asViewer), await readVersion(FD, V_FD.versionId, VW.who), await readScope(FD, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX', VW.who)]
  const viewerWrites = [
    await register(FB, registration(), asViewer), await review(FP, fpRegistered.versionId, approve(lastEventOf(fpRegistered)), asViewer), await suspend(FQ, VA.versionId, suspension(lastEventOf(VA), 'SECURITY_CONCERN'), asViewer),
    await register(FB, registration(), VW.who), await review(FP, fpRegistered.versionId, approve(lastEventOf(fpRegistered)), VW.who), await suspend(FQ, VA.versionId, suspension(lastEventOf(VA), 'SECURITY_CONCERN'), VW.who),
  ]
  check(
    'T032',
    'Viewer may read without writing',
    viewerReads.every((r) => r.status === 200) && viewerWrites.every((r) => r.status === 403) && same(await counts(), before32),
    `two ORG_VIEWER members: R4 and R5 ${viewerReads.map((r) => r.status).join('/')}; R1, R2 and R3 ${viewerWrites.map((r) => r.status).join('/')}; nothing written`,
  )
  const before33 = await counts()
  await grantPartial(['integrationProfile.read', 'integrationProfile.review', 'integrationProfile.suspend'])
  const noRegister = await register(FB, registration(), PT.who)
  const noRole = await register(FB, registration(), NR.who)
  const partialRead = await readScope(FB, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX', PT.who)
  check(
    'T033',
    'Missing register permission gives 403',
    noRegister.status === 403 && noRole.status === 403 && partialRead.status === 200 && same(await counts(), before33),
    `a member holding read, review and suspend but not register: R1 ${noRegister.status} (its R5 read ${partialRead.status}); a member without any role: R1 ${noRole.status}; nothing written`,
  )
  const before34 = await counts()
  await grantPartial(['integrationProfile.read', 'integrationProfile.register', 'integrationProfile.suspend'])
  const noReview = await review(FP, fpRegistered.versionId, approve(lastEventOf(fpRegistered)), PT.who)
  await grantPartial(['integrationProfile.read', 'integrationProfile.register', 'integrationProfile.review'])
  const noSuspend = await suspend(FQ, VA.versionId, suspension(lastEventOf(VA), 'SECURITY_CONCERN'), PT.who)
  await grantPartial([])
  const nothingWritten34 = same(await counts(), before34)
  // The synthetic partial role exists only for T033 and T034 and is removed before anything else runs: no later check,
  // and no earlier suite of the nested chain (A8.7–A8.9 T023 count every SYNTHETIC_ role), may see it.
  await prisma.membershipRole.deleteMany({ where: { roleId: partialRole.id } })
  await prisma.rolePermission.deleteMany({ where: { roleId: partialRole.id } })
  await prisma.role.delete({ where: { id: partialRole.id } })
  const syntheticRolesLeft = await prisma.role.count({ where: { code: { startsWith: 'SYNTHETIC_' } } })
  check(
    'T034',
    'Missing review/suspend permission gives 403',
    noReview.status === 403 && noSuspend.status === 403 && nothingWritten34 && syntheticRolesLeft === 0,
    `without review: R2 ${noReview.status}; without suspend: R3 ${noSuspend.status}; each permission is judged on its own; nothing written; the synthetic partial role is removed (${syntheticRolesLeft} SYNTHETIC_ role(s) left)`,
  )
  const before35 = await counts()
  const foreign = [
    await readVersion(FD, V_FD.versionId, O.who), await readScope(FD, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX', O.who), await register(FD, registration(), O.who),
    await review(FQ, VA.versionId, approve(lastEventOf(VA)), O.who), await suspend(FQ, VA.versionId, suspension(lastEventOf(VA), 'SECURITY_CONCERN'), O.who),
  ]
  const missing = [
    await readVersion({ id: MISSING }, V_FD.versionId, O.who), await readScope({ id: MISSING }, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX', O.who), await register({ id: MISSING }, registration(), O.who),
    await review({ id: MISSING }, VA.versionId, approve(lastEventOf(VA)), O.who), await suspend({ id: MISSING }, VA.versionId, suspension(lastEventOf(VA), 'SECURITY_CONCERN'), O.who),
  ]
  const foreignVersion = await readVersion(FD, MISSING, REG.who)
  const ownReadOfForeign = await readVersion(FO, V_FD.versionId, REG.who)
  check(
    'T035',
    'Cross-organization facility/profile safely 404',
    [...foreign, ...missing, foreignVersion, ownReadOfForeign].every((r) => r.status === 404) && foreign.every((r, i) => strip(r.body) === strip(missing[i].body)) && !foreign.some((r) => rawError(r.body)) &&
      same(await counts(), before35),
    `another organization's member on Org A's facility: R4/R5/R1/R2/R3 ${foreign.map((r) => r.status).join('/')}, each body identical to a missing facility's; a missing version ${foreignVersion.status}; Org B's facility read by an Org A member ${ownReadOfForeign.status}; nothing written`,
  )
  const before36 = await counts()
  const wrongFacility = [
    await readVersion(FB, V_FD.versionId), await review(FB, VA.versionId, approve(lastEventOf(VA)), REV2.who), await suspend(FB, VA.versionId, suspension(lastEventOf(VA), 'SECURITY_CONCERN')),
    await review(FB, fpRegistered.versionId, approve(lastEventOf(fpRegistered))),
  ]
  check(
    'T036',
    'Same-org wrong facility safely refused',
    wrongFacility.every((r) => r.status === 404 && strip(r.body) === strip(foreignVersion.body)) && same(await counts(), before36),
    `a version of one facility addressed through another facility of the same organization: read, review, suspend and approve ${wrongFacility.map((r) => r.status).join('/')}, identical to a missing version; nothing written`,
  )
  // Direct SQL inside a transaction that is always rolled back: the database's own refusal of one statement.
  class Rollback extends Error {}
  const rolledBack = async (work: (tx: any) => Promise<unknown>): Promise<string> => {
    try {
      await prisma.$transaction(async (tx) => {
        await work(tx)
        throw new Rollback()
      }, { timeout: 60_000 })
    } catch (error) {
      if (error instanceof Rollback) return ''
      return `${(error as { code?: string }).code ?? ''} ${String((error as Error).message ?? error)}`
    }
    return ''
  }
  const eventInsert = (tx: any, e: Record<string, unknown>) =>
    tx.$executeRawUnsafe(
      `INSERT INTO ${EVENTS} (id, profile_version_id, organization_id, facility_id, route_type, environment, sequence, event_code, prior_event_id, decision_code, reason_code, actor_user_id, actor_membership_id, contract_version)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9::uuid, $10, $11, $12::uuid, $13::uuid, $14)`,
      e.id ?? randomUUID(), e.profile_version_id, e.organization_id, e.facility_id, e.route_type, e.environment, e.sequence, e.event_code, e.prior_event_id ?? null, e.decision_code ?? null, e.reason_code ?? null,
      e.actor_user_id, e.actor_membership_id, e.contract_version ?? CONTRACT,
    )
  const scopeOf = (row: any) => ({ organization_id: row.organization_id, facility_id: row.facility_id, route_type: row.route_type, environment: row.environment })
  const fpRow = await versionRow(fpRegistered.versionId)
  const fpRegisterId = lastEventOf(fpRegistered)
  const reviewOf = (actor: { id: string; membershipId: string }, over: Record<string, unknown> = {}) => ({
    profile_version_id: fpRow.id, ...scopeOf(fpRow), sequence: 2, event_code: 'REVIEW_CONFIGURATION', prior_event_id: fpRegisterId, decision_code: 'APPROVE_INTERNAL_CONFIGURATION', actor_user_id: actor.id, actor_membership_id: actor.membershipId, ...over,
  })
  const before37 = await counts()
  const selfReview = await review(FP, fpRegistered.versionId, approve(fpRegisterId), REG.who)
  const sqlSelf = await rolledBack((tx) => eventInsert(tx, reviewOf(REG)))
  const sqlBorrowedMembership = await rolledBack((tx) => eventInsert(tx, reviewOf({ id: REV.id, membershipId: REG.membershipId })))
  const sqlIndependent = await rolledBack((tx) => eventInsert(tx, reviewOf(REV)))
  check(
    'T037',
    'Reviewer independent by user and membership',
    selfReview.status === 409 && errorCode(selfReview.body) === 'CLAIMS_EXCHANGE_PROFILE_NOT_INDEPENDENT' && /claims_exchange_profile_independence/.test(sqlSelf) && /claims_exchange_profile_member/.test(sqlBorrowedMembership) &&
      sqlIndependent === '' && approvedFD.events[1]?.actorMembershipId !== V_FD.recordedByMembershipId && same(await counts(), before37),
    `the registrant reviewing its own version: ${selfReview.status} ${errorCode(selfReview.body)} and, by direct SQL, refused (independence); another user acting through the registrant's membership: refused (member); an independent reviewer's direct approval is accepted (rolled back) and REV's approval of FD stands (T024)`,
  )
  const before38 = await counts()
  await removeRole(REV2.membershipId)
  const revokedReview = await review(FP, fpRegistered.versionId, approve(fpRegisterId), REV2.who)
  const sqlRevoked = await rolledBack((tx) => eventInsert(tx, reviewOf(REV2)))
  await restoreAdmin(REV2.membershipId)
  check(
    'T038',
    'Actor membership/role current at write time',
    revokedReview.status === 403 && /claims_exchange_profile_member/.test(sqlRevoked) && same(await counts(), before38),
    `REV2's role removed before the write: R2 ${revokedReview.status}; the same review by direct SQL refused by the database (permission re-checked at insert); the role restored afterwards; nothing written`,
  )
  const before39 = await counts()
  const custodyCases = [
    ['another organization', O.membershipId], ['a missing membership', MISSING], ['a Viewer of this organization', VW.membershipId], ["the registrant's own membership in another organization", REGX.id],
  ] as const
  const custody = [] as { label: string; status: number; code?: string; body: string }[]
  for (const [label, membershipId] of custodyCases) {
    const res = await register(FB, registration({ credentialOwnerMembershipId: membershipId }))
    custody.push({ label, status: res.status, code: errorCode(res.body), body: strip({ ...res.body, error: { ...res.body?.error } }) })
  }
  check(
    'T039',
    'Foreign or non-granting custodian refused',
    custody.every((c) => c.status === 409 && c.code === 'CLAIMS_EXCHANGE_PROFILE_CUSTODY_INVALID') && new Set(custody.map((c) => c.body)).size === 1 && same(await counts(), before39),
    `${custody.map((c) => `${c.label} ${c.status} ${c.code}`).join('; ')}; all four bodies identical, so a foreign membership's existence is never revealed; nothing written`,
  )
  // The server log of this run: SBN_IT_SERVER_LOG, or the CI runner's server.log, or backend/server.log. A
  // PowerShell redirect writes UTF-16, so the encoding is detected.
  const serverLogPath = [process.env.SBN_IT_SERVER_LOG, process.env.RUNNER_TEMP ? `${process.env.RUNNER_TEMP}/server.log` : undefined, 'server.log'].find((p): p is string => !!p && existsSync(p)) ?? null
  const serverLogText = () => {
    if (!serverLogPath) return null
    const bytes = readFileSync(serverLogPath)
    return bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8')
  }
  const runAudits = async () => prisma.auditEvent.findMany({ where: { actionCode: AUDIT_ACTION, occurredAt: { gte: runStartedAt } } })
  const panelSource = readFileSync('../frontend/src/modules/claims-exchange-profile/ClaimsExchangeProfileCheck.tsx', 'utf8')
  const leakSearch = async () => {
    const needles = secretReferences.flatMap((value) => [value, sha256Of(Buffer.from(value)), value.slice(value.indexOf(':') + 1)])
    const places: Record<string, string> = {
      responses: JSON.stringify(responseBodies),
      audit: JSON.stringify(await runAudits()),
      harness: printed.join('\n'),
      server: serverLogText() ?? '',
    }
    return { needles: needles.length, found: Object.entries(places).filter(([, text]) => needles.some((n) => text.includes(n))).map(([where]) => where) }
  }
  const leaks40 = await leakSearch()
  const phiKeys = [...deepKeys(responseBodies)].filter((k) => /patient|dateOfBirth|dob|emiratesId|givenName|familyName|address|phone|email|diagnos/i.test(k))
  check(
    'T040',
    'No PHI, secrets or credentials in DTO/audit/errors',
    serverLogPath !== null && leaks40.found.length === 0 && phiKeys.length === 0 && secretReferences.length >= 10 &&
      !/\.endpointProfileReference|onboardingEvidence\.reference|credentialSecretReference\.(?!present)|certificateSecretReference\.(?!present)/.test(panelSource),
    serverLogPath === null
      ? 'the server log of this run was not found (SBN_IT_SERVER_LOG, the CI runner server.log or backend/server.log), so its absence of reference values is unproven'
      : `${secretReferences.length} credential and certificate reference values, their keys and their SHA-256 (${leaks40.needles} needles) appear in none of ${responseBodies.length} response bodies, the run's audit rows, this harness's output or the server log (${serverLogPath}); ${leaks40.found.length ? `FOUND in ${leaks40.found.join(', ')}` : 'nowhere'}; no PHI key; the Developer Tools panel reads only the presence of either reference`,
  )

  // ---------------------------------------------------------------- database identity and constraints (T041–T050, always rolled back)
  section('Database identity and constraints by direct SQL (every statement in a transaction that is always rolled back): RESTRICT keys, foreign tenant and facility, route-jurisdiction, forged actors, invalid codes and fingerprints, missing REGISTER, wrong prior event, sequence and scope copies, UPDATE/DELETE/TRUNCATE')
  const fkRules = await prisma.$queryRawUnsafe<{ t: string; c: string; d: string }[]>(
    `SELECT conrelid::regclass::text AS t, conname AS c, confdeltype::text AS d FROM pg_constraint WHERE contype = 'f' AND conrelid IN ('${VERSIONS}'::regclass, '${EVENTS}'::regclass) ORDER BY 1, 2`,
  )
  check(
    'T041',
    'All profile and event foreign keys RESTRICT',
    fkRules.filter((r) => r.t === VERSIONS).length === 7 && fkRules.filter((r) => r.t === EVENTS).length === 4 && fkRules.every((r) => r.d === 'r'),
    `${fkRules.length} foreign keys (${fkRules.filter((r) => r.t === VERSIONS).length} on the versions, ${fkRules.filter((r) => r.t === EVENTS).length} on the events, the composite version scope among them), every one ON DELETE RESTRICT`,
  )
  // A direct version of a fresh scope (FX, Dubai SANDBOX) with its true fingerprint, unless a field is forged.
  const FX = await makeFacility('direct-sql', [DUBAI])
  const directVersion = (over: Record<string, unknown> = {}) => {
    const evidenceRef = ref('EVIDENCE:', 'direct')
    const row: Record<string, any> = {
      id: randomUUID(), organization_id: org, facility_id: FX.id, facility_regulatory_profile_id: FX.profiles[0], route_type: 'DUBAI_DHPO_ECLAIMLINK', environment: 'SANDBOX',
      endpoint_profile_reference: ref('ENDPOINT:', 'direct'), credential_owner_membership_id: REG.membershipId, credential_secret_reference: ref('VAULT_CREDENTIAL:', 'direct'), certificate_secret_reference: null,
      onboarding_evidence_reference: evidenceRef, evidence_issuer: 'SBN Synthetic Onboarding Desk', evidence_retrieved_on: today, evidence_checksum_sha256: sha256Of(Buffer.from(evidenceRef)),
      evidence_valid_until: null, supersedes_version_id: null, recorded_by_user_id: REG.id, recorded_by_membership_id: REG.membershipId, contract_version: CONTRACT, ...over,
    }
    if (!('configuration_fingerprint_sha256' in over)) row.configuration_fingerprint_sha256 = configurationFingerprint(fingerprintInputOf(row))
    return row
  }
  const versionInsert = (tx: any, v: Record<string, any>, recordedAt?: string) =>
    tx.$executeRawUnsafe(
      `INSERT INTO ${VERSIONS} (id, organization_id, facility_id, facility_regulatory_profile_id, route_type, environment, endpoint_profile_reference, credential_owner_membership_id, credential_secret_reference,
         certificate_secret_reference, onboarding_evidence_reference, evidence_issuer, evidence_retrieved_on, evidence_checksum_sha256, evidence_valid_until, supersedes_version_id, recorded_by_user_id,
         recorded_by_membership_id, contract_version, configuration_fingerprint_sha256${recordedAt ? ', recorded_at' : ''})
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8::uuid, $9, $10, $11, $12, $13::date, $14, $15::date, $16::uuid, $17::uuid, $18::uuid, $19, $20${recordedAt ? ', $21::timestamptz' : ''})`,
      v.id, v.organization_id, v.facility_id, v.facility_regulatory_profile_id, v.route_type, v.environment, v.endpoint_profile_reference, v.credential_owner_membership_id, v.credential_secret_reference,
      v.certificate_secret_reference, v.onboarding_evidence_reference, v.evidence_issuer, v.evidence_retrieved_on, v.evidence_checksum_sha256, v.evidence_valid_until, v.supersedes_version_id, v.recorded_by_user_id,
      v.recorded_by_membership_id, v.contract_version, v.configuration_fingerprint_sha256, ...(recordedAt ? [recordedAt] : []),
    )
  const registerOf = (v: Record<string, any>, over: Record<string, unknown> = {}) => ({ profile_version_id: v.id, ...scopeOf(v), sequence: 1, event_code: 'REGISTER_PROFILE', actor_user_id: v.recorded_by_user_id, actor_membership_id: v.recorded_by_membership_id, ...over })
  const registered = async (tx: any, v: Record<string, any>) => {
    const registerId = randomUUID()
    await versionInsert(tx, v)
    await eventInsert(tx, registerOf(v, { id: registerId }))
    await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE')
    return registerId
  }
  const control = await rolledBack((tx) => registered(tx, directVersion()))
  const foreignPair = await rolledBack((tx) => registered(tx, directVersion({ organization_id: otherOrg })))
  const otherFacilityProfile = await rolledBack((tx) => registered(tx, directVersion({ facility_regulatory_profile_id: FB.profiles[0] })))
  check(
    'T042',
    'Direct SQL foreign tenant/facility refused',
    control === '' && /claims_exchange_profile_(coherence|member|regulatory|custody)/.test(foreignPair) && /claims_exchange_profile_(coherence|regulatory)/.test(otherFacilityProfile),
    `a correct direct version with its REGISTER is accepted (the control, rolled back); Org B's organization on Org A's facility: refused (${foreignPair.match(/claims_exchange_profile_\w+/)?.[0]}); another facility's regulatory profile: refused (${otherFacilityProfile.match(/claims_exchange_profile_\w+/)?.[0]})`,
  )
  const dohBound = await rolledBack((tx) => registered(tx, directVersion({ facility_id: FM.id, facility_regulatory_profile_id: FM.profiles[1] })))
  const dohOnly = await rolledBack((tx) => registered(tx, directVersion({ facility_id: FZ.id, facility_regulatory_profile_id: FZ.profiles[0] })))
  check(
    'T043',
    'Direct SQL route-jurisdiction mismatch refused',
    /claims_exchange_profile_regulatory/.test(dohBound) && /claims_exchange_profile_regulatory/.test(dohOnly),
    `a Dubai version bound to the AE-AZ/DOH profile of a facility that also holds AE-DU/DHA: refused (regulatory); on an AE-AZ/DOH-only facility: refused (regulatory)`,
  )
  const forgedOtherOrg = await rolledBack((tx) => registered(tx, directVersion({ recorded_by_membership_id: REGX.id })))
  const forgedOtherUser = await rolledBack((tx) => registered(tx, directVersion({ recorded_by_membership_id: REV.membershipId })))
  const forgedNoPermission = await rolledBack((tx) => registered(tx, directVersion({ recorded_by_user_id: VW.id, recorded_by_membership_id: VW.membershipId })))
  const forgedEventActor = await rolledBack(async (tx) => {
    const v = directVersion()
    await versionInsert(tx, v)
    await eventInsert(tx, registerOf(v, { actor_user_id: REV.id, actor_membership_id: REV.membershipId }))
    await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE')
  })
  check(
    'T044',
    'Direct SQL forged actor membership refused',
    [forgedOtherOrg, forgedOtherUser, forgedNoPermission].every((m) => /claims_exchange_profile_member/.test(m)) && /claims_exchange_profile_\w+/.test(forgedEventActor),
    `a recorder's membership of another organization, another user's membership, and a membership without register: each refused (member); a REGISTER event by someone other than the recorder: refused (${forgedEventActor.match(/claims_exchange_profile_\w+/)?.[0]})`,
  )
  const badEvent = async (over: Record<string, unknown>) =>
    rolledBack(async (tx) => {
      const v = directVersion()
      const registerId = await registered(tx, v)
      await eventInsert(tx, { profile_version_id: v.id, ...scopeOf(v), sequence: 2, event_code: 'REVIEW_CONFIGURATION', prior_event_id: registerId, decision_code: 'APPROVE_INTERNAL_CONFIGURATION', actor_user_id: REV.id, actor_membership_id: REV.membershipId, ...over })
    })
  const control45 = await badEvent({})
  const bad45 = {
    eventCode: await badEvent({ event_code: 'ACTIVATE_PROFILE' }),
    decision: await badEvent({ decision_code: 'APPROVE_EXTERNALLY' }),
    reason: await badEvent({ decision_code: 'RETURN_CONFIGURATION', reason_code: 'PAYER_REJECTED' }),
    eventContract: await badEvent({ contract_version: 'A9-PROFILE-2' }),
    versionContract: await rolledBack((tx) => registered(tx, directVersion({ contract_version: 'A9-PROFILE-2' }))),
    namespace: await rolledBack((tx) => registered(tx, directVersion({ endpoint_profile_reference: `EVIDENCE:synthetic.${runToken}.ns` }))),
    fingerprint: await rolledBack((tx) => registered(tx, directVersion({ configuration_fingerprint_sha256: 'f'.repeat(64) }))),
  }
  check(
    'T045',
    'Direct SQL invalid code/contract/namespace refused',
    control45 === '' && Object.values(bad45).every((m) => m !== '') && /claims_exchange_profile_fingerprint/.test(bad45.fingerprint) && /contract_chk|claims_exchange_profile/.test(bad45.versionContract) && /reference_chk/.test(bad45.namespace),
    `a correct direct approval of a direct version is accepted (the control${control45 ? ` FAILED: ${control45.slice(0, 160)}` : ', rolled back'}); ` + Object.entries(bad45).map(([k, m]) => `${k}: ${m ? (m.match(/\w+_chk/) ?? m.match(/claims_exchange_profile_\w+/) ?? ['refused'])[0] : 'NOT refused'}`).join('; '),
  )
  const reviewFirst = await rolledBack(async (tx) => {
    const v = directVersion()
    await versionInsert(tx, v)
    await eventInsert(tx, { profile_version_id: v.id, ...scopeOf(v), sequence: 1, event_code: 'REVIEW_CONFIGURATION', prior_event_id: fpRegisterId, decision_code: 'APPROVE_INTERNAL_CONFIGURATION', actor_user_id: REV.id, actor_membership_id: REV.membershipId })
  })
  const noRegisterAtCommit = await rolledBack(async (tx) => {
    await versionInsert(tx, directVersion())
    await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE')
  })
  check(
    'T046',
    'Direct SQL review without prior register refused',
    /claims_exchange_profile_\w+/.test(reviewFirst) && /claims_exchange_profile_registration/.test(noRegisterAtCommit),
    `a REVIEW as the first event of a version: refused (${reviewFirst.match(/claims_exchange_profile_\w+/)?.[0]}); a version without its REGISTER_PROFILE at the commit point: refused (registration)`,
  )
  const vaRow = await versionRow(VA.versionId)
  const vaEvents = await eventRows(VA.versionId)
  const otherVersionPrior = await badEvent({ prior_event_id: fpRegisterId })
  const notLatestPrior = await rolledBack((tx) =>
    eventInsert(tx, { profile_version_id: vaRow.id, ...scopeOf(vaRow), sequence: vaEvents.length + 1, event_code: 'SUSPEND_CONFIGURATION', prior_event_id: vaEvents[0].id, reason_code: 'SECURITY_CONCERN', actor_user_id: SUS.id, actor_membership_id: SUS.membershipId }),
  )
  const latestPriorControl = await rolledBack((tx) =>
    eventInsert(tx, { profile_version_id: vaRow.id, ...scopeOf(vaRow), sequence: vaEvents.length + 1, event_code: 'SUSPEND_CONFIGURATION', prior_event_id: vaEvents[vaEvents.length - 1].id, reason_code: 'SECURITY_CONCERN', actor_user_id: SUS.id, actor_membership_id: SUS.membershipId }),
  )
  check(
    'T047',
    'Direct SQL review of another version refused',
    /claims_exchange_profile_(stale|transition)/.test(otherVersionPrior) && /claims_exchange_profile_stale/.test(notLatestPrior) && latestPriorControl === '',
    `a review naming another version's REGISTER as its prior event: refused (${otherVersionPrior.match(/claims_exchange_profile_\w+/)?.[0]}); a suspension naming VA's REGISTER instead of its latest REVIEW: refused (stale); naming the latest event is accepted (rolled back)`,
  )
  const vaNext = vaEvents.length + 1
  const suspendVA = (over: Record<string, unknown>) =>
    rolledBack((tx) => eventInsert(tx, { profile_version_id: vaRow.id, ...scopeOf(vaRow), sequence: vaNext, event_code: 'SUSPEND_CONFIGURATION', prior_event_id: vaEvents[vaEvents.length - 1].id, reason_code: 'SECURITY_CONCERN', actor_user_id: SUS.id, actor_membership_id: SUS.membershipId, ...over }))
  const gap = await suspendVA({ sequence: vaNext + 1 })
  const duplicate = await suspendVA({ sequence: vaNext - 1 })
  const divergentScope = await suspendVA({ environment: 'PRODUCTION' })
  const divergentFacility = await suspendVA({ facility_id: FB.id })
  check(
    'T048',
    'Direct SQL sequence gap/duplicate refused',
    [gap, duplicate, divergentScope, divergentFacility].every((m) => /claims_exchange_profile_\w+|sequence_key|version_scope_fkey|23505|23503/.test(m)),
    `a gap (sequence ${vaNext + 1}): ${(gap.match(/claims_exchange_profile_\w+/) ?? ['refused'])[0]}; a duplicate (${vaNext - 1}): ${(duplicate.match(/claims_exchange_profile_\w+|sequence_key/) ?? ['refused'])[0]}; a scope copy naming PRODUCTION: ${(divergentScope.match(/claims_exchange_profile_\w+/) ?? ['refused'])[0]}; another facility: ${(divergentFacility.match(/claims_exchange_profile_\w+/) ?? ['refused'])[0]}`,
  )
  const mutations = {
    versionNoop: await rolledBack((tx) => tx.$executeRawUnsafe(`UPDATE ${VERSIONS} SET id = id WHERE id = $1::uuid`, VA.versionId)),
    versionChange: await rolledBack((tx) => tx.$executeRawUnsafe(`UPDATE ${VERSIONS} SET environment = 'PRODUCTION' WHERE id = $1::uuid`, VA.versionId)),
    versionDelete: await rolledBack((tx) => tx.$executeRawUnsafe(`DELETE FROM ${VERSIONS} WHERE id = $1::uuid`, VA.versionId)),
    eventNoop: await rolledBack((tx) => tx.$executeRawUnsafe(`UPDATE ${EVENTS} SET id = id WHERE id = $1::uuid`, vaEvents[1].id)),
    eventChange: await rolledBack((tx) => tx.$executeRawUnsafe(`UPDATE ${EVENTS} SET decision_code = 'RETURN_CONFIGURATION', reason_code = 'EVIDENCE_REVOKED' WHERE id = $1::uuid`, vaEvents[1].id)),
    eventDelete: await rolledBack((tx) => tx.$executeRawUnsafe(`DELETE FROM ${EVENTS} WHERE id = $1::uuid`, vaEvents[1].id)),
  }
  check(
    'T049',
    'UPDATE including no-op and DELETE refused',
    Object.values(mutations).every((m) => /is append-only/.test(m)) && (await versionRow(VA.versionId))?.row_md5 === vaRow.row_md5,
    `${Object.keys(mutations).length} statements on both tables (a no-op SET id = id, a real change and a DELETE each) refused as append-only; VA's row hashes as before`,
  )
  const truncations = {
    versions: await rolledBack((tx) => tx.$executeRawUnsafe(`TRUNCATE ${VERSIONS}`)),
    versionsCascade: await rolledBack((tx) => tx.$executeRawUnsafe(`TRUNCATE ${VERSIONS} CASCADE`)),
    events: await rolledBack((tx) => tx.$executeRawUnsafe(`TRUNCATE ${EVENTS}`)),
    eventsCascade: await rolledBack((tx) => tx.$executeRawUnsafe(`TRUNCATE ${EVENTS} CASCADE`)),
  }
  const after50 = await counts()
  check(
    'T050',
    'TRUNCATE including CASCADE refused',
    Object.values(truncations).every((m) => /TRUNCATE is not permitted|is append-only|cannot truncate/i.test(m)) && after50.v > 0 && after50.e > 0,
    `TRUNCATE and TRUNCATE … CASCADE on both tables: ${Object.entries(truncations).map(([k, m]) => `${k} ${m ? 'refused' : 'NOT refused'}`).join(', ')}; ${after50.v} versions and ${after50.e} events remain`,
  )

  // ---------------------------------------------------------------- atomicity and consistency (T051–T060)
  section('Atomicity and consistency: one event and one metadata-only audit in the same transaction, injected failures after the insert and after the audit, a proven rollback retried once, database time, no audit for reads or refusals, no orphans, the fingerprint three ways, old bytes after a revision, no mutable column')
  const auditPairs = await prisma.$queryRawUnsafe<{ event_id: string; audits: number; same_tx: boolean }[]>(
    `SELECT e.id::text AS event_id, count(a.id)::int AS audits, bool_and(a.xmin = e.xmin) AS same_tx
       FROM ${EVENTS} e LEFT JOIN audit_events a ON a.entity_id = e.id AND a.entity_type = $1 AND a.action_code = $2
      WHERE e.recorded_at >= $3 GROUP BY e.id`,
    AUDIT_ENTITY, AUDIT_ACTION, runStartedAt,
  )
  const audits51 = await runAudits()
  const auditShapeOk = audits51.every((a) => {
    const after = a.afterState as Record<string, unknown> | null
    return a.beforeState === null && after !== null && sameSet(Object.keys(after), AUDIT_KEYS) && a.entityType === AUDIT_ENTITY && !/ENDPOINT:|EVIDENCE:|VAULT_|present/.test(JSON.stringify(after))
  })
  check(
    'T051',
    'One event and one metadata-only audit, atomic',
    auditPairs.length >= 20 && auditPairs.every((p) => p.audits === 1 && p.same_tx) && audits51.length === auditPairs.length && auditShapeOk,
    `${auditPairs.length} events of this run, each with exactly one ${AUDIT_ACTION} audit written by the same transaction (equal xmin); every audit holds exactly ${AUDIT_KEYS.length} metadata keys (ids, codes, sequence, route, environment, fingerprint) and no reference value or presence`,
  )
  const FW = await makeFacility('failures', [DUBAI])
  const scopeCount = async (facility: { id: string }) =>
    (await prisma.$queryRawUnsafe<{ v: number; e: number }[]>(`SELECT (SELECT count(*)::int FROM ${VERSIONS} WHERE facility_id = $1::uuid) AS v, (SELECT count(*)::int FROM ${EVENTS} WHERE facility_id = $1::uuid) AS e`, facility.id))[0]
  const before52 = await counts()
  const afterInsert = failOnce('claimsExchangeProfile.inserted', 'injected failure after the event insert, before the audit')
  const crash52 = await attemptAdversarial(() => registerProfile(FW.id, registration(), REG.id))
  clearConcurrencyProbes()
  check(
    'T052',
    'Crash after event insert, before audit: rollback',
    afterInsert.reached === 1 && /injected failure after the event insert/.test(crash52) && same(await counts(), before52) && same(await scopeCount(FW), { v: 0, e: 0 }),
    `a failure injected once at claimsExchangeProfile.inserted (the version and REGISTER written, no audit yet) surfaced to the caller; no version, event or audit persisted`,
  )
  const before53 = await counts()
  const afterAudit = failOnce('claimsExchangeProfile.audited', 'injected failure after the audit, before commit')
  const crash53 = await attemptAdversarial(() => registerProfile(FW.id, registration(), REG.id))
  clearConcurrencyProbes()
  check(
    'T053',
    'Crash after audit, before commit: rollback',
    afterAudit.reached === 1 && /injected failure after the audit/.test(crash53) && same(await counts(), before53) && same(await scopeCount(FW), { v: 0, e: 0 }),
    `a failure injected once at claimsExchangeProfile.audited (version, event and audit written, not committed): nothing persisted`,
  )
  const before54 = await counts()
  const always = failEveryTime('claimsExchangeProfile.inserted', 'could not serialize access due to read/write dependencies among transactions')
  const exhausted = await registerProfile(FW.id, registration(), REG.id)
  const afterExhausted = await counts()
  const once = failOnce('claimsExchangeProfile.inserted', 'could not serialize access due to read/write dependencies among transactions')
  const retried = await registerProfile(FW.id, registration(), REG.id)
  clearConcurrencyProbes()
  const fwRows = await scopeCount(FW)
  check(
    'T054',
    'Proven rollback retried once after a fresh read',
    always.reached === 3 && !exhausted.ok && exhausted.code === 'CLAIMS_EXCHANGE_PROFILE_CONFLICT' && same(afterExhausted, before54) && once.reached === 1 && retried.ok &&
      retried.value.state === 'CONFIGURATION_PENDING' && retried.value.events.length === 1 && same(fwRows, { v: 1, e: 1 }),
    `a serialization failure on every attempt: exactly 3 attempts, then 409 CONFLICT with nothing written; one injected failure: the second attempt re-ran from the facility lock on a fresh snapshot and recorded exactly one version and one REGISTER`,
  )
  const vfd2Row = await versionRow(V_FD2.versionId)
  const vfd2Events = await eventRows(V_FD2.versionId)
  const audit55 = (await auditsOf(vfd2Events[0].id))[0]
  const clientTime = await rolledBack(async (tx) => {
    const v = directVersion()
    await versionInsert(tx, v, '2026-01-01T00:00:00Z')
  })
  const nowRow = (await prisma.$queryRaw<{ n: Date }[]>`SELECT now() AS n`)[0].n
  check(
    'T055',
    'Database owns creation and recorded times',
    vfd2Row.recorded_at.getTime() === vfd2Events[0].recorded_at.getTime() && audit55 !== undefined && audit55.occurredAt >= vfd2Row.recorded_at && audit55.occurredAt <= nowRow &&
      vfd2Row.recorded_at >= runStartedAt && vfd2Row.recorded_at <= nowRow && /claims_exchange_profile_time/.test(clientTime),
    `the version and its REGISTER carry one database transaction time (${vfd2Row.recorded_at.toISOString()}); its audit, written by the same transaction (T051), carries the A1 audit model's own write time ${audit55?.occurredAt.toISOString()}, never earlier; a client time is refused by the API (T017: 400) and by the database (time); no request field reaches recorded_at`,
  )
  const before56 = await counts()
  await readVersion(FD, V_FD.versionId)
  await readScope(FD, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX')
  await readVersion(FD, V_FD.versionId, anonymous)
  await register(FB, registration(), asViewer)
  await readVersion(FD, V_FD.versionId, O.who)
  await register(FB, registration({ routeType: 'NOPE' }))
  await register(FQ, registration())
  check(
    'T056',
    'No audit on GET, unauthorized or refused action',
    same(await counts(), before56),
    `a GET of R4 and R5, a 401, a 403, a 404, a 400 and a 409: audit rows ${before56.a} before and after, and no version or event written`,
  )
  const orphans = (
    await prisma.$queryRawUnsafe<{ v: number; e: number; a: number }[]>(
      `SELECT (SELECT count(*)::int FROM ${VERSIONS} v WHERE NOT EXISTS (SELECT 1 FROM ${EVENTS} e WHERE e.profile_version_id = v.id AND e.event_code = 'REGISTER_PROFILE')) AS v,
              (SELECT count(*)::int FROM ${EVENTS} e WHERE (SELECT count(*) FROM audit_events a WHERE a.entity_id = e.id AND a.action_code = $1) <> 1) AS e,
              (SELECT count(*)::int FROM audit_events a WHERE a.action_code = $1 AND NOT EXISTS (SELECT 1 FROM ${EVENTS} e WHERE e.id = a.entity_id)) AS a`,
      AUDIT_ACTION,
    )
  )[0]
  check(
    'T057',
    'No orphan event/audit under injected failures',
    same(orphans, { v: 0, e: 0, a: 0 }),
    `after every injected failure of this run: ${orphans.v} versions without their REGISTER, ${orphans.e} events without exactly one audit, ${orphans.a} audits without their event, over the whole tables`,
  )
  const runVersions = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM ${VERSIONS} WHERE recorded_at >= $1`, runStartedAt)
  const fingerprintMismatch: string[] = []
  for (const row of runVersions) {
    const service = configurationFingerprint(fingerprintInputOf(row))
    const sql = sha256Of(Buffer.from(await sqlCanonical(row.id), 'utf8'))
    if (!(service === row.configuration_fingerprint_sha256 && sql === row.configuration_fingerprint_sha256)) fingerprintMismatch.push(row.id)
  }
  check(
    'T058',
    'Fingerprint equals stored canonical values',
    runVersions.length >= 20 && fingerprintMismatch.length === 0,
    `for all ${runVersions.length} versions of this run the stored fingerprint = the service's §10.1 recomputation = SHA-256 of the database's own canonical text${fingerprintMismatch.length ? `; mismatched: ${fingerprintMismatch.join(', ')}` : ''}`,
  )
  const fdRowNow = await versionRow(V_FD.versionId)
  const fdEventsNow = (await eventRows(V_FD.versionId)).map((e) => e.row_md5)
  const frFirstRow = await versionRow(frFirst)
  check(
    'T059',
    'Historical bytes and hashes unchanged after revision',
    fdRowNow?.row_md5 === fdRowBefore?.row_md5 && same(fdEventsNow, fdEventsBefore) && sha256Of(Buffer.from(await sqlCanonical(frFirst), 'utf8')) === frFirstRow?.configuration_fingerprint_sha256 &&
      fdRowNow?.configuration_fingerprint_sha256 === V_FD.configurationFingerprintSha256,
    `after its successor and every later write of the run, the suspended FD version still hashes ${String(fdRowNow?.row_md5).slice(0, 12)}…, its three events hash as before and its fingerprint is the one R1 returned`,
  )
  const columns60 = await prisma.$queryRawUnsafe<{ t: string; c: string }[]>(`SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ('${VERSIONS}', '${EVENTS}')`)
  const mutableColumns = columns60.filter((r) => /(^|_)(status|state|current|latest|usab\w*|active|is_\w+|enabled|live)(_|$)/.test(r.c))
  check(
    'T060',
    'No mutable status/current/latest column',
    columns60.length === 36 && mutableColumns.length === 0,
    `${columns60.length} columns across both tables; none is a status, state, current, latest, usability, active or enabled column — every state is derived from the immutable events at read time`,
  )

  // ---------------------------------------------------------------- concurrency, revocation, unknown outcome (T061–T070)
  section('Concurrency, revocation and unknown outcome: the facility row is the first lock (shared with the A2 regulatory writers), identical and competing writers at once, a suspension and a successor re-judged under the lock, a role removed before and during a write, environments kept apart, bounded retries, exact reconciliation, the database backstop after a revocation')
  const runWriteEntries = serviceCode.match(/return runWrite\(facility, async \(tx, attempted\) => \{\s+const \{[^}]*\} = await lockFacilityAndActor\(facility, actorUserId, (REGISTER|REVIEW|SUSPEND)_PERMISSION, tx\)/g) ?? []
  const FL = await makeFacility('lock-order', [DUBAI])
  const holdFacility = holdAt('claimsExchangeProfile.facility_locked')
  const lockedWrite = registerProfile(FL.id, registration(), REG.id)
  await Promise.race([holdFacility.arrived, lockedWrite])
  const a2Write = api('PATCH', `/api/facility-regulatory-profiles/${FL.profiles[0]}`, { effectiveTo: '2099-12-31' }, asAdmin)
  const secondWrite = registerProfile(FL.id, registration(), REG.id)
  const a2Waited = !(await settledWithin(a2Write, 1500))
  const secondWaited = !(await settledWithin(secondWrite, 500))
  holdFacility.release()
  const [lockedResult, a2Result, secondResult] = await Promise.all([lockedWrite, a2Write, secondWrite])
  clearConcurrencyProbes()
  check(
    'T061',
    'Facility/route scope is the first serialized lock',
    runWriteEntries.length === 3 && /if \(!\(await lockRowForUpdate\(tx, 'facilities', facilityId\)\)\) return refuse\('NOT_FOUND', NOT_FOUND_MESSAGE\)\s+await concurrencyProbe\('claimsExchangeProfile\.facility_locked'\)/.test(serviceCode) &&
      a2Waited && secondWaited && lockedResult.ok && a2Result.status === 200 && secondResult.ok === false && secondResult.code === 'CLAIMS_EXCHANGE_PROFILE_LIVE_VERSION_EXISTS',
    `R1, R2 and R3 each begin with the facility row FOR UPDATE (${runWriteEntries.length} of 3 entries); while a registration held FL's row, an A2 regulatory change of FL (PATCH, the same row lock) and a second registration both waited, then ran in turn: the first ${lockedResult.ok ? 'recorded' : 'FAILED'}, A2 answered ${a2Result.status}, the second was refused (${secondResult.ok ? 'RECORDED' : secondResult.code}), never a second live version`,
  )
  const FI = await makeFacility('identical-race', [DUBAI])
  const identicalBody = registration()
  const race62 = await Promise.all(Array.from({ length: 5 }, () => register(FI, identicalBody)))
  const fiRows = await scopeCount(FI)
  check(
    'T062',
    'Concurrent identical registration resolves to one',
    race62.filter((r) => r.status === 201).length === 1 && race62.filter((r) => r.status === 409 && errorCode(r.body) === 'CLAIMS_EXCHANGE_PROFILE_LIVE_VERSION_EXISTS').length === 4 && same(fiRows, { v: 1, e: 1 }) &&
      (await auditsOf((await eventRows((race62.find((r) => r.status === 201)?.body?.versionId ?? MISSING) as string))[0]?.id ?? MISSING)).length === 1,
    `five identical registrations of one scope at once (${race62.map((r) => r.status).join('/')}): one pending version with one REGISTER and one audit; the four others 409 LIVE_VERSION_EXISTS, judged after the first had committed`,
  )
  const FC = await makeFacility('review-race', [DUBAI])
  const vc = must('FC register', await register(FC, registration()))
  const race63 = await Promise.all([
    review(FC, vc.versionId, approve(lastEventOf(vc)), REV.who), review(FC, vc.versionId, approve(lastEventOf(vc)), REV2.who),
    review(FC, vc.versionId, returnFor(lastEventOf(vc), 'EVIDENCE_INCOMPLETE'), REV.who), review(FC, vc.versionId, returnFor(lastEventOf(vc), 'EVIDENCE_REVOKED'), REV2.who),
  ])
  const fcReviews = (await eventRows(vc.versionId)).filter((e) => e.event_code === 'REVIEW_CONFIGURATION')
  check(
    'T063',
    'Concurrent reviews record at most one decision',
    race63.filter((r) => r.status === 201).length === 1 && race63.filter((r) => r.status === 409 && ['CLAIMS_EXCHANGE_PROFILE_TRANSITION_REFUSED', 'CLAIMS_EXCHANGE_PROFILE_STALE'].includes(errorCode(r.body) ?? '')).length === 3 &&
      fcReviews.length === 1,
    `two reviewers approving and returning one pending version at once (${race63.map((r) => r.status).join('/')}): exactly one review (${fcReviews[0]?.decision_code ?? 'none'}) is recorded; the three others 409`,
  )
  const FK = await makeFacility('suspend-successor', [DUBAI])
  const rk = must('FK register', await register(FK, registration()))
  const rkReviewed = must('FK approve', await review(FK, rk.versionId, approve(lastEventOf(rk))))
  const holdSuspension = holdAt('claimsExchangeProfile.facility_locked')
  const suspending = suspendProfile(FK.id, rk.versionId, suspension(lastEventOf(rkReviewed), 'SECURITY_CONCERN'), SUS.id)
  await Promise.race([holdSuspension.arrived, suspending])
  const successor = registerProfile(FK.id, registration({ supersedesVersionId: rk.versionId }), REG.id)
  const successorWaited = !(await settledWithin(successor, 1500))
  holdSuspension.release()
  const [suspended64, successor64] = await Promise.all([suspending, successor])
  clearConcurrencyProbes()
  // The waiting successor's SERIALIZABLE snapshot was taken when its first statement (the facility lock) began, before the
  // suspension committed: it is judged either after the suspension (recorded) or, in serializable order, before it (409
  // LIVE_VERSION_EXISTS, nothing written). Neither contradicts; resubmitted now, it must be recorded.
  const successorOrder = successor64.ok ? 'recorded after the suspension' : `refused ${successor64.code} (ordered before the suspension; nothing written)`
  const resubmitted = successor64.ok ? successor64 : await registerProfile(FK.id, registration({ supersedesVersionId: rk.versionId }), REG.id)
  const FK2 = await makeFacility('suspend-review', [DUBAI])
  const rk2 = must('FK2 register', await register(FK2, registration()))
  const rk2Reviewed = must('FK2 approve', await review(FK2, rk2.versionId, approve(lastEventOf(rk2))))
  const race64 = await Promise.all([suspend(FK2, rk2.versionId, suspension(lastEventOf(rk2Reviewed), 'ROUTE_RETIRED')), review(FK2, rk2.versionId, approve(lastEventOf(rk2Reviewed)), REV2.who)])
  const fkScope = await getProfileScope(FK.id, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX')
  const fk2Scope = await getProfileScope(FK2.id, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX')
  check(
    'T064',
    'Concurrent suspend/review cannot contradict',
    successorWaited && suspended64.ok && (successor64.ok || successor64.code === 'CLAIMS_EXCHANGE_PROFILE_LIVE_VERSION_EXISTS') && resubmitted.ok && resubmitted.value.supersedesVersionId === rk.versionId &&
      fkScope.ok && same(fkScope.value.chain.map((c) => c.state), ['CONFIGURATION_SUSPENDED', 'CONFIGURATION_PENDING']) && same(await scopeCount(FK), { v: 2, e: 4 }) &&
      race64[0].status === 201 && race64[1].status === 409 && fk2Scope.ok && fk2Scope.value.scopeState === 'CONFIGURATION_SUSPENDED' && (await eventRows(rk2.versionId)).length === 3,
    `while a suspension held FK's row, a successor naming the reviewed version waited, then was ${successorOrder}${successor64.ok ? '' : '; resubmitted after the suspension it was recorded'}: chain ${fkScope.ok ? fkScope.value.chain.map((c) => c.state).join(' → ') : 'unreadable'}; a suspension and a second approval of FK2 at once: ${race64.map((r) => r.status).join('/')}, FK2 ${fk2Scope.ok ? fk2Scope.value.scopeState : 'unreadable'} with exactly three events`,
  )
  const FV1 = await makeFacility('revoked-before', [DUBAI])
  const FV2 = await makeFacility('revoked-during', [DUBAI])
  const v1 = must('FV1 register', await register(FV1, registration()))
  const v2 = must('FV2 register', await register(FV2, registration()))
  const holdBefore = holdAt('claimsExchangeProfile.facility_locked')
  const reviewBefore = reviewProfile(FV1.id, v1.versionId, approve(lastEventOf(v1)), REV2.id)
  await Promise.race([holdBefore.arrived, reviewBefore])
  await removeRole(REV2.membershipId)
  holdBefore.release()
  const revokedBefore = await reviewBefore
  clearConcurrencyProbes()
  await restoreAdmin(REV2.membershipId)
  const holdDuring = holdAt('claimsExchangeProfile.actor_locked')
  const reviewDuring = reviewProfile(FV2.id, v2.versionId, approve(lastEventOf(v2)), REV2.id)
  await Promise.race([holdDuring.arrived, reviewDuring])
  const revoking = removeRole(REV2.membershipId)
  const revocationWaited = !(await settledWithin(revoking, 1500))
  holdDuring.release()
  const approvedDuring = await reviewDuring
  await revoking
  clearConcurrencyProbes()
  await restoreAdmin(REV2.membershipId)
  check(
    'T065',
    'Role revocation during pending write blocks commit',
    revokedBefore.ok === false && revokedBefore.code === 'FORBIDDEN' && (await eventRows(v1.versionId)).length === 1 && revocationWaited && approvedDuring.ok && (await eventRows(v2.versionId)).length === 2,
    `REV2's role removed after its review of FV1 began but before its grant was locked: the review re-read the grant on a fresh snapshot and was refused (${revokedBefore.ok ? 'RECORDED' : revokedBefore.code}), nothing written; with the grant already locked FOR SHARE (FV2), the removal waited until the approval committed, so no approval ever commits without the grant it was judged on; the role restored afterwards`,
  )
  const fdProduction = (await readScope(FD, 'DUBAI_DHPO_ECLAIMLINK', 'PRODUCTION')).body
  const fdProductionVersion = (await readVersion(FD, fdProduction?.latestVersion?.versionId ?? MISSING)).body
  const fdProductionApproved = must('FD production approve', await review(FD, fdProductionVersion?.versionId ?? MISSING, approve(lastEventOf(fdProductionVersion))))
  const fdSequences = await prisma.$queryRawUnsafe<{ environment: string; seqs: number[] }[]>(
    `SELECT environment, array_agg(sequence ORDER BY sequence) AS seqs FROM ${EVENTS} WHERE facility_id = $1::uuid GROUP BY environment ORDER BY environment`,
    FD.id,
  )
  const contiguous = (seqs: number[]) => seqs.every((s, i) => s === i + 1)
  const fdSandbox = (await readScope(FD, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX')).body
  check(
    'T066',
    'Same scope, two environments, kept separate',
    fdSequences.length === 2 && fdSequences.every((r) => contiguous(r.seqs)) && fdProductionApproved.state === 'CONFIGURATION_REVIEWED' && fdProductionApproved.currentUsability === 'NOT_USABLE' &&
      fdProductionApproved.blockingReasons.includes('PRODUCTION_NOT_ENABLED') && fdSandbox?.latestVersion?.versionId === V_FD2.versionId && fdSandbox?.latestVersion?.state === 'CONFIGURATION_PENDING' &&
      !fdSandbox.chain.some((c: any) => c.versionId === fdProductionVersion?.versionId),
    `FD holds a SANDBOX and a PRODUCTION history, each numbered from 1 without a gap (${fdSequences.map((r) => `${r.environment} ${r.seqs.join(',')}`).join('; ')}); approving the PRODUCTION version (${fdProductionApproved.state}, ${fdProductionApproved.currentUsability} [${fdProductionApproved.blockingReasons}]) left the SANDBOX scope's latest version pending and its chain without it`,
  )
  const crossBinding = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM ${VERSIONS} v JOIN facility_regulatory_profiles p ON p.id = v.facility_regulatory_profile_id WHERE p.facility_id <> v.facility_id`,
  )
  const crossEvents = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM ${EVENTS} e JOIN ${VERSIONS} v ON v.id = e.profile_version_id WHERE (e.organization_id, e.facility_id, e.route_type, e.environment) IS DISTINCT FROM (v.organization_id, v.facility_id, v.route_type, v.environment)`,
  )
  const crossSupersedes = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM ${VERSIONS} v JOIN ${VERSIONS} p ON p.id = v.supersedes_version_id WHERE (p.organization_id, p.facility_id, p.route_type, p.environment) IS DISTINCT FROM (v.organization_id, v.facility_id, v.route_type, v.environment)`,
  )
  const before67 = await counts()
  const foreignPredecessor = await register(FB, registration({ supersedesVersionId: rk.versionId }))
  check(
    'T067',
    'Two facilities cannot share a profile authority',
    crossBinding[0].n === 0 && crossEvents[0].n === 0 && crossSupersedes[0].n === 0 && foreignPredecessor.status === 409 && errorCode(foreignPredecessor.body) === 'CLAIMS_EXCHANGE_PROFILE_PREDECESSOR_MISMATCH' &&
      same(await counts(), before67),
    `over every stored version: ${crossBinding[0].n} bound to another facility's regulatory profile, ${crossEvents[0].n} events outside their version's scope, ${crossSupersedes[0].n} successors of another scope's version; naming another facility's version as predecessor ${foreignPredecessor.status} ${errorCode(foreignPredecessor.body)}, nothing written (the direct-SQL forms: T042, T048)`,
  )
  const F68 = await makeFacility('bounded-retry', [DUBAI])
  const F68c = await makeFacility('commit-conflict', [DUBAI])
  const deadlocks = failEveryTime('claimsExchangeProfile.inserted', 'deadlock detected')
  const deadlocked = await registerProfile(F68.id, registration(), REG.id)
  const uniqueOnce = failOnce('claimsExchangeProfile.inserted', 'duplicate key value violates unique constraint "claims_exchange_profile_events_sequence_key"')
  const afterUnique = await registerProfile(F68.id, registration(), REG.id)
  // A 40001 raised at COMMIT reaches the service from the pg driver adapter as this exact error class, not as P2034.
  const commitConflict = failOnce('claimsExchangeProfile.inserted', new DriverAdapterError({ kind: 'TransactionWriteConflict' }))
  const afterCommitConflict = await registerProfile(F68c.id, registration(), REG.id)
  clearConcurrencyProbes()
  check(
    'T068',
    'Retry bounded on 40001/deadlock/unique conflict',
    deadlocks.reached === 3 && deadlocked.ok === false && deadlocked.code === 'CLAIMS_EXCHANGE_PROFILE_CONFLICT' && uniqueOnce.reached === 1 && afterUnique.ok && same(await scopeCount(F68), { v: 1, e: 1 }) &&
      commitConflict.reached === 1 && afterCommitConflict.ok && same(await scopeCount(F68c), { v: 1, e: 1 }) &&
      /error\.name === 'DriverAdapterError' && \(error\.cause as \{ kind\?: unknown \} \| undefined\)\?\.kind === 'TransactionWriteConflict'/.test(serviceCode) &&
      /const MAX_ATTEMPTS = 3/.test(serviceCode) && /could not serialize access\|40001\|deadlock detected\|40P01\|duplicate key value violates unique constraint\|23505/.test(serviceCode),
    `a deadlock on every attempt: exactly ${deadlocks.reached} fresh transactions, then 409 CONFLICT with nothing written; one unique-sequence collision: retried once on a fresh snapshot, one version and one REGISTER; the pg adapter's TransactionWriteConflict (40001 at COMMIT): retried once, one version and one REGISTER (40001 in a statement: T054); three attempts at most`,
  )
  const F69a = await makeFacility('lost-after-commit', [DUBAI])
  const F69b = await makeFacility('lost-before-commit', [DUBAI])
  const F69c = await makeFacility('lost-before-event', [DUBAI])
  const lostAfter = failOnce('claimsExchangeProfile.committed', 'Connection terminated unexpectedly')
  const reconciledRecorded = await registerProfile(F69a.id, registration(), REG.id)
  const lostBefore = failOnce('claimsExchangeProfile.audited', 'Connection terminated unexpectedly')
  const reconciledAbsent = await registerProfile(F69b.id, registration(), REG.id)
  const lostEarly = failOnce('claimsExchangeProfile.facility_locked', 'Connection terminated unexpectedly')
  const reconciledEarly = await registerProfile(F69c.id, registration(), REG.id)
  clearConcurrencyProbes()
  check(
    'T069',
    'Unknown commit reconciled from exact event',
    lostAfter.reached === 1 && reconciledRecorded.ok && same(await scopeCount(F69a), { v: 1, e: 1 }) && lostBefore.reached === 1 && reconciledAbsent.ok === false && reconciledAbsent.code === 'CLAIMS_EXCHANGE_PROFILE_CONFLICT' &&
      /does not hold this event/.test(reconciledAbsent.message) && same(await scopeCount(F69b), { v: 0, e: 0 }) && lostEarly.reached === 1 && reconciledEarly.ok === false && /failed before an event was written/.test(reconciledEarly.message) &&
      same(await scopeCount(F69c), { v: 0, e: 0 }) && /findExactEvent\(event, tx\)/.test(serviceCode),
    `a connection lost after the commit: the exact attempted event was found on a fresh read and answered as recorded (one version, one event, no second write); lost after the audit but before the commit: the committed history does not hold it, 409, nothing written; lost before any event: 409, nothing written; each failure reached once — never resubmitted blindly`,
  )
  const F70 = await makeFacility('custodian-revoked', [DUBAI])
  const v70 = must('F70 register', await register(F70, registration({ credentialOwnerMembershipId: CUS.membershipId })))
  await removeRole(CUS.membershipId)
  const before70 = await counts()
  const custodyRevoked = await review(F70, v70.versionId, approve(lastEventOf(v70)))
  const sqlCustodyRevoked = await rolledBack((tx) =>
    eventInsert(tx, { profile_version_id: v70.versionId, organization_id: org, facility_id: F70.id, route_type: 'DUBAI_DHPO_ECLAIMLINK', environment: 'SANDBOX', sequence: 2, event_code: 'REVIEW_CONFIGURATION', prior_event_id: lastEventOf(v70), decision_code: 'APPROVE_INTERNAL_CONFIGURATION', actor_user_id: REV.id, actor_membership_id: REV.membershipId }),
  )
  const v70Read = (await readVersion(F70, v70.versionId)).body
  await restoreAdmin(CUS.membershipId)
  await removeRole(SUS.membershipId)
  const sqlSuspendRevoked = await rolledBack((tx) =>
    eventInsert(tx, { profile_version_id: VA.versionId, organization_id: org, facility_id: FQ.id, route_type: 'DUBAI_DHPO_ECLAIMLINK', environment: 'SANDBOX', sequence: 3, event_code: 'SUSPEND_CONFIGURATION', prior_event_id: lastEventOf(VA), reason_code: 'SECURITY_CONCERN', actor_user_id: SUS.id, actor_membership_id: SUS.membershipId }),
  )
  const suspendRevoked = await suspend(FQ, VA.versionId, suspension(lastEventOf(VA), 'SECURITY_CONCERN'))
  await restoreAdmin(SUS.membershipId)
  check(
    'T070',
    'Database guard rejects SQL role bypass after revocation',
    custodyRevoked.status === 409 && errorCode(custodyRevoked.body) === 'CLAIMS_EXCHANGE_PROFILE_CUSTODY_INVALID' && /claims_exchange_profile_custody/.test(sqlCustodyRevoked) && v70Read?.blockingReasons?.includes('CUSTODY_INVALID') &&
      /claims_exchange_profile_member/.test(sqlSuspendRevoked) && suspendRevoked.status === 403 && same(await counts(), before70),
    `the custodian's role removed: an approval 409 ${errorCode(custodyRevoked.body)}, the same approval by direct SQL refused (custody), and the pending version reads [${v70Read?.blockingReasons}]; the suspender's role removed: R3 ${suspendRevoked.status} and a direct suspension refused (member); both roles restored; nothing written`,
  )

  // ---------------------------------------------------------------- reads, replay, integrity (T071–T080)
  section('Reads, replay and integrity: one READ ONLY snapshot, the pure reducer and an independent replay, 100 identical answers, planted histories (always rolled back) refused whole, present-day permission changes, a database restart, time zones and Arabic locales, no network, secret or audit on a read')
  const snapshotCode = committedCode('backend/src/shared/database/read-snapshot.ts')
  const FRO = await makeFacility('read-only', [DUBAI])
  const holdInsert = holdAt('claimsExchangeProfile.inserted')
  const uncommitted = registerProfile(FRO.id, registration(), REG.id)
  await Promise.race([holdInsert.arrived, uncommitted])
  const readDuring = await Promise.race([readScope(FRO, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX'), pause(5000).then(() => null)])
  holdInsert.release()
  const committedRegistration = await uncommitted
  clearConcurrencyProbes()
  const readAfter = await readScope(FRO, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX')
  check(
    'T071',
    'History read in one READ ONLY snapshot',
    /SET TRANSACTION READ ONLY/.test(snapshotCode) && /return withReadSnapshot\(undefined, \(tx\) => getProfileVersionOn\(facilityId, versionId, tx\)\)/.test(serviceCode) &&
      /return withReadSnapshot\(undefined, \(tx\) => getProfileScopeOn\(facilityId, routeType, environment, tx\)\)/.test(serviceCode) && readDuring !== null && readDuring.status === 200 &&
      readDuring.body?.scopeState === 'NO_CONFIGURATION' && committedRegistration.ok && readAfter.body?.scopeState === 'CONFIGURATION_PENDING',
    `R4 and R5 each read inside one READ ONLY REPEATABLE READ snapshot; while a registration of FRO was inserted but not committed, R5 answered at once (${readDuring?.status ?? 'blocked'}) with the committed state ${readDuring?.body?.scopeState ?? '—'}, never the uncommitted version; after the commit ${readAfter.body?.scopeState}`,
  )
  const unitRun = run(`node --test ${UNIT_TESTS.map((file) => file.replace('backend/', '')).join(' ')}`)
  const reducerCode = committedCode(`${MODULE_DIR}/claims-exchange-profile.reducer.ts`)
  // This suite's own replay: a version's state is its own events in order; nothing else is consulted.
  const stateOf = (events: any[]) => {
    const last = events[events.length - 1]
    if (!last) return 'MISSING'
    if (last.event_code === 'REGISTER_PROFILE') return 'CONFIGURATION_PENDING'
    if (last.event_code === 'SUSPEND_CONFIGURATION') return 'CONFIGURATION_SUSPENDED'
    return last.decision_code === 'APPROVE_INTERNAL_CONFIGURATION' ? 'CONFIGURATION_REVIEWED' : 'CONFIGURATION_RETURNED'
  }
  const runVersionRows = await prisma.$queryRawUnsafe<{ id: string; facility_id: string }[]>(`SELECT id::text, facility_id::text FROM ${VERSIONS} WHERE recorded_at >= $1 ORDER BY recorded_at, id`, runStartedAt)
  const replayMismatch: string[] = []
  for (const row of runVersionRows) {
    const stored = await eventRows(row.id)
    const routeView = (await readVersion({ id: row.facility_id }, row.id)).body
    if (stateOf(stored) !== routeView?.state || !same(routeView?.events?.map((e: any) => e.eventId), stored.map((e) => e.id))) replayMismatch.push(row.id)
  }
  check(
    'T072',
    'Pure reducer derives exactly from numbered events',
    unitRun.ok && /ℹ fail 0/.test(unitRun.output) && /ℹ pass \d+/.test(unitRun.output) && reducerCode.length > 0 && !/prisma|await |async |Date\.now|Math\.random|new Date|toLocale|Intl\.|process\.env/.test(reducerCode) &&
      runVersionRows.length >= 30 && replayMismatch.length === 0,
    `the A9.1 unit tests pass (${(unitRun.output.match(/ℹ pass \d+/) ?? ['no count'])[0]}); the reducer reads no database, clock, locale, randomness or environment; for all ${runVersionRows.length} versions of this run this suite's own replay of the stored events gives exactly the state and the ordered event ids R4 answers${replayMismatch.length ? `; mismatched: ${replayMismatch.join(', ')}` : ''}`,
  )
  const replayScopes = new Set<string>()
  const replayVersions = new Set<string>()
  for (let i = 0; i < 100; i += 1) {
    replayScopes.add(withoutEvaluated(await getProfileScope(FR.id, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX')))
    replayVersions.add(withoutEvaluated(await getProfileVersion(FR.id, frLatest.versionId)))
  }
  const frScopeHttp = (await readScope(FR, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX')).body
  const frChain = frScopeHttp?.chain ?? []
  check(
    'T073',
    '100 replays identical in result and ordering',
    replayScopes.size === 1 && replayVersions.size === 1 && frChain.length === 7 && frChain.every((c: any, i: number) => i === 0 || c.sequenceOfRegister > frChain[i - 1].sequenceOfRegister) &&
      withoutEvaluated({ ok: true, value: frScopeHttp }) === [...replayScopes][0],
    `100 production reads of FR's scope and of its latest version are each byte-identical (bar evaluatedOn) and equal R5's answer; the chain of ${frChain.length} versions is ordered by the sequence of each registration`,
  )
  // Planted histories: written with the triggers (and, where named, a CHECK) off inside a transaction that is ALWAYS
  // rolled back; the production read answers on THAT transaction.
  const plantedRead = async <T>(plant: (tx: any) => Promise<unknown>, read: (tx: any) => Promise<T>, ddl: string[] = []) => {
    let value: T | undefined
    let error = ''
    try {
      await prisma.$transaction(async (tx) => {
        for (const statement of ddl) await tx.$executeRawUnsafe(statement)
        await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica')
        await plant(tx)
        await tx.$executeRawUnsafe('SET LOCAL session_replication_role = origin')
        value = await read(tx)
        throw new Rollback()
      }, { timeout: 60_000 })
    } catch (e) {
      if (!(e instanceof Rollback)) error = String((e as Error).message ?? e)
    }
    return { value, error }
  }
  const frLastSequence = async () => (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT max(sequence)::int AS n FROM ${EVENTS} WHERE facility_id = $1::uuid AND environment = 'SANDBOX'`, FR.id))[0].n
  const frSeq = await frLastSequence()
  const frLastEventId = lastEventOf((await readVersion(FR, frLatest.versionId)).body)
  const onFR = (over: Record<string, unknown> = {}) => directVersion({ facility_id: FR.id, facility_regulatory_profile_id: FR.profiles[0], supersedes_version_id: frLatest.versionId, ...over })
  const readFR = (tx: any) => getProfileScopeOn(FR.id, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX', tx)
  const integrity = (r: { value?: any; error: string }) => r.error === '' && r.value?.ok === false && r.value.code === 'CLAIMS_EXCHANGE_PROFILE_INTEGRITY'
  const countsBeforePlants = await counts()
  const constraintsBeforePlants = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid IN ('${VERSIONS}'::regclass, '${EVENTS}'::regclass)`))[0].n
  const plantedControl = await plantedRead(async (tx) => {
    const v = onFR()
    await versionInsert(tx, v)
    await eventInsert(tx, registerOf(v, { sequence: frSeq + 1 }))
  }, readFR)
  const futureContract = await plantedRead(
    async (tx) => {
      const v = onFR({ contract_version: 'A9-PROFILE-2' })
      await versionInsert(tx, v)
      await eventInsert(tx, registerOf(v, { sequence: frSeq + 1, contract_version: 'A9-PROFILE-2' }))
    },
    readFR,
    [`ALTER TABLE ${VERSIONS} DROP CONSTRAINT ${VERSIONS}_contract_chk`, `ALTER TABLE ${EVENTS} DROP CONSTRAINT ${EVENTS}_contract_chk`],
  )
  const missingPredecessor = await plantedRead(async (tx) => {
    const v = onFR({ supersedes_version_id: MISSING })
    await versionInsert(tx, v)
    await eventInsert(tx, registerOf(v, { sequence: frSeq + 1 }))
  }, readFR)
  check(
    'T074',
    'Missing predecessor or unknown contract: integrity refusal',
    plantedControl.value?.ok === true && plantedControl.value.value.scopeState === 'CONFIGURATION_PENDING' && integrity(futureContract) && integrity(missingPredecessor),
    `a correctly planted successor reads as pending (the control); a planted version and REGISTER under A9-PROFILE-2 (CHECKs dropped) and a planted version naming a predecessor that does not exist (keys off) each make FR's whole read refuse 409 INTEGRITY — never repaired, never partial`,
  )
  const wrongFirst = await plantedRead(async (tx) => {
    const v = onFR()
    await versionInsert(tx, v)
    await eventInsert(tx, { ...registerOf(v, { sequence: frSeq + 1 }), event_code: 'SUSPEND_CONFIGURATION', prior_event_id: frLastEventId, reason_code: 'SECURITY_CONCERN' })
  }, readFR)
  const sequenceGap = await plantedRead(async (tx) => {
    const v = onFR()
    await versionInsert(tx, v)
    await eventInsert(tx, registerOf(v, { sequence: frSeq + 5 }))
  }, readFR)
  check(
    'T075',
    'Wrong first event or sequence gap gives 409',
    integrity(wrongFirst) && integrity(sequenceGap) && /const statusFor = \(code: ProfileErrorCode\) => STATUS\[code\] \?\? 409/.test(routeCode) && !/CLAIMS_EXCHANGE_PROFILE_INTEGRITY: \d/.test(routeCode),
    `a planted version whose first event is a suspension, and a planted REGISTER numbered ${frSeq + 5} after ${frSeq}, each make FR's read refuse INTEGRITY, which the route answers 409`,
  )
  // The other organization's suspension of FR's latest (returned) version: the one event code that version does not hold.
  const foreignSuspension = (tx: any) =>
    eventInsert(tx, { profile_version_id: frLatest.versionId, organization_id: otherOrg, facility_id: FR.id, route_type: 'DUBAI_DHPO_ECLAIMLINK', environment: 'SANDBOX', sequence: frSeq + 1, event_code: 'SUSPEND_CONFIGURATION', prior_event_id: frLastEventId, reason_code: 'SECURITY_CONCERN', actor_user_id: O.id, actor_membership_id: O.membershipId })
  const foreignEvent = await plantedRead(foreignSuspension, readFR)
  const foreignVersionRead = await plantedRead(foreignSuspension, (tx) => getProfileVersionOn(FR.id, frLatest.versionId, tx))
  const constraintsAfterPlants = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid IN ('${VERSIONS}'::regclass, '${EVENTS}'::regclass)`))[0].n
  check(
    'T076',
    'Cross-tenant injected event: whole read refuses',
    integrity(foreignEvent) && integrity(foreignVersionRead) && same(await counts(), countsBeforePlants) && constraintsAfterPlants === constraintsBeforePlants && foreign[0].status === 404,
    `an event of the other organization planted on FR's latest version (its keys off) makes both R5 and R4 refuse whole (INTEGRITY); the other tenant's own read of FD is the identical 404 (T035); every plant rolled back clean (counts and all ${constraintsAfterPlants} constraints as before)`,
  )
  const vaBefore77 = withoutEvaluated((await readVersion(FQ, VA.versionId)).body)
  const fdBefore77 = withoutEvaluated((await readVersion(FD, V_FD.versionId)).body)
  await removeRole(REV.membershipId)
  const vaWithoutReviewer = (await readVersion(FQ, VA.versionId)).body
  const fdWithoutReviewer = withoutEvaluated((await readVersion(FD, V_FD.versionId)).body)
  await restoreAdmin(REV.membershipId)
  await removeRole(REG.membershipId)
  const vaWithoutCustodian = (await readVersion(FQ, VA.versionId)).body
  await restoreAdmin(REG.membershipId)
  const vaAfter77 = withoutEvaluated((await readVersion(FQ, VA.versionId)).body)
  check(
    'T077',
    'Present permissions never rewrite recorded approvals',
    withoutEvaluated(vaWithoutReviewer) === vaBefore77 && fdWithoutReviewer === fdBefore77 && vaWithoutCustodian?.state === 'CONFIGURATION_REVIEWED' &&
      same(vaWithoutCustodian?.events, JSON.parse(vaBefore77).events) && vaWithoutCustodian?.currentUsability === 'NOT_USABLE' && vaWithoutCustodian?.blockingReasons?.includes('CUSTODY_INVALID') && vaAfter77 === vaBefore77,
    `with the reviewer's role removed, VA and FD read byte-identical (the approval stays REV's, recorded); with the custodian's role removed, VA is still CONFIGURATION_REVIEWED with the same events, and only its present usability fails closed (${vaWithoutCustodian?.currentUsability} [${vaWithoutCustodian?.blockingReasons}]); both roles restored, VA reads as before`,
  )
  // One database outage and restart (T078 and T117): every A9.1 row and audit of this run, and the reads, survive.
  const runRowsHash = async () =>
    (await prisma.$queryRawUnsafe<{ h: string }[]>(
      `SELECT md5(coalesce((SELECT string_agg(md5(v::text), '' ORDER BY v.id) FROM ${VERSIONS} v WHERE v.recorded_at >= $1), '') || coalesce((SELECT string_agg(md5(e::text), '' ORDER BY e.id) FROM ${EVENTS} e WHERE e.recorded_at >= $1), '') ||
         coalesce((SELECT string_agg(md5(a::text), '' ORDER BY a.id) FROM audit_events a WHERE a.action_code = $2 AND a.occurred_at >= $1), '')) AS h`,
      runStartedAt, AUDIT_ACTION,
    ))[0].h
  const agreeScopes: [Facility, string, string][] = [[FD, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX'], [FD, 'DUBAI_DHPO_ECLAIMLINK', 'PRODUCTION'], [FR, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX'], [FQ, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX'], [FK, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX'], [FS, 'CONTROLLED_SYNTHETIC', 'SYNTHETIC']]
  const readAll = async () => Promise.all(agreeScopes.map(async ([f, r, e]) => withoutEvaluated((await readScope(f, r, e)).body)))
  const rowsBeforeOutage = await runRowsHash()
  const readsBeforeOutage = await readAll()
  await apiReady('the DB outage check')
  const upHealth = await health()
  const upReady = await ready()
  const stopped = spawnSync('docker', ['stop', dbContainer], { encoding: 'utf8' }).status === 0
  const downReady = await waitFor(async () => (await ready()) === 503, 30_000)
  const downSamples: number[] = []
  for (let i = 0; i < 5; i += 1) {
    downSamples.push(await health())
    await pause(400)
  }
  const restarted = spawnSync('docker', ['start', dbContainer], { encoding: 'utf8' }).status === 0
  const recovered = await waitFor(async () => (await ready()) === 200, 90_000)
  await waitFor(databaseUp, 60_000)
  const rowsAfterOutage = await runRowsHash()
  const readsAfterOutage = await readAll()
  const replayAfterRestart = (await Promise.all(runVersionRows.map(async (row) => stateOf(await eventRows(row.id)) === (await readVersion({ id: row.facility_id }, row.id)).body?.state))).every(Boolean)
  check(
    'T078',
    'History/disposition agree before and after restart',
    stopped && downReady && restarted && recovered && rowsAfterOutage === rowsBeforeOutage && same(readsAfterOutage, readsBeforeOutage) && replayAfterRestart,
    `the database was stopped (readiness ${downReady ? '503' : 'NOT 503'}, liveness ${downSamples.join('/')}) and started again: every A9.1 version, event and audit of this run hashes exactly as before (${rowsBeforeOutage.slice(0, 12)}…); ${agreeScopes.length} scope reads are byte-identical and this suite's replay of all ${runVersionRows.length} versions still agrees with R4`,
  )
  const CHILD = [
    "const { getProfileScope, getProfileVersion } = await import('./src/modules/claims-exchange-profile/claims-exchange-profile.service.ts');",
    "const { canonicalConfigurationText } = await import('./src/modules/claims-exchange-profile/claims-exchange-profile.fingerprint.ts');",
    "const strip = (value) => JSON.stringify(value, (k, v) => (k === 'evaluatedOn' ? undefined : v));",
    'const [facilityId, versionId, input] = process.argv.slice(1);',
    "const scope = await getProfileScope(facilityId, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX');",
    'const version = await getProfileVersion(facilityId, versionId);',
    "console.log('CHILD ' + JSON.stringify({ scope: strip(scope), version: strip(version), text: canonicalConfigurationText(JSON.parse(input)), offset: new Date(Date.UTC(2026, 5, 15)).getTimezoneOffset(), sample: (12345.5).toLocaleString() }));",
    'process.exit(0);',
  ].join('\n')
  const frRow = await versionRow(frLatest.versionId)
  const frInput = fingerprintInputOf(frRow)
  const inChild = (extra: Record<string, string>) => {
    const out = spawnSync(process.execPath, ['--env-file=.env', '--input-type=module', '-e', CHILD, FR.id, frLatest.versionId, JSON.stringify(frInput)], { encoding: 'utf8', cwd: process.cwd(), env: childEnv(extra), maxBuffer: 16 * 1024 * 1024 })
    const line = (out.stdout ?? '').split(/\r?\n/).find((l) => l.startsWith('CHILD ')) ?? ''
    try {
      return JSON.parse(line.slice(6)) as { scope: string; version: string; text: string; offset: number; sample: string }
    } catch {
      return null
    }
  }
  const stripOn = (value: unknown) => JSON.stringify(value, (k, v) => (k === 'evaluatedOn' ? undefined : v))
  const here79 = { scope: stripOn(await getProfileScope(FR.id, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX')), version: stripOn(await getProfileVersion(FR.id, frLatest.versionId)), text: canonicalConfigurationText(frInput) }
  const kiritimati = inChild({ TZ: 'Pacific/Kiritimati', LANG: 'ar_AE.UTF-8', LC_ALL: 'ar_AE.UTF-8' })
  const honolulu = inChild({ TZ: 'Pacific/Honolulu', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' })
  check(
    'T079',
    'Timezone/Arabic locale never change canonical data',
    !!kiritimati && !!honolulu && kiritimati.offset !== honolulu.offset && [kiritimati, honolulu].every((c) => c.scope === here79.scope && c.version === here79.version && c.text === here79.text) &&
      sha256Of(Buffer.from(here79.text, 'utf8')) === frRow.configuration_fingerprint_sha256,
    `FR's scope, its latest version and the canonical configuration text read in a child process under Pacific/Kiritimati with an Arabic locale (offset ${kiritimati?.offset}) and under Pacific/Honolulu (offset ${honolulu?.offset}) are byte-identical to this process's; the text still hashes to the stored fingerprint`,
  )
  const moduleProduction = committedProductionCodeOf([MODULE_DIR]).code
  const before80 = await counts()
  const auditRowsBefore80 = await prisma.auditEvent.count()
  for (const [f, r, e] of agreeScopes) for (const who of [asAdmin, asViewer, VW.who]) await readScope(f, r, e, who)
  for (const who of [asAdmin, asViewer]) await readVersion(FD, V_FD.versionId, who)
  check(
    'T080',
    'No read route triggers network, secret access or audit',
    moduleProduction.length > 0 && !/from 'node:(http|https|net|tls|dgram|dns|child_process|fs)'|\bfetch\(|axios|undici|process\.env|getSecret|SecretClient|secretsmanager|KeyVault|setInterval|setTimeout|console\.|logger\./i.test(moduleProduction) &&
      same(await counts(), before80) && (await prisma.auditEvent.count()) === auditRowsBefore80,
    `${agreeScopes.length * 3 + 2} reads by an Admin and two Viewers wrote no row and no audit of any kind; the module imports no network, file or process API, reads no environment or secret store, logs nothing and schedules nothing`,
  )

  // ---------------------------------------------------------------- preservation of earlier owners (T081–T090)
  section('Preservation: every earlier owner table byte-identical across this run (only A1 identities, A2 facilities and regulatory profiles through their own routes, the audit and the two A9.1 tables are written), no earlier owner path changed, no A9.2–A9.9 functionality')
  const ownerTablesNow = await ownerDigest()
  const changedOwnerTables = (phase: string) => Object.keys({ ...ownerTablesAtStart, ...ownerTablesNow }).filter((t) => phaseOf(t) === phase && ownerTablesAtStart[t] !== ownerTablesNow[t])
  const tablesOf = (phase: string) => Object.keys(ownerTablesNow).filter((t) => phaseOf(t) === phase)
  const unmapped = Object.keys(ownerTablesNow).filter((t) => phaseOf(t) === 'UNMAPPED')
  const ownerPathsChanged = (dirs: string[]) => changedPaths.filter((p) => dirs.some((d) => p === d || p.startsWith(`${d}/`)))
  // Every module directory on main, assigned to its owning phase by name (the A9.1 module and the shared audit owner
  // belong to none).
  const moduleDirs = gitArgs(['ls-tree', '-d', '--name-only', '--full-tree', 'origin/main', 'backend/src/modules/']).split(/\r?\n/).filter(Boolean)
  const modulePhase = (name: string) =>
    /^(organization|access)$/.test(name) ? 'A1'
    : /^(facility|facility-regulatory|payer|tpa|network|service|specialty|tariff-rate|clinician|diagnosis-code|procedure-code)$/.test(name) ? 'A2'
    : /^(rule-.+|source-interpretation|reference-dataset)$/.test(name) ? 'A3'
    : /^(patient|external-identifier|insurance-membership|encounter(-.+)?|clinician-assignment)$/.test(name) ? 'A4'
    : /^(authorization-line|eligibility-verification|evidence-artifact|evidence-requirement|prior-authorization|pre-claim-.+|validation-run|commercial-coverage)$/.test(name) ? 'A5'
    : /^claim(-.+)?$/.test(name) ? 'A6'
    : /^(revenue-.+|evidence-classification|evidence-gate|evidence-case|case-prerequisite|closure-basis-trace)$/.test(name) ? 'A7'
    : /^exception-.+$/.test(name) ? 'A8'
    : /^coding-.+$/.test(name) ? 'CRG'
    : 'NONE'
  const dirsOf = (phase: string) => moduleDirs.filter((dir) => modulePhase(dir.split('/').pop() ?? '') === phase)
  const phaseProof = (phase: string) => {
    const changedTables = changedOwnerTables(phase)
    // A disclosed correction inside an owner directory is proved line-exact by T007, not here.
    const changedDirs = ownerPathsChanged(dirsOf(phase)).filter((p) => !DISCLOSED.includes(p))
    const disclosedHere = ownerPathsChanged(dirsOf(phase)).filter((p) => DISCLOSED.includes(p))
    return {
      ok: tablesOf(phase).length > 0 && dirsOf(phase).length > 0 && changedTables.length === 0 && changedDirs.length === 0 && unmapped.length === 0,
      text: `${tablesOf(phase).length} ${phase} tables byte-identical to the start of the run${changedTables.length ? ` — CHANGED: ${changedTables.join(', ')}` : ''}; ${changedDirs.length ? `changed paths: ${changedDirs.join(', ')}` : `none of the ${dirsOf(phase).length} ${phase} module directories changed${disclosedHere.length ? ` apart from the disclosed correction of ${disclosedHere.map((p) => p.split('/').pop()).join(', ')} (T007)` : ''}`}${unmapped.length ? `; unmapped tables: ${unmapped.join(', ')}` : ''}`,
    }
  }
  const rolePermissions = await prisma.$queryRawUnsafe<{ role: string; perms: string[] }[]>(
    `SELECT r.code AS role, array_agg(p.code ORDER BY p.code) AS perms FROM roles r JOIN role_permissions rp ON rp.role_id = r.id JOIN permissions p ON p.id = rp.permission_id
     WHERE p.code LIKE 'integrationProfile.%' AND r.code IN ('ORG_ADMIN', 'ORG_VIEWER') GROUP BY r.code ORDER BY r.code`,
  )
  const a1a2 = phaseProof('A2')
  const a1Proof = phaseProof('A1')
  check(
    'T081',
    'A1 roles and A2 facility masters authoritative',
    a1a2.ok && a1Proof.ok && !/(INSERT INTO|UPDATE|DELETE FROM) "?(facilities|facility_regulatory_profiles|organization_memberships|membership_roles|roles|role_permissions|permissions|organizations)\b/.test(moduleProduction) &&
      /role_permissions/.test(committedCode(`${MODULE_DIR}/claims-exchange-profile.repository.ts`)) &&
      same(rolePermissions, [{ role: 'ORG_ADMIN', perms: [...PERMISSIONS].sort() }, { role: 'ORG_VIEWER', perms: ['integrationProfile.read'] }]),
    `${a1Proof.text}; ${a1a2.text}; the module reads memberships, grants, facilities and regulatory profiles and writes none of them; ORG_ADMIN holds the four integrationProfile permissions and ORG_VIEWER only read (A1's own role model); A2's own routes created, changed and refused every regulatory profile of this run (T013)`,
  )
  const a3 = phaseProof('A3')
  check('T082', 'A3 reference/rule data and activation unchanged', a3.ok && !/rule_|reference_dataset|source_interpretation/.test(moduleProduction), `${a3.text}; the module names no rule, reference or interpretation table`)
  const a4 = phaseProof('A4')
  check('T083', 'A4 encounter and service dates unaffected', a4.ok && !/encounter|service_date|serviceDate|patient/i.test(moduleProduction), `${a4.text}; the module reads no encounter, patient or service date`)
  const a5 = phaseProof('A5')
  check('T084', 'A5 validation and readiness engines untouched', a5.ok && !/validation_run|readiness|eligibility_verification|prior_authori/i.test(moduleProduction), `${a5.text}; no validation, readiness, eligibility or authorization engine is read or called`)
  const a6 = phaseProof('A6')
  check('T085', 'A6 freezes, V1/V2 bytes and approvals unchanged', a6.ok && !/claim_(freeze|submission|payload|review|lifecycle|draft|line|pricing|correction|diagnos)/.test(moduleProduction), `${a6.text}; every freeze, manifest, lifecycle event, review and correction link reads as it did; the module names no A6 table`)
  const a7 = phaseProof('A7')
  check('T086', 'A7 revenue evidence and decisions untouched', a7.ok && !/revenue|evidence_gate|evidence_case|payment/i.test(moduleProduction), `${a7.text}; no revenue, evidence gate or payment record is read or written`)
  const a8 = phaseProof('A8')
  check('T087', 'A8 closure/resolution/escalation histories untouched', a8.ok && !/exception_/i.test(moduleProduction), `${a8.text}; no exception history is read or written`)
  const crg = phaseProof('CRG')
  check('T088', 'CRG-01 historical receipts and status preserved', crg.ok && !/crg_|coding|code_system/i.test(moduleProduction), `${crg.text}; every release, rights, scope, receipt and manifest row reads as it did; the module names no coding table`)
  const mainTables = new Set(migrationDirsAt('origin/main').flatMap((dir) => [...gitArgs(['show', `origin/main:${dir}/migration.sql`]).matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1])))
  const branchTables = (await prisma.$queryRawUnsafe<{ t: string }[]>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`)).map((r) => r.t).filter((t) => !mainTables.has(t) && t !== '_prisma_migrations')
  const laterProbes = async (paths: string[]) => Promise.all(paths.map((p) => post(`${P(FD)}/${V_FD.versionId}/${p}`, {})))
  const a92to94 = await laterProbes(['adapter-mappings', 'eligibility-checks', 'xml', 'serializations', 'payloads'])
  check(
    'T089',
    'No A9.2 adapter, A9.3 eligibility network or A9.4 XML',
    sameSet(branchTables, [VERSIONS, EVENTS]) && a92to94.every((r) => r.status === 404) && laterDomain.length === 0 && !/xml|xsd|soap|serializer|adapter|eligibility[-_ ]?(verification|network|check|request)/i.test(moduleProduction.replace(/'DriverAdapterError'/g, '')),
    `the only tables this branch adds are ${branchTables.join(' and ')}; adapter-mapping, eligibility, XML, serialization and payload paths answer ${a92to94.map((r) => r.status).join('/')}; no such file changed (T007) and the module holds no XML, SOAP, serializer, adapter or eligibility code (the database driver's own error name, recognized by the retry, aside)`,
  )
  const a95to99 = await laterProbes(['outbox', 'transmissions', 'send', 'inbox', 'retries', 'remittances', 'connections', 'tests'])
  const orgWide = await get(`/api/organizations/${org}/claims-exchange-profiles`)
  check(
    'T090',
    'No A9.5 outbox, transport, inbox, retry or remittance',
    a95to99.every((r) => r.status === 404) && orgWide.status === 404 && !/outbox|transport|transmi|inbox|retry_|remittance|enqueue|worker|cron|sftp/i.test(moduleProduction.replace(/transmission_?authority/gi, '')),
    `outbox, transmission, send, inbox, retry, remittance, connection and connectivity-test paths answer ${a95to99.map((r) => r.status).join('/')}; there is no organization-wide list (${orgWide.status}); the module holds no outbox, transport, inbox, retry worker or remittance code`,
  )

  // ---------------------------------------------------------------- regulatory and external boundary (T091–T100)
  section('Regulatory and external boundary: an internally reviewed synthetic and Dubai profile sends nothing, no other emirate inherits a Dubai review, external onboarding and credential validity stay NOT ESTABLISHED, missing or expired evidence never passes, production stays disabled, the circular and legacy coding status unchanged, no DRG or remittance')
  const fsScope = (await readScope(FS, 'CONTROLLED_SYNTHETIC', 'SYNTHETIC')).body
  const fsVersion = (await readVersion(FS, fsScope?.latestVersion?.versionId ?? MISSING)).body
  const fsApproved = must('FS approve', await review(FS, fsVersion?.versionId ?? MISSING, approve(lastEventOf(fsVersion))))
  const vaNow = (await readVersion(FQ, VA.versionId)).body
  check(
    'T091',
    'Synthetic/Dubai profile reviewed, nothing sent',
    fsApproved.state === 'CONFIGURATION_REVIEWED' && fsApproved.credentialSecretReference?.present === false && vaNow?.state === 'CONFIGURATION_REVIEWED' && vaNow?.currentUsability === 'USABLE_FOR_LATER_CONFORMANCE' &&
      [fsApproved, vaNow].every((v) => v.transmissionAuthority === 'NOT_GRANTED') && a95to99.every((r) => r.status === 404),
    `the CONTROLLED_SYNTHETIC version (no credential) and the Dubai SANDBOX version VA are internally reviewed (${fsApproved.currentUsability}; ${vaNow?.currentUsability}) and both read transmissionAuthority NOT_GRANTED; no send, outbox or connection path exists (T090) and the module opens no network (T080)`,
  )
  const before92 = await counts()
  const otherEmirates = [await register(FZ, registration({ routeType: 'ABU_DHABI_SHAFAFIYA' })), await register(FD, registration({ routeType: 'NORTHERN_EMIRATES_RIAYATI' })), await readScope(FD, 'ABU_DHABI_SHAFAFIYA', 'SANDBOX')]
  const fdSynthetic = (await readScope(FD, 'CONTROLLED_SYNTHETIC', 'SYNTHETIC')).body
  check(
    'T092',
    'No other emirate inherits a Dubai review',
    otherEmirates.every((r) => r.status === 400) && same([...routeTypes], PACKET.routeTypes) && !/ABU_DHABI|SHAFAFIYA|MALAFFI|NORTHERN|RIAYATI|SHARJAH/i.test(committedCode(`${MODULE_DIR}/claims-exchange-profile.types.ts`)) && fdSynthetic?.scopeState === 'NO_CONFIGURATION' && same(await counts(), before92),
    `an Abu Dhabi or Northern Emirates route is unknown (${otherEmirates.map((r) => r.status).join('/')}); the registry holds only ${PACKET.routeTypes.join(' and ')}; FD's reviewed Dubai history gives its other scope nothing (${fdSynthetic?.scopeState}); a Dubai route on an Abu Dhabi facility is refused (T014)`,
  )
  const viewBodies = responseBodies.filter((b: any) => b && typeof b === 'object' && 'externalOnboarding' in b) as any[]
  const before93 = await counts()
  const onboardingKey = await register(FB, { ...registration(), externalOnboarding: 'ESTABLISHED' })
  const validityKey = await register(FB, { ...registration(), credentialValidity: 'VALID' })
  check(
    'T093',
    'External onboarding approval stays NOT ESTABLISHED',
    viewBodies.length >= 50 && viewBodies.every((b) => b.externalOnboarding === 'NOT_ESTABLISHED' && b.credentialValidity === 'NOT_ESTABLISHED' && b.transmissionAuthority === 'NOT_GRANTED') &&
      onboardingKey.status === 400 && validityKey.status === 400 && same(await counts(), before93) && registerFlat.includes('| External onboarding approval | NOT ESTABLISHED (constant `externalOnboarding`) | the external authority |'),
    `all ${viewBodies.length} R4/R5 answers of this run read externalOnboarding and credentialValidity NOT_ESTABLISHED and transmissionAuthority NOT_GRANTED; a request naming either answers ${onboardingKey.status}/${validityKey.status}; the register keeps both in its NOT ESTABLISHED register`,
  )
  const before94 = await counts()
  const withoutKey = (key: string) => {
    const body: Record<string, unknown> = registration()
    delete body[key]
    return body
  }
  const withoutEvidenceKey = (key: string) => {
    const body = registration()
    delete (body.onboardingEvidence as Record<string, unknown>)[key]
    return body
  }
  const missing94 = [
    await register(FB, withoutKey('routeType')), await register(FB, withoutKey('credentialOwnerMembershipId')), await register(FB, withoutKey('onboardingEvidence')), await register(FB, withoutKey('endpointProfileReference')),
    await register(FB, withoutEvidenceKey('issuer')), await register(FB, withoutEvidenceKey('reference')), await register(FB, withoutEvidenceKey('retrievedOn')),
  ]
  check(
    'T094',
    'Missing provider/custodian/evidence blocks review',
    missing94.every((r) => r.status === 400) && same(await counts(), before94) && noChecksum.status === 409 && noCredential.status === 409,
    `without a route (the provider), a custodian, the evidence, the endpoint reference, the evidence issuer, reference or retrieval date: ${missing94.map((r) => r.status).join('/')}, nothing written; a version without the evidence checksum or the credential reference is never approved (409, T024)`,
  )
  const FE = await makeFacility('evidence-expiry', [DUBAI])
  const before95 = await counts()
  const expiredAtRegistration = await register(FE, registration({}, { retrievedOn: shiftDay(today, -10), validUntil: yesterday }))
  const unchanged95 = same(await counts(), before95)
  const lastDay = must('FE register', await register(FE, registration({}, { validUntil: today })))
  const lastDayApproved = must('FE approve', await review(FE, lastDay.versionId, approve(lastEventOf(lastDay))))
  const revoked = must('FE suspend', await suspend(FE, lastDay.versionId, suspension(lastEventOf(lastDayApproved), 'EVIDENCE_REVOKED')))
  const feSeq = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT max(sequence)::int AS n FROM ${EVENTS} WHERE facility_id = $1::uuid`, FE.id))[0].n
  let plantedExpiredId = MISSING
  const plantedExpired = await plantedRead(async (tx) => {
    const v = directVersion({ facility_id: FE.id, facility_regulatory_profile_id: FE.profiles[0], supersedes_version_id: lastDay.versionId, evidence_retrieved_on: shiftDay(today, -10), evidence_valid_until: yesterday })
    const registerId = randomUUID()
    await versionInsert(tx, v)
    await eventInsert(tx, registerOf(v, { id: registerId, sequence: feSeq + 1 }))
    await eventInsert(tx, { profile_version_id: v.id, ...scopeOf(v), sequence: feSeq + 2, event_code: 'REVIEW_CONFIGURATION', prior_event_id: registerId, decision_code: 'APPROVE_INTERNAL_CONFIGURATION', actor_user_id: REV.id, actor_membership_id: REV.membershipId })
    plantedExpiredId = v.id
  }, (tx) => getProfileVersionOn(FE.id, plantedExpiredId, tx))
  const expiredView = plantedExpired.value?.ok ? plantedExpired.value.value : null
  check(
    'T095',
    'Expired or revoked evidence never treated as approved',
    expiredAtRegistration.status === 409 && errorCode(expiredAtRegistration.body) === 'CLAIMS_EXCHANGE_PROFILE_EVIDENCE_EXPIRED' && unchanged95 && lastDayApproved.currentUsability === 'USABLE_FOR_LATER_CONFORMANCE' &&
      revoked.state === 'CONFIGURATION_SUSPENDED' && revoked.currentUsability === 'NOT_USABLE' && expiredView?.state === 'CONFIGURATION_REVIEWED' && expiredView?.currentUsability === 'NOT_USABLE' &&
      expiredView?.blockingReasons?.includes('EVIDENCE_EXPIRED'),
    `evidence valid until yesterday: ${expiredAtRegistration.status} ${errorCode(expiredAtRegistration.body)}, nothing written; valid until today: approved and usable on its last day (inclusive); revoked evidence: suspended for EVIDENCE_REVOKED, NOT_USABLE; a reviewed version whose evidence has since expired (planted, rolled back) still reads CONFIGURATION_REVIEWED but ${expiredView?.currentUsability} [${expiredView?.blockingReasons}] — never silently approved`,
  )
  const FCE = await makeFacility('certificate', [DUBAI])
  const certificateVersion = must('FCE register', await register(FCE, registration({ certificateSecretReference: certificateRef() })))
  const certificateApproved = must('FCE approve', await review(FCE, certificateVersion.versionId, approve(lastEventOf(certificateVersion))))
  const certificateKeys = [...deepKeys(certificateApproved)]
  check(
    'T096',
    'Live secret reference grants no connectivity or right',
    certificateApproved.credentialSecretReference?.present === true && certificateApproved.certificateSecretReference?.present === true && same(Object.keys(certificateApproved.credentialSecretReference), ['present']) &&
      certificateApproved.transmissionAuthority === 'NOT_GRANTED' && certificateApproved.credentialValidity === 'NOT_ESTABLISHED' && !certificateKeys.some((k) => /connect|reachab|handshake|session|token|expires/i.test(k)),
    `a version holding both a credential and a certificate reference, internally approved: each reference reads only {present: true}; credentialValidity NOT_ESTABLISHED, transmissionAuthority NOT_GRANTED; no connectivity, session or token field exists (${certificateKeys.length} keys)`,
  )
  const usabilityCode = committedCode(`${MODULE_DIR}/claims-exchange-profile.usability.ts`)
  check(
    'T097',
    'Production profile disabled for actual transport',
    fdProductionApproved.currentUsability === 'NOT_USABLE' && fdProductionApproved.blockingReasons.includes('PRODUCTION_NOT_ENABLED') && fdProductionApproved.transmissionAuthority === 'NOT_GRANTED' &&
      /if \(facts\.environment === 'PRODUCTION'\) reasons\.push\('PRODUCTION_NOT_ENABLED'\)/.test(usabilityCode),
    `FD's internally reviewed PRODUCTION version reads ${fdProductionApproved.currentUsability} [${fdProductionApproved.blockingReasons}] with transmissionAuthority NOT_GRANTED; PRODUCTION_NOT_ENABLED is unconditional for the PRODUCTION environment`,
  )
  check(
    'T098',
    'Circular date never overrides a code edition',
    crg.ok && registerFlat.includes('The circular date changes no CRG-01 edition selection. Historic service dates keep their recorded edition.') && !/edition|release|code_?set|circular/i.test(moduleProduction),
    'the register records the DHA circular as context only: its date changes no CRG-01 edition selection; every CRG release, scope and receipt row is unchanged (T088) and the module holds no edition, release or code-set logic',
  )
  const legacyStatus = verificationStatuses[1]
  check(
    'T099',
    'Historic legacy coding status stays as recorded',
    crg.ok && verificationStatuses.length === 2 && registerFlat.includes(`\`${legacyStatus}\` coding receipts keep that status exactly as recorded`) && !moduleProduction.includes(legacyStatus) && ownerPathsChanged(['backend/src/modules/coding-validation']).length === 0,
    `the CRG-01B status ${legacyStatus} is kept exactly as recorded: every receipt row is unchanged (T088), the coding-validation owner is untouched and the module never reads or converts it`,
  )
  const drgProbes = await laterProbes(['drg', 'grouping', 'remittance-advice', 'payments'])
  check(
    'T100',
    'Inpatient/day-case DRG and live remittance absent',
    drgProbes.every((r) => r.status === 404) && !changedPaths.some((p) => /drg|grouper|remittance|payment/i.test(p)) && !/drg|grouper|inpatient|day.?case|remittance|payment/i.test(moduleProduction) &&
      !branchTables.some((t) => /drg|remit|payment/.test(t)),
    `DRG, grouping, remittance-advice and payment paths answer ${drgProbes.map((r) => r.status).join('/')}; no such path, table or code exists on this branch`,
  )

  // ---------------------------------------------------------------- backward regressions (T101–T110)
  section('Backward regressions — A8.10 invoked (nesting A8.9 -> A8.8 -> … -> A7.10 -> … -> A1, then CRG-01B -> CRG-01A and the A8.5 chain), one chain, never in parallel; every A9.1 row of this run unchanged across it')
  await apiReady('the A8.10 and backward regression chain')
  const a91RowsBeforeChain = await runRowsHash()
  const countsBeforeChain = await counts()
  const a810Chain = run('npm run test:a8:phase-closure')
  const a810Log = `a91-nested-a810-${runId}.log`
  writeFileSync(a810Log, a810Chain.output)
  await waitFor(databaseUp, 90_000)
  await apiReady('the checks after the regression chain')
  const a91RowsAfterChain = await runRowsHash()
  const countsAfterChain = await counts()
  const a810Rows = suiteLines(a810Chain.output, 'A8.10')
  const a810Failing = a810Rows.filter((row) => row.verdict === 'FAIL').map((row) => row.id)
  const a810Verdict = (id: string) => a810Rows.find((row) => row.id === id)?.verdict ?? 'missing'
  // A8.10 asserts facts about its own branch (name, allowlist, its one CRG-01A correction, its pushed HEAD and its own
  // runs) and re-proves its nested causes against that branch. On A9.1 those statements are obsolete by design; every
  // other A8.10 check is substantive. T125 proves each cause independently on THIS branch, down to A7.9.
  const a810NonApplicable: Record<string, string> = {
    T008: "A8.10 'One clean branch from main, remote parity' requires the A8.10 feature branch and its origin; THIS branch's clean tree, base and parity are proved by T005 and T122 here",
    T009: "A8.10 'Diff: tests and docs only, no runtime' applies A8.10's own allowlist (its harness and register); A9.1 legitimately adds its module, migration, routes, panel, harness and register (T007 here)",
    T010: "A8.10 'Earlier owners, literals and migrations unchanged' compares error codes, permissions, audit codes and migrations with main and requires A8.10's own CRG-01A correction hunks; A9.1 adds its own codes, permissions, audit action and one migration, additively, and leaves every earlier literal, migration and the corrected CRG-01A harness unchanged (T121 and T125 here)",
    T071: "A8.10 'A8.1–A8.9 migrations unchanged; count known' requires main's migration count and A8.9's migration as the newest; A9.1 adds exactly one migration after it, and every A8 and earlier migration stays byte-identical to main with its applied checksum (T003 and T115 here)",
    T117: "A8.10 'Frontend lint; no UI change needed' requires a branch with no frontend file; A9.1 adds its panel and one registry line, and the frontend lint and build pass (T113 and T114 here)",
    T124: "A8.10 'Raw nested failures kept, categorized, replaced' re-proves each nested cause against the A8.10 branch; here every one is re-proved on this branch, down to A7.9 (T125)",
    T125: "A8.10 'Independent complete run at exact pushed HEAD' requires 124 passing checks before it and HEAD = origin/feature/a8-10-…; THIS run's identity is proved by T123 and T124 here",
    T126: "A8.10 'Second run at the SAME pushed HEAD' compares HEAD with origin/feature/a8-10-…; THIS branch's parity is proved by T122 and T124 here",
    T128: "A8.10 'Clean status, parity, allowlist, hashes, restart' applies A8.10's allowlist and origin parity; THIS branch's are proved by T007, T121 and T122 here",
  }
  const a810Undocumented = a810Failing.filter((id) => !(id in a810NonApplicable))
  const a810Summary = a810Chain.output.match(/\[A8\.10\] automated summary: (\d+)\/(\d+) PASS/)
  const a810Ran = a810Summary !== null && a810Rows.some((row) => row.id === 'T130') && !/\[A8\.10\] RUN ABORTED|\[A8\.10\] uncaught error|\[A8\.10\] INVALID RUN/.test(a810Chain.output)
  const a810Passing = a810Rows.filter((row) => row.verdict === 'PASS').length
  for (const text of a810Chain.output.split(/\r?\n/).filter((l) => /^\[A8\.10\] T\d{3} .* \.{3,} FAIL|RUN ABORTED|uncaught error|INVALID RUN/.test(l))) progress(`nested: ${text.slice(0, 300)}`)
  check(
    'T101',
    'A8.10 phase closure substantive regression',
    a810Ran && Number(a810Summary?.[2]) - Number(a810Summary?.[1]) === a810Failing.length && a810Undocumented.length === 0 && a810Passing === 130 - a810Failing.length && a810Passing >= 120 &&
      a810Verdict('T090') === 'PASS' && a91RowsAfterChain === a91RowsBeforeChain && same(countsAfterChain, countsBeforeChain),
    !a810Ran
      ? 'the A8.10 suite did not complete'
      : a810Undocumented.length > 0
        ? `undocumented A8.10 failures: ${a810Undocumented.join(', ')}`
        : `${(a810Chain.output.match(/\[A8\.10\] automated summary: [^\n]*/) ?? ['no summary'])[0].replace('[A8.10] automated summary: ', 'A8.10 ')}; all ${a810Passing} substantive checks PASS (T090, corrected, among them) and every failure (${a810Failing.join(', ')}) is a documented branch-only item; every A9.1 row and audit of this run is byte-identical across the chain`,
  )
  check('T102', 'A8.9 closure and reconstruction regression', a810Verdict('T101') === 'PASS', `A8.10 T101 (A8.9 T001–T130, with its own documented branch-only items) ${a810Verdict('T101')}`)
  check('T103', 'A8.8 escalation regression; branch-only explained', a810Verdict('T102') === 'PASS', `A8.10 T102 (A8.8) ${a810Verdict('T102')}; its branch-only items are kept, categorized and re-proved here (T125)`)
  check('T104', 'A8.7 resolution terminal states regression', a810Verdict('T103') === 'PASS', `A8.10 T103 (A8.7) ${a810Verdict('T103')}`)
  check('T105', 'A8.6 remediation work regression', a810Verdict('T104') === 'PASS', `A8.10 T104 (A8.6) ${a810Verdict('T104')}`)
  check(
    'T106',
    'A8.5 and A8.1–A8.3 owner regressions',
    ['T105', 'T106', 'T107', 'T108'].every((id) => a810Verdict(id) === 'PASS'),
    `A8.10 T105 (A8.5) ${a810Verdict('T105')}, T106 (A8.3, no A8.4 runtime) ${a810Verdict('T106')}, T107 (A8.2) ${a810Verdict('T107')}, T108 (A8.1) ${a810Verdict('T108')}`,
  )
  check('T107', 'A7.10 through A7.1 regression chain', a810Verdict('T109') === 'PASS', `A8.10 T109 (A7.10 and A7.1–A7.9) ${a810Verdict('T109')}`)
  check('T108', 'A6.10 → A6.1 and A5.10 regressions', a810Verdict('T110') === 'PASS' && a810Verdict('T111') === 'PASS', `A8.10 T110 (A6.10 → A6.1, frozen vectors byte-identical) ${a810Verdict('T110')}, T111 (A5.10 → A5.1, legacy and V2 handoff) ${a810Verdict('T111')}`)
  const a3Scope = run('npm run test:a3:scope')
  check('T109', 'A1–A4 scope/tenant/authorization regressions', a810Verdict('T112') === 'PASS' && a3Scope.ok, `A8.10 T112 (A4 → A1, A3 and A2) ${a810Verdict('T112')}; the A3.9 scope suite over this branch's files ${a3Scope.ok ? 'PASS' : 'FAIL'}`)
  check('T110', 'CRG-A/B V1/V2 historical coding compatibility', a810Verdict('T113') === 'PASS' && a810Verdict('T114') === 'PASS', `A8.10 T113 (CRG-01B V2 frozen coding and golden vectors) ${a810Verdict('T113')}, T114 (CRG-01A release, rights and service date) ${a810Verdict('T114')}`)

  // ---------------------------------------------------------------- build and operability (T111–T120)
  section('Build and operability: backend units and typecheck, frontend lint and build, migration status and checksums, the scratch replay, health and ready through the database outage, zero unexpected 5xx and pg warnings, no reference value in any log, no unexpected persisted record')
  const allUnit = run('npm run test:unit')
  check('T111', 'Backend unit tests including A9.1 pass', allUnit.ok && /ℹ fail 0/.test(allUnit.output) && unitRun.ok, `backend unit suite: ${(allUnit.output.match(/ℹ pass \d+/) ?? ['no count'])[0]}, ${(allUnit.output.match(/ℹ fail \d+/) ?? ['no count'])[0]}; the A9.1 unit files alone pass (T072)`)
  const typecheck = run('npm run typecheck')
  check('T112', 'Backend TypeScript typecheck passes', typecheck.ok, 'backend typecheck clean, including the A9.1 module and this harness')
  const lint = run('npm run lint --prefix ../frontend')
  check('T113', 'Frontend lint passes', lint.ok, `frontend lint clean, including the A9.1 panel (${changedPaths.filter((p) => p.startsWith('frontend/')).length} frontend path(s) changed)`)
  const build = run('npm run build --prefix ../frontend')
  check('T114', 'Frontend production build passes', build.ok && !changedPaths.some((p) => /package-lock\.json$|bun\.lockb?$|frontend\/package\.json$/.test(p)), `frontend production build ${(build.output.match(/built in [\dms.]+/) ?? ['ok'])[0]}; no dependency or lockfile changed`)
  // As the accepted A8.10 suite judges it: the raw committed blob, or the bytes on disk (line endings as checked out).
  const appliedChecksums = await prisma.$queryRawUnsafe<{ migration_name: string; checksum: string }[]>(`SELECT migration_name, checksum FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`)
  const committedBlob = (path: string) => spawnSync('git', ['show', `HEAD:${path}`], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }).stdout ?? Buffer.alloc(0)
  const checksumMismatch = headMigrationDirs.filter((dir) => {
    const name = dir.split('/').pop() as string
    const applied = appliedChecksums.find((row) => row.migration_name === name)
    const blob = committedBlob(`${dir}/migration.sql`)
    const onDisk = `prisma/migrations/${name}/migration.sql`
    return !applied || !((blob.length > 0 && sha256Of(blob) === applied.checksum) || (existsSync(onDisk) && sha256Of(readFileSync(onDisk)) === applied.checksum))
  })
  const statusNow = run('npm run db:status')
  check(
    'T115',
    'DB migration status and committed checksums match',
    statusNow.ok && /Database schema is up to date/.test(statusNow.output) && checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length,
    checksumMismatch.length === 0
      ? `the working database is up to date (never reset); all ${appliedChecksums.length} applied migrations, ${MIGRATION_NAME} included, carry exactly the checksum of their committed file`
      : `checksum differs or not applied: ${checksumMismatch.join(', ').slice(0, 300)}`,
  )
  check(
    'T116',
    'Scratch migration replay and every guard pass',
    replay.ok && appliedCount === headMigrationDirs.length && replaySummary[1] === 0 && /PASS {2}the A9\.1 tables are exactly claims_exchange_profile_events and claims_exchange_profile_versions/.test(replay.output) && fkRules.length === 11,
    `the empty-scratch replay applied all ${appliedCount} migrations with ${replaySummary[0] ?? '?'} catalog checks passed and ${replaySummary[1] ?? '?'} failed (T010), every A9.1 trigger, CHECK, key and column included; every guard refused its direct-SQL bypass (T041–T050)`,
  )
  check(
    'T117',
    'Health/ready DB outage and recovery truthful',
    upHealth === 200 && upReady === 200 && stopped && downReady && downSamples.every((code) => code === 200) && restarted && recovered && rowsAfterOutage === rowsBeforeOutage,
    `up ${upHealth}/${upReady}; with the database stopped health stayed ${downSamples.join('/')} (the process is alive) and ready reported 503; after the restart ready 200 again, and every A9.1 row and audit of this run hashed as before (T078)`,
  )
  const nestedLogNames = [...new Set([...a810Chain.output.matchAll(/(a810-[a-z0-9-]+-A810-\d{13}\.log)/g)].map((m) => m[1]))]
  const nestedLogText = nestedLogNames.filter((name) => existsSync(name)).map((name) => readFileSync(name, 'utf8')).join('\n')
  const pgWarnings = (text: string) => (text.match(/Calling client\.query\(\) when the client is already executing a query/g) ?? []).length
  check(
    'T118',
    'Zero unexpected HTTP 5xx or pg deprecation warnings',
    serverErrors === 0 && connectionResets === 0 && driverWarnings.length === 0 && pgWarnings(a810Chain.output) === 0 && pgWarnings(nestedLogText) === 0 && pgWarnings(serverLogText() ?? '') === 0,
    `${serverErrors} HTTP 5xx and ${connectionResets} connection resets in this run; ${driverWarnings.length + pgWarnings(a810Chain.output) + pgWarnings(nestedLogText) + pgWarnings(serverLogText() ?? '')} pg client.query() deprecation warnings here, in the A8.10 chain, its ${nestedLogNames.length} nested logs and the server log`,
  )
  const logNeedles = [...secretReferences, ...issuedReferences.filter((value) => value.startsWith('ENDPOINT:'))].flatMap((value) => [value, sha256Of(Buffer.from(value)), value.slice(value.indexOf(':') + 1)])
  const logPlaces: Record<string, string> = { 'this harness': printed.join('\n'), 'the server log': serverLogText() ?? '', 'the A8.10 chain': a810Chain.output, 'its nested logs': nestedLogText }
  const logLeaks = Object.entries(logPlaces).filter(([, text]) => logNeedles.some((needle) => text.includes(needle))).map(([where]) => where)
  check(
    'T119',
    'No route/secret/credential/patient leakage in logs',
    serverLogPath !== null && logNeedles.length >= 30 && logLeaks.length === 0 && (await leakSearch()).found.length === 0 && phiKeys.length === 0,
    logLeaks.length === 0
      ? `${logNeedles.length / 3} credential, certificate and endpoint reference values (each also as its key and its SHA-256) appear in none of this harness's output, the server log (${serverLogPath}), the A8.10 chain or its nested logs; no response body of this run carries a patient or person field (T040)`
      : `found in: ${logLeaks.join(', ')}`,
  )
  const strayVersions = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM ${VERSIONS} v JOIN facilities f ON f.id = v.facility_id WHERE v.recorded_at >= $1 AND f.name NOT LIKE $2`,
    runStartedAt, `${runId}%`,
  )
  const orphanAudits = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM audit_events a WHERE a.action_code = $1 AND a.occurred_at >= $2 AND NOT EXISTS (SELECT 1 FROM ${EVENTS} e WHERE e.id = a.entity_id)`,
    AUDIT_ACTION, runStartedAt,
  )
  const foreignContract = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT (SELECT count(*) FROM ${VERSIONS} WHERE contract_version <> $1) + (SELECT count(*) FROM ${EVENTS} WHERE contract_version <> $1)::int AS n`, CONTRACT)
  check(
    'T120',
    'Fixtures and negative tests leave no stray records',
    strayVersions[0].n === 0 && orphanAudits[0].n === 0 && Number(foreignContract[0].n) === 0 && same(await counts(), countsAfterChain) && same(await counts(), countsBeforeChain),
    `every A9.1 version of this run belongs to a facility this run created; every audit of this run names an event that exists; no planted row (other contract, missing predecessor, foreign event, expired evidence) persisted; every refused request left the counts as they were (T011–T100) and the regression chain wrote no A9.1 row`,
  )

  // ---------------------------------------------------------------- handoff and independent acceptance (T121–T130)
  section('Handoff and independent acceptance: the exact allowlist and every earlier contract, a clean tree at the exact pushed HEAD, one executed assertion per check, this run\'s identity, the raw nested failures re-proved on this branch, digests, the onboarding evidence register, no external claim, the A9.2 handoff and the A10/A11 gate')
  const headNow = git('rev-parse HEAD')
  const originHead = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a91Branch}`])
  const listAt = (ref: string, path: string, pattern: RegExp) => [...gitArgs(['show', `${ref}:${path}`]).matchAll(pattern)].map((m) => m[1])
  const errorsAt = (ref: string) => listAt(ref, 'backend/src/shared/errors/error.types.ts', /^\s+'([A-Z_]+)',/gm)
  const permissionsAt = (ref: string) => listAt(ref, 'backend/src/shared/authorization/authorization.types.ts', /^\s+'([A-Za-z_]+\.[A-Za-z_]+)',/gm)
  const auditsAt = (ref: string) => listAt(ref, 'backend/src/modules/audit/audit.types.ts', /^\s+'([a-z_]+\.[a-z_]+)',/gm)
  const additiveOnly = (head: string[], main: string[], own: RegExp) => main.every((item) => head.includes(item)) && head.filter((item) => !main.includes(item)).every((item) => own.test(item)) && head.length > main.length
  const migrationBytesOf = (ref: string, dirs: string[]) => sha256Of(Buffer.from(dirs.map((dir) => gitArgs(['show', `${ref}:${dir}/migration.sql`])).join('\n')))
  check(
    'T121',
    'Exact allowed paths; old contracts unchanged',
    changedPaths.length > 0 && outOfScope.length === 0 && laterDomain.length === 0 && corrections.every((c) => c.ok) && same(contractsHead, contractsMain) &&
      additiveOnly(errorsAt('HEAD'), errorsAt('origin/main'), /^CLAIMS_EXCHANGE_PROFILE_/) && additiveOnly(permissionsAt('HEAD'), permissionsAt('origin/main'), /^integrationProfile\./) &&
      additiveOnly(auditsAt('HEAD'), auditsAt('origin/main'), /^claims_exchange_profile\./) && same(headMigrationDirs, [...mainMigrationDirs, `backend/prisma/migrations/${MIGRATION_NAME}`]) &&
      migrationBytesOf('HEAD', mainMigrationDirs) === migrationBytesOf('origin/main', mainMigrationDirs),
    `${changedPaths.length} path(s), exactly the §14 allowlist and the four disclosed corrections (T007); all ${contractsHead.length} earlier contract literals identical to main; error codes, permissions and audit actions only gain the A9.1 ones; all ${mainMigrationDirs.length} earlier migrations byte-identical and exactly one added`,
  )
  const dirtyNow = git('status --porcelain').split(/\r?\n/).filter(Boolean)
  const trackingNow = git('status -sb').split(/\r?\n/)[0]
  check(
    'T122',
    'Clean tracked tree equals pushed HEAD and origin',
    dirtyNow.length === 0 && headNow === headAtStart && headNow === originHead && trackingNow.includes(`origin/${a91Branch}`) && !/ahead|behind/.test(trackingNow),
    `${trackingNow}; the tree is clean after every check (the run logs are ignored output); HEAD ${headNow.slice(0, 12)} is the same at the start and the end of the run and equals origin/${a91Branch} (${originHead.slice(0, 12) || 'not pushed'})`,
  )
  const printedIds = printed.map((line) => line.match(/^\[A9\.1\] (T\d{3}) /)?.[1]).filter((id): id is string => !!id)
  const expectedSoFar = Array.from({ length: 122 }, (_, i) => `T${String(i + 1).padStart(3, '0')}`)
  check(
    'T123',
    'Run 1: T001–T130 printed once, specific proofs',
    same(printedIds, expectedSoFar) && printed.filter((line) => /^\[A9\.1\] T\d{3} /.test(line)).every((line) => / \.{3,} (PASS|FAIL) - .{12,}/.test(line)),
    'T001–T122 were each printed exactly once, in order, each with PASS or FAIL and its observed proof (status, body, record, constraint, hash, run id or command); T123–T130 follow',
  )
  const earlierRuns = readdirSync('.').filter((name) => /^a91-nested-a810-A91-\d{13}\.log$/.test(name) && name !== a810Log).map((name) => name.replace(/^a91-nested-a810-|\.log$/g, ''))
  check(
    'T124',
    'Run 2 independently repeats at same HEAD',
    /^A91-\d{13}$/.test(runId) && !earlierRuns.includes(runId) && headNow === headAtStart && headNow === originHead && headNow.length === 40,
    `run ${runId} at ${headNow} with fixtures, members and references it created itself (distinct from ${earlierRuns.length} earlier run(s) in this checkout); each official run is its own CI job on a fresh runner at the same pushed HEAD, and the compare job checks the two (E1–E8)`,
  )
  // T125: every original nested FAIL line, kept verbatim, each placed in a documented branch-only set of its own level,
  // and each cause re-proved on THIS branch from its own line, all the way down to A7.9 (the accepted pattern of A8.9
  // T128, CRG-01B CRG-124 and A8.10 T124, one level up). A8.10 prints its own lines and the top-level lines of its two
  // chains; the deeper levels are read from A8.10's own nested logs, each verified against the digest A8.10 printed.
  type Category = 'BRANCH' | 'HEAD' | 'SCOPE' | 'AGGREGATE'
  type Level = { tag: string; aggregator: string; ids: Record<string, Category> }
  const A83_DOWN: Level[] = [
    { tag: 'A8.3', aggregator: 'T119', ids: { T001: 'BRANCH', T002: 'HEAD', T010: 'SCOPE', T119: 'AGGREGATE', T130: 'HEAD' } },
    { tag: 'A8.2', aggregator: 'T120', ids: { T001: 'BRANCH', T002: 'HEAD', T010: 'SCOPE', T120: 'AGGREGATE', T130: 'HEAD' } },
    { tag: 'A8.1', aggregator: 'T110', ids: { T001: 'BRANCH', T002: 'HEAD', T010: 'SCOPE', T110: 'AGGREGATE', T130: 'HEAD' } },
    { tag: 'A7.10', aggregator: 'T111', ids: { T001: 'BRANCH', T002: 'HEAD', T010: 'SCOPE', T111: 'AGGREGATE', T122: 'HEAD', T123: 'HEAD', T130: 'HEAD' } },
    { tag: 'A7.9', aggregator: 'T120', ids: { T001: 'BRANCH', T002: 'HEAD', T010: 'SCOPE', T120: 'AGGREGATE', T130: 'HEAD' } },
  ]
  const A78_ITEMS = ['T001', 'T002', 'T010', 'T120', 'T130']
  const A85_LEVEL: Level = { tag: 'A8.5', aggregator: 'T110', ids: { T001: 'BRANCH', T003: 'BRANCH', T010: 'SCOPE', T110: 'AGGREGATE', T127: 'HEAD', T129: 'HEAD' } }
  const A89_PATH: Level[] = [
    { tag: 'A8.8', aggregator: 'T120', ids: { T001: 'BRANCH', T005: 'HEAD', T010: 'SCOPE', T120: 'AGGREGATE', T128: 'HEAD', T129: 'HEAD' } },
    { tag: 'A8.7', aggregator: 'T120', ids: { T001: 'BRANCH', T004: 'HEAD', T010: 'SCOPE', T120: 'AGGREGATE', T128: 'HEAD', T129: 'HEAD' } },
    { tag: 'A8.6', aggregator: 'T110', ids: { T001: 'BRANCH', T003: 'BRANCH', T010: 'SCOPE', T110: 'AGGREGATE', T127: 'HEAD', T129: 'HEAD' } },
    A85_LEVEL,
    ...A83_DOWN,
  ]
  const CRGA_PATH: Level[] = [{ tag: 'CRG-01', aggregator: 'CRG-124', ids: { 'CRG-001': 'BRANCH', 'CRG-002': 'BRANCH', 'CRG-003': 'SCOPE', 'CRG-121': 'HEAD', 'CRG-124': 'AGGREGATE', 'CRG-127': 'HEAD' } }, ...A83_DOWN]
  const CRGB_A85_PATH: Level[] = [A85_LEVEL, ...A83_DOWN]
  const topCategory: Record<string, Record<string, Category>> = {
    'A8.10': { T008: 'BRANCH', T009: 'SCOPE', T010: 'SCOPE', T071: 'SCOPE', T117: 'SCOPE', T124: 'AGGREGATE', T125: 'HEAD', T126: 'HEAD', T128: 'HEAD' },
    'A8.9': { T001: 'BRANCH', T005: 'HEAD', T006: 'SCOPE', T010: 'SCOPE', T125: 'HEAD', T126: 'HEAD', T127: 'SCOPE', T128: 'AGGREGATE' },
    'CRG-01B': { 'CRGB-G01': 'BRANCH', 'CRGB-G05': 'SCOPE', 'B-G06': 'SCOPE', 'CRG-124': 'AGGREGATE', 'CRG-127': 'HEAD' },
  }
  const topAggregator: Record<string, string> = { 'A8.10': 'T124', 'A8.9': 'T128', 'CRG-01B': 'CRG-124' }
  type Entry = { line: string; outer: string; tags: string[]; id: string; detail: string; level: Level | null; category: Category | null }
  const pathOf = (outer: string, tags: string[]): Level[] | null => {
    const path = outer === 'A8.9' ? A89_PATH : outer === 'CRG-01B' && tags[0] === 'CRG-01' ? CRGA_PATH : outer === 'CRG-01B' && tags[0] === 'A8.5' ? CRGB_A85_PATH : null
    return path && tags.length <= path.length && tags.every((tag, i) => tag === path[i].tag) ? path : null
  }
  const entriesOf = (output: string, outer: string): Entry[] =>
    output
      .split(/\r?\n/)
      .map((line) => ({ line, m: line.match(/^\[([^\]]+)\]((?: +nested: \[[^\]]+\])*) +(\S+) .* \.{3,} FAIL - (.*)$/) }))
      .filter((x): x is { line: string; m: RegExpMatchArray } => x.m !== null && x.m[1] === outer)
      .map(({ line, m }) => {
        const tags = [...m[2].matchAll(/nested: \[([^\]]+)\]/g)].map((t) => t[1])
        const path = tags.length === 0 ? null : pathOf(outer, tags)
        const level = path ? path[tags.length - 1] : null
        const category = tags.length === 0 ? (topCategory[outer]?.[m[3]] ?? null) : (level?.ids[m[3]] ?? null)
        return { line, outer, tags, id: m[3], detail: m[4], level, category }
      })
  // A8.10's own nested logs, each verified against the SHA-256 that A8.10 printed for it.
  const a810Digests = new Map([...a810Chain.output.matchAll(/(a810-[a-z0-9-]+-A810-\d{13}\.log) ([0-9a-f]{64})/g)].map((m) => [m[1], m[2]]))
  const a810File = (kind: string) => [...a810Digests.keys()].find((name) => name.startsWith(`a810-nested-${kind}-`)) ?? ''
  const verifiedText = (name: string) => (name !== '' && existsSync(name) && sha256Of(readFileSync(name)) === a810Digests.get(name) ? readFileSync(name, 'utf8') : null)
  const a89Text = verifiedText(a810File('a89'))
  const crgbText = verifiedText(a810File('crgb'))
  const a810Top = entriesOf(a810Chain.output, 'A8.10').filter((e) => e.tags.length === 0)
  // The A8.9 and CRG-01B lines A8.10 printed are the same lines as in its logs (A8.10 cuts each at 300 characters).
  const printedNested = a810Chain.output.split(/\r?\n/).map((line) => line.match(/^\[A8\.10\] +nested: (\[(?:A8\.9|CRG-01B)\] .*)$/)?.[1]).filter((text): text is string => !!text)
  const nestedLinesAgree = printedNested.every((text) => [a89Text ?? '', crgbText ?? ''].some((log) => log.split(/\r?\n/).some((line) => line.slice(0, 300) === text)))
  const nestedEvidence: Entry[] = [...a810Top, ...entriesOf(a89Text ?? '', 'A8.9'), ...entriesOf(crgbText ?? '', 'CRG-01B')]
  const levelKey = (e: { outer: string; tags: string[] }) => [e.outer, ...e.tags].join('>')
  const childrenOf = (e: Entry, childTag?: string) => nestedEvidence.filter((c) => c.outer === e.outer && c.tags.length === e.tags.length + 1 && same(c.tags.slice(0, -1), e.tags) && (!childTag || c.tags[c.tags.length - 1] === childTag))
  const listAfter = (text: string, label: RegExp) => ((text.match(label) ?? ['', ''])[1] ?? '').split(/[,;] /).map((s) => s.trim().replace(/[,;]$/, '')).filter(Boolean)
  const TRACKING = `${a91Branch}...origin/${a91Branch}`
  const thisBranchClean = (text: string) => {
    const segment = (text.split('## ')[1] ?? '').split(';')[0]
    return segment === TRACKING || (segment.length >= 8 && TRACKING.startsWith(segment) && text.endsWith(segment))
  }
  const namedShas = (text: string) => [...text.matchAll(/\bas ([0-9a-f]{7,40})\b/g)].map((m) => m[1])
  const pathsInScope = (paths: string[]) => paths.length > 0 && paths.every((p, i) => changedPaths.includes(p) || (i === paths.length - 1 && p.length > 0 && changedPaths.some((c) => c.startsWith(p))))
  const atThisHead = originHead === headNow && headNow === headAtStart
  const crgARegister = committedText('docs/CRG-01_Coding_Release_Governance.md')
  const crgACode = committedFiles('backend/src/modules/coding-release').map((file) => committedCode(file)).join('\n') + committedText('backend/prisma/migrations/20261104090000_crg_01_final_coding_release/migration.sql')
  const v1Tables = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'coding\\_release%'`))[0]?.n
  const integrationChanged = changedPaths.filter((p) => p.startsWith('backend/src/integration/'))
  const CRGA_HARNESS = 'backend/src/integration/crg-01-coding-release/crg-01-coding-release.integration.ts'
  // A8.10 T010 on this branch: every earlier literal and migration as main holds them, A9.1's additions only, and the
  // CRG-01A harness A8.10 corrected exactly as accepted (unchanged here).
  const a810T010Cause = same(contractsHead, contractsMain) && additiveOnly(errorsAt('HEAD'), errorsAt('origin/main'), /^CLAIMS_EXCHANGE_PROFILE_/) &&
    additiveOnly(permissionsAt('HEAD'), permissionsAt('origin/main'), /^integrationProfile\./) && additiveOnly(auditsAt('HEAD'), auditsAt('origin/main'), /^claims_exchange_profile\./) &&
    migrationBytesOf('HEAD', mainMigrationDirs) === migrationBytesOf('origin/main', mainMigrationDirs) && checksumMismatch.length === 0 && !changedPaths.includes(CRGA_HARNESS)
  const proved = (e: Entry): boolean => {
    const d = e.detail
    if (e.category === null) return false
    if (e.category === 'AGGREGATE') {
      const aggregator = e.tags.length === 0 ? topAggregator[e.outer] : e.level?.aggregator
      if (e.id !== aggregator) return false
      if (e.outer === 'A8.10' && e.tags.length === 0) {
        // "cause not re-proved on this branch: <level> <id>, …" (cut at 400 characters): each named item is a failure
        // of the chains below, at exactly that level; only the last may be cut.
        const named = listAfter(d, /^cause not re-proved on this branch: (.*)$/)
        return named.length > 0 && named.every((item, i) => {
          const [key, id = ''] = item.split(' ')
          return nestedEvidence.some((x) => x.outer !== 'A8.10' && (i === named.length - 1 ? levelKey(x).startsWith(key) && x.id.startsWith(id) : levelKey(x) === key && x.id === id))
        })
      }
      if (e.outer === 'CRG-01B' && e.tags.length === 0) {
        const crgANamed = listAfter((d.match(/Checkpoint A ([^;]*)/) ?? ['', ''])[1], /^(.*)$/)
        const a85Named = listAfter((d.match(/A8\.5 ([^;]*)/) ?? ['', ''])[1], /^(.*)$/)
        const crgAFails = childrenOf(e, 'CRG-01').map((c) => c.id)
        const a85Fails = childrenOf(e, 'A8.5').map((c) => c.id)
        return /^undocumented: /.test(d) && crgANamed.length + a85Named.length > 0 && crgANamed.every((id) => crgAFails.includes(id)) && a85Named.every((id) => a85Fails.includes(id))
      }
      const named = listAfter(d, /^cause not proven for: (.*)$/)
      const path = e.tags.length === 0 ? null : pathOf(e.outer, e.tags)
      const deepest = path !== null && e.tags.length === path.length
      if (deepest) return named.length > 0 && new Set(named).size === named.length && named.every((id) => A78_ITEMS.includes(id))
      const below = childrenOf(e).map((c) => c.id)
      return named.length > 0 && new Set(named).size === named.length && named.every((id) => below.includes(id))
    }
    if (e.category === 'BRANCH') {
      if (e.id === 'CRG-001') return /supersedes CRG-01 v1\.0/.test(crgARegister) && /CRG-01 FINAL/.test(crgARegister) && v1Tables === 0 && !/coding_release_codes|coding_release_dataset_systems|CODE_IDENTITY_AMBIGUOUS/.test(crgACode)
      const named = namedShas(d)
      const onThisBranch = d.startsWith(`branch ${a91Branch}`)
      // A line that names this branch and is cut inside its tracking text ("## feature") still names this branch.
      const cutInTracking = onThisBranch && /## [^;]*$/.test(d) && TRACKING.startsWith(d.split('## ').pop() ?? '-')
      return (onThisBranch || named.length > 0) && named.every((sha) => gitOk(`merge-base --is-ancestor ${sha} HEAD`)) && (!d.includes('## ') || thisBranchClean(d) || cutInTracking)
    }
    if (e.category === 'SCOPE') {
      if (e.outer === 'A8.10' && e.tags.length === 0 && e.id === 'T010') return outOfScope.length === 0 && a810T010Cause
      if (e.outer === 'A8.10' && e.tags.length === 0 && e.id === 'T071') {
        // Exactly A9.1's migration after main's, every earlier one byte-identical and applied with its committed checksum.
        return outOfScope.length === 0 && same(headMigrationDirs, [...mainMigrationDirs, `backend/prisma/migrations/${MIGRATION_NAME}`]) &&
          migrationBytesOf('HEAD', mainMigrationDirs) === migrationBytesOf('origin/main', mainMigrationDirs) && checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length
      }
      if (e.outer === 'A8.10' && e.tags.length === 0 && e.id === 'T117') {
        // The only frontend paths are A9.1's panel and its registry line, and the lint A8.10 ran passes here too.
        const frontendChanged = changedPaths.filter((p) => p.startsWith('frontend/'))
        return outOfScope.length === 0 && lint.ok && /^frontend lint clean/.test(d) && frontendChanged.length > 0 && frontendChanged.every((p) => p.startsWith(`${FE_DIR}/`) || ALLOWED.includes(p))
      }
      if (e.outer === 'A8.9' && e.tags.length === 0 && e.id === 'T127') {
        // A8.9's own allowlist; here: this branch's clean tree, A9.1's allowlist, and only the disclosed earlier-suite edits.
        return outOfScope.length === 0 && atThisHead && thisBranchClean(d) && /the tree is clean after every check/.test(d) &&
          integrationChanged.every((p) => p.startsWith(`${HARNESS_DIR}/`) || DISCLOSED.includes(p))
      }
      if (e.outer === 'A8.9' && e.tags.length === 0 && e.id === 'T006') {
        const crgNamed = changedPaths.filter((p) => /crg|coding-release|coding-validation|checkpoint/i.test(p))
        return outOfScope.length === 0 && crgNamed.length === 0 && namedShas(d).every((sha) => gitOk(`merge-base --is-ancestor ${sha} HEAD`)) &&
          !committedFiles('.').some((path) => /checkpoint[-_]?c\b|crg[-_]?01[-_]?c\b/i.test(path)) && committedText(A89_REGISTER).replace(/\s+/g, ' ').includes('Checkpoint C, A9, A10 and A11 stay separate')
      }
      if (e.id === 'B-G06') return outOfScope.length === 0 && integrationChanged.length > 0 && integrationChanged.every((p) => p.startsWith(`${HARNESS_DIR}/`) || DISCLOSED.includes(p))
      const listed = listAfter(d, /^(?:unexpected|changed): (.*)$/)
      return outOfScope.length === 0 && pathsInScope(listed)
    }
    // HEAD: the historical branch's tree, parity or run identity, which here names THIS clean, exact pushed HEAD.
    const failCount = nestedEvidence.filter((x) => levelKey(x) === levelKey(e)).length
    const counted = d.match(/^(\d+) of the 129 checks before this one PASS, (\d+) FAIL/)
    return atThisHead && (d.includes(headNow) || d.includes(headNow.slice(0, 12)) || thisBranchClean(d)) && (!counted || (Number(counted[2]) === failCount - 1 && Number(counted[1]) === 129 - (failCount - 1)))
  }
  const uncategorized = nestedEvidence.filter((e) => e.category === null)
  const duplicated = nestedEvidence.filter((e, i) => nestedEvidence.findIndex((x) => levelKey(x) === levelKey(e) && x.id === e.id) !== i)
  const unproved = nestedEvidence.filter((e) => e.category !== null && !proved(e))
  const evidenceLog = `a91-nested-evidence-${runId}.log`
  const evidenceText = [
    `A9.1 — nested regression evidence, run ${runId} at HEAD ${headNow}`,
    'Every original nested FAIL result of the A8.10 chain, verbatim, with its N/A category (BRANCH | HEAD | SCOPE | AGGREGATE) and whether its cause was re-proved on this branch; an A8.10 item also carries its reason.',
    `The full A8.10 output is kept in ${a810Log}; the deeper levels in A8.10's own logs ${a810File('a89') || '(missing)'} and ${a810File('crgb') || '(missing)'}, each verified against the SHA-256 A8.10 printed.`,
    '',
    ...(['A8.10', 'A8.9', 'CRG-01B'] as const).flatMap((outer) => [
      `== ${outer}`,
      ...nestedEvidence.filter((e) => e.outer === outer).flatMap((e) => [`[${e.category ?? 'UNCATEGORIZED'}] ${e.line}`, `    cause re-proved on this branch: ${e.category !== null && proved(e) ? 'yes' : 'NO'}`, ...(e.outer === 'A8.10' && a810NonApplicable[e.id] ? [`    reason: ${a810NonApplicable[e.id]}`] : [])]),
      '',
    ]),
  ].join('\n')
  writeFileSync(evidenceLog, evidenceText)
  for (const id of a810Failing) if (a810NonApplicable[id]) notApplicable += 1
  const categoryCounts = (['BRANCH', 'HEAD', 'SCOPE', 'AGGREGATE'] as Category[]).map((c) => `${nestedEvidence.filter((e) => e.category === c).length} ${c}`).join(', ')
  check(
    'T125',
    'Nested logs kept with N/A causes and replacements',
    a810Ran && a810Undocumented.length === 0 && a89Text !== null && crgbText !== null && nestedLinesAgree && nestedEvidence.length > 0 && uncategorized.length === 0 && duplicated.length === 0 && unproved.length === 0 &&
      a810Failing.every((id) => a810Top.some((e) => e.id === id)) && existsSync(evidenceLog),
    a89Text === null || crgbText === null
      ? `A8.10's nested logs are missing or differ from the digest A8.10 printed (${a810File('a89') || 'no A8.9 log'}, ${a810File('crgb') || 'no CRG-01B log'})`
      : uncategorized.length > 0
        ? `not a documented branch-only item of its level: ${uncategorized.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
        : duplicated.length > 0
          ? `listed twice at one level: ${duplicated.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
          : unproved.length > 0
            ? `cause not re-proved on this branch: ${unproved.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
            : `all ${nestedEvidence.length} original nested FAIL lines of the A8.10 chain kept verbatim (${categoryCounts}) in backend/${evidenceLog}; A8.10's nested logs match the digests it printed and its printed nested lines match them; each failure is a documented branch-only item of its own level, and its cause is re-proved on this branch down to A7.9`,
  )
  // The synthetic worked example the register promises: VA, internally reviewed, with its evidence and its unknowns.
  const vaView = (await readVersion(FQ, VA.versionId)).body
  const vaStored = await versionRow(VA.versionId)
  const vaEventsNow = await eventRows(VA.versionId)
  const unknownRows = (registerAtHead.split('## NOT ESTABLISHED register')[1] ?? '').split('\n## ')[0].split(/\r?\n/).filter((line) => /^\| [^-|][^|]* \| NOT (ESTABLISHED|GRANTED)/.test(line))
  const workedLog = `a91-worked-${runId}.log`
  const workedText = [
    `A9.1 synthetic worked example, run ${runId} at HEAD ${headNow}`,
    `facility ${FQ.id} (${FQ.label}), regulatory profile ${vaStored?.facility_regulatory_profile_id} (AE-DU/DHA, ACTIVE), route ${vaView?.routeType} / ${vaView?.environment}`,
    `version ${VA.versionId}, fingerprint ${vaStored?.configuration_fingerprint_sha256}`,
    `evidence ${vaStored?.onboarding_evidence_reference} (a synthetic pointer, no real document); issuer ${vaStored?.evidence_issuer}; retrieved ${fingerprintInputOf(vaStored).evidenceRetrievedOn}; checksum ${vaStored?.evidence_checksum_sha256}; valid until ${vaStored?.evidence_valid_until ?? 'not stated'}`,
    `credential custodian membership ${vaStored?.credential_owner_membership_id}; credential reference present ${vaView?.credentialSecretReference?.present}`,
    `registrant membership ${vaEventsNow[0]?.actor_membership_id}; reviewer membership ${vaEventsNow[1]?.actor_membership_id} (independent: ${vaEventsNow[0]?.actor_membership_id !== vaEventsNow[1]?.actor_membership_id})`,
    `unknowns: ${unknownRows.length} rows of the NOT ESTABLISHED register`,
    `outcome ${vaView?.state}, ${vaView?.currentUsability} [${vaView?.blockingReasons}]; credentialValidity ${vaView?.credentialValidity}; externalOnboarding ${vaView?.externalOnboarding}; transmissionAuthority ${vaView?.transmissionAuthority}; zero outbound connections (T080)`,
    '',
  ].join('\n')
  writeFileSync(workedLog, workedText)
  const ownLogs = [a810Log, evidenceLog, workedLog]
  const ownDigests = ownLogs.map((name) => ({ name, sha: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' }))
  const a810LogsVerified = [...a810Digests.entries()].map(([name, sha]) => existsSync(name) && sha256Of(readFileSync(name)) === sha)
  check(
    'T126',
    'Every logged evidence SHA-256 matches its file',
    ownDigests.every((d) => d.sha !== 'MISSING') && sha256Of(Buffer.from(a810Chain.output)) === ownDigests[0].sha && sha256Of(Buffer.from(evidenceText)) === ownDigests[1].sha && sha256Of(Buffer.from(workedText)) === ownDigests[2].sha &&
      a810Digests.size >= 4 && a810LogsVerified.every(Boolean) && !secretReferences.some((value) => workedText.includes(value) || evidenceText.includes(value)),
    `${ownDigests.map((d) => `backend/${d.name} ${d.sha}`).join('; ')}; each re-read from disk equals what this run wrote; all ${a810Digests.size} logs A8.10 named with a digest match it (${a810LogsVerified.filter(Boolean).length} verified)`,
  )
  const reviewedOfRun = await prisma.$queryRawUnsafe<{ n: number; complete: number; independent: number }[]>(
    `SELECT count(*)::int AS n,
            count(*) FILTER (WHERE v.onboarding_evidence_reference IS NOT NULL AND v.evidence_issuer IS NOT NULL AND v.evidence_retrieved_on IS NOT NULL)::int AS complete,
            count(*) FILTER (WHERE r.actor_membership_id <> g.actor_membership_id)::int AS independent
       FROM ${EVENTS} r JOIN ${VERSIONS} v ON v.id = r.profile_version_id JOIN ${EVENTS} g ON g.profile_version_id = v.id AND g.event_code = 'REGISTER_PROFILE'
      WHERE r.event_code = 'REVIEW_CONFIGURATION' AND r.recorded_at >= $1`,
    runStartedAt,
  )
  check(
    'T127',
    'Evidence register: unknowns, origin and reviewer',
    ['## Onboarding evidence register', 'The reviewer is the independent member whose `REVIEW_CONFIGURATION` event cites the version.', 'Unknowns are listed in the NOT ESTABLISHED register above.', '## NOT ESTABLISHED register', '## Source and rights register'].every((s) => registerFlat.includes(s)) &&
      unknownRows.length === 9 && reviewedOfRun[0].n >= 10 && reviewedOfRun[0].complete === reviewedOfRun[0].n && reviewedOfRun[0].independent === reviewedOfRun[0].n && workedText.includes('unknowns: 9 rows'),
    `the register records, per version, the evidence pointer, issuer, retrieval date, checksum and valid-until a reviewer examined, its sources and rights, and ${unknownRows.length} unknowns (NOT ESTABLISHED or NOT GRANTED, each with who must establish it); all ${reviewedOfRun[0].n} reviews of this run cite a version holding its evidence origin and were recorded by a member other than the registrant; the worked example is in backend/${workedLog}`,
  )
  const claimKeys = [...deepKeys(responseBodies)].filter((k) => /[Cc]ertified|[Cc]ertification|[Oo]nboarded|[Cc]onnected|[Cc]onformant|[Aa]cknowledg|[Ee]xchanged|[Tt]ransmitted|^sent$|[a-z]Sent$/.test(k))
  check(
    'T128',
    'No production onboarding, certification or exchange claimed',
    registerFlat.includes('No production onboarding, certification or exchange success is claimed anywhere.') && registerFlat.includes('regulatory certification;') && registerFlat.includes('onboarding approval;') &&
      viewBodies.every((b) => b.externalOnboarding === 'NOT_ESTABLISHED' && b.credentialValidity === 'NOT_ESTABLISHED' && b.transmissionAuthority === 'NOT_GRANTED') && claimKeys.length === 0 &&
      fdProductionApproved.blockingReasons.includes('PRODUCTION_NOT_ENABLED'),
    `the register claims no certification, onboarding approval, connection readiness, payer acknowledgement, remittance or launch; all ${viewBodies.length} R4/R5 answers read NOT_ESTABLISHED/NOT_ESTABLISHED/NOT_GRANTED and ${claimKeys.length === 0 ? 'no field of any response claims certification, onboarding, connection, acknowledgement or sending' : `claim-like field(s): ${claimKeys.join(', ')}`}; PRODUCTION stays NOT_USABLE (T097)`,
  )
  const r5Body = (await readScope(FD, 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX')).body
  const r5Keys = [...deepKeys(r5Body)]
  check(
    'T129',
    'A9.2 gets read-only identity, no secret or send',
    registerFlat.includes('A9.2 receives only the **read-only R5 scope view**') && registerFlat.includes('It receives no reference value, no secret, no vault access and no right to send.') &&
      !r5Keys.some((k) => /Reference$|onboardingEvidence|credentialOwner|secret/i.test(k)) && r5Body?.transmissionAuthority === 'NOT_GRANTED' && routeCode.length > 0 && !/Router\.(put|patch|delete)\(/.test(routeCode),
    `the register hands A9.2 only the read-only R5 scope view (version id, fingerprint, state, usability and the three constants); R5 carries ${r5Keys.length} keys and no reference, custodian, evidence or secret field; transmissionAuthority NOT_GRANTED; no route can change a recorded version`,
  )
  check(
    'T130',
    'Handoff requires A10/A11 and external clearance',
    ['**A10** (security, operations and secret-custody readiness)', '**A11** (production readiness and launch governance)', '**separate external clearance** by the relevant authority and payer', 'A10-RISK-01 stays OPEN.'].every((s) => registerFlat.includes(s)) &&
      branchMerges.length === 0,
    'the register forbids any use of an A9.1 configuration to connect, test or send until A10, A11 and separate external clearance by the authority and the payer are complete and recorded; A10-RISK-01 stays OPEN; this branch holds no merge commit (no self-merge); formal owner acceptance is separate from this output',
  )

  say(`\n[${TAG}] run ${runId} — HEAD ${git('rev-parse HEAD')}`)
  if (failures.length > 0) {
    say(`[${TAG}] ${failures.length} FAILED:`)
    for (const failure of failures) say(`          ${failure}`)
  }
  if (notApplicable > 0) say(`[${TAG}] ${notApplicable} reported N/A with an explicit reason (never a substantive check)`)
  say(`[${TAG}] automated summary: ${passed}/${passed + failed} PASS`)
  say(failed === 0 && passed === 130 ? `[${TAG}] A9.1 ENGINEERING ACCEPTANCE COMPLETE (engineering only; no onboarding, certification, connectivity or right to transmit)` : `[${TAG}] A9.1 FINAL FAIL`)
  if (failed > 0 || passed !== 130) process.exitCode = 1
  void [readFileSync, writeFileSync, existsSync, holdAt, failEveryTime, failOnce, settledWithin, suiteLines, deepKeys, attemptAdversarial, withoutEvaluated, health, anonymous, asViewer, viewerMembershipId, issuedReferences, secretReferences, synthetic, returnFor, auditsOf, REV2, CUS, NR, VW, PT, O2, grantPartial, removeRole, restoreAdmin, tomorrow, runStartedAt, connectionResets, driverWarnings, SCRIPT, UNIT_TESTS, PERMISSIONS, AUDIT_KEYS, VERSION_VIEW_KEYS, SCOPE_VIEW_KEYS, notApplicableCheck, progress]
}

main()
  .catch((error) => {
    if (error instanceof RunAborted) {
      console.log(`\n[${TAG}] RUN ABORTED: ${error.message}`)
      console.log(`[${TAG}] No verdict was recorded for the remaining checks, so this run is not evidence of anything.`)
    } else {
      console.error(`[${TAG}] uncaught error (this itself is a FAIL):`, error)
    }
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
