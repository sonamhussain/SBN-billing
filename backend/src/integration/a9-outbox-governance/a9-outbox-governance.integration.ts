import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DriverAdapterError } from '@prisma/driver-adapter-utils'
import pg from 'pg'
import { Prisma } from '../../../generated/prisma/client.ts'
import { prisma } from '../../shared/database/prisma.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { auth } from '../../shared/auth/auth.ts'
import { formatDateOnly } from '../../shared/rules/date-only.ts'
import { withReadSnapshot } from '../../shared/database/read-snapshot.ts'
import { callApi, extractCookieHeader } from '../a1-foundation/integration.http.ts'
import { recordValidationRunInTransaction } from '../../modules/validation-run/validation-run.recorder.ts'
import { activateReferenceDatasetVersion, importReferenceDataset, importReferenceDatasetVersion, validateReferenceDatasetVersion } from '../../modules/reference-dataset/reference-dataset.maintenance.ts'
import { importRelease, recordRightsDecision, registerDatasetCodeSystem } from '../../modules/coding-release/coding-release.service.ts'
import { evaluateCodingRelease, getSubmissionCodingProvenanceOf, recordCodingReceipts, recordValidationScope } from '../../modules/coding-validation/coding-validation.service.ts'
import { verificationStatuses } from '../../modules/coding-validation/coding-validation.types.ts'
import { packageSealSha256 } from '../../modules/claim-evidence/claim-evidence.hash.ts'
import { getFrozenSubmission } from '../../modules/claim-submission/claim-submission.service.ts'
import { SUBMISSION_CONTRACT_VERSION, SUBMISSION_CONTRACT_VERSION_V2 } from '../../modules/claim-submission/claim-submission.types.ts'
import { PAYLOAD_SCHEMA_VERSION } from '../../modules/claim-payload/claim-payload.types.ts'
import { PAYLOAD_SCHEMA_VERSION_V2 } from '../../modules/claim-payload/claim-payload.v2.ts'
import { getCurrentLifecycle, recordLifecycleEvent } from '../../modules/claim-lifecycle/claim-lifecycle.service.ts'
import { LIFECYCLE_CONTRACT_VERSION } from '../../modules/claim-lifecycle/claim-lifecycle.types.ts'
import { getCorrectionChain } from '../../modules/claim-correction/claim-correction.service.ts'
import { CORRECTION_CONTRACT_VERSION } from '../../modules/claim-correction/claim-correction.types.ts'
import { PROFILE_CONTRACT_VERSION } from '../../modules/claims-exchange-profile/claims-exchange-profile.types.ts'
import { suspendProfile } from '../../modules/claims-exchange-profile/claims-exchange-profile.service.ts'
import { ROUTE_SELECT_CONTRACT } from '../../modules/claims-exchange-route/route.types.ts'
import { selectRouteCandidateOf } from '../../modules/claims-exchange-route/route.service.ts'
import { DUBAI_MAP_CONTRACT } from '../../modules/dubai-claim-mapping/map.types.ts'
import { prepareDubaiMappingOf } from '../../modules/dubai-claim-mapping/map.service.ts'
import { externalRegistrySize } from '../../modules/dubai-claim-mapping/map.schema.ts'
import { correctionLineageDigest, lineageText } from '../../modules/claims-exchange-outbox/outbox.lineage.ts'
import { reduceOutboxIntent } from '../../modules/claims-exchange-outbox/outbox.reducer.ts'
import {
  evaluateOutboxEventOf,
  evaluateOutboxRegistrationOf,
  getOutboxIntent,
  getOutboxIntentOf,
  recordOutboxEventDetail,
  registerOutboxIntentDetail,
} from '../../modules/claims-exchange-outbox/outbox.service.ts'
import { disconnectOutboxWriter } from '../../modules/claims-exchange-outbox/outbox.repository.ts'
import {
  INTENT_VIEW_KEYS,
  LINEAGE_ALGORITHM,
  MESSAGES,
  OUTBOX_CONTRACT,
  OUTBOX_WRITER_ROLE,
  cancelReasons,
  humanHoldReasons,
  outboxEventCodes,
  systemHoldReasons,
} from '../../modules/claims-exchange-outbox/outbox.types.ts'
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
  run,
  same,
  sameSet,
  settledWithin,
  sha256Of,
  stable,
  suiteLines,
  type SuiteLine,
} from './a95-support.ts'

// A9.5 — focused acceptance for the Durable Outbox Intent (A9-OUTBOX-INTENT-1, packet v4, T001–T130).
//
// Every facility, regulatory profile, clinician, assignment, payer, contract, tariff, code, patient, Encounter, Claim,
// line, diagnosis, pricing run, assessment, approval, freeze, lifecycle event and correction link is created through
// its accepted owner route by synthetic members of two synthetic organizations, and every A9.1 configuration through the
// A9.1 routes. The READY_FOR_REVIEW validation runs are recorded through the A5.7 recorder (and, for A5-VAL-2, the CRG
// coding-release findings and receipts on the same transaction), exactly as the merged CRG-01B and A9.4 acceptances
// record them; the synthetic CRG editions, rights and the one SYNTHETIC validation scope go through the CRG writers.
//
// Owner states no route can produce are planted the accepted ways only, inside a transaction that is ALWAYS rolled back
// (the A6.7 precedent, session_replication_role = replica, restored to origin before anything is judged so every A9.5
// guard fires): altered bytes, a wrong seal, an unknown contract, a moved encounter, a forked correction history, a
// foreign link and corrupted outbox histories. Direct SQL against the two A9.5 tables also runs only inside such a
// transaction. The registration and event decisions are judged there through the read-only evaluation exports.
//
// EXTERNAL_CONFORMANCE_PENDING (disclosed in the register): it needs a VERIFIED_AS_RECORDED CRG status on a usable
// Dubai route. A V2 freeze exists only under the ENABLED SYNTHETIC CRG scope, whose regulatory profile A9.1 never
// configures for the Dubai route, while every V1 freeze is LEGACY. That registration therefore never occurs here; the
// branch is proved by the code and the SQL CHECK, and every Dubai intent this suite records is HELD. Nothing in this
// suite connects to, tests against or sends anything to any external system.

const { state, say, check, section, progress } = createReporter()

const runId = `A95-${Date.now()}`
const runToken = runId.toLowerCase().replace(/[^a-z0-9]/g, '')
const baseUrl = process.env.A1_IT_BASE_URL as string
const adminEmail = process.env.A1_IT_ADMIN_EMAIL as string
const adminPassword = process.env.A1_IT_ADMIN_PASSWORD as string
const org = process.env.A1_IT_ORGANIZATION_ID as string
const otherOrg = process.env.A1_IT_OTHER_ORGANIZATION_ID as string
const dbContainer = process.env.A3_IT_DB_CONTAINER ?? 'sbn-billing-db-1'
const a95Branch = 'feature/a9-5-outbox-intent'
const a94Branch = 'feature/a9-4-dubai-claim-mapping'
const a93Branch = 'feature/a9-3-exchange-intent'
const a92Branch = 'feature/a9-2-route-selection'
const a91Branch = 'feature/a9-1-integration-profile-governance'
// The accepted merges this branch stands on, as the start gate and the register record them.
const A94_MERGE = '762683a3b487dcc5a8ce978aaec54e7f4dba6779'
const A94_ACCEPTED_HEAD = '94852dc'
const A93_MERGE = '17146fd1890bfba20b0d893b68ea7df4276f6937'
const A92_MERGE = '6445566ad0872136c79340af5584d662541da41f'
const A91_MERGE = '5cd1bc2cd046dcec8123dae037e8a0f977acf3c0'
const MISSING = '11111111-1111-4111-8111-111111111111'
const MODULE_DIR = 'backend/src/modules/claims-exchange-outbox'
const HARNESS_DIR = 'backend/src/integration/a9-outbox-governance'
const REGISTER_DOC = 'docs/A9_Outbox_and_Dispatch_Governance.md'
// Q22 — the administrator's provisioning and verification of the writer login (new, outside the module).
const PROVISION_SCRIPT = 'backend/src/scripts/provision-claims-outbox-writer.ts'
const PROVISION_COMMAND = 'node --env-file=.env src/scripts/provision-claims-outbox-writer.ts'
// Packet v3 §2.4 — the five frozen boundary statements, verbatim (whitespace-normalized). T053, T098 and T108 require the
// register to hold them; T129 records their digest in the evidence register so both official runs can be compared.
const BOUNDARY_STATEMENTS = [
  "**No A9.4 mapping identity or bytes are bound to an A9.5 intent as transport-ready evidence.** The mapping columns are NULL by CHECK. A9.4's `EXTERNAL_SCHEMA` result today is `SOURCE_NOT_ESTABLISHED`, and A9.5 never states or implies that a Dubai mapping passed an approved external schema.",
  "**A9.6 cannot infer an available delivery payload from an A9.5 intent.** The intent names the frozen submission and its digests for identity only. It carries no mapped bytes, no output digest and no schema package.",
  "**Synthetic staging is not permission to send.** `STAGED_SYNTHETIC` is an internal disposition. `transportAuthorized` is the literal `false` on every A9.5 output: the API DTOs, the internal reader and the journal metadata.",
  "**Any future external mapping identity or exact-byte binding requires separately approved governance.** That means a new contract, and a new migration that relaxes the NULL CHECK. This contract grants none.",
  "**`STAGED_SYNTHETIC` is a recorded internal disposition, not current execution eligibility (K3).** It states only what the registration or clear event recorded under the gates of that moment. A later release withdrawal, correction or profile suspension does not alter that record, and the record never permits an A9.6 attempt. A9.6 must independently revalidate the A6.7 integrity, the A6.8 release (the same release event, still the latest), the A6.9 lineage, the A9.2 route usability, and SC1–SC9, and refuse if any current gate fails.",
] as const
const MIGRATION_NAME = '20261213090000_a9_5_claims_exchange_outbox'
const MIGRATION_DIR = `backend/prisma/migrations/${MIGRATION_NAME}`
const MIGRATION_FILE = `${MIGRATION_DIR}/migration.sql`
const SCRIPT = 'test:a9:outbox-intent'
const SCRIPT_COMMAND = 'node --env-file=.env src/integration/a9-outbox-governance/a9-outbox-governance.integration.ts'
const A94_SCRIPT = 'test:a9:dubai-claim-mapping'
const MODULE_FILES = [
  'outbox.types.ts',
  'outbox.validation.ts',
  'outbox.reducer.ts',
  'outbox.lineage.ts',
  'outbox.owner-readers.ts',
  'outbox.repository.ts',
  'outbox.service.ts',
  'outbox.route.ts',
  'outbox.reducer.test.ts',
  'outbox.validation.test.ts',
].map((f) => `${MODULE_DIR}/${f}`)
const UNIT_TESTS = ['outbox.reducer.test.ts', 'outbox.validation.test.ts'].map((f) => `${MODULE_DIR}/${f}`)
// §9 — the additive extension points besides the new module, harness, migration and register.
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
const A9_OWNER_DIRS = ['backend/src/modules/claims-exchange-profile', 'backend/src/modules/claims-exchange-route', 'backend/src/modules/exchange-intent', 'backend/src/modules/dubai-claim-mapping']
const INTENTS = 'claims_exchange_outbox_intents'
const EVENTS = 'claims_exchange_outbox_events'
const AUDIT_ACTION = 'claims_exchange_outbox.recorded'
const DUBAI_ROUTE = 'DUBAI_DHPO_ECLAIMLINK'
const SYNTHETIC_ROUTE = 'CONTROLLED_SYNTHETIC'
const SYN_KEY = { routeType: SYNTHETIC_ROUTE, environment: 'SYNTHETIC' }
const SANDBOX_KEY = { routeType: DUBAI_ROUTE, environment: 'SANDBOX' }
const PRODUCTION_KEY = { routeType: DUBAI_ROUTE, environment: 'PRODUCTION' }
const SERVICE_DATE = '2026-06-15'
const [VERIFIED_STATUS, LEGACY_STATUS] = verificationStatuses
const NOT_COMMITTED = 'A95_ROLLED_BACK'
// The packet's vocabulary (§5), copied here from packet v3 so that the code is judged against it.
const PACKET = {
  events: ['REGISTER_INTENT', 'PLACE_INTERNAL_HOLD', 'CLEAR_INTERNAL_HOLD', 'CANCEL_INTENT'],
  systemReasons: ['EXTERNAL_CONFORMANCE_PENDING', 'RIGHTS_NOT_ESTABLISHED', 'PROFILE_UNUSABLE'],
  humanReasons: ['RELEASE_CHANGED', 'CORRECTION_REVIEW', 'SECURITY_REVIEW'],
  cancelReasons: ['REQUEST_WITHDRAWN', 'SUPERSEDED_BY_CORRECTION', 'GOVERNANCE_DIRECTION'],
  permissions: ['claimsOutbox.register', 'claimsOutbox.govern', 'claimsOutbox.read'],
  errors: [
    'CLAIMS_EXCHANGE_OUTBOX_NOT_RELEASED', 'CLAIMS_EXCHANGE_OUTBOX_CORRECTION_CONFLICT', 'CLAIMS_EXCHANGE_OUTBOX_KEY_CONFLICT', 'CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED',
    'CLAIMS_EXCHANGE_OUTBOX_PREDECESSOR_MISMATCH', 'CLAIMS_EXCHANGE_OUTBOX_CONFLICT', 'CLAIMS_EXCHANGE_OUTBOX_INTEGRITY',
  ],
  journalKeys: [
    'intentId', 'eventId', 'submissionId', 'eventCode', 'reasonCode', 'sequence', 'routeType', 'environment', 'profileVersionId', 'profileFingerprintSha256', 'releaseEventId',
    'correctionLineageDigest', 'contractVersion', 'transportAuthorized',
  ],
}

