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
import { callApi, extractCookieHeader } from '../a1-foundation/integration.http.ts'
import { recordValidationRunInTransaction } from '../../modules/validation-run/validation-run.recorder.ts'
import { PROFILE_CONTRACT_VERSION, environments, routeTypes } from '../../modules/claims-exchange-profile/claims-exchange-profile.types.ts'
import { ADAPTER_INTERFACE_CONTRACT, ROUTE_SELECT_CONTRACT } from '../../modules/claims-exchange-route/route.types.ts'
import { OUTBOX_CONTRACT } from '../../modules/claims-exchange-outbox/outbox.types.ts'
import { getTransportAttemptOf } from '../../modules/claims-exchange-transport/transport.service.ts'
import { EXTERNAL_RECEIPT_STATUS, TRANSPORT_CONTRACT, TRANSPORT_WRITER_ROLE, syntheticFixtureIds } from '../../modules/claims-exchange-transport/transport.types.ts'
import {
  getInboundEvidenceOf,
  getInboundSignalsForAttempt,
  ingestSyntheticInboundFixture,
  isRetryable,
  isUnknownOutcome,
  listInboundEvidenceForFacilityOf,
  listInboundSignalsForAttemptOf,
} from '../../modules/claims-exchange-inbound/inbound.service.ts'
import { disconnectInboundWriter } from '../../modules/claims-exchange-inbound/inbound.repository.ts'
import { attemptHistoryHolds, correlate, judgeAttemptRead } from '../../modules/claims-exchange-inbound/inbound.correlation.ts'
import { classify, classifyMalformed, normalizeSignal } from '../../modules/claims-exchange-inbound/inbound.normalizer.ts'
import { admitIngress, decodeCursor, encodeCursor, parseFixture, validatePage } from '../../modules/claims-exchange-inbound/inbound.validation.ts'
import {
  ATTEMPT_PLACEHOLDER,
  FIXTURE_SOURCE_ID,
  PINNED_MANIFEST_SHA256,
  envelopeFromTemplate,
  fixtureManifest,
  fixtureMarkers,
  fixtureTemplates,
  manifestSha256Of,
  matchTemplate,
  registryIntact,
} from '../../modules/claims-exchange-inbound/inbound.fixture.ts'
import {
  CONTENT_ENCODING,
  FIXTURE_FORMAT,
  INBOUND_CONTRACT,
  INBOUND_EVIDENCE_DTO_KEYS,
  INBOUND_WRITER_ROLE,
  MAX_ENVELOPE_BYTES,
  MESSAGES,
  NOT_ESTABLISHED,
  PAGE_DEFAULT_LIMIT,
  PAGE_MAX_LIMIT,
  SIGNAL_MAP,
  SOURCE_AUTHORITY,
  correlations,
  inboundSignals,
  quarantineReasons,
  signalReasons,
  type FixtureIngress,
  type IngestScope,
} from '../../modules/claims-exchange-inbound/inbound.types.ts'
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
} from './a97-support.ts'
import { RULES, PROOF_TEXT, branchFactsOf, createProver, levelKey, nestedEntriesOf, type NestedEntry } from './a97-nested.ts'

// A9.7 — focused acceptance for Inbound Acknowledgements, Rejections & Status Normalization (A9-INBOUND-EVIDENCE-1, the
// build package with Decision Record v2: Q1–Q5, R1–R3 and the head developer's implementation choices; T001–T130 with
// the register's changed assertions).
//
// Every facility, regulatory profile, clinician, assignment, payer, contract, tariff, code, patient, Encounter, Claim,
// line, diagnosis, pricing run, assessment, approval, freeze and lifecycle event is created through its accepted owner
// route by synthetic members of two synthetic organizations; every A9.1 configuration through the A9.1 routes; every
// A9.5 intent through the A9.5 route; every A9.6 attempt, BEGIN and outcome through the A9.6 routes. The
// READY_FOR_REVIEW validation runs are recorded through the A5.7 recorder, exactly as the merged A9.6 acceptance records
// them.
//
// A9.7 has no public write: every envelope is staged through the internal ingestSyntheticInboundFixture, with the
// pinned fixture templates and a trusted scope naming a synthetic operator. Owner states no route can produce (an
// inconsistent A9.6 history) are planted only inside a transaction that is ALWAYS rolled back (session_replication_role
// = replica for the planting, restored to origin before anything is judged) and judged there. Direct SQL against the two
// A9.7 tables also runs only inside such a transaction, as the writer role where the write boundary is not itself the
// subject. Nothing in this suite connects to, tests against or sends anything to any external system.

const { state, say, check, section, progress } = createReporter()

const runId = `A97-${Date.now()}`
const runToken = runId.toLowerCase().replace(/[^a-z0-9]/g, '')
const baseUrl = process.env.A1_IT_BASE_URL as string
const adminEmail = process.env.A1_IT_ADMIN_EMAIL as string
const adminPassword = process.env.A1_IT_ADMIN_PASSWORD as string
const org = process.env.A1_IT_ORGANIZATION_ID as string
const otherOrg = process.env.A1_IT_OTHER_ORGANIZATION_ID as string
const dbContainer = process.env.A3_IT_DB_CONTAINER ?? 'sbn-billing-db-1'
const a97Branch = 'feature/a9-7-inbound-evidence'
const a96Branch = 'feature/a9-6-transport-attempt'
const a95Branch = 'feature/a9-5-outbox-intent'
// The accepted merges this branch stands on, as the start gate and the register record them.
const A96_MERGE = '6d26b8bd85b5f08e8924f84989e882b6924ee66e'
const A96_ACCEPTED_HEAD = 'a296681'
const A95_MERGE = 'aa8aed866305643ec454a5b161cdaf07673b794b'
const A94_MERGE = '762683a3b487dcc5a8ce978aaec54e7f4dba6779'
const A93_MERGE = '17146fd1890bfba20b0d893b68ea7df4276f6937'
const A92_MERGE = '6445566ad0872136c79340af5584d662541da41f'
const A91_MERGE = '5cd1bc2cd046dcec8123dae037e8a0f977acf3c0'
const MISSING = '11111111-1111-4111-8111-111111111111'
const MODULE_DIR = 'backend/src/modules/claims-exchange-inbound'
const HARNESS_DIR = 'backend/src/integration/a9-inbound-evidence'
const REGISTER_DOC = 'docs/A9_Inbound_Evidence_Contract.md'
const A96_REGISTER_DOC = 'docs/A9_Transport_Attempt_Contract.md'
const A95_REGISTER_DOC = 'docs/A9_Outbox_and_Dispatch_Governance.md'
const A96_MIGRATION_DIR = 'backend/prisma/migrations/20261215090000_a9_6_claims_exchange_transport'
const A95_MIGRATION_DIR = 'backend/prisma/migrations/20261213090000_a9_5_claims_exchange_outbox'
// Implementation choice 1 — the administrator's provisioning and verification of the inbound writer login.
const PROVISION_SCRIPT = 'backend/src/scripts/provision-claims-inbound-writer.ts'
const PROVISION_COMMAND = 'node --env-file=.env src/scripts/provision-claims-inbound-writer.ts'
// Implementation choice 6: the CI provisioning change travels in this branch, confined to this one workflow file.
const CI_WORKFLOW = '.github/workflows/regression.yml'
const MIGRATION_NAME = '20261218090000_a9_7_claims_exchange_inbound'
const MIGRATION_DIR = `backend/prisma/migrations/${MIGRATION_NAME}`
const MIGRATION_FILE = `${MIGRATION_DIR}/migration.sql`
const SCRIPT = 'test:a9:inbound-evidence'
const SCRIPT_COMMAND = 'node --env-file=.env src/integration/a9-inbound-evidence/a9-inbound-evidence.integration.ts'
const A96_SCRIPT = 'test:a9:transport-attempt'
const MODULE_FILES = [
  'inbound.types.ts',
  'inbound.fixture.ts',
  'inbound.validation.ts',
  'inbound.correlation.ts',
  'inbound.normalizer.ts',
  'inbound.repository.ts',
  'inbound.service.ts',
  'inbound.route.ts',
  'inbound.validation.test.ts',
  'inbound.normalizer.test.ts',
].map((f) => `${MODULE_DIR}/${f}`)
const UNIT_TESTS = ['inbound.validation.test.ts', 'inbound.normalizer.test.ts'].map((f) => `${MODULE_DIR}/${f}`)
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
const A93_DIR = 'backend/src/modules/exchange-intent'
const A94_DIR = 'backend/src/modules/dubai-claim-mapping'
const A95_DIR = 'backend/src/modules/claims-exchange-outbox'
const A96_DIR = 'backend/src/modules/claims-exchange-transport'
const A9_OWNER_DIRS = [...A9_PROFILE_ROUTE_DIRS, A93_DIR, A94_DIR, A95_DIR, A96_DIR]
const ENVELOPES = 'claims_exchange_inbound_envelopes'
const NORMS = 'claims_exchange_inbound_normalizations'
const ATTEMPTS = 'claims_exchange_transport_attempts'
const TEVENTS = 'claims_exchange_transport_events'
const INTENTS = 'claims_exchange_outbox_intents'
const OEVENTS = 'claims_exchange_outbox_events'
const AUDIT_ACTION = 'claims_exchange_inbound.recorded'
const TRANSPORT_AUDIT_ACTION = 'claims_exchange_transport.recorded'
const SYNTHETIC_ROUTE = 'CONTROLLED_SYNTHETIC'
const SYN_KEY = { routeType: SYNTHETIC_ROUTE, environment: 'SYNTHETIC' }
const SERVICE_DATE = '2026-06-15'
const NOT_COMMITTED = 'A97_ROLLED_BACK'
const [OBSERVED, TIMEOUT, WRONG_CORRELATION, ABORT_AFTER_BEGIN] = syntheticFixtureIds
// The package's vocabulary with the register's changes (Q1, R1, implementation choice 3), copied here from the register
// so that the code is judged against it.
const PACKAGE = {
  correlations: ['BOUND', 'QUARANTINED'],
  signals: ['RECEIPT_OBSERVED', 'FORMAT_REJECTION_OBSERVED', 'BUSINESS_REJECTION_OBSERVED', 'PROCESSING_PENDING_OBSERVED', 'UNMAPPED_SIGNAL'],
  signalReasons: ['UNMAPPED_CODE'],
  quarantineReasons: ['MALFORMED_FIXTURE', 'ATTEMPT_NOT_FOUND', 'SCOPE_MISMATCH', 'ATTEMPT_NOT_BEGUN'],
  codes: { SYN_ACK_RECEIPT: 'RECEIPT_OBSERVED', SYN_REJECT_FORMAT: 'FORMAT_REJECTION_OBSERVED', SYN_REJECT_BUSINESS: 'BUSINESS_REJECTION_OBSERVED', SYN_STATUS_PENDING: 'PROCESSING_PENDING_OBSERVED' } as Record<string, string>,
  permissions: ['claimsInbound.read'],
  errors: ['CLAIMS_INBOUND_SOURCE_REFUSED', 'CLAIMS_INBOUND_CONFLICT', 'CLAIMS_INBOUND_INTEGRITY'],
  dtoKeys: [
    'contractVersion', 'envelopeId', 'attemptId', 'fixtureSourceId', 'fixtureMessageId', 'envelopeSha256', 'correlation', 'signal', 'signalReason', 'quarantineReason', 'sourceAuthority',
    'externalReceiptAuthority', 'claimAdjudication', 'paymentStatus', 'transportAuthorized', 'recordedAt',
  ],
  journalKeys: [
    'envelopeId', 'facilityId', 'fixtureSourceId', 'fixtureMessageId', 'envelopeSha256', 'correlation', 'attemptId', 'signal', 'signalReason', 'quarantineReason', 'contractVersion', 'sourceAuthority',
    'transportAuthorized',
  ],
  envelopeColumns: [
    'id', 'organization_id', 'facility_id', 'fixture_source_id', 'fixture_message_id', 'fixture_manifest_sha256', 'content_encoding', 'envelope_bytes', 'envelope_sha256', 'format_literal',
    'source_authority', 'recorded_by_user_id', 'recorded_by_membership_id', 'contract_version', 'recorded_at',
  ],
  normalizationColumns: [
    'id', 'envelope_id', 'organization_id', 'facility_id', 'matched_attempt_id', 'correlation', 'quarantine_reason', 'normalized_signal', 'signal_reason', 'source_signal_code',
    'raw_envelope_sha256', 'normalizer_contract', 'recorded_at',
  ],
}
// The register's fixture template table (build step 02): template id -> SHA-256 of the template bytes.
const REGISTER_TEMPLATE_SHAS: Record<string, string> = {
  'S01-RECEIPT': 'e98dccea54e35155f664c6baf2dc9ea50152bc7acfac2a9c2e40b87ed6ea9722',
  'S06-INVALID-UTF8': '02c0f18308ee8a104dd92bb778f9bb7d26477e2e34e13cbc821e000d14aecdc5',
  'T022-MAX-BOUNDARY': '4c2fa23c117bbccbb4a1d4bd605089eba990b2662e15c3c973491c6ba03b45c9',
}

