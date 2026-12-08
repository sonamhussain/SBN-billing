import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import net from 'node:net'
import { delimiter } from 'node:path'
import { prisma } from '../../shared/database/prisma.ts'
import { auth } from '../../shared/auth/auth.ts'
import { withReadSnapshot } from '../../shared/database/read-snapshot.ts'
import { callApi, extractCookieHeader } from '../a1-foundation/integration.http.ts'
import { clearConcurrencyProbes, setConcurrencyProbe } from '../../shared/testing/concurrency-probe.ts'
import { findFacilityById } from '../../modules/facility/facility.repository.ts'
import { configurationFingerprint, type FingerprintInput } from '../../modules/claims-exchange-profile/claims-exchange-profile.fingerprint.ts'
import { ROUTE_REGISTRY, environments, routeTypes } from '../../modules/claims-exchange-profile/claims-exchange-profile.types.ts'
import { getProfileScopeOn, getProfileVersionOn, reviewProfile } from '../../modules/claims-exchange-profile/claims-exchange-profile.service.ts'
import { ADAPTER_INTERFACE_CONTRACT, CANDIDATE_KEYS, MESSAGES, ROUTE_SELECT_CONTRACT, candidateStatuses, reasons } from '../../modules/claims-exchange-route/route.types.ts'
import { selectCandidate } from '../../modules/claims-exchange-route/route.selector.ts'
import { ADAPTER_DESCRIPTORS, adapterFor } from '../../modules/claims-exchange-route/route.registry.ts'
import { selectRouteCandidateDetailOf, selectRouteCandidateOf } from '../../modules/claims-exchange-route/route.service.ts'

// A9.2 — focused acceptance for Claims Exchange Adapter Contracts & Route Selection (A9-ROUTE-SELECT-1, T001–T130).
//
// Every facility and regulatory profile is created through the accepted A2 owner routes, and every A9.1 configuration
// version, review and suspension through the A9.1 routes, by synthetic members of two synthetic organizations. A9.2 is
// read over its one HTTP route and through its exported function. "Planted" owner facts are either written inside a
// transaction that is ALWAYS rolled back and read on that same transaction, or fed to the pure selector as altered
// copies of real A9.1 views; the one persistent adversarial A2 state (a second ACTIVE regulatory profile) is the same
// one A9.1's own acceptance uses. Synthetic users are provisioned per run through Better Auth's own server-side creation
// with a random password that is never printed. Every reference is a synthetic, non-secret pointer that names this run.
// Nothing in this suite connects to, tests against or sends anything to any external system.

const TAG = 'A9.2'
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

const runId = `A92-${Date.now()}`
const runToken = runId.toLowerCase().replace(/[^a-z0-9]/g, '')
const baseUrl = process.env.A1_IT_BASE_URL as string
const adminEmail = process.env.A1_IT_ADMIN_EMAIL as string
const adminPassword = process.env.A1_IT_ADMIN_PASSWORD as string
const org = process.env.A1_IT_ORGANIZATION_ID as string
const otherOrg = process.env.A1_IT_OTHER_ORGANIZATION_ID as string
const dbContainer = process.env.A3_IT_DB_CONTAINER ?? 'sbn-billing-db-1'
const a92Branch = 'feature/a9-2-route-selection'
const a91Branch = 'feature/a9-1-integration-profile-governance'
const a810Branch = 'feature/a8-10-phase-closure'
// The accepted merges this branch stands on, as the start gate and the register record them.
const A91_MERGE = '5cd1bc2cd046dcec8123dae037e8a0f977acf3c0'
const A91_ACCEPTED_HEAD = '7d57ef3eae1f19798efa820d05ff61d3fbdcd7d3'
const A810_MERGE = '1991bc49eb5578cbf4b46a6707287906f6fb91b4'
const A810_ACCEPTED_HEAD = 'c5b544c89ab1c425f186df5f0e367d940d73fb73'
const MISSING = '11111111-1111-4111-8111-111111111111'
const MODULE_DIR = 'backend/src/modules/claims-exchange-route'
const A91_DIR = 'backend/src/modules/claims-exchange-profile'
const HARNESS_DIR = 'backend/src/integration/a9-route-selection'
const REGISTER_DOC = 'docs/A9_Route_Selection_Contract.md'
const A91_REGISTER = 'docs/A9_Integration_Profile_Governance.md'
const A89_REGISTER = 'docs/A8_Exception_Closure.md'
const VERSIONS = 'claims_exchange_profile_versions'
const EVENTS = 'claims_exchange_profile_events'
const A91_CONTRACT = 'A9-PROFILE-1'
const SCRIPT = 'test:a9:route-selection'
const SCRIPT_COMMAND = 'node --env-file=.env src/integration/a9-route-selection/a9-route-selection.integration.ts'
const MODULE_FILES = ['route.types.ts', 'route.validation.ts', 'route.selector.ts', 'route.registry.ts', 'route.service.ts', 'route.route.ts', 'route.selector.test.ts', 'route.validation.test.ts'].map((f) => `${MODULE_DIR}/${f}`)
const UNIT_TESTS = [`${MODULE_DIR}/route.selector.test.ts`, `${MODULE_DIR}/route.validation.test.ts`]
// §9 — the additive-only paths besides the new module, harness and register.
const ALLOWED = ['backend/src/app.ts', 'backend/package.json', 'tools/regression/pr-suite.txt', REGISTER_DOC]
// The packet's vocabulary (§2), copied here from the approved packet v3 so that the code is judged against it.
const PACKET = {
  statuses: ['ROUTE_CANDIDATE', 'CONFIGURATION_ONLY', 'NOT_SELECTABLE'],
  reasons: ['PROFILE_ABSENT', 'PROFILE_NOT_REVIEWED', 'PROFILE_RETURNED', 'PROFILE_SUSPENDED', 'EVIDENCE_EXPIRED', 'CUSTODY_NOT_ELIGIBLE', 'REGULATORY_SCOPE_CHANGED', 'TRANSPORT_GATE_NOT_ESTABLISHED'],
  keys: ['contractVersion', 'organizationId', 'facilityId', 'routeType', 'environment', 'profileVersionId', 'profileFingerprintSha256', 'regulatoryProfileId', 'status', 'reasons', 'transportAuthorized', 'evaluatedAt'],
  routeTypes: ['DUBAI_DHPO_ECLAIMLINK', 'CONTROLLED_SYNTHETIC'],
  environments: ['SYNTHETIC', 'SANDBOX', 'PRODUCTION'],
}
const DUBAI_ROUTE = 'DUBAI_DHPO_ECLAIMLINK'
const SYNTHETIC_ROUTE = 'CONTROLLED_SYNTHETIC'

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
// The candidate without its snapshot instant: separate snapshots may carry different instants (T051).
const stable = (body: unknown) => JSON.stringify(body, (k, v) => (k === 'evaluatedAt' || k === 'requestId' ? undefined : v))
const reverseKeys = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(reverseKeys) : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value as Record<string, unknown>).reverse().map(([k, v]) => [k, reverseKeys(v)])) : value