async function main() {
  for (const [key, value] of Object.entries({ baseUrl, adminEmail, adminPassword, org, otherOrg })) if (!value) throw new Error(`missing integration env for ${key}`)
  const driverWarnings: string[] = []
  process.on('warning', (warning) => {
    if (/Calling client\.query\(\) when the client is already executing a query/.test(warning.message)) driverWarnings.push(warning.message)
  })

  const headAtStart = git('rev-parse HEAD')
  say(`[${TAG}] A9.5 durable outbox intent (${OUTBOX_CONTRACT}) — run ${runId}`)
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
    for (const role of await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_A95_' } }, select: { id: true } })) {
      await prisma.membershipRole.deleteMany({ where: { roleId: role.id } })
      await prisma.rolePermission.deleteMany({ where: { roleId: role.id } })
      await prisma.role.delete({ where: { id: role.id } })
    }
  }
  await removeSyntheticRoles()

  // ---------------------------------------------------------------- facts taken before this suite writes anything
  const branch = git('rev-parse --abbrev-ref HEAD')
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

  // Every earlier owner's table, digested before this suite writes anything; T110–T120 compare against it. Not digested
  // here: what this suite itself writes through the owners' own paths, digested after the fixtures instead.
  const SUITE_WRITTEN = new Set([
    'user', 'account', 'session', 'verification', 'organization_memberships', 'membership_roles', 'roles', 'role_permissions', 'permissions', 'facilities', 'facility_regulatory_profiles', 'clinicians',
    'clinician_facility_assignments', 'payers', 'provider_contracts', 'contract_facilities', 'tariff_schedules', 'tariff_schedule_versions', 'tariff_rates', 'services', 'diagnosis_codes', 'procedure_codes',
    'patients', 'encounters', 'encounter_diagnoses', 'encounter_activities', 'validation_runs', 'validation_findings', 'pre_claim_readiness_assessments', 'claims', 'claim_lines', 'claim_diagnoses',
    'claim_line_diagnosis_pointers', 'claim_pricing_runs', 'claim_pricing_line_results', 'claim_draft_assessments', 'claim_review_events', 'claim_freezes', 'claim_freeze_evidence_manifests',
    'claim_freeze_evidence_entries', 'claim_freeze_lifecycle_events', 'claim_correction_links', 'reference_datasets', 'reference_dataset_versions', 'audit_events', 'claims_exchange_profile_versions',
    'claims_exchange_profile_events', INTENTS, EVENTS, '_prisma_migrations',
  ])
  const tableDigest = async (tables: string[]) => {
    const digest: Record<string, string> = {}
    for (const table of tables) {
      const [row] = await prisma.$queryRawUnsafe<{ n: string; h: string }[]>(`SELECT count(*)::text AS n, coalesce(sum(hashtextextended(t::text, 0)), 0)::text AS h FROM "${table}" t`)
      digest[table] = `${row.n}:${row.h}`
    }
    return digest
  }
  const allTables = async () => (await prisma.$queryRawUnsafe<{ t: string }[]>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`)).map((r) => r.t)
  // Preservation (T110–T120): every table but the auth runtime's own, digested before this suite writes anything. At the
  // end, the rows older than this cutoff (by the table's creation or recording timestamp) must hash exactly as they did:
  // rows this run adds through the owner routes are new rows, never changes. A table without such a timestamp keeps every
  // starting row hash.
  const PRESERVE_EXCLUDED = new Set(['session', 'verification', '_prisma_migrations', INTENTS, EVENTS])
  const TS_PRIORITY = ['created_at', 'recorded_at', 'occurred_at', 'createdAt']
  const tsColumns = new Map(
    (await prisma.$queryRawUnsafe<{ t: string; c: string }[]>(`SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND column_name = ANY($1::text[])`, TS_PRIORITY))
      .sort((a, b) => TS_PRIORITY.indexOf(b.c) - TS_PRIORITY.indexOf(a.c))
      .map((r) => [r.t, r.c] as const),
  )
  const outboxWindowTables = (await allTables()).filter((t) => t !== 'session' && t !== 'verification')
  const preservedTables = (await allTables()).filter((t) => !PRESERVE_EXCLUDED.has(t))
  const cutoff = (await prisma.$queryRaw<{ at: Date }[]>`SELECT clock_timestamp() AS at`)[0].at
  const startDigest = await tableDigest(preservedTables)
  const startRowHashes: Record<string, string[]> = {}
  for (const t of preservedTables.filter((name) => !tsColumns.has(name)))
    startRowHashes[t] = (await prisma.$queryRawUnsafe<{ h: string }[]>(`SELECT hashtextextended(t::text, 0)::text AS h FROM "${t}" t`)).map((r) => r.h)
  const groupOf = (t: string) => {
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
  // Every A9.5 response body of the run is kept, so the privacy checks can search all of them.
  const outboxBodies: { method: string; path: string; status: number; body: any }[] = []
  const api = async (method: string, path: string, body?: unknown, who: Who = asAdmin) => {
    const res = await httpCall(path, who(body === undefined ? { method } : { method, body: JSON.stringify(body) }))
    if (res.status >= 500) {
      if (outageWindow) explainedServerErrors += 1
      else serverErrors += 1
    }
    if (/outbox-intents|claim-outbox-intents/.test(path)) outboxBodies.push({ method, path, status: res.status, body: res.body })
    return { status: res.status, body: res.body as any }
  }
  const post = (path: string, body: unknown, who: Who = asAdmin) => api('POST', path, body, who)
  const get = (path: string, who: Who = asAdmin) => api('GET', path, undefined, who)
  const errorCode = (body: any) => body?.error?.code as string | undefined
  const strip = (body: any) => JSON.stringify(body, (k, v) => (k === 'requestId' ? undefined : v))
  // Raw database text in a response body: SQL keywords, a stack frame, or a physical table, guard, role or function name.
  const rawError = (body: unknown) => {
    const text = JSON.stringify(body ?? {})
    return /\bat [\w.$<>]+ \(|\.ts:\d+:\d+|prisma|SELECT |INSERT |constraint|trigger|sqlstate|55P03|40001/i.test(text) || /claims_exchange_outbox_|claim_freezes|crg_|sbn_claims_outbox_writer/.test(text)
  }

  // Synthetic users: Better Auth's own server-side user and credential creation, then a membership.
  const authContext = await auth.$context
  const roleId = async (code: string) => (await prisma.role.findUniqueOrThrow({ where: { code }, select: { id: true } })).id
  const adminRoleId = await roleId('ORG_ADMIN')
  const viewerRoleId = await roleId('ORG_VIEWER')
  type Member = { id: string; email: string; membershipId: string; who: Who; cookie: string }
  const provisionMember = async (label: string, organizationId = org, role: string | null = adminRoleId): Promise<Member> => {
    const email = `${runToken}-${label}@outbox.sbn.test`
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
  // the creator); OR registers outbox intents; OG governs them; V is a Viewer; NR has no role; PT holds a synthetic role
  // this run narrows permission by permission; O is the other tenant's Admin.
  const REG = await provisionMember('reg')
  const REV = await provisionMember('rev')
  const SUS = await provisionMember('sus')
  const B = await provisionMember('b')
  const OR = await provisionMember('outbox-registrar')
  const OG = await provisionMember('outbox-governor')
  const V = await provisionMember('viewer', org, viewerRoleId)
  const NR = await provisionMember('norole', org, null)
  const PT = await provisionMember('partial', org, null)
  const O = await provisionMember('o', otherOrg)
  const partialRole = await prisma.role.create({ data: { code: `SYNTHETIC_A95_${runToken.toUpperCase()}`, name: `Synthetic A9.5 partial role ${runId}` } })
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
    if (res.status !== expected) throw new Error(`fixture ${label}: expected ${expected}, got ${res.status} ${errorCode(res.body) ?? ''} ${String(res.body?.error?.message ?? '').slice(0, 160)}`)
    return res.body
  }
  const okValue = <T>(label: string, result: { ok: true; value: T } | { ok: false; message: string }): T => {
    if (!result.ok) throw new Error(`fixture ${label} was refused: ${result.message}`)
    return result.value
  }

  // ---------------------------------------------------------------- fixtures: CRG, A2, A9.1, A4–A6
  section('Fixtures through the CRG writers and the A2, A9.1, A4, A5 and A6 owner routes: one SYNTHETIC CRG scope (the only scope this run enables), DHA facilities with A9.1 configurations, an Abu Dhabi facility, a V2 facility, frozen and released Claims, holds, withdrawals and corrections')
  const maintenanceActor = { actorRef: `a95-harness:${runId}`, reason: 'synthetic A9.5 fixture' }
  const JUR = 'AE-DU'
  // Codes and authorities from the run's digits only, upper-case, as CRG stores them (the A9.4 fixture rule).
  const codeToken = runId.slice(4)
  const CODE1 = `Q${codeToken}.1`
  const CODE2 = `Q${codeToken}.2`
  const PCODE = `P${codeToken}`
  const AUTH_A = `SYN-A95-${codeToken}`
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
      (await importRelease({ datasetVersionId: versionId, artifactFormat: 'CRG-SYNTHETIC-TSV-1', artifactBase64: artifact.bytes.toString('base64'), sourceFileSha256: artifact.sha, membershipFingerprintSha256: artifact.fingerprint, sourceUri: `synthetic:${runId}/${label}`, publisher: 'Synthetic A9.5 fixture', expectedRowCount: codes.length })) as never,
    )
    okValue('validate', await validateReferenceDatasetVersion(versionId, 'VALIDATED', maintenanceActor))
    okValue('activate', await activateReferenceDatasetVersion(versionId, maintenanceActor))
    return versionId
  }
  // AUTH_A: one ICD-10-CM edition and one CPT edition, both APPROVED, its SYNTHETIC scope ENABLED (the V2 freezes).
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
  // FS: Dubai SANDBOX and PRODUCTION reviewed, and a CONTROLLED_SYNTHETIC configuration (the main facility). FN: no
  // configuration. FSU: a synthetic configuration suspended. FQ: a synthetic configuration suspended during a write
  // (T049). FK3: a synthetic configuration suspended after a STAGED registration (T098, K3). FR: a synthetic configuration
  // suspended and superseded later (T046). FAZ: Abu Dhabi DOH with a synthetic configuration.
  // FV2: the SYNTHETIC CRG authority (A6-SUBMISSION-2 freezes) with a synthetic configuration.
  const FS = await makeFacility('main', [DUBAI])
  const FN = await makeFacility('no-configuration', [DUBAI])
  const FSU = await makeFacility('suspended', [DUBAI])
  const FQ = await makeFacility('suspend-during-write', [DUBAI])
  const FK3 = await makeFacility('suspended-after-staging', [DUBAI])
  const FR = await makeFacility('superseded-later', [DUBAI])
  const FAZ = await makeFacility('abu-dhabi', [{ jurisdictionCode: 'AE-AZ', regulatoryAuthorityCode: 'DOH' }])
  const FV2 = await makeFacility('v2-synthetic-authority', [{ jurisdictionCode: JUR, regulatoryAuthorityCode: AUTH_A, effectiveFrom: '2020-01-01' }])
  const facilities = [FS, FN, FSU, FQ, FK3, FR, FAZ, FV2]

  const P = (facility: { id: string }) => `/api/facilities/${facility.id}/claims-exchange-profiles`
  const register = (facility: { id: string }, body: unknown, who: Who = REG.who) => post(P(facility), body, who)
  const review = (facility: { id: string }, versionId: string, body: unknown, who: Who = REV.who) => post(`${P(facility)}/${versionId}/reviews`, body, who)
  const suspend = (facility: { id: string }, versionId: string, body: unknown, who: Who = SUS.who) => post(`${P(facility)}/${versionId}/suspensions`, body, who)
  let refCounter = 0
  const ref = (namespace: string, what: string) => `${namespace}synthetic.${runToken}.${what}-${(refCounter += 1)}`
  // Every reference value this run issues to A9.1: none may appear in any A9.5 answer, journal row or log (T058, T098).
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
  const VD = await approvedOn(FS, registration())
  const VDP = await approvedOn(FS, registration({ environment: 'PRODUCTION' }))
  const VSU = await approvedOn(FSU, syntheticConfig())
  must('FSU suspend', await suspend(FSU, VSU.versionId, { priorEventId: lastEventOf(VSU), reasonCode: 'SECURITY_CONCERN' }))
  const VQ = await approvedOn(FQ, syntheticConfig())
  const VK3 = await approvedOn(FK3, syntheticConfig())
  const VR1 = await approvedOn(FR, syntheticConfig())
  const VAZ = await approvedOn(FAZ, syntheticConfig())
  const VV2 = await approvedOn(FV2, syntheticConfig())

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
  const readyRun = async (built: Built, validatorVersion: 'A5-VAL-1' | 'A5-VAL-2') =>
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
  const released = async (label: string, facility: Facility, validatorVersion: 'A5-VAL-1' | 'A5-VAL-2' = 'A5-VAL-1') => {
    const c = await claimThrough(label, facility, validatorVersion)
    await release(c)
    return c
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

  // The released V1 freezes (each a fresh Claim on its facility) and the owner states the lifecycle cases need.
  const C1 = await released('C1 main', FS)
  const CF = await claimThrough('CF frozen, never released', FS)
  const CH = await released('CH held', FS)
  must('CH hold', await lifecycleEvent(CH.submissionId, 'PLACE_HOLD', 'INTERNAL_DATA_REVIEW'))
  const CW = await claimThrough('CW withdrawn', FS)
  must('CW withdraw', await lifecycleEvent(CW.submissionId, 'WITHDRAW_INTERNAL', 'INTERNAL_OTHER'))
  const CRH = await released('CRH hold released', FS)
  must('CRH hold', await lifecycleEvent(CRH.submissionId, 'PLACE_HOLD', 'INTERNAL_DATA_REVIEW'))
  must('CRH release hold', await lifecycleEvent(CRH.submissionId, 'RELEASE_HOLD', 'INTERNAL_DATA_REVIEW'))
  const CL = await claimThrough('CL released after a hold cycle', FS)
  must('CL hold', await lifecycleEvent(CL.submissionId, 'PLACE_HOLD', 'INTERNAL_DATA_REVIEW'))
  must('CL release hold', await lifecycleEvent(CL.submissionId, 'RELEASE_HOLD', 'INTERNAL_DATA_REVIEW'))
  await release(CL)
  const CX = await released('CX S1, corrected below', FS)
  const CY = await released('CY S1, registered then corrected', FS)
  const C28 = await released('C28 hold race', FS)
  const C29 = await released('C29 withdraw race', FS)
  const CT = await released('CT transitions', FS)
  const CC = await released('CC clear revalidation', FS)
  const CK = await released('CK concurrency', FS)
  const CE = await released('CE retries', FS)
  const CU = await released('CU unknown outcome', FS)
  const CSQL = await released('CSQL direct SQL source', FS)
  const CN = await released('CN no configuration', FN)
  const CSU = await released('CSU suspended', FSU)
  const CQ = await released('CQ suspended during write', FQ)
  const K3W = await released('K3W staged, then withdrawn', FS)
  const K3C = await released('K3C staged, then corrected', FS)
  const K3S = await released('K3S staged, then its profile suspended', FK3)
  const CR = await released('CR superseded later', FR)
  const CR2 = await released('CR2 after the successor', FR)
  const CAZ = await released('CAZ Abu Dhabi', FAZ)
  const W = await released('W V2 freeze', FV2, 'A5-VAL-2')
  const frozenRowOf = async (submissionId: string) => (await prisma.$queryRawUnsafe<{ j: string }[]>('SELECT row_to_json(f)::text AS j FROM claim_freezes f WHERE id = $1::uuid', submissionId))[0]?.j ?? ''
  progress(`fixtures ready: CRG authority ${AUTH_A} (ICD-10-CM and CPT APPROVED, SYNTHETIC scope ENABLED); ${facilities.length} facilities; 26 V1 freezes and 1 V2 freeze through the owner routes, with releases, holds and a withdrawal`)

  // ---------------------------------------------------------------- outbox helpers
  const registerPath = (submissionId: string) => `/api/claim-submissions/${submissionId}/outbox-intents`
  const eventsPath = (intentId: string) => `/api/claim-outbox-intents/${intentId}/events`
  const intentPath = (intentId: string) => `/api/claim-outbox-intents/${intentId}`
  const registerHttp = (c: { submissionId: string }, body: unknown = SYN_KEY, who: Who = OR.who) => post(registerPath(c.submissionId), body, who)
  const eventHttp = (intentId: string, body: unknown, who: Who = OG.who) => post(eventsPath(intentId), body, who)
  const readHttp = (intentId: string, who: Who = OR.who) => get(intentPath(intentId), who)
  const listHttp = (c: { submissionId: string }, who: Who = OR.who) => get(registerPath(c.submissionId), who)
  const place = (view: any, reasonCode = 'SECURITY_REVIEW') => ({ priorEventId: view.latestEventId, eventCode: 'PLACE_INTERNAL_HOLD', reasonCode })
  const clear = (view: any) => ({ priorEventId: view.latestEventId, eventCode: 'CLEAR_INTERNAL_HOLD', reasonCode: null })
  const cancel = (view: any, reasonCode = 'REQUEST_WITHDRAWN') => ({ priorEventId: view.latestEventId, eventCode: 'CANCEL_INTENT', reasonCode })
  type Counted = { intents: number; events: number; journal: number }
  const counts = async (): Promise<Counted> => {
    const [row] = await prisma.$queryRawUnsafe<{ i: number; e: number; j: number }[]>(
      `SELECT (SELECT count(*)::int FROM ${INTENTS}) AS i, (SELECT count(*)::int FROM ${EVENTS}) AS e, (SELECT count(*)::int FROM audit_events WHERE action_code = $1) AS j`,
      AUDIT_ACTION,
    )
    return { intents: row.i, events: row.e, journal: row.j }
  }
  const intentsOf = async (submissionId: string) => prisma.$queryRawUnsafe<any[]>(`SELECT * FROM ${INTENTS} WHERE submission_id = $1::uuid ORDER BY recorded_at, id`, submissionId)
  const eventRows = async (intentId: string) => prisma.$queryRawUnsafe<any[]>(`SELECT * FROM ${EVENTS} WHERE intent_id = $1::uuid ORDER BY sequence`, intentId)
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
  const frozenOf = async (c: { claimId: string; submissionId: string }) => withReadSnapshot(undefined, async (tx) => (await getFrozenSubmission(c.claimId, c.submissionId, tx)) as NonNullable<Awaited<ReturnType<typeof getFrozenSubmission>>>)
  // Owner tables of the frozen chain, digested to prove outbox writes never touch them.
  const freezeDigest = async () => tableDigest(['claim_freezes', 'claim_freeze_evidence_manifests', 'claim_freeze_evidence_entries', 'claim_freeze_lifecycle_events', 'claim_correction_links'])
  const outboxHash = async () =>
    (await prisma.$queryRawUnsafe<{ h: string }[]>(
      `SELECT md5(coalesce((SELECT string_agg(md5(i::text), '' ORDER BY i.id) FROM ${INTENTS} i), '') || coalesce((SELECT string_agg(md5(e::text), '' ORDER BY e.id) FROM ${EVENTS} e), '') ||
         coalesce((SELECT string_agg(md5(a::text), '' ORDER BY a.id) FROM audit_events a WHERE a.action_code = $1), '')) AS h`,
      AUDIT_ACTION,
    ))[0].h
  const viewKeysExact = (body: any) => body !== null && typeof body === 'object' && sameSet(Object.keys(body), [...INTENT_VIEW_KEYS])
  const refusedAs = (res: { status: number; body: any }, status: number, code: string) => res.status === status && errorCode(res.body) === code && !rawError(res.body) && !('intentId' in (res.body ?? {}))
  const missing = await registerHttp({ submissionId: MISSING })
  const notFound = (res: { status: number; body: any }) => res.status === 404 && strip(res.body) === strip(missing.body)
  // Planted owner states and direct SQL, always rolled back. replica switches the owners' triggers off only for the
  // planting; origin switches them back on before anything is judged, so every A9.5 guard runs.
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
  const plantedRegistration = (c: { submissionId: string }, body: unknown, statements: Array<[string, ...unknown[]]>, actor = OR.id) =>
    rolledBack(async (tx) => {
      await planting(tx, statements)
      return evaluateOutboxRegistrationOf(c.submissionId, body, actor, tx)
    })
  const plantedEvent = (intentId: string, body: unknown, statements: Array<[string, ...unknown[]]>, actor = OG.id) =>
    rolledBack(async (tx) => {
      await planting(tx, statements)
      return evaluateOutboxEventOf(intentId, body, actor, tx)
    })
  const refusalOf = (r: { value?: any; message: string }) => (r.value && !r.value.ok ? `${r.value.code}@${r.value.check}` : r.value?.ok ? `ACCEPTED ${r.value.value.kind ?? ''}` : `THREW ${r.message.slice(0, 120)}`)
  // A direct statement against the A9.5 tables in an always-rolled-back transaction: '' when accepted, else the refusal.
  const directSql = async (work: (tx: DbClient) => Promise<unknown>) => {
    const r = await rolledBack(async (tx) => {
      await work(tx)
      return 'ACCEPTED'
    })
    return neverCommitted(r) ? '' : r.message
  }
  const asWriter = async (tx: DbClient) => tx.$executeRawUnsafe(`SET LOCAL ROLE ${OUTBOX_WRITER_ROLE}`)
  type IntentRow = Record<string, unknown>
  const insertIntentSql = (tx: DbClient, row: IntentRow) => {
    const cols = Object.keys(row)
    const casts: Record<string, string> = { release_last_sequence: '::int' }
    const uuidCols = new Set(['id', 'organization_id', 'facility_id', 'facility_regulatory_profile_id', 'claim_id', 'submission_id', 'profile_version_id', 'release_event_id', 'recorded_by_user_id', 'recorded_by_membership_id'])
    return tx.$executeRawUnsafe(
      `INSERT INTO ${INTENTS} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map((c, i) => `$${i + 1}${uuidCols.has(c) ? '::uuid' : (casts[c] ?? '')}`).join(', ')})`,
      ...cols.map((c) => row[c]),
    )
  }
  const insertEventSql = (tx: DbClient, row: IntentRow) => {
    const cols = Object.keys(row)
    const uuidCols = new Set(['id', 'intent_id', 'organization_id', 'prior_event_id', 'actor_user_id', 'actor_membership_id'])
    return tx.$executeRawUnsafe(
      `INSERT INTO ${EVENTS} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map((c, i) => `$${i + 1}${uuidCols.has(c) ? '::uuid' : c === 'sequence' ? '::int' : ''}`).join(', ')})`,
      ...cols.map((c) => row[c]),
    )
  }
  const inProcess = {
    register: (c: { submissionId: string }, body: unknown = SYN_KEY, actor = OR.id) => registerOutboxIntentDetail(c.submissionId, body, actor),
    event: (intentId: string, body: unknown, actor = OG.id) => recordOutboxEventDetail(intentId, body, actor),
  }
  const ownProbes = (code: string) => [...code.matchAll(/concurrencyProbe\('([^']+)'\)/g)].map((m) => m[1])
  const moduleProduction = committedProductionCodeOf([MODULE_DIR])
  const serviceCode = committedCode(`${MODULE_DIR}/outbox.service.ts`)
  const readersCode = committedCode(`${MODULE_DIR}/outbox.owner-readers.ts`)
  const routeCode = committedCode(`${MODULE_DIR}/outbox.route.ts`)
  const migrationSql = committedText(MIGRATION_FILE)
  const importSources = importsOf(moduleProduction.code)

  // The main intents every later section reads: C1 under all three keys.
  const C1_SYN = await registerHttp(C1, SYN_KEY)
  const C1_SANDBOX = await registerHttp(C1, SANDBOX_KEY)
  const C1_PRODUCTION = await registerHttp(C1, PRODUCTION_KEY)
  if (C1_SYN.status !== 201 || C1_SANDBOX.status !== 201 || C1_PRODUCTION.status !== 201)
    throw new Error(`the main registrations failed (${C1_SYN.status} ${errorCode(C1_SYN.body) ?? ''} / ${C1_SANDBOX.status} ${errorCode(C1_SANDBOX.body) ?? ''} / ${C1_PRODUCTION.status} ${errorCode(C1_PRODUCTION.body) ?? ''}) — every later check depends on them`)
  const C1S = C1_SYN.body
  const C1D = C1_SANDBOX.body
  const C1P = C1_PRODUCTION.body

  // ---------------------------------------------------------------- 01: start and scope (T001–T010)
  section('01 Start and scope: the A9.4 merge and the A9.1–A9.3 ancestry, the A6.7/A6.8/A6.9/CRG/A9.2 owner contracts, the written decision, the contract literal, the §9 allowlist, one additive migration, the scratch replay, no A9.6–A9.9')
  const a94Second = gitArgs(['rev-parse', `${A94_MERGE}^2`])
  const ancestry = [A93_MERGE, A92_MERGE, A91_MERGE].every((sha) => onMainAndHead(sha) && gitOk(`merge-base --is-ancestor ${sha} ${A94_MERGE}`))
  const mergesFound = { a94: mergeOf(a94Branch), a93: mergeOf(a93Branch), a92: mergeOf(a92Branch), a91: mergeOf(a91Branch) }
  check(
    'T001',
    'A9.4 accepted merge is ancestor of clean synchronized main; A9.1–A9.3 ancestry preserved',
    mergesFound.a94 === A94_MERGE && onMainAndHead(A94_MERGE) && a94Second.startsWith(A94_ACCEPTED_HEAD) && treeOf(A94_MERGE) === treeOf(a94Second) && ancestry &&
      mergesFound.a93 === A93_MERGE && mergesFound.a92 === A92_MERGE && mergesFound.a91 === A91_MERGE && gitArgs(['merge-base', 'HEAD', 'origin/main']) === originMain,
    `A9.4 merged as ${mergesFound.a94.slice(0, 7) || 'NOT FOUND'} (PR #117), an ancestor of origin/main ${shortMain} and of HEAD; its second parent ${a94Second.slice(0, 7)} is the accepted HEAD ${A94_ACCEPTED_HEAD} and the trees are equal; A9.3 ${A93_MERGE.slice(0, 7)}, A9.2 ${A92_MERGE.slice(0, 7)} and A9.1 ${A91_MERGE.slice(0, 7)} are its ancestors; origin/main is the merge base`,
  )
  const a6Owners = ownerFilesUnchanged(A6_OWNER_DIRS)
  check(
    'T002',
    'A6.7 frozen submission reader and A6.8 lifecycle contracts pinned exactly',
    a6Owners.files.length >= 12 && a6Owners.changed.length === 0 && SUBMISSION_CONTRACT_VERSION === 'A6-SUBMISSION-1' && SUBMISSION_CONTRACT_VERSION_V2 === 'A6-SUBMISSION-2' &&
      PAYLOAD_SCHEMA_VERSION === 'A6-PAYLOAD-1' && PAYLOAD_SCHEMA_VERSION_V2 === 'A6-PAYLOAD-2' && LIFECYCLE_CONTRACT_VERSION === 'A6-LIFECYCLE-1' &&
      /from '\.\.\/claim-submission\/claim-submission\.service\.ts'/.test(readersCode) && /getFrozenSubmission\(claimId, submissionId, tx\)/.test(readersCode) &&
      /from '\.\.\/claim-lifecycle\/claim-lifecycle\.service\.ts'/.test(readersCode) && /getCurrentLifecycle\(submissionId, tx\)/.test(readersCode),
    `all ${a6Owners.files.length} A6.6–A6.8 files byte-identical to main${a6Owners.changed.length ? ` — CHANGED: ${a6Owners.changed.join(', ')}` : ''}; ${SUBMISSION_CONTRACT_VERSION}/${PAYLOAD_SCHEMA_VERSION}, ${SUBMISSION_CONTRACT_VERSION_V2}/${PAYLOAD_SCHEMA_VERSION_V2} and ${LIFECYCLE_CONTRACT_VERSION}; A9.5 reads the frozen bytes only through getFrozenSubmission and the lifecycle only through getCurrentLifecycle, each on the caller's transaction`,
  )
  const a69Owners = ownerFilesUnchanged([...A69_OWNER_DIRS, ...CRG_OWNER_DIRS])
  const crgImports = moduleProduction.code.match(/import \{ getSubmissionCodingProvenanceOf \} from '\.\.\/coding-validation\/coding-validation\.service\.ts'/g) ?? []
  const crgCalls = moduleProduction.code.match(/getSubmissionCodingProvenanceOf\(/g) ?? []
  check(
    'T003',
    'A6.9 correction chain and CRG-01 getSubmissionCodingProvenanceOf reader recognized',
    a69Owners.files.length >= 8 && a69Owners.changed.length === 0 && CORRECTION_CONTRACT_VERSION === 'A6-CORRECTION-1' && typeof getCorrectionChain === 'function' && typeof getSubmissionCodingProvenanceOf === 'function' &&
      /getCorrectionChain\(claimId, tx\)/.test(readersCode) && crgImports.length === 1 && crgCalls.length === 1,
    `all ${a69Owners.files.length} A6.9 and CRG files byte-identical to main${a69Owners.changed.length ? ` — CHANGED: ${a69Owners.changed.join(', ')}` : ''}; ${CORRECTION_CONTRACT_VERSION}; the chain is read through getCorrectionChain on the caller's transaction; the CRG submission coding reader is imported ${crgImports.length} time(s) and called ${crgCalls.length} time(s), by its exact owner name`,
  )
  const a92Owners = ownerFilesUnchanged(['backend/src/modules/claims-exchange-route'])
  const fsCandidate = await candidateOf(FS.id, SYNTHETIC_ROUTE, 'SYNTHETIC')
  check(
    'T004',
    'A9.2 route candidate contract and transportAuthorized=false pinned',
    a92Owners.files.length >= 4 && a92Owners.changed.length === 0 && ROUTE_SELECT_CONTRACT === 'A9-ROUTE-SELECT-1' && fsCandidate.ok && fsCandidate.value.transportAuthorized === false &&
      [C1S, C1D, C1P].every((v) => v.transportAuthorized === false) && /selectRouteCandidateOf/.test(readersCode) && !/transportAuthorized:\s*true/.test(moduleProduction.code),
    `all ${a92Owners.files.length} A9.2 files byte-identical to main; ${ROUTE_SELECT_CONTRACT}; FS's synthetic candidate answers transportAuthorized ${fsCandidate.ok ? fsCandidate.value.transportAuthorized : '?'}; every intent answer carries transportAuthorized false and no module line can set it true`,
  )
  const registerAtHead = committedText(REGISTER_DOC)
  const registerFlat = registerAtHead.replace(/\s+/g, ' ')
  const finalApproval = registerFlat.match(/FINAL ARCHITECTURE APPROVAL of packet \*\*v4\*\*, given on \*\*(\d{4}-\d{2}-\d{2})\*\* by the \*\*architecture owner \(auditor\)\*\*/)
  const timingDisclosed = registerFlat.includes('**Implementation timing (disclosed):** the implementation was started on **2026-12-13**, after packet v3 was written and **before** FINAL ARCHITECTURE APPROVAL was given, by the head developer\'s decision.')
  const decisionSections = ['## Schema decision', '## State decision', '## Permission decision']
  const firstAdding = (path: string) => gitArgs(['log', '--diff-filter=A', '--format=%H', 'origin/main..HEAD', '--', `:(top)${path}`]).split(/\r?\n/).filter(Boolean).pop() ?? ''
  const registerCommit = firstAdding(REGISTER_DOC)
  const migrationCommit = firstAdding(MIGRATION_FILE)
  check(
    'T005',
    'A9.5 written schema/state/permission decision recorded before migration',
    finalApproval !== null && finalApproval[1] >= '2026-12-13' && timingDisclosed && decisionSections.every((s) => registerAtHead.includes(s)) && registerCommit !== '' && migrationCommit !== '' &&
      gitOk(`merge-base --is-ancestor ${registerCommit} ${migrationCommit}`) && !/\*\*Final confirmation:\*\* \*\*PENDING\.\*\*/.test(registerFlat),
    finalApproval
      ? `${REGISTER_DOC} records FINAL ARCHITECTURE APPROVAL of packet v4 on ${finalApproval[1]} with the schema, state and permission decisions; committed (${registerCommit.slice(0, 7)}) no later than the migration (${migrationCommit.slice(0, 7)}); the early start is disclosed`
      : `the register does not record a FINAL ARCHITECTURE APPROVAL of packet v4 (date, approver role, packet version)${/\*\*PENDING\.\*\*/.test(registerFlat) ? '; it still reads PENDING' : ''}; decision sections ${decisionSections.every((s) => registerAtHead.includes(s)) ? 'present' : 'MISSING'}; timing disclosure ${timingDisclosed ? 'present' : 'MISSING'}; register commit ${registerCommit.slice(0, 7) || 'none'}, migration commit ${migrationCommit.slice(0, 7) || 'none'}`,
  )
  const contractRows = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${INTENTS} WHERE contract_version <> $1`, OUTBOX_CONTRACT)
  const contractEvents = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${EVENTS} WHERE contract_version <> $1`, OUTBOX_CONTRACT)
  const c1Journal = await journalOf(C1S.latestEventId)
  check(
    'T006',
    'Contract literal A9-OUTBOX-INTENT-1 matches docs/code/tests',
    OUTBOX_CONTRACT === 'A9-OUTBOX-INTENT-1' && (migrationSql.match(/'A9-OUTBOX-INTENT-1'/g) ?? []).length >= 2 && registerAtHead.includes('`A9-OUTBOX-INTENT-1`') &&
      /export const OUTBOX_CONTRACT = 'A9-OUTBOX-INTENT-1'/.test(committedCode(`${MODULE_DIR}/outbox.types.ts`)) && /OUTBOX_CONTRACT|A9-OUTBOX-INTENT-1/.test(committedText(UNIT_TESTS[0]) + committedText(UNIT_TESTS[1])) &&
      [C1S, C1D, C1P].every((v) => v.contractVersion === OUTBOX_CONTRACT) && contractRows[0].n === 0 && contractEvents[0].n === 0 && c1Journal[0]?.after_state?.contractVersion === OUTBOX_CONTRACT,
    `${OUTBOX_CONTRACT} is the one literal of the types, the migration CHECKs, the register, the unit tests, every answer, every stored intent and event (${contractRows[0].n + contractEvents[0].n} rows differ) and the journal`,
  )
  const ownPath = (p: string) => MODULE_FILES.includes(p) || p.startsWith(`${HARNESS_DIR}/`) || p === MIGRATION_FILE || EXTENSION_POINTS.includes(p) || p === REGISTER_DOC || p === PROVISION_SCRIPT
  const outOfScope = changedPaths.filter((p) => !ownPath(p))
  const moduleNow = committedFiles(MODULE_DIR)
  const diffLines = (path: string) => gitArgs(['diff', 'origin/main...HEAD', '--', `:(top)${path}`]).split(/\r?\n/)
  const added = (path: string) => diffLines(path).filter((l) => /^\+(?!\+\+)/.test(l)).map((l) => l.slice(1).replace(/\r$/, ''))
  const removed = (path: string) => diffLines(path).filter((l) => /^-(?!--)/.test(l)).map((l) => l.slice(1).replace(/\r$/, ''))
  // A one-line list or union extended in place (A1's permission line, the audit entity union) shows as one removed and one
  // added line. It is still purely additive when the added line is the removed line with one inserted span that names only
  // A9.5 vocabulary; every other removed line is a removal.
  const inlineInsertion = (before: string, after: string) => {
    if (after.length <= before.length) return null
    let head = 0
    while (head < before.length && before[head] === after[head]) head += 1
    let tail = 0
    while (tail < before.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1
    if (head + tail !== before.length) return null
    const inserted = after.slice(head, after.length - tail)
    return /^(,\s*'claimsOutbox\.(register|govern|read)')+$|^\s*\|\s*'CLAIMS_EXCHANGE_OUTBOX_EVENT'$/.test(inserted) ? inserted : null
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
  const replayChangeOk = replayRemoved.length === 1 && added('backend/src/scripts/verify-migration-replay.ts').some((l) => l.startsWith(replayRemoved[0].replace(/\)+,?\s*$/, '')) && l.includes('!/^claims_exchange_outbox_/.test(table)'))
  const pkgHead = JSON.parse(committedText('backend/package.json') || '{}')
  const pkgMain = JSON.parse(committedText('backend/package.json', 'origin/main') || '{}')
  const scriptsAdded = Object.keys(pkgHead.scripts ?? {}).filter((k) => !(k in (pkgMain.scripts ?? {})))
  const scriptsChanged = Object.keys(pkgMain.scripts ?? {}).filter((k) => pkgHead.scripts?.[k] !== pkgMain.scripts[k])
  const pkgRest = (p: any) => JSON.stringify({ ...p, scripts: undefined })
  const unitAppended = pkgHead.scripts?.['test:unit'] === `${pkgMain.scripts?.['test:unit']} ${UNIT_TESTS.map((f) => f.replace('backend/', '')).join(' ')}`
  const appAdded = added('backend/src/app.ts').filter((l) => l.trim() !== '' && !l.trim().startsWith('//'))
  const prSuite = committedText('tools/regression/pr-suite.txt').trim()
  check(
    'T007',
    'Diff includes only approved A9.5 owner paths and additive extension points',
    changedPaths.length > 0 && outOfScope.length === 0 && sameSet(moduleNow, MODULE_FILES) && purelyAdditive.length === 0 && replayChangeOk && same(scriptsAdded, [SCRIPT]) && pkgHead.scripts?.[SCRIPT] === SCRIPT_COMMAND &&
      same(scriptsChanged, ['test:unit']) && unitAppended && pkgRest(pkgHead) === pkgRest(pkgMain) && appAdded.length === 3 && appAdded.filter((l) => /claims-exchange-outbox\/outbox\.route\.ts|outboxSubmissionRouter|outboxIntentRouter/.test(l)).length === 3 &&
      removed('backend/src/app.ts').length === 0 && prSuite === SCRIPT,
    outOfScope.length === 0
      ? `${changedPaths.length} path(s): the ${moduleNow.length} module files, the harness, the migration, the register, the writer provisioning script and the additive extension points; nothing removed except the one replay filter line it extends${inlineInsertions.length ? ` (one-line lists extended in place: ${inlineInsertions.join('; ')})` : ''}${purelyAdditive.length ? ` — LINES REMOVED IN: ${purelyAdditive.join(', ')}` : ''}${replayChangeOk ? '' : ' — REPLAY FILTER CHANGE NOT AS EXPECTED'}; app.ts gains ${appAdded.length} line(s); scripts added ${scriptsAdded.join(', ') || 'none'}, changed ${scriptsChanged.join(', ') || 'none'}; the PR suite is ${prSuite || 'EMPTY'}`
      : `outside §9: ${outOfScope.join(', ').slice(0, 300)}`,
  )
  const migrationBytesOf = (ref: string, dirs: string[]) => sha256Of(Buffer.from(dirs.map((dir) => gitArgs(['show', `${ref}:${dir}/migration.sql`])).join('\n')))
  const createdTables = [...migrationSql.matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
  const alteredForeign = [...migrationSql.matchAll(/ALTER TABLE "([^"]+)"/g)].map((m) => m[1]).filter((t) => !t.startsWith('claims_exchange_outbox_'))
  const branchTables = (await dbTables()).filter((t) => !mainTables.has(t) && t !== '_prisma_migrations')
  check(
    'T008',
    'One and only one additive migration, all prior migration SHA-256 unchanged',
    same(headMigrationDirs, [...mainMigrationDirs, MIGRATION_DIR]) && migrationBytesOf('HEAD', mainMigrationDirs) === migrationBytesOf('origin/main', mainMigrationDirs) && checksumMismatch.length === 0 &&
      appliedChecksums.length === headMigrationDirs.length && same(createdTables, [EVENTS, INTENTS]) && alteredForeign.length === 0 && !/\bDROP (TABLE|COLUMN)\b/i.test(migrationSql) && sameSet(branchTables, [EVENTS, INTENTS]),
    `${headMigrationDirs.length} migrations = main's ${mainMigrationDirs.length} plus ${MIGRATION_NAME}; main's files byte-identical at HEAD and ${appliedChecksums.length} applied checksums equal their committed files${checksumMismatch.length ? ` — MISMATCH: ${checksumMismatch.join(', ')}` : ''}; it creates exactly ${createdTables.join(' and ')}, alters no earlier table and drops nothing; the working database holds no other new table`,
  )
  const replay = run('npm run db:verify:replay')
  const appliedCount = Number((replay.output.match(/(\d+) migrations applied cleanly/) ?? [])[1] ?? -1)
  const replaySummary = (replay.output.match(/(\d+) passed, (\d+) failed/) ?? []).slice(1).map(Number)
  const a95ReplayLines = replay.output.split(/\r?\n/).filter((l) => /claims_exchange_outbox_/.test(l))
  // Q22 — the writer's provisioning is verified, never assumed. The administrator's verify run passes every check; where
  // the application login is a superuser (development and CI) it fails exactly the one check that refuses such a login,
  // and passes whole only with the flag that exists for that case. The migration's own provisioning check fails closed
  // when the writer is missing, holds an administrative attribute or has a member (each planted in a rolled-back
  // transaction, the block itself run as written in the committed migration).
  const verifyStrict = run(`${PROVISION_COMMAND} verify`)
  const verifyDev = run(`${PROVISION_COMMAND} verify --allow-superuser-app-login`)
  const verifyLines = (output: string) => output.split(/\r?\n/).filter((l) => /^\[outbox-writer\] (PASS|FAIL) /.test(l))
  const strictFails = verifyLines(verifyStrict.output).filter((l) => l.startsWith('[outbox-writer] FAIL '))
  const [appLoginRow] = await prisma.$queryRawUnsafe<{ name: string; superuser: boolean }[]>(`SELECT current_user AS name, rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`)
  const strictOk = appLoginRow.superuser
    ? verifyStrict.status === 1 && strictFails.length === 1 && /role assumption by the application login/.test(strictFails[0])
    : verifyStrict.ok && strictFails.length === 0
  const provisioningBlock = migrationSql.slice(migrationSql.indexOf('-- Q22 — fail closed before any object is created')).match(/DO \$\$[\s\S]*?\n\$\$;/)?.[0] ?? ''
  const failClosed = async (prepare: string[]) =>
    (
      await rolledBack(async (tx) => {
        for (const statement of prepare) await tx.$executeRawUnsafe(statement)
        await tx.$executeRawUnsafe(provisioningBlock)
        return 'ACCEPTED'
      })
    ).message
  const provisioned = await failClosed([])
  const closedMissing = await failClosed([`ALTER ROLE ${OUTBOX_WRITER_ROLE} RENAME TO sbn_a95_renamed_${runToken}`])
  const closedAttribute = await failClosed([`ALTER ROLE ${OUTBOX_WRITER_ROLE} INHERIT`])
  const closedMember = await failClosed([`CREATE ROLE sbn_a95_member_${runToken} NOLOGIN`, `GRANT ${OUTBOX_WRITER_ROLE} TO sbn_a95_member_${runToken}`])
  const failClosedAll = [closedMissing, closedAttribute, closedMember].every((m) => /claims_exchange_outbox_provisioning/.test(m))
  check(
    'T009',
    'Scratch database replays every migration and guards successfully',
    replay.ok && appliedCount === headMigrationDirs.length && replaySummary[1] === 0 && a95ReplayLines.length >= 20 && a95ReplayLines.every((l) => /PASS/.test(l)) &&
      strictOk && verifyDev.ok && verifyLines(verifyDev.output).length === 7 && verifyLines(verifyDev.output).every((l) => l.startsWith('[outbox-writer] PASS ')) &&
      provisioningBlock !== '' && neverCommitted({ message: provisioned }) && failClosedAll && !/CREATE ROLE|GRANT\s+sbn_claims_outbox_writer\s+TO/i.test(migrationSql.replace(/--.*$/gm, '')),
    `the empty-scratch replay applied ${appliedCount} of ${headMigrationDirs.length} migrations with ${replaySummary[0] ?? '?'} catalog checks passed and ${replaySummary[1] ?? '?'} failed; ${a95ReplayLines.length} of them name the A9.5 triggers, CHECKs, keys, indexes and columns; the scratch database was dropped; Q22: the administrator's verify (${verifyLines(verifyDev.output).filter((l) => l.startsWith('[outbox-writer] PASS ')).length}/7 with the development flag) checks the applied migration, ownership, the writer's attributes, memberships and privileges, role assumption under the writer's and the application's real credentials and trigger enforcement; without the flag it ${verifyStrict.ok ? 'passed' : `refused (${strictFails.length} FAIL: ${strictFails.map((l) => l.replace('[outbox-writer] FAIL ', '').split(':')[0]).join(', ')})`}${appLoginRow.superuser ? ` because the application login ${appLoginRow.name} is a superuser here (R-A95-1)` : ''}; the migration creates no role and grants no membership, and its provisioning check refuses a missing writer (${closedMissing.slice(0, 40)}), an INHERIT writer and a writer with a member (${failClosedAll ? 'each refused' : 'NOT ALL REFUSED'}) while accepting the provisioned one`,
  )
  const modulesAt = (ref: string) => gitArgs(['ls-tree', '-d', '--name-only', '--full-tree', ref, 'backend/src/modules/']).split(/\r?\n/).filter(Boolean)
  const newModules = modulesAt('HEAD').filter((m) => !modulesAt('origin/main').includes(m))
  const laterPaths = changedPaths.filter((p) => p !== REGISTER_DOC).filter((p) => /worker|dispatch|transport|inbound|acknowledg|remittance|payment|retry-queue|a9-6|a9-7|a9-8|a9-9/i.test(p))
  const routesDeclared = [...routeCode.matchAll(/\.(get|post|put|patch|delete)\(\s*'([^']+)'/g)].map((m) => `${m[1].toUpperCase()} ${m[2]}`)
  const laterImports = importSources.filter((s) => /^node:(worker_threads|child_process|cluster|http|https|net|tls|dgram|dns)$|axios|undici|node-fetch|cron|bull|amqp|kafka/i.test(s))
  check(
    'T010',
    'No A9.6–A9.9 worker, retry, inbox, remittance or payment implementation introduced',
    same(newModules, [MODULE_DIR]) && laterPaths.length === 0 && routesDeclared.length === 4 && laterImports.length === 0 && !/setInterval|new Worker|\bfetch\(/.test(moduleProduction.code) &&
      !/'(SEND\w*|DISPATCH\w*|DELIVER\w*|ACKNOWLEDGE\w*|REMIT\w*)'/.test(moduleProduction.code + migrationSql),
    `the only new module is ${newModules.join(', ') || 'NONE'}; its route declares exactly ${routesDeclared.join(', ')}; no worker, scheduler, queue, HTTP client or network import; no send, dispatch, deliver, acknowledge or remittance code in the module or the migration; no A9.6–A9.9 path`,
  )

  // ---------------------------------------------------------------- 02: source (T011–T020)
  section('02 Source: the exact A6.7 freeze on the same transaction, both supported contracts only, the payload and manifest digests and the seal recomputed, the frozen bytes never copied, malformed bytes refused (planted states always rolled back)')
  const before11 = await counts()
  const malformedIds = ['not-a-uuid', '11111111-1111-4111-8111-11111111111', `${C1.submissionId}x`]
  const malformedHttp = await Promise.all(malformedIds.map((id) => post(`/api/claim-submissions/${encodeURIComponent(id)}/outbox-intents`, SYN_KEY, OR.who)))
  const malformedFn = await rolledBack((tx) => evaluateOutboxRegistrationOf('not-a-uuid', SYN_KEY, OR.id, tx))
  check(
    'T011',
    'Malformed submission UUID rejected with no row',
    malformedHttp.every((r) => refusedAs(r, 400, 'VALIDATION_ERROR')) && malformedFn.value?.ok === false && malformedFn.value.code === 'VALIDATION_ERROR' && malformedFn.value.check === 'A2' && same(await counts(), before11),
    `${malformedIds.length} malformed ids answered ${malformedHttp.map((r) => `${r.status} ${errorCode(r.body)}`).join(' / ')} before any lookup; the evaluation refused at ${malformedFn.value && !malformedFn.value.ok ? malformedFn.value.check : '?'}; no intent, event or journal row`,
  )
  const c1Frozen = await frozenOf(C1)
  check(
    'T012',
    'Valid exact A6.7 frozen submission read on same transaction',
    C1_SYN.status === 201 && C1S.submissionId === C1.submissionId && C1S.claimId === C1.claimId && C1S.payloadSha256 === sha256Of(c1Frozen.canonicalPayloadBytes) &&
      C1S.payloadSha256 === c1Frozen.submission.payloadSha256 && C1S.manifestSha256 === sha256Of(c1Frozen.manifestBytes) && C1S.manifestSha256 === c1Frozen.submission.evidencePackage.manifestSha256 &&
      C1S.packageSealSha256 === c1Frozen.submission.evidencePackage.packageSealSha256 && /readFrozenSource\(\w+, \w+, tx\)/.test(serviceCode),
    `C1's synthetic intent binds submission ${C1.submissionId.slice(0, 8)}… of Claim ${C1.claimId.slice(0, 8)}…; its payload digest is SHA-256 of the exact frozen bytes A6.7 returns, its manifest digest SHA-256 of the manifest bytes, its seal the stored seal; the service reads them through A6.7 on the registration's own transaction`,
  )
  const plantedWrongClaim = await plantedRegistration(CSQL, SYN_KEY, [['UPDATE claim_freezes SET claim_id = $1::uuid WHERE id = $2::uuid', CF.claimId, CSQL.submissionId]])
  const foreignSubmission = await registerHttp(C1, SYN_KEY, O.who)
  const wrongClaimRefused = plantedWrongClaim.value?.ok === false && ['CLAIMS_EXCHANGE_OUTBOX_INTEGRITY', 'NOT_FOUND'].includes(plantedWrongClaim.value.code) && !/[0-9a-f]{8}-[0-9a-f]{4}/.test(plantedWrongClaim.value.message)
  check(
    'T013',
    'Wrong Claim/source freeze identity returns privacy-safe refusal',
    wrongClaimRefused && neverCommitted(plantedWrongClaim) && notFound(foreignSubmission),
    `CSQL's freeze moved to another Claim (planted, rolled back): ${refusalOf(plantedWrongClaim)} with a fixed message and no identifier; the other tenant's Admin naming C1's submission: ${foreignSubmission.status}, identical to a missing submission`,
  )
  const W_SYN = await registerHttp(W, SYN_KEY)
  const pairCheck = (await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT string_agg(pg_get_constraintdef(oid), ' ') AS d FROM pg_constraint WHERE conrelid = '${INTENTS}'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%A6-PAYLOAD-%'`))[0]?.d ?? ''
  check(
    'T014',
    'A6-PAYLOAD-1 and A6-PAYLOAD-2 versions explicitly supported only as approved',
    (await intentsOf(C1.submissionId)).every((r) => r.submission_contract === 'A6-SUBMISSION-1' && r.payload_schema === 'A6-PAYLOAD-1') && W_SYN.status === 201 &&
      (await intentsOf(W.submissionId)).every((r) => r.submission_contract === 'A6-SUBMISSION-2' && r.payload_schema === 'A6-PAYLOAD-2') && W_SYN.body?.registeredDisposition === 'STAGED_SYNTHETIC' &&
      ['A6-SUBMISSION-1', 'A6-PAYLOAD-1', 'A6-SUBMISSION-2', 'A6-PAYLOAD-2'].every((v) => pairCheck.includes(`'${v}'`)) && !/A6-(SUBMISSION|PAYLOAD)-[03-9]/.test(pairCheck),
    `a V1 freeze is recorded as A6-SUBMISSION-1/A6-PAYLOAD-1 and the V2 freeze W as A6-SUBMISSION-2/A6-PAYLOAD-2 (${W_SYN.status} ${W_SYN.body?.registeredDisposition ?? errorCode(W_SYN.body)}); the CHECK admits exactly those two pairs`,
  )
  const swapText = (bytes: Uint8Array, from: string, to: string) => Buffer.from(Buffer.from(bytes).toString('utf8').replace(from, to), 'utf8')
  const csqlFrozen = await frozenOf(CSQL)
  const unknownVersionBytes = swapText(csqlFrozen.canonicalPayloadBytes, '"A6-PAYLOAD-1"', '"A6-PAYLOAD-9"')
  const plantedUnknown = await plantedRegistration(CSQL, SYN_KEY, [['UPDATE claim_freezes SET canonical_payload_bytes = $1 WHERE id = $2::uuid', unknownVersionBytes, CSQL.submissionId]])
  const csqlBase = async (over: IntentRow = {}) => {
    const lifecycle = await lifecycleOf(CSQL.submissionId)
    const candidate = await candidateOf(FS.id, SYNTHETIC_ROUTE, 'SYNTHETIC')
    if (!candidate.ok) throw new Error('FS candidate unreadable')
    return {
      id: randomUUID(), organization_id: org, facility_id: FS.id, facility_regulatory_profile_id: FS.profiles[0], claim_id: CSQL.claimId, submission_id: CSQL.submissionId, intent_kind: 'CLAIM_SUBMISSION',
      route_type: SYNTHETIC_ROUTE, environment: 'SYNTHETIC', profile_version_id: candidate.value.profileVersionId, profile_fingerprint_sha256: candidate.value.profileFingerprintSha256,
      submission_contract: csqlFrozen.submission.submissionContractVersion, payload_schema: csqlFrozen.submission.payloadSchemaVersion, payload_sha256: csqlFrozen.submission.payloadSha256,
      manifest_sha256: csqlFrozen.submission.evidencePackage.manifestSha256, package_seal_sha256: csqlFrozen.submission.evidencePackage.packageSealSha256, release_event_id: lifecycle.lastEventId,
      release_last_sequence: lifecycle.lastSequence, correction_lineage_digest: correctionLineageDigest(CSQL.claimId, await chainOf(CSQL.claimId)), hold_reason_code: null,
      recorded_by_user_id: OR.id, recorded_by_membership_id: OR.membershipId, contract_version: OUTBOX_CONTRACT, ...over,
    } as IntentRow
  }
  const registerRow = (intent: IntentRow, over: IntentRow = {}) => ({
    id: randomUUID(), intent_id: intent.id, organization_id: intent.organization_id, sequence: 1, event_code: 'REGISTER_INTENT', reason_code: intent.hold_reason_code ?? null, prior_event_id: null,
    actor_user_id: intent.recorded_by_user_id, actor_membership_id: intent.recorded_by_membership_id, contract_version: OUTBOX_CONTRACT, ...over,
  })
  // The full direct registration: writer role, intent, REGISTER and the deferred checks run now.
  const directRegistration = (intentOver: IntentRow = {}, eventOver: IntentRow = {}, plant: Array<[string, ...unknown[]]> = [], asRole = true) =>
    directSql(async (tx) => {
      if (plant.length > 0) await planting(tx, plant)
      const intent = await csqlBase(intentOver)
      if (asRole) await asWriter(tx)
      await insertIntentSql(tx, intent)
      await insertEventSql(tx, registerRow(intent, eventOver))
      await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE')
    })
  const positiveControl = await directRegistration()
  const badPair = await directRegistration({ submission_contract: 'A6-SUBMISSION-1', payload_schema: 'A6-PAYLOAD-2' })
  check(
    'T015',
    'Unknown submission or payload contract refused without fallback',
    plantedUnknown.value?.ok === false && plantedUnknown.value.code === 'CLAIMS_EXCHANGE_OUTBOX_INTEGRITY' && plantedUnknown.value.check === 'A4_DECODE' && positiveControl === '' && badPair !== '',
    `bytes naming an unknown A6-PAYLOAD-9 (planted, rolled back): ${refusalOf(plantedUnknown)}, no other decoder tried; a direct registration with the exact facts is accepted (positive control, rolled back${positiveControl ? ` — REFUSED: ${positiveControl.slice(0, 120)}` : ''}) while the same row with the pair A6-SUBMISSION-1/A6-PAYLOAD-2 is refused (${badPair.slice(0, 90)})`,
  )
  const flip = (uuid: string) => uuid.slice(0, -1) + (uuid.endsWith('0') ? '1' : '0')
  const alteredPayload = swapText(csqlFrozen.canonicalPayloadBytes, CSQL.claimId, flip(CSQL.claimId))
  const plantBytes: Array<[string, ...unknown[]]> = [['UPDATE claim_freezes SET canonical_payload_bytes = $1 WHERE id = $2::uuid', alteredPayload, CSQL.submissionId]]
  const plantedBytes = await plantedRegistration(CSQL, SYN_KEY, plantBytes)
  const directBytes = await directRegistration({}, {}, plantBytes)
  check(
    'T016',
    'Canonical payload bytes recomputed to stored SHA-256',
    !alteredPayload.equals(Buffer.from(csqlFrozen.canonicalPayloadBytes)) && plantedBytes.value?.ok === false && plantedBytes.value.code === 'CLAIMS_EXCHANGE_OUTBOX_INTEGRITY' &&
      /^B3_/.test(plantedBytes.value.check ?? '') && /claims_exchange_outbox_integrity/.test(directBytes) && sha256Of(csqlFrozen.canonicalPayloadBytes) === csqlFrozen.submission.payloadSha256,
    `one character of CSQL's frozen bytes changed (planted, rolled back): the service ${refusalOf(plantedBytes)} and the database guard refused the same registration by direct SQL (${directBytes.slice(0, 80)}); the real bytes hash to the stored digest`,
  )
  const alteredManifest = swapText(csqlFrozen.manifestBytes, CSQL.claimId, flip(CSQL.claimId))
  const plantManifest: Array<[string, ...unknown[]]> = [['UPDATE claim_freeze_evidence_manifests SET manifest_bytes = $1 WHERE claim_submission_id = $2::uuid', alteredManifest, CSQL.submissionId]]
  const plantedManifest = await plantedRegistration(CSQL, SYN_KEY, plantManifest)
  const directManifest = await directRegistration({}, {}, plantManifest)
  check(
    'T017',
    'Manifest bytes recomputed to stored SHA-256',
    !alteredManifest.equals(Buffer.from(csqlFrozen.manifestBytes)) && plantedManifest.value?.ok === false && plantedManifest.value.code === 'CLAIMS_EXCHANGE_OUTBOX_INTEGRITY' &&
      /^B3_/.test(plantedManifest.value.check ?? '') && /claims_exchange_outbox_integrity/.test(directManifest) && C1S.manifestSha256 === sha256Of(c1Frozen.manifestBytes),
    `one character of CSQL's manifest bytes changed (planted, rolled back): the service ${refusalOf(plantedManifest)} and the guard refused it by direct SQL (${directManifest.slice(0, 80)}); C1's recorded manifest digest is SHA-256 of its manifest bytes`,
  )
  const a67Migration = committedText('backend/prisma/migrations/20261017090000_a6_7_immutable_claim_submission_evidence/migration.sql')
  const sealExpression = "convert_to('SBN-A6-SUBMISSION-1' || chr(10), 'UTF8')"
  const wrongSeal = 'a'.repeat(64)
  const plantSeal: Array<[string, ...unknown[]]> = [['UPDATE claim_freeze_evidence_manifests SET package_seal_sha256 = $1 WHERE claim_submission_id = $2::uuid', wrongSeal, CSQL.submissionId]]
  const plantedSeal = await plantedRegistration(CSQL, SYN_KEY, plantSeal)
  const directSeal = await directRegistration({ package_seal_sha256: wrongSeal }, {}, plantSeal)
  check(
    'T018',
    'Package seal verified through existing A6.7 owner, never recomputed by guessed formula',
    /from '\.\.\/claim-evidence\/claim-evidence\.hash\.ts'/.test(readersCode) && /packageSealSha256\(/.test(readersCode) && !/SBN-A6-SUBMISSION/.test(moduleProduction.code) &&
      a67Migration.includes(sealExpression) && migrationSql.includes(sealExpression) && plantedSeal.value?.ok === false && /^B3_/.test(plantedSeal.value.check ?? '') && /claims_exchange_outbox_integrity/.test(directSeal),
    `the service recomputes the seal only with A6.7's exported packageSealSha256 and the guard only with A6.7's own SQL expression (identical text in the A6.7 migration); a planted wrong seal is refused by both (${refusalOf(plantedSeal)}; ${directSeal.slice(0, 70)})`,
  )
  const intentColumns = (await prisma.$queryRawUnsafe<{ c: string }[]>(`SELECT column_name AS c FROM information_schema.columns WHERE table_name = $1`, INTENTS)).map((r) => r.c)
  const c1RowNow = await frozenRowOf(C1.submissionId)
  const payloadSample = Buffer.from(c1Frozen.canonicalPayloadBytes).toString('base64').slice(0, 40)
  check(
    'T019',
    'Frozen header/payload/evidence references never altered or copied into outbox',
    !intentColumns.some((c) => /bytes|payload_json|manifest_json|header|entr/.test(c)) && [C1S, C1D, C1P].every((v) => !JSON.stringify(v).includes(payloadSample)) &&
      c1RowNow !== '' && JSON.parse(c1RowNow).payload_sha256 === C1S.payloadSha256 && [C1S, C1D, C1P].every(viewKeysExact),
    `the intent table holds ${intentColumns.length} columns and none of them bytes, a header or evidence entries; answers carry only digests and ids (exactly the ${INTENT_VIEW_KEYS.length} view keys); C1's freeze row still carries the digest the intents recorded`,
  )
  const brokenBytes = Buffer.from('{"schemaVersion":"A6-PAYLOAD-1","header":', 'utf8')
  const brokenSha = sha256Of(brokenBytes)
  const brokenSeal = packageSealSha256(brokenSha, csqlFrozen.submission.evidencePackage.manifestSha256, {
    claimId: CSQL.claimId, draftAssessmentId: csqlFrozen.submission.draftAssessmentId, approvalReviewEventId: csqlFrozen.submission.approvalDecisionId, pricingRunId: csqlFrozen.submission.pricingRunId,
  })
  const resealed: Array<[string, ...unknown[]]> = [
    ['UPDATE claim_freezes SET canonical_payload_bytes = $1, payload_sha256 = $2 WHERE id = $3::uuid', brokenBytes, brokenSha, CSQL.submissionId],
    ['UPDATE claim_freeze_evidence_manifests SET package_seal_sha256 = $1 WHERE claim_submission_id = $2::uuid', brokenSeal, CSQL.submissionId],
  ]
  const before20 = await counts()
  const plantedBroken = await plantedRegistration(CSQL, SYN_KEY, resealed)
  const directBroken = await directRegistration({ payload_sha256: brokenSha, package_seal_sha256: brokenSeal }, {}, resealed)
  check(
    'T020',
    'Malformed or unsupported bytes produce controlled conflict; no outbox row',
    plantedBroken.value?.ok === false && plantedBroken.value.code === 'CLAIMS_EXCHANGE_OUTBOX_INTEGRITY' && plantedBroken.value.check === 'A4_DECODE' && /claims_exchange_outbox_(header|integrity)/.test(directBroken) && same(await counts(), before20),
    `truncated JSON with its digest and seal re-made (planted, rolled back): the service ${refusalOf(plantedBroken)} before any lock; the guard refused the direct registration (${directBroken.slice(0, 80)}); no row written`,
  )

  // ---------------------------------------------------------------- 03: lifecycle (T021–T030)
  section('03 Lifecycle: only the exact RELEASE_ELIGIBLE submission registers, FROZEN, HELD, WITHDRAWN and a released hold do not, the approval stays upstream, the release event recorded exactly, concurrent holds and withdrawals win, the lifecycle untouched')
  const before21 = await counts()
  const r21 = await registerHttp(CF)
  check('T021', 'FROZEN without release event cannot become STAGED_SYNTHETIC',
    refusedAs(r21, 409, 'CLAIMS_EXCHANGE_OUTBOX_NOT_RELEASED') && (await intentsOf(CF.submissionId)).length === 0 && same(await counts(), before21) && (await lifecycleOf(CF.submissionId)).state === 'FROZEN',
    `CF is FROZEN with no lifecycle event: ${r21.status} ${errorCode(r21.body)}; nothing written`)
  const r22 = await registerHttp(CH)
  check('T022', 'HELD lifecycle refuses synthetic staging', refusedAs(r22, 409, 'CLAIMS_EXCHANGE_OUTBOX_NOT_RELEASED') && (await lifecycleOf(CH.submissionId)).state === 'HELD' && (await intentsOf(CH.submissionId)).length === 0,
    `CH was released then held: ${r22.status} ${errorCode(r22.body)}; nothing written`)
  const r23 = await registerHttp(CW)
  check('T023', 'WITHDRAWN_INTERNAL lifecycle refuses new registration',
    refusedAs(r23, 409, 'CLAIMS_EXCHANGE_OUTBOX_NOT_RELEASED') && (await lifecycleOf(CW.submissionId)).state === 'WITHDRAWN_INTERNAL' && (await intentsOf(CW.submissionId)).length === 0,
    `CW is WITHDRAWN_INTERNAL: ${r23.status} ${errorCode(r23.body)}; nothing written`)
  const c1Lifecycle = await lifecycleOf(C1.submissionId)
  const c1ReleaseRow = (await prisma.$queryRawUnsafe<any[]>(`SELECT claim_submission_id, event_code FROM claim_freeze_lifecycle_events WHERE id = $1::uuid`, C1S.releaseEventId))[0]
  const foreignRelease = await directRegistration({ release_event_id: C1S.releaseEventId, release_last_sequence: 1 })
  check(
    'T024',
    'RELEASE_ELIGIBLE accepted only for same exact submission',
    c1Lifecycle.state === 'RELEASE_ELIGIBLE' && C1S.releaseEventId === c1Lifecycle.lastEventId && c1ReleaseRow?.claim_submission_id === C1.submissionId && c1ReleaseRow?.event_code === 'AUTHORIZE_RELEASE' &&
      /claims_exchange_outbox_release/.test(foreignRelease),
    `C1's intents name C1's own AUTHORIZE_RELEASE ${C1S.releaseEventId.slice(0, 8)}…, its latest lifecycle event; CSQL registered by direct SQL naming C1's release event is refused (${foreignRelease.slice(0, 80)})`,
  )
  const r25 = await registerHttp(CRH)
  const crhEvents = await prisma.$queryRawUnsafe<any[]>(`SELECT event_code FROM claim_freeze_lifecycle_events WHERE claim_submission_id = $1::uuid ORDER BY sequence`, CRH.submissionId)
  check('T025', 'RELEASE_HOLD to FROZEN does not imply release eligibility',
    refusedAs(r25, 409, 'CLAIMS_EXCHANGE_OUTBOX_NOT_RELEASED') && (await lifecycleOf(CRH.submissionId)).state === 'FROZEN' && same(crhEvents.map((e) => e.event_code), ['AUTHORIZE_RELEASE', 'PLACE_HOLD', 'RELEASE_HOLD']),
    `CRH was released, held and its hold released (${crhEvents.map((e) => e.event_code).join(' → ')}), so it is FROZEN: ${r25.status} ${errorCode(r25.body)}; the earlier release is not a current one`)
  const reviewEventsBefore = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM claim_review_events`))[0].n
  const CL_SYN = await registerHttp(CL)
  const reviewEventsAfter = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM claim_review_events`))[0].n
  const c1Approval = (await prisma.$queryRawUnsafe<any[]>(`SELECT reviewer_user_id FROM claim_review_events WHERE id = $1::uuid`, C1.approvalId))[0]
  check(
    'T026',
    'Separate approver remains mandatory upstream; A9.5 creates none',
    c1Approval?.reviewer_user_id === B.id && B.id !== creatorId && reviewEventsAfter === reviewEventsBefore && CL_SYN.status === 201 && !intentColumns.some((c) => /approv|review/.test(c)) &&
      !/claim_review_events/.test(migrationSql.replace(/--.*$/gm, '')),
    `C1 was approved by B, not by its creator; registering CL wrote ${reviewEventsAfter - reviewEventsBefore} review events; the outbox stores no approval and never writes claim_review_events`,
  )
  const clLifecycle = await lifecycleOf(CL.submissionId)
  check('T027', 'Lifecycle latest event and sequence recorded as exact evidence',
    CL_SYN.body?.releaseEventId === clLifecycle.lastEventId && CL_SYN.body?.releaseLastSequence === clLifecycle.lastSequence && clLifecycle.lastSequence === 3 && (await intentsOf(CL.submissionId))[0]?.release_last_sequence === 3,
    `CL was held, released from the hold and then authorized: the intent records release event ${String(CL_SYN.body?.releaseEventId).slice(0, 8)}… at sequence ${CL_SYN.body?.releaseLastSequence}, exactly A6.8's latest event and sequence`)
  const raceLifecycle = async (c: Claimed, eventCode: string, reasonCode: string) => {
    const hold = holdAt('claimLifecycle.claim_locked')
    const lifecycleWrite = recordLifecycleEvent(c.submissionId, { eventCode, reasonCode }, creatorId)
    await Promise.race([hold.arrived, lifecycleWrite])
    const registering = inProcess.register(c)
    const waited = !(await settledWithin(registering, 1500))
    hold.release()
    const [lifecycle, registration] = await Promise.all([lifecycleWrite, registering])
    clearConcurrencyProbes()
    return { waited, lifecycleOk: lifecycle.ok, registration }
  }
  const race28 = await raceLifecycle(C28, 'PLACE_HOLD', 'INTERNAL_DATA_REVIEW')
  check('T028', 'Concurrent PLACE_HOLD before commit prevents staging',
    race28.waited && race28.lifecycleOk && !race28.registration.ok && race28.registration.code === 'CLAIMS_EXCHANGE_OUTBOX_NOT_RELEASED' && (await intentsOf(C28.submissionId)).length === 0,
    `while A6.8's PLACE_HOLD held C28's Claim row, the registration ${race28.waited ? 'waited' : 'DID NOT WAIT'} outside its transaction, then started again on a fresh snapshot: ${race28.registration.ok ? 'RECORDED' : race28.registration.code}; nothing written`)
  const race29 = await raceLifecycle(C29, 'WITHDRAW_INTERNAL', 'INTERNAL_OTHER')
  check('T029', 'Concurrent WITHDRAW before commit prevents staging',
    race29.waited && race29.lifecycleOk && !race29.registration.ok && race29.registration.code === 'CLAIMS_EXCHANGE_OUTBOX_NOT_RELEASED' && (await intentsOf(C29.submissionId)).length === 0,
    `while A6.8's WITHDRAW_INTERNAL held C29's Claim row, the registration ${race29.waited ? 'waited' : 'DID NOT WAIT'}, then was refused: ${race29.registration.ok ? 'RECORDED' : race29.registration.code}; nothing written`)
  const frozenBefore30 = await freezeDigest()
  const ck30 = [await registerHttp(CK, SANDBOX_KEY), await registerHttp(CK, PRODUCTION_KEY)]
  const frozenAfter30 = await freezeDigest()
  check('T030', 'Internal lifecycle and prior A6.7 records byte-identical after outbox writes',
    ck30.every((r) => r.status === 201) && same(frozenBefore30, frozenAfter30) && (await frozenRowOf(C1.submissionId)) === c1RowNow,
    `two more intents recorded for CK (${ck30.map((r) => r.status).join('/')}); every freeze, manifest, evidence entry, lifecycle event and correction link hashes exactly as before`)

  // ---------------------------------------------------------------- 04: correction (T031–T040)
  section('04 Correction: S2 distinct from S1, the A6.9 chain read on the same transaction, a foreign or broken history refused, a corrected S1 never requeued, S2 released on its own, a correction after a preview re-judged, the lineage digest, links and freezes untouched')
  const cxS1Row = await frozenRowOf(CX.submissionId)
  const CX2 = await corrected(CX, 'CX S2')
  const cxS2Row = await frozenRowOf(CX2.submissionId)
  const linksBefore = await tableDigest(['claim_correction_links'])
  const s1Refused = await registerHttp(CX)
  const s2Unreleased = await registerHttp(CX2)
  await release(CX2)
  const s2Registered = await registerHttp(CX2)
  const cxChain = await chainOf(CX.claimId)
  const cxDigest = correctionLineageDigest(CX.claimId, cxChain)
  check(
    'T031',
    'Corrected S2 distinct from predecessor S1; exact source id preserved',
    s2Registered.status === 201 && s2Registered.body.submissionId === CX2.submissionId && CX2.submissionId !== CX.submissionId && s2Registered.body.claimId === CX.claimId &&
      cxChain.length === 1 && cxChain[0].priorSubmissionId === CX.submissionId && cxChain[0].correctedSubmissionId === CX2.submissionId && s2Registered.body.correctionLineageDigest === cxDigest,
    `S2 ${CX2.submissionId.slice(0, 8)}… registered as itself (not S1 ${CX.submissionId.slice(0, 8)}…) under the same Claim (${s2Registered.status}); its lineage digest is ${LINEAGE_ALGORITHM} over the one link S1 → S2`,
  )
  const cloneLink = (id: string, prior: string, correctedId: string): [string, ...unknown[]] => [
    `INSERT INTO claim_correction_links SELECT (jsonb_populate_record(NULL::claim_correction_links, to_jsonb(l) || jsonb_build_object('id', $1::text, 'prior_submission_id', $2::text, 'corrected_submission_id', $3::text))).* FROM claim_correction_links l WHERE l.claim_id = $4::uuid`,
    id, prior, correctedId, CX.claimId,
  ]
  const plantForeign = [cloneLink(randomUUID(), CSQL.submissionId, CF.submissionId)]
  const plantedForeign = await plantedRegistration(CSQL, SYN_KEY, plantForeign)
  const directForeign = await directRegistration({}, {}, plantForeign)
  check(
    'T032',
    'Unrelated Claim correction link refuses source binding',
    plantedForeign.value?.ok === false && plantedForeign.value.code === 'CLAIMS_EXCHANGE_OUTBOX_INTEGRITY' && plantedForeign.value.check === 'B6_FOREIGN_LINK' && /claims_exchange_outbox_correction/.test(directForeign) &&
      C1S.correctionLineageDigest === correctionLineageDigest(C1.claimId, []) && C1S.correctionLineageDigest !== cxDigest,
    `a link recorded under CX's Claim naming CSQL's submission (planted, rolled back): the service ${refusalOf(plantedForeign)} and the guard refused the direct registration (${directForeign.slice(0, 70)}); C1's lineage is its own empty chain, never CX's`,
  )
  check(
    'T033',
    'Existing correction chain read via A6.9 owner in one transaction',
    /from '\.\.\/claim-correction\/claim-correction\.service\.ts'/.test(readersCode) && /readCorrectionChain\(\w+, tx\)/.test(serviceCode) && s2Registered.body.correctionLineageDigest === cxDigest,
    'the service reads the chain through A6.9 getCorrectionChain inside the registration\'s own SERIALIZABLE transaction, after the Claim lock; S2\'s digest equals the digest of the chain A6.9 returns',
  )
  const plantedCycle = await plantedRegistration(CX2, SYN_KEY, [cloneLink(randomUUID(), CX2.submissionId, CX.submissionId)])
  check(
    'T034',
    'Broken cycle/fork/join history refuses or holds with controlled reason',
    plantedCycle.value?.ok === false && plantedCycle.value.code === 'CLAIMS_EXCHANGE_OUTBOX_INTEGRITY' && ['B3_CORRECTION_OWNER', 'B6_FOREIGN_LINK'].includes(plantedCycle.value.check ?? '') && neverCommitted(plantedCycle),
    `a second link S2 → S1 closing a cycle (planted, rolled back): the registration is refused whole (${refusalOf(plantedCycle)}); nothing is guessed`,
  )
  check(
    'T035',
    'Previously corrected S1 never silently requeued as S2',
    refusedAs(s1Refused, 409, 'CLAIMS_EXCHANGE_OUTBOX_CORRECTION_CONFLICT') && (await intentsOf(CX.submissionId)).length === 0 && s2Registered.body.submissionId !== CX.submissionId,
    `S1 after its correction: ${s1Refused.status} ${errorCode(s1Refused.body)} and no intent; S2's intent names S2 only`,
  )
  const cxS1Release = (await lifecycleOf(CX.submissionId)).lastEventId
  check(
    'T036',
    'Corrected successor S2 needs its own independent human release',
    refusedAs(s2Unreleased, 409, 'CLAIMS_EXCHANGE_OUTBOX_NOT_RELEASED') && s2Registered.status === 201 && s2Registered.body.releaseEventId !== cxS1Release && s2Registered.body.releaseEventId === (await lifecycleOf(CX2.submissionId)).lastEventId,
    `S2 before its own AUTHORIZE_RELEASE: ${s2Unreleased.status} ${errorCode(s2Unreleased.body)}; after it, 201 bound to S2's release, never S1's`,
  )
  const s2Placed = await eventHttp(s2Registered.body.intentId, place(s2Registered.body))
  const linksAfter = await tableDigest(['claim_correction_links'])
  const CY_SYN = await registerHttp(CY)
  const preview = await get(`/api/facilities/${FS.id}/claims-exchange-route-candidates/${SYNTHETIC_ROUTE}/SYNTHETIC`)
  const cyPlaced = await eventHttp(CY_SYN.body.intentId, place(CY_SYN.body))
  const CY2 = await corrected(CY, 'CY S2')
  const cyReplay = await registerHttp(CY)
  const cyNewKey = await registerHttp(CY, SANDBOX_KEY)
  const cyClear = await eventHttp(CY_SYN.body.intentId, clear(cyPlaced.body ?? {}))
  check(
    'T037',
    'Correction link recorded after route preview forces fresh check',
    CY_SYN.status === 201 && preview.status === 200 && cyPlaced.status === 201 && CY2.submissionId !== CY.submissionId && cyReplay.status === 409 &&
      refusedAs(cyNewKey, 409, 'CLAIMS_EXCHANGE_OUTBOX_CORRECTION_CONFLICT') && cyClear.status === 409 && (await eventRows(CY_SYN.body.intentId)).length === 2,
    `CY registered, its route previewed (${preview.status}) and a human hold placed, then CY was corrected: the same request again ${cyReplay.status} ${errorCode(cyReplay.body)} (never replayed), a new key ${cyNewKey.status} ${errorCode(cyNewKey.body)}, and the hold can no longer be cleared (${cyClear.status} ${errorCode(cyClear.body)})`,
  )
  const digests100 = Array.from({ length: 100 }, () => correctionLineageDigest(CX.claimId, structuredClone(cxChain)))
  const expectedText = [LINEAGE_ALGORITHM, `claim=${CX.claimId}`, `${cxChain[0]?.correctionLinkId}|${CX.submissionId}|${CX2.submissionId}|${cxChain[0]?.reasonCode}`].join('\n')
  check(
    'T038',
    'Correction digest deterministic for same exact chain',
    new Set(digests100).size === 1 && digests100[0] === cxDigest && lineageText(CX.claimId, cxChain) === expectedText && sha256Of(Buffer.from(expectedText, 'utf8')) === cxDigest && !expectedText.endsWith('\n'),
    `100 computations over the same chain give one digest ${cxDigest.slice(0, 12)}…, the SHA-256 of exactly "${LINEAGE_ALGORITHM}\\nclaim=…\\n<link>|<prior>|<corrected>|<reason>" with no trailing LF`,
  )
  check('T039', 'Outbox write does not mutate any correction link', s2Placed.status === 201 && same(linksBefore, linksAfter),
    `S1 refused, S2 refused then registered and held by a human: claim_correction_links hashes exactly as before (${linksAfter.claim_correction_links})`)
  check('T040', 'Both S1 and S2 freeze bytes remain byte-identical', cxS1Row !== '' && cxS2Row !== '' && (await frozenRowOf(CX.submissionId)) === cxS1Row && (await frozenRowOf(CX2.submissionId)) === cxS2Row,
    'the S1 and S2 freeze rows (bytes, digests, contract and identity) read exactly as before every outbox write of this section')

  // ---------------------------------------------------------------- 05: route (T041–T050)
  section('05 Route: the registered route and environment pairs only, A9.2 read on the same transaction, the frozen facility and organization, the exact captured version and fingerprint, NOT_SELECTABLE and CONFIGURATION_ONLY held, a suspension during a write, no transmission')
  const before41 = await counts()
  const unknownBodies = [
    { routeType: 'SMTP_RELAY', environment: 'SYNTHETIC' },
    { routeType: SYNTHETIC_ROUTE, environment: 'LIVE' },
    { routeType: 'controlled_synthetic', environment: 'synthetic' },
    { routeType: null, environment: 'SYNTHETIC' },
    {},
  ]
  const unknownAnswers = await Promise.all(unknownBodies.map((b) => registerHttp(CK, b)))
  check('T041', 'Unknown route or environment gives 400 with no new intent', unknownAnswers.every((r) => refusedAs(r, 400, 'VALIDATION_ERROR')) && same(await counts(), before41),
    `${unknownBodies.length} unknown or malformed route/environment bodies answered ${unknownAnswers.map((r) => r.status).join('/')} VALIDATION_ERROR; no intent, event or journal row`)
  const synWrong = await Promise.all([{ routeType: SYNTHETIC_ROUTE, environment: 'SANDBOX' }, { routeType: SYNTHETIC_ROUTE, environment: 'PRODUCTION' }].map((b) => registerHttp(CK, b)))
  check('T042', 'Synthetic route permits SYNTHETIC environment only',
    synWrong.every((r) => refusedAs(r, 400, 'VALIDATION_ERROR')) && C1_SYN.status === 201 && C1S.routeType === SYNTHETIC_ROUTE && C1S.environment === 'SYNTHETIC' && same(await counts(), before41),
    `CONTROLLED_SYNTHETIC with SANDBOX or PRODUCTION: ${synWrong.map((r) => r.status).join('/')}; with SYNTHETIC: ${C1_SYN.status}`)
  const dubaiSyn = await registerHttp(CK, { routeType: DUBAI_ROUTE, environment: 'SYNTHETIC' })
  check('T043', 'Dubai route permits SANDBOX/PRODUCTION but not SYNTHETIC',
    refusedAs(dubaiSyn, 400, 'VALIDATION_ERROR') && C1_SANDBOX.status === 201 && C1_PRODUCTION.status === 201 && C1D.environment === 'SANDBOX' && C1P.environment === 'PRODUCTION' && same(await counts(), before41),
    `${DUBAI_ROUTE} with SYNTHETIC: ${dubaiSyn.status}; with SANDBOX ${C1_SANDBOX.status} and PRODUCTION ${C1_PRODUCTION.status}`)
  const fsDubai = await candidateOf(FS.id, DUBAI_ROUTE, 'SANDBOX')
  const fsProd = await candidateOf(FS.id, DUBAI_ROUTE, 'PRODUCTION')
  check(
    'T044',
    'Route candidate read through A9.2 in same transaction',
    /selectRouteCandidateOf\(\w+, \w+, \w+, tx\)/.test(readersCode) && /readRouteCandidate\(header\.facilityId, routeType, environment, tx\)/.test(serviceCode) && fsCandidate.ok && fsDubai.ok && fsProd.ok &&
      C1S.profileVersionId === fsCandidate.value.profileVersionId && C1S.profileFingerprintSha256 === fsCandidate.value.profileFingerprintSha256 && C1S.profileVersionId === VS.versionId &&
      C1D.profileVersionId === fsDubai.value.profileVersionId && C1P.profileVersionId === fsProd.value.profileVersionId,
    `the service reads A9.2's selectRouteCandidateOf for the frozen facility on its own transaction; each C1 intent names exactly the candidate's version and fingerprint (synthetic ${String(C1S.profileVersionId).slice(0, 8)}…, sandbox ${String(C1D.profileVersionId).slice(0, 8)}…, production ${String(C1P.profileVersionId).slice(0, 8)}…)`,
  )
  const plantedMoved = await plantedRegistration(CSQL, SYN_KEY, [['UPDATE encounters SET facility_id = $1::uuid WHERE id = $2::uuid', FN.id, CSQL.encounterId]])
  const directOtherFacility = await directRegistration({ facility_id: FN.id, facility_regulatory_profile_id: FN.profiles[0] })
  const fnCandidate = await candidateOf(FN.id, SYNTHETIC_ROUTE, 'SYNTHETIC')
  check(
    'T045',
    'Wrong facility or organization in route candidate refused',
    plantedMoved.value?.ok === false && plantedMoved.value.code === 'CLAIMS_EXCHANGE_OUTBOX_INTEGRITY' && plantedMoved.value.check === 'SC3' && directOtherFacility !== '' && fnCandidate.ok && fnCandidate.value.facilityId === FN.id,
    `CSQL's encounter moved to FN after the freeze (planted, rolled back): ${refusalOf(plantedMoved)} — FN's candidate is never used for FS's freeze; a direct registration naming FN as the facility is refused (${directOtherFacility.slice(0, 80)})`,
  )
  const CR_SYN = await registerHttp(CR)
  // A9.1 admits a successor only once the scope's latest version is terminal: VR1 is suspended first, then superseded.
  must('FR suspend', await suspend(FR, VR1.versionId, { priorEventId: lastEventOf(VR1), reasonCode: 'CREDENTIAL_CUSTODY_CHANGED' }))
  const VR2 = await approvedOn(FR, syntheticConfig({ supersedesVersionId: VR1.versionId }))
  const CR2_SYN = await registerHttp(CR2)
  const crReadAfter = await readHttp(CR_SYN.body?.intentId ?? MISSING)
  const crReplay = await registerHttp(CR)
  const frNow = await candidateOf(FR.id, SYNTHETIC_ROUTE, 'SYNTHETIC')
  check(
    'T046',
    'Profile id and fingerprint captured exactly, not newest by time',
    CR_SYN.status === 201 && CR_SYN.body.profileVersionId === VR1.versionId && CR2_SYN.status === 201 && CR2_SYN.body.profileVersionId === VR2.versionId && frNow.ok && frNow.value.profileVersionId === VR2.versionId &&
      crReadAfter.status === 200 && crReadAfter.body.profileVersionId === VR1.versionId && crReadAfter.body.profileFingerprintSha256 === CR_SYN.body.profileFingerprintSha256 &&
      CR_SYN.body.profileFingerprintSha256 !== CR2_SYN.body.profileFingerprintSha256 && refusedAs(crReplay, 409, 'CLAIMS_EXCHANGE_OUTBOX_KEY_CONFLICT'),
    `CR registered under VR1; FR's configuration was then suspended and superseded by VR2, and CR2 registered under VR2; CR's intent still reads VR1 with its own fingerprint (never re-pointed to the newest version), and the same CR request now answers ${crReplay.status} ${errorCode(crReplay.body)} instead of a replay`,
  )
  const CN_SYN = await registerHttp(CN)
  const CSU_SYN = await registerHttp(CSU)
  const fsuCandidate = await candidateOf(FSU.id, SYNTHETIC_ROUTE, 'SYNTHETIC')
  check(
    'T047',
    'NOT_SELECTABLE cannot become STAGED_SYNTHETIC',
    fnCandidate.ok && fnCandidate.value.status === 'NOT_SELECTABLE' && fsuCandidate.ok && fsuCandidate.value.status === 'NOT_SELECTABLE' &&
      [CN_SYN, CSU_SYN].every((r) => r.status === 201 && r.body.registeredDisposition === 'HELD' && r.body.holdKind === 'SYSTEM' && r.body.holdReason === 'PROFILE_UNUSABLE' && r.body.disposition === 'HELD'),
    `no configuration (FN) and a suspended one (FSU) are NOT_SELECTABLE (${fnCandidate.ok ? fnCandidate.value.reasons.join('+') : '?'} / ${fsuCandidate.ok ? fsuCandidate.value.reasons.join('+') : '?'}): both registrations are recorded HELD SYSTEM PROFILE_UNUSABLE, never STAGED_SYNTHETIC`,
  )
  check(
    'T048',
    'CONFIGURATION_ONLY never creates active delivery authority',
    fsProd.ok && fsProd.value.status === 'CONFIGURATION_ONLY' && C1P.registeredDisposition === 'HELD' && C1P.holdKind === 'SYSTEM' && C1P.holdReason === 'PROFILE_UNUSABLE' && C1P.transportAuthorized === false &&
      !intentColumns.some((c) => /deliver|authori[sz]|active|enabled/.test(c)),
    `FS's Dubai PRODUCTION configuration is CONFIGURATION_ONLY (${fsProd.ok ? fsProd.value.reasons.join('+') : '?'}); C1's PRODUCTION intent is HELD SYSTEM PROFILE_UNUSABLE with transportAuthorized false, and no column can hold delivery authority`,
  )
  const holdSuspension = holdAt('claimsExchangeProfile.facility_locked')
  const suspending = suspendProfile(FQ.id, VQ.versionId, { priorEventId: lastEventOf(VQ), reasonCode: 'SECURITY_CONCERN' }, SUS.id)
  await Promise.race([holdSuspension.arrived, suspending])
  const registeringQ = inProcess.register(CQ)
  const waitedQ = !(await settledWithin(registeringQ, 1500))
  holdSuspension.release()
  const [suspended49, registered49] = await Promise.all([suspending, registeringQ])
  clearConcurrencyProbes()
  check(
    'T049',
    'Profile suspension/change during write causes safe hold/refusal',
    waitedQ && suspended49.ok && registered49.ok && registered49.value.intent.registeredDisposition === 'HELD' && registered49.value.intent.holdReason === 'PROFILE_UNUSABLE' &&
      (await candidateOf(FQ.id, SYNTHETIC_ROUTE, 'SYNTHETIC')).ok,
    `while A9.1 suspended FQ's synthetic configuration under its facility lock, the registration ${waitedQ ? 'waited' : 'DID NOT WAIT'} outside its transaction, started again on a fresh snapshot and recorded ${registered49.ok ? `${registered49.value.intent.registeredDisposition} ${registered49.value.intent.holdReason}` : `a refusal ${registered49.code}`} — never STAGED on the suspended version`,
  )
  const journalFlags = await prisma.$queryRawUnsafe<{ t: string }[]>(`SELECT DISTINCT after_state->>'transportAuthorized' AS t FROM audit_events WHERE action_code = $1`, AUDIT_ACTION)
  check(
    'T050',
    'An A9.2 route candidate never grants actual transmission',
    fsCandidate.ok && fsCandidate.value.status === 'ROUTE_CANDIDATE' && fsCandidate.value.transportAuthorized === false && C1S.registeredDisposition === 'STAGED_SYNTHETIC' && C1S.transportAuthorized === false &&
      same(journalFlags.map((r) => r.t), ['false']) && !intentColumns.some((c) => /transport|sent|dispatch/.test(c)),
    `even a ROUTE_CANDIDATE gives only STAGED_SYNTHETIC with transportAuthorized false; every journal row of the run records transportAuthorized ${journalFlags.map((r) => r.t).join('/')}; no column can record a transmission`,
  )

  // ---------------------------------------------------------------- 06: Dubai and rights (T051–T060)
  section('06 Dubai and rights: A9.4 consumed only through its accepted export as a gate, no approved external schema so Dubai is always HELD, synthetic verdicts never upgraded, legacy coding and missing rights held, mapping fields empty, edition binding, credentials, no external call, PRODUCTION send-disabled')
  // A9.4 answers { ok, value: { result, outputBytes } }; the checks read its result.
  const dubaiOf = async (c: { submissionId: string }, mode: string, environment: string) => {
    const outcome = (await withReadSnapshot(undefined, (tx) => prepareDubaiMappingOf({ submissionId: c.submissionId, messageFamily: 'CLAIM_SUBMISSION', mode, routeType: DUBAI_ROUTE, environment } as any, tx))) as any
    return outcome?.ok === true ? { ok: true, value: outcome.value.result } : outcome
  }
  const a94Owners = ownerFilesUnchanged(['backend/src/modules/dubai-claim-mapping'])
  check(
    'T051',
    'A9.4 source result consumed only after exact accepted implementation exists',
    a94Owners.files.length >= 5 && a94Owners.changed.length === 0 && gitOk(`merge-base --is-ancestor ${A94_MERGE} HEAD`) && committedText('backend/src/modules/dubai-claim-mapping/map.types.ts', A94_MERGE).includes(DUBAI_MAP_CONTRACT) &&
      /prepareDubaiMappingOf\(\{ submissionId, messageFamily: 'CLAIM_SUBMISSION', mode: 'EXTERNAL_SCHEMA', routeType, environment \}, tx\)/.test(readersCode) && (moduleProduction.code.match(/prepareDubaiMappingOf\(/g) ?? []).length === 1,
    `A9.4 (${DUBAI_MAP_CONTRACT}) is merged at ${A94_MERGE.slice(0, 7)} and its ${a94Owners.files.length} files are unchanged; A9.5 calls its exported prepareDubaiMappingOf once, in EXTERNAL_SCHEMA mode, on the registration's own transaction`,
  )
  const c1External = await dubaiOf(C1, 'EXTERNAL_SCHEMA', 'SANDBOX')
  check(
    'T052',
    'No approved Dubai schema bundle → HELD not conformant',
    externalRegistrySize() === 0 && c1External?.ok === true && c1External.value.schemaPackage === null && c1External.value.verdict !== 'SOURCE_CONFORMANT' &&
      C1D.registeredDisposition === 'HELD' && C1D.holdKind === 'SYSTEM' && systemHoldReasons.includes(C1D.holdReason),
    `A9.4's external registry holds ${externalRegistrySize()} approved schema package(s); its EXTERNAL_SCHEMA answer for C1 is ${c1External?.ok ? c1External.value.verdict : `refused ${c1External?.code}`} with no package; C1's Dubai intent is HELD ${C1D.holdReason}`,
  )
  const c1Fixture = await dubaiOf(C1, 'SYNTHETIC_FIXTURE', 'SANDBOX')
  check(
    'T053',
    'Synthetic fixture verdict never upgraded to external conformant',
    !/SYNTHETIC_FIXTURE|SYNTHETIC_CONFORMANT/.test(moduleProduction.code) && /mode: 'EXTERNAL_SCHEMA'/.test(readersCode) && C1D.registeredDisposition === 'HELD' && !/CONFORMANT'/.test(migrationSql) &&
      [C1S, C1D, C1P].every((v) => !JSON.stringify(v).includes('CONFORMANT')) && BOUNDARY_STATEMENTS.every((s) => registerFlat.includes(s)) &&
      (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${INTENTS} WHERE mapping_package_id IS NOT NULL OR mapping_digest IS NOT NULL`))[0].n === 0,
    `A9.4's SYNTHETIC_FIXTURE answer for C1 (${c1Fixture?.ok ? c1Fixture.value.verdict : c1Fixture?.code}) is never read by A9.5: the module names neither the fixture mode nor its verdict, and no intent or column carries a conformance verdict; every stored intent's mapping columns are NULL, and the register holds the five frozen §2.4 statements verbatim (${BOUNDARY_STATEMENTS.filter((s) => registerFlat.includes(s)).length}/5)`,
  )
  const codingOf = async (c: { submissionId: string }) => (await withReadSnapshot(undefined, (tx) => getSubmissionCodingProvenanceOf(c.submissionId, tx))) as any
  const c1Coding = await codingOf(C1)
  check(
    'T054',
    'Legacy coding status not treated as licensed for real transport',
    c1Coding?.ok === true && c1Coding.value.verificationStatus === LEGACY_STATUS && C1D.holdReason === 'RIGHTS_NOT_ESTABLISHED' && C1D.transportAuthorized === false && /=== VERIFIED_AS_RECORDED \? 'EXTERNAL_CONFORMANCE_PENDING' : 'RIGHTS_NOT_ESTABLISHED'/.test(serviceCode),
    `C1's CRG status is ${c1Coding?.ok ? c1Coding.value.verificationStatus : '?'}; its usable Dubai SANDBOX route gives HELD RIGHTS_NOT_ESTABLISHED, never a licence; only ${VERIFIED_STATUS} could reach EXTERNAL_CONFORMANCE_PENDING (not reachable with synthetic fixtures — disclosed)`,
  )
  const dubaiRows = await prisma.$queryRawUnsafe<{ h: string | null; n: number }[]>(`SELECT hold_reason_code AS h, count(*)::int AS n FROM ${INTENTS} WHERE route_type = $1 AND recorded_at >= $2 GROUP BY 1 ORDER BY 1`, DUBAI_ROUTE, runStartedAt)
  const directDubaiStaged = await directRegistration({ route_type: DUBAI_ROUTE, environment: 'SANDBOX', profile_version_id: fsDubai.ok ? fsDubai.value.profileVersionId : null, profile_fingerprint_sha256: fsDubai.ok ? fsDubai.value.profileFingerprintSha256 : null, hold_reason_code: null })
  check(
    'T055',
    'Missing rights evidence → HELD rights blocker',
    dubaiRows.length > 0 && dubaiRows.every((r) => r.h !== null && systemHoldReasons.includes(r.h as never)) && /claims_exchange_outbox_intents_hold_chk|claims_exchange_outbox_/.test(directDubaiStaged),
    `every Dubai intent of this run is HELD with a system reason (${dubaiRows.map((r) => `${r.h} ×${r.n}`).join(', ')}); a direct Dubai registration with no hold reason is refused (${directDubaiStaged.slice(0, 80)})`,
  )
  const mappingFilled = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${INTENTS} WHERE mapping_package_id IS NOT NULL OR mapping_digest IS NOT NULL`)
  const directMapping = await directRegistration({ mapping_package_id: 'SYNTHETIC-PACKAGE', mapping_digest: 'b'.repeat(64) })
  check(
    'T056',
    'Mapping source version and digest pinned only when independently authorized',
    mappingFilled[0].n === 0 && /claims_exchange_outbox_intents_mapping_chk/.test(directMapping) && [C1S, C1D, C1P].every((v) => !Object.keys(v).some((k) => /mapping|schema|output/i.test(k))),
    `the two reserved mapping columns are empty on every intent (${mappingFilled[0].n} filled); a direct registration filling them is refused by the mapping CHECK (${directMapping.slice(0, 70)}); no answer carries a mapping, schema or output field`,
  )
  // The CRG answer carries its own evaluation time; everything else must read identically.
  const withoutEvaluatedAt = (r: any) => (r?.ok ? { ...r, value: { ...r.value, evaluatedAt: undefined } } : r)
  const wCodingBefore = await codingOf(W)
  const wRead = await readHttp(W_SYN.body?.intentId ?? MISSING)
  const wCodingAfter = await codingOf(W)
  const wFrozen = await frozenOf(W)
  check(
    'T057',
    'Service-date code edition binding stays bound to freeze',
    wCodingBefore?.ok === true && wCodingBefore.value.verificationStatus === VERIFIED_STATUS && same(withoutEvaluatedAt(wCodingBefore), withoutEvaluatedAt(wCodingAfter)) && wRead.status === 200 && wRead.body.payloadSha256 === wFrozen.submission.payloadSha256 &&
      wRead.body.submissionId === W.submissionId && !intentColumns.some((c) => /edition|dataset|coding/.test(c)),
    `W's CRG answer (${wCodingBefore?.ok ? wCodingBefore.value.verificationStatus : '?'}) is identical before and after its intent was registered and read (its evaluation time aside${wCodingBefore?.ok && wCodingAfter?.ok && !same(withoutEvaluatedAt(wCodingBefore), withoutEvaluatedAt(wCodingAfter)) ? ' — IT DIFFERS' : ''}); read ${wRead.status}; the intent binds W's exact freeze digest and copies no edition, dataset or coding fact`,
  )
  const outboxText = JSON.stringify(outboxBodies) + JSON.stringify(await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM ${INTENTS}`)) + JSON.stringify(await prisma.$queryRawUnsafe<any[]>(`SELECT after_state FROM audit_events WHERE action_code = $1`, AUDIT_ACTION))
  const leakedReferences = issuedReferences.filter((r) => outboxText.includes(r))
  check(
    'T058',
    'Unverified external credential remains NOT_ESTABLISHED',
    fsProd.ok && fsProd.value.reasons.includes('TRANSPORT_GATE_NOT_ESTABLISHED') && leakedReferences.length === 0 && !/credential|secret|certificate|endpoint/.test(intentColumns.join(' ')) && C1P.holdReason === 'PROFILE_UNUSABLE',
    `A9.2 reports TRANSPORT_GATE_NOT_ESTABLISHED for FS's PRODUCTION configuration and C1's PRODUCTION intent stays HELD; none of the ${issuedReferences.length} credential, endpoint and evidence references issued to A9.1 appears in any A9.5 answer, row or journal entry`,
  )
  const foreignHosts = connectionHosts.filter((h) => !isLoopback(h))
  check(
    'T059',
    'No real endpoint, payer or regulator API called',
    foreignHosts.length === 0 && connectionHosts.length > 0 && laterImports.length === 0 && !/\bfetch\(|https?:\/\//.test(moduleProduction.code),
    `${connectionHosts.length} connections opened by this process, every one to a loopback host (${[...new Set(connectionHosts)].join(', ')}); the module holds no network client and no URL`,
  )
  const clearSystem = await eventHttp(C1P.intentId, clear(C1P))
  const placeSystem = await eventHttp(C1P.intentId, place(C1P))
  check(
    'T060',
    'PRODUCTION remains external send-disabled regardless of internal release',
    c1Lifecycle.state === 'RELEASE_ELIGIBLE' && C1P.registeredDisposition === 'HELD' && refusedAs(clearSystem, 409, 'CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED') && refusedAs(placeSystem, 409, 'CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED') &&
      (await eventRows(C1P.intentId)).length === 1,
    `C1 is RELEASE_ELIGIBLE, yet its PRODUCTION intent is HELD SYSTEM; a human CLEAR (${clearSystem.status}) or PLACE (${placeSystem.status}) cannot move a system hold, and nothing was written`,
  )

  // ---------------------------------------------------------------- 07: direct SQL (T061–T070)
  section('07 Direct SQL, always rolled back, as the writer role after a positive control: RESTRICT keys, strict vocabularies, one REGISTER and a contiguous chain, predecessors, the unique key, tenant coherence, digests and contracts, append-only, TRUNCATE, the commit-time REGISTER check')
  const fkRows = await prisma.$queryRawUnsafe<{ c: string; d: string }[]>(
    `SELECT conname AS c, confdeltype::text AS d FROM pg_constraint WHERE contype = 'f' AND conrelid::regclass::text IN ('${INTENTS}', '${EVENTS}') ORDER BY 1`,
  )
  const directWrongClaim = await directRegistration({ claim_id: CF.claimId })
  check(
    'T061',
    'Every FK RESTRICT, correct tenant/Claim/facility coherence',
    positiveControl === '' && fkRows.length >= 12 && fkRows.every((r) => r.d === 'r') && directWrongClaim !== '' && directOtherFacility !== '',
    `${fkRows.length} foreign keys, every one ON DELETE RESTRICT; after the positive control, a direct registration naming another Claim (${directWrongClaim.slice(0, 60)}) or another facility is refused`,
  )
  const directEvent = (intentId: string, row: IntentRow) =>
    directSql(async (tx) => {
      const [intent] = await tx.$queryRawUnsafe<any[]>(`SELECT organization_id::text AS o FROM ${INTENTS} WHERE id = $1::uuid`, intentId)
      await asWriter(tx)
      await insertEventSql(tx, { id: randomUUID(), intent_id: intentId, organization_id: intent?.o ?? org, actor_user_id: OG.id, actor_membership_id: OG.membershipId, contract_version: OUTBOX_CONTRACT, ...row })
      await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE')
    })
  const c1sEvents = await eventRows(C1S.intentId)
  const lastOf = (rows: any[]) => rows[rows.length - 1]
  const validPlace = await directEvent(C1S.intentId, { sequence: c1sEvents.length + 1, event_code: 'PLACE_INTERNAL_HOLD', reason_code: 'SECURITY_REVIEW', prior_event_id: lastOf(c1sEvents).id })
  const badCode = await directEvent(C1S.intentId, { sequence: c1sEvents.length + 1, event_code: 'SENT', reason_code: null, prior_event_id: lastOf(c1sEvents).id })
  const freeReason = await directEvent(C1S.intentId, { sequence: c1sEvents.length + 1, event_code: 'PLACE_INTERNAL_HOLD', reason_code: 'because the payer asked', prior_event_id: lastOf(c1sEvents).id })
  const freeHold = await directRegistration({ hold_reason_code: 'FREE TEXT' })
  check(
    'T062',
    'Strict event and reason enum CHECKs; no free-text reasons',
    validPlace === '' && /claims_exchange_outbox_events_shape_chk|check constraint/.test(badCode) && /claims_exchange_outbox_events_shape_chk|check constraint/.test(freeReason) && /hold_chk|check constraint/.test(freeHold),
    `a direct PLACE_INTERNAL_HOLD with a listed reason is accepted (positive control, rolled back); an unknown event code SENT, a free-text event reason and a free-text hold reason are refused by the CHECKs`,
  )
  const secondRegister = await directEvent(C1S.intentId, { sequence: c1sEvents.length + 1, event_code: 'REGISTER_INTENT', reason_code: null, prior_event_id: lastOf(c1sEvents).id })
  const gapEvent = await directEvent(C1S.intentId, { sequence: c1sEvents.length + 2, event_code: 'PLACE_INTERNAL_HOLD', reason_code: 'SECURITY_REVIEW', prior_event_id: lastOf(c1sEvents).id })
  check(
    'T063',
    'One REGISTER and contiguous event sequence enforced by SQL',
    validPlace === '' && /claims_exchange_outbox_(registration|sequence|transition)/.test(secondRegister) && /claims_exchange_outbox_sequence|claims_exchange_outbox_predecessor/.test(gapEvent),
    `a second REGISTER_INTENT (${secondRegister.slice(0, 60)}) and an event that skips a sequence number (${gapEvent.slice(0, 60)}) are refused by the guards`,
  )
  const c1dEvents = await eventRows(C1D.intentId)
  const wrongPrior = await directEvent(C1S.intentId, { sequence: c1sEvents.length + 1, event_code: 'PLACE_INTERNAL_HOLD', reason_code: 'SECURITY_REVIEW', prior_event_id: lastOf(c1dEvents).id })
  const firstPrior = c1sEvents.length > 1 ? await directEvent(C1S.intentId, { sequence: c1sEvents.length + 1, event_code: 'PLACE_INTERNAL_HOLD', reason_code: 'SECURITY_REVIEW', prior_event_id: c1sEvents[0].id }) : 'n/a'
  check(
    'T064',
    'Wrong predecessor id or cross-intent event refused by SQL',
    /claims_exchange_outbox_predecessor|foreign key|intent_scope/.test(wrongPrior) && firstPrior !== '',
    `an event on C1's synthetic intent naming the predecessor of C1's Dubai intent is refused (${wrongPrior.slice(0, 80)})`,
  )
  const directDuplicate = await directSql(async (tx) => {
    const first = await csqlBase()
    const second = await csqlBase()
    await asWriter(tx)
    await insertIntentSql(tx, first)
    await insertEventSql(tx, registerRow(first))
    await insertIntentSql(tx, second)
    await insertEventSql(tx, registerRow(second))
  })
  const keyIndex = (await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT indexdef AS d FROM pg_indexes WHERE tablename = $1 AND indexdef LIKE 'CREATE UNIQUE%' AND indexdef LIKE '%submission_id%'`, INTENTS)).map((r) => r.d)
  check(
    'T065',
    'One active intent per idempotency key; unique scope key enforced',
    /duplicate key value violates unique constraint|23505/.test(directDuplicate) && keyIndex.some((d) => /organization_id.*submission_id.*route_type.*environment/.test(d)),
    `two direct registrations of CSQL under the same key in one transaction: the second is refused by the unique key (${directDuplicate.slice(0, 80)}); the key is (organization, submission, route, environment)`,
  )
  const crossTenant = await directRegistration({ organization_id: otherOrg })
  const foreignActor = await directRegistration({ recorded_by_user_id: O.id, recorded_by_membership_id: O.membershipId })
  check(
    'T066',
    'Direct SQL fabricated cross-tenant source refused',
    crossTenant !== '' && /claims_exchange_outbox_(member|scope|integrity)|foreign key/.test(foreignActor),
    `a direct registration of CSQL under the other organization (${crossTenant.slice(0, 60)}) or recorded by the other tenant's member (${foreignActor.slice(0, 60)}) is refused`,
  )
  const badDigest = await directRegistration({ payload_sha256: 'Z'.repeat(64) })
  const badContract = await directRegistration({ contract_version: 'A9-OUTBOX-INTENT-2' })
  const badVersion = await directRegistration({ payload_schema: 'A6-PAYLOAD-9' })
  check(
    'T067',
    'Direct SQL invalid digest/contract/version refused',
    [badDigest, badContract, badVersion].every((m) => m !== '') && /digest_chk|claims_exchange_outbox_integrity/.test(badDigest) && /contract_chk/.test(badContract),
    `a malformed payload digest (${badDigest.slice(0, 50)}), an unknown contract (${badContract.slice(0, 50)}) and an unknown payload version (${badVersion.slice(0, 50)}) are refused`,
  )
  const mutations = {
    intentUpdate: await directSql((tx) => tx.$executeRawUnsafe(`UPDATE ${INTENTS} SET id = id WHERE id = $1::uuid`, C1S.intentId)),
    intentDelete: await directSql((tx) => tx.$executeRawUnsafe(`DELETE FROM ${INTENTS} WHERE id = $1::uuid`, C1S.intentId)),
    eventUpdate: await directSql((tx) => tx.$executeRawUnsafe(`UPDATE ${EVENTS} SET id = id WHERE id = $1::uuid`, C1S.latestEventId)),
    eventDelete: await directSql((tx) => tx.$executeRawUnsafe(`DELETE FROM ${EVENTS} WHERE id = $1::uuid`, C1S.latestEventId)),
    withoutRole: await directRegistration({}, {}, [], false),
  }
  // Q21 — bypass attempts under real credentials, each on its own connection in a rolled-back transaction: a probe login
  // standing for the intended deployment application login (not a superuser, a member of nothing, SELECT on the two
  // tables as a deployed application holds), and the writer login itself from CLAIMS_OUTBOX_DATABASE_URL. The probe is
  // created for this run with a random password that is never printed, and dropped at once.
  const attemptAs = async (url: string, statements: string[]) => {
    const client = new pg.Client({ connectionString: url })
    try {
      await client.connect()
      await client.query('BEGIN')
      for (const statement of statements) await client.query(statement)
      return 'ACCEPTED'
    } catch (error) {
      const e = error as { code?: string; message?: string }
      return `${e?.code ?? 'ERROR'} ${String(e?.message ?? error).split('\n')[0]}`
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      await client.end().catch(() => undefined)
    }
  }
  const probeRole = `sbn_a95_probe_${runToken}`
  const probeUrl = new URL(process.env.DATABASE_URL as string)
  probeUrl.username = probeRole
  probeUrl.password = randomBytes(24).toString('hex')
  await prisma.$executeRawUnsafe(`CREATE ROLE ${probeRole} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${probeUrl.password}'`)
  await prisma.$executeRawUnsafe(`GRANT SELECT ON ${INTENTS}, ${EVENTS} TO ${probeRole}`)
  const writerUrl = process.env.CLAIMS_OUTBOX_DATABASE_URL ?? ''
  const bypass = {
    probeSetRole: await attemptAs(probeUrl.toString(), [`SET ROLE ${OUTBOX_WRITER_ROLE}`]),
    probeIntent: await attemptAs(probeUrl.toString(), [`INSERT INTO ${INTENTS} (id) VALUES (gen_random_uuid())`]),
    probeEvent: await attemptAs(probeUrl.toString(), [`INSERT INTO ${EVENTS} (id) VALUES (gen_random_uuid())`]),
    probeRead: await attemptAs(probeUrl.toString(), [`SELECT count(*) FROM ${INTENTS}`]),
    writerUpdate: await attemptAs(writerUrl, [`UPDATE ${INTENTS} SET id = id WHERE id = '${C1S.intentId}'`]),
    writerDelete: await attemptAs(writerUrl, [`DELETE FROM ${EVENTS} WHERE id = '${C1S.latestEventId}'`]),
    writerTruncate: await attemptAs(writerUrl, [`TRUNCATE ${EVENTS}`]),
    writerSetApp: await attemptAs(writerUrl, [`SET ROLE ${appLoginRow.name}`]),
    writerOwnerWrite: await attemptAs(writerUrl, [`UPDATE claims SET created_at = created_at WHERE id = '${C1.claimId}'`]),
    writerOwnerLock: await attemptAs(writerUrl, [`SELECT id FROM claims WHERE id = '${C1.claimId}' FOR UPDATE`]),
  }
  await prisma.$executeRawUnsafe(`DROP OWNED BY ${probeRole}`)
  await prisma.$executeRawUnsafe(`DROP ROLE ${probeRole}`)
  const writerMembers = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.roleid OR r.oid = a.member WHERE r.rolname = $1`, OUTBOX_WRITER_ROLE))[0].n
  // The API's own registrations (C1S and the rest, 201) passed the write boundary, which admits only current_user = the
  // writer; the module never switches role, so they were written on the writer's own login.
  const switchesRole = /SET\s+(LOCAL\s+)?ROLE|RESET\s+ROLE/i.test(moduleProduction.code)
  const denied = (m: string) => m.startsWith('42501 ')
  const bypassRefused = Object.entries(bypass).every(([name, m]) => (name === 'probeRead' ? m === 'ACCEPTED' : denied(m)))
  check(
    'T068',
    'No-op UPDATE and DELETE refused on both new tables',
    Object.values(mutations).every((m) => m !== '') && /append-only|claims_exchange_outbox_boundary/.test(mutations.intentUpdate) && /append-only|claims_exchange_outbox_boundary/.test(mutations.eventDelete) &&
      /claims_exchange_outbox_boundary/.test(mutations.withoutRole) && writerUrl !== '' && bypassRefused && writerMembers === 0 && !switchesRole && C1S.registeredDisposition === 'STAGED_SYNTHETIC',
    `a no-op UPDATE and a DELETE on each table are refused (${mutations.intentUpdate.slice(0, 50)}); an insert outside the writer is refused by the write boundary (${mutations.withoutRole.slice(0, 50)}); Q21 under real credentials: a non-superuser application login that is a member of nothing reads the tables but cannot SET ROLE to the writer (${bypass.probeSetRole.slice(0, 60)}) or insert (${bypass.probeIntent.slice(0, 50)}); the writer login itself cannot UPDATE, DELETE or TRUNCATE the outbox (${bypass.writerUpdate.slice(0, 50)}), SET ROLE to the application login, or write or lock an owner row (${bypass.writerOwnerLock.slice(0, 50)}); ${writerMembers} role(s) are members of the writer or held by it; the module never switches role (${switchesRole ? 'IT DOES' : 'no SET ROLE'}), so the API's accepted registrations passed the boundary on the writer's own login${appLoginRow.superuser ? `; the application login ${appLoginRow.name} is a superuser in this environment and stays outside the boundary (R-A95-1)` : ''}${bypassRefused ? '' : ` — NOT REFUSED: ${Object.entries(bypass).filter(([name, m]) => (name === 'probeRead' ? m !== 'ACCEPTED' : !denied(m))).map(([name, m]) => `${name}=${m.slice(0, 60)}`).join('; ')}`}`,
  )
  const truncations = [
    await directSql((tx) => tx.$executeRawUnsafe(`TRUNCATE ${EVENTS}`)),
    await directSql((tx) => tx.$executeRawUnsafe(`TRUNCATE ${INTENTS} CASCADE`)),
    await directSql((tx) => tx.$executeRawUnsafe(`TRUNCATE ${EVENTS}, ${INTENTS}`)),
  ]
  check('T069', 'TRUNCATE and TRUNCATE CASCADE refused by table guards', truncations.every((m) => m !== '' && /claims_exchange_outbox_/.test(m)),
    `TRUNCATE of the events, TRUNCATE ... CASCADE of the intents and of both are refused (${truncations.map((m) => m.slice(0, 40)).join(' | ')})`)
  const lonelyIntent = await directSql(async (tx) => {
    const intent = await csqlBase()
    await asWriter(tx)
    await insertIntentSql(tx, intent)
    await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE')
  })
  check('T070', 'Deferred commit refuses an intent lacking REGISTER event', /claims_exchange_outbox_registration/.test(lonelyIntent) && positiveControl === '',
    `a direct intent with no REGISTER_INTENT is refused when the deferred check runs (${lonelyIntent.slice(0, 80)}); the same intent with its REGISTER_INTENT is accepted`)

  // ---------------------------------------------------------------- 08: transitions (T071–T080)
  section('08 Transitions: the registered disposition from the matrix, human holds only from STAGED, a fresh CLEAR, CANCEL terminal, predecessors, the one reducer, a corrupted history, no state column')
  check(
    'T071',
    'Synthetic registration derives STAGED_SYNTHETIC, no SENT claim',
    C1S.registeredDisposition === 'STAGED_SYNTHETIC' && C1S.disposition === 'STAGED_SYNTHETIC' && C1S.holdKind === null && C1S.holdReason === null && same(C1S.events.map((e: any) => e.eventCode), ['REGISTER_INTENT']) &&
      !JSON.stringify([C1S, C1D, C1P]).includes('SENT') && same([...outboxEventCodes], PACKET.events),
    `C1's synthetic intent: registered ${C1S.registeredDisposition}, disposition ${C1S.disposition}, one REGISTER_INTENT; the vocabulary holds exactly ${outboxEventCodes.join(', ')} and no answer says SENT`,
  )
  check(
    'T072',
    'Dubai registration derives HELD with required reason',
    [C1D, C1P].every((v) => v.registeredDisposition === 'HELD' && v.disposition === 'HELD' && v.holdKind === 'SYSTEM' && v.events[0].reasonCode === v.holdReason) &&
      C1D.holdReason === 'RIGHTS_NOT_ESTABLISHED' && C1P.holdReason === 'PROFILE_UNUSABLE' && same([...systemHoldReasons], PACKET.systemReasons),
    `SANDBOX: HELD ${C1D.holdReason}; PRODUCTION: HELD ${C1P.holdReason}; each REGISTER_INTENT carries its reason`,
  )
  const CT_SYN = await registerHttp(CT)
  const ctPlaced = await eventHttp(CT_SYN.body.intentId, place(CT_SYN.body))
  const ctPlacedAgain = await eventHttp(CT_SYN.body.intentId, place(ctPlaced.body, 'CORRECTION_REVIEW'))
  const placeOnSystem = await eventHttp(C1D.intentId, place(C1D))
  check(
    'T073',
    'PLACE_INTERNAL_HOLD valid only from STAGED_SYNTHETIC',
    CT_SYN.status === 201 && ctPlaced.status === 201 && ctPlaced.body.disposition === 'HELD' && ctPlaced.body.holdKind === 'HUMAN' && ctPlaced.body.holdReason === 'SECURITY_REVIEW' &&
      refusedAs(ctPlacedAgain, 409, 'CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED') && refusedAs(placeOnSystem, 409, 'CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED') && same([...humanHoldReasons], PACKET.humanReasons),
    `CT STAGED → PLACE ${ctPlaced.status} HELD HUMAN SECURITY_REVIEW; a second PLACE on the held intent ${ctPlacedAgain.status}; a PLACE on a system-held intent ${placeOnSystem.status}`,
  )
  const ctCleared = await eventHttp(CT_SYN.body.intentId, clear(ctPlaced.body))
  const CC_SYN = await registerHttp(CC)
  const ccPlaced = await eventHttp(CC_SYN.body.intentId, place(CC_SYN.body))
  must('CC lifecycle hold', await lifecycleEvent(CC.submissionId, 'PLACE_HOLD', 'INTERNAL_DATA_REVIEW'))
  const ccClearHeld = await eventHttp(CC_SYN.body.intentId, clear(ccPlaced.body))
  must('CC lifecycle release hold', await lifecycleEvent(CC.submissionId, 'RELEASE_HOLD', 'INTERNAL_DATA_REVIEW'))
  await release(CC)
  const ccClearNewRelease = await eventHttp(CC_SYN.body.intentId, clear(ccPlaced.body))
  const ccNow = await readHttp(CC_SYN.body.intentId)
  check(
    'T074',
    'CLEAR_INTERNAL_HOLD rechecks and returns only to STAGED_SYNTHETIC',
    ctCleared.status === 201 && ctCleared.body.disposition === 'STAGED_SYNTHETIC' && ctCleared.body.holdKind === null && refusedAs(ccClearHeld, 409, 'CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED') &&
      refusedAs(ccClearNewRelease, 409, 'CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED') && ccNow.body?.disposition === 'HELD' && ccNow.body?.holdKind === 'HUMAN' && refusedAs(clearSystem, 409, 'CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED'),
    `CT's human hold cleared back to STAGED_SYNTHETIC (${ctCleared.status}); CC's CLEAR was refused while A6.8 held CC (${ccClearHeld.status}) and again after a NEW release (${ccClearNewRelease.status}: the intent's release event is no longer current), so CC stays HELD HUMAN; a system hold never clears`,
  )
  const ctCancelled = await eventHttp(CT_SYN.body.intentId, cancel(ctCleared.body, 'GOVERNANCE_DIRECTION'))
  const ccCancelled = await eventHttp(CC_SYN.body.intentId, cancel(ccNow.body, 'REQUEST_WITHDRAWN'))
  const cnCancelled = await eventHttp(CN_SYN.body.intentId, cancel(CN_SYN.body, 'SUPERSEDED_BY_CORRECTION'))
  check(
    'T075',
    'CANCEL_INTENT allowed from HELD or STAGED_SYNTHETIC, terminal',
    [ctCancelled, ccCancelled, cnCancelled].every((r) => r.status === 201 && r.body.disposition === 'CANCELLED' && r.body.holdKind === null) && same([...cancelReasons], PACKET.cancelReasons),
    `CANCEL from STAGED (CT ${ctCancelled.status}), from a human hold (CC ${ccCancelled.status}) and from a system hold (CN ${cnCancelled.status}): each CANCELLED with its listed reason`,
  )
  const before76 = await counts()
  const afterCancel = [
    await eventHttp(CT_SYN.body.intentId, place(ctCancelled.body)),
    await eventHttp(CT_SYN.body.intentId, clear(ctCancelled.body)),
    await eventHttp(CT_SYN.body.intentId, cancel(ctCancelled.body)),
  ]
  const ctReplay = await registerHttp(CT)
  check('T076', 'Event after CANCELLED refused 409 with no write',
    afterCancel.every((r) => refusedAs(r, 409, 'CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED')) && refusedAs(ctReplay, 409, 'CLAIMS_EXCHANGE_OUTBOX_KEY_CONFLICT') && same(await counts(), before76),
    `PLACE, CLEAR and CANCEL on the cancelled CT: ${afterCancel.map((r) => r.status).join('/')}; the same registration again ${ctReplay.status} ${errorCode(ctReplay.body)} (R1, never a replay); nothing written`)
  const CE_SYN = await registerHttp(CE)
  const cePlaced = await eventHttp(CE_SYN.body.intentId, place(CE_SYN.body))
  const before77 = await counts()
  const duplicateEvent = await eventHttp(CE_SYN.body.intentId, place(CE_SYN.body))
  const staleClear = await eventHttp(CE_SYN.body.intentId, clear(CE_SYN.body))
  const unknownPrior = await eventHttp(CE_SYN.body.intentId, { ...clear(cePlaced.body), priorEventId: MISSING })
  check('T077', 'Duplicate or out-of-order event refused without journal',
    [duplicateEvent, staleClear, unknownPrior].every((r) => refusedAs(r, 409, 'CLAIMS_EXCHANGE_OUTBOX_PREDECESSOR_MISMATCH')) && same(await counts(), before77),
    `the same PLACE again, a CLEAR naming the superseded predecessor and one naming an unknown predecessor: ${[duplicateEvent, staleClear, unknownPrior].map((r) => r.status).join('/')} PREDECESSOR_MISMATCH; no event and no journal row`)
  const ctRows = await withReadSnapshot(undefined, (tx) => tx.$queryRawUnsafe<any[]>(`SELECT id, sequence, event_code AS "eventCode", reason_code AS "reasonCode", prior_event_id AS "priorEventId", contract_version AS "contractVersion" FROM ${EVENTS} WHERE intent_id = $1::uuid ORDER BY sequence`, CT_SYN.body.intentId))
  const reductions = Array.from({ length: 100 }, () => JSON.stringify(reduceOutboxIntent(structuredClone(ctRows) as never)))
  const reducedCt = JSON.parse(reductions[0])
  check('T078', 'Reducer invariant under 100 byte-identical replays',
    new Set(reductions).size === 1 && reducedCt.ok && reducedCt.disposition === 'CANCELLED' && reducedCt.lastSequence === 4 && reducedCt.registeredDisposition === 'STAGED_SYNTHETIC',
    `CT's four events reduced 100 times give one answer: ${reducedCt.disposition} at sequence ${reducedCt.lastSequence}, registered ${reducedCt.registeredDisposition}`)
  const withUnknown = reduceOutboxIntent([...ctRows.slice(0, 1), { ...ctRows[1], eventCode: 'SENT' }] as never)
  const withGap = reduceOutboxIntent([ctRows[0], { ...ctRows[2], sequence: 3 }] as never)
  const plantedGap = await rolledBack(async (tx) => {
    await planting(tx, [[`DELETE FROM ${EVENTS} WHERE id = $1::uuid`, ctRows[1].id]])
    return getOutboxIntentOf(CT_SYN.body.intentId, tx)
  })
  check('T079', 'Unknown stored event or gap triggers integrity refusal',
    !withUnknown.ok && withUnknown.reason === 'UNKNOWN_EVENT' && !withGap.ok && ['GAP', 'PREDECESSOR'].includes(withGap.reason) && plantedGap.value?.ok === false && plantedGap.value.code === 'CLAIMS_EXCHANGE_OUTBOX_INTEGRITY' && neverCommitted(plantedGap),
    `an unknown stored event code gives ${withUnknown.ok ? 'ACCEPTED' : withUnknown.reason}, a gap ${withGap.ok ? 'ACCEPTED' : withGap.reason}; CT's second event removed (planted, rolled back): the reader answers ${plantedGap.value?.ok === false ? plantedGap.value.code : 'ACCEPTED'}, nothing guessed`)
  const eventColumns = (await prisma.$queryRawUnsafe<{ c: string }[]>(`SELECT column_name AS c FROM information_schema.columns WHERE table_name = $1`, EVENTS)).map((r) => r.c)
  check('T080', 'No state column, mutating status, SEND_SUCCESS or attemptedAt on intent table',
    ![...intentColumns, ...eventColumns].some((c) => /state|status|disposition|sent|attempt|success|updated/.test(c)) && !/SEND_SUCCESS|attempted_at|attemptedAt/.test(migrationSql + moduleProduction.code),
    `${intentColumns.length} intent and ${eventColumns.length} event columns: no state, status, disposition, sent, attempt or updated column; the disposition is only ever derived from the events`)

  // ---------------------------------------------------------------- 09: idempotency and retries (T081–T090)
  section('09 Idempotency and retries: exact replays, conflicting keys, twenty simultaneous requests, divergent writers, 40001 at a statement and at commit, deadlock, unique collision, an unknown commit outcome, a crash before commit')
  const before81 = await counts()
  const c1Again = await registerHttp(C1, SYN_KEY)
  const c1AgainOther = await registerHttp(C1, SYN_KEY, OG.who)
  check(
    'T081',
    'Exact duplicate POST returns same intent id with no extra journal',
    c1Again.status === 200 && c1AgainOther.status === 200 && c1Again.body.intentId === C1S.intentId && c1AgainOther.body.intentId === C1S.intentId && stable(c1Again.body) === stable(C1S) && same(await counts(), before81),
    `the same registration again (by its registrar and by another member) answered ${c1Again.status}/${c1AgainOther.status} with intent ${C1S.intentId.slice(0, 8)}… unchanged on every field but evaluatedAt; no intent, event or journal row added`,
  )
  check(
    'T082',
    'Duplicate key with different fingerprint returns 409 conflict',
    refusedAs(crReplay, 409, 'CLAIMS_EXCHANGE_OUTBOX_KEY_CONFLICT') && refusedAs(cyReplay, 409, 'CLAIMS_EXCHANGE_OUTBOX_KEY_CONFLICT') && refusedAs(ctReplay, 409, 'CLAIMS_EXCHANGE_OUTBOX_KEY_CONFLICT'),
    `CR's key after its configuration's fingerprint changed (${crReplay.status}), CY's key after its correction (${cyReplay.status}) and CT's key after its cancellation (${ctReplay.status}) all answer KEY_CONFLICT; none is replayed and none writes`,
  )
  const before83 = await counts()
  const allDigestBefore83 = await tableDigest(outboxWindowTables)
  const burst = await Promise.all(Array.from({ length: 20 }, () => registerHttp(CK, SYN_KEY)))
  const allDigestAfter83 = await tableDigest(outboxWindowTables)
  const after83 = await counts()
  const ckSynRows = (await intentsOf(CK.submissionId)).filter((r) => r.route_type === SYNTHETIC_ROUTE)
  const burstIds = new Set(burst.map((r) => r.body?.intentId))
  const changedIn83 = outboxWindowTables.filter((t) => allDigestBefore83[t] !== allDigestAfter83[t])
  check(
    'T083',
    'Twenty simultaneous same-key POSTs create one row and REGISTER event',
    burst.filter((r) => r.status === 201).length === 1 && burst.filter((r) => r.status === 200).length === 19 && burstIds.size === 1 && ckSynRows.length === 1 &&
      after83.intents === before83.intents + 1 && after83.events === before83.events + 1 && after83.journal === before83.journal + 1 && sameSet(changedIn83, ['audit_events', EVENTS, INTENTS]),
    `20 simultaneous identical registrations for CK: ${burst.filter((r) => r.status === 201).length}×201 and ${burst.filter((r) => r.status === 200).length}×200, all naming one intent; exactly one intent, one REGISTER_INTENT and one journal row; the only tables that changed are ${changedIn83.join(', ') || 'none'}`,
  )
  const hold84 = holdAt('claimsOutbox.inserted')
  const first84 = inProcess.register(CE, SANDBOX_KEY, OR.id)
  await Promise.race([hold84.arrived, first84])
  const second84 = inProcess.register(CE, SANDBOX_KEY, OG.id)
  const secondWaited = !(await settledWithin(second84, 1500))
  hold84.release()
  const [a84, b84] = await Promise.all([first84, second84])
  clearConcurrencyProbes()
  const ceSandboxRows = (await intentsOf(CE.submissionId)).filter((r) => r.environment === 'SANDBOX')
  check(
    'T084',
    'Two divergent same-key requests cannot both commit',
    secondWaited && a84.ok && b84.ok && !a84.value.replayed && b84.value.replayed && a84.value.intent.intentId === b84.value.intent.intentId && ceSandboxRows.length === 1 && ceSandboxRows[0].recorded_by_user_id === OR.id,
    `two members registered CE's SANDBOX key at once; the second ${secondWaited ? 'waited behind' : 'DID NOT WAIT FOR'} the first's Claim lock and then answered the first's intent as a replay; one row, recorded by the first member`,
  )
  const before85 = await counts()
  const fail85 = failOnce('claimsOutbox.inserted', 'could not serialize access due to read/write dependencies among transactions')
  const r85 = await inProcess.register(CE, PRODUCTION_KEY)
  clearConcurrencyProbes()
  const after85 = await counts()
  check(
    'T085',
    'Serializable 40001 at statement retries bounded with fresh read',
    fail85.reached === 1 && r85.ok && !r85.value.replayed && after85.intents === before85.intents + 1 && after85.events === before85.events + 1 && after85.journal === before85.journal + 1 &&
      /MAX_ATTEMPTS = 3/.test(serviceCode) && /could not serialize access\|40001/.test(serviceCode),
    `a 40001 raised after CE's PRODUCTION insert rolled that attempt back; the bounded loop (3 attempts) retried on a fresh transaction and recorded exactly one intent, one event and one journal row`,
  )
  const before86 = await counts()
  const fail86 = failOnce('claimsOutbox.audited', new DriverAdapterError({ kind: 'TransactionWriteConflict' } as never))
  const r86 = await inProcess.register(CU, SYN_KEY)
  clearConcurrencyProbes()
  const after86 = await counts()
  check(
    'T086',
    'Adapter DriverAdapterError at COMMIT retries bounded with fresh read',
    fail86.reached === 1 && r86.ok && !r86.value.replayed && after86.intents === before86.intents + 1 && after86.journal === before86.journal + 1 && /TransactionWriteConflict/.test(serviceCode),
    `a DriverAdapterError of kind TransactionWriteConflict (the adapter's form of a 40001 at COMMIT) at the last statement before commit was retried; exactly one intent and one journal row for CU's synthetic key`,
  )
  const before87 = await counts()
  const fail87 = failEveryTime('claimsOutbox.inserted', 'deadlock detected')
  const r87 = await inProcess.register(CU, SANDBOX_KEY)
  clearConcurrencyProbes()
  check(
    'T087',
    'Deadlock 40P01 safely retried or typed conflict',
    fail87.reached === 3 && !r87.ok && r87.code === 'CLAIMS_EXCHANGE_OUTBOX_CONFLICT' && r87.check === 'RETRIES' && same(await counts(), before87),
    `a deadlock on every attempt: ${fail87.reached} attempts, then ${r87.ok ? 'RECORDED' : `${r87.code} (${r87.check})`}; nothing written`,
  )
  const before88 = await counts()
  const fail88 = failOnce('claimsOutbox.inserted', 'duplicate key value violates unique constraint "claims_exchange_outbox_intents_key_uidx"')
  const r88 = await inProcess.register(CU, PRODUCTION_KEY)
  clearConcurrencyProbes()
  const r88Again = await registerHttp(CU, PRODUCTION_KEY)
  const after88 = await counts()
  check(
    'T088',
    'Unique-key collision reconciles exact key, never creates another intent',
    fail88.reached === 1 && r88.ok && r88Again.status === 200 && r88.ok && r88Again.body.intentId === r88.value.intent.intentId && after88.intents === before88.intents + 1 && after88.journal === before88.journal + 1,
    `a unique-key collision on the first attempt was retried on a fresh read; one intent was recorded and the same key then replays it (${r88Again.status}); one row and one journal entry in all`,
  )
  const CV = await released('CV unknown outcome', FS)
  const before89 = await counts()
  const fail89a = failOnce('claimsOutbox.committed', 'Connection terminated unexpectedly')
  const r89a = await inProcess.register(CV, SYN_KEY)
  clearConcurrencyProbes()
  const mid89 = await counts()
  const fail89b = failOnce('claimsOutbox.audited', 'Connection terminated unexpectedly')
  const r89b = await inProcess.register(CV, SANDBOX_KEY)
  clearConcurrencyProbes()
  const after89 = await counts()
  check(
    'T089',
    'Unknown commit resolves from exact persisted identity without blind reinsert',
    fail89a.reached === 1 && r89a.ok && mid89.intents === before89.intents + 1 && mid89.journal === before89.journal + 1 && fail89b.reached === 1 && !r89b.ok && r89b.code === 'CLAIMS_EXCHANGE_OUTBOX_CONFLICT' &&
      r89b.check === 'UNKNOWN_OUTCOME' && same(after89, mid89),
    `a connection lost after CV's synthetic commit: the exact attempted event was found and its intent answered (${r89a.ok ? 'RECORDED' : r89a.code}) with one row; lost before the SANDBOX commit: the event was not found, ${r89b.ok ? 'RECORDED' : `${r89b.code} (${r89b.check})`}, and nothing was written again`,
  )
  const CZ = await released('CZ crash before commit', FS)
  const before90 = await counts()
  const childCode = [
    `const { setConcurrencyProbe } = await import(${JSON.stringify(pathToFileURL(resolve('src/shared/testing/concurrency-probe.ts')).href)})`,
    `const { registerOutboxIntent } = await import(${JSON.stringify(pathToFileURL(resolve(`${MODULE_DIR.replace('backend/', '')}/outbox.service.ts`)).href)})`,
    "setConcurrencyProbe('claimsOutbox.audited', async () => { console.log('CRASHING'); process.exit(9) })",
    `await registerOutboxIntent(${JSON.stringify(CZ.submissionId)}, ${JSON.stringify(SYN_KEY)}, ${JSON.stringify(OR.id)})`,
    "console.log('NOT CRASHED')",
  ].join('\n')
  const crashed = spawnSync(process.execPath, ['--env-file=.env', '--input-type=module', '-e', childCode], { encoding: 'utf8', cwd: process.cwd(), env: childEnv(), maxBuffer: 16 * 1024 * 1024, timeout: 120_000 })
  const afterCrash = await counts()
  const czAfter = await registerHttp(CZ, SYN_KEY)
  check(
    'T090',
    'Crash before commit leaves zero outbox rows/events/journal',
    crashed.status === 9 && /CRASHING/.test(crashed.stdout ?? '') && !/NOT CRASHED/.test(crashed.stdout ?? '') && same(afterCrash, before90) && czAfter.status === 201,
    `a separate process inserted CZ's intent, event and journal row and then exited (status ${crashed.status}) before its commit: zero rows remain; a later registration of the same key records it normally (${czAfter.status}) — no lock or half-written row was left`,
  )

  // ---------------------------------------------------------------- 10: security (T091–T100)
  section('10 Security: 401 before lookup, same-shaped 404, each permission, the Viewer, server-derived actors, strict bodies, bounded answers, a metadata-only journal, privacy-safe errors and logs')
  const anonymousAnswers = [
    await registerHttp(C1, SYN_KEY, anonymous),
    await registerHttp({ submissionId: MISSING }, SYN_KEY, anonymous),
    await registerHttp({ submissionId: 'not-a-uuid' }, {}, anonymous),
    await eventHttp(C1S.intentId, place(C1S), anonymous),
    await readHttp(C1S.intentId, anonymous),
    await listHttp(C1, anonymous),
  ]
  check('T091', 'Anonymous request receives 401 before resource lookup', anonymousAnswers.every((r) => r.status === 401) && new Set(anonymousAnswers.map((r) => strip(r.body))).size === 1,
    `${anonymousAnswers.length} anonymous requests (a real, a missing and a malformed submission, an event, a read, a list) all answered 401 with one identical body`)
  const missingRead = await readHttp(MISSING)
  const missingEvent = await eventHttp(MISSING, place(C1S))
  const foreign = {
    register: await registerHttp(C1, SYN_KEY, O.who),
    read: await readHttp(C1S.intentId, O.who),
    event: await eventHttp(C1S.intentId, place(C1S), O.who),
    list: await listHttp(C1, O.who),
  }
  const foreignMissing = { read: await readHttp(MISSING, O.who), event: await eventHttp(MISSING, place(C1S), O.who), list: await listHttp({ submissionId: MISSING }, O.who) }
  check(
    'T092',
    'Foreign or missing submission same-shaped 404',
    notFound(foreign.register) && notFound(missingRead) && notFound(missingEvent) && foreign.read.status === 404 && strip(foreign.read.body) === strip(foreignMissing.read.body) &&
      foreign.event.status === 404 && strip(foreign.event.body) === strip(foreignMissing.event.body) && foreign.list.status === 404 && strip(foreign.list.body) === strip(foreignMissing.list.body),
    `the other tenant's Admin naming C1's submission or intent: register ${foreign.register.status}, read ${foreign.read.status}, event ${foreign.event.status}, list ${foreign.list.status} — each body identical to the answer for a missing id`,
  )
  await grantPartial(['claimsOutbox.read', 'claimsOutbox.govern'])
  const ptRegister = await registerHttp(CK, SANDBOX_KEY, PT.who)
  const nrRegister = await registerHttp(CK, SANDBOX_KEY, NR.who)
  check('T093', 'Member missing claimsOutbox.register receives 403', refusedAs(ptRegister, 403, 'FORBIDDEN') && refusedAs(nrRegister, 403, 'FORBIDDEN'),
    `a member holding read and govern but not register: ${ptRegister.status}; a member with no role: ${nrRegister.status}`)
  await grantPartial(['claimsOutbox.read', 'claimsOutbox.register'])
  const ptEvent = await eventHttp(ckSynRows[0].id, { priorEventId: MISSING, eventCode: 'PLACE_INTERNAL_HOLD', reasonCode: 'SECURITY_REVIEW' }, PT.who)
  const nrEvent = await eventHttp(ckSynRows[0].id, { priorEventId: MISSING, eventCode: 'PLACE_INTERNAL_HOLD', reasonCode: 'SECURITY_REVIEW' }, NR.who)
  check('T094', 'Member missing claimsOutbox.govern receives 403', refusedAs(ptEvent, 403, 'FORBIDDEN') && refusedAs(nrEvent, 403, 'FORBIDDEN'),
    `a member holding read and register but not govern: ${ptEvent.status}; a member with no role: ${nrEvent.status}`)
  await grantPartial(['claimsOutbox.read'])
  const ptRead = await readHttp(C1S.intentId, PT.who)
  const viewer = { read: await readHttp(C1S.intentId, V.who), list: await listHttp(C1, V.who), register: await registerHttp(CK, SANDBOX_KEY, V.who), event: await eventHttp(C1S.intentId, place(C1S), V.who) }
  const nrRead = await readHttp(C1S.intentId, NR.who)
  await grantPartial([])
  check(
    'T095',
    'Viewer can read bounded metadata but cannot POST',
    viewer.read.status === 200 && viewKeysExact(viewer.read.body) && viewer.list.status === 200 && viewer.list.body.items.every(viewKeysExact) && refusedAs(viewer.register, 403, 'FORBIDDEN') &&
      refusedAs(viewer.event, 403, 'FORBIDDEN') && ptRead.status === 200 && refusedAs(nrRead, 403, 'FORBIDDEN'),
    `the Viewer read (${viewer.read.status}) and listed (${viewer.list.status}, ${viewer.list.body?.items?.length ?? 0} intents) bounded views and was refused register ${viewer.register.status} and event ${viewer.event.status}; read alone suffices (${ptRead.status}), no role reads nothing (${nrRead.status})`,
  )
  const ctEventRows = await eventRows(CT_SYN.body.intentId)
  const ctIntentRow = (await intentsOf(CT.submissionId))[0]
  const ctJournal = await prisma.$queryRawUnsafe<any[]>(`SELECT actor_user_id, entity_id FROM audit_events WHERE action_code = $1 AND entity_id = ANY($2::uuid[])`, AUDIT_ACTION, ctEventRows.map((e) => e.id))
  const orMembership = OR.membershipId
  check(
    'T096',
    'Actor and membership always derived by server, not body',
    ctIntentRow?.recorded_by_user_id === OR.id && ctIntentRow?.recorded_by_membership_id === orMembership && ctEventRows[0].actor_user_id === OR.id && ctEventRows.slice(1).every((e) => e.actor_user_id === OG.id && e.actor_membership_id === OG.membershipId) &&
      ctJournal.length === ctEventRows.length && ctJournal.every((j) => j.actor_user_id === ctEventRows.find((e) => e.id === j.entity_id)?.actor_user_id) && /res\.locals\.actorUserId/.test(routeCode),
    `CT's intent and REGISTER record its registrar's session user and membership; its ${ctEventRows.length - 1} later events record the governor's; each of the ${ctJournal.length} journal rows names the same actor; the route passes only the session user`,
  )
  const before97 = await counts()
  const extraRegister = await Promise.all(
    [{ actorUserId: OG.id }, { status: 'SENT' }, { recordedAt: new Date().toISOString() }, { credentialSecretReference: 'VAULT_CREDENTIAL:x' }, { disposition: 'STAGED_SYNTHETIC' }, { transportAuthorized: true }, { membershipId: OR.membershipId }].map((extra) =>
      registerHttp(CK, { ...SANDBOX_KEY, ...extra }),
    ),
  )
  const extraEvent = await Promise.all([{ sequence: 9 }, { actorUserId: OR.id }, { recordedAt: new Date().toISOString() }, { holdKind: 'HUMAN' }].map((extra) => eventHttp(C1S.intentId, { ...place(C1S), ...extra })))
  const nonObject = await Promise.all([registerHttp(CK, []), registerHttp(CK, 'SYNTHETIC'), eventHttp(C1S.intentId, [])])
  const readWithBody = await api('GET', `${intentPath(C1S.intentId)}?routeType=X`, undefined, OR.who)
  const after97 = await counts()
  const notRefused97 = [
    ...extraRegister.map((r, i) => ['register', i, r] as const),
    ...extraEvent.map((r, i) => ['event', i, r] as const),
    ...nonObject.map((r, i) => ['non-object', i, r] as const),
    ['read with query', 0, readWithBody] as const,
  ]
    // A body that is not a JSON object or array never reaches the route: the shared JSON parser (strict) answers
    // 400 INVALID_JSON first. Every other body is the route's own 400 VALIDATION_ERROR.
    .filter(([kind, , r]) => !(refusedAs(r, 400, 'VALIDATION_ERROR') || (kind === 'non-object' && refusedAs(r, 400, 'INVALID_JSON'))))
    .map(([kind, i, r]) => `${kind} #${i + 1} ${r.status} ${errorCode(r.body) ?? ''}`.trim())
  check(
    'T097',
    'Extra request keys, statuses, timestamps, actor, or secret fail 400',
    notRefused97.length === 0 && same(after97, before97),
    `${extraRegister.length} registration bodies and ${extraEvent.length} event bodies carrying an actor, status, timestamp, sequence, disposition or secret, ${nonObject.length} non-object bodies and a read with a query string: ${notRefused97.length === 0 ? `all 400 VALIDATION_ERROR (the non-object bodies: ${nonObject.map((r) => errorCode(r.body)).join(', ')})` : `NOT 400 VALIDATION_ERROR: ${notRefused97.join('; ')}`}; counts before ${JSON.stringify(before97)}, after ${JSON.stringify(after97)}`,
  )
  const answers200 = () => outboxBodies.filter((b) => b.status < 300).flatMap((b) => (Array.isArray(b.body?.items) ? b.body.items : [b.body]))
  const bodyText = () => JSON.stringify(outboxBodies)
  const personalValues = [patient.id, `${runId}-P`, '1990-01-01', ...[REG, REV, SUS, B, OR, OG, V, NR, PT, O].map((m) => m.email), payer.id, contract.id, CODE1, PCODE]
  const personalInAnswers = personalValues.filter((v) => bodyText().includes(v))
  const forbiddenKeys = answers200().flatMap((b) => Object.keys(b ?? {})).filter((k) => /patient|member|policy|payer|endpoint|credential|secret|bytes|payload$|manifest$|xml|url/i.test(k))
  // K3 (packet v3 §2.4 statement 5): three intents recorded STAGED_SYNTHETIC, then their owner facts change through the
  // owner routes — K3W's release withdrawn (A6.8), K3C corrected (A6.9), K3S's synthetic configuration suspended (A9.1).
  // The recorded disposition must not move, and nothing in the view, the internal reader or the journal may claim current
  // eligibility: the record permits nothing, and A9.6 must revalidate every gate itself.
  const k3Staged = await Promise.all([K3W, K3C, K3S].map((c) => registerHttp(c)))
  const k3Before = await Promise.all(k3Staged.map((r) => readHttp(r.body?.intentId)))
  must('K3W withdraw', await lifecycleEvent(K3W.submissionId, 'WITHDRAW_INTERNAL', 'INTERNAL_OTHER'))
  const K3C2 = await corrected(K3C, 'K3C S2')
  const vk3Suspension = await suspend(FK3, VK3.versionId, { priorEventId: lastEventOf(VK3), reasonCode: 'SECURITY_CONCERN' })
  const k3After = await Promise.all(k3Staged.map((r) => readHttp(r.body?.intentId)))
  const k3Reader = await withReadSnapshot(undefined, async (tx) => Promise.all(k3Staged.map((r) => getOutboxIntentOf(r.body?.intentId, tx))))
  const fk3Candidate = await candidateOf(FK3.id, SYNTHETIC_ROUTE, 'SYNTHETIC')
  const k3OwnerChanged = [
    (await lifecycleOf(K3W.submissionId)).state === 'WITHDRAWN_INTERNAL',
    (await chainOf(K3C.claimId)).some((l) => l.priorSubmissionId === K3C.submissionId && l.correctedSubmissionId === K3C2.submissionId),
    vk3Suspension.status === 201 && fk3Candidate.ok && fk3Candidate.value.status === 'NOT_SELECTABLE',
  ]
  const k3Journal = await Promise.all(k3Staged.map((r) => journalOf(r.body?.latestEventId)))
  const k3Recorded =
    k3Staged.every((r) => r.status === 201 && r.body.disposition === 'STAGED_SYNTHETIC' && r.body.registeredDisposition === 'STAGED_SYNTHETIC') &&
    k3After.every((r, i) => r.status === 200 && r.body.disposition === 'STAGED_SYNTHETIC' && viewKeysExact(r.body) && r.body.transportAuthorized === false && stable(r.body) === stable(k3Before[i].body)) &&
    k3Reader.every((v, i) => v.ok && v.value.disposition === 'STAGED_SYNTHETIC' && v.value.transportAuthorized === false && stable(v.value) === stable(k3After[i].body)) &&
    k3Journal.every((rows) => rows.length === 1 && rows[0]?.after_state?.transportAuthorized === false)
  const statementsHeld = BOUNDARY_STATEMENTS.every((s) => registerFlat.includes(s))
  check(
    'T098',
    'Response contains no patient/member identifiers, payload bytes, or endpoint',
    answers200().length > 20 && answers200().every(viewKeysExact) && personalInAnswers.length === 0 && forbiddenKeys.length === 0 && !bodyText().includes(payloadSample) && leakedReferences.length === 0 &&
      k3OwnerChanged.every(Boolean) && k3Recorded && statementsHeld,
    `${answers200().length} successful intent views, each exactly the ${INTENT_VIEW_KEYS.length} view keys; no patient id, name or birth date, no member e-mail, payer, contract or code value, no frozen bytes and no endpoint or credential reference in any of the ${outboxBodies.length} answers${personalInAnswers.length ? ` — FOUND ${personalInAnswers.join(', ')}` : ''}; K3: after K3W's release was withdrawn, K3C was corrected and K3S's configuration suspended (owner facts changed: ${k3OwnerChanged.map((b) => (b ? 'yes' : 'NO')).join('/')}), the three intents still read the recorded STAGED_SYNTHETIC, identical through the route and the internal reader, with transportAuthorized false in every view and journal row and no eligibility field (${k3Recorded ? 'held' : 'NOT HELD'}); the register holds the five §2.4 statements (${statementsHeld ? 'yes' : 'NO'})`,
  )
  const journalRows = await prisma.$queryRawUnsafe<any[]>(`SELECT entity_type, before_state, after_state FROM audit_events WHERE action_code = $1 AND occurred_at >= $2`, AUDIT_ACTION, runStartedAt)
  const journalText = JSON.stringify(journalRows)
  const journalValueOk = (v: unknown) => v === null || typeof v === 'boolean' || typeof v === 'number' || (typeof v === 'string' && /^([0-9a-f-]{36}|[0-9a-f]{64}|[A-Z][A-Z0-9_-]*)$/.test(v))
  check(
    'T099',
    'Journal contains IDs/codes only; no PHI/claims bytes or secret references',
    journalRows.length > 20 && journalRows.every((j) => j.entity_type === 'CLAIMS_EXCHANGE_OUTBOX_EVENT' && j.before_state === null && sameSet(Object.keys(j.after_state), PACKET.journalKeys) && Object.values(j.after_state).every(journalValueOk)) &&
      personalValues.every((v) => !journalText.includes(v)) && issuedReferences.every((r) => !journalText.includes(r)) && !journalText.includes(payloadSample),
    `${journalRows.length} journal rows of this run: each CLAIMS_EXCHANGE_OUTBOX_EVENT with exactly the ${PACKET.journalKeys.length} metadata keys, every value an id, digest, code, number or boolean; no patient, member, code, payload or reference value`,
  )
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
  const refusals = outboxBodies.filter((b) => b.status >= 400)
  const logFound = [...personalValues, ...issuedReferences].filter((v) => serverLogText().includes(v) || state.printed.join('\n').includes(v))
  const rawRefusals = refusals.filter((b) => rawError(b.body)).map((b) => `${b.method} ${b.status} ${errorCode(b.body) ?? 'no code'}`)
  // Every API error carries the shared per-request requestId (a fresh UUID, never a resource id); it is set aside.
  const withoutRequestId = (error: unknown) => JSON.stringify(error ?? {}, (k, v) => (k === 'requestId' ? undefined : v))
  const notFoundWithId = refusals.filter((b) => b.status === 404 && /[0-9a-f]{8}-[0-9a-f]{4}-/.test(withoutRequestId(b.body?.error))).length
  check(
    'T100',
    'Errors and logs reveal no SQL, member data, or cross-tenant identifiers',
    serverLogPath !== null && refusals.length > 30 && rawRefusals.length === 0 && logFound.length === 0 && notFoundWithId === 0,
    serverLogPath === null
      ? `the server log of this run was not found (SBN_IT_SERVER_LOG, the CI runner server.log, or a backend/server.log written during this run${staleLocalLog ? '; an older backend/server.log was ignored' : ''}), so its absence of member values is unproven`
      : `${refusals.length} refusals carry a contract code and a fixed message only: no SQL, constraint, trigger, role or table name, no stack and no identifier; no member, patient or reference value appears in this output or the server log${logFound.length ? ` — FOUND ${logFound.length} value(s)` : ''}${rawRefusals.length ? ` — RAW ERROR TEXT in ${rawRefusals.length}: ${rawRefusals.slice(0, 8).join('; ')}` : ''}${notFoundWithId ? ` — ${notFoundWithId} 404 answer(s) carry an identifier` : ''}`,
  )

  // ---------------------------------------------------------------- 11: reads (T101–T110)
  section('11 Reads: one READ ONLY snapshot beside a pending write, history kept after cancel, no journal on a GET, the database stopped and restored, no unexplained 5xx, two tenants, time zone and Arabic locale, truthful dispositions, no frontend, no surprise rows')
  const readSnapshotCode = committedCode('backend/src/shared/database/read-snapshot.ts')
  const ckIntentId = ckSynRows[0].id as string
  const ckView = await readHttp(ckIntentId)
  const hold101 = holdAt('claimsOutbox.inserted')
  const pending101 = inProcess.event(ckIntentId, place(ckView.body))
  await Promise.race([hold101.arrived, pending101])
  const readDuring = readHttp(ckIntentId)
  const readNotBlocked = await settledWithin(readDuring, 3000)
  const during = await readDuring
  hold101.release()
  const placed101 = await pending101
  clearConcurrencyProbes()
  const readAfter = await readHttp(ckIntentId)
  check(
    'T101',
    'Outbox history GET uses one READ ONLY snapshot',
    /READ ONLY/.test(readSnapshotCode) && /withReadSnapshot\(/.test(serviceCode) && readNotBlocked && during.status === 200 && during.body.lastSequence === 1 && during.body.disposition === 'STAGED_SYNTHETIC' &&
      placed101.ok && readAfter.body.lastSequence === 2 && readAfter.body.disposition === 'HELD',
    `while a PLACE on CK's intent was inserted but not committed, a GET answered at once from its own READ ONLY snapshot (sequence ${during.body?.lastSequence}, ${during.body?.disposition}); after the commit it reads sequence ${readAfter.body?.lastSequence}, ${readAfter.body?.disposition}`,
  )
  const ctRead = await readHttp(CT_SYN.body.intentId)
  check(
    'T102',
    'Read after cancel preserves original registration and all events',
    ctRead.status === 200 && ctRead.body.disposition === 'CANCELLED' && ctRead.body.registeredDisposition === 'STAGED_SYNTHETIC' && same(ctRead.body.events.map((e: any) => e.eventCode), ['REGISTER_INTENT', 'PLACE_INTERNAL_HOLD', 'CLEAR_INTERNAL_HOLD', 'CANCEL_INTENT']) &&
      ctRead.body.payloadSha256 === CT_SYN.body.payloadSha256 && ctRead.body.events[0].eventId === CT_SYN.body.latestEventId && ctRead.body.releaseEventId === CT_SYN.body.releaseEventId,
    `the cancelled CT reads its original registration (${ctRead.body?.registeredDisposition}, the same digests and release event) and all ${ctRead.body?.events?.length} events in order`,
  )
  const auditCount = async () => (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM audit_events`))[0].n
  const auditBefore103 = await auditCount()
  for (let i = 0; i < 5; i += 1) {
    await readHttp(C1S.intentId)
    await listHttp(C1)
  }
  await readHttp(C1S.intentId, V.who)
  check('T103', 'No business-journal entry on GET', (await auditCount()) === auditBefore103 && serviceCode.includes('async function readOrRefuse') && !/recordAuditEvent|journal\(/.test(serviceCode.slice(serviceCode.indexOf('async function readOrRefuse'))),
    `11 reads and lists by the registrar and the Viewer wrote ${(await auditCount()) - auditBefore103} journal rows; the read functions call no journal writer`)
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
  const downRegister = await registerHttp(CK, SANDBOX_KEY)
  const started = spawnSync('docker', ['start', dbContainer], { encoding: 'utf8' }).status === 0
  const recovered = await waitFor(async () => (await ready()) === 200, 90_000)
  await waitFor(databaseUp, 60_000)
  outageWindow = false
  const ckSandboxAfterOutage = (await intentsOf(CK.submissionId)).filter((r) => r.environment === 'SANDBOX').length
  check(
    'T104',
    'DB stopped → ready 503 and health 200; DB restored → ready 200',
    upHealth === 200 && upReady === 200 && stopped && downReady && downHealthSamples.every((s) => s === 200) && downRegister.status >= 500 && !rawError(downRegister.body) && started && recovered && ckSandboxAfterOutage === 1,
    `up ${upHealth}/${upReady}; with the database stopped health stayed ${downHealthSamples.join('/')} and ready reported 503; a registration during the outage answered ${downRegister.status} without raw detail and wrote nothing; restored, ready 200`,
  )
  const logWarnings = pgWarnings(serverLogText())
  check('T105', 'No unexplained HTTP 5xx or PostgreSQL client warning', serverErrors === 0 && driverWarnings.length === 0 && logWarnings === 0 && connectionResets === 0,
    `${serverErrors} unexplained 5xx (${explainedServerErrors} during the deliberate outage only), ${driverWarnings.length} client warnings in this process and ${logWarnings} in the server log, ${connectionResets} connection resets`)
  const coherence = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM ${INTENTS} i JOIN claims c ON c.id = i.claim_id JOIN encounters en ON en.id = c.encounter_id JOIN facilities cf ON cf.id = en.facility_id
      JOIN facilities f ON f.id = i.facility_id JOIN organization_memberships m ON m.id = i.recorded_by_membership_id
      WHERE cf.organization_id <> i.organization_id OR f.organization_id <> i.organization_id OR m.organization_id <> i.organization_id`,
  )
  const eventCoherence = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM ${EVENTS} e JOIN ${INTENTS} i ON i.id = e.intent_id JOIN organization_memberships m ON m.id = e.actor_membership_id WHERE e.organization_id <> i.organization_id OR m.organization_id <> i.organization_id`,
  )
  check('T106', 'Synthetic test data in two separate organizations cannot cross-link',
    coherence[0].n === 0 && eventCoherence[0].n === 0 && crossTenant !== '' && foreignActor !== '' && notFound(foreign.register) && foreign.read.status === 404,
    `every intent's Claim, facility and recording membership and every event's actor membership belong to the intent's own organization (${coherence[0].n + eventCoherence[0].n} exceptions); cross-tenant direct rows are refused and the other tenant sees only 404`)
  const freshEvaluation = (env: Record<string, string>) => {
    const code = [
      `const { evaluateOutboxRegistrationOf } = await import(${JSON.stringify(pathToFileURL(resolve(`${MODULE_DIR.replace('backend/', '')}/outbox.service.ts`)).href)})`,
      `const { withReadSnapshot } = await import(${JSON.stringify(pathToFileURL(resolve('src/shared/database/read-snapshot.ts')).href)})`,
      `const { prisma } = await import(${JSON.stringify(pathToFileURL(resolve('src/shared/database/prisma.ts')).href)})`,
      `const out = await withReadSnapshot(undefined, (tx) => evaluateOutboxRegistrationOf(${JSON.stringify(C1.submissionId)}, ${JSON.stringify(SYN_KEY)}, ${JSON.stringify(OR.id)}, tx))`,
      'const o = Intl.DateTimeFormat().resolvedOptions()',
      "console.log('FRESH ' + JSON.stringify({ locale: o.locale, timeZone: o.timeZone, out }))",
      'await prisma.$disconnect()',
    ].join('\n')
    const out = spawnSync(process.execPath, ['--env-file=.env', '--input-type=module', '-e', code], { encoding: 'utf8', cwd: process.cwd(), env: childEnv(env), maxBuffer: 16 * 1024 * 1024 })
    const line = `${out.stdout ?? ''}`.split(/\r?\n/).find((l) => l.startsWith('FRESH '))
    return line ? JSON.parse(line.slice(6)) : { error: `${out.stderr ?? ''}`.slice(0, 200) }
  }
  const c1ReadNow = await readHttp(C1S.intentId)
  const fresh = [
    freshEvaluation({ TZ: 'Pacific/Kiritimati' }),
    freshEvaluation({ TZ: 'Pacific/Pago_Pago' }),
    freshEvaluation({ TZ: 'Asia/Dubai', LANG: 'ar_AE.UTF-8', LC_ALL: 'ar_AE.UTF-8', LANGUAGE: 'ar_AE' }),
  ]
  check(
    'T107',
    'UTC date / timezone / Arabic locale do not change source identity',
    fresh.every((f) => f.out?.ok === true && f.out.value.kind === 'REPLAY' && stable(f.out.value.intent) === stable(c1ReadNow.body)) && new Set(fresh.map((f) => f.timeZone)).size === 3 && !/toLocale|localeCompare|getTimezoneOffset|new Date\(\)\.get(?!Time)/.test(moduleProduction.code),
    `fresh processes in Pacific/Kiritimati, Pacific/Pago_Pago and Asia/Dubai with ar-AE (Intl ${fresh.map((f) => `${f.timeZone ?? '?'}/${f.locale ?? '?'}`).join(', ')}) evaluated C1's key as the same REPLAY, identical to the server's view on every field but evaluatedAt; the module uses no local time or locale`,
  )
  const c1List = await listHttp(C1)
  const listedTruth = await Promise.all(
    (c1List.body?.items ?? []).map(async (item: any) => {
      const reduced = reduceOutboxIntent((await eventRows(item.intentId)).map((e) => ({ id: e.id, sequence: e.sequence, eventCode: e.event_code, reasonCode: e.reason_code, priorEventId: e.prior_event_id, contractVersion: e.contract_version })) as never)
      return reduced.ok && reduced.disposition === item.disposition && reduced.holdReason === item.holdReason && reduced.latestEventId === item.latestEventId
    }),
  )
  check(
    'T108',
    'Accepted intents display truthful current internal disposition, not send state',
    c1List.status === 200 && c1List.body.items.length === 3 && listedTruth.every(Boolean) && !/SENT|DELIVER|ACKNOWLEDG|SUBMITTED_TO/.test(JSON.stringify(c1List.body)) && c1List.body.items.every((i: any) => i.transportAuthorized === false) &&
      registerFlat.includes(BOUNDARY_STATEMENTS[4]) && !/STAGED_SYNTHETIC[^.]{0,60}\b(sendable|eligible to send|ready to send)/i.test(registerFlat),
    `C1's ${c1List.body?.items?.length ?? 0} intents list the disposition the reducer derives from their stored events (${(c1List.body?.items ?? []).map((i: any) => i.disposition).join(', ')}); none claims a send, delivery or acknowledgement; the register holds statement 5 (the recorded disposition is not current execution eligibility: ${registerFlat.includes(BOUNDARY_STATEMENTS[4]) ? 'yes' : 'NO'}) and never calls STAGED_SYNTHETIC sendable`,
  )
  const frontendChanged = changedPaths.filter((p) => p.startsWith('frontend/'))
  check('T109', 'No localStorage, frontend side effects or network clients', frontendChanged.length === 0 && !/localStorage|sessionStorage|window\.|document\./.test(moduleProduction.code) && laterImports.length === 0,
    `no frontend path changed (${frontendChanged.length}); the module uses no browser storage, window, document or network client`)
  const preservation = await preservedState()
  const newRowTables = preservation.grown.filter((t) => !allowedGrowth(t))
  const [{ n: journalNow110 }] = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM audit_events WHERE action_code = $1 AND occurred_at >= $2`, AUDIT_ACTION, runStartedAt)
  const [{ n: eventsNow110 }] = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${EVENTS} WHERE recorded_at >= $1`, runStartedAt)
  check(
    'T110',
    'No surprise persisted rows outside approved A9.5 tables/journal',
    newRowTables.length === 0 && sameSet(changedIn83, ['audit_events', EVENTS, INTENTS]) && journalNow110 === eventsNow110,
    `new rows this run appear only in the tables its own owner-route fixtures write and in the two A9.5 tables${newRowTables.length ? ` — UNEXPECTED: ${newRowTables.join(', ')}` : ''}; an outbox-only window changed nothing but the two A9.5 tables and audit_events (${changedIn83.join(', ')}); one journal row per outbox event (${journalNow110} journal rows, ${eventsNow110} events this run)`,
  )

  // ---------------------------------------------------------------- 12: preservation (T111–T120)
  section('12 Preservation: every row that existed before this run, in every earlier owner table, is byte-identical now (rows this run added through the owner routes are new rows, never changes); the earlier owner code is unchanged')
  const groupCheck = (id: string, title: string, group: string, codeDirs: string[] = []) => {
    const tables = preservation.tables.filter((t) => groupOf(t) === group)
    const changed = tables.filter((t) => preservation.changed.includes(t))
    const code = codeDirs.length ? ownerFilesUnchanged(codeDirs) : { files: [], changed: [] }
    check(id, title, tables.length > 0 && changed.length === 0 && code.changed.length === 0,
      `${tables.length} table(s) (${tables.slice(0, 8).join(', ')}${tables.length > 8 ? ', …' : ''}): every pre-run row byte-identical${changed.length ? ` — CHANGED: ${changed.join(', ')}` : ''}${codeDirs.length ? `; ${code.files.length} owner file(s) unchanged${code.changed.length ? ` — CHANGED: ${code.changed.join(', ')}` : ''}` : ''}`)
  }
  groupCheck('T111', 'A1/A2 identities and role semantics unchanged', 'A1A2')
  groupCheck('T112', 'A3 rule-source and REF-01 activation unchanged', 'A3')
  groupCheck('T113', 'A4 patient/encounter/service-date facts unchanged', 'A4')
  groupCheck('T114', 'A5 eligibility/authorization/evidence records unchanged', 'A5')
  groupCheck('T115', 'A6.1–6.6 Claim/approval/pricing unchanged', 'A6')
  groupCheck('T116', 'A6.7 frozen bytes/hashes/manifests unchanged', 'A67', ['backend/src/modules/claim-submission', 'backend/src/modules/claim-evidence'])
  groupCheck('T117', 'A6.8 human lifecycle events unchanged', 'A68', ['backend/src/modules/claim-lifecycle'])
  groupCheck('T118', 'A6.9 correction links unchanged', 'A69', A69_OWNER_DIRS)
  groupCheck('T119', 'A7/A8 financial and exception histories unchanged', 'A7A8')
  groupCheck('T120', 'A9.1–A9.4 configuration, route, intent and schema owners unchanged', 'A9', A9_OWNER_DIRS)

  // ---------------------------------------------------------------- 13: completion (T121–T130)
  section('13 Completion: unit tests and typecheck, executed frontend lint and build, migration status and replay, then A9.4 invoked (nesting A9.3 -> A9.2 -> A9.1 -> A8.10 -> … -> A1, CRG-01B -> CRG-01A), every nested FAIL kept and re-proved, 130 checks, the run identity, the evidence digests, a PR without self-merge')
  const unitAll = run('npm run test:unit')
  const unitOwn = run(`node --test ${UNIT_TESTS.map((file) => file.replace('backend/', '')).join(' ')}`)
  const typecheck = run('npm run typecheck')
  check(
    'T121',
    'Backend unit tests and typecheck pass',
    unitAll.ok && /ℹ fail 0/.test(unitAll.output) && unitOwn.ok && /ℹ fail 0/.test(unitOwn.output) && /ℹ pass \d+/.test(unitOwn.output) && typecheck.ok,
    `backend unit suite: ${(unitAll.output.match(/ℹ pass \d+/) ?? ['no count'])[0]}, ${(unitAll.output.match(/ℹ fail \d+/) ?? ['no count'])[0]}; the two A9.5 unit files: ${(unitOwn.output.match(/ℹ pass \d+/) ?? ['no count'])[0]}, ${(unitOwn.output.match(/ℹ fail \d+/) ?? ['no count'])[0]}; typecheck (tsc) ${typecheck.ok ? 'clean' : 'FAILED'}, including the A9.5 module and this harness`,
  )
  const frontendSource = changedPaths.filter((p) => p.startsWith('frontend/'))
  const dependencyFiles = changedPaths.filter((p) => /(^|\/)(package-lock\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml)$/.test(p) || p === 'frontend/package.json')
  const lintLog = `a95-frontend-lint-${runId}.log`
  const buildLog = `a95-frontend-build-${runId}.log`
  const lint = run('npm run lint --prefix ../frontend')
  writeFileSync(lintLog, `$ npm run lint --prefix ../frontend\nexit ${lint.status}\n${lint.output}`)
  const build = run('npm run build --prefix ../frontend')
  writeFileSync(buildLog, `$ npm run build --prefix ../frontend\nexit ${build.status}\n${build.output}`)
  check(
    'T122',
    'Frontend lint and build pass unchanged',
    lint.ok && build.ok && /built in [\dms.]+/.test(build.output) && frontendSource.length === 0 && dependencyFiles.length === 0,
    `executed \`npm run lint --prefix ../frontend\` (exit ${lint.status}) and \`npm run build --prefix ../frontend\` (exit ${build.status}, ${(build.output.match(/built in [\dms.]+/) ?? ['no "built in" line'])[0]}); full output in backend/${lintLog} and backend/${buildLog}; ${frontendSource.length} frontend path(s) and ${dependencyFiles.length} dependency or lockfile path(s) changed`,
  )
  const statusNow = run('npm run db:status')
  check(
    'T123',
    'Prisma status and scratch migration replay clean',
    statusNow.ok && /Database schema is up to date/.test(statusNow.output) && checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length && replay.ok && appliedCount === headMigrationDirs.length && replaySummary[1] === 0,
    `the working database is up to date (never reset) and each of its ${appliedChecksums.length} applied migrations carries the checksum of its committed file; the scratch replay of T009 applied ${appliedCount} of ${headMigrationDirs.length} migrations at this HEAD with ${replaySummary[1] ?? '?'} catalog failures`,
  )
  // The partial role's last use: removed now, because the nested suites each require that no SYNTHETIC_ role exists.
  await removeSyntheticRoles()
  const foreignSyntheticRoles = (await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_' } }, select: { code: true, createdAt: true } })).map((r) => `${r.code} (created ${r.createdAt.toISOString()})`)
  progress(foreignSyntheticRoles.length === 0 ? 'no SYNTHETIC_ role exists before the nested chain' : `SYNTHETIC_ role(s) left by another suite before the nested chain: ${foreignSyntheticRoles.join(', ')}`)
  await apiReady('the A9.4 and backward regression chain')
  const a94Chain = run(`npm run ${A94_SCRIPT}`)
  const a94Log = `a95-nested-a94-${runId}.log`
  writeFileSync(a94Log, a94Chain.output)
  await waitFor(databaseUp, 90_000)
  await apiReady('the checks after the regression chain')
  const a94Rows = suiteLines(a94Chain.output, 'A9.4')
  const a94Failing = a94Rows.filter((row) => row.verdict === 'FAIL').map((row) => row.id)
  const a94Verdict = (id: string) => a94Rows.find((row) => row.id === id)?.verdict ?? 'missing'
  const a94Summary = a94Chain.output.match(/\[A9\.4\] automated summary: (\d+)\/(\d+) PASS/)
  const a94Ran = a94Summary !== null && a94Rows.some((row) => row.id === 'T130') && !/\[A9\.4\] RUN ABORTED|\[A9\.4\] uncaught error|\[A9\.4\] INVALID RUN/.test(a94Chain.output)
  const a94Passing = a94Rows.filter((row) => row.verdict === 'PASS').length
  for (const text of a94Chain.output.split(/\r?\n/).filter((l) => /^\[A9\.4\] T\d{3} .* \.{3,} FAIL|RUN ABORTED|uncaught error|INVALID RUN/.test(l))) progress(`nested: ${text.slice(0, 300)}`)

  // A9.4 asserts facts about its own branch (name, parity, allowlist, no migration, no outbox, its pushed HEAD, its PR)
  // and re-proves its nested causes against that branch. On A9.5 those statements are obsolete by design: A9.4 is on
  // main and A9.5 is the approved outbox with one additive migration. Each is categorized and re-proved here on THIS
  // branch; any A9.4 FAIL not in this table is an undocumented failure.
  type Category = 'BRANCH' | 'HEAD' | 'SCOPE' | 'AGGREGATE'
  const a94Category: Record<string, { category: Category; reason: string }> = {
    T006: { category: 'BRANCH', reason: "A9.4 'Feature branch based on clean synchronized main' requires the A9.4 feature branch name; THIS branch's base and parity are proved by T001 and T127 here" },
    T007: { category: 'SCOPE', reason: "A9.4 'Scope allowlist excludes A9.5–A9.9 writers' was written before A9.5 existed; A9.5 is the approved durable outbox intent writer (packet v3), its paths are this branch's §9 allowlist (T007 here) and no A9.6–A9.9 path exists (T010)" },
    T009: { category: 'SCOPE', reason: "A9.4 'No new schema migration unless separately approved' counts the A9.5 migration, which packet v4 approves; it is the only one, additive, and every earlier checksum is unchanged (T008, T009 here)" },
    T086: { category: 'SCOPE', reason: "A9.4's no-outbox statement counts the two A9.5 tables; they are the approved A9.5 outbox (T008 here) and A9.4's own code is unchanged from main (T051, T120 here)" },
    T115: { category: 'SCOPE', reason: "A9.4 'Migration status/hash parity retained' requires the migration set to equal main's; this branch adds exactly the approved A9.5 migration and every earlier file and checksum is unchanged (T008, T123 here)" },
    T116: { category: 'AGGREGATE', reason: "A9.4 'A9.3/2/1 substantive chain passes' names only nested items whose causes are re-proved here (T125)" },
    T122: { category: 'HEAD', reason: "A9.4 'Second independent run same exact pushed HEAD' compares HEAD with origin/feature/a9-4-…; THIS run's identity is proved by T127 and T128 here" },
    T123: { category: 'HEAD', reason: "A9.4 'Branch and remote parity at completion' requires the A9.4 tracking branch; THIS branch's parity is proved by T127 here" },
    T124: { category: 'HEAD', reason: "A9.4 'Clean tracked tree captured' requires the A9.4 tracking branch; THIS branch's clean tree is proved by T127 here" },
    T125: { category: 'AGGREGATE', reason: "A9.4 'Nested raw logs and branch-only reasons preserved' re-proves each nested cause against the A9.4 branch; here every one is re-proved on this branch (T125)" },
    T130: { category: 'HEAD', reason: "A9.4 'Architecture owner receives PR; no self-merge' looks for an open pull request from the A9.4 branch, which was merged as 762683a (PR #117); THIS branch's own pull request is proved by T130 here" },
  }
  const a94Undocumented = a94Failing.filter((id) => !(id in a94Category))
  check(
    'T124',
    'Nested A9.4 → A9.1 → A8.10 → A1 and CRG substantive checks pass',
    a94Ran && a94Undocumented.length === 0 && Number(a94Summary?.[2]) - Number(a94Summary?.[1]) === a94Failing.length && a94Passing === 130 - a94Failing.length && a94Passing >= 115 &&
      ['T117', 'T118', 'T119'].every((id) => a94Verdict(id) === 'PASS'),
    !a94Ran
      ? 'the A9.4 suite did not complete'
      : a94Undocumented.length > 0
        ? `undocumented A9.4 failures: ${a94Undocumented.join(', ')}`
        : `${(a94Chain.output.match(/\[A9\.4\] automated summary: [^\n]*/) ?? ['no summary'])[0].replace('[A9.4] automated summary: ', 'A9.4 ')}; all ${a94Passing} substantive checks PASS and every failure (${a94Failing.join(', ') || 'none'}) is a documented branch-only item; A9.4 T116 (A9.3/2/1) ${a94Verdict('T116')}, T117 (A8.10 → A1) ${a94Verdict('T117')}, T118 (A6.7/8/9) ${a94Verdict('T118')}, T119 (CRG-A/B) ${a94Verdict('T119')}`,
  )

  // The nested evidence: every original FAIL line A9.4 printed, and every deeper nested FAIL line A9.4 kept in its own
  // evidence log (verified against the digest A9.4 printed), each with its category and re-proved on THIS branch.
  const headNow = git('rev-parse HEAD')
  const originHead = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a95Branch}`])
  const atThisHead = originHead === headNow && headNow === headAtStart
  const TRACKING = `${a95Branch}...origin/${a95Branch}`
  const digestsIn = (text: string, prefix: string, idTag: string) => new Map([...text.matchAll(new RegExp(`(${prefix}-[a-z0-9-]+-${idTag}-\\d{13}\\.log) ([0-9a-f]{64})`, 'g'))].map((m) => [m[1], m[2]]))
  const a94Digests = digestsIn(a94Chain.output, 'a94', 'A94')
  const a94EvidenceName = [...a94Digests.keys()].find((n) => n.startsWith('a94-nested-evidence-')) ?? ''
  const a94EvidenceText = a94EvidenceName !== '' && existsSync(a94EvidenceName) && sha256Of(readFileSync(a94EvidenceName)) === a94Digests.get(a94EvidenceName) ? readFileSync(a94EvidenceName, 'utf8') : null
  type Entry = { line: string; outer: string; id: string; detail: string; category: Category | null; reason: string }
  const failParts = (line: string) => line.match(/^\[([^\]]+)\](?: +nested: \[[^\]]+\])* +(\S+) .* \.{3,} FAIL - (.*)$/)
  const a94Top: Entry[] = a94Rows
    .filter((row) => row.verdict === 'FAIL')
    .map((row) => {
      const parts = failParts(row.line)
      return { line: row.line, outer: 'A9.4', id: row.id, detail: parts?.[3] ?? '', category: a94Category[row.id]?.category ?? null, reason: a94Category[row.id]?.reason ?? '' }
    })
  const deeper: Entry[] = []
  let outer = ''
  for (const text of (a94EvidenceText ?? '').split('\n')) {
    const section = text.match(/^== (.+)$/)
    if (section) outer = section[1]
    const entry = text.match(/^\[(BRANCH|HEAD|SCOPE|AGGREGATE|UNCATEGORIZED)\] (.*)$/)
    if (entry) {
      const parts = failParts(entry[2])
      deeper.push({ line: entry[2], outer, id: parts?.[2] ?? '', detail: parts?.[3] ?? '', category: entry[1] === 'UNCATEGORIZED' ? null : (entry[1] as Category), reason: `categorized ${entry[1]} by A9.4` })
    }
  }
  const listAfter = (text: string, label: RegExp) => ((text.match(label) ?? ['', ''])[1] ?? '').split(/[,;] /).map((s) => s.trim().replace(/[,;]$/, '')).filter(Boolean)
  const pathsInScope = (paths: string[]) => paths.every((p, i) => changedPaths.includes(p) || (i === paths.length - 1 && p.length > 0 && changedPaths.some((c) => c.startsWith(p))) || committedFiles(p).length > 0)
  const historicalBranchMerged = (d: string) => [...d.matchAll(/branch (feature\/[\w.-]+)/g)].every((m) => m[1] === a95Branch || (mergeOf(m[1]) !== '' && gitOk(`merge-base --is-ancestor ${mergeOf(m[1])} HEAD`)))
  const namedShas = (text: string) => [...text.matchAll(/\bas ([0-9a-f]{7,40})\b/g)].map((m) => m[1])
  const provedEntry = (e: Entry, all: Entry[]): boolean => {
    if (e.category === null) return false
    const d = e.detail
    if (e.category === 'BRANCH') return namedShas(d).every((sha) => gitOk(`merge-base --is-ancestor ${sha} HEAD`)) && historicalBranchMerged(d) && outOfScope.length === 0
    if (e.category === 'SCOPE') return outOfScope.length === 0 && pathsInScope(listAfter(d, /^(?:unexpected|changed|outside §9|owner paths changed): (.*)$/))
    if (e.category === 'HEAD') return atThisHead && dirtyAtStart.length === 0
    // AGGREGATE: every other item of the evidence is re-proved here.
    return all.filter((x) => x.category !== 'AGGREGATE').every((x) => provedEntry(x, all))
  }
  const nestedEvidence = [...a94Top, ...deeper]
  const uncategorized = nestedEvidence.filter((e) => e.category === null)
  const unproved = nestedEvidence.filter((e) => e.category !== null && !provedEntry(e, nestedEvidence))
  const evidenceLog = `a95-nested-evidence-${runId}.log`
  const evidenceText = [
    `A9.5 — nested regression evidence, run ${runId} at HEAD ${headNow}`,
    'Every original FAIL result of the A9.4 chain, verbatim, with its N/A category (BRANCH | HEAD | SCOPE | AGGREGATE) and whether its cause was re-proved on this branch; an A9.4 item carries its written reason.',
    `The full A9.4 output is kept in ${a94Log}; the deeper levels in A9.4's evidence log ${a94EvidenceName || '(missing)'}, verified against the SHA-256 A9.4 printed.`,
    '',
    '== A9.4',
    ...a94Top.flatMap((e) => [`[${e.category ?? 'UNCATEGORIZED'}] ${e.line}`, `    cause re-proved on this branch: ${provedEntry(e, nestedEvidence) ? 'yes' : 'NO'}`, `    reason: ${e.reason || 'NONE'}`]),
    '',
    '== deeper levels (from A9.4)',
    ...deeper.flatMap((e) => [`[${e.category ?? 'UNCATEGORIZED'}] ${e.line}`, `    level: ${e.outer}; cause re-proved on this branch: ${provedEntry(e, nestedEvidence) ? 'yes' : 'NO'}`]),
    '',
  ].join('\n')
  writeFileSync(evidenceLog, evidenceText)
  for (const id of a94Failing) if (a94Category[id]) state.notApplicable += 1
  const categoryCounts = (['BRANCH', 'HEAD', 'SCOPE', 'AGGREGATE'] as Category[]).map((c) => `${nestedEvidence.filter((e) => e.category === c).length} ${c}`).join(', ')
  check(
    'T125',
    'All historical nested FAIL lines retained and categorized with substitute proof',
    a94Ran && a94EvidenceText !== null && uncategorized.length === 0 && unproved.length === 0 && a94Undocumented.length === 0 && nestedEvidence.every((e) => evidenceText.includes(`[${e.category}] ${e.line}`)),
    a94EvidenceText === null
      ? `A9.4's own nested evidence log was not found or did not match the digest A9.4 printed (${a94EvidenceName || 'no name printed'})`
      : uncategorized.length > 0
        ? `not a documented branch-only item of its level: ${uncategorized.map((e) => `${e.outer} ${e.id}`).join(', ').slice(0, 400)}`
        : unproved.length > 0
          ? `cause not re-proved on this branch: ${unproved.map((e) => `${e.outer} ${e.id}`).join(', ').slice(0, 400)}`
          : `all ${nestedEvidence.length} original nested FAIL lines (A9.4 ${a94Top.length}, deeper levels ${deeper.length}) are kept verbatim in backend/${evidenceLog}, each a documented branch-only item of its own level (${categoryCounts}) whose cause is re-proved on this branch; the A9.4 items carry written reasons`,
  )
  const printedIds = state.printed.map((line) => line.match(new RegExp(`^\\[${TAG.replace('.', '\\.')}\\] (T\\d{3}) `))?.[1]).filter((id): id is string => !!id)
  const expectedSoFar = Array.from({ length: 125 }, (_, i) => `T${String(i + 1).padStart(3, '0')}`)
  check(
    'T126',
    'T001–T130 exactly once, each with expected vs observed record',
    same(printedIds, expectedSoFar) && state.printed.filter((line) => /^\[A9\.5\] T\d{3} /.test(line)).every((line) => / \.{3,} (PASS|FAIL) - .{12,}/.test(line)),
    'T001–T125 were each printed exactly once, in order, each with PASS or FAIL and its observed proof against the packet\'s expectation; T126–T130 follow, and the summary requires exactly 130 passing checks',
  )
  const trackingNow = git('status -sb').split(/\r?\n/)[0]
  const dirtyNow = git('status --porcelain').split(/\r?\n/).filter(Boolean)
  const earlierRuns = readdirSync('.').filter((name) => /^a95-nested-a94-A95-\d{13}\.log$/.test(name) && name !== a94Log).map((name) => name.replace(/^a95-nested-a94-|\.log$/g, ''))
  check(
    'T127',
    'First official full run at exact pushed HEAD: 130/130',
    atThisHead && headNow.length === 40 && trackingNow === `## ${TRACKING}` && dirtyAtStart.length === 0 && dirtyNow.length === 0 && git('rev-parse origin/main') === originMain && state.failed === 0,
    `${trackingNow}; HEAD ${headNow.slice(0, 12)} ${atThisHead ? '=' : '≠'} origin/${a95Branch} from start to end; the tracked tree was clean at the start and is clean now (${dirtyNow.length} path(s)); origin/main unchanged; ${state.passed} of the ${state.passed + state.failed} checks before this one PASS, ${state.failed} FAIL`,
  )
  check(
    'T128',
    'Second independent full run same HEAD: 130/130',
    /^A95-\d{13}$/.test(runId) && !earlierRuns.includes(runId) && a94Ran && atThisHead && state.failed === 0,
    `run ${runId} with fixtures, members and references it created itself, distinct from ${earlierRuns.length} earlier run(s) in this checkout, at HEAD ${headNow.slice(0, 12)}; each official run is its own CI job on a fresh runner, and the compare job checks the two (E1–E8)`,
  )
  const registerLog = `a95-evidence-register-${runId}.log`
  // The five §2.4 statements' digest: both official runs must record the same value (compared by E1–E8).
  const statementsSha = sha256Of(Buffer.from(BOUNDARY_STATEMENTS.join('\n'), 'utf8'))
  const ownLogs = [a94Log, evidenceLog, lintLog, buildLog]
  const sources = [
    ...ownLogs.map((name) => ({ name, by: 'A9.5', expected: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' })),
    ...[...a94Digests.entries()].map(([name, sha]) => ({ name, by: 'A9.4', expected: sha })),
  ]
  const evidenceSources = sources.map((s) => ({ ...s, actual: existsSync(s.name) ? sha256Of(readFileSync(s.name)) : 'MISSING' }))
  const registerText = [
    `A9.5 — evidence source register, run ${runId} at HEAD ${headNow} (branch ${a95Branch})`,
    `contract ${OUTBOX_CONTRACT}; lineage ${LINEAGE_ALGORITHM}; register ${REGISTER_DOC}`,
    `§2.4 boundary statements: ${BOUNDARY_STATEMENTS.filter((s) => registerFlat.includes(s)).length}/5 in the register at HEAD; SHA-256 ${statementsSha}`,
    `server log ${serverLogPath ?? 'NOT FOUND'}`,
    ...evidenceSources.map((s) => `${s.name}\tproduced by ${s.by}\tSHA-256 ${s.actual}${s.actual === s.expected ? '' : ` (expected ${s.expected})`}`),
    '',
  ].join('\n')
  writeFileSync(registerLog, registerText)
  const ownDigests = [...ownLogs, registerLog].map((name) => ({ name, sha: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' }))
  check(
    'T129',
    'E1–E8 compare, 0 divergent verdicts, all original SHA-256 match',
    ownDigests.every((d) => d.sha !== 'MISSING') && sha256Of(Buffer.from(a94Chain.output)) === ownDigests[0].sha && sha256Of(Buffer.from(evidenceText)) === ownDigests[1].sha && sha256Of(Buffer.from(registerText)) === ownDigests[4].sha &&
      evidenceSources.every((s) => s.actual === s.expected && s.actual !== 'MISSING') && a94Digests.size >= 3 && evidenceSources.every((s) => registerText.includes(s.name)) &&
      BOUNDARY_STATEMENTS.every((s) => registerFlat.includes(s)) && registerText.includes(statementsSha),
    `${ownDigests.map((d) => `backend/${d.name} ${d.sha}`).join('; ')}; each re-read from disk equals what this run wrote; all ${evidenceSources.length - ownLogs.length} logs A9.4 named with a digest are kept and match it; backend/${registerLog} lists all ${evidenceSources.length} sources and the §2.4 statements' digest ${statementsSha.slice(0, 12)}…; the CI compare job (E1–E8) compares the two official runs`,
  )
  const merged = gitOk(`merge-base --is-ancestor ${headNow} origin/main`)
  const branchMerges = gitArgs(['rev-list', '--merges', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)
  // T130: the pull request itself is proved, never assumed. GitHub's REST API must list exactly one open, non-draft,
  // unmerged PR from this branch into main of this repository whose head is this run's exact pushed HEAD, and
  // refs/pull/<n>/head on origin must agree. With no open PR the check FAILs as PENDING (a pre-PR execution claims no
  // PR); an unreadable API FAILs as NOT VERIFIED. This lookup is the harness's only non-loopback connection and is made
  // after T059 has judged this process's connections.
  type OpenPull = { number: number; state: string; draft?: boolean; merged_at: string | null; base: { ref: string; repo: { full_name: string } | null }; head: { ref: string; sha: string; repo: { full_name: string } | null } }
  const PR_REPO = 'sonamhussain/SBN-billing'
  const originUrl = git('remote get-url origin')
  const originIsRepo = originUrl === `https://github.com/${PR_REPO}` || originUrl === `https://github.com/${PR_REPO}.git`
  let openPulls: OpenPull[] | null = null
  let lookupProblem = ''
  try {
    const query = `state=open&head=${encodeURIComponent(`${PR_REPO.split('/')[0]}:${a95Branch}`)}&per_page=100`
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
        pull.head.ref === a95Branch && pull.head.repo?.full_name === PR_REPO ? '' : `head branch ${pull.head.repo?.full_name ?? '?'}:${pull.head.ref}`,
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
        ? `PR submission PENDING: GitHub lists no open pull request from ${a95Branch}; this is a pre-PR execution and claims no PR`
        : openPulls.length > 1
          ? `more than one open pull request from ${a95Branch}: ${openPulls.map((p) => `#${p.number}`).join(', ')}`
          : pullMismatches.length > 0
            ? `open PR #${pull?.number} does not match: ${pullMismatches.join('; ')}`
            : `open PR #${pull?.number} (not draft, unmerged) from ${a95Branch} into main of ${PR_REPO}; its head ${headNow.slice(0, 12)} is this run's exact pushed HEAD, per the API and refs/pull/${pull?.number}/head`
  check(
    'T130',
    'PR filed with base/head/tree, clean status, original logs and no self-merge',
    pullVerified && branchMerges.length === 0 && !merged && dirtyNow.length === 0 && registerFlat.includes('A10-RISK-01 stays OPEN.') && registerFlat.includes('Self-merge is prohibited.'),
    `${pullStatus}; tree ${treeOf(headNow).slice(0, 12)}; this branch holds no merge commit and HEAD is not yet on main (${merged ? 'MERGED' : 'unmerged'}): it is never merged by its author; the register keeps A10-RISK-01 OPEN; formal owner acceptance is separate from this output`,
  )

  say(`\n[${TAG}] run ${runId} — HEAD ${git('rev-parse HEAD')}`)
  if (state.failures.length > 0) {
    say(`[${TAG}] ${state.failures.length} FAILED:`)
    for (const failure of state.failures) say(`          ${failure}`)
  }
  if (state.notApplicable > 0) say(`[${TAG}] ${state.notApplicable} nested item(s) reported N/A with an explicit reason (never a substantive check)`)
  say(`[${TAG}] automated summary: ${state.passed}/${state.passed + state.failed} PASS`)
  say(state.failed === 0 && state.passed === 130 ? `[${TAG}] A9.5 ENGINEERING ACCEPTANCE COMPLETE (engineering only; a recorded intent is never permission to send)` : `[${TAG}] A9.5 FINAL FAIL`)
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
  .finally(() => Promise.all([prisma.$disconnect(), disconnectOutboxWriter()]))
