import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DriverAdapterError } from '@prisma/driver-adapter-utils'
import { Prisma } from '../../../generated/prisma/client.ts'
import { prisma } from '../../shared/database/prisma.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { auth } from '../../shared/auth/auth.ts'
import { formatDateOnly } from '../../shared/rules/date-only.ts'
import { withReadSnapshot } from '../../shared/database/read-snapshot.ts'
import { setConcurrencyProbe } from '../../shared/testing/concurrency-probe.ts'
import { callApi, extractCookieHeader } from '../a1-foundation/integration.http.ts'
import { recordValidationRunInTransaction } from '../../modules/validation-run/validation-run.recorder.ts'
import { activateReferenceDatasetVersion, importReferenceDataset, importReferenceDatasetVersion, validateReferenceDatasetVersion } from '../../modules/reference-dataset/reference-dataset.maintenance.ts'
import { importRelease, recordRightsDecision, registerDatasetCodeSystem } from '../../modules/coding-release/coding-release.service.ts'
import { evaluateCodingRelease, getSubmissionCodingProvenanceOf, recordCodingReceipts, recordValidationScope } from '../../modules/coding-validation/coding-validation.service.ts'
import { verificationStatuses } from '../../modules/coding-validation/coding-validation.types.ts'
import { getFrozenSubmission } from '../../modules/claim-submission/claim-submission.service.ts'
import { SUBMISSION_CONTRACT_VERSION, SUBMISSION_CONTRACT_VERSION_V2 } from '../../modules/claim-submission/claim-submission.types.ts'
import { getCurrentLifecycle } from '../../modules/claim-lifecycle/claim-lifecycle.service.ts'
import { LIFECYCLE_CONTRACT_VERSION } from '../../modules/claim-lifecycle/claim-lifecycle.types.ts'
import { getCorrectionChain } from '../../modules/claim-correction/claim-correction.service.ts'
import { CORRECTION_CONTRACT_VERSION } from '../../modules/claim-correction/claim-correction.types.ts'
import { PROFILE_CONTRACT_VERSION } from '../../modules/claims-exchange-profile/claims-exchange-profile.types.ts'
import { ADAPTER_INTERFACE_CONTRACT, ROUTE_SELECT_CONTRACT } from '../../modules/claims-exchange-route/route.types.ts'
import { selectRouteCandidateOf } from '../../modules/claims-exchange-route/route.service.ts'
import { DUBAI_MAP_CONTRACT } from '../../modules/dubai-claim-mapping/map.types.ts'
import { OUTBOX_CONTRACT } from '../../modules/claims-exchange-outbox/outbox.types.ts'
import { correctionLineageDigest } from '../../modules/claims-exchange-outbox/outbox.lineage.ts'
import { reduceTransportAttempt, type ReducibleTransportEvent } from '../../modules/claims-exchange-transport/transport.reducer.ts'
import { FOREIGN_CORRELATION_ID, observedDigestOf, syntheticPort, transportPortFor } from '../../modules/claims-exchange-transport/transport.synthetic.ts'
import {
  evaluateInvocationOf,
  evaluatePrepareOf,
  getTransportAttemptOf,
  invokeSyntheticAttemptDetail,
  prepareSyntheticAttemptDetail,
} from '../../modules/claims-exchange-transport/transport.service.ts'
import { disconnectTransportWriter } from '../../modules/claims-exchange-transport/transport.repository.ts'
import {
  ATTEMPT_VIEW_KEYS,
  EXTERNAL_RECEIPT_STATUS,
  TRANSPORT_CONTRACT,
  TRANSPORT_WRITER_ROLE,
  abandonReasons,
  attemptStates,
  referReasons,
  syntheticFixtureIds,
  transportEventCodes,
} from '../../modules/claims-exchange-transport/transport.types.ts'
import {
  RunAborted,
  TAG,
  attempt,
  childEnv,
  clearConcurrencyProbes,
  committedCode,
  committedFiles,
  committedProductionCodeOf,
  committedText,
  connectionHosts,
  createReporter,
  failEveryTime,
  failOnce,
  git,
  gitArgs,
  gitOk,
  holdAt,
  importsOf,
  isLoopback,
  pause,
  pgWarnings,
  recordProbes,
  run,
  same,
  sameSet,
  settledWithin,
  sha256Of,
  stable,
  suiteLines,
} from './a96-support.ts'
import { RULES, PROOF_TEXT, branchFactsOf, createProver, levelKey, nestedEntriesOf, type NestedEntry } from './a96-nested.ts'

// A9.6 — focused acceptance for the Transport Attempt & External Transaction Binding (A9-TRANSPORT-ATTEMPT-1, the build
// package with Decision Note v1: changes 2.1 and 2.2 under safeguards 1 and 2; T001–T130 preserved).
//
// Every facility, regulatory profile, clinician, assignment, payer, contract, tariff, code, patient, Encounter, Claim,
// line, diagnosis, pricing run, assessment, approval, freeze, lifecycle event and correction link is created through its
// accepted owner route by synthetic members of two synthetic organizations; every A9.1 configuration through the A9.1
// routes; every A9.5 intent and governance event through the A9.5 routes. The READY_FOR_REVIEW validation runs are
// recorded through the A5.7 recorder (and, for A5-VAL-2, the CRG coding-release findings and receipts on the same
// transaction), exactly as the merged A9.5 acceptance records them; the synthetic CRG editions, rights and the one
// SYNTHETIC validation scope go through the CRG writers.
//
// Owner states no route can produce are planted the accepted ways only, inside a transaction that is ALWAYS rolled back
// (session_replication_role = replica for the planting, restored to origin before anything is judged, so every A9.6
// guard fires), and judged there through the service's read-only evaluation exports. Direct SQL against the two A9.6
// tables also runs only inside such a transaction. The only transport port is the in-process synthetic one: nothing in
// this suite connects to, tests against or sends anything to any external system.

const { state, say, check, section, progress } = createReporter()