async function main() {
  for (const [key, value] of Object.entries({ baseUrl, adminEmail, adminPassword, org, otherOrg })) if (!value) throw new Error(`missing integration env for ${key}`)
  // Every pg client warning this process sees is kept with the phase that produced it (T120).
  const driverWarnings: { phase: string; message: string }[] = []
  let warningPhase = 'setup'
  process.on('warning', (warning) => {
    if (/Calling client\.query\(\) when the client is already executing a query/.test(warning.message)) driverWarnings.push({ phase: warningPhase, message: warning.message })
  })

  const headAtStart = git('rev-parse HEAD')
  // T124: the nested memo folder the CI workflow gives this run (SBN_MEMO_DIR), as it stands before any nested call: only
  // the workflow's head.txt and, at most, the manifest row of this top-level call itself. A local run has no memo folder.
  const memoDir = process.env.SBN_MEMO_DIR ?? ''
  const memoAtStart = memoDir !== '' && existsSync(memoDir) ? readdirSync(memoDir) : []
  const memoManifestAtStart = memoDir !== '' && existsSync(resolve(memoDir, 'manifest.tsv')) ? readFileSync(resolve(memoDir, 'manifest.tsv'), 'utf8').split(/\r?\n/).filter(Boolean) : []
  const memoStartOk =
    memoDir === '' ||
    (memoAtStart.every((name) => name === 'head.txt' || name === 'manifest.tsv') && memoManifestAtStart.every((line) => line.includes(SCRIPT)) && readFileSync(resolve(memoDir, 'head.txt'), 'utf8').trim() === headAtStart)
  say(`[${TAG}] A9.7 inbound evidence (${INBOUND_CONTRACT}) — run ${runId}`)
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
    for (const role of await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_A97_' } }, select: { id: true } })) {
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

  // Preservation (T080, T099, T111–T118): every table but the auth runtime's own, digested before this suite writes
  // anything. At the end, the rows older than this cutoff (by the table's creation or recording timestamp) must hash
  // exactly as they did: rows this run adds through the owner routes are new rows, never changes. A table without such a
  // timestamp keeps every starting row hash. The two A9.7 tables are included: their earlier rows are evidence too.
  const tableDigest = async (tables: string[]) => {
    const digest: Record<string, string> = {}
    for (const table of tables) {
      const [row] = await prisma.$queryRawUnsafe<{ n: string; h: string }[]>(`SELECT count(*)::text AS n, coalesce(sum(hashtextextended(t::text, 0)), 0)::text AS h FROM "${table}" t`)
      digest[table] = `${row.n}:${row.h}`
    }
    return digest
  }
  const allTables = async () => (await prisma.$queryRawUnsafe<{ t: string }[]>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`)).map((r) => r.t)
  const PRESERVE_EXCLUDED = new Set(['session', 'verification', '_prisma_migrations'])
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
    if (/^claims_exchange_inbound_/.test(t)) return 'A97'
    if (/^claims_exchange_transport_/.test(t)) return 'A96'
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
  // The tables this suite's own fixtures, owner-route writes and ingestions add rows to.
  const SUITE_WRITTEN = new Set([
    'user', 'account', 'session', 'verification', 'organization_memberships', 'membership_roles', 'roles', 'role_permissions', 'permissions', 'facilities', 'facility_regulatory_profiles', 'clinicians',
    'clinician_facility_assignments', 'payers', 'provider_contracts', 'contract_facilities', 'tariff_schedules', 'tariff_schedule_versions', 'tariff_rates', 'services', 'diagnosis_codes', 'procedure_codes',
    'patients', 'encounters', 'audit_events', 'claims', 'claims_exchange_profile_versions', 'claims_exchange_profile_events', INTENTS, OEVENTS, ATTEMPTS, TEVENTS, ENVELOPES, NORMS, '_prisma_migrations',
  ])
  const allowedGrowth = (t: string) => SUITE_WRITTEN.has(t) || /^(validation_|claim_|encounter_|pre_claim_)/.test(t)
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
  // Every A9.7 response body of the run is kept, so the privacy checks can search all of them.
  const inboundBodies: { method: string; path: string; status: number; body: any }[] = []
  const api = async (method: string, path: string, body?: unknown, who: Who = asAdmin) => {
    const res = await httpCall(path, who(body === undefined ? { method } : { method, body: JSON.stringify(body) }))
    if (res.status >= 500) {
      if (outageWindow) explainedServerErrors += 1
      else serverErrors += 1
    }
    if (/inbound/.test(path)) inboundBodies.push({ method, path, status: res.status, body: res.body })
    return { status: res.status, body: res.body as any }
  }
  const post = (path: string, body: unknown, who: Who = asAdmin) => api('POST', path, body, who)
  const get = (path: string, who: Who = asAdmin) => api('GET', path, undefined, who)
  const errorCode = (body: any) => body?.error?.code as string | undefined
  const reasonOf = (body: any) => body?.error?.reason as string | undefined
  const strip = (body: any) => JSON.stringify(body, (k, v) => (k === 'requestId' ? undefined : v))
  // Raw database text in a response body or a refusal: SQL keywords, a stack frame, or a physical table, guard, role or
  // function name.
  const rawError = (body: unknown) => {
    const text = JSON.stringify(body ?? {})
    return /\bat [\w.$<>]+ \(|\.ts:\d+:\d+|prisma|SELECT |INSERT |constraint|trigger|sqlstate|55P03|40001/i.test(text) || /claims_exchange_(inbound|transport|outbox)_|sbn_claims_(inbound|transport|outbox)_writer/.test(text)
  }

  // Synthetic users: Better Auth's own server-side user and credential creation, then a membership.
  const authContext = await auth.$context
  const roleId = async (code: string) => (await prisma.role.findUniqueOrThrow({ where: { code }, select: { id: true } })).id
  const adminRoleId = await roleId('ORG_ADMIN')
  const viewerRoleId = await roleId('ORG_VIEWER')
  type Member = { id: string; email: string; membershipId: string; who: Who; cookie: string }
  const provisionMember = async (label: string, organizationId = org, role: string | null = adminRoleId): Promise<Member> => {
    const email = `${runToken}-${label}@inbound.sbn.test`
    const secretValue = randomBytes(24).toString('base64url')
    const user = await authContext.internalAdapter.createUser({ email, name: `Synthetic member ${label}`, emailVerified: false }, { method: 'email-password' })
    await authContext.internalAdapter.linkAccount({ userId: user.id, providerId: 'credential', issuer: 'local:credential', accountId: user.id, password: await authContext.password.hash(secretValue) })
    const membership = await prisma.organizationMembership.create({ data: { organizationId, userId: user.id } })
    if (role) await prisma.membershipRole.create({ data: { membershipId: membership.id, roleId: role } })
    const signed = await signIn(email, secretValue)
    if (signed.status !== 200) throw new Error(`fixture member ${label} could not sign in (${signed.status})`)
    return { id: user.id as string, email, membershipId: membership.id as string, who: as(signed.cookie), cookie: signed.cookie }
  }
  // REG registers A9.1 configurations; REV reviews; B approves Claims (A6.5 requires a reviewer other than the creator);
  // OR registers outbox intents; TA prepares and invokes A9.6 attempts; IA is the synthetic operator who stages the
  // inbound fixtures (the journal actor, implementation choice 5); V is a Viewer; NR has no role; PT holds a synthetic
  // role this run narrows permission by permission; O is the other tenant's Admin (and its operator).
  const REG = await provisionMember('reg')
  const REV = await provisionMember('rev')
  const B = await provisionMember('b')
  const OR = await provisionMember('outbox-registrar')
  const TA = await provisionMember('transport-a')
  const IA = await provisionMember('inbound-operator')
  const V = await provisionMember('viewer', org, viewerRoleId)
  const NR = await provisionMember('norole', org, null)
  const PT = await provisionMember('partial', org, null)
  const O = await provisionMember('o', otherOrg)
  const partialRole = await prisma.role.create({ data: { code: `SYNTHETIC_A97_${runToken.toUpperCase()}`, name: `Synthetic A9.7 partial role ${runId}` } })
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

  // ---------------------------------------------------------------- fixtures: A2, A9.1, A4–A6, A9.5, A9.6
  section('Fixtures through the A2, A9.1, A4, A5, A6, A9.5 and A9.6 owner routes: two DHA facilities with synthetic A9.1 configurations, released Claims, their STAGED_SYNTHETIC A9.5 intents and A9.6 attempts in every state A9.7 correlates against, and a facility of the other tenant')
  warningPhase = 'fixtures'
  const codeToken = runId.slice(4)
  const CODE1 = `Q${codeToken}.1`
  const PCODE = `P${codeToken}`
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
  // FS: the main facility; F2: a second facility of the same organization (SCOPE_MISMATCH, T034, T090); FO: a facility
  // of the other organization (T033, T066), created by its own Admin.
  const FS = await makeFacility('main', [DUBAI])
  const F2 = await makeFacility('second', [DUBAI])
  const facilities = [FS, F2]
  const FO = { id: must('other-tenant facility', await post(`/api/organizations/${otherOrg}/facilities`, { name: `${runId} other tenant` }, O.who)).id as string, label: 'other tenant', profiles: [] as string[] }

  const P = (facility: { id: string }) => `/api/facilities/${facility.id}/claims-exchange-profiles`
  const register = (facility: { id: string }, body: unknown, who: Who = REG.who) => post(P(facility), body, who)
  const review = (facility: { id: string }, versionId: string, body: unknown, who: Who = REV.who) => post(`${P(facility)}/${versionId}/reviews`, body, who)
  let refCounter = 0
  const ref = (namespace: string, what: string) => `${namespace}synthetic.${runToken}.${what}-${(refCounter += 1)}`
  // Every reference value this run issues to A9.1: none may appear in any A9.7 answer, journal row, stored row or log.
  const issuedReferences: string[] = []
  const syntheticConfig = () => {
    const endpoint = ref('ENDPOINT:', 'endpoint')
    const evidenceRef = ref('EVIDENCE:', 'onboarding-letter')
    issuedReferences.push(endpoint, evidenceRef)
    return {
      routeType: SYNTHETIC_ROUTE,
      environment: 'SYNTHETIC',
      endpointProfileReference: endpoint,
      credentialOwnerMembershipId: REG.membershipId,
      credentialSecretReference: null,
      certificateSecretReference: null,
      onboardingEvidence: { reference: evidenceRef, issuer: 'SBN Synthetic Onboarding Desk', retrievedOn: today, checksumSha256: sha256Of(Buffer.from(evidenceRef)), validUntil: null },
      supersedesVersionId: null,
    }
  }
  const approve = (priorEventId: string) => ({ priorEventId, decisionCode: 'APPROVE_INTERNAL_CONFIGURATION', reasonCode: null })
  const lastEventOf = (view: any) => view?.events?.[view.events.length - 1]?.eventId as string
  const approvedOn = async (facility: Facility, body: Record<string, unknown>) => {
    const v = must(`${facility.label} register`, await register(facility, body))
    return must(`${facility.label} approve`, await review(facility, v.versionId, approve(lastEventOf(v))))
  }
  for (const f of facilities) await approvedOn(f, syntheticConfig())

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
  // The A5.7 recorder runs on this process's own client: any pg client warning it raises is kept under its own phase,
  // with the module that raised it (T120).
  const readyRun = async (built: Built) => {
    warningPhase = 'fixtures: A5.7 recorder'
    try {
      return await prisma.$transaction(async (tx) => {
        const findings = [
          synthetic('TECHNICAL', 'TECHNICAL_CONTEXT_VALID'),
          ...built.diagnoses.map((encounterDiagnosisId) => synthetic('CODING', 'SYNTHETIC_PASS', { encounterDiagnosisId })),
          ...built.activities.map((encounterActivityId) => synthetic('CONTRACT', 'SYNTHETIC_PASS', { encounterActivityId })),
        ]
        const recorded = await recordValidationRunInTransaction({ encounterId: built.id, contextSnapshot: await contextOf(built.id), validatorVersion: 'A5-VAL-1', findings }, creatorId, tx)
        if (!recorded.ok) throw new Error(`fixture run refused: ${recorded.message}`)
        return recorded.value.id
      })
    } finally {
      await pause(0)
      warningPhase = 'fixtures'
    }
  }
  type Assessed = { id: string; assemblyFingerprint: string }
  type Claimed = { label: string; claimId: string; submissionId: string; encounterId: string; facility: Facility }
  const claimThrough = async (label: string, facility: Facility): Promise<Claimed> => {
    const built = await encounterAt(facility, SERVICE_DATE)
    const assessed = must('readiness', await post(`/api/validation-runs/${await readyRun(built)}/readiness-assessments`, {}))
    if (assessed.state !== 'READY_FOR_REVIEW') throw new Error(`fixture readiness ${assessed.state}`)
    const claim = must('claim', await post(`/api/pre-claim-readiness-assessments/${assessed.id}/claims`, {}))
    const lines: string[] = []
    for (const encounterActivityId of built.activities) lines.push(must('claim line', await post(`/api/claims/${claim.id}/lines`, { encounterActivityId })).id)
    const claimDiagnosis = must('claim diagnosis', await post(`/api/claims/${claim.id}/diagnoses`, { encounterDiagnosisId: built.diagnoses[0], roleCode: 'PRIMARY' })).id
    for (const lineId of lines) must('pointers', await api('PUT', `/api/claim-lines/${lineId}/diagnosis-pointers`, { claimDiagnosisIds: [claimDiagnosis] }), 200)
    const pricing = must('pricing', await post(`/api/claims/${claim.id}/pricing-runs`, {}))
    const draft = await post(`/api/claims/${claim.id}/draft-assessments`, { pricingRunId: pricing.id })
    if (draft.status !== 201 || draft.body.outcome !== 'REVIEWABLE') throw new Error(`fixture draft ${draft.status} ${draft.body?.outcome}`)
    const assessedDraft: Assessed = draft.body
    const approvalId = must('approval', await post(`/api/claims/${claim.id}/review-decisions`, { draftAssessmentId: assessedDraft.id, assemblyFingerprint: assessedDraft.assemblyFingerprint, decisionCode: 'APPROVE' }, B.who)).decision.id as string
    const submissionId = must('freeze', await post(`/api/claims/${claim.id}/submissions`, { draftAssessmentId: assessedDraft.id, approvalDecisionId: approvalId })).submissionId as string
    return { label, claimId: claim.id, submissionId, encounterId: built.id, facility }
  }
  // A6.8 release by the admin, then the A9.5 intent by the registrar: the STAGED_SYNTHETIC intent A9.6 may attempt.
  type Staged = Claimed & { intentId: string; intent: any }
  const staged = async (label: string, facility: Facility): Promise<Staged> => {
    const c = await claimThrough(label, facility)
    must(`release ${label}`, await post(`/api/claim-submissions/${c.submissionId}/lifecycle-events`, { eventCode: 'AUTHORIZE_RELEASE', reasonCode: null }))
    const intent = must(`${label} intent`, await post(`/api/claim-submissions/${c.submissionId}/outbox-intents`, SYN_KEY, OR.who))
    if (intent.disposition !== 'STAGED_SYNTHETIC') throw new Error(`fixture ${label}: the synthetic intent is ${intent.disposition}, not STAGED_SYNTHETIC`)
    return { ...c, intentId: intent.intentId, intent }
  }
  // A9.6 — preparation and invocation through its own routes, by the transport member.
  const prepareHttp = (intentId: string) => post(`/api/claim-outbox-intents/${intentId}/synthetic-attempts`, {}, TA.who)
  const invokeHttp = (view: any, fixtureId: string) => post(`/api/claim-transport-attempts/${view.attemptId}/synthetic-invocations`, { priorEventId: view.lastEventId, fixtureId }, TA.who)
  const transportRead = (attemptId: string, who: Who = TA.who) => get(`/api/claim-transport-attempts/${attemptId}`, who)
  const inboundCounts = async () => {
    const [row] = await prisma.$queryRawUnsafe<{ e: number; n: number; j: number }[]>(
      `SELECT (SELECT count(*)::int FROM ${ENVELOPES}) AS e, (SELECT count(*)::int FROM ${NORMS}) AS n, (SELECT count(*)::int FROM audit_events WHERE action_code = $1) AS j`,
      AUDIT_ACTION,
    )
    return { envelopes: row.e, normalizations: row.n, journal: row.j }
  }
  const attemptIn = async (label: string, facility: Facility, fixtureId: string | null) => {
    const s = await staged(label, facility)
    const prepared = must(`${label} prepare`, await prepareHttp(s.intentId))
    if (fixtureId === null) return { staged: s, view: prepared }
    const invoked = await invokeHttp(prepared, fixtureId)
    if (invoked.status !== 201) throw new Error(`fixture ${label}: the A9.6 invocation answered ${invoked.status} ${errorCode(invoked.body) ?? ''}`)
    return { staged: s, view: invoked.body }
  }

  // The A9.6 attempts A9.7 correlates against, one per state, all through the A9.6 routes. T019: every A9.6 operation
  // here, including the synthetic observations, is counted against the A9.7 tables.
  warningPhase = 'fixtures: A9.6 attempts'
  const beforeTransport19 = await inboundCounts()
  const AOBS = await attemptIn('AOBS observed', FS, OBSERVED) // SYNTHETIC_OBSERVED: the main BOUND target
  const APREP = await attemptIn('APREP prepared, never begun', FS, null) // PREPARED: ATTEMPT_NOT_BEGUN
  const AUNK = await attemptIn('AUNK abort after BEGIN', FS, ABORT_AFTER_BEGIN) // INVOCATION_UNKNOWN
  const ATO = await attemptIn('ATO synthetic timeout', FS, TIMEOUT) // REFERRED_UNRESOLVED (SYNTHETIC_TIMEOUT)
  const AWC = await attemptIn('AWC wrong correlation', FS, WRONG_CORRELATION) // REFERRED_UNRESOLVED (CORRELATION_MISMATCH)
  const A10 = await attemptIn('A10 contradictory signals', FS, OBSERVED)
  const A11 = await attemptIn('A11 out-of-order signals', FS, OBSERVED)
  const AF2 = await attemptIn('AF2 second facility', F2, OBSERVED)
  const afterTransport19 = await inboundCounts()
  const attempts = { AOBS, APREP, AUNK, ATO, AWC, A10, A11, AF2 }
  warningPhase = 'fixtures'
  const expectedStates: Record<string, string> = { AOBS: 'SYNTHETIC_OBSERVED', APREP: 'PREPARED', AUNK: 'INVOCATION_UNKNOWN', ATO: 'REFERRED_UNRESOLVED', AWC: 'REFERRED_UNRESOLVED', A10: 'SYNTHETIC_OBSERVED', A11: 'SYNTHETIC_OBSERVED', AF2: 'SYNTHETIC_OBSERVED' }
  for (const [label, a] of Object.entries(attempts)) if (a.view.state !== expectedStates[label]) throw new Error(`fixture ${label}: the A9.6 attempt is ${a.view.state}, not ${expectedStates[label]}`)
  const stagedClaims = Object.values(attempts).map((a) => a.staged)
  const idOf = (a: { view: any }) => a.view.attemptId as string
  // The A9.6 rows as they stand after the fixtures: no A9.7 operation may change them (T070, T099, T112).
  const transportDigest = async () =>
    (await prisma.$queryRawUnsafe<{ a: string; e: string; na: number; ne: number; j: number }[]>(
      `SELECT md5(coalesce((SELECT string_agg(row_to_json(t)::text, '' ORDER BY t.id) FROM ${ATTEMPTS} t), '')) AS a,
              md5(coalesce((SELECT string_agg(row_to_json(t)::text, '' ORDER BY t.id) FROM ${TEVENTS} t), '')) AS e,
              (SELECT count(*)::int FROM ${ATTEMPTS}) AS na, (SELECT count(*)::int FROM ${TEVENTS}) AS ne,
              (SELECT count(*)::int FROM audit_events WHERE action_code = $1) AS j`,
      TRANSPORT_AUDIT_ACTION,
    ))[0]
  const transportAtSetup = await transportDigest()
  // The A9.5 intents and their events as they stand after the fixtures (T100, T111).
  const outboxDigest = async () =>
    (await prisma.$queryRawUnsafe<{ i: string; e: string; ni: number; ne: number }[]>(
      `SELECT md5(coalesce((SELECT string_agg(row_to_json(t)::text, '' ORDER BY t.id) FROM ${INTENTS} t), '')) AS i,
              md5(coalesce((SELECT string_agg(row_to_json(t)::text, '' ORDER BY t.id) FROM ${OEVENTS} t), '')) AS e,
              (SELECT count(*)::int FROM ${INTENTS}) AS ni, (SELECT count(*)::int FROM ${OEVENTS}) AS ne`,
    ))[0]
  const outboxAtSetup = await outboxDigest()
  // The A6.7 freezes of this run's released Claims (payload bytes and the evidence manifests sealed with them), T113.
  const freezesDigest = async () =>
    (await prisma.$queryRawUnsafe<{ h: string }[]>(
      `SELECT md5(coalesce((SELECT string_agg(row_to_json(f)::text, '' ORDER BY f.id) FROM claim_freezes f WHERE f.claim_id = ANY($1::uuid[])), '') ||
                  coalesce((SELECT string_agg(row_to_json(m)::text, '' ORDER BY m.id) FROM claim_freeze_evidence_manifests m JOIN claim_freezes f ON f.id = m.claim_submission_id WHERE f.claim_id = ANY($1::uuid[])), '')) AS h`,
      stagedClaims.map((c) => c.claimId),
    ))[0].h
  const freezesAtSetup = await freezesDigest()
  const viewsAtSetup = Object.fromEntries(await Promise.all(Object.entries(attempts).map(async ([label, a]) => [label, (await transportRead(idOf(a))).body] as const)))
  progress(`fixtures ready: ${facilities.length} facilities with approved synthetic A9.1 configurations and one of the other tenant; ${stagedClaims.length} released freezes with their STAGED_SYNTHETIC A9.5 intents and A9.6 attempts (${Object.entries(attempts).map(([label, a]) => `${label} ${a.view.state}`).join(', ')}), through the owner routes`)

  // ---------------------------------------------------------------- inbound helpers
  const signalsPath = (attemptId: string) => `/api/claim-transport-attempts/${attemptId}/inbound-signals`
  const signalsHttp = (attemptId: string, who: Who = IA.who, query = '') => get(`${signalsPath(attemptId)}${query}`, who)
  const scopeOf = (facility: { id: string }, member: Member = IA, organizationId = org): IngestScope => ({ organizationId, facilityId: facility.id, actorUserId: member.id, actorMembershipId: member.membershipId })
  const SCOPE = scopeOf(FS)
  let messageCounter = 0
  const msg = (label: string) => `${runToken.toUpperCase()}-${label}-${(messageCounter += 1)}`
  const ingressOf = (bytes: unknown, messageId: unknown, over: Record<string, unknown> = {}): FixtureIngress => ({
    fixtureSourceId: FIXTURE_SOURCE_ID, fixtureMessageId: messageId, sourceManifestSha256: PINNED_MANIFEST_SHA256, contentEncoding: CONTENT_ENCODING, envelopeBytes: bytes, ...over,
  })
  const bytesOf = (templateId: string, attemptId: string | null = null) => envelopeFromTemplate(templateId, attemptId)
  const hexOf = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
  type Ingested = Awaited<ReturnType<typeof ingestSyntheticInboundFixture>>
  // Every in-process ingestion of the run, kept for the privacy checks.
  const ingested: { label: string; result: Ingested }[] = []
  const ingestRaw = async (label: string, ingress: FixtureIngress, scope: IngestScope = SCOPE) => {
    const result = await ingestSyntheticInboundFixture(ingress, scope)
    ingested.push({ label, result })
    return result
  }
  const ingest = (label: string, templateId: string, attemptId: string | null, scope: IngestScope = SCOPE, messageId: string = msg(label.replace(/[^A-Za-z0-9]+/g, '').toUpperCase().slice(0, 12) || 'X'), over: Record<string, unknown> = {}) =>
    ingestRaw(label, ingressOf(bytesOf(templateId, attemptId), messageId, over), scope)
  const evidence = (r: Ingested) => (r.ok ? r.value.evidence : null)
  const describe = (r: Ingested) => {
    if (!r.ok) return r.code
    const e = r.value.evidence
    return `${e.correlation}${e.quarantineReason ? `/${e.quarantineReason}` : ''} ${e.signal}${e.signalReason ? `/${e.signalReason}` : ''}${r.value.replayed ? ' replayed' : ''}`
  }
  const refusedWith97 = (r: Ingested, code: string) => !r.ok && r.code === code && r.message === MESSAGES[code as keyof typeof MESSAGES]
  const accepted = (r: Ingested, correlation: string, signal: string, quarantineReason: string | null = null, signalReason: string | null = null, attemptId?: string | null) =>
    r.ok && !r.value.replayed && r.value.evidence.correlation === correlation && r.value.evidence.signal === signal && r.value.evidence.quarantineReason === quarantineReason && r.value.evidence.signalReason === signalReason &&
    (attemptId === undefined || r.value.evidence.attemptId === attemptId)
  const dtoExact = (body: any) => body !== null && typeof body === 'object' && same(Object.keys(body), [...PACKAGE.dtoKeys])
  const envelopeRow = async (id: string) =>
    (await prisma.$queryRawUnsafe<any[]>(
      `SELECT id::text AS id, organization_id::text AS organization_id, facility_id::text AS facility_id, fixture_source_id, fixture_message_id, fixture_manifest_sha256::text AS fixture_manifest_sha256,
              content_encoding, encode(envelope_bytes, 'hex') AS bytes_hex, octet_length(envelope_bytes) AS bytes_length, envelope_sha256::text AS envelope_sha256,
              encode(sha256(envelope_bytes), 'hex') AS sql_sha256, format_literal, source_authority, recorded_by_user_id::text AS recorded_by_user_id,
              recorded_by_membership_id::text AS recorded_by_membership_id, contract_version, recorded_at, xmin::text AS row_xmin
         FROM ${ENVELOPES} WHERE id = $1::uuid`,
      id,
    ))[0]
  const normRow = async (envelopeId: string) =>
    (await prisma.$queryRawUnsafe<any[]>(
      `SELECT id::text AS id, envelope_id::text AS envelope_id, organization_id::text AS organization_id, facility_id::text AS facility_id, matched_attempt_id::text AS matched_attempt_id, correlation,
              quarantine_reason, normalized_signal, signal_reason, source_signal_code, raw_envelope_sha256::text AS raw_envelope_sha256, normalizer_contract, recorded_at, xmin::text AS row_xmin
         FROM ${NORMS} WHERE envelope_id = $1::uuid`,
      envelopeId,
    ))
  const journalOf = async (envelopeId: string) => prisma.$queryRawUnsafe<any[]>(`SELECT * FROM audit_events WHERE action_code = $1 AND entity_id = $2::uuid`, AUDIT_ACTION, envelopeId)
  const viewNow = async (a: { view: any }) => (await transportRead(idOf(a))).body
  const viewUnchanged = async (label: keyof typeof attempts) => stable(await viewNow(attempts[label])) === stable(viewsAtSetup[label])
  const attemptRowsOf = async (attemptId: string) =>
    prisma.$queryRawUnsafe<{ a: string; e: string }[]>(
      `SELECT (SELECT row_to_json(t)::text FROM ${ATTEMPTS} t WHERE t.id = $1::uuid) AS a, (SELECT string_agg(row_to_json(t)::text, '' ORDER BY t.sequence) FROM ${TEVENTS} t WHERE t.attempt_id = $1::uuid) AS e`,
      attemptId,
    )
  // Planted owner states and direct SQL, always rolled back. replica switches the owners' triggers off only for the
  // planting; origin switches them back on before anything is judged, so every A9.6 and A9.7 guard runs.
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
  // A direct statement in an always-rolled-back transaction: '' when accepted, else the refusal.
  const directSql = async (work: (tx: DbClient) => Promise<unknown>) => {
    const r = await rolledBack(async (tx) => {
      await work(tx)
      return 'ACCEPTED'
    })
    return neverCommitted(r) ? '' : r.message
  }
  const asWriter = async (tx: DbClient) => tx.$executeRawUnsafe(`SET LOCAL ROLE ${INBOUND_WRITER_ROLE}`)
  const guardOf = (m: string) => m.match(/claims_exchange_inbound_[a-z_]+|[a-z_]+_(fkey|key|check)\b|append-only|42501|permission denied/)?.[0] ?? (m.slice(0, 40) || 'ACCEPTED')
  type Row = Record<string, unknown>
  const UUID_COLS = new Set(['id', 'organization_id', 'facility_id', 'envelope_id', 'matched_attempt_id', 'recorded_by_user_id', 'recorded_by_membership_id', 'attempt_id', 'prior_event_id', 'actor_user_id', 'actor_membership_id'])
  // envelope_bytes travels as hex text and is decoded by the database, so the driver never chooses a binary encoding.
  const insertSql = (tx: DbClient, table: string, row: Row) => {
    const cols = Object.keys(row)
    return tx.$executeRawUnsafe(
      `INSERT INTO ${table} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map((c, i) => (c === 'envelope_bytes' ? `decode($${i + 1}, 'hex')` : `$${i + 1}${UUID_COLS.has(c) ? '::uuid' : c === 'sequence' ? '::int' : c === 'recorded_at' ? '::timestamptz' : ''}`)).join(', ')})`,
      ...cols.map((c) => row[c]),
    )
  }
  // The exact envelope row the service would write for S01 bound to AOBS at FS by the operator, with overrides.
  const envelopeRowOf = (over: Row = {}, bytes: Uint8Array = bytesOf('S01-RECEIPT', idOf(AOBS))): Row => ({
    id: randomUUID(), organization_id: org, facility_id: FS.id, fixture_source_id: FIXTURE_SOURCE_ID, fixture_message_id: msg('SQL'), fixture_manifest_sha256: PINNED_MANIFEST_SHA256,
    content_encoding: CONTENT_ENCODING, envelope_bytes: hexOf(bytes), envelope_sha256: sha256Of(bytes), format_literal: FIXTURE_FORMAT, source_authority: SOURCE_AUTHORITY,
    recorded_by_user_id: IA.id, recorded_by_membership_id: IA.membershipId, contract_version: INBOUND_CONTRACT, ...over,
  })
  const normRowOf = (envelope: Row, over: Row = {}): Row => ({
    id: randomUUID(), envelope_id: envelope.id, organization_id: envelope.organization_id, facility_id: envelope.facility_id, matched_attempt_id: idOf(AOBS), correlation: 'BOUND', quarantine_reason: null,
    normalized_signal: 'RECEIPT_OBSERVED', signal_reason: null, source_signal_code: 'SYN_ACK_RECEIPT', raw_envelope_sha256: envelope.envelope_sha256, normalizer_contract: INBOUND_CONTRACT, ...over,
  })
  type PairOptions = { envelope?: Row; normalization?: Row | null; bytes?: Uint8Array; asRole?: boolean; plant?: Array<[string, ...unknown[]]> }
  // A direct envelope and (unless null) its normalization in one rolled-back transaction, as the writer role unless
  // asRole is false, with the deferred check run now.
  const directPair = (o: PairOptions = {}) =>
    directSql(async (tx) => {
      if (o.plant && o.plant.length > 0) await planting(tx, o.plant)
      const envelope = envelopeRowOf(o.envelope ?? {}, o.bytes)
      if (o.asRole !== false) await asWriter(tx)
      await insertSql(tx, ENVELOPES, envelope)
      if (o.normalization !== null) await insertSql(tx, NORMS, normRowOf(envelope, o.normalization ?? {}))
      await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE')
    })
  const constraintDef = async (name: string) => (await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = $1`, name))[0]?.d ?? ''
  const indexDef = async (name: string) => (await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname = $1`, name))[0]?.d ?? ''
  const columnsOf = async (table: string) => (await prisma.$queryRawUnsafe<{ c: string }[]>(`SELECT column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, table)).map((r) => r.c)
  const ownProbes = (code: string) => [...code.matchAll(/concurrencyProbe\(['`]([^'`]+)['`]\)/g)].map((m) => m[1])
  const moduleProduction = committedProductionCodeOf([MODULE_DIR])
  const serviceCode = committedCode(`${MODULE_DIR}/inbound.service.ts`)
  const routeCode = committedCode(`${MODULE_DIR}/inbound.route.ts`)
  const repositoryCode = committedCode(`${MODULE_DIR}/inbound.repository.ts`)
  const validationCode = committedCode(`${MODULE_DIR}/inbound.validation.ts`)
  const correlationCode = committedCode(`${MODULE_DIR}/inbound.correlation.ts`)
  const normalizerCode = committedCode(`${MODULE_DIR}/inbound.normalizer.ts`)
  const fixtureCode = committedCode(`${MODULE_DIR}/inbound.fixture.ts`)
  const typesCode = committedCode(`${MODULE_DIR}/inbound.types.ts`)
  const migrationSql = committedText(MIGRATION_FILE)
  const importSources = importsOf(moduleProduction.code)
  const registerAtHead = committedText(REGISTER_DOC)
  const registerFlat = registerAtHead.replace(/\s+/g, ' ')
  const routesDeclared = [...routeCode.matchAll(/\.(get|post|put|patch|delete|all|use)\(\s*'([^']+)'/g)].map((m) => `${m[1].toUpperCase()} ${m[2]}`)
  // The server log of this run (T029, T087, T120): the file the CI runner or the operator names, or a backend/server.log
  // written during this run. An older file is not this run's log and is ignored.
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
  // Untrusted fixture content that must never reach an error body or a log: the fixture text of every template (its
  // contract literal, keys and markers) and every message id this run presents.
  const fixtureTexts = ['"signalCode"', '"marker"', '{"contract"', 'CASE-0', 'CASE-5', 'CASE-9', 'CASE-1000', '784-0000', 'POL-000001', 'MEM-000001', 'PA-0000-0001']

  // The main evidence every later section reads: S01 (SYN_ACK_RECEIPT) bound to AOBS's observed attempt at FS.
  warningPhase = 'A9.7 ingestion'
  const before61 = await inboundCounts()
  const MAIN_MESSAGE = msg('MAIN')
  const MAIN = await ingest('main receipt', 'S01-RECEIPT', idOf(AOBS), SCOPE, MAIN_MESSAGE)
  if (!MAIN.ok || MAIN.value.evidence.correlation !== 'BOUND') throw new Error(`the main ingestion failed (${describe(MAIN)}) — every later check depends on it`)
  const after61 = await inboundCounts()
  const E1 = MAIN.value.evidence
  const E1_BYTES = bytesOf('S01-RECEIPT', idOf(AOBS))

  // ---------------------------------------------------------------- 01: predecessor and scope (T001–T010)
  section('01 Predecessor and scope: the A9.6 merge and the A9.1–A9.5 ancestry, the A9.5, A9.6 and A9.1/A9.2 contracts pinned, the written approval record, the exact HEAD, one additive migration, the scratch replay, the path allowlist, no A9.8/A9.9 or real transport')
  const a96Second = gitArgs(['rev-parse', `${A96_MERGE}^2`])
  const a96First = gitArgs(['rev-parse', `${A96_MERGE}^1`])
  const ancestry = [A95_MERGE, A94_MERGE, A93_MERGE, A92_MERGE, A91_MERGE].every((sha) => onMainAndHead(sha) && gitOk(`merge-base --is-ancestor ${sha} ${A96_MERGE}`))
  const a96Found = mergeOf(a96Branch)
  const unmergedPredecessors = [a95Branch, a96Branch].filter((b) => gitOk(`rev-parse --verify --quiet origin/${b}`) && !gitOk(`merge-base --is-ancestor origin/${b} origin/main`))
  check(
    'T001',
    'A9.6 FINAL PASS merge is ancestor of main and HEAD',
    a96Found === A96_MERGE && onMainAndHead(A96_MERGE) && a96Second.startsWith(A96_ACCEPTED_HEAD) && a96First === A95_MERGE && treeOf(A96_MERGE) === treeOf(a96Second) && ancestry &&
      mergeOf(a95Branch) === A95_MERGE && gitArgs(['merge-base', 'HEAD', 'origin/main']) === originMain && unmergedPredecessors.length === 0,
    `A9.6 merged as ${a96Found.slice(0, 7) || 'NOT FOUND'} (PR #120), an ancestor of origin/main ${shortMain} and of HEAD; its parents are A9.5 ${a96First.slice(0, 7)} and the accepted HEAD ${a96Second.slice(0, 7)} (${A96_ACCEPTED_HEAD}), with equal trees; A9.5 ${A95_MERGE.slice(0, 7)}, A9.4 ${A94_MERGE.slice(0, 7)}, A9.3 ${A93_MERGE.slice(0, 7)}, A9.2 ${A92_MERGE.slice(0, 7)} and A9.1 ${A91_MERGE.slice(0, 7)} are its ancestors; origin/main is the merge base; unmerged predecessor branches: ${unmergedPredecessors.join(', ') || 'none'}`,
  )
  const a95Owners = ownerFilesUnchanged([A95_DIR])
  check(
    'T002',
    'A9.5 intent contract literal pinned',
    a95Owners.files.length >= 5 && a95Owners.changed.length === 0 && OUTBOX_CONTRACT === 'A9-OUTBOX-INTENT-1' && registerAtHead.includes("`OUTBOX_CONTRACT = 'A9-OUTBOX-INTENT-1'`") &&
      !importSources.some((s) => /claims-exchange-outbox\//.test(s)) && AOBS.staged.intent.contractVersion === OUTBOX_CONTRACT,
    `all ${a95Owners.files.length} A9.5 files byte-identical to main; ${OUTBOX_CONTRACT} is pinned in the register's dependency table and carried by this run's intents (AOBS ${AOBS.staged.intent.contractVersion}); the A9.7 module imports nothing from the outbox and reads or changes no intent`,
  )
  const a96Owners = ownerFilesUnchanged([A96_DIR])
  const transportImports = importSources.filter((s) => /claims-exchange-transport\//.test(s))
  check(
    'T003',
    'A9.6 attempt/event contract literal pinned',
    a96Owners.files.length >= 9 && a96Owners.changed.length === 0 && TRANSPORT_CONTRACT === 'A9-TRANSPORT-ATTEMPT-1' && registerAtHead.includes('`getTransportAttemptOf(attemptId: unknown, tx: DbClient): Promise<TransportResult<AttemptView>>`') &&
      sameSet([...new Set(transportImports)], ['../claims-exchange-transport/transport.service.ts', '../claims-exchange-transport/transport.repository.ts', '../claims-exchange-transport/transport.types.ts']) &&
      /getTransportAttemptOf\(admitted\.fixture\.attemptId, tx\)/.test(serviceCode) && /getTransportAttemptOf\(id, tx\)/.test(serviceCode) && /findAttemptOwnership\(id\)/.test(serviceCode) &&
      /attempt\.contractVersion !== TRANSPORT_CONTRACT/.test(correlationCode) && Object.values(viewsAtSetup).every((v: any) => v?.contractVersion === TRANSPORT_CONTRACT),
    `all ${a96Owners.files.length} A9.6 files byte-identical to main; ${TRANSPORT_CONTRACT}; A9.7 imports only the A9.6 service (getTransportAttemptOf), repository (findAttemptOwnership, the attempt row's organization) and types, and reads the attempt on the caller's own transaction; every attempt of this run carries ${TRANSPORT_CONTRACT}, and a view of another contract is judged inconsistent`,
  )
  const a912Owners = ownerFilesUnchanged(A9_PROFILE_ROUTE_DIRS)
  const syntheticOnly = Object.values(attempts).every((a) => a.staged.intent.routeType === SYNTHETIC_ROUTE && a.staged.intent.environment === 'SYNTHETIC')
  check(
    'T004',
    'A9.1/2 route types and synthetic environment match',
    a912Owners.files.length >= 8 && a912Owners.changed.length === 0 && PROFILE_CONTRACT_VERSION === 'A9-PROFILE-1' && ROUTE_SELECT_CONTRACT === 'A9-ROUTE-SELECT-1' && ADAPTER_INTERFACE_CONTRACT === 'A9-ADAPTER-INTERFACE-1' &&
      (routeTypes as readonly string[]).includes(SOURCE_AUTHORITY) && (environments as readonly string[]).includes('SYNTHETIC') && SOURCE_AUTHORITY === 'CONTROLLED_SYNTHETIC' && fixtureManifest.sourceAuthority === SOURCE_AUTHORITY && syntheticOnly,
    `all ${a912Owners.files.length} A9.1 and A9.2 files byte-identical to main; ${PROFILE_CONTRACT_VERSION}, ${ROUTE_SELECT_CONTRACT}, ${ADAPTER_INTERFACE_CONTRACT}; A9.1's routeTypes (${routeTypes.join(', ')}) and environments (${environments.join(', ')}) hold ${SOURCE_AUTHORITY} and SYNTHETIC, the only source authority A9.7 knows; every attempt of this run is ${SYNTHETIC_ROUTE}/SYNTHETIC (${syntheticOnly ? 'yes' : 'NO'})`,
  )
  const approvalLines = {
    role: /\*\*Reviewer role:\*\* Architecture Owner/.test(registerFlat),
    date: /\*\*Decision date:\*\* 18 December 2026/.test(registerFlat),
    contract: /\*\*Contract:\*\* `A9-INBOUND-EVIDENCE-1`/.test(registerFlat),
    status: /\*\*Status:\*\* CONDITIONAL ARCHITECTURE APPROVAL/.test(registerFlat),
    final: /\*\*FINAL ARCHITECTURE APPROVAL:\*\* granted on 21 December 2026 on Decision Record v2/.test(registerFlat),
    finalRecord: /### Final architecture approval \(21 December 2026\) - \*\*Reviewer role:\*\* Architecture Owner - \*\*Decision date:\*\* 21 December 2026 - \*\*Contract:\*\* `A9-INBOUND-EVIDENCE-1` - \*\*Approved version:\*\* Contract Decision Record v2 - \*\*Status:\*\* FINAL ARCHITECTURE APPROVAL /.test(registerFlat),
    disclosure: registerFlat.includes('On **18 December 2026** the head developer decided to start A9.7 **before** the written FINAL approval') && registerFlat.includes('**Start-gate compliance is not claimed retrospectively.**') && registerFlat.includes('This disclosure stays in the register.'),
    startGate: registerFlat.includes('4. Written FINAL architecture approval: **granted on 21 December 2026**, after the work began on 18 December 2026.'),
    nothingPending: !/\*\*Pending\.\*\*|approval[^.]*: \*\*pending\*\*|FINAL ARCHITECTURE APPROVAL of Decision Record v2: pending/i.test(registerFlat),
  }
  const firstAdding = (path: string) => gitArgs(['log', '--diff-filter=A', '--format=%H', 'origin/main..HEAD', '--', `:(top)${path}`]).split(/\r?\n/).filter(Boolean).pop() ?? ''
  const registerCommit = firstAdding(REGISTER_DOC)
  const migrationCommit = firstAdding(MIGRATION_FILE)
  const firstBranchCommit = gitArgs(['rev-list', '--reverse', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)[0] ?? ''
  check(
    'T005',
    'A9.7 approval record: role, date and contract',
    Object.values(approvalLines).every(Boolean) && registerCommit !== '' && registerCommit === firstBranchCommit && migrationCommit !== '' && gitOk(`merge-base --is-ancestor ${registerCommit} ${migrationCommit}`) &&
      registerFlat.includes('R-A95-1 and A10-RISK-01 remain OPEN. Self-merge is prohibited.') && registerFlat.includes('Live ingestion (gates I1–I8 of the package) needs a separate approved contract.'),
    `${REGISTER_DOC} records the approval record (register change to T005): the conditional approval of 18 December 2026 kept as history (role ${approvalLines.role ? 'yes' : 'NO'}, date ${approvalLines.date ? 'yes' : 'NO'}, contract ${approvalLines.contract ? 'yes' : 'NO'}, CONDITIONAL status ${approvalLines.status ? 'yes' : 'NO'}); the FINAL ARCHITECTURE APPROVAL granted on 21 December 2026 (${approvalLines.final ? 'yes' : 'NO'}) with its verbatim record — Architecture Owner, 21 December 2026, A9-INBOUND-EVIDENCE-1, Contract Decision Record v2, FINAL ARCHITECTURE APPROVAL (${approvalLines.finalRecord ? 'yes' : 'NO'}); the timing disclosure, start on 18 December 2026 before approval and no retrospective start-gate claim (${approvalLines.disclosure ? 'yes' : 'NO'}); start-gate item 4 (${approvalLines.startGate ? 'yes' : 'NO'}); no approval line pending (${approvalLines.nothingPending ? 'yes' : 'NO'}); committed as the branch's first commit (${registerCommit.slice(0, 7)}${registerCommit === firstBranchCommit ? '' : ` ≠ first ${firstBranchCommit.slice(0, 7)}`}), before the migration (${migrationCommit.slice(0, 7) || 'none'}); R-A95-1 and A10-RISK-01 open, self-merge prohibited`,
  )
  const originHeadAtStart = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a97Branch}`])
  const branchAtStart = git('rev-parse --abbrev-ref HEAD')
  const branchCommits = gitArgs(['rev-list', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)
  const stackedOn = branchCommits.filter((sha) => [a95Branch, a96Branch].some((b) => gitOk(`rev-parse --verify --quiet origin/${b}`) && gitOk(`merge-base --is-ancestor ${sha} origin/${b}`)))
  check(
    'T006',
    'Clean HEAD equals pushed remote; no drift',
    branchAtStart === a97Branch && originHeadAtStart === headAtStart && dirtyAtStart.length === 0 && stackedOn.length === 0 && gitOk(`merge-base --is-ancestor origin/main HEAD`),
    `branch ${branchAtStart}; HEAD ${headAtStart.slice(0, 12)} ${originHeadAtStart === headAtStart ? '=' : '≠'} origin/${a97Branch} ${originHeadAtStart.slice(0, 12) || '(not pushed)'} at the start; ${dirtyAtStart.length} uncommitted tracked path(s); ${branchCommits.length} commit(s) on top of origin/main ${shortMain}, none of them on another feature branch${stackedOn.length ? ` — STACKED: ${stackedOn.map((s) => s.slice(0, 7)).join(', ')}` : ''} (T123 checks the same at the end)`,
  )
  const createdTables = [...migrationSql.matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
  const alteredForeign = [...migrationSql.matchAll(/ALTER TABLE "([^"]+)"/g)].map((m) => m[1]).filter((t) => !t.startsWith('claims_exchange_inbound_'))
  const branchTables = (await dbTables()).filter((t) => !mainTables.has(t) && t !== '_prisma_migrations')
  const migrationBytesOf = (ref: string, dirs: string[]) => sha256Of(Buffer.from(dirs.map((dir) => gitArgs(['show', `${ref}:${dir}/migration.sql`])).join('\n')))
  check(
    'T007',
    'One additive A9.7 migration; earlier identical',
    same(headMigrationDirs, [...mainMigrationDirs, MIGRATION_DIR]) && same(createdTables, [ENVELOPES, NORMS]) && alteredForeign.length === 0 && !/\bDROP (TABLE|COLUMN|CONSTRAINT)\b/i.test(migrationSql) &&
      sameSet(branchTables, [ENVELOPES, NORMS]) && !/\b(UPDATE|DELETE FROM)\s+"?(claims|claim_|claims_exchange_(outbox|transport)_)/i.test(migrationSql.replace(/--.*$/gm, '')) &&
      migrationBytesOf('HEAD', mainMigrationDirs) === migrationBytesOf('origin/main', mainMigrationDirs) && checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length &&
      gitOk(`diff --quiet origin/main HEAD -- ${mainMigrationDirs.map((d) => `:(top)${d}`).join(' ')}`),
    `${headMigrationDirs.length} migrations = main's ${mainMigrationDirs.length} plus ${MIGRATION_NAME}; it creates exactly ${createdTables.join(' and ')}, alters, updates and deletes no earlier table and drops nothing; the working database holds no other new table (${branchTables.join(', ')}); main's ${mainMigrationDirs.length} migration files are byte-identical at HEAD and each of the ${appliedChecksums.length} applied migrations carries the checksum of its committed file${checksumMismatch.length ? ` — MISMATCH: ${checksumMismatch.join(', ')}` : ''}`,
  )
  const replay = run('npm run db:verify:replay')
  const appliedCount = Number((replay.output.match(/(\d+) migrations applied cleanly/) ?? [])[1] ?? -1)
  const replaySummary = (replay.output.match(/(\d+) passed, (\d+) failed/) ?? []).slice(1).map(Number)
  const a97ReplayLines = replay.output.split(/\r?\n/).filter((l) => /claims_exchange_inbound_|A9\.7/.test(l))
  // Implementation choice 1 — the writer's provisioning is verified, never assumed (as for A9.5 and A9.6): the
  // administrator's verify passes every check; where the application login is a superuser (development and CI) it fails
  // exactly the one check that refuses such a login, and passes whole only with the flag that exists for that case. The
  // migration's own provisioning check fails closed for a missing writer, an administrative attribute or a member.
  const verifyStrict = run(`${PROVISION_COMMAND} verify`)
  const verifyDev = run(`${PROVISION_COMMAND} verify --allow-superuser-app-login`)
  const verifyLines = (output: string) => output.split(/\r?\n/).filter((l) => /^\[inbound-writer\] (PASS|FAIL) /.test(l))
  const strictFails = verifyLines(verifyStrict.output).filter((l) => l.startsWith('[inbound-writer] FAIL '))
  const [appLoginRow] = await prisma.$queryRawUnsafe<{ name: string; superuser: boolean }[]>(`SELECT current_user AS name, rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`)
  const strictOk = appLoginRow.superuser ? verifyStrict.status === 1 && strictFails.length === 1 && /role assumption by the application login/.test(strictFails[0]) : verifyStrict.ok && strictFails.length === 0
  const provisioningBlock = migrationSql.match(/DO \$\$[\s\S]*?claims_exchange_inbound_provisioning[\s\S]*?\n\$\$;/)?.[0] ?? ''
  const failClosed = async (prepare: string[]) =>
    (
      await rolledBack(async (tx) => {
        for (const statement of prepare) await tx.$executeRawUnsafe(statement)
        await tx.$executeRawUnsafe(provisioningBlock)
        return 'ACCEPTED'
      })
    ).message
  const provisioned = await failClosed([])
  const closedMissing = await failClosed([`ALTER ROLE ${INBOUND_WRITER_ROLE} RENAME TO sbn_a97_renamed_${runToken}`])
  const closedAttribute = await failClosed([`ALTER ROLE ${INBOUND_WRITER_ROLE} INHERIT`])
  const closedMember = await failClosed([`CREATE ROLE sbn_a97_member_${runToken} NOLOGIN`, `GRANT ${INBOUND_WRITER_ROLE} TO sbn_a97_member_${runToken}`])
  const failClosedAll = [closedMissing, closedAttribute, closedMember].every((m) => /claims_exchange_inbound_provisioning/.test(m))
  check(
    'T008',
    'Scratch replay builds the same schema',
    replay.ok && appliedCount === headMigrationDirs.length && replaySummary[1] === 0 && /ALL CHECKS PASS/.test(replay.output) && a97ReplayLines.length >= 30 && a97ReplayLines.every((l) => /PASS/.test(l)) &&
      strictOk && verifyDev.ok && verifyLines(verifyDev.output).length === 7 && verifyLines(verifyDev.output).every((l) => l.startsWith('[inbound-writer] PASS ')) &&
      provisioningBlock !== '' && neverCommitted({ message: provisioned }) && failClosedAll && !/CREATE ROLE|GRANT\s+sbn_claims_inbound_writer\s+TO/i.test(migrationSql.replace(/--.*$/gm, '')) &&
      !/migrate reset|db push --force-reset|--accept-data-loss/.test(committedText('backend/package.json')),
    `the empty-scratch replay applied ${appliedCount} of ${headMigrationDirs.length} migrations in order (${replaySummary[0] ?? '?'} catalog checks passed, ${replaySummary[1] ?? '?'} failed); ${a97ReplayLines.length} of them name the A9.7 triggers, CHECKs, keys, indexes and columns, all PASS; the scratch database was dropped and the working database was never reset; the administrator's verify of the inbound writer: ${verifyLines(verifyDev.output).filter((l) => l.startsWith('[inbound-writer] PASS ')).length}/7 with the development flag, without it ${verifyStrict.ok ? 'passed' : `refused (${strictFails.length} FAIL: ${strictFails.map((l) => l.replace('[inbound-writer] FAIL ', '').split(':')[0]).join(', ')})`}${appLoginRow.superuser ? ' because the application login is a superuser here (R-A95-1)' : ''}; the migration creates no role and grants no membership, and its provisioning check refuses a missing writer, an INHERIT writer and a writer with a member (${failClosedAll ? 'each refused' : 'NOT ALL REFUSED'}) while accepting the provisioned one`,
  )
  const modulesAt = (ref: string) => gitArgs(['ls-tree', '-d', '--name-only', '--full-tree', ref, 'backend/src/modules/']).split(/\r?\n/).filter(Boolean)
  const newModules = modulesAt('HEAD').filter((m) => !modulesAt('origin/main').includes(m))
  const ownPath = (p: string) => MODULE_FILES.includes(p) || p.startsWith(`${HARNESS_DIR}/`) || p === MIGRATION_FILE || EXTENSION_POINTS.includes(p) || p === REGISTER_DOC || p === PROVISION_SCRIPT || p === CI_WORKFLOW
  const outOfScope = changedPaths.filter((p) => !ownPath(p))
  const ownerTouched = changedPaths.filter((p) => /^backend\/src\/(modules|shared)\//.test(p) && !p.startsWith(`${MODULE_DIR}/`) && !EXTENSION_POINTS.includes(p))
  const diffLines = (path: string) => gitArgs(['diff', 'origin/main...HEAD', '--', `:(top)${path}`]).split(/\r?\n/)
  const added = (path: string) => diffLines(path).filter((l) => /^\+(?!\+\+)/.test(l)).map((l) => l.slice(1).replace(/\r$/, ''))
  const removed = (path: string) => diffLines(path).filter((l) => /^-(?!--)/.test(l)).map((l) => l.slice(1).replace(/\r$/, ''))
  // A one-line list or union extended in place (the Viewer's permission line, the audit entity union) shows as one removed
  // and one added line. It is still purely additive when the added line is the removed line with one inserted span that
  // names only A9.7 vocabulary; every other removed line is a removal.
  const inlineInsertion = (before: string, after: string) => {
    if (after.length <= before.length) return null
    let head = 0
    while (head < before.length && before[head] === after[head]) head += 1
    let tail = 0
    while (tail < before.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1
    if (head + tail !== before.length) return null
    const inserted = after.slice(head, after.length - tail)
    return /^,\s*'claimsInbound\.read'$|^\s*\|\s*'CLAIMS_EXCHANGE_INBOUND_ENVELOPE'$/.test(inserted) ? inserted : null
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
  const replayChangeOk = replayRemoved.length === 1 && added('backend/src/scripts/verify-migration-replay.ts').some((l) => l.startsWith(replayRemoved[0].replace(/\)+,?\s*$/, '')) && l.includes('!/^claims_exchange_inbound_/.test(table)'))
  const pkgHead = JSON.parse(committedText('backend/package.json') || '{}')
  const pkgMain = JSON.parse(committedText('backend/package.json', 'origin/main') || '{}')
  const scriptsAdded = Object.keys(pkgHead.scripts ?? {}).filter((k) => !(k in (pkgMain.scripts ?? {})))
  const scriptsChanged = Object.keys(pkgMain.scripts ?? {}).filter((k) => pkgHead.scripts?.[k] !== pkgMain.scripts[k])
  const pkgRest = (p: any) => JSON.stringify({ ...p, scripts: undefined })
  const unitAppended = pkgHead.scripts?.['test:unit'] === `${pkgMain.scripts?.['test:unit']} ${UNIT_TESTS.map((f) => f.replace('backend/', '')).join(' ')}`
  const appAdded = added('backend/src/app.ts').filter((l) => l.trim() !== '' && !l.trim().startsWith('//'))
  const prSuite = committedText('tools/regression/pr-suite.txt').trim()
  // The workflow change (implementation choice 6) is exactly the provisioning list: the one PROVISIONS line leaves, and
  // every line that arrives is a comment or a PROVISIONS line naming all three writer scripts.
  const workflowRemoved = removed(CI_WORKFLOW).filter((l) => l.trim() !== '')
  const workflowAdded = added(CI_WORKFLOW).filter((l) => l.trim() !== '')
  const workflowChangeOk =
    !changedPaths.includes(CI_WORKFLOW) ||
    (workflowRemoved.length === 1 && workflowRemoved.every((l) => /PROVISIONS=/.test(l)) && workflowAdded.length > 0 && workflowAdded.every((l) => l.trim().startsWith('#') || /PROVISIONS=/.test(l)) &&
      workflowAdded.some((l) => l.includes('src/scripts/provision-claims-outbox-writer.ts src/scripts/provision-claims-transport-writer.ts src/scripts/provision-claims-inbound-writer.ts')))
  const moduleNow = committedFiles(MODULE_DIR)
  check(
    'T009',
    'Exact change-path allowlist; owners untouched',
    changedPaths.length > 0 && outOfScope.length === 0 && ownerTouched.length === 0 && sameSet(moduleNow, MODULE_FILES) && purelyAdditive.length === 0 && replayChangeOk && same(scriptsAdded, [SCRIPT]) &&
      pkgHead.scripts?.[SCRIPT] === SCRIPT_COMMAND && same(scriptsChanged, ['test:unit']) && unitAppended && pkgRest(pkgHead) === pkgRest(pkgMain) && appAdded.length === 2 &&
      appAdded.every((l) => /claims-exchange-inbound\/inbound\.route\.ts|inboundAttemptRouter/.test(l)) && removed('backend/src/app.ts').length === 0 && prSuite === SCRIPT && workflowChangeOk,
    outOfScope.length === 0
      ? `${changedPaths.length} changed path(s), all on the allowlist (the ${moduleNow.length} module files, harness, migration, register, writer provisioning script and additive extension points); no A1–A9.6 owner file is touched${ownerTouched.length ? ` — TOUCHED: ${ownerTouched.join(', ')}` : ''}; nothing removed except the one replay filter line it extends${inlineInsertions.length ? ` (one-line lists extended in place: ${inlineInsertions.join('; ')})` : ''}${purelyAdditive.length ? ` — LINES REMOVED IN: ${purelyAdditive.join(', ')}` : ''}${replayChangeOk ? '' : ' — REPLAY FILTER CHANGE NOT AS EXPECTED'}; app.ts gains ${appAdded.length} line(s); scripts added ${scriptsAdded.join(', ') || 'none'}, changed ${scriptsChanged.join(', ') || 'none'}${unitAppended ? ' (test:unit appended with the two A9.7 unit files)' : ''}; the PR suite is ${prSuite || 'EMPTY'}; the CI workflow ${changedPaths.includes(CI_WORKFLOW) ? (workflowChangeOk ? `changes only its writer provisioning list (${workflowRemoved.length} line out, ${workflowAdded.length} in)` : 'CHANGES MORE THAN THE WRITER PROVISIONING LIST') : 'is unchanged'}`
      : `outside the allowlist: ${outOfScope.join(', ').slice(0, 300)}`,
  )
  const laterPaths = changedPaths.filter((p) => p !== REGISTER_DOC).filter((p) => /worker|scheduler|remittance|payment|retry|resend|reconcil|dhpo|eclaimlink|a9-8|a9-9|a9_8|a9_9/i.test(p))
  const networkImports = importSources.filter((s) => /^node:(worker_threads|child_process|cluster|http|https|http2|net|tls|dgram|dns)$|^(http|https|net|tls|dgram|dns)$|axios|undici|node-fetch|got$|cron|bull|amqp|kafka|soap|xml|ws$/i.test(s))
  check(
    'T010',
    'No A9.8 retry, A9.9 remittance or transport',
    same(newModules, [MODULE_DIR]) && laterPaths.length === 0 && same(routesDeclared, ['GET /:attemptId/inbound-signals']) && networkImports.length === 0 &&
      !/setInterval|setTimeout\([^)]*,\s*\d{4,}|new Worker|\bfetch\(|\.listen\(/.test(moduleProduction.code) && !/transportPortFor|syntheticPort|invokeSyntheticAttempt|prepareSyntheticAttempt/.test(moduleProduction.code),
    `the only new module is ${newModules.join(', ') || 'NONE'}; its route declares exactly ${routesDeclared.join(', ')}; no retry, resend, scheduler, worker, remittance, payment, DHPO or eClaimLink path, no network, socket, SOAP, XML or queue import (${networkImports.join(', ') || 'none'}), no timer and no listener; A9.7 never calls the A9.6 port, preparation or invocation`,
  )

  // ---------------------------------------------------------------- 02: trusted source and fixtures (T011–T020)
  section('02 Trusted source and fixtures: one registered CONTROLLED_SYNTHETIC source pinned by its manifest digest, every envelope a pinned template, canonical message keys taken verbatim, the exact SHA-256, the format literal verbatim, no sender or endpoint, no envelope from an A9.6 observation, staging by the explicit internal call only')
  const registerManifest = registerAtHead.match(/Manifest SHA-256 \(pinned in `inbound\.fixture\.ts` as `PINNED_MANIFEST_SHA256`\):\s*`([0-9a-f]{64})`/)?.[1] ?? ''
  const syntheticEnvelopes = await prisma.$queryRawUnsafe<{ n: number; s: number }[]>(`SELECT count(*)::int AS n, count(*) FILTER (WHERE source_authority = 'CONTROLLED_SYNTHETIC' AND fixture_source_id = $1)::int AS s FROM ${ENVELOPES}`, FIXTURE_SOURCE_ID)
  const admitted11 = admitIngress(ingressOf(E1_BYTES, msg('ADMIT')))
  check(
    'T011',
    'Only the CONTROLLED_SYNTHETIC source passes',
    registryIntact() && manifestSha256Of() === PINNED_MANIFEST_SHA256 && registerManifest === PINNED_MANIFEST_SHA256 && fixtureManifest.sourceId === FIXTURE_SOURCE_ID && fixtureManifest.sourceAuthority === 'CONTROLLED_SYNTHETIC' &&
      admitted11.ok && admitted11.value.fixtureSourceId === FIXTURE_SOURCE_ID && E1.sourceAuthority === 'CONTROLLED_SYNTHETIC' && syntheticOnly && syntheticEnvelopes[0].n === syntheticEnvelopes[0].s && syntheticEnvelopes[0].n > 0 &&
      (await constraintDef(`${ENVELOPES}_contract_check`)).includes("'CONTROLLED_SYNTHETIC'"),
    `the registry holds one source, ${fixtureManifest.sourceId}, with sourceAuthority ${fixtureManifest.sourceAuthority}; its manifest digest ${manifestSha256Of().slice(0, 16)}… equals the pin in code and the register (${registerManifest === PINNED_MANIFEST_SHA256 ? 'yes' : 'NO'}); a pinned envelope for AOBS's ${SYNTHETIC_ROUTE}/SYNTHETIC attempt is admitted; all ${syntheticEnvelopes[0].n} stored envelopes are ${SOURCE_AUTHORITY} from that source, a CHECK holds it`,
  )
  const before12 = await inboundCounts()
  const unknownSources = ['SBN-SYN-INBOUND-02', 'sbn-syn-inbound-01', ' SBN-SYN-INBOUND-01', 'DHPO', '', null, 1]
  const sourceRefusals = []
  for (const source of unknownSources) sourceRefusals.push(await ingestRaw('unknown source', ingressOf(E1_BYTES, msg('SRC'), { fixtureSourceId: source })))
  // Before any database read: an unknown source with a scope naming a missing facility is still the source refusal.
  const sourceBeforeLookup = await ingestRaw('unknown source, missing facility', ingressOf(E1_BYTES, msg('SRC'), { fixtureSourceId: 'SBN-SYN-INBOUND-02' }), { ...SCOPE, facilityId: MISSING })
  check(
    'T012',
    'Unknown sourceId refused before any write',
    sourceRefusals.every((r) => refusedWith97(r, 'CLAIMS_INBOUND_SOURCE_REFUSED')) && refusedWith97(sourceBeforeLookup, 'CLAIMS_INBOUND_SOURCE_REFUSED') && same(await inboundCounts(), before12) &&
      /if \(!admitted\.ok\) return admitted[\s\S]*inboundWriter\(\)\.\$transaction/.test(serviceCode),
    `${sourceRefusals.length} unknown, re-cased, padded, empty or non-string source ids are each refused ${sourceRefusals.map((r) => (r.ok ? 'ACCEPTED' : r.code)).filter((v, i, a) => a.indexOf(v) === i).join('/')}; with a missing facility in scope the answer is still the source refusal (no lookup ran); the admission runs before the writer's transaction opens; ${same(await inboundCounts(), before12) ? 'nothing was written' : 'ROWS WRITTEN'}`,
  )
  const before13 = await inboundCounts()
  const manifestRefusals = [
    await ingestRaw('manifest mismatch', ingressOf(E1_BYTES, msg('MAN'), { sourceManifestSha256: 'f'.repeat(64) })),
    await ingestRaw('manifest upper case', ingressOf(E1_BYTES, msg('MAN'), { sourceManifestSha256: PINNED_MANIFEST_SHA256.toUpperCase() })),
    await ingestRaw('manifest short', ingressOf(E1_BYTES, msg('MAN'), { sourceManifestSha256: PINNED_MANIFEST_SHA256.slice(1) })),
    await ingestRaw('manifest missing', ingressOf(E1_BYTES, msg('MAN'), { sourceManifestSha256: undefined })),
  ]
  const flipped = Uint8Array.from(E1_BYTES)
  flipped[5] = flipped[5] === 0x61 ? 0x62 : 0x61
  const upperSlot = bytesOf('S01-RECEIPT', idOf(AOBS).toUpperCase())
  const otherMarker = new TextEncoder().encode(new TextDecoder().decode(E1_BYTES).replace('CASE-001', 'CASE-002'))
  const templateRefusals = [
    await ingestRaw('byte outside the slot', ingressOf(flipped, msg('TPL'))),
    await ingestRaw('upper-case uuid in the slot', ingressOf(upperSlot, msg('TPL'))),
    await ingestRaw('marker of no template', ingressOf(otherMarker, msg('TPL'))),
    await ingestRaw('trailing byte', ingressOf(Uint8Array.from([...E1_BYTES, 0x20]), msg('TPL'))),
  ]
  check(
    'T013',
    'Manifest mismatch or unpinned envelope refused',
    [...manifestRefusals, ...templateRefusals].every((r) => refusedWith97(r, 'CLAIMS_INBOUND_SOURCE_REFUSED')) && same(await inboundCounts(), before13) && matchTemplate(flipped) === null && matchTemplate(E1_BYTES)?.id === 'S01-RECEIPT',
    `a manifest digest of another value, upper case, short or missing (${manifestRefusals.length}) and an envelope matching no pinned template — one byte changed outside the slot, an upper-case UUID in the slot, the marker of no template, one trailing byte (${templateRefusals.length}) — are each refused before any write (register change to T013); nothing was written`,
  )
  const before14 = await inboundCounts()
  const badKeys: unknown[] = ['', 'abc', 'A_B', ' A1', 'A1 ', '-A1', 'A1-', 'A'.repeat(65), 'Ä1', 'A1\n', 42, null, undefined, ['A1']]
  const keyRefusals = []
  for (const k of badKeys) keyRefusals.push(await ingestRaw('non-canonical message key', ingressOf(E1_BYTES, k)))
  check(
    'T014',
    'Non-canonical message key is a controlled 400',
    keyRefusals.every((r) => refusedWith97(r, 'VALIDATION_ERROR')) && /VALIDATION_ERROR: 400/.test(routeCode) && same(await inboundCounts(), before14) && MESSAGES.VALIDATION_ERROR === 'invalid inbound evidence request',
    `${keyRefusals.length} non-canonical message keys (empty, lower case, underscore, padded, a leading or trailing hyphen, 65 characters, non-ASCII, a newline, a number, null, missing, an array) each answer VALIDATION_ERROR, which the contract maps to 400, with the fixed message "${MESSAGES.VALIDATION_ERROR}"; nothing was written`,
  )
  const KEY15 = msg('VARIANT')
  const first15 = await ingest('variant original', 'S07-RECEIPT', idOf(AOBS), SCOPE, KEY15)
  const variants15 = [KEY15.toLowerCase(), ` ${KEY15}`, `${KEY15} `, `${KEY15}\t`, KEY15.replace(/-/g, '_')]
  const variantAnswers = []
  for (const v of variants15) variantAnswers.push(await ingestRaw('message key variant', ingressOf(bytesOf('S07-RECEIPT', idOf(AOBS)), v)))
  const stored15 = first15.ok ? await envelopeRow(first15.value.evidence.envelopeId) : null
  check(
    'T015',
    'Message id variants not silently normalized',
    first15.ok && !first15.value.replayed && variantAnswers.every((r) => refusedWith97(r, 'VALIDATION_ERROR')) && stored15?.fixture_message_id === KEY15 &&
      (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${ENVELOPES} WHERE upper(trim(fixture_message_id)) = $1`, KEY15))[0].n === 1 && !/toUpperCase\(|trim\(/.test(validationCode),
    `the key ${KEY15} is recorded verbatim; its lower-case, padded, tab-ended and underscore variants are each refused (${variantAnswers.map((r) => (r.ok ? 'ACCEPTED' : r.code)).join('/')}), never answered as a replay of it or stored as another key; the validation never trims or re-cases a key`,
  )
  const e1Row = await envelopeRow(E1.envelopeId)
  const registerTemplates = [...registerAtHead.matchAll(/^\| ([A-Z0-9-]+) \| (\d+|exact) \| (\d+) \| `([0-9a-f]{64})` \|\r?$/gm)].map((m) => ({ id: m[1], slot: m[2] === 'exact' ? null : Number(m[2]), length: Number(m[3]), sha256: m[4] }))
  const templateMismatch = fixtureTemplates.filter((t) => {
    const r = registerTemplates.find((x) => x.id === t.id)
    return !r || r.slot !== t.slotOffset || r.length !== t.bytes.length || r.sha256 !== t.sha256 || sha256Of(t.bytes) !== t.sha256
  })
  check(
    'T016',
    'One valid bounded fixture has the exact SHA-256',
    E1.envelopeSha256 === sha256Of(E1_BYTES) && e1Row?.envelope_sha256 === E1.envelopeSha256 && e1Row?.sql_sha256 === E1.envelopeSha256 && e1Row?.bytes_hex === hexOf(E1_BYTES) && Number(e1Row?.bytes_length) === 130 &&
      registerTemplates.length === fixtureTemplates.length && fixtureTemplates.length === 31 && templateMismatch.length === 0 && REGISTER_TEMPLATE_SHAS['S01-RECEIPT'] === fixtureTemplates.find((t) => t.id === 'S01-RECEIPT')?.sha256,
    `the main envelope (S01 for AOBS, ${e1Row?.bytes_length} bytes) has SHA-256 ${E1.envelopeSha256.slice(0, 16)}… computed here, answered by the service, stored and recomputed by SQL from the stored bytes, which equal the presented bytes; the ${fixtureTemplates.length} pinned templates each match the register's slot offset, length and SHA-256 (${registerTemplates.length} rows)${templateMismatch.length ? ` — MISMATCH: ${templateMismatch.map((t) => t.id).join(', ')}` : ''}`,
  )
  const before17 = await inboundCounts()
  const wrongFormat = await ingest('wrong format literal', 'T017-WRONG-FORMAT', idOf(AOBS))
  const lowerFormat = await ingestRaw('lower-case format literal', ingressOf(new TextEncoder().encode(new TextDecoder().decode(E1_BYTES).replace('SBN-SYN-ACK-1', 'sbn-syn-ack-1')), msg('FMT')))
  const parsedWrong = parseFixture(bytesOf('T017-WRONG-FORMAT', idOf(AOBS)))
  check(
    'T017',
    'Fixture contract SBN-SYN-ACK-1 required verbatim',
    FIXTURE_FORMAT === 'SBN-SYN-ACK-1' && refusedWith97(wrongFormat, 'CLAIMS_INBOUND_SOURCE_REFUSED') && refusedWith97(lowerFormat, 'CLAIMS_INBOUND_SOURCE_REFUSED') && parsedWrong.kind === 'REFUSED' &&
      e1Row?.format_literal === FIXTURE_FORMAT && same(await inboundCounts(), before17) && (await constraintDef(`${ENVELOPES}_contract_check`)).includes("'SBN-SYN-ACK-1'"),
    `the pinned template carrying SBN-SYN-ACK-2 parses as ${parsedWrong.kind} and is refused (${describe(wrongFormat)}); a lower-case literal matches no template and is refused (${describe(lowerFormat)}); the main envelope stores format ${e1Row?.format_literal}, held by a CHECK; nothing was written`,
  )
  const envelopeColumns = await columnsOf(ENVELOPES)
  const normalizationColumns = await columnsOf(NORMS)
  const inferred = /endpointProfileReference|credentialSecretReference|certificateSecretReference|selectRouteCandidate|getProfileVersion|senderId|providerId|payerId|\bendpoint\b|https?:\/\//i
  check(
    'T018',
    'No live sender, endpoint or provider inferred',
    sameSet(envelopeColumns, PACKAGE.envelopeColumns) && sameSet(normalizationColumns, PACKAGE.normalizationColumns) && same([...INBOUND_EVIDENCE_DTO_KEYS], PACKAGE.dtoKeys) && !inferred.test(moduleProduction.code) &&
      !importSources.some((s) => /claims-exchange-(profile|route)\//.test(s)) && Object.keys(fixtureManifest).every((k) => !/endpoint|sender|provider|url|host/i.test(k)),
    `the envelope holds exactly its ${envelopeColumns.length} columns and the normalization its ${normalizationColumns.length}: no sender, endpoint, provider, payer, host or URL; the module reads no A9.1 profile or A9.2 candidate and names no endpoint or credential reference; the manifest's keys (${Object.keys(fixtureManifest).join(', ')}) name none either`,
  )
  check(
    'T019',
    'A9.6 observation alone creates zero envelopes',
    same(afterTransport19, beforeTransport19) && a96Owners.changed.length === 0 && !committedProductionCodeOf([A96_DIR]).code.includes('claims-exchange-inbound') &&
      ['AOBS', 'A10', 'A11', 'AF2'].every((label) => viewsAtSetup[label]?.state === 'SYNTHETIC_OBSERVED'),
    `the ${Object.keys(attempts).length} A9.6 attempts of the fixtures — four of them SYNTHETIC_OBSERVED, the others PREPARED, INVOCATION_UNKNOWN and REFERRED_UNRESOLVED — left ${afterTransport19.envelopes} envelopes, ${afterTransport19.normalizations} normalizations and ${afterTransport19.journal} inbound journal rows exactly as before them (${beforeTransport19.envelopes}/${beforeTransport19.normalizations}/${beforeTransport19.journal}); no A9.6 file names A9.7`,
  )
  // Judged on code, never on vocabulary: a file counts only when its code (comments stripped) names the function.
  const codeNaming = (word: string) =>
    gitArgs(['grep', '--full-name', '-l', word, 'HEAD', '--', ':(top)backend/src']).split(/\r?\n/).filter(Boolean).map((l) => l.replace(/^HEAD:/, '')).filter((p) => committedCode(p).includes(word))
  const callers = codeNaming('ingestSyntheticInboundFixture')
  const nonHarnessCallers = callers.filter((p) => !p.startsWith(`${HARNESS_DIR}/`) && p !== `${MODULE_DIR}/inbound.service.ts`)
  const writerUsers = codeNaming('inboundWriter()').filter((p) => !p.startsWith(`${HARNESS_DIR}/`))
  const before20 = await inboundCounts()
  const scopeRefusals = [
    await ingestRaw('no scope', ingressOf(E1_BYTES, msg('SCOPE')), null as unknown as IngestScope),
    await ingestRaw('scope without actor', ingressOf(E1_BYTES, msg('SCOPE')), { organizationId: org, facilityId: FS.id } as unknown as IngestScope),
    await ingestRaw('scope with a malformed facility', ingressOf(E1_BYTES, msg('SCOPE')), { ...SCOPE, facilityId: 'not-a-uuid' }),
  ]
  check(
    'T020',
    'Only an explicit trusted fixture call stages',
    nonHarnessCallers.length === 0 && !routeCode.includes('ingestSyntheticInboundFixture') && sameSet(writerUsers, [`${MODULE_DIR}/inbound.repository.ts`, `${MODULE_DIR}/inbound.service.ts`]) &&
      scopeRefusals.every((r) => refusedWith97(r, 'VALIDATION_ERROR')) && same(await inboundCounts(), before20) && /scope: IngestScope/.test(serviceCode),
    `ingestSyntheticInboundFixture is named only by the service that defines it and this harness (${callers.length} file(s)); no route, job or other module calls it, and only the service opens the writer's transaction; it needs a separate trusted scope (organization, facility, operator and membership), never taken from the envelope: without one, without an actor or with a malformed facility it answers ${scopeRefusals.map((r) => (r.ok ? 'ACCEPTED' : r.code)).join('/')} and writes nothing`,
  )

  // ---------------------------------------------------------------- 03: bytes and parsing (T021–T030)
  section('03 Bytes and parsing: empty and oversize refused, the 8192-byte boundary admitted, invalid UTF-8 and unexpected shapes quarantined as MALFORMED_FIXTURE with their exact bytes, identity encoding only, the digest recomputed by SQL, the closed marker list, no untrusted text in any log or error, no public POST')
  const before21 = await inboundCounts()
  const emptyAnswers = [
    await ingestRaw('empty envelope', ingressOf(new Uint8Array(0), msg('EMPTY'))),
    await ingestRaw('string envelope', ingressOf(new TextDecoder().decode(E1_BYTES), msg('EMPTY'))),
    await ingestRaw('array envelope', ingressOf([...E1_BYTES], msg('EMPTY'))),
    await ingestRaw('missing envelope', ingressOf(undefined, msg('EMPTY'))),
  ]
  const emptySql = await directPair({ bytes: new Uint8Array(0) })
  check(
    'T021',
    'Empty envelope refused; no record created',
    emptyAnswers.every((r) => refusedWith97(r, 'CLAIMS_INBOUND_SOURCE_REFUSED')) && same(await inboundCounts(), before21) && /bytes_check|digest/.test(emptySql) && emptySql !== '',
    `an empty envelope, a string, a number array and a missing envelope are each refused (${emptyAnswers.map((r) => (r.ok ? 'ACCEPTED' : r.code)).join('/')}); a direct empty envelope is refused by the database (${guardOf(emptySql)}); nothing was written`,
  )
  const BOUNDARY = bytesOf('T022-MAX-BOUNDARY', idOf(AOBS))
  const boundary = await ingest('8192-byte boundary', 'T022-MAX-BOUNDARY', idOf(AOBS))
  const before22 = await inboundCounts()
  const over = await ingestRaw('8193 bytes', ingressOf(Uint8Array.from([...BOUNDARY, 0x20]), msg('OVER')))
  const overSql = await directPair({ bytes: Uint8Array.from([...BOUNDARY, 0x20]) })
  const boundaryRow = boundary.ok ? await envelopeRow(boundary.value.evidence.envelopeId) : null
  check(
    'T022',
    '8192 bytes pass; 8193 bytes refused',
    BOUNDARY.length === MAX_ENVELOPE_BYTES && MAX_ENVELOPE_BYTES === 8192 && accepted(boundary, 'BOUND', 'RECEIPT_OBSERVED', null, null, idOf(AOBS)) && Number(boundaryRow?.bytes_length) === 8192 && boundaryRow?.sql_sha256 === sha256Of(BOUNDARY) &&
      refusedWith97(over, 'CLAIMS_INBOUND_SOURCE_REFUSED') && /bytes_check/.test(overSql) && same(await inboundCounts(), before22),
    `the pinned 8192-byte envelope is recorded whole (${describe(boundary)}, ${boundaryRow?.bytes_length} bytes, digest recomputed by SQL); one more byte is refused by the service (${describe(over)}) and, directly, by the database (${guardOf(overSql)}); nothing was written for it`,
  )
  const INVALID = bytesOf('S06-INVALID-UTF8')
  const invalid = await ingest('invalid UTF-8', 'S06-INVALID-UTF8', null)
  check(
    'T023',
    'Invalid UTF-8 quarantined as MALFORMED_FIXTURE',
    parseFixture(INVALID).kind === 'MALFORMED' && accepted(invalid, 'QUARANTINED', 'UNMAPPED_SIGNAL', 'MALFORMED_FIXTURE', null, null) && invalid.ok && (await normRow(invalid.value.evidence.envelopeId))[0]?.source_signal_code === null,
    `the manifest-pinned 7-byte envelope with invalid UTF-8 (${hexOf(INVALID)}) is admitted and recorded as ${describe(invalid)}, with no attempt and no source code`,
  )
  const before24 = await inboundCounts()
  const encodings: unknown[] = ['gzip', 'deflate', 'br', 'base64', 'IDENTITY', 'identity ', '', null, undefined]
  const encodingAnswers = []
  for (const e of encodings) encodingAnswers.push(await ingestRaw('content encoding', ingressOf(E1_BYTES, msg('ENC'), { contentEncoding: e })))
  check(
    'T024',
    'Unsupported encoding or compression refused',
    CONTENT_ENCODING === 'identity' && encodingAnswers.every((r) => refusedWith97(r, 'CLAIMS_INBOUND_SOURCE_REFUSED')) && same(await inboundCounts(), before24) && /content_encoding" = 'identity'/.test(migrationSql) &&
      (await directPair({ envelope: { content_encoding: 'gzip' } })).includes('encoding_check'),
    `only contentEncoding identity passes (register change to T024); gzip, deflate, br, base64, upper case, padded, empty, null and missing are each refused (${[...new Set(encodingAnswers.map((r) => (r.ok ? 'ACCEPTED' : r.code)))].join('/')}); a direct gzip row is refused by the encoding CHECK; nothing was written`,
  )
  const extraKey = await ingest('extra key', 'T025-EXTRA-KEY', idOf(AOBS))
  const nested25 = await ingest('nested marker', 'T025-NESTED', idOf(AOBS))
  const badAttemptId = await ingest('malformed attempt id', 'T025-BAD-ATTEMPT-ID', null)
  const shapes25 = [extraKey, nested25, badAttemptId]
  check(
    'T025',
    'Unexpected key or nested object not a signal',
    shapes25.every((r) => accepted(r, 'QUARANTINED', 'UNMAPPED_SIGNAL', 'MALFORMED_FIXTURE', null, null)) && ['T025-EXTRA-KEY', 'T025-NESTED', 'T025-BAD-ATTEMPT-ID'].every((id) => parseFixture(bytesOf(id, idOf(AOBS))).kind === 'MALFORMED'),
    `an envelope with a fifth key, one with a nested marker object and one whose attempt id is not a UUID — each naming SYN_ACK_RECEIPT — are recorded as ${shapes25.map(describe).join('; ')}: never RECEIPT_OBSERVED and never bound to AOBS`,
  )
  const NOT_JSON = bytesOf('S06-NOT-JSON')
  const notJson = await ingest('not JSON', 'S06-NOT-JSON', null)
  const kept26 = await Promise.all(
    [
      [invalid, INVALID],
      [notJson, NOT_JSON],
      [badAttemptId, bytesOf('T025-BAD-ATTEMPT-ID')],
    ].map(async ([r, bytes]) => {
      const e = evidence(r as Ingested)
      const row = e ? await envelopeRow(e.envelopeId) : null
      return row?.bytes_hex === hexOf(bytes as Uint8Array) && row?.envelope_sha256 === sha256Of(bytes as Uint8Array) && row?.sql_sha256 === row?.envelope_sha256 && e?.envelopeSha256 === row?.envelope_sha256
    }),
  )
  check(
    'T026',
    'Malformed fixture kept as exact bytes and digest',
    accepted(notJson, 'QUARANTINED', 'UNMAPPED_SIGNAL', 'MALFORMED_FIXTURE', null, null) && kept26.every(Boolean) && sha256Of(INVALID) === REGISTER_TEMPLATE_SHAS['S06-INVALID-UTF8'],
    `the invalid-UTF-8, not-JSON and malformed-attempt-id envelopes are stored byte for byte with their SHA-256 (${kept26.filter(Boolean).length}/3), the digest answered, stored and recomputed by SQL alike (register change to T046)`,
  )
  const envelopeDigestSql = await directPair({ envelope: { envelope_sha256: 'a'.repeat(64) } })
  const normalizationDigestSql = await directPair({ normalization: { raw_envelope_sha256: 'b'.repeat(64) } })
  const digestTriggers = await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger WHERE tgname IN ($1, $2)`, `${ENVELOPES}_insert_guard_trg`, `${NORMS}_insert_guard_trg`)
  const inconsistent27 = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM ${ENVELOPES} e JOIN ${NORMS} n ON n.envelope_id = e.id WHERE e.envelope_sha256 <> encode(sha256(e.envelope_bytes), 'hex') OR n.raw_envelope_sha256 <> e.envelope_sha256`,
  )
  check(
    'T027',
    'Digest verified by service and by SQL',
    /envelopeSha256: sha256Hex\(own\)/.test(validationCode) && /claims_exchange_inbound_digest/.test(envelopeDigestSql) && /claims_exchange_inbound_digest/.test(normalizationDigestSql) &&
      digestTriggers.length === 2 && digestTriggers.every((t) => /BEFORE INSERT/.test(t.d)) && inconsistent27[0].n === 0,
    `the service computes the digest from its own copy of the bytes; before any row is stored, the envelope guard recomputes sha256 of the bytes and refuses another value (${guardOf(envelopeDigestSql)}), and the normalization guard refuses a digest other than its envelope's (${guardOf(normalizationDigestSql)}); no stored pair disagrees with its bytes (${inconsistent27[0].n})`,
  )
  const positive28 = [await ingest('marker CASE-500', 'T028-CASE-500', idOf(AOBS)), await ingest('marker CASE-999', 'T028-CASE-999', idOf(AOBS))]
  const before28 = await inboundCounts()
  const negativeIds = ['T028-CASE-000', 'T028-CASE-1000', 'T028-LOWER-CASE', 'T028-TRAILING-SPACE', 'T028-SHORT', 'T028-EMIRATES-ID-LIKE', 'T028-POLICY-REF', 'T028-MEMBER-REF', 'T028-AUTHORIZATION-REF']
  const negative28 = []
  for (const id of negativeIds) negative28.push(await ingest(`marker ${id}`, id, idOf(AOBS)))
  check(
    'T028',
    'Patient, member or authorization reference refused',
    fixtureMarkers.length === 999 && fixtureMarkers[0] === 'CASE-001' && fixtureMarkers[998] === 'CASE-999' && E1.correlation === 'BOUND' && positive28.every((r) => accepted(r, 'BOUND', 'RECEIPT_OBSERVED', null, null, idOf(AOBS))) &&
      negative28.every((r) => refusedWith97(r, 'CLAIMS_INBOUND_SOURCE_REFUSED')) && same(await inboundCounts(), before28) && /fixtureMarkers\.includes\(marker\)/.test(validationCode),
    `the closed list holds exactly CASE-001…CASE-999 (register change to T028): CASE-001, CASE-500 and CASE-999 are recorded; CASE-000, CASE-1000, lower case, a trailing space, a short marker, an Emirates-ID-like value and policy, member and authorization references are each refused by exact membership before any write (${negative28.filter((r) => !r.ok).length}/${negative28.length})`,
  )
  const refusalMessages = ingested.filter((i) => !i.result.ok).map((i) => (i.result as { message: string }).message)
  const echoed = ingested.filter((i) => !i.result.ok && fixtureTexts.some((t) => (i.result as { message: string }).message.includes(t)))
  const logEcho = fixtureTexts.filter((t) => serverLogText().includes(t))
  check(
    'T029',
    'Untrusted content never in logs or errors',
    serverLogPath !== null && refusalMessages.length > 40 && refusalMessages.every((m) => Object.values(MESSAGES).includes(m as never)) && echoed.length === 0 && logEcho.length === 0 &&
      !/console\.|logger\.|process\.stdout|process\.stderr/.test(moduleProduction.code),
    serverLogPath === null
      ? `the server log of this run was not found (SBN_IT_SERVER_LOG, the CI runner server.log, or a backend/server.log written during this run${staleLocalLog ? '; an older backend/server.log was ignored' : ''}), so its absence of fixture text is unproven`
      : `${refusalMessages.length} refusals so far each carry one of the ${Object.keys(MESSAGES).length} fixed messages, none echoing a byte, key, code or marker; the module writes nothing to any log; the server log of this run holds no fixture text${logEcho.length ? ` — FOUND ${logEcho.join(', ')}` : ''}`,
  )
  const before30 = await inboundCounts()
  const writeVerbs = [
    await api('POST', signalsPath(idOf(AOBS)), { envelope: 'x' }),
    await api('PUT', signalsPath(idOf(AOBS)), { envelope: 'x' }),
    await api('PATCH', signalsPath(idOf(AOBS)), { envelope: 'x' }),
    await api('DELETE', signalsPath(idOf(AOBS))),
    await post(`/api/claim-transport-attempts/${idOf(AOBS)}/inbound-envelopes`, { envelope: 'x' }),
    await post('/api/claims-inbound', { envelope: 'x' }),
    await post('/api/inbound-evidence', { envelope: 'x' }),
    await post('/api/webhooks/inbound', { envelope: 'x' }),
    await post('/api/claims-exchange/acknowledgements', { envelope: 'x' }),
  ]
  check(
    'T030',
    'Ingestion has no public POST or webhook route',
    writeVerbs.every((r) => r.status === 404) && same(routesDeclared, ['GET /:attemptId/inbound-signals']) && same(await inboundCounts(), before30) && !/\.(post|put|patch|delete)\(/.test(routeCode),
    `POST, PUT, PATCH and DELETE on the inbound-signals path and POSTs to five plausible receiver paths each answer ${[...new Set(writeVerbs.map((r) => r.status))].join('/')}; the router declares only ${routesDeclared.join(', ')}; nothing was written`,
  )

  // ---------------------------------------------------------------- 04: exact correlation (T031–T040)
  section('04 Exact correlation: BOUND only to the exact attempt in the caller\'s organization and facility with a committed BEGIN; unknown and foreign attempts indistinguishable, another facility SCOPE_MISMATCH, no BEGIN ATTEMPT_NOT_BEGUN; begun attempts bound without any state change; an inconsistent A9.6 history refused with nothing written; no correlation by patient, payer, amount, date or latest attempt')
  const e1Norms = await normRow(E1.envelopeId)
  const e1Read = await signalsHttp(idOf(AOBS))
  check(
    'T031',
    'Exact attempt in tenant and facility is BOUND',
    accepted(MAIN, 'BOUND', 'RECEIPT_OBSERVED', null, null, idOf(AOBS)) && e1Norms.length === 1 && e1Norms[0].matched_attempt_id === idOf(AOBS) && e1Norms[0].organization_id === org && e1Norms[0].facility_id === FS.id &&
      e1Row?.organization_id === org && e1Row?.facility_id === FS.id && e1Read.status === 200 && (e1Read.body?.items ?? []).some((i: any) => i.envelopeId === E1.envelopeId && i.attemptId === idOf(AOBS) && i.correlation === 'BOUND'),
    `S01 naming AOBS's attempt, staged in AOBS's organization and facility, is ${describe(MAIN)} to that attempt; the envelope and its one normalization carry organization and facility FS, and the attempt's read lists it (${e1Read.status})`,
  )
  const UNKNOWN_ATTEMPT = randomUUID()
  const unknown32 = await ingest('unknown attempt', 'S07-RECEIPT', UNKNOWN_ATTEMPT)
  const unknown32Norm = unknown32.ok ? (await normRow(unknown32.value.evidence.envelopeId))[0] : null
  const unknown32Read = await signalsHttp(UNKNOWN_ATTEMPT)
  check(
    'T032',
    'Unknown attempt id is ATTEMPT_NOT_FOUND',
    accepted(unknown32, 'QUARANTINED', 'UNMAPPED_SIGNAL', 'ATTEMPT_NOT_FOUND', null, null) && unknown32Norm?.matched_attempt_id === null && unknown32Norm?.source_signal_code === 'SYN_ACK_RECEIPT' && unknown32Read.status === 404,
    `a pinned envelope naming an attempt id no attempt has is recorded as ${describe(unknown32)}, with no attempt and its code kept exactly as sent (${unknown32Norm?.source_signal_code}); no read exists for that id (${unknown32Read.status})`,
  )
  const SCOPE_O = scopeOf(FO, O, otherOrg)
  const foreign33 = await ingest('foreign attempt', 'S07-RECEIPT', idOf(AOBS), SCOPE_O)
  const foreignPrepared33 = await ingest('foreign prepared attempt', 'S07-RECEIPT', idOf(APREP), SCOPE_O)
  const unknown33 = await ingest('unknown attempt, other tenant', 'S07-RECEIPT', randomUUID(), SCOPE_O)
  const shapeOf = (r: Ingested) => (r.ok ? JSON.stringify({ ...r.value.evidence, envelopeId: undefined, envelopeSha256: undefined, fixtureMessageId: undefined, recordedAt: undefined }) : r.code)
  const normShape = async (r: Ingested) => {
    const n = r.ok ? (await normRow(r.value.evidence.envelopeId))[0] : null
    return n ? JSON.stringify({ c: n.correlation, a: n.matched_attempt_id, q: n.quarantine_reason, s: n.normalized_signal, r: n.signal_reason, code: n.source_signal_code, o: n.organization_id, f: n.facility_id }) : 'none'
  }
  const shapes33 = [shapeOf(foreign33), shapeOf(foreignPrepared33), shapeOf(unknown33)]
  const normShapes33 = [await normShape(foreign33), await normShape(foreignPrepared33), await normShape(unknown33)]
  check(
    'T033',
    'Foreign attempt indistinguishable from unknown',
    [foreign33, foreignPrepared33, unknown33].every((r) => accepted(r, 'QUARANTINED', 'UNMAPPED_SIGNAL', 'ATTEMPT_NOT_FOUND', null, null)) && new Set(shapes33).size === 1 && new Set(normShapes33).size === 1 &&
      /if \(attempt\.organizationId !== scope\.organizationId\) return \{ kind: 'QUARANTINED', reason: 'ATTEMPT_NOT_FOUND' \}[\s\S]*attemptHistoryHolds\(attempt\)[\s\S]*attempt\.facilityId !== scope\.facilityId/.test(correlationCode),
    `staged in the other organization, envelopes naming AOBS's observed attempt, APREP's prepared attempt and an id no attempt has are each ${describe(foreign33)} with identical answers and identical normalizations apart from ids, digest and time (register change to T033): the organization is judged first, so the foreign attempt's facility, state and history decide nothing`,
  )
  const mismatch34 = await ingest('other facility', 'S08-RECEIPT', idOf(AF2))
  const mismatchBack34 = await ingest('other facility, reversed', 'S08-RECEIPT', idOf(AOBS), scopeOf(F2))
  check(
    'T034',
    'Wrong facility is SCOPE_MISMATCH',
    [mismatch34, mismatchBack34].every((r) => accepted(r, 'QUARANTINED', 'UNMAPPED_SIGNAL', 'SCOPE_MISMATCH', null, null)) && (await viewUnchanged('AF2')) && (await viewUnchanged('AOBS')),
    `staged at FS naming AF2's attempt at F2, and staged at F2 naming AOBS's attempt at FS (same organization), each is ${describe(mismatch34)}; neither attempt changed`,
  )
  const aprepRowsBefore = await attemptRowsOf(idOf(APREP))
  const notBegun35 = await ingest('prepared attempt', 'S09-RECEIPT', idOf(APREP))
  const boundNotBegunSql = await directPair({ normalization: { matched_attempt_id: idOf(APREP) } })
  check(
    'T035',
    'Attempt without committed BEGIN is NOT_BEGUN',
    accepted(notBegun35, 'QUARANTINED', 'UNMAPPED_SIGNAL', 'ATTEMPT_NOT_BEGUN', null, null) && (await viewUnchanged('APREP')) && same(await attemptRowsOf(idOf(APREP)), aprepRowsBefore) && /claims_exchange_inbound_begin/.test(boundNotBegunSql),
    `an envelope naming APREP's PREPARED attempt (no BEGIN_INVOCATION) is ${describe(notBegun35)}; the attempt and its one event are unchanged; a direct BOUND normalization naming it is refused by the database (${guardOf(boundNotBegunSql)})`,
  )
  const aunkRowsBefore = await attemptRowsOf(idOf(AUNK))
  const unknownState36 = await ingest('invocation unknown', 'S04-PENDING', idOf(AUNK))
  const aunkAfter = await viewNow(AUNK)
  check(
    'T036',
    'INVOCATION_UNKNOWN bound without state change',
    accepted(unknownState36, 'BOUND', 'PROCESSING_PENDING_OBSERVED', null, null, idOf(AUNK)) && aunkAfter?.state === 'INVOCATION_UNKNOWN' && (await viewUnchanged('AUNK')) && same(await attemptRowsOf(idOf(AUNK)), aunkRowsBefore),
    `S04 naming AUNK's attempt (stopped after BEGIN) is ${describe(unknownState36)}; the attempt is still ${aunkAfter?.state} with its ${aunkAfter?.events?.length} events and its rows byte-identical`,
  )
  const atoRowsBefore = await attemptRowsOf(idOf(ATO))
  const awcRowsBefore = await attemptRowsOf(idOf(AWC))
  const referred37 = await ingest('referred, synthetic timeout', 'S03-REJECT-BUSINESS', idOf(ATO))
  const referredWrong37 = await ingest('referred, wrong correlation', 'S02-REJECT-FORMAT', idOf(AWC))
  check(
    'T037',
    'REFERRED_UNRESOLVED bound without state change',
    accepted(referred37, 'BOUND', 'BUSINESS_REJECTION_OBSERVED', null, null, idOf(ATO)) && accepted(referredWrong37, 'BOUND', 'FORMAT_REJECTION_OBSERVED', null, null, idOf(AWC)) &&
      (await viewNow(ATO))?.state === 'REFERRED_UNRESOLVED' && (await viewNow(AWC))?.state === 'REFERRED_UNRESOLVED' && (await viewUnchanged('ATO')) && (await viewUnchanged('AWC')) &&
      same(await attemptRowsOf(idOf(ATO)), atoRowsBefore) && same(await attemptRowsOf(idOf(AWC)), awcRowsBefore),
    `S03 naming ATO's attempt (referred on a synthetic timeout) is ${describe(referred37)} and S02 naming AWC's (referred on a wrong correlation) is ${describe(referredWrong37)}; both stay REFERRED_UNRESOLVED with their rows byte-identical — the evidence resolves nothing`,
  )
  const aobsAfter = await viewNow(AOBS)
  check(
    'T038',
    'SYNTHETIC_OBSERVED is not a real receipt',
    aobsAfter?.state === 'SYNTHETIC_OBSERVED' && aobsAfter?.externalReceiptStatus === EXTERNAL_RECEIPT_STATUS && EXTERNAL_RECEIPT_STATUS === 'NOT_ESTABLISHED' && aobsAfter?.transportAuthorized === false &&
      aobsAfter?.externalTransactionId === null && E1.externalReceiptAuthority === NOT_ESTABLISHED && E1.sourceAuthority === 'CONTROLLED_SYNTHETIC' && E1.transportAuthorized === false && (await viewUnchanged('AOBS')) &&
      !PACKAGE.dtoKeys.some((k) => /received|receipt(Status|At)|accepted|delivered/i.test(k)),
    `AOBS's attempt stays SYNTHETIC_OBSERVED with externalReceiptStatus ${aobsAfter?.externalReceiptStatus}, no external transaction id and transportAuthorized false after ${(e1Read.body?.items ?? []).length} synthetic envelope(s) were bound to it; each answers sourceAuthority CONTROLLED_SYNTHETIC and externalReceiptAuthority ${E1.externalReceiptAuthority}; no field claims a receipt, delivery or acceptance`,
  )
  // R1 (register change to T039; head developer, 18 December 2026: a composed proof, every plant rolled back). The writer's
  // connection and the API server's connection cannot see a rolled-back plant, so each step of both paths is judged here
  // on the planted transaction: A9.6's own reader, the correlation ingestion runs on its answer, and the read the GET
  // route serves; the code then proves ingestion refuses before its first insert and the route maps the refusal to 409.
  const aobsEvents = await prisma.$queryRawUnsafe<{ id: string; sequence: number; event_code: string }[]>(`SELECT id::text AS id, sequence, event_code FROM ${TEVENTS} WHERE attempt_id = $1::uuid ORDER BY sequence`, idOf(AOBS))
  const lastAobs = aobsEvents[aobsEvents.length - 1]
  const plants39: Record<string, Array<[string, ...unknown[]]>> = {
    'an observation after the observation': [[
      `INSERT INTO ${TEVENTS} (id, attempt_id, organization_id, facility_id, sequence, event_code, reason_code, prior_event_id, synthetic_fixture_id, observed_sha256, actor_user_id, actor_membership_id, contract_version)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::int, 'RECORD_SYNTHETIC_OBSERVATION', NULL, $6::uuid, $7, $8, $9::uuid, $10::uuid, $11)`,
      randomUUID(), idOf(AOBS), org, FS.id, lastAobs.sequence + 1, lastAobs.id, OBSERVED, 'a'.repeat(64), TA.id, TA.membershipId, TRANSPORT_CONTRACT,
    ]],
    'its BEGIN_INVOCATION removed': [[`DELETE FROM ${TEVENTS} WHERE attempt_id = $1::uuid AND event_code = 'BEGIN_INVOCATION'`, idOf(AOBS)]],
    'an event out of sequence': [[
      `INSERT INTO ${TEVENTS} (id, attempt_id, organization_id, facility_id, sequence, event_code, reason_code, prior_event_id, synthetic_fixture_id, observed_sha256, actor_user_id, actor_membership_id, contract_version)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::int, 'REFER_TO_A9_8', 'OUTCOME_NOT_RECORDED', $6::uuid, NULL, NULL, $7::uuid, $8::uuid, $9)`,
      randomUUID(), idOf(AOBS), org, FS.id, lastAobs.sequence + 2, lastAobs.id, TA.id, TA.membershipId, TRANSPORT_CONTRACT,
    ]],
  }
  const before39 = await inboundCounts()
  const judged39: Record<string, string> = {}
  for (const [label, plant] of Object.entries(plants39)) {
    const r = await rolledBack(async (tx) => {
      await planting(tx, plant)
      const read = await getTransportAttemptOf(idOf(AOBS), tx)
      const listed = await listInboundSignalsForAttemptOf(idOf(AOBS), tx)
      return { read: read.ok ? 'READ' : read.code, judged: judgeAttemptRead(read), decided: correlate(SCOPE, read).kind, listed: listed.ok ? 'LISTED' : listed.code }
    })
    judged39[label] = neverCommitted(r) && r.value ? `${r.value.read}/${r.value.judged}/${r.value.decided}/${r.value.listed}` : `THREW ${r.message.slice(0, 80)}`
  }
  // The same rule on views no reader would build, so each branch of attemptHistoryHolds is exercised.
  const aobsView = aobsAfter as any
  const fabricated39 = {
    'no BEGIN in a begun state': { ...aobsView, events: aobsView.events.filter((e: any) => e.eventCode !== 'BEGIN_INVOCATION') },
    'a BEGIN in PREPARED': { ...aobsView, state: 'PREPARED' },
    'an unknown state': { ...aobsView, state: 'PAID' },
    'another contract': { ...aobsView, contractVersion: 'A9-TRANSPORT-ATTEMPT-2' },
  }
  const fabricatedDecisions = Object.values(fabricated39).map((view) => correlate(SCOPE, { ok: true, value: view }).kind)
  const integrityRefusalRead = { ok: false as const, code: 'CLAIMS_TRANSPORT_INTEGRITY' as const, message: 'synthetic' }
  const foreignRead39 = await signalsHttp(idOf(AOBS), O.who)
  const missingRead39 = await signalsHttp(MISSING, O.who)
  check(
    'T039',
    'Corrupt A9.6 history refused, nothing guessed',
    Object.values(judged39).every((j) => /^CLAIMS_TRANSPORT_[A-Z_]+\/INTEGRITY\/INTEGRITY\/CLAIMS_INBOUND_INTEGRITY$/.test(j)) && fabricatedDecisions.every((d) => d === 'INTEGRITY') &&
      correlate(SCOPE, integrityRefusalRead as never).kind === 'INTEGRITY' && judgeAttemptRead(integrityRefusalRead as never) === 'INTEGRITY' &&
      /if \(decision\.kind === 'INTEGRITY'\) return refuse\('CLAIMS_INBOUND_INTEGRITY'\)/.test(serviceCode) && /const classification = await classifyOn\(admitted, scope, tx\)[\s\S]*insertEnvelope\(/.test(serviceCode) &&
      /if \(error instanceof InboundRefusal\) return failure\(error\.code\)/.test(serviceCode) && /if \(judged === 'INTEGRITY'\) return failure\('CLAIMS_INBOUND_INTEGRITY'\)/.test(serviceCode) &&
      /CLAIMS_INBOUND_INTEGRITY: 409/.test(routeCode) && /getInboundSignalsForAttempt\(req\.params\.attemptId, query\)/.test(routeCode) && /listInboundSignalsForAttemptOf\(attemptId, tx, page\)/.test(serviceCode) &&
      same(await inboundCounts(), before39) && (await viewUnchanged('AOBS')) && foreignRead39.status === 404 && strip(foreignRead39.body) === strip(missingRead39.body),
    `AOBS's history planted (rolled back) with ${Object.entries(judged39).map(([k, v]) => `${k}: ${v}`).join('; ')} (reader/judgement/correlation/read); views with no BEGIN in a begun state, a BEGIN in PREPARED, an unknown state or another contract each correlate as ${[...new Set(fabricatedDecisions)].join('/')}; ingestion refuses an INTEGRITY decision before its first insert and answers CLAIMS_INBOUND_INTEGRITY without retry, the read answers the same code and the route maps it to 409 (register change to T039); nothing was written; for anyone outside the organization the attempt's read is the identical 404 (${foreignRead39.status})`,
  )
  const a10Bound = await ingest('the exact attempt, not the latest', 'S10-RECEIPT', idOf(A10))
  const guessWords = /patient|payer|amount|serviceDate|encounter|latest|findFirst|orderBy|DESC/i
  check(
    'T040',
    'No correlation by patient, payer, date or latest',
    accepted(a10Bound, 'BOUND', 'RECEIPT_OBSERVED', null, null, idOf(A10)) && accepted(notBegun35, 'QUARANTINED', 'UNMAPPED_SIGNAL', 'ATTEMPT_NOT_BEGUN', null, null) &&
      !guessWords.test(correlationCode) && !guessWords.test(normalizerCode) && !guessWords.test(serviceCode) && sameSet(importsOf(correlationCode), ['../claims-exchange-transport/transport.types.ts', './inbound.types.ts']) &&
      /export function correlate\(scope: IngestScope, read: TransportResult<AttemptView>\)/.test(correlationCode),
    `AOBS, A10, A11 and APREP share the patient, payer, contract, service date and facility: an envelope naming A10 binds to A10 (${describe(a10Bound)}) although A11 was attempted later, and one naming APREP is quarantined (ATTEMPT_NOT_BEGUN) although begun attempts of the same patient exist; the correlation reads only the trusted scope and A9.6's answer for the named id, and the correlation, normalizer and service code name no patient, payer, amount, date, encounter or latest/ordering lookup`,
  )

  // ---------------------------------------------------------------- 05: normalization rules (T041–T050)
  section('05 Normalization rules: the four local codes each to exactly one observed signal, an unknown code UNMAPPED_SIGNAL with UNMAPPED_CODE, a malformed fixture quarantined, no payer decision, adjudication, payment or external receipt in any answer, the normalizer deterministic')
  const mapsOnly = (code: string, signal: string) => SIGNAL_MAP[code] === signal && Object.values(SIGNAL_MAP).filter((s) => s === signal).length === 1 && normalizeSignal(code).signal === signal && normalizeSignal(code).signalReason === null
  const wrongPairSql = async (code: string, signal: string) => directPair({ normalization: { source_signal_code: code, normalized_signal: signal } })
  const otherSignalOf = (signal: string) => PACKAGE.signals.find((s) => s !== signal && s !== 'UNMAPPED_SIGNAL') as string
  const mapping = async (id: string, title: string, code: string, signal: string, r: Ingested, attemptId: string, where: string) => {
    const sql = await wrongPairSql(code, otherSignalOf(signal))
    const unmapped = await wrongPairSql(code, 'UNMAPPED_SIGNAL')
    check(
      id,
      title,
      mapsOnly(code, signal) && PACKAGE.codes[code] === signal && accepted(r, 'BOUND', signal, null, null, attemptId) && /signal_map_check/.test(sql) && unmapped !== '',
      `${code} maps to ${signal} and nothing else maps there; ${where} is ${describe(r)}; a direct BOUND row pairing ${code} with ${otherSignalOf(signal)} is refused (${guardOf(sql)}), and with UNMAPPED_SIGNAL too (${guardOf(unmapped)})`,
    )
  }
  await mapping('T041', 'SYN_ACK_RECEIPT maps only to RECEIPT_OBSERVED', 'SYN_ACK_RECEIPT', 'RECEIPT_OBSERVED', MAIN, idOf(AOBS), "the main envelope for AOBS")
  await mapping('T042', 'SYN_REJECT_FORMAT maps only to FORMAT_REJECTION', 'SYN_REJECT_FORMAT', 'FORMAT_REJECTION_OBSERVED', referredWrong37, idOf(AWC), "S02 for AWC")
  await mapping('T043', 'SYN_REJECT_BUSINESS maps only to BUSINESS_REJ.', 'SYN_REJECT_BUSINESS', 'BUSINESS_REJECTION_OBSERVED', referred37, idOf(ATO), "S03 for ATO")
  await mapping('T044', 'SYN_STATUS_PENDING maps only to PROCESSING_PEND.', 'SYN_STATUS_PENDING', 'PROCESSING_PENDING_OBSERVED', unknownState36, idOf(AUNK), "S04 for AUNK")
  const unmapped45 = await ingest('unknown signal code', 'S05-UNKNOWN-CODE', idOf(AOBS))
  const unmapped45Norm = unmapped45.ok ? (await normRow(unmapped45.value.evidence.envelopeId))[0] : null
  const protoCodes = ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'SYN_ACK_RECEIPT ', 'syn_ack_receipt']
  check(
    'T045',
    'Unknown signal is UNMAPPED_SIGNAL; no success',
    accepted(unmapped45, 'BOUND', 'UNMAPPED_SIGNAL', null, 'UNMAPPED_CODE', idOf(AOBS)) && unmapped45Norm?.source_signal_code === 'SYN_FUTURE_STATUS' && sameSet(Object.keys(SIGNAL_MAP), Object.keys(PACKAGE.codes)) &&
      protoCodes.every((c) => normalizeSignal(c).signal === 'UNMAPPED_SIGNAL' && normalizeSignal(c).signalReason === 'UNMAPPED_CODE'),
    `S05 (SYN_FUTURE_STATUS) naming AOBS's attempt is ${describe(unmapped45)} (register change to T045), its code kept as sent — never a receipt or rejection; inherited object keys and re-cased or padded known codes are unmapped too; the map holds exactly ${Object.keys(SIGNAL_MAP).join(', ')}`,
  )
  const malformedSourceSql = await directPair({ normalization: { correlation: 'QUARANTINED', matched_attempt_id: null, quarantine_reason: 'MALFORMED_FIXTURE', normalized_signal: 'UNMAPPED_SIGNAL', source_signal_code: 'SYN_ACK_RECEIPT' } })
  const malformedReasonSql = await directPair({ normalization: { correlation: 'QUARANTINED', matched_attempt_id: null, quarantine_reason: 'MALFORMED_FIXTURE', normalized_signal: 'UNMAPPED_SIGNAL', source_signal_code: null, signal_reason: 'UNMAPPED_CODE' } })
  const malformedRows = [invalid, notJson, extraKey, nested25, badAttemptId]
  check(
    'T046',
    'Malformed fixture: UNMAPPED_SIGNAL, quarantined',
    malformedRows.every((r) => accepted(r, 'QUARANTINED', 'UNMAPPED_SIGNAL', 'MALFORMED_FIXTURE', null, null)) && same(classifyMalformed(), { correlation: 'QUARANTINED', matchedAttemptId: null, normalizedSignal: 'UNMAPPED_SIGNAL', signalReason: null, quarantineReason: 'MALFORMED_FIXTURE', sourceSignalCode: null }) &&
      /malformed_check/.test(malformedSourceSql) && malformedReasonSql !== '' && kept26.every(Boolean),
    `the ${malformedRows.length} malformed envelopes of section 03 are each QUARANTINED / MALFORMED_FIXTURE with UNMAPPED_SIGNAL, no attempt, no signal reason and no source code, their exact bytes and digest kept (register change to T046); a direct malformed row carrying a code (${guardOf(malformedSourceSql)}) or a signal reason (${guardOf(malformedReasonSql)}) is refused`,
  )
  const boundKnown = ingested.filter((i) => i.result.ok && i.result.value.evidence.correlation === 'BOUND' && i.result.value.evidence.signal !== 'UNMAPPED_SIGNAL').map((i) => (i.result as any).value.evidence)
  check(
    'T047',
    'BOUND known signal leaves payer literal unchanged',
    boundKnown.length >= 8 && boundKnown.every((e) => e.claimAdjudication === NOT_ESTABLISHED && e.paymentStatus === NOT_ESTABLISHED && e.externalReceiptAuthority === NOT_ESTABLISHED && e.transportAuthorized === false) &&
      /claimAdjudication: NOT_ESTABLISHED,/.test(serviceCode) && /paymentStatus: NOT_ESTABLISHED,/.test(serviceCode) && !PACKAGE.dtoKeys.some((k) => /payerDecision|denial|approved|accepted/i.test(k)),
    `${boundKnown.length} BOUND evidence records with a known signal — receipts, format and business rejections and pending — each answer claimAdjudication, paymentStatus and externalReceiptAuthority ${NOT_ESTABLISHED}; the answer builds those literals as constants, never from the signal, and has no payer decision, denial or approval field`,
  )
  const allEvidence = () => [...ingested.filter((i) => i.result.ok).map((i) => (i.result as any).value.evidence), ...inboundBodies.filter((b) => b.status === 200).flatMap((b) => b.body?.items ?? [])]
  check(
    'T048',
    'externalReceiptAuthority NOT_ESTABLISHED always',
    allEvidence().length > 20 && allEvidence().every((e) => e.externalReceiptAuthority === NOT_ESTABLISHED && dtoExact(e)) && /externalReceiptAuthority: NOT_ESTABLISHED,/.test(serviceCode),
    `every one of the ${allEvidence().length} evidence answers so far (staging and reads, BOUND and QUARANTINED) carries externalReceiptAuthority ${NOT_ESTABLISHED} and exactly the ${PACKAGE.dtoKeys.length} contract keys`,
  )
  const columns49 = [...envelopeColumns, ...normalizationColumns]
  check(
    'T049',
    'claimAdjudication and paymentStatus stay unset',
    allEvidence().every((e) => e.claimAdjudication === NOT_ESTABLISHED && e.paymentStatus === NOT_ESTABLISHED) && !columns49.some((c) => /adjudicat|payment|paid|amount|remit|denial/i.test(c)),
    `all ${allEvidence().length} answers carry claimAdjudication and paymentStatus ${NOT_ESTABLISHED}; no column of the two tables can hold an adjudication, payment, amount, remittance or denial`,
  )
  const decisions50 = [
    { kind: 'BOUND', attemptId: idOf(AOBS) },
    ...PACKAGE.quarantineReasons.filter((q) => q !== 'MALFORMED_FIXTURE').map((reason) => ({ kind: 'QUARANTINED', reason })),
  ] as const
  const replays50 = ['S01-RECEIPT', 'S02-REJECT-FORMAT', 'S03-REJECT-BUSINESS', 'S04-PENDING', 'S05-UNKNOWN-CODE', 'S06-INVALID-UTF8', 'T025-EXTRA-KEY'].flatMap((templateId) =>
    decisions50.map((decision) => {
      const seen = new Set<string>()
      for (let i = 0; i < 1000; i += 1) {
        const parsed = parseFixture(bytesOf(templateId, idOf(AOBS)))
        seen.add(JSON.stringify(parsed.kind === 'INTACT' ? classify(parsed.fixture, decision as never) : classifyMalformed()))
      }
      return seen.size
    }),
  )
  check(
    'T050',
    'Normalizer 1000 times gives identical facts',
    replays50.length === 7 * decisions50.length && replays50.every((n) => n === 1) && !/Date|Math\.random|process\.env|prisma|await |randomUUID/.test(normalizerCode) && !/Date|Math\.random|process\.env|prisma|await |randomUUID/.test(correlationCode),
    `${replays50.length} template and decision pairs, each parsed and classified 1000 times, give ${[...new Set(replays50)].join('/')} distinct answer(s) each; the normalizer and the correlation read no clock, randomness, environment or database`,
  )

  // ---------------------------------------------------------------- 06: immutable SQL safeguards (T051–T060)
  section('06 Immutable SQL safeguards, always rolled back, as the writer role after a positive control: the source-scope keys, the message key, one normalization per envelope, wrong organization and cross-facility attempts, the recomputed digest, every illegal combination, the pair at commit, append-only tables, no mutable status')
  // A row judged by the keys alone: the table's user triggers are disabled inside the rolled-back transaction (the keys'
  // own triggers stay on), so the refusal is the key's, not a guard's.
  const keyOnly = (table: string, row: Row, extra: (tx: DbClient) => Promise<unknown> = async () => undefined) =>
    directSql(async (tx) => {
      await tx.$executeRawUnsafe(`ALTER TABLE ${table} DISABLE TRIGGER USER`)
      await extra(tx)
      await insertSql(tx, table, row)
    })
  const positiveControl = await directPair()
  const quarantinedControl = await directPair({ normalization: { correlation: 'QUARANTINED', matched_attempt_id: null, quarantine_reason: 'ATTEMPT_NOT_FOUND', normalized_signal: 'UNMAPPED_SIGNAL' } })
  const envelopeKeys = {
    organization: await constraintDef(`${ENVELOPES}_organization_id_fkey`),
    facility: await constraintDef(`${ENVELOPES}_facility_id_fkey`),
    user: await constraintDef(`${ENVELOPES}_recorded_by_user_id_fkey`),
    membership: await constraintDef(`${ENVELOPES}_recorded_by_membership_fkey`),
  }
  const envelopeScopeKey = await constraintDef(`${NORMS}_envelope_scope_fkey`)
  const attemptScopeKey = await constraintDef(`${NORMS}_attempt_scope_fkey`)
  const idTypes = await prisma.$queryRawUnsafe<{ t: string; c: string; d: string }[]>(
    `SELECT table_name AS t, column_name AS c, data_type AS d FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ($1, $2) AND column_name IN ('id', 'organization_id', 'facility_id', 'envelope_id', 'matched_attempt_id')`,
    ENVELOPES,
    NORMS,
  )
  const keyRefusals51 = {
    organization: await keyOnly(ENVELOPES, envelopeRowOf({ organization_id: MISSING })),
    facility: await keyOnly(ENVELOPES, envelopeRowOf({ facility_id: MISSING })),
    membership: await keyOnly(ENVELOPES, envelopeRowOf({ recorded_by_membership_id: MISSING })),
  }
  check(
    'T051',
    'Envelope UUID and source-scope keys hold',
    positiveControl === '' && quarantinedControl === '' && idTypes.length === 8 && idTypes.every((r) => r.d === 'uuid') &&
      /FOREIGN KEY \(organization_id\) REFERENCES organizations\(id\) ON UPDATE CASCADE ON DELETE RESTRICT/.test(envelopeKeys.organization) && /REFERENCES facilities\(id\).*ON DELETE RESTRICT/.test(envelopeKeys.facility) &&
      /REFERENCES "user"\(id\).*ON DELETE RESTRICT/.test(envelopeKeys.user) && /REFERENCES organization_memberships\(id\).*ON DELETE RESTRICT/.test(envelopeKeys.membership) &&
      /FOREIGN KEY \(envelope_id, organization_id, facility_id\) REFERENCES claims_exchange_inbound_envelopes\(id, organization_id, facility_id\)/.test(envelopeScopeKey) &&
      /FOREIGN KEY \(matched_attempt_id, organization_id, facility_id\) REFERENCES claims_exchange_transport_attempts\(id, organization_id, facility_id\)/.test(attemptScopeKey) &&
      /envelopes_organization_id_fkey/.test(keyRefusals51.organization) && /envelopes_facility_id_fkey/.test(keyRefusals51.facility) && /recorded_by_membership_fkey/.test(keyRefusals51.membership),
    `positive controls: a direct BOUND pair and a direct QUARANTINED pair, every fact exact, are accepted as the writer (rolled back); the ids are uuid (${idTypes.length} columns); the envelope references its organization, facility, user and membership, the normalization its envelope by (id, organization, facility) and its attempt by A9.6's (id, organization, facility) key, all ON DELETE RESTRICT; with the guards off a missing organization, facility or membership is refused by its key (${Object.values(keyRefusals51).map(guardOf).join(', ')})`,
  )
  const messageKey = await indexDef(`${ENVELOPES}_message_key`)
  const duplicate52 = await directPair({ envelope: { fixture_message_id: MAIN_MESSAGE } })
  const duplicatedKeys = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM (SELECT 1 FROM ${ENVELOPES} GROUP BY organization_id, fixture_source_id, fixture_message_id HAVING count(*) > 1) d`)
  check(
    'T052',
    'UNIQUE (org, source, message id) in catalog',
    /CREATE UNIQUE INDEX claims_exchange_inbound_envelopes_message_key ON public\.claims_exchange_inbound_envelopes USING btree \(organization_id, fixture_source_id, fixture_message_id\)/.test(messageKey) &&
      /envelopes_message_key/.test(duplicate52) && duplicatedKeys[0].n === 0,
    `${messageKey ? 'UNIQUE (organization_id, fixture_source_id, fixture_message_id)' : 'NO UNIQUE INDEX'}; a direct envelope reusing the main message key in the same organization is refused (${guardOf(duplicate52)}); no key is stored twice`,
  )
  const envelopeIdKey = await indexDef(`${NORMS}_envelope_id_key`)
  const [scopeDelete] = await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT confdeltype::text AS d FROM pg_constraint WHERE conname = $1`, `${NORMS}_envelope_scope_fkey`)
  const twoNormalizations = await directSql(async (tx) => {
    const envelope = envelopeRowOf()
    await asWriter(tx)
    await insertSql(tx, ENVELOPES, envelope)
    await insertSql(tx, NORMS, normRowOf(envelope))
    await insertSql(tx, NORMS, normRowOf(envelope))
  })
  const parentDelete = await directSql(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE ${ENVELOPES} DISABLE TRIGGER USER`)
    await tx.$executeRawUnsafe(`DELETE FROM ${ENVELOPES} WHERE id = $1::uuid`, E1.envelopeId)
  })
  check(
    'T053',
    'One normalization per envelope; parent RESTRICT',
    /CREATE UNIQUE INDEX claims_exchange_inbound_normalizations_envelope_id_key ON public\.claims_exchange_inbound_normalizations USING btree \(envelope_id\)/.test(envelopeIdKey) && scopeDelete?.d === 'r' &&
      /normalizations_envelope_id_key/.test(twoNormalizations) && /normalizations_envelope_scope_fkey/.test(parentDelete),
    `UNIQUE (envelope_id); a second normalization for a new envelope in its own transaction is refused (${guardOf(twoNormalizations)}); the envelope key is ON DELETE RESTRICT (confdeltype ${scopeDelete?.d}), so even with the append-only guard off the main envelope cannot be deleted under its normalization (${guardOf(parentDelete)})`,
  )
  const wrongOrg54 = {
    'envelope at FS under the other organization': await directPair({ envelope: { organization_id: otherOrg } }),
    'envelope at the other tenant\'s facility by this operator': await directPair({ envelope: { organization_id: otherOrg, facility_id: FO.id }, normalization: { correlation: 'QUARANTINED', matched_attempt_id: null, quarantine_reason: 'ATTEMPT_NOT_FOUND', normalized_signal: 'UNMAPPED_SIGNAL' } }),
    'normalization under the other organization': await directPair({ normalization: { organization_id: otherOrg } }),
    'membership of another user': await directPair({ envelope: { recorded_by_membership_id: V.membershipId } }),
  }
  check(
    'T054',
    'Direct SQL wrong organization refused',
    Object.values(wrongOrg54).every((m) => m !== '') && /claims_exchange_inbound_scope/.test(wrongOrg54['envelope at FS under the other organization']) &&
      /claims_exchange_inbound_member/.test(wrongOrg54["envelope at the other tenant's facility by this operator"]) && /envelope_scope_fkey|attempt_scope_fkey/.test(wrongOrg54['normalization under the other organization']) &&
      /claims_exchange_inbound_member/.test(wrongOrg54['membership of another user']),
    Object.entries(wrongOrg54).map(([k, m]) => `${k}: ${guardOf(m)}`).join('; '),
  )
  const crossFacility55 = {
    'BOUND at FS naming AF2 (F2)': await directPair({ normalization: { matched_attempt_id: idOf(AF2) } }),
    'normalization at F2 for an FS envelope': await directPair({ normalization: { facility_id: F2.id, matched_attempt_id: idOf(AF2) } }),
    'envelope and normalization at F2 naming AOBS (FS)': await directPair({ envelope: { facility_id: F2.id } }),
  }
  check(
    'T055',
    'Direct SQL cross-facility attempt refused',
    Object.values(crossFacility55).every((m) => /normalizations_(attempt|envelope)_scope_fkey/.test(m)),
    `${Object.entries(crossFacility55).map(([k, m]) => `${k}: ${guardOf(m)}`).join('; ')} — the tenant of the envelope and of the attempt is held by the composite keys`,
  )
  const otherBytes = bytesOf('S02-REJECT-FORMAT', idOf(AOBS))
  const sha56 = {
    'envelope digest of other bytes': await directPair({ envelope: { envelope_sha256: sha256Of(otherBytes) } }),
    'envelope and normalization agreeing on a wrong digest': await directPair({ envelope: { envelope_sha256: 'c'.repeat(64) }, normalization: { raw_envelope_sha256: 'c'.repeat(64) } }),
    'normalization digest other than its envelope\'s': await directPair({ normalization: { raw_envelope_sha256: sha256Of(otherBytes) } }),
    'upper-case digest': await directPair({ envelope: { envelope_sha256: sha256Of(E1_BYTES).toUpperCase() } }),
  }
  check(
    'T056',
    'Direct SQL SHA mismatch refused by recomputation',
    Object.values(sha56).every((m) => /claims_exchange_inbound_digest/.test(m)),
    `${Object.entries(sha56).map(([k, m]) => `${k}: ${guardOf(m)}`).join('; ')} — the database recomputes sha256 of the stored bytes`,
  )
  const Q = { correlation: 'QUARANTINED', matched_attempt_id: null, quarantine_reason: 'ATTEMPT_NOT_FOUND', normalized_signal: 'UNMAPPED_SIGNAL' }
  const illegal57: Record<string, Row> = {
    'BOUND without an attempt': { matched_attempt_id: null },
    'BOUND with a quarantine reason': { quarantine_reason: 'SCOPE_MISMATCH' },
    'BOUND without a source code': { source_signal_code: null },
    'QUARANTINED naming an attempt': { ...Q, matched_attempt_id: idOf(AOBS) },
    'QUARANTINED without a reason': { ...Q, quarantine_reason: null },
    'QUARANTINED with a known signal': { ...Q, normalized_signal: 'RECEIPT_OBSERVED' },
    'QUARANTINED with UNMAPPED_CODE': { ...Q, signal_reason: 'UNMAPPED_CODE' },
    'BOUND unmapped without UNMAPPED_CODE': { source_signal_code: 'SYN_FUTURE_STATUS', normalized_signal: 'UNMAPPED_SIGNAL' },
    'BOUND known signal with UNMAPPED_CODE': { signal_reason: 'UNMAPPED_CODE' },
    'BOUND unknown code as a receipt': { source_signal_code: 'SYN_FUTURE_STATUS' },
    'MALFORMED_FIXTURE with a code': { ...Q, quarantine_reason: 'MALFORMED_FIXTURE' },
    'ATTEMPT_NOT_FOUND without a code': { ...Q, source_signal_code: null },
    'correlation CORRELATED': { correlation: 'CORRELATED' },
    'signal PAID': { normalized_signal: 'PAID' },
    'reason CONTRADICTORY_OWNER_FACTS': { ...Q, quarantine_reason: 'CONTRADICTORY_OWNER_FACTS' },
    'signal reason DENIED': { signal_reason: 'DENIED' },
    'lower-case code': { source_signal_code: 'syn_ack_receipt' },
    'another normalizer contract': { normalizer_contract: 'A9-INBOUND-EVIDENCE-2' },
  }
  const illegalAnswers: Record<string, string> = {}
  for (const [k, over] of Object.entries(illegal57)) illegalAnswers[k] = await directPair({ normalization: over })
  const legalUnmapped = await directPair({ normalization: { source_signal_code: 'SYN_FUTURE_STATUS', normalized_signal: 'UNMAPPED_SIGNAL', signal_reason: 'UNMAPPED_CODE' } })
  check(
    'T057',
    'Direct SQL illegal combinations refused',
    Object.values(illegalAnswers).every((m) => /claims_exchange_inbound_/.test(m)) && legalUnmapped === '' && quarantinedControl === '',
    `${Object.keys(illegalAnswers).length} illegal correlation, signal and reason rows are each refused (register change to T057): ${Object.entries(illegalAnswers).map(([k, m]) => `${k}: ${guardOf(m).replace('claims_exchange_inbound_normalizations_', '')}`).join('; ')}; the legal BOUND unmapped and QUARANTINED rows are accepted (positive controls)`,
  )
  const lonelyEnvelope = await directPair({ normalization: null })
  const lateNormalization = await directSql(async (tx) => {
    await asWriter(tx)
    await insertSql(tx, NORMS, normRowOf({ id: E1.envelopeId, organization_id: org, facility_id: FS.id, envelope_sha256: E1.envelopeSha256 }))
  })
  const normalizedTrigger = await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger WHERE tgname = $1`, `${ENVELOPES}_normalized_trg`)
  const unpaired = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${ENVELOPES} e WHERE (SELECT count(*) FROM ${NORMS} n WHERE n.envelope_id = e.id) <> 1`)
  check(
    'T058',
    'No envelope commits without one normalization',
    /claims_exchange_inbound_normalization\b/.test(lonelyEnvelope) && /claims_exchange_inbound_pair/.test(lateNormalization) && normalizedTrigger.some((t) => /CONSTRAINT TRIGGER .* AFTER INSERT .* DEFERRABLE INITIALLY DEFERRED/.test(t.d)) && unpaired[0].n === 0,
    `a direct envelope with no normalization, checked as at commit, is refused (${guardOf(lonelyEnvelope)}) by a deferred constraint trigger; a normalization added later, by another transaction, to the committed main envelope is refused (${guardOf(lateNormalization)}); every stored envelope has exactly one normalization (${unpaired[0].n} without)`,
  )
  const mutations59 = {
    'no-op UPDATE envelope': await directSql((tx) => tx.$executeRawUnsafe(`UPDATE ${ENVELOPES} SET fixture_message_id = fixture_message_id WHERE id = $1::uuid`, E1.envelopeId)),
    'DELETE envelope': await directSql((tx) => tx.$executeRawUnsafe(`DELETE FROM ${ENVELOPES} WHERE id = $1::uuid`, E1.envelopeId)),
    'TRUNCATE envelopes CASCADE': await directSql((tx) => tx.$executeRawUnsafe(`TRUNCATE ${ENVELOPES} CASCADE`)),
    'no-op UPDATE normalization': await directSql((tx) => tx.$executeRawUnsafe(`UPDATE ${NORMS} SET correlation = correlation WHERE envelope_id = $1::uuid`, E1.envelopeId)),
    'DELETE normalization': await directSql((tx) => tx.$executeRawUnsafe(`DELETE FROM ${NORMS} WHERE envelope_id = $1::uuid`, E1.envelopeId)),
    'TRUNCATE normalizations': await directSql((tx) => tx.$executeRawUnsafe(`TRUNCATE ${NORMS}`)),
    'writer UPDATE': await directSql(async (tx) => {
      await asWriter(tx)
      await tx.$executeRawUnsafe(`UPDATE ${NORMS} SET correlation = correlation WHERE envelope_id = $1::uuid`, E1.envelopeId)
    }),
    'writer DELETE': await directSql(async (tx) => {
      await asWriter(tx)
      await tx.$executeRawUnsafe(`DELETE FROM ${ENVELOPES} WHERE id = $1::uuid`, E1.envelopeId)
    }),
    'writer TRUNCATE': await directSql(async (tx) => {
      await asWriter(tx)
      await tx.$executeRawUnsafe(`TRUNCATE ${NORMS}`)
    }),
  }
  check(
    'T059',
    'UPDATE (even no-op), DELETE, TRUNCATE refused',
    Object.values(mutations59).every((m) => m !== '') && Object.entries(mutations59).every(([k, m]) => (k.startsWith('writer') ? /42501|permission denied|append-only/.test(m) : /append-only/.test(m))) &&
      (await envelopeRow(E1.envelopeId))?.bytes_hex === hexOf(E1_BYTES) && (await normRow(E1.envelopeId)).length === 1,
    `${Object.entries(mutations59).map(([k, m]) => `${k}: ${/append-only/.test(m) ? 'append-only' : /42501|permission denied/.test(m) ? 'no privilege' : m.slice(0, 30) || 'ACCEPTED'}`).join('; ')}; the main envelope and its normalization are intact`,
  )
  const schemaText = committedText('backend/prisma/schema.prisma')
  const modelText = ['ClaimsExchangeInboundEnvelope', 'ClaimsExchangeInboundNormalization'].map((m) => schemaText.match(new RegExp(`model ${m} \\{[\\s\\S]*?\\n\\}`))?.[0] ?? '').join('\n')
  const mutableColumns = columns49.filter((c) => /status|state|latest|current|^is_|paid|accepted|decision|resolved|updated|winner/i.test(c))
  check(
    'T060',
    'No latestStatus, isPaid or payerDecision field',
    columns49.length === PACKAGE.envelopeColumns.length + PACKAGE.normalizationColumns.length && mutableColumns.length === 0 && modelText.includes('model ClaimsExchangeInboundNormalization') && !/@updatedAt|latestStatus|isPaid|isAccepted|payerDecision/.test(modelText) &&
      !PACKAGE.dtoKeys.some((k) => /latest|isPaid|isAccepted|payerDecision|resolved|status$/i.test(k) && k !== 'paymentStatus'),
    `the two tables' ${columns49.length} columns hold no status, state, latest, current, paid, accepted, decision, resolved or updated column${mutableColumns.length ? ` — FOUND ${mutableColumns.join(', ')}` : ''}; the two Prisma models carry no @updatedAt; the answer has no latestStatus, isPaid, isAccepted or payerDecision key (paymentStatus is the fixed ${NOT_ESTABLISHED})`,
  )

  // ---------------------------------------------------------------- 07: idempotency and replay (T061–T070)
  section('07 Idempotency and replay: the first message key creates one pair and one journal row, the exact replay answers the same evidence and writes nothing, another digest is 409, distinct keys are distinct evidence, keys are per organization, twenty simultaneous deliveries and a unique race record once, an unknown commit is reconciled by the exact key, A9.6 never touched')
  const e1Journal = await journalOf(E1.envelopeId)
  check(
    'T061',
    'First key creates one pair and one journal row',
    !MAIN.value.replayed && after61.envelopes === before61.envelopes + 1 && after61.normalizations === before61.normalizations + 1 && after61.journal === before61.journal + 1 && e1Journal.length === 1 &&
      e1Journal[0].entity_type === 'CLAIMS_EXCHANGE_INBOUND_ENVELOPE' && e1Journal[0].organization_id === org && e1Journal[0].actor_user_id === IA.id && e1Journal[0].before_state === null &&
      sameSet(Object.keys(e1Journal[0].after_state ?? {}), PACKAGE.journalKeys) && e1Journal[0].after_state.envelopeSha256 === E1.envelopeSha256 && e1Journal[0].after_state.attemptId === idOf(AOBS),
    `the main key ${MAIN_MESSAGE} created exactly one envelope, one normalization and one ${AUDIT_ACTION} row (${before61.envelopes}→${after61.envelopes}, ${before61.normalizations}→${after61.normalizations}, ${before61.journal}→${after61.journal}), journaled as CLAIMS_EXCHANGE_INBOUND_ENVELOPE by the staging operator with the ${PACKAGE.journalKeys.length} metadata keys`,
  )
  const before62 = await inboundCounts()
  const digestBefore62 = await tableDigest([ENVELOPES, NORMS, 'audit_events'])
  const replay62 = await ingest('exact replay', 'S01-RECEIPT', idOf(AOBS), SCOPE, MAIN_MESSAGE)
  const replayByViewer = await ingest('exact replay by another member', 'S01-RECEIPT', idOf(AOBS), scopeOf(FS, V), MAIN_MESSAGE)
  check(
    'T062',
    'Exact replay returns same id, replayed=true',
    replay62.ok && replay62.value.replayed && same(replay62.value.evidence, E1) && replayByViewer.ok && replayByViewer.value.replayed && same(replayByViewer.value.evidence, E1),
    `the same key and digest staged again (by the operator, and by another member of the organization) answer ${replay62.ok ? `replayed=${replay62.value.replayed}` : replay62.code} with envelope ${E1.envelopeId.slice(0, 8)}… exactly as first recorded, recordedAt included`,
  )
  const after62 = await inboundCounts()
  const digestAfter62 = await tableDigest([ENVELOPES, NORMS, 'audit_events'])
  check(
    'T063',
    'Replay writes no normalization or journal row',
    same(after62, before62) && same(digestAfter62, digestBefore62) && (await journalOf(E1.envelopeId)).length === 1 && (await normRow(E1.envelopeId)).length === 1 &&
      /if \(existing\.envelopeSha256 === admitted\.envelopeSha256 && existing\.facilityId === scope\.facilityId\) return \{ evidence: toEvidenceDto\(existing\), replayed: true \}/.test(serviceCode),
    `after both replays the envelopes, normalizations and the whole audit journal hash exactly as before (${after62.envelopes}/${after62.normalizations}/${after62.journal}); the main envelope still has one normalization and one journal row — a replay is answered from the exact key before any write`,
  )
  const before64 = await inboundCounts()
  const otherDigest64 = await ingest('same key, other bytes', 'S07-RECEIPT', idOf(AOBS), SCOPE, MAIN_MESSAGE)
  const otherFacility64 = await ingest('same key and bytes, other facility', 'S01-RECEIPT', idOf(AOBS), scopeOf(F2), MAIN_MESSAGE)
  check(
    'T064',
    'Same key, different digest: 409, no replacement',
    refusedWith97(otherDigest64, 'CLAIMS_INBOUND_CONFLICT') && refusedWith97(otherFacility64, 'CLAIMS_INBOUND_CONFLICT') && /CLAIMS_INBOUND_CONFLICT: 409/.test(routeCode) && same(await inboundCounts(), before64) &&
      (await envelopeRow(E1.envelopeId))?.bytes_hex === hexOf(E1_BYTES) && (await envelopeRow(E1.envelopeId))?.facility_id === FS.id,
    `the main key with other bytes, and with the same bytes at another facility, each answer CLAIMS_INBOUND_CONFLICT (409) with "${MESSAGES.CLAIMS_INBOUND_CONFLICT}"; nothing was written and the first envelope keeps its bytes and facility`,
  )
  const twin65 = await ingest('same bytes, another key', 'S01-RECEIPT', idOf(AOBS))
  check(
    'T065',
    'Distinct message ids, same bytes: separate',
    accepted(twin65, 'BOUND', 'RECEIPT_OBSERVED', null, null, idOf(AOBS)) && twin65.ok && twin65.value.evidence.envelopeId !== E1.envelopeId && twin65.value.evidence.envelopeSha256 === E1.envelopeSha256 &&
      (await journalOf(twin65.value.evidence.envelopeId)).length === 1,
    `the main envelope's exact bytes under another message id are a second, separate record (${twin65.ok ? twin65.value.evidence.envelopeId.slice(0, 8) : 'NONE'}… ≠ ${E1.envelopeId.slice(0, 8)}…) with the same digest and its own journal row; neither replaces nor replays the other`,
  )
  const getInboundEvidenceOfSafe = async (envelopeId: string, organizationId: string, tx: DbClient) => {
    const r = await getInboundEvidenceOf(envelopeId, organizationId, tx)
    return r.ok ? 'FOUND' : r.code
  }
  const tenant66 = await ingestRaw('same key in the other organization', ingressOf(E1_BYTES, MAIN_MESSAGE), SCOPE_O)
  const crossRead66 = tenant66.ok ? await withReadSnapshot(undefined, async (tx) => [await getInboundEvidenceOfSafe(tenant66.value.evidence.envelopeId, org, tx), await getInboundEvidenceOfSafe(E1.envelopeId, otherOrg, tx), await getInboundEvidenceOfSafe(E1.envelopeId, org, tx)]) : []
  check(
    'T066',
    'Same key in another organization isolated',
    accepted(tenant66, 'QUARANTINED', 'UNMAPPED_SIGNAL', 'ATTEMPT_NOT_FOUND', null, null) && tenant66.ok && tenant66.value.evidence.envelopeId !== E1.envelopeId && same(crossRead66, ['NOT_FOUND', 'NOT_FOUND', 'FOUND']) &&
      (await envelopeRow(E1.envelopeId))?.organization_id === org,
    `the main key and bytes staged in the other organization are neither a replay nor a conflict: a new record of that organization (${describe(tenant66)} — the attempt is foreign to it); each organization's reader finds only its own record (${crossRead66.join('/')})`,
  )
  const KEY67 = msg('BURST')
  const before67 = await inboundCounts()
  const burst67 = await Promise.all(Array.from({ length: 20 }, () => ingestRaw('twenty simultaneous deliveries', ingressOf(bytesOf('S12-RECEIPT', idOf(AOBS)), KEY67))))
  const after67 = await inboundCounts()
  const burstIds = new Set(burst67.map((r) => (r.ok ? r.value.evidence.envelopeId : r.code)))
  check(
    'T067',
    'Twenty concurrent deliveries create one pair',
    burst67.every((r) => r.ok) && burst67.filter((r) => r.ok && !r.value.replayed).length === 1 && burst67.filter((r) => r.ok && r.value.replayed).length === 19 && burstIds.size === 1 &&
      after67.envelopes === before67.envelopes + 1 && after67.normalizations === before67.normalizations + 1 && after67.journal === before67.journal + 1,
    `20 simultaneous identical deliveries of ${KEY67}: ${burst67.filter((r) => r.ok && !r.value.replayed).length} recorded and ${burst67.filter((r) => r.ok && r.value.replayed).length} replayed, all naming one envelope (${[...burstIds].map((v) => v.slice(0, 8)).join(', ')}); exactly one envelope, one normalization and one journal row`,
  )
  const KEY68 = msg('RACE')
  const before68 = await inboundCounts()
  const hold68 = holdAt('claimsInbound.classified')
  const held68 = ingestRaw('unique race, held after its key read', ingressOf(bytesOf('S12-RECEIPT', idOf(A10)), KEY68))
  await hold68.arrived
  const winner68 = await ingestRaw('unique race, the competing delivery', ingressOf(bytesOf('S12-RECEIPT', idOf(A10)), KEY68))
  hold68.release()
  const loser68 = await held68
  clearConcurrencyProbes()
  check(
    'T068',
    'Unique-key race re-reads the committed identity',
    winner68.ok && !winner68.value.replayed && loser68.ok && loser68.value.replayed && loser68.value.evidence.envelopeId === winner68.value.evidence.envelopeId && same(loser68.value.evidence, winner68.value.evidence) &&
      same(await inboundCounts(), { envelopes: before68.envelopes + 1, normalizations: before68.normalizations + 1, journal: before68.journal + 1 }) && /duplicate key value violates unique constraint\|23505/.test(serviceCode),
    `a delivery held after reading an absent key while an identical delivery committed (${describe(winner68)}): released, its insert met the committed key, it was retried on a fresh transaction and answered the committed evidence exactly (${describe(loser68)}, same id); one pair and one journal row`,
  )
  const lost = 'Connection terminated unexpectedly'
  const KEY69 = msg('LOST')
  const before69 = await inboundCounts()
  const fail69a = failOnce('claimsInbound.committed', lost)
  const r69a = await ingestRaw('connection lost after commit', ingressOf(bytesOf('S11-RECEIPT', idOf(AOBS)), KEY69))
  clearConcurrencyProbes()
  const mid69 = await inboundCounts()
  const KEY69b = msg('LOST')
  const fail69b = failOnce('claimsInbound.journaled', lost)
  const r69b = await ingestRaw('connection lost before commit', ingressOf(bytesOf('S11-RECEIPT', idOf(AOBS)), KEY69b))
  clearConcurrencyProbes()
  const mid69b = await inboundCounts()
  const r69c = await ingestRaw('the same delivery once the connection is back', ingressOf(bytesOf('S11-RECEIPT', idOf(AOBS)), KEY69b))
  check(
    'T069',
    'Unknown commit reconciled by exact key/digest',
    fail69a.reached === 1 && r69a.ok && !r69a.value.replayed && mid69.envelopes === before69.envelopes + 1 && mid69.journal === before69.journal + 1 &&
      fail69b.reached === 1 && refusedWith97(r69b, 'CLAIMS_INBOUND_CONFLICT') && same(mid69b, mid69) && r69c.ok && !r69c.value.replayed && (await inboundCounts()).envelopes === mid69.envelopes + 1 &&
      /const row = await withReadSnapshot\(undefined, \(tx\) => findEvidenceByKey\(/.test(serviceCode) && /replayed: row\.id !== attempted\.envelopeId/.test(serviceCode),
    `a connection lost after ${KEY69} committed: the exact key and digest were re-read and the evidence this call wrote was answered (${describe(r69a)}), one pair; lost before ${KEY69b} committed: the re-read found nothing, so the answer was ${r69b.ok ? 'RECORDED' : r69b.code} with nothing written and no blind second insert; staged again it was recorded once (${describe(r69c)})`,
  )
  const transportNow70 = await transportDigest()
  check(
    'T070',
    'No A9.6 invocation or transport event change',
    same(transportNow70, transportAtSetup) && !/invokeSyntheticAttempt|prepareSyntheticAttempt|transportPortFor|syntheticPort|INSERT INTO "?claims_exchange_transport/.test(moduleProduction.code) &&
      (await viewUnchanged('AOBS')) && (await viewUnchanged('A10')),
    `after every ingestion, replay, conflict, burst, race and reconciliation above, the A9.6 attempts (${transportNow70.na}) and events (${transportNow70.ne}) hash exactly as after the fixtures and A9.6's journal holds ${transportNow70.j} rows as then; A9.7 has no path to an A9.6 preparation, invocation, port or event insert`,
  )

  // ---------------------------------------------------------------- 08: transaction and failure (T071–T080)
  section('08 Transaction and failure: envelope, normalization and journal in one SERIALIZABLE transaction, a failure after any of them leaving nothing, the exact digest and owner link committed, P2034 and the adapter\'s TransactionWriteConflict retried within bounds, any other error never retried, no orphan after a crash, no owner row changed')
  const PROBES = ['claimsInbound.classified', 'claimsInbound.envelope_inserted', 'claimsInbound.normalized', 'claimsInbound.journaled', 'claimsInbound.committed']
  const order71 = recordProbes(PROBES)
  const r71 = await ingest('probe order', 'S09-RECEIPT', idOf(AOBS))
  clearConcurrencyProbes()
  const xmins71 = r71.ok
    ? (
        await prisma.$queryRawUnsafe<{ e: string; n: string; j: string }[]>(
          `SELECT (SELECT xmin::text FROM ${ENVELOPES} WHERE id = $1::uuid) AS e, (SELECT xmin::text FROM ${NORMS} WHERE envelope_id = $1::uuid) AS n, (SELECT xmin::text FROM audit_events WHERE action_code = $2 AND entity_id = $1::uuid) AS j`,
          r71.value.evidence.envelopeId,
          AUDIT_ACTION,
        )
      )[0]
    : null
  check(
    'T071',
    'One SERIALIZABLE transaction writes all three',
    r71.ok && same(order71, PROBES) && same(ownProbes(serviceCode), PROBES) && xmins71 !== null && xmins71.e === xmins71.n && xmins71.n === xmins71.j &&
      /inboundWriter\(\)\.\$transaction\(\(tx\) => decideIngest\(admitted\.value, trusted, attempted, tx\), \{\s*isolationLevel: Prisma\.TransactionIsolationLevel\.Serializable/.test(serviceCode),
    `one delivery reached ${order71.join(' → ')}; the envelope, its normalization and its journal row carry one transaction id (${xmins71?.e}); the writer's transaction is SERIALIZABLE and every write is on it`,
  )
  const failAfter = async (probe: string, label: string) => {
    const key = msg('FAIL')
    const before = await inboundCounts()
    const fail = failOnce(probe, `synthetic failure after ${label}`)
    const thrown = await attempt(() => ingestRaw(`failure after ${label}`, ingressOf(bytesOf('S10-REJECT-FORMAT', idOf(A10)), key)))
    clearConcurrencyProbes()
    const present = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${ENVELOPES} WHERE fixture_message_id = $1`, key)
    return { ok: fail.reached === 1 && /synthetic failure after/.test(thrown) && same(await inboundCounts(), before) && present[0].n === 0, thrown }
  }
  const f72 = await failAfter('claimsInbound.envelope_inserted', 'the envelope')
  check('T072', 'Failure after envelope rolls all three back', f72.ok, `a failure injected right after the envelope insert surfaced (${f72.thrown.slice(0, 60)}); no envelope, normalization or journal row exists and the key is still absent`)
  const f73 = await failAfter('claimsInbound.normalized', 'the normalization')
  check('T073', 'Failure after normalization rolls all back', f73.ok, `a failure injected after the normalization insert surfaced (${f73.thrown.slice(0, 60)}); neither row nor any journal row exists`)
  const f74 = await failAfter('claimsInbound.journaled', 'the journal')
  check('T074', 'Failure after journal, before COMMIT rolls back', f74.ok, `a failure injected after the journal row, before COMMIT, surfaced (${f74.thrown.slice(0, 60)}); the pair and the journal row are all absent`)
  const runPairs = await prisma.$queryRawUnsafe<any[]>(
    `SELECT e.id::text AS id, e.organization_id::text AS o, e.facility_id::text AS f, e.envelope_sha256::text AS s, encode(sha256(e.envelope_bytes), 'hex') AS q, n.envelope_id::text AS ne, n.organization_id::text AS no,
            n.facility_id::text AS nf, n.raw_envelope_sha256::text AS ns, n.correlation, n.matched_attempt_id::text AS a, a.organization_id::text AS ao, a.facility_id::text AS af,
            (SELECT count(*)::int FROM audit_events j WHERE j.action_code = $1 AND j.entity_id = e.id AND j.after_state->>'envelopeSha256' = e.envelope_sha256) AS jn
       FROM ${ENVELOPES} e JOIN ${NORMS} n ON n.envelope_id = e.id LEFT JOIN ${ATTEMPTS} a ON a.id = n.matched_attempt_id WHERE e.recorded_at >= $2`,
    AUDIT_ACTION,
    runStartedAt,
  )
  const [{ n: envelopesOfRun }] = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${ENVELOPES} WHERE recorded_at >= $1`, runStartedAt)
  const brokenPairs = runPairs.filter((p) => p.s !== p.q || p.ns !== p.s || p.ne !== p.id || p.no !== p.o || p.nf !== p.f || p.jn !== 1 || (p.correlation === 'BOUND' ? p.ao !== p.o || p.af !== p.f : p.a !== null))
  check(
    'T075',
    'Committed evidence: exact digest and owner link',
    runPairs.length > 0 && runPairs.length === envelopesOfRun && brokenPairs.length === 0,
    `all ${runPairs.length} envelopes of this run (${envelopesOfRun} recorded): the stored digest is the SHA-256 of the stored bytes, the normalization carries it and names its envelope in the same organization and facility, every BOUND row names an A9.6 attempt of that organization and facility and every QUARANTINED row none, and each has one journal row with that digest${brokenPairs.length ? ` — BROKEN: ${brokenPairs.length}` : ''}`,
  )
  const p2034 = () => new Prisma.PrismaClientKnownRequestError('Transaction failed due to a write conflict or a deadlock. Please retry your transaction', { code: 'P2034', clientVersion: 'synthetic' })
  const before76 = await inboundCounts()
  const fail76a = failOnce('claimsInbound.envelope_inserted', p2034())
  const r76a = await ingest('statement P2034 once', 'S10-REJECT-FORMAT', idOf(A10))
  clearConcurrencyProbes()
  const mid76 = await inboundCounts()
  const fail76b = failEveryTime('claimsInbound.envelope_inserted', p2034)
  const r76b = await ingest('statement P2034 every time', 'S10-REJECT-FORMAT', idOf(A10))
  clearConcurrencyProbes()
  check(
    'T076',
    'Statement P2034: bounded fresh retry',
    fail76a.reached === 1 && accepted(r76a, 'BOUND', 'FORMAT_REJECTION_OBSERVED', null, null, idOf(A10)) && mid76.envelopes === before76.envelopes + 1 && mid76.journal === before76.journal + 1 &&
      fail76b.reached === 3 && refusedWith97(r76b, 'CLAIMS_INBOUND_CONFLICT') && same(await inboundCounts(), mid76) && /MAX_ATTEMPTS = 3/.test(serviceCode) && /'P2034'/.test(serviceCode),
    `a P2034 at the envelope insert once: retried on a fresh transaction and recorded once (${describe(r76a)}); on every attempt: ${fail76b.reached} bounded attempts, then ${describe(r76b)}, nothing written`,
  )
  const commitConflict = () => new DriverAdapterError({ kind: 'TransactionWriteConflict' } as never)
  const before77 = await inboundCounts()
  const fail77a = failOnce('claimsInbound.journaled', commitConflict())
  const r77a = await ingest('adapter TransactionWriteConflict once', 'S10-RECEIPT', idOf(A10))
  clearConcurrencyProbes()
  const mid77 = await inboundCounts()
  const fail77b = failEveryTime('claimsInbound.journaled', commitConflict)
  const r77b = await ingest('adapter TransactionWriteConflict every time', 'S10-RECEIPT', idOf(A10))
  clearConcurrencyProbes()
  check(
    'T077',
    'COMMIT TransactionWriteConflict recognized',
    isRetryable(commitConflict()) && fail77a.reached === 1 && accepted(r77a, 'BOUND', 'RECEIPT_OBSERVED', null, null, idOf(A10)) && mid77.envelopes === before77.envelopes + 1 && mid77.journal === before77.journal + 1 &&
      fail77b.reached === 3 && refusedWith97(r77b, 'CLAIMS_INBOUND_CONFLICT') && same(await inboundCounts(), mid77) && /TransactionWriteConflict/.test(serviceCode),
    `the adapter's form of a 40001 at COMMIT (DriverAdapterError TransactionWriteConflict) once: retried and recorded once (${describe(r77a)}); on every attempt: ${fail77b.reached} attempts, then ${describe(r77b)}, nothing written`,
  )
  const unrelated = [
    new Error('synthetic unclassified failure'),
    new Error('relation "claims_exchange_inbound_x" does not exist'),
    new Prisma.PrismaClientKnownRequestError('Foreign key constraint failed', { code: 'P2003', clientVersion: 'synthetic' }),
    new Prisma.PrismaClientKnownRequestError('Record not found', { code: 'P2025', clientVersion: 'synthetic' }),
    new DriverAdapterError({ kind: 'TooManyConnections', cause: 'synthetic' } as never),
  ]
  const before78 = await inboundCounts()
  const fail78 = failOnce('claimsInbound.envelope_inserted', 'synthetic unclassified failure')
  const thrown78 = await attempt(() => ingest('unrelated driver error', 'S10-RECEIPT', idOf(A10)))
  clearConcurrencyProbes()
  check(
    'T078',
    'Unrelated driver errors never retried',
    unrelated.every((e) => !isRetryable(e)) && fail78.reached === 1 && /synthetic unclassified failure/.test(thrown78) && same(await inboundCounts(), before78),
    `${unrelated.length} errors outside the retry register (a plain error, a missing relation, P2003, P2025 and a driver error of another kind) are not retryable; injected at the envelope insert, such an error was reached once, surfaced (${thrown78.slice(0, 40)}) and wrote nothing`,
  )
  const crashChild = (lines: string[]) => {
    const code = [
      `const { setConcurrencyProbe } = await import(${JSON.stringify(pathToFileURL(resolve('src/shared/testing/concurrency-probe.ts')).href)})`,
      `const service = await import(${JSON.stringify(pathToFileURL(resolve('src/modules/claims-exchange-inbound/inbound.service.ts')).href)})`,
      `const fixture = await import(${JSON.stringify(pathToFileURL(resolve('src/modules/claims-exchange-inbound/inbound.fixture.ts')).href)})`,
      ...lines,
      "console.log('NOT CRASHED')",
    ].join('\n')
    const out = spawnSync(process.execPath, ['--env-file=.env', '--input-type=module', '-e', code], { encoding: 'utf8', cwd: process.cwd(), env: childEnv(), maxBuffer: 16 * 1024 * 1024, timeout: 120_000 })
    return { status: out.status, crashed: out.status === 9 && /CRASHING/.test(out.stdout ?? '') && !/NOT CRASHED/.test(out.stdout ?? '') }
  }
  const crashAt = (probe: string) => `setConcurrencyProbe(${JSON.stringify(probe)}, async () => { console.log('CRASHING'); process.exit(9) })`
  const KEY79 = msg('CRASH')
  const before79 = await inboundCounts()
  const crash79 = crashChild([
    crashAt('claimsInbound.journaled'),
    `await service.ingestSyntheticInboundFixture({ fixtureSourceId: fixture.FIXTURE_SOURCE_ID, fixtureMessageId: ${JSON.stringify(KEY79)}, sourceManifestSha256: fixture.PINNED_MANIFEST_SHA256, contentEncoding: 'identity', envelopeBytes: fixture.envelopeFromTemplate('S11-REJECT-BUSINESS', ${JSON.stringify(idOf(A11))}) }, ${JSON.stringify(SCOPE)})`,
  ])
  const afterCrash79 = await inboundCounts()
  const again79 = await ingest('the crashed delivery again', 'S11-REJECT-BUSINESS', idOf(A11), SCOPE, KEY79)
  const [orphans] = await prisma.$queryRawUnsafe<{ e: number; n: number; j: number }[]>(
    `SELECT
       (SELECT count(*)::int FROM ${ENVELOPES} e WHERE (SELECT count(*) FROM ${NORMS} n WHERE n.envelope_id = e.id) <> 1 OR NOT EXISTS (SELECT 1 FROM audit_events j WHERE j.action_code = $1 AND j.entity_id = e.id)) AS e,
       (SELECT count(*)::int FROM ${NORMS} n WHERE NOT EXISTS (SELECT 1 FROM ${ENVELOPES} e WHERE e.id = n.envelope_id)) AS n,
       (SELECT count(*)::int FROM audit_events j WHERE j.action_code = $1 AND NOT EXISTS (SELECT 1 FROM ${ENVELOPES} e WHERE e.id = j.entity_id)) AS j`,
    AUDIT_ACTION,
  )
  check(
    'T079',
    'No partial receipt survives a crash',
    crash79.crashed && same(afterCrash79, before79) && accepted(again79, 'BOUND', 'BUSINESS_REJECTION_OBSERVED', null, null, idOf(A11)) && orphans.e === 0 && orphans.n === 0 && orphans.j === 0,
    `a separate process inserted ${KEY79}'s envelope, normalization and journal row and stopped before its commit (exit ${crash79.status}): zero rows remain, and staged again by a new process it is recorded once (${describe(again79)}); across both tables ${orphans.e} envelopes without exactly one normalization and one journal row, ${orphans.n} normalizations without an envelope and ${orphans.j} journal rows without an envelope`,
  )
  const ownerTables80 = (await preservedState()).changed.filter((t) => ['A6', 'A67', 'A68', 'A69', 'A95', 'A96'].includes(groupOf(t)))
  const writerPrivileges = await prisma.$queryRawUnsafe<{ name: string; ins: boolean; upd: boolean; del: boolean; trunc: boolean }[]>(
    `SELECT c.relname AS name, has_table_privilege($1, c.oid, 'INSERT') AS ins, has_table_privilege($1, c.oid, 'UPDATE') AS upd, has_table_privilege($1, c.oid, 'DELETE') AS del, has_table_privilege($1, c.oid, 'TRUNCATE') AS trunc
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`,
    INBOUND_WRITER_ROLE,
  )
  const writerInserts = writerPrivileges.filter((p) => p.ins).map((p) => p.name).sort()
  const writerMutations = writerPrivileges.filter((p) => p.upd || p.del || p.trunc).map((p) => p.name)
  check(
    'T080',
    'No claim, lifecycle, outbox or transport mutation',
    ownerTables80.length === 0 && same(await transportDigest(), transportAtSetup) && same(writerInserts, ['audit_events', ENVELOPES, NORMS]) && writerMutations.length === 0 &&
      !/\.update\(\s*\{|\.(updateMany|delete|deleteMany|upsert)\(|\bUPDATE\s+"?[a-z_]+"?\s+SET\b|\bDELETE\s+FROM\b|\bTRUNCATE\b/.test(moduleProduction.code),
    `no row this run did not write changed in any earlier owner's table (claims, freezes, lifecycle, corrections, A9.5 intents and events, A9.6 attempts and events)${ownerTables80.length ? ` — CHANGED: ${ownerTables80.join(', ')}` : ''}; the inbound writer may insert only into ${writerInserts.join(', ')} and may update, delete or truncate nothing; the module issues no UPDATE, DELETE or upsert`,
  )

  // ---------------------------------------------------------------- 09: authentication and privacy (T081–T090)
  section('09 Authentication and privacy: 401 before any lookup, a foreign or missing attempt the identical 404, each of the two read grants required, metadata-only answers with no bytes, credential, endpoint or personal value, controlled error text, no public staging verb, no organization-wide search')
  const anonymousReads = [await signalsHttp(idOf(AOBS), anonymous), await signalsHttp(MISSING, anonymous), await signalsHttp('not-a-uuid', anonymous), await signalsHttp(idOf(AOBS), anonymous, '?limit=999')]
  check(
    'T081',
    'Unauthenticated GET gives 401 before lookup',
    anonymousReads.every((r) => r.status === 401 && errorCode(r.body) === 'UNAUTHENTICATED') && new Set(anonymousReads.map((r) => strip(r.body))).size === 1 &&
      /'\/:attemptId\/inbound-signals',\s*requireSession,\s*requireReadInput,\s*requireMemberPermission/.test(routeCode),
    `without a session, AOBS's attempt, a missing id, a malformed id and an invalid page each answer ${[...new Set(anonymousReads.map((r) => r.status))].join('/')} with one identical body: the session is judged before the input, the attempt lookup or any grant`,
  )
  const foreign82 = await signalsHttp(idOf(AOBS), O.who)
  const foreignMissing82 = await signalsHttp(MISSING, O.who)
  const missing82 = await signalsHttp(MISSING)
  const unknownAttempt82 = await signalsHttp(UNKNOWN_ATTEMPT)
  const reads82 = [foreign82, foreignMissing82, missing82, unknownAttempt82]
  check(
    'T082',
    'Foreign and missing attempts: identical 404',
    reads82.every((r) => r.status === 404 && errorCode(r.body) === 'NOT_FOUND' && r.body?.error?.message === MESSAGES.NOT_FOUND) && new Set(reads82.map((r) => strip(r.body))).size === 1,
    `the other tenant's Admin reading AOBS's attempt or a missing id, and the operator reading a missing id or the unknown id evidence named in T032, each answer 404 with one identical body ("${MESSAGES.NOT_FOUND}") — existence is not disclosed`,
  )
  await grantPartial(['claimsInbound.read'])
  const noTransport83 = await signalsHttp(idOf(AOBS), PT.who)
  const noTransportMissing83 = await signalsHttp(MISSING, PT.who)
  const noRole83 = await signalsHttp(idOf(AOBS), NR.who)
  check(
    'T083',
    'Missing claimsTransport.read yields 403',
    noTransport83.status === 403 && errorCode(noTransport83.body) === 'FORBIDDEN' && noTransport83.body?.error?.message === MESSAGES.FORBIDDEN && noRole83.status === 403 && noTransportMissing83.status === 404 && !('items' in (noTransport83.body ?? {})),
    `a member holding claimsInbound.read without claimsTransport.read reading AOBS's attempt answers ${noTransport83.status} ${errorCode(noTransport83.body)}, and a member with no role ${noRole83.status}; for a missing id the same member gets 404 (${noTransportMissing83.status}) — the attempt's organization is judged before the grant`,
  )
  await grantPartial(['claimsTransport.read'])
  const noInbound84 = await signalsHttp(idOf(AOBS), PT.who)
  await grantPartial(['claimsTransport.read', 'claimsInbound.read'])
  const both84 = await signalsHttp(idOf(AOBS), PT.who)
  check(
    'T084',
    'Missing claimsInbound.read yields 403',
    noInbound84.status === 403 && errorCode(noInbound84.body) === 'FORBIDDEN' && strip(noInbound84.body) === strip(noTransport83.body) && both84.status === 200 && (both84.body?.items ?? []).length > 0,
    `the same member holding claimsTransport.read alone answers ${noInbound84.status} ${errorCode(noInbound84.body)} with the same body; with both grants (positive control) the read answers ${both84.status} with ${(both84.body?.items ?? []).length} items`,
  )
  const viewer85 = await signalsHttp(idOf(AOBS), V.who)
  const items85: any[] = viewer85.body?.items ?? []
  check(
    'T085',
    'Authorized reader sees metadata-only DTO keys',
    viewer85.status === 200 && sameSet(Object.keys(viewer85.body ?? {}), ['items', 'nextCursor']) && items85.length > 0 && items85.every((i) => dtoExact(i) && i.attemptId === idOf(AOBS)) &&
      inboundBodies.filter((b) => b.status === 200).every((b) => sameSet(Object.keys(b.body ?? {}), ['items', 'nextCursor']) && (b.body.items as any[]).every(dtoExact)),
    `a Viewer (claimsTransport.read and claimsInbound.read) reads AOBS's ${items85.length} evidence records; the page holds only items and nextCursor, and every item of every successful read in this run has exactly ${PACKAGE.dtoKeys.join(', ')}`,
  )
  const responsesText = JSON.stringify(inboundBodies.map((b) => b.body))
  const answersText = `${responsesText}${JSON.stringify(ingested.map((i) => i.result))}`
  const storedBytes = await prisma.$queryRawUnsafe<{ hex: string; b64: string; text: string }[]>(
    `SELECT encode(envelope_bytes, 'hex') AS hex, encode(envelope_bytes, 'base64') AS b64, encode(envelope_bytes, 'escape') AS text FROM ${ENVELOPES} WHERE recorded_at >= $1 AND octet_length(envelope_bytes) >= 16`,
    runStartedAt,
  )
  const secrets86 = [admin.cookie, ...[REG, REV, B, OR, TA, IA, V, NR, PT, O].map((m) => m.cookie), ...issuedReferences].filter((v) => v.length > 8)
  const leaks86 = [
    ...storedBytes.filter((b) => answersText.includes(b.hex) || answersText.includes(b.b64.replace(/\s+/g, '')) || answersText.includes(b.text.slice(0, 32))).map(() => 'envelope bytes'),
    ...secrets86.filter((v) => answersText.includes(v)).map(() => 'credential or reference'),
    ...(/ENDPOINT:|EVIDENCE:|https?:\/\/|postgres(ql)?:\/\/|password|secret|token/i.test(responsesText) ? ['endpoint or credential text'] : []),
  ]
  check(
    'T086',
    'No bytes, token, credential or endpoint in answers',
    storedBytes.length > 20 && leaks86.length === 0 && !PACKAGE.dtoKeys.some((k) => /bytes|payload|body|raw|token|credential|endpoint|url/i.test(k)),
    `${inboundBodies.length} A9.7 responses and ${ingested.length} staging answers searched for the ${storedBytes.length} stored envelopes of this run (hex, base64 and text), ${secrets86.length} session cookies and A9.1 references, and endpoint, URL or credential text: ${leaks86.length ? `FOUND ${[...new Set(leaks86)].join(', ')}` : 'none present'}; no answer key carries bytes, payload, token, credential or endpoint`,
  )
  const personal87 = [patient.id, `${runId}-P`, '1990-01-01', ...fixtureTexts.filter((t) => /^(784|POL|MEM|PA)-/.test(t))]
  const journalText87 = JSON.stringify(await prisma.$queryRawUnsafe<any[]>(`SELECT after_state FROM audit_events WHERE action_code = $1 AND occurred_at >= $2`, AUDIT_ACTION, runStartedAt))
  const found87 = personal87.filter((v) => answersText.includes(v) || journalText87.includes(v))
  check(
    'T087',
    'No patient, member or authorization identifier',
    found87.length === 0 && !PACKAGE.dtoKeys.some((k) => /patient|member|emirates|policy|authori[sz]ation|payer/i.test(k)) && !PACKAGE.journalKeys.some((k) => /patient|member|emirates|policy|authori[sz]ation|payer|marker/i.test(k)),
    `the patient's id, name and birth date and the identifier-like marker texts (Emirates-ID-like, policy, member and authorization references) appear in no A9.7 answer and no journal row of this run${found87.length ? ` — FOUND ${found87.length}` : ''}; no answer or journal key names a patient, member, policy, authorization or payer`,
  )
  const errors88 = inboundBodies.filter((b) => b.status >= 400)
  const errorMessages88 = new Set(errors88.map((b) => b.body?.error?.message))
  const allowed88 = new Set([...Object.values(MESSAGES), 'sign in required', 'api route not found'])
  const refusals88 = ingested.filter((i) => !i.result.ok).map((i) => i.result as { ok: false; code: string; message: string })
  check(
    'T088',
    'Controlled error messages, no SQL or provider text',
    errors88.length > 15 && [...errorMessages88].every((m) => allowed88.has(m)) && errors88.every((b) => !rawError(b.body)) && refusals88.length > 30 &&
      refusals88.every((r) => r.message === MESSAGES[r.code as keyof typeof MESSAGES] && !rawError(r)),
    `${errors88.length} error responses use only ${[...errorMessages88].map((m) => `"${m}"`).join(', ')}, and ${refusals88.length} staging refusals use the fixed message of their code; none carries SQL, a stack frame, a constraint, trigger, role or table name`,
  )
  const appCode = committedCode('backend/src/app.ts')
  const mounts89 = [...appCode.matchAll(/app\.use\(\s*'([^']+)'\s*,\s*inboundAttemptRouter\s*\)/g)].map((m) => m[1])
  const verbs89 = await Promise.all(
    (['POST', 'PUT', 'PATCH', 'DELETE'] as const).flatMap((verb) => [signalsPath(idOf(AOBS)), `/api/claim-transport-attempts/${idOf(AOBS)}/inbound-fixtures`, '/api/inbound-fixtures', `/api/facilities/${FS.id}/inbound-envelopes`].map((path) => api(verb, path, { fixtureMessageId: msg('HTTP') }, asAdmin))),
  )
  check(
    'T089',
    'Fixture staging not exposed through any HTTP verb',
    sameSet(routesDeclared, ['GET /:attemptId/inbound-signals']) && same(mounts89, ['/api/claim-transport-attempts']) && verbs89.every((r) => r.status === 404) && nonHarnessCallers.length === 0 &&
      !/ingestSyntheticInboundFixture/.test(routeCode) && !/ingestSyntheticInboundFixture/.test(appCode),
    `the module declares only ${routesDeclared.join(', ')}, mounted once at ${mounts89.join(', ')}; ${verbs89.length} write requests (POST, PUT, PATCH, DELETE on the read path and on plausible staging paths) by an Admin each answer ${[...new Set(verbs89.map((r) => r.status))].join('/')}; outside the service only this harness names the staging function`,
  )
  const search90 = await Promise.all(
    [`/api/organizations/${org}/inbound-evidence`, `/api/facilities/${FS.id}/inbound-evidence`, `/api/facilities/${FS.id}/inbound-signals`, '/api/inbound-evidence', `/api/inbound-signals?facilityId=${FS.id}`].map((path) => get(path)),
  )
  const af2Read90 = await signalsHttp(idOf(AF2))
  const aobsRead90 = await signalsHttp(idOf(AOBS))
  const facilityF2 = await withReadSnapshot(undefined, (tx) => listInboundEvidenceForFacilityOf(F2.id, tx, { limit: '100' }))
  const facilityFS = await withReadSnapshot(undefined, (tx) => listInboundEvidenceForFacilityOf(FS.id, tx, { limit: '100' }))
  const f2Ids = new Set(facilityF2.ok ? facilityF2.value.items.map((i) => i.envelopeId) : [])
  check(
    'T090',
    'No organization-wide search or cross-facility leak',
    search90.every((r) => r.status === 404) && af2Read90.status === 200 && (af2Read90.body?.items ?? []).every((i: any) => i.attemptId === idOf(AF2)) && (aobsRead90.body?.items ?? []).every((i: any) => i.attemptId === idOf(AOBS)) &&
      facilityF2.ok && facilityFS.ok && facilityFS.value.items.every((i) => !f2Ids.has(i.envelopeId)) && f2Ids.size > 0 && /export async function listInboundEvidenceForFacilityOf\(facilityId: unknown, tx: DbClient, page\?: unknown\)/.test(serviceCode) &&
      !/organizationId[^\n]*page|listInboundEvidenceForOrganization/.test(serviceCode),
    `${search90.length} organization-wide or facility-wide search paths answer ${[...new Set(search90.map((r) => r.status))].join('/')}; AF2's read lists only AF2's evidence (${(af2Read90.body?.items ?? []).length}) and AOBS's only AOBS's; the privileged handoff reads one facility at a time — F2's ${f2Ids.size} records never appear in FS's list`,
  )

  // ---------------------------------------------------------------- 10: time, ordering and the A9.8 handoff (T091–T100)
  section('10 Time, ordering and the A9.8 handoff: recorded_at is the database transaction time, a BEGIN time never a receipt time, contradictory and out-of-order signals kept side by side with no winner, late evidence after referral only an A9.7 record, a read-only facility handoff in (recorded_at, id) order with all three kinds of evidence, A9.6 untouched, nothing automatic')
  const e1Times = await prisma.$queryRawUnsafe<{ e: string; n: string; j: string; x: string }[]>(
    `SELECT to_char(e.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS e, to_char(n.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS n,
            to_char(j.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS j, e.xmin::text AS x
       FROM ${ENVELOPES} e JOIN ${NORMS} n ON n.envelope_id = e.id JOIN audit_events j ON j.entity_id = e.id AND j.action_code = $2 WHERE e.id = $1::uuid`,
    E1.envelopeId,
    AUDIT_ACTION,
  )
  const pastTime = '2020-01-01T00:00:00.000Z'
  const time91 = {
    envelope: await directPair({ envelope: { recorded_at: pastTime } }),
    normalization: await directPair({ normalization: { recorded_at: pastTime } }),
    future: await directPair({ envelope: { recorded_at: '2099-01-01T00:00:00.000Z' } }),
  }
  check(
    'T091',
    'recorded_at is the DB transaction time',
    e1Times.length === 1 && e1Times[0].e === e1Times[0].n && e1Times[0].j !== null && Object.values(time91).every((m) => /claims_exchange_inbound_time/.test(m)) &&
      !PACKAGE.dtoKeys.some((k) => /fixture(Time|At)|sentAt|receivedAt/i.test(k)) && !/new Date\(|Date\.now\(/.test(serviceCode + repositoryCode),
    `the main envelope and its normalization carry one database transaction time (${e1Times[0]?.e} / ${e1Times[0]?.n}; its journal row ${e1Times[0]?.j}); a direct envelope or normalization dated ${pastTime}, or in the future, is refused (${Object.values(time91).map(guardOf).join(', ')}); the fixture has no time field and the service and repository read no application clock`,
  )
  const aobsBegin = (aobsAfter?.events ?? []).find((e: any) => e.eventCode === 'BEGIN_INVOCATION')
  const aobsObserved = (aobsAfter?.events ?? []).find((e: any) => e.eventCode === 'RECORD_SYNTHETIC_OBSERVATION')
  check(
    'T092',
    'BEGIN timestamp never represented as receipt time',
    aobsBegin !== undefined && aobsObserved !== undefined && E1.recordedAt !== aobsBegin.recordedAt && E1.recordedAt !== aobsObserved.recordedAt && Date.parse(E1.recordedAt) > Date.parse(aobsObserved.recordedAt) &&
      allEvidence().every((e) => e.recordedAt !== aobsBegin.recordedAt) && !PACKAGE.dtoKeys.some((k) => /begin|invok|sent|receipt(At|Time)|received/i.test(k)) && !/beginAt|recordedAt: attempt|attempt\.events\[[^\]]*\]\.recordedAt|\.recordedAt\b[^\n]*attempt/.test(serviceCode + correlationCode),
    `AOBS's BEGIN (${aobsBegin?.recordedAt}) and synthetic observation (${aobsObserved?.recordedAt}) stay A9.6 facts; the main evidence carries only its own recording time (${E1.recordedAt}); no answer carries a begin, sent or receipt time and the correlation copies no A9.6 time`,
  )
  const a10Read = await signalsHttp(idOf(A10), IA.who, '?limit=100')
  const a10Items: any[] = a10Read.body?.items ?? []
  const a10Signals = a10Items.map((i) => i.signal)
  check(
    'T093',
    'Contradictory signals remain separate evidence',
    a10Read.status === 200 && a10Signals.includes('RECEIPT_OBSERVED') && a10Signals.includes('FORMAT_REJECTION_OBSERVED') && new Set(a10Items.map((i) => i.envelopeId)).size === a10Items.length && a10Items.every((i) => i.correlation === 'BOUND') &&
      (await viewUnchanged('A10')) && a10Items.every((i) => i.claimAdjudication === NOT_ESTABLISHED),
    `A10's attempt holds ${a10Items.length} separate append-only records — ${a10Signals.join(', ')} — side by side; none replaced another, the attempt is unchanged and no answer resolves the contradiction`,
  )
  const a11Receipt = await ingest('out of order receipt after rejection', 'S11-RECEIPT', idOf(A11))
  const a11ReadOnce = await signalsHttp(idOf(A11), IA.who, '?limit=100')
  const a11ReadTwice = await signalsHttp(idOf(A11), IA.who, '?limit=100')
  const a11Items: any[] = a11ReadOnce.body?.items ?? []
  check(
    'T094',
    'Out-of-order delivery chooses no winning status',
    accepted(a11Receipt, 'BOUND', 'RECEIPT_OBSERVED', null, null, idOf(A11)) && a11Items.length === 2 && same(a11Items.map((i) => i.signal), ['BUSINESS_REJECTION_OBSERVED', 'RECEIPT_OBSERVED']) &&
      stable(a11ReadOnce.body) === stable(a11ReadTwice.body) && (await viewUnchanged('A11')) && !PACKAGE.dtoKeys.some((k) => /latest|winner|current|final|status$/i.test(k) && k !== 'paymentStatus'),
    `A11's business rejection (T079) then a receipt delivered after it: both kept in recording order (${a11Items.map((i) => i.signal).join(' → ')}), read identically twice; no answer names a latest, winning, current or final status and the attempt is unchanged`,
  )
  const late95 = await ingest('late evidence after referral', 'S12-RECEIPT', idOf(ATO))
  const atoView95 = await viewNow(ATO)
  const a98Tables = (await dbTables()).filter((t) => /a9_8|claims_exchange_\w*(resolution|reconcil|outcome|result)/.test(t))
  check(
    'T095',
    'Late evidence after referral: an A9.7 record only',
    accepted(late95, 'BOUND', 'RECEIPT_OBSERVED', null, null, idOf(ATO)) && atoView95?.state === 'REFERRED_UNRESOLVED' && (await viewUnchanged('ATO')) && a98Tables.length === 0 && same(await transportDigest(), transportAtSetup),
    `a receipt for ATO's attempt, already referred to A9.8 unresolved, is recorded (${describe(late95)}); ATO stays ${atoView95?.state}, its rows unchanged; no A9.8 resolution table exists${a98Tables.length ? ` — FOUND ${a98Tables.join(', ')}` : ''} and A9.7 writes nothing beyond its own evidence`,
  )
  const facilityOrder = await prisma.$queryRawUnsafe<{ id: string; sha: string; signal: string; reason: string | null }[]>(
    `SELECT e.id::text AS id, e.envelope_sha256::text AS sha, n.normalized_signal AS signal, n.signal_reason AS reason FROM ${ENVELOPES} e JOIN ${NORMS} n ON n.envelope_id = e.id WHERE e.facility_id = $1::uuid ORDER BY e.recorded_at, e.id`,
    FS.id,
  )
  const walked: any[] = []
  let cursor96: string | null = null
  let pages96 = 0
  do {
    const after: string | null = cursor96
    const page: Awaited<ReturnType<typeof listInboundEvidenceForFacilityOf>> = await withReadSnapshot(undefined, (tx) => listInboundEvidenceForFacilityOf(FS.id, tx, after === null ? { limit: '7' } : { limit: '7', after }))
    if (!page.ok) break
    walked.push(...page.value.items)
    cursor96 = page.value.nextCursor
    pages96 += 1
  } while (cursor96 !== null && pages96 < 200)
  const limits96 = await withReadSnapshot(undefined, async (tx) => [
    await listInboundEvidenceForFacilityOf(FS.id, tx, { limit: '101' }),
    await listInboundEvidenceForFacilityOf(FS.id, tx, { limit: '0' }),
    await listInboundEvidenceForFacilityOf(FS.id, tx, { limit: '100' }),
    await listInboundEvidenceForFacilityOf(FS.id, tx),
  ])
  check(
    'T096',
    'A9.8 list: exact signal and digest in order',
    facilityOrder.length > 14 && same(walked.map((i) => i.envelopeId), facilityOrder.map((r) => r.id)) && walked.every((i, k) => i.envelopeSha256 === facilityOrder[k].sha && i.signal === facilityOrder[k].signal && i.signalReason === facilityOrder[k].reason) &&
      !limits96[0].ok && limits96[0].code === 'VALIDATION_ERROR' && !limits96[1].ok && limits96[2].ok && limits96[2].value.items.length === Math.min(100, facilityOrder.length) && limits96[3].ok && limits96[3].value.items.length === Math.min(PAGE_DEFAULT_LIMIT, facilityOrder.length) &&
      PAGE_MAX_LIMIT === 100,
    `walking FS's handoff 7 at a time (${pages96} pages) gives all ${facilityOrder.length} records in (recorded_at, id) order with each signal, signal reason and digest exactly as stored (register change to T096); a limit of 101 or 0 is refused, 100 gives ${limits96[2].ok ? limits96[2].value.items.length : 'NONE'} and the default ${PAGE_DEFAULT_LIMIT}`,
  )
  const kinds97 = new Set(walked.map((i) => (i.correlation === 'BOUND' ? 'BOUND' : i.quarantineReason === 'MALFORMED_FIXTURE' ? 'MALFORMED' : 'QUARANTINED')))
  check(
    'T097',
    'Quarantined evidence in the facility handoff',
    sameSet([...kinds97], ['BOUND', 'QUARANTINED', 'MALFORMED']) && walked.filter((i) => i.correlation === 'QUARANTINED').length >= 5 && walked.every(dtoExact) &&
      !PACKAGE.dtoKeys.some((k) => /resolved|unresolved|handled|reviewed/i.test(k)) && !columns49.some((c) => /resolved|unresolved|handled|reviewed/i.test(c)),
    `FS's handoff holds all three kinds — ${[...kinds97].join(', ')} — including ${walked.filter((i) => i.correlation === 'QUARANTINED').length} quarantined records (register change to T097); no answer key or column marks evidence resolved, unresolved, handled or reviewed`,
  )
  const before98 = await inboundCounts()
  const digest98 = await tableDigest([ENVELOPES, NORMS])
  const readOnly98 = await directSql(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY')
    const r = await listInboundEvidenceForFacilityOf(FS.id, tx, { limit: '100' })
    const s = await listInboundSignalsForAttemptOf(idOf(AOBS), tx)
    if (!r.ok || !s.ok) throw new Error('read refused')
  })
  const serviceExports = [...serviceCode.matchAll(/export (?:async )?(?:function|const) (\w+)/g)].map((m) => m[1]).sort()
  check(
    'T098',
    'A9.8 read port cannot alter or delete evidence',
    readOnly98 === '' && same(await inboundCounts(), before98) && same(await tableDigest([ENVELOPES, NORMS]), digest98) &&
      sameSet(serviceExports, ['getInboundEvidenceOf', 'getInboundSignalsForAttempt', 'ingestSyntheticInboundFixture', 'isRetryable', 'isUnknownOutcome', 'listInboundEvidenceForFacilityOf', 'listInboundSignalsForAttemptOf', 'organizationOfAttempt', 'toEvidenceDto']) &&
      mutations59['writer UPDATE'] !== '' && mutations59['writer DELETE'] !== '',
    `the facility handoff and the attempt read both answer inside a READ ONLY transaction (${readOnly98 === '' ? 'read, then rolled back' : readOnly98.slice(0, 60)}); the evidence tables are unchanged; the service exports only ${serviceExports.join(', ')} — no update, delete, resolve or mark operation exists, and the tables refuse both (T059)`,
  )
  const transport99 = await transportDigest()
  const aobsRows99 = await attemptRowsOf(idOf(AOBS))
  check(
    'T099',
    'A9.6 event history byte-identical',
    same(transport99, transportAtSetup) && (await Promise.all((Object.keys(attempts) as Array<keyof typeof attempts>).map(viewUnchanged))).every(Boolean) && aobsRows99.length > 0,
    `after ${ingested.length} inbound stagings the A9.6 attempts and events hash exactly as after the fixtures (${transport99.na} attempts, ${transport99.ne} events, ${transport99.j} A9.6 journal rows) and every fixture attempt reads identically on every field but evaluatedAt`,
  )
  const outbox100 = await outboxDigest()
  const timers100 = /setTimeout|setInterval|setImmediate|queueMicrotask|cron|schedule|EventEmitter|\.on\(|worker_threads|child_process/.test(moduleProduction.code)
  check(
    'T100',
    'No automatic A9.8 decision, resend or final outcome',
    same(outbox100, outboxAtSetup) && same(await transportDigest(), transportAtSetup) && !timers100 && a98Tables.length === 0 &&
      !/prepareSyntheticAttempt|invokeSyntheticAttempt|claims-exchange-outbox\/|resend|retryInvocation|finalOutcome/.test(moduleProduction.code),
    `the A9.5 intents and events (${outbox100.ni}/${outbox100.ne}) and the A9.6 attempts and events are exactly as after the fixtures; the module has no timer, scheduler, listener, worker or child process and no path to an outbox, preparation, invocation or resend: every signal only waits, as evidence, for A9.8`,
  )

  // ---------------------------------------------------------------- 11: live negative capability (T101–T110)
  section('11 Live negative capability: no inbound POST, webhook, callback or listener, no transport client, SDK, SOAP or polling, no vault, certificate or endpoint lookup, no invented DHPO or eClaimLink dictionary, an unknown response failing closed, no external transaction id, acknowledgement, adjudication, payment or remittance, no activation flag')
  const live101 = await Promise.all(
    ['/api/webhooks/inbound', '/api/callbacks/eclaimlink', '/api/inbound', '/api/claims-exchange/inbound', `/api/claim-transport-attempts/${idOf(AOBS)}/callbacks`, `/api/claim-transport-attempts/${idOf(AOBS)}/webhooks`].map((path) => post(path, { synthetic: true })),
  )
  const appRoutesNow = [...appCode.matchAll(/app\.(use|get|post|put|patch|delete|all)\(\s*'([^']+)'/g)].map((m) => `${m[1]} ${m[2]}`)
  check(
    'T101',
    'No live inbound POST, webhook or callback',
    live101.every((r) => r.status === 404) && sameSet(routesDeclared, ['GET /:attemptId/inbound-signals']) && !appRoutesNow.some((r) => /webhook|callback|inbound|receiver|\back\b|acknowledg/i.test(r)) && appAdded.every((l) => !/webhook|callback|listen\(|createServer/i.test(l)) &&
      !/\.(post|put|patch|delete|all)\(/.test(routeCode),
    `${live101.length} plausible webhook, callback and receiver paths answer ${[...new Set(live101.map((r) => r.status))].join('/')} to a POST; the inbound router declares only GET /:attemptId/inbound-signals; app.ts mounts no webhook, callback or receiver path and the two lines A9.7 added only import and mount the read router`,
  )
  const clientImports = importSources.filter((s) => /^node:(http|https|http2|tls|net|dns|dgram)$|^(axios|undici|node-fetch|got|soap|strong-soap|xml2js|fast-xml-parser|ws|@aws-sdk\/.*|ssh2|ftp|basic-ftp)$/.test(s))
  const depsChanged = JSON.stringify(pkgHead.dependencies ?? {}) !== JSON.stringify(pkgMain.dependencies ?? {}) || JSON.stringify(pkgHead.devDependencies ?? {}) !== JSON.stringify(pkgMain.devDependencies ?? {})
  check(
    'T102',
    'No transport client, payer SDK, SOAP or polling',
    clientImports.length === 0 && !depsChanged && !/\bfetch\(|XMLHttpRequest|WebSocket|setInterval|poll\w*\(|soap/i.test(moduleProduction.code),
    `the module's ${importSources.length} imports (${importSources.join(', ')}) include no HTTP, TLS, socket, DNS, SOAP, XML, SFTP or cloud client${clientImports.length ? ` — FOUND ${clientImports.join(', ')}` : ''}; it calls no fetch and polls nothing; no dependency was added or changed`,
  )
  const envReads = [...moduleProduction.code.matchAll(/process\.env\.(\w+)/g)].map((m) => m[1])
  const storedInbound = (await prisma.$queryRawUnsafe<{ j: string }[]>(`SELECT coalesce(string_agg(row_to_json(t)::text, ''), '') AS j FROM ${NORMS} t`))[0].j +
    (await prisma.$queryRawUnsafe<{ j: string }[]>(`SELECT coalesce(string_agg(row_to_json(t)::text, ''), '') AS j FROM (SELECT id, organization_id, facility_id, fixture_source_id, fixture_message_id, encode(envelope_bytes, 'escape') AS b FROM ${ENVELOPES}) t`))[0].j
  check(
    'T103',
    'No vault, private key or endpoint lookup',
    same(envReads, ['CLAIMS_INBOUND_DATABASE_URL']) && !/credentialSecretReference|certificateSecretReference|endpointProfileReference|ENDPOINT:|VAULT|vault|readFile|keytar|secretsmanager|privateKey|\.pem\b|\.p12\b|claims-exchange-profile\//i.test(moduleProduction.code.replace(/CLAIMS_INBOUND_DATABASE_URL/g, '')) &&
      issuedReferences.every((r) => !storedInbound.includes(r)) && !/https?:\/\//.test(storedInbound),
    `the module reads one environment value, its own writer's database credential (${envReads.join(', ')}); it never reads an A9.1 endpoint, credential or certificate reference, a vault, a key file or a secret store; none of the ${issuedReferences.length} A9.1 references and no URL is stored in any inbound row`,
  )
  const realVocabulary = /DHPO|eclaimlink|e-claimlink|shafafiya|riayati|UploadTransaction|DownloadTransactionFile|SearchTransactions|GetNewTransactions|Remittance\.Advice|Claim\.Submission|PayerID|ReceiverID/i
  check(
    'T104',
    'No real DHPO/eClaimLink code dictionary',
    Object.keys(SIGNAL_MAP).every((code) => /^SYN_[A-Z_]+$/.test(code)) && !realVocabulary.test(moduleProduction.code) && fixtureTemplates.every((t) => !realVocabulary.test(Buffer.from(envelopeFromTemplate(t.id, idOf(AOBS))).toString('latin1'))) &&
      FIXTURE_FORMAT === 'SBN-SYN-ACK-1' && FIXTURE_SOURCE_ID === 'SBN-SYN-INBOUND-01',
    `every code the normalizer knows is a local synthetic code (${Object.keys(SIGNAL_MAP).join(', ')}); no module line and none of the ${fixtureTemplates.length} templates names a DHPO, eClaimLink, Shafafiya or Riayati operation, file or status; the only source is ${FIXTURE_SOURCE_ID} in the synthetic format ${FIXTURE_FORMAT}`,
  )
  const before105 = await inboundCounts()
  const realLooking = new TextEncoder().encode(`<?xml version="1.0"?><Remittance.Advice><Header><TransactionDate>01/01/2026</TransactionDate></Header><Claim><ID>${idOf(AOBS)}</ID><PaymentAmount>1</PaymentAmount></Claim></Remittance.Advice>`)
  const realLookingJson = new TextEncoder().encode(JSON.stringify({ contract: 'SBN-SYN-ACK-1', attemptId: idOf(AOBS), signalCode: 'ACCEPTED', marker: 'CASE-001' }))
  const future105 = [await ingestRaw('real-looking remittance', ingressOf(realLooking, msg('REAL'))), await ingestRaw('unpinned accepted code', ingressOf(realLookingJson, msg('REAL')))]
  const unknownCodes105 = ['ACCEPTED', 'PAID', 'APPROVED', 'SYN_ACK_RECEIPT_V2', 'RECEIPT_OBSERVED', '']
  check(
    'T105',
    'Unknown future response fails closed',
    future105.every((r) => refusedWith97(r, 'CLAIMS_INBOUND_SOURCE_REFUSED')) && same(await inboundCounts(), before105) && accepted(unmapped45, 'BOUND', 'UNMAPPED_SIGNAL', null, 'UNMAPPED_CODE', idOf(AOBS)) &&
      unknownCodes105.every((c) => normalizeSignal(c).signal === 'UNMAPPED_SIGNAL' && normalizeSignal(c).signalReason === 'UNMAPPED_CODE'),
    `a real-looking remittance document and an unpinned envelope carrying "ACCEPTED" are each refused before anything is recorded (${future105.map(describe).join(', ')}); the pinned unknown code (T045) is UNMAPPED_SIGNAL / UNMAPPED_CODE; ${unknownCodes105.length} other codes (ACCEPTED, PAID, APPROVED, a versioned code, a signal name, empty) normalize to UNMAPPED_SIGNAL — never to a receipt or a success`,
  )
  check(
    'T106',
    'No external transaction id minted or inferred',
    !PACKAGE.dtoKeys.some((k) => /transaction|externalId|payerReference|claimReference/i.test(k)) && !columns49.some((c) => /transaction|external_id|payer_ref/i.test(c)) && !/externalTransactionId|transactionId|randomUUID\(\)[^\n]*external/i.test(moduleProduction.code) &&
      (await viewNow(AOBS))?.externalTransactionId === null && (await viewNow(A10))?.externalTransactionId === null,
    `no answer key, column or module line holds or derives an external transaction id; after every inbound record bound to them, AOBS's and A10's attempts still carry externalTransactionId null; the ids A9.7 mints are its own envelope and normalization ids`,
  )
  const ack107 = await Promise.all(
    [`${signalsPath(idOf(AOBS)).replace('inbound-signals', 'acknowledgements')}`, `${signalsPath(idOf(AOBS)).replace('inbound-signals', 'adjudications')}`, `${signalsPath(idOf(AOBS)).replace('inbound-signals', 'payments')}`, '/api/claim-acknowledgements'].map((path) => get(path)),
  )
  check(
    'T107',
    'No payer ACK, adjudication or payment in API',
    ack107.every((r) => r.status === 404) && allEvidence().every((e) => e.claimAdjudication === NOT_ESTABLISHED && e.paymentStatus === NOT_ESTABLISHED && e.externalReceiptAuthority === NOT_ESTABLISHED) &&
      !Object.values(MESSAGES).some((m) => /accepted|acknowledged|paid|approved|adjudicated/i.test(m)) && !/payerAck|isAcknowledged|adjudicat\w*:\s*(?!NOT_ESTABLISHED)/.test(moduleProduction.code),
    `acknowledgement, adjudication and payment paths answer ${[...new Set(ack107.map((r) => r.status))].join('/')}; every one of the ${allEvidence().length} answers keeps claimAdjudication, paymentStatus and externalReceiptAuthority ${NOT_ESTABLISHED}; no message claims an acceptance, acknowledgement, payment or approval`,
  )
  check(
    'T108',
    'No money, denial amount or remittance parser',
    !columns49.some((c) => /amount|price|money|currency|remit|denial|paid|balance/i.test(c)) && !/amount|remittance|denial|settlement|(?<!con)currency|\bAED\b|\b835\b|paidAmount|parseFloat|toFixed|Decimal/i.test(moduleProduction.code) && !PACKAGE.dtoKeys.some((k) => /amount|currency|denial|remit/i.test(k)),
    `the two tables, the answer and the module code hold no amount, currency, price, denial, remittance or settlement and no decimal arithmetic: A9.7 parses only the synthetic four-key fixture`,
  )
  check(
    'T109',
    'No production enablement flag',
    same(envReads, ['CLAIMS_INBOUND_DATABASE_URL']) && !/['"]PRODUCTION['"]|LIVE_|_LIVE|ENABLE_|FEATURE_|_FLAG|isProduction|NODE_ENV|isLive|liveMode/.test(moduleProduction.code) && /sourceAuthority: SOURCE_AUTHORITY/.test(serviceCode) && SOURCE_AUTHORITY === 'CONTROLLED_SYNTHETIC' &&
      registerFlat.includes('Live ingestion (gates I1–I8 of the package) needs a separate approved contract. It is never an environment flag.'),
    `the module reads no activation, feature or production flag and no NODE_ENV; sourceAuthority is the constant ${SOURCE_AUTHORITY} in every record (also a database CHECK); the register states that live ingestion needs a separate approved contract and is never an environment flag`,
  )
  const outsideNow = connectionHosts.filter((h) => !isLoopback(h))
  check(
    'T110',
    'Zero outbound sockets and no inbound listener',
    outsideNow.length === 0 && connectionHosts.length > 0 && !/node:(net|dns|dgram|tls|http|https)|createServer|\.listen\(|new Server\(/.test(moduleProduction.code) && appAdded.every((l) => !/listen|createServer/.test(l)),
    `${connectionHosts.length} connections opened by this process through every ingestion and read so far, all to loopback hosts (${[...new Set(connectionHosts)].join(', ')})${outsideNow.length ? ` — OUTSIDE: ${outsideNow.join(', ')}` : ''}; the module imports no socket, DNS or HTTP module and creates no server or listener`,
  )

  // ---------------------------------------------------------------- 12: owner preservation and recovery (T111–T120)
  section('12 Owner preservation and recovery: the A9.5, A9.6, A6.7, A6.8, A6.9, A9.1–A9.4, A7/A8 and CRG rows and files unchanged, the database stopped and restored with a truthful answer and nothing written, the evidence unchanged across the restart and in a fresh process, no unexplained 5xx, pg warning or orphan')
  const preservation = await preservedState()
  const writerCan = async (table: string) =>
    (await prisma.$queryRawUnsafe<{ p: boolean }[]>(`SELECT has_table_privilege($1, $2, 'INSERT') OR has_table_privilege($1, $2, 'UPDATE') OR has_table_privilege($1, $2, 'DELETE') AS p`, INBOUND_WRITER_ROLE, table))[0].p
  const groupCheck = async (id: string, title: string, groups: string[], codeDirs: string[], extra: { ok: boolean; text: string }) => {
    const tables = preservation.tables.filter((t) => groups.includes(groupOf(t)))
    const changed = tables.filter((t) => preservation.changed.includes(t))
    // audit_events is the one shared table the inbound writer appends to (its journal row, by design; T061, T080).
    const writable: string[] = []
    for (const t of tables) if (t !== 'audit_events' && (await writerCan(t))) writable.push(t)
    const code = ownerFilesUnchanged(codeDirs)
    check(
      id,
      title,
      tables.length > 0 && changed.length === 0 && writable.length === 0 && code.changed.length === 0 && extra.ok,
      `${tables.length} table(s) (${tables.slice(0, 8).join(', ')}${tables.length > 8 ? ', …' : ''}): every pre-run row byte-identical${changed.length ? ` — CHANGED: ${changed.join(', ')}` : ''}; the inbound writer may write none of them${writable.length ? ` — WRITABLE: ${writable.join(', ')}` : ''}; ${code.files.length} owner file(s) unchanged${code.changed.length ? ` — CHANGED: ${code.changed.join(', ')}` : ''}; ${extra.text}`,
    )
  }
  const outbox111 = await outboxDigest()
  await groupCheck('T111', 'A9.5 outbox identity and history unchanged', ['A95'], [A95_DIR], {
    ok: same(outbox111, outboxAtSetup),
    text: `the A9.5 intents and events created by this run's fixtures hash exactly as after the fixtures (${outbox111.ni} intents, ${outbox111.ne} events): no hold, cancel or new intent came from inbound evidence`,
  })
  const transport112 = await transportDigest()
  await groupCheck('T112', 'A9.6 attempt/event rows byte-identical', ['A96'], [A96_DIR], {
    ok: same(transport112, transportAtSetup),
    text: `the A9.6 attempts and events of this run hash exactly as after the fixtures (${transport112.na}/${transport112.ne}, ${transport112.j} A9.6 journal rows)`,
  })
  const freezesNow = await freezesDigest()
  await groupCheck('T113', 'A6.7 payload bytes and seals unchanged', ['A67'], A6_OWNER_DIRS, {
    ok: freezesNow === freezesAtSetup,
    text: `the freezes of this run's ${stagedClaims.length} released Claims (payload bytes, digests and seals) hash exactly as after the fixtures`,
  })
  await groupCheck('T114', 'A6.8 release/hold/withdraw history unchanged', ['A68'], ['backend/src/modules/claim-lifecycle'], {
    ok: (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM claim_freeze_lifecycle_events WHERE actor_user_id = $1::uuid`, IA.id))[0].n === 0,
    text: 'no lifecycle event was written by the inbound operator',
  })
  await groupCheck('T115', 'A6.9 correction lineage unchanged', ['A69'], A69_OWNER_DIRS, { ok: true, text: 'no correction link was written or read for inbound evidence' })
  await groupCheck('T116', 'A9.1/2 profile and route contracts unchanged', ['A9'], A9_PROFILE_ROUTE_DIRS, {
    ok: !importSources.some((s) => /claims-exchange-(profile|route)\//.test(s)),
    text: `the A9.1 configuration rows and the A9.1 and A9.2 code are byte-identical (contracts ${PROFILE_CONTRACT_VERSION}, ${ROUTE_SELECT_CONTRACT}); the inbound module imports neither`,
  })
  const a934Code = ownerFilesUnchanged([A93_DIR, A94_DIR])
  const schemaRemoved = removed('backend/prisma/schema.prisma').filter((l) => l.trim() !== '')
  check(
    'T117',
    'A9.3/4 owner code and schema governance untouched',
    a934Code.files.length > 0 && a934Code.changed.length === 0 && schemaRemoved.length === 0 && checksumMismatch.length === 0 && ADAPTER_INTERFACE_CONTRACT.length > 0,
    `${a934Code.files.length} A9.3 and A9.4 owner files byte-identical to main${a934Code.changed.length ? ` — CHANGED: ${a934Code.changed.join(', ')}` : ''}; schema.prisma only gains the two inbound models (${schemaRemoved.length} line(s) removed); every applied migration checksum matches its file (${checksumMismatch.length} mismatched); the A9.4 adapter interface (${ADAPTER_INTERFACE_CONTRACT}) is untouched`,
  )
  await groupCheck('T118', 'A7/A8 and CRG histories unaffected', ['A7A8', 'A3', 'A1A2', 'A4', 'A5', 'A6'], [...CRG_OWNER_DIRS], {
    ok: preservation.grown.filter((t) => !allowedGrowth(t)).length === 0,
    text: `the A7/A8 financial and exception histories, the CRG rights, editions, scopes and receipts and every A1–A6 table keep every pre-run row; new rows appear only where this run's own fixtures write${preservation.grown.filter((t) => !allowedGrowth(t)).length ? ` — UNEXPECTED: ${preservation.grown.filter((t) => !allowedGrowth(t)).join(', ')}` : ''}`,
  })
  warningPhase = 'A9.7 recovery'
  const evidenceDigest = async () =>
    (await prisma.$queryRawUnsafe<{ h: string; n: number }[]>(
      `SELECT md5(coalesce((SELECT string_agg(row_to_json(e)::text, '' ORDER BY e.id) FROM ${ENVELOPES} e), '') || coalesce((SELECT string_agg(row_to_json(n)::text, '' ORDER BY n.id) FROM ${NORMS} n), '')) AS h, (SELECT count(*)::int FROM ${ENVELOPES}) AS n`,
    ))[0]
  const readsBefore119 = await Promise.all([AOBS, A10, A11, ATO].map((a) => signalsHttp(idOf(a), IA.who, '?limit=100')))
  const digestBefore119 = await evidenceDigest()
  const before119 = await inboundCounts()
  const upHealth = await health()
  const upReady = await ready()
  const KEY119 = msg('OUTAGE')
  outageWindow = true
  const stopped = spawnSync('docker', ['stop', dbContainer], { encoding: 'utf8' }).status === 0
  const downReady = await waitFor(async () => (await ready()) === 503, 30_000)
  const downHealthSamples: number[] = []
  for (let i = 0; i < 5; i += 1) {
    downHealthSamples.push(await health())
    await pause(400)
  }
  const downAnswers = [await signalsHttp(idOf(AOBS)), await signalsHttp(idOf(A10), V.who)]
  const downIngest = await ingestSyntheticInboundFixture(ingressOf(bytesOf('S12-RECEIPT', idOf(A11)), KEY119), SCOPE).then(
    (r) => (r.ok ? 'RECORDED' : r.code),
    () => 'THREW',
  )
  const started = spawnSync('docker', ['start', dbContainer], { encoding: 'utf8' }).status === 0
  const recovered = await waitFor(async () => (await ready()) === 200, 90_000)
  await waitFor(databaseUp, 60_000)
  await disconnectInboundWriter()
  outageWindow = false
  const after119 = await inboundCounts()
  const absent119 = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${ENVELOPES} WHERE fixture_message_id = $1`, KEY119))[0].n
  const again119 = await ingest('the outage delivery once restored', 'S12-RECEIPT', idOf(A11), SCOPE, KEY119)
  check(
    'T119',
    'DB outage truthful; recovery correct',
    upHealth === 200 && upReady === 200 && stopped && downReady && downHealthSamples.every((s) => s === 200) && downAnswers.every((r) => r.status >= 500 && r.status < 600 && !rawError(r.body)) &&
      ['CLAIMS_INBOUND_CONFLICT', 'THREW'].includes(downIngest) && started && recovered && same(after119, before119) && absent119 === 0 && accepted(again119, 'BOUND', 'RECEIPT_OBSERVED', null, null, idOf(A11)),
    `up ${upHealth}/${upReady}; with the database stopped health stayed ${downHealthSamples.join('/')} and ready reported 503; two reads answered ${downAnswers.map((r) => `${r.status} ${errorCode(r.body) ?? ''}`.trim()).join(', ')} with no raw detail, and a staging answered ${downIngest} — never a recorded or replayed evidence; restored, ready 200, nothing had been written and the same delivery is then recorded once (${describe(again119)})`,
  )
  const readsAfter119 = await Promise.all([AOBS, A10, A11, ATO].map((a) => signalsHttp(idOf(a), IA.who, '?limit=100')))
  const digestAfter119 = await evidenceDigest()
  const freshRead = (attemptId: string, env: Record<string, string>) => {
    const code = [
      `const { getInboundSignalsForAttempt } = await import(${JSON.stringify(pathToFileURL(resolve('src/modules/claims-exchange-inbound/inbound.service.ts')).href)})`,
      `const { prisma } = await import(${JSON.stringify(pathToFileURL(resolve('src/shared/database/prisma.ts')).href)})`,
      `const out = await getInboundSignalsForAttempt(${JSON.stringify(attemptId)}, { limit: '100' })`,
      'const o = Intl.DateTimeFormat().resolvedOptions()',
      "console.log('FRESH ' + JSON.stringify({ locale: o.locale, timeZone: o.timeZone, out }))",
      'await prisma.$disconnect()',
    ].join('\n')
    const out = spawnSync(process.execPath, ['--env-file=.env', '--input-type=module', '-e', code], { encoding: 'utf8', cwd: process.cwd(), env: childEnv(env), maxBuffer: 16 * 1024 * 1024 })
    const line = `${out.stdout ?? ''}`.split(/\r?\n/).find((l) => l.startsWith('FRESH '))
    return line ? JSON.parse(line.slice(6)) : { error: `${out.stderr ?? ''}`.slice(0, 200) }
  }
  const fresh120 = [freshRead(idOf(AOBS), { TZ: 'Pacific/Kiritimati' }), freshRead(idOf(A10), { TZ: 'Asia/Dubai', LANG: 'ar_AE.UTF-8', LC_ALL: 'ar_AE.UTF-8', LANGUAGE: 'ar_AE' })]
  const ownWarnings = driverWarnings.filter((w) => !w.phase.startsWith('fixtures'))
  const inheritedHere = driverWarnings.filter((w) => w.phase.startsWith('fixtures'))
  const unexplainedHere = inheritedHere.filter((w) => w.phase !== 'fixtures: A5.7 recorder')
  const serverLogWarnings = pgWarnings(serverLogText())
  const warningLog = `a97-pg-warnings-${runId}.log`
  const warningLines = [
    `A9.7 — pg client warnings, run ${runId} (change 2.2, safeguard 2)`,
    `A9.7's own operations (requests, service, repository, harness) in this process: ${ownWarnings.length}; in the server log of this run: ${serverLogWarnings}`,
    ...ownWarnings.map((w) => `OWN [${w.phase}] ${w.message}`),
    ...inheritedHere.map((w) =>
      w.phase === 'fixtures: A5.7 recorder'
        ? `INHERITED [${w.phase}] ${w.message}\n    origin: A5.7 validation-run recorder (recordValidationRunInTransaction), open concern C-14\n    evidence: raised while this process ran only the A5.7 recorder for a fixture, before any A9.7 operation`
        : `UNEXPLAINED [${w.phase}] ${w.message}`,
    ),
    '',
  ]
  writeFileSync(warningLog, warningLines.join('\n'))
  const [orphans120] = await prisma.$queryRawUnsafe<{ e: number; n: number; j: number }[]>(
    `SELECT
       (SELECT count(*)::int FROM ${ENVELOPES} e WHERE (SELECT count(*) FROM ${NORMS} n WHERE n.envelope_id = e.id) <> 1 OR (SELECT count(*) FROM audit_events j WHERE j.action_code = $1 AND j.entity_id = e.id) <> 1) AS e,
       (SELECT count(*)::int FROM ${NORMS} n WHERE NOT EXISTS (SELECT 1 FROM ${ENVELOPES} e WHERE e.id = n.envelope_id)) AS n,
       (SELECT count(*)::int FROM audit_events j WHERE j.action_code = $1 AND NOT EXISTS (SELECT 1 FROM ${ENVELOPES} e WHERE e.id = j.entity_id)) AS j`,
    AUDIT_ACTION,
  )
  check(
    'T120',
    'No unexplained 5xx, pg warning or orphan',
    serverErrors === 0 && connectionResets === 0 && explainedServerErrors >= downAnswers.length && ownWarnings.length === 0 && unexplainedHere.length === 0 && serverLogWarnings === 0 && serverLogPath !== null &&
      orphans120.e === 0 && orphans120.n === 0 && orphans120.j === 0 && readsAfter119.every((r, i) => r.status === 200 && stable(r.body) === stable(readsBefore119[i].body) || i === 2) &&
      digestAfter119.n === digestBefore119.n + 1 && fresh120[0].out?.ok === true && stable(fresh120[0].out.value) === stable(readsAfter119[0].body) && fresh120[1].out?.ok === true && stable(fresh120[1].out.value) === stable(readsAfter119[1].body) &&
      new Set(fresh120.map((f) => f.timeZone)).size === 2,
    `${serverErrors} 5xx answers outside the deliberate outage (${explainedServerErrors} during it, each without raw detail), ${connectionResets} connection resets; ${ownWarnings.length} pg client warnings from A9.7's own operations and ${serverLogWarnings} in the server log, ${inheritedHere.length} inherited kept verbatim in backend/${warningLog}${unexplainedHere.length ? ` — ${unexplainedHere.length} WITHOUT EVIDENCE` : ''}; ${orphans120.e} envelopes without exactly one normalization and journal row, ${orphans120.n} normalizations and ${orphans120.j} journal rows without an envelope; after the restart AOBS's, A10's and ATO's evidence reads exactly as before (A11's gained only the restored delivery), and fresh processes in ${fresh120.map((f) => `${f.timeZone ?? '?'}/${f.locale ?? '?'}`).join(' and ')} read AOBS and A10 identically`,
  )

  // ---------------------------------------------------------------- 13: final independent delivery (T121–T130)
  section('13 Final independent delivery: every check once with unit tests and typecheck, this run\'s own identity at the exact pushed HEAD, A9.6 invoked (nesting A9.5 -> … -> A1 and the CRG paths) with every nested FAIL kept and re-proved, the digest manifest, the comparable record, the NOT ESTABLISHED boundary, a PR without self-merge')
  warningPhase = 'completion'
  const unitAll = run('npm run test:unit')
  const unitOwn = run(`node --test ${UNIT_TESTS.map((file) => file.replace('backend/', '')).join(' ')}`)
  const typecheck = run('npm run typecheck')
  const printedIds = () => state.printed.map((line) => line.match(new RegExp(`^\\[${TAG.replace('.', '\\.')}\\] (T\\d{3}) `))?.[1]).filter((id): id is string => !!id)
  const expectedIds = (n: number) => Array.from({ length: n }, (_, i) => `T${String(i + 1).padStart(3, '0')}`)
  check(
    'T121',
    'T001–T130 executed once each',
    same(printedIds(), expectedIds(120)) && state.printed.filter((line) => /^\[A9\.7\] T\d{3} /.test(line)).every((line) => / \.{3,} (PASS|FAIL) - .{12,}/.test(line)) &&
      unitAll.ok && /ℹ fail 0/.test(unitAll.output) && unitOwn.ok && /ℹ fail 0/.test(unitOwn.output) && /ℹ pass \d+/.test(unitOwn.output) && typecheck.ok,
    `T001–T120 were each printed exactly once, in order, each with PASS or FAIL and its observed proof; T121–T130 follow, and the summary requires exactly 130 passing checks; backend unit suite ${(unitAll.output.match(/ℹ pass \d+/) ?? ['no count'])[0]}, ${(unitAll.output.match(/ℹ fail \d+/) ?? ['no count'])[0]}; the two A9.7 unit files ${(unitOwn.output.match(/ℹ pass \d+/) ?? ['no count'])[0]}, ${(unitOwn.output.match(/ℹ fail \d+/) ?? ['no count'])[0]}; typecheck ${typecheck.ok ? 'clean' : 'FAILED'}`,
  )
  const earlierRuns = readdirSync('.').filter((name) => /^a97-nested-a96-A97-\d{13}\.log$/.test(name)).map((name) => name.replace(/^a97-nested-a96-|\.log$/g, ''))
  const fixturesOfThisRun = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM claims WHERE id = ANY($1::uuid[]) AND created_at >= $2`, stagedClaims.map((c) => c.claimId), runStartedAt))[0].n
  const ciRun = process.env.GITHUB_RUN_ID ? `CI run ${process.env.GITHUB_RUN_ID} attempt ${process.env.GITHUB_RUN_ATTEMPT ?? '?'} job ${process.env.GITHUB_JOB ?? '?'}` : 'a local run (no CI run id)'
  check(
    'T122',
    'First independent fresh CI run',
    /^A97-\d{13}$/.test(runId) && !earlierRuns.includes(runId) && fixturesOfThisRun === stagedClaims.length,
    `run ${runId} (${ciRun}) used only fixtures, members, attempts and message keys it created itself (${fixturesOfThisRun} of ${stagedClaims.length} Claims created in this run), distinct from ${earlierRuns.length} earlier run(s) in this checkout; each official run is its own CI job on a fresh runner and database, and the compare job (E1–E8) requires two of them`,
  )
  const headNow = git('rev-parse HEAD')
  const originHead = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a97Branch}`])
  const atThisHead = originHead === headNow && headNow === headAtStart
  const TRACKING = `${a97Branch}...origin/${a97Branch}`
  const trackingNow = git('status -sb').split(/\r?\n/)[0]
  const dirtyNow = git('status --porcelain').split(/\r?\n/).filter(Boolean)
  check(
    'T123',
    'Second independent fresh run, same HEAD',
    atThisHead && headNow.length === 40 && trackingNow === `## ${TRACKING}` && dirtyAtStart.length === 0 && dirtyNow.length === 0 && git('rev-parse origin/main') === originMain,
    `${trackingNow}; HEAD ${headNow.slice(0, 12)} ${atThisHead ? '=' : '≠'} origin/${a97Branch} from start to end; the tracked tree was clean at the start and is clean now (${dirtyNow.length} path(s)); origin/main unchanged — the second official run must report this same HEAD (E1–E8)`,
  )

  // The partial role's last use: removed now, because the nested suites each require that no SYNTHETIC_ role exists.
  await removeSyntheticRoles()
  const foreignSyntheticRoles = (await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_' } }, select: { code: true, createdAt: true } })).map((r) => `${r.code} (created ${r.createdAt.toISOString()})`)
  progress(foreignSyntheticRoles.length === 0 ? 'no SYNTHETIC_ role exists before the nested chain' : `SYNTHETIC_ role(s) left by another suite before the nested chain: ${foreignSyntheticRoles.join(', ')}`)
  await apiReady('the A9.6 and backward regression chain')
  const a96Chain = run(`npm run ${A96_SCRIPT}`)
  const a96Log = `a97-nested-a96-${runId}.log`
  writeFileSync(a96Log, a96Chain.output)
  await waitFor(databaseUp, 90_000)
  await apiReady('the checks after the regression chain')
  const a96Rows = suiteLines(a96Chain.output, 'A9.6')
  const a96Failing = a96Rows.filter((row) => row.verdict === 'FAIL').map((row) => row.id)
  const a96Summary = a96Chain.output.match(/\[A9\.6\] automated summary: (\d+)\/(\d+) PASS/)
  const a96Ran = a96Summary !== null && a96Rows.some((row) => row.id === 'T130') && !/\[A9\.6\] RUN ABORTED|\[A9\.6\] uncaught error|\[A9\.6\] INVALID RUN/.test(a96Chain.output)
  const a96Passing = a96Rows.filter((row) => row.verdict === 'PASS').length
  for (const text of a96Chain.output.split(/\r?\n/).filter((l) => /^\[A9\.6\] T\d{3} .* \.{3,} FAIL|RUN ABORTED|uncaught error|INVALID RUN/.test(l))) progress(`nested: ${text.slice(0, 300)}`)

  // A9.6 asserts facts about its own branch, and every suite it nests (A9.5 … A6.6 and the CRG paths) asserts facts about
  // its own: branch name and parity, allowlist, no new migration or table, its pushed HEAD, its PR. On A9.7 those
  // statements no longer hold by design, and each such failure propagates upward through every aggregate that nests it.
  // a97-nested.ts holds the written rule of every such suite and check (its category and the cause it names) and re-proves
  // that cause against THIS branch from the facts below. A failure with no rule is undocumented; a rule whose cause does
  // not hold here is unproved. Either fails T124 or T126, and no FAIL line is removed or relabelled.
  const a96Digests = new Map([...a96Chain.output.matchAll(/(a96-[a-z0-9-]+-A96-\d{13}\.log) ([0-9a-f]{64})/g)].map((m) => [m[1], m[2]]))
  const nested = nestedEntriesOf(a96Chain.output, (name) => (existsSync(name) ? readFileSync(name) : null), sha256Of)
  const liveTables = await dbTables()
  const referencing = async (targets: string[]) =>
    (
      await prisma.$queryRawUnsafe<{ t: string }[]>(
        `SELECT DISTINCT c.conrelid::regclass::text AS t FROM pg_constraint c WHERE c.contype = 'f' AND c.confrelid::regclass::text = ANY($1::text[]) AND NOT (c.conrelid::regclass::text = ANY($1::text[])) ORDER BY 1`,
        targets,
      )
    ).map((r) => r.t)
  const nestedFacts = branchFactsOf(
    { gitArgs, gitOk: (args) => spawnSync('git', args, { encoding: 'utf8' }).status === 0 },
    {
      branch: a97Branch,
      moduleDir: MODULE_DIR,
      harnessDir: HARNESS_DIR,
      migrationDir: MIGRATION_DIR,
      ownTables: [ENVELOPES, NORMS],
      priorTables: [INTENTS, OEVENTS, ATTEMPTS, TEVENTS],
      priorReferencers: [ATTEMPTS, TEVENTS],
      priorModuleDirs: [A95_DIR, A96_DIR],
      mergedPackages: {
        'A9.5': { branch: a95Branch, register: A95_REGISTER_DOC, migrationDir: A95_MIGRATION_DIR },
        'A9.6': { branch: a96Branch, register: A96_REGISTER_DOC, migrationDir: A96_MIGRATION_DIR },
      },
      a94Merge: A94_MERGE,
      modelPattern: /^ClaimsExchangeInbound(Envelope|Normalization)$/,
      contractAdded: `${MODULE_DIR}/inbound.types.ts:INBOUND_CONTRACT=${INBOUND_CONTRACT}`,
      appPattern: /claims-exchange-inbound\/inbound\.route\.ts|inboundAttemptRouter/,
      appLineCount: 2,
      ownPath,
      script: SCRIPT,
      permissions: PACKAGE.permissions,
      errors: PACKAGE.errors,
      auditActions: [AUDIT_ACTION],
      priorOwnerDirs: A9_OWNER_DIRS,
      // A9.2's service is read by its own route and by the approved consumers: the A9.3 service, the A9.4 and A9.5 owner
      // readers, and the A9.6 service (each through the A9.2 service, never its repository). A9.7 adds none.
      routeServiceConsumers: [
        'backend/src/modules/claims-exchange-route/route.route.ts',
        'backend/src/modules/exchange-intent/exchange-intent.service.ts',
        'backend/src/modules/dubai-claim-mapping/map.owner-readers.ts',
        `${A95_DIR}/outbox.owner-readers.ts`,
        `${A96_DIR}/transport.service.ts`,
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
      referencingPrior: await referencing([INTENTS, OEVENTS]),
      referencingTransport: await referencing([ATTEMPTS, TEVENTS]),
    },
    { headNow, atThisHead, cleanAtStart: dirtyAtStart.length === 0 },
  )
  const prover = createProver(nested.entries, nestedFacts)
  const verdictOf = (e: NestedEntry) => (e.rule === null ? 'UNCATEGORIZED' : prover.proved(e) ? 'proved' : 'NOT PROVED')
  const a96Top = nested.entries.filter((e) => e.full.length === 1)
  const a96Undocumented = a96Failing.filter((id) => !RULES['A9.6']?.[id])
  const a96Unproved = a96Top.filter((e) => verdictOf(e) !== 'proved').map((e) => e.id)
  const a96Substantive = a96Rows.filter((row) => !RULES['A9.6']?.[row.id])
  const failedBefore124 = state.failed
  check(
    'T124',
    'Isolated fixtures; nested chain complete',
    failedBefore124 === 0 && state.passed === 123 && a96Ran && a96Undocumented.length === 0 && a96Unproved.length === 0 && same(a96Top.map((e) => e.id), a96Failing) && Number(a96Summary?.[2]) === 130 &&
      Number(a96Summary?.[2]) - Number(a96Summary?.[1]) === a96Failing.length && a96Passing === 130 - a96Failing.length && a96Substantive.length > 0 && a96Substantive.every((row) => row.verdict === 'PASS') &&
      foreignSyntheticRoles.length === 0 && memoStartOk,
    !a96Ran
      ? 'the A9.6 suite did not complete'
      : a96Undocumented.length > 0
        ? `undocumented A9.6 failures: ${a96Undocumented.join(', ')}`
        : a96Unproved.length > 0
          ? `A9.6 failures whose cause is not re-proved on this branch: ${a96Unproved.join(', ')}`
          : `this run: ${state.passed} of the 123 checks before this one PASS, ${failedBefore124} FAIL, on fixtures of its own; the nested chain started with no SYNTHETIC_ role and ${memoDir === '' ? 'no memo folder (a local run)' : `an empty memo folder (at the start: ${memoAtStart.join(', ') || 'nothing'}, ${memoManifestAtStart.length} manifest row(s) of this call; head ${headAtStart.slice(0, 12)})`}; nested ${(a96Chain.output.match(/\[A9\.6\] automated summary: [^\n]*/) ?? ['no summary'])[0].replace('[A9.6] automated summary: ', 'A9.6 ')}: every one of its ${a96Substantive.length} checks outside its written rules PASS, and its ${a96Failing.length} failures (${a96Failing.join(', ') || 'none'}) are each a written branch, HEAD, scope or aggregate rule of A9.6 whose cause is re-proved on this branch; the second official run must show the same (E1–E8)`,
  )
  check(
    'T125',
    'Original nested regression logs retained',
    a96Ran && existsSync(a96Log) && sha256Of(readFileSync(a96Log)) === sha256Of(Buffer.from(a96Chain.output)) && nested.complete && nested.disagreeing.length === 0 && nested.compared > 0 && a96Digests.size >= 3,
    !nested.complete
      ? `a nested raw log was not named by its parent or did not match the digest its parent printed: ${nested.logs.filter((l) => !l.verified).map((l) => `${l.outer} ${l.name || '(none)'}`).join(', ')}`
      : nested.disagreeing.length > 0
        ? `nested lines a parent printed that are not in the child's log: ${nested.disagreeing.slice(0, 5).join(' | ')}`
        : `the A9.6 output is kept byte for byte in backend/${a96Log}; ${nested.logs.length} deeper raw logs (${nested.logs.map((l) => l.outer).join(', ')}) are each found through the digest their parent printed and match it; ${nested.compared} nested lines the parents printed each begin a line of the child's log`,
  )
  // The nested evidence: every original FAIL line of every level, verbatim, read from the raw log each parent ran and
  // judged, with its level, rule and re-proof; and every pg client warning in the nested logs, verbatim, with the suite in
  // whose output it appears (change 2.2, safeguard 2).
  const nestedEvidence = nested.entries
  const uncategorized = nestedEvidence.filter((e) => e.rule === null)
  const unproved = nestedEvidence.filter((e) => e.rule !== null && !prover.proved(e))
  const nestedTexts: { name: string; text: string }[] = [
    { name: a96Log, text: a96Chain.output },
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
  const evidenceLog = `a97-nested-evidence-${runId}.log`
  const proofKinds = [...new Set(nestedEvidence.flatMap((e) => e.rule?.proofs ?? []))].sort()
  const evidenceText = [
    `A9.7 — nested regression evidence, run ${runId} at HEAD ${headNow}`,
    'Every original FAIL line of every nested level, verbatim, with the written rule of its own suite and check (category BRANCH | HEAD | SCOPE | AGGREGATE, and the cause it names) and whether that cause was re-proved on this branch.',
    'A cut line (its parent kept 300 characters) is proved through the same check of the same suite printed in full in another chain.',
    '',
    '== raw logs, each found through the digest its parent printed',
    `A9.6 ${a96Log} (this suite's own capture)`,
    ...nested.logs.map((l) => `${l.outer} ${l.name || '(not named by its parent)'} ${l.sha256 || '-'} ${l.verified ? 'digest verified' : 'NOT VERIFIED'}`),
    `${nested.compared} nested lines printed by the parents each begin a line of the child's log; disagreeing: ${nested.disagreeing.length}${nested.disagreeing.length ? ` (${nested.disagreeing.slice(0, 5).join(' | ')})` : ''}`,
    '',
    '== what each proof re-proves on this branch',
    ...proofKinds.map((kind) => `${kind}: ${PROOF_TEXT[kind as keyof typeof PROOF_TEXT]}`),
    '',
    '== branch facts',
    ...Object.entries(nestedFacts.checks).map(([name, ok]) => `${name}: ${ok}`),
    `tables outside main's migrations: ${nestedFacts.offMainTables.join(', ') || 'none'}; changed paths: ${nestedFacts.changedPaths.length}; outside the A9.7 allowlist: ${nestedFacts.outOfScope.length}`,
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
  for (const id of a96Failing) if (RULES['A9.6']?.[id]) state.notApplicable += 1
  const categoryCounts = (['BRANCH', 'HEAD', 'SCOPE', 'AGGREGATE'] as const).map((c) => `${nestedEvidence.filter((e) => e.rule?.category === c).length} ${c}`).join(', ')
  const levels = new Set(nestedEvidence.map((e) => e.full[e.full.length - 1]))
  check(
    'T126',
    'Every nested FAIL classified with original line',
    a96Ran && nested.complete && a96Top.length === a96Failing.length && uncategorized.length === 0 && unproved.length === 0 && nestedEvidence.every((e) => evidenceText.includes(`[${e.rule?.category}] ${e.line}`)) &&
      unattributed.length === 0 && nestedWarnings.every((w) => evidenceText.includes(w.text)),
    uncategorized.length > 0
      ? `not a documented branch-only item of its level: ${uncategorized.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
      : unproved.length > 0
        ? `cause not re-proved on this branch: ${unproved.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
        : unattributed.length > 0
          ? `pg client warnings in the nested logs with no originating suite: ${unattributed.map((w) => `${w.name}:${w.line}`).join(', ').slice(0, 300)}`
          : `all ${nestedEvidence.length} original nested FAIL lines of ${levels.size} levels (A9.6 ${a96Top.length}; ${nestedEvidence.filter((e) => e.cut).length} cut by their parent) are kept verbatim in backend/${evidenceLog}; each is a written rule of its own suite and check (${categoryCounts}) whose cause is re-proved on this branch; ${nestedWarnings.length} inherited pg client warning(s) in the nested logs are kept verbatim there with their originating suite (${[...new Set(nestedWarnings.map((w) => w.origin))].join(', ') || 'none'}) and evidence`,
  )
  const registerLog = `a97-evidence-register-${runId}.log`
  const verdictRecord = state.printed.filter((line) => /^\[A9\.7\] T\d{3} /.test(line)).map((line) => `${line.match(/T\d{3}/)?.[0]} ${/ \.{3,} PASS/.test(line) ? 'PASS' : 'FAIL'}`)
  const verdictSha = sha256Of(Buffer.from(verdictRecord.join('\n'), 'utf8'))
  const ownLogs = [a96Log, evidenceLog, warningLog]
  const sources = [
    ...ownLogs.map((name) => ({ name, by: 'A9.7', expected: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' })),
    ...[...a96Digests.entries()].map(([name, sha]) => ({ name, by: 'A9.6', expected: sha })),
  ]
  const evidenceSources = sources.map((s) => ({ ...s, actual: existsSync(s.name) ? sha256Of(readFileSync(s.name)) : 'MISSING' }))
  const registerText = [
    `A9.7 — evidence source register, run ${runId} at HEAD ${headNow} (branch ${a97Branch}, tree ${treeOf(headNow)})`,
    `contract ${INBOUND_CONTRACT}; register ${REGISTER_DOC} SHA-256 ${sha256Of(Buffer.from(registerAtHead, 'utf8'))}; fixture manifest ${PINNED_MANIFEST_SHA256}`,
    `verdicts T001–T${String(verdictRecord.length).padStart(3, '0')}: ${verdictRecord.filter((v) => v.endsWith('PASS')).length} PASS, ${verdictRecord.filter((v) => v.endsWith('FAIL')).length} FAIL; SHA-256 ${verdictSha}`,
    `server log ${serverLogPath ?? 'NOT FOUND'}; ${ciRun}`,
    ...evidenceSources.map((s) => `${s.name}\tproduced by ${s.by}\tSHA-256 ${s.actual}${s.actual === s.expected ? '' : ` (expected ${s.expected})`}`),
    '',
  ].join('\n')
  writeFileSync(registerLog, registerText)
  const ownDigests = [...ownLogs, registerLog].map((name) => ({ name, sha: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' }))
  check(
    'T127',
    'SHA-256 manifest verifies every evidence file',
    ownDigests.every((d) => d.sha !== 'MISSING') && sha256Of(Buffer.from(a96Chain.output)) === ownDigests[0].sha && sha256Of(Buffer.from(evidenceText)) === ownDigests[1].sha && sha256Of(Buffer.from(registerText)) === ownDigests[3].sha &&
      evidenceSources.every((s) => s.actual === s.expected && s.actual !== 'MISSING') && a96Digests.size >= 3 && evidenceSources.every((s) => registerText.includes(s.name)),
    `${ownDigests.map((d) => `backend/${d.name} ${d.sha}`).join('; ')}; each re-read from disk equals what this run wrote; all ${evidenceSources.length - ownLogs.length} logs A9.6 named with a digest are kept and match it; backend/${registerLog} lists all ${evidenceSources.length} sources`,
  )
  check(
    'T128',
    'E1–E8 cross-run comparison PASS',
    state.failed === 0 && verdictRecord.length === 126 && same(verdictRecord.map((v) => v.slice(0, 4)), expectedIds(126)) && verdictRecord.every((v) => v.endsWith('PASS')) && registerText.includes(verdictSha) && registerText.includes(headNow) && atThisHead,
    `this run's comparable record is written to backend/${registerLog}: HEAD ${headNow.slice(0, 12)}, tree, contract, the register and manifest digests and the verdict vector of T001–T126, written before T127 verifies that record's own digest (${verdictRecord.filter((v) => v.endsWith('PASS')).length} of ${verdictRecord.length} PASS; T127 ${state.failed === 0 ? 'PASS' : 'see above'}, SHA-256 ${verdictSha.slice(0, 12)}…); the CI compare job (E1–E8) compares it with the second official run's and requires 0 divergent verdicts`,
  )
  const finalAnswers = allEvidence()
  const boundaryStatements = ['Live ingestion (gates I1–I8 of the package) needs a separate approved contract. It is never an environment flag.']
  const aobsFinal = await viewNow(AOBS)
  check(
    'T129',
    'Live ingress rights and status stay NOT_ESTABLISHED',
    finalAnswers.length > 50 && finalAnswers.every((e) => e.externalReceiptAuthority === NOT_ESTABLISHED && e.claimAdjudication === NOT_ESTABLISHED && e.paymentStatus === NOT_ESTABLISHED && e.transportAuthorized === false && e.sourceAuthority === 'CONTROLLED_SYNTHETIC') &&
      boundaryStatements.every((s) => registerFlat.includes(s)) && aobsFinal?.externalReceiptStatus === 'NOT_ESTABLISHED' && aobsFinal?.transportAuthorized === false && FIXTURE_SOURCE_ID.length > 0 && envReads.length === 1,
    `every one of the ${finalAnswers.length} A9.7 answers names sourceAuthority CONTROLLED_SYNTHETIC, externalReceiptAuthority, claimAdjudication and paymentStatus ${NOT_ESTABLISHED} and transportAuthorized false; the A9.6 attempt still reads externalReceiptStatus ${aobsFinal?.externalReceiptStatus}; the only source is the pinned synthetic fixture ${FIXTURE_SOURCE_ID}; the register keeps live ingestion behind a separate approved contract`,
  )
  const merged = gitOk(`merge-base --is-ancestor ${headNow} origin/main`)
  const branchMerges = gitArgs(['rev-list', '--merges', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)
  // T130: the pull request itself is proved, never assumed. GitHub's REST API must list exactly one open, non-draft,
  // unmerged PR from this branch into main of this repository whose head is this run's exact pushed HEAD, and
  // refs/pull/<n>/head on origin must agree. With no open PR the check FAILs as PENDING (a pre-PR execution claims no
  // PR); an unreadable API FAILs as NOT VERIFIED. This lookup is the harness's only non-loopback connection and is made
  // after T110 has judged this process's connections.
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
    const query = `state=open&head=${encodeURIComponent(`${PR_REPO.split('/')[0]}:${a97Branch}`)}&per_page=100`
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
        pull.head.ref === a97Branch && pull.head.repo?.full_name === PR_REPO ? '' : `head branch ${pull.head.repo?.full_name ?? '?'}:${pull.head.ref}`,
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
        ? `PR submission PENDING: GitHub lists no open pull request from ${a97Branch}; this is a pre-PR execution and claims no PR`
        : openPulls.length > 1
          ? `more than one open pull request from ${a97Branch}: ${openPulls.map((p) => `#${p.number}`).join(', ')}`
          : pullMismatches.length > 0
            ? `open PR #${pull?.number} does not match: ${pullMismatches.join('; ')}`
            : `open PR #${pull?.number} (not draft, unmerged) from ${a97Branch} into main of ${PR_REPO}; its head ${headNow.slice(0, 12)} is this run's exact pushed HEAD, per the API and refs/pull/${pull?.number}/head`
  check(
    'T130',
    'PR with exact SHAs; no author self-merge',
    pullVerified && branchMerges.length === 0 && !merged && dirtyNow.length === 0 && registerFlat.includes('R-A95-1 and A10-RISK-01 remain OPEN. Self-merge is prohibited.'),
    `${pullStatus} (API read ${tokenUsed ? "with the CI job's read-only token" : 'anonymously'}); tree ${treeOf(headNow).slice(0, 12)}; this branch holds no merge commit and HEAD is not yet on main (${merged ? 'MERGED' : 'unmerged'}): it is never merged by its author; the register keeps R-A95-1 and A10-RISK-01 OPEN; formal owner acceptance is separate from this output`,
  )

  say(`\n[${TAG}] run ${runId} — HEAD ${git('rev-parse HEAD')}`)
  if (state.failures.length > 0) {
    say(`[${TAG}] ${state.failures.length} FAILED:`)
    for (const failure of state.failures) say(`          ${failure}`)
  }
  if (state.notApplicable > 0) say(`[${TAG}] ${state.notApplicable} nested item(s) reported N/A with an explicit reason (never a substantive check)`)
  say(`[${TAG}] automated summary: ${state.passed}/${state.passed + state.failed} PASS`)
  say(state.failed === 0 && state.passed === 130 ? `[${TAG}] A9.7 ENGINEERING ACCEPTANCE COMPLETE (engineering only; synthetic inbound evidence is never a payer receipt, adjudication or payment)` : `[${TAG}] A9.7 FINAL FAIL`)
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
  .finally(() => Promise.all([prisma.$disconnect(), disconnectInboundWriter()]))
