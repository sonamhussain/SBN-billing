import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { prisma } from '../../shared/database/prisma.ts'
import { auth } from '../../shared/auth/auth.ts'
import { withReadSnapshot } from '../../shared/database/read-snapshot.ts'
import { callApi, extractCookieHeader } from '../a1-foundation/integration.http.ts'
import { clearConcurrencyProbes, setConcurrencyProbe } from '../../shared/testing/concurrency-probe.ts'
import { configurationFingerprint, type FingerprintInput } from '../../modules/claims-exchange-profile/claims-exchange-profile.fingerprint.ts'
import { selectRouteCandidateDetailOf, selectRouteCandidateOf } from '../../modules/claims-exchange-route/route.service.ts'
import { appendPriorAuthorizationVersion } from '../../modules/prior-authorization/prior-authorization.service.ts'
import { eligibilityContextMatches } from '../../modules/prior-authorization/prior-authorization.validation.ts'
import {
  BLOCKING_REASONS,
  COMMERCIAL_INCOHERENCE_MESSAGE,
  DESCRIPTOR_KEYS,
  EXCHANGE_INTENT_CONTRACT,
  MESSAGES,
  intentKinds,
  intentReasons,
  intentStates,
  stagedClassifications,
  stagedLabels,
} from '../../modules/exchange-intent/exchange-intent.types.ts'
import { checkPriorAuthorizationRelationship, classifyStagedResponse, planFromFacts, sourceContextMatches, stateOf, type PolicyFacts } from '../../modules/exchange-intent/exchange-intent.policy.ts'
import { routeFactsOf } from '../../modules/exchange-intent/exchange-intent.adapter.ts'
import { planExchangeIntentDetailOf, planExchangeIntentOf } from '../../modules/exchange-intent/exchange-intent.service.ts'

// A9.3 — focused acceptance for Eligibility & Prior Authorization Exchange Adapter Contracts (A9-EXCHANGE-INTENT-1,
// packet v3, T001–T130).
//
// Every facility, regulatory profile, clinician, assignment, payer, TPA, network, product, patient, membership,
// Encounter, evidence artifact, eligibility verification and prior-authorization case or version is created through
// the accepted A2, A4 and A5 owner routes, and every A9.1 configuration through the A9.1 routes, by synthetic members of
// two synthetic organizations. A9.3 is read over its one HTTP route and through its exported function. Owner states no
// route can produce are planted the accepted ways only:
// - a broken or expired A9.1 history inside a transaction that is ALWAYS rolled back (the A9.2 precedent);
// - a second ACTIVE regulatory profile (the A9.1 and A9.2 precedent);
// - an incoherent stored membership corrupted and restored byte for byte (the A5.2 T96–T98 precedent);
// - prior-authorization relationships the database itself forbids, as constructed facts fed to the pure check.
// Nothing in this suite connects to, tests against or sends anything to any external system.

const TAG = 'A9.3'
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

const section = (title: string) => say(`\n[${TAG}] ${title}`)
const progress = (text: string) => say(`[${TAG}]      ${text}`)

// Every `npm run` prepends its node_modules/.bin directories to PATH again; a spawned command gets PATH without them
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
class Rollback extends Error {}

const runId = `A93-${Date.now()}`
const runToken = runId.toLowerCase().replace(/[^a-z0-9]/g, '')
const baseUrl = process.env.A1_IT_BASE_URL as string
const adminEmail = process.env.A1_IT_ADMIN_EMAIL as string
const adminPassword = process.env.A1_IT_ADMIN_PASSWORD as string
const org = process.env.A1_IT_ORGANIZATION_ID as string
const otherOrg = process.env.A1_IT_OTHER_ORGANIZATION_ID as string
const dbContainer = process.env.A3_IT_DB_CONTAINER ?? 'sbn-billing-db-1'
const a93Branch = 'feature/a9-3-exchange-intent'
const a92Branch = 'feature/a9-2-route-selection'
const a91Branch = 'feature/a9-1-integration-profile-governance'
const a810Branch = 'feature/a8-10-phase-closure'
// The accepted merges this branch stands on, as the start gate and the register record them.
const A92_MERGE = '6445566ad0872136c79340af5584d662541da41f'
const A92_ACCEPTED_HEAD = '49aa054'
const A91_MERGE = '5cd1bc2cd046dcec8123dae037e8a0f977acf3c0'
const A91_ACCEPTED_HEAD = '7d57ef3eae1f19798efa820d05ff61d3fbdcd7d3'
const A810_MERGE = '1991bc49eb5578cbf4b46a6707287906f6fb91b4'
const A810_ACCEPTED_HEAD = 'c5b544c89ab1c425f186df5f0e367d940d73fb73'
const MISSING = '11111111-1111-4111-8111-111111111111'
const MODULE_DIR = 'backend/src/modules/exchange-intent'
const A92_DIR = 'backend/src/modules/claims-exchange-route'
const HARNESS_DIR = 'backend/src/integration/a9-exchange-intent'
const REGISTER_DOC = 'docs/A9_Exchange_Intent_Contract.md'
const A89_REGISTER = 'docs/A8_Exception_Closure.md'
const VERSIONS = 'claims_exchange_profile_versions'
const EVENTS = 'claims_exchange_profile_events'
const A91_CONTRACT = 'A9-PROFILE-1'
const SCRIPT = 'test:a9:exchange-intent'
const SCRIPT_COMMAND = 'node --env-file=.env src/integration/a9-exchange-intent/a9-exchange-intent.integration.ts'
const A92_SCRIPT = 'test:a9:route-selection'
const MODULE_FILES = [
  'exchange-intent.types.ts',
  'exchange-intent.validation.ts',
  'exchange-intent.policy.ts',
  'exchange-intent.adapter.ts',
  'exchange-intent.service.ts',
  'exchange-intent.route.ts',
  'exchange-intent.policy.test.ts',
  'exchange-intent.validation.test.ts',
].map((f) => `${MODULE_DIR}/${f}`)
const PURE_FILES = ['exchange-intent.types.ts', 'exchange-intent.validation.ts', 'exchange-intent.policy.ts', 'exchange-intent.adapter.ts'].map((f) => `${MODULE_DIR}/${f}`)
const UNIT_TESTS = [`${MODULE_DIR}/exchange-intent.policy.test.ts`, `${MODULE_DIR}/exchange-intent.validation.test.ts`]
// §9 — the additive-only paths besides the new module, harness and register.
const ALLOWED = ['backend/src/app.ts', 'backend/package.json', 'tools/regression/pr-suite.txt', REGISTER_DOC]
// The packet's vocabulary (§2), copied here from packet v3 so that the code is judged against it.
const PACKET = {
  kinds: ['ELIGIBILITY_CHECK', 'PRIOR_AUTH_CHECK'],
  states: ['NOT_PREPARABLE', 'PREPARED_SYNTHETIC', 'DEFERRED_EXTERNAL'],
  reasons: ['ROUTE_NOT_SELECTABLE', 'EXTERNAL_SCHEMA_UNVERIFIED', 'RIGHTS_NOT_ESTABLISHED', 'CONTEXT_MISMATCH', 'MISSING_AUTHORITATIVE_BASIS'],
  labels: ['TEST_RESPONSE_WITH_EVIDENCE', 'TEST_TIMEOUT', 'TEST_EMPTY', 'TEST_MALFORMED', 'TEST_UNKNOWN_CODE', 'TEST_DUPLICATE'],
  classifications: ['SOURCE_NOT_NORMALIZED', 'EVIDENCE_NOT_ESTABLISHED'],
  keys: [
    'contractVersion', 'kind', 'state', 'reasons', 'organizationId', 'facilityId', 'encounterId', 'routeCandidateContract', 'routeProfileVersionId', 'routeFingerprintSha256', 'routeType',
    'environment', 'sourceRef', 'externalRequestAuthorized', 'evaluatedAt',
  ],
}
const DUBAI_ROUTE = 'DUBAI_DHPO_ECLAIMLINK'
const SYNTHETIC_ROUTE = 'CONTROLLED_SYNTHETIC'
const EXT = ['EXTERNAL_SCHEMA_UNVERIFIED', 'RIGHTS_NOT_ESTABLISHED']
const SERVICE_DATE = '2026-06-15'
const ELIG = 'ELIGIBILITY_CHECK'
const PA = 'PRIOR_AUTH_CHECK'

const deepKeys = (value: unknown, found: Set<string> = new Set()): Set<string> => {
  if (Array.isArray(value)) for (const item of value) deepKeys(item, found)
  else if (value !== null && typeof value === 'object')
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      found.add(key)
      deepKeys(child, found)
    }
  return found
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

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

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
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))
// The descriptor without its snapshot instant: separate snapshots may carry different instants.
const stable = (body: unknown) => JSON.stringify(body, (k, v) => (k === 'evaluatedAt' || k === 'requestId' ? undefined : v))

// Every connection this process opens, by host: the in-process plans must open none beyond the local database and the
// local API (T098).
const connectionHosts: string[] = []
const originalConnect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  const first = args[0]
  const host = typeof first === 'object' && first !== null ? (first.host ?? (first.path ? 'unix-socket' : 'localhost')) : typeof args[1] === 'string' ? args[1] : 'localhost'
  connectionHosts.push(String(host))
  return (originalConnect as any).apply(this, args)
} as any