// Every connection this process opens, by host: the in-process selections must open none beyond the local database
// and the local API (T079).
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
  say(`[${TAG}] A9.2 claims exchange adapter contracts and route selection (${ROUTE_SELECT_CONTRACT}) — run ${runId}`)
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

  // A synthetic partial role left by an interrupted earlier run (T066, T091) is removed before anything is judged.
  for (const role of await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_A92_' } }, select: { id: true } })) {
    await prisma.membershipRole.deleteMany({ where: { roleId: role.id } })
    await prisma.rolePermission.deleteMany({ where: { roleId: role.id } })
    await prisma.role.delete({ where: { id: role.id } })
  }

  // ---------------------------------------------------------------- 01: start and version (T001–T010)
  section('01 Start and version: the A9.1 and A8.10 merges on clean synchronized main, not stacked, the v3 approval record, the contract literals, no owner file, migration or dependency changed, the §9 allowlist')
  const branch = git('rev-parse --abbrev-ref HEAD')
  const originMain = git('rev-parse origin/main')
  const shortMain = originMain.slice(0, 7)
  const mergeOf = (name: string) => gitArgs(['log', 'origin/main', '--merges', `--grep=${name}$`, '-n', '1', '--format=%H'])
  const onMainAndHead = (sha: string) => sha.length === 40 && gitOk(`merge-base --is-ancestor ${sha} origin/main`) && gitOk(`merge-base --is-ancestor ${sha} HEAD`)
  const treeOf = (sha: string) => gitArgs(['rev-parse', `${sha}^{tree}`])
  const dirtyAtStart = git('status --porcelain').split(/\r?\n/).filter(Boolean)
  const localMain = gitArgs(['rev-parse', '--verify', '--quiet', 'refs/heads/main'])
  const originBranchHead = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a92Branch}`])
  const a91Merge = mergeOf(a91Branch)
  check(
    'T001',
    'A9.1 merge 5cd1bc2 ancestor of main and HEAD',
    a91Merge === A91_MERGE && onMainAndHead(A91_MERGE) && gitArgs(['rev-parse', `${A91_MERGE}^2`]) === A91_ACCEPTED_HEAD && treeOf(A91_MERGE) === treeOf(A91_ACCEPTED_HEAD),
    `A9.1 merged as ${a91Merge.slice(0, 7) || 'NOT FOUND'} (the register's ${A91_MERGE.slice(0, 7)}, PR #114; its tree is exactly the accepted HEAD ${A91_ACCEPTED_HEAD.slice(0, 7)}), an ancestor of origin/main ${shortMain} and of HEAD`,
  )
  const a810Merge = mergeOf(a810Branch)
  check(
    'T002',
    'A8.10 merge 1991bc4 ancestor, before 5cd1bc2',
    a810Merge === A810_MERGE && onMainAndHead(A810_MERGE) && gitOk(`merge-base --is-ancestor ${A810_MERGE} ${A91_MERGE}`) && gitArgs(['rev-parse', `${A810_MERGE}^2`]) === A810_ACCEPTED_HEAD &&
      treeOf(A810_MERGE) === treeOf(A810_ACCEPTED_HEAD),
    `A8.10 merged as ${a810Merge.slice(0, 7) || 'NOT FOUND'} (FINAL PASS; tree = accepted HEAD ${A810_ACCEPTED_HEAD.slice(0, 7)}), an ancestor of the A9.1 merge ${A91_MERGE.slice(0, 7)}, of main and of HEAD`,
  )
  check(
    'T003',
    'Clean tree; HEAD = origin branch; mains equal',
    dirtyAtStart.length === 0 && originBranchHead === headAtStart && (localMain === '' || localMain === originMain),
    `working tree ${dirtyAtStart.length === 0 ? 'clean' : `NOT clean (${dirtyAtStart.length} path(s))`}; HEAD ${headAtStart.slice(0, 12)} ${originBranchHead === headAtStart ? '=' : '≠'} origin/${a92Branch} (${originBranchHead.slice(0, 12) || 'not pushed'}); ${localMain === '' ? 'no local main ref (a CI checkout); origin/main is the only main' : `local main ${localMain.slice(0, 7)} ${localMain === originMain ? '=' : '≠'} origin/main ${shortMain}`}`,
  )
  const tracking = git('status -sb').split(/\r?\n/)[0]
  const branchMerges = git('rev-list --merges origin/main..HEAD').split(/\r?\n/).filter(Boolean)
  const branchCommits = git('rev-list origin/main..HEAD').split(/\r?\n/).filter(Boolean)
  // Not stacked: every commit of this branch is contained in no remote branch other than this one.
  const foreignHolders = branchCommits.flatMap((sha) =>
    gitArgs(['branch', '-r', '--contains', sha]).split(/\r?\n/).map((b) => b.trim()).filter((b) => b && b !== `origin/${a92Branch}` && !b.startsWith('origin/HEAD')),
  )
  check(
    'T004',
    'Based on current origin/main; nothing stacked',
    branch === a92Branch && gitArgs(['merge-base', 'HEAD', 'origin/main']) === originMain && tracking.includes(`origin/${a92Branch}`) && !/ahead|behind/.test(tracking) &&
      branchCommits.length >= 1 && branchMerges.length === 0 && foreignHolders.length === 0,
    `branch ${branch}; origin/main ${shortMain} is the merge base; ${tracking}; ${branchCommits.length} commit(s) of this branch alone, no merge commit, contained in no other remote branch${foreignHolders.length ? ` — ALSO IN ${[...new Set(foreignHolders)].join(', ')}` : ''}`,
  )
  const registerAtHead = committedText(REGISTER_DOC)
  const registerFlat = registerAtHead.replace(/\s+/g, ' ')
  const finalApproval = registerFlat.match(/FINAL ARCHITECTURE APPROVAL of packet \*\*v3\*\*, given on \*\*(\d{4}-\d{2}-\d{2})\*\* by the \*\*architecture owner \(auditor\)\*\*/)
  const disclosure = registerFlat.includes('**Implementation timing (disclosed):** the implementation was started on **2026-12-08**, after packet v3 was written and **before** FINAL ARCHITECTURE APPROVAL was given, by the head developer\'s decision.')
  check(
    'T005',
    'Register records FINAL approval of packet v3',
    finalApproval !== null && finalApproval[1] >= '2026-12-08' && !/\*\*Final confirmation:\*\* \*\*PENDING\.\*\*/.test(registerFlat) && disclosure && registerFlat.includes('A9.2 Contract Approval Packet **v3**'),
    finalApproval
      ? `the register records FINAL ARCHITECTURE APPROVAL of packet v3 on ${finalApproval[1]} by the architecture owner (auditor), and discloses that the implementation began on 2026-12-08, before that approval, by the head developer's decision`
      : `the register does not record a FINAL ARCHITECTURE APPROVAL of packet v3 (date, approver role, packet version)${/\*\*PENDING\.\*\*/.test(registerFlat) ? '; it still reads PENDING' : ''}; disclosure of the early implementation ${disclosure ? 'present' : 'MISSING'}`,
  )
  const typesCode = committedCode(`${MODULE_DIR}/route.types.ts`)
  const moduleProductionAll = committedProductionCodeOf([MODULE_DIR])
  const moduleProduction = moduleProductionAll.code
  check(
    'T006',
    'Literals, 3 statuses, 8 reasons equal the packet',
    ROUTE_SELECT_CONTRACT === 'A9-ROUTE-SELECT-1' && ADAPTER_INTERFACE_CONTRACT === 'A9-ADAPTER-INTERFACE-1' && same([...candidateStatuses], PACKET.statuses) && same([...reasons], PACKET.reasons) &&
      typesCode.includes("export const ROUTE_SELECT_CONTRACT = 'A9-ROUTE-SELECT-1' as const") && typesCode.includes("export const ADAPTER_INTERFACE_CONTRACT = 'A9-ADAPTER-INTERFACE-1' as const") &&
      !/ROUTE_ENVIRONMENT_MISMATCH/.test(moduleProduction),
    `${ROUTE_SELECT_CONTRACT} and ${ADAPTER_INTERFACE_CONTRACT}; statuses ${candidateStatuses.join(', ')}; the ${reasons.length} reasons in the packet's fixed order (${reasons.join(', ')}); ROUTE_ENVIRONMENT_MISMATCH absent from the code (C1)`,
  )
  const changedPaths = git('diff --name-only origin/main...HEAD').split(/\r?\n/).filter(Boolean)
  const ownPath = (p: string) => MODULE_FILES.includes(p) || p.startsWith(`${HARNESS_DIR}/`) || ALLOWED.includes(p)
  const ownerTouched = changedPaths.filter((p) => !ownPath(p) && /^(backend\/src\/|backend\/prisma\/|frontend\/|docs\/|tools\/|\.github\/)/.test(p))
  const contractConstantsAt = (ref: string) =>
    gitArgs(['ls-tree', '-r', '--name-only', '--full-tree', ref, 'backend/src/modules'])
      .split(/\r?\n/)
      .filter((path) => /\.types\.ts$/.test(path) && !path.startsWith(`${MODULE_DIR}/`))
      .flatMap((path) => [...gitArgs(['show', `${ref}:${path}`]).matchAll(/export const ([A-Z_0-9]*CONTRACT[A-Z_0-9]*) = '([^']+)'/g)].map((m) => `${path}:${m[1]}=${m[2]}`))
      .sort()
  const contractsHead = contractConstantsAt('HEAD')
  const contractsMain = contractConstantsAt('origin/main')
  const a91OwnerChanged = changedPaths.filter((p) => p.startsWith(`${A91_DIR}/`) || p.startsWith('backend/src/integration/a9-integration-profile/') || p === A91_REGISTER || p.startsWith('frontend/src/modules/claims-exchange-profile/'))
  check(
    'T007',
    'No A1–A9.1 owner file changed',
    changedPaths.length > 0 && ownerTouched.length === 0 && a91OwnerChanged.length === 0 && same(contractsHead, contractsMain) && contractsHead.length >= 10,
    ownerTouched.length === 0
      ? `no module, harness, shared, schema, frontend, CI or register file of A1–A9.1 is in this branch's diff (${changedPaths.length} path(s), all A9.2's own); all ${contractsHead.length} earlier contract literals (A9-PROFILE-1 among them) identical to main`
      : `owner paths changed: ${ownerTouched.join(', ').slice(0, 300)}`,
  )
  const migrationDirsAt = (ref: string) => git(`ls-tree -d --name-only --full-tree ${ref} backend/prisma/migrations/`).split(/\r?\n/).filter((line) => /\/\d{14}_/.test(line))
  const headMigrationDirs = migrationDirsAt('HEAD')
  const mainMigrationDirs = migrationDirsAt('origin/main')
  const migrationBytesOf = (ref: string, dirs: string[]) => sha256Of(Buffer.from(dirs.map((dir) => gitArgs(['show', `${ref}:${dir}/migration.sql`])).join('\n')))
  const mainTables = new Set(mainMigrationDirs.flatMap((dir) => [...gitArgs(['show', `origin/main:${dir}/migration.sql`]).matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1])))
  const dbTables = async () => (await prisma.$queryRawUnsafe<{ t: string }[]>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`)).map((r) => r.t)
  const branchTables = (await dbTables()).filter((t) => !mainTables.has(t) && t !== '_prisma_migrations')
  const prismaChanged = gitArgs(['diff', '--name-only', 'origin/main...HEAD', '--', ':/backend/prisma']).split(/\r?\n/).filter(Boolean)
  check(
    'T008',
    'No migration, table, column or trigger',
    prismaChanged.length === 0 && same(headMigrationDirs, mainMigrationDirs) && migrationBytesOf('HEAD', headMigrationDirs) === migrationBytesOf('origin/main', mainMigrationDirs) && branchTables.length === 0 &&
      mainTables.has(VERSIONS) && mainTables.has(EVENTS),
    `no path under backend/prisma changed (schema.prisma identical); the ${headMigrationDirs.length} migrations are exactly main's, byte for byte; the working database holds no table outside main's migrations${branchTables.length ? ` — EXTRA: ${branchTables.join(', ')}` : ''}`,
  )
  const pkgHead = JSON.parse(committedText('backend/package.json') || '{}')
  const pkgMain = JSON.parse(committedText('backend/package.json', 'origin/main') || '{}')
  const scriptsAdded = Object.keys(pkgHead.scripts ?? {}).filter((k) => !(k in (pkgMain.scripts ?? {})))
  const scriptsChanged = Object.keys(pkgMain.scripts ?? {}).filter((k) => pkgHead.scripts?.[k] !== pkgMain.scripts[k])
  const pkgRest = (p: any) => JSON.stringify({ ...p, scripts: undefined })
  const lockOrFrontendPkg = changedPaths.filter((p) => /package-lock\.json$|bun\.lockb?$|frontend\/package\.json$/.test(p))
  check(
    'T009',
    'No dependency changed; one script added',
    same(scriptsAdded, [SCRIPT]) && pkgHead.scripts?.[SCRIPT] === SCRIPT_COMMAND && scriptsChanged.length === 0 && pkgRest(pkgHead) === pkgRest(pkgMain) && lockOrFrontendPkg.length === 0,
    `backend/package.json differs from main by exactly one script (${scriptsAdded.join(', ') || 'none'} = "${pkgHead.scripts?.[SCRIPT] ?? ''}"); every other script, dependency and field identical; no lockfile or frontend package changed`,
  )
  const outOfScope = changedPaths.filter((p) => !ownPath(p))
  const moduleNow = committedFiles(MODULE_DIR)
  const appDiff = gitArgs(['diff', 'origin/main...HEAD', '--', ':(top)backend/src/app.ts']).split(/\r?\n/)
  const addedAppLines = appDiff.filter((l) => /^\+[^+]/.test(l)).map((l) => l.slice(1).replace(/\r$/, ''))
  const removedAppLines = appDiff.filter((l) => /^-[^-]/.test(l))
  const prSuite = committedText('tools/regression/pr-suite.txt').trim()
  check(
    'T010',
    'Diff within §9; app.ts one import and one use',
    outOfScope.length === 0 && sameSet(moduleNow, MODULE_FILES) && removedAppLines.length === 0 &&
      same(addedAppLines, ["import { claimsExchangeRouteRouter } from './modules/claims-exchange-route/route.route.ts'", "app.use('/api/facilities', claimsExchangeRouteRouter)"]) && prSuite === SCRIPT,
    outOfScope.length === 0
      ? `${changedPaths.length} path(s): the ${moduleNow.length} module files, the harness, the register and the three additive lines; app.ts gains exactly one import and one app.use and loses nothing; the PR suite is ${prSuite}`
      : `outside §9: ${outOfScope.join(', ').slice(0, 300)}`,
  )

  // Every earlier owner's table, digested before this suite writes anything; T081–T089 compare against it. Not digested:
  // what this suite itself writes through the owners' own paths (A1 identities and roles, A2 facilities and regulatory
  // profiles, the A9.1 tables, the audit) and Prisma's migration ledger.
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
  const dispatchColumns = async () =>
    (await prisma.$queryRawUnsafe<{ c: string }[]>(`SELECT table_name || '.' || column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND column_name ILIKE '%dispatch%' ORDER BY 1`)).map((r) => r.c)
  const dispatchAtStart = await dispatchColumns()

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
  // Every A9.2 response body of the run is kept, so the security checks can search all of them.
  const routeBodies: { method: string; path: string; status: number; body: any }[] = []
  const api = async (method: string, path: string, body?: unknown, who: Who = asAdmin) => {
    const res = await httpCall(path, who(body === undefined ? { method } : { method, body: JSON.stringify(body) }))
    if (res.status >= 500) {
      if (outageWindow) explainedServerErrors += 1
      else serverErrors += 1
    }
    if (path.includes('/claims-exchange-route-candidates')) routeBodies.push({ method, path, status: res.status, body: res.body })
    return { status: res.status, body: res.body as any }
  }
  const post = (path: string, body: unknown, who: Who = asAdmin) => api('POST', path, body, who)
  const get = (path: string, who: Who = asAdmin) => api('GET', path, undefined, who)
  const errorCode = (body: any) => body?.error?.code as string | undefined
  const strip = (body: any) => JSON.stringify(body, (k, v) => (k === 'requestId' ? undefined : v))
  // Raw database text in a response body: SQL keywords, a stack frame, or a physical table, guard or function name.
  const rawError = (body: unknown) => {
    const text = JSON.stringify(body ?? {})
    return /\bat [\w.$<>]+ \(|\.ts:\d+:\d+|prisma|SELECT |INSERT |constraint|trigger/i.test(text) || /claims_exchange_profile_|organization_memberships|facility_regulatory_profiles/.test(text)
  }

  // Synthetic users: Better Auth's own server-side user and credential creation, then a membership.
  const authContext = await auth.$context
  const roleId = async (code: string) => (await prisma.role.findUniqueOrThrow({ where: { code }, select: { id: true } })).id
  const adminRoleId = await roleId('ORG_ADMIN')
  const viewerRoleId = await roleId('ORG_VIEWER')
  type Member = { id: string; email: string; membershipId: string; who: Who; cookie: string }
  const provisionMember = async (label: string, organizationId = org, role: string | null = adminRoleId): Promise<Member> => {
    const email = `${runToken}-${label}@routes.sbn.test`
    const secretValue = randomBytes(24).toString('base64url')
    const user = await authContext.internalAdapter.createUser({ email, name: `Synthetic member ${label}`, emailVerified: false }, { method: 'email-password' })
    await authContext.internalAdapter.linkAccount({ userId: user.id, providerId: 'credential', issuer: 'local:credential', accountId: user.id, password: await authContext.password.hash(secretValue) })
    const membership = await prisma.organizationMembership.create({ data: { organizationId, userId: user.id } })
    if (role) await prisma.membershipRole.create({ data: { membershipId: membership.id, roleId: role } })
    const signed = await signIn(email, secretValue)
    if (signed.status !== 200) throw new Error(`fixture member ${label} could not sign in (${signed.status})`)
    return { id: user.id as string, email, membershipId: membership.id as string, who: as(signed.cookie), cookie: signed.cookie }
  }
  // REG registers and holds custody; REV reviews; SUS suspends; CUS is a second custodian whose role this run removes;
  // VW holds ORG_VIEWER; NR is a member without any role; PT holds a synthetic role this run narrows permission by
  // permission; O and O2 are the other tenant's members.
  const REG = await provisionMember('reg')
  const REV = await provisionMember('rev')
  const SUS = await provisionMember('sus')
  const CUS = await provisionMember('cus')
  const VW = await provisionMember('viewer', org, viewerRoleId)
  const NR = await provisionMember('norole', org, null)
  const PT = await provisionMember('partial', org, null)
  const O = await provisionMember('o', otherOrg)
  const O2 = await provisionMember('o2', otherOrg)
  const partialRole = await prisma.role.create({ data: { code: `SYNTHETIC_A92_${runToken.toUpperCase()}`, name: `Synthetic A9.2 partial role ${runId}` } })
  await prisma.membershipRole.create({ data: { membershipId: PT.membershipId, roleId: partialRole.id } })
  const permissionId = async (code: string) => (await prisma.permission.findUniqueOrThrow({ where: { code }, select: { id: true } })).id
  const grantPartial = async (codes: string[]) => {
    await prisma.rolePermission.deleteMany({ where: { roleId: partialRole.id } })
    for (const code of codes) await prisma.rolePermission.create({ data: { roleId: partialRole.id, permissionId: await permissionId(code) } })
  }
  const removeRole = async (membershipId: string) => prisma.membershipRole.deleteMany({ where: { membershipId } })
  const restoreAdmin = async (membershipId: string) => prisma.membershipRole.create({ data: { membershipId, roleId: adminRoleId } })

  const utcDate = async () => (await prisma.$queryRaw<{ d: string }[]>`SELECT to_char((transaction_timestamp() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS d`)[0].d
  const today = await utcDate()
  const shiftDay = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10)
  const yesterday = shiftDay(today, -1)
  const dbClock = async () => (await prisma.$queryRaw<{ at: string }[]>`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`)[0].at
  const txInstant = async (tx: any) => (await tx.$queryRaw`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`)[0].at as string

  // ---------------------------------------------------------------- fixtures through the A2 and A9.1 owner routes
  section('Fixtures through the A2 and A9.1 owner routes: synthetic facilities of two organizations with the regulatory profiles each case needs, and A9.1 versions registered, reviewed, returned and suspended by independent synthetic members')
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
      const profile = await post(`/api/facilities/${created.body.id}/regulatory-profiles`, body, who)
      if (profile.status !== 201) throw new Error(`fixture ${label}: regulatory profile refused (${profile.status} ${errorCode(profile.body)})`)
      const activated = await post(`/api/facility-regulatory-profiles/${profile.body.id}/activate`, {}, who)
      if (activated.status !== 200) throw new Error(`fixture ${label}: regulatory profile activation refused (${activated.status} ${errorCode(activated.body)})`)
      profiles.push(profile.body.id)
    }
    return { id: created.body.id, organizationId, label, profiles }
  }
  // A second ACTIVE overlapping profile cannot be reached through the A2 routes; it is planted by direct SQL for the
  // ambiguity case only, exactly as A9.1's own acceptance plants it.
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
  const readScopeA91 = (facility: { id: string }, routeType: string, environment: string, who: Who = asAdmin) => get(`${P(facility)}/scopes/${routeType}/${environment}`, who)
  let refCounter = 0
  const ref = (namespace: string, what: string) => `${namespace}synthetic.${runToken}.${what}-${(refCounter += 1)}`
  // Every reference value this run issues: a sentinel that must never appear in any A9.2 output (T071–T075, T080).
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
  const returnFor = (priorEventId: string, reasonCode: string) => ({ priorEventId, decisionCode: 'RETURN_CONFIGURATION', reasonCode })
  const suspension = (priorEventId: string, reasonCode: string) => ({ priorEventId, reasonCode })
  const lastEventOf = (view: any) => view?.events?.[view.events.length - 1]?.eventId as string
  const must = (label: string, res: { status: number; body: any }, expected = 201) => {
    if (res.status !== expected) throw new Error(`fixture ${label}: expected ${expected}, got ${res.status} ${errorCode(res.body) ?? ''} ${String(res.body?.error?.message ?? '').slice(0, 160)}`)
    return res.body
  }
  const approvedOn = async (facility: Facility, body: RegistrationBody = registration()) => {
    const v = must(`${facility.label} register`, await register(facility, body))
    return must(`${facility.label} approve`, await review(facility, v.versionId, approve(lastEventOf(v))))
  }

  // FD: Dubai SANDBOX reviewed (a candidate) and Dubai PRODUCTION reviewed (configuration only).
  const FD = await makeFacility('dubai', [DUBAI])
  const VD = await approvedOn(FD)
  const VDP = await approvedOn(FD, registration({ environment: 'PRODUCTION' }))
  // FS: CONTROLLED_SYNTHETIC on an Abu Dhabi facility (any profile fits the synthetic route).
  const FS = await makeFacility('synthetic', [AZ_DOH])
  const VS = await approvedOn(FS, synthetic())
  const FB = await makeFacility('blank', [DUBAI])
  const FZD = await makeFacility('abu-dhabi-dha', [{ jurisdictionCode: 'AE-AZ', regulatoryAuthorityCode: 'DHA' }])
  const FDW = await makeFacility('dubai-doh', [{ jurisdictionCode: 'AE-DU', regulatoryAuthorityCode: 'DOH' }])
  const FO = await makeFacility('other-org', [DUBAI], otherOrg, O.who)
  const VO = must('FO register', await register(FO, registration({ credentialOwnerMembershipId: O.membershipId }), O.who))
  must('FO approve', await review(FO, VO.versionId, approve(lastEventOf(VO)), O2.who))
  const FJ = await makeFacility('jurisdiction-plant', [DUBAI])
  const VJ = await approvedOn(FJ)
  const FT = await makeFacility('ends-today', [{ ...DUBAI, effectiveTo: today }])
  const VT = await approvedOn(FT)
  const FTY = await makeFacility('ended-after-review', [DUBAI])
  const VTY = await approvedOn(FTY)
  const FAMB = await makeFacility('ambiguous', [DUBAI])
  const VAMB = await approvedOn(FAMB)
  await plantActiveProfile(FAMB, DUBAI)
  const FP = await makeFacility('pending', [DUBAI])
  const VP = must('FP register', await register(FP, registration()))
  const FPP = await makeFacility('pending-production', [DUBAI])
  const VPP = must('FPP register', await register(FPP, registration({ environment: 'PRODUCTION' })))
  const FR = await makeFacility('returned', [DUBAI])
  const VR0 = must('FR register', await register(FR, registration()))
  const VR = must('FR return', await review(FR, VR0.versionId, returnFor(lastEventOf(VR0), 'EVIDENCE_INCOMPLETE')))
  const FSU = await makeFacility('suspended', [DUBAI])
  const VSU0 = await approvedOn(FSU)
  const VSU = must('FSU suspend', await suspend(FSU, VSU0.versionId, suspension(lastEventOf(VSU0), 'SECURITY_CONCERN')))
  // FRC: one scope with three versions — returned, returned, reviewed — each superseding the one before.
  const FRC = await makeFacility('chain', [DUBAI])
  const VRC1 = must('FRC register 1', await register(FRC, registration()))
  const VRC1r = must('FRC return 1', await review(FRC, VRC1.versionId, returnFor(lastEventOf(VRC1), 'EVIDENCE_UNVERIFIED')))
  const VRC2 = must('FRC register 2', await register(FRC, registration({ supersedesVersionId: VRC1.versionId })))
  must('FRC return 2', await review(FRC, VRC2.versionId, returnFor(lastEventOf(VRC2), 'REFERENCE_FORMAT_UNSAFE')))
  const VRC3 = await approvedOn(FRC, registration({ supersedesVersionId: VRC2.versionId }))
  const FE = await makeFacility('evidence-today', [DUBAI])
  const VE = await approvedOn(FE, registration({}, { validUntil: today }))
  const FE2 = await makeFacility('evidence-planted', [DUBAI])
  const VE20 = await approvedOn(FE2)
  const VE2 = must('FE2 suspend', await suspend(FE2, VE20.versionId, suspension(lastEventOf(VE20), 'EVIDENCE_REVOKED')))
  const FC = await makeFacility('custody', [DUBAI])
  const VC = await approvedOn(FC, registration({ credentialOwnerMembershipId: CUS.membershipId }))
  const FQ2 = await makeFacility('suspend-later', [DUBAI])
  const VQ2 = await approvedOn(FQ2)
  const FQ3 = await makeFacility('profile-change-later', [DUBAI])
  const VQ3 = await approvedOn(FQ3)
  const FRACE = await makeFacility('concurrent-review', [DUBAI])
  const VRACE = must('FRACE register', await register(FRACE, registration()))
  progress(`facilities: ${[FD, FS, FB, FZD, FDW, FO, FJ, FT, FTY, FAMB, FP, FPP, FR, FSU, FRC, FE, FE2, FC, FQ2, FQ3, FRACE].map((f) => `${f.label} ${f.id}`).join('; ')}`)

  // ---------------------------------------------------------------- A9.2 reads
  const C = (facility: { id: string }, routeType: string, environment: string) => `/api/facilities/${facility.id}/claims-exchange-route-candidates/${routeType}/${environment}`
  const candidate = (facility: { id: string }, routeType = DUBAI_ROUTE, environment = 'SANDBOX', who: Who = REG.who) => get(C(facility, routeType, environment), who)
  const fn = (facility: { id: string }, routeType = DUBAI_ROUTE, environment = 'SANDBOX') => prisma.$transaction((tx) => selectRouteCandidateDetailOf(facility.id, routeType, environment, tx))
  const isStatus = (res: { status: number; body: any }, status: string, list: string[]) => res.status === 200 && res.body?.status === status && same(res.body?.reasons, list)
  const show = (res: { status: number; body: any }) => (res.status === 200 ? `${res.body?.status} [${res.body?.reasons}]` : `${res.status} ${errorCode(res.body)}`)
  // A tx that refuses every use: a validation refusal must happen before any owner read (T016–T018).
  let ownerTouches = 0
  const untouchable = new Proxy({}, { get: () => { ownerTouches += 1; throw new Error('owner read attempted') } }) as any

  // The live A9.1 facts of one scope in one read-only snapshot, as the selector receives them (for the planted copies).
  type Facts = { request: { facilityId: string; routeType: any; environment: any }; facility: { id: string; organizationId: string }; scope: any; version: any; evaluatedAt: string }
  const factsOf = (facility: Facility, routeType: string, environment: string): Promise<Facts> =>
    withReadSnapshot(undefined, async (tx) => {
      const f = await findFacilityById(facility.id, tx)
      const scope = await getProfileScopeOn(facility.id, routeType, environment, tx)
      if (!f || !scope.ok) throw new Error(`fixture facts of ${facility.label} could not be read`)
      const latest = (scope.value as any).latestVersion
      const version = latest ? await getProfileVersionOn(facility.id, latest.versionId, tx) : null
      if (version && !version.ok) throw new Error(`fixture version facts of ${facility.label} could not be read`)
      return {
        request: { facilityId: facility.id, routeType, environment },
        facility: { id: f.id, organizationId: f.organizationId },
        scope: clone(scope.value),
        version: version && version.ok ? clone(version.value) : null,
        evaluatedAt: await txInstant(tx),
      }
    })
  const verdictOf = (input: Facts) => {
    const r = selectCandidate(input as any)
    return r.ok ? `OK ${r.value.status}` : r.check
  }
  const planted = (base: Facts, mutate: (f: Facts) => void) => {
    const f = clone(base)
    mutate(f)
    return f
  }
  // Sets one consistent disposition on both views and the chain tail.
  const withDisposition = (base: Facts, state: string, usability: string, blocking: string[]) =>
    planted(base, (f) => {
      f.scope.scopeState = state
      f.scope.latestVersion.state = state
      f.scope.chain[f.scope.chain.length - 1].state = state
      f.version.state = state
      f.scope.latestVersion.currentUsability = usability
      f.version.currentUsability = usability
      f.scope.latestVersion.blockingReasons = blocking
      f.version.blockingReasons = blocking
    })

  // ---------------------------------------------------------------- 02: vocabulary and validation (T011–T020)
  section('02 Vocabulary and validation: A9.1\'s route types, environments and registry imported, two adapter descriptors, the three candidate kinds, unregistered/unknown/malformed requests refused before any owner read, the privacy-safe facility path, the A9.1 contract (K1)')
  const registryCode = committedCode(`${MODULE_DIR}/route.registry.ts`)
  const validationCode = committedCode(`${MODULE_DIR}/route.validation.ts`)
  const descriptorKeys = ADAPTER_DESCRIPTORS.map((d) => Object.keys(d).sort().join(','))
  check(
    'T011',
    'A9.1 route registry imported; two adapter descriptors',
    same(ADAPTER_DESCRIPTORS.map((d) => d.routeType), [...routeTypes]) && same([...routeTypes], PACKET.routeTypes) && ADAPTER_DESCRIPTORS.length === 2 && Object.isFrozen(ADAPTER_DESCRIPTORS) &&
      ADAPTER_DESCRIPTORS.every((d) => Object.isFrozen(d) && d.adapterContractVersion === 'A9-ADAPTER-INTERFACE-1' && typeof d.supports === 'function') &&
      descriptorKeys.every((k) => k === 'adapterContractVersion,routeType,supports') && adapterFor(DUBAI_ROUTE).routeType === DUBAI_ROUTE && adapterFor(SYNTHETIC_ROUTE).routeType === SYNTHETIC_ROUTE &&
      /import \{ routeTypes \} from '\.\.\/claims-exchange-profile\/claims-exchange-profile\.types\.ts'/.test(registryCode) &&
      /import \{ ROUTE_REGISTRY, environments, routeTypes \} from '\.\.\/claims-exchange-profile\/claims-exchange-profile\.types\.ts'/.test(validationCode) &&
      !/'DUBAI_DHPO_ECLAIMLINK'|'CONTROLLED_SYNTHETIC'/.test(moduleProduction),
    `the route types (${routeTypes.join(', ')}) and the registry are A9.1's own exports, imported, never copied (no route literal in A9.2 code); exactly ${ADAPTER_DESCRIPTORS.length} frozen descriptors, one per route type, each with exactly routeType, adapterContractVersion (A9-ADAPTER-INTERFACE-1) and supports`,
  )
  check(
    'T012',
    'Exactly three environments (A9.1 export)',
    same([...environments], PACKET.environments) && !/\[\s*'(SYNTHETIC|SANDBOX|PRODUCTION)'\s*,/.test(moduleProduction) && same(ROUTE_REGISTRY[DUBAI_ROUTE].environments, ['SANDBOX', 'PRODUCTION']) && same(ROUTE_REGISTRY[SYNTHETIC_ROUTE].environments, ['SYNTHETIC']),
    `environments ${environments.join(', ')}, A9.1's export; the registry pairs Dubai with SANDBOX and PRODUCTION and the synthetic route with SYNTHETIC; A9.2 code declares no environment list of its own`,
  )
  const r5FD = (await readScopeA91(FD, DUBAI_ROUTE, 'SANDBOX')).body
  const cFD = await candidate(FD)
  check(
    'T013',
    'Usable Dubai SANDBOX → ROUTE_CANDIDATE []',
    isStatus(cFD, 'ROUTE_CANDIDATE', []) && cFD.body?.routeType === DUBAI_ROUTE && cFD.body?.environment === 'SANDBOX' && r5FD?.latestVersion?.currentUsability === 'USABLE_FOR_LATER_CONFORMANCE' && cFD.body?.profileVersionId === VD.versionId,
    `A9.1 reads FD's Dubai SANDBOX scope ${r5FD?.scopeState}, ${r5FD?.latestVersion?.currentUsability}; A9.2 answers ${show(cFD)} for version ${String(cFD.body?.profileVersionId).slice(0, 8)}…`,
  )
  const r5FDP = (await readScopeA91(FD, DUBAI_ROUTE, 'PRODUCTION')).body
  const cFDP = await candidate(FD, DUBAI_ROUTE, 'PRODUCTION')
  check(
    'T014',
    'Dubai PRODUCTION reviewed → CONFIGURATION_ONLY',
    isStatus(cFDP, 'CONFIGURATION_ONLY', ['TRANSPORT_GATE_NOT_ESTABLISHED']) && r5FDP?.latestVersion?.state === 'CONFIGURATION_REVIEWED' && same(r5FDP?.latestVersion?.blockingReasons, ['PRODUCTION_NOT_ENABLED']) &&
      cFDP.body?.transportAuthorized === false && cFDP.body?.profileVersionId === VDP.versionId,
    `A9.1: ${r5FDP?.latestVersion?.state}, ${r5FDP?.latestVersion?.currentUsability} [${r5FDP?.latestVersion?.blockingReasons}]; A9.2: ${show(cFDP)}, transportAuthorized ${cFDP.body?.transportAuthorized}`,
  )
  const cFS = await candidate(FS, SYNTHETIC_ROUTE, 'SYNTHETIC')
  const cFSDubai = await candidate(FS, DUBAI_ROUTE, 'SANDBOX')
  check(
    'T015',
    'Usable SYNTHETIC → candidate on synthetic route only',
    isStatus(cFS, 'ROUTE_CANDIDATE', []) && cFS.body?.routeType === SYNTHETIC_ROUTE && cFS.body?.environment === 'SYNTHETIC' && cFS.body?.profileVersionId === VS.versionId && isStatus(cFSDubai, 'NOT_SELECTABLE', ['PROFILE_ABSENT']),
    `FS (AE-AZ/DOH) on CONTROLLED_SYNTHETIC/SYNTHETIC: ${show(cFS)}; the same facility on the Dubai route: ${show(cFSDubai)} — never a Dubai candidate`,
  )
  const validationRefusal = (res: { status: number; body: any }) => res.status === 400 && errorCode(res.body) === 'VALIDATION_ERROR' && res.body?.error?.message === MESSAGES.VALIDATION_ERROR && !rawError(res.body)
  const unregistered = [[SYNTHETIC_ROUTE, 'SANDBOX'], [SYNTHETIC_ROUTE, 'PRODUCTION'], [DUBAI_ROUTE, 'SYNTHETIC']]
  const touchesBefore16 = ownerTouches
  const unregisteredHttp = [] as string[]
  const unregisteredFn = [] as string[]
  for (const [r, e] of unregistered) {
    const res = await candidate(FD, r, e)
    unregisteredHttp.push(validationRefusal(res) ? 'ok' : `${r}/${e} ${res.status} ${res.body?.status ?? errorCode(res.body)}`)
    const f = await selectRouteCandidateDetailOf(FD.id, r, e, untouchable)
    unregisteredFn.push(!f.ok && f.code === 'VALIDATION_ERROR' ? 'ok' : `${r}/${e} ${JSON.stringify(f).slice(0, 80)}`)
  }
  check(
    'T016',
    'Unregistered pairs → 400 VALIDATION_ERROR, no read',
    unregisteredHttp.every((x) => x === 'ok') && unregisteredFn.every((x) => x === 'ok') && ownerTouches === touchesBefore16,
    `${unregistered.map(([r, e]) => `${r}/${e}`).join(', ')}: over HTTP each 400 VALIDATION_ERROR with the fixed message, from the function each VALIDATION_ERROR on a transaction that refuses every use (${ownerTouches - touchesBefore16} owner reads attempted); never NOT_SELECTABLE`,
  )
  const ROUTE_VARIANTS = ['ABU_DHABI_SHAFAFIYA', 'dubai_dhpo_eclaimlink', 'Dubai_Dhpo_Eclaimlink', ' DUBAI_DHPO_ECLAIMLINK', 'DUBAI_DHPO_ECLAIMLINK ', 'DUBAI_DHPO_ECLAIMLINK\t', 'DUBAI-DHPO-ECLAIMLINK']
  const route17 = [] as string[]
  for (const r of ROUTE_VARIANTS) {
    const res = await candidate(FD, encodeURIComponent(r), 'SANDBOX')
    const f = await selectRouteCandidateDetailOf(FD.id, r, 'SANDBOX', untouchable)
    route17.push(validationRefusal(res) && !f.ok && f.code === 'VALIDATION_ERROR' ? 'ok' : `${JSON.stringify(r)} ${res.status}`)
  }
  check(
    'T017',
    'Unknown route type → 400 VALIDATION_ERROR',
    route17.every((x) => x === 'ok') && ownerTouches === touchesBefore16,
    `${ROUTE_VARIANTS.length} unknown, case and whitespace variants (${ROUTE_VARIANTS.map((r) => JSON.stringify(r)).join(', ')}) each 400 VALIDATION_ERROR over HTTP and VALIDATION_ERROR from the function, before any owner read`,
  )
  const ENV_VARIANTS = ['LIVE', 'STAGING', 'sandbox', 'Sandbox', ' SANDBOX', 'SANDBOX ', 'SANDBOX\n']
  const env18 = [] as string[]
  for (const e of ENV_VARIANTS) {
    const res = await candidate(FD, DUBAI_ROUTE, encodeURIComponent(e))
    const f = await selectRouteCandidateDetailOf(FD.id, DUBAI_ROUTE, e, untouchable)
    env18.push(validationRefusal(res) && !f.ok && f.code === 'VALIDATION_ERROR' ? 'ok' : `${JSON.stringify(e)} ${res.status}`)
  }
  check(
    'T018',
    'Unknown environment → 400 VALIDATION_ERROR',
    env18.every((x) => x === 'ok') && ownerTouches === touchesBefore16,
    `${ENV_VARIANTS.length} unknown, case and whitespace variants (${ENV_VARIANTS.map((e) => JSON.stringify(e)).join(', ')}) each 400 VALIDATION_ERROR over HTTP and from the function, before any owner read`,
  )
  const malformedFacility = await get(C({ id: 'not-a-uuid' }, DUBAI_ROUTE, 'SANDBOX'), REG.who)
  const missingFacility = await get(C({ id: MISSING }, DUBAI_ROUTE, 'SANDBOX'), REG.who)
  const malformedFn = await prisma.$transaction((tx) => selectRouteCandidateDetailOf('not-a-uuid', DUBAI_ROUTE, 'SANDBOX', tx))
  check(
    'T019',
    'Malformed facility UUID → 404 = missing (C2)',
    malformedFacility.status === 404 && missingFacility.status === 404 && strip(malformedFacility.body) === strip(missingFacility.body) && !malformedFn.ok && malformedFn.code === 'NOT_FOUND',
    `a malformed facility id: ${malformedFacility.status} ${errorCode(malformedFacility.body)}, byte-identical (bar the request id) to a missing facility's ${missingFacility.status}; the function answers ${malformedFn.ok ? 'a candidate' : malformedFn.code}`,
  )
  const baseFD = await factsOf(FD, DUBAI_ROUTE, 'SANDBOX')
  const k1Scope = verdictOf(planted(baseFD, (f) => (f.scope.contractVersion = 'A9-PROFILE-2')))
  const k1Version = verdictOf(planted(baseFD, (f) => (f.version.contractVersion = 'A9-PROFILE-2')))
  const k1Missing = verdictOf(planted(baseFD, (f) => delete f.scope.contractVersion))
  check(
    'T020',
    'Owner view with another contract → 409 (K1)',
    verdictOf(baseFD) === 'OK ROUTE_CANDIDATE' && k1Scope === 'K1' && k1Version === 'K1' && k1Missing === 'K1',
    `the real FD facts select ${verdictOf(baseFD)}; a scope view under A9-PROFILE-2 → ${k1Scope}, a version view under A9-PROFILE-2 → ${k1Version}, a scope view without a contract → ${k1Missing}: each INTEGRITY_CONFLICT (409)`,
  )

  // ---------------------------------------------------------------- 03: tenant and regulator (T021–T030)
  section('03 Tenant and regulator: a bound profile no longer Dubai (planted, rolled back), other emirates and authorities never selectable, foreign and missing facilities identical, two current profiles a conflict, the inclusive A2 end date, nothing inferred from headers')
  // Planted owner facts: written inside a transaction that is ALWAYS rolled back, and read on THAT transaction.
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
  const onTx = (facility: { id: string }, routeType = DUBAI_ROUTE, environment = 'SANDBOX') => (tx: any) => selectRouteCandidateDetailOf(facility.id, routeType, environment, tx)
  const plantedShow = (r: { value?: any; error: string }) => (r.error ? `error ${r.error.slice(0, 80)}` : r.value?.ok ? `${r.value.value.status} [${r.value.value.reasons}]` : `${r.value?.code} (${r.value?.check})`)
  const plantedIs = (r: { value?: any; error: string }, status: string, list: string[]) => r.error === '' && r.value?.ok === true && r.value.value.status === status && same(r.value.value.reasons, list)
  const cFJBefore = await candidate(FJ)
  const jurisdictionAway = await plantedRead((tx) => tx.$executeRawUnsafe(`UPDATE facility_regulatory_profiles SET jurisdiction_code = 'AE-SH' WHERE id = $1::uuid`, FJ.profiles[0]), onTx(FJ))
  const jurisdictionA91 = await plantedRead((tx) => tx.$executeRawUnsafe(`UPDATE facility_regulatory_profiles SET jurisdiction_code = 'AE-SH' WHERE id = $1::uuid`, FJ.profiles[0]), (tx) => getProfileScopeOn(FJ.id, DUBAI_ROUTE, 'SANDBOX', tx))
  check(
    'T021',
    'Bound jurisdiction away from AE-DU → SCOPE_CHANGED',
    isStatus(cFJBefore, 'ROUTE_CANDIDATE', []) && plantedIs(jurisdictionAway, 'NOT_SELECTABLE', ['REGULATORY_SCOPE_CHANGED']) && (jurisdictionA91.value as any)?.ok === true &&
      same((jurisdictionA91.value as any)?.value?.latestVersion?.blockingReasons, ['REGULATORY_PROFILE_NOT_CURRENT']) && isStatus(await candidate(FJ), 'ROUTE_CANDIDATE', []),
    `FJ before: ${show(cFJBefore)}; with its bound A2 profile's jurisdiction planted as AE-SH (A2 forbids the change on an ACTIVE profile; rolled back): A9.1 [${(jurisdictionA91.value as any)?.value?.latestVersion?.blockingReasons}] → A9.2 ${plantedShow(jurisdictionAway)}; after the rollback a candidate again`,
  )
  const authorityAway = await plantedRead((tx) => tx.$executeRawUnsafe(`UPDATE facility_regulatory_profiles SET regulatory_authority_code = 'DOH' WHERE id = $1::uuid`, FJ.profiles[0]), onTx(FJ))
  check(
    'T022',
    'Bound authority away from DHA → SCOPE_CHANGED',
    plantedIs(authorityAway, 'NOT_SELECTABLE', ['REGULATORY_SCOPE_CHANGED']),
    `FJ with its bound profile's authority planted as DOH (rolled back): ${plantedShow(authorityAway)}, from A9.1's REGULATORY_PROFILE_NOT_CURRENT`,
  )
  const azDhaRegister = await register(FZD, registration())
  const cFZD = await candidate(FZD)
  check(
    'T023',
    'AE-AZ + DHA: A9.1 refuses; never a candidate',
    azDhaRegister.status === 409 && errorCode(azDhaRegister.body) === 'CLAIMS_EXCHANGE_PROFILE_REGULATORY_PROFILE_MISSING' && isStatus(cFZD, 'NOT_SELECTABLE', ['PROFILE_ABSENT']) && cFZD.body?.profileVersionId === null,
    `A9.1 refuses a Dubai registration on an AE-AZ/DHA facility (${azDhaRegister.status} ${errorCode(azDhaRegister.body)}); A9.2 answers ${show(cFZD)} with every version field null`,
  )
  const duDohRegister = await register(FDW, registration())
  const cFDW = await candidate(FDW)
  check(
    'T024',
    'AE-DU + wrong authority: never a candidate',
    duDohRegister.status === 409 && isStatus(cFDW, 'NOT_SELECTABLE', ['PROFILE_ABSENT']),
    `an AE-DU/DOH facility: A9.1 registration ${duDohRegister.status} ${errorCode(duDohRegister.body)}; A9.2 ${show(cFDW)}`,
  )
  const foreign = await candidate(FO, DUBAI_ROUTE, 'SANDBOX', REG.who)
  const ownFO = await candidate(FO, DUBAI_ROUTE, 'SANDBOX', O.who)
  check(
    'T025',
    'Facility of another organization → identical 404',
    foreign.status === 404 && strip(foreign.body) === strip(missingFacility.body) && isStatus(ownFO, 'ROUTE_CANDIDATE', []),
    `FO (another organization, with a reviewed Dubai version its own members read as ${show(ownFO)}): to this organization's registrant ${foreign.status}, byte-identical to a missing facility`,
  )
  const k7Facility = verdictOf(planted(baseFD, (f) => (f.version.facilityId = FB.id)))
  check(
    'T026',
    'Version view of another facility → 409 (K7)',
    k7Facility === 'K7',
    `FD's facts with the version view naming facility FB: ${k7Facility} (INTEGRITY_CONFLICT)`,
  )
  const absentFn = await prisma.$transaction((tx) => selectRouteCandidateDetailOf(MISSING, DUBAI_ROUTE, 'SANDBOX', tx))
  check(
    'T027',
    'Facility absent in A2 → 404 with both grants',
    missingFacility.status === 404 && errorCode(missingFacility.body) === 'NOT_FOUND' && !absentFn.ok && absentFn.code === 'NOT_FOUND',
    `a facility id A2 does not hold, asked by the registrant (both grants in its own organization): ${missingFacility.status} ${errorCode(missingFacility.body)}; the function: ${absentFn.ok ? 'a candidate' : absentFn.code}`,
  )
  const r5AMB = (await readScopeA91(FAMB, DUBAI_ROUTE, 'SANDBOX')).body
  const cAMB = await candidate(FAMB)
  const fnAMB = await fn(FAMB)
  check(
    'T028',
    'Two current A2 profiles fit → 409 (K11)',
    VAMB.currentUsability === 'USABLE_FOR_LATER_CONFORMANCE' && (r5AMB?.latestVersion?.blockingReasons ?? []).includes('REGULATORY_PROFILE_AMBIGUOUS') && cAMB.status === 409 && errorCode(cAMB.body) === 'INTEGRITY_CONFLICT' &&
      !fnAMB.ok && (fnAMB as any).check === 'K11',
    `FAMB was usable when reviewed; with a second ACTIVE Dubai profile A9.1 reports [${r5AMB?.latestVersion?.blockingReasons}]; A9.2 answers ${cAMB.status} ${errorCode(cAMB.body)} (check ${(fnAMB as any).check})`,
  )
  const cFT = await candidate(FT)
  const cFTYBefore = await candidate(FTY)
  const closeFTY = await api('PATCH', `/api/facility-regulatory-profiles/${FTY.profiles[0]}`, { effectiveTo: yesterday }, asAdmin)
  const r5FTY = (await readScopeA91(FTY, DUBAI_ROUTE, 'SANDBOX')).body
  const cFTY = await candidate(FTY)
  check(
    'T029',
    'A2 end date inclusive, from A9.1 facts',
    VT.currentUsability === 'USABLE_FOR_LATER_CONFORMANCE' && isStatus(cFT, 'ROUTE_CANDIDATE', []) && isStatus(cFTYBefore, 'ROUTE_CANDIDATE', []) && closeFTY.status === 200 &&
      same(r5FTY?.latestVersion?.blockingReasons, ['REGULATORY_PROFILE_NOT_CURRENT']) && isStatus(cFTY, 'NOT_SELECTABLE', ['REGULATORY_SCOPE_CHANGED']),
    `a bound profile ending today (${today}): ${show(cFT)}; a bound profile closed through A2 to end yesterday (${closeFTY.status}): A9.1 [${r5FTY?.latestVersion?.blockingReasons}] → A9.2 ${show(cFTY)}`,
  )
  // Raw HTTP for header and body cases (fetch refuses a body on GET and owns the Host header).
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
          routeBodies.push({ method, path, status: res.statusCode ?? 0, body: parsed })
          resolve({ status: res.statusCode ?? 0, body: parsed })
        })
      })
      req.on('error', reject)
      if (body !== undefined) req.write(body)
      req.end()
    })
  const fdPath = C(FD, DUBAI_ROUTE, 'SANDBOX')
  const plain30 = await rawHttp('GET', fdPath, { Cookie: REG.cookie })
  const headerVariants: Record<string, string>[] = [
    { Host: 'payer.example', 'Accept-Language': 'ar-AE' },
    { 'X-Forwarded-Host': 'dhpo.example', 'X-Forwarded-For': '203.0.113.9', Referer: 'https://shafafiya.example/' },
    { Origin: 'https://riayati.example', 'Accept-Language': 'en-US', 'User-Agent': 'NorthernEmirates/1.0' },
  ]
  const varied30 = [] as { status: number; body: any }[]
  for (const h of headerVariants) varied30.push(await rawHttp('GET', fdPath, { Cookie: REG.cookie, ...h }))
  const query30 = await rawHttp('GET', `${fdPath}?environment=PRODUCTION`, { Cookie: REG.cookie })
  const body30 = await rawHttp('GET', fdPath, { Cookie: REG.cookie, 'Content-Type': 'application/json' }, JSON.stringify({ routeType: SYNTHETIC_ROUTE }))
  check(
    'T030',
    'No inference from headers; query or body → 400',
    isStatus(plain30, 'ROUTE_CANDIDATE', []) && varied30.every((r) => r.status === 200 && stable(r.body) === stable(plain30.body)) && validationRefusal(query30) && validationRefusal(body30),
    `${varied30.length} requests with other Host, Accept-Language, forwarding, Referer, Origin and User-Agent headers answer exactly the plain request's ${show(plain30)}; a query string ${query30.status} ${errorCode(query30.body)}; a body ${body30.status} ${errorCode(body30.body)}`,
  )

  // ---------------------------------------------------------------- 04: A9.1 ownership (T031–T040)
  section('04 A9.1 ownership: A9.1 read only through its two transaction-aware readers, no authorization in the exported function, every A9.1 state mapped, supports() exactly S1–S9, the exact latest version and fingerprint, a broken history refused')
  const serviceCode = committedCode(`${MODULE_DIR}/route.service.ts`)
  const routeCode = committedCode(`${MODULE_DIR}/route.route.ts`)
  const productionFiles = committedProductionCodeOf(['backend/src']).files.filter((f) => !f.startsWith('backend/src/integration/'))
  const serviceImporters = productionFiles.filter((f) => /claims-exchange-route\/route\.service\.ts'|from '\.\/route\.service\.ts'/.test(committedCode(f)))
  const fnOnCallerTx = await prisma.$transaction(async (tx) => ({ result: await selectRouteCandidateOf(FD.id, DUBAI_ROUTE, 'SANDBOX', tx), at: await txInstant(tx) }))
  check(
    'T031',
    'A9.1 via its readers on the caller tx; no authz',
    /import \{ getProfileScopeOn, getProfileVersionOn \} from '\.\.\/claims-exchange-profile\/claims-exchange-profile\.service\.ts'/.test(serviceCode) &&
      !/requireMemberPermission|getEffectivePermissions|requireOrganizationPermission|auth\.api|PERMISSION/.test(serviceCode) && same(serviceImporters, [`${MODULE_DIR}/route.route.ts`]) &&
      /\.get\('\/:facilityId\/claims-exchange-route-candidates\/:routeType\/:environment', canReadFacility, canReadProfile, async/.test(routeCode) &&
      fnOnCallerTx.result.ok && fnOnCallerTx.result.value.evaluatedAt === fnOnCallerTx.at,
    `the service imports exactly getProfileScopeOn and getProfileVersionOn from A9.1 and performs no authorization; its only production importer is the A9.2 route, which calls it after both permission checks; called on a caller's transaction it answers that transaction's own instant (${fnOnCallerTx.result.ok ? fnOnCallerTx.result.value.evaluatedAt : 'refused'} = ${fnOnCallerTx.at})`,
  )
  const rawQueries = [...moduleProduction.matchAll(/\$(queryRaw|executeRaw)(Unsafe)?\b/g)].length
  const forbiddenImports = moduleProductionAll.files.flatMap((f) => [...committedCode(f).matchAll(/from '([^']+)'/g)].map((m) => `${f.split('/').pop()}:${m[1]}`)).filter((x) => /claims-exchange-profile\/.*\.(repository|reducer|usability|regulatory|fingerprint)\.ts|repository\.ts'?$/.test(x) && !/facility\/facility\.repository\.ts$/.test(x))
  check(
    'T032',
    'No raw owner query; no A9.1 reducer or repository',
    rawQueries === 1 && /\$queryRaw<\{ at: string \}\[\]>\(\s*Prisma\.sql`SELECT to_char\(transaction_timestamp\(\) AT TIME ZONE 'UTC'/.test(serviceCode) &&
      !/facilities|facility_regulatory_profiles|claims_exchange_profile_/.test(moduleProduction) && !/\b(deriveScope|evaluateUsability|selectForRoute|fitsRoute)\b/.test(moduleProduction) && forbiddenImports.length === 0,
    `A9.2 code holds ${rawQueries} raw statement, the snapshot's transaction_timestamp(), and names no A2 or A9.1 table; it imports none of deriveScope, evaluateUsability, selectForRoute, fitsRoute or any A9.1 repository${forbiddenImports.length ? ` — FOUND ${forbiddenImports.join(', ')}` : ''} (A2's own findFacilityById is the one owner reader it uses)`,
  )
  const cFP = await candidate(FP)
  check('T033', 'Pending → NOT_SELECTABLE [PROFILE_NOT_REVIEWED]', isStatus(cFP, 'NOT_SELECTABLE', ['PROFILE_NOT_REVIEWED']) && cFP.body?.profileVersionId === VP.versionId, `FP (registered, not reviewed): ${show(cFP)}`)
  const cFR = await candidate(FR)
  check('T034', 'Returned → [PROFILE_RETURNED] only', isStatus(cFR, 'NOT_SELECTABLE', ['PROFILE_RETURNED']) && VR.state === 'CONFIGURATION_RETURNED', `FR (returned for EVIDENCE_INCOMPLETE): ${show(cFR)} — not PROFILE_NOT_REVIEWED`)
  const cFSU = await candidate(FSU)
  check('T035', 'Suspended → [PROFILE_SUSPENDED] only', isStatus(cFSU, 'NOT_SELECTABLE', ['PROFILE_SUSPENDED']) && VSU.state === 'CONFIGURATION_SUSPENDED', `FSU (reviewed, then suspended): ${show(cFSU)} — neither PROFILE_NOT_REVIEWED nor PROFILE_RETURNED`)
  // supports(): S1–S9 on real candidates and on every malformed variant.
  const dubai = adapterFor(DUBAI_ROUTE)
  const synth = adapterFor(SYNTHETIC_ROUTE)
  const dubaiCandidate = Object.freeze(clone(cFD.body))
  const synthCandidate = Object.freeze(clone(cFS.body))
  const variant = (base: any, mutate: (c: any) => void) => {
    const c = clone(base)
    mutate(c)
    return Object.freeze(c)
  }
  const malformed: [string, unknown][] = [
    ['CONFIGURATION_ONLY', cFDP.body], ['NOT_SELECTABLE', cFP.body], ['missing key', variant(dubaiCandidate, (c) => delete c.regulatoryProfileId)], ['extra key', variant(dubaiCandidate, (c) => (c.ready = true))],
    ['null key', variant(dubaiCandidate, (c) => (c.profileVersionId = null))], ['bad uuid', variant(dubaiCandidate, (c) => (c.facilityId = c.facilityId.toUpperCase()))],
    ['bad fingerprint', variant(dubaiCandidate, (c) => (c.profileFingerprintSha256 = c.profileFingerprintSha256.slice(1)))], ['bad timestamp', variant(dubaiCandidate, (c) => (c.evaluatedAt = '2026-02-30T00:00:00.000Z'))],
    ['unknown contract', variant(dubaiCandidate, (c) => (c.contractVersion = 'A9-ROUTE-SELECT-2'))], ['non-empty reasons', variant(dubaiCandidate, (c) => (c.reasons = ['PROFILE_ABSENT']))],
    ['transportAuthorized true', variant(dubaiCandidate, (c) => (c.transportAuthorized = true))], ["transportAuthorized 'false'", variant(dubaiCandidate, (c) => (c.transportAuthorized = 'false'))],
    ['PRODUCTION candidate', variant(dubaiCandidate, (c) => (c.environment = 'PRODUCTION'))], ['null', null], ['string', 'ROUTE_CANDIDATE'], ['array', [dubaiCandidate]], ['number', 1],
  ]
  const hostile = new Proxy({}, { ownKeys: () => { throw new Error('hostile') }, get: () => { throw new Error('hostile') } })
  const supportsSafe = (adapter: typeof dubai, value: unknown) => {
    try {
      return adapter.supports(value as any)
    } catch {
      return 'THREW'
    }
  }
  const malformedAnswers = malformed.map(([label, value]) => [label, supportsSafe(dubai, value)] as const)
  const repeated = new Set(Array.from({ length: 100 }, () => `${dubai.supports(dubaiCandidate)}${synth.supports(synthCandidate)}${dubai.supports(synthCandidate)}`))
  const keysOfCandidate = Object.keys(cFD.body ?? {})
  check(
    'T036',
    'Reviewed is internal; supports() exactly S1–S9',
    dubai.supports(dubaiCandidate) === true && synth.supports(synthCandidate) === true && dubai.supports(synthCandidate) === false && synth.supports(dubaiCandidate) === false &&
      malformedAnswers.every(([, answer]) => answer === false) && supportsSafe(dubai, hostile) === false && supportsSafe(synth, hostile) === false && same(repeated, new Set(['truetruefalse'])) &&
      stable(dubaiCandidate) === stable(cFD.body) && same(keysOfCandidate, PACKET.keys) && cFD.body?.transportAuthorized === false && !keysOfCandidate.some((k) => /approv|onboard|ready|certif|send|transmit(?!.*Authorized)/i.test(k)),
    `the Dubai descriptor accepts the real Dubai SANDBOX candidate and the synthetic descriptor the real synthetic one; each refuses the other's; false for ${malformedAnswers.map(([l]) => l).join(', ')} and a hostile proxy, never throwing; 100 repetitions give the same answers and the frozen inputs are unchanged; the candidate carries transportAuthorized false and no approval or onboarding field`,
  )
  const versionsOf = [[cFD, r5FD], [cFDP, r5FDP]] as const
  const r5Of = async (f: Facility, r = DUBAI_ROUTE, e = 'SANDBOX') => (await readScopeA91(f, r, e)).body
  const pairs37 = [...versionsOf, [cFS, await r5Of(FS, SYNTHETIC_ROUTE, 'SYNTHETIC')], [cFP, await r5Of(FP)], [cFR, await r5Of(FR)], [cFSU, await r5Of(FSU)]] as const
  check(
    'T037',
    'profileVersionId = A9.1 latestVersion.versionId',
    pairs37.every(([c, r5]) => c.body?.profileVersionId === r5?.latestVersion?.versionId && typeof c.body?.profileVersionId === 'string'),
    `for ${pairs37.length} scopes (reviewed, production, synthetic, pending, returned, suspended) the candidate's version is exactly A9.1's latest version of that scope`,
  )
  const storedFingerprints = await prisma.$queryRawUnsafe<{ id: string; f: string }[]>(
    `SELECT id::text, configuration_fingerprint_sha256 AS f FROM ${VERSIONS} WHERE id = ANY($1::uuid[])`,
    pairs37.map(([c]) => c.body?.profileVersionId),
  )
  check(
    'T038',
    'Fingerprint = A9.1 fingerprint, byte for byte',
    pairs37.every(([c, r5]) => c.body?.profileFingerprintSha256 === r5?.latestVersion?.configurationFingerprintSha256 && storedFingerprints.some((s) => s.id === c.body?.profileVersionId && s.f === c.body?.profileFingerprintSha256)),
    `each of the ${pairs37.length} fingerprints equals A9.1's published fingerprint and the stored one exactly (e.g. ${String(cFD.body?.profileFingerprintSha256).slice(0, 16)}…)`,
  )
  // Direct A9.1 rows for planted histories (always rolled back), with their true fingerprint unless a field is forged.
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
    evidenceRetrievedOn: String(row.evidence_retrieved_on),
    evidenceChecksumSha256: row.evidence_checksum_sha256,
    evidenceValidUntil: row.evidence_valid_until === null ? null : String(row.evidence_valid_until),
    supersedesVersionId: row.supersedes_version_id,
  })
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
  const fsuSeq = await lastSequence(FSU)
  const control39 = await plantedRead(async (tx) => {
    const v = directVersion(FSU, { supersedes_version_id: VSU.versionId })
    await versionInsert(tx, v)
    await eventInsert(tx, registerOf(v, { sequence: fsuSeq + 1 }))
  }, onTx(FSU))
  const wrongFirst = await plantedRead(async (tx) => {
    const v = directVersion(FSU, { supersedes_version_id: VSU.versionId })
    await versionInsert(tx, v)
    await eventInsert(tx, { ...registerOf(v, { sequence: fsuSeq + 1 }), event_code: 'SUSPEND_CONFIGURATION', prior_event_id: lastEventOf(VSU), reason_code: 'SECURITY_CONCERN' })
  }, onTx(FSU))
  const sequenceGap = await plantedRead(async (tx) => {
    const v = directVersion(FSU, { supersedes_version_id: VSU.versionId })
    await versionInsert(tx, v)
    await eventInsert(tx, registerOf(v, { sequence: fsuSeq + 5 }))
  }, onTx(FSU))
  const ownerRefusal = (r: { value?: any; error: string }) => r.error === '' && r.value?.ok === false && r.value.code === 'INTEGRITY_CONFLICT' && r.value.check === 'OWNER_REFUSAL'
  check(
    'T039',
    'Broken A9.1 history → 409; no candidate',
    plantedIs(control39, 'NOT_SELECTABLE', ['PROFILE_NOT_REVIEWED']) && ownerRefusal(wrongFirst) && ownerRefusal(sequenceGap) && isStatus(await candidate(FSU), 'NOT_SELECTABLE', ['PROFILE_SUSPENDED']),
    `a correctly planted successor of FSU reads ${plantedShow(control39)} (the control); a planted successor whose first event is a suspension → ${plantedShow(wrongFirst)}; a REGISTER numbered ${fsuSeq + 5} after ${fsuSeq} → ${plantedShow(sequenceGap)}; A9.1 refuses INTEGRITY and A9.2 answers 409, never a candidate; all rolled back`,
  )
  const cFRC = await candidate(FRC)
  const r5FRC = (await readScopeA91(FRC, DUBAI_ROUTE, 'SANDBOX')).body
  const laterRecorded = await plantedRead((tx) => tx.$executeRawUnsafe(`UPDATE ${VERSIONS} SET recorded_at = now() + interval '1 day' WHERE id = $1::uuid`, VRC1.versionId), onTx(FRC))
  check(
    'T040',
    'No latest-by-timestamp fallback',
    isStatus(cFRC, 'ROUTE_CANDIDATE', []) && cFRC.body?.profileVersionId === VRC3.versionId && (r5FRC?.chain ?? []).length === 3 && laterRecorded.error === '' &&
      ((laterRecorded.value as any)?.ok ? (laterRecorded.value as any).value.profileVersionId === VRC3.versionId : (laterRecorded.value as any)?.code === 'INTEGRITY_CONFLICT'),
    `in FRC's chain of three (returned, returned, reviewed) the candidate is the latest, ${String(cFRC.body?.profileVersionId).slice(0, 8)}… (${show(cFRC)}); with the first, terminal version planted as recorded a day later (rolled back): ${plantedShow(laterRecorded)} — the older version never wins`,
  )

  // ---------------------------------------------------------------- 05: current usability (T041–T050)
  section('05 Current usability: expired evidence and its inclusive boundary, custody, regulatory change, one snapshot, A9.1 history untouched by reads, missing configuration never guessed, the three constants (K3)')
  const fe2Seq = await lastSequence(FE2)
  let plantedExpiredId = ''
  const expired = await plantedRead(async (tx) => {
    const v = directVersion(FE2, { supersedes_version_id: VE2.versionId, evidence_retrieved_on: shiftDay(today, -10), evidence_valid_until: yesterday })
    const registerId = randomUUID()
    await versionInsert(tx, v)
    await eventInsert(tx, registerOf(v, { id: registerId, sequence: fe2Seq + 1 }))
    await eventInsert(tx, { profile_version_id: v.id, ...scopeOf(v), sequence: fe2Seq + 2, event_code: 'REVIEW_CONFIGURATION', prior_event_id: registerId, decision_code: 'APPROVE_INTERNAL_CONFIGURATION', actor_user_id: REV.id, actor_membership_id: REV.membershipId })
    plantedExpiredId = v.id
  }, onTx(FE2))
  check(
    'T041',
    'Expired evidence → [EVIDENCE_EXPIRED]',
    plantedIs(expired, 'NOT_SELECTABLE', ['EVIDENCE_EXPIRED']) && (expired.value as any)?.value?.profileVersionId === plantedExpiredId,
    `a reviewed successor of FE2 whose evidence was valid until yesterday (planted with its true fingerprint, rolled back): ${plantedShow(expired)}, from A9.1's EVIDENCE_EXPIRED`,
  )
  const cFE = await candidate(FE)
  check(
    'T042',
    'Expiry boundary inclusive, from A9.1',
    VE.currentUsability === 'USABLE_FOR_LATER_CONFORMANCE' && isStatus(cFE, 'ROUTE_CANDIDATE', []) && plantedIs(expired, 'NOT_SELECTABLE', ['EVIDENCE_EXPIRED']),
    `evidence valid until today (${today}): ${show(cFE)}; valid until yesterday: EVIDENCE_EXPIRED (T041)`,
  )
  const cFCBefore = await candidate(FC)
  await removeRole(CUS.membershipId)
  const cFCRoleless = await candidate(FC)
  await restoreAdmin(CUS.membershipId)
  const cFCAfter = await candidate(FC)
  check(
    'T043',
    'Invalid custody → [CUSTODY_NOT_ELIGIBLE]',
    isStatus(cFCBefore, 'ROUTE_CANDIDATE', []) && isStatus(cFCRoleless, 'NOT_SELECTABLE', ['CUSTODY_NOT_ELIGIBLE']) && isStatus(cFCAfter, 'ROUTE_CANDIDATE', []),
    `FC with its custodian CUS: ${show(cFCBefore)}; CUS's role removed: ${show(cFCRoleless)}; restored: ${show(cFCAfter)}`,
  )
  const membershipGone = await plantedRead((tx) => tx.$executeRawUnsafe(`DELETE FROM organization_memberships WHERE id = $1::uuid`, CUS.membershipId), onTx(FC))
  check(
    'T044',
    'Custodian membership removed → CUSTODY_NOT_ELIGIBLE',
    plantedIs(membershipGone, 'NOT_SELECTABLE', ['CUSTODY_NOT_ELIGIBLE']) && isStatus(await candidate(FC), 'ROUTE_CANDIDATE', []),
    `FC with CUS's membership deleted (keys off, rolled back): ${plantedShow(membershipGone)}; after the rollback a candidate again`,
  )
  check(
    'T045',
    'Regulatory scope changed → [REGULATORY_SCOPE_CHANGED]',
    isStatus(cFTY, 'NOT_SELECTABLE', ['REGULATORY_SCOPE_CHANGED']) && plantedIs(jurisdictionAway, 'NOT_SELECTABLE', ['REGULATORY_SCOPE_CHANGED']) && plantedIs(authorityAway, 'NOT_SELECTABLE', ['REGULATORY_SCOPE_CHANGED']),
    `a bound profile closed through A2 (T029), a jurisdiction and an authority changed (T021, T022): each A9.1 REGULATORY_PROFILE_NOT_CURRENT → REGULATORY_SCOPE_CHANGED`,
  )
  const oneSnapshot = await withReadSnapshot(undefined, async (tx) => {
    const scope = await getProfileScopeOn(FD.id, DUBAI_ROUTE, 'SANDBOX', tx)
    const version = await getProfileVersionOn(FD.id, VD.versionId, tx)
    const selected = await selectRouteCandidateOf(FD.id, DUBAI_ROUTE, 'SANDBOX', tx)
    return { scope: scope.ok ? (scope.value as any).evaluatedOn : null, version: version.ok ? (version.value as any).evaluatedOn : null, at: selected.ok ? selected.value.evaluatedAt : null, tx: await txInstant(tx) }
  })
  check(
    'T046',
    'evaluatedAt date = both views\' evaluatedOn',
    oneSnapshot.at !== null && oneSnapshot.at === oneSnapshot.tx && oneSnapshot.at.slice(0, 10) === oneSnapshot.scope && oneSnapshot.scope === oneSnapshot.version && String(cFD.body?.evaluatedAt).slice(0, 10) === r5FD?.evaluatedOn,
    `in one snapshot A9.1's scope and version views read evaluatedOn ${oneSnapshot.scope}/${oneSnapshot.version} and the selection's evaluatedAt is ${oneSnapshot.at}, the snapshot's own instant (K8)`,
  )
  const a91Hash = async () =>
    (await prisma.$queryRawUnsafe<{ h: string }[]>(
      `SELECT md5(coalesce((SELECT string_agg(md5(v::text), '' ORDER BY v.id) FROM ${VERSIONS} v), '') || coalesce((SELECT string_agg(md5(e::text), '' ORDER BY e.id) FROM ${EVENTS} e), '')) AS h`,
    ))[0].h
  const allScopes: [Facility, string, string][] = [
    [FD, DUBAI_ROUTE, 'SANDBOX'], [FD, DUBAI_ROUTE, 'PRODUCTION'], [FS, SYNTHETIC_ROUTE, 'SYNTHETIC'], [FB, DUBAI_ROUTE, 'SANDBOX'], [FP, DUBAI_ROUTE, 'SANDBOX'], [FPP, DUBAI_ROUTE, 'PRODUCTION'],
    [FR, DUBAI_ROUTE, 'SANDBOX'], [FSU, DUBAI_ROUTE, 'SANDBOX'], [FRC, DUBAI_ROUTE, 'SANDBOX'], [FE, DUBAI_ROUTE, 'SANDBOX'], [FC, DUBAI_ROUTE, 'SANDBOX'], [FTY, DUBAI_ROUTE, 'SANDBOX'], [FAMB, DUBAI_ROUTE, 'SANDBOX'],
  ]
  const auditCount = async () => prisma.auditEvent.count()
  const a91Before47 = await a91Hash()
  const auditBefore47 = await auditCount()
  for (const [f, r, e] of allScopes) {
    await candidate(f, r, e)
    await candidate(f, r, e, VW.who)
    await fn(f, r, e)
  }
  const a91After47 = await a91Hash()
  check(
    'T047',
    'A9.1 versions, events, fingerprints unchanged by reads',
    a91Before47 === a91After47 && (await auditCount()) === auditBefore47,
    `${allScopes.length * 3} A9.2 reads (HTTP by a member and a Viewer, and the function) across ${allScopes.length} scopes: every A9.1 version and event row hashes exactly as before (${a91Before47.slice(0, 12)}…), fingerprints included; no audit row written`,
  )
  const cFB = await candidate(FB)
  const r5FB = (await readScopeA91(FB, DUBAI_ROUTE, 'SANDBOX')).body
  check(
    'T048',
    'Missing configuration → [PROFILE_ABSENT], nulls',
    isStatus(cFB, 'NOT_SELECTABLE', ['PROFILE_ABSENT']) && cFB.body?.profileVersionId === null && cFB.body?.profileFingerprintSha256 === null && cFB.body?.regulatoryProfileId === null && r5FB?.scopeState === 'NO_CONFIGURATION',
    `FB has no configuration (A9.1 ${r5FB?.scopeState}): ${show(cFB)} with profileVersionId, profileFingerprintSha256 and regulatoryProfileId all null`,
  )
  const k3 = (field: string, value: string) => [verdictOf(planted(baseFD, (f) => (f.scope[field] = value))), verdictOf(planted(baseFD, (f) => (f.version[field] = value)))]
  const k3Credential = k3('credentialValidity', 'VALID')
  check(
    'T049',
    'credentialValidity not NOT_ESTABLISHED → 409 (K3)',
    same(k3Credential, ['K3', 'K3']) && !keysOfCandidate.some((k) => /credential/i.test(k)),
    `credentialValidity planted as VALID in the scope view → ${k3Credential[0]}, in the version view → ${k3Credential[1]}; the candidate has no credential field`,
  )
  const k3Onboarding = k3('externalOnboarding', 'ESTABLISHED')
  check(
    'T050',
    'externalOnboarding not NOT_ESTABLISHED → 409 (K3)',
    same(k3Onboarding, ['K3', 'K3']) && !keysOfCandidate.some((k) => /onboard/i.test(k)),
    `externalOnboarding planted as ESTABLISHED in the scope view → ${k3Onboarding[0]}, in the version view → ${k3Onboarding[1]}; the candidate has no onboarding field`,
  )

  // ---------------------------------------------------------------- 06: pure selector and determinism (T051–T060)
  section('06 Pure selector and determinism: byte-identical for identical facts, timestamp-aware across snapshots, A9.1\'s authoritative chain order (K5), one candidate per scope, every cross-view and state contradiction refused (K2, K6–K9), the exact key set, no clock and no I/O')
  const thousand = new Set(Array.from({ length: 1000 }, () => JSON.stringify(selectCandidate(clone(baseFD) as any))))
  const separate: { body: any; before: string; after: string }[] = []
  for (let i = 0; i < 5; i += 1) {
    const before = await dbClock()
    const res = await candidate(FD)
    separate.push({ body: res.body, before, after: await dbClock() })
  }
  const fnSeparate: { value: any; at: string }[] = []
  for (let i = 0; i < 5; i += 1) fnSeparate.push(await prisma.$transaction(async (tx) => ({ value: await selectRouteCandidateOf(FD.id, DUBAI_ROUTE, 'SANDBOX', tx), at: await txInstant(tx) })))
  const isoUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
  check(
    'T051',
    'Timestamp-aware determinism',
    thousand.size === 1 && separate.every((s) => stable(s.body) === stable(separate[0].body) && isoUtc.test(s.body?.evaluatedAt) && s.before <= s.body.evaluatedAt && s.body.evaluatedAt <= s.after) &&
      fnSeparate.every((s) => s.value.ok && stable(s.value.value) === stable(separate[0].body) && s.value.value.evaluatedAt === s.at),
    `1,000 evaluations of FD's fixed facts and instant are byte-identical; 5 HTTP calls equal on every field but evaluatedAt, each evaluatedAt ISO UTC and inside the database clock window of its own call (e.g. ${separate[0].before} ≤ ${separate[0].body?.evaluatedAt} ≤ ${separate[0].after}); 5 function calls equal them and each carries its own transaction's instant`,
  )
  const baseFRC = await factsOf(FRC, DUBAI_ROUTE, 'SANDBOX')
  const sameHistory = new Set(Array.from({ length: 50 }, () => JSON.stringify(selectCandidate(clone(baseFRC) as any))))
  const k5Cases: [string, Facts][] = [
    ['non-increasing sequence', planted(baseFRC, (f) => (f.scope.chain[1].sequenceOfRegister = f.scope.chain[0].sequenceOfRegister))],
    ['reversed order', planted(baseFRC, (f) => (f.scope.chain = [f.scope.chain[1], f.scope.chain[0], f.scope.chain[2]]))],
    ['repeated version id', planted(baseFRC, (f) => (f.scope.chain[1].versionId = f.scope.chain[0].versionId))],
    ['latest not last', planted(baseFRC, (f) => (f.scope.chain = [f.scope.chain[2], f.scope.chain[0], f.scope.chain[1]]))],
    ['non-terminal earlier entry', planted(baseFRC, (f) => (f.scope.chain[0].state = 'CONFIGURATION_REVIEWED'))],
    ['predecessor not previous entry', planted(baseFRC, (f) => (f.version.supersedesVersionId = f.scope.chain[0].versionId))],
  ]
  const k5Verdicts = k5Cases.map(([label, facts]) => [label, verdictOf(facts)] as const)
  const permuted = JSON.stringify(selectCandidate({ ...baseFRC, scope: reverseKeys(baseFRC.scope), version: reverseKeys(baseFRC.version) } as any))
  const orderFacts = withDisposition(baseFD, 'CONFIGURATION_SUSPENDED', 'NOT_USABLE', ['SUSPENDED', 'EVIDENCE_EXPIRED', 'CUSTODY_INVALID', 'REGULATORY_PROFILE_NOT_CURRENT'])
  const orderOut = selectCandidate(orderFacts as any)
  const cFPP = await candidate(FPP, DUBAI_ROUTE, 'PRODUCTION')
  check(
    'T052',
    'Authoritative order (K5); fixed reason order',
    sameHistory.size === 1 && same(baseFRC.scope.chain.map((c: any) => c.versionId), [VRC1.versionId, VRC2.versionId, VRC3.versionId]) && k5Verdicts.every(([, v]) => v === 'K5') && permuted === [...sameHistory][0] &&
      orderOut.ok && same(orderOut.value.reasons, ['PROFILE_SUSPENDED', 'EVIDENCE_EXPIRED', 'CUSTODY_NOT_ELIGIBLE', 'REGULATORY_SCOPE_CHANGED']) && isStatus(cFPP, 'NOT_SELECTABLE', ['PROFILE_NOT_REVIEWED', 'TRANSPORT_GATE_NOT_ESTABLISHED']),
    `FRC's ordered history (3 versions in A9.1's order) gives one selection 50 times; ${k5Verdicts.map(([l, v]) => `${l} → ${v}`).join('; ')}; A9.1's JSON objects with reversed key order give the identical bytes; four blocking reasons come out as [${orderOut.ok ? orderOut.value.reasons : '—'}] and a pending production scope as [${cFPP.body?.reasons}], in the fixed order`,
  )
  const listPath = await get(`/api/facilities/${FD.id}/claims-exchange-route-candidates`, REG.who)
  const listRoute = await get(`/api/facilities/${FD.id}/claims-exchange-route-candidates/${DUBAI_ROUTE}`, REG.who)
  const okBodies = routeBodies.filter((b) => b.status === 200)
  check(
    'T053',
    'At most one candidate per scope',
    okBodies.length > 20 && okBodies.every((b) => b.body !== null && typeof b.body === 'object' && !Array.isArray(b.body) && candidateStatuses.includes(b.body.status)) && listPath.status === 404 && listRoute.status === 404,
    `all ${okBodies.length} successful A9.2 answers so far are one candidate object for one scope, never a list; there is no list of candidates per facility (${listPath.status}) or per route (${listRoute.status})`,
  )
  const k54: [string, (f: Facts) => void, string][] = [
    ['version id', (f) => (f.version.versionId = randomUUID()), 'K7'],
    ['fingerprint', (f) => (f.version.configurationFingerprintSha256 = 'f'.repeat(64)), 'K7'],
    ['facility', (f) => (f.version.facilityId = FS.id), 'K7'],
    ['route', (f) => (f.version.routeType = SYNTHETIC_ROUTE), 'K7'],
    ['environment', (f) => (f.version.environment = 'PRODUCTION'), 'K7'],
    ['state', (f) => (f.version.state = 'CONFIGURATION_PENDING'), 'K7'],
    ['usability', (f) => (f.version.currentUsability = 'NOT_USABLE'), 'K8'],
    ['blocking reasons', (f) => (f.version.blockingReasons = ['SUSPENDED']), 'K8'],
    ['evaluatedOn', (f) => (f.version.evaluatedOn = shiftDay(f.version.evaluatedOn, -1)), 'K8'],
    ['evaluatedAt day', (f) => (f.evaluatedAt = `${shiftDay(f.evaluatedAt.slice(0, 10), 1)}${f.evaluatedAt.slice(10)}`), 'K8'],
    ['scope facility', (f) => (f.scope.facilityId = FS.id), 'K6'],
    ['scope route', (f) => (f.scope.routeType = SYNTHETIC_ROUTE), 'K6'],
    ['scope environment', (f) => (f.scope.environment = 'PRODUCTION'), 'K6'],
  ]
  const k54Verdicts = k54.map(([label, mutate, expected]) => ({ label, expected, got: verdictOf(planted(baseFD, mutate)) }))
  check(
    'T054',
    'Cross-view contradictions → 409 (K6–K8)',
    k54Verdicts.every((v) => v.got === v.expected),
    k54Verdicts.map((v) => `${v.label} → ${v.got}${v.got === v.expected ? '' : ` (expected ${v.expected})`}`).join('; '),
  )
  const k55: [string, Facts, string][] = [
    ['unknown scope state', planted(baseFD, (f) => (f.scope.scopeState = 'CONFIGURATION_LIVE')), 'K2'],
    ['unknown version state', planted(baseFD, (f) => (f.version.state = 'CONFIGURATION_LIVE')), 'K2'],
    ['usable but PENDING', withDisposition(baseFD, 'CONFIGURATION_PENDING', 'USABLE_FOR_LATER_CONFORMANCE', []), 'K9'],
    ['PENDING without NOT_REVIEWED', withDisposition(baseFD, 'CONFIGURATION_PENDING', 'NOT_USABLE', ['EVIDENCE_EXPIRED']), 'K9'],
    ['RETURNED without RETURNED', withDisposition(baseFD, 'CONFIGURATION_RETURNED', 'NOT_USABLE', ['EVIDENCE_EXPIRED']), 'K9'],
    ['SUSPENDED without SUSPENDED', withDisposition(baseFD, 'CONFIGURATION_SUSPENDED', 'NOT_USABLE', ['EVIDENCE_EXPIRED']), 'K9'],
  ]
  const k55Verdicts = k55.map(([label, facts, expected]) => ({ label, expected, got: verdictOf(facts) }))
  check(
    'T055',
    'Unknown or inconsistent state → 409 (K2, K9)',
    k55Verdicts.every((v) => v.got === v.expected),
    k55Verdicts.map((v) => `${v.label} → ${v.got}${v.got === v.expected ? '' : ` (expected ${v.expected})`}`).join('; '),
  )
  const k56: [string, Facts, string][] = [
    ['unknown usability', planted(baseFD, (f) => { f.scope.latestVersion.currentUsability = 'MAYBE'; f.version.currentUsability = 'MAYBE' }), 'K2'],
    ['unknown blocking reason', withDisposition(baseFD, 'CONFIGURATION_REVIEWED', 'NOT_USABLE', ['NEW_REASON']), 'K2'],
    ['duplicate reason', withDisposition(baseFD, 'CONFIGURATION_REVIEWED', 'NOT_USABLE', ['EVIDENCE_EXPIRED', 'EVIDENCE_EXPIRED']), 'K9'],
    ['out-of-order reasons', withDisposition(baseFD, 'CONFIGURATION_REVIEWED', 'NOT_USABLE', ['CUSTODY_INVALID', 'EVIDENCE_EXPIRED']), 'K9'],
    ['usable with reasons', withDisposition(baseFD, 'CONFIGURATION_REVIEWED', 'USABLE_FOR_LATER_CONFORMANCE', ['EVIDENCE_EXPIRED']), 'K9'],
    ['not usable without reasons', withDisposition(baseFD, 'CONFIGURATION_REVIEWED', 'NOT_USABLE', []), 'K9'],
  ]
  const k56Verdicts = k56.map(([label, facts, expected]) => ({ label, expected, got: verdictOf(facts) }))
  check(
    'T056',
    'Bad usability or reasons → 409 (K2, K9)',
    k56Verdicts.every((v) => v.got === v.expected),
    k56Verdicts.map((v) => `${v.label} → ${v.got}${v.got === v.expected ? '' : ` (expected ${v.expected})`}`).join('; '),
  )
  const keySets = new Set(okBodies.map((b) => Object.keys(b.body).join(',')))
  check(
    'T057',
    'Output key set exactly the §2 interface',
    keySets.size === 1 && [...keySets][0] === PACKET.keys.join(',') && same([...CANDIDATE_KEYS], PACKET.keys),
    `all ${okBodies.length} candidates carry exactly the ${PACKET.keys.length} keys of §2, in its order (${PACKET.keys.join(', ')}); no other key`,
  )
  const k3Transmission = k3('transmissionAuthority', 'GRANTED')
  check(
    'T058',
    'transportAuthorized false everywhere; K3 on grant',
    okBodies.every((b) => b.body.transportAuthorized === false) && same(k3Transmission, ['K3', 'K3']),
    `transportAuthorized is false in all ${okBodies.length} answers; transmissionAuthority planted as GRANTED in the scope view → ${k3Transmission[0]}, in the version view → ${k3Transmission[1]}`,
  )
  const pureCore = ['route.selector.ts', 'route.validation.ts', 'route.registry.ts', 'route.types.ts'].map((f) => committedCode(`${MODULE_DIR}/${f}`)).join('\n')
  check(
    'T059',
    'No clock in the pure core',
    pureCore.length > 0 && !/\bDate\b|performance|setTimeout|setInterval|setImmediate|queueMicrotask|hrtime|Math\.random|Intl\.|toLocale|process\./.test(pureCore),
    'the selector, validation, registry and types read no Date, performance counter, timer, randomness, locale or process state; the instant arrives as an input (the snapshot\'s transaction_timestamp())',
  )
  const importsOf = (file: string) => [...committedCode(`${MODULE_DIR}/${file}`).matchAll(/from '([^']+)'/g)].map((m) => m[1])
  const PURE_SOURCES = ['../claims-exchange-profile/claims-exchange-profile.types.ts', './route.types.ts', './route.validation.ts']
  const pureImports = ['route.selector.ts', 'route.validation.ts', 'route.types.ts', 'route.registry.ts'].flatMap(importsOf)
  check(
    'T060',
    'No I/O in the pure selector',
    pureImports.length > 0 && pureImports.every((s) => PURE_SOURCES.includes(s)) && !/prisma|await |async /.test(committedCode(`${MODULE_DIR}/route.selector.ts`)),
    `the selector, validation, registry and types import only ${[...new Set(pureImports)].join(', ')} (A9.1's vocabularies and A9.2's own types); no database, await or async`,
  )

  // ---------------------------------------------------------------- 07: runtime and API (T061–T070)
  section('07 Runtime and API: one READ ONLY REPEATABLE READ snapshot, no facility or Claim lock, no journal or audit, 401 before any lookup, both permissions required, identical 404, strict request, a safe 409, A9.1\'s routes unchanged')
  const snapshotFacts = await withReadSnapshot(undefined, async (tx) => ({
    iso: ((await tx.$queryRawUnsafe('SHOW transaction_isolation')) as any[])[0]?.transaction_isolation,
    ro: ((await tx.$queryRawUnsafe('SHOW transaction_read_only')) as any[])[0]?.transaction_read_only,
  }))
  let writeError = ''
  try {
    await withReadSnapshot(undefined, async (tx) => tx.$executeRawUnsafe('UPDATE facilities SET name = name WHERE false'))
  } catch (e) {
    writeError = String((e as Error).message ?? e)
  }
  check(
    'T061',
    'READ ONLY under REPEATABLE READ; write fails',
    /return withReadSnapshot\(undefined, \(tx\) => selectRouteCandidateDetailOf\(facilityId, routeType, environment, tx\)\)|const result = await withReadSnapshot\(undefined, \(tx\) => selectRouteCandidateDetailOf\(facilityId, routeType, environment, tx\)\)/.test(serviceCode) &&
      snapshotFacts.iso === 'repeatable read' && snapshotFacts.ro === 'on' && /read-only transaction/.test(writeError),
    `the HTTP selection runs in withReadSnapshot: isolation ${snapshotFacts.iso}, read only ${snapshotFacts.ro}; a write inside it fails (${writeError.match(/cannot execute \w+ in a read-only transaction/)?.[0] ?? writeError.slice(0, 60)})`,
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
  const facilityLock = await heldLock('SELECT id FROM facilities WHERE id = $1::uuid FOR UPDATE', [FD.id], () => candidate(FD))
  check(
    'T062',
    'No facility writer lock; FOR UPDATE does not block',
    facilityLock.res !== null && isStatus(facilityLock.res, 'ROUTE_CANDIDATE', []) && !/FOR UPDATE|FOR SHARE|lockRow|LOCK TABLE/i.test(moduleProduction),
    `while another transaction held FD's facility row FOR UPDATE (as A2 and A9.1 writers do), the read answered ${facilityLock.res ? show(facilityLock.res) : 'NOTHING (blocked)'} in ${facilityLock.ms} ms; A9.2 code takes no lock`,
  )
  const claimLock = await heldLock('LOCK TABLE claims IN EXCLUSIVE MODE', [], () => candidate(FD))
  check(
    'T063',
    'No Claim writer lock; a Claim lock does not block',
    claimLock.res !== null && isStatus(claimLock.res, 'ROUTE_CANDIDATE', []) && !/\bclaims?\b/i.test(moduleProduction.replace(/claims-exchange|ClaimsExchange|claimsExchange/g, '')),
    `while another transaction held the claims table in EXCLUSIVE mode (every Claim writer blocked), the read answered ${claimLock.res ? show(claimLock.res) : 'NOTHING (blocked)'} in ${claimLock.ms} ms; A9.2 code names no Claim`,
  )
  const auditBefore64 = await auditCount()
  const ownerBefore64 = await ownerDigest()
  const a91Before64 = await a91Hash()
  for (let i = 0; i < 10; i += 1) await candidate(FD)
  check(
    'T064',
    'No business journal or audit row on a GET',
    (await auditCount()) === auditBefore64 && same(await ownerDigest(), ownerBefore64) && (await a91Hash()) === a91Before64 && !/recordAuditEvent|audit/i.test(moduleProduction),
    `10 GETs: the audit table (${auditBefore64} rows), every earlier owner table and both A9.1 tables unchanged; A9.2 code records no audit or journal`,
  )
  const anon = [await get(C(FD, DUBAI_ROUTE, 'SANDBOX'), anonymous), await get(C(FO, DUBAI_ROUTE, 'SANDBOX'), anonymous), await get(C({ id: MISSING }, DUBAI_ROUTE, 'SANDBOX'), anonymous), await get(C(FD, 'NOT_A_ROUTE', 'LIVE'), anonymous)]
  check(
    'T065',
    'Unauthenticated → 401 before any lookup',
    anon.every((r) => r.status === 401 && errorCode(r.body) === 'UNAUTHENTICATED') && new Set(anon.map((r) => strip(r.body))).size === 1,
    `no session: an existing, a foreign and a missing facility and a malformed route each answer ${anon.map((r) => r.status).join('/')} with one identical body — nothing is looked up first`,
  )
  const grantSets: [string, string[]][] = [['integrationProfile.read only', ['integrationProfile.read']], ['facility.read only', ['facility.read']], ['neither', []], ['both', ['facility.read', 'integrationProfile.read']]]
  const dual: { label: string; a92: number; a91: number }[] = []
  for (const [label, codes] of grantSets) {
    await grantPartial(codes)
    dual.push({ label, a92: (await candidate(FD, DUBAI_ROUTE, 'SANDBOX', PT.who)).status, a91: (await readScopeA91(FD, DUBAI_ROUTE, 'SANDBOX', PT.who)).status })
  }
  const nr = await candidate(FD, DUBAI_ROUTE, 'SANDBOX', NR.who)
  const vw = await candidate(FD, DUBAI_ROUTE, 'SANDBOX', VW.who)
  check(
    'T066',
    'Both permissions required; A9.1 unchanged',
    same(dual.map((d) => d.a92), [403, 403, 403, 200]) && same(dual.map((d) => d.a91), [200, 403, 403, 200]) && nr.status === 403 && isStatus(vw, 'ROUTE_CANDIDATE', []),
    `A9.2 for ${dual.map((d) => `${d.label} ${d.a92}`).join(', ')}; A9.1's scope read for the same grants ${dual.map((d) => d.a91).join('/')} (integrationProfile.read alone, as before); a member without any role ${nr.status}; a Viewer (both grants) ${vw.status}`,
  )
  const foreign67 = await candidate(FO, DUBAI_ROUTE, 'SANDBOX', REV.who)
  check(
    'T067',
    'Foreign facility with both grants → identical 404',
    foreign67.status === 404 && strip(foreign67.body) === strip(missingFacility.body),
    `a member holding both grants in its own organization asking for FO: ${foreign67.status}, byte-identical to a missing facility`,
  )
  const strict68 = [
    await rawHttp('GET', `${fdPath}?x=1`, { Cookie: REG.cookie }),
    await rawHttp('GET', `${fdPath}?`, { Cookie: REG.cookie }),
    await rawHttp('GET', fdPath, { Cookie: REG.cookie, 'Content-Type': 'application/json' }, '{"environment":"PRODUCTION"}'),
    await candidate(FD, 'dubai', 'SANDBOX'),
    await candidate(FD, DUBAI_ROUTE, 'sandbox'),
    await candidate(FD, encodeURIComponent('DUBAI_DHPO_ECLAIMLINK/SANDBOX'), 'SANDBOX'),
  ]
  const emptyQueryOk = strict68[1].status === 200
  check(
    'T068',
    'Query, body or malformed segment → 400',
    [strict68[0], ...strict68.slice(2)].every(validationRefusal) && (emptyQueryOk || validationRefusal(strict68[1])),
    `a query parameter ${strict68[0].status}; a bare "?" ${strict68[1].status} (no parameter carried); a JSON body ${strict68[2].status}; a lowercase route ${strict68[3].status}; a lowercase environment ${strict68[4].status}; an encoded slash in the route ${strict68[5].status}; each refusal VALIDATION_ERROR with the fixed message`,
  )
  check(
    'T069',
    'Inconsistent owner state over HTTP → safe 409',
    cAMB.status === 409 && same(Object.keys(cAMB.body?.error ?? {}).filter((k) => k !== 'requestId').sort(), ['code', 'message']) && cAMB.body?.error?.message === MESSAGES.INTEGRITY_CONFLICT && !rawError(cAMB.body),
    `FAMB (two current A2 profiles) over HTTP: ${cAMB.status} ${errorCode(cAMB.body)} "${cAMB.body?.error?.message}" — a fixed message, no database text`,
  )
  const a91RouteChanged = changedPaths.filter((p) => p.startsWith(`${A91_DIR}/`))
  const routeMethods = [...routeCode.matchAll(/claimsExchangeRouteRouter\.(get|post|put|patch|delete|all|use)\(/g)].map((m) => m[1])
  check(
    'T070',
    'No duplicate A9.1 endpoint; distinct A9.2 path',
    a91RouteChanged.length === 0 && r5FD?.scopeState === 'CONFIGURATION_REVIEWED' && same(routeMethods, ['get']) && /claims-exchange-route-candidates/.test(routeCode) && !/claims-exchange-profiles/.test(routeCode),
    `A9.1's route file is unchanged and its scope read still answers ${r5FD?.scopeState}; A9.2 declares exactly one GET, under claims-exchange-route-candidates, distinct from A9.1's claims-exchange-profiles`,
  )

  // ---------------------------------------------------------------- 08: security and leak (T071–T080)
  section('08 Security and leak: no credential, secret, endpoint or onboarding reference (not even presence) in any answer, error or log; no PHI; fixed refusal messages; no network, vault, XML, SOAP or FHIR; no outbound connection')
  const serverLogPath = [process.env.SBN_IT_SERVER_LOG, process.env.RUNNER_TEMP ? `${process.env.RUNNER_TEMP}/server.log` : undefined, 'server.log'].find((p): p is string => !!p && existsSync(p)) ?? null
  const serverLogText = () => {
    if (!serverLogPath) return null
    const bytes = readFileSync(serverLogPath)
    return bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8')
  }
  const needlesOf = (values: string[]) => values.flatMap((value) => [value, sha256Of(Buffer.from(value)), value.slice(value.indexOf(':') + 1)])
  const routeText = () => JSON.stringify(routeBodies)
  const foundIn = (needles: string[], text: string) => needles.filter((n) => text.includes(n))
  const routeKeys = [...deepKeys(routeBodies.map((b) => b.body))]
  const credentialNeedles = needlesOf(issuedReferences.filter((v) => v.startsWith('VAULT_')))
  check(
    'T071',
    'No credential bytes in any response',
    credentialNeedles.length >= 30 && foundIn(credentialNeedles, routeText()).length === 0 && !routeKeys.some((k) => /credential|certificate|secret|vault/i.test(k)),
    `${credentialNeedles.length / 3} credential reference values, their keys and SHA-256 appear in none of the ${routeBodies.length} A9.2 answers; no credential, certificate, secret or vault key`,
  )
  const importSources = moduleProductionAll.files.flatMap((f) => [...committedCode(f).matchAll(/from '([^']+)'/g)].map((m) => m[1]))
  check(
    'T072',
    'No vault or secret module imported',
    importSources.length > 0 && !importSources.some((s) => /vault|secret|kms|keyvault|credential|crypto/i.test(s)) && !/getSecret|SecretClient|secretsmanager|KeyVault|process\.env/i.test(moduleProduction),
    `A9.2 imports ${[...new Set(importSources)].length} modules (${[...new Set(importSources)].join(', ')}), none a vault, secret store or crypto module; it reads no environment`,
  )
  check(
    'T073',
    'No secret reference in the DTO, not even presence',
    !routeKeys.some((k) => /present|reference|Reference/.test(k)) && routeKeys.every((k) => PACKET.keys.includes(k) || ['error', 'code', 'message', 'requestId'].includes(k)),
    `the ${routeKeys.length} distinct keys of every A9.2 answer are the §2 keys and the error envelope only (${routeKeys.join(', ')}); no reference or presence flag`,
  )
  const endpointNeedles = needlesOf(issuedReferences.filter((v) => v.startsWith('ENDPOINT:')))
  check('T074', 'No endpoint reference in the DTO', foundIn(endpointNeedles, routeText()).length === 0 && !routeKeys.some((k) => /endpoint|url|host/i.test(k)), `${endpointNeedles.length / 3} endpoint reference values appear in no A9.2 answer; no endpoint, URL or host key`)
  const evidenceNeedles = needlesOf(issuedReferences.filter((v) => v.startsWith('EVIDENCE:')))
  check('T075', 'No onboarding reference in the DTO', foundIn(evidenceNeedles, routeText()).length === 0 && !routeKeys.some((k) => /onboard|evidence/i.test(k)), `${evidenceNeedles.length / 3} onboarding evidence references appear in no A9.2 answer; no onboarding or evidence key`)
  const phiKeys = routeKeys.filter((k) => /patient|member(Id|Number)|dateOfBirth|dob|emiratesId|givenName|familyName|address|phone|email|diagnos/i.test(k))
  check('T076', 'No PHI in any result', phiKeys.length === 0 && !/patient|member_?number|emirates_?id/i.test(moduleProduction), `no patient, member, identity, contact or diagnosis key in any A9.2 answer; A9.2 code names none`)
  // A9.2's one route is a GET of exactly facility / route type / environment. Every other probe under its path (a list
  // path, another method, a sub-path) never reaches A9.2: the app's catch-all answers it with its own fixed 404.
  const a92Route = (b: { method: string; path: string }) => b.method === 'GET' && /^\/api\/facilities\/[^/]+\/claims-exchange-route-candidates\/[^/?]+\/[^/?]+(\?.*)?$/.test(b.path)
  const refusals = routeBodies.filter((b) => a92Route(b) && [400, 404, 409].includes(b.status))
  const unrouted = routeBodies.filter((b) => !a92Route(b))
  const fixedMessages: Record<number, string> = { 400: MESSAGES.VALIDATION_ERROR, 404: 'resource not found', 409: MESSAGES.INTEGRITY_CONFLICT }
  const looseRefusals = [
    ...refusals.filter((b) => b.body?.error?.message !== fixedMessages[b.status] || rawError(b.body)),
    ...unrouted.filter((b) => b.status !== 404 || b.body?.error?.message !== 'api route not found' || rawError(b.body)),
  ]
  check(
    'T077',
    'No sensitive error details; fixed messages',
    refusals.length >= 20 && looseRefusals.length === 0 && [400, 404, 409].every((s) => refusals.some((b) => b.status === s)),
    looseRefusals.length === 0
      ? `all ${refusals.length} A9.2 refusals (400, 404 and 409) carry their fixed message and no database text; the ${unrouted.length} probes of paths A9.2 does not serve get the app's own fixed 404 "api route not found"`
      : `not fixed: ${looseRefusals.map((b) => `${b.method} ${b.status} ${JSON.stringify(b.body).slice(0, 80)}`).join('; ')}`,
  )
  check(
    'T078',
    'No network, HTTP-client, DNS, XML, SOAP or FHIR',
    !importSources.some((s) => /^node:(http|https|net|tls|dgram|dns|child_process|fs)$|^(http|https|net|tls|dns)$|axios|undici|^got$|node-fetch|xml|xsd|soap|fhir|hl7/i.test(s)) && !/\bfetch\(|XMLHttpRequest|WebSocket/.test(moduleProduction),
    'A9.2 imports no network, HTTP-client, DNS, file, process, XML/XSD, SOAP, FHIR or HL7 module and calls no fetch',
  )
  const loopback = (h: string) => /^(localhost|127\.\d+\.\d+\.\d+|::1|::ffff:127\.0\.0\.1|unix-socket)$/.test(h)
  const nonLocal = connectionHosts.filter((h) => !loopback(h))
  check(
    'T079',
    'No outbound connection during the run',
    connectionHosts.length > 0 && nonLocal.length === 0,
    `this process opened ${connectionHosts.length} connection(s), every one to a loopback host (the local database and the local API) — ${nonLocal.length ? `NON-LOCAL: ${[...new Set(nonLocal)].join(', ')}` : 'none outside'}; every in-process selection ran here, and A9.2 imports no network module (T078)`,
  )
  const allNeedles = needlesOf(issuedReferences)
  const leakPlaces: Record<string, string> = { 'A9.2 answers': routeText(), 'this harness': printed.join('\n'), 'the server log': serverLogText() ?? '' }
  const leaks80 = Object.entries(leakPlaces).filter(([, text]) => foundIn(allNeedles, text).length > 0).map(([where]) => where)
  check(
    'T080',
    'Sentinel references never in answers or logs',
    serverLogPath !== null && issuedReferences.length >= 60 && leaks80.length === 0,
    serverLogPath === null
      ? 'the server log of this run was not found (SBN_IT_SERVER_LOG, the CI runner server.log or backend/server.log), so its absence of reference values is unproven'
      : `${issuedReferences.length} sentinel reference values planted in A9.1 (each also as its key and SHA-256) appear in none of ${routeBodies.length} A9.2 answers and errors, this harness's output or the server log (${serverLogPath})${leaks80.length ? ` — FOUND in ${leaks80.join(', ')}` : ''}`,
  )

  // ---------------------------------------------------------------- 09: Claim source boundary (T081–T090)
  section('09 Claim source boundary: every A6 Claim, freeze, lifecycle and correction row, every A7 and A8 history and every CRG record byte-identical across this run; no dispatch id, no submission selection, no coding assertion')
  const ownerTablesNow = await ownerDigest()
  const changedOwnerTables = (filter: (t: string) => boolean) => Object.keys({ ...ownerTablesAtStart, ...ownerTablesNow }).filter((t) => filter(t) && ownerTablesAtStart[t] !== ownerTablesNow[t])
  const tablesWhere = (filter: (t: string) => boolean) => Object.keys(ownerTablesNow).filter(filter)
  const unmapped = Object.keys(ownerTablesNow).filter((t) => phaseOf(t) === 'UNMAPPED')
  const proof = (label: string, filter: (t: string) => boolean, codeClean: boolean, codeText: string) => {
    const tables = tablesWhere(filter)
    const changed = changedOwnerTables(filter)
    return { ok: tables.length > 0 && changed.length === 0 && codeClean && unmapped.length === 0, text: `${tables.length} ${label} table(s) byte-identical to the start of the run${changed.length ? ` — CHANGED: ${changed.join(', ')}` : ''}; ${codeText}${unmapped.length ? `; unmapped tables: ${unmapped.join(', ')}` : ''}` }
  }
  // The A9.1 module and its types are "claims exchange"; a Claim is named by anything else.
  const withoutExchange = moduleProduction.replace(/claims-exchange|ClaimsExchange|claimsExchange/g, '')
  const a6 = proof('A6 Claim', (t) => phaseOf(t) === 'A6', !/claim_|\bclaims\b/i.test(withoutExchange), 'A9.2 code names no Claim table')
  check('T081', 'A6 Claim rows unchanged', a6.ok, a6.text)
  // Object.freeze makes A9.2's own descriptors immutable; it is not an A6 freeze.
  const freeze = proof('A6 freeze', (t) => /^claim_.*(freeze|payload|manifest)/.test(t), !/freeze|payload|manifest/i.test(moduleProduction.replace(/Object\.(freeze|isFrozen)\b/g, '')), 'no freeze, payload or manifest is read or written')
  check('T082', 'A6 freeze bytes unchanged', freeze.ok, freeze.text)
  const lifecycle = proof('A6 lifecycle', (t) => /^claim_.*lifecycle/.test(t), !/lifecycle|transition/i.test(moduleProduction), 'no lifecycle event is read or written')
  check('T083', 'No lifecycle mutation', lifecycle.ok, lifecycle.text)
  const correction = proof('A6 correction', (t) => /^claim_.*correction/.test(t), !/correction/i.test(moduleProduction), 'no correction link is read or written')
  check('T084', 'No correction mutation', correction.ok, correction.text)
  const dispatchNow = await dispatchColumns()
  check(
    'T085',
    'No dispatch id stored',
    same(dispatchNow, dispatchAtStart) && branchTables.length === 0 && !/dispatch/i.test(moduleProduction),
    `the database's dispatch-named columns are exactly as at the start (${dispatchNow.length ? dispatchNow.join(', ') : 'none'}); A9.2 adds no table or column (T008) and its code holds no dispatch`,
  )
  const selectionTables = (await dbTables()).filter((t) => /route|candidate|submission_selection|selection/i.test(t) && !mainTables.has(t))
  check(
    'T086',
    'No submission-selection table',
    selectionTables.length === 0 && branchTables.length === 0 && !/submission/i.test(moduleProduction),
    `no route, candidate or submission-selection table exists outside main's migrations; A9.2 binds nothing to a ClaimSubmission (A9.5 owns binding)`,
  )
  const a7 = proof('A7 revenue', (t) => phaseOf(t) === 'A7', !/revenue|evidence_gate|evidence_case|payment/i.test(moduleProduction), 'no revenue, evidence gate or payment record is read or written')
  check('T087', 'No A7 revenue mutation', a7.ok, a7.text)
  const a8 = proof('A8 exception', (t) => phaseOf(t) === 'A8', !/exception_/i.test(moduleProduction), 'no exception history is read or written')
  check('T088', 'No A8 exception mutation', a8.ok, a8.text)
  const crg = proof('CRG', (t) => phaseOf(t) === 'CRG', !/crg_|coding|code_system/i.test(moduleProduction), 'every release, rights, scope, receipt and manifest row reads as it did; A9.2 names no coding table')
  check('T089', 'CRG historic status unchanged', crg.ok && changedPaths.every((p) => !/coding-release|coding-validation|crg/i.test(p)), crg.text)
  check(
    'T090',
    'No coding-compliance assertion',
    !routeKeys.some((k) => /coding|compliance|codeSet|edition/i.test(k)) && !/coding|compliance|code_?set|edition|circular/i.test(moduleProduction),
    'no A9.2 answer carries a coding, compliance, code-set or edition field, and A9.2 code makes no coding assertion',
  )

  // ---------------------------------------------------------------- 10: race and change (T091–T100)
  section('10 Race and change: present-day permissions after a read, suspension, A2 change and supersession after a read, concurrent reads around an uncommitted review, one snapshot byte-identical, broken owner sequences and unknown values refused, a database outage and recovery')
  await grantPartial(['facility.read', 'integrationProfile.read'])
  const race91: number[] = [(await candidate(FD, DUBAI_ROUTE, 'SANDBOX', PT.who)).status]
  await grantPartial(['facility.read'])
  race91.push((await candidate(FD, DUBAI_ROUTE, 'SANDBOX', PT.who)).status)
  await grantPartial(['facility.read', 'integrationProfile.read'])
  race91.push((await candidate(FD, DUBAI_ROUTE, 'SANDBOX', PT.who)).status)
  await grantPartial(['integrationProfile.read'])
  race91.push((await candidate(FD, DUBAI_ROUTE, 'SANDBOX', PT.who)).status)
  // The partial role's last use: removed now, because the nested A9.1, A8.9, A8.8 and A8.7 suites (T117) each require
  // that no SYNTHETIC_ role exists at all.
  await prisma.membershipRole.deleteMany({ where: { roleId: partialRole.id } })
  await prisma.rolePermission.deleteMany({ where: { roleId: partialRole.id } })
  await prisma.role.delete({ where: { id: partialRole.id } })
  const syntheticRolesLeft = await prisma.role.count({ where: { code: { startsWith: 'SYNTHETIC_' } } })
  check(
    'T091',
    'Revoking either permission after a read → 403',
    same(race91, [200, 403, 200, 403]) && syntheticRolesLeft === 0,
    `with both grants ${race91[0]}; integrationProfile.read revoked ${race91[1]}; restored ${race91[2]}; facility.read revoked ${race91[3]} — decided on present-day grants at each read; the synthetic partial role is then removed (${syntheticRolesLeft} SYNTHETIC_ role(s) left)`,
  )
  const cQ2Before = await candidate(FQ2)
  const suspendedQ2 = must('FQ2 suspend', await suspend(FQ2, VQ2.versionId, suspension(lastEventOf(VQ2), 'CREDENTIAL_CUSTODY_CHANGED')))
  const cQ2After = await candidate(FQ2)
  check(
    'T092',
    'Suspension after a prior read → [PROFILE_SUSPENDED]',
    isStatus(cQ2Before, 'ROUTE_CANDIDATE', []) && isStatus(cQ2After, 'NOT_SELECTABLE', ['PROFILE_SUSPENDED']) && cQ2After.body?.profileVersionId === VQ2.versionId,
    `FQ2 read ${show(cQ2Before)}; A9.1 suspended it (CREDENTIAL_CUSTODY_CHANGED); the next read ${show(cQ2After)}`,
  )
  const cQ3Before = await candidate(FQ3)
  const closeQ3 = await api('PATCH', `/api/facility-regulatory-profiles/${FQ3.profiles[0]}`, { effectiveTo: yesterday }, asAdmin)
  const cQ3After = await candidate(FQ3)
  check(
    'T093',
    'Changed A2 profile → [REGULATORY_SCOPE_CHANGED]',
    isStatus(cQ3Before, 'ROUTE_CANDIDATE', []) && closeQ3.status === 200 && isStatus(cQ3After, 'NOT_SELECTABLE', ['REGULATORY_SCOPE_CHANGED']),
    `FQ3 read ${show(cQ3Before)}; its bound profile closed through A2 (${closeQ3.status}); the next read ${show(cQ3After)}`,
  )
  const VQ2b = await approvedOn(FQ2, registration({ supersedesVersionId: VQ2.versionId }))
  const afterSupersede: { status: number; body: any }[] = []
  for (let i = 0; i < 5; i += 1) afterSupersede.push(await candidate(FQ2))
  check(
    'T094',
    'New version supersedes → new id and fingerprint',
    suspendedQ2.state === 'CONFIGURATION_SUSPENDED' && afterSupersede.every((r) => isStatus(r, 'ROUTE_CANDIDATE', []) && r.body.profileVersionId === VQ2b.versionId && r.body.profileFingerprintSha256 === VQ2b.configurationFingerprintSha256) &&
      VQ2b.configurationFingerprintSha256 !== VQ2.configurationFingerprintSha256,
    `a reviewed successor of FQ2's suspended version: 5 reads each return the new version ${String(VQ2b.versionId).slice(0, 8)}… and its fingerprint ${String(VQ2b.configurationFingerprintSha256).slice(0, 12)}…, never the old ${String(VQ2.versionId).slice(0, 8)}…`,
  )
  const hold = holdAt('claimsExchangeProfile.inserted')
  const reviewing = reviewProfile(FRACE.id, VRACE.versionId, approve(lastEventOf(VRACE)), REV.id)
  await Promise.race([hold.arrived, reviewing])
  const during = await Promise.all(Array.from({ length: 5 }, () => candidate(FRACE)))
  hold.release()
  const reviewed95 = await reviewing
  clearConcurrencyProbes()
  const after95 = await Promise.all(Array.from({ length: 5 }, () => candidate(FRACE)))
  const consistent = (r: { status: number; body: any }) =>
    r.status === 200 && r.body?.profileVersionId === VRACE.versionId && (isStatus(r, 'NOT_SELECTABLE', ['PROFILE_NOT_REVIEWED']) || isStatus(r, 'ROUTE_CANDIDATE', []))
  check(
    'T095',
    'Concurrent reads around a review: before or after',
    reviewed95.ok && during.every((r) => isStatus(r, 'NOT_SELECTABLE', ['PROFILE_NOT_REVIEWED'])) && after95.every((r) => isStatus(r, 'ROUTE_CANDIDATE', [])) && [...during, ...after95].every(consistent),
    `5 reads while A9.1's approval of FRACE was inserted but not committed each answered ${show(during[0])} (the committed state before); after the commit 5 reads each answered ${show(after95[0])}; none mixed`,
  )
  const inOne = await withReadSnapshot(undefined, async (tx) => [await selectRouteCandidateOf(FD.id, DUBAI_ROUTE, 'SANDBOX', tx), await selectRouteCandidateOf(FD.id, DUBAI_ROUTE, 'SANDBOX', tx), await selectRouteCandidateOf(FD.id, DUBAI_ROUTE, 'SANDBOX', tx)])
  const otherSnapshot = await withReadSnapshot(undefined, (tx) => selectRouteCandidateOf(FD.id, DUBAI_ROUTE, 'SANDBOX', tx))
  check(
    'T096',
    'One snapshot byte-identical, evaluatedAt included',
    inOne.every((r) => r.ok) && new Set(inOne.map((r) => JSON.stringify(r))).size === 1 && otherSnapshot.ok && stable(otherSnapshot) === stable(inOne[0]),
    `three evaluations inside one snapshot are byte-identical, evaluatedAt ${inOne[0].ok ? inOne[0].value.evaluatedAt : '—'} included; a separate snapshot (${otherSnapshot.ok ? otherSnapshot.value.evaluatedAt : '—'}) equals them on every other field (T051)`,
  )
  const k97: [string, Facts, string][] = [
    ['NO_CONFIGURATION with a latest version', planted(baseFD, (f) => (f.scope.scopeState = 'NO_CONFIGURATION')), 'K4'],
    ['latest version state differs', planted(baseFD, (f) => (f.scope.latestVersion.state = 'CONFIGURATION_SUSPENDED')), 'K5'],
    ['chain tail differs from latest', planted(baseFD, (f) => (f.scope.chain[f.scope.chain.length - 1].versionId = randomUUID())), 'K5'],
    ['empty chain with a latest version', planted(baseFD, (f) => (f.scope.chain = [])), 'K4'],
    ['no latest version but a chain', planted(baseFD, (f) => (f.scope.latestVersion = null)), 'K4'],
  ]
  const k97Verdicts = k97.map(([label, facts, expected]) => ({ label, expected, got: verdictOf(facts) }))
  check(
    'T097',
    'Broken owner sequence → 409 (K4, K5)',
    k97Verdicts.every((v) => v.got === v.expected),
    k97Verdicts.map((v) => `${v.label} → ${v.got}${v.got === v.expected ? '' : ` (expected ${v.expected})`}`).join('; '),
  )
  const k98: [string, (f: Facts) => void][] = [
    ['scope state', (f) => (f.scope.scopeState = 'UNKNOWN')], ['latest state', (f) => (f.scope.latestVersion.state = 'UNKNOWN')], ['latest usability', (f) => (f.scope.latestVersion.currentUsability = 'UNKNOWN')],
    ['latest blocking reason', (f) => (f.scope.latestVersion.blockingReasons = ['UNKNOWN'])], ['chain state', (f) => (f.scope.chain[0].state = 'UNKNOWN')], ['scope route', (f) => (f.scope.routeType = 'UNKNOWN')],
    ['scope environment', (f) => (f.scope.environment = 'UNKNOWN')], ['version state', (f) => (f.version.state = 'UNKNOWN')], ['version usability', (f) => (f.version.currentUsability = 'UNKNOWN')],
    ['version blocking reason', (f) => (f.version.blockingReasons = ['UNKNOWN'])], ['version route', (f) => (f.version.routeType = 'UNKNOWN')], ['version environment', (f) => (f.version.environment = 'UNKNOWN')],
  ]
  const k98Verdicts = k98.map(([label, mutate]) => ({ label, got: verdictOf(planted(baseFD, mutate)) }))
  check(
    'T098',
    'Unknown owner status value anywhere → 409 (K2)',
    k98Verdicts.every((v) => v.got === 'K2'),
    `an unknown value in each of ${k98Verdicts.length} enumerated fields: ${k98Verdicts.map((v) => `${v.label} → ${v.got}`).join('; ')}`,
  )
  await apiReady('the DB outage check')
  const beforeOutage = await candidate(FD)
  outageWindow = true
  const stopped = spawnSync('docker', ['stop', dbContainer], { encoding: 'utf8' }).status === 0
  const downReady = await waitFor(async () => (await ready()) === 503, 30_000)
  const duringOutage = await candidate(FD)
  let fnOutage = ''
  try {
    const r = await withReadSnapshot(undefined, (tx) => selectRouteCandidateOf(FD.id, DUBAI_ROUTE, 'SANDBOX', tx))
    fnOutage = `answered ${JSON.stringify(r).slice(0, 60)}`
  } catch (e) {
    fnOutage = `threw ${String((e as Error).name ?? 'Error')}`
  }
  const restarted = spawnSync('docker', ['start', dbContainer], { encoding: 'utf8' }).status === 0
  const recovered = await waitFor(async () => (await ready()) === 200, 90_000)
  await waitFor(databaseUp, 60_000)
  outageWindow = false
  check(
    'T099',
    'Database outage → operational error, no candidate',
    stopped && downReady && duringOutage.status >= 500 && !('status' in (duringOutage.body ?? {})) && !JSON.stringify(duringOutage.body ?? {}).includes('ROUTE_CANDIDATE') && fnOutage.startsWith('threw') && !rawError(duringOutage.body),
    `with the database stopped (readiness 503): the read answered ${duringOutage.status} ${errorCode(duringOutage.body) ?? ''} with no candidate and no database text; the function ${fnOutage}`,
  )
  const afterOutage = await candidate(FD)
  check(
    'T100',
    'After recovery, a truthful result',
    restarted && recovered && isStatus(afterOutage, 'ROUTE_CANDIDATE', []) && stable(afterOutage.body) === stable(beforeOutage.body),
    `the database started again and readiness returned 200; the read answers ${show(afterOutage)}, identical to before the outage on every field but evaluatedAt`,
  )

  // ---------------------------------------------------------------- 11: future boundaries (T101–T110)
  section('11 Future boundaries: no XML/XSD, SOAP, FHIR or HIE connector, eligibility or prior-authorization fetch, outbox, transport worker, external acknowledgement, retry processor, remittance parser or activation flag')
  const probeBase = C(FD, DUBAI_ROUTE, 'SANDBOX')
  const methodProbes = await Promise.all(['POST', 'PUT', 'PATCH', 'DELETE'].map((m) => api(m, probeBase, m === 'DELETE' ? undefined : {}, REG.who)))
  const subProbe = async (suffix: string) => (await api('POST', `${probeBase}/${suffix}`, {}, REG.who)).status
  const boundary = async (id: string, title: string, pattern: RegExp, suffixes: string[], what: string) => {
    const statuses = await Promise.all(suffixes.map(subProbe))
    const pathHits = changedPaths.filter((p) => pattern.test(p))
    check(id, title, !pattern.test(moduleProduction) && statuses.every((s) => s === 404) && pathHits.length === 0, `A9.2 code and paths hold no ${what}; ${suffixes.join(', ')} under the A9.2 path answer ${statuses.join('/')}`)
  }
  await boundary('T101', 'No XML/XSD import', /xml|xsd/i, ['xml', 'serialize'], 'XML or XSD')
  await boundary('T102', 'No SOAP, FHIR or HIE connector', /soap|fhir|\bhie\b|riayati|malaffi|nabidh/i, ['soap', 'fhir'], 'SOAP, FHIR or HIE connector')
  await boundary('T103', 'No eligibility fetch', /eligibility/i, ['eligibility'], 'eligibility request')
  await boundary('T104', 'No prior-authorization fetch', /prior.?auth|preauth/i, ['prior-authorizations'], 'prior-authorization request')
  await boundary('T105', 'No outbox', /outbox|enqueue/i, ['outbox'], 'outbox')
  // transportAuthorized (always false) and the reason TRANSPORT_GATE_NOT_ESTABLISHED are the approved §2 vocabulary.
  await boundary('T106', 'No transport worker', /worker|cron|\bqueue\b|setInterval|transport(?!Authorized|_GATE_NOT_ESTABLISHED)/i, ['transmissions', 'send'], 'transport worker')
  await boundary('T107', 'No external acknowledgement', /acknowledg|\back\b|receipt/i, ['acknowledgements'], 'acknowledgement')
  await boundary('T108', 'No retry processor', /retry|backoff/i, ['retries'], 'retry processor')
  await boundary('T109', 'No remittance parser', /remittance|remit\b|\bera\b|payment/i, ['remittances'], 'remittance parser')
  check(
    'T110',
    'No activation flag',
    !/activat|feature.?flag|\benabled\b|isLive|goLive/i.test(moduleProduction) && methodProbes.every((r) => r.status === 404) && !routeKeys.some((k) => /activ|enabled|live/i.test(k)),
    `A9.2 holds no activation or feature flag and no answer field for one; POST, PUT, PATCH and DELETE on the A9.2 path answer ${methodProbes.map((r) => r.status).join('/')}`,
  )

  // ---------------------------------------------------------------- 12: build and regression (T111–T120)
  section('12 Build and regression: A9.2 unit tests, typecheck, frontend lint and build, migration status and replay, then A9.1 invoked (nesting A8.10 -> A8.9 -> … -> A1, CRG-01B -> CRG-01A and the A8.5 chain), one chain, never in parallel')
  const unitRun = run(`node --test ${UNIT_TESTS.map((file) => file.replace('backend/', '')).join(' ')}`)
  check('T111', 'Unit tests pass', unitRun.ok && /ℹ fail 0/.test(unitRun.output) && /ℹ pass \d+/.test(unitRun.output), `the two A9.2 unit files: ${(unitRun.output.match(/ℹ pass \d+/) ?? ['no count'])[0]}, ${(unitRun.output.match(/ℹ fail \d+/) ?? ['no count'])[0]}`)
  const typecheck = run('npm run typecheck')
  check('T112', 'Backend typecheck passes', typecheck.ok, 'backend typecheck clean, including the A9.2 module and this harness')
  const lint = run('npm run lint --prefix ../frontend')
  const frontendChanged = changedPaths.filter((p) => p.startsWith('frontend/'))
  check('T113', 'Frontend lint unaffected', lint.ok && frontendChanged.length === 0, `frontend lint clean; ${frontendChanged.length} frontend path(s) changed`)
  const build = run('npm run build --prefix ../frontend')
  check('T114', 'Frontend build unaffected', build.ok && frontendChanged.length === 0 && lockOrFrontendPkg.length === 0, `frontend production build ${(build.output.match(/built in [\dms.]+/) ?? ['ok'])[0]}; no frontend file, dependency or lockfile changed`)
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
    'Prisma migration status unchanged',
    statusNow.ok && /Database schema is up to date/.test(statusNow.output) && checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length && same(headMigrationDirs, mainMigrationDirs),
    `the working database is up to date (never reset); all ${appliedChecksums.length} applied migrations carry exactly the checksum of their committed file, and they are main's ${mainMigrationDirs.length}`,
  )
  const replay = run('npm run db:verify:replay')
  const appliedCount = Number((replay.output.match(/(\d+) migrations applied cleanly/) ?? [])[1] ?? -1)
  const replaySummary = (replay.output.match(/\[replay\] (\d+) passed, (\d+) failed/) ?? []).slice(1).map(Number)
  check(
    'T116',
    'Scratch migration replay unaffected',
    replay.ok && appliedCount === headMigrationDirs.length && replaySummary[1] === 0,
    `${appliedCount} of ${headMigrationDirs.length} committed migrations replayed cleanly into an empty scratch database (${replaySummary[0] ?? '?'} catalog checks passed, ${replaySummary[1] ?? '?'} failed)`,
  )
  await apiReady('the A9.1 and backward regression chain')
  const runRowsHash = async () =>
    (await prisma.$queryRawUnsafe<{ h: string }[]>(
      `SELECT md5(coalesce((SELECT string_agg(md5(v::text), '' ORDER BY v.id) FROM ${VERSIONS} v JOIN facilities f ON f.id = v.facility_id WHERE f.name LIKE $1), '') ||
         coalesce((SELECT string_agg(md5(e::text), '' ORDER BY e.id) FROM ${EVENTS} e JOIN facilities f ON f.id = e.facility_id WHERE f.name LIKE $1), '')) AS h`,
      `${runId}%`,
    ))[0].h
  const rowsBeforeChain = await runRowsHash()
  const a91Chain = run('npm run test:a9:integration-profile')
  const a91Log = `a92-nested-a91-${runId}.log`
  writeFileSync(a91Log, a91Chain.output)
  await waitFor(databaseUp, 90_000)
  await apiReady('the checks after the regression chain')
  const rowsAfterChain = await runRowsHash()
  const a91Rows = suiteLines(a91Chain.output, 'A9.1')
  const a91Failing = a91Rows.filter((row) => row.verdict === 'FAIL').map((row) => row.id)
  const a91Verdict = (id: string) => a91Rows.find((row) => row.id === id)?.verdict ?? 'missing'
  // A9.1 asserts facts about its own branch (name, allowlist, its migration and additions in this diff, its pushed HEAD
  // and its own runs) and re-proves its nested causes against that branch. On A9.2 those statements are obsolete by
  // design: A9.1 is on main. Every other A9.1 check is substantive. T127 proves each cause independently on THIS
  // branch, down to A7.9.
  const a91NonApplicable: Record<string, string> = {
    T005: "A9.1 'Based on current main; HEAD = origin; not stacked' requires the A9.1 feature branch and its origin; THIS branch's base, parity and stacking are proved by T003 and T004 here",
    T007: "A9.1 'Diff within §14 allowlist; no A9.2–A9.9' applies A9.1's own allowlist and its five disclosed corrections, which are on main since the A9.1 merge; A9.2's own allowlist is proved by T007 and T010 here",
    T008: "A9.1 'One additive migration; older ones untouched' requires A9.1's migration in this branch's diff; it is on main since the A9.1 merge, and A9.2 adds no migration (T008 here)",
    T089: "A9.1 'No A9.2 adapter, A9.3 eligibility network or A9.4 XML' requires the A9.1 tables to be added by this branch; they are on main, A9.2 adds no table, and A9.2's adapter contract is the approved A9.2 scope with no XML or eligibility code (T008, T101 and T103 here)",
    T121: "A9.1 'Exact allowed paths; old contracts unchanged' requires A9.1's allowlist and its additive codes, permissions, audit action and migration in this diff; they are on main, and A9.2 adds none (T007–T010 here)",
    T122: "A9.1 'Clean tracked tree equals pushed HEAD and origin' compares HEAD with origin/feature/a9-1-…; THIS branch's clean tree and parity are proved by T003, T123 and T124 here",
    T124: "A9.1 'Run 2 independently repeats at same HEAD' compares HEAD with origin/feature/a9-1-…; THIS run's identity is proved by T122 and T123 here",
    T125: "A9.1 'Nested logs kept with N/A causes and replacements' re-proves each nested cause against the A9.1 branch; here every one is re-proved on this branch, down to A7.9 (T127)",
  }
  const a91Undocumented = a91Failing.filter((id) => !(id in a91NonApplicable))
  const a91Summary = a91Chain.output.match(/\[A9\.1\] automated summary: (\d+)\/(\d+) PASS/)
  const a91Ran = a91Summary !== null && a91Rows.some((row) => row.id === 'T130') && !/\[A9\.1\] RUN ABORTED|\[A9\.1\] uncaught error|\[A9\.1\] INVALID RUN/.test(a91Chain.output)
  const a91Passing = a91Rows.filter((row) => row.verdict === 'PASS').length
  for (const text of a91Chain.output.split(/\r?\n/).filter((l) => /^\[A9\.1\] T\d{3} .* \.{3,} FAIL|RUN ABORTED|uncaught error|INVALID RUN/.test(l))) progress(`nested: ${text.slice(0, 300)}`)
  check(
    'T117',
    'A9.1 nested PASS',
    a91Ran && Number(a91Summary?.[2]) - Number(a91Summary?.[1]) === a91Failing.length && a91Undocumented.length === 0 && a91Passing === 130 - a91Failing.length && a91Passing >= 120 &&
      rowsAfterChain === rowsBeforeChain,
    !a91Ran
      ? 'the A9.1 suite did not complete'
      : a91Undocumented.length > 0
        ? `undocumented A9.1 failures: ${a91Undocumented.join(', ')}`
        : `${(a91Chain.output.match(/\[A9\.1\] automated summary: [^\n]*/) ?? ['no summary'])[0].replace('[A9.1] automated summary: ', 'A9.1 ')}; all ${a91Passing} substantive checks PASS and every failure (${a91Failing.join(', ')}) is a documented branch-only item; every A9.1 row of this run's facilities is byte-identical across the chain`,
  )
  // A9.1's own logs, each verified against the SHA-256 that A9.1 printed for it (its T126).
  const a91Digests = new Map([...a91Chain.output.matchAll(/backend\/(a91-[a-z0-9-]+-A91-\d{13}\.log) ([0-9a-f]{64})/g)].map((m) => [m[1], m[2]]))
  const a91File = (kind: string) => [...a91Digests.keys()].find((name) => name.startsWith(`a91-${kind}-`)) ?? ''
  const verifiedBy = (digests: Map<string, string>, name: string) => (name !== '' && existsSync(name) && sha256Of(readFileSync(name)) === digests.get(name) ? readFileSync(name, 'utf8') : null)
  const a810Text = verifiedBy(a91Digests, a91File('nested-a810'))
  const a810Rows = suiteLines(a810Text ?? '', 'A8.10')
  const a810Failing = a810Rows.filter((row) => row.verdict === 'FAIL').map((row) => row.id)
  const a810Verdict = (id: string) => a810Rows.find((row) => row.id === id)?.verdict ?? 'missing'
  const A810_DOCUMENTED = ['T008', 'T009', 'T010', 'T071', 'T117', 'T124', 'T125', 'T126', 'T128']
  const a810Summary = (a810Text ?? '').match(/\[A8\.10\] automated summary: (\d+)\/(\d+) PASS/)
  check(
    'T118',
    'A8.10 nested PASS',
    a810Text !== null && a810Summary !== null && a91Verdict('T101') === 'PASS' && ['T102', 'T103', 'T104', 'T105', 'T106', 'T107', 'T108', 'T109'].every((id) => a91Verdict(id) === 'PASS') &&
      a810Failing.every((id) => A810_DOCUMENTED.includes(id)) && a810Rows.filter((r) => r.verdict === 'PASS').length === 130 - a810Failing.length,
    a810Text === null
      ? `A9.1's A8.10 log is missing or differs from the digest A9.1 printed (${a91File('nested-a810') || 'no log named'})`
      : `A9.1 T101 (A8.10 substantive) ${a91Verdict('T101')} and T102–T109 (A8.9 → A1) all PASS; A8.10 itself ${a810Summary ? `${a810Summary[1]}/${a810Summary[2]}` : '?'} with every failure (${a810Failing.join(', ')}) a branch-only item A9.1 documents`,
  )
  check(
    'T119',
    'CRG controls intact',
    a91Verdict('T110') === 'PASS' && a810Verdict('T113') === 'PASS' && a810Verdict('T114') === 'PASS' && crg.ok,
    `A9.1 T110 (CRG-A/B V1/V2) ${a91Verdict('T110')}; A8.10 T113 (CRG-01B frozen coding) ${a810Verdict('T113')}, T114 (CRG-01A release, rights and service date) ${a810Verdict('T114')}; every CRG table unchanged by this run (T089)`,
  )
  const nestedLogNames = [...new Set([...(a810Text ?? '').matchAll(/(a810-[a-z0-9-]+-A810-\d{13}\.log)/g)].map((m) => m[1]))]
  const nestedLogText = nestedLogNames.filter((name) => existsSync(name)).map((name) => readFileSync(name, 'utf8')).join('\n')
  const pgWarnings = (text: string) => (text.match(/Calling client\.query\(\) when the client is already executing a query/g) ?? []).length
  check(
    'T120',
    'No unexplained HTTP 5xx',
    serverErrors === 0 && connectionResets === 0 && explainedServerErrors >= 1 && driverWarnings.length === 0 && pgWarnings(a91Chain.output) === 0 && pgWarnings(nestedLogText) === 0 && pgWarnings(serverLogText() ?? '') === 0,
    `${serverErrors} unexplained HTTP 5xx and ${connectionResets} connection resets in this run (${explainedServerErrors} 5xx only while the database was deliberately stopped, T099); ${driverWarnings.length + pgWarnings(a91Chain.output) + pgWarnings(nestedLogText) + pgWarnings(serverLogText() ?? '')} pg client.query() deprecation warnings here, in the A9.1 chain, its nested logs and the server log`,
  )

  // ---------------------------------------------------------------- 13: acceptance evidence (T121–T130)
  section('13 Acceptance evidence: one executed assertion per check, two independent runs at the exact pushed HEAD on a clean tree, the original nested logs kept with their FAIL lines, every N/A item categorized and re-proved on this branch, digests, the evidence register, a PR without self-merge')
  const printedIds = printed.map((line) => line.match(/^\[A9\.2\] (T\d{3}) /)?.[1]).filter((id): id is string => !!id)
  const expectedSoFar = Array.from({ length: 120 }, (_, i) => `T${String(i + 1).padStart(3, '0')}`)
  check(
    'T121',
    'T001–T130 complete, each printed once',
    same(printedIds, expectedSoFar) && printed.filter((line) => /^\[A9\.2\] T\d{3} /.test(line)).every((line) => / \.{3,} (PASS|FAIL) - .{12,}/.test(line)),
    'T001–T120 were each printed exactly once, in order, each with PASS or FAIL and its observed proof; T121–T130 follow, and the summary requires exactly 130 passing checks',
  )
  const headNow = git('rev-parse HEAD')
  const originHead = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a92Branch}`])
  const earlierRuns = readdirSync('.').filter((name) => /^a92-nested-a91-A92-\d{13}\.log$/.test(name) && name !== a91Log).map((name) => name.replace(/^a92-nested-a91-|\.log$/g, ''))
  check(
    'T122',
    'Two independent real runs',
    /^A92-\d{13}$/.test(runId) && !earlierRuns.includes(runId) && a91Ran,
    `run ${runId} with fixtures, members and references it created itself, distinct from ${earlierRuns.length} earlier run(s) in this checkout; each official run is its own CI job on a fresh runner, and the compare job checks the two (E1–E8)`,
  )
  check(
    'T123',
    'Both at the identical exact pushed HEAD',
    headNow === headAtStart && headNow === originHead && headNow.length === 40,
    `HEAD ${headNow} at the start and at the end of the run, equal to origin/${a92Branch} (${originHead.slice(0, 12) || 'not pushed'})`,
  )
  const dirtyNow = git('status --porcelain').split(/\r?\n/).filter(Boolean)
  const trackingNow = git('status -sb').split(/\r?\n/)[0]
  check(
    'T124',
    'Clean tree in this run',
    dirtyAtStart.length === 0 && dirtyNow.length === 0 && trackingNow.includes(`origin/${a92Branch}`) && !/ahead|behind/.test(trackingNow),
    `${trackingNow}; the tree was clean at the start and is clean after every check (the run logs are ignored output)`,
  )
  // The nested evidence: every original nested FAIL line of the A9.1 chain, verbatim, each placed in a documented
  // branch-only set of its own level, and each cause re-proved on THIS branch from its own line, all the way down to
  // A7.9 (the accepted pattern of A9.1 T125, one level up). A9.1 prints its own lines; A8.10's are read from A9.1's log
  // of it, and the deeper levels from A8.10's own nested logs, each verified against the digest its parent printed.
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
    'A9.1': { T005: 'BRANCH', T007: 'SCOPE', T008: 'SCOPE', T089: 'SCOPE', T121: 'SCOPE', T122: 'HEAD', T124: 'HEAD', T125: 'AGGREGATE' },
    'A8.10': { T008: 'BRANCH', T009: 'SCOPE', T010: 'SCOPE', T071: 'SCOPE', T117: 'SCOPE', T124: 'AGGREGATE', T125: 'HEAD', T126: 'HEAD', T128: 'HEAD' },
    'A8.9': { T001: 'BRANCH', T005: 'HEAD', T006: 'SCOPE', T010: 'SCOPE', T125: 'HEAD', T126: 'HEAD', T127: 'SCOPE', T128: 'AGGREGATE' },
    'CRG-01B': { 'CRGB-G01': 'BRANCH', 'CRGB-G05': 'SCOPE', 'B-G06': 'SCOPE', 'CRG-124': 'AGGREGATE', 'CRG-127': 'HEAD' },
  }
  const topAggregator: Record<string, string> = { 'A9.1': 'T125', 'A8.10': 'T124', 'A8.9': 'T128', 'CRG-01B': 'CRG-124' }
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
  const a810Digests = new Map([...(a810Text ?? '').matchAll(/(a810-[a-z0-9-]+-A810-\d{13}\.log) ([0-9a-f]{64})/g)].map((m) => [m[1], m[2]]))
  const a810File = (kind: string) => [...a810Digests.keys()].find((name) => name.startsWith(`a810-nested-${kind}-`)) ?? ''
  const a89Text = verifiedBy(a810Digests, a810File('a89'))
  const crgbText = verifiedBy(a810Digests, a810File('crgb'))
  const a91Top = entriesOf(a91Chain.output, 'A9.1').filter((e) => e.tags.length === 0)
  const a810Top = entriesOf(a810Text ?? '', 'A8.10').filter((e) => e.tags.length === 0)
  // The A8.10 lines A9.1 printed are the same lines as in A9.1's log of A8.10 (A9.1 cuts each at 300 characters), and
  // the A8.9 and CRG-01B lines A8.10 printed are the same lines as in its logs.
  const printedA810 = a91Chain.output.split(/\r?\n/).map((line) => line.match(/^\[A9\.1\] +nested: (\[A8\.10\] .*)$/)?.[1]).filter((text): text is string => !!text)
  const printedDeeper = (a810Text ?? '').split(/\r?\n/).map((line) => line.match(/^\[A8\.10\] +nested: (\[(?:A8\.9|CRG-01B)\] .*)$/)?.[1]).filter((text): text is string => !!text)
  const nestedLinesAgree =
    printedA810.every((text) => (a810Text ?? '').split(/\r?\n/).some((line) => line.slice(0, 300) === text)) &&
    printedDeeper.every((text) => [a89Text ?? '', crgbText ?? ''].some((log) => log.split(/\r?\n/).some((line) => line.slice(0, 300) === text)))
  const nestedEvidence: Entry[] = [...a91Top, ...a810Top, ...entriesOf(a89Text ?? '', 'A8.9'), ...entriesOf(crgbText ?? '', 'CRG-01B')]
  const levelKey = (e: { outer: string; tags: string[] }) => [e.outer, ...e.tags].join('>')
  const childrenOf = (e: Entry, childTag?: string) => nestedEvidence.filter((c) => c.outer === e.outer && c.tags.length === e.tags.length + 1 && same(c.tags.slice(0, -1), e.tags) && (!childTag || c.tags[c.tags.length - 1] === childTag))
  const listAfter = (text: string, label: RegExp) => ((text.match(label) ?? ['', ''])[1] ?? '').split(/[,;] /).map((s) => s.trim().replace(/[,;]$/, '')).filter(Boolean)
  const TRACKING = `${a92Branch}...origin/${a92Branch}`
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
  // Every earlier literal, code, permission, audit action and migration exactly as main holds them (A9.2 adds none).
  const earlierUnchanged =
    same(contractsHead, contractsMain) && errorsAt('HEAD').length > 0 && same(errorsAt('HEAD'), errorsAt('origin/main')) && same(permissionsAt('HEAD'), permissionsAt('origin/main')) &&
    same(auditsAt('HEAD'), auditsAt('origin/main')) && same(headMigrationDirs, mainMigrationDirs) && migrationBytesOf('HEAD', headMigrationDirs) === migrationBytesOf('origin/main', mainMigrationDirs) &&
    checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length
  // A9.1's disclosed corrections of earlier files are on main since the A9.1 merge; on this branch they are unchanged.
  const A91_DISCLOSED = ['backend/src/scripts/verify-migration-replay.ts', 'backend/src/integration/a8-exception-closure/a8-exception-closure.integration.ts', 'backend/src/integration/a8-phase-closure/a8-phase-closure.integration.ts', '.github/workflows/regression.yml', 'backend/src/modules/rule-source-relationship/rule-source-relationship.service.ts']
  const a91DisclosedOnMain = A91_DISCLOSED.every((p) => gitOk(`diff --quiet origin/main HEAD -- :(top)${p}`) && gitArgs(['diff', '--name-only', `${A810_MERGE}`, A91_MERGE, '--', `:(top)${p}`]) === p)
  const a91TablesOnMain = mainTables.has(VERSIONS) && mainTables.has(EVENTS) && mainMigrationDirs[mainMigrationDirs.length - 1]?.endsWith('_a9_1_claims_exchange_profile')
  const a91LaterProbes = await Promise.all(['adapter-mappings', 'eligibility-checks', 'xml', 'serializations', 'payloads'].map(async (p) => (await post(`${P(FD)}/${VD.versionId}/${p}`, {}, REG.who)).status))
  const proved = (e: Entry): boolean => {
    const d = e.detail
    if (e.category === null) return false
    if (e.category === 'AGGREGATE') {
      const aggregator = e.tags.length === 0 ? topAggregator[e.outer] : e.level?.aggregator
      if (e.id !== aggregator) return false
      if ((e.outer === 'A9.1' || e.outer === 'A8.10') && e.tags.length === 0) {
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
      const onThisBranch = d.startsWith(`branch ${a92Branch}`)
      const cutInTracking = onThisBranch && /## [^;]*$/.test(d) && TRACKING.startsWith(d.split('## ').pop() ?? '-')
      return (onThisBranch || named.length > 0) && named.every((sha) => gitOk(`merge-base --is-ancestor ${sha} HEAD`)) && (!d.includes('## ') || thisBranchClean(d) || cutInTracking)
    }
    if (e.category === 'SCOPE') {
      if (e.outer === 'A9.1' && e.tags.length === 0) {
        // A9.1's allowlist, migration, tables and additions are on main; this branch adds none of its own kind.
        if (e.id === 'T007') return outOfScope.length === 0 && a91DisclosedOnMain && (/^unexpected: /.test(d) ? pathsInScope(listAfter(d, /^unexpected: (.*)$/)) : true)
        if (e.id === 'T008') return outOfScope.length === 0 && prismaChanged.length === 0 && earlierUnchanged && a91TablesOnMain
        if (e.id === 'T089') return outOfScope.length === 0 && branchTables.length === 0 && a91TablesOnMain && a91LaterProbes.every((s) => s === 404) && !/xml|xsd|soap|eligibility/i.test(moduleProduction)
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
  const evidenceLog = `a92-nested-evidence-${runId}.log`
  const evidenceText = [
    `A9.2 — nested regression evidence, run ${runId} at HEAD ${headNow}`,
    'Every original nested FAIL result of the A9.1 chain, verbatim, with its N/A category (BRANCH | HEAD | SCOPE | AGGREGATE) and whether its cause was re-proved on this branch; an A9.1 item also carries its reason.',
    `The full A9.1 output is kept in ${a91Log}; A8.10's in A9.1's log ${a91File('nested-a810') || '(missing)'}; the deeper levels in A8.10's own logs ${a810File('a89') || '(missing)'} and ${a810File('crgb') || '(missing)'}, each verified against the SHA-256 its parent printed.`,
    '',
    ...(['A9.1', 'A8.10', 'A8.9', 'CRG-01B'] as const).flatMap((outer) => [
      `== ${outer}`,
      ...nestedEvidence.filter((e) => e.outer === outer).flatMap((e) => [`[${e.category ?? 'UNCATEGORIZED'}] ${e.line}`, `    cause re-proved on this branch: ${e.category !== null && proved(e) ? 'yes' : 'NO'}`, ...(e.outer === 'A9.1' && a91NonApplicable[e.id] ? [`    reason: ${a91NonApplicable[e.id]}`] : [])]),
      '',
    ]),
  ].join('\n')
  writeFileSync(evidenceLog, evidenceText)
  for (const id of a91Failing) if (a91NonApplicable[id]) notApplicable += 1
  const deeperLogs = [a91File('nested-a810'), a810File('a89'), a810File('crgb')]
  check(
    'T125',
    'Each run\'s original logs are kept',
    existsSync(a91Log) && readFileSync(a91Log, 'utf8') === a91Chain.output && a810Text !== null && a89Text !== null && crgbText !== null && serverLogPath !== null && a91Digests.size >= 3 && a810Digests.size >= 4,
    `backend/${a91Log} (the whole A9.1 chain output), A9.1's own logs (${[...a91Digests.keys()].join(', ') || 'none named'}), A8.10's nested logs (${a810Digests.size} named, ${deeperLogs.filter(Boolean).join(', ')}) and the server log (${serverLogPath ?? 'NOT FOUND'}) are all kept`,
  )
  const evidenceLines = evidenceText.split('\n')
  const allFailLines = [...a91Top, ...a810Top].map((e) => e.line)
  check(
    'T126',
    'Nested FAIL lines are preserved',
    nestedEvidence.length > 0 && nestedLinesAgree && nestedEvidence.every((e) => evidenceLines.includes(`[${e.category ?? 'UNCATEGORIZED'}] ${e.line}`)) && a91Failing.every((id) => a91Top.some((e) => e.id === id)) && allFailLines.length >= a91Failing.length,
    `all ${nestedEvidence.length} original nested FAIL lines (A9.1 ${a91Top.length}, A8.10 ${a810Top.length}, A8.9 levels ${nestedEvidence.filter((e) => e.outer === 'A8.9').length}, CRG-01B levels ${nestedEvidence.filter((e) => e.outer === 'CRG-01B').length}) are kept verbatim in backend/${evidenceLog}; the nested lines each parent printed match its child's log`,
  )
  const categoryCounts = (['BRANCH', 'HEAD', 'SCOPE', 'AGGREGATE'] as Category[]).map((c) => `${nestedEvidence.filter((e) => e.category === c).length} ${c}`).join(', ')
  check(
    'T127',
    'Every N/A item is justified',
    a91Ran && a91Undocumented.length === 0 && uncategorized.length === 0 && duplicated.length === 0 && unproved.length === 0 && nestedEvidence.length > 0,
    uncategorized.length > 0
      ? `not a documented branch-only item of its level: ${uncategorized.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
      : duplicated.length > 0
        ? `listed twice at one level: ${duplicated.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
        : unproved.length > 0
          ? `cause not re-proved on this branch: ${unproved.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
          : `the ${a91Failing.length} A9.1 failures each carry a written reason; all ${nestedEvidence.length} nested items (${categoryCounts}) are documented branch-only items of their own level, and each cause is re-proved on this branch down to A7.9`,
  )
  const registerLog = `a92-evidence-register-${runId}.log`
  const ownLogs = [a91Log, evidenceLog]
  const sources = [
    ...ownLogs.map((name) => ({ name, by: 'A9.2', expected: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' })),
    ...[...a91Digests.entries()].map(([name, sha]) => ({ name, by: 'A9.1', expected: sha })),
    ...[...a810Digests.entries()].map(([name, sha]) => ({ name, by: 'A8.10', expected: sha })),
  ]
  const sourceRows = sources.map((s) => ({ ...s, actual: existsSync(s.name) ? sha256Of(readFileSync(s.name)) : 'MISSING' }))
  const registerText = [
    `A9.2 — evidence source register, run ${runId} at HEAD ${headNow} (branch ${a92Branch})`,
    `contract ${ROUTE_SELECT_CONTRACT}; adapter interface ${ADAPTER_INTERFACE_CONTRACT}; register ${REGISTER_DOC}`,
    `server log ${serverLogPath ?? 'NOT FOUND'}`,
    ...sourceRows.map((s) => `${s.name}\tproduced by ${s.by}\tSHA-256 ${s.actual}${s.actual === s.expected ? '' : ` (expected ${s.expected})`}`),
    '',
  ].join('\n')
  writeFileSync(registerLog, registerText)
  const ownDigests = [...ownLogs, registerLog].map((name) => ({ name, sha: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' }))
  check(
    'T128',
    'SHA-256 of every original matches',
    ownDigests.every((d) => d.sha !== 'MISSING') && sha256Of(Buffer.from(a91Chain.output)) === ownDigests[0].sha && sha256Of(Buffer.from(evidenceText)) === ownDigests[1].sha && sha256Of(Buffer.from(registerText)) === ownDigests[2].sha &&
      sourceRows.every((s) => s.actual === s.expected && s.actual !== 'MISSING'),
    `${ownDigests.map((d) => `backend/${d.name} ${d.sha}`).join('; ')}; each re-read from disk equals what this run wrote; all ${sourceRows.length - ownLogs.length} logs A9.1 and A8.10 named with a digest match it`,
  )
  const REQUIRED_SECTIONS = ['## Approval record', '## Confirmed decisions', '## Start gate', '## Scope (§9 allowlist, as delivered)', '## Contract register (`A9-ROUTE-SELECT-1`)', '## Route matrix', '## Owner map', '## Owner-fact consistency (K1–K11)', '## Adapter registry and `supports()`', '## Permissions and route', '## Output safety', '## Acceptance runs', '## Handoff']
  const missingSections = REQUIRED_SECTIONS.filter((s) => !registerAtHead.includes(s))
  check(
    'T129',
    'The evidence source register is complete',
    missingSections.length === 0 && sourceRows.length >= 2 + 3 + 4 && sourceRows.every((s) => registerText.includes(s.name)) && registerText.includes(headNow) && registerText.includes(runId),
    missingSections.length === 0
      ? `backend/${registerLog} lists all ${sourceRows.length} evidence sources of this run (A9.2's, A9.1's and A8.10's logs, each with its producer and SHA-256), the run, HEAD and server log; ${REGISTER_DOC} holds all ${REQUIRED_SECTIONS.length} register sections (approval record, decisions, start gate, scope, contract, route matrix, owner map, K1–K11, supports(), permissions, output safety, runs, handoff)`
      : `the register lacks: ${missingSections.join(', ')}`,
  )
  const merged = gitOk(`merge-base --is-ancestor ${headNow} origin/main`)
  check(
    'T130',
    'PR submitted; no self-merge',
    branchMerges.length === 0 && !merged && ['A10-RISK-01 stays OPEN.', 'transportAuthorized` is `false` in every response'].some((s) => registerFlat.includes(s)) && registerFlat.includes('A9.5 owns durable route binding'),
    `this branch holds no merge commit and HEAD is not yet on main (${merged ? 'MERGED' : 'unmerged'}): it goes to review as a pull request and is never merged by its author; the register keeps A10-RISK-01 OPEN and leaves route binding to A9.5; formal owner acceptance is separate from this output`,
  )

  say(`\n[${TAG}] run ${runId} — HEAD ${git('rev-parse HEAD')}`)
  if (failures.length > 0) {
    say(`[${TAG}] ${failures.length} FAILED:`)
    for (const failure of failures) say(`          ${failure}`)
  }
  if (notApplicable > 0) say(`[${TAG}] ${notApplicable} nested item(s) reported N/A with an explicit reason (never a substantive check)`)
  say(`[${TAG}] automated summary: ${passed}/${passed + failed} PASS`)
  say(failed === 0 && passed === 130 ? `[${TAG}] A9.2 ENGINEERING ACCEPTANCE COMPLETE (engineering only; a route candidate is never permission to connect or transmit)` : `[${TAG}] A9.2 FINAL FAIL`)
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