const runId = `A96-${Date.now()}`
const runToken = runId.toLowerCase().replace(/[^a-z0-9]/g, '')
const baseUrl = process.env.A1_IT_BASE_URL as string
const adminEmail = process.env.A1_IT_ADMIN_EMAIL as string
const adminPassword = process.env.A1_IT_ADMIN_PASSWORD as string
const org = process.env.A1_IT_ORGANIZATION_ID as string
const otherOrg = process.env.A1_IT_OTHER_ORGANIZATION_ID as string
const dbContainer = process.env.A3_IT_DB_CONTAINER ?? 'sbn-billing-db-1'
const a96Branch = 'feature/a9-6-transport-attempt'
const a95Branch = 'feature/a9-5-outbox-intent'
const a94Branch = 'feature/a9-4-dubai-claim-mapping'
// The accepted merges this branch stands on, as the start gate and the register record them.
const A95_MERGE = 'aa8aed866305643ec454a5b161cdaf07673b794b'
const A95_ACCEPTED_HEAD = 'a658bc0'
const A94_MERGE = '762683a3b487dcc5a8ce978aaec54e7f4dba6779'
const A93_MERGE = '17146fd1890bfba20b0d893b68ea7df4276f6937'
const A92_MERGE = '6445566ad0872136c79340af5584d662541da41f'
const A91_MERGE = '5cd1bc2cd046dcec8123dae037e8a0f977acf3c0'
const MISSING = '11111111-1111-4111-8111-111111111111'
const MODULE_DIR = 'backend/src/modules/claims-exchange-transport'
const HARNESS_DIR = 'backend/src/integration/a9-transport-binding'
const REGISTER_DOC = 'docs/A9_Transport_Attempt_Contract.md'
const A95_REGISTER_DOC = 'docs/A9_Outbox_and_Dispatch_Governance.md'
const A95_MIGRATION_DIR = 'backend/prisma/migrations/20261213090000_a9_5_claims_exchange_outbox'
// Implementation choice 1 — the administrator's provisioning and verification of the transport writer login.
const PROVISION_SCRIPT = 'backend/src/scripts/provision-claims-transport-writer.ts'
const PROVISION_COMMAND = 'node --env-file=.env src/scripts/provision-claims-transport-writer.ts'
// Register decision 8: the CI provisioning change travels in this branch, confined to this one workflow file.
const CI_WORKFLOW = '.github/workflows/regression.yml'
const MIGRATION_NAME = '20261215090000_a9_6_claims_exchange_transport'
const MIGRATION_DIR = `backend/prisma/migrations/${MIGRATION_NAME}`
const MIGRATION_FILE = `${MIGRATION_DIR}/migration.sql`
const SCRIPT = 'test:a9:transport-attempt'
const SCRIPT_COMMAND = 'node --env-file=.env src/integration/a9-transport-binding/a9-transport-binding.integration.ts'
const A95_SCRIPT = 'test:a9:outbox-intent'
const MODULE_FILES = [
  'transport.types.ts',
  'transport.validation.ts',
  'transport.reducer.ts',
  'transport.synthetic.ts',
  'transport.repository.ts',
  'transport.service.ts',
  'transport.route.ts',
  'transport.reducer.test.ts',
  'transport.validation.test.ts',
].map((f) => `${MODULE_DIR}/${f}`)
const UNIT_TESTS = ['transport.reducer.test.ts', 'transport.validation.test.ts'].map((f) => `${MODULE_DIR}/${f}`)
// The additive extension points besides the new module, harness, migration, register and provisioning script.
const EXTENSION_POINTS = [
  'backend/src/app.ts',
  'backend/package.json',
  'backend/prisma/schema.prisma',
  'backend/src/shared/authorization/authorization.types.ts',
  'backend/src/scripts/bootstrap-authz-dev.ts',
  'backend/src/modules/audit/audit.types.ts',
  'backend/src/shared/errors/error.types.ts',
  'backend/src/scripts/verify-migration-replay.ts',
  'tools/regression/pr-suite.txt',
]
const A6_OWNER_DIRS = ['backend/src/modules/claim-submission', 'backend/src/modules/claim-evidence', 'backend/src/modules/claim-payload', 'backend/src/modules/claim-lifecycle']
const A69_OWNER_DIRS = ['backend/src/modules/claim-correction']
const CRG_OWNER_DIRS = ['backend/src/modules/coding-release', 'backend/src/modules/coding-validation']
const A9_PROFILE_ROUTE_DIRS = ['backend/src/modules/claims-exchange-profile', 'backend/src/modules/claims-exchange-route']
const A94_DIR = 'backend/src/modules/dubai-claim-mapping'
const A95_DIR = 'backend/src/modules/claims-exchange-outbox'
const A9_OWNER_DIRS = [...A9_PROFILE_ROUTE_DIRS, 'backend/src/modules/exchange-intent', A94_DIR, A95_DIR]
const ATTEMPTS = 'claims_exchange_transport_attempts'
const TEVENTS = 'claims_exchange_transport_events'
const INTENTS = 'claims_exchange_outbox_intents'
const OEVENTS = 'claims_exchange_outbox_events'
const AUDIT_ACTION = 'claims_exchange_transport.recorded'
const DUBAI_ROUTE = 'DUBAI_DHPO_ECLAIMLINK'
const SYNTHETIC_ROUTE = 'CONTROLLED_SYNTHETIC'
const SYN_KEY = { routeType: SYNTHETIC_ROUTE, environment: 'SYNTHETIC' }
const SANDBOX_KEY = { routeType: DUBAI_ROUTE, environment: 'SANDBOX' }
const PRODUCTION_KEY = { routeType: DUBAI_ROUTE, environment: 'PRODUCTION' }
const SERVICE_DATE = '2026-06-15'
const [VERIFIED_STATUS, LEGACY_STATUS] = verificationStatuses
const NOT_COMMITTED = 'A96_ROLLED_BACK'
const [OBSERVED, TIMEOUT, WRONG_CORRELATION, ABORT_AFTER_BEGIN] = syntheticFixtureIds
// The package's vocabulary (implementation choice 7), copied here from the register so that the code is judged against it.
const PACKAGE = {
  events: ['CREATE_ATTEMPT', 'BEGIN_INVOCATION', 'RECORD_SYNTHETIC_OBSERVATION', 'ABANDON_BEFORE_START', 'REFER_TO_A9_8'],
  states: ['PREPARED', 'INVOCATION_UNKNOWN', 'SYNTHETIC_OBSERVED', 'ABANDONED_PRE_START', 'REFERRED_UNRESOLVED'],
  abandonReasons: ['REQUEST_WITHDRAWN', 'OWNER_STATE_CHANGED', 'GOVERNANCE_DIRECTION'],
  referReasons: ['SYNTHETIC_TIMEOUT', 'CORRELATION_MISMATCH', 'OUTCOME_NOT_RECORDED'],
  fixtures: ['SYN-OBSERVED-1', 'SYN-TIMEOUT-1', 'SYN-WRONG-CORRELATION-1', 'SYN-ABORT-AFTER-BEGIN-1'],
  permissions: ['claimsTransport.prepare', 'claimsTransport.simulate', 'claimsTransport.read'],
  errors: ['CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'CLAIMS_TRANSPORT_PREDECESSOR_MISMATCH', 'CLAIMS_TRANSPORT_TRANSITION_REFUSED', 'CLAIMS_TRANSPORT_CONFLICT', 'CLAIMS_TRANSPORT_INTEGRITY'],
  journalKeys: [
    'attemptId', 'eventId', 'outboxIntentId', 'submissionId', 'eventCode', 'reasonCode', 'sequence', 'syntheticFixtureId', 'observedSha256', 'routeType', 'environment', 'preparedBytesSha256',
    'preparedBytesLength', 'releaseEventId', 'correctionLineageDigest', 'crgCodingStatus', 'contractVersion', 'externalTransactionId', 'transportAuthorized',
  ],
}

async function main() {
  for (const [key, value] of Object.entries({ baseUrl, adminEmail, adminPassword, org, otherOrg })) if (!value) throw new Error(`missing integration env for ${key}`)
  // Change 2.2 — every pg client warning this process sees is kept with the phase that produced it (T120).
  const driverWarnings: { phase: string; message: string }[] = []
  let warningPhase = 'setup'
  process.on('warning', (warning) => {
    if (/Calling client\.query\(\) when the client is already executing a query/.test(warning.message)) driverWarnings.push({ phase: warningPhase, message: warning.message })
  })

  const headAtStart = git('rev-parse HEAD')
  say(`[${TAG}] A9.6 transport attempt (${TRANSPORT_CONTRACT}) — run ${runId}`)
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
    if (!(await waitFor(async () => (await ready()) === 200, 60_000))) throw new RunAborted(`the API at ${baseUrl} is not ready before ${what}; start it with \`npm start\``)
  }

  // A synthetic partial role left by an interrupted earlier run is removed before anything is judged.
  const removeSyntheticRoles = async () => {
    for (const role of await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_A96_' } }, select: { id: true } })) {
      await prisma.membershipRole.deleteMany({ where: { roleId: role.id } })
      await prisma.rolePermission.deleteMany({ where: { roleId: role.id } })
      await prisma.role.delete({ where: { id: role.id } })
    }
  }
  await removeSyntheticRoles()

  // ---------------------------------------------------------------- facts taken before this suite writes anything
  const originMain = git('rev-parse origin/main')
  const shortMain = originMain.slice(0, 7)
  const dirtyAtStart = git('status --porcelain').split(/\r?\n/).filter(Boolean)
  const onMainAndHead = (sha: string) => sha.length === 40 && gitOk(`merge-base --is-ancestor ${sha} origin/main`) && gitOk(`merge-base --is-ancestor ${sha} HEAD`)
  const treeOf = (sha: string) => gitArgs(['rev-parse', `${sha}^{tree}`])
  const mergeOf = (name: string) => gitArgs(['log', 'origin/main', '--merges', `--grep=${name}$`, '-n', '1', '--format=%H'])
  const ownerFilesUnchanged = (dirs: string[]) => {
    const files = dirs.flatMap((dir) => committedFiles(dir))
    const changed = files.filter((f) => committedText(f) !== committedText(f, 'origin/main'))
    return { files, changed }
  }
  const changedPaths = git('diff --name-only origin/main...HEAD').split(/\r?\n/).filter(Boolean)
  const migrationDirsAt = (ref: string) => git(`ls-tree -d --name-only --full-tree ${ref} backend/prisma/migrations/`).split(/\r?\n/).filter((line) => /\/\d{14}_/.test(line))
  const headMigrationDirs = migrationDirsAt('HEAD')
  const mainMigrationDirs = migrationDirsAt('origin/main')
  const mainTables = new Set(mainMigrationDirs.flatMap((dir) => [...gitArgs(['show', `origin/main:${dir}/migration.sql`]).matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1])))
  const dbTables = async () => (await prisma.$queryRawUnsafe<{ t: string }[]>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`)).map((r) => r.t)
  const appliedChecksums = await prisma.$queryRawUnsafe<{ migration_name: string; checksum: string }[]>(`SELECT migration_name, checksum FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`)
  const checksumMismatch = headMigrationDirs.filter((dir) => {
    const name = dir.split('/').pop() as string
    const applied = appliedChecksums.find((row) => row.migration_name === name)
    const onDisk = `prisma/migrations/${name}/migration.sql`
    const blob = spawnSync('git', ['show', `HEAD:${dir}/migration.sql`], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }).stdout ?? Buffer.alloc(0)
    return !applied || !((blob.length > 0 && sha256Of(blob) === applied.checksum) || (existsSync(onDisk) && sha256Of(readFileSync(onDisk)) === applied.checksum))
  })

  // Preservation (T030, T114–T118): every table but the auth runtime's own and the two A9.6 tables, digested before this
  // suite writes anything. At the end, the rows older than this cutoff (by the table's creation or recording timestamp)
  // must hash exactly as they did: rows this run adds through the owner routes are new rows, never changes. A table
  // without such a timestamp keeps every starting row hash.
  const tableDigest = async (tables: string[]) => {
    const digest: Record<string, string> = {}
    for (const table of tables) {
      const [row] = await prisma.$queryRawUnsafe<{ n: string; h: string }[]>(`SELECT count(*)::text AS n, coalesce(sum(hashtextextended(t::text, 0)), 0)::text AS h FROM "${table}" t`)
      digest[table] = `${row.n}:${row.h}`
    }
    return digest
  }
  const allTables = async () => (await prisma.$queryRawUnsafe<{ t: string }[]>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`)).map((r) => r.t)
  const PRESERVE_EXCLUDED = new Set(['session', 'verification', '_prisma_migrations', ATTEMPTS, TEVENTS])
  const TS_PRIORITY = ['created_at', 'recorded_at', 'occurred_at', 'createdAt']
  const tsColumns = new Map(
    (await prisma.$queryRawUnsafe<{ t: string; c: string }[]>(`SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND column_name = ANY($1::text[])`, TS_PRIORITY))
      .sort((a, b) => TS_PRIORITY.indexOf(b.c) - TS_PRIORITY.indexOf(a.c))
      .map((r) => [r.t, r.c] as const),
  )
  const windowTables = (await allTables()).filter((t) => t !== 'session' && t !== 'verification')
  const preservedTables = (await allTables()).filter((t) => !PRESERVE_EXCLUDED.has(t))
  const cutoff = (await prisma.$queryRaw<{ at: Date }[]>`SELECT clock_timestamp() AS at`)[0].at
  const startDigest = await tableDigest(preservedTables)
  const startRowHashes: Record<string, string[]> = {}
  for (const t of preservedTables.filter((name) => !tsColumns.has(name)))
    startRowHashes[t] = (await prisma.$queryRawUnsafe<{ h: string }[]>(`SELECT hashtextextended(t::text, 0)::text AS h FROM "${t}" t`)).map((r) => r.h)
  const groupOf = (t: string) => {
    if (/^claims_exchange_outbox_/.test(t)) return 'A95'
    if (/^claims_exchange_profile_/.test(t)) return 'A9'
    if (/^(user|account|organizations|organization_memberships|membership_roles|roles|role_permissions|permissions|facilities|facility_regulatory_profiles|clinicians|clinician_facility_assignments|clinician_specialty_assignments|specialties|payers|tpas|networks|insurance_products|product_networks|provider_contracts|contract_facilities|tariff_schedules|tariff_schedule_versions|tariff_rates|services|diagnosis_codes|procedure_codes|external_identifiers|audit_events)$/.test(t))
      return 'A1A2'
    if (/^(rule_|source_interpretations$|reference_dataset|crg_)/.test(t)) return 'A3'
    if (/^(patients$|encounters$|encounter_|insurance_memberships$)/.test(t)) return 'A4'
    if (/^(eligibility_|prior_authorization|authorization_lines$|evidence_|validation_|pre_claim_)/.test(t)) return 'A5'
    if (t === 'claim_freeze_lifecycle_events') return 'A68'
    if (t === 'claim_correction_links') return 'A69'
    if (/^claim_freeze/.test(t)) return 'A67'
    if (/^(claims$|claim_)/.test(t)) return 'A6'
    return 'A7A8'
  }
  // The tables this suite's own fixtures and owner-route writes add rows to.
  const SUITE_WRITTEN = new Set([
    'user', 'account', 'session', 'verification', 'organization_memberships', 'membership_roles', 'roles', 'role_permissions', 'permissions', 'facilities', 'facility_regulatory_profiles', 'clinicians',
    'clinician_facility_assignments', 'payers', 'provider_contracts', 'contract_facilities', 'tariff_schedules', 'tariff_schedule_versions', 'tariff_rates', 'services', 'diagnosis_codes', 'procedure_codes',
    'patients', 'encounters', 'audit_events', 'claims', 'claims_exchange_profile_versions', 'claims_exchange_profile_events', INTENTS, OEVENTS, ATTEMPTS, TEVENTS, '_prisma_migrations',
  ])
  const allowedGrowth = (t: string) => SUITE_WRITTEN.has(t) || /^(crg_|reference_dataset|validation_|claim_|encounter_|pre_claim_)/.test(t)
  const preservedState = async () => {
    const changed: string[] = []
    const grown: string[] = []
    for (const t of preservedTables) {
      const col = tsColumns.get(t)
      if (col) {
        const [old] = await prisma.$queryRawUnsafe<{ n: string; h: string }[]>(`SELECT count(*)::text AS n, coalesce(sum(hashtextextended(t::text, 0)), 0)::text AS h FROM "${t}" t WHERE "${col}" < $1::timestamptz`, cutoff)
        if (`${old.n}:${old.h}` !== startDigest[t]) changed.push(t)
        const [fresh] = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${t}" WHERE "${col}" >= $1::timestamptz`, cutoff)
        if (fresh.n > 0) grown.push(t)
      } else {
        const now = (await prisma.$queryRawUnsafe<{ h: string }[]>(`SELECT hashtextextended(t::text, 0)::text AS h FROM "${t}" t`)).map((r) => r.h)
        const left = new Map<string, number>()
        for (const h of now) left.set(h, (left.get(h) ?? 0) + 1)
        let missingRows = 0
        for (const h of startRowHashes[t]) {
          const n = left.get(h) ?? 0
          if (n === 0) missingRows += 1
          else left.set(h, n - 1)
        }
        if (missingRows > 0) changed.push(t)
        if (now.length > startRowHashes[t].length) grown.push(t)
      }
    }
    return { tables: preservedTables, changed, grown }
  }
  const runStartedAt = new Date(Number(runId.slice(4)))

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
  // Every A9.6 response body of the run is kept, so the privacy checks can search all of them.
  const transportBodies: { method: string; path: string; status: number; body: any }[] = []
  const api = async (method: string, path: string, body?: unknown, who: Who = asAdmin) => {
    const res = await httpCall(path, who(body === undefined ? { method } : { method, body: JSON.stringify(body) }))
    if (res.status >= 500) {
      if (outageWindow) explainedServerErrors += 1
      else serverErrors += 1
    }
    if (/synthetic-attempts|claim-transport-attempts/.test(path)) transportBodies.push({ method, path, status: res.status, body: res.body })
    return { status: res.status, body: res.body as any }
  }
  const post = (path: string, body: unknown, who: Who = asAdmin) => api('POST', path, body, who)
  const get = (path: string, who: Who = asAdmin) => api('GET', path, undefined, who)
  const errorCode = (body: any) => body?.error?.code as string | undefined
  const reasonOf = (body: any) => body?.error?.reason as string | undefined
  const strip = (body: any) => JSON.stringify(body, (k, v) => (k === 'requestId' ? undefined : v))
  // Raw database text in a response body: SQL keywords, a stack frame, or a physical table, guard, role or function name.
  const rawError = (body: unknown) => {
    const text = JSON.stringify(body ?? {})
    return /\bat [\w.$<>]+ \(|\.ts:\d+:\d+|prisma|SELECT |INSERT |constraint|trigger|sqlstate|55P03|40001/i.test(text) || /claims_exchange_(transport|outbox)_|claim_freezes|crg_|sbn_claims_(transport|outbox)_writer/.test(text)
  }

  // Synthetic users: Better Auth's own server-side user and credential creation, then a membership.
  const authContext = await auth.$context
  const roleId = async (code: string) => (await prisma.role.findUniqueOrThrow({ where: { code }, select: { id: true } })).id
  const adminRoleId = await roleId('ORG_ADMIN')
  const viewerRoleId = await roleId('ORG_VIEWER')
  type Member = { id: string; email: string; membershipId: string; who: Who; cookie: string }
  const provisionMember = async (label: string, organizationId = org, role: string | null = adminRoleId): Promise<Member> => {
    const email = `${runToken}-${label}@transport.sbn.test`
    const secretValue = randomBytes(24).toString('base64url')
    const user = await authContext.internalAdapter.createUser({ email, name: `Synthetic member ${label}`, emailVerified: false }, { method: 'email-password' })
    await authContext.internalAdapter.linkAccount({ userId: user.id, providerId: 'credential', issuer: 'local:credential', accountId: user.id, password: await authContext.password.hash(secretValue) })
    const membership = await prisma.organizationMembership.create({ data: { organizationId, userId: user.id } })
    if (role) await prisma.membershipRole.create({ data: { membershipId: membership.id, roleId: role } })
    const signed = await signIn(email, secretValue)
    if (signed.status !== 200) throw new Error(`fixture member ${label} could not sign in (${signed.status})`)
    return { id: user.id as string, email, membershipId: membership.id as string, who: as(signed.cookie), cookie: signed.cookie }
  }
  // REG registers A9.1 configurations; REV reviews; SUS suspends; B approves Claims (A6.5 requires a reviewer other than
  // the creator); OR registers outbox intents; OG governs them; TA prepares and invokes attempts; TB is a second transport
  // member; V is a Viewer; NR has no role; PT holds a synthetic role this run narrows permission by permission; O is the
  // other tenant's Admin.
  const REG = await provisionMember('reg')
  const REV = await provisionMember('rev')
  const SUS = await provisionMember('sus')
  const B = await provisionMember('b')
  const OR = await provisionMember('outbox-registrar')
  const OG = await provisionMember('outbox-governor')
  const TA = await provisionMember('transport-a')
  const TB = await provisionMember('transport-b')
  const V = await provisionMember('viewer', org, viewerRoleId)
  const NR = await provisionMember('norole', org, null)
  const PT = await provisionMember('partial', org, null)
  const O = await provisionMember('o', otherOrg)
  const partialRole = await prisma.role.create({ data: { code: `SYNTHETIC_A96_${runToken.toUpperCase()}`, name: `Synthetic A9.6 partial role ${runId}` } })
  await prisma.membershipRole.create({ data: { membershipId: PT.membershipId, roleId: partialRole.id } })
  const permissionId = async (code: string) => (await prisma.permission.findUniqueOrThrow({ where: { code }, select: { id: true } })).id
  const grantPartial = async (codes: readonly string[]) => {
    await prisma.rolePermission.deleteMany({ where: { roleId: partialRole.id } })
    for (const code of codes) await prisma.rolePermission.create({ data: { roleId: partialRole.id, permissionId: await permissionId(code) } })
  }
  const creatorId = (await prisma.user.findFirstOrThrow({ where: { email: adminEmail }, select: { id: true } })).id
  const utcDate = async () => (await prisma.$queryRaw<{ d: string }[]>`SELECT to_char((transaction_timestamp() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS d`)[0].d
  const today = await utcDate()
  const key = (suffix: string) => `${runId}-${suffix}`
  const must = (label: string, res: { status: number; body: any }, expected = 201) => {
    if (res.status !== expected) throw new Error(`fixture ${label}: expected ${expected}, got ${res.status} ${errorCode(res.body) ?? ''} ${reasonOf(res.body) ?? ''} ${String(res.body?.error?.message ?? '').slice(0, 160)}`)
    return res.body
  }
  const okValue = <T>(label: string, result: { ok: true; value: T } | { ok: false; message: string }): T => {
    if (!result.ok) throw new Error(`fixture ${label} was refused: ${result.message}`)
    return result.value
  }

  // ---------------------------------------------------------------- fixtures: CRG, A2, A9.1, A4–A6, A9.5
  section('Fixtures through the CRG writers and the A2, A9.1, A4, A5, A6 and A9.5 owner routes: one SYNTHETIC CRG scope (the only scope this run enables), DHA facilities with A9.1 configurations, a V2 facility, released Claims and their A9.5 intents')
  warningPhase = 'fixtures'
  const maintenanceActor = { actorRef: `a96-harness:${runId}`, reason: 'synthetic A9.6 fixture' }
  const JUR = 'AE-DU'
  // Codes and authorities from the run's digits only, upper-case, as CRG stores them (the A9.4 fixture rule).
  const codeToken = runId.slice(4)
  const CODE1 = `Q${codeToken}.1`
  const CODE2 = `Q${codeToken}.2`
  const PCODE = `P${codeToken}`
  const AUTH_A = `SYN-A96-${codeToken}`
  const artifactOf = (label: string, codes: readonly string[]) => {
    const lines = codes.map((code, i) => `${label}-r${i + 1}\t${code}`)
    const bytes = Buffer.from(lines.map((line) => `${line}\n`).join(''), 'utf8')
    const rows = codes.map((code, i) => ({ sourceRowId: `${label}-r${i + 1}`, code, sourceRowSha256: sha256Of(Buffer.from(lines[i], 'utf8')) }))
    const fingerprint = sha256Of(Buffer.from([...rows].sort((a, b) => Buffer.compare(Buffer.from(a.sourceRowId), Buffer.from(b.sourceRowId))).map((r) => `${r.sourceRowId}\t${r.code}\t${r.sourceRowSha256}\n`).join(''), 'utf8'))
    return { bytes, sha: sha256Of(bytes), fingerprint }
  }
  const rights = async (authority: string, codeSystem: string, rightsStatus: 'APPROVED' | 'BLOCKED') =>
    okValue('rights', await recordRightsDecision({ jurisdictionCode: JUR, authorityCode: authority, codeSystem, rightsStatus, decisionReference: `synthetic fixture ${runId}` }))
  const datasetFor = async (label: string, authority: string, codeSystem: string) => {
    const datasetId = okValue(`${label} dataset`, await importReferenceDataset({ datasetKey: key(label), displayName: `${runId} ${label}`, jurisdictionCode: JUR, authorityCode: authority })).id
    okValue(`${label} mapping`, await registerDatasetCodeSystem({ datasetId, codeSystem, purpose: 'CLAIM_CODING' }))
    return datasetId
  }
  const editionOf = async (label: string, datasetId: string, from: string, to: string | null, codes: string[]) => {
    const artifact = artifactOf(label, codes)
    const versionId = okValue(`${label} version`, await importReferenceDatasetVersion({ datasetId, sourceVersionId: null, version: label, retrievedAt: new Date().toISOString(), effectiveFrom: from, effectiveTo: to, contentHash: artifact.sha })).id
    okValue<unknown>(
      `${label} import`,
      (await importRelease({ datasetVersionId: versionId, artifactFormat: 'CRG-SYNTHETIC-TSV-1', artifactBase64: artifact.bytes.toString('base64'), sourceFileSha256: artifact.sha, membershipFingerprintSha256: artifact.fingerprint, sourceUri: `synthetic:${runId}/${label}`, publisher: 'Synthetic A9.6 fixture', expectedRowCount: codes.length })) as never,
    )
    okValue('validate', await validateReferenceDatasetVersion(versionId, 'VALIDATED', maintenanceActor))
    okValue('activate', await activateReferenceDatasetVersion(versionId, maintenanceActor))
    return versionId
  }
  // AUTH_A: one ICD-10-CM edition and one CPT edition, both APPROVED, its SYNTHETIC scope ENABLED (the V2 freeze).
  await rights(AUTH_A, 'ICD-10-CM', 'APPROVED')
  await rights(AUTH_A, 'CPT', 'APPROVED')
  await editionOf('dx2021', await datasetFor('dx', AUTH_A, 'ICD-10-CM'), '2021-01-01', null, [CODE1, CODE2])
  await editionOf('cpt', await datasetFor('px', AUTH_A, 'CPT'), '2021-01-01', null, [PCODE])
  await recordValidationScope({ jurisdictionCode: JUR, authorityCode: AUTH_A, scopeStatus: 'ENABLED', decisionReference: `synthetic fixture ${runId}` })

  // A2 facilities with their regulatory profiles, activated through A2.
  type ProfileSpec = { jurisdictionCode: string; regulatoryAuthorityCode: string; effectiveFrom?: string; effectiveTo?: string | null }
  type Facility = { id: string; label: string; profiles: string[] }
  const DUBAI: ProfileSpec = { jurisdictionCode: 'AE-DU', regulatoryAuthorityCode: 'DHA' }
  const makeFacility = async (label: string, specs: ProfileSpec[]): Promise<Facility> => {
    const created = must(`facility ${label}`, await post(`/api/organizations/${org}/facilities`, { name: `${runId} ${label}` }))
    const profiles: string[] = []
    for (const spec of specs) {
      const body = { jurisdictionCode: spec.jurisdictionCode, regulatoryAuthorityCode: spec.regulatoryAuthorityCode, effectiveFrom: spec.effectiveFrom ?? '2025-01-01', effectiveTo: spec.effectiveTo ?? null }
      const profile = must(`${label} regulatory profile`, await post(`/api/facilities/${created.id}/regulatory-profiles`, body))
      must(`${label} profile activation`, await post(`/api/facility-regulatory-profiles/${profile.id}/activate`, {}), 200)
      profiles.push(profile.id)
    }
    return { id: created.id, label, profiles }
  }
  // FS: Dubai SANDBOX and PRODUCTION reviewed and a CONTROLLED_SYNTHETIC configuration (the main facility). FSU: a
  // synthetic configuration suspended after an attempt was prepared (T035). FR: a synthetic configuration superseded after
  // an attempt was prepared (T037). FV2: the SYNTHETIC CRG authority (an A6-SUBMISSION-2 freeze) with a synthetic
  // configuration (T047).
  const FS = await makeFacility('main', [DUBAI])
  const FSU = await makeFacility('suspended-after-prepare', [DUBAI])
  const FR = await makeFacility('superseded-after-prepare', [DUBAI])
  const FV2 = await makeFacility('v2-synthetic-authority', [{ jurisdictionCode: JUR, regulatoryAuthorityCode: AUTH_A, effectiveFrom: '2020-01-01' }])
  const facilities = [FS, FSU, FR, FV2]

  const P = (facility: { id: string }) => `/api/facilities/${facility.id}/claims-exchange-profiles`
  const register = (facility: { id: string }, body: unknown, who: Who = REG.who) => post(P(facility), body, who)
  const review = (facility: { id: string }, versionId: string, body: unknown, who: Who = REV.who) => post(`${P(facility)}/${versionId}/reviews`, body, who)
  const suspend = (facility: { id: string }, versionId: string, body: unknown, who: Who = SUS.who) => post(`${P(facility)}/${versionId}/suspensions`, body, who)
  let refCounter = 0
  const ref = (namespace: string, what: string) => `${namespace}synthetic.${runToken}.${what}-${(refCounter += 1)}`
  // Every reference value this run issues to A9.1: none may appear in any A9.6 answer, journal row or log (T096, T104).
  const issuedReferences: string[] = []
  const registration = (over: Record<string, unknown> = {}) => {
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
      onboardingEvidence: { reference: evidenceRef, issuer: 'SBN Synthetic Onboarding Desk', retrievedOn: today, checksumSha256: sha256Of(Buffer.from(evidenceRef)), validUntil: null },
      supersedesVersionId: null,
      ...over,
    }
  }
  const syntheticConfig = (over: Record<string, unknown> = {}) => registration({ routeType: SYNTHETIC_ROUTE, environment: 'SYNTHETIC', credentialSecretReference: null, ...over })
  const approve = (priorEventId: string) => ({ priorEventId, decisionCode: 'APPROVE_INTERNAL_CONFIGURATION', reasonCode: null })
  const lastEventOf = (view: any) => view?.events?.[view.events.length - 1]?.eventId as string
  const approvedOn = async (facility: Facility, body: Record<string, unknown>) => {
    const v = must(`${facility.label} register`, await register(facility, body))
    return must(`${facility.label} approve`, await review(facility, v.versionId, approve(lastEventOf(v))))
  }
  const VS = await approvedOn(FS, syntheticConfig())
  await approvedOn(FS, registration())
  await approvedOn(FS, registration({ environment: 'PRODUCTION' }))
  const VSU = await approvedOn(FSU, syntheticConfig())
  const VR1 = await approvedOn(FR, syntheticConfig())
  await approvedOn(FV2, syntheticConfig())

  // A2 masters, the A4 patient and Encounters, the commercial context, and A5.7 runs.
  const clinician = must('clinician', await post(`/api/organizations/${org}/clinicians`, { displayName: `${runId} clinician` }))
  for (const f of facilities) must(`assignment ${f.label}`, await post(`/api/clinicians/${clinician.id}/facility-assignments`, { facilityId: f.id, effectiveFrom: '2020-01-01', effectiveTo: null }))
  const patient = must('patient', await post(`/api/organizations/${org}/patients`, { givenName: 'Synthetic', familyName: `${runId}-P`, dateOfBirth: '1990-01-01' }))
  const DX1 = must('diagnosis', await post(`/api/organizations/${org}/diagnosis-codes`, { code: CODE1, displayName: `${runId} synthetic diagnosis` })).id as string
  const PCPT = must('procedure', await post(`/api/organizations/${org}/procedure-codes`, { internalCode: key('pcpt'), displayName: `${runId} synthetic procedure`, codeSystem: 'CPT', externalCode: PCODE })).id as string
  const svc = must('service', await post(`/api/organizations/${org}/services`, { internalCode: key('SB'), displayName: `${runId} service` }))
  const payer = must('payer', await post(`/api/organizations/${org}/payers`, { displayName: `${runId} payer` }))
  const contract = must('contract', await post(`/api/organizations/${org}/provider-contracts`, { contractKey: key('C'), displayName: `${runId} contract`, payerId: payer.id, effectiveFrom: '2020-01-01', effectiveTo: null }))
  for (const f of facilities) must('contract facility', await post(`/api/provider-contracts/${contract.id}/contract-facilities`, { facilityId: f.id }))
  const schedule = must('schedule', await post(`/api/provider-contracts/${contract.id}/tariff-schedules`, { tariffKey: key('T'), displayName: `${runId} tariff` }))
  const tariffVersion = must('tariff version', await post(`/api/tariff-schedules/${schedule.id}/versions`, { version: key('V'), effectiveFrom: '2026-01-01', effectiveTo: null }))
  must('service rate', await post(`/api/tariff-schedule-versions/${tariffVersion.id}/rates`, { modifierCodes: [], currencyCode: 'AED', selectorKind: 'SERVICE', serviceId: svc.id, unitTariffAmount: '12.1250' }))
  must('procedure rate', await post(`/api/tariff-schedule-versions/${tariffVersion.id}/rates`, { modifierCodes: [], currencyCode: 'AED', selectorKind: 'PROCEDURE_CODE', procedureCodeId: PCPT, unitTariffAmount: '125.2500' }))
  must('tariff verification', await post(`/api/tariff-schedule-versions/${tariffVersion.id}/verification`, { verificationStatus: 'VERIFIED' }), 200)
  type Built = { id: string; diagnoses: string[]; activities: string[] }
  const encounterAt = async (facility: Facility, serviceDate: string): Promise<Built> => {
    const e = must(`encounter ${facility.label}`, await post(`/api/patients/${patient.id}/encounters`, { facilityId: facility.id, clinicianId: clinician.id, serviceDate, insuranceMembershipId: null }))
    const built: Built = { id: e.id, diagnoses: [], activities: [] }
    built.diagnoses.push(must('encounter diagnosis', await post(`/api/encounters/${e.id}/diagnoses`, { diagnosisCodeId: DX1 })).id)
    built.activities.push(must('procedure activity', await post(`/api/encounters/${e.id}/activities`, { procedureCodeId: PCPT, quantity: '1' })).id)
    built.activities.push(must('service activity', await post(`/api/encounters/${e.id}/activities`, { serviceId: svc.id, quantity: '1' })).id)
    return built
  }
  const contextOf = async (encounterId: string) => {
    const row = await prisma.encounter.findUniqueOrThrow({ where: { id: encounterId }, select: { facilityId: true, facilityRegulatoryProfileId: true, serviceDate: true } })
    return {
      serviceDate: formatDateOnly(row.serviceDate) as string, facilityId: row.facilityId, facilityRegulatoryProfileId: row.facilityRegulatoryProfileId, insuranceMembershipId: null,
      payerId: payer.id as string | null, tpaId: null, networkId: null, insuranceProductId: null, providerContractId: contract.id as string | null, tariffScheduleId: schedule.id as string | null,
      tariffScheduleVersionId: tariffVersion.id as string | null,
    }
  }
  const synthetic = (layer: string, findingCode: string, extra: Record<string, unknown> = {}) => ({ layer, outcome: 'PASS', findingCode, message: 'Synthetic finding.', ...extra })
  // The A5.7 recorder (and, for A5-VAL-2, the CRG evaluation) runs on this process's own client: any pg client warning it
  // raises is kept under its own phase, with the module that raised it (change 2.2, T120).
  const readyRun = async (built: Built, validatorVersion: 'A5-VAL-1' | 'A5-VAL-2') => {
    warningPhase = 'fixtures: A5.7 recorder'
    try {
      return await readyRunOn(built, validatorVersion)
    } finally {
      await pause(0)
      warningPhase = 'fixtures'
    }
  }
  const readyRunOn = async (built: Built, validatorVersion: 'A5-VAL-1' | 'A5-VAL-2') =>
    prisma.$transaction(async (tx) => {
      const coding = validatorVersion === 'A5-VAL-2' ? await evaluateCodingRelease(built.id, tx) : { drafts: [], plans: [] }
      const findings = [
        synthetic('TECHNICAL', 'TECHNICAL_CONTEXT_VALID'),
        ...built.diagnoses.map((encounterDiagnosisId) => synthetic('CODING', 'SYNTHETIC_PASS', { encounterDiagnosisId })),
        ...built.activities.map((encounterActivityId) => synthetic('CONTRACT', 'SYNTHETIC_PASS', { encounterActivityId })),
        ...coding.drafts.map((d) => ({ layer: 'CODING', outcome: d.outcome, findingCode: d.findingCode, message: d.message, encounterDiagnosisId: d.encounterDiagnosisId, encounterActivityId: d.encounterActivityId, referenceDatasetVersionId: d.referenceDatasetVersionId })),
      ]
      const recorded = await recordValidationRunInTransaction({ encounterId: built.id, contextSnapshot: await contextOf(built.id), validatorVersion, findings }, creatorId, tx)
      if (!recorded.ok) throw new Error(`fixture run refused: ${recorded.message}`)
      if (validatorVersion === 'A5-VAL-2') await recordCodingReceipts(recorded.value.id, built.id, coding.plans, tx)
      return recorded.value.id
    })
  type Assessed = { id: string; assemblyFingerprint: string }
  type Claimed = { label: string; claimId: string; pricingRunId: string; draft: Assessed; approvalId: string; submissionId: string; encounterId: string; facility: Facility }
  const assess = async (claimId: string, pricingRunId: string): Promise<Assessed> => {
    const draft = await post(`/api/claims/${claimId}/draft-assessments`, { pricingRunId })
    if (draft.status !== 201 || draft.body.outcome !== 'REVIEWABLE') throw new Error(`fixture draft ${draft.status} ${draft.body?.outcome}`)
    return draft.body
  }
  const approveClaim = async (claimId: string, draft: Assessed) =>
    must('approval', await post(`/api/claims/${claimId}/review-decisions`, { draftAssessmentId: draft.id, assemblyFingerprint: draft.assemblyFingerprint, decisionCode: 'APPROVE' }, B.who)).decision.id as string
  const freezeNow = async (claimId: string, draft: Assessed, approvalId: string) =>
    must('freeze', await post(`/api/claims/${claimId}/submissions`, { draftAssessmentId: draft.id, approvalDecisionId: approvalId })).submissionId as string
  const claimThrough = async (label: string, facility: Facility, validatorVersion: 'A5-VAL-1' | 'A5-VAL-2' = 'A5-VAL-1'): Promise<Claimed> => {
    const built = await encounterAt(facility, SERVICE_DATE)
    const assessed = must('readiness', await post(`/api/validation-runs/${await readyRun(built, validatorVersion)}/readiness-assessments`, {}))
    if (assessed.state !== 'READY_FOR_REVIEW') throw new Error(`fixture readiness ${assessed.state}`)
    const claim = must('claim', await post(`/api/pre-claim-readiness-assessments/${assessed.id}/claims`, {}))
    const lines: string[] = []
    for (const encounterActivityId of built.activities) lines.push(must('claim line', await post(`/api/claims/${claim.id}/lines`, { encounterActivityId })).id)
    const claimDiagnosis = must('claim diagnosis', await post(`/api/claims/${claim.id}/diagnoses`, { encounterDiagnosisId: built.diagnoses[0], roleCode: 'PRIMARY' })).id
    for (const lineId of lines) must('pointers', await api('PUT', `/api/claim-lines/${lineId}/diagnosis-pointers`, { claimDiagnosisIds: [claimDiagnosis] }), 200)
    const pricing = must('pricing', await post(`/api/claims/${claim.id}/pricing-runs`, {}))
    const draft = await assess(claim.id, pricing.id)
    const approvalId = await approveClaim(claim.id, draft)
    return { label, claimId: claim.id, pricingRunId: pricing.id, draft, approvalId, submissionId: await freezeNow(claim.id, draft, approvalId), encounterId: built.id, facility }
  }
  // A6.8 — an internal lifecycle event through its owner route (claimLifecycle.record), by the admin.
  const lifecycleEvent = (submissionId: string, eventCode: string, reasonCode: string | null = null) => post(`/api/claim-submissions/${submissionId}/lifecycle-events`, { eventCode, reasonCode })
  const release = async (c: { submissionId: string }) => must(`release ${c.submissionId}`, await lifecycleEvent(c.submissionId, 'AUTHORIZE_RELEASE'))
  // A9.5 — an intent through its owner route by the registrar; a governance event by the governor.
  const registerIntent = (c: { submissionId: string }, body: unknown = SYN_KEY, who: Who = OR.who) => post(`/api/claim-submissions/${c.submissionId}/outbox-intents`, body, who)
  const outboxEvent = (intentId: string, body: unknown, who: Who = OG.who) => post(`/api/claim-outbox-intents/${intentId}/events`, body, who)
  const outboxRead = (intentId: string, who: Who = OR.who) => get(`/api/claim-outbox-intents/${intentId}`, who)
  type Staged = Claimed & { intentId: string; intent: any }
  // A released Claim with its STAGED_SYNTHETIC A9.5 intent (the only intent A9.6 may attempt).
  const staged = async (label: string, facility: Facility, validatorVersion: 'A5-VAL-1' | 'A5-VAL-2' = 'A5-VAL-1'): Promise<Staged> => {
    const c = await claimThrough(label, facility, validatorVersion)
    await release(c)
    const intent = must(`${label} intent`, await registerIntent(c))
    if (intent.disposition !== 'STAGED_SYNTHETIC') throw new Error(`fixture ${label}: the synthetic intent is ${intent.disposition}, not STAGED_SYNTHETIC`)
    return { ...c, intentId: intent.intentId, intent }
  }
  // A6.9 correction: the current approval revoked, a NEW draft assessment approved and frozen, then the link.
  const corrected = async (c: Claimed, label: string): Promise<Claimed> => {
    must('revoke', await post(`/api/claims/${c.claimId}/review-decisions`, { draftAssessmentId: c.draft.id, assemblyFingerprint: c.draft.assemblyFingerprint, decisionCode: 'REVOKE', referencedApprovalId: c.approvalId }, B.who))
    const draft = await assess(c.claimId, c.pricingRunId)
    const approvalId = await approveClaim(c.claimId, draft)
    const submissionId = await freezeNow(c.claimId, draft, approvalId)
    must('correction link', await post(`/api/claims/${c.claimId}/correction-links`, { priorSubmissionId: c.submissionId, correctedSubmissionId: submissionId, reasonCode: 'CORRECTED_CODING' }))
    return { ...c, label, draft, approvalId, submissionId }
  }

  // The released freezes, each a fresh Claim with its STAGED_SYNTHETIC intent (one attempt per intent, D01).
  const C1 = await staged('C1 main, observed', FS)
  const C1_SANDBOX = must('C1 SANDBOX intent', await registerIntent(C1, SANDBOX_KEY))
  const C1_PRODUCTION = must('C1 PRODUCTION intent', await registerIntent(C1, PRODUCTION_KEY))
  const CTO = await staged('CTO synthetic timeout', FS)
  const CWC = await staged('CWC wrong correlation', FS)
  const CAB = await staged('CAB abort after BEGIN', FS)
  const CCR = await staged('CCR process stopped after BEGIN', FS)
  const CCO = await staged('CCO process stopped before the outcome commit', FS)
  const CK = await staged('CK twenty simultaneous prepares', FS)
  const CB = await staged('CB simultaneous BEGINs', FS)
  const CH = await staged('CH held after staging', FS)
  const CWD = await staged('CWD withdrawn after staging', FS)
  const CFZ = await staged('CFZ back to FROZEN after staging', FS)
  const CRC = await staged('CRC release changed after prepare', FS)
  const CCC = await staged('CCC corrected after prepare', FS)
  const CPC = await staged('CPC corrected before prepare', FS)
  const CGH = await staged('CGH intent held', FS)
  const CGC = await staged('CGC intent cancelled', FS)
  const CGL = await staged('CGL intent held after prepare', FS)
  const CSQL = await staged('CSQL direct SQL', FS)
  const CE1 = await staged('CE1 commit conflict', FS)
  const CE2 = await staged('CE2 statement conflict', FS)
  const CE3 = await staged('CE3 deadlock, then unique key', FS)
  const CE4 = await staged('CE4 lost after commit', FS)
  const CE5 = await staged('CE5 outcome lost before commit', FS)
  const CE6 = await staged('CE6 outcome committed, connection lost', FS)
  const CE7 = await staged('CE7 outcome connection lost before commit', FS)
  const CRT = await staged('CRT probe order', FS)
  const CNI = await staged('CNI outcome never recorded', FS)
  const CZ = await staged('CZ process stopped before the prepare commit', FS)
  const CSU = await staged('CSU suspended after prepare', FSU)
  const CPR = await staged('CPR superseded after prepare', FR)
  const W = await staged('W V2 freeze', FV2, 'A5-VAL-2')
  const stagedClaims = [C1, CTO, CWC, CAB, CCR, CCO, CK, CB, CH, CWD, CFZ, CRC, CCC, CPC, CGH, CGC, CGL, CSQL, CE1, CE2, CE3, CE4, CE5, CE6, CE7, CRT, CNI, CZ, CSU, CPR, W]
  // Owner states after staging, through the owner routes: CH held, CWD withdrawn, CFZ's hold released (FROZEN again),
  // CPC corrected (its S1 is the prior of a correction link), CGH's intent held and CGC's cancelled by A9.5 governance.
  must('CH hold', await lifecycleEvent(CH.submissionId, 'PLACE_HOLD', 'INTERNAL_DATA_REVIEW'))
  must('CWD withdraw', await lifecycleEvent(CWD.submissionId, 'WITHDRAW_INTERNAL', 'INTERNAL_OTHER'))
  must('CFZ hold', await lifecycleEvent(CFZ.submissionId, 'PLACE_HOLD', 'INTERNAL_DATA_REVIEW'))
  must('CFZ release hold', await lifecycleEvent(CFZ.submissionId, 'RELEASE_HOLD', 'INTERNAL_DATA_REVIEW'))
  const CPC2 = await corrected(CPC, 'CPC S2')
  must('CGH intent hold', await outboxEvent(CGH.intentId, { priorEventId: CGH.intent.latestEventId, eventCode: 'PLACE_INTERNAL_HOLD', reasonCode: 'SECURITY_REVIEW' }))
  must('CGC intent cancel', await outboxEvent(CGC.intentId, { priorEventId: CGC.intent.latestEventId, eventCode: 'CANCEL_INTENT', reasonCode: 'REQUEST_WITHDRAWN' }))
  const frozenOf = async (c: { claimId: string; submissionId: string }) => withReadSnapshot(undefined, async (tx) => (await getFrozenSubmission(c.claimId, c.submissionId, tx)) as NonNullable<Awaited<ReturnType<typeof getFrozenSubmission>>>)
  const payloadSample = Buffer.from((await frozenOf(C1)).canonicalPayloadBytes).toString('utf8').slice(0, 48)
  progress(`fixtures ready: CRG authority ${AUTH_A} (ICD-10-CM and CPT APPROVED, SYNTHETIC scope ENABLED); ${facilities.length} facilities; ${stagedClaims.length} released freezes (one V2) with their STAGED_SYNTHETIC A9.5 intents and C1's two HELD Dubai intents, through the owner routes`)

  // ---------------------------------------------------------------- transport helpers
  const preparePath = (intentId: string) => `/api/claim-outbox-intents/${intentId}/synthetic-attempts`
  const invokePath = (attemptId: string) => `/api/claim-transport-attempts/${attemptId}/synthetic-invocations`
  const attemptPath = (attemptId: string) => `/api/claim-transport-attempts/${attemptId}`
  const prepareHttp = (intentId: string, body: unknown = {}, who: Who = TA.who) => post(preparePath(intentId), body, who)
  const invokeHttp = (attemptId: string, body: unknown, who: Who = TA.who) => post(invokePath(attemptId), body, who)
  const readHttp = (attemptId: string, who: Who = TA.who) => get(attemptPath(attemptId), who)
  const invokeBody = (view: any, fixtureId: string = OBSERVED) => ({ priorEventId: view?.lastEventId, fixtureId })
  type Counted = { attempts: number; events: number; journal: number }
  const counts = async (): Promise<Counted> => {
    const [row] = await prisma.$queryRawUnsafe<{ a: number; e: number; j: number }[]>(
      `SELECT (SELECT count(*)::int FROM ${ATTEMPTS}) AS a, (SELECT count(*)::int FROM ${TEVENTS}) AS e, (SELECT count(*)::int FROM audit_events WHERE action_code = $1) AS j`,
      AUDIT_ACTION,
    )
    return { attempts: row.a, events: row.e, journal: row.j }
  }
  const attemptsOf = async (intentId: string) => prisma.$queryRawUnsafe<any[]>(`SELECT * FROM ${ATTEMPTS} WHERE outbox_intent_id = $1::uuid`, intentId)
  const eventRows = async (attemptId: string) => prisma.$queryRawUnsafe<any[]>(`SELECT * FROM ${TEVENTS} WHERE attempt_id = $1::uuid ORDER BY sequence`, attemptId)
  const journalOf = async (eventId: string) => prisma.$queryRawUnsafe<any[]>(`SELECT * FROM audit_events WHERE action_code = $1 AND entity_id = $2::uuid`, AUDIT_ACTION, eventId)
  const lifecycleOf = async (submissionId: string) => {
    const read = await withReadSnapshot(undefined, (tx) => getCurrentLifecycle(submissionId, tx))
    if (!read.ok) throw new Error(`lifecycle of ${submissionId} unreadable`)
    return read.value
  }
  const chainOf = async (claimId: string) => {
    const read = await withReadSnapshot(undefined, (tx) => getCorrectionChain(claimId, tx))
    if (!read.ok) throw new Error(`correction chain of ${claimId} unreadable`)
    return read.value.items
  }
  const candidateOf = async (facilityId: string, routeType: string, environment: string) => withReadSnapshot(undefined, (tx) => selectRouteCandidateOf(facilityId, routeType, environment, tx))
  const viewKeysExact = (body: any) => body !== null && typeof body === 'object' && sameSet(Object.keys(body), [...ATTEMPT_VIEW_KEYS])
  const refusedAs = (res: { status: number; body: any }, status: number, code: string, reason?: string) =>
    res.status === status && errorCode(res.body) === code && (reason === undefined || reasonOf(res.body) === reason) && !rawError(res.body) && !('attemptId' in (res.body ?? {}))
  const missingPrepare = await prepareHttp(MISSING)
  const missingRead = await readHttp(MISSING)
  const notFound = (res: { status: number; body: any }) => res.status === 404 && strip(res.body) === strip(missingPrepare.body)
  // Planted owner states and direct SQL, always rolled back. replica switches the owners' triggers off only for the
  // planting; origin switches them back on before anything is judged, so every A9.6 guard runs.
  const rolledBack = async <T>(work: (tx: DbClient) => Promise<T>): Promise<{ value?: T; message: string }> => {
    const out: { value?: T } = {}
    let message = ''
    try {
      await prisma.$transaction(
        async (tx) => {
          out.value = await work(tx)
          throw new Error(NOT_COMMITTED)
        },
        { timeout: 120_000 },
      )
    } catch (e) {
      const raw = String((e as Error)?.message ?? e)
      // A raw-query failure reads as `<SQLSTATE> <database message>`, without the client's invocation boilerplate.
      const code = raw.match(/Code: `([^`]+)`/)?.[1]
      message = code ? `${code} ${raw.match(/Message: `([\s\S]*)`/)?.[1] ?? ''}`.trim() : raw.trim()
    }
    return { ...out, message }
  }
  const neverCommitted = (r: { message: string }) => r.message === NOT_COMMITTED
  const planting = async (tx: DbClient, statements: Array<[string, ...unknown[]]>) => {
    await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica')
    for (const [sql, ...params] of statements) await tx.$executeRawUnsafe(sql, ...params)
    await tx.$executeRawUnsafe('SET LOCAL session_replication_role = origin')
  }
  const plantedPrepare = (intentId: string, statements: Array<[string, ...unknown[]]>, actor = TA.id) =>
    rolledBack(async (tx) => {
      await planting(tx, statements)
      return evaluatePrepareOf(intentId, {}, actor, tx)
    })
  const plantedBegin = (view: any, statements: Array<[string, ...unknown[]]>, actor = TA.id) =>
    rolledBack(async (tx) => {
      await planting(tx, statements)
      return evaluateInvocationOf(view.attemptId, invokeBody(view), actor, tx)
    })
  const refusalOf = (r: { value?: any; message: string }) => (r.value && !r.value.ok ? `${r.value.code}${r.value.reason ? `/${r.value.reason}` : ''}@${r.value.check}` : r.value?.ok ? `ACCEPTED ${r.value.value.kind ?? ''}` : `THREW ${r.message.slice(0, 120)}`)
  const refusedWith = (r: { value?: any; message: string }, code: string, reason?: string) => neverCommitted(r) && r.value?.ok === false && r.value.code === code && (reason === undefined || r.value.reason === reason)
  // A direct statement against the A9.6 tables in an always-rolled-back transaction: '' when accepted, else the refusal.
  const directSql = async (work: (tx: DbClient) => Promise<unknown>) => {
    const r = await rolledBack(async (tx) => {
      await work(tx)
      return 'ACCEPTED'
    })
    return neverCommitted(r) ? '' : r.message
  }
  const asWriter = async (tx: DbClient) => tx.$executeRawUnsafe(`SET LOCAL ROLE ${TRANSPORT_WRITER_ROLE}`)
  type Row = Record<string, unknown>
  const UUID_COLS = new Set(['id', 'organization_id', 'facility_id', 'outbox_intent_id', 'claim_id', 'submission_id', 'profile_version_id', 'release_event_id', 'recorded_by_user_id', 'recorded_by_membership_id', 'attempt_id', 'prior_event_id', 'actor_user_id', 'actor_membership_id'])
  const insertSql = (tx: DbClient, table: string, row: Row) => {
    const cols = Object.keys(row)
    return tx.$executeRawUnsafe(
      `INSERT INTO ${table} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map((c, i) => `$${i + 1}${UUID_COLS.has(c) ? '::uuid' : c === 'sequence' || c === 'prepared_bytes_length' ? '::int' : ''}`).join(', ')})`,
      ...cols.map((c) => row[c]),
    )
  }
  const csqlFrozen = await frozenOf(CSQL)
  // The exact attempt row the service would write for CSQL (its intent's pins, the frozen bytes' digest and length, the
  // CRG status), with overrides.
  const attemptRowOf = (s: Staged, frozen: Awaited<ReturnType<typeof frozenOf>>, over: Row = {}): Row => ({
    id: randomUUID(), organization_id: s.intent.organizationId, facility_id: s.intent.facilityId, outbox_intent_id: s.intentId, claim_id: s.claimId, submission_id: s.submissionId,
    route_type: s.intent.routeType, environment: s.intent.environment, profile_version_id: s.intent.profileVersionId, profile_fingerprint_sha256: s.intent.profileFingerprintSha256,
    payload_sha256: s.intent.payloadSha256, manifest_sha256: s.intent.manifestSha256, package_seal_sha256: s.intent.packageSealSha256, prepared_bytes_sha256: sha256Of(frozen.canonicalPayloadBytes),
    prepared_bytes_length: frozen.canonicalPayloadBytes.byteLength, release_event_id: s.intent.releaseEventId, correction_lineage_digest: s.intent.correctionLineageDigest,
    crg_coding_status: 'LEGACY_UNVERIFIED', recorded_by_user_id: TA.id, recorded_by_membership_id: TA.membershipId, contract_version: TRANSPORT_CONTRACT, ...over,
  })
  const createRowOf = (attempt: Row, over: Row = {}): Row => ({
    id: randomUUID(), attempt_id: attempt.id, organization_id: attempt.organization_id, facility_id: attempt.facility_id, sequence: 1, event_code: 'CREATE_ATTEMPT', reason_code: null, prior_event_id: null,
    synthetic_fixture_id: null, observed_sha256: null, actor_user_id: attempt.recorded_by_user_id, actor_membership_id: attempt.recorded_by_membership_id, contract_version: TRANSPORT_CONTRACT, ...over,
  })
  // The full direct preparation of CSQL: writer role, attempt, CREATE_ATTEMPT, and the deferred check run now.
  const directPrepare = (attemptOver: Row = {}, eventOver: Row = {}, plant: Array<[string, ...unknown[]]> = [], asRole = true, s: Staged = CSQL, frozen = csqlFrozen) =>
    directSql(async (tx) => {
      if (plant.length > 0) await planting(tx, plant)
      const attempt = attemptRowOf(s, frozen, attemptOver)
      if (asRole) await asWriter(tx)
      await insertSql(tx, ATTEMPTS, attempt)
      await insertSql(tx, TEVENTS, createRowOf(attempt, eventOver))
      await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE')
    })
  // A direct event on an attempt this run committed through the service, as the writer role.
  const directEvent = (attemptId: string, row: Row, plant: Array<[string, ...unknown[]]> = []) =>
    directSql(async (tx) => {
      if (plant.length > 0) await planting(tx, plant)
      const [attempt] = await tx.$queryRawUnsafe<any[]>(`SELECT organization_id::text AS o, facility_id::text AS f FROM ${ATTEMPTS} WHERE id = $1::uuid`, attemptId)
      await asWriter(tx)
      await insertSql(tx, TEVENTS, {
        id: randomUUID(), attempt_id: attemptId, organization_id: attempt?.o ?? org, facility_id: attempt?.f ?? FS.id, reason_code: null, synthetic_fixture_id: null, observed_sha256: null,
        actor_user_id: TA.id, actor_membership_id: TA.membershipId, contract_version: TRANSPORT_CONTRACT, ...row,
      })
      await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE')
    })
  const inProcess = {
    prepare: (s: { intentId: string }, actor = TA.id) => prepareSyntheticAttemptDetail(s.intentId, {}, actor),
    invoke: (view: any, fixtureId: string = OBSERVED, actor = TA.id) => invokeSyntheticAttemptDetail(view.attemptId, invokeBody(view, fixtureId), actor),
  }
  const ownProbes = (code: string) => [...code.matchAll(/concurrencyProbe\(['`]([^'`]+)['`]\)/g)].map((m) => m[1])
  const moduleProduction = committedProductionCodeOf([MODULE_DIR])
  const serviceCode = committedCode(`${MODULE_DIR}/transport.service.ts`)
  const syntheticCode = committedCode(`${MODULE_DIR}/transport.synthetic.ts`)
  const routeCode = committedCode(`${MODULE_DIR}/transport.route.ts`)
  const repositoryCode = committedCode(`${MODULE_DIR}/transport.repository.ts`)
  const typesCode = committedCode(`${MODULE_DIR}/transport.types.ts`)
  const migrationSql = committedText(MIGRATION_FILE)
  const importSources = importsOf(moduleProduction.code)
  const registerAtHead = committedText(REGISTER_DOC)
  const registerFlat = registerAtHead.replace(/\s+/g, ' ')

  // The main attempt every later section reads: C1 prepared, then invoked with the exactly correlated fixture.
  warningPhase = 'A9.6 operations'
  const C1_PREPARED = await prepareHttp(C1.intentId)
  if (C1_PREPARED.status !== 201) throw new Error(`the main preparation failed (${C1_PREPARED.status} ${errorCode(C1_PREPARED.body) ?? ''} ${reasonOf(C1_PREPARED.body) ?? ''}) — every later check depends on it`)
  const C1P = C1_PREPARED.body
  const C1_OBSERVED = await invokeHttp(C1P.attemptId, invokeBody(C1P))
  if (C1_OBSERVED.status !== 201) throw new Error(`the main invocation failed (${C1_OBSERVED.status} ${errorCode(C1_OBSERVED.body) ?? ''} ${reasonOf(C1_OBSERVED.body) ?? ''}) — every later check depends on it`)
  const C1O = C1_OBSERVED.body
  // The three fixture outcomes later sections judge, each through the route: a synthetic timeout, a wrong correlation and
  // an invocation that stops after BEGIN.
  const CTO_P = must('CTO prepare', await prepareHttp(CTO.intentId))
  const CTO_R = await invokeHttp(CTO_P.attemptId, invokeBody(CTO_P, TIMEOUT))
  const CWC_P = must('CWC prepare', await prepareHttp(CWC.intentId))
  const CWC_R = await invokeHttp(CWC_P.attemptId, invokeBody(CWC_P, WRONG_CORRELATION))
  const CAB_P = must('CAB prepare', await prepareHttp(CAB.intentId))
  const CAB_R = await invokeHttp(CAB_P.attemptId, invokeBody(CAB_P, ABORT_AFTER_BEGIN))

  // ---------------------------------------------------------------- 01: ancestry and contract (T001–T010)
  section('01 Ancestry and contract: the A9.5 merge and the A9.1–A9.4 ancestry, the A6.7/A6.8/A6.9, A9.1/A9.2 and A9.4 contracts pinned, the written approval, the exact HEAD, one additive migration, the scratch replay, no A9.7–A9.9')
  const a95Second = gitArgs(['rev-parse', `${A95_MERGE}^2`])
  const ancestry = [A94_MERGE, A93_MERGE, A92_MERGE, A91_MERGE].every((sha) => onMainAndHead(sha) && gitOk(`merge-base --is-ancestor ${sha} ${A95_MERGE}`))
  const a95Found = mergeOf(a95Branch)
  check(
    'T001',
    'A9.5 accepted merge is ancestor of main and HEAD',
    a95Found === A95_MERGE && onMainAndHead(A95_MERGE) && a95Second.startsWith(A95_ACCEPTED_HEAD) && treeOf(A95_MERGE) === treeOf(a95Second) && ancestry &&
      mergeOf(a94Branch) === A94_MERGE && gitArgs(['merge-base', 'HEAD', 'origin/main']) === originMain,
    `A9.5 merged as ${a95Found.slice(0, 7) || 'NOT FOUND'} (PR #119), an ancestor of origin/main ${shortMain} and of HEAD; its second parent ${a95Second.slice(0, 7)} is the accepted HEAD ${A95_ACCEPTED_HEAD} and the trees are equal; A9.4 ${A94_MERGE.slice(0, 7)}, A9.3 ${A93_MERGE.slice(0, 7)}, A9.2 ${A92_MERGE.slice(0, 7)} and A9.1 ${A91_MERGE.slice(0, 7)} are its ancestors; origin/main is the merge base`,
  )
  const a6Owners = ownerFilesUnchanged([...A6_OWNER_DIRS, ...A69_OWNER_DIRS, ...CRG_OWNER_DIRS])
  const crgImports = moduleProduction.code.match(/getSubmissionCodingProvenanceOf,? |getSubmissionCodingProvenanceOf \}/g) ?? []
  check(
    'T002',
    'Accepted A6.7/8/9 contract literals match',
    a6Owners.files.length >= 20 && a6Owners.changed.length === 0 && SUBMISSION_CONTRACT_VERSION === 'A6-SUBMISSION-1' && SUBMISSION_CONTRACT_VERSION_V2 === 'A6-SUBMISSION-2' &&
      LIFECYCLE_CONTRACT_VERSION === 'A6-LIFECYCLE-1' && CORRECTION_CONTRACT_VERSION === 'A6-CORRECTION-1' && /getFrozenSubmission\(claimId, submissionId, tx\)/.test(serviceCode) &&
      /getCurrentLifecycle\(submissionId, tx\)/.test(serviceCode) && /getCorrectionChain\(claimId, tx\)/.test(serviceCode) && /getSubmissionCodingProvenanceOf\(submissionId, tx\)/.test(serviceCode) && crgImports.length >= 1,
    `all ${a6Owners.files.length} A6.6–A6.9 and CRG owner files byte-identical to main${a6Owners.changed.length ? ` — CHANGED: ${a6Owners.changed.join(', ')}` : ''}; ${SUBMISSION_CONTRACT_VERSION}, ${SUBMISSION_CONTRACT_VERSION_V2}, ${LIFECYCLE_CONTRACT_VERSION}, ${CORRECTION_CONTRACT_VERSION}; A9.6 reads the frozen bytes, the lifecycle, the correction chain and the CRG status only through their owners' exported readers, each on the caller's transaction`,
  )
  const a912Owners = ownerFilesUnchanged(A9_PROFILE_ROUTE_DIRS)
  const fsCandidate = await candidateOf(FS.id, SYNTHETIC_ROUTE, 'SYNTHETIC')
  check(
    'T003',
    'A9.1/2 route contracts pinned exactly',
    a912Owners.files.length >= 8 && a912Owners.changed.length === 0 && PROFILE_CONTRACT_VERSION === 'A9-PROFILE-1' && ROUTE_SELECT_CONTRACT === 'A9-ROUTE-SELECT-1' && ADAPTER_INTERFACE_CONTRACT === 'A9-ADAPTER-INTERFACE-1' &&
      /selectRouteCandidateOf\(facilityId, routeType, environment, tx\)/.test(serviceCode) && /getProfileVersionOn\(facilityId, versionId, tx\)/.test(serviceCode) && fsCandidate.ok && fsCandidate.value.transportAuthorized === false,
    `all ${a912Owners.files.length} A9.1 and A9.2 files byte-identical to main; ${PROFILE_CONTRACT_VERSION}, ${ROUTE_SELECT_CONTRACT}, ${ADAPTER_INTERFACE_CONTRACT}; the candidate and the profile version are read through selectRouteCandidateOf and getProfileVersionOn on the caller's transaction; FS's synthetic candidate answers transportAuthorized ${fsCandidate.ok ? fsCandidate.value.transportAuthorized : '?'}`,
  )
  const a945Owners = ownerFilesUnchanged([A94_DIR, A95_DIR])
  check(
    'T004',
    'A9.4 synthetic mapping contract pinned',
    a945Owners.files.length >= 10 && a945Owners.changed.length === 0 && DUBAI_MAP_CONTRACT === 'A9-DUBAI-MAP-1' && OUTBOX_CONTRACT === 'A9-OUTBOX-INTENT-1' && registerAtHead.includes("`DUBAI_MAP_CONTRACT = 'A9-DUBAI-MAP-1'`") &&
      !importSources.some((s) => /dubai-claim-mapping\/map\.(service|schema|owner-readers)\.ts/.test(s)) && !/prepareDubaiMappingOf/.test(moduleProduction.code) && C1P.mappingContract === null && C1P.mappingDigest === null,
    `all ${a945Owners.files.length} A9.4 and A9.5 files byte-identical to main; ${DUBAI_MAP_CONTRACT} is pinned in the register as a literal only (change 2.1): the module imports no A9.4 mapper and calls none, and C1's attempt carries mappingContract ${C1P.mappingContract} and mappingDigest ${C1P.mappingDigest}; ${OUTBOX_CONTRACT}`,
  )
  const approval = registerFlat.match(/\*\*CONTRACT APPROVAL:\*\* given on \*\*(\d{4}-\d{2}-\d{2})\*\* by the \*\*architecture owner \(auditor\)\*\*, for contract `A9-TRANSPORT-ATTEMPT-1`/)
  const changesAccepted = registerFlat.includes('**Change 2.1 (synthetic payload binding) — ACCEPTED, with safeguard 1**') && registerFlat.includes('**Change 2.2 (PostgreSQL warnings, T120) — ACCEPTED, with safeguard 2**')
  const firstAdding = (path: string) => gitArgs(['log', '--diff-filter=A', '--format=%H', 'origin/main..HEAD', '--', `:(top)${path}`]).split(/\r?\n/).filter(Boolean).pop() ?? ''
  const registerCommit = firstAdding(REGISTER_DOC)
  const migrationCommit = firstAdding(MIGRATION_FILE)
  const firstBranchCommit = gitArgs(['rev-list', '--reverse', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)[0] ?? ''
  check(
    'T005',
    'Final A9.6 contract approval recorded',
    approval !== null && approval[1] >= '2026-12-15' && changesAccepted && registerCommit !== '' && registerCommit === firstBranchCommit && migrationCommit !== '' && gitOk(`merge-base --is-ancestor ${registerCommit} ${migrationCommit}`) &&
      registerFlat.includes('A10-RISK-01 stays OPEN. Self-merge is prohibited.'),
    approval
      ? `${REGISTER_DOC} records CONTRACT APPROVAL on ${approval[1]} by the architecture owner (auditor) for ${TRANSPORT_CONTRACT} with Decision Note v1 (changes 2.1 and 2.2 accepted with safeguards 1 and 2: ${changesAccepted ? 'yes' : 'NO'}); committed as the branch's first commit (${registerCommit.slice(0, 7)}${registerCommit === firstBranchCommit ? '' : ` ≠ first ${firstBranchCommit.slice(0, 7)}`}), before the migration (${migrationCommit.slice(0, 7) || 'none'})`
      : 'the register does not record the CONTRACT APPROVAL (date, approver role, contract)',
  )
  const originHeadAtStart = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a96Branch}`])
  const branchAtStart = git('rev-parse --abbrev-ref HEAD')
  check(
    'T006',
    'Exact HEAD equals pushed branch; clean tree',
    branchAtStart === a96Branch && originHeadAtStart === headAtStart && dirtyAtStart.length === 0,
    `branch ${branchAtStart}; HEAD ${headAtStart.slice(0, 12)} ${originHeadAtStart === headAtStart ? '=' : '≠'} origin/${a96Branch} ${originHeadAtStart.slice(0, 12) || '(not pushed)'} at the start; ${dirtyAtStart.length} uncommitted tracked path(s) (T123 checks the same at the end)`,
  )
  const createdTables = [...migrationSql.matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
  const alteredForeign = [...migrationSql.matchAll(/ALTER TABLE "([^"]+)"/g)].map((m) => m[1]).filter((t) => !t.startsWith('claims_exchange_transport_'))
  const branchTables = (await dbTables()).filter((t) => !mainTables.has(t) && t !== '_prisma_migrations')
  check(
    'T007',
    'One additive migration only',
    same(headMigrationDirs, [...mainMigrationDirs, MIGRATION_DIR]) && same(createdTables, [ATTEMPTS, TEVENTS]) && alteredForeign.length === 0 && !/\bDROP (TABLE|COLUMN|CONSTRAINT)\b/i.test(migrationSql) &&
      sameSet(branchTables, [ATTEMPTS, TEVENTS]) && !/\bUPDATE\s+"?(claims|claim_|claims_exchange_outbox_)/i.test(migrationSql.replace(/--.*$/gm, '')),
    `${headMigrationDirs.length} migrations = main's ${mainMigrationDirs.length} plus ${MIGRATION_NAME}; it creates exactly ${createdTables.join(' and ')}, alters and updates no earlier table and drops nothing; the working database holds no other new table (${branchTables.join(', ')})`,
  )
  const migrationBytesOf = (ref: string, dirs: string[]) => sha256Of(Buffer.from(dirs.map((dir) => gitArgs(['show', `${ref}:${dir}/migration.sql`])).join('\n')))
  check(
    'T008',
    'No earlier migration byte changed',
    migrationBytesOf('HEAD', mainMigrationDirs) === migrationBytesOf('origin/main', mainMigrationDirs) && checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length &&
      gitOk(`diff --quiet origin/main HEAD -- ${mainMigrationDirs.map((d) => `:(top)${d}`).join(' ')}`),
    `main's ${mainMigrationDirs.length} migration files are byte-identical at HEAD and each of the ${appliedChecksums.length} applied migrations carries the checksum of its committed file${checksumMismatch.length ? ` — MISMATCH: ${checksumMismatch.join(', ')}` : ''}`,
  )
  const replay = run('npm run db:verify:replay')
  const appliedCount = Number((replay.output.match(/(\d+) migrations applied cleanly/) ?? [])[1] ?? -1)
  const replaySummary = (replay.output.match(/(\d+) passed, (\d+) failed/) ?? []).slice(1).map(Number)
  const a96ReplayLines = replay.output.split(/\r?\n/).filter((l) => /claims_exchange_transport_|A9\.6/.test(l))
  // Implementation choice 1 — the writer's provisioning is verified, never assumed. The administrator's verify run passes
  // every check; where the application login is a superuser (development and CI) it fails exactly the one check that
  // refuses such a login, and passes whole only with the flag that exists for that case. The migration's own provisioning
  // check fails closed when the writer is missing, holds an administrative attribute or has a member (each planted in a
  // rolled-back transaction, the block itself run as written in the committed migration).
  const verifyStrict = run(`${PROVISION_COMMAND} verify`)
  const verifyDev = run(`${PROVISION_COMMAND} verify --allow-superuser-app-login`)
  const verifyLines = (output: string) => output.split(/\r?\n/).filter((l) => /^\[transport-writer\] (PASS|FAIL) /.test(l))
  const strictFails = verifyLines(verifyStrict.output).filter((l) => l.startsWith('[transport-writer] FAIL '))
  const [appLoginRow] = await prisma.$queryRawUnsafe<{ name: string; superuser: boolean }[]>(`SELECT current_user AS name, rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`)
  const strictOk = appLoginRow.superuser ? verifyStrict.status === 1 && strictFails.length === 1 && /role assumption by the application login/.test(strictFails[0]) : verifyStrict.ok && strictFails.length === 0
  const provisioningBlock = migrationSql.match(/DO \$\$[\s\S]*?claims_exchange_transport_provisioning[\s\S]*?\n\$\$;/)?.[0] ?? ''
  const failClosed = async (prepare: string[]) =>
    (
      await rolledBack(async (tx) => {
        for (const statement of prepare) await tx.$executeRawUnsafe(statement)
        await tx.$executeRawUnsafe(provisioningBlock)
        return 'ACCEPTED'
      })
    ).message
  const provisioned = await failClosed([])
  const closedMissing = await failClosed([`ALTER ROLE ${TRANSPORT_WRITER_ROLE} RENAME TO sbn_a96_renamed_${runToken}`])
  const closedAttribute = await failClosed([`ALTER ROLE ${TRANSPORT_WRITER_ROLE} INHERIT`])
  const closedMember = await failClosed([`CREATE ROLE sbn_a96_member_${runToken} NOLOGIN`, `GRANT ${TRANSPORT_WRITER_ROLE} TO sbn_a96_member_${runToken}`])
  const failClosedAll = [closedMissing, closedAttribute, closedMember].every((m) => /claims_exchange_transport_provisioning/.test(m))
  check(
    'T009',
    'Scratch replay reaches identical schema',
    replay.ok && appliedCount === headMigrationDirs.length && replaySummary[1] === 0 && /ALL CHECKS PASS/.test(replay.output) && a96ReplayLines.length >= 30 && a96ReplayLines.every((l) => /PASS/.test(l)) &&
      strictOk && verifyDev.ok && verifyLines(verifyDev.output).length === 7 && verifyLines(verifyDev.output).every((l) => l.startsWith('[transport-writer] PASS ')) &&
      provisioningBlock !== '' && neverCommitted({ message: provisioned }) && failClosedAll && !/CREATE ROLE|GRANT\s+sbn_claims_transport_writer\s+TO/i.test(migrationSql.replace(/--.*$/gm, '')),
    `the empty-scratch replay applied ${appliedCount} of ${headMigrationDirs.length} migrations (${replaySummary[0] ?? '?'} catalog checks passed, ${replaySummary[1] ?? '?'} failed); ${a96ReplayLines.length} of them name the A9.6 triggers, CHECKs, keys, indexes and columns, all PASS; the scratch database was dropped; the administrator's verify of the transport writer: ${verifyLines(verifyDev.output).filter((l) => l.startsWith('[transport-writer] PASS ')).length}/7 with the development flag, without it ${verifyStrict.ok ? 'passed' : `refused (${strictFails.length} FAIL: ${strictFails.map((l) => l.replace('[transport-writer] FAIL ', '').split(':')[0]).join(', ')})`}${appLoginRow.superuser ? ` because the application login is a superuser here (as for A9.5, R-A95-1)` : ''}; the migration creates no role and grants no membership, and its provisioning check refuses a missing writer, an INHERIT writer and a writer with a member (${failClosedAll ? 'each refused' : 'NOT ALL REFUSED'}) while accepting the provisioned one`,
  )
  const modulesAt = (ref: string) => gitArgs(['ls-tree', '-d', '--name-only', '--full-tree', ref, 'backend/src/modules/']).split(/\r?\n/).filter(Boolean)
  const newModules = modulesAt('HEAD').filter((m) => !modulesAt('origin/main').includes(m))
  const ownPath = (p: string) => MODULE_FILES.includes(p) || p.startsWith(`${HARNESS_DIR}/`) || p === MIGRATION_FILE || EXTENSION_POINTS.includes(p) || p === REGISTER_DOC || p === PROVISION_SCRIPT || p === CI_WORKFLOW
  const outOfScope = changedPaths.filter((p) => !ownPath(p))
  const laterPaths = changedPaths.filter((p) => p !== REGISTER_DOC).filter((p) => /worker|scheduler|inbound|acknowledg|remittance|payment|retry|reconcil|a9-7|a9-8|a9-9/i.test(p))
  const routesDeclared = [...routeCode.matchAll(/\.(get|post|put|patch|delete)\(\s*'([^']+)'/g)].map((m) => `${m[1].toUpperCase()} ${m[2]}`)
  const laterImports = importSources.filter((s) => /^node:(worker_threads|child_process|cluster|http|https|http2|net|tls|dgram|dns)$|axios|undici|node-fetch|got$|cron|bull|amqp|kafka|soap|xml/i.test(s))
  const diffLines = (path: string) => gitArgs(['diff', 'origin/main...HEAD', '--', `:(top)${path}`]).split(/\r?\n/)
  const added = (path: string) => diffLines(path).filter((l) => /^\+(?!\+\+)/.test(l)).map((l) => l.slice(1).replace(/\r$/, ''))
  const removed = (path: string) => diffLines(path).filter((l) => /^-(?!--)/.test(l)).map((l) => l.slice(1).replace(/\r$/, ''))
  // A one-line list or union extended in place (A1's permission line, the audit entity union) shows as one removed and one
  // added line. It is still purely additive when the added line is the removed line with one inserted span that names only
  // A9.6 vocabulary; every other removed line is a removal.
  const inlineInsertion = (before: string, after: string) => {
    if (after.length <= before.length) return null
    let head = 0
    while (head < before.length && before[head] === after[head]) head += 1
    let tail = 0
    while (tail < before.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1
    if (head + tail !== before.length) return null
    const inserted = after.slice(head, after.length - tail)
    return /^(,\s*'claimsTransport\.(prepare|simulate|read)')+$|^\s*\|\s*'CLAIMS_EXCHANGE_TRANSPORT_EVENT'$/.test(inserted) ? inserted : null
  }
  const inlineInsertions: string[] = []
  const realRemovals = (p: string) => {
    const pool = [...added(p)]
    return removed(p).filter((line) => {
      const at = pool.findIndex((a) => inlineInsertion(line, a) !== null)
      if (at < 0) return true
      inlineInsertions.push(`${p.split('/').pop()}: ${inlineInsertion(line, pool[at])?.trim()}`)
      pool.splice(at, 1)
      return false
    })
  }
  const purelyAdditive = EXTENSION_POINTS.filter((p) => !['backend/package.json', 'backend/src/scripts/verify-migration-replay.ts', 'tools/regression/pr-suite.txt'].includes(p)).filter((p) => realRemovals(p).length > 0)
  const replayRemoved = removed('backend/src/scripts/verify-migration-replay.ts')
  const replayChangeOk = replayRemoved.length === 1 && added('backend/src/scripts/verify-migration-replay.ts').some((l) => l.startsWith(replayRemoved[0].replace(/\)+,?\s*$/, '')) && l.includes('!/^claims_exchange_transport_/.test(table)'))
  const pkgHead = JSON.parse(committedText('backend/package.json') || '{}')
  const pkgMain = JSON.parse(committedText('backend/package.json', 'origin/main') || '{}')
  const scriptsAdded = Object.keys(pkgHead.scripts ?? {}).filter((k) => !(k in (pkgMain.scripts ?? {})))
  const scriptsChanged = Object.keys(pkgMain.scripts ?? {}).filter((k) => pkgHead.scripts?.[k] !== pkgMain.scripts[k])
  const pkgRest = (p: any) => JSON.stringify({ ...p, scripts: undefined })
  const unitAppended = pkgHead.scripts?.['test:unit'] === `${pkgMain.scripts?.['test:unit']} ${UNIT_TESTS.map((f) => f.replace('backend/', '')).join(' ')}`
  const appAdded = added('backend/src/app.ts').filter((l) => l.trim() !== '' && !l.trim().startsWith('//'))
  const prSuite = committedText('tools/regression/pr-suite.txt').trim()
  // The workflow change (register decision 8) is exactly the provisioning list: the three A9.5 PROVISION lines leave,
  // and every line that arrives is a comment or a PROVISIONS line naming both writer scripts.
  const workflowRemoved = removed(CI_WORKFLOW).filter((l) => l.trim() !== '')
  const workflowAdded = added(CI_WORKFLOW).filter((l) => l.trim() !== '')
  const workflowChangeOk =
    !changedPaths.includes(CI_WORKFLOW) ||
    (workflowRemoved.length === 3 && workflowRemoved.every((l) => /\bPROVISION\b/.test(l)) && workflowAdded.length > 0 &&
      workflowAdded.every((l) => l.trim().startsWith('#') || /\$PROVISIONS|PROVISIONS=/.test(l)) &&
      workflowAdded.some((l) => l.includes('src/scripts/provision-claims-outbox-writer.ts src/scripts/provision-claims-transport-writer.ts')))
  const moduleNow = committedFiles(MODULE_DIR)
  check(
    'T010',
    'No A9.7/8/9 implementation added',
    same(newModules, [MODULE_DIR]) && laterPaths.length === 0 && same(routesDeclared, ['POST /:intentId/synthetic-attempts', 'POST /:attemptId/synthetic-invocations', 'GET /:attemptId']) && laterImports.length === 0 &&
      !/setInterval|setTimeout\([^)]*,\s*\d{4,}|new Worker|\bfetch\(/.test(moduleProduction.code) && changedPaths.length > 0 && outOfScope.length === 0 && sameSet(moduleNow, MODULE_FILES) && purelyAdditive.length === 0 &&
      replayChangeOk && same(scriptsAdded, [SCRIPT]) && pkgHead.scripts?.[SCRIPT] === SCRIPT_COMMAND && same(scriptsChanged, ['test:unit']) && unitAppended && pkgRest(pkgHead) === pkgRest(pkgMain) &&
      appAdded.length === 3 && appAdded.every((l) => /claims-exchange-transport\/transport\.route\.ts|transportIntentRouter|transportAttemptRouter/.test(l)) && removed('backend/src/app.ts').length === 0 && prSuite === SCRIPT && workflowChangeOk,
    outOfScope.length === 0
      ? `the only new module is ${newModules.join(', ') || 'NONE'} (${moduleNow.length} files); its route declares exactly ${routesDeclared.join(', ')}; no worker, scheduler, retry, ACK, inbox, remittance or payment path or import; ${changedPaths.length} changed path(s), all on the allowlist (module, harness, migration, register, writer provisioning script and additive extension points); nothing removed except the one replay filter line it extends${inlineInsertions.length ? ` (one-line lists extended in place: ${inlineInsertions.join('; ')})` : ''}${purelyAdditive.length ? ` — LINES REMOVED IN: ${purelyAdditive.join(', ')}` : ''}${replayChangeOk ? '' : ' — REPLAY FILTER CHANGE NOT AS EXPECTED'}; app.ts gains ${appAdded.length} line(s); scripts added ${scriptsAdded.join(', ') || 'none'}, changed ${scriptsChanged.join(', ') || 'none'}; the PR suite is ${prSuite || 'EMPTY'}; the CI workflow ${changedPaths.includes(CI_WORKFLOW) ? (workflowChangeOk ? `changes only its writer provisioning list (${workflowRemoved.length} lines out, ${workflowAdded.length} in)` : 'CHANGES MORE THAN THE WRITER PROVISIONING LIST') : 'is unchanged'}`
      : `outside the allowlist: ${outOfScope.join(', ').slice(0, 300)}`,
  )

  // ---------------------------------------------------------------- 02: validated input and scope (T011–T020)
  section('02 Validated input and scope: malformed ids before any lookup, the same-shaped 404, the synthetic route only, strict bodies, the A9.5 identity, the frozen facility and organization, the A6.7 version and digest, an unknown contract refused, no other tenant')
  const before11 = await counts()
  const malformedIds = ['not-a-uuid', '11111111-1111-4111-8111-11111111111', `${C1P.attemptId}x`]
  const malformedHttp = [
    ...(await Promise.all(malformedIds.map((id) => post(`/api/claim-outbox-intents/${encodeURIComponent(id)}/synthetic-attempts`, {}, TA.who)))),
    ...(await Promise.all(malformedIds.map((id) => post(`/api/claim-transport-attempts/${encodeURIComponent(id)}/synthetic-invocations`, invokeBody(C1P), TA.who)))),
    ...(await Promise.all(malformedIds.map((id) => get(`/api/claim-transport-attempts/${encodeURIComponent(id)}`, TA.who)))),
  ]
  const malformedFn = await rolledBack((tx) => evaluatePrepareOf('not-a-uuid', {}, TA.id, tx))
  const malformedForeign = await post(`/api/claim-outbox-intents/not-a-uuid/synthetic-attempts`, {}, O.who)
  check(
    'T011',
    'Wrong UUID is refused; no lookup leak',
    malformedHttp.every((r) => refusedAs(r, 400, 'VALIDATION_ERROR')) && new Set(malformedHttp.map((r) => strip(r.body))).size === 1 && strip(malformedForeign.body) === strip(malformedHttp[0].body) &&
      malformedFn.value?.ok === false && malformedFn.value.code === 'VALIDATION_ERROR' && malformedFn.value.check === 'A2' && same(await counts(), before11),
    `${malformedHttp.length} malformed ids on the three operations answered 400 VALIDATION_ERROR with one identical body (the other tenant's Admin too), before any lookup; the evaluation refused at ${malformedFn.value && !malformedFn.value.ok ? malformedFn.value.check : '?'}; no attempt, event or journal row`,
  )
  const foreignPrepare = await prepareHttp(C1.intentId, {}, O.who)
  const foreignMissing = await prepareHttp(MISSING, {}, O.who)
  const prepareOfNonIntent = await prepareHttp(C1.submissionId)
  check(
    'T012',
    'Foreign or missing outbox intent gives identical 404',
    notFound(foreignPrepare) && notFound(foreignMissing) && notFound(missingPrepare) && notFound(prepareOfNonIntent),
    `the other tenant's Admin naming C1's intent (${foreignPrepare.status}), a missing intent (${missingPrepare.status}, and for the other tenant ${foreignMissing.status}) and a submission id in the intent's place (${prepareOfNonIntent.status}) all answer one identical 404 body`,
  )
  const dubaiPorts = [transportPortFor(DUBAI_ROUTE, 'SANDBOX'), transportPortFor(DUBAI_ROUTE, 'PRODUCTION'), transportPortFor(SYNTHETIC_ROUTE, 'PRODUCTION'), transportPortFor('CONTROLLED_SYNTHETIC ', 'SYNTHETIC'), transportPortFor('', '')]
  const directDubai = await directPrepare({ route_type: DUBAI_ROUTE, environment: 'SANDBOX' })
  const routeInBody = await invokeHttp(C1P.attemptId, { ...invokeBody(C1O), routeType: DUBAI_ROUTE })
  check(
    'T013',
    'Invalid route/environment cannot be invoked',
    dubaiPorts.every((p) => p === null) && /claims_exchange_transport_attempts_route_check|claims_exchange_transport_identity|check constraint/.test(directDubai) && refusedAs(routeInBody, 400, 'VALIDATION_ERROR'),
    `the port registry answers no port for Dubai SANDBOX, Dubai PRODUCTION, synthetic PRODUCTION, a padded route or an empty pair; a direct attempt row naming Dubai SANDBOX is refused (${directDubai.slice(0, 90)}); an invocation body naming a route answers ${routeInBody.status}`,
  )
  const attemptRoutes = await prisma.$queryRawUnsafe<{ r: string; e: string; n: number }[]>(`SELECT route_type AS r, environment AS e, count(*)::int AS n FROM ${ATTEMPTS} GROUP BY 1, 2`)
  check(
    'T014',
    'Only synthetic route/environment accepted',
    transportPortFor(SYNTHETIC_ROUTE, 'SYNTHETIC') === syntheticPort && syntheticPort.contractVersion === TRANSPORT_CONTRACT && C1P.routeType === SYNTHETIC_ROUTE && C1P.environment === 'SYNTHETIC' &&
      attemptRoutes.length === 1 && attemptRoutes[0].r === SYNTHETIC_ROUTE && attemptRoutes[0].e === 'SYNTHETIC',
    `the one registered port is the in-process synthetic port for ${SYNTHETIC_ROUTE}/SYNTHETIC (${TRANSPORT_CONTRACT}); every stored attempt (${attemptRoutes.map((r) => `${r.n} ${r.r}/${r.e}`).join(', ')}) is on that pair`,
  )
  const before15 = await counts()
  const extraPrepare = await Promise.all(
    [{ attemptId: randomUUID() }, { status: 'SENT' }, { recordedAt: new Date().toISOString() }, { fixtureId: OBSERVED }, { transportAuthorized: true }, { externalTransactionId: 'X-1' }, { endpoint: 'https://example.test' }].map((extra) =>
      prepareHttp(CK.intentId, extra),
    ),
  )
  const extraInvoke = await Promise.all(
    [{ sequence: 2 }, { actorUserId: TB.id }, { eventCode: 'RECORD_SYNTHETIC_OBSERVATION' }, { observedSha256: 'a'.repeat(64) }, { bytes: 'AAAA' }, { credential: 'x' }, { unexpected: 1 }].map((extra) =>
      invokeHttp(C1P.attemptId, { ...invokeBody(C1O), ...extra }),
    ),
  )
  const nonObject = await Promise.all([prepareHttp(CK.intentId, []), prepareHttp(CK.intentId, 'SYNTHETIC'), invokeHttp(C1P.attemptId, []), invokeHttp(C1P.attemptId, {})])
  const readWithQuery = await api('GET', `${attemptPath(C1P.attemptId)}?state=PREPARED`, undefined, TA.who)
  const prepareWithQuery = await api('POST', `${preparePath(CK.intentId)}?fixtureId=${OBSERVED}`, {}, TA.who)
  const notRefused15 = [...extraPrepare, ...extraInvoke, ...nonObject, readWithQuery, prepareWithQuery].filter((r) => !(refusedAs(r, 400, 'VALIDATION_ERROR') || refusedAs(r, 400, 'INVALID_JSON')))
  check(
    'T015',
    'Unexpected JSON keys refused',
    notRefused15.length === 0 && same(await counts(), before15),
    `${extraPrepare.length} preparation bodies and ${extraInvoke.length} invocation bodies carrying an id, status, timestamp, fixture, sequence, actor, event, digest, bytes, credential, endpoint or unknown key, ${nonObject.length} non-object or empty bodies and two requests with a query string: ${notRefused15.length === 0 ? 'all 400' : `NOT 400: ${notRefused15.map((r) => `${r.status} ${errorCode(r.body) ?? ''}`).join('; ')}`}; nothing written`,
  )
  const identityKeys = ['claimId', 'submissionId', 'organizationId', 'facilityId', 'routeType', 'environment', 'profileVersionId', 'profileFingerprintSha256', 'payloadSha256', 'manifestSha256', 'packageSealSha256', 'releaseEventId', 'correctionLineageDigest']
  const identityDiffers = identityKeys.filter((k) => C1P[k] !== C1.intent[k])
  const directWrongClaim = await directPrepare({ claim_id: CK.claimId })
  const directWrongSubmission = await directPrepare({ submission_id: CK.submissionId })
  check(
    'T016',
    'Outbox identity matches Claim and freeze',
    C1P.outboxIntentId === C1.intentId && identityDiffers.length === 0 && C1P.claimId === C1.claimId && C1P.submissionId === C1.submissionId &&
      /claims_exchange_transport_identity/.test(directWrongClaim) && /claims_exchange_transport_identity/.test(directWrongSubmission),
    `C1's attempt names its A9.5 intent and copies its ${identityKeys.length} pinned identity fields exactly${identityDiffers.length ? ` — DIFFERENT: ${identityDiffers.join(', ')}` : ''}; a direct attempt naming another Claim (${directWrongClaim.slice(0, 60)}) or another submission is refused by the identity guard`,
  )
  const directOtherFacility = await directPrepare({ facility_id: FSU.id })
  const directOtherOrg = await directPrepare({ organization_id: otherOrg })
  const facilityUpdate = await directSql((tx) => tx.$executeRawUnsafe(`UPDATE ${ATTEMPTS} SET facility_id = $1::uuid WHERE id = $2::uuid`, FSU.id, C1P.attemptId))
  check(
    'T017',
    'Facility and organization immutable match',
    C1P.facilityId === FS.id && C1P.organizationId === org && C1P.facilityId === C1.intent.facilityId && directOtherFacility !== '' && directOtherOrg !== '' && /append-only/.test(facilityUpdate),
    `C1's attempt holds the intent's frozen facility FS and organization; a direct attempt naming another facility (${directOtherFacility.slice(0, 60)}) or organization (${directOtherOrg.slice(0, 60)}) is refused, and changing a stored attempt's facility is refused (${facilityUpdate.slice(0, 60)})`,
  )
  const c1Frozen = await frozenOf(C1)
  check(
    'T018',
    'Frozen submission version and sha validated',
    c1Frozen.submission.submissionContractVersion === SUBMISSION_CONTRACT_VERSION && C1P.preparedBytesSha256 === sha256Of(c1Frozen.canonicalPayloadBytes) && C1P.preparedBytesSha256 === c1Frozen.submission.payloadSha256 &&
      C1P.preparedBytesSha256 === C1P.payloadSha256 && C1P.preparedBytesLength === c1Frozen.canonicalPayloadBytes.byteLength && C1P.preparedBytesLength > 0,
    `C1's freeze is ${c1Frozen.submission.submissionContractVersion}; the attempt pins preparedBytesSha256 = SHA-256 of the exact frozen bytes = A6.7's payload_sha256 and the exact length ${C1P.preparedBytesLength} bytes (change 2.1)`,
  )
  const contractCheckName = (await prisma.$queryRawUnsafe<{ c: string }[]>(`SELECT conname AS c FROM pg_constraint WHERE conrelid = 'claim_freezes'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%submission_contract_version%'`)).map((r) => r.c)
  const plantedUnknownDenied = await directSql((tx) => tx.$executeRawUnsafe(`UPDATE claim_freezes SET submission_contract_version = 'A6-SUBMISSION-9' WHERE id = $1::uuid`, CSQL.submissionId))
  const plantedUnknown = await plantedPrepare(CSQL.intentId, [
    ...contractCheckName.map((c): [string] => [`ALTER TABLE claim_freezes DROP CONSTRAINT "${c}"`]),
    ['UPDATE claim_freezes SET submission_contract_version = $1 WHERE id = $2::uuid', 'A6-SUBMISSION-9', CSQL.submissionId],
  ])
  check(
    'T019',
    'Unknown payload version gives 409',
    contractCheckName.length >= 1 && plantedUnknownDenied !== '' && refusedWith(plantedUnknown, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'UNSUPPORTED_PAYLOAD_VERSION') &&
      /SUPPORTED_SUBMISSION_CONTRACTS: readonly string\[\] = \[SUBMISSION_CONTRACT_VERSION, SUBMISSION_CONTRACT_VERSION_V2\]/.test(serviceCode),
    `A6.7's own CHECK refuses storing an unknown contract (${plantedUnknownDenied.slice(0, 70)}); with that CHECK dropped and CSQL's freeze naming A6-SUBMISSION-9 (planted, rolled back), the preparation is refused ${refusalOf(plantedUnknown)} (409); only ${SUBMISSION_CONTRACT_VERSION} and ${SUBMISSION_CONTRACT_VERSION_V2} are passed to the port, with no fallback`,
  )
  const foreignRead = await readHttp(C1P.attemptId, O.who)
  const foreignInvoke = await invokeHttp(C1P.attemptId, invokeBody(C1O), O.who)
  const foreignMissingRead = await readHttp(MISSING, O.who)
  check(
    'T020',
    'No other tenant metadata returned',
    foreignRead.status === 404 && strip(foreignRead.body) === strip(foreignMissingRead.body) && foreignInvoke.status === 404 && strip(foreignInvoke.body) === strip(missingRead.body) &&
      ![foreignRead, foreignInvoke, foreignPrepare].some((r) => JSON.stringify(r.body).includes(C1P.attemptId) || JSON.stringify(r.body).includes(C1.claimId)),
    `the other tenant's Admin reading (${foreignRead.status}) or invoking (${foreignInvoke.status}) C1's attempt gets the body a missing attempt gets, with no attempt, Claim or intent id`,
  )

  // ---------------------------------------------------------------- 03: freeze, lifecycle and correction (T021–T030)
  section('03 Freeze, lifecycle and correction: the exact A6.7 bytes, digests and seal; HELD, WITHDRAWN_INTERNAL and FROZEN refused; the exact RELEASE_ELIGIBLE freeze accepted; the A6.8 release and the A6.9 lineage judged again before BEGIN; a corrected freeze never attempted')
  check(
    'T021',
    'Frozen bytes hash matches A6.7',
    sha256Of(c1Frozen.canonicalPayloadBytes) === C1P.preparedBytesSha256 && C1P.preparedBytesSha256 === C1.intent.payloadSha256 && /createHash\('sha256'\)\.update\(bytes\)\.digest\('hex'\)/.test(serviceCode) &&
      /encode\(sha256\(frozen\."canonical_payload_bytes"\), 'hex'\)/.test(migrationSql),
    `SHA-256 of the bytes A6.7 returns for C1 equals the attempt's preparedBytesSha256 and the intent's payloadSha256 (${C1P.preparedBytesSha256.slice(0, 12)}…); the service recomputes it from the bytes it read, and the SQL guard recomputes it from the stored bytes`,
  )
  check(
    'T022',
    'Manifest SHA and package seal retained',
    C1P.manifestSha256 === c1Frozen.submission.evidencePackage.manifestSha256 && C1P.manifestSha256 === sha256Of(c1Frozen.manifestBytes) && C1P.packageSealSha256 === c1Frozen.submission.evidencePackage.packageSealSha256 &&
      C1P.manifestSha256 === C1.intent.manifestSha256 && C1P.packageSealSha256 === C1.intent.packageSealSha256 && C1O.manifestSha256 === C1P.manifestSha256 && C1O.packageSealSha256 === C1P.packageSealSha256,
    `the attempt retains A6.7's manifest digest (= SHA-256 of the manifest bytes) and package seal, equal to the intent's, unchanged after the invocation`,
  )
  const blocked = async (s: Staged) => ({ res: await prepareHttp(s.intentId), rows: (await attemptsOf(s.intentId)).length, state: (await lifecycleOf(s.submissionId)).state })
  const ch = await blocked(CH)
  check('T023', 'HELD lifecycle blocks attempt', ch.state === 'HELD' && refusedAs(ch.res, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'NOT_RELEASE_ELIGIBLE') && ch.rows === 0,
    `CH was released, staged, then held through A6.8 (now ${ch.state}): the preparation answers ${ch.res.status} ${errorCode(ch.res.body)}/${reasonOf(ch.res.body)}; ${ch.rows} attempt rows`)
  const cwd = await blocked(CWD)
  check('T024', 'WITHDRAWN_INTERNAL blocks attempt', cwd.state === 'WITHDRAWN_INTERNAL' && refusedAs(cwd.res, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'NOT_RELEASE_ELIGIBLE') && cwd.rows === 0,
    `CWD was released, staged, then withdrawn (now ${cwd.state}): ${cwd.res.status} ${errorCode(cwd.res.body)}/${reasonOf(cwd.res.body)}; ${cwd.rows} attempt rows`)
  const cfz = await blocked(CFZ)
  check('T025', 'FROZEN without release blocks attempt', cfz.state === 'FROZEN' && refusedAs(cfz.res, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'NOT_RELEASE_ELIGIBLE') && cfz.rows === 0,
    `CFZ was released and staged, then held and its hold released, so it is ${cfz.state} without a current release: ${cfz.res.status} ${errorCode(cfz.res.body)}/${reasonOf(cfz.res.body)}; ${cfz.rows} attempt rows`)
  const c1Lifecycle = await lifecycleOf(C1.submissionId)
  check(
    'T026',
    'RELEASE_ELIGIBLE exact freeze accepted',
    C1_PREPARED.status === 201 && C1P.state === 'PREPARED' && viewKeysExact(C1P) && c1Lifecycle.state === 'RELEASE_ELIGIBLE' && C1P.releaseEventId === c1Lifecycle.lastEventId && C1P.releaseEventId === C1.intent.releaseEventId &&
      C1P.events.length === 1 && C1P.events[0].eventCode === 'CREATE_ATTEMPT' && C1_OBSERVED.status === 201 && C1O.state === 'SYNTHETIC_OBSERVED',
    `C1 (RELEASE_ELIGIBLE on release event ${c1Lifecycle.lastEventId?.slice(0, 8)}…) was prepared (201, PREPARED, one CREATE_ATTEMPT) on exactly that release, then invoked (201, ${C1O.state})`,
  )
  const crcPrepared = must('CRC prepare', await prepareHttp(CRC.intentId))
  must('CRC hold', await lifecycleEvent(CRC.submissionId, 'PLACE_HOLD', 'INTERNAL_DATA_REVIEW'))
  must('CRC release hold', await lifecycleEvent(CRC.submissionId, 'RELEASE_HOLD', 'INTERNAL_DATA_REVIEW'))
  await release(CRC)
  const crcLifecycle = await lifecycleOf(CRC.submissionId)
  const before27 = await counts()
  const crcInvoke = await invokeHttp(crcPrepared.attemptId, invokeBody(crcPrepared))
  const crcAfter = await readHttp(crcPrepared.attemptId)
  const crcDirectBegin = await directEvent(crcPrepared.attemptId, { sequence: 2, event_code: 'BEGIN_INVOCATION', prior_event_id: crcPrepared.lastEventId })
  check(
    'T027',
    'A6.8 latest event checked immediately before BEGIN',
    crcLifecycle.state === 'RELEASE_ELIGIBLE' && crcLifecycle.lastEventId !== crcPrepared.releaseEventId && refusedAs(crcInvoke, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'RELEASE_CHANGED') &&
      same(await counts(), before27) && crcAfter.body.state === 'PREPARED' && /claims_exchange_transport_release/.test(crcDirectBegin),
    `CRC was prepared on its release, then held, its hold released and released again (RELEASE_ELIGIBLE on a NEW event): the invocation is refused ${crcInvoke.status} ${errorCode(crcInvoke.body)}/${reasonOf(crcInvoke.body)}, nothing is written or invoked and the attempt stays ${crcAfter.body.state}; a direct BEGIN is refused by the SQL guard (${crcDirectBegin.slice(0, 70)})`,
  )
  const cccPrepared = must('CCC prepare', await prepareHttp(CCC.intentId))
  const CCC2 = await corrected(CCC, 'CCC S2')
  const cccInvoke = await invokeHttp(cccPrepared.attemptId, invokeBody(cccPrepared))
  const cccDirectBegin = await directEvent(cccPrepared.attemptId, { sequence: 2, event_code: 'BEGIN_INVOCATION', prior_event_id: cccPrepared.lastEventId })
  const cccChain = await chainOf(CCC.claimId)
  check(
    'T028',
    'A6.9 chain coherence checked',
    cccChain.some((l) => l.priorSubmissionId === CCC.submissionId && l.correctedSubmissionId === CCC2.submissionId) && correctionLineageDigest(CCC.claimId, cccChain) !== cccPrepared.correctionLineageDigest &&
      refusedAs(cccInvoke, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'CORRECTION_CHANGED') && (await readHttp(cccPrepared.attemptId)).body.state === 'PREPARED' && /claims_exchange_transport_correction/.test(cccDirectBegin) &&
      /correctionLineageDigest\(claimId, chain\.value\.items\)/.test(serviceCode),
    `CCC was prepared, then corrected through A6.9 (its S1 is now a link's prior; the lineage digest recomputed with A9.5's algorithm differs from the pinned one): the invocation is refused ${cccInvoke.status} ${errorCode(cccInvoke.body)}/${reasonOf(cccInvoke.body)} and the attempt stays PREPARED; a direct BEGIN is refused (${cccDirectBegin.slice(0, 60)})`,
  )
  const cpc = await prepareHttp(CPC.intentId)
  const cpc2Attempts = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${ATTEMPTS} WHERE submission_id = ANY($1::uuid[])`, [CPC.submissionId, CPC2.submissionId, CCC2.submissionId])
  const cpc2Intents = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${INTENTS} WHERE submission_id = ANY($1::uuid[])`, [CPC2.submissionId, CCC2.submissionId])
  const directCorrected = await directPrepare({}, {}, [], true, CPC, await frozenOf(CPC))
  check(
    'T029',
    'Prior corrected freeze cannot auto retransmit',
    refusedAs(cpc, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'CORRECTION_CHANGED') && cpc2Attempts[0].n === 0 && cpc2Intents[0].n === 0 && /claims_exchange_transport_correction/.test(directCorrected),
    `CPC's S1 was corrected before any attempt: its preparation is refused ${cpc.status} ${errorCode(cpc.body)}/${reasonOf(cpc.body)} and a direct attempt is refused (${directCorrected.slice(0, 60)}); no attempt and no intent exist for S1 or for the corrected freezes (CPC S2, CCC S2): A9.6 creates nothing on its own`,
  )
  const midPreservation = await preservedState()
  const a6Groups = ['A6', 'A67', 'A68', 'A69']
  const a6Changed = midPreservation.changed.filter((t) => a6Groups.includes(groupOf(t)))
  const a6Code = ownerFilesUnchanged(A6_OWNER_DIRS)
  check(
    'T030',
    'A6 owners byte-identical after run',
    a6Changed.length === 0 && midPreservation.tables.filter((t) => a6Groups.includes(groupOf(t))).length >= 10 && a6Code.changed.length === 0 && !/claim_freezes|claim_freeze_lifecycle_events|claim_correction_links/.test(repositoryCode.replace(/SELECT[\s\S]*?FROM/g, '')),
    `every pre-run row of the ${midPreservation.tables.filter((t) => a6Groups.includes(groupOf(t))).length} A6 owner tables is byte-identical after the A9.6 operations so far${a6Changed.length ? ` — CHANGED: ${a6Changed.join(', ')}` : ''} (T115, T116 repeat this at the end); the ${a6Code.files.length} A6.6–A6.8 owner files are unchanged; the A9.6 repository writes no A6 table`,
  )

  // ---------------------------------------------------------------- 04: outbox and route binding (T031–T040)
  section('04 Outbox and route binding: STAGED_SYNTHETIC only, HELD and CANCELLED refused, the A9.5 chain reduced again before BEGIN, the exact A9.2 candidate, the pinned profile version and fingerprint, Dubai PRODUCTION and SANDBOX refused, transportAuthorized false')
  const c1Intent = await outboxRead(C1.intentId)
  check(
    'T031',
    'Only STAGED_SYNTHETIC accepted',
    c1Intent.status === 200 && c1Intent.body.disposition === 'STAGED_SYNTHETIC' && C1_PREPARED.status === 201 && /if \(intent\.disposition !== 'STAGED_SYNTHETIC'\) return notEligible\('INTENT_NOT_STAGED'\)/.test(serviceCode) &&
      migrationSql.includes('claims_exchange_transport_intent: an attempt is prepared only for an intent whose recorded disposition is STAGED_SYNTHETIC') && migrationSql.includes('claims_exchange_transport_intent: BEGIN_INVOCATION is written only while'),
    `C1's intent reads ${c1Intent.body?.disposition} through A9.5 and was prepared; the service refuses any other disposition (INTENT_NOT_STAGED) and the SQL guards re-check the recorded disposition at the attempt insert and at BEGIN`,
  )
  const cgh = await prepareHttp(CGH.intentId)
  check('T032', 'A9.5 HELD intent blocked', (await outboxRead(CGH.intentId)).body.disposition === 'HELD' && refusedAs(cgh, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'INTENT_NOT_STAGED') && (await attemptsOf(CGH.intentId)).length === 0,
    `CGH's intent, held through A9.5 governance: ${cgh.status} ${errorCode(cgh.body)}/${reasonOf(cgh.body)}; no attempt`)
  const cgc = await prepareHttp(CGC.intentId)
  check('T033', 'A9.5 CANCELLED blocked', (await outboxRead(CGC.intentId)).body.disposition === 'CANCELLED' && refusedAs(cgc, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'INTENT_NOT_STAGED') && (await attemptsOf(CGC.intentId)).length === 0,
    `CGC's intent, cancelled through A9.5 governance: ${cgc.status} ${errorCode(cgc.body)}/${reasonOf(cgc.body)}; no attempt`)
  const cglPrepared = must('CGL prepare', await prepareHttp(CGL.intentId))
  const cglIntent = (await outboxRead(CGL.intentId)).body
  must('CGL intent hold', await outboxEvent(CGL.intentId, { priorEventId: cglIntent.latestEventId, eventCode: 'PLACE_INTERNAL_HOLD', reasonCode: 'SECURITY_REVIEW' }))
  const cglHeldInvoke = await invokeHttp(cglPrepared.attemptId, invokeBody(cglPrepared))
  const cglDirectBegin = await directEvent(cglPrepared.attemptId, { sequence: 2, event_code: 'BEGIN_INVOCATION', prior_event_id: cglPrepared.lastEventId })
  const cglHeldView = (await readHttp(cglPrepared.attemptId)).body
  const cglHeldIntent = (await outboxRead(CGL.intentId)).body
  must('CGL intent clear', await outboxEvent(CGL.intentId, { priorEventId: cglHeldIntent.latestEventId, eventCode: 'CLEAR_INTERNAL_HOLD', reasonCode: null }))
  const cglClearedInvoke = await invokeHttp(cglPrepared.attemptId, invokeBody(cglHeldView))
  check(
    'T034',
    'A9.5 latest governance event rechecked',
    refusedAs(cglHeldInvoke, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'INTENT_NOT_STAGED') && cglHeldView.state === 'PREPARED' && cglHeldView.events.length === 1 && /claims_exchange_transport_intent/.test(cglDirectBegin) &&
      cglClearedInvoke.status === 201 && cglClearedInvoke.body.state === 'SYNTHETIC_OBSERVED',
    `CGL was prepared while STAGED_SYNTHETIC, then its intent was held through A9.5: the invocation, reducing A9.5's chain again, is refused ${cglHeldInvoke.status} ${errorCode(cglHeldInvoke.body)}/${reasonOf(cglHeldInvoke.body)}, nothing written and the attempt still PREPARED (a refusal is not terminal: no ABANDON is appended); a direct BEGIN is refused by the SQL guard; after A9.5 cleared the hold, an explicit new request invoked it (${cglClearedInvoke.status}, ${cglClearedInvoke.body?.state})`,
  )
  const csuPrepared = must('CSU prepare', await prepareHttp(CSU.intentId))
  must('FSU suspend', await suspend(FSU, VSU.versionId, { priorEventId: lastEventOf(VSU), reasonCode: 'SECURITY_CONCERN' }))
  const fsuCandidate = await candidateOf(FSU.id, SYNTHETIC_ROUTE, 'SYNTHETIC')
  const csuInvoke = await invokeHttp(csuPrepared.attemptId, invokeBody(csuPrepared))
  check(
    'T035',
    'A9.2 ROUTE_CANDIDATE exact same route',
    csuPrepared.profileVersionId === VSU.versionId && fsuCandidate.ok && fsuCandidate.value.status !== 'ROUTE_CANDIDATE' && refusedAs(csuInvoke, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'ROUTE_NOT_CANDIDATE') &&
      (await readHttp(csuPrepared.attemptId)).body.state === 'PREPARED',
    `CSU was prepared on FSU's synthetic candidate; after A9.1 suspended that configuration, A9.2 answers ${fsuCandidate.ok ? fsuCandidate.value.status : '?'} and the invocation is refused ${csuInvoke.status} ${errorCode(csuInvoke.body)}/${reasonOf(csuInvoke.body)}; the attempt stays PREPARED`,
  )
  check(
    'T036',
    'Profile version and fingerprint pinned',
    fsCandidate.ok && C1P.profileVersionId === VS.versionId && C1P.profileVersionId === fsCandidate.value.profileVersionId && C1P.profileFingerprintSha256 === fsCandidate.value.profileFingerprintSha256 &&
      C1P.profileVersionId === C1.intent.profileVersionId && C1P.profileFingerprintSha256 === C1.intent.profileFingerprintSha256 && C1O.profileFingerprintSha256 === C1P.profileFingerprintSha256,
    `C1's attempt pins A9.1 version ${C1P.profileVersionId.slice(0, 8)}… and fingerprint ${C1P.profileFingerprintSha256.slice(0, 12)}…, equal to A9.2's candidate and the intent's; unchanged after the invocation`,
  )
  const cprPrepared = must('CPR prepare', await prepareHttp(CPR.intentId))
  must('FR suspend', await suspend(FR, VR1.versionId, { priorEventId: lastEventOf(VR1), reasonCode: 'CREDENTIAL_CUSTODY_CHANGED' }))
  const VR2 = await approvedOn(FR, syntheticConfig({ supersedesVersionId: VR1.versionId }))
  const frCandidate = await candidateOf(FR.id, SYNTHETIC_ROUTE, 'SYNTHETIC')
  const cprInvoke = await invokeHttp(cprPrepared.attemptId, invokeBody(cprPrepared))
  check(
    'T037',
    'Profile drift blocks begin',
    cprPrepared.profileVersionId === VR1.versionId && frCandidate.ok && frCandidate.value.status === 'ROUTE_CANDIDATE' && frCandidate.value.profileVersionId === VR2.versionId &&
      refusedAs(cprInvoke, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'PROFILE_CHANGED') && (await readHttp(cprPrepared.attemptId)).body.state === 'PREPARED',
    `CPR was prepared on FR's version ${VR1.versionId.slice(0, 8)}…; A9.1 then suspended it and approved its successor ${VR2.versionId?.slice(0, 8)}…, which A9.2 now selects: the invocation is refused ${cprInvoke.status} ${errorCode(cprInvoke.body)}/${reasonOf(cprInvoke.body)} — the newest version is never adopted`,
  )
  const production = await prepareHttp(C1_PRODUCTION.intentId)
  check(
    'T038',
    'PRODUCTION rejected regardless of profile',
    C1_PRODUCTION.disposition === 'HELD' && refusedAs(production, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'ROUTE_NOT_SYNTHETIC') && (await attemptsOf(C1_PRODUCTION.intentId)).length === 0 &&
      transportPortFor(DUBAI_ROUTE, 'PRODUCTION') === null,
    `C1's Dubai PRODUCTION intent (reviewed configuration, ${C1_PRODUCTION.disposition}): ${production.status} ${errorCode(production.body)}/${reasonOf(production.body)}; no attempt; no port exists for it`,
  )
  const sandbox = await prepareHttp(C1_SANDBOX.intentId)
  check(
    'T039',
    'Dubai SANDBOX rejected from synthetic port',
    C1_SANDBOX.disposition === 'HELD' && refusedAs(sandbox, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'ROUTE_NOT_SYNTHETIC') && (await attemptsOf(C1_SANDBOX.intentId)).length === 0 && transportPortFor(DUBAI_ROUTE, 'SANDBOX') === null,
    `C1's Dubai SANDBOX intent (${C1_SANDBOX.disposition}): ${sandbox.status} ${errorCode(sandbox.body)}/${reasonOf(sandbox.body)}; no attempt; the synthetic port is never selected for it`,
  )
  const views = () => transportBodies.filter((b) => b.status < 300).map((b) => b.body)
  const journalAuthorized = await prisma.$queryRawUnsafe<{ n: number; t: number }[]>(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE (after_state->>'transportAuthorized') = 'false' AND after_state->'externalTransactionId' = 'null'::jsonb)::int AS t FROM audit_events WHERE action_code = $1`,
    AUDIT_ACTION,
  )
  check(
    'T040',
    'TransportAuthorized stays false',
    views().length >= 8 && views().every((v) => v.transportAuthorized === false && v.externalTransactionId === null && v.externalReceiptStatus === EXTERNAL_RECEIPT_STATUS) && journalAuthorized[0].n > 0 &&
      journalAuthorized[0].n === journalAuthorized[0].t && !/transportAuthorized:\s*true/.test(moduleProduction.code) && fsCandidate.ok && fsCandidate.value.transportAuthorized === false,
    `${views().length} successful A9.6 answers so far, each transportAuthorized false, externalTransactionId null and externalReceiptStatus ${EXTERNAL_RECEIPT_STATUS}; all ${journalAuthorized[0].n} A9.6 journal rows record transportAuthorized false and no external id; no module line can set it true`,
  )

  // ---------------------------------------------------------------- 05: mapping and coding (T041–T050)
  section('05 Mapping and coding (change 2.1): the A9.4 literal pinned and Dubai never attempted, no conformance claim, NULL mapping columns by SQL, an unexpected package id refused, the digest recomputed before BEGIN, no bytes in a GET, CRG never promoted, safe fixture refusals, no re-pricing and no invented schema')
  const dubaiAttempts = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${ATTEMPTS} a JOIN ${INTENTS} i ON i.id = a.outbox_intent_id WHERE i.route_type = $1`, DUBAI_ROUTE)
  check(
    'T041',
    'Exact A9.4 mapping contract pinned',
    DUBAI_MAP_CONTRACT === 'A9-DUBAI-MAP-1' && registerFlat.includes('`DUBAI_MAP_CONTRACT = \'A9-DUBAI-MAP-1\'`') && refusedAs(sandbox, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'ROUTE_NOT_SYNTHETIC') && dubaiAttempts[0].n === 0,
    `the A9.4 contract literal ${DUBAI_MAP_CONTRACT} is pinned (register dependency table, map.types.ts at aa8aed8); a Dubai-route intent is refused before any attempt exists (${sandbox.status} ${reasonOf(sandbox.body)}); ${dubaiAttempts[0].n} attempts on a Dubai intent`,
  )
  const conformanceText = JSON.stringify([...views(), ...(await prisma.$queryRawUnsafe<any[]>(`SELECT after_state FROM audit_events WHERE action_code = $1`, AUDIT_ACTION))])
  check(
    'T042',
    'Synthetic verdict alone never external certified',
    !/conform|certif|accepted_by|payer_?ack|ACKNOWLEDG|DELIVERED|SENT\b|approved_format/i.test(conformanceText) && !/conform|certif/i.test(Object.keys(C1O).join(' ')) && C1O.state === 'SYNTHETIC_OBSERVED' &&
      C1O.externalReceiptStatus === 'NOT_ESTABLISHED' && registerFlat.includes('A synthetic observation proves only that an in-process fixture answered.'),
    `no attempt view, event or journal entry of this run names a conformance, certification, acknowledgement, delivery or payer acceptance; C1's observed attempt reads ${C1O.state} with externalReceiptStatus ${C1O.externalReceiptStatus}; the register's FENCE holds`,
  )
  const mappingRows = await prisma.$queryRawUnsafe<{ n: number; m: number }[]>(`SELECT count(*)::int AS n, count(*) FILTER (WHERE mapping_contract IS NOT NULL OR mapping_digest IS NOT NULL)::int AS m FROM ${ATTEMPTS}`)
  const directMapping = await directPrepare({ mapping_contract: DUBAI_MAP_CONTRACT, mapping_digest: 'a'.repeat(64) })
  const directMappingDigestOnly = await directPrepare({ mapping_digest: 'b'.repeat(64) })
  const controlPrepare = await directPrepare()
  check(
    'T043',
    'Mapping digest binds output identity',
    controlPrepare === '' && /claims_exchange_transport_attempts_mapping_null_check|check constraint/.test(directMapping) && /mapping_null_check|check constraint/.test(directMappingDigestOnly) && mappingRows[0].n > 0 && mappingRows[0].m === 0,
    `on this route the mapping columns are NULL by SQL (change 2.1): a direct attempt with the exact facts is accepted (positive control, rolled back${controlPrepare ? ` — REFUSED: ${controlPrepare.slice(0, 120)}` : ''}); the same row with a mapping contract and digest (${directMapping.slice(0, 70)}) or a digest alone is refused; all ${mappingRows[0].n} stored attempts hold NULL in both`,
  )
  const packageIds = await Promise.all([prepareHttp(CK.intentId, { mappingPackageId: randomUUID() }), prepareHttp(CK.intentId, { packageId: 'A9-DUBAI-MAP-1' }), invokeHttp(C1P.attemptId, { ...invokeBody(C1O), mappingPackageId: randomUUID() })])
  check(
    'T044',
    'Unexpected package id refused',
    C1_SANDBOX.disposition === 'HELD' && refusedAs(sandbox, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE') && packageIds.every((r) => refusedAs(r, 400, 'VALIDATION_ERROR')) && (await attemptsOf(CK.intentId)).length === 0,
    `a HELD Dubai intent never reaches an attempt (${sandbox.status}); a preparation or invocation naming a mapping or package id answers ${packageIds.map((r) => r.status).join('/')} VALIDATION_ERROR and writes nothing`,
  )
  // CB is prepared here and judged, before any BEGIN, against planted frozen bytes (always rolled back).
  const cbPrepared = must('CB prepare', await prepareHttp(CB.intentId))
  const cbFrozen = await frozenOf(CB)
  const flipByte = (bytes: Uint8Array) => {
    const copy = Buffer.from(bytes)
    const at = Math.floor(copy.length / 2)
    copy[at] = copy[at] === 0x41 ? 0x42 : 0x41
    return copy
  }
  const sameLength = flipByte(cbFrozen.canonicalPayloadBytes)
  const longer = Buffer.concat([Buffer.from(cbFrozen.canonicalPayloadBytes), Buffer.from(' ')])
  const plantSameLength = await plantedBegin(cbPrepared, [['UPDATE claim_freezes SET canonical_payload_bytes = $1, payload_sha256 = $2 WHERE id = $3::uuid', sameLength, sha256Of(sameLength), CB.submissionId]])
  const plantLonger = await plantedBegin(cbPrepared, [['UPDATE claim_freezes SET canonical_payload_bytes = $1, payload_sha256 = $2 WHERE id = $3::uuid', longer, sha256Of(longer), CB.submissionId]])
  const plantUndigested = await plantedBegin(cbPrepared, [['UPDATE claim_freezes SET canonical_payload_bytes = $1 WHERE id = $2::uuid', sameLength, CB.submissionId]])
  const plantControl = await plantedBegin(cbPrepared, [])
  const directBytesBegin = await directEvent(cbPrepared.attemptId, { sequence: 2, event_code: 'BEGIN_INVOCATION', prior_event_id: cbPrepared.lastEventId }, [['UPDATE claim_freezes SET canonical_payload_bytes = $1 WHERE id = $2::uuid', longer, CB.submissionId]])
  const controlBegin = await directEvent(cbPrepared.attemptId, { sequence: 2, event_code: 'BEGIN_INVOCATION', prior_event_id: cbPrepared.lastEventId })
  check(
    'T045',
    'Prepared bytes digest recomputed',
    plantControl.value?.ok === true && plantControl.value.value.preparedBytesLength === cbPrepared.preparedBytesLength && [plantSameLength, plantLonger, plantUndigested].every((p) => refusedWith(p, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'FROZEN_BYTES_CHANGED')) &&
      controlBegin === '' && /claims_exchange_transport_bytes/.test(directBytesBegin) && (await eventRows(cbPrepared.attemptId)).length === 1,
    `before BEGIN the bytes are read again and their SHA-256 and length recomputed: with CB's bytes as frozen the BEGIN decision is admitted (positive control, rolled back); one byte changed with a matching stored digest (${refusalOf(plantSameLength)}), one byte longer (${refusalOf(plantLonger)}) and changed without a matching digest (${refusalOf(plantUndigested)}) are each refused with nothing invoked; a direct BEGIN is accepted on the true bytes and refused by the SQL guard on changed bytes (${directBytesBegin.slice(0, 60)})`,
  )
  const bytesBase64 = Buffer.from(c1Frozen.canonicalPayloadBytes).toString('base64').slice(0, 40)
  const c1Read = await readHttp(C1P.attemptId)
  const bytesKeys = views().flatMap((v) => Object.keys(v ?? {})).filter((k) => /bytes$|payload$|xml|raw|content/i.test(k))
  check(
    'T046',
    'Payload bytes never exposed in GET',
    c1Read.status === 200 && viewKeysExact(c1Read.body) && bytesKeys.length === 0 && !JSON.stringify(transportBodies).includes(payloadSample) && !JSON.stringify(transportBodies).includes(bytesBase64),
    `C1's GET answers exactly the ${ATTEMPT_VIEW_KEYS.length} view keys (digests and the length only); no byte, payload, XML or content key and no part of the frozen bytes, as text or base64, in any of the ${transportBodies.length} A9.6 answers`,
  )
  const wPrepared = must('W prepare', await prepareHttp(W.intentId))
  const wCoding = await withReadSnapshot(undefined, (tx) => getSubmissionCodingProvenanceOf(W.submissionId, tx))
  const c1Coding = await withReadSnapshot(undefined, (tx) => getSubmissionCodingProvenanceOf(C1.submissionId, tx))
  const plantPromoted = await plantedBegin(cbPrepared, [[`UPDATE ${ATTEMPTS} SET crg_coding_status = 'VERIFIED_AS_RECORDED' WHERE id = $1::uuid`, cbPrepared.attemptId]])
  check(
    'T047',
    'Unverified CRG never promoted to valid rights',
    c1Coding.ok && c1Coding.value.verificationStatus === LEGACY_STATUS && C1P.crgCodingStatus === 'LEGACY_UNVERIFIED' && cbPrepared.crgCodingStatus === 'LEGACY_UNVERIFIED' &&
      wCoding.ok && wCoding.value.verificationStatus === VERIFIED_STATUS && wPrepared.crgCodingStatus === 'VERIFIED_AS_RECORDED' && refusedWith(plantPromoted, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'CODING_STATUS_CHANGED'),
    `CRG reads C1 (A6-SUBMISSION-1) as ${c1Coding.ok ? c1Coding.value.verificationStatus : '?'} and the attempt pins LEGACY_UNVERIFIED; the V2 freeze W reads ${wCoding.ok ? wCoding.value.verificationStatus : '?'} and pins VERIFIED_AS_RECORDED; CB's attempt with its pinned status planted as VERIFIED_AS_RECORDED (rolled back) is refused at BEGIN (${refusalOf(plantPromoted)}) — an unverified status is never promoted`,
  )
  const badFixtures = await Promise.all([{ fixtureId: 'SYN-UNKNOWN-1' }, { fixtureId: 1 }, { fixtureId: null }, { fixtureId: 'syn-observed-1' }, { priorEventId: 'not-a-uuid' }].map((over) => invokeHttp(cbPrepared.attemptId, { ...invokeBody(cbPrepared), ...over })))
  const portContext = { attemptId: cbPrepared.attemptId, submissionId: CB.submissionId, preparedBytesSha256: cbPrepared.preparedBytesSha256, preparedBytesLength: cbPrepared.preparedBytesLength, fixtureId: OBSERVED } as const
  const portWrongBytes = await syntheticPort.invokeSynthetic(new Uint8Array(sameLength), portContext)
  const portShortBytes = await syntheticPort.invokeSynthetic(new Uint8Array(4), portContext)
  check(
    'T048',
    'Malformed fixture input gives safe refusal',
    badFixtures.every((r) => refusedAs(r, 400, 'VALIDATION_ERROR')) && portWrongBytes.kind === 'LOCAL_REFUSAL' && portShortBytes.kind === 'LOCAL_REFUSAL' && (await eventRows(cbPrepared.attemptId)).length === 1,
    `an unknown, numeric, null or wrong-case fixture id and a malformed predecessor answer ${badFixtures.map((r) => r.status).join('/')} VALIDATION_ERROR with a fixed message and write nothing; the port itself refuses bytes that are not exactly the pinned ones (${portWrongBytes.kind}, ${portShortBytes.kind}) and sends nothing`,
  )
  check(
    'T049',
    'No re-pricing/recomposing A6 bytes',
    !importSources.some((s) => /claim-pricing|claim-payload|claim-assembly|claim-draft|claim-review|claim-evidence\/claim-evidence\.(service|builder)/.test(s)) && !/canonicalPayloadBytes\s*=|Buffer\.from\(JSON|JSON\.stringify\(\w*payload/i.test(moduleProduction.code) &&
      /new Uint8Array\(bytes\)/.test(serviceCode) && a6Changed.length === 0,
    `the module imports no pricing, payload, assembly, draft, review or evidence builder; it passes the exact bytes A6.7 returned (new Uint8Array(bytes)) and never re-encodes, re-prices or recomposes them; every pre-run A6 row is unchanged (T030)`,
  )
  check(
    'T050',
    'No source schema invented',
    !/\.xsd|<\?xml|xmlns|schemaLocation|JSON ?Schema|\$schema|DHPO|eClaimLink/i.test(moduleProduction.code) && !changedPaths.some((p) => /\.(xsd|xml|json)$/.test(p) && !/package\.json$/.test(p)) && !/xml|soap/i.test(importSources.join(' ')),
    `the module holds no XML, XSD, JSON schema, DHPO or eClaimLink format and imports no XML or SOAP library; no schema file was added (${changedPaths.filter((p) => /\.(xsd|xml)$/.test(p)).length})`,
  )

  // ---------------------------------------------------------------- 06: database identity and SQL guards (T051–T060)
  section('06 Database identity and SQL guards, always rolled back, as the writer role after the positive control of T043: one attempt per intent, the composite keys, cross-freeze references, one CREATE_ATTEMPT, gapless sequences, exact predecessors, legal edges, append-only tables, no attempt without its event')
  const constraintDef = async (name: string) => (await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = $1`, name))[0]?.d ?? ''
  const indexDef = async (name: string) => (await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname = $1`, name))[0]?.d ?? ''
  // A row judged by the foreign keys alone: the user triggers of the table are disabled inside the rolled-back
  // transaction (the keys' own triggers stay on), so the refusal is the key's, not a guard's.
  const keyOnly = (table: string, row: Row) =>
    directSql(async (tx) => {
      await tx.$executeRawUnsafe(`ALTER TABLE ${table} DISABLE TRIGGER USER`)
      await insertSql(tx, table, row)
    })
  const c1Second = await directPrepare({}, {}, [], true, C1, c1Frozen)
  const duplicatedIntents = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM (SELECT outbox_intent_id FROM ${ATTEMPTS} GROUP BY 1 HAVING count(*) > 1) d`)
  const intentKey = await indexDef(`${ATTEMPTS}_outbox_intent_id_key`)
  check(
    'T051',
    'One attempt per outbox intent unique',
    /23505|duplicate key/.test(c1Second) && /outbox_intent_id_key/.test(c1Second) && /CREATE UNIQUE INDEX .* \(outbox_intent_id\)/.test(intentKey) && duplicatedIntents[0].n === 0,
    `a second direct attempt for C1's intent, with every other fact exact, is refused by the unique key (${c1Second.slice(0, 90)}); ${intentKey ? 'UNIQUE (outbox_intent_id)' : 'NO UNIQUE INDEX'}; no intent has two attempts`,
  )
  const c1Attempt = (await attemptsOf(C1.intentId))[0]
  const eventRowOn = (attempt: any, over: Row): Row => ({
    id: randomUUID(), attempt_id: attempt.id, organization_id: attempt.organization_id, facility_id: attempt.facility_id, sequence: 4, event_code: 'BEGIN_INVOCATION', reason_code: null, prior_event_id: C1O.lastEventId,
    synthetic_fixture_id: null, observed_sha256: null, actor_user_id: TA.id, actor_membership_id: TA.membershipId, contract_version: TRANSPORT_CONTRACT, ...over,
  })
  const eventScopeKey = await constraintDef(`${TEVENTS}_attempt_scope_fkey`)
  const intentScopeKey = await constraintDef(`${ATTEMPTS}_intent_scope_fkey`)
  const eventOtherOrg = await keyOnly(TEVENTS, eventRowOn(c1Attempt, { event_code: 'REFER_TO_A9_8', reason_code: 'OUTCOME_NOT_RECORDED', organization_id: otherOrg }))
  const attemptOtherOrg = await keyOnly(ATTEMPTS, attemptRowOf(CSQL, csqlFrozen, { organization_id: otherOrg }))
  check(
    'T052',
    'Composite FK refuses wrong organization',
    /FOREIGN KEY \(attempt_id, organization_id, facility_id\) REFERENCES claims_exchange_transport_attempts\(id, organization_id, facility_id\)/.test(eventScopeKey) && /ON DELETE RESTRICT/.test(eventScopeKey) &&
      /FOREIGN KEY \(outbox_intent_id, organization_id\) REFERENCES claims_exchange_outbox_intents\(id, organization_id\)/.test(intentScopeKey) && /23503.*attempt_scope_fkey/.test(eventOtherOrg) &&
      /23503.*intent_scope_fkey/.test(attemptOtherOrg) && directOtherOrg !== '',
    `with the guards off (rolled back), an event naming C1's attempt under the other organization is refused by the composite key (${eventOtherOrg.slice(0, 70)}), and an attempt naming CSQL's intent under the other organization by the intent scope key (${attemptOtherOrg.slice(0, 70)}); with the guards on it is refused too (T017)`,
  )
  const eventOtherFacility = await keyOnly(TEVENTS, eventRowOn(c1Attempt, { event_code: 'REFER_TO_A9_8', reason_code: 'OUTCOME_NOT_RECORDED', facility_id: FSU.id }))
  const guardedOtherFacility = await directEvent(C1P.attemptId, { sequence: 4, event_code: 'BEGIN_INVOCATION', prior_event_id: C1O.lastEventId, facility_id: FSU.id })
  check(
    'T053',
    'Composite FK refuses wrong facility',
    /23503.*attempt_scope_fkey/.test(eventOtherFacility) && guardedOtherFacility !== '' && directOtherFacility !== '',
    `an event naming C1's attempt at FSU is refused by the composite key (${eventOtherFacility.slice(0, 70)}) and, with the guards on, by the guards (${guardedOtherFacility.slice(0, 60)}); an attempt at another facility is refused (T017)`,
  )
  const ckFrozen = await frozenOf(CK)
  const crossRelease = await directPrepare({ release_event_id: CK.intent.releaseEventId })
  const crossBytes = await directPrepare({ payload_sha256: sha256Of(ckFrozen.canonicalPayloadBytes), prepared_bytes_sha256: sha256Of(ckFrozen.canonicalPayloadBytes), prepared_bytes_length: ckFrozen.canonicalPayloadBytes.byteLength })
  const crossSeal = await directPrepare({ manifest_sha256: CK.intent.manifestSha256, package_seal_sha256: CK.intent.packageSealSha256 })
  const crossLineage = await directPrepare({ correction_lineage_digest: CK.intent.correctionLineageDigest === CSQL.intent.correctionLineageDigest ? 'f'.repeat(64) : CK.intent.correctionLineageDigest })
  const crossRefusals = [crossRelease, crossBytes, crossSeal, crossLineage, directWrongClaim, directWrongSubmission]
  check(
    'T054',
    'Cross-freeze reference refused by SQL',
    crossRefusals.every((m) => /claims_exchange_transport_identity/.test(m)),
    `a direct attempt for CSQL naming CK's release event, CK's payload digest and length, CK's manifest and seal, another lineage digest, CK's Claim or CK's submission: ${crossRefusals.map((m) => m.match(/claims_exchange_transport_[a-z_]+/)?.[0] ?? (m.slice(0, 30) || 'ACCEPTED')).join(', ')}`,
  )
  const directAttemptWith = (events: (attempt: Row, first: string) => Row[]) =>
    directSql(async (tx) => {
      const attempt = attemptRowOf(CSQL, csqlFrozen)
      await asWriter(tx)
      await insertSql(tx, ATTEMPTS, attempt)
      const first = randomUUID()
      for (const row of events(attempt, first)) await insertSql(tx, TEVENTS, row)
      await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE')
    })
  const createAtTwo = await directAttemptWith((a) => [createRowOf(a, { sequence: 2 })])
  const twoCreates = await directAttemptWith((a, first) => [createRowOf(a, { id: first }), createRowOf(a, { sequence: 2, prior_event_id: first })])
  const createOnCommitted = await directEvent(C1P.attemptId, { sequence: 4, event_code: 'CREATE_ATTEMPT', prior_event_id: C1O.lastEventId })
  const oneCreateKey = await indexDef(`${TEVENTS}_one_create_key`)
  check(
    'T055',
    'One CREATE_ATTEMPT event required',
    /claims_exchange_transport_sequence/.test(createAtTwo) && /claims_exchange_transport_transition|one_create_key/.test(twoCreates) && /claims_exchange_transport_transition/.test(createOnCommitted) && /CREATE UNIQUE INDEX/.test(oneCreateKey),
    `a direct attempt whose CREATE_ATTEMPT is at sequence 2 (${createAtTwo.match(/claims_exchange_transport_[a-z]+/)?.[0] ?? createAtTwo.slice(0, 40)}), one with a second CREATE_ATTEMPT (${twoCreates.match(/claims_exchange_transport_[a-z]+|one_create_key/)?.[0] ?? twoCreates.slice(0, 40)}) and a CREATE_ATTEMPT appended to C1's committed attempt (${createOnCommitted.match(/claims_exchange_transport_[a-z]+/)?.[0] ?? createOnCommitted.slice(0, 40)}) are each refused; a partial unique index allows one CREATE_ATTEMPT per attempt`,
  )
  const cbCreateId = cbPrepared.lastEventId as string
  const gap = await directEvent(cbPrepared.attemptId, { sequence: 3, event_code: 'BEGIN_INVOCATION', prior_event_id: cbCreateId })
  const repeat = await directEvent(cbPrepared.attemptId, { sequence: 1, event_code: 'BEGIN_INVOCATION', prior_event_id: cbCreateId })
  const cbBeginControl = await directEvent(cbPrepared.attemptId, { sequence: 2, event_code: 'BEGIN_INVOCATION', prior_event_id: cbCreateId })
  check(
    'T056',
    'Gap in event sequence refused',
    cbBeginControl === '' && /claims_exchange_transport_sequence/.test(gap) && /claims_exchange_transport_sequence/.test(repeat),
    `on CB's PREPARED attempt a direct BEGIN at sequence 2 is accepted (positive control, rolled back); at sequence 3 (${gap.match(/claims_exchange_transport_[a-z]+/)?.[0] ?? gap.slice(0, 40)}) or repeating sequence 1 (${repeat.match(/claims_exchange_transport_[a-z]+/)?.[0] ?? repeat.slice(0, 40)}) it is refused`,
  )
  const wrongPrior = await directEvent(cbPrepared.attemptId, { sequence: 2, event_code: 'BEGIN_INVOCATION', prior_event_id: randomUUID() })
  const foreignPrior = await directEvent(cbPrepared.attemptId, { sequence: 2, event_code: 'BEGIN_INVOCATION', prior_event_id: C1P.lastEventId })
  const nullPrior = await directEvent(cbPrepared.attemptId, { sequence: 2, event_code: 'BEGIN_INVOCATION', prior_event_id: null })
  check(
    'T057',
    'Wrong predecessor event refused',
    [wrongPrior, foreignPrior, nullPrior].every((m) => /claims_exchange_transport_predecessor/.test(m)),
    `a BEGIN on CB naming an unknown event, C1's CREATE_ATTEMPT or no event as its predecessor: ${[wrongPrior, foreignPrior, nullPrior].map((m) => m.match(/claims_exchange_transport_[a-z]+/)?.[0] ?? (m.slice(0, 30) || 'ACCEPTED')).join(', ')}`,
  )
  const observedRow = (attemptId: string) => ({ synthetic_fixture_id: OBSERVED, observed_sha256: 'a'.repeat(64), attempt_id: attemptId })
  const edges = {
    'OBS on PREPARED': await directEvent(cbPrepared.attemptId, { sequence: 2, event_code: 'RECORD_SYNTHETIC_OBSERVATION', prior_event_id: cbCreateId, ...observedRow(cbPrepared.attemptId) }),
    'REFER on PREPARED': await directEvent(cbPrepared.attemptId, { sequence: 2, event_code: 'REFER_TO_A9_8', reason_code: 'SYNTHETIC_TIMEOUT', prior_event_id: cbCreateId }),
    'BEGIN after OBS': await directEvent(C1P.attemptId, { sequence: 4, event_code: 'BEGIN_INVOCATION', prior_event_id: C1O.lastEventId }),
    'ABANDON after OBS': await directEvent(C1P.attemptId, { sequence: 4, event_code: 'ABANDON_BEFORE_START', reason_code: 'REQUEST_WITHDRAWN', prior_event_id: C1O.lastEventId }),
    'OBS after OBS': await directEvent(C1P.attemptId, { sequence: 4, event_code: 'RECORD_SYNTHETIC_OBSERVATION', prior_event_id: C1O.lastEventId, ...observedRow(C1P.attemptId) }),
    'REFER after REFER': await directEvent(CTO_P.attemptId, { sequence: 4, event_code: 'REFER_TO_A9_8', reason_code: 'OUTCOME_NOT_RECORDED', prior_event_id: CTO_R.body?.lastEventId }),
  }
  const c1Reinvoke = await invokeHttp(C1P.attemptId, invokeBody(C1O))
  check(
    'T058',
    'Invalid event/state edge refused',
    Object.values(edges).every((m) => /claims_exchange_transport_transition/.test(m)) && refusedAs(c1Reinvoke, 409, 'CLAIMS_TRANSPORT_TRANSITION_REFUSED'),
    `${Object.entries(edges).map(([edge, m]) => `${edge}: ${m.match(/claims_exchange_transport_[a-z]+/)?.[0] ?? (m.slice(0, 30) || 'ACCEPTED')}`).join('; ')}; a new invocation of the observed C1 naming its latest event answers ${c1Reinvoke.status} ${errorCode(c1Reinvoke.body)}`,
  )
  const mutations = {
    'UPDATE attempt': await directSql((tx) => tx.$executeRawUnsafe(`UPDATE ${ATTEMPTS} SET crg_coding_status = crg_coding_status WHERE id = $1::uuid`, C1P.attemptId)),
    'DELETE attempt': await directSql((tx) => tx.$executeRawUnsafe(`DELETE FROM ${ATTEMPTS} WHERE id = $1::uuid`, C1P.attemptId)),
    'UPDATE event': await directSql((tx) => tx.$executeRawUnsafe(`UPDATE ${TEVENTS} SET reason_code = reason_code WHERE attempt_id = $1::uuid`, C1P.attemptId)),
    'DELETE event': await directSql((tx) => tx.$executeRawUnsafe(`DELETE FROM ${TEVENTS} WHERE attempt_id = $1::uuid`, C1P.attemptId)),
    'TRUNCATE events': await directSql((tx) => tx.$executeRawUnsafe(`TRUNCATE ${TEVENTS}`)),
    'TRUNCATE attempts': await directSql((tx) => tx.$executeRawUnsafe(`TRUNCATE ${ATTEMPTS} CASCADE`)),
    'writer UPDATE': await directSql(async (tx) => {
      await asWriter(tx)
      await tx.$executeRawUnsafe(`UPDATE ${TEVENTS} SET reason_code = reason_code WHERE attempt_id = $1::uuid`, C1P.attemptId)
    }),
    'writer DELETE': await directSql(async (tx) => {
      await asWriter(tx)
      await tx.$executeRawUnsafe(`DELETE FROM ${ATTEMPTS} WHERE id = $1::uuid`, C1P.attemptId)
    }),
    'writer TRUNCATE': await directSql(async (tx) => {
      await asWriter(tx)
      await tx.$executeRawUnsafe(`TRUNCATE ${TEVENTS}`)
    }),
  }
  const mutationsAllowed = Object.entries(mutations).filter(([, m]) => m === '').map(([k]) => k)
  check(
    'T059',
    'UPDATE/DELETE/TRUNCATE refused',
    mutationsAllowed.length === 0 && Object.entries(mutations).every(([k, m]) => (k.startsWith('writer') ? /42501|permission denied|append-only/.test(m) : /append-only/.test(m))) && (await eventRows(C1P.attemptId)).length === 3,
    `${Object.entries(mutations).map(([k, m]) => `${k}: ${/append-only/.test(m) ? 'append-only' : /42501|permission denied/.test(m) ? 'no privilege' : m.slice(0, 30) || 'ACCEPTED'}`).join('; ')}; C1 still holds its three events`,
  )
  const noEvent = await directAttemptWith(() => [])
  const attemptsWithoutCreate = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM ${ATTEMPTS} a WHERE NOT EXISTS (SELECT 1 FROM ${TEVENTS} e WHERE e.attempt_id = a.id AND e.sequence = 1 AND e.event_code = 'CREATE_ATTEMPT')`,
  )
  const creationTrigger = await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger WHERE tgrelid = '${ATTEMPTS}'::regclass AND NOT tgisinternal AND tgconstraint <> 0`)
  check(
    'T060',
    'Missing event on commit refused',
    /claims_exchange_transport_creation/.test(noEvent) && attemptsWithoutCreate[0].n === 0 && creationTrigger.some((t) => /CONSTRAINT TRIGGER .* AFTER INSERT .* DEFERRABLE INITIALLY DEFERRED/.test(t.d)),
    `a direct attempt with no event, checked as at commit, is refused (${noEvent.match(/claims_exchange_transport_[a-z]+/)?.[0] ?? (noEvent.slice(0, 40) || 'ACCEPTED')}) by a deferred constraint trigger; every stored attempt has its CREATE_ATTEMPT at sequence 1 (${attemptsWithoutCreate[0].n} without)`,
  )

  // ---------------------------------------------------------------- 07: the pure state machine (T061–T070)
  section('07 Pure state machine: the one reducer over ordered immutable events, the legal edges only, terminal states closed, unknown codes failing closed, 1000 identical replays, no stored state')
  type Spec = [string, Partial<ReducibleTransportEvent>?]
  const historyOf = (...specs: Spec[]): ReducibleTransportEvent[] => {
    const events: ReducibleTransportEvent[] = []
    for (const [i, [eventCode, extra]] of specs.entries())
      events.push({ id: `${runToken}-e${i + 1}`, sequence: i + 1, eventCode, reasonCode: null, priorEventId: i === 0 ? null : events[i - 1].id, syntheticFixtureId: null, observedSha256: null, contractVersion: TRANSPORT_CONTRACT, ...extra })
    return events
  }
  const CREATE: Spec = ['CREATE_ATTEMPT']
  const BEGIN: Spec = ['BEGIN_INVOCATION']
  const OBS: Spec = ['RECORD_SYNTHETIC_OBSERVATION', { syntheticFixtureId: OBSERVED, observedSha256: 'b'.repeat(64) }]
  const REFER: Spec = ['REFER_TO_A9_8', { reasonCode: 'SYNTHETIC_TIMEOUT' }]
  const ABANDON: Spec = ['ABANDON_BEFORE_START', { reasonCode: 'REQUEST_WITHDRAWN' }]
  const reduced = (...specs: Spec[]) => {
    const r = reduceTransportAttempt(historyOf(...specs))
    return r.ok ? r.state : r.reason
  }
  const liveHistory = async (attemptId: string): Promise<ReducibleTransportEvent[]> =>
    (await eventRows(attemptId)).map((e) => ({ id: e.id, sequence: e.sequence, eventCode: e.event_code, reasonCode: e.reason_code, priorEventId: e.prior_event_id, syntheticFixtureId: e.synthetic_fixture_id, observedSha256: e.observed_sha256, contractVersion: e.contract_version }))
  const c1History = await liveHistory(C1P.attemptId)
  const liveState = (events: ReducibleTransportEvent[]) => {
    const r = reduceTransportAttempt(events)
    return r.ok ? r.state : r.reason
  }
  const emptyAttemptRead = await rolledBack(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE ${ATTEMPTS} DISABLE TRIGGER USER`)
    const row = attemptRowOf(CSQL, csqlFrozen)
    await insertSql(tx, ATTEMPTS, row)
    return getTransportAttemptOf(row.id, tx)
  })
  check(
    'T061',
    'No-event history is not PREPARED',
    reduced() === 'EMPTY' && emptyAttemptRead.value?.ok === false && emptyAttemptRead.value.code === 'CLAIMS_TRANSPORT_INTEGRITY' && attemptsWithoutCreate[0].n === 0,
    `the reducer answers an empty history ${reduced()}; an attempt row planted without events (guards off, rolled back) is read as ${emptyAttemptRead.value?.ok === false ? emptyAttemptRead.value.code : 'NOT REFUSED'}, never PREPARED; no stored attempt lacks its CREATE_ATTEMPT`,
  )
  const crcRead = await readHttp(crcPrepared.attemptId)
  check('T062', 'CREATE yields PREPARED', reduced(CREATE) === 'PREPARED' && liveState(c1History.slice(0, 1)) === 'PREPARED' && crcRead.body?.state === 'PREPARED' && crcRead.body.events.length === 1,
    `CREATE_ATTEMPT alone reduces to ${reduced(CREATE)}; C1's first stored event alone reduces to ${liveState(c1History.slice(0, 1))}; CRC (refused at BEGIN in T027) reads ${crcRead.body?.state} with one event`)
  check('T063', 'BEGIN yields INVOCATION_UNKNOWN', reduced(CREATE, BEGIN) === 'INVOCATION_UNKNOWN' && liveState(c1History.slice(0, 2)) === 'INVOCATION_UNKNOWN' && CAB_R.body?.state === 'INVOCATION_UNKNOWN',
    `CREATE, BEGIN reduces to ${reduced(CREATE, BEGIN)}; C1's first two stored events reduce to ${liveState(c1History.slice(0, 2))}; CAB, stopped after BEGIN, reads ${CAB_R.body?.state}`)
  const terminal = (s: string) => (['SYNTHETIC_OBSERVED', 'ABANDONED_PRE_START', 'REFERRED_UNRESOLVED'] as string[]).includes(s)
  check(
    'T064',
    'Synthetic observation yields terminal state',
    reduced(CREATE, BEGIN, OBS) === 'SYNTHETIC_OBSERVED' && liveState(c1History) === 'SYNTHETIC_OBSERVED' && terminal(liveState(c1History)) && ['CREATE_ATTEMPT', 'BEGIN_INVOCATION', 'RECORD_SYNTHETIC_OBSERVATION', 'REFER_TO_A9_8', 'ABANDON_BEFORE_START'].every((code) => reduced(CREATE, BEGIN, OBS, [code, code === 'REFER_TO_A9_8' ? { reasonCode: 'SYNTHETIC_TIMEOUT' } : code === 'ABANDON_BEFORE_START' ? { reasonCode: 'REQUEST_WITHDRAWN' } : code === 'RECORD_SYNTHETIC_OBSERVATION' ? OBS[1] : {}]) === 'ILLEGAL_TRANSITION'),
    `CREATE, BEGIN, observation reduces to ${reduced(CREATE, BEGIN, OBS)}; C1's three stored events reduce to ${liveState(c1History)}, a terminal state that admits no further event`,
  )
  const abandonInSameTx = await directSql(async (tx) => {
    await asWriter(tx)
    const begin = randomUUID()
    await insertSql(tx, TEVENTS, eventRowOn({ id: cbPrepared.attemptId, organization_id: org, facility_id: FS.id }, { id: begin, sequence: 2, prior_event_id: cbCreateId }))
    await insertSql(tx, TEVENTS, eventRowOn({ id: cbPrepared.attemptId, organization_id: org, facility_id: FS.id }, { sequence: 3, event_code: 'ABANDON_BEFORE_START', reason_code: 'REQUEST_WITHDRAWN', prior_event_id: begin }))
  })
  const abandonPrepared = await directEvent(cbPrepared.attemptId, { sequence: 2, event_code: 'ABANDON_BEFORE_START', reason_code: 'OWNER_STATE_CHANGED', prior_event_id: cbCreateId })
  const abandonNoReason = await directEvent(cbPrepared.attemptId, { sequence: 2, event_code: 'ABANDON_BEFORE_START', prior_event_id: cbCreateId })
  const abandonFreeReason = await directEvent(cbPrepared.attemptId, { sequence: 2, event_code: 'ABANDON_BEFORE_START', reason_code: 'because it was late', prior_event_id: cbCreateId })
  const abandonAfterBegin = await directEvent(CAB_P.attemptId, { sequence: 3, event_code: 'ABANDON_BEFORE_START', reason_code: 'REQUEST_WITHDRAWN', prior_event_id: CAB_R.body?.lastEventId })
  check(
    'T065',
    'ABANDON allowed only before BEGIN',
    reduced(CREATE, ABANDON) === 'ABANDONED_PRE_START' && reduced(CREATE, BEGIN, ABANDON) === 'ILLEGAL_TRANSITION' && abandonPrepared === '' && /claims_exchange_transport_transition/.test(abandonAfterBegin) &&
      /claims_exchange_transport_transition/.test(abandonInSameTx) && abandonNoReason !== '' && abandonFreeReason !== '' && !routesDeclared.some((r) => /abandon/i.test(r)),
    `CREATE, ABANDON reduces to ${reduced(CREATE, ABANDON)}; after BEGIN it is ${reduced(CREATE, BEGIN, ABANDON)}; directly, ABANDON on CB's PREPARED attempt with a listed reason is accepted (rolled back), without a reason or with a free-text reason refused, and on CAB's INVOCATION_UNKNOWN attempt (${abandonAfterBegin.match(/claims_exchange_transport_[a-z]+/)?.[0] ?? 'ACCEPTED'}) or after a BEGIN in the same transaction refused; no route appends it`,
  )
  const referPrepared = edges['REFER on PREPARED']
  const referSameTx = await directSql(async (tx) => {
    await asWriter(tx)
    const begin = randomUUID()
    await insertSql(tx, TEVENTS, eventRowOn({ id: cbPrepared.attemptId, organization_id: org, facility_id: FS.id }, { id: begin, sequence: 2, prior_event_id: cbCreateId }))
    await insertSql(tx, TEVENTS, eventRowOn({ id: cbPrepared.attemptId, organization_id: org, facility_id: FS.id }, { sequence: 3, event_code: 'REFER_TO_A9_8', reason_code: 'SYNTHETIC_TIMEOUT', prior_event_id: begin }))
  })
  const referAfterBegin = await directEvent(CAB_P.attemptId, { sequence: 3, event_code: 'REFER_TO_A9_8', reason_code: 'OUTCOME_NOT_RECORDED', prior_event_id: CAB_R.body?.lastEventId })
  const referNoReason = await directEvent(CAB_P.attemptId, { sequence: 3, event_code: 'REFER_TO_A9_8', prior_event_id: CAB_R.body?.lastEventId })
  check(
    'T066',
    'REFER_TO_A9_8 only after BEGIN',
    reduced(CREATE, REFER) === 'ILLEGAL_TRANSITION' && reduced(CREATE, BEGIN, REFER) === 'REFERRED_UNRESOLVED' && referAfterBegin === '' && /claims_exchange_transport_transition/.test(referPrepared) &&
      /claims_exchange_transport_begin/.test(referSameTx) && referNoReason !== '',
    `CREATE, REFER is ${reduced(CREATE, REFER)}; CREATE, BEGIN, REFER reduces to ${reduced(CREATE, BEGIN, REFER)}; directly, REFER on CAB's committed BEGIN with a listed reason is accepted (rolled back), without a reason refused, on CB's PREPARED attempt refused (${referPrepared.match(/claims_exchange_transport_[a-z]+/)?.[0] ?? 'ACCEPTED'}) and in the BEGIN's own transaction refused (${referSameTx.match(/claims_exchange_transport_[a-z]+/)?.[0] ?? 'ACCEPTED'})`,
  )
  const before67 = await counts()
  const ctoReinvoke = await invokeHttp(CTO_P.attemptId, invokeBody(CTO_R.body))
  const cwcReinvoke = await invokeHttp(CWC_P.attemptId, invokeBody(CWC_R.body, OBSERVED))
  const reopened = ['CREATE_ATTEMPT', 'BEGIN_INVOCATION', 'RECORD_SYNTHETIC_OBSERVATION', 'REFER_TO_A9_8', 'ABANDON_BEFORE_START'].flatMap((code) => {
    const extra: Partial<ReducibleTransportEvent> = code === 'REFER_TO_A9_8' ? { reasonCode: 'OUTCOME_NOT_RECORDED' } : code === 'ABANDON_BEFORE_START' ? { reasonCode: 'REQUEST_WITHDRAWN' } : code === 'RECORD_SYNTHETIC_OBSERVATION' ? (OBS[1] as object) : {}
    return [reduced(CREATE, BEGIN, OBS, [code, extra]), reduced(CREATE, BEGIN, REFER, [code, extra]), reduced(CREATE, ABANDON, [code, extra])]
  })
  check(
    'T067',
    'Terminal history cannot reopen',
    reopened.every((r) => r === 'ILLEGAL_TRANSITION') && refusedAs(ctoReinvoke, 409, 'CLAIMS_TRANSPORT_TRANSITION_REFUSED') && refusedAs(cwcReinvoke, 409, 'CLAIMS_TRANSPORT_TRANSITION_REFUSED') &&
      refusedAs(c1Reinvoke, 409, 'CLAIMS_TRANSPORT_TRANSITION_REFUSED') && same(await counts(), before67),
    `every one of the five events after each of the three terminal states reduces to ILLEGAL_TRANSITION (${reopened.length} histories); new invocations of the referred CTO and CWC and the observed C1 naming their latest events answer ${ctoReinvoke.status}/${cwcReinvoke.status}/${c1Reinvoke.status} ${errorCode(ctoReinvoke.body)}; nothing written`,
  )
  const unknownCode = await directEvent(cbPrepared.attemptId, { sequence: 2, event_code: 'SEND_LIVE', prior_event_id: cbCreateId })
  const unknownContract = await directEvent(cbPrepared.attemptId, { sequence: 2, event_code: 'BEGIN_INVOCATION', prior_event_id: cbCreateId, contract_version: 'A9-TRANSPORT-ATTEMPT-2' })
  check(
    'T068',
    'Unknown event code fails closed',
    reduced(CREATE, ['SEND_LIVE']) === 'UNKNOWN_EVENT' && reduced(['create_attempt']) === 'UNKNOWN_EVENT' && reduced([' CREATE_ATTEMPT']) === 'UNKNOWN_EVENT' &&
      reduceTransportAttempt(historyOf(CREATE).map((e) => ({ ...e, contractVersion: 'A9-TRANSPORT-ATTEMPT-0' }))).ok === false && unknownCode !== '' && unknownContract !== '' && same([...transportEventCodes], PACKAGE.events) &&
      same([...attemptStates], PACKAGE.states) && same([...abandonReasons], PACKAGE.abandonReasons) && same([...referReasons], PACKAGE.referReasons) && same([...syntheticFixtureIds], PACKAGE.fixtures),
    `the reducer refuses an unknown code, a lower-case or padded code and another contract (UNKNOWN_EVENT); the database refuses a SEND_LIVE event (${unknownCode.match(/claims_exchange_transport_[a-z_]+|check constraint "[^"]+"/)?.[0] ?? unknownCode.slice(0, 40)}) and another contract version; the event codes, states, abandon and refer reasons and fixture ids are exactly the package's`,
  )
  const replays = [c1History, await liveHistory(CTO_P.attemptId), await liveHistory(CWC_P.attemptId), await liveHistory(CAB_P.attemptId)].map((events) => {
    const outs = new Set<string>()
    for (let i = 0; i < 1000; i += 1) outs.add(JSON.stringify(reduceTransportAttempt(events)))
    return outs
  })
  const shuffled = reduceTransportAttempt([c1History[1], c1History[0], c1History[2]])
  check(
    'T069',
    'Reducer 1000 replays identical',
    replays.every((outs) => outs.size === 1) && JSON.parse([...replays[0]][0]).state === 'SYNTHETIC_OBSERVED' && JSON.parse([...replays[1]][0]).state === 'REFERRED_UNRESOLVED' && JSON.parse([...replays[3]][0]).state === 'INVOCATION_UNKNOWN' &&
      shuffled.ok === false && shuffled.reason === 'GAP' && !/Date|Math\.random|process\.env|prisma|await /.test(committedCode(`${MODULE_DIR}/transport.reducer.ts`)),
    `C1's, CTO's, CWC's and CAB's stored histories each reduced 1000 times give ${replays.map((o) => o.size).join('/')} distinct answer(s); events out of order are refused (${shuffled.ok ? 'ACCEPTED' : shuffled.reason}), never sorted; the reducer reads no clock, randomness, environment or database`,
  )
  const columns = await prisma.$queryRawUnsafe<{ t: string; c: string }[]>(`SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1::text[])`, [ATTEMPTS, TEVENTS])
  const mutableColumns = columns.filter((r) => /state|status|disposition|updated|modified|current|latest/i.test(r.c) && r.c !== 'crg_coding_status')
  const schemaModels = committedText('backend/prisma/schema.prisma').match(/model ClaimsExchangeTransport(Attempt|Event) \{[\s\S]*?\n\}/g) ?? []
  const writerPrivileges = await prisma.$queryRawUnsafe<{ t: string; p: string }[]>(
    `SELECT table_name AS t, privilege_type AS p FROM information_schema.role_table_grants WHERE grantee = $1 AND table_name = ANY($2::text[]) AND privilege_type IN ('UPDATE', 'DELETE', 'TRUNCATE')`,
    TRANSPORT_WRITER_ROLE,
    [ATTEMPTS, TEVENTS],
  )
  check(
    'T070',
    'No mutable status/state column',
    columns.length === 38 && mutableColumns.length === 0 && schemaModels.length === 2 && schemaModels.every((m) => !/@updatedAt|\bstate\b|\bstatus\b/.test(m)) && writerPrivileges.length === 0 &&
      !/UPDATE\s+"?claims_exchange_transport_/i.test(repositoryCode) && /state: reduced\.state/.test(serviceCode),
    `the two tables' ${columns.length} columns hold no state, status, disposition or updated column (crg_coding_status is the pinned CRG fact)${mutableColumns.length ? ` — FOUND ${mutableColumns.map((r) => `${r.t}.${r.c}`).join(', ')}` : ''}; the two Prisma models have no @updatedAt or state field; the writer holds no UPDATE, DELETE or TRUNCATE; the state is always the reducer's`,
  )

  // ---------------------------------------------------------------- 08: the invocation boundary (T071–T080)
  section('08 Invocation boundary: BEGIN committed before the port is called, stale predecessors refused, one BEGIN under concurrency, correlation and digest judged, a timeout and every stop after BEGIN left unresolved for A9.8, no network, no automatic second invocation')
  const crtPrepared = must('CRT prepare', await prepareHttp(CRT.intentId))
  const PROBE_ORDER = [
    'claimsTransport.claim_locked',
    'claimsTransport.facility_locked',
    'claimsTransport.inserted_begin',
    'claimsTransport.audited',
    'claimsTransport.committed_begin',
    'claimsTransport.before_invoke',
    'claimsTransport.before_outcome',
    'claimsTransport.claim_locked',
    'claimsTransport.facility_locked',
    'claimsTransport.inserted_outcome',
    'claimsTransport.audited',
    'claimsTransport.committed_outcome',
  ]
  const order71 = recordProbes([...new Set(PROBE_ORDER)])
  let beginsVisibleAtInvoke = -1
  const atInvoke = async () => {
    order71.push('claimsTransport.before_invoke')
    beginsVisibleAtInvoke = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${TEVENTS} WHERE attempt_id = $1::uuid AND event_code = 'BEGIN_INVOCATION'`, crtPrepared.attemptId))[0].n
    setConcurrencyProbe('claimsTransport.before_invoke', atInvoke)
  }
  setConcurrencyProbe('claimsTransport.before_invoke', atInvoke)
  const r71 = await inProcess.invoke(crtPrepared)
  clearConcurrencyProbes()
  const beginGuard = migrationSql.includes("BEGIN_INVOCATION is committed before any outcome of the invocation is recorded")
  check(
    'T071',
    'No adapter invocation before BEGIN commits',
    r71.ok && r71.value.attempt.state === 'SYNTHETIC_OBSERVED' && same(order71, PROBE_ORDER) && beginsVisibleAtInvoke === 1 && beginGuard && /claims_exchange_transport_begin/.test(referSameTx),
    `CRT's invocation passed, in order: ${order71.map((p) => p.replace('claimsTransport.', '')).join(' → ')}; when the port was called, another connection already saw ${beginsVisibleAtInvoke} committed BEGIN_INVOCATION; an outcome in BEGIN's own transaction is refused by the SQL guard (T066)`,
  )
  const before72 = await counts()
  const stalePrior = await invokeHttp(cbPrepared.attemptId, { priorEventId: randomUUID(), fixtureId: OBSERVED })
  const c1StalePrior = await invokeHttp(C1P.attemptId, invokeBody(C1P))
  check(
    'T072',
    'Stale BEGIN predecessor refused',
    refusedAs(stalePrior, 409, 'CLAIMS_TRANSPORT_PREDECESSOR_MISMATCH') && refusedAs(c1StalePrior, 409, 'CLAIMS_TRANSPORT_PREDECESSOR_MISMATCH') && same(await counts(), before72) && (await eventRows(cbPrepared.attemptId)).length === 1 &&
      /claims_exchange_transport_predecessor/.test(wrongPrior),
    `an invocation of CB naming an event that is not its latest (${stalePrior.status} ${errorCode(stalePrior.body)}) and of C1 naming its CREATE_ATTEMPT after it was observed (${c1StalePrior.status} ${errorCode(c1StalePrior.body)}) write nothing and invoke nothing; the SQL guard refuses the same directly (T057)`,
  )
  const hold73 = holdAt('claimsTransport.inserted_begin')
  const first73 = inProcess.invoke(cbPrepared, OBSERVED, TA.id)
  await Promise.race([hold73.arrived, first73])
  const second73 = inProcess.invoke(cbPrepared, OBSERVED, TB.id)
  const secondWaited73 = !(await settledWithin(second73, 1500))
  hold73.release()
  const [a73, b73] = await Promise.all([first73, second73])
  clearConcurrencyProbes()
  const cbEvents = await eventRows(cbPrepared.attemptId)
  const oneBeginKey = await indexDef(`${TEVENTS}_one_begin_key`)
  check(
    'T073',
    'Two concurrent BEGINs yield one event',
    secondWaited73 && a73.ok && !b73.ok && b73.code === 'CLAIMS_TRANSPORT_PREDECESSOR_MISMATCH' && same(cbEvents.map((e) => e.event_code), ['CREATE_ATTEMPT', 'BEGIN_INVOCATION', 'RECORD_SYNTHETIC_OBSERVATION']) &&
      cbEvents[1].actor_user_id === TA.id && /CREATE UNIQUE INDEX/.test(oneBeginKey),
    `two members invoked CB at once; the second ${secondWaited73 ? 'waited behind' : 'DID NOT WAIT FOR'} the first's Claim lock and was then refused (${b73.ok ? 'RECORDED' : b73.code}); CB holds ${cbEvents.map((e) => e.event_code).join(', ')}, one BEGIN by the first member; a partial unique index allows one BEGIN_INVOCATION per attempt`,
  )
  const cwcEvents = CWC_R.body?.events ?? []
  const wrongAnswer = await syntheticPort.invokeSynthetic(new Uint8Array(await frozenOf(CWC).then((f) => f.canonicalPayloadBytes)), {
    attemptId: CWC_P.attemptId, submissionId: CWC.submissionId, preparedBytesSha256: CWC_P.preparedBytesSha256, preparedBytesLength: CWC_P.preparedBytesLength, fixtureId: WRONG_CORRELATION,
  })
  check(
    'T074',
    'Wrong fixture response correlation refused',
    CWC_R.status === 201 && CWC_R.body.state === 'REFERRED_UNRESOLVED' && same(cwcEvents.map((e: any) => e.eventCode), ['CREATE_ATTEMPT', 'BEGIN_INVOCATION', 'REFER_TO_A9_8']) && cwcEvents[2].reasonCode === 'CORRELATION_MISMATCH' &&
      cwcEvents.every((e: any) => e.observedSha256 === null && e.syntheticFixtureId === null) && wrongAnswer.kind === 'SYNTHETIC_OBSERVED' && wrongAnswer.correlationId === FOREIGN_CORRELATION_ID && FOREIGN_CORRELATION_ID !== CWC_P.attemptId,
    `the fixture answered CWC with correlation ${wrongAnswer.kind === 'SYNTHETIC_OBSERVED' ? wrongAnswer.correlationId : '?'} instead of its attempt id: no observation was recorded; the attempt was referred to A9.8 (${CWC_R.body?.state}, ${cwcEvents[2]?.reasonCode})`,
  )
  const lastOf = (view: any) => view?.events?.[view.events.length - 1]
  const expectedDigest = (view: any) => observedDigestOf({ fixtureId: OBSERVED, attemptId: view.attemptId, preparedBytesSha256: view.preparedBytesSha256, preparedBytesLength: view.preparedBytesLength })
  const c1Observation = lastOf(C1O)
  const c1ObservationJournal = await journalOf(c1Observation.eventId)
  const crtObservation = r71.ok ? lastOf(r71.value.attempt) : null
  check(
    'T075',
    'Observed response digest matched',
    c1Observation.eventCode === 'RECORD_SYNTHETIC_OBSERVATION' && c1Observation.syntheticFixtureId === OBSERVED && c1Observation.observedSha256 === expectedDigest(C1O) && c1ObservationJournal.length === 1 &&
      c1ObservationJournal[0].after_state.observedSha256 === c1Observation.observedSha256 && crtObservation?.observedSha256 === expectedDigest(r71.ok ? r71.value.attempt : {}) && C1O.events.length === 3 &&
      /result\.digest === observedDigestOf\(context\)/.test(serviceCode),
    `C1's observation records ${OBSERVED} and the digest the fixture must answer for its attempt and pinned bytes (${c1Observation.observedSha256.slice(0, 12)}…), recomputed here; its journal row records the same; CRT's matches likewise; a different digest is never recorded as an observation`,
  )
  const ctoEvents = CTO_R.body?.events ?? []
  const abandonAfterBeginRows = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${TEVENTS} a JOIN ${TEVENTS} b ON b.attempt_id = a.attempt_id AND b.event_code = 'BEGIN_INVOCATION' WHERE a.event_code = 'ABANDON_BEFORE_START'`)
  check(
    'T076',
    'Timeout never reported as NOT_SENT',
    CTO_R.status === 201 && CTO_R.body.state === 'REFERRED_UNRESOLVED' && ctoEvents[2]?.eventCode === 'REFER_TO_A9_8' && ctoEvents[2]?.reasonCode === 'SYNTHETIC_TIMEOUT' && !/NOT_SENT/.test(moduleProduction.code) &&
      !(attemptStates as readonly string[]).includes('NOT_SENT') && abandonAfterBeginRows[0].n === 0 && !JSON.stringify(transportBodies).includes('NOT_SENT'),
    `the timeout fixture left CTO ${CTO_R.body?.state} (${ctoEvents[2]?.eventCode} ${ctoEvents[2]?.reasonCode}); no state, event, answer or module line says NOT_SENT, and no attempt was abandoned after a BEGIN`,
  )
  const crashChild = (lines: string[]) => {
    const code = [
      `const { setConcurrencyProbe } = await import(${JSON.stringify(pathToFileURL(resolve('src/shared/testing/concurrency-probe.ts')).href)})`,
      `const service = await import(${JSON.stringify(pathToFileURL(resolve('src/modules/claims-exchange-transport/transport.service.ts')).href)})`,
      ...lines,
      "console.log('NOT CRASHED')",
    ].join('\n')
    const out = spawnSync(process.execPath, ['--env-file=.env', '--input-type=module', '-e', code], { encoding: 'utf8', cwd: process.cwd(), env: childEnv(), maxBuffer: 16 * 1024 * 1024, timeout: 120_000 })
    return { status: out.status, crashed: out.status === 9 && /CRASHING/.test(out.stdout ?? '') && !/NOT CRASHED/.test(out.stdout ?? '') }
  }
  const crashAt = (probe: string) => `setConcurrencyProbe(${JSON.stringify(probe)}, async () => { console.log('CRASHING'); process.exit(9) })`
  const ccrPrepared = must('CCR prepare', await prepareHttp(CCR.intentId))
  const ccrCrash = crashChild([crashAt('claimsTransport.before_invoke'), `await service.invokeSyntheticAttempt(${JSON.stringify(ccrPrepared.attemptId)}, ${JSON.stringify(invokeBody(ccrPrepared))}, ${JSON.stringify(TA.id)})`])
  const ccrRead = await readHttp(ccrPrepared.attemptId)
  const ccrJournal = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM audit_events WHERE action_code = $1 AND entity_id = ANY($2::uuid[])`, AUDIT_ACTION, (await eventRows(ccrPrepared.attemptId)).map((e) => e.id))
  check(
    'T077',
    'Crash after BEGIN leaves UNKNOWN',
    CAB_R.status === 201 && CAB_R.body.state === 'INVOCATION_UNKNOWN' && same(CAB_R.body.events.map((e: any) => e.eventCode), ['CREATE_ATTEMPT', 'BEGIN_INVOCATION']) && ccrCrash.crashed &&
      ccrRead.body?.state === 'INVOCATION_UNKNOWN' && same(ccrRead.body.events.map((e: any) => e.eventCode), ['CREATE_ATTEMPT', 'BEGIN_INVOCATION']) && ccrJournal[0].n === 2,
    `the abort fixture stopped CAB's invocation after BEGIN: ${CAB_R.status}, ${CAB_R.body?.state}, nothing more appended; a separate process that committed CCR's BEGIN and stopped before the port (exit ${ccrCrash.status}) left CCR ${ccrRead.body?.state} with CREATE_ATTEMPT and BEGIN_INVOCATION and their ${ccrJournal[0].n} journal rows — unresolved, for A9.8`,
  )
  const ccoPrepared = must('CCO prepare', await prepareHttp(CCO.intentId))
  const ccoCrash = crashChild([crashAt('claimsTransport.inserted_outcome'), `await service.invokeSyntheticAttempt(${JSON.stringify(ccoPrepared.attemptId)}, ${JSON.stringify(invokeBody(ccoPrepared))}, ${JSON.stringify(TA.id)})`])
  const ccoRead = await readHttp(ccoPrepared.attemptId)
  const ccoJournal = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM audit_events WHERE action_code = $1 AND (after_state->>'attemptId') = $2`, AUDIT_ACTION, ccoPrepared.attemptId)
  check(
    'T078',
    'Crash after observation before commit stays UNKNOWN',
    ccoCrash.crashed && ccoRead.body?.state === 'INVOCATION_UNKNOWN' && same(ccoRead.body.events.map((e: any) => e.eventCode), ['CREATE_ATTEMPT', 'BEGIN_INVOCATION']) && ccoJournal[0].n === 2,
    `a separate process received CCO's observation, inserted it and stopped before that commit (exit ${ccoCrash.status}): CCO reads ${ccoRead.body?.state} with ${ccoRead.body?.events?.length} events and ${ccoJournal[0].n} journal rows; the observation is not inferred`,
  )
  const outsideHosts = connectionHosts.filter((h) => !isLoopback(h))
  const syntheticImports = importsOf(syntheticCode)
  check(
    'T079',
    'Synthetic call never reaches network',
    outsideHosts.length === 0 && connectionHosts.length > 0 && same(syntheticImports, ['node:crypto', './transport.types.ts']) && !/fetch|http|net\.|dns|socket|connect\(|process\.env|readFile/i.test(syntheticCode),
    `${connectionHosts.length} connections opened by this process so far, all loopback (the local database and API)${outsideHosts.length ? ` — OUTSIDE: ${outsideHosts.join(', ')}` : ''}, while the in-process port answered CB, CRT and the retry cases below; the port imports only ${syntheticImports.join(' and ')} and has no fetch, socket, DNS, file or environment access`,
  )
  const cniPrepared = must('CNI prepare', await prepareHttp(CNI.intentId))
  const fail80 = failEveryTime('claimsTransport.inserted_outcome', 'deadlock detected')
  const portCalls80 = { n: 0 }
  const countPort = async () => {
    portCalls80.n += 1
    setConcurrencyProbe('claimsTransport.before_invoke', countPort)
  }
  setConcurrencyProbe('claimsTransport.before_invoke', countPort)
  const r80 = await inProcess.invoke(cniPrepared)
  clearConcurrencyProbes()
  await pause(2000)
  const cniRead = await readHttp(cniPrepared.attemptId)
  const cniAgainBegin = await invokeHttp(cniPrepared.attemptId, invokeBody(cniRead.body))
  const cniAgainCreate = await invokeHttp(cniPrepared.attemptId, invokeBody(cniPrepared))
  check(
    'T080',
    'No automatic second invocation',
    !r80.ok && r80.code === 'CLAIMS_TRANSPORT_CONFLICT' && r80.check === 'RETRIES' && fail80.reached === 3 && portCalls80.n === 1 && cniRead.body?.state === 'INVOCATION_UNKNOWN' && cniRead.body.events.length === 2 &&
      refusedAs(cniAgainBegin, 409, 'CLAIMS_TRANSPORT_TRANSITION_REFUSED') && refusedAs(cniAgainCreate, 409, 'CLAIMS_TRANSPORT_PREDECESSOR_MISMATCH') && order71.filter((p) => p.endsWith('before_invoke')).length === 1,
    `CNI's outcome could not be recorded (a deadlock on all ${fail80.reached} bounded attempts of its own transaction: ${r80.ok ? 'RECORDED' : `${r80.code}, ${r80.check}`}); the port was called ${portCalls80.n} time(s), and 2 s later CNI still reads ${cniRead.body?.state} with ${cniRead.body?.events?.length} events; asking again answers ${cniAgainBegin.status} ${errorCode(cniAgainBegin.body)} (BEGIN named) and ${cniAgainCreate.status} ${errorCode(cniAgainCreate.body)} (CREATE named); CRT's invocation called the port once`,
  )

  // ---------------------------------------------------------------- 09: idempotency and races (T081–T090)
  section('09 Idempotency and races: the same attempt replayed, twenty simultaneous preparations, attempt ids never shared, 40001 at commit and at a statement, an unclassified error never retried, deadlock, unique collision, unknown commit outcomes reconciled by the exact event, no blind replay, no orphan after a crash')
  // The port's calls during an in-process request, counted beside whatever failure a probe injects (set after it).
  const countPortCalls = () => {
    const calls = { n: 0 }
    const handler = async () => {
      calls.n += 1
      setConcurrencyProbe('claimsTransport.before_invoke', handler)
    }
    setConcurrencyProbe('claimsTransport.before_invoke', handler)
    return calls
  }
  const before81 = await counts()
  const c1Now = await readHttp(C1P.attemptId)
  const c1Replay = await prepareHttp(C1.intentId)
  const c1ReplayOther = await prepareHttp(C1.intentId, {}, TB.who)
  const c1ReplayFn = await inProcess.prepare(C1)
  check(
    'T081',
    'Duplicate POST returns same exact attempt',
    c1Replay.status === 200 && c1ReplayOther.status === 200 && stable(c1Replay.body) === stable(c1Now.body) && stable(c1ReplayOther.body) === stable(c1Now.body) && c1ReplayFn.ok && c1ReplayFn.value.replayed &&
      stable(c1ReplayFn.value.attempt) === stable(c1Now.body) && same(await counts(), before81),
    `preparing C1's intent again (by its preparer, by another member and in-process) answered ${c1Replay.status}/${c1ReplayOther.status}/${c1ReplayFn.ok ? 'replayed' : 'REFUSED'} with attempt ${C1P.attemptId.slice(0, 8)}… exactly as it stands (${c1Now.body?.state}), identical on every field but evaluatedAt; no gate ran and nothing was written`,
  )
  const before82 = await counts()
  const digestBefore82 = await tableDigest(windowTables)
  const burst = await Promise.all(Array.from({ length: 20 }, (_, i) => prepareHttp(CK.intentId, {}, i % 2 === 0 ? TA.who : TB.who)))
  const digestAfter82 = await tableDigest(windowTables)
  const after82 = await counts()
  const ckRows = await attemptsOf(CK.intentId)
  const burstIds = new Set(burst.map((r) => r.body?.attemptId))
  const changedIn82 = windowTables.filter((t) => digestBefore82[t] !== digestAfter82[t])
  const ckView = burst.find((r) => r.status === 201)?.body
  check(
    'T082',
    '20 concurrent posts create one attempt',
    burst.filter((r) => r.status === 201).length === 1 && burst.filter((r) => r.status === 200).length === 19 && burstIds.size === 1 && ckRows.length === 1 && after82.attempts === before82.attempts + 1 &&
      after82.events === before82.events + 1 && after82.journal === before82.journal + 1 && sameSet(changedIn82, ['audit_events', ATTEMPTS, TEVENTS]),
    `20 simultaneous preparations of CK's intent by two members: ${burst.filter((r) => r.status === 201).length}×201 and ${burst.filter((r) => r.status === 200).length}×200, all naming one attempt; exactly one attempt, one CREATE_ATTEMPT and one journal row; the only tables that changed are ${changedIn82.join(', ') || 'none'}`,
  )
  const reuseId = await directPrepare({ id: C1P.attemptId })
  const crossPrior = await invokeHttp(ckView?.attemptId ?? MISSING, { priorEventId: C1P.lastEventId, fixtureId: OBSERVED })
  const sharedIds = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${TEVENTS} e JOIN ${ATTEMPTS} a ON a.id = e.attempt_id WHERE e.organization_id <> a.organization_id OR e.facility_id <> a.facility_id`)
  check(
    'T083',
    'Different intent cannot reuse attempt id',
    /23505|duplicate key/.test(reuseId) && /attempts_pkey/.test(reuseId) && refusedAs(crossPrior, 409, 'CLAIMS_TRANSPORT_PREDECESSOR_MISMATCH') && sharedIds[0].n === 0 && (await eventRows(ckView?.attemptId ?? MISSING)).length === 1,
    `a direct attempt for CSQL's intent carrying C1's attempt id is refused by the primary key (${reuseId.slice(0, 70)}); an invocation of CK's attempt naming C1's event as its predecessor answers ${crossPrior.status} ${errorCode(crossPrior.body)}; every event belongs to its own attempt's organization and facility`,
  )
  const commitConflict = () => new DriverAdapterError({ kind: 'TransactionWriteConflict' } as never)
  const before84 = await counts()
  const fail84a = failOnce('claimsTransport.audited', commitConflict())
  const r84a = await inProcess.prepare(CE1)
  clearConcurrencyProbes()
  const mid84 = await counts()
  const fail84b = failOnce('claimsTransport.audited', commitConflict())
  const port84 = countPortCalls()
  const r84b = r84a.ok ? await inProcess.invoke(r84a.value.attempt) : null
  clearConcurrencyProbes()
  const after84 = await counts()
  const fail84c = failEveryTime('claimsTransport.audited', commitConflict)
  const r84c = await inProcess.prepare(CE2)
  clearConcurrencyProbes()
  const after84c = await counts()
  check(
    'T084',
    'Adapter COMMIT 40001 bounded/reconciled',
    fail84a.reached === 1 && r84a.ok && !r84a.value.replayed && mid84.attempts === before84.attempts + 1 && mid84.events === before84.events + 1 && mid84.journal === before84.journal + 1 &&
      fail84b.reached === 1 && r84b?.ok === true && r84b.value.attempt.state === 'SYNTHETIC_OBSERVED' && port84.n === 1 && after84.events === mid84.events + 2 && after84.journal === mid84.journal + 2 &&
      fail84c.reached === 3 && !r84c.ok && r84c.code === 'CLAIMS_TRANSPORT_CONFLICT' && r84c.check === 'RETRIES' && same(after84c, after84) && /TransactionWriteConflict/.test(serviceCode),
    `the adapter's form of a 40001 at COMMIT (DriverAdapterError TransactionWriteConflict) once in CE1's preparation and once in its BEGIN: each retried on a fresh transaction, one attempt, one BEGIN, one observation, one journal row each, the port called ${port84.n} time; on every attempt of CE2's preparation: ${fail84c.reached} attempts, then ${r84c.ok ? 'RECORDED' : `${r84c.code} (${r84c.check})`}, nothing written`,
  )
  const before85 = await counts()
  const fail85a = failOnce('claimsTransport.inserted_prepare', 'could not serialize access due to read/write dependencies among transactions')
  const r85a = await inProcess.prepare(CE2)
  clearConcurrencyProbes()
  const mid85 = await counts()
  const ce2View = r85a.ok ? r85a.value.attempt : null
  failOnce('claimsTransport.inserted_begin', 'synthetic unclassified failure')
  const port85b = countPortCalls()
  const r85b = await attempt(() => inProcess.invoke(ce2View))
  clearConcurrencyProbes()
  const mid85b = await counts()
  const fail85c = failOnce('claimsTransport.inserted_begin', new Prisma.PrismaClientKnownRequestError('Transaction failed due to a write conflict or a deadlock. Please retry your transaction', { code: 'P2034', clientVersion: 'synthetic' }))
  const r85c = await inProcess.invoke(ce2View)
  clearConcurrencyProbes()
  check(
    'T085',
    'Statement P2034 retried only if proven',
    fail85a.reached === 1 && r85a.ok && mid85.attempts === before85.attempts + 1 && mid85.events === before85.events + 1 && /synthetic unclassified failure/.test(r85b) && port85b.n === 0 && same(mid85b, mid85) &&
      fail85c.reached === 1 && r85c.ok && r85c.value.attempt.state === 'SYNTHETIC_OBSERVED' && r85c.value.attempt.events.filter((e) => e.eventCode === 'BEGIN_INVOCATION').length === 1 && /MAX_ATTEMPTS = 3/.test(serviceCode) && /'P2034'/.test(serviceCode),
    `a 40001 at CE2's attempt insert was retried on a fresh transaction (one attempt); an error outside the retry register at its BEGIN insert was not retried: it surfaced (${r85b.slice(0, 40)}), nothing was written and the port was called ${port85b.n} times; a P2034 there was retried and CE2 was then invoked once (${r85c.ok ? r85c.value.attempt.state : r85c.code})`,
  )
  const ce3View = must('CE3 prepare', await prepareHttp(CE3.intentId))
  const before86 = await counts()
  const fail86a = failEveryTime('claimsTransport.inserted_begin', 'deadlock detected')
  const port86 = countPortCalls()
  const r86a = await inProcess.invoke(ce3View)
  clearConcurrencyProbes()
  const mid86 = await counts()
  const fail86b = failOnce('claimsTransport.inserted_begin', 'deadlock detected')
  const r86b = await inProcess.invoke(ce3View)
  clearConcurrencyProbes()
  check(
    'T086',
    '40P01 handled per frozen policy',
    fail86a.reached === 3 && !r86a.ok && r86a.code === 'CLAIMS_TRANSPORT_CONFLICT' && r86a.check === 'RETRIES' && port86.n === 0 && same(mid86, before86) && fail86b.reached === 1 && r86b.ok &&
      r86b.value.attempt.state === 'SYNTHETIC_OBSERVED' && /deadlock detected\|40P01/.test(serviceCode),
    `a deadlock at CE3's BEGIN on every attempt: ${fail86a.reached} bounded attempts, then ${r86a.ok ? 'RECORDED' : `${r86a.code} (${r86a.check})`}, nothing written and the port not called (${port86.n}); a single deadlock was retried and CE3 invoked once (${r86b.ok ? r86b.value.attempt.state : r86b.code})`,
  )
  const before87 = await counts()
  const fail87a = failOnce('claimsTransport.inserted_prepare', `duplicate key value violates unique constraint "${ATTEMPTS}_outbox_intent_id_key"`)
  const r87a = await inProcess.prepare(CE4)
  clearConcurrencyProbes()
  const r87Replay = await prepareHttp(CE4.intentId)
  const mid87 = await counts()
  const ce4View = r87a.ok ? r87a.value.attempt : null
  const fail87b = failOnce('claimsTransport.inserted_begin', `duplicate key value violates unique constraint "${TEVENTS}_one_begin_key"`)
  const r87b = await inProcess.invoke(ce4View)
  clearConcurrencyProbes()
  check(
    'T087',
    'Unique conflict reconciles by exact key',
    fail87a.reached === 1 && r87a.ok && !r87a.value.replayed && r87Replay.status === 200 && r87Replay.body.attemptId === ce4View?.attemptId && mid87.attempts === before87.attempts + 1 && mid87.journal === before87.journal + 1 &&
      fail87b.reached === 1 && r87b.ok && r87b.value.attempt.events.filter((e) => e.eventCode === 'BEGIN_INVOCATION').length === 1 && r87b.value.attempt.state === 'SYNTHETIC_OBSERVED',
    `a unique collision on CE4's intent key was retried on a fresh read and one attempt recorded; the same intent then replays it (${r87Replay.status}); a collision on the one-BEGIN key was retried likewise and CE4 holds exactly one BEGIN (${r87b.ok ? r87b.value.attempt.state : r87b.code})`,
  )
  const lost = 'Connection terminated unexpectedly'
  const before88 = await counts()
  const fail88a = failOnce('claimsTransport.committed_prepare', lost)
  const r88a = await inProcess.prepare(CE5)
  clearConcurrencyProbes()
  const mid88a = await counts()
  const ce5View = r88a.ok ? r88a.value.attempt : null
  const fail88b = failOnce('claimsTransport.audited', lost)
  const port88b = countPortCalls()
  const r88b = await inProcess.invoke(ce5View)
  clearConcurrencyProbes()
  const mid88b = await counts()
  const fail88c = failOnce('claimsTransport.committed_begin', lost)
  const port88c = countPortCalls()
  const r88c = await inProcess.invoke(ce5View)
  clearConcurrencyProbes()
  const ce5After = await readHttp(ce5View?.attemptId ?? MISSING)
  const ce1View = r84a.ok ? r84a.value.attempt : null
  const ce6View = must('CE6 prepare', await prepareHttp(CE6.intentId))
  const before88d = await counts()
  const fail88d = failOnce('claimsTransport.committed_outcome', lost)
  const r88d = await inProcess.invoke(ce6View)
  clearConcurrencyProbes()
  const after88d = await counts()
  check(
    'T088',
    'Unknown transaction commit re-read before new insert',
    fail88a.reached === 1 && r88a.ok && !r88a.value.replayed && mid88a.attempts === before88.attempts + 1 && mid88a.events === before88.events + 1 && mid88a.journal === before88.journal + 1 &&
      fail88b.reached === 1 && !r88b.ok && r88b.code === 'CLAIMS_TRANSPORT_CONFLICT' && r88b.check === 'UNKNOWN_OUTCOME' && port88b.n === 0 && same(mid88b, mid88a) &&
      fail88c.reached === 1 && !r88c.ok && r88c.code === 'CLAIMS_TRANSPORT_CONFLICT' && r88c.check === 'UNKNOWN_OUTCOME' && port88c.n === 0 && ce5After.body?.state === 'INVOCATION_UNKNOWN' && ce5After.body.events.length === 2 &&
      fail88d.reached === 1 && r88d.ok && r88d.value.attempt.state === 'SYNTHETIC_OBSERVED' && after88d.events === before88d.events + 2 && after88d.journal === before88d.journal + 2 && ce1View !== null,
    `a connection lost after CE5's preparation committed: the exact attempted event was found and the attempt answered (${r88a.ok ? 'RECORDED' : r88a.code}) with one row; lost before its BEGIN committed: ${r88b.ok ? 'RECORDED' : `${r88b.code} (${r88b.check})`}, nothing written, the port not called; lost after its BEGIN committed: ${r88c.ok ? 'RECORDED' : `${r88c.code} (${r88c.check})`}, the port not called, CE5 left ${ce5After.body?.state} for A9.8; lost after CE6's observation committed: the exact event was found and answered (${r88d.ok ? r88d.value.attempt.state : r88d.code}), with one BEGIN and one observation`,
  )
  const ce7View = must('CE7 prepare', await prepareHttp(CE7.intentId))
  const before89 = await counts()
  const fail89 = failOnce('claimsTransport.inserted_outcome', lost)
  const port89 = countPortCalls()
  const r89 = await inProcess.invoke(ce7View)
  clearConcurrencyProbes()
  const mid89 = await counts()
  const port89b = countPortCalls()
  const r89Again = await inProcess.invoke(ce7View)
  const r89Http = await invokeHttp(ce7View.attemptId, invokeBody(ce7View))
  clearConcurrencyProbes()
  const ce7After = await readHttp(ce7View.attemptId)
  check(
    'T089',
    'No blind replay after connection loss',
    fail89.reached === 1 && !r89.ok && r89.code === 'CLAIMS_TRANSPORT_CONFLICT' && r89.check === 'UNKNOWN_OUTCOME' && port89.n === 1 && mid89.events === before89.events + 1 && mid89.journal === before89.journal + 1 &&
      !r89Again.ok && r89Again.code === 'CLAIMS_TRANSPORT_PREDECESSOR_MISMATCH' && refusedAs(r89Http, 409, 'CLAIMS_TRANSPORT_PREDECESSOR_MISMATCH') && port89b.n === 0 && same(await counts(), mid89) &&
      ce7After.body?.state === 'INVOCATION_UNKNOWN' && ce7After.body.events.length === 2,
    `the connection was lost while CE7's observation was being recorded: the exact event was not found, so the request answered ${r89.ok ? 'RECORDED' : `${r89.code} (${r89.check})`} after one port call and wrote no outcome; sending the same request again (in-process and through the route) answered ${r89Again.ok ? 'RECORDED' : r89Again.code}/${r89Http.status} with no second BEGIN and no second port call (${port89b.n}); CE7 stays ${ce7After.body?.state} for A9.8`,
  )
  const before90 = await counts()
  const czCrash = crashChild([crashAt('claimsTransport.audited'), `await service.prepareSyntheticAttempt(${JSON.stringify(CZ.intentId)}, {}, ${JSON.stringify(TA.id)})`])
  const afterCrash90 = await counts()
  const czAfter = await prepareHttp(CZ.intentId)
  const [orphans] = await prisma.$queryRawUnsafe<{ a: number; e: number; j: number }[]>(
    `SELECT
       (SELECT count(*)::int FROM ${ATTEMPTS} a WHERE NOT EXISTS (SELECT 1 FROM ${TEVENTS} e WHERE e.attempt_id = a.id AND e.sequence = 1 AND e.event_code = 'CREATE_ATTEMPT')) AS a,
       (SELECT count(*)::int FROM ${TEVENTS} e WHERE NOT EXISTS (SELECT 1 FROM audit_events j WHERE j.action_code = $1 AND j.entity_id = e.id)) AS e,
       (SELECT count(*)::int FROM audit_events j WHERE j.action_code = $1 AND NOT EXISTS (SELECT 1 FROM ${TEVENTS} e WHERE e.id = j.entity_id)) AS j`,
    AUDIT_ACTION,
  )
  check(
    'T090',
    'No orphan attempt/event/journal',
    czCrash.crashed && same(afterCrash90, before90) && czAfter.status === 201 && orphans.a === 0 && orphans.e === 0 && orphans.j === 0,
    `a separate process inserted CZ's attempt, CREATE_ATTEMPT and journal row and stopped before its commit (exit ${czCrash.status}): zero rows remain, and a later preparation records it normally (${czAfter.status}); across both tables ${orphans.a} attempts without CREATE_ATTEMPT, ${orphans.e} events without a journal row and ${orphans.j} journal rows without an event`,
  )

  // ---------------------------------------------------------------- 10: authentication and privacy (T091–T100)
  section('10 Authentication and privacy: 401 before lookup, the same-shaped 404, each of the three permissions, metadata and digests only in every answer, journal row and log, no organization-wide search')
  const ckAttemptId = ckView?.attemptId ?? MISSING
  const anonymousAnswers = [
    await prepareHttp(C1.intentId, {}, anonymous),
    await prepareHttp(MISSING, {}, anonymous),
    await post('/api/claim-outbox-intents/not-a-uuid/synthetic-attempts', {}, anonymous),
    await invokeHttp(ckAttemptId, { priorEventId: ckView?.lastEventId, fixtureId: OBSERVED }, anonymous),
    await invokeHttp(MISSING, { priorEventId: MISSING, fixtureId: OBSERVED }, anonymous),
    await readHttp(C1P.attemptId, anonymous),
    await get('/api/claim-transport-attempts/not-a-uuid', anonymous),
  ]
  check('T091', 'No session -> 401 before lookup', anonymousAnswers.every((r) => r.status === 401) && new Set(anonymousAnswers.map((r) => strip(r.body))).size === 1 && (await eventRows(ckAttemptId)).length === 1,
    `${anonymousAnswers.length} anonymous requests (real, missing and malformed intents and attempts, a preparation, an invocation, a read) all answered 401 with one identical body; CK's attempt was not invoked`)
  const foreign92 = {
    prepare: [await prepareHttp(C1.intentId, {}, O.who), await prepareHttp(MISSING, {}, O.who), await prepareHttp(MISSING)],
    invoke: [await invokeHttp(ckAttemptId, { priorEventId: ckView?.lastEventId, fixtureId: OBSERVED }, O.who), await invokeHttp(MISSING, { priorEventId: MISSING, fixtureId: OBSERVED }, O.who), await invokeHttp(MISSING, { priorEventId: MISSING, fixtureId: OBSERVED })],
    read: [await readHttp(C1P.attemptId, O.who), await readHttp(MISSING, O.who), await readHttp(MISSING)],
  }
  check(
    'T092',
    'Foreign vs missing -> identical 404',
    Object.values(foreign92).every((group) => group.every((r) => r.status === 404) && new Set(group.map((r) => strip(r.body))).size === 1) && (await eventRows(ckAttemptId)).length === 1,
    `for each operation the other tenant's Admin naming a real resource, the same Admin naming a missing one and a member naming a missing one get one identical 404 body (prepare ${foreign92.prepare.map((r) => r.status).join('/')}, invoke ${foreign92.invoke.map((r) => r.status).join('/')}, read ${foreign92.read.map((r) => r.status).join('/')})`,
  )
  await grantPartial(['claimsTransport.simulate', 'claimsTransport.read'])
  const before93 = await counts()
  const prepare93 = { partial: await prepareHttp(CGH.intentId, {}, PT.who), viewer: await prepareHttp(CGH.intentId, {}, V.who), noRole: await prepareHttp(CGH.intentId, {}, NR.who) }
  const directNoPrepare = await directPrepare({ recorded_by_user_id: V.id, recorded_by_membership_id: V.membershipId }, { actor_user_id: V.id, actor_membership_id: V.membershipId })
  check(
    'T093',
    'Missing claimsTransport.prepare -> 403',
    Object.values(prepare93).every((r) => refusedAs(r, 403, 'FORBIDDEN')) && same(await counts(), before93) && /claims_exchange_transport_member/.test(directNoPrepare),
    `a member holding simulate and read but not prepare (${prepare93.partial.status}), the Viewer (${prepare93.viewer.status}) and a member with no role (${prepare93.noRole.status}) are refused before the service runs; a direct attempt recorded through the Viewer's membership is refused by the SQL guard (${directNoPrepare.match(/claims_exchange_transport_[a-z]+/)?.[0] ?? (directNoPrepare.slice(0, 30) || 'ACCEPTED')})`,
  )
  await grantPartial(['claimsTransport.prepare', 'claimsTransport.read'])
  const ckInvokeBody = { priorEventId: ckView?.lastEventId, fixtureId: OBSERVED }
  const invoke94 = { partial: await invokeHttp(ckAttemptId, ckInvokeBody, PT.who), viewer: await invokeHttp(ckAttemptId, ckInvokeBody, V.who), noRole: await invokeHttp(ckAttemptId, ckInvokeBody, NR.who) }
  const directNoSimulate = await directEvent(ckAttemptId, { sequence: 2, event_code: 'BEGIN_INVOCATION', prior_event_id: ckView?.lastEventId, actor_user_id: V.id, actor_membership_id: V.membershipId })
  check(
    'T094',
    'Missing claimsTransport.simulate -> 403',
    Object.values(invoke94).every((r) => refusedAs(r, 403, 'FORBIDDEN')) && (await eventRows(ckAttemptId)).length === 1 && /claims_exchange_transport_member/.test(directNoSimulate),
    `a member holding prepare and read but not simulate (${invoke94.partial.status}), the Viewer (${invoke94.viewer.status}) and a member with no role (${invoke94.noRole.status}) cannot invoke CK's attempt; a direct BEGIN through the Viewer's membership is refused (${directNoSimulate.match(/claims_exchange_transport_[a-z]+/)?.[0] ?? (directNoSimulate.slice(0, 30) || 'ACCEPTED')}); CK still holds one event`,
  )
  await grantPartial(['claimsTransport.prepare', 'claimsTransport.simulate'])
  const read95 = { partial: await readHttp(C1P.attemptId, PT.who), noRole: await readHttp(C1P.attemptId, NR.who) }
  await grantPartial(['claimsTransport.read'])
  const readOnly95 = await readHttp(C1P.attemptId, PT.who)
  const viewerRead = await readHttp(C1P.attemptId, V.who)
  await grantPartial([])
  check(
    'T095',
    'Missing claimsTransport.read -> 403',
    refusedAs(read95.partial, 403, 'FORBIDDEN') && refusedAs(read95.noRole, 403, 'FORBIDDEN') && readOnly95.status === 200 && viewerRead.status === 200 && viewKeysExact(viewerRead.body) && stable(viewerRead.body) === stable(readOnly95.body),
    `a member holding prepare and simulate but not read (${read95.partial.status}) and a member with no role (${read95.noRole.status}) cannot read C1's attempt; read alone suffices (${readOnly95.status}), and the Viewer reads the same bounded view (${viewerRead.status})`,
  )
  const answers = () => transportBodies.filter((b) => b.status < 300).map((b) => b.body)
  const bodyText = () => JSON.stringify(transportBodies)
  const secretKeys = answers().flatMap((b) => Object.keys(b ?? {})).filter((k) => /credential|secret|vault|certificate|endpoint|password|token|key$/i.test(k))
  const referencesFound = issuedReferences.filter((r) => bodyText().includes(r))
  check(
    'T096',
    'No secret/credential/vault URI in DTO',
    answers().length > 30 && answers().every(viewKeysExact) && secretKeys.length === 0 && referencesFound.length === 0 && !/VAULT_CREDENTIAL:|ENDPOINT:|EVIDENCE:/.test(bodyText()),
    `${answers().length} successful A9.6 answers, each exactly the ${ATTEMPT_VIEW_KEYS.length} view keys; no credential, secret, vault, certificate or endpoint key, and none of the ${issuedReferences.length} references issued to A9.1 in any of the ${transportBodies.length} answers${referencesFound.length ? ` — FOUND ${referencesFound.length}` : ''}`,
  )
  const personalValues = [patient.id, `${runId}-P`, '1990-01-01', ...[REG, REV, SUS, B, OR, OG, TA, TB, V, NR, PT, O].map((m) => m.email), payer.id, contract.id, CODE1, CODE2, PCODE, payloadSample]
  const runStartedMs = Number(runId.slice(4))
  const explicitLogs = [process.env.SBN_IT_SERVER_LOG, process.env.RUNNER_TEMP ? `${process.env.RUNNER_TEMP}/server.log` : undefined].filter((p): p is string => !!p)
  const staleLocalLog = explicitLogs.every((p) => !existsSync(p)) && existsSync('server.log') && statSync('server.log').mtimeMs < runStartedMs
  const serverLogPath = explicitLogs.find((p) => existsSync(p)) ?? (existsSync('server.log') && statSync('server.log').mtimeMs >= runStartedMs ? 'server.log' : null)
  if (staleLocalLog) progress(`backend/server.log was last written before this run started (${statSync('server.log').mtime.toISOString()}); it is not this run's server log and is ignored`)
  const serverLogText = () => {
    if (!serverLogPath) return ''
    const bytes = readFileSync(serverLogPath)
    return bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8')
  }
  const refusals = transportBodies.filter((b) => b.status >= 400)
  const personalInAnswers = personalValues.filter((v) => bodyText().includes(v))
  const logFound = [...personalValues, ...issuedReferences].filter((v) => serverLogText().includes(v) || state.printed.join('\n').includes(v))
  const rawRefusals = refusals.filter((b) => rawError(b.body)).map((b) => `${b.method} ${b.status} ${errorCode(b.body) ?? 'no code'}`)
  const withoutRequestId = (error: unknown) => JSON.stringify(error ?? {}, (k, v) => (k === 'requestId' ? undefined : v))
  const refusalWithId = refusals.filter((b) => /[0-9a-f]{8}-[0-9a-f]{4}-/.test(withoutRequestId(b.body?.error))).length
  check(
    'T097',
    'No patient/payer payload in logs/errors',
    serverLogPath !== null && refusals.length > 40 && personalInAnswers.length === 0 && rawRefusals.length === 0 && logFound.length === 0 && refusalWithId === 0,
    serverLogPath === null
      ? `the server log of this run was not found (SBN_IT_SERVER_LOG, the CI runner server.log, or a backend/server.log written during this run${staleLocalLog ? '; an older backend/server.log was ignored' : ''}), so its absence of patient and payer values is unproven`
      : `no patient id, name or birth date, member e-mail, payer, contract, code value or frozen byte in any of the ${transportBodies.length} answers, in this output or in the server log${personalInAnswers.length + logFound.length ? ` — FOUND ${personalInAnswers.length + logFound.length}` : ''}; ${refusals.length} refusals carry a contract code and a fixed message only: no SQL, constraint, trigger, role or table name, no stack and no identifier${rawRefusals.length ? ` — RAW ERROR TEXT in ${rawRefusals.slice(0, 6).join('; ')}` : ''}${refusalWithId ? ` — ${refusalWithId} refusal(s) carry an identifier` : ''}`,
  )
  const markup = answers().filter((b) => /<\?xml|<[A-Za-z][\w:-]*[\s>/]/.test(JSON.stringify(b)))
  const urls = answers().filter((b) => /\b(https?|wss?|ftp|soap):\/\//i.test(JSON.stringify(b)))
  check(
    'T098',
    'No raw XML, URL or external id in response',
    markup.length === 0 && urls.length === 0 && answers().every((b) => b.externalTransactionId === null && b.externalReceiptStatus === EXTERNAL_RECEIPT_STATUS) && !/<\?xml|https?:\/\//.test(bodyText()),
    `none of the ${answers().length} answers carries XML or markup (${markup.length}), a URL (${urls.length}) or an external transaction id; every one names externalTransactionId null and externalReceiptStatus ${EXTERNAL_RECEIPT_STATUS}`,
  )
  const journalRows = await prisma.$queryRawUnsafe<any[]>(`SELECT entity_type, entity_id::text AS entity_id, before_state, after_state FROM audit_events WHERE action_code = $1 AND occurred_at >= $2`, AUDIT_ACTION, runStartedAt)
  const eventsThisRun = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${TEVENTS} WHERE recorded_at >= $1`, runStartedAt))[0].n
  const journalText = JSON.stringify(journalRows)
  const journalValueOk = (v: unknown) => v === null || typeof v === 'boolean' || typeof v === 'number' || (typeof v === 'string' && /^([0-9a-f-]{36}|[0-9a-f]{64}|[A-Z][A-Z0-9_-]*)$/.test(v))
  const fixturesInJournal = [...new Set(journalRows.map((j) => j.after_state?.syntheticFixtureId).filter((v) => v !== null))]
  check(
    'T099',
    'Only fixture ids and hashes in journal',
    journalRows.length > 40 && journalRows.length === eventsThisRun && journalRows.every((j) => j.entity_type === 'CLAIMS_EXCHANGE_TRANSPORT_EVENT' && j.before_state === null && sameSet(Object.keys(j.after_state), PACKAGE.journalKeys) && Object.values(j.after_state).every(journalValueOk)) &&
      fixturesInJournal.every((f) => PACKAGE.fixtures.includes(f)) && personalValues.every((v) => !journalText.includes(v)) && issuedReferences.every((r) => !journalText.includes(r)) && journalRows.every((j) => j.after_state.transportAuthorized === false && j.after_state.externalTransactionId === null),
    `${journalRows.length} journal rows of this run, one per event (${eventsThisRun}): each CLAIMS_EXCHANGE_TRANSPORT_EVENT with exactly the ${PACKAGE.journalKeys.length} metadata keys, every value an id, digest, code, number, boolean or null; fixture ids only from the four fixtures (${fixturesInJournal.join(', ')}); no patient, member, code, payload or reference value`,
  )
  const searches = [
    await get('/api/claim-transport-attempts'),
    await get(`/api/claim-transport-attempts?organizationId=${org}`),
    await get(`/api/claim-outbox-intents/${C1.intentId}/synthetic-attempts`),
    await get(`/api/organizations/${org}/claim-transport-attempts`),
    await get(`/api/claim-submissions/${C1.submissionId}/transport-attempts`),
  ]
  const serviceExports = [...serviceCode.matchAll(/export async function (\w+)/g)].map((m) => m[1])
  check(
    'T100',
    'No org-wide attempt search',
    searches.every((r) => r.status === 404) && !routesDeclared.some((r) => r === 'GET /' || /GET .*\/(search|list)|GET \/$/.test(r)) &&
      sameSet(serviceExports, ['prepareSyntheticAttemptDetail', 'prepareSyntheticAttempt', 'invokeSyntheticAttemptDetail', 'invokeSyntheticAttempt', 'evaluatePrepareOf', 'evaluateInvocationOf', 'getTransportAttemptOf', 'getTransportAttempt', 'organizationOfIntent']) &&
      !/findMany\(\s*\{\s*where:\s*\{\s*organizationId/.test(repositoryCode),
    `listing attempts by organization, by intent or by submission, with or without a query, answers ${searches.map((r) => r.status).join('/')}; the service exports exactly ${serviceExports.length} functions (one attempt by id, one intent's attempt, the writes and their evaluations) and the repository has no organization-wide query`,
  )

  // ---------------------------------------------------------------- 11: live negative capability (T101–T110)
  section('11 Live negative capability: no live adapter, client, socket, endpoint, credential, scheduler, acknowledgement, retry worker, remittance parser or activation flag')
  const allRoutes = [DUBAI_ROUTE, SYNTHETIC_ROUTE, 'ABU_DHABI_SHAFAFIYA', 'LIVE', '']
  const allEnvironments = ['SANDBOX', 'PRODUCTION', 'SYNTHETIC', 'LIVE', '']
  const registered = allRoutes.flatMap((r) => allEnvironments.map((e) => ({ r, e, port: transportPortFor(r, e) }))).filter((x) => x.port !== null)
  const portInterface = typesCode.match(/export interface TransportPort \{[\s\S]*?\n\}/)?.[0] ?? ''
  check(
    'T101',
    'No live adapter registered',
    registered.length === 1 && registered[0].r === SYNTHETIC_ROUTE && registered[0].e === 'SYNTHETIC' && registered[0].port === syntheticPort && sameSet(Object.keys(syntheticPort), ['contractVersion', 'invokeSynthetic']) &&
      /invokeSynthetic\(bytes: Uint8Array, context: FrozenContext\): Promise<InvocationResult>/.test(portInterface) && !/invokeLive|send|endpoint|url|credential/i.test(portInterface),
    `of ${allRoutes.length * allEnvironments.length} route and environment pairs, the registry answers a port for ${registered.map((x) => `${x.r}/${x.e}`).join(', ')} only; that port has exactly contractVersion and invokeSynthetic, and the port interface has no live method, endpoint, URL or credential`,
  )
  const clientImports = importSources.filter((s) => /^node:(http|https|http2|tls|net|dns|dgram)$|^(axios|undici|node-fetch|got|soap|strong-soap|xml2js|fast-xml-parser|ws)$/.test(s))
  const depsChanged = JSON.stringify(pkgHead.dependencies ?? {}) !== JSON.stringify(pkgMain.dependencies ?? {}) || JSON.stringify(pkgHead.devDependencies ?? {}) !== JSON.stringify(pkgMain.devDependencies ?? {})
  check('T102', 'No HTTP/TLS/SOAP client imported', clientImports.length === 0 && !depsChanged && !/\bfetch\(|XMLHttpRequest|WebSocket/.test(moduleProduction.code),
    `the module's ${importSources.length} imports include no HTTP, TLS, socket, DNS, SOAP, XML or WebSocket client (${clientImports.join(', ') || 'none'}); it calls no fetch; no dependency was added or changed`)
  const outsideNow = connectionHosts.filter((h) => !isLoopback(h))
  check('T103', 'No DNS or socket opened', outsideNow.length === 0 && connectionHosts.length > 0 && !/node:(net|dns|dgram|tls)/.test(moduleProduction.code),
    `${connectionHosts.length} connections opened by this process through every in-process preparation and invocation so far, all to loopback hosts (${[...new Set(connectionHosts)].join(', ')})${outsideNow.length ? ` — OUTSIDE: ${outsideNow.join(', ')}` : ''}; the module imports no socket or DNS module`)
  const storedText = (await prisma.$queryRawUnsafe<{ j: string }[]>(`SELECT coalesce(string_agg(row_to_json(t)::text, ''), '') AS j FROM ${ATTEMPTS} t`))[0].j +
    (await prisma.$queryRawUnsafe<{ j: string }[]>(`SELECT coalesce(string_agg(row_to_json(t)::text, ''), '') AS j FROM ${TEVENTS} t`))[0].j
  const endpointColumns = columns.filter((r) => /endpoint|url|host|uri|address|port$/i.test(r.c))
  check(
    'T104',
    'No live endpoint stored or fetched',
    endpointColumns.length === 0 && issuedReferences.every((r) => !storedText.includes(r)) && !/endpointProfileReference|ENDPOINT:/.test(moduleProduction.code) && !/https?:\/\//.test(storedText),
    `the two A9.6 tables have no endpoint, URL, host or address column; none of the A9.1 references and no URL is stored in any of their rows; the module never reads an A9.1 endpoint reference`,
  )
  const envReads = [...moduleProduction.code.matchAll(/process\.env\.(\w+)/g)].map((m) => m[1])
  check(
    'T105',
    'No credential vault dereference',
    same(envReads, ['CLAIMS_TRANSPORT_DATABASE_URL']) && !/credentialSecretReference|certificateSecretReference|VAULT|vault|readFile|keytar|secretsmanager/i.test(moduleProduction.code.replace(/CLAIMS_TRANSPORT_DATABASE_URL/g, '')),
    `the module reads one environment value, its own database writer credential (${envReads.join(', ')}); it never reads an A9.1 credential or certificate reference, a vault, a file or a secret store`,
  )
  const before106 = await counts()
  const pending106 = await prisma.$queryRawUnsafe<{ id: string; n: number }[]>(`SELECT attempt_id::text AS id, count(*)::int AS n FROM ${TEVENTS} GROUP BY 1 ORDER BY 1`)
  await pause(3000)
  const after106 = await counts()
  const pendingAfter106 = await prisma.$queryRawUnsafe<{ id: string; n: number }[]>(`SELECT attempt_id::text AS id, count(*)::int AS n FROM ${TEVENTS} GROUP BY 1 ORDER BY 1`)
  check(
    'T106',
    'No automatic background scheduler',
    same(before106, after106) && same(pending106, pendingAfter106) && !/setInterval|setImmediate|cron|schedule|queue|bull|agenda|new Worker|worker_threads/i.test(moduleProduction.code) && appAdded.every((l) => !/setInterval|start|listen|schedule/i.test(l)),
    `over 3 s with ${pending106.length} attempts (PREPARED, INVOCATION_UNKNOWN and terminal) nothing was appended or written; the module has no interval, timer loop, cron, queue or worker, and app.ts only mounts the two routers`,
  )
  const ackRoutes = [await post(`/api/claim-transport-attempts/${C1P.attemptId}/acknowledgements`, {}), await post(`/api/claim-transport-attempts/${C1P.attemptId}/acks`, {}), await get(`/api/claim-transport-attempts/${C1P.attemptId}/acknowledgements`)]
  check('T107', 'No A9.7 ACK-normalization route', ackRoutes.every((r) => r.status === 404) && !/ACK|ACKNOWLEDG|RECEIPT_RECORDED/.test(transportEventCodes.join(' ')) && !/acknowledg|\back\b/i.test(moduleProduction.code.replace(/not acknowledged|no acknowledgement/gi, '')),
    `acknowledgement routes answer ${ackRoutes.map((r) => r.status).join('/')}; no event code or module line normalizes or records an acknowledgement; externalReceiptStatus stays ${EXTERNAL_RECEIPT_STATUS}`)
  const unresolved = [CAB_P.attemptId, ccrPrepared.attemptId, ccoPrepared.attemptId, cniPrepared.attemptId, ce5View?.attemptId, ce7View.attemptId].filter((id): id is string => !!id)
  const unresolvedNow = await Promise.all(unresolved.map((id) => readHttp(id)))
  const retryRoutes = [await post(`/api/claim-transport-attempts/${CAB_P.attemptId}/retries`, {}), await post(`/api/claim-transport-attempts/${CAB_P.attemptId}/reconciliations`, {}), await post(`/api/claim-transport-attempts/${CAB_P.attemptId}/resolutions`, {})]
  check(
    'T108',
    'No A9.8 retry/reconciliation worker',
    unresolvedNow.every((r) => r.body?.state === 'INVOCATION_UNKNOWN' && r.body.events.length === 2) && retryRoutes.every((r) => r.status === 404) && !/retryAttempt|reconcileAttempt|resolveUnknown|setInterval/.test(moduleProduction.code),
    `the ${unresolved.length} attempts left INVOCATION_UNKNOWN (CAB, CCR, CCO, CNI, CE5, CE7) still hold CREATE_ATTEMPT and BEGIN_INVOCATION only; retry, reconciliation and resolution routes answer ${retryRoutes.map((r) => r.status).join('/')}; nothing in the module resolves them — that is A9.8's`,
  )
  const remittanceRoutes = [await post(`/api/claim-transport-attempts/${C1P.attemptId}/remittances`, {}), await get(`/api/claim-transport-attempts/${C1P.attemptId}/payments`)]
  check('T109', 'No A9.9 remittance parsing', remittanceRoutes.every((r) => r.status === 404) && !/remittance|payment|\bERA\b|\b835\b|paidAmount|settlement/i.test(moduleProduction.code),
    `remittance and payment routes answer ${remittanceRoutes.map((r) => r.status).join('/')}; the module holds no remittance, payment or settlement logic`)
  check(
    'T110',
    'No production activation flag',
    same(envReads, ['CLAIMS_TRANSPORT_DATABASE_URL']) && !/['"]PRODUCTION['"]|LIVE_|_LIVE|ENABLE_|FEATURE_|_FLAG|isProduction|NODE_ENV/.test(moduleProduction.code) && /transportAuthorized: false/.test(serviceCode) &&
      registerFlat.includes('External activation (gates G1–G8 of the package) needs a separate approved contract; it is not an environment flag.'),
    `the module reads no activation, feature or production flag and no NODE_ENV; transportAuthorized is the literal false in every view; the register states that activation needs a separate approved contract and is not an environment flag`,
  )

  // ---------------------------------------------------------------- 12: recovery and owner preservation (T111–T120)
  section('12 Recovery and owner preservation: Dubai PRODUCTION held, the database stopped and restored, the event history unchanged across the restart and in a fresh process, every earlier owner row and file unchanged, no unexplained 5xx, no pg client warning from A9.6')
  warningPhase = 'A9.6 recovery'
  const prodIntent = await outboxRead(C1_PRODUCTION.intentId)
  const sandboxIntent = await outboxRead(C1_SANDBOX.intentId)
  const prodCandidate = await candidateOf(FS.id, DUBAI_ROUTE, 'PRODUCTION')
  const dubaiAttemptsNow = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${ATTEMPTS} a JOIN ${INTENTS} i ON i.id = a.outbox_intent_id WHERE i.route_type <> $1 OR i.environment <> 'SYNTHETIC'`, SYNTHETIC_ROUTE))[0].n
  const productionAgain = await prepareHttp(C1_PRODUCTION.intentId)
  check(
    'T111',
    'Production config stays held/unavailable',
    prodIntent.body?.disposition === 'HELD' && sandboxIntent.body?.disposition === 'HELD' && prodCandidate.ok && prodCandidate.value.transportAuthorized === false && transportPortFor(DUBAI_ROUTE, 'PRODUCTION') === null &&
      dubaiAttemptsNow === 0 && refusedAs(productionAgain, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'ROUTE_NOT_SYNTHETIC'),
    `after every A9.6 operation, C1's Dubai PRODUCTION and SANDBOX intents are still ${prodIntent.body?.disposition}/${sandboxIntent.body?.disposition} (${prodIntent.body?.holdReason ?? '-'}); A9.2 answers PRODUCTION with transportAuthorized ${prodCandidate.ok ? prodCandidate.value.transportAuthorized : '?'}; no port, no attempt (${dubaiAttemptsNow}), and preparing it again answers ${productionAgain.status} ${reasonOf(productionAgain.body)}`,
  )
  const historyIds = [C1P.attemptId, CTO_P.attemptId, CWC_P.attemptId, CAB_P.attemptId, ccrPrepared.attemptId, ccoPrepared.attemptId, cniPrepared.attemptId, crcPrepared.attemptId, ckAttemptId]
  const historyDigest = async () =>
    (await prisma.$queryRawUnsafe<{ h: string; n: number }[]>(`SELECT md5(coalesce(string_agg(row_to_json(e)::text, '' ORDER BY e.id), '')) AS h, count(*)::int AS n FROM ${TEVENTS} e`))[0]
  const historyBefore = await Promise.all(historyIds.map((id) => readHttp(id)))
  const digestBefore112 = await historyDigest()
  const before112 = await counts()
  const upHealth = await health()
  const upReady = await ready()
  outageWindow = true
  const stopped = spawnSync('docker', ['stop', dbContainer], { encoding: 'utf8' }).status === 0
  const downReady = await waitFor(async () => (await ready()) === 503, 30_000)
  const downHealthSamples: number[] = []
  for (let i = 0; i < 5; i += 1) {
    downHealthSamples.push(await health())
    await pause(400)
  }
  const downAnswers = [await prepareHttp(CGH.intentId), await invokeHttp(ckAttemptId, ckInvokeBody), await readHttp(C1P.attemptId)]
  const started = spawnSync('docker', ['start', dbContainer], { encoding: 'utf8' }).status === 0
  const recovered = await waitFor(async () => (await ready()) === 200, 90_000)
  await waitFor(databaseUp, 60_000)
  await disconnectTransportWriter()
  outageWindow = false
  const after112 = await counts()
  check(
    'T112',
    'DB down yields truthful operational error',
    upHealth === 200 && upReady === 200 && stopped && downReady && downHealthSamples.every((s) => s === 200) && downAnswers.every((r) => r.status >= 500 && r.status < 600 && !rawError(r.body)) && started && recovered &&
      same(after112, before112) && (await eventRows(ckAttemptId)).length === 1,
    `up ${upHealth}/${upReady}; with the database stopped health stayed ${downHealthSamples.join('/')} and ready reported 503; a preparation, an invocation and a read answered ${downAnswers.map((r) => `${r.status} ${errorCode(r.body) ?? ''}`.trim()).join(', ')} with no raw detail and wrote nothing; restored, ready 200`,
  )
  const historyAfter = await Promise.all(historyIds.map((id) => readHttp(id)))
  const digestAfter113 = await historyDigest()
  const freshRead = (attemptId: string, env: Record<string, string>) => {
    const code = [
      `const { getTransportAttempt } = await import(${JSON.stringify(pathToFileURL(resolve('src/modules/claims-exchange-transport/transport.service.ts')).href)})`,
      `const { prisma } = await import(${JSON.stringify(pathToFileURL(resolve('src/shared/database/prisma.ts')).href)})`,
      `const out = await getTransportAttempt(${JSON.stringify(attemptId)})`,
      'const o = Intl.DateTimeFormat().resolvedOptions()',
      "console.log('FRESH ' + JSON.stringify({ locale: o.locale, timeZone: o.timeZone, out }))",
      'await prisma.$disconnect()',
    ].join('\n')
    const out = spawnSync(process.execPath, ['--env-file=.env', '--input-type=module', '-e', code], { encoding: 'utf8', cwd: process.cwd(), env: childEnv(env), maxBuffer: 16 * 1024 * 1024 })
    const line = `${out.stdout ?? ''}`.split(/\r?\n/).find((l) => l.startsWith('FRESH '))
    return line ? JSON.parse(line.slice(6)) : { error: `${out.stderr ?? ''}`.slice(0, 200) }
  }
  const fresh113 = [freshRead(C1P.attemptId, { TZ: 'Pacific/Kiritimati' }), freshRead(CAB_P.attemptId, { TZ: 'Asia/Dubai', LANG: 'ar_AE.UTF-8', LC_ALL: 'ar_AE.UTF-8', LANGUAGE: 'ar_AE' })]
  check(
    'T113',
    'Restart preserves immutable event history',
    historyAfter.every((r, i) => r.status === 200 && stable(r.body) === stable(historyBefore[i].body)) && digestAfter113.h === digestBefore112.h && digestAfter113.n === digestBefore112.n &&
      fresh113[0].out?.ok === true && stable(fresh113[0].out.value) === stable(historyAfter[0].body) && fresh113[1].out?.ok === true && stable(fresh113[1].out.value) === stable(historyAfter[3].body) &&
      new Set(fresh113.map((f) => f.timeZone)).size === 2,
    `after the database restart, ${historyIds.length} attempts (observed, referred, unresolved, prepared) read exactly as before on every field but evaluatedAt; all ${digestAfter113.n} stored events hash as before; fresh processes in ${fresh113.map((f) => `${f.timeZone ?? '?'}/${f.locale ?? '?'}`).join(' and ')} read C1 and CAB identically`,
  )
  const preservation = await preservedState()
  const groupCheck = (id: string, title: string, groups: string[], codeDirs: string[], extra: { ok: boolean; text: string }) => {
    const tables = preservation.tables.filter((t) => groups.includes(groupOf(t)))
    const changed = tables.filter((t) => preservation.changed.includes(t))
    const code = ownerFilesUnchanged(codeDirs)
    check(id, title, tables.length > 0 && changed.length === 0 && code.changed.length === 0 && extra.ok,
      `${tables.length} table(s) (${tables.slice(0, 8).join(', ')}${tables.length > 8 ? ', …' : ''}): every pre-run row byte-identical${changed.length ? ` — CHANGED: ${changed.join(', ')}` : ''}; ${code.files.length} owner file(s) unchanged${code.changed.length ? ` — CHANGED: ${code.changed.join(', ')}` : ''}; ${extra.text}`)
  }
  const writerCan = async (table: string) => (await prisma.$queryRawUnsafe<{ p: boolean }[]>(`SELECT has_table_privilege($1, $2, 'INSERT') OR has_table_privilege($1, $2, 'UPDATE') OR has_table_privilege($1, $2, 'DELETE') AS p`, TRANSPORT_WRITER_ROLE, table))[0].p
  const transportActors = [TA.id, TB.id]
  const a95ByTransport = (await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT (SELECT count(*)::int FROM ${INTENTS} WHERE recorded_by_user_id = ANY($1::uuid[])) + (SELECT count(*)::int FROM ${OEVENTS} WHERE actor_user_id = ANY($1::uuid[])) AS n`,
    transportActors,
  ))[0].n
  groupCheck('T114', 'A9.5 governance rows unchanged', ['A95'], [A95_DIR], {
    ok: a95ByTransport === 0 && !(await writerCan(INTENTS)) && !(await writerCan(OEVENTS)),
    text: `no A9.5 intent or governance event was written by the transport members (${a95ByTransport}), and the transport writer holds no write privilege on either A9.5 table`,
  })
  const lifecycleByTransport = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM claim_freeze_lifecycle_events WHERE actor_user_id = ANY($1::uuid[])`, transportActors).catch(() => [{ n: -1 }]))[0].n
  groupCheck('T115', 'A6.8 event rows unchanged', ['A68'], ['backend/src/modules/claim-lifecycle'], {
    ok: lifecycleByTransport === 0 && !(await writerCan('claim_freeze_lifecycle_events')),
    text: `no lifecycle event by the transport members (${lifecycleByTransport}); the transport writer cannot write the lifecycle table`,
  })
  groupCheck('T116', 'A6.9 correction links unchanged', ['A69'], A69_OWNER_DIRS, {
    ok: !(await writerCan('claim_correction_links')),
    text: 'the transport writer cannot write the correction links',
  })
  groupCheck('T117', 'A9.1/2/4 code and state unchanged', ['A9'], [...A9_PROFILE_ROUTE_DIRS, A94_DIR, 'backend/src/modules/exchange-intent'], {
    ok: !(await writerCan('claims_exchange_profile_versions')) && !(await writerCan('claims_exchange_profile_events')),
    text: 'the A9.1 configuration rows are unchanged and the A9.2, A9.3 and A9.4 code is byte-identical; the transport writer cannot write A9.1',
  })
  groupCheck('T118', 'A7/A8/CRG unaffected', ['A7A8', 'A3', 'A1A2', 'A4', 'A5', 'A6', 'A67'], [...CRG_OWNER_DIRS, ...A6_OWNER_DIRS], {
    ok: preservation.grown.filter((t) => !allowedGrowth(t)).length === 0,
    text: `the A7/A8 financial and exception histories, the CRG rights, editions, scopes and receipts and every A1–A6.7 table keep every pre-run row; new rows appear only where this run's own fixtures write${preservation.grown.filter((t) => !allowedGrowth(t)).length ? ` — UNEXPECTED: ${preservation.grown.filter((t) => !allowedGrowth(t)).join(', ')}` : ''}`,
  })
  check('T119', 'Zero unexplained server 5xx', serverErrors === 0 && connectionResets === 0 && explainedServerErrors >= downAnswers.length,
    `${serverErrors} 5xx answers outside the deliberate outage (${explainedServerErrors} during it, each without raw detail), ${connectionResets} connection resets`)
  // Change 2.2 with safeguard 2: zero pg warnings from A9.6's own operations; any inherited one is kept verbatim with the
  // module that raised it and the evidence for that attribution. A warning with no such evidence fails.
  const ownWarnings = driverWarnings.filter((w) => !w.phase.startsWith('fixtures'))
  const inheritedHere = driverWarnings.filter((w) => w.phase.startsWith('fixtures'))
  const unexplainedHere = inheritedHere.filter((w) => w.phase !== 'fixtures: A5.7 recorder')
  const serverLogWarnings = pgWarnings(serverLogText())
  const warningLog = `a96-pg-warnings-${runId}.log`
  const warningLines = [
    `A9.6 — pg client warnings, run ${runId} (change 2.2, safeguard 2)`,
    `A9.6's own operations (requests, service, repository, harness) in this process: ${ownWarnings.length}; in the server log of this run: ${serverLogWarnings}`,
    ...ownWarnings.map((w) => `OWN [${w.phase}] ${w.message}`),
    ...inheritedHere.map((w) =>
      w.phase === 'fixtures: A5.7 recorder'
        ? `INHERITED [${w.phase}] ${w.message}\n    origin: A5.7 validation-run recorder (recordValidationRunInTransaction), open concern C-14\n    evidence: raised while this process ran only the A5.7 recorder for a fixture, before any A9.6 operation`
        : `UNEXPLAINED [${w.phase}] ${w.message}`,
    ),
    '',
  ]
  writeFileSync(warningLog, warningLines.join('\n'))
  check(
    'T120',
    'No pg client warnings (scope: change 2.2)',
    ownWarnings.length === 0 && unexplainedHere.length === 0 && serverLogWarnings === 0 && serverLogPath !== null,
    `${ownWarnings.length} pg client warnings from A9.6's own operations in this process and ${serverLogWarnings} in the server log; ${inheritedHere.length} inherited warning(s) in this process, each kept verbatim with its origin and evidence in backend/${warningLog}${unexplainedHere.length ? ` — ${unexplainedHere.length} WITHOUT EVIDENCE` : ''}; the nested regression's inherited warnings are kept and attributed in T126; none is suppressed or filtered`,
  )

  // ---------------------------------------------------------------- 13: final independent delivery (T121–T130)
  section('13 Final independent delivery: every check once with unit tests and typecheck, this run\'s own identity at the exact pushed HEAD, A9.5 invoked (nesting A9.4 -> … -> A1 and the CRG paths) with every nested FAIL kept and re-proved, the digest manifest, the comparable record, the NOT ESTABLISHED boundary, a PR without self-merge')
  warningPhase = 'completion'
  const unitAll = run('npm run test:unit')
  const unitOwn = run(`node --test ${UNIT_TESTS.map((file) => file.replace('backend/', '')).join(' ')}`)
  const typecheck = run('npm run typecheck')
  const printedIds = () => state.printed.map((line) => line.match(new RegExp(`^\\[${TAG.replace('.', '\\.')}\\] (T\\d{3}) `))?.[1]).filter((id): id is string => !!id)
  const expectedIds = (n: number) => Array.from({ length: n }, (_, i) => `T${String(i + 1).padStart(3, '0')}`)
  check(
    'T121',
    'T001–T130 executed once each',
    same(printedIds(), expectedIds(120)) && state.printed.filter((line) => /^\[A9\.6\] T\d{3} /.test(line)).every((line) => / \.{3,} (PASS|FAIL) - .{12,}/.test(line)) &&
      unitAll.ok && /ℹ fail 0/.test(unitAll.output) && unitOwn.ok && /ℹ fail 0/.test(unitOwn.output) && /ℹ pass \d+/.test(unitOwn.output) && typecheck.ok,
    `T001–T120 were each printed exactly once, in order, each with PASS or FAIL and its observed proof; T121–T130 follow, and the summary requires exactly 130 passing checks; backend unit suite ${(unitAll.output.match(/ℹ pass \d+/) ?? ['no count'])[0]}, ${(unitAll.output.match(/ℹ fail \d+/) ?? ['no count'])[0]}; the two A9.6 unit files ${(unitOwn.output.match(/ℹ pass \d+/) ?? ['no count'])[0]}, ${(unitOwn.output.match(/ℹ fail \d+/) ?? ['no count'])[0]}; typecheck ${typecheck.ok ? 'clean' : 'FAILED'}`,
  )
  const earlierRuns = readdirSync('.').filter((name) => /^a96-nested-a95-A96-\d{13}\.log$/.test(name)).map((name) => name.replace(/^a96-nested-a95-|\.log$/g, ''))
  const fixturesOfThisRun = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM claims WHERE id = ANY($1::uuid[]) AND created_at >= $2`, stagedClaims.map((c) => c.claimId), runStartedAt))[0].n
  const ciRun = process.env.GITHUB_RUN_ID ? `CI run ${process.env.GITHUB_RUN_ID} attempt ${process.env.GITHUB_RUN_ATTEMPT ?? '?'} job ${process.env.GITHUB_JOB ?? '?'}` : 'a local run (no CI run id)'
  check(
    'T122',
    'Two independent fresh CI runs',
    /^A96-\d{13}$/.test(runId) && !earlierRuns.includes(runId) && fixturesOfThisRun === stagedClaims.length,
    `run ${runId} (${ciRun}) used only fixtures, members and references it created itself (${fixturesOfThisRun} of ${stagedClaims.length} Claims created in this run), distinct from ${earlierRuns.length} earlier run(s) in this checkout; each official run is its own CI job on a fresh runner and database, and the compare job (E1–E8) requires two of them`,
  )
  const headNow = git('rev-parse HEAD')
  const originHead = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a96Branch}`])
  const atThisHead = originHead === headNow && headNow === headAtStart
  const TRACKING = `${a96Branch}...origin/${a96Branch}`
  const trackingNow = git('status -sb').split(/\r?\n/)[0]
  const dirtyNow = git('status --porcelain').split(/\r?\n/).filter(Boolean)
  check(
    'T123',
    'Both exact pushed HEAD',
    atThisHead && headNow.length === 40 && trackingNow === `## ${TRACKING}` && dirtyAtStart.length === 0 && dirtyNow.length === 0 && git('rev-parse origin/main') === originMain,
    `${trackingNow}; HEAD ${headNow.slice(0, 12)} ${atThisHead ? '=' : '≠'} origin/${a96Branch} from start to end; the tracked tree was clean at the start and is clean now (${dirtyNow.length} path(s)); origin/main unchanged`,
  )

  // The partial role's last use: removed now, because the nested suites each require that no SYNTHETIC_ role exists.
  await removeSyntheticRoles()
  const foreignSyntheticRoles = (await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_' } }, select: { code: true, createdAt: true } })).map((r) => `${r.code} (created ${r.createdAt.toISOString()})`)
  progress(foreignSyntheticRoles.length === 0 ? 'no SYNTHETIC_ role exists before the nested chain' : `SYNTHETIC_ role(s) left by another suite before the nested chain: ${foreignSyntheticRoles.join(', ')}`)
  await apiReady('the A9.5 and backward regression chain')
  const a95Chain = run(`npm run ${A95_SCRIPT}`)
  const a95Log = `a96-nested-a95-${runId}.log`
  writeFileSync(a95Log, a95Chain.output)
  await waitFor(databaseUp, 90_000)
  await apiReady('the checks after the regression chain')
  const a95Rows = suiteLines(a95Chain.output, 'A9.5')
  const a95Failing = a95Rows.filter((row) => row.verdict === 'FAIL').map((row) => row.id)
  const a95Summary = a95Chain.output.match(/\[A9\.5\] automated summary: (\d+)\/(\d+) PASS/)
  const a95Ran = a95Summary !== null && a95Rows.some((row) => row.id === 'T130') && !/\[A9\.5\] RUN ABORTED|\[A9\.5\] uncaught error|\[A9\.5\] INVALID RUN/.test(a95Chain.output)
  const a95Passing = a95Rows.filter((row) => row.verdict === 'PASS').length
  for (const text of a95Chain.output.split(/\r?\n/).filter((l) => /^\[A9\.5\] T\d{3} .* \.{3,} FAIL|RUN ABORTED|uncaught error|INVALID RUN/.test(l))) progress(`nested: ${text.slice(0, 300)}`)

  // A9.5 asserts facts about its own branch, and every suite it nests (A9.4 … A6.6 and the CRG paths) asserts facts about
  // its own: branch name and parity, allowlist, no new migration or table, its pushed HEAD, its PR. On A9.6 those
  // statements no longer hold by design, and each such failure propagates upward through every aggregate that nests it.
  // a96-nested.ts holds the written rule of every such suite and check (its category and the cause it names) and re-proves
  // that cause against THIS branch from the facts below. A failure with no rule is undocumented; a rule whose cause does
  // not hold here is unproved. Either fails T124 or T126, and no FAIL line is removed or relabelled.
  const a95Digests = new Map([...a95Chain.output.matchAll(/(a95-[a-z0-9-]+-A95-\d{13}\.log) ([0-9a-f]{64})/g)].map((m) => [m[1], m[2]]))
  const nested = nestedEntriesOf(a95Chain.output, (name) => (existsSync(name) ? readFileSync(name) : null), sha256Of)
  const liveTables = await dbTables()
  const nestedFacts = branchFactsOf(
    { gitArgs, gitOk: (args) => spawnSync('git', args, { encoding: 'utf8' }).status === 0 },
    {
      branch: a96Branch,
      moduleDir: MODULE_DIR,
      harnessDir: HARNESS_DIR,
      migrationDir: MIGRATION_DIR,
      ownTables: [ATTEMPTS, TEVENTS],
      priorTables: [INTENTS, OEVENTS],
      mergedPackages: { 'A9.5': { branch: a95Branch, register: A95_REGISTER_DOC, migrationDir: A95_MIGRATION_DIR } },
      a94Merge: A94_MERGE,
      ownPath,
      script: SCRIPT,
      permissions: PACKAGE.permissions,
      errors: PACKAGE.errors,
      auditActions: [AUDIT_ACTION],
      priorOwnerDirs: A9_OWNER_DIRS,
      // A9.2's service is read by its own route and by the approved consumers: the A9.3 service, the A9.4 and A9.5 owner
      // readers, and the A9.6 service (each through the A9.2 service, never its repository).
      routeServiceConsumers: [
        'backend/src/modules/claims-exchange-route/route.route.ts',
        'backend/src/modules/exchange-intent/exchange-intent.service.ts',
        'backend/src/modules/dubai-claim-mapping/map.owner-readers.ts',
        `${A95_DIR}/outbox.owner-readers.ts`,
        `${MODULE_DIR}/transport.service.ts`,
      ],
      // The four bundled A7 harnesses whose table patterns CRG-01's CRG-G08 reviews.
      crgBundledHarnesses: ['a7-evidence-classification', 'a7-evidence-gate', 'a7-evidence-case', 'a7-case-prerequisite'].map(
        (dir) => committedFiles(`backend/src/integration/${dir}`).find((p) => p.endsWith('.integration.ts')) ?? '',
      ),
    },
    {
      liveTables,
      appliedChecksumsMatch: checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length,
      v1CodingTables: liveTables.filter((t) => /^coding_release/.test(t)).length,
      referencingPrior: (
        await prisma.$queryRawUnsafe<{ t: string }[]>(
          `SELECT DISTINCT c.conrelid::regclass::text AS t FROM pg_constraint c WHERE c.contype = 'f' AND c.confrelid::regclass::text = ANY($1::text[]) AND NOT (c.conrelid::regclass::text = ANY($1::text[])) ORDER BY 1`,
          [INTENTS, OEVENTS],
        )
      ).map((r) => r.t),
    },
    { headNow, atThisHead, cleanAtStart: dirtyAtStart.length === 0 },
  )
  const prover = createProver(nested.entries, nestedFacts)
  const verdictOf = (e: NestedEntry) => (e.rule === null ? 'UNCATEGORIZED' : prover.proved(e) ? 'proved' : 'NOT PROVED')
  const a95Top = nested.entries.filter((e) => e.full.length === 1)
  const a95Undocumented = a95Failing.filter((id) => !RULES['A9.5']?.[id])
  const a95Unproved = a95Top.filter((e) => verdictOf(e) !== 'proved').map((e) => e.id)
  const a95Substantive = a95Rows.filter((row) => !RULES['A9.5']?.[row.id])
  const failedBefore124 = state.failed
  check(
    'T124',
    'Both runs 130/130 PASS',
    failedBefore124 === 0 && state.passed === 123 && a95Ran && a95Undocumented.length === 0 && a95Unproved.length === 0 && same(a95Top.map((e) => e.id), a95Failing) && Number(a95Summary?.[2]) === 130 &&
      Number(a95Summary?.[2]) - Number(a95Summary?.[1]) === a95Failing.length && a95Passing === 130 - a95Failing.length && a95Substantive.length > 0 && a95Substantive.every((row) => row.verdict === 'PASS'),
    !a95Ran
      ? 'the A9.5 suite did not complete'
      : a95Undocumented.length > 0
        ? `undocumented A9.5 failures: ${a95Undocumented.join(', ')}`
        : a95Unproved.length > 0
          ? `A9.5 failures whose cause is not re-proved on this branch: ${a95Unproved.join(', ')}`
          : `this run: ${state.passed} of the 123 checks before this one PASS, ${failedBefore124} FAIL; nested ${(a95Chain.output.match(/\[A9\.5\] automated summary: [^\n]*/) ?? ['no summary'])[0].replace('[A9.5] automated summary: ', 'A9.5 ')}: every one of its ${a95Substantive.length} checks outside its written rules PASS, and its ${a95Failing.length} failures (${a95Failing.join(', ') || 'none'}) are each a written branch, HEAD, scope or aggregate rule of A9.5 whose cause is re-proved on this branch; the second official run must show the same (E1–E8)`,
  )
  check(
    'T125',
    'Original nested regression logs retained',
    a95Ran && existsSync(a95Log) && sha256Of(readFileSync(a95Log)) === sha256Of(Buffer.from(a95Chain.output)) && nested.complete && nested.disagreeing.length === 0 && nested.compared > 0 && a95Digests.size >= 3,
    !nested.complete
      ? `a nested raw log was not named by its parent or did not match the digest its parent printed: ${nested.logs.filter((l) => !l.verified).map((l) => `${l.outer} ${l.name || '(none)'}`).join(', ')}`
      : nested.disagreeing.length > 0
        ? `nested lines a parent printed that are not in the child's log: ${nested.disagreeing.slice(0, 5).join(' | ')}`
        : `the A9.5 output is kept byte for byte in backend/${a95Log}; ${nested.logs.length} deeper raw logs (${nested.logs.map((l) => l.outer).join(', ')}) are each found through the digest their parent printed and match it; ${nested.compared} nested lines the parents printed each begin a line of the child's log`,
  )
  // The nested evidence: every original FAIL line of every level, verbatim, read from the raw log each parent ran and
  // judged, with its level, rule and re-proof; and every pg client warning in the nested logs, verbatim, with the suite in
  // whose output it appears (change 2.2, safeguard 2).
  const nestedEvidence = nested.entries
  const uncategorized = nestedEvidence.filter((e) => e.rule === null)
  const unproved = nestedEvidence.filter((e) => e.rule !== null && !prover.proved(e))
  const nestedTexts: { name: string; text: string }[] = [
    { name: a95Log, text: a95Chain.output },
    ...nested.logs.filter((l) => l.verified && existsSync(l.name)).map((l) => ({ name: l.name, text: readFileSync(l.name).toString('utf8') })),
  ]
  const nestedWarnings = nestedTexts.flatMap(({ name, text }) => {
    const lines = text.split(/\r?\n/)
    return lines.flatMap((line, i) => {
      if (!/Calling client\.query\(\) when the client is already executing a query/.test(line)) return []
      let origin = ''
      let context = ''
      for (let j = i - 1; j >= 0 && !origin; j -= 1) {
        const tag = lines[j].match(/^\[([A-Z][A-Z0-9.-]*)\] /)?.[1]
        if (tag) {
          origin = tag
          context = lines[j].slice(0, 160)
        }
      }
      return [{ name, line: i + 1, text: line, origin, context }]
    })
  })
  const unattributed = nestedWarnings.filter((w) => w.origin === '' || w.origin === TAG)
  const evidenceLog = `a96-nested-evidence-${runId}.log`
  const proofKinds = [...new Set(nestedEvidence.flatMap((e) => e.rule?.proofs ?? []))].sort()
  const evidenceText = [
    `A9.6 — nested regression evidence, run ${runId} at HEAD ${headNow}`,
    'Every original FAIL line of every nested level, verbatim, with the written rule of its own suite and check (category BRANCH | HEAD | SCOPE | AGGREGATE, and the cause it names) and whether that cause was re-proved on this branch.',
    'A cut line (its parent kept 300 characters) is proved through the same check of the same suite printed in full in another chain.',
    '',
    '== raw logs, each found through the digest its parent printed',
    `A9.5 ${a95Log} (this suite's own capture)`,
    ...nested.logs.map((l) => `${l.outer} ${l.name || '(not named by its parent)'} ${l.sha256 || '-'} ${l.verified ? 'digest verified' : 'NOT VERIFIED'}`),
    `${nested.compared} nested lines printed by the parents each begin a line of the child's log; disagreeing: ${nested.disagreeing.length}${nested.disagreeing.length ? ` (${nested.disagreeing.slice(0, 5).join(' | ')})` : ''}`,
    '',
    '== what each proof re-proves on this branch',
    ...proofKinds.map((kind) => `${kind}: ${PROOF_TEXT[kind as keyof typeof PROOF_TEXT]}`),
    '',
    '== branch facts',
    ...Object.entries(nestedFacts.checks).map(([name, ok]) => `${name}: ${ok}`),
    `tables outside main's migrations: ${nestedFacts.offMainTables.join(', ') || 'none'}; changed paths: ${nestedFacts.changedPaths.length}; outside the A9.6 allowlist: ${nestedFacts.outOfScope.length}`,
    '',
    '== inherited pg client warnings (change 2.2, safeguard 2): the original line verbatim, the suite in whose output it appears, and the evidence',
    ...nestedWarnings.flatMap((w) => [w.text, `    origin: ${w.origin || 'UNATTRIBUTED'}; evidence: ${w.name} line ${w.line}, after "${w.context}"`]),
    '',
    '== entries',
    ...nestedEvidence.flatMap((e) => [
      `[${e.rule?.category ?? 'UNCATEGORIZED'}] ${e.line}`,
      `    level: ${levelKey(e)} ${e.id}; rule: ${e.rule ? e.rule.proofs.join('+') : 'NONE'}${e.cut ? '; cut by its parent' : ''}; cause re-proved on this branch: ${verdictOf(e)}`,
    ]),
    '',
  ].join('\n')
  writeFileSync(evidenceLog, evidenceText)
  for (const id of a95Failing) if (RULES['A9.5']?.[id]) state.notApplicable += 1
  const categoryCounts = (['BRANCH', 'HEAD', 'SCOPE', 'AGGREGATE'] as const).map((c) => `${nestedEvidence.filter((e) => e.rule?.category === c).length} ${c}`).join(', ')
  const levels = new Set(nestedEvidence.map((e) => e.full[e.full.length - 1]))
  check(
    'T126',
    'Every nested FAIL classified with original line',
    a95Ran && nested.complete && a95Top.length === a95Failing.length && uncategorized.length === 0 && unproved.length === 0 && nestedEvidence.every((e) => evidenceText.includes(`[${e.rule?.category}] ${e.line}`)) &&
      unattributed.length === 0 && nestedWarnings.every((w) => evidenceText.includes(w.text)),
    uncategorized.length > 0
      ? `not a documented branch-only item of its level: ${uncategorized.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
      : unproved.length > 0
        ? `cause not re-proved on this branch: ${unproved.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
        : unattributed.length > 0
          ? `pg client warnings in the nested logs with no originating suite: ${unattributed.map((w) => `${w.name}:${w.line}`).join(', ').slice(0, 300)}`
          : `all ${nestedEvidence.length} original nested FAIL lines of ${levels.size} levels (A9.5 ${a95Top.length}; ${nestedEvidence.filter((e) => e.cut).length} cut by their parent) are kept verbatim in backend/${evidenceLog}; each is a written rule of its own suite and check (${categoryCounts}) whose cause is re-proved on this branch; ${nestedWarnings.length} inherited pg client warning(s) in the nested logs are kept verbatim there with their originating suite (${[...new Set(nestedWarnings.map((w) => w.origin))].join(', ') || 'none'}) and evidence`,
  )
  const registerLog = `a96-evidence-register-${runId}.log`
  const verdictRecord = state.printed.filter((line) => /^\[A9\.6\] T\d{3} /.test(line)).map((line) => `${line.match(/T\d{3}/)?.[0]} ${/ \.{3,} PASS/.test(line) ? 'PASS' : 'FAIL'}`)
  const verdictSha = sha256Of(Buffer.from(verdictRecord.join('\n'), 'utf8'))
  const ownLogs = [a95Log, evidenceLog, warningLog]
  const sources = [
    ...ownLogs.map((name) => ({ name, by: 'A9.6', expected: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' })),
    ...[...a95Digests.entries()].map(([name, sha]) => ({ name, by: 'A9.5', expected: sha })),
  ]
  const evidenceSources = sources.map((s) => ({ ...s, actual: existsSync(s.name) ? sha256Of(readFileSync(s.name)) : 'MISSING' }))
  const registerText = [
    `A9.6 — evidence source register, run ${runId} at HEAD ${headNow} (branch ${a96Branch}, tree ${treeOf(headNow)})`,
    `contract ${TRANSPORT_CONTRACT}; register ${REGISTER_DOC} SHA-256 ${sha256Of(Buffer.from(registerAtHead, 'utf8'))}`,
    `verdicts T001–T${String(verdictRecord.length).padStart(3, '0')}: ${verdictRecord.filter((v) => v.endsWith('PASS')).length} PASS, ${verdictRecord.filter((v) => v.endsWith('FAIL')).length} FAIL; SHA-256 ${verdictSha}`,
    `server log ${serverLogPath ?? 'NOT FOUND'}; ${ciRun}`,
    ...evidenceSources.map((s) => `${s.name}\tproduced by ${s.by}\tSHA-256 ${s.actual}${s.actual === s.expected ? '' : ` (expected ${s.expected})`}`),
    '',
  ].join('\n')
  writeFileSync(registerLog, registerText)
  const ownDigests = [...ownLogs, registerLog].map((name) => ({ name, sha: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' }))
  check(
    'T127',
    'SHA-256 manifest verifies every artifact',
    ownDigests.every((d) => d.sha !== 'MISSING') && sha256Of(Buffer.from(a95Chain.output)) === ownDigests[0].sha && sha256Of(Buffer.from(evidenceText)) === ownDigests[1].sha && sha256Of(Buffer.from(registerText)) === ownDigests[3].sha &&
      evidenceSources.every((s) => s.actual === s.expected && s.actual !== 'MISSING') && a95Digests.size >= 3 && evidenceSources.every((s) => registerText.includes(s.name)),
    `${ownDigests.map((d) => `backend/${d.name} ${d.sha}`).join('; ')}; each re-read from disk equals what this run wrote; all ${evidenceSources.length - ownLogs.length} logs A9.5 named with a digest are kept and match it; backend/${registerLog} lists all ${evidenceSources.length} sources`,
  )
  check(
    'T128',
    'E1–E8 cross-run comparison PASS',
    state.failed === 0 && verdictRecord.length === 126 && same(verdictRecord.map((v) => v.slice(0, 4)), expectedIds(126)) && verdictRecord.every((v) => v.endsWith('PASS')) && registerText.includes(verdictSha) && registerText.includes(headNow) && atThisHead,
    `this run's comparable record is written to backend/${registerLog}: HEAD ${headNow.slice(0, 12)}, tree, contract, the register digest and the verdict vector of T001–T126, written before T127 verifies that record's own digest (${verdictRecord.filter((v) => v.endsWith('PASS')).length} of ${verdictRecord.length} PASS; T127 ${state.failed === 0 ? 'PASS' : 'see above'}, SHA-256 ${verdictSha.slice(0, 12)}…); the CI compare job (E1–E8) compares it with the second official run's and requires 0 divergent verdicts`,
  )
  const systemHolds = ['EXTERNAL_CONFORMANCE_PENDING', 'RIGHTS_NOT_ESTABLISHED', 'PROFILE_UNUSABLE']
  const boundaryStatements = [
    'No HTTP, DNS, TLS, SOAP or payer endpoint; no credential, certificate or vault.',
    '`externalReceiptStatus` is `NOT_ESTABLISHED`; `transportAuthorized` is always false.',
  ]
  const finalAnswers = answers()
  check(
    'T129',
    'Production endpoint/rights remain NOT ESTABLISHED',
    systemHolds.includes(prodIntent.body?.holdReason) && systemHolds.includes(sandboxIntent.body?.holdReason) && dubaiAttemptsNow === 0 && finalAnswers.every((b) => b.externalReceiptStatus === 'NOT_ESTABLISHED' && b.transportAuthorized === false) &&
      boundaryStatements.every((s) => registerFlat.includes(s)) && EXTERNAL_RECEIPT_STATUS === 'NOT_ESTABLISHED',
    `C1's Dubai PRODUCTION and SANDBOX intents stay held by the system (${prodIntent.body?.holdReason}, ${sandboxIntent.body?.holdReason}); no Dubai attempt exists; every one of the ${finalAnswers.length} A9.6 answers names externalReceiptStatus NOT_ESTABLISHED and transportAuthorized false; the register keeps the endpoint, credential and receipt boundaries`,
  )
  const merged = gitOk(`merge-base --is-ancestor ${headNow} origin/main`)
  const branchMerges = gitArgs(['rev-list', '--merges', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)
  // T130: the pull request itself is proved, never assumed. GitHub's REST API must list exactly one open, non-draft,
  // unmerged PR from this branch into main of this repository whose head is this run's exact pushed HEAD, and
  // refs/pull/<n>/head on origin must agree. With no open PR the check FAILs as PENDING (a pre-PR execution claims no
  // PR); an unreadable API FAILs as NOT VERIFIED. This lookup is the harness's only non-loopback connection and is made
  // after T079 and T103 have judged this process's connections.
  type OpenPull = { number: number; state: string; draft?: boolean; merged_at: string | null; base: { ref: string; repo: { full_name: string } | null }; head: { ref: string; sha: string; repo: { full_name: string } | null } }
  const PR_REPO = 'sonamhussain/SBN-billing'
  const originUrl = git('remote get-url origin')
  const originIsRepo = originUrl === `https://github.com/${PR_REPO}` || originUrl === `https://github.com/${PR_REPO}.git`
  let openPulls: OpenPull[] | null = null
  let lookupProblem = ''
  // In CI the workflow passes its own read-only job token (SBN_GITHUB_TOKEN; contents and pull requests, read only). It
  // is sent to api.github.com only and never printed; without it the lookup is anonymous.
  const apiToken = process.env.SBN_GITHUB_TOKEN ?? ''
  const tokenUsed = apiToken.length > 0
  try {
    const query = `state=open&head=${encodeURIComponent(`${PR_REPO.split('/')[0]}:${a96Branch}`)}&per_page=100`
    const response = await fetch(`https://api.github.com/repos/${PR_REPO}/pulls?${query}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'sbn-regression-harness', 'x-github-api-version': '2022-11-28', ...(tokenUsed ? { authorization: `Bearer ${apiToken}` } : {}) },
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
        pull.head.ref === a96Branch && pull.head.repo?.full_name === PR_REPO ? '' : `head branch ${pull.head.repo?.full_name ?? '?'}:${pull.head.ref}`,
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
        ? `PR submission PENDING: GitHub lists no open pull request from ${a96Branch}; this is a pre-PR execution and claims no PR`
        : openPulls.length > 1
          ? `more than one open pull request from ${a96Branch}: ${openPulls.map((p) => `#${p.number}`).join(', ')}`
          : pullMismatches.length > 0
            ? `open PR #${pull?.number} does not match: ${pullMismatches.join('; ')}`
            : `open PR #${pull?.number} (not draft, unmerged) from ${a96Branch} into main of ${PR_REPO}; its head ${headNow.slice(0, 12)} is this run's exact pushed HEAD, per the API and refs/pull/${pull?.number}/head`
  check(
    'T130',
    'PR opened; no author self-merge',
    pullVerified && branchMerges.length === 0 && !merged && dirtyNow.length === 0 && registerFlat.includes('A10-RISK-01 stays OPEN. Self-merge is prohibited.'),
    `${pullStatus} (API read ${tokenUsed ? "with the CI job's read-only token" : 'anonymously'}); tree ${treeOf(headNow).slice(0, 12)}; this branch holds no merge commit and HEAD is not yet on main (${merged ? 'MERGED' : 'unmerged'}): it is never merged by its author; the register keeps A10-RISK-01 OPEN; formal owner acceptance is separate from this output`,
  )

  say(`\n[${TAG}] run ${runId} — HEAD ${git('rev-parse HEAD')}`)
  if (state.failures.length > 0) {
    say(`[${TAG}] ${state.failures.length} FAILED:`)
    for (const failure of state.failures) say(`          ${failure}`)
  }
  if (state.notApplicable > 0) say(`[${TAG}] ${state.notApplicable} nested item(s) reported N/A with an explicit reason (never a substantive check)`)
  say(`[${TAG}] automated summary: ${state.passed}/${state.passed + state.failed} PASS`)
  say(state.failed === 0 && state.passed === 130 ? `[${TAG}] A9.6 ENGINEERING ACCEPTANCE COMPLETE (engineering only; a synthetic observation is never a transmission, receipt or permission to send)` : `[${TAG}] A9.6 FINAL FAIL`)
  if (state.failed > 0 || state.passed !== 130) process.exitCode = 1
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
  .finally(() => Promise.all([prisma.$disconnect(), disconnectTransportWriter()]))