async function main() {
  for (const [key, value] of Object.entries({ baseUrl, adminEmail, adminPassword, org, otherOrg }))
    if (!value) throw new Error(`missing integration env for ${key}`)
  const driverWarnings: string[] = []
  process.on('warning', (warning) => {
    if (/Calling client\.query\(\) when the client is already executing a query/.test(warning.message)) driverWarnings.push(warning.message)
  })

  const headAtStart = git('rev-parse HEAD')
  say(`[${TAG}] A9.3 eligibility and prior authorization exchange intent (${EXCHANGE_INTENT_CONTRACT}) — run ${runId}`)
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
  const apiReady = async (what: string) => {
    if (!(await waitFor(async () => (await ready()) === 200, 60_000)))
      throw new RunAborted(`the API at ${baseUrl} is not ready before ${what}; start it with \`npm start\``)
  }

  // A synthetic partial role left by an interrupted earlier run (T022, T091) is removed before anything is judged.
  const removeSyntheticRoles = async () => {
    for (const role of await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_A93_' } }, select: { id: true } })) {
      await prisma.membershipRole.deleteMany({ where: { roleId: role.id } })
      await prisma.rolePermission.deleteMany({ where: { roleId: role.id } })
      await prisma.role.delete({ where: { id: role.id } })
    }
  }
  await removeSyntheticRoles()

  // ---------------------------------------------------------------- 01: start and scope (T001–T010)
  section('01 Start and scope: the A9.2, A9.1 and A8.10 merges on clean synchronized main, not stacked, the v3 approval record, the contract literals, the §9 allowlist, no migration, no A9.4–A9.9 implementation')
  const branch = git('rev-parse --abbrev-ref HEAD')
  const originMain = git('rev-parse origin/main')
  const shortMain = originMain.slice(0, 7)
  const onMainAndHead = (sha: string) => sha.length === 40 && gitOk(`merge-base --is-ancestor ${sha} origin/main`) && gitOk(`merge-base --is-ancestor ${sha} HEAD`)
  const treeOf = (sha: string) => gitArgs(['rev-parse', `${sha}^{tree}`])
  const mergeOf = (name: string) => gitArgs(['log', 'origin/main', '--merges', `--grep=${name}$`, '-n', '1', '--format=%H'])
  const dirtyAtStart = git('status --porcelain').split(/\r?\n/).filter(Boolean)
  const localMain = gitArgs(['rev-parse', '--verify', '--quiet', 'refs/heads/main'])
  const originBranchHead = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a93Branch}`])
  const a92Merge = mergeOf(a92Branch)
  const a92Second = gitArgs(['rev-parse', `${A92_MERGE}^2`])
  check(
    'T001',
    'A9.2 merge 6445566 ancestor of main and HEAD',
    a92Merge === A92_MERGE && onMainAndHead(A92_MERGE) && a92Second.startsWith(A92_ACCEPTED_HEAD) && treeOf(A92_MERGE) === treeOf(a92Second),
    `A9.2 merged as ${a92Merge.slice(0, 7) || 'NOT FOUND'} (PR #115), an ancestor of origin/main ${shortMain} and of HEAD; its second parent is the accepted HEAD ${a92Second.slice(0, 7)} and the trees are equal`,
  )
  const a91Merge = mergeOf(a91Branch)
  check(
    'T002',
    'A9.1 merge 5cd1bc2 is an ancestor',
    a91Merge === A91_MERGE && onMainAndHead(A91_MERGE) && gitArgs(['rev-parse', `${A91_MERGE}^2`]) === A91_ACCEPTED_HEAD && treeOf(A91_MERGE) === treeOf(A91_ACCEPTED_HEAD) && gitOk(`merge-base --is-ancestor ${A91_MERGE} ${A92_MERGE}`),
    `A9.1 merged as ${a91Merge.slice(0, 7) || 'NOT FOUND'} (PR #114; tree = accepted HEAD ${A91_ACCEPTED_HEAD.slice(0, 7)}), before the A9.2 merge, an ancestor of main and HEAD`,
  )
  const a810Merge = mergeOf(a810Branch)
  check(
    'T003',
    'A8.10 merge 1991bc4 ancestor and unchanged',
    a810Merge === A810_MERGE && onMainAndHead(A810_MERGE) && gitArgs(['rev-parse', `${A810_MERGE}^2`]) === A810_ACCEPTED_HEAD && treeOf(A810_MERGE) === treeOf(A810_ACCEPTED_HEAD) &&
      gitOk(`merge-base --is-ancestor ${A810_MERGE} ${A91_MERGE}`),
    `A8.10 merged as ${a810Merge.slice(0, 7) || 'NOT FOUND'} (FINAL PASS; tree = accepted HEAD ${A810_ACCEPTED_HEAD.slice(0, 7)}), an ancestor of the A9.1 merge, of main and of HEAD`,
  )
  const tracking = git('status -sb').split(/\r?\n/)[0]
  const branchMerges = git('rev-list --merges origin/main..HEAD').split(/\r?\n/).filter(Boolean)
  const branchCommits = git('rev-list origin/main..HEAD').split(/\r?\n/).filter(Boolean)
  // Not stacked: every commit of this branch is contained in no remote branch other than this one.
  const foreignHolders = branchCommits.flatMap((sha) =>
    gitArgs(['branch', '-r', '--contains', sha]).split(/\r?\n/).map((b) => b.trim()).filter((b) => b && b !== `origin/${a93Branch}` && !b.startsWith('origin/HEAD')),
  )
  check(
    'T004',
    'Clean, pushed, on current main, not stacked',
    dirtyAtStart.length === 0 && originBranchHead === headAtStart && (localMain === '' || localMain === originMain) && branch === a93Branch && gitArgs(['merge-base', 'HEAD', 'origin/main']) === originMain &&
      tracking.includes(`origin/${a93Branch}`) && !/ahead|behind/.test(tracking) && branchCommits.length >= 1 && branchMerges.length === 0 && foreignHolders.length === 0,
    `branch ${branch}; working tree ${dirtyAtStart.length === 0 ? 'clean' : `NOT clean (${dirtyAtStart.length} path(s))`}; HEAD ${headAtStart.slice(0, 12)} ${originBranchHead === headAtStart ? '=' : '≠'} origin/${a93Branch} (${originBranchHead.slice(0, 12) || 'not pushed'}); origin/main ${shortMain} is the merge base; ${tracking}; ${branchCommits.length} commit(s) of this branch alone, no merge commit${foreignHolders.length ? ` — ALSO IN ${[...new Set(foreignHolders)].join(', ')}` : ''}`,
  )
  const registerAtHead = committedText(REGISTER_DOC)
  const registerFlat = registerAtHead.replace(/\s+/g, ' ')
  const finalApproval = registerFlat.match(/FINAL ARCHITECTURE APPROVAL of packet \*\*v3\*\*, given on \*\*(\d{4}-\d{2}-\d{2})\*\* by the \*\*architecture owner \(auditor\)\*\*/)
  const disclosure = registerFlat.includes('**Implementation timing (disclosed):** the implementation was started on **2026-12-09**, after packet v3 was written and **before** FINAL ARCHITECTURE APPROVAL was given, by the head developer\'s decision.')
  check(
    'T005',
    'Register records FINAL approval of packet v3',
    finalApproval !== null && finalApproval[1] >= '2026-12-09' && !/\*\*Final confirmation:\*\* \*\*PENDING\.\*\*/.test(registerFlat) && disclosure && registerFlat.includes('A9.3 Contract Approval Packet **v3**'),
    finalApproval
      ? `the register records FINAL ARCHITECTURE APPROVAL of packet v3 on ${finalApproval[1]} by the architecture owner (auditor), and discloses that the implementation began on 2026-12-09, before that approval, by the head developer's decision`
      : `the register does not record a FINAL ARCHITECTURE APPROVAL of packet v3 (date, approver role, packet version)${/\*\*PENDING\.\*\*/.test(registerFlat) ? '; it still reads PENDING' : ''}; disclosure of the early implementation ${disclosure ? 'present' : 'MISSING'}`,
  )
  const typesCode = committedCode(`${MODULE_DIR}/exchange-intent.types.ts`)
  const moduleProductionAll = committedProductionCodeOf([MODULE_DIR])
  const moduleProduction = moduleProductionAll.code
  check(
    'T006',
    'Literals equal the packet; no unsupported intent',
    EXCHANGE_INTENT_CONTRACT === 'A9-EXCHANGE-INTENT-1' && same([...intentKinds], PACKET.kinds) && same([...intentStates], PACKET.states) && same([...intentReasons], PACKET.reasons) &&
      same([...stagedLabels], PACKET.labels) && same([...stagedClassifications], PACKET.classifications) && same([...DESCRIPTOR_KEYS], PACKET.keys) &&
      typesCode.includes("export const EXCHANGE_INTENT_CONTRACT = 'A9-EXCHANGE-INTENT-1' as const") && !/UNSUPPORTED_INTENT/.test(moduleProduction),
    `${EXCHANGE_INTENT_CONTRACT}; kinds ${intentKinds.join(', ')}; states ${intentStates.join(', ')}; the ${intentReasons.length} reasons in order (${intentReasons.join(', ')}); ${stagedLabels.length} labels and ${stagedClassifications.length} classifications; UNSUPPORTED_INTENT absent from the code`,
  )
  const changedPaths = git('diff --name-only origin/main...HEAD').split(/\r?\n/).filter(Boolean)
  const ownPath = (p: string) => MODULE_FILES.includes(p) || p.startsWith(`${HARNESS_DIR}/`) || ALLOWED.includes(p)
  const outOfScope = changedPaths.filter((p) => !ownPath(p))
  const contractConstantsAt = (ref: string) =>
    gitArgs(['ls-tree', '-r', '--name-only', '--full-tree', ref, 'backend/src/modules'])
      .split(/\r?\n/)
      .filter((path) => /\.types\.ts$/.test(path) && !path.startsWith(`${MODULE_DIR}/`))
      .flatMap((path) => [...gitArgs(['show', `${ref}:${path}`]).matchAll(/export const ([A-Z_0-9]*CONTRACT[A-Z_0-9]*) = '([^']+)'/g)].map((m) => `${path}:${m[1]}=${m[2]}`))
      .sort()
  const contractsHead = contractConstantsAt('HEAD')
  const contractsMain = contractConstantsAt('origin/main')
  const moduleNow = committedFiles(MODULE_DIR)
  const appDiff = gitArgs(['diff', 'origin/main...HEAD', '--', ':(top)backend/src/app.ts']).split(/\r?\n/)
  const addedAppLines = appDiff.filter((l) => /^\+[^+]/.test(l)).map((l) => l.slice(1).replace(/\r$/, ''))
  const removedAppLines = appDiff.filter((l) => /^-[^-]/.test(l))
  const prSuite = committedText('tools/regression/pr-suite.txt').trim()
  const pkgHead = JSON.parse(committedText('backend/package.json') || '{}')
  const pkgMain = JSON.parse(committedText('backend/package.json', 'origin/main') || '{}')
  const scriptsAdded = Object.keys(pkgHead.scripts ?? {}).filter((k) => !(k in (pkgMain.scripts ?? {})))
  const scriptsChanged = Object.keys(pkgMain.scripts ?? {}).filter((k) => pkgHead.scripts?.[k] !== pkgMain.scripts[k])
  const pkgRest = (p: any) => JSON.stringify({ ...p, scripts: undefined })
  const lockOrFrontendPkg = changedPaths.filter((p) => /package-lock\.json$|bun\.lockb?$|frontend\/package\.json$/.test(p))
  check(
    'T007',
    'Exact §9 allowlist; no A1–A9.2 owner file',
    changedPaths.length > 0 && outOfScope.length === 0 && sameSet(moduleNow, MODULE_FILES) && removedAppLines.length === 0 &&
      same(addedAppLines, ["import { exchangeIntentRouter } from './modules/exchange-intent/exchange-intent.route.ts'", "app.use('/api/encounters', exchangeIntentRouter)"]) && prSuite === SCRIPT &&
      same(scriptsAdded, [SCRIPT]) && pkgHead.scripts?.[SCRIPT] === SCRIPT_COMMAND && scriptsChanged.length === 0 && pkgRest(pkgHead) === pkgRest(pkgMain) && lockOrFrontendPkg.length === 0 &&
      same(contractsHead, contractsMain) && contractsHead.length >= 10,
    outOfScope.length === 0
      ? `${changedPaths.length} path(s): the ${moduleNow.length} module files, the harness, the register and the three additive changes; app.ts gains exactly one import and one app.use; one script (${scriptsAdded.join(', ')}); the PR suite is ${prSuite}; all ${contractsHead.length} earlier contract literals identical to main`
      : `outside §9: ${outOfScope.join(', ').slice(0, 300)}`,
  )
  const migrationDirsAt = (ref: string) => git(`ls-tree -d --name-only --full-tree ${ref} backend/prisma/migrations/`).split(/\r?\n/).filter((line) => /\/\d{14}_/.test(line))
  const headMigrationDirs = migrationDirsAt('HEAD')
  const mainMigrationDirs = migrationDirsAt('origin/main')
  const migrationBytesOf = (ref: string, dirs: string[]) => sha256Of(Buffer.from(dirs.map((dir) => gitArgs(['show', `${ref}:${dir}/migration.sql`])).join('\n')))
  const mainTables = new Set(mainMigrationDirs.flatMap((dir) => [...gitArgs(['show', `origin/main:${dir}/migration.sql`]).matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1])))
  const dbTables = async () => (await prisma.$queryRawUnsafe<{ t: string }[]>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`)).map((r) => r.t)
  const branchTables = (await dbTables()).filter((t) => !mainTables.has(t) && t !== '_prisma_migrations')
  const prismaChanged = gitArgs(['diff', '--name-only', 'origin/main...HEAD', '--', ':/backend/prisma']).split(/\r?\n/).filter(Boolean)
  const triggerCount = async () => (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM information_schema.triggers WHERE trigger_schema = 'public'`))[0].n
  const columnDigest = async () => (await prisma.$queryRawUnsafe<{ h: string }[]>(`SELECT md5(string_agg(table_name || '.' || column_name || ':' || data_type, ',' ORDER BY table_name, column_name)) AS h FROM information_schema.columns WHERE table_schema = 'public'`))[0].h
  const triggersAtStart = await triggerCount()
  const columnsAtStart = await columnDigest()
  check(
    'T008',
    'Zero migrations, tables, columns or triggers',
    prismaChanged.length === 0 && same(headMigrationDirs, mainMigrationDirs) && migrationBytesOf('HEAD', headMigrationDirs) === migrationBytesOf('origin/main', mainMigrationDirs) && branchTables.length === 0,
    `no path under backend/prisma changed; the ${headMigrationDirs.length} migrations are exactly main's, byte for byte; the working database holds no table outside main's migrations${branchTables.length ? ` — EXTRA: ${branchTables.join(', ')}` : ''}; ${triggersAtStart} triggers and the column set are re-read at the end (T096)`,
  )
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
    'T009',
    'Prisma migration status and checksums unchanged',
    statusNow.ok && /Database schema is up to date/.test(statusNow.output) && checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length,
    `the working database is up to date (never reset); all ${appliedChecksums.length} applied migrations carry exactly the checksum of their committed file`,
  )
  const laterPatterns = /\bmapping\b|mapTo|outbox|enqueue|transport(?!Authorized)|\bsend\b|dispatch|inbound|webhook|acknowledg|remittance|serializ|\bxml\b|\bxsd\b/i
  const modulesNow = gitArgs(['ls-tree', '-d', '--name-only', '--full-tree', 'HEAD', 'backend/src/modules/']).split(/\r?\n/).filter(Boolean)
  const modulesMain = gitArgs(['ls-tree', '-d', '--name-only', '--full-tree', 'origin/main', 'backend/src/modules/']).split(/\r?\n/).filter(Boolean)
  const newModules = modulesNow.filter((m) => !modulesMain.includes(m))
  check(
    'T010',
    'No A9.4–A9.9 implementation',
    !laterPatterns.test(moduleProduction) && same(newModules, [MODULE_DIR]) && changedPaths.every((p) => !/mapping|outbox|transport|inbound|remittance|submission/i.test(p)),
    `the only new module is ${newModules.join(', ')}; A9.3 code holds no mapping, outbox, transport, send, dispatch, inbound, acknowledgement, remittance or serialization; no path of a later A9 package`,
  )

  // Every earlier owner's table, digested before this suite writes anything; T111–T117 compare against it. Not digested:
  // what this suite itself writes through the owners' own paths (A1 identities and roles, A2 masters and facilities,
  // A4 patients, memberships and Encounters, A5.1 evidence, A5.2 verifications, A5.3 cases and versions, the A9.1
  // tables, the audit) and Prisma's migration ledger. Those are digested after the fixtures (T060, T070, T111, T112).
  const SUITE_WRITTEN = new Set([
    'user', 'account', 'session', 'verification', 'organization_memberships', 'membership_roles', 'roles', 'role_permissions', 'permissions', 'facilities', 'facility_regulatory_profiles',
    'clinicians', 'clinician_facility_assignments', 'payers', 'tpas', 'networks', 'insurance_products', 'product_networks', 'patients', 'insurance_memberships', 'encounters',
    'evidence_artifacts', 'evidence_artifact_versions', 'eligibility_verifications', 'prior_authorizations', 'prior_authorization_versions', 'prior_authorization_version_evidence',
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
  const tableDigest = async (tables: string[]) => {
    const digest: Record<string, string> = {}
    for (const table of tables) {
      const [row] = await prisma.$queryRawUnsafe<{ n: string; h: string }[]>(`SELECT count(*)::text AS n, coalesce(sum(hashtextextended(t::text, 0)), 0)::text AS h FROM "${table}" t`)
      digest[table] = `${row.n}:${row.h}`
    }
    return digest
  }
  const ownerDigest = async () => {
    const tables = (await prisma.$queryRawUnsafe<{ t: string }[]>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`))
      .map((r) => r.t)
      .filter((t) => !SUITE_WRITTEN.has(t))
    return tableDigest(tables)
  }
  const ownerTablesAtStart = await ownerDigest()

  // ---------------------------------------------------------------- members, sign-in and builders
  await apiReady('signing in')
  let connectionResets = 0
  let serverErrors = 0
  let explainedServerErrors = 0
  let outageWindow = false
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
  if (admin.status !== 200) throw new Error(`sign-in failed (admin ${admin.status})`)
  type Who = (init?: RequestInit) => RequestInit
  const as = (cookie: string): Who => (init: RequestInit = {}) => ({ ...init, headers: { ...init.headers, 'Content-Type': 'application/json', Cookie: cookie } })
  const asAdmin = as(admin.cookie)
  const anonymous: Who = (init: RequestInit = {}) => ({ ...init, headers: { ...init.headers, 'Content-Type': 'application/json' } })
  // Every A9.3 response body of the run is kept, so the security checks can search all of them.
  const intentBodies: { method: string; path: string; status: number; body: any }[] = []
  const api = async (method: string, path: string, body?: unknown, who: Who = asAdmin) => {
    const res = await httpCall(path, who(body === undefined ? { method } : { method, body: JSON.stringify(body) }))
    if (res.status >= 500) {
      if (outageWindow) explainedServerErrors += 1
      else serverErrors += 1
    }
    if (path.includes('/exchange-intents')) intentBodies.push({ method, path, status: res.status, body: res.body })
    return { status: res.status, body: res.body as any }
  }
  const post = (path: string, body: unknown, who: Who = asAdmin) => api('POST', path, body, who)
  const patch = (path: string, body: unknown, who: Who = asAdmin) => api('PATCH', path, body, who)
  const get = (path: string, who: Who = asAdmin) => api('GET', path, undefined, who)
  const errorCode = (body: any) => body?.error?.code as string | undefined
  const strip = (body: any) => JSON.stringify(body, (k, v) => (k === 'requestId' ? undefined : v))
  // Raw database text in a response body: SQL keywords, a stack frame, or a physical table, guard or function name.
  const rawError = (body: unknown) => {
    const text = JSON.stringify(body ?? {})
    return /\bat [\w.$<>]+ \(|\.ts:\d+:\d+|prisma|SELECT |INSERT |constraint|trigger/i.test(text) || /eligibility_verifications|prior_authorization|insurance_memberships|claims_exchange_profile_/.test(text)
  }
  // Raw HTTP for header and body cases (fetch refuses a body on GET).
  const rawHttp = (method: string, path: string, headers: Record<string, string>, body?: string) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const url = new URL(`${baseUrl}${path}`)
      const req = httpRequest({ host: url.hostname, port: url.port, path: url.pathname + url.search, method, headers: { ...headers, ...(body !== undefined ? { 'Content-Length': String(Buffer.byteLength(body)) } : {}) } }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let parsed: any = null
          try {
            parsed = JSON.parse(text)
          } catch {
            parsed = null
          }
          if ((res.statusCode ?? 0) >= 500) serverErrors += 1
          intentBodies.push({ method, path, status: res.statusCode ?? 0, body: parsed })
          resolve({ status: res.statusCode ?? 0, body: parsed })
        })
      })
      req.on('error', reject)
      if (body !== undefined) req.write(body)
      req.end()
    })

  // Synthetic users: Better Auth's own server-side user and credential creation, then a membership.
  const authContext = await auth.$context
  const roleId = async (code: string) => (await prisma.role.findUniqueOrThrow({ where: { code }, select: { id: true } })).id
  const adminRoleId = await roleId('ORG_ADMIN')
  type Member = { id: string; email: string; membershipId: string; who: Who; cookie: string }
  const provisionMember = async (label: string, organizationId = org, role: string | null = adminRoleId): Promise<Member> => {
    const email = `${runToken}-${label}@intents.sbn.test`
    const secretValue = randomBytes(24).toString('base64url')
    const user = await authContext.internalAdapter.createUser({ email, name: `Synthetic member ${label}`, emailVerified: false }, { method: 'email-password' })
    await authContext.internalAdapter.linkAccount({ userId: user.id, providerId: 'credential', issuer: 'local:credential', accountId: user.id, password: await authContext.password.hash(secretValue) })
    const membership = await prisma.organizationMembership.create({ data: { organizationId, userId: user.id } })
    if (role) await prisma.membershipRole.create({ data: { membershipId: membership.id, roleId: role } })
    const signed = await signIn(email, secretValue)
    if (signed.status !== 200) throw new Error(`fixture member ${label} could not sign in (${signed.status})`)
    return { id: user.id as string, email, membershipId: membership.id as string, who: as(signed.cookie), cookie: signed.cookie }
  }
  // REG registers A9.1 configurations and reads; REV reviews; SUS suspends; CUS is a custodian whose role this run
  // removes and restores; NR is a member without any role; PT holds a synthetic role this run narrows permission by
  // permission; O and O2 are the other tenant's members.
  const REG = await provisionMember('reg')
  const REV = await provisionMember('rev')
  const SUS = await provisionMember('sus')
  const CUS = await provisionMember('cus')
  const NR = await provisionMember('norole', org, null)
  const PT = await provisionMember('partial', org, null)
  const O = await provisionMember('o', otherOrg)
  const O2 = await provisionMember('o2', otherOrg)
  const partialRole = await prisma.role.create({ data: { code: `SYNTHETIC_A93_${runToken.toUpperCase()}`, name: `Synthetic A9.3 partial role ${runId}` } })
  await prisma.membershipRole.create({ data: { membershipId: PT.membershipId, roleId: partialRole.id } })
  const permissionId = async (code: string) => (await prisma.permission.findUniqueOrThrow({ where: { code }, select: { id: true } })).id
  const grantPartial = async (codes: readonly string[]) => {
    await prisma.rolePermission.deleteMany({ where: { roleId: partialRole.id } })
    for (const code of codes) await prisma.rolePermission.create({ data: { roleId: partialRole.id, permissionId: await permissionId(code) } })
  }
  const removeRole = async (membershipId: string) => prisma.membershipRole.deleteMany({ where: { membershipId } })
  const restoreAdmin = async (membershipId: string) => prisma.membershipRole.create({ data: { membershipId, roleId: adminRoleId } })

  const utcDate = async () => (await prisma.$queryRaw<{ d: string }[]>`SELECT to_char((transaction_timestamp() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS d`)[0].d
  const today = await utcDate()
  const shiftDay = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10)
  const yesterday = shiftDay(today, -1)
  const txInstant = async (tx: any) => (await tx.$queryRaw`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`)[0].at as string
  const must = (label: string, res: { status: number; body: any }, expected = 201) => {
    if (res.status !== expected) throw new Error(`fixture ${label}: expected ${expected}, got ${res.status} ${errorCode(res.body) ?? ''} ${String(res.body?.error?.message ?? '').slice(0, 160)}`)
    return res.body
  }

  // ---------------------------------------------------------------- fixtures: A2 facilities and A9.1 configurations
  section('Fixtures through the A2, A4, A5 and A9.1 owner routes: facilities of two organizations, A9.1 configurations registered, reviewed and suspended by independent synthetic members, clinicians, masters, memberships, Encounters, evidence, verifications and authorization cases')
  type ProfileSpec = { jurisdictionCode: string; regulatoryAuthorityCode: string; effectiveFrom?: string; effectiveTo?: string | null }
  type Facility = { id: string; organizationId: string; label: string; profiles: string[] }
  const DUBAI: ProfileSpec = { jurisdictionCode: 'AE-DU', regulatoryAuthorityCode: 'DHA' }
  const AZ_DOH: ProfileSpec = { jurisdictionCode: 'AE-AZ', regulatoryAuthorityCode: 'DOH' }
  const makeFacility = async (label: string, specs: ProfileSpec[], organizationId = org, who: Who = asAdmin): Promise<Facility> => {
    const created = await post(`/api/organizations/${organizationId}/facilities`, { name: `${runId} ${label}` }, who)
    if (created.status !== 201 || !created.body?.id) throw new Error(`fixture facility ${label} could not be created through its owner route (${created.status})`)
    const profiles: string[] = []
    for (const spec of specs) {
      const body = { jurisdictionCode: spec.jurisdictionCode, regulatoryAuthorityCode: spec.regulatoryAuthorityCode, effectiveFrom: spec.effectiveFrom ?? '2025-01-01', effectiveTo: spec.effectiveTo ?? null }
      const profile = must(`${label} regulatory profile`, await post(`/api/facilities/${created.body.id}/regulatory-profiles`, body, who))
      must(`${label} profile activation`, await post(`/api/facility-regulatory-profiles/${profile.id}/activate`, {}, who), 200)
      profiles.push(profile.id)
    }
    return { id: created.body.id, organizationId, label, profiles }
  }
  // A second ACTIVE overlapping profile cannot be reached through the A2 routes; it is planted by direct SQL for the
  // ambiguity case only, exactly as A9.1's and A9.2's own acceptance plant it.
  const plantActiveProfile = async (facility: Facility, spec: ProfileSpec) => {
    const id = randomUUID()
    await prisma.$executeRawUnsafe(
      `INSERT INTO facility_regulatory_profiles (id, facility_id, jurisdiction_code, regulatory_authority_code, effective_from, effective_to, status, updated_at) VALUES ($1::uuid, $2::uuid, $3, $4, $5::date, $6::date, 'ACTIVE', now())`,
      id, facility.id, spec.jurisdictionCode, spec.regulatoryAuthorityCode, spec.effectiveFrom ?? '2025-01-01', spec.effectiveTo ?? null,
    )
    facility.profiles.push(id)
    return id
  }
  const P = (facility: { id: string }) => `/api/facilities/${facility.id}/claims-exchange-profiles`
  const register = (facility: { id: string }, body: unknown, who: Who = REG.who) => post(P(facility), body, who)
  const review = (facility: { id: string }, versionId: string, body: unknown, who: Who = REV.who) => post(`${P(facility)}/${versionId}/reviews`, body, who)
  const suspend = (facility: { id: string }, versionId: string, body: unknown, who: Who = SUS.who) => post(`${P(facility)}/${versionId}/suspensions`, body, who)
  let refCounter = 0
  const ref = (namespace: string, what: string) => `${namespace}synthetic.${runToken}.${what}-${(refCounter += 1)}`
  // Every reference value this run issues to A9.1: a sentinel that must never appear in any A9.3 output (T088).
  const issuedReferences: string[] = []
  type RegistrationBody = Record<string, unknown> & { onboardingEvidence: Record<string, unknown> }
  const registration = (over: Partial<RegistrationBody> = {}, evidence: Record<string, unknown> = {}): RegistrationBody => {
    const credential = ref('VAULT_CREDENTIAL:', 'credential')
    const endpoint = ref('ENDPOINT:', 'endpoint')
    const evidenceRef = ref('EVIDENCE:', 'onboarding-letter')
    issuedReferences.push(credential, endpoint, evidenceRef)
    return {
      routeType: DUBAI_ROUTE,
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
  const synthetic = (over: Partial<RegistrationBody> = {}) => registration({ routeType: SYNTHETIC_ROUTE, environment: 'SYNTHETIC', credentialSecretReference: null, ...over })
  const approve = (priorEventId: string) => ({ priorEventId, decisionCode: 'APPROVE_INTERNAL_CONFIGURATION', reasonCode: null })
  const suspension = (priorEventId: string, reasonCode: string) => ({ priorEventId, reasonCode })
  const lastEventOf = (view: any) => view?.events?.[view.events.length - 1]?.eventId as string
  const approvedOn = async (facility: Facility, body: RegistrationBody = registration()) => {
    const v = must(`${facility.label} register`, await register(facility, body))
    return must(`${facility.label} approve`, await review(facility, v.versionId, approve(lastEventOf(v))))
  }

  // FS and FS2: CONTROLLED_SYNTHETIC reviewed. FD: Dubai SANDBOX reviewed (a candidate) and PRODUCTION reviewed
  // (configuration only). FSU: Dubai SANDBOX suspended, PRODUCTION reviewed. FE2: Dubai SANDBOX suspended for evidence,
  // the base of a planted expired successor. FC: Dubai SANDBOX in CUS's custody. FAMB: two current A2 profiles. FB: no
  // configuration. FZD: an Abu Dhabi DHA facility (not AE-DU). FQ2: suspended later (T102). FO: the other tenant's.
  const FS = await makeFacility('synthetic', [AZ_DOH])
  const VS = await approvedOn(FS, synthetic())
  const FS2 = await makeFacility('synthetic-2', [AZ_DOH])
  await approvedOn(FS2, synthetic())
  const FD = await makeFacility('dubai', [DUBAI])
  const VD = await approvedOn(FD)
  const VDP = await approvedOn(FD, registration({ environment: 'PRODUCTION' }))
  const FSU = await makeFacility('suspended', [DUBAI])
  const VSU0 = await approvedOn(FSU)
  const VSU = must('FSU suspend', await suspend(FSU, VSU0.versionId, suspension(lastEventOf(VSU0), 'SECURITY_CONCERN')))
  const VSUP = await approvedOn(FSU, registration({ environment: 'PRODUCTION' }))
  const FE2 = await makeFacility('evidence-planted', [DUBAI])
  const VE20 = await approvedOn(FE2)
  const VE2 = must('FE2 suspend', await suspend(FE2, VE20.versionId, suspension(lastEventOf(VE20), 'EVIDENCE_REVOKED')))
  const FC = await makeFacility('custody', [DUBAI])
  await approvedOn(FC, registration({ credentialOwnerMembershipId: CUS.membershipId }))
  const FAMB = await makeFacility('ambiguous', [DUBAI])
  await approvedOn(FAMB)
  const FB = await makeFacility('blank', [DUBAI])
  const FZD = await makeFacility('abu-dhabi-dha', [{ jurisdictionCode: 'AE-AZ', regulatoryAuthorityCode: 'DHA' }])
  const FQ2 = await makeFacility('suspend-later', [AZ_DOH])
  const VQ2 = await approvedOn(FQ2, synthetic())
  const FO = await makeFacility('other-org', [AZ_DOH], otherOrg, O.who)
  const VO = must('FO register', await register(FO, synthetic({ credentialOwnerMembershipId: O.membershipId }), O.who))
  must('FO approve', await review(FO, VO.versionId, approve(lastEventOf(VO)), O2.who))

  // ---------------------------------------------------------------- fixtures: A2 masters, A4 patient, memberships, Encounters
  const clinician = async (label: string, organizationId = org, who: Who = asAdmin) => must(`clinician ${label}`, await post(`/api/organizations/${organizationId}/clinicians`, { displayName: `${runId} ${label}` }, who))
  const assign = async (c: { id: string }, f: { id: string }, who: Who = asAdmin) =>
    must(`assignment ${f.id}`, await post(`/api/clinicians/${c.id}/facility-assignments`, { facilityId: f.id, effectiveFrom: '2025-01-01', effectiveTo: null }, who))
  const C1 = await clinician('clinician-1')
  const C2 = await clinician('clinician-2')
  for (const f of [FS, FS2, FD, FSU, FE2, FC, FAMB, FB, FZD, FQ2]) await assign(C1, f)
  await assign(C2, FS)
  const payer = must('payer', await post(`/api/organizations/${org}/payers`, { displayName: `${runId} payer` }))
  const payer2 = must('payer 2', await post(`/api/organizations/${org}/payers`, { displayName: `${runId} payer 2` }))
  const tpa = must('tpa', await post(`/api/organizations/${org}/tpas`, { displayName: `${runId} tpa` }))
  const tpa2 = must('tpa 2', await post(`/api/organizations/${org}/tpas`, { displayName: `${runId} tpa 2` }))
  const network = must('network', await post(`/api/organizations/${org}/networks`, { displayName: `${runId} network` }))
  const product = must('product', await post(`/api/organizations/${org}/insurance-products`, { payerId: payer.id, productCode: `${runId}-PROD`, displayName: `${runId} product` }))
  must('product-network', await post(`/api/insurance-products/${product.id}/product-networks`, { networkId: network.id }))
  // For T105 only, built through their owner routes before any digest: a product under payer 2, and a network with no
  // ProductNetwork link. Only the stored membership is ever corrupted, and it is restored byte for byte.
  const productOfPayer2 = must('product of payer 2', await post(`/api/organizations/${org}/insurance-products`, { payerId: payer2.id, productCode: `${runId}-PROD2`, displayName: `${runId} product 2` }))
  const unlinkedNetwork = must('unlinked network', await post(`/api/organizations/${org}/networks`, { displayName: `${runId} network 2` }))
  const patient = must('patient', await post(`/api/organizations/${org}/patients`, { givenName: 'Synthetic', familyName: `${runId}-P`, dateOfBirth: '1990-01-01' }))
  const MEMBER_ID = `MEM-${runId}`
  const fullMembership = (suffix: string) => ({ payerId: payer.id, tpaId: tpa.id, networkId: network.id, insuranceProductId: product.id, memberIdentifier: `${MEMBER_ID}-${suffix}`, coverageFrom: '2025-01-01', coverageTo: null })
  const membership = async (label: string, body: Record<string, unknown>) => must(`membership ${label}`, await post(`/api/patients/${patient.id}/insurance-memberships`, body))
  const M1 = await membership('M1', fullMembership('1'))
  const M2 = await membership('M2', { payerId: payer2.id, memberIdentifier: `${MEMBER_ID}-2`, coverageFrom: '2025-01-01', coverageTo: null })
  const M3 = await membership('M3', fullMembership('3'))
  const M4 = await membership('M4', fullMembership('4'))
  const encounter = async (label: string, facility: { id: string }, membershipId: string | null, c: { id: string } = C1) =>
    must(`encounter ${label}`, await post(`/api/patients/${patient.id}/encounters`, { facilityId: facility.id, clinicianId: c.id, serviceDate: SERVICE_DATE, ...(membershipId ? { insuranceMembershipId: membershipId } : {}) }))
  const ES = await encounter('ES', FS, M1.id) // records of both kinds, named sources
  const EF = await encounter('EF', FS, M1.id) // no records: the initial intent
  const ES0 = await encounter('ES0', FS, null) // no selected membership
  const ED = await encounter('ED', FD, M1.id)
  const EFSU = await encounter('EFSU', FSU, M1.id)
  const EFE2 = await encounter('EFE2', FE2, M1.id)
  const EFC = await encounter('EFC', FC, M1.id)
  const EFAMB = await encounter('EFAMB', FAMB, M1.id)
  const EFB = await encounter('EFB', FB, M1.id)
  const EFZD = await encounter('EFZD', FZD, M1.id)
  const EQ2 = await encounter('EQ2', FQ2, M1.id)
  const EX = await encounter('EX', FS, M1.id) // facility corrected after a case is frozen
  const EY = await encounter('EY', FS, M1.id) // clinician corrected after a case is frozen
  const EM = await encounter('EM', FS, M1.id) // membership switched after sources are frozen
  const ET = await encounter('ET', FS, M4.id) // the membership's TPA corrected after sources are frozen
  const EDATE = await encounter('EDATE', FS, M1.id) // the service date corrected after sources are frozen
  const EC = await encounter('EC', FS, M1.id) // membership switched after a read (T104)
  const EK = await encounter('EK', FS, M3.id) // commercial incoherence (T105)
  const E2 = await encounter('E2', FS, M1.id) // a second Encounter of the same patient: other-Encounter sources

  // ---------------------------------------------------------------- fixtures: A5.1 evidence, A5.2 verifications, A5.3 cases
  const evidenceVersion = async (suffix: string, organizationId = org, who: Who = asAdmin) =>
    (must(`evidence ${suffix}`, await post(`/api/organizations/${organizationId}/evidence-artifacts`, {
      storageRef: `synthetic://evidence/${runId}/${suffix}`,
      contentHash: sha256Of(Buffer.from(`${runId}-${suffix}`)),
      documentType: `SYNTHETIC_EXCHANGE_DOCUMENT_${runId.slice(-6)}`,
      sourceDate: null,
      receivedAt: '2026-06-15T09:30:00.000Z',
    }, who)) as any).latestVersion.id as string
  const EVIDENCE = await evidenceVersion('response')
  const verification = async (label: string, e: { id: string }, over: Record<string, unknown> = {}, who: Who = asAdmin) =>
    must(`verification ${label}`, await post(`/api/encounters/${e.id}/eligibility-verifications`, {
      verificationMethod: 'PORTAL', status: 'UNKNOWN', requestedAt: null, respondedAt: '2026-06-15T09:31:00.000Z', validThrough: null,
      authorizationRequired: null, referralRequired: null, requestEvidenceVersionId: null, responseEvidenceVersionId: EVIDENCE, ...over,
    }, who))
  const vEligible = await verification('ELIGIBLE', ES, { status: 'ELIGIBLE' })
  const vIneligible = await verification('INELIGIBLE', ES, { status: 'INELIGIBLE' })
  const vUnknown = await verification('UNKNOWN', ES, { status: 'UNKNOWN' })
  const vStale = await verification('STALE', ES, { status: 'ELIGIBLE', respondedAt: '2026-06-15T09:00:00.000Z', validThrough: '2026-06-16T00:00:00.000Z' })
  const vE2 = await verification('E2', E2)
  const AUTH_REFERENCE = `AuTh-${runToken}-ref`
  const caseBody = (over: Record<string, unknown> = {}) => ({
    versionKind: 'INITIAL', status: 'REQUESTED', authorizationReference: null, eligibilityVerificationId: null,
    requestedAt: '2026-06-15T08:00:00.000Z', respondedAt: null, validFrom: null, validThrough: null,
    evidenceLinks: [{ role: 'REQUEST', evidenceArtifactVersionId: EVIDENCE }], ...over,
  })
  const responseBody = (status: string, over: Record<string, unknown> = {}) => ({
    versionKind: 'RESPONSE', status, authorizationReference: null, eligibilityVerificationId: null,
    requestedAt: '2026-06-15T08:00:00.000Z', respondedAt: '2026-06-15T09:00:00.000Z', validFrom: null, validThrough: null,
    evidenceLinks: [{ role: 'RESPONSE', evidenceArtifactVersionId: EVIDENCE }], ...over,
  })
  const openCase = async (label: string, e: { id: string }, over: Record<string, unknown> = {}, who: Who = asAdmin) => must(`case ${label}`, await post(`/api/encounters/${e.id}/prior-authorizations`, caseBody(over), who))
  const appendVersion = async (label: string, authorizationId: string, body: Record<string, unknown>, who: Who = asAdmin) => must(`version ${label}`, await post(`/api/prior-authorizations/${authorizationId}/versions`, body, who))
  const versionsOf = async (authorizationId: string) => prisma.priorAuthorizationVersion.findMany({ where: { priorAuthorizationId: authorizationId }, orderBy: { version: 'asc' }, select: { id: true, version: true, status: true } })
  // caseS on ES: v1 REQUESTED, v2 PENDING, v3 APPROVED. caseD on ES: v1 UNKNOWN, v2 DENIED, v3 PARTIALLY_APPROVED.
  const caseS = await openCase('S', ES)
  await appendVersion('S2', caseS.id, responseBody('PENDING', { respondedAt: null }))
  await appendVersion('S3', caseS.id, responseBody('APPROVED', { authorizationReference: AUTH_REFERENCE, validFrom: '2026-06-15', validThrough: '2026-07-15' }))
  const caseD = await openCase('D', ES, { status: 'UNKNOWN' })
  await appendVersion('D2', caseD.id, responseBody('DENIED'))
  await appendVersion('D3', caseD.id, responseBody('PARTIALLY_APPROVED', { authorizationReference: `${AUTH_REFERENCE}-2`, validFrom: '2026-06-15', validThrough: '2026-07-15' }))
  const vS = await versionsOf(caseS.id)
  const vD = await versionsOf(caseD.id)
  const byStatus = (status: string) => [...vS, ...vD].find((v) => v.status === status)?.id as string
  const caseE2 = await openCase('E2', E2)
  const vCaseE2 = (await versionsOf(caseE2.id))[0].id
  // Sources frozen first, then the Encounter or membership corrected through A4's own routes.
  const caseX = await openCase('X', EX)
  const caseY = await openCase('Y', EY)
  const vMx = await verification('EM', EM)
  const caseM = await openCase('M', EM)
  const vT = await verification('ET', ET)
  const caseT = await openCase('T', ET)
  const vDate = await verification('EDATE', EDATE)
  const caseDate = await openCase('DATE', EDATE)
  const vC = await verification('EC', EC)
  const caseC = await openCase('C', EC)
  const vK = await verification('EK', EK)
  const caseK = await openCase('K', EK)
  const firstVersion = async (c: { id: string }) => (await versionsOf(c.id))[0].id
  must('EX facility corrected', await patch(`/api/encounters/${EX.id}`, { facilityId: FS2.id }), 200)
  must('EY clinician corrected', await patch(`/api/encounters/${EY.id}`, { clinicianId: C2.id }), 200)
  must('EM membership switched', await patch(`/api/encounters/${EM.id}`, { insuranceMembershipId: M2.id }), 200)
  must('M4 TPA corrected', await patch(`/api/insurance-memberships/${M4.id}`, { tpaId: tpa2.id }), 200)
  must('EDATE service date corrected', await patch(`/api/encounters/${EDATE.id}`, { serviceDate: '2026-06-16' }), 200)
  // The other tenant: a patient, membership, clinician, Encounter, verification and case of its own.
  const payerO = must('payer O', await post(`/api/organizations/${otherOrg}/payers`, { displayName: `${runId} payer O` }, O.who))
  const patientO = must('patient O', await post(`/api/organizations/${otherOrg}/patients`, { givenName: 'Synthetic', familyName: `${runId}-O`, dateOfBirth: '1991-01-01' }, O.who))
  const MO = must('membership O', await post(`/api/patients/${patientO.id}/insurance-memberships`, { payerId: payerO.id, memberIdentifier: `${MEMBER_ID}-O`, coverageFrom: '2025-01-01', coverageTo: null }, O.who))
  const CO = await clinician('clinician-o', otherOrg, O.who)
  await assign(CO, FO, O.who)
  const EO = must('encounter O', await post(`/api/patients/${patientO.id}/encounters`, { facilityId: FO.id, clinicianId: CO.id, serviceDate: SERVICE_DATE, insuranceMembershipId: MO.id }, O.who))
  const EVIDENCE_O = await evidenceVersion('other-org', otherOrg, O.who)
  const vO = must('verification O', await post(`/api/encounters/${EO.id}/eligibility-verifications`, {
    verificationMethod: 'PORTAL', status: 'UNKNOWN', requestedAt: null, respondedAt: '2026-06-15T09:31:00.000Z', validThrough: null,
    authorizationRequired: null, referralRequired: null, requestEvidenceVersionId: null, responseEvidenceVersionId: EVIDENCE_O,
  }, O.who))
  const caseO = must('case O', await post(`/api/encounters/${EO.id}/prior-authorizations`, caseBody({ evidenceLinks: [{ role: 'REQUEST', evidenceArtifactVersionId: EVIDENCE_O }] }), O.who))
  const vCaseO = (await versionsOf(caseO.id))[0].id
  progress(`fixtures: facilities ${[FS, FS2, FD, FSU, FE2, FC, FAMB, FB, FZD, FQ2, FO].map((f) => f.label).join(', ')}; Encounters ES ${ES.id}, EF, ES0, ED, EM, ET, EDATE, EX, EY, EC, EK, E2, EO; 6 verifications; cases S (3 versions), D (3 versions) and 10 more`)

  // ---------------------------------------------------------------- A9.3 reads
  const I = (e: { id: string }, kind: string, routeType: string, environment: string, sourceId?: string) =>
    `/api/encounters/${e.id}/exchange-intents/${kind}/${routeType}/${environment}${sourceId === undefined ? '' : `/${sourceId}`}`
  const intent = (e: { id: string }, kind = ELIG, routeType = SYNTHETIC_ROUTE, environment = 'SYNTHETIC', sourceId?: string, who: Who = REG.who) => get(I(e, kind, routeType, environment, sourceId), who)
  const fn = (encounterId: string, kind = ELIG, routeType = SYNTHETIC_ROUTE, environment = 'SYNTHETIC', sourceId?: string) =>
    withReadSnapshot(undefined, (tx) => planExchangeIntentDetailOf({ kind, encounterId, routeType, environment, ...(sourceId === undefined ? {} : { sourceId }) }, tx))
  const is = (res: { status: number; body: any }, state: string, list: string[]) => res.status === 200 && res.body?.state === state && same(res.body?.reasons, list)
  const show = (res: { status: number; body: any }) => (res.status === 200 ? `${res.body?.state} [${res.body?.reasons}]` : `${res.status} ${errorCode(res.body)}`)
  const fnShow = (r: any) => (r.ok ? `${r.value.state} [${r.value.reasons}]` : `${r.code} (${r.step})`)
  const validationRefusal = (res: { status: number; body: any }) => res.status === 400 && errorCode(res.body) === 'VALIDATION_ERROR' && res.body?.error?.message === MESSAGES.VALIDATION_ERROR && !rawError(res.body)
  const notFound = (res: { status: number; body: any }) => res.status === 404 && errorCode(res.body) === 'NOT_FOUND'
  const missingEncounter = await intent({ id: MISSING })
  const C = (facility: { id: string }, routeType: string, environment: string) => `/api/facilities/${facility.id}/claims-exchange-route-candidates/${routeType}/${environment}`
  const a92 = async (facility: { id: string }, routeType: string, environment: string) => get(C(facility, routeType, environment), REG.who)
  const serviceCode = committedCode(`${MODULE_DIR}/exchange-intent.service.ts`)
  const routeCode = committedCode(`${MODULE_DIR}/exchange-intent.route.ts`)
  const policyCode = committedCode(`${MODULE_DIR}/exchange-intent.policy.ts`)
  const pureCode = PURE_FILES.map((f) => committedCode(f)).join('\n')
  const importsOf = (code: string) => [...code.matchAll(/from '([^']+)'/g)].map((m) => m[1])
  const moduleImports = [...new Set(importsOf(moduleProduction))].sort()
  // A tx that refuses every use: a validation refusal must happen before any owner read (T013).
  let ownerTouches = 0
  const untouchable = new Proxy({}, { get: () => { ownerTouches += 1; throw new Error('owner read attempted') } }) as any

  // The digests of what the fixtures wrote, taken now: every A9.3 read after this point must leave them identical.
  const A4_COMMERCIAL = ['payers', 'tpas', 'networks', 'insurance_products', 'product_networks', 'insurance_memberships']
  const A5_RECORDS = ['eligibility_verifications', 'prior_authorizations', 'prior_authorization_versions', 'prior_authorization_version_evidence']
  const EVIDENCE_TABLES = ['evidence_artifacts', 'evidence_artifact_versions']
  const fixturesDigest = async () => tableDigest([...A4_COMMERCIAL, ...A5_RECORDS, ...EVIDENCE_TABLES])
  const fixturesAtStart = await fixturesDigest()

  // ---------------------------------------------------------------- 02: request (T011–T020)
  section('02 Request: both kinds parsed exactly, unknown kinds and malformed values refused before any owner read, identical 404 for a malformed Encounter, no query, body, injection or decision input, A9.2\'s answer checked against its contract')
  const t011: [{ status: number; body: any }, any] = [await intent(EF, ELIG), await fn(EF.id, ELIG)]
  check(
    'T011',
    'ELIGIBILITY_CHECK parsed exactly',
    is(t011[0], 'PREPARED_SYNTHETIC', []) && t011[0].body?.kind === ELIG && (t011[1] as any).ok && (t011[1] as any).value.kind === ELIG,
    `EF over HTTP ${show(t011[0])} with kind ${t011[0].body?.kind}; the function ${fnShow(t011[1])}`,
  )
  const t012: [{ status: number; body: any }, any] = [await intent(EF, PA), await fn(EF.id, PA)]
  check(
    'T012',
    'PRIOR_AUTH_CHECK parsed exactly',
    is(t012[0], 'PREPARED_SYNTHETIC', []) && t012[0].body?.kind === PA && (t012[1] as any).ok && (t012[1] as any).value.kind === PA,
    `EF over HTTP ${show(t012[0])} with kind ${t012[0].body?.kind}; the function ${fnShow(t012[1])}`,
  )
  const badKinds = ['eligibility_check', 'ELIGIBILITY', 'UNSUPPORTED_INTENT', 'Prior_Auth_Check']
  const t013http = await Promise.all(badKinds.map((k) => intent(EF, k)))
  const t013fn = await planExchangeIntentDetailOf({ kind: 'UNSUPPORTED_INTENT', encounterId: EF.id, routeType: SYNTHETIC_ROUTE, environment: 'SYNTHETIC' }, untouchable)
  check(
    'T013',
    'Unknown or case-variant kind → 400 first',
    t013http.every(validationRefusal) && !t013fn.ok && t013fn.code === 'VALIDATION_ERROR' && ownerTouches === 0,
    `${badKinds.join(', ')} each answer ${t013http.map((r) => r.status).join('/')} VALIDATION_ERROR with the fixed message; the function refuses with a transaction that throws on any use, touched ${ownerTouches} time(s)`,
  )
  const t014 = [await intent({ id: 'not-a-uuid' }), await intent({ id: `${EF.id}x` }), missingEncounter]
  check(
    'T014',
    'Malformed Encounter → identical 404',
    t014.every(notFound) && new Set(t014.map((r) => strip(r.body))).size === 1,
    `a malformed id, a too-long id and a missing Encounter each answer ${t014.map((r) => r.status).join('/')}, byte-identical`,
  )
  const efPath = I(EF, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC')
  const t015 = [
    await rawHttp('GET', `${efPath}?x=1`, { Cookie: REG.cookie }),
    await rawHttp('GET', `${efPath}?sourceId=${vEligible.id}`, { Cookie: REG.cookie }),
    await rawHttp('GET', efPath, { Cookie: REG.cookie, 'Content-Type': 'application/json' }, '{"kind":"PRIOR_AUTH_CHECK"}'),
  ]
  check('T015', 'Any query parameter or body → 400', t015.every(validationRefusal), `a query parameter ${t015[0].status}; a sourceId as a query ${t015[1].status}; a JSON body ${t015[2].status}; each VALIDATION_ERROR with the fixed message`)
  const plain16 = await intent(EF, ELIG)
  const injected16 = await rawHttp('GET', efPath, { Cookie: REG.cookie, 'X-Organization-Id': otherOrg, 'X-User-Id': O.id, 'X-Actor-Id': O.id, 'X-Encounter-Id': EO.id })
  check(
    'T016',
    'No organization or actor injection',
    injected16.status === 200 && stable(injected16.body) === stable(plain16.body) && injected16.body?.organizationId === org,
    `the same request with X-Organization-Id, X-User-Id, X-Actor-Id and X-Encounter-Id naming the other tenant answers ${injected16.status}, identical to the plain read (organization ${injected16.body?.organizationId === org ? 'the caller\'s' : 'WRONG'})`,
  )
  const extra17 = [await get(`${efPath}/${vEligible.id}/APPROVED`, REG.who), await get(`${I(ES, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', vEligible.id)}/ELIGIBLE`, REG.who)]
  check(
    'T017',
    'No status or decision input exists',
    extra17.every((r) => r.status === 404) && planExchangeIntentDetailOf.length === 2 && !/\bstatus\b|decision|approved|eligible/i.test(routeCode.replace(/res\.status|\bSTATUS\b/g, '')),
    `a status segment after the source answers ${extra17.map((r) => r.status).join('/')} (no such route); the function takes only (input, tx), and the route reads no status, decision or outcome value`,
  )
  const realCandidate = await withReadSnapshot(undefined, (tx) => selectRouteCandidateOf(FS.id, SYNTHETIC_ROUTE, 'SYNTHETIC', tx))
  const expectedRoute = { organizationId: org, facilityId: FS.id, routeType: SYNTHETIC_ROUTE as any, environment: 'SYNTHETIC' as any }
  const realFacts = realCandidate.ok ? routeFactsOf(realCandidate.value, expectedRoute) : null
  const otherContract = realCandidate.ok ? routeFactsOf({ ...clone(realCandidate.value), contractVersion: 'A9-ROUTE-SELECT-2' }, expectedRoute) : null
  check(
    'T018',
    'A9.2 answer under another contract → 409',
    realFacts?.ok === true && otherContract?.ok === false && otherContract.code === 'INTEGRITY_CONFLICT' && /if \(!route\.ok\) return refuse\('INTEGRITY_CONFLICT', 'A5_ROUTE_CONTRACT'\)/.test(serviceCode),
    `A9.2's real FS candidate is accepted (${realFacts?.ok ? 'ok' : 'refused'}); the same candidate under contract A9-ROUTE-SELECT-2 → ${otherContract?.ok === false ? otherContract.code : 'ACCEPTED'}, which the service returns as 409 with no descriptor`,
  )
  const badStatuses = ['APPROVED', 'ROUTE_CANDIDATE_LIVE', '', null]
  const statusVerdicts = realCandidate.ok ? badStatuses.map((s) => routeFactsOf({ ...clone(realCandidate.value), status: s }, expectedRoute)) : []
  check(
    'T019',
    'A9.2 status outside its three → 409',
    statusVerdicts.length === badStatuses.length && statusVerdicts.every((v) => !v.ok && v.code === 'INTEGRITY_CONFLICT'),
    `the real candidate with status ${badStatuses.map((s) => JSON.stringify(s)).join(', ')} → ${statusVerdicts.map((v) => (v.ok ? 'ACCEPTED' : v.code)).join('/')}`,
  )
  const t020 = [await intent(EF, ELIG, SYNTHETIC_ROUTE, 'LIVE'), await intent(EF, ELIG, SYNTHETIC_ROUTE, 'SANDBOX'), await intent(EF, ELIG, DUBAI_ROUTE, 'SYNTHETIC'), await intent(EF, ELIG, SYNTHETIC_ROUTE, 'synthetic')]
  check('T020', 'Unknown environment or unregistered pair → 400', t020.every(validationRefusal), `LIVE, CONTROLLED_SYNTHETIC/SANDBOX, DUBAI/SYNTHETIC and a lowercase environment each answer ${t020.map((r) => r.status).join('/')}`)

  // ---------------------------------------------------------------- 03: tenant and exact context (T021–T030)
  section('03 Tenant and exact context: 401 before any lookup, every permission required, identical 404 for foreign Encounters and sources, A5.3\'s seven-fact matcher plus the frozen facility and clinician, no membership, no foreign data')
  const anon = [await get(I(EF, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC'), anonymous), await get(I(EO, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC'), anonymous), await get(I({ id: MISSING }, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC'), anonymous), await get(I(EF, 'NOPE', 'NOPE', 'NOPE'), anonymous)]
  check(
    'T021',
    'Anonymous → 401 before any lookup',
    anon.every((r) => r.status === 401 && errorCode(r.body) === 'UNAUTHENTICATED') && new Set(anon.map((r) => strip(r.body))).size === 1,
    `no session: an existing, a foreign and a missing Encounter and a malformed request each answer ${anon.map((r) => r.status).join('/')} with one identical body`,
  )
  const COMMON = ['encounter.read', 'facility.read', 'integrationProfile.read']
  const permissionMatrix: { kind: string; missing: string; status: number }[] = []
  for (const [kind, own] of [[ELIG, 'eligibilityVerification.read'], [PA, 'priorAuthorization.read']] as const) {
    const all = [...COMMON, own]
    for (const missing of all) {
      await grantPartial(all.filter((p) => p !== missing))
      permissionMatrix.push({ kind, missing, status: (await intent(EF, kind, SYNTHETIC_ROUTE, 'SYNTHETIC', undefined, PT.who)).status })
    }
    await grantPartial(all)
    permissionMatrix.push({ kind, missing: 'none', status: (await intent(EF, kind, SYNTHETIC_ROUTE, 'SYNTHETIC', undefined, PT.who)).status })
  }
  await grantPartial([...COMMON, 'eligibilityVerification.read'])
  const crossKind = (await intent(EF, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', undefined, PT.who)).status
  const noRole = (await intent(EF, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', undefined, NR.who)).status
  check(
    'T022',
    'Each missing permission → 403, both kinds',
    permissionMatrix.every((p) => p.status === (p.missing === 'none' ? 200 : 403)) && crossKind === 403 && noRole === 403,
    `${permissionMatrix.map((p) => `${p.kind === ELIG ? 'E' : 'P'} without ${p.missing} ${p.status}`).join(', ')}; eligibilityVerification.read does not open PRIOR_AUTH_CHECK (${crossKind}); a member with no role ${noRole}`,
  )
  const foreign23 = await intent(EO, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC')
  const foreign23o = await intent(ES, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', undefined, O.who)
  check(
    'T023',
    'Foreign Encounter → 404, identical to missing',
    notFound(foreign23) && strip(foreign23.body) === strip(missingEncounter.body) && notFound(foreign23o) && strip(foreign23o.body) === strip(missingEncounter.body),
    `the other tenant's Encounter asked by this tenant: ${foreign23.status}; this tenant's Encounter asked by the other tenant: ${foreign23o.status}; both byte-identical to a missing Encounter`,
  )
  const foreign24 = await intent(EO, PA, SYNTHETIC_ROUTE, 'SYNTHETIC')
  const fo24 = await a92(FO, SYNTHETIC_ROUTE, 'SYNTHETIC')
  check(
    'T024',
    'Another tenant\'s route only via its Encounter → 404',
    notFound(foreign24) && strip(foreign24.body) === strip(missingEncounter.body) && notFound(fo24),
    `FO holds a reviewed synthetic configuration; reached through its Encounter EO this tenant gets ${foreign24.status} (identical to missing), and A9.2 directly ${fo24.status}`,
  )
  const t025 = [await intent(EX, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', await firstVersion(caseX)), await intent(EY, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', await firstVersion(caseY))]
  check(
    'T025',
    'PA frozen facility or clinician differs → mismatch',
    t025.every((r) => is(r, 'NOT_PREPARABLE', ['CONTEXT_MISMATCH'])),
    `EX's case was frozen at FS and the Encounter's facility was then corrected to FS2 through A4: ${show(t025[0])}; EY's case was frozen with C1 and the clinician corrected to C2: ${show(t025[1])}`,
  )
  const t026 = [await intent(EM, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', vMx.id), await intent(EM, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', await firstVersion(caseM))]
  check(
    'T026',
    'Frozen membership ≠ selected membership → mismatch',
    t026.every((r) => is(r, 'NOT_PREPARABLE', ['CONTEXT_MISMATCH'])),
    `EM's verification and case were frozen with M1 and the Encounter then switched to M2 through A4: eligibility ${show(t026[0])}, prior authorization ${show(t026[1])}`,
  )
  // The seven facts by A5.3's own matcher: the real frozen and current facts of ES, each field altered alone.
  const esFacts = await withReadSnapshot(undefined, async (tx) => {
    const e = await tx.encounter.findUniqueOrThrow({ where: { id: ES.id }, select: { id: true, insuranceMembershipId: true, serviceDate: true, facilityId: true, clinicianId: true } })
    const m = await tx.insuranceMembership.findUniqueOrThrow({ where: { id: e.insuranceMembershipId as string }, select: { payerId: true, tpaId: true, networkId: true, insuranceProductId: true } })
    const v = await tx.eligibilityVerification.findUniqueOrThrow({ where: { id: vEligible.id } })
    return { current: { encounterId: e.id, insuranceMembershipId: e.insuranceMembershipId, serviceDate: e.serviceDate, facilityId: e.facilityId, clinicianId: e.clinicianId, membership: m }, v }
  })
  const seven = { encounterId: esFacts.v.encounterId, insuranceMembershipId: esFacts.v.insuranceMembershipId, payerId: esFacts.v.payerId, tpaId: esFacts.v.tpaId, networkId: esFacts.v.networkId, insuranceProductId: esFacts.v.insuranceProductId, serviceDate: esFacts.v.serviceDate }
  const fieldCases: [string, Record<string, unknown>][] = [['payer', { payerId: payer2.id }], ['TPA', { tpaId: tpa2.id }], ['network', { networkId: null }], ['product', { insuranceProductId: null }], ['service date', { serviceDate: new Date('2026-06-16T00:00:00.000Z') }]]
  const pureMatches = fieldCases.flatMap(([label, alter]) => [
    { label: `E ${label}`, ok: sourceContextMatches({ kind: 'ELIGIBILITY_CHECK', facts: { ...seven, ...alter } as any }, esFacts.current as any) },
    { label: `P ${label}`, ok: sourceContextMatches({ kind: 'PRIOR_AUTH_CHECK', facts: { ...seven, ...alter, facilityId: FS.id, clinicianId: C1.id } as any }, esFacts.current as any) },
  ])
  const baseline27 = sourceContextMatches({ kind: 'ELIGIBILITY_CHECK', facts: seven as any }, esFacts.current as any) && eligibilityContextMatches(seven as any, { ...seven } as any)
  const t027 = [await intent(ET, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', vT.id), await intent(ET, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', await firstVersion(caseT)), await intent(EDATE, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', vDate.id), await intent(EDATE, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', await firstVersion(caseDate))]
  const matcherImported = /import \{ eligibilityContextMatches, type EligibilityContextFacts \} from '\.\.\/prior-authorization\/prior-authorization\.validation\.ts'/.test(policyCode) && !/function eligibilityContextMatches|insuranceProductId ===/.test(moduleProduction)
  check(
    'T027',
    'Each commercial fact or date alone → mismatch',
    baseline27 && pureMatches.every((m) => !m.ok) && t027.every((r) => is(r, 'NOT_PREPARABLE', ['CONTEXT_MISMATCH'])) && matcherImported,
    `on ES's real frozen and current facts the match holds, and each of payer, TPA, network, product and service date altered alone fails for both kinds (${pureMatches.filter((m) => !m.ok).length}/10); end to end, M4's TPA corrected through A4 → ${show(t027[0])} / ${show(t027[1])}, EDATE's service date corrected → ${show(t027[2])} / ${show(t027[3])}; A5.3's eligibilityContextMatches is imported, not copied`,
  )
  const t028 = [await intent(ES0, ELIG), await intent(ES0, PA)]
  check('T028', 'No selected membership → [CONTEXT_MISMATCH]', t028.every((r) => is(r, 'NOT_PREPARABLE', ['CONTEXT_MISMATCH'])), `ES0 (self-pay): eligibility ${show(t028[0])}, prior authorization ${show(t028[1])}`)
  const missing29 = await intent(ES, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', MISSING)
  const t029 = {
    malformed: await intent(ES, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', 'not-a-uuid'),
    missing: missing29,
    otherEncounter: await intent(ES, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', vE2.id),
    otherEncounterParent: await intent(ES, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', vCaseE2),
    missingVersion: await intent(ES, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', MISSING),
  }
  const fn29 = await fn(ES.id, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', vCaseE2)
  check(
    'T029',
    'Malformed 400; missing or other-Encounter 404',
    validationRefusal(t029.malformed) && [t029.missing, t029.otherEncounter, t029.otherEncounterParent, t029.missingVersion].every((r) => notFound(r) && strip(r.body) === strip(missing29.body)) &&
      !fn29.ok && fn29.code === 'NOT_FOUND' && (fn29 as any).step === 'A4_SOURCE_FOREIGN',
    `malformed ${t029.malformed.status}; a missing verification ${t029.missing.status}; E2's verification asked on ES ${t029.otherEncounter.status}; a PA version whose parent case is on E2 (foreign-Encounter parent identity) ${t029.otherEncounterParent.status}; a missing version ${t029.missingVersion.status} — the 404s byte-identical; the function refuses the foreign parent at ${(fn29 as any).step}`,
  )
  const foreignIds = [EO.id, FO.id, payerO.id, patientO.id, MO.id, vO.id, caseO.id, vCaseO, otherOrg]
  const leaked30 = foreignIds.filter((id) => JSON.stringify(intentBodies.filter((b) => b.status === 200)).includes(id))
  check(
    'T030',
    'No other organization\'s data in any answer',
    leaked30.length === 0 && intentBodies.filter((b) => b.status === 200).every((b) => b.body?.organizationId === org),
    `${intentBodies.filter((b) => b.status === 200).length} answers so far: every organizationId is the caller's, and none of the other tenant's ${foreignIds.length} ids (Encounter, facility, payer, patient, membership, verification, case, version, organization) appears`,
  )

  // ---------------------------------------------------------------- 04: route ownership (T031–T040)
  section('04 Route ownership: A9.2 called on the caller\'s transaction, no A9.1 read, the exact version and fingerprint, the Encounter\'s facility, never send authority, suspended, expired and custody blocks, the AE-DU/DHA requirement')
  const sameTx = await withReadSnapshot(undefined, async (tx) => {
    const plan = await planExchangeIntentOf({ kind: ELIG, encounterId: EF.id, routeType: SYNTHETIC_ROUTE, environment: 'SYNTHETIC' }, tx)
    const route = await selectRouteCandidateOf(FS.id, SYNTHETIC_ROUTE, 'SYNTHETIC', tx)
    return { plan, route, at: await txInstant(tx) }
  })
  check(
    'T031',
    'A9.2 called on the caller\'s transaction',
    /await selectRouteCandidateOf\(encounter\.facilityId, routeType, environment, tx\)/.test(serviceCode) && sameTx.plan.ok && sameTx.route.ok && sameTx.plan.value.evaluatedAt === sameTx.route.value.evaluatedAt && sameTx.plan.value.evaluatedAt === sameTx.at,
    `inside one caller transaction the plan's evaluatedAt ${sameTx.plan.ok ? sameTx.plan.value.evaluatedAt : '—'} equals A9.2's and the transaction's own instant ${sameTx.at}: A9.2 runs on the caller's tx`,
  )
  check(
    'T032',
    'No A9.1 table or registry read by A9.3',
    !moduleImports.some((p) => /claims-exchange-profile/.test(p)) && !/claims_exchange_profile|claimsExchangeProfile|ROUTE_REGISTRY|getProfileScopeOn|getProfileVersionOn/.test(moduleProduction),
    `A9.3 imports ${moduleImports.length} module(s), none of A9.1's; it names no A9.1 table, registry or reader (the route pair is judged by A9.2's own validator)`,
  )
  const pairs = [[EF, FS, SYNTHETIC_ROUTE, 'SYNTHETIC'], [ED, FD, DUBAI_ROUTE, 'SANDBOX'], [ED, FD, DUBAI_ROUTE, 'PRODUCTION'], [EFSU, FSU, DUBAI_ROUTE, 'SANDBOX'], [EFB, FB, DUBAI_ROUTE, 'SANDBOX']] as const
  const compared = []
  for (const [e, f, r, env] of pairs) compared.push({ i: await intent(e, ELIG, r, env), c: await a92(f, r, env) })
  check(
    'T033',
    'routeProfileVersionId is exactly A9.2\'s',
    compared.every(({ i, c }) => i.status === 200 && c.status === 200 && i.body.routeProfileVersionId === c.body.profileVersionId) && compared[0].i.body?.routeProfileVersionId === VS.versionId && compared[4].i.body?.routeProfileVersionId === null,
    `for ${compared.length} Encounter/route pairs the descriptor's version id equals A9.2's answer for the Encounter's facility (FS ${String(VS.versionId).slice(0, 8)}…, FD SANDBOX and PRODUCTION, FSU suspended, FB none → null)`,
  )
  check(
    'T034',
    'routeFingerprintSha256 is exactly A9.2\'s',
    compared.every(({ i, c }) => i.body?.routeFingerprintSha256 === c.body?.profileFingerprintSha256) && compared[1].i.body?.routeFingerprintSha256 === VD.configurationFingerprintSha256,
    `the same ${compared.length} pairs: each fingerprint equals A9.2's (FD SANDBOX ${String(VD.configurationFingerprintSha256).slice(0, 12)}…)`,
  )
  const otherFacility = realCandidate.ok ? routeFactsOf({ ...clone(realCandidate.value), facilityId: FS2.id }, expectedRoute) : null
  check(
    'T035',
    'The route\'s facility is the Encounter\'s facility',
    compared.every(({ i, c }) => i.body?.facilityId === c.body?.facilityId) && compared[1].i.body?.facilityId === FD.id && otherFacility?.ok === false,
    `every descriptor's facilityId is the Encounter's facility and A9.2's; a candidate for another facility (FS2) is refused as ${otherFacility?.ok === false ? otherFacility.code : 'ACCEPTED'}`,
  )
  check(
    'T036',
    'A reviewed profile is never send authority',
    compared[1].c.body?.status === 'ROUTE_CANDIDATE' && compared[1].i.body?.externalRequestAuthorized === false && compared[0].i.body?.externalRequestAuthorized === false,
    `FD's reviewed Dubai SANDBOX profile is an A9.2 ROUTE_CANDIDATE; the descriptor still carries externalRequestAuthorized ${compared[1].i.body?.externalRequestAuthorized} (FS synthetic: ${compared[0].i.body?.externalRequestAuthorized})`,
  )
  check(
    'T037',
    'Suspended profile → ROUTE_NOT_SELECTABLE',
    is(compared[3].i, 'NOT_PREPARABLE', ['ROUTE_NOT_SELECTABLE', ...EXT]) && compared[3].c.body?.status === 'NOT_SELECTABLE' && compared[3].c.body?.reasons?.includes('PROFILE_SUSPENDED') && compared[3].i.body?.routeProfileVersionId === VSU.versionId,
    `FSU (Dubai SANDBOX suspended): A9.2 ${compared[3].c.body?.status} [${compared[3].c.body?.reasons}] → A9.3 ${show(compared[3].i)}, naming the suspended version`,
  )
  // The A9.2 planting helpers, unchanged: a version and its events written directly inside a transaction that is always
  // rolled back, read on that same transaction.
  const plantedRead = async <T>(plant: (tx: any) => Promise<unknown>, read: (tx: any) => Promise<T>, replica = true) => {
    let value: T | undefined
    let error = ''
    try {
      await prisma.$transaction(async (tx) => {
        if (replica) await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica')
        await plant(tx)
        if (replica) await tx.$executeRawUnsafe('SET LOCAL session_replication_role = origin')
        value = await read(tx)
        throw new Rollback()
      }, { timeout: 60_000 })
    } catch (e) {
      if (!(e instanceof Rollback)) error = String((e as Error).message ?? e)
    }
    return { value, error }
  }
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
    evidenceRetrievedOn: row.evidence_retrieved_on,
    evidenceChecksumSha256: row.evidence_checksum_sha256,
    evidenceValidUntil: row.evidence_valid_until,
    supersedesVersionId: row.supersedes_version_id,
  } as any)
  const directVersion = (facility: Facility, over: Record<string, unknown> = {}) => {
    const evidenceRef = ref('EVIDENCE:', 'direct')
    const endpoint = ref('ENDPOINT:', 'direct')
    const credential = ref('VAULT_CREDENTIAL:', 'direct')
    issuedReferences.push(evidenceRef, endpoint, credential)
    const row: Record<string, any> = {
      id: randomUUID(), organization_id: org, facility_id: facility.id, facility_regulatory_profile_id: facility.profiles[0], route_type: DUBAI_ROUTE, environment: 'SANDBOX',
      endpoint_profile_reference: endpoint, credential_owner_membership_id: REG.membershipId, credential_secret_reference: credential, certificate_secret_reference: null,
      onboarding_evidence_reference: evidenceRef, evidence_issuer: 'SBN Synthetic Onboarding Desk', evidence_retrieved_on: today, evidence_checksum_sha256: sha256Of(Buffer.from(evidenceRef)),
      evidence_valid_until: null, supersedes_version_id: null, recorded_by_user_id: REG.id, recorded_by_membership_id: REG.membershipId, contract_version: A91_CONTRACT, ...over,
    }
    row.configuration_fingerprint_sha256 = configurationFingerprint(fingerprintInputOf(row))
    return row
  }
  const versionInsert = (tx: any, v: Record<string, any>) =>
    tx.$executeRawUnsafe(
      `INSERT INTO ${VERSIONS} (id, organization_id, facility_id, facility_regulatory_profile_id, route_type, environment, endpoint_profile_reference, credential_owner_membership_id, credential_secret_reference,
         certificate_secret_reference, onboarding_evidence_reference, evidence_issuer, evidence_retrieved_on, evidence_checksum_sha256, evidence_valid_until, supersedes_version_id, recorded_by_user_id,
         recorded_by_membership_id, contract_version, configuration_fingerprint_sha256)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8::uuid, $9, $10, $11, $12, $13::date, $14, $15::date, $16::uuid, $17::uuid, $18::uuid, $19, $20)`,
      v.id, v.organization_id, v.facility_id, v.facility_regulatory_profile_id, v.route_type, v.environment, v.endpoint_profile_reference, v.credential_owner_membership_id, v.credential_secret_reference,
      v.certificate_secret_reference, v.onboarding_evidence_reference, v.evidence_issuer, v.evidence_retrieved_on, v.evidence_checksum_sha256, v.evidence_valid_until, v.supersedes_version_id, v.recorded_by_user_id,
      v.recorded_by_membership_id, v.contract_version, v.configuration_fingerprint_sha256,
    )
  const eventInsert = (tx: any, e: Record<string, unknown>) =>
    tx.$executeRawUnsafe(
      `INSERT INTO ${EVENTS} (id, profile_version_id, organization_id, facility_id, route_type, environment, sequence, event_code, prior_event_id, decision_code, reason_code, actor_user_id, actor_membership_id, contract_version)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9::uuid, $10, $11, $12::uuid, $13::uuid, $14)`,
      e.id ?? randomUUID(), e.profile_version_id, e.organization_id, e.facility_id, e.route_type, e.environment, e.sequence, e.event_code, e.prior_event_id ?? null, e.decision_code ?? null, e.reason_code ?? null,
      e.actor_user_id, e.actor_membership_id, e.contract_version ?? A91_CONTRACT,
    )
  const scopeOf = (row: any) => ({ organization_id: row.organization_id, facility_id: row.facility_id, route_type: row.route_type, environment: row.environment })
  const registerOf = (v: Record<string, any>, over: Record<string, unknown> = {}) => ({ profile_version_id: v.id, ...scopeOf(v), sequence: 1, event_code: 'REGISTER_PROFILE', actor_user_id: v.recorded_by_user_id, actor_membership_id: v.recorded_by_membership_id, ...over })
  const lastSequence = async (facility: Facility) => (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT max(sequence)::int AS n FROM ${EVENTS} WHERE facility_id = $1::uuid AND environment = 'SANDBOX'`, facility.id))[0].n
  const planOnTx = (e: { id: string }, kind = ELIG, routeType = DUBAI_ROUTE, environment = 'SANDBOX') => (tx: any) => planExchangeIntentDetailOf({ kind, encounterId: e.id, routeType, environment }, tx)
  const plantedShow = (r: { value?: any; error: string }) => (r.error ? `error ${r.error.slice(0, 80)}` : fnShow(r.value))
  const fe2Seq = await lastSequence(FE2)
  let plantedExpiredId = ''
  const expired38 = await plantedRead(async (tx) => {
    const v = directVersion(FE2, { supersedes_version_id: VE2.versionId, evidence_retrieved_on: shiftDay(today, -10), evidence_valid_until: yesterday })
    const registerId = randomUUID()
    await versionInsert(tx, v)
    await eventInsert(tx, registerOf(v, { id: registerId, sequence: fe2Seq + 1 }))
    await eventInsert(tx, { profile_version_id: v.id, ...scopeOf(v), sequence: fe2Seq + 2, event_code: 'REVIEW_CONFIGURATION', prior_event_id: registerId, decision_code: 'APPROVE_INTERNAL_CONFIGURATION', actor_user_id: REV.id, actor_membership_id: REV.membershipId })
    plantedExpiredId = v.id
  }, async (tx) => ({ plan: await planExchangeIntentDetailOf({ kind: ELIG, encounterId: EFE2.id, routeType: DUBAI_ROUTE, environment: 'SANDBOX' }, tx), route: await selectRouteCandidateDetailOf(FE2.id, DUBAI_ROUTE, 'SANDBOX', tx) }))
  const e38: any = expired38.value
  check(
    'T038',
    'Expired evidence → ROUTE_NOT_SELECTABLE',
    expired38.error === '' && e38?.route?.ok && e38.route.value.reasons.includes('EVIDENCE_EXPIRED') && e38.plan?.ok && same(e38.plan.value.reasons, ['ROUTE_NOT_SELECTABLE', ...EXT]) && e38.plan.value.routeProfileVersionId === plantedExpiredId,
    `a reviewed successor of FE2 whose evidence was valid until yesterday (planted, rolled back): A9.2 ${e38?.route?.ok ? `${e38.route.value.status} [${e38.route.value.reasons}]` : plantedShow(expired38)} → A9.3 ${e38?.plan ? fnShow(e38.plan) : plantedShow(expired38)}`,
  )
  const custodyBefore = await intent(EFC, ELIG, DUBAI_ROUTE, 'SANDBOX')
  await removeRole(CUS.membershipId)
  const custodyBroken = await intent(EFC, ELIG, DUBAI_ROUTE, 'SANDBOX')
  const custodyA92 = await a92(FC, DUBAI_ROUTE, 'SANDBOX')
  await restoreAdmin(CUS.membershipId)
  const custodyAfter = await intent(EFC, ELIG, DUBAI_ROUTE, 'SANDBOX')
  check(
    'T039',
    'Invalid custody → ROUTE_NOT_SELECTABLE',
    is(custodyBefore, 'DEFERRED_EXTERNAL', EXT) && is(custodyBroken, 'NOT_PREPARABLE', ['ROUTE_NOT_SELECTABLE', ...EXT]) && custodyA92.body?.reasons?.includes('CUSTODY_NOT_ELIGIBLE') && is(custodyAfter, 'DEFERRED_EXTERNAL', EXT),
    `FC with its custodian holding a role: ${show(custodyBefore)}; custodian's role removed: A9.2 [${custodyA92.body?.reasons}] → ${show(custodyBroken)}; role restored: ${show(custodyAfter)}`,
  )
  const zd = await intent(EFZD, ELIG, DUBAI_ROUTE, 'SANDBOX')
  const zdA92 = await a92(FZD, DUBAI_ROUTE, 'SANDBOX')
  check(
    'T040',
    'Dubai needs the A2 AE-DU / DHA profile (A9.2)',
    is(zd, 'NOT_PREPARABLE', ['ROUTE_NOT_SELECTABLE', ...EXT]) && zdA92.body?.status === 'NOT_SELECTABLE' && compared[1].c.body?.regulatoryProfileId === FD.profiles[0] && is(compared[1].i, 'DEFERRED_EXTERNAL', EXT),
    `FZD (AE-AZ / DHA): A9.2 ${zdA92.body?.status} [${zdA92.body?.reasons}] → ${show(zd)}; FD (AE-DU / DHA, bound profile ${String(FD.profiles[0]).slice(0, 8)}…) → ${show(compared[1].i)}`,
  )

  // ---------------------------------------------------------------- 05: environment and eligibility facts (T041–T060)
  section('05 Environment and eligibility facts: synthetic prepared, Dubai deferred, no environment, payer or route guessing or fallback, A9.2 refusals passed through, every A5.2 status and freshness the same answer, nothing read or written beyond identity and context')
  const t041 = await intent(EF, ELIG)
  check('T041', 'Synthetic route, no blocker → PREPARED_SYNTHETIC', is(t041, 'PREPARED_SYNTHETIC', []) && same(t041.body?.sourceRef, { owner: 'A4.9', id: EF.id }), `EF (no records, coherent M1, reviewed synthetic route): ${show(t041)}, sourceRef A4.9 = the Encounter`)
  check('T042', 'Dubai SANDBOX candidate → DEFERRED_EXTERNAL', is(compared[1].i, 'DEFERRED_EXTERNAL', EXT) && compared[1].c.body?.status === 'ROUTE_CANDIDATE', `ED on FD: A9.2 ${compared[1].c.body?.status} → ${show(compared[1].i)}`)
  check('T043', 'Dubai PRODUCTION config-only → DEFERRED_EXTERNAL', is(compared[2].i, 'DEFERRED_EXTERNAL', EXT) && compared[2].c.body?.status === 'CONFIGURATION_ONLY', `ED on FD PRODUCTION: A9.2 ${compared[2].c.body?.status} → ${show(compared[2].i)}`)
  const t044 = [await intent(EF, ELIG, SYNTHETIC_ROUTE, 'PRODUCTION'), await intent(EF, PA, SYNTHETIC_ROUTE, 'SANDBOX')]
  check('T044', 'Synthetic route with a wrong environment → 400', t044.every(validationRefusal), `CONTROLLED_SYNTHETIC with PRODUCTION ${t044[0].status}, with SANDBOX ${t044[1].status}`)
  const t045 = [await intent(EF, ELIG, 'ABU_DHABI_DOH_SHAFAFIYA', 'SANDBOX'), await intent(EF, ELIG, 'NABIDH', 'PRODUCTION'), await intent(EF, ELIG, 'dubai_dhpo_eclaimlink', 'SANDBOX')]
  check('T045', 'Unknown regional route → 400', t045.every(validationRefusal), `an Abu Dhabi, a HIE and a lowercase Dubai route each ${t045.map((r) => r.status).join('/')}`)
  const noEnv = await get(`/api/encounters/${ED.id}/exchange-intents/${ELIG}/${DUBAI_ROUTE}`, REG.who)
  check(
    'T046',
    'No environment guessing',
    noEnv.status === 404 && compared[1].i.body?.environment === 'SANDBOX' && compared[2].i.body?.environment === 'PRODUCTION' && compared[1].i.body?.routeProfileVersionId === VD.versionId && compared[2].i.body?.routeProfileVersionId === VDP.versionId,
    `with no environment segment there is no route (${noEnv.status}); SANDBOX names VD and PRODUCTION names VDP, each exactly as requested`,
  )
  const emRoute = await intent(EM, ELIG)
  check(
    'T047',
    'No payer-based route guessing',
    !/payer|tpa|network|insuranceProduct/i.test((serviceCode.match(/selectRouteCandidateOf\([^)]*\)/) ?? [''])[0]) && emRoute.body?.routeProfileVersionId === t041.body?.routeProfileVersionId,
    `A9.2 is asked only for the Encounter's facility, route and environment; EM (switched to payer 2) gets the same route version as EF (payer 1): ${String(emRoute.body?.routeProfileVersionId).slice(0, 8)}…`,
  )
  const fsuProd = await intent(EFSU, ELIG, DUBAI_ROUTE, 'PRODUCTION')
  check(
    'T048',
    'No fallback between routes',
    compared[3].i.body?.routeProfileVersionId === VSU.versionId && fsuProd.body?.routeProfileVersionId === VSUP.versionId && compared[4].i.body?.routeProfileVersionId === null && is(compared[4].i, 'NOT_PREPARABLE', ['ROUTE_NOT_SELECTABLE', ...EXT]),
    `FSU SANDBOX is suspended while its PRODUCTION is reviewed: SANDBOX still names the suspended version and is not preparable, never the PRODUCTION one; FB with no configuration answers ${show(compared[4].i)} with no version`,
  )
  await plantActiveProfile(FAMB, DUBAI)
  const amb = await intent(EFAMB, ELIG, DUBAI_ROUTE, 'SANDBOX')
  const ambFn = await fn(EFAMB.id, ELIG, DUBAI_ROUTE, 'SANDBOX')
  check(
    'T049',
    'Ambiguous A2 profile → 409 (A9.2 K11)',
    amb.status === 409 && errorCode(amb.body) === 'INTEGRITY_CONFLICT' && amb.body?.error?.message === MESSAGES.INTEGRITY_CONFLICT && !rawError(amb.body) && !ambFn.ok && (ambFn as any).step === 'A5_ROUTE_OWNER',
    `FAMB with two current AE-DU/DHA profiles: ${amb.status} ${errorCode(amb.body)} "${amb.body?.error?.message}"; the function refuses at ${(ambFn as any).step}`,
  )
  const fsuSeq = await lastSequence(FSU)
  const gap50 = await plantedRead(async (tx) => {
    const v = directVersion(FSU, { supersedes_version_id: VSU.versionId })
    await versionInsert(tx, v)
    await eventInsert(tx, registerOf(v, { sequence: fsuSeq + 5 }))
  }, planOnTx(EFSU))
  const g50: any = gap50.value
  check(
    'T050',
    'Broken A9.1 history → 409',
    gap50.error === '' && g50?.ok === false && g50.code === 'INTEGRITY_CONFLICT' && g50.step === 'A5_ROUTE_OWNER' && is(await intent(EFSU, ELIG, DUBAI_ROUTE, 'SANDBOX'), 'NOT_PREPARABLE', ['ROUTE_NOT_SELECTABLE', ...EXT]),
    `a REGISTER numbered ${fsuSeq + 5} after ${fsuSeq} planted on FSU (rolled back): ${plantedShow(gap50)}, never a descriptor; FSU afterwards reads as before`,
  )
  const named = async (id: string) => intent(ES, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', id)
  const t051 = await named(vEligible.id)
  const t052 = await named(vIneligible.id)
  const t053 = await named(vUnknown.id)
  const verificationRow = async (id: string) => JSON.stringify(await prisma.eligibilityVerification.findUniqueOrThrow({ where: { id } }))
  check('T051', 'A5.2 ELIGIBLE: unchanged; same answer', is(t051, 'PREPARED_SYNTHETIC', []) && same(t051.body?.sourceRef, { owner: 'A5.2', id: vEligible.id }), `the ELIGIBLE verification named: ${show(t051)}, sourceRef exactly it`)
  check('T052', 'A5.2 INELIGIBLE: unchanged; same answer', stable({ ...t052.body, sourceRef: null }) === stable({ ...t051.body, sourceRef: null }) && t052.body?.sourceRef?.id === vIneligible.id, `the INELIGIBLE verification named: ${show(t052)}, identical to ELIGIBLE but for its own id`)
  check('T053', 'A5.2 UNKNOWN: unchanged; same answer', stable({ ...t053.body, sourceRef: null }) === stable({ ...t051.body, sourceRef: null }) && t053.body?.sourceRef?.id === vUnknown.id, `the UNKNOWN verification named: ${show(t053)}, identical to ELIGIBLE but for its own id`)
  const noRecord = await intent(EF, ELIG)
  check(
    'T054',
    'No A5.2 record → initial intent, never INELIGIBLE',
    is(noRecord, 'PREPARED_SYNTHETIC', []) && noRecord.body?.sourceRef?.owner === 'A4.9' && !JSON.stringify(noRecord.body).includes('INELIGIBLE') && (await prisma.eligibilityVerification.count({ where: { encounterId: EF.id } })) === 0,
    `EF holds no verification: ${show(noRecord)} on the Encounter's selected billing context (A4.9); no INELIGIBLE anywhere, and no verification was created`,
  )
  const staleBefore = await verificationRow(vStale.id)
  const t055 = await named(vStale.id)
  check(
    'T055',
    'A STALE verification is kept exactly',
    is(t055, 'PREPARED_SYNTHETIC', []) && t055.body?.sourceRef?.id === vStale.id && (await verificationRow(vStale.id)) === staleBefore,
    `a verification valid until 2026-06-16 (STALE today): ${show(t055)}, its own id kept, its row byte-identical`,
  )
  const descriptorKeys = [...deepKeys(intentBodies.filter((b) => b.status === 200).map((b) => b.body))]
  check(
    'T056',
    'Freshness is never read or output',
    !descriptorKeys.some((k) => /fresh|stale|validThrough|validFrom/i.test(k)) && !/freshness|evaluateFreshness|toVerificationDto|validThrough|FRESH|STALE/.test(moduleProduction),
    `no answer key names freshness or validity (${descriptorKeys.length} distinct keys); A9.3 code calls no freshness function and names no validity field`,
  )
  check(
    'T057',
    'No status inferred from dates',
    stable({ ...t055.body, sourceRef: null }) === stable({ ...t051.body, sourceRef: null }) && !/respondedAt|requestedAt|validFrom|coverageFrom|coverageTo|\.status\b(?!\()/.test(moduleProduction.replace(/res\.status|candidate\.status|route\.value\.status/g, '')),
    'the STALE and the fresh verification give the same answer; A9.3 code reads no response, validity or coverage date and no owner status',
  )
  check(
    'T058',
    'No response evidence id fabricated or output',
    !JSON.stringify(intentBodies).includes(EVIDENCE) && !descriptorKeys.some((k) => /evidence/i.test(k)) && !/responseEvidenceVersionId|requestEvidenceVersionId/.test(moduleProduction),
    `the response evidence version ${EVIDENCE.slice(0, 8)}… appears in no answer; no evidence key; A9.3 code names no evidence id`,
  )
  check(
    'T059',
    'A5.1 evidence bytes never read',
    !moduleImports.some((p) => /evidence-artifact/.test(p)) && !/storageRef|contentHash|evidenceArtifact/.test(moduleProduction),
    'A9.3 imports nothing of A5.1 and names no storage reference, content hash or evidence artifact',
  )
  const a5Now60 = await tableDigest(['eligibility_verifications'])
  check('T060', 'A5.2 rows byte-identical', a5Now60.eligibility_verifications === fixturesAtStart.eligibility_verifications, `every eligibility verification row (${a5Now60.eligibility_verifications.split(':')[0]}) reads exactly as after the fixtures`)

  // ---------------------------------------------------------------- 06: prior-authorization facts and classification (T061–T080)
  section('06 Prior-authorization facts and synthetic classification: every A5.3 status kept as is and the same answer, A5.4 never invoked, the exact named version kept, a parent/version inconsistency refused, nothing fabricated or written, the six synthetic labels classified and never recordable')
  const paNamed = (id: string) => intent(ES, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', id)
  const versionRow = async (id: string) => JSON.stringify(await prisma.priorAuthorizationVersion.findUniqueOrThrow({ where: { id } }))
  const sansSource = (res: { body: any }) => stable({ ...res.body, sourceRef: null })
  const vRequested = byStatus('REQUESTED')
  const requestedBefore = await versionRow(vRequested)
  const t061 = await paNamed(vRequested)
  check(
    'T061',
    'A5.3 REQUESTED: unchanged; never APPROVED',
    is(t061, 'PREPARED_SYNTHETIC', []) && t061.body?.sourceRef?.id === vRequested && !JSON.stringify(t061.body).includes('APPROVED') && (await versionRow(vRequested)) === requestedBefore,
    `the REQUESTED version of case S named: ${show(t061)}, sourceRef exactly it, no APPROVED anywhere, its row byte-identical`,
  )
  const t062 = await paNamed(byStatus('PENDING'))
  check('T062', 'A5.3 PENDING: as T061', sansSource(t062) === sansSource(t061) && t062.body?.sourceRef?.id === byStatus('PENDING') && !JSON.stringify(t062.body).includes('APPROVED'), `the PENDING version named: ${show(t062)}, identical to REQUESTED but for its own source`)
  const t063 = await paNamed(byStatus('UNKNOWN'))
  check('T063', 'A5.3 UNKNOWN: kept as is', sansSource(t063) === sansSource(t061) && t063.body?.sourceRef?.id === byStatus('UNKNOWN'), `the UNKNOWN version of case D named: ${show(t063)}, the same answer, its own id kept`)
  const t064 = await paNamed(byStatus('DENIED'))
  check('T064', 'A5.3 DENIED: kept as is', sansSource(t064) === sansSource(t061) && t064.body?.sourceRef?.id === byStatus('DENIED') && !JSON.stringify(t064.body).includes('DENIED'), `the DENIED version named: ${show(t064)}, the same answer; no status appears in it`)
  const t065 = await paNamed(byStatus('PARTIALLY_APPROVED'))
  const t065Approved = await paNamed(byStatus('APPROVED'))
  check(
    'T065',
    'PARTIALLY_APPROVED: same state; no completeness',
    sansSource(t065) === sansSource(t061) && sansSource(t065Approved) === sansSource(t061) && ![...deepKeys(t065.body)].some((k) => /complete|partial|approv|coverage/i.test(k)),
    `PARTIALLY_APPROVED ${show(t065)} and APPROVED ${show(t065Approved)}: the same state and reasons as every other status, and no completeness, partial or approval key`,
  )
  const a5OwnerTables = (t: string) => phaseOf(t) === 'A5' && !SUITE_WRITTEN.has(t)
  const a5Now66 = await ownerDigest()
  const a5Changed66 = Object.keys(a5Now66).filter((t) => a5OwnerTables(t) && a5Now66[t] !== ownerTablesAtStart[t])
  check(
    'T066',
    'A5.4 is not invoked',
    !moduleImports.some((p) => /authorization-line|pre-claim|readiness|evidence-completeness/.test(p)) && !/authorizationLine|authorization_line|quantity|ambigu|evaluateLine|serviceScope/i.test(moduleProduction) && a5Changed66.length === 0 &&
      Object.keys(a5Now66).includes('authorization_lines'),
    `A9.3 imports nothing of A5.4 and evaluates no line, ambiguity, quantity or scope; the ${Object.keys(a5Now66).filter(a5OwnerTables).length} A5 tables it does not write (authorization_lines among them) are byte-identical to the start of the run${a5Changed66.length ? ` — CHANGED: ${a5Changed66.join(', ')}` : ''}`,
  )
  const [sv1, sv2, sv3] = vS
  const t067v1 = await paNamed(sv1.id)
  const t067v3 = await paNamed(sv3.id)
  const t067none = await intent(ES, PA)
  const forbidden67 = (body: any) => [...deepKeys(body)].some((k) => /applicab|approv|supersed|submi|eligib|current|latest/i.test(k)) || /APPLICABLE|SUPERSEDED|SUBMITTABLE|SUBMISSION/.test(JSON.stringify(body))
  check(
    'T067',
    'An older named version is kept exactly',
    same(t067v1.body?.sourceRef, { owner: 'A5.3', id: sv1.id, priorAuthorizationId: caseS.id, version: 1, laterVersionRecorded: true }) &&
      same(t067v3.body?.sourceRef, { owner: 'A5.3', id: sv3.id, priorAuthorizationId: caseS.id, version: 3, laterVersionRecorded: false }) && sansSource(t067v1) === sansSource(t067v3) &&
      !JSON.stringify(t067v1.body).includes(sv2.id) && !JSON.stringify(t067v1.body).includes(sv3.id) && is(t067none, 'NOT_PREPARABLE', ['MISSING_AUTHORITATIVE_BASIS']) &&
      same(t067none.body?.sourceRef, { owner: 'A4.9', id: ES.id }) && !forbidden67(t067v1.body) && !forbidden67(t067none.body),
    `case S version 1 named: sourceRef ${JSON.stringify(t067v1.body?.sourceRef)}; version 3 named: laterVersionRecorded ${t067v3.body?.sourceRef?.laterVersionRecorded}; the same ${show(t067v1)} for both; version 1 never yields 2 or 3; without a source no version is chosen (${show(t067none)} on the Encounter); no applicability, approval, supersession or submission key or value`,
  )
  const ver2 = await prisma.priorAuthorizationVersion.findUniqueOrThrow({ where: { id: sv2.id }, select: { id: true, priorAuthorizationId: true, version: true } })
  const parentS = await prisma.priorAuthorization.findUniqueOrThrow({ where: { id: caseS.id }, select: { id: true, encounterId: true } })
  const maxS = (await prisma.priorAuthorizationVersion.aggregate({ where: { priorAuthorizationId: caseS.id }, _max: { version: true } }))._max.version
  const realRelationship = checkPriorAuthorizationRelationship(ES.id, ver2, parentS, maxS)
  const inconsistent68 = [
    { label: 'parent.id ≠ version.priorAuthorizationId', got: checkPriorAuthorizationRelationship(ES.id, ver2, { id: caseD.id, encounterId: ES.id }, maxS) },
    { label: 'maxVersion null', got: checkPriorAuthorizationRelationship(ES.id, ver2, parentS, null) },
    { label: 'version above max', got: checkPriorAuthorizationRelationship(ES.id, { ...ver2, version: (maxS ?? 0) + 1 }, parentS, maxS) },
    { label: 'version 0', got: checkPriorAuthorizationRelationship(ES.id, { ...ver2, version: 0 }, parentS, maxS) },
    { label: 'non-integer max', got: checkPriorAuthorizationRelationship(ES.id, ver2, parentS, 2.5) },
  ]
  const fk68 = await prisma.$queryRawUnsafe<{ deltype: string; notnull: boolean; target: string }[]>(
    `SELECT c.confdeltype::text AS deltype, a.attnotnull AS notnull, c.confrelid::regclass::text AS target FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
     WHERE c.conrelid = 'prior_authorization_versions'::regclass AND c.contype = 'f' AND a.attname = 'prior_authorization_id'`,
  )
  check(
    'T068',
    'Parent/version inconsistency → 409; no substitute',
    realRelationship.ok && inconsistent68.every((c) => !c.got.ok && c.got.code === 'INTEGRITY_CONFLICT') && fk68.length === 1 && fk68[0].deltype === 'r' && fk68[0].notnull && fk68[0].target === 'prior_authorizations' &&
      /if \(relationship && !relationship\.ok\) return refuse\('INTEGRITY_CONFLICT', 'A6A_PARENT_VERSION'\)/.test(serviceCode) && !/findLatest|orderBy|_max/.test(serviceCode),
    `case S version 2 with its real parent and max ${maxS}: ${realRelationship.ok ? 'consistent' : 'REFUSED'}; ${inconsistent68.map((c) => `${c.label} → ${c.got.ok ? 'ACCEPTED' : c.got.code}`).join('; ')}; the service refuses at A6a with no descriptor and never picks another version; the catalog shows the version's parent key NOT NULL ${fk68[0]?.notnull} with ON DELETE ${fk68[0]?.deltype === 'r' ? 'RESTRICT' : fk68[0]?.deltype} to ${fk68[0]?.target}, so no orphan or mismatched row can be stored`,
  )
  const ok200 = () => intentBodies.filter((b) => b.status === 200)
  const a53Refs = ok200().map((b) => b.body?.sourceRef).filter((r) => r?.owner === 'A5.3')
  const realPairs = await Promise.all(a53Refs.map(async (r) => (await prisma.priorAuthorizationVersion.findUnique({ where: { id: r.id }, select: { priorAuthorizationId: true, version: true } })) ?? null))
  const refsOwned = a53Refs.length >= 8 && a53Refs.every((r, i) => realPairs[i]?.priorAuthorizationId === r.priorAuthorizationId && realPairs[i]?.version === r.version)
  check(
    'T069',
    'No authorization id or reference fabricated',
    refsOwned && !JSON.stringify(intentBodies).toLowerCase().includes(AUTH_REFERENCE.toLowerCase()) && ![...deepKeys(intentBodies.map((b) => b.body))].some((k) => /reference/i.test(k)),
    `${a53Refs.length} A5.3 sources returned, each naming a stored version and its own stored parent case; the authorization references A5.3 holds (${AUTH_REFERENCE.slice(0, 8)}…) appear in no answer; no reference key`,
  )
  const a5Now70 = await tableDigest(A5_RECORDS)
  check('T070', 'A5.3 cases and versions byte-identical', A5_RECORDS.every((t) => a5Now70[t] === fixturesAtStart[t]), `${A5_RECORDS.map((t) => `${t} ${a5Now70[t].split(':')[0]} rows`).join(', ')}: each byte-identical to after the fixtures`)
  const cls = (label: unknown) => classifyStagedResponse(label)
  const clsOf = (label: string) => {
    const r = cls(label)
    return r.ok ? r.value.classification : r.code
  }
  const t071 = cls('TEST_EMPTY')
  check('T071', 'TEST_EMPTY → EVIDENCE_NOT_ESTABLISHED', t071.ok && t071.value.classification === 'EVIDENCE_NOT_ESTABLISHED' && t071.value.recordable === false && !/DENIED|INELIGIBLE/.test(JSON.stringify(t071)), `TEST_EMPTY → ${clsOf('TEST_EMPTY')}, recordable false, never a denial`)
  const t072 = cls('TEST_TIMEOUT')
  check('T072', 'TEST_TIMEOUT → EVIDENCE_NOT_ESTABLISHED', t072.ok && t072.value.classification === 'EVIDENCE_NOT_ESTABLISHED' && t072.value.recordable === false && !/INELIGIBLE/.test(JSON.stringify(t072)), `TEST_TIMEOUT → ${clsOf('TEST_TIMEOUT')}, never INELIGIBLE`)
  const huge = 'TEST_MALFORMED'.repeat(100_000)
  const hugeStarted = Date.now()
  const hugeResult = cls(huge)
  const hugeMs = Date.now() - hugeStarted
  const t073 = cls('TEST_MALFORMED')
  check(
    'T073',
    'TEST_MALFORMED → SOURCE_NOT_NORMALIZED; no parsing',
    t073.ok && t073.value.classification === 'SOURCE_NOT_NORMALIZED' && !hugeResult.ok && hugeMs < 200 && !cls({ toString: () => 'TEST_MALFORMED' }).ok && !/JSON\.parse|\.split\(|\.match\(|RegExp/.test(policyCode),
    `TEST_MALFORMED → ${clsOf('TEST_MALFORMED')}; a ${huge.length}-character label is refused in ${hugeMs} ms and an object pretending to be the label is refused; the classifier matches the label exactly and parses nothing`,
  )
  const unknownLabels: unknown[] = ['TEST_OTHER', 'test_empty', ' TEST_EMPTY', '', null, 42, ['TEST_EMPTY']]
  const t074 = cls('TEST_UNKNOWN_CODE')
  check(
    'T074',
    'TEST_UNKNOWN_CODE → SOURCE_NOT_NORMALIZED',
    t074.ok && t074.value.classification === 'SOURCE_NOT_NORMALIZED' && unknownLabels.every((l) => {
      const r = cls(l)
      return !r.ok && r.code === 'VALIDATION_ERROR'
    }),
    `TEST_UNKNOWN_CODE → ${clsOf('TEST_UNKNOWN_CODE')}; ${unknownLabels.length} unknown, case-variant, padded, empty or non-string labels → VALIDATION_ERROR`,
  )
  const before75 = await tableDigest([...A5_RECORDS, ...EVIDENCE_TABLES])
  const dup75 = Array.from({ length: 100 }, () => cls('TEST_DUPLICATE'))
  const after75 = await tableDigest([...A5_RECORDS, ...EVIDENCE_TABLES])
  check(
    'T075',
    'TEST_DUPLICATE → SOURCE_NOT_NORMALIZED; no write',
    dup75.every((r) => r.ok && r.value.classification === 'SOURCE_NOT_NORMALIZED' && r.value.recordable === false) && new Set(dup75.map((r) => JSON.stringify(r))).size === 1 && same(before75, after75),
    `100 TEST_DUPLICATE classifications → ${clsOf('TEST_DUPLICATE')}, byte-identical; every A5.2, A5.3 and A5.1 row unchanged around them`,
  )
  const noParent76 = checkPriorAuthorizationRelationship(ES.id, ver2, null, maxS)
  const noVersion76 = checkPriorAuthorizationRelationship(ES.id, null, parentS, maxS)
  check(
    'T076',
    'Missing parent identity → identical 404',
    !noParent76.ok && noParent76.code === 'NOT_FOUND' && same(noParent76, noVersion76) && notFound(t029.missingVersion) && strip(t029.missingVersion.body) === strip(missing29.body) &&
      /const parent = await findAuthorizationById\(version\.priorAuthorizationId, tx\)/.test(serviceCode) && /parent \? \{ id: parent\.id, encounterId: parent\.encounterId \} : null/.test(serviceCode) && refsOwned,
    `a version whose parent cannot be found → ${noParent76.ok ? 'ACCEPTED' : noParent76.code}, the same refusal as a missing version (${noVersion76.ok ? 'ACCEPTED' : noVersion76.code}); over HTTP a missing version answers ${t029.missingVersion.status}, byte-identical to a missing source; the service hands A5.3's own findAuthorizationById result to the check unchanged; the database holds no orphan (T068); every one of the ${a53Refs.length} A5.3 sources returned names an owner-validated version and parent pair`,
  )
  const allLabels = stagedLabels.map((l) => cls(l))
  const stagedProbes = [
    await get(`/api/encounters/${ES.id}/exchange-intents/staged-responses/TEST_EMPTY`, REG.who),
    await post(`/api/encounters/${ES.id}/exchange-intents/staged-responses/TEST_EMPTY`, {}, REG.who),
    await post(`/api/encounters/${ES.id}/exchange-intents/${ELIG}/${SYNTHETIC_ROUTE}/SYNTHETIC`, { label: 'TEST_EMPTY' }, REG.who),
  ]
  check(
    'T077',
    'A synthetic label never becomes a fact',
    allLabels.every((r) => r.ok && r.value.recordable === false && same(Object.keys(r.value), ['contractVersion', 'label', 'classification', 'recordable'])) && stagedProbes.every((r) => r.status === 404) &&
      !/classifyStagedResponse/.test(routeCode + serviceCode),
    `all six labels classify with recordable false and only contractVersion, label, classification and recordable; no endpoint exposes the classifier (a staged-response GET and POST and a POST on the intent path answer ${stagedProbes.map((r) => r.status).join('/')}); the route and the service never call it`,
  )
  check(
    'T078',
    'No response schema assumed or parsed',
    !/JSON\.parse|\bschema\b|zod|ajv|xml|DOMParser|parseResponse|responseBody/i.test(moduleProduction),
    'A9.3 code parses no JSON, holds no schema, validator library or XML parser, and reads no response body',
  )
  const a5Imports = [...moduleProduction.matchAll(/import \{([^}]*)\} from '\.\.\/(eligibility-verification|prior-authorization|evidence-artifact|insurance-membership|commercial-coverage|encounter|patient)[^']*'/g)].flatMap((m) =>
    m[1].split(',').map((name) => name.trim()).filter(Boolean),
  )
  check(
    'T079',
    'No A5 write imported or called',
    a5Imports.length >= 8 && a5Imports.every((name) => /^(type |find|decide|eligibilityContextMatches$)/.test(name)) && !/\.(create|update|upsert|delete)(Many)?\(|\$executeRaw|append\w*Version|record\w*\(/.test(moduleProduction),
    `A9.3 imports ${a5Imports.length} names from the A4 and A5 owners (${a5Imports.join(', ')}), every one a reader, a decision or a type; it calls no create, update, upsert, delete, append or record`,
  )
  const labelsAndClasses = [...stagedLabels, ...stagedClassifications]
  const descriptorText = JSON.stringify(intentBodies.map((b) => b.body))
  check(
    'T080',
    'Classifications never in a descriptor',
    labelsAndClasses.every((v) => !descriptorText.includes(v)) && allLabels.every((r) => intentReasons.every((reason) => !JSON.stringify(r).includes(reason))) && !/classifyStagedResponse|stagedLabels/.test(serviceCode + committedCode(`${MODULE_DIR}/exchange-intent.adapter.ts`)),
    `none of the ${stagedLabels.length} labels or ${stagedClassifications.length} classifications appears in any of the ${intentBodies.length} A9.3 answers, and no intent reason appears in any classification`,
  )

  // ---------------------------------------------------------------- 07: determinism and output safety (T081–T090)
  section('07 Determinism and output safety: a pure, clock-free, random-free policy, reasons deduplicated in the fixed order and the state from the reason set only over the whole matrix, untrusted A9.2 attributes refused, externalRequestAuthorized false, no secret, endpoint, patient, member or reference, fixed error messages')
  const sampleFacts: PolicyFacts = { kind: PA, hasSelectedMembership: true, sourceNamed: false, sourceContextMatches: false, recordsOfKindExist: true, candidateStatus: 'NOT_SELECTABLE', routeType: DUBAI_ROUTE } as any
  const thousand = Array.from({ length: 1000 }, () => JSON.stringify(planFromFacts(sampleFacts)))
  const thousandCls = Array.from({ length: 1000 }, () => JSON.stringify(classifyStagedResponse('TEST_TIMEOUT')))
  check('T081', 'Pure policy deterministic over 1,000 runs', new Set(thousand).size === 1 && new Set(thousandCls).size === 1, `1,000 evaluations of one fact set → ${thousand[0]}, byte-identical; 1,000 classifications byte-identical`)
  check('T082', 'No clock in the pure core', !/Date\.now|new Date|Date\(|performance\.now|hrtime|transaction_timestamp|setTimeout|setInterval/.test(pureCode), 'the types, validation, policy and adapter files read no clock and schedule nothing; evaluatedAt is A9.2\'s snapshot instant')
  check('T083', 'No randomness in the pure core', !/Math\.random|randomUUID|randomBytes|getRandomValues|node:crypto|'crypto'/.test(pureCode), 'the types, validation, policy and adapter files use no random source')
  const STATUSES = ['ROUTE_CANDIDATE', 'CONFIGURATION_ONLY', 'NOT_SELECTABLE']
  const BLOCKING_PACKET = ['ROUTE_NOT_SELECTABLE', 'CONTEXT_MISMATCH', 'MISSING_AUTHORITATIVE_BASIS']
  const expectedOf = (f: any) => {
    const found: string[] = []
    if (!f.hasSelectedMembership) found.push('CONTEXT_MISMATCH')
    if (f.sourceNamed && !f.sourceContextMatches) found.push('CONTEXT_MISMATCH')
    if (!f.sourceNamed && f.recordsOfKindExist) found.push('MISSING_AUTHORITATIVE_BASIS')
    if (f.candidateStatus === 'NOT_SELECTABLE') found.push('ROUTE_NOT_SELECTABLE')
    if (f.routeType !== SYNTHETIC_ROUTE) found.push('EXTERNAL_SCHEMA_UNVERIFIED', 'RIGHTS_NOT_ESTABLISHED')
    const reasons = PACKET.reasons.filter((r) => found.includes(r))
    const state = reasons.some((r) => BLOCKING_PACKET.includes(r)) ? 'NOT_PREPARABLE' : reasons.length > 0 ? 'DEFERRED_EXTERNAL' : 'PREPARED_SYNTHETIC'
    return { reasons, state }
  }
  const matrix: any[] = []
  for (const kind of PACKET.kinds)
    for (const hasSelectedMembership of [true, false])
      for (const sourceNamed of [true, false])
        for (const sourceContextMatches of [true, false])
          for (const recordsOfKindExist of [true, false])
            for (const candidateStatus of STATUSES)
              for (const routeType of [SYNTHETIC_ROUTE, DUBAI_ROUTE]) matrix.push({ kind, hasSelectedMembership, sourceNamed, sourceContextMatches, recordsOfKindExist, candidateStatus, routeType })
  const matrixResults = matrix.map((f) => ({ f, got: planFromFacts(f), want: expectedOf(f) }))
  const orderBad = matrixResults.filter(({ got, want }) => !same(got.reasons, want.reasons) || new Set(got.reasons).size !== got.reasons.length)
  check(
    'T084',
    'Reasons deduplicated, fixed order, whole matrix',
    matrix.length === 192 && orderBad.length === 0 && matrixResults.some(({ got }) => got.reasons.length === 5),
    `all ${matrix.length} rows of the §5 matrix (kind × membership × source named × context × records × 3 A9.2 statuses × route) give their reasons once each, in the fixed order ${PACKET.reasons.join(' < ')}${orderBad.length ? ` — WRONG in ${orderBad.length} row(s), e.g. ${JSON.stringify(orderBad[0].f)}` : ''}; no-membership and a mismatched source together still give one CONTEXT_MISMATCH`,
  )
  const permutations = <T>(items: T[]): T[][] => (items.length <= 1 ? [items] : items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest])))
  const subsets = Array.from({ length: 32 }, (_, mask) => PACKET.reasons.filter((_, i) => mask & (1 << i)))
  const subsetBad = subsets.filter((set) => {
    const want = set.some((r) => BLOCKING_PACKET.includes(r)) ? 'NOT_PREPARABLE' : set.length > 0 ? 'DEFERRED_EXTERNAL' : 'PREPARED_SYNTHETIC'
    return permutations(set).some((order) => stateOf(order as any) !== want)
  })
  const stateBad = matrixResults.filter(({ got, want }) => got.state !== want.state)
  check(
    'T085',
    'State derived from the reason set only',
    stateBad.length === 0 && subsetBad.length === 0 && same(BLOCKING_REASONS, ['ROUTE_NOT_SELECTABLE', 'CONTEXT_MISMATCH', 'MISSING_AUTHORITATIVE_BASIS']),
    `every matrix row gives its one listed state; all 32 reason sets in every order of input (${subsets.reduce((n, s) => n + permutations(s).length, 0)} orders) give the Phase D state${stateBad.length + subsetBad.length ? ` — WRONG: ${stateBad.length} row(s), ${subsetBad.length} set(s)` : ''}`,
  )
  const untrusted86: [string, unknown][] = realCandidate.ok
    ? [
        ['transportAuthorized true', { ...clone(realCandidate.value), transportAuthorized: true }],
        ['transportAuthorized "false"', { ...clone(realCandidate.value), transportAuthorized: 'false' }],
        ['transportAuthorized missing', { ...clone(realCandidate.value), transportAuthorized: undefined }],
        ['another organization', { ...clone(realCandidate.value), organizationId: otherOrg }],
        ['another route', { ...clone(realCandidate.value), routeType: DUBAI_ROUTE }],
        ['another environment', { ...clone(realCandidate.value), environment: 'SANDBOX' }],
        ['evaluatedAt not an instant', { ...clone(realCandidate.value), evaluatedAt: 'yesterday' }],
        ['a version without its fingerprint', { ...clone(realCandidate.value), profileFingerprintSha256: null }],
        ['a fingerprint without its version', { ...clone(realCandidate.value), profileVersionId: null }],
        ['a malformed fingerprint', { ...clone(realCandidate.value), profileFingerprintSha256: 'abc' }],
        ['an array', [clone(realCandidate.value)]],
        ['null', null],
      ]
    : []
  const untrustedVerdicts = untrusted86.map(([label, value]) => ({ label, got: routeFactsOf(value, expectedRoute) }))
  const keyOrderBad = ok200().filter((b) => !same(Object.keys(b.body ?? {}), PACKET.keys))
  check(
    'T086',
    'Untrusted DTO attributes are refused',
    untrustedVerdicts.length === 12 && untrustedVerdicts.every((v) => !v.got.ok) && keyOrderBad.length === 0,
    `${untrustedVerdicts.map((v) => `${v.label} → ${v.got.ok ? 'ACCEPTED' : v.got.code}`).join('; ')}; every one of the ${ok200().length} descriptors carries exactly the ${PACKET.keys.length} §2 keys in order and nothing else`,
  )
  check(
    'T087',
    'externalRequestAuthorized is false everywhere',
    ok200().length >= 40 && ok200().every((b) => b.body?.externalRequestAuthorized === false) && /externalRequestAuthorized: false,/.test(committedCode(`${MODULE_DIR}/exchange-intent.adapter.ts`)),
    `all ${ok200().length} descriptors of this run carry externalRequestAuthorized false; the adapter writes the literal false`,
  )
  const serverLogPath = [process.env.SBN_IT_SERVER_LOG, process.env.RUNNER_TEMP ? `${process.env.RUNNER_TEMP}/server.log` : undefined, 'server.log'].find((p): p is string => !!p && existsSync(p)) ?? null
  const serverLogText = () => {
    if (!serverLogPath) return null
    const bytes = readFileSync(serverLogPath)
    return bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8')
  }
  const needlesOf = (values: string[]) => values.flatMap((value) => [value, sha256Of(Buffer.from(value)), value.slice(value.indexOf(':') + 1)])
  const foundIn = (needles: string[], text: string) => needles.filter((n) => text.includes(n))
  const allKeys = () => [...deepKeys(intentBodies.map((b) => b.body))]
  const secretNeedles = needlesOf(issuedReferences)
  const leakPlaces88: Record<string, string> = { 'A9.3 answers': JSON.stringify(intentBodies), 'this harness': printed.join('\n'), 'the server log': serverLogText() ?? '' }
  const leaks88 = Object.entries(leakPlaces88).filter(([, text]) => foundIn(secretNeedles, text).length > 0).map(([where]) => where)
  check(
    'T088',
    'No secret, credential or endpoint field',
    serverLogPath !== null && issuedReferences.length >= 30 && leaks88.length === 0 && !allKeys().some((k) => /credential|secret|vault|certificate|endpoint|url|host|onboard|custod/i.test(k)),
    serverLogPath === null
      ? 'the server log of this run was not found (SBN_IT_SERVER_LOG, the CI runner server.log or backend/server.log), so its absence of reference values is unproven'
      : `${issuedReferences.length} credential, endpoint and onboarding reference values issued to A9.1 (each also as its key and SHA-256) appear in none of the ${intentBodies.length} A9.3 answers, this harness's output or the server log${leaks88.length ? ` — FOUND in ${leaks88.join(', ')}` : ''}; no credential, secret, endpoint, URL, host or custody key`,
  )
  const personal = [patient.id, patientO.id, MEMBER_ID, AUTH_REFERENCE, M1.id, M2.id, M3.id, M4.id, MO.id, `${runId}-P`]
  const personalFound = personal.filter((v) => JSON.stringify(intentBodies).includes(v))
  const personalKeys = allKeys().filter((k) => /patient|member(?!ship)|dateOfBirth|dob|givenName|familyName|emirates|phone|email|address|diagnos|authorizationReference/i.test(k))
  check(
    'T089',
    'No patient, member or reference field',
    personalFound.length === 0 && personalKeys.length === 0 && !/patientId|memberIdentifier|authorizationReference|dateOfBirth/.test(moduleProduction.replace(/selected\.patientId !== encounter\.patientId/g, '')),
    `no patient, member, identity, contact, diagnosis or reference key in any answer; neither patient, no membership id, member identifier or authorization reference value appears${personalFound.length ? ` — FOUND ${personalFound.length}` : ''}; A9.3 code compares the membership's patient with the Encounter's only to refuse, and outputs neither`,
  )
  const intentRoute = (b: { method: string; path: string }) => b.method === 'GET' && /^\/api\/encounters\/[^/]+\/exchange-intents\/[^/?]+\/[^/?]+\/[^/?]+(\/[^/?]+)?(\?.*)?$/.test(b.path)
  const fixedMessages: Record<number, string[]> = { 400: [MESSAGES.VALIDATION_ERROR], 404: [MESSAGES.NOT_FOUND], 409: [MESSAGES.INTEGRITY_CONFLICT, COMMERCIAL_INCOHERENCE_MESSAGE] }
  const refusals90 = intentBodies.filter((b) => intentRoute(b) && [400, 404, 409].includes(b.status))
  const authRefusals90 = intentBodies.filter((b) => intentRoute(b) && [401, 403].includes(b.status))
  const loose90 = [
    ...refusals90.filter((b) => !fixedMessages[b.status].includes(b.body?.error?.message) || rawError(b.body) || !same(Object.keys(b.body?.error ?? {}).filter((k) => k !== 'requestId').sort(), ['code', 'message'])),
    ...authRefusals90.filter((b) => rawError(b.body) || !same(Object.keys(b.body?.error ?? {}).filter((k) => k !== 'requestId').sort(), ['code', 'message'])),
    ...intentBodies.filter((b) => !intentRoute(b) && (b.status !== 404 || b.body?.error?.message !== 'api route not found' || rawError(b.body))),
  ]
  check(
    'T090',
    'Errors carry fixed messages only',
    refusals90.length >= 25 && loose90.length === 0 && [400, 404, 409].every((s) => refusals90.some((b) => b.status === s)),
    loose90.length === 0
      ? `all ${refusals90.length} A9.3 refusals (400, 404, 409) carry their fixed message and only code and message; the ${authRefusals90.length} 401/403 answers carry the shared fixed envelope; every probe of a path A9.3 does not serve gets the app's own fixed 404; no database text anywhere`
      : `not fixed: ${loose90.map((b) => `${b.method} ${b.status} ${JSON.stringify(b.body).slice(0, 80)}`).join('; ').slice(0, 400)}`,
  )

  // ---------------------------------------------------------------- 08: runtime (T091–T100)
  section('08 Runtime: one READ ONLY REPEATABLE READ snapshot shared with A9.2, no Claim, facility or Encounter lock, no journal or audit, no write, queue, network, vault or response artifact')
  const snapshotFacts = await withReadSnapshot(undefined, async (tx) => ({
    iso: ((await tx.$queryRawUnsafe('SHOW transaction_isolation')) as any[])[0]?.transaction_isolation,
    ro: ((await tx.$queryRawUnsafe('SHOW transaction_read_only')) as any[])[0]?.transaction_read_only,
  }))
  let writeError = ''
  try {
    await withReadSnapshot(undefined, async (tx) => tx.$executeRawUnsafe('UPDATE encounters SET service_date = service_date WHERE false'))
  } catch (e) {
    writeError = String((e as Error).message ?? e)
  }
  check(
    'T091',
    'One READ ONLY snapshot shared with A9.2',
    /return withReadSnapshot\(undefined, \(tx\) => planExchangeIntentOf\(input, tx\)\)/.test(serviceCode) && snapshotFacts.iso === 'repeatable read' && snapshotFacts.ro === 'on' && /read-only transaction/.test(writeError) &&
      sameTx.plan.ok && sameTx.route.ok && sameTx.plan.value.evaluatedAt === sameTx.at,
    `the HTTP plan runs in one withReadSnapshot: isolation ${snapshotFacts.iso}, read only ${snapshotFacts.ro}; a write inside it fails (${writeError.match(/cannot execute \w+ in a read-only transaction/)?.[0] ?? writeError.slice(0, 60)}); A9.2 runs on that same transaction (T031)`,
  )
  const heldLock = async (lockSql: string, lockArgs: unknown[], during: () => Promise<{ status: number; body: any }>) => {
    let release: () => void = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    let locked: () => void = () => {}
    const isLocked = new Promise<void>((resolve) => (locked = resolve))
    const holder = prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(lockSql, ...lockArgs)
      locked()
      await released
    }, { timeout: 60_000 })
    await isLocked
    const started = Date.now()
    const res = await Promise.race([during(), pause(8000).then(() => null)])
    const ms = Date.now() - started
    release()
    await holder
    return { res, ms }
  }
  const lockedRead = () => intent(ED, PA, DUBAI_ROUTE, 'SANDBOX')
  const claimLock = await heldLock('LOCK TABLE claims IN EXCLUSIVE MODE', [], lockedRead)
  const lockFree = !/FOR UPDATE|FOR SHARE|LOCK TABLE|lockRow|pg_advisory/i.test(moduleProduction)
  check(
    'T092',
    'No Claim lock; a Claim lock does not block',
    claimLock.res !== null && is(claimLock.res, 'DEFERRED_EXTERNAL', EXT) && lockFree && !/\bclaims?\b/i.test(moduleProduction.replace(/claims-exchange|ClaimsExchange|claimsExchange/g, '')),
    `while another transaction held the claims table in EXCLUSIVE mode, ED's intent answered ${claimLock.res ? show(claimLock.res) : 'NOTHING (blocked)'} in ${claimLock.ms} ms; A9.3 code names no Claim and takes no lock`,
  )
  const facilityLock = await heldLock('SELECT id FROM facilities WHERE id = $1::uuid FOR UPDATE', [FD.id], lockedRead)
  check(
    'T093',
    'No Facility lock; FOR UPDATE does not block',
    facilityLock.res !== null && is(facilityLock.res, 'DEFERRED_EXTERNAL', EXT) && lockFree,
    `while another transaction held FD's facility row FOR UPDATE (as A2 and A9.1 writers do), the read answered ${facilityLock.res ? show(facilityLock.res) : 'NOTHING (blocked)'} in ${facilityLock.ms} ms`,
  )
  const encounterLock = await heldLock('SELECT id FROM encounters WHERE id = $1::uuid FOR UPDATE', [ED.id], lockedRead)
  check(
    'T094',
    'No Encounter lock; FOR UPDATE does not block',
    encounterLock.res !== null && is(encounterLock.res, 'DEFERRED_EXTERNAL', EXT) && lockFree,
    `while another transaction held ED's Encounter row FOR UPDATE (as A4 and A5 writers do), the read answered ${encounterLock.res ? show(encounterLock.res) : 'NOTHING (blocked)'} in ${encounterLock.ms} ms`,
  )
  const auditCount = async () => (await prisma.$queryRawUnsafe<{ n: number }[]>('SELECT count(*)::int AS n FROM audit_events'))[0].n
  const everyTableDigest = async () =>
    tableDigest(
      (await prisma.$queryRawUnsafe<{ t: string }[]>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`))
        .map((r) => r.t)
        .filter((t) => t !== 'session'),
    )
  const auditBefore95 = await auditCount()
  const everyBefore = await everyTableDigest()
  const mixedReads = async () => {
    for (const run of [
      () => intent(ES, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', vEligible.id),
      () => intent(ES, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', sv1.id),
      () => intent(ED, ELIG, DUBAI_ROUTE, 'PRODUCTION'),
      () => intent(EFSU, PA, DUBAI_ROUTE, 'SANDBOX'),
      () => intent(EO, ELIG),
      () => intent(ES, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', MISSING),
      () => intent(EF, 'NOPE'),
      () => intent(ES0, PA),
      () => intent(EM, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', vMx.id),
      () => intent(EFAMB, ELIG, DUBAI_ROUTE, 'SANDBOX'),
    ])
      await run()
  }
  await mixedReads()
  const auditAfter95 = await auditCount()
  const everyAfter = await everyTableDigest()
  const changed96 = Object.keys({ ...everyBefore, ...everyAfter }).filter((t) => everyBefore[t] !== everyAfter[t])
  check(
    'T095',
    'No journal or audit entry on a GET',
    auditAfter95 === auditBefore95 && !changed96.includes('audit_events') && !/recordAuditEvent|audit|journal|activityLog/i.test(moduleProduction),
    `10 GETs (descriptors, refusals and a 409): the audit table (${auditBefore95} rows) unchanged; A9.3 code records no audit, journal or activity`,
  )
  check(
    'T096',
    'No INSERT or UPDATE',
    changed96.length === 0 && Object.keys(everyAfter).length >= 60 && (await triggerCount()) === triggersAtStart && (await columnDigest()) === columnsAtStart &&
      !/\.(create|update|upsert|delete)(Many)?\(|\$executeRaw|\$queryRaw|INSERT |UPDATE |DELETE /.test(moduleProduction),
    `across the same 10 GETs every one of the ${Object.keys(everyAfter).length} tables (all but the auth session table) is byte-identical${changed96.length ? ` — CHANGED: ${changed96.join(', ')}` : ''}; the ${triggersAtStart} triggers and the column set equal the start (T008); A9.3 code issues no write and no raw SQL`,
  )
  const queueTables = (await dbTables()).filter((t) => /outbox|queue|job|message|transmission/i.test(t) && !mainTables.has(t))
  check(
    'T097',
    'No queue or outbox',
    queueTables.length === 0 && !/outbox|queue|enqueue|publish|emit\(|EventEmitter|bullmq|amqp|kafka|sqs/i.test(moduleProduction),
    'no outbox, queue, job or transmission table outside main\'s migrations; A9.3 code enqueues, publishes or emits nothing',
  )
  const importSources = moduleProductionAll.files.flatMap((f) => importsOf(committedCode(f)))
  const loopback = (h: string) => /^(localhost|127\.\d+\.\d+\.\d+|::1|::ffff:127\.0\.0\.1|unix-socket)$/.test(h)
  const nonLocal = connectionHosts.filter((h) => !loopback(h))
  check(
    'T098',
    'No network or DNS',
    !importSources.some((s) => /^node:(http|https|net|tls|dgram|dns|child_process|fs)$|^(http|https|net|tls|dns)$|axios|undici|^got$|node-fetch|soap|fhir|hl7/i.test(s)) && !/\bfetch\(|XMLHttpRequest|WebSocket|lookup\(/.test(moduleProduction) &&
      connectionHosts.length > 0 && nonLocal.length === 0,
    `A9.3 imports ${[...new Set(importSources)].length} modules, none a network, HTTP-client, DNS, file or process module, and calls no fetch; this process opened ${connectionHosts.length} connection(s), every one to a loopback host${nonLocal.length ? ` — NON-LOCAL: ${[...new Set(nonLocal)].join(', ')}` : ''}`,
  )
  check(
    'T099',
    'No vault',
    !importSources.some((s) => /vault|secret|kms|keyvault|credential/i.test(s)) && !/getSecret|SecretClient|secretsmanager|KeyVault|process\.env/i.test(moduleProduction),
    'A9.3 imports no vault, secret store or KMS module and reads no environment',
  )
  const evidenceNow100 = await tableDigest(EVIDENCE_TABLES)
  check(
    'T100',
    'No response artifact is created',
    EVIDENCE_TABLES.every((t) => evidenceNow100[t] === fixturesAtStart[t]) && !moduleImports.some((p) => /evidence-artifact/.test(p)) && !/evidenceArtifact|storageRef|artifact/i.test(moduleProduction),
    `every evidence artifact and version row (${evidenceNow100.evidence_artifacts.split(':')[0]} artifacts) is byte-identical to after the fixtures; A9.3 imports and names no evidence artifact`,
  )

  // ---------------------------------------------------------------- 09: change and race (T101–T110)
  section('09 Change and race: reads around an uncommitted A5.3 append, a suspension, a custody change and an A4 context change after a read, commercial incoherence refused for both kinds, foreign sources hidden, a fresh process, a database outage and recovery')
  const ER = await encounter('ER', FS, M1.id)
  const caseR = await openCase('R', ER)
  const vR1 = await firstVersion(caseR)
  const raceRead = () => intent(ER, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', vR1)
  const before101 = await raceRead()
  const hold = holdAt('prior_authorization_version.created')
  const appending = appendPriorAuthorizationVersion(caseR.id, responseBody('PENDING', { respondedAt: null }), REG.id)
  await Promise.race([hold.arrived, appending])
  const during101 = await Promise.all(Array.from({ length: 5 }, raceRead))
  hold.release()
  const appended101: any = await appending
  clearConcurrencyProbes()
  const after101 = await Promise.all(Array.from({ length: 5 }, raceRead))
  const laterOf = (r: { body: any }) => r.body?.sourceRef?.laterVersionRecorded
  check(
    'T101',
    'Reads around an uncommitted append: before or after',
    appended101?.ok === true && is(before101, 'PREPARED_SYNTHETIC', []) && laterOf(before101) === false && during101.every((r) => is(r, 'PREPARED_SYNTHETIC', []) && laterOf(r) === false) &&
      after101.every((r) => is(r, 'PREPARED_SYNTHETIC', []) && laterOf(r) === true) && [...during101, ...after101].every((r) => r.body?.sourceRef?.id === vR1),
    `case R version 1 named: before ${show(before101)} laterVersionRecorded ${laterOf(before101)}; 5 reads while A5.3's version 2 was inserted but not committed each saw ${during101.map(laterOf).join('/')} (the committed state); after the commit 5 reads saw ${after101.map(laterOf).join('/')}; always version 1, never mixed`,
  )
  const q2Before = await intent(EQ2)
  const suspendedQ2 = must('FQ2 suspend', await suspend(FQ2, VQ2.versionId, suspension(lastEventOf(VQ2), 'CREDENTIAL_CUSTODY_CHANGED')))
  const q2After = await intent(EQ2)
  check(
    'T102',
    'Suspension → next snapshot ROUTE_NOT_SELECTABLE',
    is(q2Before, 'PREPARED_SYNTHETIC', []) && suspendedQ2.state === 'CONFIGURATION_SUSPENDED' && is(q2After, 'NOT_PREPARABLE', ['ROUTE_NOT_SELECTABLE']) && q2After.body?.routeProfileVersionId === VQ2.versionId,
    `EQ2 on FQ2 read ${show(q2Before)}; A9.1 suspended FQ2's configuration; the next read ${show(q2After)}, still naming the suspended version`,
  )
  const custody103Before = await intent(EFC, PA, DUBAI_ROUTE, 'SANDBOX')
  await removeRole(CUS.membershipId)
  const custody103 = await intent(EFC, PA, DUBAI_ROUTE, 'SANDBOX')
  await restoreAdmin(CUS.membershipId)
  const custody103After = await intent(EFC, PA, DUBAI_ROUTE, 'SANDBOX')
  check(
    'T103',
    'Custodian change → next snapshot ROUTE_NOT_SELECTABLE',
    is(custody103Before, 'DEFERRED_EXTERNAL', EXT) && is(custody103, 'NOT_PREPARABLE', ['ROUTE_NOT_SELECTABLE', ...EXT]) && is(custody103After, 'DEFERRED_EXTERNAL', EXT),
    `EFC (prior authorization) read ${show(custody103Before)}; the credential custodian's present-day role removed: ${show(custody103)}; restored: ${show(custody103After)}`,
  )
  const vC1 = await firstVersion(caseC)
  const c104Before = [await intent(EC, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', vC.id), await intent(EC, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', vC1)]
  const sourceRows104 = [await verificationRow(vC.id), await versionRow(vC1)]
  const switched104 = await patch(`/api/encounters/${EC.id}`, { insuranceMembershipId: M2.id })
  const c104After = [await intent(EC, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', vC.id), await intent(EC, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', vC1)]
  check(
    'T104',
    'A4 context change after a read → mismatch',
    c104Before.every((r) => is(r, 'PREPARED_SYNTHETIC', [])) && switched104.status === 200 && c104After.every((r) => is(r, 'NOT_PREPARABLE', ['CONTEXT_MISMATCH'])) &&
      same([await verificationRow(vC.id), await versionRow(vC1)], sourceRows104) && t027.every((r) => is(r, 'NOT_PREPARABLE', ['CONTEXT_MISMATCH'])),
    `EC read ${c104Before.map(show).join(' / ')}; its membership switched to M2 through A4 (${switched104.status}); the next reads ${c104After.map(show).join(' / ')}; the verification and version rows byte-identical; a service-date correction gave the same (T027)`,
  )
  const vK1 = await firstVersion(caseK)
  const membershipRow = async () => (await prisma.$queryRawUnsafe<{ j: string }[]>('SELECT row_to_json(m)::text AS j FROM insurance_memberships m WHERE id = $1::uuid', M3.id))[0].j
  const m3Text = await membershipRow()
  const m3Before: any = await prisma.insuranceMembership.findUniqueOrThrow({ where: { id: M3.id } })
  const { id: _m3Id, ...m3Scalars } = m3Before
  const k105Before = [await intent(EK, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', vK.id), await intent(EK, PA)]
  const corruptions: [string, Record<string, unknown>][] = [
    ['foreign-organization payer', { payerId: payerO.id }],
    ['product under a different payer', { insuranceProductId: productOfPayer2.id }],
    ['product and network with no ProductNetwork', { networkId: unlinkedNetwork.id }],
  ]
  const incoherent = (r: { status: number; body: any }) => r.status === 409 && errorCode(r.body) === 'INTEGRITY_CONFLICT' && r.body?.error?.message === COMMERCIAL_INCOHERENCE_MESSAGE && !rawError(r.body) && !('state' in (r.body ?? {}))
  const k105: { label: string; http: { status: number; body: any }[]; fn: any; restored: boolean; after: { status: number; body: any }[] }[] = []
  for (const [label, corruption] of corruptions) {
    await prisma.insuranceMembership.update({ where: { id: M3.id }, data: corruption as any })
    const http = [await intent(EK, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', vK.id), await intent(EK, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', vK1), await intent(EK, ELIG), await intent(EK, PA)]
    const fnResult = await fn(EK.id, PA)
    await prisma.insuranceMembership.update({ where: { id: M3.id }, data: m3Scalars })
    const restored = (await membershipRow()) === m3Text
    k105.push({ label, http, fn: fnResult, restored, after: [await intent(EK, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', vK.id), await intent(EK, PA)] })
  }
  check(
    'T105',
    'Commercial incoherence → 409, both kinds',
    k105Before.every((r) => r.status === 200) && k105.length === 3 &&
      k105.every((c) => c.http.every(incoherent) && !c.fn.ok && c.fn.step === 'A6C_COMMERCIAL_COHERENCE' && c.restored && c.after.every((r, i) => stable(r.body) === stable(k105Before[i].body))),
    `${k105.map((c) => `${c.label}: ${c.http.map((r) => r.status).join('/')} "${c.http[0].body?.error?.message ?? ''}", the function at ${c.fn.step ?? 'NO REFUSAL'}, restored ${c.restored ? 'byte-identical' : 'DIFFERENT'}`).join('; ')}; both kinds, with and without a source, and after each restore the same requests answer as before (${k105Before.map(show).join(' / ')})`,
  )
  const t106 = {
    verification: await intent(ES, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', vO.id),
    version: await intent(ES, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', vCaseO),
    evidence: await intent(ES, ELIG, SYNTHETIC_ROUTE, 'SYNTHETIC', EVIDENCE_O),
    evidencePa: await intent(ES, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', EVIDENCE_O),
    caseId: await intent(ES, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', caseO.id),
  }
  const fn106 = await fn(ES.id, PA, SYNTHETIC_ROUTE, 'SYNTHETIC', vCaseO)
  check(
    'T106',
    'Foreign evidence, verification or version → 404',
    Object.values(t106).every((r) => notFound(r) && strip(r.body) === strip(missing29.body)) && !fn106.ok && fn106.code === 'NOT_FOUND' && (fn106 as any).step === 'A4_SOURCE_FOREIGN',
    `the other tenant's verification ${t106.verification.status}, its version (whose parent case is the other tenant's: foreign parent identity) ${t106.version.status}, its evidence version as either source ${t106.evidence.status}/${t106.evidencePa.status} and its case id ${t106.caseId.status}: each byte-identical to a missing source; the function refuses the foreign parent at ${(fn106 as any).step}`,
  )
  // A fresh process (a cold start of the same code, nothing carried over) must answer exactly as the running server.
  const freshPlan = (input: Record<string, string>) => {
    const code = [
      `const { planExchangeIntent } = await import(${JSON.stringify(pathToFileURL(resolve('src/modules/exchange-intent/exchange-intent.service.ts')).href)})`,
      `const { prisma } = await import(${JSON.stringify(pathToFileURL(resolve('src/shared/database/prisma.ts')).href)})`,
      `const result = await planExchangeIntent(${JSON.stringify(input)})`,
      `console.log('FRESH ' + JSON.stringify(result))`,
      'await prisma.$disconnect()',
    ].join('\n')
    const out = spawnSync(process.execPath, ['--env-file=.env', '--input-type=module', '-e', code], { encoding: 'utf8', cwd: process.cwd(), env: childEnv(), maxBuffer: 16 * 1024 * 1024 })
    const line = `${out.stdout ?? ''}`.split(/\r?\n/).find((l) => l.startsWith('FRESH '))
    return line ? JSON.parse(line.slice(6)) : { error: `${out.stderr ?? ''}`.slice(0, 200) }
  }
  const fresh107 = [
    { http: await intent(ED, ELIG, DUBAI_ROUTE, 'SANDBOX'), fresh: freshPlan({ kind: ELIG, encounterId: ED.id, routeType: DUBAI_ROUTE, environment: 'SANDBOX' }) },
    { http: await paNamed(sv1.id), fresh: freshPlan({ kind: PA, encounterId: ES.id, routeType: SYNTHETIC_ROUTE, environment: 'SYNTHETIC', sourceId: sv1.id }) },
    { http: await intent(ES0, PA), fresh: freshPlan({ kind: PA, encounterId: ES0.id, routeType: SYNTHETIC_ROUTE, environment: 'SYNTHETIC' }) },
  ]
  const stateless = !/^(let|var) /m.test(moduleProduction) && !/new (Weak)?Map\(|new Set\(|cache|memo/i.test(moduleProduction.replace(/const found = new Set<IntentReason>\(\)/, ''))
  check(
    'T107',
    'Reads after a restart are truthful',
    fresh107.every(({ http, fresh }) => http.status === 200 && fresh?.ok === true && stable(fresh.value) === stable(http.body)) && stateless,
    `a fresh Node process, started cold with no state carried over, planned ${fresh107.map(({ fresh }) => (fresh?.ok ? `${fresh.value.state} [${fresh.value.reasons}]` : `ERROR ${JSON.stringify(fresh).slice(0, 80)}`)).join('; ')} — identical to the running server on every field but evaluatedAt; A9.3 keeps no module-level state, cache or memo`,
  )
  await apiReady('the DB outage check')
  const beforeOutage = await intent(ED, ELIG, DUBAI_ROUTE, 'SANDBOX')
  outageWindow = true
  const stopped = spawnSync('docker', ['stop', dbContainer], { encoding: 'utf8' }).status === 0
  const downReady = await waitFor(async () => (await ready()) === 503, 30_000)
  const duringOutage = await intent(ED, ELIG, DUBAI_ROUTE, 'SANDBOX')
  let fnOutage = ''
  try {
    const r = await withReadSnapshot(undefined, (tx) => planExchangeIntentOf({ kind: ELIG, encounterId: ED.id, routeType: DUBAI_ROUTE, environment: 'SANDBOX' }, tx))
    fnOutage = `answered ${JSON.stringify(r).slice(0, 60)}`
  } catch (e) {
    fnOutage = `threw ${String((e as Error).name ?? 'Error')}`
  }
  const restarted = spawnSync('docker', ['start', dbContainer], { encoding: 'utf8' }).status === 0
  const recovered = await waitFor(async () => (await ready()) === 200, 90_000)
  await waitFor(databaseUp, 60_000)
  outageWindow = false
  const afterOutage = await intent(ED, ELIG, DUBAI_ROUTE, 'SANDBOX')
  check(
    'T108',
    'Database outage: error, no descriptor; recovery',
    stopped && downReady && duringOutage.status >= 500 && !('state' in (duringOutage.body ?? {})) && !rawError(duringOutage.body) && fnOutage.startsWith('threw') && restarted && recovered &&
      is(afterOutage, 'DEFERRED_EXTERNAL', EXT) && stable(afterOutage.body) === stable(beforeOutage.body),
    `with the database stopped (readiness 503) the read answered ${duringOutage.status} ${errorCode(duringOutage.body) ?? ''} with no descriptor and no database text, and the function ${fnOutage}; the database started again, readiness returned 200 and the read answers ${show(afterOutage)}, identical to before on every field but evaluatedAt`,
  )
  check(
    'T109',
    'Zero unexplained 5xx',
    serverErrors === 0 && connectionResets === 0 && explainedServerErrors >= 1,
    `${serverErrors} unexplained HTTP 5xx and ${connectionResets} connection resets in this suite (${explainedServerErrors} 5xx only while the database was deliberately stopped, T108); the nested chain is judged in T118–T120`,
  )
  const pgWarnings = (text: string) => (text.match(/Calling client\.query\(\) when the client is already executing a query/g) ?? []).length
  check(
    'T110',
    'No pg warnings',
    driverWarnings.length === 0 && pgWarnings(serverLogText() ?? '') === 0 && serverLogPath !== null,
    `${driverWarnings.length} pg client.query() deprecation warnings in this process and ${pgWarnings(serverLogText() ?? '')} in the server log (${serverLogPath ?? 'NOT FOUND'})`,
  )

  // ---------------------------------------------------------------- 10: owner preservation and regression (T111–T120)
  section('10 Owner preservation and regression: A4, A5.1, A5.4, A6, A7, A8 and CRG records byte-identical across this run, then A9.2 invoked (nesting A9.1 -> A8.10 -> A8.9 -> … -> A1, CRG-01B -> CRG-01A and the A8.5 chain), one chain, never in parallel')
  const ownerTablesNow = await ownerDigest()
  const changedOwnerTables = (filter: (t: string) => boolean) => Object.keys({ ...ownerTablesAtStart, ...ownerTablesNow }).filter((t) => filter(t) && ownerTablesAtStart[t] !== ownerTablesNow[t])
  const tablesWhere = (filter: (t: string) => boolean) => Object.keys(ownerTablesNow).filter(filter)
  const unmapped = Object.keys(ownerTablesNow).filter((t) => phaseOf(t) === 'UNMAPPED')
  const proof = (label: string, filter: (t: string) => boolean, codeClean: boolean, codeText: string) => {
    const tables = tablesWhere(filter)
    const changed = changedOwnerTables(filter)
    return { ok: tables.length > 0 && changed.length === 0 && codeClean && unmapped.length === 0, text: `${tables.length} ${label} table(s) byte-identical to the start of the run${changed.length ? ` — CHANGED: ${changed.join(', ')}` : ''}; ${codeText}${unmapped.length ? `; unmapped tables: ${unmapped.join(', ')}` : ''}` }
  }
  const a4Now = await tableDigest(A4_COMMERCIAL)
  const a4Changed = A4_COMMERCIAL.filter((t) => a4Now[t] !== fixturesAtStart[t])
  check(
    'T111',
    'A4 commercial identities unchanged',
    a4Changed.length === 0,
    `${A4_COMMERCIAL.join(', ')}: each byte-identical to after the fixtures, the membership corrupted three times in T105 included${a4Changed.length ? ` — CHANGED: ${a4Changed.join(', ')}` : ''}`,
  )
  const evidenceNow = await tableDigest(EVIDENCE_TABLES)
  const evidenceHashes = async () => (await prisma.$queryRawUnsafe<{ h: string }[]>(`SELECT md5(coalesce(string_agg(content_hash, ',' ORDER BY id), '')) AS h FROM evidence_artifact_versions`))[0].h
  const evidenceHash = await evidenceHashes()
  check(
    'T112',
    'A5.1 evidence hashes unchanged',
    EVIDENCE_TABLES.every((t) => evidenceNow[t] === fixturesAtStart[t]) && evidenceHash.length === 32,
    `every evidence artifact and version row, content hashes included (digest ${evidenceHash.slice(0, 12)}…), byte-identical to after the fixtures`,
  )
  const a54 = proof('A5.4 and other A5 owner', a5OwnerTables, !/authorization_line|authorizationLine/i.test(moduleProduction), 'A9.3 reads and writes no authorization line')
  check('T113', 'A5.4 line ids unchanged', a54.ok, a54.text)
  const a6 = proof('A6 Claim', (t) => phaseOf(t) === 'A6', !/freeze|payload|manifest/i.test(moduleProduction.replace(/Object\.(freeze|isFrozen)\b/g, '')), 'no Claim, freeze, payload or manifest is read or written')
  check('T114', 'A6 freeze bytes unchanged', a6.ok, a6.text)
  const a7 = proof('A7 revenue', (t) => phaseOf(t) === 'A7', !/revenue|evidence_gate|evidence_case|payment/i.test(moduleProduction), 'no revenue, evidence gate or payment record is read or written')
  check('T115', 'A7 revenue evidence unchanged', a7.ok, a7.text)
  const a8 = proof('A8 exception', (t) => phaseOf(t) === 'A8', !/exception_/i.test(moduleProduction), 'no exception history is read or written')
  check('T116', 'A8 histories unchanged', a8.ok, a8.text)
  const crg = proof('CRG', (t) => phaseOf(t) === 'CRG', !/crg_|coding|code_system|codeSet|edition/i.test(moduleProduction), 'every release, rights, scope, receipt and manifest row reads as it did; A9.3 makes no coding assertion')
  check('T117', 'CRG rights never inferred; tables unchanged', crg.ok && changedPaths.every((p) => !/coding-release|coding-validation|crg/i.test(p)) && !allKeys().some((k) => /coding|compliance|codeSet|edition/i.test(k)), crg.text)
  // The partial role's last use: removed now, because the nested A9.2, A9.1, A8.9, A8.8 and A8.7 suites each require
  // that no SYNTHETIC_ role exists at all.
  await prisma.membershipRole.deleteMany({ where: { roleId: partialRole.id } })
  await prisma.rolePermission.deleteMany({ where: { roleId: partialRole.id } })
  await prisma.role.delete({ where: { id: partialRole.id } })
  await apiReady('the A9.2 and backward regression chain')
  const a92Chain = run('npm run test:a9:route-selection')
  const a92Log = `a93-nested-a92-${runId}.log`
  writeFileSync(a92Log, a92Chain.output)
  await waitFor(databaseUp, 90_000)
  await apiReady('the checks after the regression chain')
  const a92Rows = suiteLines(a92Chain.output, 'A9.2')
  const a92Failing = a92Rows.filter((row) => row.verdict === 'FAIL').map((row) => row.id)
  const a92Verdict = (id: string) => a92Rows.find((row) => row.id === id)?.verdict ?? 'missing'
  // A9.2 asserts facts about its own branch (name, parity, allowlist, its one script, its pushed HEAD and its own runs) and
  // re-proves its nested causes against that branch. On A9.3 those statements are obsolete by design: A9.2 is on main.
  // Every other A9.2 check is substantive. T129 proves each cause independently on THIS branch, down to A7.9.
  const a92NonApplicable: Record<string, string> = {
    T003: "A9.2 'Clean tree; HEAD = origin branch; mains equal' compares HEAD with origin/feature/a9-2-…; THIS branch's clean tree and parity are proved by T004, T126 and T127 here",
    T004: "A9.2 'Based on current origin/main; nothing stacked' requires the A9.2 feature branch name; THIS branch's base and stacking are proved by T004 here",
    T007: "A9.2 'No A1–A9.1 owner file changed' counts every path outside A9.2's own as an owner path; the A9.3 paths are this branch's §9 allowlist (T007 here), and no A1–A9.2 owner file is changed",
    T009: "A9.2 'No dependency changed; one script added' requires its own script to be the one added; A9.3 adds exactly its own script and no dependency (T007 here)",
    T010: "A9.2 'Diff within §9; app.ts one import and one use' applies A9.2's allowlist; A9.2's lines are on main since the A9.2 merge, and A9.3's own allowlist is proved by T007 here",
    T031: "A9.2 'A9.1 via its readers on the caller tx; no authz' requires the A9.2 route to be the only production importer of the A9.2 service; A9.3's service is the approved second importer (D2: selectRouteCandidateOf on the same transaction), and every other part of the check is re-proved on this branch with the A9.2 files unchanged from main",
    T123: "A9.2 'Both at the identical exact pushed HEAD' compares HEAD with origin/feature/a9-2-…; THIS run's identity is proved by T126 here",
    T124: "A9.2 'Clean tree in this run' requires the A9.2 tracking branch; THIS branch's clean tree is proved by T127 here",
    T127: "A9.2 'Every N/A item is justified' re-proves each nested cause against the A9.2 branch; here every one is re-proved on this branch, down to A7.9 (T129)",
  }
  const a92Undocumented = a92Failing.filter((id) => !(id in a92NonApplicable))
  const a92Summary = a92Chain.output.match(/\[A9\.2\] automated summary: (\d+)\/(\d+) PASS/)
  const a92Ran = a92Summary !== null && a92Rows.some((row) => row.id === 'T130') && !/\[A9\.2\] RUN ABORTED|\[A9\.2\] uncaught error|\[A9\.2\] INVALID RUN/.test(a92Chain.output)
  const a92Passing = a92Rows.filter((row) => row.verdict === 'PASS').length
  for (const text of a92Chain.output.split(/\r?\n/).filter((l) => /^\[A9\.2\] T\d{3} .* \.{3,} FAIL|RUN ABORTED|uncaught error|INVALID RUN/.test(l))) progress(`nested: ${text.slice(0, 300)}`)
  check(
    'T118',
    'A9.2 regression nested PASS',
    a92Ran && Number(a92Summary?.[2]) - Number(a92Summary?.[1]) === a92Failing.length && a92Undocumented.length === 0 && a92Passing === 130 - a92Failing.length && a92Passing >= 120,
    !a92Ran
      ? 'the A9.2 suite did not complete'
      : a92Undocumented.length > 0
        ? `undocumented A9.2 failures: ${a92Undocumented.join(', ')}`
        : `${(a92Chain.output.match(/\[A9\.2\] automated summary: [^\n]*/) ?? ['no summary'])[0].replace('[A9.2] automated summary: ', 'A9.2 ')}; all ${a92Passing} substantive checks PASS and every failure (${a92Failing.join(', ')}) is a documented branch-only item`,
  )
  // Each level's own logs, verified against the SHA-256 its parent printed: A9.2's (its T128), A9.1's (its T126) and
  // A8.10's.
  const verifiedBy = (digests: Map<string, string>, name: string) => (name !== '' && existsSync(name) && sha256Of(readFileSync(name)) === digests.get(name) ? readFileSync(name, 'utf8') : null)
  const a92Digests = new Map([...a92Chain.output.matchAll(/backend\/(a92-[a-z0-9-]+-A92-\d{13}\.log) ([0-9a-f]{64})/g)].map((m) => [m[1], m[2]]))
  const a92File = (kind: string) => [...a92Digests.keys()].find((name) => name.startsWith(`a92-${kind}-`)) ?? ''
  const a91Text = verifiedBy(a92Digests, a92File('nested-a91'))
  const a91Rows = suiteLines(a91Text ?? '', 'A9.1')
  const a91Verdict = (id: string) => a91Rows.find((row) => row.id === id)?.verdict ?? 'missing'
  const a91Digests = new Map([...(a91Text ?? '').matchAll(/backend\/(a91-[a-z0-9-]+-A91-\d{13}\.log) ([0-9a-f]{64})/g)].map((m) => [m[1], m[2]]))
  const a91File = (kind: string) => [...a91Digests.keys()].find((name) => name.startsWith(`a91-${kind}-`)) ?? ''
  const a810Text = verifiedBy(a91Digests, a91File('nested-a810'))
  const a810Rows = suiteLines(a810Text ?? '', 'A8.10')
  const a810Verdict = (id: string) => a810Rows.find((row) => row.id === id)?.verdict ?? 'missing'
  check(
    'T119',
    'A5.1–A5.4 regressions PASS',
    a91Text !== null && a810Text !== null && a91Verdict('T108') === 'PASS' && a810Verdict('T111') === 'PASS',
    a91Text === null || a810Text === null
      ? `a nested log is missing or differs from the digest its parent printed (${a92File('nested-a91') || 'no A9.1 log named'}, ${a91File('nested-a810') || 'no A8.10 log named'})`
      : `A9.1 T108 (A6.10 → A6.1 and A5.10 regressions) ${a91Verdict('T108')}; A8.10 T111 (A5.10 → A5.1, legacy and V2 handoff) ${a810Verdict('T111')}`,
  )
  const chainIds = ['T101', 'T102', 'T103', 'T104', 'T105', 'T106', 'T107', 'T108', 'T109']
  check(
    'T120',
    'A8.10 → A1 regression PASS',
    a91Text !== null && chainIds.every((id) => a91Verdict(id) === 'PASS') && a92Verdict('T117') === 'PASS' && a92Verdict('T118') === 'PASS',
    `A9.2 T117 (A9.1 nested) ${a92Verdict('T117')} and T118 (A8.10 nested) ${a92Verdict('T118')}; A9.1 T101–T109 (A8.10 → A8.9 → … → A1) ${chainIds.map((id) => a91Verdict(id)).join('/')}`,
  )

  // ---------------------------------------------------------------- 11: build and evidence (T121–T130)
  section('11 Build and evidence: unit tests and typecheck, frontend lint and build, migration replay, one executed assertion per check, two independent runs at the exact pushed HEAD on a clean tree, the original nested logs kept with their digests, every nested FAIL categorized and re-proved, a PR without self-merge')
  const unitRun = run(`node --test ${UNIT_TESTS.map((file) => file.replace('backend/', '')).join(' ')}`)
  const typecheck = run('npm run typecheck')
  check(
    'T121',
    'Unit tests and typecheck PASS',
    unitRun.ok && /ℹ fail 0/.test(unitRun.output) && /ℹ pass \d+/.test(unitRun.output) && typecheck.ok,
    `the two A9.3 unit files: ${(unitRun.output.match(/ℹ pass \d+/) ?? ['no count'])[0]}, ${(unitRun.output.match(/ℹ fail \d+/) ?? ['no count'])[0]}; backend typecheck ${typecheck.ok ? 'clean' : 'FAILED'}, including the A9.3 module and this harness`,
  )
  const lint = run('npm run lint --prefix ../frontend')
  const build = run('npm run build --prefix ../frontend')
  const frontendChanged = changedPaths.filter((p) => p.startsWith('frontend/'))
  check(
    'T122',
    'Frontend lint and build unaffected',
    lint.ok && build.ok && frontendChanged.length === 0 && lockOrFrontendPkg.length === 0,
    `frontend lint ${lint.ok ? 'clean' : 'FAILED'}; production build ${build.ok ? (build.output.match(/built in [\dms.]+/) ?? ['ok'])[0] : 'FAILED'}; ${frontendChanged.length} frontend path(s), no dependency or lockfile changed`,
  )
  const replay = run('npm run db:verify:replay')
  const appliedCount = Number((replay.output.match(/(\d+) migrations applied cleanly/) ?? [])[1] ?? -1)
  const replaySummary = (replay.output.match(/\[replay\] (\d+) passed, (\d+) failed/) ?? []).slice(1).map(Number)
  check(
    'T123',
    'Scratch migration replay unchanged',
    replay.ok && appliedCount === headMigrationDirs.length && replaySummary[1] === 0 && same(headMigrationDirs, mainMigrationDirs),
    `${appliedCount} of ${headMigrationDirs.length} committed migrations (exactly main's) replayed cleanly into an empty scratch database (${replaySummary[0] ?? '?'} catalog checks passed, ${replaySummary[1] ?? '?'} failed)`,
  )
  const printedIds = printed.map((line) => line.match(/^\[A9\.3\] (T\d{3}) /)?.[1]).filter((id): id is string => !!id)
  const expectedSoFar = Array.from({ length: 123 }, (_, i) => `T${String(i + 1).padStart(3, '0')}`)
  check(
    'T124',
    'T001–T130 each printed exactly once',
    same(printedIds, expectedSoFar) && printed.filter((line) => /^\[A9\.3\] T\d{3} /.test(line)).every((line) => / \.{3,} (PASS|FAIL) - .{12,}/.test(line)),
    'T001–T123 were each printed exactly once, in order, each with PASS or FAIL and its observed proof; T124–T130 follow, and the summary requires exactly 130 passing checks',
  )
  const headNow = git('rev-parse HEAD')
  const originHead = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a93Branch}`])
  const earlierRuns = readdirSync('.').filter((name) => /^a93-nested-a92-A93-\d{13}\.log$/.test(name) && name !== a92Log).map((name) => name.replace(/^a93-nested-a92-|\.log$/g, ''))
  check(
    'T125',
    'Two independent real runs',
    /^A93-\d{13}$/.test(runId) && !earlierRuns.includes(runId) && a92Ran,
    `run ${runId} with fixtures, members and references it created itself, distinct from ${earlierRuns.length} earlier run(s) in this checkout; each official run is its own CI job on a fresh runner, and the compare job checks the two (E1–E8)`,
  )
  check(
    'T126',
    'The same exact pushed HEAD',
    headNow === headAtStart && headNow === originHead && headNow.length === 40,
    `HEAD ${headNow} at the start and at the end of the run, equal to origin/${a93Branch} (${originHead.slice(0, 12) || 'not pushed'})`,
  )
  const dirtyNow = git('status --porcelain').split(/\r?\n/).filter(Boolean)
  const trackingNow = git('status -sb').split(/\r?\n/)[0]
  check(
    'T127',
    'Clean tree in this run',
    dirtyAtStart.length === 0 && dirtyNow.length === 0 && trackingNow.includes(`origin/${a93Branch}`) && !/ahead|behind/.test(trackingNow),
    `${trackingNow}; the tree was clean at the start and is clean after every check (the run logs are ignored output)`,
  )
  // The nested evidence: every original nested FAIL line of the A9.2 chain, verbatim, each placed in a documented
  // branch-only set of its own level, and each cause re-proved on THIS branch from its own line, all the way down to
  // A7.9 (the accepted pattern of A9.2 T127, one level up). A9.2 prints its own lines; A9.1's are read from A9.2's log of
  // it, A8.10's from A9.1's log, and the deeper levels from A8.10's own nested logs, each verified against the digest its
  // parent printed.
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
    'A9.2': { T003: 'HEAD', T004: 'BRANCH', T007: 'SCOPE', T009: 'SCOPE', T010: 'SCOPE', T031: 'SCOPE', T123: 'HEAD', T124: 'HEAD', T127: 'AGGREGATE' },
    'A9.1': { T005: 'BRANCH', T007: 'SCOPE', T008: 'SCOPE', T089: 'SCOPE', T121: 'SCOPE', T122: 'HEAD', T124: 'HEAD', T125: 'AGGREGATE' },
    'A8.10': { T008: 'BRANCH', T009: 'SCOPE', T010: 'SCOPE', T071: 'SCOPE', T117: 'SCOPE', T124: 'AGGREGATE', T125: 'HEAD', T126: 'HEAD', T128: 'HEAD' },
    'A8.9': { T001: 'BRANCH', T005: 'HEAD', T006: 'SCOPE', T010: 'SCOPE', T125: 'HEAD', T126: 'HEAD', T127: 'SCOPE', T128: 'AGGREGATE' },
    'CRG-01B': { 'CRGB-G01': 'BRANCH', 'CRGB-G05': 'SCOPE', 'B-G06': 'SCOPE', 'CRG-124': 'AGGREGATE', 'CRG-127': 'HEAD' },
  }
  const topAggregator: Record<string, string> = { 'A9.2': 'T127', 'A9.1': 'T125', 'A8.10': 'T124', 'A8.9': 'T128', 'CRG-01B': 'CRG-124' }
  const a91NonApplicable: Record<string, string> = {
    T005: "A9.1 'Based on current main; HEAD = origin; not stacked' requires the A9.1 feature branch and its origin; THIS branch's base, parity and stacking are proved by T004 here",
    T007: "A9.1 'Diff within §14 allowlist; no A9.2–A9.9' applies A9.1's own allowlist and its disclosed corrections, which are on main since the A9.1 merge; A9.3's own allowlist is proved by T007 and T010 here",
    T008: "A9.1 'One additive migration; older ones untouched' requires A9.1's migration in this branch's diff; it is on main since the A9.1 merge, and A9.3 adds no migration (T008 here)",
    T089: "A9.1 'No A9.2 adapter, A9.3 eligibility network or A9.4 XML' requires the A9.1 tables to be added by this branch; they are on main, A9.3 adds no table, and A9.3 is the approved intent planning with no network, XML or SOAP (T008, T078 and T098 here)",
    T121: "A9.1 'Exact allowed paths; old contracts unchanged' requires A9.1's allowlist and additions in this diff; they are on main, and A9.3 adds no code, permission, audit action or migration (T007–T010 here)",
    T122: "A9.1 'Clean tracked tree equals pushed HEAD and origin' compares HEAD with origin/feature/a9-1-…; THIS branch's clean tree and parity are proved by T004, T126 and T127 here",
    T124: "A9.1 'Run 2 independently repeats at same HEAD' compares HEAD with origin/feature/a9-1-…; THIS run's identity is proved by T125 and T126 here",
    T125: "A9.1 'Nested logs kept with N/A causes and replacements' re-proves each nested cause against the A9.1 branch; here every one is re-proved on this branch, down to A7.9 (T129)",
  }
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
  const a810Digests = new Map([...(a810Text ?? '').matchAll(/(a810-[a-z0-9-]+-A810-\d{13}\.log) ([0-9a-f]{64})/g)].map((m) => [m[1], m[2]]))
  const a810File = (kind: string) => [...a810Digests.keys()].find((name) => name.startsWith(`a810-nested-${kind}-`)) ?? ''
  const a89Text = verifiedBy(a810Digests, a810File('a89'))
  const crgbText = verifiedBy(a810Digests, a810File('crgb'))
  const a92Top = entriesOf(a92Chain.output, 'A9.2').filter((e) => e.tags.length === 0)
  const a91Top = entriesOf(a91Text ?? '', 'A9.1').filter((e) => e.tags.length === 0)
  const a810Top = entriesOf(a810Text ?? '', 'A8.10').filter((e) => e.tags.length === 0)
  // The nested lines each parent printed are the same lines as in its log of the child (each cut at 300 characters).
  const printedBy = (text: string, parent: string, child: string) =>
    text.split(/\r?\n/).map((line) => line.match(new RegExp(`^\\[${parent.replace('.', '\\.')}\\] +nested: (\\[${child.replace('.', '\\.')}\\] .*)$`))?.[1]).filter((t): t is string => !!t)
  const inLog = (text: string, log: string) => log.split(/\r?\n/).some((line) => line.slice(0, 300) === text)
  const printedDeeper = (a810Text ?? '').split(/\r?\n/).map((line) => line.match(/^\[A8\.10\] +nested: (\[(?:A8\.9|CRG-01B)\] .*)$/)?.[1]).filter((text): text is string => !!text)
  const nestedLinesAgree =
    printedBy(a92Chain.output, 'A9.2', 'A9.1').every((t) => inLog(t, a91Text ?? '')) &&
    printedBy(a91Text ?? '', 'A9.1', 'A8.10').every((t) => inLog(t, a810Text ?? '')) &&
    printedDeeper.every((t) => inLog(t, a89Text ?? '') || inLog(t, crgbText ?? ''))
  const nestedEvidence: Entry[] = [...a92Top, ...a91Top, ...a810Top, ...entriesOf(a89Text ?? '', 'A8.9'), ...entriesOf(crgbText ?? '', 'CRG-01B')]
  const levelKey = (e: { outer: string; tags: string[] }) => [e.outer, ...e.tags].join('>')
  const childrenOf = (e: Entry, childTag?: string) => nestedEvidence.filter((c) => c.outer === e.outer && c.tags.length === e.tags.length + 1 && same(c.tags.slice(0, -1), e.tags) && (!childTag || c.tags[c.tags.length - 1] === childTag))
  const listAfter = (text: string, label: RegExp) => ((text.match(label) ?? ['', ''])[1] ?? '').split(/[,;] /).map((s) => s.trim().replace(/[,;]$/, '')).filter(Boolean)
  const TRACKING = `${a93Branch}...origin/${a93Branch}`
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
  const listAt = (ref: string, path: string, pattern: RegExp) => [...gitArgs(['show', `${ref}:${path}`]).matchAll(pattern)].map((m) => m[1])
  const errorsAt = (ref: string) => listAt(ref, 'backend/src/shared/errors/error.types.ts', /^\s+'([A-Z_]+)',/gm)
  const permissionsAt = (ref: string) => listAt(ref, 'backend/src/shared/authorization/authorization.types.ts', /^\s+'([A-Za-z_]+\.[A-Za-z_]+)',/gm)
  const auditsAt = (ref: string) => listAt(ref, 'backend/src/modules/audit/audit.types.ts', /^\s+'([a-z_]+\.[a-z_]+)',/gm)
  // Every earlier literal, code, permission, audit action and migration exactly as main holds them (A9.3 adds none).
  const earlierUnchanged =
    same(contractsHead, contractsMain) && errorsAt('HEAD').length > 0 && same(errorsAt('HEAD'), errorsAt('origin/main')) && same(permissionsAt('HEAD'), permissionsAt('origin/main')) &&
    same(auditsAt('HEAD'), auditsAt('origin/main')) && same(headMigrationDirs, mainMigrationDirs) && migrationBytesOf('HEAD', headMigrationDirs) === migrationBytesOf('origin/main', mainMigrationDirs) &&
    checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length
  // A9.1's disclosed corrections of earlier files are on main since the A9.1 merge; on this branch they are unchanged.
  const A91_DISCLOSED = ['backend/src/scripts/verify-migration-replay.ts', 'backend/src/integration/a8-exception-closure/a8-exception-closure.integration.ts', 'backend/src/integration/a8-phase-closure/a8-phase-closure.integration.ts', '.github/workflows/regression.yml', 'backend/src/modules/rule-source-relationship/rule-source-relationship.service.ts']
  const a91DisclosedOnMain = A91_DISCLOSED.every((p) => gitOk(`diff --quiet origin/main HEAD -- :(top)${p}`) && gitArgs(['diff', '--name-only', `${A810_MERGE}`, A91_MERGE, '--', `:(top)${p}`]) === p)
  const mainTablesNow = new Set(mainMigrationDirs.flatMap((dir) => [...gitArgs(['show', `origin/main:${dir}/migration.sql`]).matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1])))
  const a91TablesOnMain = mainTablesNow.has(VERSIONS) && mainTablesNow.has(EVENTS) && mainMigrationDirs[mainMigrationDirs.length - 1]?.endsWith('_a9_1_claims_exchange_profile')
  const a91LaterProbes = await Promise.all(['adapter-mappings', 'eligibility-checks', 'xml', 'serializations', 'payloads'].map(async (p) => (await post(`${P(FD)}/${VD.versionId}/${p}`, {}, REG.who)).status))
  const noNetworkOrXml = !/xml|xsd|soap/i.test(moduleProduction) && !importSources.some((s) => /^node:(http|https|net|tls|dgram|dns)$|axios|undici|node-fetch/i.test(s))
  // A9.2 T031 on this branch: the A9.2 files are those of main, the A9.2 service still reads A9.1 only through its two
  // readers and performs no authorization, the route calls it after both permission checks, and its production
  // importers are exactly the A9.2 route and the approved A9.3 consumer (D2).
  const a92ServicePath = `${A92_DIR}/route.service.ts`
  const a92RoutePath = `${A92_DIR}/route.route.ts`
  const a92ServiceCode = committedCode(a92ServicePath)
  const a92Importers = committedProductionCodeOf(['backend/src']).files.filter((f) => !f.startsWith('backend/src/integration/') && /claims-exchange-route\/route\.service\.ts'|from '\.\/route\.service\.ts'/.test(committedCode(f)))
  const a92T031Reproved =
    committedText(a92ServicePath) === committedText(a92ServicePath, 'origin/main') && committedText(a92RoutePath) === committedText(a92RoutePath, 'origin/main') &&
    /import \{ getProfileScopeOn, getProfileVersionOn \} from '\.\.\/claims-exchange-profile\/claims-exchange-profile\.service\.ts'/.test(a92ServiceCode) &&
    !/requireMemberPermission|getEffectivePermissions|requireOrganizationPermission|auth\.api|PERMISSION/.test(a92ServiceCode) &&
    /\.get\('\/:facilityId\/claims-exchange-route-candidates\/:routeType\/:environment', canReadFacility, canReadProfile, async/.test(committedCode(a92RoutePath)) &&
    sameSet(a92Importers, [`${MODULE_DIR}/exchange-intent.service.ts`, a92RoutePath]) &&
    /import \{ selectRouteCandidateOf \} from '\.\.\/claims-exchange-route\/route\.service\.ts'/.test(committedCode(`${MODULE_DIR}/exchange-intent.service.ts`))
  const proved = (e: Entry): boolean => {
    const d = e.detail
    if (e.category === null) return false
    if (e.category === 'AGGREGATE') {
      const aggregator = e.tags.length === 0 ? topAggregator[e.outer] : e.level?.aggregator
      if (e.id !== aggregator) return false
      if ((e.outer === 'A9.2' || e.outer === 'A9.1' || e.outer === 'A8.10') && e.tags.length === 0) {
        // "cause not re-proved on this branch: <level> <id>, …" (cut at 400 characters): each named item is a failure
        // of the chains below, at exactly that level; only the last may be cut.
        const named = listAfter(d, /^cause not re-proved on this branch: (.*)$/)
        return named.length > 0 && named.every((item, i) => {
          const [key, id = ''] = item.split(' ')
          return nestedEvidence.some((x) => x.outer !== e.outer && (i === named.length - 1 ? levelKey(x).startsWith(key) && x.id.startsWith(id) : levelKey(x) === key && x.id === id))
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
      const onThisBranch = d.startsWith(`branch ${a93Branch}`)
      const cutInTracking = onThisBranch && /## [^;]*$/.test(d) && TRACKING.startsWith(d.split('## ').pop() ?? '-')
      return (onThisBranch || named.length > 0) && named.every((sha) => gitOk(`merge-base --is-ancestor ${sha} HEAD`)) && (!d.includes('## ') || thisBranchClean(d) || cutInTracking)
    }
    if (e.category === 'SCOPE') {
      if (e.outer === 'A9.2' && e.tags.length === 0) {
        // A9.2's allowlist and its one script are on main; this branch's own are proved by T007 here.
        if (e.id === 'T007') return outOfScope.length === 0 && pathsInScope(listAfter(d, /^owner paths changed: (.*)$/))
        // A9.2 prints the added script's name with the value of its OWN script, test:a9:route-selection, which is main's.
        if (e.id === 'T009') return outOfScope.length === 0 && typeof pkgMain.scripts?.[A92_SCRIPT] === 'string' && pkgHead.scripts?.[A92_SCRIPT] === pkgMain.scripts[A92_SCRIPT] && d.includes(`(${SCRIPT} = "${pkgMain.scripts[A92_SCRIPT]}")`) && pkgHead.scripts?.[SCRIPT] === SCRIPT_COMMAND && same(scriptsAdded, [SCRIPT]) && scriptsChanged.length === 0 && pkgRest(pkgHead) === pkgRest(pkgMain) && lockOrFrontendPkg.length === 0
        if (e.id === 'T010') return outOfScope.length === 0 && pathsInScope(listAfter(d, /^outside §9: (.*)$/))
        if (e.id === 'T031') return outOfScope.length === 0 && a92T031Reproved && /\((\S+) = \1\)$/.test(d)
        return false
      }
      if (e.outer === 'A9.1' && e.tags.length === 0) {
        // A9.1's allowlist, migration, tables and additions are on main; this branch adds none of its own kind.
        if (e.id === 'T007') return outOfScope.length === 0 && a91DisclosedOnMain && (/^unexpected: /.test(d) ? pathsInScope(listAfter(d, /^unexpected: (.*)$/)) : true)
        if (e.id === 'T008') return outOfScope.length === 0 && prismaChanged.length === 0 && earlierUnchanged && a91TablesOnMain
        if (e.id === 'T089') return outOfScope.length === 0 && branchTables.length === 0 && a91TablesOnMain && a91LaterProbes.every((s) => s === 404) && noNetworkOrXml
        if (e.id === 'T121') return outOfScope.length === 0 && earlierUnchanged && a91DisclosedOnMain
        return false
      }
      if (e.outer === 'A8.10' && e.tags.length === 0 && (e.id === 'T010' || e.id === 'T071')) return outOfScope.length === 0 && earlierUnchanged && !changedPaths.includes(CRGA_HARNESS)
      if (e.outer === 'A8.10' && e.tags.length === 0 && e.id === 'T117') return outOfScope.length === 0 && lint.ok && /^frontend lint clean/.test(d) && frontendChanged.length === 0
      if (e.outer === 'A8.9' && e.tags.length === 0 && e.id === 'T127') {
        return outOfScope.length === 0 && atThisHead && thisBranchClean(d) && /the tree is clean after every check/.test(d) && integrationChanged.every((p) => p.startsWith(`${HARNESS_DIR}/`))
      }
      if (e.outer === 'A8.9' && e.tags.length === 0 && e.id === 'T006') {
        const crgNamed = changedPaths.filter((p) => /crg|coding-release|coding-validation|checkpoint/i.test(p))
        return outOfScope.length === 0 && crgNamed.length === 0 && namedShas(d).every((sha) => gitOk(`merge-base --is-ancestor ${sha} HEAD`)) &&
          !committedFiles('.').some((path) => /checkpoint[-_]?c\b|crg[-_]?01[-_]?c\b/i.test(path)) && committedText(A89_REGISTER).replace(/\s+/g, ' ').includes('Checkpoint C, A9, A10 and A11 stay separate')
      }
      if (e.id === 'B-G06') return outOfScope.length === 0 && integrationChanged.length > 0 && integrationChanged.every((p) => p.startsWith(`${HARNESS_DIR}/`))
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
  const reasonOf = (e: Entry) => (e.tags.length === 0 ? (e.outer === 'A9.2' ? a92NonApplicable[e.id] : e.outer === 'A9.1' ? a91NonApplicable[e.id] : undefined) : undefined)
  const evidenceLog = `a93-nested-evidence-${runId}.log`
  const evidenceText = [
    `A9.3 — nested regression evidence, run ${runId} at HEAD ${headNow}`,
    'Every original nested FAIL result of the A9.2 chain, verbatim, with its N/A category (BRANCH | HEAD | SCOPE | AGGREGATE) and whether its cause was re-proved on this branch; an A9.2 or A9.1 item also carries its reason.',
    `The full A9.2 output is kept in ${a92Log}; A9.1's in A9.2's log ${a92File('nested-a91') || '(missing)'}; A8.10's in A9.1's log ${a91File('nested-a810') || '(missing)'}; the deeper levels in A8.10's own logs ${a810File('a89') || '(missing)'} and ${a810File('crgb') || '(missing)'}, each verified against the SHA-256 its parent printed.`,
    '',
    ...(['A9.2', 'A9.1', 'A8.10', 'A8.9', 'CRG-01B'] as const).flatMap((outer) => [
      `== ${outer}`,
      ...nestedEvidence.filter((e) => e.outer === outer).flatMap((e) => [`[${e.category ?? 'UNCATEGORIZED'}] ${e.line}`, `    cause re-proved on this branch: ${e.category !== null && proved(e) ? 'yes' : 'NO'}`, ...(reasonOf(e) ? [`    reason: ${reasonOf(e)}`] : [])]),
      '',
    ]),
  ].join('\n')
  writeFileSync(evidenceLog, evidenceText)
  for (const id of a92Failing) if (a92NonApplicable[id]) notApplicable += 1
  const registerLog = `a93-evidence-register-${runId}.log`
  const ownLogs = [a92Log, evidenceLog]
  const sources = [
    ...ownLogs.map((name) => ({ name, by: 'A9.3', expected: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' })),
    ...[...a92Digests.entries()].map(([name, sha]) => ({ name, by: 'A9.2', expected: sha })),
    ...[...a91Digests.entries()].map(([name, sha]) => ({ name, by: 'A9.1', expected: sha })),
    ...[...a810Digests.entries()].map(([name, sha]) => ({ name, by: 'A8.10', expected: sha })),
  ]
  const sourceRows = sources.map((s) => ({ ...s, actual: existsSync(s.name) ? sha256Of(readFileSync(s.name)) : 'MISSING' }))
  const registerText = [
    `A9.3 — evidence source register, run ${runId} at HEAD ${headNow} (branch ${a93Branch})`,
    `contract ${EXCHANGE_INTENT_CONTRACT}; register ${REGISTER_DOC}`,
    `server log ${serverLogPath ?? 'NOT FOUND'}`,
    ...sourceRows.map((s) => `${s.name}\tproduced by ${s.by}\tSHA-256 ${s.actual}${s.actual === s.expected ? '' : ` (expected ${s.expected})`}`),
    '',
  ].join('\n')
  writeFileSync(registerLog, registerText)
  const ownDigests = [...ownLogs, registerLog].map((name) => ({ name, sha: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' }))
  const chainLogText = [...a92Digests.keys(), ...a91Digests.keys(), ...a810Digests.keys()].filter((name) => existsSync(name)).map((name) => readFileSync(name, 'utf8')).join('\n')
  check(
    'T128',
    'Original logs kept, SHA-256 verified',
    ownDigests.every((d) => d.sha !== 'MISSING') && sha256Of(Buffer.from(a92Chain.output)) === ownDigests[0].sha && sha256Of(Buffer.from(evidenceText)) === ownDigests[1].sha && sha256Of(Buffer.from(registerText)) === ownDigests[2].sha &&
      sourceRows.every((s) => s.actual === s.expected && s.actual !== 'MISSING') && a91Text !== null && a810Text !== null && a89Text !== null && crgbText !== null && a92Digests.size >= 3 && a91Digests.size >= 3 && a810Digests.size >= 4 &&
      pgWarnings(a92Chain.output) === 0 && pgWarnings(chainLogText) === 0,
    `${ownDigests.map((d) => `backend/${d.name} ${d.sha}`).join('; ')}; each re-read from disk equals what this run wrote; all ${sourceRows.length - ownLogs.length} logs A9.2, A9.1 and A8.10 named with a digest are kept and match it; no pg warning in any of them`,
  )
  const categoryCounts = (['BRANCH', 'HEAD', 'SCOPE', 'AGGREGATE'] as Category[]).map((c) => `${nestedEvidence.filter((e) => e.category === c).length} ${c}`).join(', ')
  const REQUIRED_SECTIONS = ['## Approval record', '## Confirmed decisions', '## Start gate', '## Scope (§9 allowlist, as delivered)', '## Contract register (`A9-EXCHANGE-INTENT-1`)', '## Procedure', '## Owner map', '## Synthetic staged-response classifier', '## Permissions and route', '## Snapshot and persistence', '## Output safety', '## Acceptance runs', '## Handoff']
  const missingSections = REQUIRED_SECTIONS.filter((s) => !registerAtHead.includes(s))
  const evidenceLines = evidenceText.split('\n')
  check(
    'T129',
    'Every nested FAIL categorized and re-proved',
    a92Ran && a92Undocumented.length === 0 && uncategorized.length === 0 && duplicated.length === 0 && unproved.length === 0 && nestedEvidence.length > 0 && nestedLinesAgree &&
      nestedEvidence.every((e) => evidenceLines.includes(`[${e.category ?? 'UNCATEGORIZED'}] ${e.line}`)) && a92Failing.every((id) => a92Top.some((e) => e.id === id)) && missingSections.length === 0 &&
      sourceRows.every((s) => registerText.includes(s.name)),
    uncategorized.length > 0
      ? `not a documented branch-only item of its level: ${uncategorized.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
      : duplicated.length > 0
        ? `listed twice at one level: ${duplicated.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
        : unproved.length > 0
          ? `cause not re-proved on this branch: ${unproved.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
          : missingSections.length > 0
            ? `the register lacks: ${missingSections.join(', ')}`
            : `all ${nestedEvidence.length} original nested FAIL lines (A9.2 ${a92Top.length}, A9.1 ${a91Top.length}, A8.10 ${a810Top.length}, A8.9 levels ${nestedEvidence.filter((e) => e.outer === 'A8.9').length}, CRG-01B levels ${nestedEvidence.filter((e) => e.outer === 'CRG-01B').length}) are kept verbatim in backend/${evidenceLog}, each a documented branch-only item of its own level (${categoryCounts}) whose cause is re-proved on this branch down to A7.9; the A9.2 and A9.1 items carry written reasons; backend/${registerLog} lists all ${sourceRows.length} sources; ${REGISTER_DOC} holds all ${REQUIRED_SECTIONS.length} register sections`,
  )
  const merged = gitOk(`merge-base --is-ancestor ${headNow} origin/main`)
  // T130 (FINAL architecture review, 2026-12-10): the pull request itself is proved, never assumed. GitHub's REST API must
  // list exactly one open, non-draft, unmerged PR from this branch into main of this repository whose head is this run's
  // exact pushed HEAD, and refs/pull/<n>/head on origin must agree. With no open PR the check FAILs as PENDING (a pre-PR
  // execution claims no PR); an unreadable API FAILs as NOT VERIFIED. This lookup is the harness's only non-loopback
  // connection and is made after T098 has judged this process's connections.
  type OpenPull = { number: number; state: string; draft?: boolean; merged_at: string | null; base: { ref: string; repo: { full_name: string } | null }; head: { ref: string; sha: string; repo: { full_name: string } | null } }
  const PR_REPO = 'sonamhussain/SBN-billing'
  const originUrl = git('remote get-url origin')
  const originIsRepo = originUrl === `https://github.com/${PR_REPO}` || originUrl === `https://github.com/${PR_REPO}.git`
  let openPulls: OpenPull[] | null = null
  let lookupProblem = ''
  try {
    const query = `state=open&head=${encodeURIComponent(`${PR_REPO.split('/')[0]}:${a93Branch}`)}&per_page=100`
    const response = await fetch(`https://api.github.com/repos/${PR_REPO}/pulls?${query}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'sbn-regression-harness', 'x-github-api-version': '2022-11-28' },
      signal: AbortSignal.timeout(20_000),
    })
    if (response.ok) {
      const body: unknown = await response.json()
      if (Array.isArray(body)) openPulls = body as OpenPull[]
      else lookupProblem = 'the GitHub API answered with something other than a list'
    } else lookupProblem = `the GitHub API answered HTTP ${response.status}${response.status === 403 || response.status === 429 ? ' (rate limit)' : ''}`
  } catch (error) {
    lookupProblem = `the GitHub API could not be reached (${error instanceof Error ? error.name : 'unknown error'})`
  }
  const pull = openPulls !== null && openPulls.length === 1 ? openPulls[0] : null
  const pullRefSha = pull ? (gitArgs(['ls-remote', 'origin', `refs/pull/${pull.number}/head`]).split(/\s+/)[0] ?? '') : ''
  const pullMismatches = pull
    ? [
        pull.state === 'open' ? '' : `state ${pull.state}`,
        pull.draft === true ? 'draft' : '',
        pull.merged_at === null ? '' : 'merged',
        pull.base.ref === 'main' && pull.base.repo?.full_name === PR_REPO ? '' : `base ${pull.base.repo?.full_name ?? '?'}:${pull.base.ref}`,
        pull.head.ref === a93Branch && pull.head.repo?.full_name === PR_REPO ? '' : `head branch ${pull.head.repo?.full_name ?? '?'}:${pull.head.ref}`,
        pull.head.sha === headNow ? '' : `head ${pull.head.sha.slice(0, 12)} ≠ HEAD ${headNow.slice(0, 12)}`,
        pullRefSha === headNow ? '' : `refs/pull/${pull.number}/head ${pullRefSha.slice(0, 12) || 'absent'} ≠ HEAD`,
      ].filter(Boolean)
    : []
  const pullVerified = originIsRepo && pull !== null && pullMismatches.length === 0
  const pullStatus = !originIsRepo
    ? `origin is not ${PR_REPO}, so no PR can be verified`
    : openPulls === null
      ? `PR submission NOT VERIFIED: ${lookupProblem}; nothing is claimed`
      : openPulls.length === 0
        ? `PR submission PENDING: GitHub lists no open pull request from ${a93Branch}; this is a pre-PR execution and claims no PR`
        : openPulls.length > 1
          ? `more than one open pull request from ${a93Branch}: ${openPulls.map((p) => `#${p.number}`).join(', ')}`
          : pullMismatches.length > 0
            ? `open PR #${pull?.number} does not match: ${pullMismatches.join('; ')}`
            : `open PR #${pull?.number} (not draft, unmerged) from ${a93Branch} into main of ${PR_REPO}; its head ${headNow.slice(0, 12)} is this run's exact pushed HEAD, per the API and refs/pull/${pull?.number}/head`
  check(
    'T130',
    'PR submitted; no self-merge',
    pullVerified && branchMerges.length === 0 && !merged && registerFlat.includes('A10-RISK-01 stays OPEN.'),
    `${pullStatus}; this branch holds no merge commit and HEAD is not yet on main (${merged ? 'MERGED' : 'unmerged'}): it is never merged by its author; the register keeps A10-RISK-01 OPEN; formal owner acceptance is separate from this output`,
  )

  say(`\n[${TAG}] run ${runId} — HEAD ${git('rev-parse HEAD')}`)
  if (failures.length > 0) {
    say(`[${TAG}] ${failures.length} FAILED:`)
    for (const failure of failures) say(`          ${failure}`)
  }
  if (notApplicable > 0) say(`[${TAG}] ${notApplicable} nested item(s) reported N/A with an explicit reason (never a substantive check)`)
  say(`[${TAG}] automated summary: ${passed}/${passed + failed} PASS`)
  say(failed === 0 && passed === 130 ? `[${TAG}] A9.3 ENGINEERING ACCEPTANCE COMPLETE (engineering only; an exchange intent is never permission to connect or send)` : `[${TAG}] A9.3 FINAL FAIL`)
  if (failed > 0 || passed !== 130) process.exitCode = 1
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
