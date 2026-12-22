import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DriverAdapterError } from '@prisma/driver-adapter-utils'
import { Client } from 'pg'
import { Prisma } from '../../../generated/prisma/client.ts'
import { prisma } from '../../shared/database/prisma.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { auth } from '../../shared/auth/auth.ts'
import { formatDateOnly } from '../../shared/rules/date-only.ts'
import { withReadSnapshot } from '../../shared/database/read-snapshot.ts'
import { callApi, extractCookieHeader } from '../a1-foundation/integration.http.ts'
import { recordValidationRunInTransaction } from '../../modules/validation-run/validation-run.recorder.ts'
import { getOutboxIntentOf } from '../../modules/claims-exchange-outbox/outbox.service.ts'
import { OUTBOX_CONTRACT } from '../../modules/claims-exchange-outbox/outbox.types.ts'
import { getTransportAttemptOf } from '../../modules/claims-exchange-transport/transport.service.ts'
import { TRANSPORT_CONTRACT, syntheticFixtureIds } from '../../modules/claims-exchange-transport/transport.types.ts'
import { ingestSyntheticInboundFixture, listInboundSignalsForAttemptOf } from '../../modules/claims-exchange-inbound/inbound.service.ts'
import { disconnectInboundWriter } from '../../modules/claims-exchange-inbound/inbound.repository.ts'
import { FIXTURE_SOURCE_ID, PINNED_MANIFEST_SHA256, envelopeFromTemplate } from '../../modules/claims-exchange-inbound/inbound.fixture.ts'
import { CONTENT_ENCODING, INBOUND_CONTRACT, INBOUND_EVIDENCE_DTO_KEYS, type InboundEvidenceDto, type InboundSignal, type IngestScope } from '../../modules/claims-exchange-inbound/inbound.types.ts'
import {
  evaluateEventOf,
  evaluateOpeningOf,
  getReconciliationCase,
  getReconciliationCaseOf,
  openReconciliationCase,
  recordReconciliationEvent,
} from '../../modules/claims-exchange-reconciliation/reconciliation.service.ts'
import { disconnectReconciliationWriter, findCaseEvents, reconciliationWriter } from '../../modules/claims-exchange-reconciliation/reconciliation.repository.ts'
import { classifyEvidence, openReasonOf } from '../../modules/claims-exchange-reconciliation/reconciliation.policy.ts'
import { nextCaseState, reasonFits, reduceCase, type ReducibleCaseEvent } from '../../modules/claims-exchange-reconciliation/reconciliation.reducer.ts'
import { assembleCheckpoint, identityMismatch, scopeOfAttempt, snapshotSha256, type BoundSignal, type EvidencePageSource, type SnapshotSource } from '../../modules/claims-exchange-reconciliation/reconciliation.snapshot.ts'
import {
  MAX_CHECKPOINT_PAGES,
  MESSAGES,
  NOT_ESTABLISHED,
  OPEN_PERMISSION,
  READ_PERMISSION,
  RECONCILIATION_VIEW_KEYS,
  RECONCILIATION_WRITER_ROLE,
  RECON_CONTRACT,
  RECORD_PERMISSION,
  SNAPSHOT_DOMAIN,
  caseEventCodes,
  caseStates,
  closeReasons,
  evidenceCategories,
  holdReasons,
  openReasons,
  type CaseEventCode,
  type CaseState,
} from '../../modules/claims-exchange-reconciliation/reconciliation.types.ts'
import { resendRequestCodes } from '../../modules/claims-exchange-reconciliation/reconciliation.validation.ts'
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
  countAt,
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
  sha256Of,
  stable,
  suiteLines,
} from './a98-support.ts'
import { RULES, PROOF_TEXT, branchFactsOf, createProver, levelKey, nestedEntriesOf, type NestedEntry } from './a98-nested.ts'

// A9.8 — focused acceptance for Exchange Reconciliation (A9-RECONCILIATION-1: the build package with Decision Record v3,
// corrections C1–C3 and the head developer's implementation choices; T001–T130 with the register's changed assertions).
//
// Every facility, regulatory profile, clinician, assignment, payer, contract, tariff, code, patient, Encounter, Claim,
// line, diagnosis, pricing run, assessment, approval, freeze and lifecycle event is created through its accepted owner
// route by synthetic members of two synthetic organizations; every A9.1 configuration through the A9.1 routes; every
// A9.5 intent and hold through the A9.5 routes; every A9.6 attempt, BEGIN and outcome through the A9.6 routes; every A9.7
// envelope through A9.7's internal staging call with its pinned fixture templates. The READY_FOR_REVIEW validation runs
// are recorded through the A5.7 recorder, exactly as the merged A9.7 acceptance records them.
//
// Owner states no route can produce (a corrupt history, a broken identity, an abandoned attempt) are planted only inside
// a transaction that is ALWAYS rolled back (session_replication_role = replica for the planting, restored to origin
// before anything is judged) and judged there by the code that judges a real request. Direct SQL against the two A9.8
// tables also runs only inside such a transaction, on the writer's own connection or on the application login's. Nothing
// in this suite connects to, tests against or sends anything to any external system.

const { state, say, check, section, progress } = createReporter()

const runId = `A98-${Date.now()}`
const runToken = runId.toLowerCase().replace(/[^a-z0-9]/g, '')
const baseUrl = process.env.A1_IT_BASE_URL as string
const adminEmail = process.env.A1_IT_ADMIN_EMAIL as string
const adminPassword = process.env.A1_IT_ADMIN_PASSWORD as string
const org = process.env.A1_IT_ORGANIZATION_ID as string
const otherOrg = process.env.A1_IT_OTHER_ORGANIZATION_ID as string
const dbContainer = process.env.A3_IT_DB_CONTAINER ?? 'sbn-billing-db-1'
const a98Branch = 'feature/a9-8-exchange-reconciliation'
const a97Branch = 'feature/a9-7-inbound-evidence'
const a96Branch = 'feature/a9-6-transport-attempt'
const a95Branch = 'feature/a9-5-outbox-intent'
// The accepted merges this branch stands on, as the start gate and the register record them.
const A97_MERGE = 'f957c24c77560992e682f1b53209a4cf94b2c2bb'
const A97_ACCEPTED_HEAD = 'd35a8ac42921dffade7059de72db53211198fbc2'
const A96_MERGE = '6d26b8bd85b5f08e8924f84989e882b6924ee66e'
const A95_MERGE = 'aa8aed866305643ec454a5b161cdaf07673b794b'
const A94_MERGE = '762683a3b487dcc5a8ce978aaec54e7f4dba6779'
const A93_MERGE = '17146fd1890bfba20b0d893b68ea7df4276f6937'
const A92_MERGE = '6445566ad0872136c79340af5584d662541da41f'
const A91_MERGE = '5cd1bc2cd046dcec8123dae037e8a0f977acf3c0'
const MISSING = '11111111-1111-4111-8111-111111111111'
const MODULE_DIR = 'backend/src/modules/claims-exchange-reconciliation'
const HARNESS_DIR = 'backend/src/integration/a9-exchange-reconciliation'
const REGISTER_DOC = 'docs/A9_Reconciliation_Contract.md'
const A97_REGISTER_DOC = 'docs/A9_Inbound_Evidence_Contract.md'
const A96_REGISTER_DOC = 'docs/A9_Transport_Attempt_Contract.md'
const A95_REGISTER_DOC = 'docs/A9_Outbox_and_Dispatch_Governance.md'
const A97_MIGRATION_DIR = 'backend/prisma/migrations/20261218090000_a9_7_claims_exchange_inbound'
const A96_MIGRATION_DIR = 'backend/prisma/migrations/20261215090000_a9_6_claims_exchange_transport'
const A95_MIGRATION_DIR = 'backend/prisma/migrations/20261213090000_a9_5_claims_exchange_outbox'
// C3 — the administrator's provisioning and verification of the reconciliation writer login.
const PROVISION_SCRIPT = 'backend/src/scripts/provision-claims-reconciliation-writer.ts'
const PROVISION_COMMAND = 'node --env-file=.env src/scripts/provision-claims-reconciliation-writer.ts'
// Implementation choice 14: the CI provisioning change travels in this branch, confined to this one workflow file.
const CI_WORKFLOW = '.github/workflows/regression.yml'
const MIGRATION_NAME = '20261222090000_a9_8_claims_exchange_reconciliation'
const MIGRATION_DIR = `backend/prisma/migrations/${MIGRATION_NAME}`
const MIGRATION_FILE = `${MIGRATION_DIR}/migration.sql`
const SCRIPT = 'test:a9:exchange-reconciliation'
const SCRIPT_COMMAND = 'node --env-file=.env src/integration/a9-exchange-reconciliation/a9-exchange-reconciliation.integration.ts'
const A97_SCRIPT = 'test:a9:inbound-evidence'
const UNIT_TESTS = ['reconciliation.reducer.test.ts', 'reconciliation.snapshot.test.ts', 'reconciliation.validation.test.ts'].map((f) => `${MODULE_DIR}/${f}`)
const MODULE_FILES = [
  ...['types', 'policy', 'reducer', 'snapshot', 'validation', 'repository', 'service', 'route'].map((f) => `${MODULE_DIR}/reconciliation.${f}.ts`),
  ...UNIT_TESTS,
]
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
const A97_DIR = 'backend/src/modules/claims-exchange-inbound'
const A9_OWNER_DIRS = [...A9_PROFILE_ROUTE_DIRS, A93_DIR, A94_DIR, A95_DIR, A96_DIR, A97_DIR]
const CASES = 'claims_exchange_reconciliation_cases'
const CEVENTS = 'claims_exchange_reconciliation_events'
const ENVELOPES = 'claims_exchange_inbound_envelopes'
const NORMS = 'claims_exchange_inbound_normalizations'
const ATTEMPTS = 'claims_exchange_transport_attempts'
const TEVENTS = 'claims_exchange_transport_events'
const INTENTS = 'claims_exchange_outbox_intents'
const OEVENTS = 'claims_exchange_outbox_events'
const AUDIT_ACTION = 'claims_exchange_reconciliation.recorded'
const INBOUND_AUDIT_ACTION = 'claims_exchange_inbound.recorded'
const TRANSPORT_AUDIT_ACTION = 'claims_exchange_transport.recorded'
const SYNTHETIC_ROUTE = 'CONTROLLED_SYNTHETIC'
const SYN_KEY = { routeType: SYNTHETIC_ROUTE, environment: 'SYNTHETIC' }
const SERVICE_DATE = '2026-06-15'
const NOT_COMMITTED = 'A98_ROLLED_BACK'
const LOST = 'Connection terminated unexpectedly'
const [OBSERVED, TIMEOUT, WRONG_CORRELATION, ABORT_AFTER_BEGIN] = syntheticFixtureIds
// The accepted owner files A9.8 reads through, pinned at the A9.7 merge (register, dependency table).
const PINNED_BLOBS: Record<string, string> = {
  [`${A95_DIR}/outbox.service.ts`]: '003b651e466d',
  [`${A95_DIR}/outbox.types.ts`]: '83cfab83c598',
  [`${A96_DIR}/transport.service.ts`]: '88a9338465a6',
  [`${A96_DIR}/transport.types.ts`]: '410427272b69',
  [`${A96_DIR}/transport.repository.ts`]: '51160f1bf708',
  [`${A97_DIR}/inbound.service.ts`]: 'd53f3e3303fe',
  [`${A97_DIR}/inbound.types.ts`]: 'e96b2d8ec34c',
  [`${A97_MIGRATION_DIR}/migration.sql`]: 'a3f90efea752',
}
// The package's vocabulary with the register's changes, copied here from the register so that the code is judged
// against it.
const PACKAGE = {
  events: ['OPEN_CASE', 'RECORD_SNAPSHOT', 'PLACE_HUMAN_HOLD', 'RELEASE_HUMAN_HOLD', 'CLOSE_UNRESOLVED', 'REOPEN_NEW_EVIDENCE'],
  states: ['OPEN', 'HUMAN_HOLD', 'CLOSED_UNRESOLVED'],
  openReasons: ['INVOCATION_UNKNOWN', 'REFERRED_UNRESOLVED', 'MIXED_SYNTHETIC_SIGNALS'],
  holdReasons: ['SOURCE_CONFLICT', 'PENDING_INVESTIGATION', 'OPERATOR_DIRECTION'],
  closeReasons: ['NO_EXTERNAL_PROOF', 'PENDING_FUTURE_PROVIDER_CHECK', 'OPERATOR_DIRECTION'],
  categories: ['NO_BOUND_SIGNAL', 'UNMAPPED_BOUND_ONLY', 'ONE_BOUND_SIGNAL', 'MULTIPLE_BOUND_SIGNALS', 'MIXED_BOUND_SIGNALS'],
  signals: ['RECEIPT_OBSERVED', 'FORMAT_REJECTION_OBSERVED', 'BUSINESS_REJECTION_OBSERVED', 'PROCESSING_PENDING_OBSERVED', 'UNMAPPED_SIGNAL'],
  permissions: ['claimsReconciliation.open', 'claimsReconciliation.record', 'claimsReconciliation.read'],
  errors: ['NOT_UNCERTAIN', 'PREDECESSOR_MISMATCH', 'TRANSITION_REFUSED', 'RETRY_NOT_AUTHORIZED', 'EVIDENCE_INCOMPLETE', 'CONFLICT', 'INTEGRITY', 'UNAVAILABLE'].map((c) => `CLAIMS_RECONCILIATION_${c}`),
  viewKeys: [
    'contractVersion', 'caseId', 'attemptId', 'outboxIntentId', 'submissionId', 'claimId', 'organizationId', 'facilityId', 'routeType', 'environment', 'caseState', 'openReason', 'evidenceCategory',
    'boundSignalCount', 'knownSignalCount', 'unmappedBoundCount', 'sourceSnapshotSha256', 'evidenceChanged', 'lastEventId', 'lastSequence', 'events', 'openedAt', 'retryAuthorized', 'externalOutcome',
    'payerDecision', 'paymentStatus', 'evaluatedAt',
  ],
  eventKeys: [
    'eventId', 'sequence', 'eventCode', 'reasonCode', 'priorEventId', 'sourceSnapshotSha256', 'sourceAttemptEventId', 'sourceAttemptSequence', 'boundSignalCount', 'unmappedBoundCount', 'actorUserId',
    'recordedAt',
  ],
  journalKeys: [
    'caseId', 'eventId', 'attemptId', 'outboxIntentId', 'submissionId', 'eventCode', 'reasonCode', 'sequence', 'sourceSnapshotSha256', 'sourceAttemptEventId', 'sourceAttemptSequence', 'boundSignalCount',
    'unmappedBoundCount', 'contractVersion', 'retryAuthorized', 'externalOutcome',
  ],
  // The 16 keys of A9.7's answer A9.8 reads (T010).
  inboundKeys: [
    'contractVersion', 'envelopeId', 'attemptId', 'fixtureSourceId', 'fixtureMessageId', 'envelopeSha256', 'correlation', 'signal', 'signalReason', 'quarantineReason', 'sourceAuthority',
    'externalReceiptAuthority', 'claimAdjudication', 'paymentStatus', 'transportAuthorized', 'recordedAt',
  ],
  caseColumns: ['id', 'contract_version', 'organization_id', 'facility_id', 'attempt_id', 'outbox_intent_id', 'claim_id', 'submission_id', 'route_type', 'environment', 'opened_by_membership_id', 'opened_at'],
  eventColumns: [
    'id', 'case_id', 'organization_id', 'sequence', 'prior_event_id', 'event_code', 'reason_code', 'source_snapshot_sha256', 'source_attempt_event_id', 'source_attempt_sequence', 'bound_signal_count',
    'unmapped_bound_count', 'actor_user_id', 'actor_membership_id', 'contract_version', 'recorded_at',
  ],
  routes: ['POST /:attemptId/reconciliation-cases', 'GET /:attemptId/reconciliation-cases', 'POST /:caseId/events', 'GET /:caseId', 'GET /:facilityId/reconciliation-queue'],
}

async function main() {
  for (const [key, value] of Object.entries({ baseUrl, adminEmail, adminPassword, org, otherOrg })) if (!value) throw new Error(`missing integration env for ${key}`)
  // Every pg client warning this process sees is kept with the phase that produced it (T121).
  const driverWarnings: { phase: string; message: string }[] = []
  let warningPhase = 'setup'
  process.on('warning', (warning) => {
    if (/Calling client\.query\(\) when the client is already executing a query/.test(warning.message)) driverWarnings.push({ phase: warningPhase, message: warning.message })
  })

  const headAtStart = git('rev-parse HEAD')
  // T119: the nested memo folder the CI workflow gives this run (SBN_MEMO_DIR), as it stands before any nested call: only
  // the workflow's head.txt and, at most, the manifest row of this top-level call itself. A local run has no memo folder.
  const memoDir = process.env.SBN_MEMO_DIR ?? ''
  const memoAtStart = memoDir !== '' && existsSync(memoDir) ? readdirSync(memoDir) : []
  const memoManifestAtStart = memoDir !== '' && existsSync(resolve(memoDir, 'manifest.tsv')) ? readFileSync(resolve(memoDir, 'manifest.tsv'), 'utf8').split(/\r?\n/).filter(Boolean) : []
  const memoStartOk =
    memoDir === '' ||
    (memoAtStart.every((name) => name === 'head.txt' || name === 'manifest.tsv') && memoManifestAtStart.every((line) => line.includes(SCRIPT)) && readFileSync(resolve(memoDir, 'head.txt'), 'utf8').trim() === headAtStart)
  say(`[${TAG}] A9.8 exchange reconciliation (${RECON_CONTRACT}) — run ${runId}`)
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
    for (const role of await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_A98_' } }, select: { id: true } })) {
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

  // Preservation (T111–T118): every table but the auth runtime's own, digested before this suite writes
  // anything. At the end, the rows older than this cutoff (by the table's creation or recording timestamp) must hash
  // exactly as they did: rows this run adds through the owner routes are new rows, never changes. A table without such a
  // timestamp keeps every starting row hash. The two A9.8 tables are included: their earlier rows are evidence too.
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
    if (/^claims_exchange_reconciliation_/.test(t)) return 'A98'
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
    'patients', 'encounters', 'audit_events', 'claims', 'claims_exchange_profile_versions', 'claims_exchange_profile_events', INTENTS, OEVENTS, ATTEMPTS, TEVENTS, ENVELOPES, NORMS, CASES, CEVENTS, '_prisma_migrations',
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
  // Every A9.8 response body of the run is kept, so the privacy checks can search all of them.
  const reconBodies: { method: string; path: string; status: number; body: any }[] = []
  const api = async (method: string, path: string, body?: unknown, who: Who = asAdmin) => {
    const res = await httpCall(path, who(body === undefined ? { method } : { method, body: JSON.stringify(body) }))
    if (res.status >= 500) {
      if (outageWindow) explainedServerErrors += 1
      else serverErrors += 1
    }
    if (/reconciliation/.test(path)) reconBodies.push({ method, path, status: res.status, body: res.body })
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
    return /\bat [\w.$<>]+ \(|\.ts:\d+:\d+|prisma|SELECT |INSERT |constraint|trigger|sqlstate|55P03|40001/i.test(text) || /claims_exchange_(reconciliation|inbound|transport|outbox)_|sbn_claims_(reconciliation|inbound|transport|outbox)_writer/.test(text)
  }

  // Synthetic users: Better Auth's own server-side user and credential creation, then a membership.
  const authContext = await auth.$context
  const roleId = async (code: string) => (await prisma.role.findUniqueOrThrow({ where: { code }, select: { id: true } })).id
  const adminRoleId = await roleId('ORG_ADMIN')
  const viewerRoleId = await roleId('ORG_VIEWER')
  type Member = { id: string; email: string; membershipId: string; who: Who; cookie: string }
  const provisionMember = async (label: string, organizationId = org, role: string | null = adminRoleId): Promise<Member> => {
    const email = `${runToken}-${label}@reconciliation.sbn.test`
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
  // inbound fixtures; RA and RB open and act on reconciliation cases; V is a Viewer; NR has no role; PT holds a synthetic
  // role this run narrows permission by permission; O is the other tenant's Admin (and its operator).
  const REG = await provisionMember('reg')
  const REV = await provisionMember('rev')
  const B = await provisionMember('b')
  const OR = await provisionMember('outbox-registrar')
  const TA = await provisionMember('transport-a')
  const IA = await provisionMember('inbound-operator')
  const RA = await provisionMember('reconciler-a')
  const RB = await provisionMember('reconciler-b')
  const V = await provisionMember('viewer', org, viewerRoleId)
  const NR = await provisionMember('norole', org, null)
  const PT = await provisionMember('partial', org, null)
  const O = await provisionMember('o', otherOrg)
  const partialRole = await prisma.role.create({ data: { code: `SYNTHETIC_A98_${runToken.toUpperCase()}`, name: `Synthetic A9.8 partial role ${runId}` } })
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
  section('Fixtures through the A2, A9.1, A4, A5, A6, A9.5 and A9.6 owner routes: two DHA facilities with synthetic A9.1 configurations, released Claims, their STAGED_SYNTHETIC A9.5 intents and A9.6 attempts in every state A9.8 judges, the A9.7 evidence bound to them, and a facility of the other tenant')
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
  // FS: the main facility; F2: a second facility of the same organization (SCOPE_MISMATCH, T046); FO: a facility
  // of the other organization (T012, T017, T046), created by its own Admin.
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
  // with the module that raised it (T121).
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
  const attemptIn = async (label: string, facility: Facility, fixtureId: string | null) => {
    const s = await staged(label, facility)
    const prepared = must(`${label} prepare`, await prepareHttp(s.intentId))
    if (fixtureId === null) return { staged: s, view: prepared }
    const invoked = await invokeHttp(prepared, fixtureId)
    if (invoked.status !== 201) throw new Error(`fixture ${label}: the A9.6 invocation answered ${invoked.status} ${errorCode(invoked.body) ?? ''}`)
    return { staged: s, view: invoked.body }
  }

  // The A9.6 attempts A9.8 judges, one or more per state, all through the A9.6 routes, and AHD, whose own A9.6 and A9.5
  // heads are moved one by one through the owner routes while its checkpoint is evaluated (T043, T044).
  warningPhase = 'fixtures: A9.6 attempts'
  const AUNK = await attemptIn('AUNK abort after BEGIN', FS, ABORT_AFTER_BEGIN) // INVOCATION_UNKNOWN: the main case
  const AUM = await attemptIn('AUM unknown, unmapped only', FS, ABORT_AFTER_BEGIN)
  const ATO = await attemptIn('ATO synthetic timeout', FS, TIMEOUT) // REFERRED_UNRESOLVED
  const AWC = await attemptIn('AWC wrong correlation', FS, WRONG_CORRELATION) // REFERRED_UNRESOLVED
  const AUR = await attemptIn('AUR referred, unmapped only', FS, TIMEOUT)
  const AMIX = await attemptIn('AMIX mixed signals', FS, OBSERVED) // SYNTHETIC_OBSERVED
  const AOBS = await attemptIn('AOBS no signal', FS, OBSERVED)
  const AONE = await attemptIn('AONE one known and one unmapped', FS, OBSERVED)
  const AMUL = await attemptIn('AMUL two receipts and one unmapped', FS, OBSERVED)
  const AUO = await attemptIn('AUO observed, unmapped only', FS, OBSERVED)
  const APREP = await attemptIn('APREP prepared, never begun', FS, null) // PREPARED
  const ACON = await attemptIn('ACON faults and concurrency', FS, ABORT_AFTER_BEGIN)
  const AEV = await attemptIn('AEV transitions', FS, ABORT_AFTER_BEGIN)
  const AFLT = await attemptIn('AFLT opening faults', FS, ABORT_AFTER_BEGIN)
  const ARACE = await attemptIn('ARACE opening race', FS, ABORT_AFTER_BEGIN)
  const ABULK = await attemptIn('ABULK 250 records', FS, TIMEOUT)
  const AF2 = await attemptIn('AF2 second facility', F2, ABORT_AFTER_BEGIN)
  const AHD = await attemptIn('AHD moving owner heads', FS, null)
  const idOf = (a: { view: any }) => a.view.attemptId as string
  const attempts = { AUNK, AUM, ATO, AWC, AUR, AMIX, AOBS, AONE, AMUL, AUO, APREP, ACON, AEV, AFLT, ARACE, ABULK, AF2, AHD }
  const expectedStates: Record<string, string> = {
    AUNK: 'INVOCATION_UNKNOWN', AUM: 'INVOCATION_UNKNOWN', ATO: 'REFERRED_UNRESOLVED', AWC: 'REFERRED_UNRESOLVED', AUR: 'REFERRED_UNRESOLVED', AMIX: 'SYNTHETIC_OBSERVED', AOBS: 'SYNTHETIC_OBSERVED',
    AONE: 'SYNTHETIC_OBSERVED', AMUL: 'SYNTHETIC_OBSERVED', AUO: 'SYNTHETIC_OBSERVED', APREP: 'PREPARED', ACON: 'INVOCATION_UNKNOWN', AEV: 'INVOCATION_UNKNOWN', AFLT: 'INVOCATION_UNKNOWN',
    ARACE: 'INVOCATION_UNKNOWN', ABULK: 'REFERRED_UNRESOLVED', AF2: 'INVOCATION_UNKNOWN', AHD: 'PREPARED',
  }
  for (const [label, a] of Object.entries(attempts)) if (a.view.state !== expectedStates[label]) throw new Error(`fixture ${label}: the A9.6 attempt is ${a.view.state}, not ${expectedStates[label]}`)
  const stagedClaims = Object.values(attempts).map((a) => a.staged)

  // The complete checkpoint of an attempt in any state, assembled by the service's own function from the owners' readers
  // on one snapshot, with the page requests it made.
  const checkpointNow = async (attemptId: string, db?: DbClient) =>
    withReadSnapshot(
      db,
      async (tx) => {
        const read = await getTransportAttemptOf(attemptId, tx)
        if (!read.ok) throw new Error(`checkpoint of ${attemptId}: attempt ${read.code}`)
        const intent = await getOutboxIntentOf(read.value.outboxIntentId, tx)
        if (!intent.ok) throw new Error(`checkpoint of ${attemptId}: intent ${intent.code}`)
        const pages: number[] = []
        const result = await assembleCheckpoint(scopeOfAttempt(read.value), read.value, intent.value, async (page) => {
          const answer = await listInboundSignalsForAttemptOf(attemptId, tx, page)
          if (answer.ok) pages.push(answer.value.items.length)
          return answer
        })
        if (!result.ok) throw new Error(`checkpoint of ${attemptId}: ${result.code}/${result.check}`)
        return { ...result.value, pages }
      },
      { timeoutMs: 60_000 },
    )
  // The same facts read by plain SQL from the owners' rows, ordered by the database's own uuid order, and hashed here:
  // nothing of A9.8's code takes part (T041, T048).
  type Facts = { o: string; f: string; a: string; i: string; oe: string; os: number; ae: string; an: number; signals: [string, string, string, string][] }
  const ownerFacts = async (attemptId: string, db: DbClient = prisma) =>
    (
      await db.$queryRawUnsafe<Facts[]>(
        `SELECT t.organization_id::text AS o, t.facility_id::text AS f, t.id::text AS a, t.outbox_intent_id::text AS i,
                (SELECT e.id::text FROM ${OEVENTS} e WHERE e.intent_id = t.outbox_intent_id ORDER BY e.sequence DESC LIMIT 1) AS oe,
                (SELECT max(e.sequence)::int FROM ${OEVENTS} e WHERE e.intent_id = t.outbox_intent_id) AS os,
                (SELECT e.id::text FROM ${TEVENTS} e WHERE e.attempt_id = t.id ORDER BY e.sequence DESC LIMIT 1) AS ae,
                (SELECT max(e.sequence)::int FROM ${TEVENTS} e WHERE e.attempt_id = t.id) AS an,
                (SELECT coalesce(json_agg(json_build_array(n.envelope_id::text, v.envelope_sha256::text, n.correlation, n.normalized_signal) ORDER BY n.envelope_id), '[]'::json)
                   FROM ${NORMS} n JOIN ${ENVELOPES} v ON v.id = n.envelope_id WHERE n.matched_attempt_id = t.id AND n.correlation = 'BOUND') AS signals
           FROM ${ATTEMPTS} t WHERE t.id = $1::uuid`,
        attemptId,
      )
    )[0]
  const digestOfFacts = (x: Facts) => sha256Of(Buffer.from(JSON.stringify(['A9-RECON-SNAPSHOT-1', x.o, x.f, x.a, x.i, x.oe, x.os, x.ae, x.an, x.signals]), 'utf8'))
  const independentDigest = async (attemptId: string, db: DbClient = prisma) => digestOfFacts(await ownerFacts(attemptId, db))

  const heads: { label: string; service: string; independent: string; attemptSequence: number; intentSequence: number }[] = []
  const recordHead = async (label: string) => {
    const facts = await ownerFacts(idOf(AHD))
    heads.push({ label, service: (await checkpointNow(idOf(AHD))).snapshotSha256, independent: digestOfFacts(facts), attemptSequence: facts.an, intentSequence: facts.os })
  }
  await recordHead('prepared')
  AHD.view = must('AHD invocation', await invokeHttp(AHD.view, ABORT_AFTER_BEGIN))
  await recordHead('BEGIN recorded by A9.6')
  const heldIntent = must('AHD internal hold', await post(`/api/claim-outbox-intents/${AHD.staged.intentId}/events`, { priorEventId: AHD.staged.intent.latestEventId, eventCode: 'PLACE_INTERNAL_HOLD', reasonCode: 'CORRECTION_REVIEW' }, OR.who))
  await recordHead('internal hold recorded by A9.5')

  // ---------------------------------------------------------------- A9.7 evidence through its internal staging call
  warningPhase = 'fixtures: A9.7 evidence'
  const scopeOf = (facility: { id: string }, member: Member = IA, organizationId = org): IngestScope => ({ organizationId, facilityId: facility.id, actorUserId: member.id, actorMembershipId: member.membershipId })
  let messageCounter = 0
  type Ingested = Awaited<ReturnType<typeof ingestSyntheticInboundFixture>>
  const evidenceRowHashes = async (ids: string[] | null = null) =>
    prisma.$queryRawUnsafe<{ id: string; h: string }[]>(
      `SELECT e.id::text AS id, md5(row_to_json(e)::text || coalesce((SELECT string_agg(row_to_json(n)::text, '' ORDER BY n.id) FROM ${NORMS} n WHERE n.envelope_id = e.id), '')) AS h
         FROM ${ENVELOPES} e WHERE $1::uuid[] IS NULL OR e.id = ANY($1::uuid[])`,
      ids,
    )
  // Every A9.7 row as it stood when it was recorded: no A9.8 operation may change one (T029, T113).
  const evidenceHashes = new Map<string, string>()
  const remember = async (ids: string[] | null) => {
    for (const row of await evidenceRowHashes(ids)) evidenceHashes.set(row.id, row.h)
  }
  const ingestAs = async (templateId: string, attemptId: string | null, scope: IngestScope): Promise<Ingested> => {
    const result = await ingestSyntheticInboundFixture(
      {
        fixtureSourceId: FIXTURE_SOURCE_ID,
        fixtureMessageId: `${runToken.toUpperCase()}-E-${(messageCounter += 1)}`,
        sourceManifestSha256: PINNED_MANIFEST_SHA256,
        contentEncoding: CONTENT_ENCODING,
        envelopeBytes: envelopeFromTemplate(templateId, attemptId),
      },
      scope,
    )
    if (result.ok) await remember([result.value.evidence.envelopeId])
    return result
  }
  const bound = async (templateId: string, a: { view: any }, facility: { id: string } = FS): Promise<InboundEvidenceDto> => {
    const r = await ingestAs(templateId, idOf(a), scopeOf(facility))
    if (!r.ok || r.value.evidence.correlation !== 'BOUND' || r.value.evidence.attemptId !== idOf(a)) throw new Error(`fixture evidence ${templateId}: ${r.ok ? `${r.value.evidence.correlation}/${r.value.evidence.quarantineReason}` : r.code}`)
    return r.value.evidence
  }
  await remember(null)
  await bound('S05-UNKNOWN-CODE', AUM)
  await bound('S05-UNKNOWN-CODE', AUM)
  await bound('S02-REJECT-FORMAT', AWC)
  await bound('S05-UNKNOWN-CODE', AUR)
  await bound('S01-RECEIPT', AMIX)
  await bound('S03-REJECT-BUSINESS', AMIX)
  await bound('S05-UNKNOWN-CODE', AMIX)
  await bound('S01-RECEIPT', AONE)
  await bound('S05-UNKNOWN-CODE', AONE)
  await bound('S01-RECEIPT', AMUL)
  await bound('S07-RECEIPT', AMUL)
  await bound('S05-UNKNOWN-CODE', AMUL)
  await bound('S05-UNKNOWN-CODE', AUO)
  // 250 BOUND records over three pages of the A9.7 reader, their kinds interleaved (T041, T045, T100).
  const BULK_KINDS = ['S01-RECEIPT', 'S03-REJECT-BUSINESS', 'S05-UNKNOWN-CODE', 'S02-REJECT-FORMAT', 'S04-PENDING'] as const
  const BULK_RECORDS = 250
  for (let i = 0; i < BULK_RECORDS; i += 1) await bound(BULK_KINDS[i % BULK_KINDS.length], ABULK)
  warningPhase = 'fixtures'

  // The owner rows as they stand after the fixtures: no A9.8 operation may change them (T028, T099, T111, T112, T114).
  const transportDigest = async () =>
    (await prisma.$queryRawUnsafe<{ a: string; e: string; na: number; ne: number; j: number }[]>(
      `SELECT md5(coalesce((SELECT string_agg(row_to_json(t)::text, '' ORDER BY t.id) FROM ${ATTEMPTS} t), '')) AS a,
              md5(coalesce((SELECT string_agg(row_to_json(t)::text, '' ORDER BY t.id) FROM ${TEVENTS} t), '')) AS e,
              (SELECT count(*)::int FROM ${ATTEMPTS}) AS na, (SELECT count(*)::int FROM ${TEVENTS}) AS ne,
              (SELECT count(*)::int FROM audit_events WHERE action_code = $1) AS j`,
      TRANSPORT_AUDIT_ACTION,
    ))[0]
  const transportAtSetup = await transportDigest()
  const outboxDigest = async () =>
    (await prisma.$queryRawUnsafe<{ i: string; e: string; ni: number; ne: number }[]>(
      `SELECT md5(coalesce((SELECT string_agg(row_to_json(t)::text, '' ORDER BY t.id) FROM ${INTENTS} t), '')) AS i,
              md5(coalesce((SELECT string_agg(row_to_json(t)::text, '' ORDER BY t.id) FROM ${OEVENTS} t), '')) AS e,
              (SELECT count(*)::int FROM ${INTENTS}) AS ni, (SELECT count(*)::int FROM ${OEVENTS}) AS ne`,
    ))[0]
  const outboxAtSetup = await outboxDigest()
  const freezesDigest = async () =>
    (await prisma.$queryRawUnsafe<{ h: string }[]>(
      `SELECT md5(coalesce((SELECT string_agg(row_to_json(f)::text, '' ORDER BY f.id) FROM claim_freezes f WHERE f.claim_id = ANY($1::uuid[])), '') ||
                  coalesce((SELECT string_agg(row_to_json(m)::text, '' ORDER BY m.id) FROM claim_freeze_evidence_manifests m JOIN claim_freezes f ON f.id = m.claim_submission_id WHERE f.claim_id = ANY($1::uuid[])), '')) AS h`,
      stagedClaims.map((c) => c.claimId),
    ))[0].h
  const freezesAtSetup = await freezesDigest()
  // Every A9.7 row still as recorded, and no A9.7 row this run did not stage.
  const evidenceIntact = async () => {
    const now = await evidenceRowHashes()
    return { ok: now.length === evidenceHashes.size && now.every((r) => evidenceHashes.get(r.id) === r.h), rows: now.length }
  }
  const attemptRowsOf = async (attemptId: string) =>
    prisma.$queryRawUnsafe<{ a: string; e: string }[]>(
      `SELECT (SELECT row_to_json(t)::text FROM ${ATTEMPTS} t WHERE t.id = $1::uuid) AS a, (SELECT string_agg(row_to_json(t)::text, '' ORDER BY t.sequence) FROM ${TEVENTS} t WHERE t.attempt_id = $1::uuid) AS e`,
      attemptId,
    )
  progress(`fixtures ready: ${facilities.length} facilities with approved synthetic A9.1 configurations and one of the other tenant; ${stagedClaims.length} released freezes with their A9.5 intents and A9.6 attempts (${Object.entries(attempts).map(([label, a]) => `${label} ${a.view.state}`).join(', ')}); ${messageCounter} A9.7 records, ${BULK_RECORDS} of them for ABULK`)

  // ---------------------------------------------------------------- reconciliation helpers
  const casePath = (attemptId: string) => `/api/claim-transport-attempts/${attemptId}/reconciliation-cases`
  const caseUrl = (caseId: string) => `/api/claim-reconciliation-cases/${caseId}`
  const queuePath = (facilityId: string) => `/api/facilities/${facilityId}/reconciliation-queue`
  const openHttp = (a: { view: any }, who: Who = RA.who, body: unknown = {}) => post(casePath(idOf(a)), body, who)
  const caseHttp = (caseId: string, who: Who = RA.who) => get(caseUrl(caseId), who)
  const eventHttp = (caseId: string, priorEventId: string, eventCode: string, reasonCode: string | null = null, who: Who = RA.who) => post(`${caseUrl(caseId)}/events`, { priorEventId, eventCode, reasonCode }, who)
  const reconCounts = async () => {
    const [row] = await prisma.$queryRawUnsafe<{ c: number; e: number; j: number }[]>(
      `SELECT (SELECT count(*)::int FROM ${CASES}) AS c, (SELECT count(*)::int FROM ${CEVENTS}) AS e, (SELECT count(*)::int FROM audit_events WHERE action_code = $1) AS j`,
      AUDIT_ACTION,
    )
    return { cases: row.c, events: row.e, journal: row.j }
  }
  const plus = (c: { cases: number; events: number; journal: number }, cases: number, events: number) => ({ cases: c.cases + cases, events: c.events + events, journal: c.journal + events })
  const casesOf = async (a: { view: any }) => prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT id::text AS id FROM ${CASES} WHERE attempt_id = $1::uuid`, idOf(a))
  type EventRow = { id: string; sequence: number; prior_event_id: string | null; event_code: string; reason_code: string | null; sha: string; ae: string; an: number; b: number; u: number; actor: string; h: string }
  const eventRowsOf = async (caseId: string) =>
    prisma.$queryRawUnsafe<EventRow[]>(
      `SELECT id::text AS id, sequence, prior_event_id::text AS prior_event_id, event_code, reason_code, source_snapshot_sha256::text AS sha, source_attempt_event_id::text AS ae, source_attempt_sequence AS an,
              bound_signal_count AS b, unmapped_bound_count AS u, actor_user_id::text AS actor, md5(row_to_json(t)::text) AS h
         FROM ${CEVENTS} t WHERE case_id = $1::uuid ORDER BY sequence`,
      caseId,
    )
  const latestOf = async (caseId: string) => (await eventRowsOf(caseId)).at(-1)?.id as string
  // An event in this process, naming the case's latest event, by the given member: the write the probes can reach.
  const act = async (caseId: string, eventCode: CaseEventCode, reasonCode: string | null = null, member: Member = RA) => recordReconciliationEvent(caseId, { priorEventId: await latestOf(caseId), eventCode, reasonCode }, member.id)
  type Answer = Awaited<ReturnType<typeof recordReconciliationEvent>>
  const verdict = (r: Answer) => (r.ok ? `${r.value.replayed ? 'replayed' : 'recorded'} ${r.value.case.caseState} #${r.value.case.lastSequence}` : `${r.code}${r.check ? `/${r.check}` : ''}`)
  const httpVerdict = (r: { status: number; body: any }) => `${r.status} ${errorCode(r.body) ?? r.body?.caseState ?? ''}`.trim()
  const refusedAs = (r: { ok: boolean }, code: keyof typeof MESSAGES) => !r.ok && (r as { code?: string }).code === code && (r as { message?: string }).message === MESSAGES[code]
  const httpRefused = (r: { status: number; body: any }, status: number, code: keyof typeof MESSAGES) => r.status === status && errorCode(r.body) === code && r.body?.error?.message === MESSAGES[code] && !rawError(r.body)
  // The literals every case answer carries (T037, T056, T057, T059, T060).
  const noConclusion = (v: any) => v?.retryAuthorized === false && v?.externalOutcome === NOT_ESTABLISHED && v?.payerDecision === NOT_ESTABLISHED && v?.paymentStatus === NOT_ESTABLISHED
  const viewExact = (v: any) => v !== null && typeof v === 'object' && same(Object.keys(v), PACKAGE.viewKeys) && v.events.every((e: any) => same(Object.keys(e), PACKAGE.eventKeys)) && noConclusion(v)

  // Planted owner states and direct SQL, always rolled back. replica switches the owners' triggers off only for the
  // planting; origin switches them back on before anything is judged.
  const rolledBackOn = async <T>(client: typeof prisma, work: (tx: DbClient) => Promise<T>): Promise<{ value?: T; message: string }> => {
    const out: { value?: T } = {}
    let message = ''
    try {
      await client.$transaction(
        async (tx) => {
          out.value = await work(tx)
          throw new Error(NOT_COMMITTED)
        },
        { maxWait: 10_000, timeout: 120_000 },
      )
    } catch (e) {
      const raw = String((e as Error)?.message ?? e)
      // A raw-query failure reads as `<SQLSTATE> <database message>`, without the client's invocation boilerplate.
      const code = raw.match(/Code: `([^`]+)`/)?.[1]
      message = code ? `${code} ${raw.match(/Message: `([\s\S]*)`/)?.[1] ?? ''}`.trim() : raw.trim()
    }
    return { ...out, message }
  }
  const rolledBack = <T>(work: (tx: DbClient) => Promise<T>) => rolledBackOn(prisma, work)
  const neverCommitted = (r: { message: string }) => r.message === NOT_COMMITTED
  const planting = async (tx: DbClient, statements: Array<[string, ...unknown[]]>) => {
    await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica')
    for (const [sql, ...params] of statements) await tx.$executeRawUnsafe(sql, ...params)
    await tx.$executeRawUnsafe('SET LOCAL session_replication_role = origin')
  }
  // The verdict of a real decision on a planted state, and whether the plant itself held and never committed.
  const judged = async (statements: Array<[string, ...unknown[]]>, judge: (tx: DbClient) => Promise<{ ok: boolean; code?: string; check?: string | null }>) => {
    const r = await rolledBack(async (tx) => {
      await planting(tx, statements)
      const answer = await judge(tx)
      return answer.ok ? 'ACCEPTED' : `${answer.code}/${answer.check ?? ''}`
    })
    return neverCommitted(r) ? (r.value as string) : `PLANT FAILED ${r.message.slice(0, 120)}`
  }
  const isIntegrity = (v: string) => v.startsWith('CLAIMS_RECONCILIATION_INTEGRITY/')
  // A direct statement in an always-rolled-back transaction on the writer's own login or the application login's: ''
  // when accepted, else the refusal.
  const directOn = async (client: typeof prisma, work: (tx: DbClient) => Promise<unknown>) => {
    const r = await rolledBackOn(client, async (tx) => {
      await work(tx)
      return 'ACCEPTED'
    })
    return neverCommitted(r) ? '' : r.message
  }
  const writer = () => reconciliationWriter() as typeof prisma
  const byWriter = (work: (tx: DbClient) => Promise<unknown>) => directOn(writer(), work)
  const byApp = (work: (tx: DbClient) => Promise<unknown>) => directOn(prisma, work)
  const guardOf = (m: string) => m.match(/claims_exchange_reconciliation_(?:cases|events)_[a-z_]+(?:_fkey|_key|_check)|claims_exchange_reconciliation_[a-z]+(?=:)|append-only|permission denied/)?.[0] ?? (m.slice(0, 60) || 'ACCEPTED')
  type Row = Record<string, unknown>
  const INT_COLS = new Set(['sequence', 'source_attempt_sequence', 'bound_signal_count', 'unmapped_bound_count'])
  const TEXT_COLS = new Set(['contract_version', 'route_type', 'environment', 'event_code', 'reason_code', 'source_snapshot_sha256'])
  const insertSql = (tx: DbClient, table: string, row: Row) => {
    const cols = Object.keys(row)
    const cast = (c: string) => (INT_COLS.has(c) ? '::int' : TEXT_COLS.has(c) ? '' : c === 'opened_at' || c === 'recorded_at' ? '::timestamptz' : '::uuid')
    return tx.$executeRawUnsafe(`INSERT INTO ${table} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map((c, i) => `$${i + 1}${cast(c)}`).join(', ')})`, ...cols.map((c) => row[c]))
  }
  // The exact rows the service would write for an attempt, with overrides.
  const caseRowOf = (a: { view: any }, over: Row = {}): Row => ({
    id: randomUUID(), contract_version: RECON_CONTRACT, organization_id: a.view.organizationId, facility_id: a.view.facilityId, attempt_id: a.view.attemptId, outbox_intent_id: a.view.outboxIntentId,
    claim_id: a.view.claimId, submission_id: a.view.submissionId, route_type: SYNTHETIC_ROUTE, environment: 'SYNTHETIC', opened_by_membership_id: RA.membershipId, ...over,
  })
  const eventRowOf = (caseId: unknown, a: { view: any }, over: Row = {}): Row => ({
    id: randomUUID(), case_id: caseId, organization_id: a.view.organizationId, sequence: 1, prior_event_id: null, event_code: 'OPEN_CASE', reason_code: 'INVOCATION_UNKNOWN', source_snapshot_sha256: 'a'.repeat(64),
    source_attempt_event_id: a.view.lastEventId, source_attempt_sequence: a.view.lastSequence, bound_signal_count: 0, unmapped_bound_count: 0, actor_user_id: RA.id, actor_membership_id: RA.membershipId,
    contract_version: RECON_CONTRACT, ...over,
  })
  // A direct case and (unless null) its OPEN_CASE by the writer's own login, the deferred check run now. AFLT has no case
  // until T094.
  const directCase = (o: { row?: Row; event?: Row | null } = {}, a: { view: any } = AFLT, client = writer()) =>
    directOn(client, async (tx) => {
      const row = caseRowOf(a, o.row)
      await insertSql(tx, CASES, row)
      if (o.event !== null) await insertSql(tx, CEVENTS, eventRowOf(row.id, a, { organization_id: row.organization_id, ...o.event }))
      await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE')
    })
  // A row judged by the table's CHECKs and keys alone: its user triggers are off inside the rolled-back transaction.
  const keyOnly = (table: string, row: Row) =>
    byApp(async (tx) => {
      await tx.$executeRawUnsafe(`ALTER TABLE ${table} DISABLE TRIGGER USER`)
      await insertSql(tx, table, row)
    })
  const constraintDef = async (name: string) => (await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = $1`, name))[0]?.d ?? ''
  const indexDef = async (name: string) => (await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname = $1`, name))[0]?.d ?? ''
  const columnsOf = async (table: string) => (await prisma.$queryRawUnsafe<{ c: string }[]>(`SELECT column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, table)).map((r) => r.c)
  const ownProbes = (code: string) => [...code.matchAll(/concurrencyProbe\(['`]([^'`]+)['`]\)/g)].map((m) => m[1])
  const moduleProduction = committedProductionCodeOf([MODULE_DIR])
  const codeOf = (name: string) => committedCode(`${MODULE_DIR}/reconciliation.${name}.ts`)
  const serviceCode = codeOf('service')
  const routeCode = codeOf('route')
  const repositoryCode = codeOf('repository')
  const appCode = committedCode('backend/src/app.ts')
  const migrationSql = committedText(MIGRATION_FILE)
  const migrationCode = migrationSql.replace(/--.*$/gm, '')
  const importSources = importsOf(moduleProduction.code)
  const registerAtHead = committedText(REGISTER_DOC)
  const registerFlat = registerAtHead.replace(/\s+/g, ' ')
  const routesDeclared = [...routeCode.matchAll(/\.(get|post|put|patch|delete|all|use)\(\s*'([^']+)'/g)].map((m) => `${m[1].toUpperCase()} ${m[2]}`)
  // The server log of this run (T121): the file the CI runner or the operator names, or a backend/server.log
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
  // Untrusted fixture content and A9.7 signal names that must never reach an A9.8 row, answer or journal entry.
  const fixtureTexts = ['"signalCode"', '"marker"', '{"contract"', 'CASE-0', 'SBN-SYN-ACK-1', 'SYN_ACK', 'SYN_REJECT', 'SYN_STATUS', 'SYN_FUTURE']
  const leaksEvidence = (text: string) => [...fixtureTexts, ...PACKAGE.signals].filter((t) => text.includes(t))

  // The main case every later section reads: AUNK's INVOCATION_UNKNOWN attempt, opened over HTTP with an empty body.
  warningPhase = 'A9.8 operations'
  const beforeMain = await reconCounts()
  const MAIN = await openHttp(AUNK)
  if (MAIN.status !== 201) throw new Error(`the main case could not be opened (${httpVerdict(MAIN)}) — every later check depends on it`)
  const afterMain = await reconCounts()
  const M = MAIN.body
  const mainDigest = await independentDigest(idOf(AUNK))

  // ---------------------------------------------------------------- 01: prerequisites and control (T001–T010)
  section('01 Prerequisites and control: the A9.7 merge and the A9.1–A9.6 ancestry, the pinned owner exports, one contract literal, no A9.9 or adapter, the written approval record, the exact HEAD, one additive migration that fails closed, the path allowlist, the open risks, the three predecessor interfaces')
  const a97Parents = [gitArgs(['rev-parse', `${A97_MERGE}^1`]), gitArgs(['rev-parse', `${A97_MERGE}^2`])]
  const ancestry = [A96_MERGE, A95_MERGE, A94_MERGE, A93_MERGE, A92_MERGE, A91_MERGE].every((sha) => onMainAndHead(sha) && gitOk(`merge-base --is-ancestor ${sha} ${A97_MERGE}`))
  const predecessorBranches = [a95Branch, a96Branch, a97Branch]
  const unmergedPredecessors = predecessorBranches.filter((b) => gitOk(`rev-parse --verify --quiet origin/${b}`) && !gitOk(`merge-base --is-ancestor origin/${b} origin/main`))
  check(
    'T001',
    'A9.7 FINAL PASS merge ancestor; clean main',
    mergeOf(a97Branch) === A97_MERGE && onMainAndHead(A97_MERGE) && a97Parents[0] === A96_MERGE && a97Parents[1] === A97_ACCEPTED_HEAD && treeOf(A97_MERGE) === treeOf(A97_ACCEPTED_HEAD) && ancestry &&
      gitArgs(['merge-base', 'HEAD', 'origin/main']) === originMain && unmergedPredecessors.length === 0 && registerAtHead.includes(A97_MERGE),
    `A9.7 merged as ${mergeOf(a97Branch).slice(0, 7) || 'NOT FOUND'} (PR #121), an ancestor of origin/main ${shortMain} and of HEAD; its parents are A9.6 ${a97Parents[0].slice(0, 7)} and the accepted HEAD ${a97Parents[1].slice(0, 7)}, with equal trees; A9.6 ${A96_MERGE.slice(0, 7)}, A9.5 ${A95_MERGE.slice(0, 7)}, A9.4 ${A94_MERGE.slice(0, 7)}, A9.3 ${A93_MERGE.slice(0, 7)}, A9.2 ${A92_MERGE.slice(0, 7)} and A9.1 ${A91_MERGE.slice(0, 7)} are its ancestors; origin/main is the merge base; unmerged predecessor branches: ${unmergedPredecessors.join(', ') || 'none'}`,
  )
  const ownersA9 = ownerFilesUnchanged([A95_DIR, A96_DIR, A97_DIR])
  const blobMismatch = Object.entries(PINNED_BLOBS).filter(([path, blob]) => !gitArgs(['rev-parse', `HEAD:${path}`]).startsWith(blob) || gitArgs(['rev-parse', `HEAD:${path}`]) !== gitArgs(['rev-parse', `${A97_MERGE}:${path}`]))
  const readerExports = {
    getOutboxIntentOf: /export async function getOutboxIntentOf\(intentId: unknown, tx: DbClient\)/.test(committedCode(`${A95_DIR}/outbox.service.ts`)),
    getTransportAttemptOf: /export async function getTransportAttemptOf\(attemptId: unknown, tx: DbClient\)/.test(committedCode(`${A96_DIR}/transport.service.ts`)),
    listInboundSignalsForAttemptOf: /export async function listInboundSignalsForAttemptOf\(/.test(committedCode(`${A97_DIR}/inbound.service.ts`)),
    listInboundEvidenceForFacilityOf: /export async function listInboundEvidenceForFacilityOf\(/.test(committedCode(`${A97_DIR}/inbound.service.ts`)),
  }
  check(
    'T002',
    'A9.5, A9.6 and A9.7 owner exports as accepted',
    ownersA9.files.length >= 23 && ownersA9.changed.length === 0 && blobMismatch.length === 0 && Object.values(readerExports).every(Boolean) && Object.keys(readerExports).every((name) => registerAtHead.includes(name)),
    `all ${ownersA9.files.length} files of the three owners are byte-identical to main; the ${Object.keys(PINNED_BLOBS).length} pinned blobs (readers, types and the A9.7 migration) are exactly those of the accepted merge ${A97_MERGE.slice(0, 7)}${blobMismatch.length ? ` — CHANGED: ${blobMismatch.map(([p]) => p).join(', ')}` : ''}; the readers ${Object.keys(readerExports).join(', ')} are exported with the registered signatures (typecheck in T121)`,
  )
  const contractNames = [...new Set(gitArgs(['grep', '-hoE', 'A9-RECONCILIATION-[0-9]+', 'HEAD', '--', `:(top)${MODULE_DIR}`, `:(top,exclude)${MODULE_DIR}/*.test.ts`, `:(top)${MIGRATION_FILE}`, `:(top)${REGISTER_DOC}`]).split(/\r?\n/).filter(Boolean))]
  const contractChecks = [await constraintDef(`${CASES}_contract_check`), await constraintDef(`${CEVENTS}_contract_check`)]
  const storedContracts = (await prisma.$queryRawUnsafe<{ c: string }[]>(`SELECT contract_version AS c FROM ${CASES} UNION SELECT contract_version FROM ${CEVENTS}`)).map((r) => r.c)
  check(
    'T003',
    'A9-RECONCILIATION-1 everywhere',
    RECON_CONTRACT === 'A9-RECONCILIATION-1' && SNAPSHOT_DOMAIN === 'A9-RECON-SNAPSHOT-1' && same(contractNames, [RECON_CONTRACT]) && contractChecks.every((d) => d.includes(`'${RECON_CONTRACT}'`)) && same(storedContracts, [RECON_CONTRACT]) && M.contractVersion === RECON_CONTRACT &&
      same([...caseEventCodes], PACKAGE.events) && same([...caseStates], PACKAGE.states) && same([...openReasons], PACKAGE.openReasons) && same([...holdReasons], PACKAGE.holdReasons) && same([...closeReasons], PACKAGE.closeReasons) && same([...evidenceCategories], PACKAGE.categories),
    `the module, the migration and the register name only ${contractNames.join(', ')}; both tables hold it in a CHECK, every stored row and answer carries it; the six events, three states, three reason families and five classes are exactly the register's; the checkpoint domain is ${SNAPSHOT_DOMAIN}`,
  )
  const modulesAt = (ref: string) => gitArgs(['ls-tree', '-d', '--name-only', '--full-tree', ref, 'backend/src/modules/']).split(/\r?\n/).filter(Boolean)
  const newModules = modulesAt('HEAD').filter((m) => !modulesAt('origin/main').includes(m))
  const laterPaths = changedPaths.filter((p) => /worker|scheduler|remittance|payment|dhpo|eclaimlink|adapter|a9-9|a9_9/i.test(p))
  const networkImports = importSources.filter((s) => /^node:(worker_threads|child_process|cluster|http|https|http2|net|tls|dgram|dns)$|^(http|https|net|tls|dgram|dns)$|axios|undici|node-fetch|got$|cron|bull|amqp|kafka|soap|xml|ws$/i.test(s))
  const envReads = [...moduleProduction.code.matchAll(/process\.env\.(\w+)/g)].map((m) => m[1])
  check(
    'T004',
    'No A9.9, real adapter, endpoint or credential',
    same(newModules, [MODULE_DIR]) && laterPaths.length === 0 && networkImports.length === 0 && same(envReads, ['CLAIMS_RECONCILIATION_DATABASE_URL']) &&
      !/https?:\/\/|endpointProfileReference|credentialSecretReference|certificateSecretReference|transportPortFor|syntheticPort|DHPO|eclaimlink/i.test(moduleProduction.code),
    `the only new module is ${newModules.join(', ') || 'NONE'}; no A9.9, worker, remittance, payment, DHPO, eClaimLink or adapter path (${laterPaths.length}); no network, socket, SOAP or queue import (${networkImports.join(', ') || 'none'}); the module reads one environment value, its own writer's database credential (${envReads.join(', ')}), and names no URL, endpoint, port or provider credential`,
  )
  const approvalLines = {
    finalHeading: registerFlat.includes('### FINAL ARCHITECTURE APPROVAL (22 December 2026)'),
    role: registerFlat.includes('**Reviewer role:** Architecture Owner'),
    date: registerFlat.includes('**Decision date:** 22 December 2026'),
    contract: registerFlat.includes('**Contract:** `A9-RECONCILIATION-1`'),
    version: registerFlat.includes('**Approved version:** Contract Decision Record v3, incorporating accepted v2 corrections C1–C3'),
    status: registerFlat.includes('**Status:** FINAL ARCHITECTURE APPROVAL'),
    conditional: registerFlat.includes('21 December 2026'),
    disclosure: registerFlat.includes('**Compliance with "no coding before FINAL approval" is therefore not claimed.**') && registerFlat.includes('This disclosure stays in the register.'),
    startGate: registerFlat.includes('3. Written FINAL architecture approval: **granted** on 22 December 2026 (above).'),
  }
  const firstAdding = (path: string) => gitArgs(['log', '--diff-filter=A', '--format=%H', 'origin/main..HEAD', '--', `:(top)${path}`]).split(/\r?\n/).filter(Boolean).pop() ?? ''
  const registerCommit = firstAdding(REGISTER_DOC)
  const migrationCommit = firstAdding(MIGRATION_FILE)
  const firstBranchCommit = gitArgs(['rev-list', '--reverse', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)[0] ?? ''
  check(
    'T005',
    'Written architecture approval recorded',
    Object.values(approvalLines).every(Boolean) && registerCommit !== '' && registerCommit === firstBranchCommit && migrationCommit !== '' && registerCommit !== migrationCommit && gitOk(`merge-base --is-ancestor ${registerCommit} ${migrationCommit}`),
    `${REGISTER_DOC} records the approval (register change to T005): ${Object.entries(approvalLines).map(([name, ok]) => `${name} ${ok ? 'yes' : 'NO'}`).join(', ')}; it is the branch's first commit (${registerCommit.slice(0, 7) || 'none'}${registerCommit === firstBranchCommit ? '' : ` ≠ first ${firstBranchCommit.slice(0, 7)}`}), before the commit of the migration and code (${migrationCommit.slice(0, 7) || 'none'}); the draft written before the FINAL approval stays disclosed and no retrospective start-gate compliance is claimed`,
  )
  const originHeadAtStart = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a98Branch}`])
  const branchAtStart = git('rev-parse --abbrev-ref HEAD')
  const branchCommits = gitArgs(['rev-list', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)
  const mergeCommits = gitArgs(['rev-list', '--merges', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)
  const stackedOn = branchCommits.filter((sha) => predecessorBranches.some((b) => gitOk(`rev-parse --verify --quiet origin/${b}`) && gitOk(`merge-base --is-ancestor ${sha} origin/${b}`)))
  check(
    'T006',
    'HEAD equals remote; no stack or merge commit',
    branchAtStart === a98Branch && originHeadAtStart === headAtStart && dirtyAtStart.length === 0 && stackedOn.length === 0 && mergeCommits.length === 0 && gitOk('merge-base --is-ancestor origin/main HEAD'),
    `branch ${branchAtStart}; HEAD ${headAtStart.slice(0, 12)} ${originHeadAtStart === headAtStart ? '=' : '≠'} origin/${a98Branch} ${originHeadAtStart.slice(0, 12) || '(not pushed)'}; ${dirtyAtStart.length} uncommitted tracked path(s); ${branchCommits.length} commit(s) on top of origin/main ${shortMain}, ${mergeCommits.length} of them merges, ${stackedOn.length} on another feature branch`,
  )
  const createdTables = [...migrationSql.matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
  const alteredForeign = [...migrationSql.matchAll(/ALTER TABLE "([^"]+)"/g)].map((m) => m[1]).filter((t) => t !== CASES && t !== CEVENTS)
  const branchTables = (await dbTables()).filter((t) => !mainTables.has(t) && t !== '_prisma_migrations')
  const migrationBytesOf = (ref: string, dirs: string[]) => sha256Of(Buffer.from(dirs.map((dir) => gitArgs(['show', `${ref}:${dir}/migration.sql`])).join('\n')))
  // The migration's own provisioning check fails closed for a missing writer, an administrative attribute or a member.
  const provisioningBlock = migrationSql.match(/DO \$\$[\s\S]*?claims_exchange_reconciliation_provisioning[\s\S]*?\n\$\$;/)?.[0] ?? ''
  const failClosed = async (prepare: string[]) =>
    (
      await rolledBack(async (tx) => {
        for (const statement of prepare) await tx.$executeRawUnsafe(statement)
        await tx.$executeRawUnsafe(provisioningBlock)
        return 'ACCEPTED'
      })
    ).message
  const provisioned = await failClosed([])
  const closed = {
    'missing writer': await failClosed([`ALTER ROLE ${RECONCILIATION_WRITER_ROLE} RENAME TO sbn_a98_renamed_${runToken}`]),
    'INHERIT writer': await failClosed([`ALTER ROLE ${RECONCILIATION_WRITER_ROLE} INHERIT`]),
    'CREATEROLE writer': await failClosed([`ALTER ROLE ${RECONCILIATION_WRITER_ROLE} CREATEROLE`]),
    'writer with a member': await failClosed([`CREATE ROLE sbn_a98_member_${runToken} NOLOGIN`, `GRANT ${RECONCILIATION_WRITER_ROLE} TO sbn_a98_member_${runToken}`]),
  }
  const failClosedAll = Object.values(closed).every((m) => /claims_exchange_reconciliation_provisioning/.test(m))
  check(
    'T007',
    'One additive migration; earlier ones identical',
    same(headMigrationDirs, [...mainMigrationDirs, MIGRATION_DIR]) && same(createdTables, [CASES, CEVENTS]) && alteredForeign.length === 0 && !/\bDROP (TABLE|COLUMN|CONSTRAINT|INDEX|TRIGGER)\b/i.test(migrationCode) && sameSet(branchTables, [CASES, CEVENTS]) &&
      !/\bDELETE FROM\b|\bUPDATE\s+"?claim/i.test(migrationCode) && migrationBytesOf('HEAD', mainMigrationDirs) === migrationBytesOf('origin/main', mainMigrationDirs) && checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length &&
      provisioningBlock !== '' && neverCommitted({ message: provisioned }) && failClosedAll && !/CREATE ROLE|GRANT\s+sbn_claims_reconciliation_writer\s+TO/i.test(migrationCode),
    `${headMigrationDirs.length} migrations = main's ${mainMigrationDirs.length} plus ${MIGRATION_NAME}; it creates exactly ${createdTables.join(' and ')}, alters no earlier table, changes no row and drops nothing; the working database holds no other new table (${branchTables.join(', ')}); main's files are byte-identical at HEAD and each of the ${appliedChecksums.length} applied migrations carries its committed checksum${checksumMismatch.length ? ` — MISMATCH: ${checksumMismatch.join(', ')}` : ''}; without its writer it fails closed (register change to T007): ${Object.entries(closed).map(([name, m]) => `${name} ${/_provisioning/.test(m) ? 'refused' : 'NOT REFUSED'}`).join(', ')}; the provisioned writer passes`,
  )
  const ownPath = (p: string) => MODULE_FILES.includes(p) || p.startsWith(`${HARNESS_DIR}/`) || p === MIGRATION_FILE || EXTENSION_POINTS.includes(p) || p === REGISTER_DOC || p === PROVISION_SCRIPT || p === CI_WORKFLOW
  const outOfScope = changedPaths.filter((p) => !ownPath(p))
  const ownerTouched = changedPaths.filter((p) => /^backend\/src\/(modules|shared)\//.test(p) && !p.startsWith(`${MODULE_DIR}/`) && !EXTENSION_POINTS.includes(p))
  const diffLines = (path: string) => gitArgs(['diff', 'origin/main...HEAD', '--', `:(top)${path}`]).split(/\r?\n/)
  const added = (path: string) => diffLines(path).filter((l) => /^\+(?!\+\+)/.test(l)).map((l) => l.slice(1).replace(/\r$/, ''))
  const removed = (path: string) => diffLines(path).filter((l) => /^-(?!--)/.test(l)).map((l) => l.slice(1).replace(/\r$/, ''))
  // A one-line list or union extended in place (the Viewer's permission line, the audit entity union) shows as one removed
  // and one added line. It is still purely additive when the added line is the removed line with one inserted span that
  // names only A9.8 vocabulary; every other removed line is a removal.
  const insertedSpan = (before: string, after: string) => {
    if (after.length <= before.length) return null
    let head = 0
    while (head < before.length && before[head] === after[head]) head += 1
    let tail = 0
    while (tail < before.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1
    return head + tail === before.length ? after.slice(head, after.length - tail) : null
  }
  const inlineInsertion = (before: string, after: string) => {
    const inserted = insertedSpan(before, after)
    return inserted !== null && /^,\s*'claimsReconciliation\.read'$|^'?,\s*'claimsReconciliation\.read$|^\s*\|\s*'CLAIMS_EXCHANGE_RECONCILIATION_EVENT'$/.test(inserted) ? inserted : null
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
  const notAdditive = EXTENSION_POINTS.filter((p) => !['backend/package.json', 'backend/src/scripts/verify-migration-replay.ts', 'tools/regression/pr-suite.txt'].includes(p)).filter((p) => realRemovals(p).length > 0)
  const REPLAY_SCRIPT = 'backend/src/scripts/verify-migration-replay.ts'
  const replayRemoved = removed(REPLAY_SCRIPT)
  // Two catalog filters of the replay script name every claim table and every case table; each gains one term that leaves
  // out A9.8's own tables (verified by A9.8's own block) and changes in nothing else.
  const REPLAY_FILTERS = [' && table !== \'claims_exchange_reconciliation_cases\'', ' && !/^claims_exchange_reconciliation_/.test(table)']
  const replayAdded = added(REPLAY_SCRIPT)
  const replaySpans = replayRemoved.map((line) => replayAdded.map((l) => insertedSpan(line, l)).find((span) => span !== null && REPLAY_FILTERS.includes(span)) ?? 'NOT AN A9.8 FILTER TERM')
  const replayChangeOk = sameSet(replaySpans, REPLAY_FILTERS) && replaySpans.length === 2
  const pkgHead = JSON.parse(committedText('backend/package.json') || '{}')
  const pkgMain = JSON.parse(committedText('backend/package.json', 'origin/main') || '{}')
  const scriptsAdded = Object.keys(pkgHead.scripts ?? {}).filter((k) => !(k in (pkgMain.scripts ?? {})))
  const scriptsChanged = Object.keys(pkgMain.scripts ?? {}).filter((k) => pkgHead.scripts?.[k] !== pkgMain.scripts[k])
  const pkgRest = (p: any) => JSON.stringify({ ...p, scripts: undefined })
  const unitAppended = pkgHead.scripts?.['test:unit'] === `${pkgMain.scripts?.['test:unit']} ${UNIT_TESTS.map((f) => f.replace('backend/', '')).join(' ')}`
  const APP_PATTERN = /claims-exchange-reconciliation\/reconciliation\.route\.ts|reconciliation(Attempt|Case|Queue)Router/
  const appAdded = added('backend/src/app.ts').filter((l) => l.trim() !== '' && !l.trim().startsWith('//'))
  const prSuite = committedText('tools/regression/pr-suite.txt').trim()
  // The workflow change (implementation choice 14) is exactly the provisioning list: the one PROVISIONS line leaves, and
  // every line that arrives is a comment or a PROVISIONS line naming all four writer scripts.
  const workflowRemoved = removed(CI_WORKFLOW).filter((l) => l.trim() !== '')
  const workflowAdded = added(CI_WORKFLOW).filter((l) => l.trim() !== '')
  const workflowChangeOk =
    workflowRemoved.length === 1 && workflowRemoved.every((l) => /PROVISIONS=/.test(l)) && workflowAdded.length > 0 && workflowAdded.every((l) => l.trim().startsWith('#') || /PROVISIONS=/.test(l)) &&
    workflowAdded.some((l) => ['outbox', 'transport', 'inbound', 'reconciliation'].every((w) => l.includes(`src/scripts/provision-claims-${w}-writer.ts`)))
  const moduleNow = committedFiles(MODULE_DIR)
  check(
    'T008',
    'Exact changed-file allowlist; owners untouched',
    changedPaths.length > 0 && outOfScope.length === 0 && ownerTouched.length === 0 && sameSet(moduleNow, MODULE_FILES) && notAdditive.length === 0 && replayChangeOk && same(scriptsAdded, [SCRIPT]) && pkgHead.scripts?.[SCRIPT] === SCRIPT_COMMAND &&
      same(scriptsChanged, ['test:unit']) && unitAppended && pkgRest(pkgHead) === pkgRest(pkgMain) && appAdded.length === 4 && appAdded.every((l) => APP_PATTERN.test(l)) && removed('backend/src/app.ts').length === 0 && prSuite === SCRIPT && workflowChangeOk,
    outOfScope.length > 0
      ? `outside the allowlist: ${outOfScope.join(', ').slice(0, 300)}`
      : `${changedPaths.length} changed path(s), all on the allowlist (the ${moduleNow.length} module files, harness, migration, register, writer provisioning script and additive extension points); no A1–A9.7 owner file is touched${ownerTouched.length ? ` — TOUCHED: ${ownerTouched.join(', ')}` : ''}; one-line lists extended in place: ${inlineInsertions.join('; ') || 'none'}${notAdditive.length ? ` — LINES REMOVED IN: ${notAdditive.join(', ')}` : ''}${replayChangeOk ? '' : ' — REPLAY FILTER CHANGE NOT AS EXPECTED'}; app.ts gains ${appAdded.length} line(s); scripts added ${scriptsAdded.join(', ') || 'none'}, changed ${scriptsChanged.join(', ') || 'none'}; the PR suite is ${prSuite || 'EMPTY'}; the CI workflow changes ${workflowChangeOk ? 'only its writer provisioning list' : 'MORE THAN ITS WRITER PROVISIONING LIST'}`,
  )
  const boundaryStatements = ['**R-A95-1 and A10-RISK-01 stay OPEN. Self-merge is prohibited.**', 'Live reconciliation needs a separate approved contract (D10).']
  check(
    'T009',
    'A10-RISK-01 and production activation stay open',
    boundaryStatements.every((s) => registerFlat.includes(s)) && !/(A10-RISK-01|R-A95-1)[^.]{0,40}\b(closed|resolved)\b/i.test(registerFlat) && !/isProduction|NODE_ENV|ENABLE_|FEATURE_|liveMode|LIVE_/.test(moduleProduction.code),
    `the register keeps R-A95-1 and A10-RISK-01 OPEN, prohibits self-merge and puts live reconciliation behind a separate approved contract; the module reads no production, activation or feature flag`,
  )
  const scopeConstraints = await prisma.$queryRawUnsafe<{ name: string; valid: boolean; def: string }[]>(
    `SELECT conname AS name, convalidated AS valid, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = ANY($1::text[]) ORDER BY conname`,
    ['attempt_scope_fkey', 'envelope_scope_fkey', 'bound_check', 'quarantined_check'].map((c) => `${NORMS}_${c}`),
  )
  const scopeDef = (suffix: string) => scopeConstraints.find((c) => c.name === `${NORMS}_${suffix}`)?.def ?? ''
  const dtoSample = (await withReadSnapshot(undefined, (tx) => listInboundSignalsForAttemptOf(idOf(AMIX), tx, { limit: 100 })))
  const contractsInCode = (['outbox', 'transport', 'inbound'] as const).map((o) => committedCode(`${{ outbox: A95_DIR, transport: A96_DIR, inbound: A97_DIR }[o]}/${o}.types.ts`))
  check(
    'T010',
    'Three predecessor interfaces as merged',
    OUTBOX_CONTRACT === 'A9-OUTBOX-INTENT-1' && TRANSPORT_CONTRACT === 'A9-TRANSPORT-ATTEMPT-1' && INBOUND_CONTRACT === 'A9-INBOUND-EVIDENCE-1' && contractsInCode[0].includes(`'${OUTBOX_CONTRACT}'`) && contractsInCode[1].includes(`'${TRANSPORT_CONTRACT}'`) && contractsInCode[2].includes(`'${INBOUND_CONTRACT}'`) &&
      same([...INBOUND_EVIDENCE_DTO_KEYS], PACKAGE.inboundKeys) && dtoSample.ok && dtoSample.value.items.length === 3 && dtoSample.value.items.every((i) => same(Object.keys(i), PACKAGE.inboundKeys)) && scopeConstraints.length === 4 && scopeConstraints.every((c) => c.valid) &&
      /FOREIGN KEY \(matched_attempt_id, organization_id, facility_id\) REFERENCES claims_exchange_transport_attempts\(id, organization_id, facility_id\)/.test(scopeDef('attempt_scope_fkey')) &&
      /FOREIGN KEY \(envelope_id, organization_id, facility_id\) REFERENCES claims_exchange_inbound_envelopes\(id, organization_id, facility_id\)/.test(scopeDef('envelope_scope_fkey')) &&
      /'BOUND'/.test(scopeDef('bound_check')) && /matched_attempt_id IS NOT NULL/.test(scopeDef('bound_check')) && /'QUARANTINED'/.test(scopeDef('quarantined_check')) && /matched_attempt_id IS NULL/.test(scopeDef('quarantined_check')),
    `${OUTBOX_CONTRACT}, ${TRANSPORT_CONTRACT} and ${INBOUND_CONTRACT} are the merged literals; the A9.7 reader answers exactly the ${PACKAGE.inboundKeys.length} pinned keys; the catalog holds the four A9.7 scope constraints, each validated (${scopeConstraints.map((c) => c.name.replace(`${NORMS}_`, '')).join(', ')}): a BOUND row names an attempt of its own organization and facility, a QUARANTINED row none (register change to T010)`,
  )

  // ---------------------------------------------------------------- 02: authentication and tenancy (T011–T020)
  section('02 Authentication and tenancy: 401 before any lookup, one identical 404 for foreign and missing resources, 403 without the exact grant, a read-only Viewer, no cross-tenant queue, malformed ids and extra fields refused, no organization-wide search')
  const HOLD_BODY = { priorEventId: M.lastEventId, eventCode: 'PLACE_HUMAN_HOLD', reasonCode: 'SOURCE_CONFLICT' }
  // Every A9.8 route for one attempt id, case id and facility id.
  const everyRoute = async (attemptId: string, caseId: string, facilityId: string, who: Who) => [
    await post(casePath(attemptId), {}, who),
    await get(casePath(attemptId), who),
    await post(`${caseUrl(caseId)}/events`, HOLD_BODY, who),
    await get(caseUrl(caseId), who),
    await get(queuePath(facilityId), who),
  ]
  const before11 = await reconCounts()
  const anonymous11 = [...(await everyRoute(idOf(AUNK), M.caseId, FS.id, anonymous)), ...(await everyRoute(MISSING, MISSING, MISSING, anonymous)), ...(await everyRoute('not-a-uuid', 'not-a-uuid', 'not-a-uuid', anonymous))]
  check(
    'T011',
    'No session: 401 before resource lookup',
    anonymous11.length === 15 && anonymous11.every((r) => r.status === 401 && errorCode(r.body) === 'UNAUTHENTICATED') && new Set(anonymous11.map((r) => strip(r.body))).size === 1 && same(await reconCounts(), before11),
    `the five routes with an existing, a missing and a malformed id each answer 401 without a session, with one identical body (${[...new Set(anonymous11.map((r) => strip(r.body)))].length} distinct): the answer does not depend on the resource; nothing was written`,
  )
  const foreign12 = await everyRoute(idOf(AUNK), M.caseId, FS.id, O.who)
  const missing12 = await everyRoute(MISSING, MISSING, MISSING, O.who)
  const missingOwn12 = await everyRoute(MISSING, MISSING, MISSING, RA.who)
  check(
    'T012',
    'Foreign and missing attempt: identical 404',
    [...foreign12, ...missing12, ...missingOwn12].every((r) => r.status === 404) && new Set([...foreign12, ...missing12, ...missingOwn12].map((r) => strip(r.body))).size === 1 && same(await reconCounts(), before11),
    `the other tenant's Admin on this organization's attempt, case and facility, the same member on ids that do not exist, and this organization's Admin on missing ids: ${foreign12.length + missing12.length + missingOwn12.length} answers, all 404 with one identical body`,
  )
  await grantPartial([READ_PERMISSION, RECORD_PERMISSION])
  const noOpen13 = await openHttp(AF2, PT.who)
  const noRole13 = await openHttp(AF2, NR.who)
  const stillNone13 = await casesOf(AF2)
  await grantPartial([OPEN_PERMISSION, READ_PERMISSION])
  const withOpen13 = await openHttp(AF2, PT.who)
  check(
    'T013',
    'Missing claimsReconciliation.open: 403',
    noOpen13.status === 403 && errorCode(noOpen13.body) === 'FORBIDDEN' && noRole13.status === 403 && stillNone13.length === 0 && withOpen13.status === 201 && viewExact(withOpen13.body),
    `a member holding .read and .record but not .open is refused 403 and a member without a role 403, with no case written; the same member with exactly .open and .read opens AF2's case (${httpVerdict(withOpen13)})`,
  )
  const before14 = await reconCounts()
  const noRecord14 = await eventHttp(withOpen13.body.caseId, withOpen13.body.lastEventId, 'PLACE_HUMAN_HOLD', 'SOURCE_CONFLICT', PT.who)
  const after14 = await reconCounts()
  await grantPartial([READ_PERMISSION, RECORD_PERMISSION])
  const withRecord14 = await eventHttp(withOpen13.body.caseId, withOpen13.body.lastEventId, 'PLACE_HUMAN_HOLD', 'SOURCE_CONFLICT', PT.who)
  check(
    'T014',
    'Missing claimsReconciliation.record: 403',
    noRecord14.status === 403 && errorCode(noRecord14.body) === 'FORBIDDEN' && same(after14, before14) && withRecord14.status === 201 && withRecord14.body.caseState === 'HUMAN_HOLD',
    `the member who opened AF2's case, holding .open and .read only, is refused an event with 403 and nothing is written; with .record the same event is recorded (${httpVerdict(withRecord14)})`,
  )
  const before15 = await reconCounts()
  const viewerReads = [await caseHttp(M.caseId, V.who), await get(casePath(idOf(AUNK)), V.who), await get(queuePath(FS.id), V.who)]
  const viewerWrites = [await openHttp(AUM, V.who)]
  for (const [code, reason] of [['RECORD_SNAPSHOT', null], ['PLACE_HUMAN_HOLD', 'SOURCE_CONFLICT'], ['RELEASE_HUMAN_HOLD', null], ['CLOSE_UNRESOLVED', 'NO_EXTERNAL_PROOF'], ['REOPEN_NEW_EVIDENCE', null]] as const) viewerWrites.push(await eventHttp(M.caseId, M.lastEventId, code, reason, V.who))
  check(
    'T015',
    'Viewer with read only cannot append any event',
    viewerReads.every((r) => r.status === 200) && viewerWrites.length === 6 && viewerWrites.every((r) => r.status === 403) && same(await reconCounts(), before15) && (await casesOf(AUM)).length === 0,
    `the Viewer reads the case, the attempt's case and the queue (${viewerReads.map((r) => r.status).join('/')}); the opening and each of the five events are refused ${[...new Set(viewerWrites.map((r) => r.status))].join('/')}; cases, events and journal are unchanged`,
  )
  const unopened16 = [await get(casePath(idOf(AUM)), O.who), await openHttp(AUM, O.who), await openHttp(APREP, O.who)]
  const text16 = JSON.stringify([...foreign12, ...unopened16].map((r) => r.body))
  check(
    'T016',
    'Cross-tenant attempt id never exposes existence',
    unopened16.every((r) => r.status === 404 && strip(r.body) === strip(missing12[0].body)) && [idOf(AUNK), idOf(AUM), M.caseId, org, FS.id].every((id) => !text16.includes(id)) && (await casesOf(AUM)).length === 0,
    `for the other tenant an attempt with a case, one without a case, one that would be refused as not uncertain and one that does not exist answer the same 404; no answer names an id of this organization and nothing was opened`,
  )
  const ownQueue17 = await get(queuePath(FS.id))
  const foreignQueue17 = await get(queuePath(FS.id), O.who)
  const otherQueue17 = await get(queuePath(FO.id), O.who)
  const crossQueue17 = await get(queuePath(FO.id))
  const fsCases17 = (await prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT id::text AS id FROM ${CASES} WHERE facility_id = $1::uuid`, FS.id)).map((r) => r.id)
  check(
    'T017',
    'Facility queue cannot reveal another organization',
    ownQueue17.status === 200 && sameSet(ownQueue17.body.items.map((i: any) => i.caseId), fsCases17) && fsCases17.length > 0 && foreignQueue17.status === 404 && crossQueue17.status === 404 && strip(foreignQueue17.body) === strip(crossQueue17.body) &&
      otherQueue17.status === 200 && otherQueue17.body.items.length === 0 && otherQueue17.body.facilityId === FO.id,
    `FS's queue lists exactly FS's ${fsCases17.length} case(s) and not AF2's, which is at the second facility; the other tenant's Admin gets 404 for FS and an empty queue for its own facility; this organization's Admin gets 404 for that one`,
  )
  const badIds = ['not-a-uuid', '123', `${idOf(AUNK)}0`, idOf(AUNK).replace(/-/g, ''), `{${idOf(AUNK)}}`, "x' OR 1=1 --", 'null']
  const malformed18 = []
  for (const id of badIds) malformed18.push(...(await everyRoute(encodeURIComponent(id), encodeURIComponent(id), encodeURIComponent(id), RA.who)))
  const upper18 = await caseHttp(M.caseId.toUpperCase())
  check(
    'T018',
    'Malformed attempt/case UUID rejected safely',
    malformed18.length === badIds.length * 5 && malformed18.every((r) => httpRefused(r, 400, 'VALIDATION_ERROR')) && new Set(malformed18.map((r) => strip(r.body))).size === 1 && upper18.status === 200 && upper18.body.caseId === M.caseId && same(await reconCounts(), before15),
    `${badIds.length} malformed ids on each of the five routes answer 400 with the fixed message and no database detail; an upper-case id names the same case in canonical form`,
  )
  const openBodies = [{ openReason: 'INVOCATION_UNKNOWN' }, { reasonCode: 'MIXED_SYNTHETIC_SIGNALS' }, { actorUserId: V.id }, { openedAt: '2026-01-01T00:00:00Z' }, { organizationId: otherOrg }, { retryAuthorized: true }, []]
  const opened19 = []
  for (const body of openBodies) opened19.push(await openHttp(AUM, RA.who, body))
  const eventExtras = [{ actorUserId: V.id }, { recordedAt: '2026-01-01T00:00:00Z' }, { sequence: 2 }, { caseState: 'OPEN' }, { sourceSnapshotSha256: 'a'.repeat(64) }, { boundSignalCount: 9 }, { externalOutcome: 'ACCEPTED' }, { retryAuthorized: true }, { note: 'free text' }]
  const events19 = []
  for (const extra of eventExtras) events19.push(await post(`${caseUrl(M.caseId)}/events`, { ...HOLD_BODY, ...extra }, RA.who))
  const missingKeys19 = [await post(`${caseUrl(M.caseId)}/events`, {}, RA.who), await post(`${caseUrl(M.caseId)}/events`, { priorEventId: M.lastEventId, eventCode: 'RECORD_SNAPSHOT' }, RA.who), await post(`${caseUrl(M.caseId)}/events?actor=x`, HOLD_BODY, RA.who)]
  check(
    'T019',
    'Extra body fields, actor or timestamp: 400',
    [...opened19, ...events19, ...missingKeys19].every((r) => httpRefused(r, 400, 'VALIDATION_ERROR')) && same(await reconCounts(), before15) && (await casesOf(AUM)).length === 0,
    `${openBodies.length} opening bodies (a reason, an actor, a time, an organization, a retry flag, an array) and ${eventExtras.length} event bodies with one extra field (actor, time, sequence, state, digest, count, outcome, retry flag, free text), two incomplete bodies and a query parameter each answer 400; nothing was written`,
  )
  const orgWide = await Promise.all(['/api/claim-reconciliation-cases', '/api/claim-reconciliation-cases?organizationId=x', `/api/organizations/${org}/reconciliation-queue`, `/api/organizations/${org}/reconciliation-cases`, '/api/reconciliation-cases', '/api/reconciliation-queue'].map((path) => get(path)))
  check(
    'T020',
    'No org-wide search or caller-supplied tenant',
    same(routesDeclared, PACKAGE.routes) && orgWide.every((r) => r.status === 404) && !/req\.(body|query|headers)\.(organizationId|facilityId|actorUserId)|x-organization/i.test(routeCode) && /organizationIdOfAttempt|organizationIdOfCase|organizationIdOfFacility/.test(routeCode),
    `the module declares exactly ${routesDeclared.join(', ')}; ${orgWide.length} organization-wide or search paths answer 404; the tenant is always the stored organization of the path's own attempt, case or facility, never a value the caller sends`,
  )

  // ---------------------------------------------------------------- 03: exact source identity (T021–T030)
  section('03 Exact source identity: the case names one exact A9.6 attempt, the same A9.5 intent in both owners, one identity end to end with every single mismatch refused, corrupt owner histories refused, owner readers only, no owner row written')
  const [mainRow] = await prisma.$queryRawUnsafe<any[]>(
    `SELECT id::text AS id, organization_id::text AS "organizationId", facility_id::text AS "facilityId", attempt_id::text AS "attemptId", outbox_intent_id::text AS "outboxIntentId", claim_id::text AS "claimId",
            submission_id::text AS "submissionId", route_type AS "routeType", environment FROM ${CASES} WHERE id = $1::uuid`,
    M.caseId,
  )
  const byIntentId = await get(casePath(AUNK.staged.intentId))
  check(
    'T021',
    'Case binds the exact A9.6 attempt id',
    mainRow.attemptId === idOf(AUNK) && M.attemptId === idOf(AUNK) && mainRow.attemptId !== mainRow.outboxIntentId && byIntentId.status === 404 && (await casesOf(AUNK)).length === 1,
    `the main case names attempt ${idOf(AUNK).slice(0, 8)}… in its row and answer; the attempt's outbox intent id is never an alias: used in the same path it answers ${byIntentId.status}`,
  )
  const ownerViews = await withReadSnapshot(undefined, async (tx) => {
    const a = await getTransportAttemptOf(idOf(AUNK), tx)
    const i = a.ok ? await getOutboxIntentOf(a.value.outboxIntentId, tx) : a
    return { a: a.ok ? a.value : null, i: i.ok ? i.value : null }
  })
  const A = ownerViews.a as NonNullable<typeof ownerViews.a>
  const I = ownerViews.i as any
  check(
    'T022',
    'Attempt points to the same intent in both owners',
    A?.outboxIntentId === AUNK.staged.intentId && I?.intentId === A?.outboxIntentId && mainRow.outboxIntentId === I?.intentId && M.outboxIntentId === I?.intentId,
    `A9.6 names intent ${String(A?.outboxIntentId).slice(0, 8)}…, A9.5 answers that same intent, and the case row and answer carry it`,
  )
  const scopeKeys = ['organizationId', 'facilityId', 'attemptId', 'outboxIntentId', 'claimId', 'submissionId', 'routeType', 'environment'] as const
  const intentKeys = ['organizationId', 'facilityId', 'claimId', 'submissionId', 'routeType', 'environment'] as const
  const exactScope = scopeOfAttempt(A)
  const other = (key: string) => (key === 'routeType' ? 'DHPO_DIRECT' : key === 'environment' ? 'PRODUCTION' : MISSING)
  const caseMismatch = scopeKeys.map((k) => [k, identityMismatch({ ...exactScope, [k]: other(k) }, A, I)] as const)
  const intentMismatch = [...intentKeys, 'intentId' as const].map((k) => [k, identityMismatch(exactScope, A, { ...I, [k]: other(k) })] as const)
  const contractMismatch = [identityMismatch(exactScope, { ...A, contractVersion: 'A9-TRANSPORT-ATTEMPT-2' } as never, I), identityMismatch(exactScope, A, { ...I, contractVersion: 'A9-OUTBOX-INTENT-2' })]
  // The same broken identities as stored rows, judged by the real read and the real opening decision.
  const plantedIdentity = async (keys: string[]) => {
    const out: Record<string, string> = {}
    for (const c of keys) {
      out[`case.${c}`] = await judged([[`UPDATE ${CASES} SET ${c} = $2::uuid WHERE id = $1::uuid`, M.caseId, MISSING]], (tx) => getReconciliationCaseOf(M.caseId, tx))
      out[`attempt.${c}`] = await judged([[`UPDATE ${ATTEMPTS} SET ${c} = $2::uuid WHERE id = $1::uuid`, idOf(AUM), MISSING]], (tx) => evaluateOpeningOf(idOf(AUM), tx))
      if (c !== 'outbox_intent_id') out[`intent.${c}`] = await judged([[`UPDATE ${INTENTS} SET ${c} = $2::uuid WHERE id = $1::uuid`, AUM.staged.intentId, MISSING]], (tx) => evaluateOpeningOf(idOf(AUM), tx))
    }
    return out
  }
  const planted23 = await plantedIdentity(['organization_id', 'facility_id'])
  const scopeOkOf = (keys: readonly string[]) => caseMismatch.filter(([k]) => keys.includes(k)).every(([k, v]) => v === `CASE_${k}`) && intentMismatch.filter(([k]) => keys.includes(k)).every(([k, v]) => v === `INTENT_${k}`)
  const scopeKeys23 = ['organizationId', 'facilityId', 'routeType', 'environment']
  check(
    'T023',
    'Organization, facility, route, environment agree',
    identityMismatch(exactScope, A, I) === null && scopeOkOf(scopeKeys23) && contractMismatch[0] === 'ATTEMPT_CONTRACT' && contractMismatch[1] === 'INTENT_CONTRACT' && Object.values(planted23).every(isIntegrity) &&
      scopeKeys23.every((k) => mainRow[k] === (A as any)[k] && mainRow[k] === I[k] && M[k] === mainRow[k]),
    `the main case, its attempt and its intent agree on ${scopeKeys23.join(', ')}; each single mismatch on the case or the intent side is refused by its own check, another owner contract too; stored mismatches planted in a rolled-back transaction are each an integrity refusal (${Object.entries(planted23).map(([k, v]) => `${k} ${isIntegrity(v) ? v.split('/')[1] : `NOT REFUSED ${v}`}`).join(', ')}) (register change to T023)`,
  )
  const planted24 = await plantedIdentity(['claim_id', 'submission_id', 'outbox_intent_id'])
  const identityKeys24 = ['claimId', 'submissionId', 'outboxIntentId', 'attemptId', 'intentId']
  check(
    'T024',
    'Claim and submission match A9.5 and A9.6',
    scopeOkOf(identityKeys24) && Object.values(planted24).every(isIntegrity) && Object.keys(planted24).length === 8 && ['claimId', 'submissionId'].every((k) => mainRow[k] === (A as any)[k] && mainRow[k] === I[k]) && mainRow.claimId === AUNK.staged.claimId && mainRow.submissionId === AUNK.staged.submissionId,
    `the case's Claim and submission are A9.6's, A9.5's and the fixture's own; each single mismatch of Claim, submission, intent or attempt is refused by its own check, and each stored one is an integrity refusal (${Object.entries(planted24).map(([k, v]) => `${k} ${isIntegrity(v) ? v.split('/')[1] : `NOT REFUSED ${v}`}`).join(', ')}) (register change to T024)`,
  )
  const checksOf = async (table: string) => (await prisma.$queryRawUnsafe<{ n: string }[]>(`SELECT conname AS n FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'c'`, table)).map((r) => r.n)
  const dropChecks = async (table: string): Promise<Array<[string]>> => (await checksOf(table)).map((n) => [`ALTER TABLE ${table} DROP CONSTRAINT "${n}"`])
  const corrupt25 = {
    gap: await judged([[`DELETE FROM ${TEVENTS} WHERE attempt_id = $1::uuid AND sequence = 2`, idOf(ATO)]], (tx) => evaluateOpeningOf(idOf(ATO), tx)),
    'unknown event': await judged([...(await dropChecks(TEVENTS)), [`UPDATE ${TEVENTS} SET event_code = 'SYN_UNKNOWN_EVENT' WHERE attempt_id = $1::uuid AND sequence = 3`, idOf(ATO)]], (tx) => evaluateOpeningOf(idOf(ATO), tx)),
    'no history': await judged([[`DELETE FROM ${TEVENTS} WHERE attempt_id = $1::uuid`, idOf(ATO)]], (tx) => evaluateOpeningOf(idOf(ATO), tx)),
    'gap under an open case': await judged([[`DELETE FROM ${TEVENTS} WHERE attempt_id = $1::uuid AND sequence = 1`, idOf(AUNK)]], (tx) => getReconciliationCaseOf(M.caseId, tx)),
    'gap before an event': await judged([[`DELETE FROM ${TEVENTS} WHERE attempt_id = $1::uuid AND sequence = 1`, idOf(AUNK)]], (tx) => evaluateEventOf(M.caseId, HOLD_BODY, RA.id, tx)),
  }
  const integrityIs409 = /CLAIMS_RECONCILIATION_INTEGRITY: 409/.test(routeCode)
  check(
    'T025',
    'A9.6 gap or unknown event: integrity refusal',
    Object.values(corrupt25).every(isIntegrity) && integrityIs409 && (await openHttp(APREP)).status === 409,
    `an A9.6 chain with a missing event, an unknown event or no event, planted in a rolled-back transaction, is an integrity refusal for the opening, the case read and the event decision (${Object.entries(corrupt25).map(([k, v]) => `${k}: ${v.split('/').pop()}`).join(', ')}), which the routes answer with 409; nothing is guessed from a broken history`,
  )
  const corrupt26 = {
    'no history': await judged([[`DELETE FROM ${OEVENTS} WHERE intent_id = $1::uuid`, AUM.staged.intentId]], (tx) => evaluateOpeningOf(idOf(AUM), tx)),
    gap: await judged([[`DELETE FROM ${OEVENTS} WHERE intent_id = $1::uuid AND sequence = 1`, AHD.staged.intentId]], (tx) => evaluateOpeningOf(idOf(AHD), tx)),
    'unknown event': await judged([...(await dropChecks(OEVENTS)), [`UPDATE ${OEVENTS} SET event_code = 'SYN_UNKNOWN_EVENT' WHERE intent_id = $1::uuid AND sequence = 1`, AUM.staged.intentId]], (tx) => evaluateOpeningOf(idOf(AUM), tx)),
    'under an open case': await judged([[`DELETE FROM ${OEVENTS} WHERE intent_id = $1::uuid`, AUNK.staged.intentId]], (tx) => getReconciliationCaseOf(M.caseId, tx)),
  }
  check(
    'T026',
    'A9.5 chain corruption: integrity refusal',
    Object.values(corrupt26).every(isIntegrity) && integrityIs409,
    `an A9.5 history that is missing, has a gap or holds an unknown event, planted in a rolled-back transaction, is an integrity refusal for the opening and the case read (${Object.entries(corrupt26).map(([k, v]) => `${k}: ${v.split('/').pop()}`).join(', ')}), answered with 409`,
  )
  const ownerImports = [...new Set(importSources.filter((s) => /claims-exchange-(outbox|transport|inbound|profile|route)\/|exchange-intent|dubai-claim-mapping|claim-/.test(s)))].sort()
  const expectedOwnerImports = [
    '../claims-exchange-inbound/inbound.service.ts', '../claims-exchange-inbound/inbound.types.ts', '../claims-exchange-outbox/outbox.service.ts', '../claims-exchange-outbox/outbox.types.ts',
    '../claims-exchange-profile/claims-exchange-profile.types.ts', '../claims-exchange-transport/transport.repository.ts', '../claims-exchange-transport/transport.service.ts', '../claims-exchange-transport/transport.types.ts',
  ]
  const ownerTableNames = moduleProduction.code.match(/claims_exchange_(outbox|transport|inbound|profile)_\w+/g) ?? []
  const readOnly27 = await byApp(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY')
    const opening = await evaluateOpeningOf(idOf(AUM), tx)
    const view = await getReconciliationCaseOf(M.caseId, tx)
    if (!opening.ok || !view.ok) throw new Error('refused in a read-only transaction')
  })
  check(
    'T027',
    'Snapshot reads only transaction-aware readers',
    same(ownerImports, expectedOwnerImports) && ownerTableNames.length === 0 && readOnly27 === '' && /getTransportAttemptOf\(attemptId, tx\)/.test(serviceCode) && /getOutboxIntentOf\(attempt\.outboxIntentId, tx\)/.test(serviceCode) &&
      /listInboundSignalsForAttemptOf\(attempt\.attemptId, tx, page\)/.test(serviceCode) && /listInboundEvidenceForFacilityOf\(facilityId, tx, page\)/.test(serviceCode) && !/ingestSyntheticInboundFixture|getInboundSignalsForAttempt\b/.test(moduleProduction.code),
    `the module imports exactly the owners' services, types and the A9.6 ownership lookup (${ownerImports.length}); its code names no A9.5, A9.6 or A9.7 table (${ownerTableNames.length}), so it holds no raw SQL on them; each owner reader is given the caller's own transaction; the opening decision and the case read both complete inside a READ ONLY transaction (register change to T027)`,
  )
  const transport28 = await transportDigest()
  const writerRights = await prisma.$queryRawUnsafe<{ t: string; w: boolean }[]>(
    `SELECT c.relname AS t, (has_table_privilege($1, c.oid, 'INSERT') OR has_table_privilege($1, c.oid, 'UPDATE') OR has_table_privilege($1, c.oid, 'DELETE') OR has_table_privilege($1, c.oid, 'TRUNCATE')) AS w
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`,
    RECONCILIATION_WRITER_ROLE,
  )
  const writable = writerRights.filter((r) => r.w).map((r) => r.t)
  check(
    'T028',
    'No A9.6 invocation or status write',
    same(transport28, transportAtSetup) && !/prepareSyntheticAttempt|invokeSyntheticAttempt|transport\.port|syntheticFixtureId/.test(moduleProduction.code) && ![ATTEMPTS, TEVENTS].some((t) => writable.includes(t)),
    `after every case operation so far the A9.6 attempts (${transport28.na}) and events (${transport28.ne}) hash exactly as after the fixtures; the module calls no A9.6 preparation, invocation or port, and its writer may write neither table`,
  )
  const evidence29 = await evidenceIntact()
  check(
    'T029',
    'No A9.7 envelope or normalization write',
    evidence29.ok && ![ENVELOPES, NORMS].some((t) => writable.includes(t)) && !moduleProduction.code.includes(ENVELOPES) && !moduleProduction.code.includes(NORMS) && !/inboundWriter/.test(moduleProduction.code),
    `all ${evidence29.rows} A9.7 records are exactly as they were when recorded; the module names neither A9.7 table and never uses A9.7's writer, and its own writer may write neither (register change to T029)`,
  )
  check(
    'T030',
    'No A6, A7 or CRG ownership duplicated',
    sameSet(writable, [CASES, CEVENTS, 'audit_events']) && !importSources.some((s) => /\/(claim-|claims\/|revenue|evidence-case|coding-|exception-|remediation)/.test(s)) && same(await columnsOf(CASES), PACKAGE.caseColumns) && same(await columnsOf(CEVENTS), PACKAGE.eventColumns) &&
      ![...PACKAGE.caseColumns, ...PACKAGE.eventColumns].some((c) => /amount|currency|payment|payload|diagnos|procedure|lifecycle|release|decision|denial/.test(c)),
    `the reconciliation writer may write only ${writable.sort().join(', ')} of ${writerRights.length} tables; the module imports no A6, A7, A8 or CRG module; its two tables hold exactly their ${PACKAGE.caseColumns.length} and ${PACKAGE.eventColumns.length} columns, none of them financial, clinical or a lifecycle state`,
  )

  // ---------------------------------------------------------------- 04: case admission (T031–T040)
  section('04 Case admission: INVOCATION_UNKNOWN and REFERRED_UNRESOLVED open in every class, SYNTHETIC_OBSERVED only for mixed known signals, PREPARED and ABANDONED never, one case per attempt, an exact replay without a write, a derived reason')
  // An opening whose row, event and journal entry are exactly the expected ones.
  const openedExactly = async (r: { status: number; body: any }, a: { view: any }, reason: string, category: string, counts: [number, number, number]) => {
    const rows = r.status === 201 ? await eventRowsOf(r.body.caseId) : []
    return r.status === 201 && viewExact(r.body) && r.body.attemptId === idOf(a) && r.body.caseState === 'OPEN' && r.body.openReason === reason && r.body.evidenceCategory === category &&
      same([r.body.boundSignalCount, r.body.knownSignalCount, r.body.unmappedBoundCount], counts) && r.body.evidenceChanged === false && r.body.lastSequence === 1 && rows.length === 1 && rows[0].event_code === 'OPEN_CASE' && rows[0].reason_code === reason &&
      rows[0].sha === (await independentDigest(idOf(a))) && rows[0].sha === r.body.sourceSnapshotSha256 && rows[0].b === counts[0] && rows[0].u === counts[2] && (await casesOf(a)).length === 1
  }
  const mainExact = await openedExactly(MAIN, AUNK, 'INVOCATION_UNKNOWN', 'NO_BOUND_SIGNAL', [0, 0, 0])
  const before31 = await reconCounts()
  const aum31 = await openHttp(AUM)
  check(
    'T031',
    'INVOCATION_UNKNOWN opens one unresolved case',
    mainExact && same(afterMain, plus(beforeMain, 1, 1)) && (await openedExactly(aum31, AUM, 'INVOCATION_UNKNOWN', 'UNMAPPED_BOUND_ONLY', [2, 0, 2])) && same(await reconCounts(), plus(before31, 1, 1)),
    `AUNK's attempt opened one case with one OPEN_CASE and one journal entry, reason INVOCATION_UNKNOWN, class ${M.evidenceCategory}; AUM's, whose only evidence is two unmapped records, opened too, class ${aum31.body?.evidenceCategory} (register change to T031)`,
  )
  const before32 = await reconCounts()
  const ato32 = await openHttp(ATO)
  const awc32 = await openHttp(AWC)
  const aur32 = await openHttp(AUR)
  const ok32 = (await openedExactly(ato32, ATO, 'REFERRED_UNRESOLVED', 'NO_BOUND_SIGNAL', [0, 0, 0])) && (await openedExactly(awc32, AWC, 'REFERRED_UNRESOLVED', 'ONE_BOUND_SIGNAL', [1, 1, 0])) && (await openedExactly(aur32, AUR, 'REFERRED_UNRESOLVED', 'UNMAPPED_BOUND_ONLY', [1, 0, 1]))
  check(
    'T032',
    'REFERRED_UNRESOLVED opens a case, no resend',
    ok32 && same(await reconCounts(), plus(before32, 3, 3)) && same(await transportDigest(), transportAtSetup) && same(await outboxDigest(), outboxAtSetup),
    `three referred attempts (a timeout without evidence, a wrong correlation with one format rejection, a timeout with only unmapped evidence) each opened one case, reason REFERRED_UNRESOLVED (${[ato32, awc32, aur32].map((r) => r.body?.evidenceCategory).join(', ')}); no A9.6 attempt or event and no A9.5 event was added: nothing was sent again`,
  )
  const before33 = await reconCounts()
  const amix33 = await openHttp(AMIX)
  check(
    'T033',
    'SYNTHETIC_OBSERVED with mixed labels opens',
    (await openedExactly(amix33, AMIX, 'MIXED_SYNTHETIC_SIGNALS', 'MIXED_BOUND_SIGNALS', [3, 2, 1])) && same(await reconCounts(), plus(before33, 1, 1)),
    `AMIX's observed attempt, with a receipt, a business rejection and an unmapped record, opened one investigation, reason MIXED_SYNTHETIC_SIGNALS, on its two known signals of different kinds (${httpVerdict(amix33)}); neither label is preferred`,
  )
  const before34 = await reconCounts()
  const aprep34 = await openHttp(APREP)
  const eval34 = await withReadSnapshot(undefined, (tx) => evaluateOpeningOf(idOf(APREP), tx))
  check(
    'T034',
    'PREPARED without BEGIN refused',
    httpRefused(aprep34, 409, 'CLAIMS_RECONCILIATION_NOT_UNCERTAIN') && !eval34.ok && eval34.check === 'PREPARED' && same(await reconCounts(), before34) && (await casesOf(APREP)).length === 0,
    `an attempt that never began is refused with 409 CLAIMS_RECONCILIATION_NOT_UNCERTAIN: nothing was invoked, so nothing is uncertain; no row was written`,
  )
  const abandoned35 = await judged(
    [
      [
        `INSERT INTO ${TEVENTS} (id, attempt_id, organization_id, facility_id, sequence, event_code, reason_code, prior_event_id, actor_user_id, actor_membership_id, contract_version)
         SELECT gen_random_uuid(), attempt_id, organization_id, facility_id, 2, 'ABANDON_BEFORE_START', 'REQUEST_WITHDRAWN', id, actor_user_id, actor_membership_id, contract_version FROM ${TEVENTS} WHERE attempt_id = $1::uuid AND sequence = 1`,
        idOf(APREP),
      ],
    ],
    (tx) => evaluateOpeningOf(idOf(APREP), tx),
  )
  check(
    'T035',
    'ABANDONED_PRE_START is not uncertain',
    abandoned35 === 'CLAIMS_RECONCILIATION_NOT_UNCERTAIN/ABANDONED_PRE_START' && openReasonOf('ABANDONED_PRE_START', 'MIXED_BOUND_SIGNALS') === null && (await casesOf(APREP)).length === 0,
    `no accepted route abandons an attempt, so the abandonment is planted in a rolled-back transaction: the real opening decision answers ${abandoned35}; no evidence class would open it`,
  )
  const before36 = await reconCounts()
  const refused36 = { AOBS: await openHttp(AOBS), AONE: await openHttp(AONE), AMUL: await openHttp(AMUL), AUO: await openHttp(AUO) }
  const classes36: Record<string, string> = {}
  for (const [label, a] of Object.entries({ AOBS, AONE, AMUL, AUO })) classes36[label] = (await checkpointNow(idOf(a))).evidenceCategory
  check(
    'T036',
    'SYNTHETIC_OBSERVED without conflict not uncertain',
    Object.values(refused36).every((r) => httpRefused(r, 409, 'CLAIMS_RECONCILIATION_NOT_UNCERTAIN')) && same(classes36, { AOBS: 'NO_BOUND_SIGNAL', AONE: 'ONE_BOUND_SIGNAL', AMUL: 'MULTIPLE_BOUND_SIGNALS', AUO: 'UNMAPPED_BOUND_ONLY' }) && same(await reconCounts(), before36) &&
      PACKAGE.categories.filter((c) => openReasonOf('SYNTHETIC_OBSERVED', c as never) !== null).join() === 'MIXED_BOUND_SIGNALS',
    `four observed attempts without conflicting known signals are each refused 409: ${Object.entries(classes36).map(([label, c]) => `${label} ${c}`).join(', ')}; a known and an unmapped record of one kind are no conflict (register change to T036)`,
  )
  const receipts37 = [M, aum31.body, ato32.body, awc32.body, aur32.body, amix33.body]
  const attempt37 = (await transportRead(idOf(AMIX))).body
  check(
    'T037',
    'Fixture observation proves no real receipt',
    receipts37.every(noConclusion) && attempt37?.state === 'SYNTHETIC_OBSERVED' && attempt37?.externalReceiptStatus === 'NOT_ESTABLISHED' && !PACKAGE.viewKeys.some((k) => /receipt|acknowledg|accepted/i.test(k)),
    `AMIX's attempt was observed by the synthetic fixture and holds a synthetic receipt, yet its case answers externalOutcome, payerDecision and paymentStatus ${NOT_ESTABLISHED}, as every one of the ${receipts37.length} cases does; no answer key could state a receipt`,
  )
  const before38 = await reconCounts()
  const pair38 = await Promise.all([openHttp(ACON, RA.who), openHttp(ACON, RB.who)])
  const acon = pair38.find((r) => r.status === 201)?.body
  check(
    'T038',
    'One case per attempt despite competing requests',
    sameSet(pair38.map((r) => String(r.status)), ['200', '201']) && pair38.every((r) => r.body.caseId === acon?.caseId) && same(await reconCounts(), plus(before38, 1, 1)) && (await casesOf(ACON)).length === 1 &&
      /CREATE UNIQUE INDEX claims_exchange_reconciliation_cases_attempt_id_key ON public\.claims_exchange_reconciliation_cases USING btree \(attempt_id\)/.test(await indexDef(`${CASES}_attempt_id_key`)),
    `two members opening ACON's attempt at the same time got ${pair38.map((r) => r.status).join(' and ')} with one case id; one case, one OPEN_CASE and one journal entry exist, held by UNIQUE (attempt_id) (T081 repeats it 20-way)`,
  )
  const digest39 = await tableDigest([CASES, CEVENTS, 'audit_events'])
  const replay39 = [await openHttp(AUNK), await openHttp(AUNK, RB.who), await post(casePath(idOf(AUNK)), undefined, RA.who)]
  check(
    'T039',
    'Exact replay returns the original; no extra event',
    replay39.every((r) => r.status === 200 && stable(r.body) === stable(M)) && same(await tableDigest([CASES, CEVENTS, 'audit_events']), digest39),
    `opening AUNK's attempt again — by the same member, by another and with no body — answers 200 with the original case unchanged in every field but evaluatedAt; the cases, the events and the whole audit journal hash exactly as before`,
  )
  const injected40 = []
  for (const body of [{ openReason: 'MIXED_SYNTHETIC_SIGNALS' }, { reasonCode: 'REFERRED_UNRESOLVED' }, { reason: 'because' }, { openReason: null }]) injected40.push(await openHttp(AFLT, RA.who, body))
  injected40.push(await eventHttp(M.caseId, M.lastEventId, 'OPEN_CASE', 'MIXED_SYNTHETIC_SIGNALS'))
  const sqlReason40 = await directCase({ event: { reason_code: 'MIXED_SYNTHETIC_SIGNALS', bound_signal_count: 2 } })
  check(
    'T040',
    'Opening reason cannot be client-injected',
    injected40.every((r) => httpRefused(r, 400, 'VALIDATION_ERROR')) && (await casesOf(AFLT)).length === 0 && /claims_exchange_reconciliation_uncertain/.test(sqlReason40) && same(receipts37.map((v) => v.openReason), ['INVOCATION_UNKNOWN', 'INVOCATION_UNKNOWN', 'REFERRED_UNRESOLVED', 'REFERRED_UNRESOLVED', 'REFERRED_UNRESOLVED', 'MIXED_SYNTHETIC_SIGNALS']),
    `${injected40.length} requests naming a reason, OPEN_CASE as an event included, answer 400; every recorded reason is the one the attempt's own state gives; a direct OPEN_CASE by the writer login with another reason is refused by the database too (${guardOf(sqlReason40)})`,
  )

  // ---------------------------------------------------------------- 05: source checkpoint digest (T041–T050)
  section('05 Source checkpoint digest: a complete 250-record checkpoint equal to an independent hash, a new envelope and each owner head changing it, canonical order, quarantine outside it, every page and item fault refused, no evidence content copied')
  const bulk = [await checkpointNow(idOf(ABULK)), await checkpointNow(idOf(ABULK))]
  const bulkFacts = await ownerFacts(idOf(ABULK))
  const bulkUnmapped = bulkFacts.signals.filter((s) => s[3] === 'UNMAPPED_SIGNAL').length
  check(
    'T041',
    'Identical owner facts give one stable digest',
    bulk[0].snapshotSha256 === bulk[1].snapshotSha256 && bulk[0].snapshotSha256 === digestOfFacts(bulkFacts) && /^[0-9a-f]{64}$/.test(bulk[0].snapshotSha256) && same(bulk[0].pages, [100, 100, 50]) && bulkFacts.signals.length === BULK_RECORDS &&
      bulk[0].boundSignalCount === BULK_RECORDS && bulk[0].unmappedBoundCount === bulkUnmapped && bulkUnmapped === 50 && bulk[0].knownSignalCount === BULK_RECORDS - bulkUnmapped,
    `ABULK's ${bulk[0].boundSignalCount} BOUND records were read in ${bulk[0].pages.length} pages (${bulk[0].pages.join('+')}); two snapshots give one digest ${bulk[0].snapshotSha256.slice(0, 12)}…, equal to the hash this suite computes from plain SQL without A9.8 code; the counts are exact: ${bulk[0].knownSignalCount} known, ${bulk[0].unmappedBoundCount} unmapped (register change to T041)`,
  )
  const auo42 = [(await checkpointNow(idOf(AUO))).snapshotSha256]
  await bound('S05-UNKNOWN-CODE', AUO)
  auo42.push((await checkpointNow(idOf(AUO))).snapshotSha256)
  await bound('S12-RECEIPT', AUO)
  auo42.push((await checkpointNow(idOf(AUO))).snapshotSha256)
  check(
    'T042',
    'One new BOUND envelope changes the digest',
    new Set(auo42).size === 3 && auo42[2] === (await independentDigest(idOf(AUO))),
    `AUO's digest changed with one more unmapped envelope and again with one known envelope (${auo42.map((d) => d.slice(0, 8)).join(' → ')}); the last equals the independent hash (register change to T042)`,
  )
  const headsAgree = heads.length === 3 && heads.every((h) => h.service === h.independent)
  check(
    'T043',
    'A9.6 head change alters the digest',
    headsAgree && heads[0].service !== heads[1].service && heads[0].attemptSequence === 1 && heads[1].attemptSequence === 2 && heads[0].intentSequence === heads[1].intentSequence,
    `AHD, without any evidence: when A9.6 recorded its BEGIN (sequence ${heads[0]?.attemptSequence} → ${heads[1]?.attemptSequence}) the digest changed ${heads[0]?.service.slice(0, 8)} → ${heads[1]?.service.slice(0, 8)}, with A9.5's head still at ${heads[1]?.intentSequence}; each equals the independent hash`,
  )
  check(
    'T044',
    'A9.5 head change alters the digest',
    headsAgree && heads[1].service !== heads[2].service && heads[2].intentSequence === heads[1].intentSequence + 1 && heads[2].attemptSequence === heads[1].attemptSequence && heldIntent !== null,
    `when A9.5 recorded an internal hold on AHD's intent (sequence ${heads[1]?.intentSequence} → ${heads[2]?.intentSequence}) the digest changed ${heads[1]?.service.slice(0, 8)} → ${heads[2]?.service.slice(0, 8)}, with A9.6's head unchanged; each equals the independent hash`,
  )
  const ownersOf = async (attemptId: string) =>
    withReadSnapshot(undefined, async (tx) => {
      const a = await getTransportAttemptOf(attemptId, tx)
      if (!a.ok) throw new Error(`owner view of ${attemptId}: ${a.code}`)
      const i = await getOutboxIntentOf(a.value.outboxIntentId, tx)
      if (!i.ok) throw new Error(`owner view of ${attemptId}: ${i.code}`)
      return { attempt: a.value, intent: i.value }
    })
  const everyItemOf = async (attemptId: string) =>
    withReadSnapshot(undefined, async (tx) => {
      const items: InboundEvidenceDto[] = []
      let after: string | undefined
      do {
        const r = await listInboundSignalsForAttemptOf(attemptId, tx, after === undefined ? { limit: 100 } : { limit: 100, after })
        if (!r.ok) throw new Error(`evidence of ${attemptId}: ${r.code}`)
        items.push(...r.value.items)
        after = r.value.nextCursor ?? undefined
      } while (after !== undefined)
      return items
    })
  // A page source that plays back the given answers, one per request.
  const scripted = (answers: unknown[]): EvidencePageSource => {
    let next = 0
    return async () => answers[Math.min(next++, answers.length - 1)] as never
  }
  const page = (items: unknown[], nextCursor: unknown = null) => ({ ok: true, value: { items, nextCursor } })
  const bulkOwners = await ownersOf(idOf(ABULK))
  const arrival = await everyItemOf(idOf(ABULK))
  const inPages = (items: unknown[]) => [page(items.slice(0, 100), 'c1'), page(items.slice(100, 200), 'c2'), page(items.slice(200))]
  const shuffled = arrival.map((item, i) => ({ item, k: (i * 97) % arrival.length })).sort((a, b) => a.k - b.k).map((x) => x.item)
  const digestOfOrder = async (items: unknown[]) => {
    const r = await assembleCheckpoint(scopeOfAttempt(bulkOwners.attempt), bulkOwners.attempt, bulkOwners.intent, scripted(inPages(items)))
    return r.ok ? r.value.snapshotSha256 : `${r.code}/${r.check}`
  }
  const orders45 = [await digestOfOrder(arrival), await digestOfOrder([...arrival].reverse()), await digestOfOrder(shuffled)]
  const arrivalIds = arrival.map((i) => i.envelopeId)
  check(
    'T045',
    'Evidence sorted by envelope id, not arrival',
    arrival.length === BULK_RECORDS && !same(arrivalIds, [...arrivalIds].sort()) && orders45.every((d) => d === bulk[0].snapshotSha256) && same(bulkFacts.signals.map((s) => s[0]), [...arrivalIds].sort()),
    `A9.7 returns ABULK's ${arrival.length} records in arrival order, which is not envelope-id order; the same records in arrival, reversed and shuffled order over three pages give the one digest ${orders45[0].slice(0, 12)}…, whose material is in canonical envelope-id order (register change to T045)`,
  )
  const quarantineBefore = { unk: (await checkpointNow(idOf(AUNK))).snapshotSha256, bulk: bulk[0].snapshotSha256, f2: (await checkpointNow(idOf(AF2))).snapshotSha256 }
  const quarantined46 = [
    await ingestAs('S06-INVALID-UTF8', null, scopeOf(FS)),
    await ingestAs('S01-RECEIPT', randomUUID(), scopeOf(FS)),
    await ingestAs('S01-RECEIPT', idOf(AF2), scopeOf(FS)),
    await ingestAs('S01-RECEIPT', idOf(APREP), scopeOf(FS)),
    await ingestAs('S01-RECEIPT', idOf(AUNK), scopeOf(F2)),
    await ingestAs('S03-REJECT-BUSINESS', idOf(AUNK), scopeOf(FO, O, otherOrg)),
  ]
  const reasons46 = quarantined46.map((r) => (r.ok ? `${r.value.evidence.correlation}/${r.value.evidence.quarantineReason}` : r.code))
  const quarantineAfter = { unk: (await checkpointNow(idOf(AUNK))).snapshotSha256, bulk: (await checkpointNow(idOf(ABULK))).snapshotSha256, f2: (await checkpointNow(idOf(AF2))).snapshotSha256 }
  const queue46 = await get(queuePath(FS.id))
  const quarantineRows = await prisma.$queryRawUnsafe<{ r: string; n: number }[]>(`SELECT quarantine_reason AS r, count(*)::int AS n FROM ${NORMS} WHERE facility_id = $1::uuid AND correlation = 'QUARANTINED' GROUP BY 1`, FS.id)
  const evidenceAtFs = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${NORMS} WHERE facility_id = $1::uuid`, FS.id))[0].n
  const reasonMap = (value: Record<string, number> | null) => Object.entries(value ?? {}).map(([k, n]) => `${k}=${n}`)
  check(
    'T046',
    'Facility quarantine excluded from the digest',
    same(reasons46, ['MALFORMED_FIXTURE', 'ATTEMPT_NOT_FOUND', 'SCOPE_MISMATCH', 'ATTEMPT_NOT_BEGUN', 'SCOPE_MISMATCH', 'ATTEMPT_NOT_FOUND'].map((r) => `QUARANTINED/${r}`)) && same(quarantineAfter, quarantineBefore) && evidenceAtFs > 200 &&
      queue46.body?.quarantinedEvidence?.complete === true && queue46.body.quarantinedEvidence.total === 4 && sameSet(reasonMap(queue46.body.quarantinedEvidence.byReason), quarantineRows.map((r) => `${r.r}=${r.n}`)),
    `six records were quarantined (${[...new Set(reasons46)].map((r) => r.split('/')[1]).join(', ')}), naming AUNK's and AF2's attempts among others; the digests of AUNK, ABULK and AF2 did not change; the queue counts FS's ${queue46.body?.quarantinedEvidence?.total} quarantined records apart from every case, read over ${Math.ceil(evidenceAtFs / 100)} pages of ${evidenceAtFs} (register change to T046)`,
  )
  const amixOwners = await ownersOf(idOf(AMIX))
  const amixItems = await everyItemOf(idOf(AMIX))
  const sourceOf = (over: Partial<SnapshotSource> = {}): SnapshotSource => ({
    organizationId: amixOwners.attempt.organizationId, facilityId: amixOwners.attempt.facilityId, attemptId: amixOwners.attempt.attemptId, outboxIntentId: amixOwners.attempt.outboxIntentId,
    outboxLastEventId: amixOwners.intent.latestEventId, outboxLastSequence: amixOwners.intent.lastSequence, attemptLastEventId: amixOwners.attempt.lastEventId, attemptLastSequence: amixOwners.attempt.lastSequence,
    boundSignals: amixItems.map((i) => ({ envelopeId: i.envelopeId, envelopeSha256: i.envelopeSha256, correlation: 'BOUND', signal: i.signal })), ...over,
  })
  const hashOf = (over: Partial<SnapshotSource> = {}) => {
    const r = snapshotSha256(sourceOf(over))
    return r.ok ? r.value : `${r.code}/${r.check}`
  }
  const amixSignals = sourceOf().boundSignals
  const withSignal = (at: number, over: Partial<BoundSignal>) => ({ boundSignals: amixSignals.map((s, i) => (i === at ? { ...s, ...over } : s)) })
  const unmappedAt = amixSignals.findIndex((s) => s.signal === 'UNMAPPED_SIGNAL')
  const amixDigest = (await checkpointNow(idOf(AMIX))).snapshotSha256
  const pinned47 = [hashOf(withSignal(0, { signal: 'PROCESSING_PENDING_OBSERVED' })), hashOf(withSignal(unmappedAt, { signal: 'PROCESSING_PENDING_OBSERVED' })), hashOf(withSignal(0, { envelopeSha256: 'b'.repeat(64) })), hashOf(withSignal(0, { envelopeId: randomUUID() }))]
  check(
    'T047',
    'Signal name and envelope SHA-256 pinned',
    unmappedAt >= 0 && hashOf() === amixDigest && new Set([amixDigest, ...pinned47]).size === 5 && pinned47.every((d) => /^[0-9a-f]{64}$/.test(d)),
    `starting from AMIX's own digest, another name on one known signal, another name on its UNMAPPED_SIGNAL, another envelope digest and another envelope id each give a different digest (register change to T047)`,
  )
  const amixFacts = await ownerFacts(idOf(AMIX))
  const m48 = ['A9-RECON-SNAPSHOT-1', amixFacts.o, amixFacts.f, amixFacts.a, amixFacts.i, amixFacts.oe, amixFacts.os, amixFacts.ae, amixFacts.an, amixFacts.signals]
  const hash48 = (value: unknown) => sha256Of(Buffer.from(JSON.stringify(value), 'utf8'))
  const wrong48 = [hash48(['A9-RECON-SNAPSHOT-2', ...m48.slice(1)]), hash48(m48.slice(1)), hash48([m48[0], m48[2], m48[1], ...m48.slice(3)]), hash48([...m48.slice(0, 5), m48[7], m48[8], m48[5], m48[6], m48[9]]), hash48({ material: m48 })]
  const stored48 = (await eventRowsOf(amix33.body.caseId))[0].sha
  check(
    'T048',
    'Exact domain, version and JSON array order',
    hash48(m48) === amixDigest && stored48 === amixDigest && !wrong48.includes(amixDigest) && new Set(wrong48).size === 5,
    `the SHA-256 of the JSON array [domain, organization, facility, attempt, intent, intent event, intent sequence, attempt event, attempt sequence, evidence], built here from SQL, is AMIX's digest and the one stored with its OPEN_CASE; another version, no domain, swapped tenant fields, swapped owner heads or an object each give another hash`,
  )
  const good = amixItems[0]
  const fullPage = () => Array.from({ length: 100 }, () => ({ ...good, envelopeId: randomUUID() }))
  const judgePages = async (source: EvidencePageSource) => {
    const r = await assembleCheckpoint(scopeOfAttempt(amixOwners.attempt), amixOwners.attempt, amixOwners.intent, source)
    return r.ok ? 'ACCEPTED' : `${r.code.replace('CLAIMS_RECONCILIATION_', '')}/${r.check}`
  }
  const item = (over: Record<string, unknown>) => scripted([page([{ ...good, ...over }])])
  let endless = 0
  const faults49: [string, EvidencePageSource][] = [
    ['INTEGRITY/INBOUND_OWNER', scripted([{ ok: false, code: 'NOT_FOUND', message: '' }])],
    ['INTEGRITY/INBOUND_OWNER', scripted([{ ok: false, code: 'CLAIMS_INBOUND_INTEGRITY', message: '' }])],
    ['EVIDENCE_INCOMPLETE/PAGE_REFUSED', scripted([page(fullPage(), 'c1'), { ok: false, code: 'VALIDATION_ERROR', message: '' }])],
    ['EVIDENCE_INCOMPLETE/PAGE_SHAPE', scripted([{ ok: true, value: null }])],
    ['EVIDENCE_INCOMPLETE/PAGE_SHAPE', scripted([page([...fullPage(), good])])],
    ['EVIDENCE_INCOMPLETE/PAGE_SHAPE', scripted([page(fullPage(), '')])],
    ['EVIDENCE_INCOMPLETE/PAGE_EMPTY', scripted([page(fullPage(), 'c1'), page([])])],
    ['EVIDENCE_INCOMPLETE/PAGE_SHORT', scripted([page([good], 'c1')])],
    ['EVIDENCE_INCOMPLETE/CURSOR_REPEATED', scripted([page(fullPage(), 'c1'), page(fullPage(), 'c1')])],
    ['EVIDENCE_INCOMPLETE/PAGE_LIMIT', async () => page(fullPage(), `c${(endless += 1)}`) as never],
    ['INTEGRITY/ITEM_SHAPE', scripted([page([null])])],
    ['INTEGRITY/ITEM_CONTRACT', item({ contractVersion: 'A9-INBOUND-EVIDENCE-2' })],
    ['INTEGRITY/ITEM_ATTEMPT', item({ attemptId: idOf(AUNK) })],
    ['INTEGRITY/ITEM_CORRELATION', item({ correlation: 'QUARANTINED' })],
    ['INTEGRITY/ITEM_CORRELATION', item({ quarantineReason: 'SCOPE_MISMATCH' })],
    ['INTEGRITY/ITEM_ENVELOPE', item({ envelopeId: good.envelopeId.toUpperCase().replace(/^./, 'G') })],
    ['INTEGRITY/ITEM_DIGEST', item({ envelopeSha256: 'A'.repeat(64) })],
    ['INTEGRITY/ITEM_SIGNAL', item({ signal: 'PAID' })],
    ['INTEGRITY/ITEM_DUPLICATE', scripted([page([good, good])])],
  ]
  const judged49: string[] = []
  for (const [, source] of faults49) judged49.push(await judgePages(source))
  const malformed49 = [
    hashOf({ organizationId: 'not-a-uuid' }), hashOf({ facilityId: FS.id.toUpperCase().replace(/^./, 'G') }), hashOf({ attemptId: '' }), hashOf({ outboxIntentId: `${MISSING} ` }), hashOf({ outboxLastEventId: 'x' }), hashOf({ attemptLastEventId: 'x' }),
    hashOf({ outboxLastSequence: 0 }), hashOf({ attemptLastSequence: 1.5 }), hashOf(withSignal(0, { envelopeSha256: 'a'.repeat(63) })), hashOf(withSignal(0, { envelopeSha256: 'A'.repeat(64) })), hashOf(withSignal(0, { envelopeId: 'x' })),
    hashOf(withSignal(0, { signal: 'PAID' as InboundSignal })),
  ]
  const wrongFaults = faults49.filter(([expected], i) => judged49[i] !== expected).map(([expected], i) => `${expected}≠${judged49[i]}`)
  check(
    'T049',
    'Malformed digest, UUID or page refused',
    wrongFaults.length === 0 && (await judgePages(item({}))) === 'ACCEPTED' && endless === MAX_CHECKPOINT_PAGES && malformed49.every((d) => d === 'CLAIMS_RECONCILIATION_INTEGRITY/SNAPSHOT_INPUT'),
    `${faults49.length} page and item faults are each refused by their own check with no digest or count (${[...new Set(faults49.map(([e]) => e.split('/')[1]))].join(', ')}); reading stops at ${endless} pages; ${malformed49.length} malformed UUID, sequence, digest or signal inputs are never hashed${wrongFaults.length ? ` — WRONG: ${wrongFaults.join('; ')}` : ''} (register change to T049)`,
  )
  const storedText = async () =>
    (
      await prisma.$queryRawUnsafe<{ t: string }[]>(
        `SELECT coalesce((SELECT string_agg(row_to_json(c)::text, '') FROM ${CASES} c), '') || coalesce((SELECT string_agg(row_to_json(e)::text, '') FROM ${CEVENTS} e), '') ||
                coalesce((SELECT string_agg(row_to_json(j)::text, '') FROM audit_events j WHERE j.action_code = $1), '') AS t`,
        AUDIT_ACTION,
      )
    )[0].t
  const envelopeFacts = [...amixItems, ...arrival].flatMap((i) => [i.envelopeId, i.envelopeSha256, i.fixtureMessageId])
  const copied = async () => {
    const text = `${await storedText()}${JSON.stringify(reconBodies.map((b) => b.body))}`
    return [...leaksEvidence(text), ...envelopeFacts.filter((f) => text.includes(f))]
  }
  const copied50 = await copied()
  check(
    'T050',
    'No envelope, payer text or PHI copied',
    copied50.length === 0 && ![...PACKAGE.caseColumns, ...PACKAGE.eventColumns].some((c) => /bytes|envelope|signal_name|signal_code|patient|member|name|text|xml/.test(c) && !/membership/.test(c)),
    `the two tables, the A9.8 journal entries and all ${reconBodies.length} A9.8 answers hold no fixture text, signal name, envelope id, envelope digest or message id of ${amixItems.length + arrival.length} evidence records${copied50.length ? ` — FOUND: ${copied50.slice(0, 5).join(', ')}` : ''}; only the checkpoint digest and its counts are kept`,
  )

  // ---------------------------------------------------------------- 06: classification and truth (T051–T060)
  section('06 Classification and truth: the five classes judged on known signals with exact counts, unmapped evidence never a success, a rejection never a denial, a receipt never a payment, foreign evidence unassigned, no retry and no external outcome on any path')
  type Class = { evidenceCategory: string; boundSignalCount: number; knownSignalCount: number; unmappedBoundCount: number }
  const classOf = (c: Class) => `${c.evidenceCategory} ${c.boundSignalCount}/${c.knownSignalCount}/${c.unmappedBoundCount}`
  const pure = (...signals: InboundSignal[]) => classOf(classifyEvidence(signals))
  const live = async (a: { view: any }) => classOf(await checkpointNow(idOf(a)))
  const live51 = { AUNK: await live(AUNK), AOBS: await live(AOBS), AUM: await live(AUM) }
  check(
    'T051',
    'Zero BOUND signals: NO_BOUND_SIGNAL',
    same(live51, { AUNK: 'NO_BOUND_SIGNAL 0/0/0', AOBS: 'NO_BOUND_SIGNAL 0/0/0', AUM: 'UNMAPPED_BOUND_ONLY 2/0/2' }) && pure() === 'NO_BOUND_SIGNAL 0/0/0' && pure('UNMAPPED_SIGNAL') === 'UNMAPPED_BOUND_ONLY 1/0/1',
    `without evidence the class is NO_BOUND_SIGNAL (AUNK, AOBS); AUM's two unmapped records are UNMAPPED_BOUND_ONLY, never shown as no signal: ${live51.AUM} (bound/known/unmapped) (register change to T051)`,
  )
  const live52 = { AWC: await live(AWC), AONE: await live(AONE) }
  check(
    'T052',
    'One BOUND signal: ONE_BOUND_SIGNAL',
    same(live52, { AWC: 'ONE_BOUND_SIGNAL 1/1/0', AONE: 'ONE_BOUND_SIGNAL 2/1/1' }) && PACKAGE.signals.slice(0, 4).every((s) => pure(s as InboundSignal) === 'ONE_BOUND_SIGNAL 1/1/0'),
    `one known signal is ONE_BOUND_SIGNAL for each of the four known kinds, with an unmapped record beside it too (${Object.entries(live52).map(([k, v]) => `${k} ${v}`).join(', ')})`,
  )
  const live53 = await live(AMUL)
  check(
    'T053',
    'Two same-type signals: MULTIPLE_BOUND_SIGNALS',
    live53 === 'MULTIPLE_BOUND_SIGNALS 3/2/1' && pure('BUSINESS_REJECTION_OBSERVED', 'BUSINESS_REJECTION_OBSERVED') === 'MULTIPLE_BOUND_SIGNALS 2/2/0',
    `AMUL's two receipts are MULTIPLE_BOUND_SIGNALS, and its unmapped record is counted but does not make them mixed: ${live53}`,
  )
  const live54 = { AMIX: await live(AMIX), ABULK: await live(ABULK) }
  check(
    'T054',
    'Different known labels: MIXED_BOUND_SIGNALS',
    same(live54, { AMIX: 'MIXED_BOUND_SIGNALS 3/2/1', ABULK: 'MIXED_BOUND_SIGNALS 250/200/50' }) && pure('RECEIPT_OBSERVED', 'PROCESSING_PENDING_OBSERVED') === pure('PROCESSING_PENDING_OBSERVED', 'RECEIPT_OBSERVED'),
    `different known kinds are MIXED_BOUND_SIGNALS whatever their order, with the unmapped records counted apart: ${Object.entries(live54).map(([k, v]) => `${k} ${v}`).join(', ')}`,
  )
  const aum55 = (await caseHttp(aum31.body.caseId)).body
  check(
    'T055',
    'Unmapped alone unresolved; never a success',
    openReasonOf('SYNTHETIC_OBSERVED', 'UNMAPPED_BOUND_ONLY') === null && refused36.AUO.status === 409 && aum55.caseState === 'OPEN' && aum55.openReason === 'INVOCATION_UNKNOWN' && aum55.evidenceCategory === 'UNMAPPED_BOUND_ONLY' && noConclusion(aum55) &&
      pure('UNMAPPED_SIGNAL', 'UNMAPPED_SIGNAL', 'UNMAPPED_SIGNAL') === 'UNMAPPED_BOUND_ONLY 3/0/3',
    `unmapped evidence alone opened nothing for the observed attempt AUO and is never mixed; beside AUM's unknown invocation it leaves the case OPEN with every outcome ${NOT_ESTABLISHED} (register change to T055)`,
  )
  const awc56 = (await caseHttp(awc32.body.caseId)).body
  const denialWords = /denied|denial|rejected|adjudicated|refused by payer/i
  check(
    'T056',
    'Format rejection never becomes a claim denial',
    awc56.evidenceCategory === 'ONE_BOUND_SIGNAL' && noConclusion(awc56) && !denialWords.test(JSON.stringify(awc56)) && ![...PACKAGE.categories, ...PACKAGE.states, ...PACKAGE.closeReasons].some((w) => denialWords.test(w)),
    `AWC's case rests on one format rejection fixture: its answer keeps payerDecision and externalOutcome ${NOT_ESTABLISHED} and names no rejection or denial; no class, state or reason of the contract could`,
  )
  await bound('S01-RECEIPT', AF2, F2)
  const af257 = (await caseHttp(withOpen13.body.caseId)).body
  const claimRow57 = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM claims WHERE id = $1::uuid`, AF2.staged.claimId)
  check(
    'T057',
    'Receipt never becomes payment or acceptance',
    af257.evidenceCategory === 'ONE_BOUND_SIGNAL' && af257.evidenceChanged === true && af257.caseState === 'HUMAN_HOLD' && noConclusion(af257) && !/\baccepted\b|\bpaid\b|acknowledged/i.test(JSON.stringify(af257)) && claimRow57[0].n === 1,
    `after a synthetic receipt bound to AF2's attempt its case still answers paymentStatus, payerDecision and externalOutcome ${NOT_ESTABLISHED}, keeps its state ${af257.caseState} and only reports that the evidence changed`,
  )
  const scopedRows = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM ${NORMS} n JOIN ${ATTEMPTS} t ON t.id = n.matched_attempt_id WHERE n.organization_id <> t.organization_id OR n.facility_id <> t.facility_id OR n.correlation <> 'BOUND'`,
  )
  const unk58 = (await caseHttp(M.caseId)).body
  check(
    'T058',
    'Foreign and quarantined evidence unassigned',
    unk58.boundSignalCount === 0 && unk58.evidenceChanged === false && unk58.sourceSnapshotSha256 === mainDigest && scopedRows[0].n === 0 && quarantined46.every((r) => r.ok && r.value.evidence.attemptId === null) &&
      (await judgePages(item({ attemptId: idOf(AWC) }))) === 'INTEGRITY/ITEM_ATTEMPT',
    `evidence naming AUNK's attempt staged at the second facility and by the other organization stayed quarantined: AUNK's case still counts ${unk58.boundSignalCount} signals on its recorded digest; no bound row crosses an attempt's organization or facility, and an item of another attempt would refuse the checkpoint (register change to T058)`,
  )
  // Every case shown in any A9.8 answer so far: case views and queue items.
  const answered = () => reconBodies.flatMap(({ body }) => (body?.caseId ? [body] : Array.isArray(body?.items) ? body.items : [])) as any[]
  const resend59: { code: string; status: number; body: any }[] = []
  const before59 = await reconCounts()
  for (const code of resendRequestCodes) resend59.push({ code, ...(await eventHttp(M.caseId, M.lastEventId, code)) })
  const stored59 = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM audit_events WHERE action_code = $1 AND after_state->>'retryAuthorized' IS DISTINCT FROM 'false'`, AUDIT_ACTION)
  check(
    'T059',
    'All paths return retryAuthorized = false',
    answered().length > 20 && answered().every((v) => v.retryAuthorized === false) && resend59.length === 7 && resend59.every((r) => httpRefused(r, 409, 'CLAIMS_RECONCILIATION_RETRY_NOT_AUTHORIZED')) && same(await reconCounts(), before59) && stored59[0].n === 0 &&
      [...moduleProduction.code.matchAll(/retryAuthorized:\s*([^\s,;}]+)/g)].every((m) => m[1] === 'false'),
    `every one of the ${answered().length} cases answered so far carries retryAuthorized false, as does every journal entry; each of ${resend59.length} ways to ask for a resend (${resendRequestCodes.join(', ')}) is refused 409 and writes nothing; no code line can set another value`,
  )
  check(
    'T060',
    'All paths return externalOutcome NOT_ESTABLISHED',
    answered().every((v) => v.externalOutcome === NOT_ESTABLISHED) && answered().filter((v) => 'events' in v).every((v) => viewExact(v)) && (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM audit_events WHERE action_code = $1 AND after_state->>'externalOutcome' IS DISTINCT FROM 'NOT_ESTABLISHED'`, AUDIT_ACTION))[0].n === 0,
    `every one of the ${answered().length} cases answered by the open, event, case, attempt and queue routes carries externalOutcome ${NOT_ESTABLISHED}, every case view payerDecision and paymentStatus too, and every journal entry the same`,
  )

  // ---------------------------------------------------------------- 07: controlled case events (T061–T070)
  section('07 Controlled case events: OPEN_CASE first, hold, release, close, a reopening only on a new checkpoint, an unchanged snapshot without a write, the exact predecessor, illegal pairs refused, the state derived from the ordered history alone')
  const pureEvent = (sequence: number, eventCode: string, over: Partial<ReducibleCaseEvent> = {}): ReducibleCaseEvent => ({
    id: `e${sequence}`, sequence, eventCode, reasonCode: null, priorEventId: sequence === 1 ? null : `e${sequence - 1}`, sourceSnapshotSha256: 'a'.repeat(64), sourceAttemptEventId: MISSING, sourceAttemptSequence: 2, boundSignalCount: 0,
    unmappedBoundCount: 0, contractVersion: RECON_CONTRACT, ...over,
  })
  const pureOpen = pureEvent(1, 'OPEN_CASE', { reasonCode: 'INVOCATION_UNKNOWN' })
  const reduced = (...events: ReducibleCaseEvent[]) => {
    const r = reduceCase(events)
    return r.ok ? r.state : r.reason
  }
  const openAev = await openHttp(AEV)
  const E = openAev.body
  const firstCodes = PACKAGE.events.slice(1).map((code) => reduced(pureEvent(1, code, { reasonCode: code === 'PLACE_HUMAN_HOLD' ? 'SOURCE_CONFLICT' : code === 'CLOSE_UNRESOLVED' ? 'NO_EXTERNAL_PROOF' : null })))
  const secondOpen = await byWriter((tx) => insertSql(tx, CEVENTS, eventRowOf(E.caseId, AEV, { sequence: 2 })))
  check(
    'T061',
    'OPEN_CASE is the only first event, sequence 1',
    openAev.status === 201 && E.events.length === 1 && E.events[0].eventCode === 'OPEN_CASE' && E.events[0].sequence === 1 && E.events[0].priorEventId === null && firstCodes.every((r) => r === 'ILLEGAL_TRANSITION') && reduced() === 'EMPTY' &&
      reduced(pureOpen, pureEvent(2, 'OPEN_CASE', { reasonCode: 'INVOCATION_UNKNOWN' })) === 'ILLEGAL_TRANSITION' && /claims_exchange_reconciliation_transition/.test(secondOpen),
    `AEV's case begins with OPEN_CASE at sequence 1 and no predecessor; each of the other five codes is refused as a first event and a second OPEN_CASE as a later one, by the reducer and by the database (${guardOf(secondOpen)})`,
  )
  const step = async (eventCode: string, reasonCode: string | null = null) => eventHttp(E.caseId, await latestOf(E.caseId), eventCode, reasonCode)
  const holdAev = await step('PLACE_HUMAN_HOLD', 'PENDING_INVESTIGATION')
  check(
    'T062',
    'OPEN to PLACE_HUMAN_HOLD to HUMAN_HOLD',
    holdAev.status === 201 && holdAev.body.caseState === 'HUMAN_HOLD' && holdAev.body.lastSequence === 2 && holdAev.body.events[1].reasonCode === 'PENDING_INVESTIGATION' && holdAev.body.events[1].priorEventId === E.lastEventId && reduced(pureOpen, pureEvent(2, 'PLACE_HUMAN_HOLD', { reasonCode: 'SOURCE_CONFLICT' })) === 'HUMAN_HOLD',
    `a hold recorded over HTTP moves AEV's case to HUMAN_HOLD at sequence 2, after exactly the opening event; the reducer agrees`,
  )
  const againHeld = await step('PLACE_HUMAN_HOLD', 'SOURCE_CONFLICT')
  const releaseAev = await step('RELEASE_HUMAN_HOLD')
  check(
    'T063',
    'HUMAN_HOLD to RELEASE_HUMAN_HOLD to OPEN',
    httpRefused(againHeld, 409, 'CLAIMS_RECONCILIATION_TRANSITION_REFUSED') && releaseAev.status === 201 && releaseAev.body.caseState === 'OPEN' && releaseAev.body.lastSequence === 3 && releaseAev.body.events[2].reasonCode === null,
    `a second hold while held is refused 409; the release returns the case to OPEN at sequence 3`,
  )
  const closeAev = await step('CLOSE_UNRESOLVED', 'NO_EXTERNAL_PROOF')
  const closeAf2 = await eventHttp(withOpen13.body.caseId, await latestOf(withOpen13.body.caseId), 'CLOSE_UNRESOLVED', 'OPERATOR_DIRECTION')
  const afterClose = [await step('PLACE_HUMAN_HOLD', 'SOURCE_CONFLICT'), await step('RELEASE_HUMAN_HOLD'), await step('CLOSE_UNRESOLVED', 'NO_EXTERNAL_PROOF'), await step('RECORD_SNAPSHOT')]
  check(
    'T064',
    'OPEN or HELD to CLOSED_UNRESOLVED',
    closeAev.status === 201 && closeAev.body.caseState === 'CLOSED_UNRESOLVED' && closeAf2.status === 201 && closeAf2.body.caseState === 'CLOSED_UNRESOLVED' && closeAf2.body.events[1].eventCode === 'PLACE_HUMAN_HOLD' && noConclusion(closeAev.body) &&
      afterClose.every((r) => httpRefused(r, 409, 'CLAIMS_RECONCILIATION_TRANSITION_REFUSED')),
    `AEV's case closed from OPEN and AF2's from HUMAN_HOLD, both CLOSED_UNRESOLVED with every outcome still ${NOT_ESTABLISHED}: the closure is administrative; a hold, release, closure or snapshot of a closed case is refused 409`,
  )
  const before66 = await reconCounts()
  const sameDigest66 = await step('REOPEN_NEW_EVIDENCE')
  const after66 = await reconCounts()
  const closedDigest = closeAev.body.sourceSnapshotSha256
  await bound('S04-PENDING', AEV)
  const seen65 = (await caseHttp(E.caseId)).body
  const reopenAev = await step('REOPEN_NEW_EVIDENCE')
  check(
    'T065',
    'CLOSED needs a NEW digest to reopen',
    seen65.caseState === 'CLOSED_UNRESOLVED' && seen65.evidenceChanged === true && reopenAev.status === 201 && reopenAev.body.caseState === 'OPEN' && reopenAev.body.lastSequence === 5 && reopenAev.body.sourceSnapshotSha256 !== closedDigest &&
      reopenAev.body.sourceSnapshotSha256 === (await independentDigest(idOf(AEV))) && reopenAev.body.evidenceChanged === false,
    `after one new record AEV's closed case showed evidenceChanged and stayed closed; an explicit REOPEN_NEW_EVIDENCE then opened it on the new digest (${closedDigest.slice(0, 8)} → ${reopenAev.body?.sourceSnapshotSha256?.slice(0, 8)}), at sequence 5`,
  )
  check(
    'T066',
    'Same-digest reopening refused without a write',
    httpRefused(sameDigest66, 409, 'CLAIMS_RECONCILIATION_TRANSITION_REFUSED') && same(after66, before66) &&
      reduced(pureOpen, pureEvent(2, 'CLOSE_UNRESOLVED', { reasonCode: 'NO_EXTERNAL_PROOF' }), pureEvent(3, 'REOPEN_NEW_EVIDENCE')) === 'SAME_CHECKPOINT' &&
      reduced(pureOpen, pureEvent(2, 'CLOSE_UNRESOLVED', { reasonCode: 'NO_EXTERNAL_PROOF' }), pureEvent(3, 'REOPEN_NEW_EVIDENCE', { sourceSnapshotSha256: 'b'.repeat(64) })) === 'OPEN',
    `before that record arrived, the same reopening answered 409 and wrote no event and no journal entry; the reducer refuses a stored reopening on the closure's own digest`,
  )
  const before67 = await reconCounts()
  const unchanged67 = await step('RECORD_SNAPSHOT')
  const mid67 = await reconCounts()
  await bound('S05-UNKNOWN-CODE', AEV)
  const recorded67 = await step('RECORD_SNAPSHOT')
  const latest67 = (await eventRowsOf(E.caseId)).at(-1) as EventRow
  // The event the writer login could insert next, with overrides: a hold on the now open case.
  const nextHold = (over: Row = {}) => eventRowOf(E.caseId, AEV, { sequence: latest67.sequence + 1, prior_event_id: latest67.id, event_code: 'PLACE_HUMAN_HOLD', reason_code: 'SOURCE_CONFLICT', ...over })
  const asWriterEvent = (over: Row = {}) => byWriter((tx) => insertSql(tx, CEVENTS, nextHold(over)))
  const fake67 = [await asWriterEvent({ source_attempt_event_id: randomUUID() }), await asWriterEvent({ source_attempt_sequence: 1 }), await asWriterEvent({ source_attempt_event_id: AUNK.view.lastEventId })]
  const facts67 = await ownerFacts(idOf(AEV))
  const control67 = await asWriterEvent()
  check(
    'T067',
    'RECORD_SNAPSHOT cannot introduce a fake fact',
    unchanged67.status === 200 && same(mid67, before67) && recorded67.status === 201 && recorded67.body.caseState === 'OPEN' && latest67.event_code === 'RECORD_SNAPSHOT' && latest67.sha === digestOfFacts(facts67) && latest67.ae === facts67.ae && latest67.an === facts67.an &&
      latest67.b === facts67.signals.length && latest67.u === 1 && control67 === '' && fake67.every((m) => /claims_exchange_reconciliation_source/.test(m)),
    `with unchanged facts RECORD_SNAPSHOT answers 200 and writes nothing; after one new record it stores exactly the owners' digest, A9.6 head and counts (${latest67.b} bound, ${latest67.u} unmapped), equal to the independent hash; a direct event by the writer login naming an invented A9.6 event, sequence or another attempt's event is refused (${guardOf(fake67[0])})`,
  )
  const before68 = await reconCounts()
  const priors68 = { stale: E.lastEventId, missing: MISSING, 'another case': M.lastEventId }
  const answers68 = await Promise.all(Object.values(priors68).map((prior) => eventHttp(E.caseId, prior, 'PLACE_HUMAN_HOLD', 'SOURCE_CONFLICT')))
  check(
    'T068',
    'Every event checks the exact priorEventId',
    answers68.every((r) => httpRefused(r, 409, 'CLAIMS_RECONCILIATION_PREDECESSOR_MISMATCH')) && same(await reconCounts(), before68) && [...(await eventRowsOf(E.caseId))].every((e, i, all) => e.prior_event_id === (all[i - 1]?.id ?? null)),
    `a ${Object.keys(priors68).join(', a ')} predecessor are each refused 409 with nothing written; in AEV's ${latest67.sequence} stored events every one names exactly the event before it`,
  )
  const reasons69 = [null, 'SOURCE_CONFLICT', 'NO_EXTERNAL_PROOF', 'OPERATOR_DIRECTION', 'INVOCATION_UNKNOWN', 'PAID']
  const legal69 = (code: string, reason: string | null) =>
    code === 'PLACE_HUMAN_HOLD' ? reason !== null && PACKAGE.holdReasons.includes(reason) : code === 'CLOSE_UNRESOLVED' ? reason !== null && PACKAGE.closeReasons.includes(reason) : code !== 'OPEN_CASE' && reason === null
  const illegal69 = [...PACKAGE.events, 'RESOLVE', 'open_case', 'MARK_PAID'].flatMap((code) => reasons69.filter((reason) => !legal69(code, reason)).map((reason) => [code, reason] as const))
  const answers69 = []
  for (const [code, reason] of illegal69) answers69.push(await eventHttp(E.caseId, latest67.id, code, reason))
  const pure69 = PACKAGE.events.slice(1).every((code) => reasons69.every((reason) => reasonFits(code as CaseEventCode, reason) === legal69(code, reason)))
  const sql69 = [
    await keyOnly(CEVENTS, nextHold({ reason_code: 'NO_EXTERNAL_PROOF' })), await keyOnly(CEVENTS, nextHold({ reason_code: null })), await keyOnly(CEVENTS, nextHold({ event_code: 'CLOSE_UNRESOLVED', reason_code: 'SOURCE_CONFLICT' })),
    await keyOnly(CEVENTS, nextHold({ event_code: 'RECORD_SNAPSHOT' })), await keyOnly(CEVENTS, nextHold({ event_code: 'RESOLVE', reason_code: null })),
  ]
  check(
    'T069',
    'Illegal code and reason pair: no event',
    answers69.length > 25 && answers69.every((r) => httpRefused(r, 400, 'VALIDATION_ERROR')) && pure69 && sql69.every((m) => /claims_exchange_reconciliation_events_shape_check/.test(m)) && same(await reconCounts(), before68),
    `${answers69.length} illegal pairs of event and reason, unknown codes included, answer 400 and write nothing; the reducer judges the same pairs alike, and the shape CHECK alone, with every trigger off, refuses ${sql69.length} of them`,
  )
  const runCases = await prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT id::text AS id FROM ${CASES} WHERE facility_id = ANY($1::uuid[]) ORDER BY opened_at, id`, [FS.id, F2.id])
  const derived70: string[] = []
  for (const c of runCases) {
    const events = await findCaseEvents(c.id, prisma)
    const state70 = events.reduce<CaseState | null>((s, e) => nextCaseState(s, e.eventCode as CaseEventCode), null)
    const view = (await caseHttp(c.id)).body
    const r = reduceCase(events)
    if (!r.ok || r.state !== state70 || view.caseState !== state70 || view.lastSequence !== events.length) derived70.push(c.id)
  }
  const thirdOf = `(SELECT id FROM ${CEVENTS} WHERE case_id = $1::uuid AND sequence = 3)`
  const readCase = (tx: DbClient) => getReconciliationCaseOf(E.caseId, tx)
  const broken70 = {
    gap: await judged([[`DELETE FROM ${CEVENTS} WHERE case_id = $1::uuid AND sequence = 2`, E.caseId]], readCase),
    predecessor: await judged([[`UPDATE ${CEVENTS} SET prior_event_id = $2::uuid WHERE id = ${thirdOf}`, E.caseId, amix33.body.lastEventId]], readCase),
    'illegal transition': await judged([[`UPDATE ${CEVENTS} SET event_code = 'REOPEN_NEW_EVIDENCE' WHERE id = ${thirdOf}`, E.caseId]], readCase),
    'no events': await judged([[`DELETE FROM ${CEVENTS} WHERE case_id = $1::uuid`, E.caseId]], readCase),
  }
  check(
    'T070',
    'State derives from the ordered history only',
    derived70.length === 0 && runCases.length >= 9 && ![...PACKAGE.caseColumns, ...PACKAGE.eventColumns].some((c) => /state|status|current|latest/.test(c)) &&
      same(Object.values(broken70).map((v) => v.split('/')[1]), ['HISTORY_GAP', 'HISTORY_PREDECESSOR', 'HISTORY_ILLEGAL_TRANSITION', 'HISTORY_EMPTY']) && Object.values(broken70).every(isIntegrity),
    `for each of the ${runCases.length} cases the answered state is the one its ordered events give and no column stores it; a history with a missing event, another predecessor, an illegal step or no event, planted in a rolled-back transaction, is an integrity refusal (${Object.values(broken70).map((v) => v.split('/')[1]).join(', ')})`,
  )

  // ---------------------------------------------------------------- 08: SQL immutability and keys (T071–T080)
  section('08 SQL immutability and keys: tenant-scoped keys, one case per attempt, one sequence and one successor, OPEN_CASE required at COMMIT, shape checks, append-only history and role isolation under the real writer and application logins, database time')
  const identities = [
    (await writer().$queryRawUnsafe<{ s: string; c: string }[]>('SELECT session_user::text AS s, current_user::text AS c'))[0],
    (await prisma.$queryRawUnsafe<{ s: string; c: string }[]>('SELECT session_user::text AS s, current_user::text AS c'))[0],
  ]
  const realLogins = identities[0].s === RECONCILIATION_WRITER_ROLE && identities[0].c === RECONCILIATION_WRITER_ROLE && identities[1].s !== RECONCILIATION_WRITER_ROLE
  const fk71 = await constraintDef(`${CASES}_attempt_scope_fkey`)
  const cross71 = [await keyOnly(CASES, caseRowOf(AFLT, { facility_id: F2.id })), await keyOnly(CASES, caseRowOf(AFLT, { organization_id: otherOrg })), await keyOnly(CASES, caseRowOf(AFLT, { attempt_id: MISSING }))]
  const identity71 = [await directCase({ row: { facility_id: F2.id } }), await directCase({ row: { claim_id: AUNK.staged.claimId } }), await directCase({ row: { outbox_intent_id: AUNK.staged.intentId } })]
  check(
    'T071',
    'Case FK binds the tenant-scoped attempt',
    /FOREIGN KEY \(attempt_id, organization_id, facility_id\) REFERENCES claims_exchange_transport_attempts\(id, organization_id, facility_id\)/.test(fk71) && cross71.every((m) => /cases_attempt_scope_fkey/.test(m)) && identity71.every((m) => /claims_exchange_reconciliation_identity/.test(m)),
    `the key joins attempt, organization and facility; with every trigger off a case naming another facility, another organization or a missing attempt is refused by it alone, and by the writer login another facility, Claim or intent is refused by the identity guard (${guardOf(identity71[0])})`,
  )
  const dup72 = await keyOnly(CASES, caseRowOf(AUNK))
  check(
    'T072',
    'UNIQUE attempt_id prevents a duplicate case',
    /cases_attempt_id_key/.test(dup72) && (await keyOnly(CASES, caseRowOf(AFLT))) === '',
    `with every trigger off, a second case for AUNK's attempt is refused by ${guardOf(dup72)}; the same row for an attempt without a case is accepted (and rolled back)`,
  )
  const fork73 = await keyOnly(CEVENTS, nextHold({ sequence: 2 }))
  check(
    'T073',
    'UNIQUE (case_id, sequence) prevents forks',
    /events_case_id_sequence_key/.test(fork73) && (await keyOnly(CEVENTS, nextHold())) === '',
    `with every trigger off, a second event at sequence 2 of AEV's case is refused by ${guardOf(fork73)}; the next free sequence is accepted (and rolled back)`,
  )
  const fork74 = await keyOnly(CEVENTS, nextHold({ prior_event_id: E.lastEventId }))
  const index74 = await indexDef(`${CEVENTS}_prior_event_id_key`)
  check(
    'T074',
    'Partial UNIQUE prior prevents two successors',
    /events_prior_event_id_key/.test(fork74) && /UNIQUE INDEX .* WHERE \(prior_event_id IS NOT NULL\)/.test(index74),
    `with every trigger off, a second successor of AEV's opening event is refused by ${guardOf(fork74)}, a partial unique index over events that name a predecessor`,
  )
  // A real COMMIT on the writer's own login, not a check run early: without its OPEN_CASE the case does not persist.
  const row75 = caseRowOf(AFLT)
  const commit75 = await attempt(() => writer().$transaction(async (tx) => insertSql(tx, CASES, row75)))
  const left75 = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${CASES} WHERE id = $1::uuid`, row75.id))[0].n
  const pair75 = await directCase()
  check(
    'T075',
    'OPEN_CASE required at COMMIT; no orphan case',
    realLogins && /claims_exchange_reconciliation_opening/.test(commit75) && left75 === 0 && pair75 === '' && (await casesOf(AFLT)).length === 0,
    `logged in as ${identities[0].s}, a case committed without its OPEN_CASE is refused at the COMMIT itself and leaves ${left75} rows; the same case with its OPEN_CASE satisfies the check (and was rolled back) (register change to T075)`,
  )
  const cross76 = [await asWriterEvent({ prior_event_id: M.lastEventId }), await asWriterEvent({ prior_event_id: E.lastEventId }), await asWriterEvent({ prior_event_id: MISSING })]
  check(
    'T076',
    'Cross-case predecessor rejected by trigger',
    cross76.every((m) => /claims_exchange_reconciliation_predecessor/.test(m)),
    `the writer login inserting an event of AEV's case that names AUNK's event, an older event of its own case or a missing one is refused each time (${guardOf(cross76[0])})`,
  )
  const shapes77 = {
    'short digest': { source_snapshot_sha256: 'a'.repeat(63) }, 'upper-case digest': { source_snapshot_sha256: 'A'.repeat(64) }, 'zero attempt sequence': { source_attempt_sequence: 0 }, 'negative unmapped': { unmapped_bound_count: -1 },
    'unmapped above bound': { bound_signal_count: 1, unmapped_bound_count: 2 }, 'above the checkpoint bound': { bound_signal_count: 10001 },
  }
  const refused77 = await Promise.all(Object.values(shapes77).map((over) => keyOnly(CEVENTS, nextHold(over))))
  const mixed77 = await keyOnly(CEVENTS, eventRowOf(E.caseId, AEV, { sequence: 1, reason_code: 'MIXED_SYNTHETIC_SIGNALS', bound_signal_count: 3, unmapped_bound_count: 2 }))
  const contract77 = [await keyOnly(CEVENTS, nextHold({ contract_version: 'A9-RECONCILIATION-2' })), await keyOnly(CASES, caseRowOf(AFLT, { contract_version: 'A9-RECONCILIATION-2' }))]
  const route77 = await keyOnly(CASES, caseRowOf(AFLT, { environment: 'PRODUCTION' }))
  check(
    'T077',
    'Count and SHA-256 constraints enforce shape',
    refused77.every((m) => /events_snapshot_check/.test(m)) && /events_mixed_check/.test(mixed77) && /events_contract_check/.test(contract77[0]) && /cases_contract_check/.test(contract77[1]) && /cases_route_check/.test(route77),
    `with every trigger off, ${Object.keys(shapes77).join(', ')} are each refused by the snapshot CHECK (0 ≤ unmapped ≤ bound ≤ 10000); an opening for mixed signals with one known signal, another contract literal and another environment by their own CHECKs (register change to T077)`,
  )
  const mutations = (table: string, id: string) => [`UPDATE ${table} SET contract_version = 'X' WHERE id = '${id}'::uuid`, `UPDATE ${table} SET id = id WHERE id = '${id}'::uuid`, `DELETE FROM ${table} WHERE id = '${id}'::uuid`, `TRUNCATE ${table} CASCADE`]
  const statements78 = [...mutations(CASES, M.caseId), ...mutations(CEVENTS, M.lastEventId)]
  const digest78 = await tableDigest([CASES, CEVENTS])
  const writer78: string[] = []
  const app78: string[] = []
  for (const sql of statements78) {
    writer78.push(await byWriter((tx) => tx.$executeRawUnsafe(sql)))
    app78.push(await byApp((tx) => tx.$executeRawUnsafe(sql)))
  }
  check(
    'T078',
    'UPDATE, DELETE and TRUNCATE refused',
    realLogins && writer78.every((m) => /42501|permission denied/.test(m)) && app78.every((m) => /is append-only: (UPDATE|DELETE|TRUNCATE) is not permitted/.test(m)) && same(await tableDigest([CASES, CEVENTS]), digest78),
    `on both tables an update, a no-op update, a delete and a TRUNCATE CASCADE (${statements78.length} statements) are refused to the writer login ${identities[0].s} for want of privilege and to the application login ${identities[1].s} by the append-only triggers; both tables hash as before (register change to T078)`,
  )
  const time79 = [await directCase({ row: { opened_at: '2026-01-01T00:00:00Z' } }), await directCase({ event: { recorded_at: '2026-01-01T00:00:00Z' } }), await asWriterEvent({ recorded_at: '2099-01-01T00:00:00Z' })]
  const defaults79 = await prisma.$queryRawUnsafe<{ c: string; d: string | null }[]>(`SELECT column_name AS c, column_default AS d FROM information_schema.columns WHERE table_name = ANY($1::text[]) AND column_name IN ('opened_at', 'recorded_at')`, [CASES, CEVENTS])
  check(
    'T079',
    'Timestamps are database-owned',
    time79.every((m) => /claims_exchange_reconciliation_time/.test(m)) && defaults79.length === 2 && defaults79.every((d) => /CURRENT_TIMESTAMP/i.test(d.d ?? '')) && !/"opened_at"|"recorded_at"/.test((repositoryCode.match(/INSERT INTO [\s\S]*?VALUES/g) ?? ['"opened_at"']).join('')) &&
      (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${CASES} c JOIN ${CEVENTS} e ON e.case_id = c.id AND e.sequence = 1 WHERE e.recorded_at <> c.opened_at`))[0].n === 0,
    `a case or event the writer login stamps with its own time is refused (${guardOf(time79[0])}); both columns default to the transaction time, the module's inserts never name them, and every case's opening event carries its case's exact time`,
  )
  const app80 = [await directCase({}, AFLT, prisma), await byApp((tx) => insertSql(tx, CEVENTS, nextHold()))]
  const external80 = [await asWriterEvent({ event_code: 'MARK_EXTERNAL_RECEIPT', reason_code: null }), await asWriterEvent({ event_code: 'AUTHORIZE_RETRY', reason_code: null })]
  const writer80 = [
    await byWriter((tx) => tx.$executeRawUnsafe(`UPDATE ${ATTEMPTS} SET id = id WHERE id = $1::uuid`, idOf(AUNK))), await byWriter((tx) => tx.$executeRawUnsafe('UPDATE claims SET id = id WHERE id = $1::uuid', AUNK.staged.claimId)),
    await byWriter((tx) => tx.$executeRawUnsafe(`SET LOCAL ROLE "${identities[1].s}"`)), await byWriter((tx) => tx.$executeRawUnsafe(`INSERT INTO ${TEVENTS} SELECT * FROM ${TEVENTS} LIMIT 1`)),
  ]
  const liveColumns = [...(await columnsOf(CASES)), ...(await columnsOf(CEVENTS))]
  check(
    'T080',
    'Direct SQL cannot mark a receipt or a retry',
    realLogins && app80.every((m) => /claims_exchange_reconciliation_boundary/.test(m)) && external80.every((m) => /claims_exchange_reconciliation_transition/.test(m)) && writer80.every((m) => /42501|permission denied/.test(m)) &&
      !liveColumns.some((c) => /retry|receipt|outcome|sent|deliver|payer|payment|paid|accept/.test(c)),
    `the application login may insert into neither table (${guardOf(app80[0])}); the writer login may invent no event such as an external receipt or a retry authority (${guardOf(external80[0])}), may change no attempt, A9.6 event or Claim and may not become the application login; none of the ${liveColumns.length} columns could hold such a fact (register change to T080)`,
  )

  // ---------------------------------------------------------------- 09: concurrency and retry safety (T081–T090)
  section('09 Concurrency and retry safety: a twenty-way opening, competing events with one successor, one fixed lock order, a busy row waited for outside the transaction, bounded retries on fresh transactions, no invocation, network or background path, the A9.6 one-attempt boundary intact')
  const before81 = await reconCounts()
  const burst81 = await Promise.all(Array.from({ length: 20 }, (_, i) => openHttp(ARACE, i % 2 === 0 ? RA.who : RB.who)))
  const race = burst81.find((r) => r.status === 201)?.body
  check(
    'T081',
    'Twenty-way opening creates exactly one case',
    burst81.filter((r) => r.status === 201).length === 1 && burst81.filter((r) => r.status === 200).length === 19 && new Set(burst81.map((r) => r.body?.caseId)).size === 1 && same(await reconCounts(), plus(before81, 1, 1)) && (await casesOf(ARACE)).length === 1,
    `20 simultaneous openings of ARACE's attempt by two members: ${burst81.filter((r) => r.status === 201).length} created and ${burst81.filter((r) => r.status === 200).length} answered the same case; one case, one OPEN_CASE and one journal entry`,
  )
  // Two events naming the same latest event of an open case, sent together: exactly one is recorded.
  const compete = async (caseId: string, first: [string, string | null], second: [string, string | null]) => {
    const prior = await latestOf(caseId)
    const before = await reconCounts()
    const answers = await Promise.all([eventHttp(caseId, prior, ...first, RA.who), eventHttp(caseId, prior, ...second, RB.who)])
    const rows = await eventRowsOf(caseId)
    const reducedNow = reduceCase(await findCaseEvents(caseId, prisma))
    const ok =
      sameSet(answers.map((r) => String(r.status)), ['201', '409']) && answers.some((r) => httpRefused(r, 409, 'CLAIMS_RECONCILIATION_PREDECESSOR_MISMATCH')) && same(await reconCounts(), plus(before, 0, 1)) && rows.filter((r) => r.prior_event_id === prior).length === 1 &&
      rows.every((r, i) => r.sequence === i + 1) && reducedNow.ok && reducedNow.state === answers.find((r) => r.status === 201)?.body.caseState
    return { ok, answers, state: reducedNow.ok ? reducedNow.state : reducedNow.reason, rows: rows.length }
  }
  const race82 = await compete(acon.caseId, ['PLACE_HUMAN_HOLD', 'SOURCE_CONFLICT'], ['PLACE_HUMAN_HOLD', 'PENDING_INVESTIGATION'])
  check(
    'T082',
    'Two competing events: one legal successor',
    race82.ok,
    `two holds naming the same latest event of ACON's case answered ${race82.answers.map(httpVerdict).join(' and ')}; that event has one successor and the case ${race82.rows} events`,
  )
  const race83 = await compete(aum31.body.caseId, ['PLACE_HUMAN_HOLD', 'SOURCE_CONFLICT'], ['CLOSE_UNRESOLVED', 'NO_EXTERNAL_PROOF'])
  check(
    'T083',
    'Hold against close keeps one ordered history',
    race83.ok && ['HUMAN_HOLD', 'CLOSED_UNRESOLVED'].includes(race83.state),
    `a hold and a closure sent together on AUM's case answered ${race83.answers.map(httpVerdict).join(' and ')}; the stored history is one gap-free chain that reduces to ${race83.state}`,
  )
  const probe = (name: string) => `claimsReconciliation.${name}`
  const everyProbe = ['claim_locked', 'facility_locked', 'case_locked', 'before_case', 'case_inserted', 'event_inserted', 'audited', 'committed'].map(probe)
  const orderNew = recordProbes(everyProbe)
  const ahdOpen = await openReconciliationCase(idOf(AHD), {}, RA.id)
  const seenNew = orderNew.splice(0).map((p) => p.split('.')[1])
  const ahdReplay = await openReconciliationCase(idOf(AHD), {}, RB.id)
  const seenReplay = orderNew.splice(0).map((p) => p.split('.')[1])
  const ahdHold = ahdOpen.ok ? await act(ahdOpen.value.case.caseId, 'PLACE_HUMAN_HOLD', 'OPERATOR_DIRECTION') : ahdOpen
  const seenEvent = orderNew.splice(0).map((p) => p.split('.')[1])
  clearConcurrencyProbes()
  // Which of the three rows another transaction finds busy while a write is held at a probe.
  const busyRows = async (rows: [string, string][]) => {
    const out: string[] = []
    for (const [table, id] of rows) {
      const m = await byApp((tx) => tx.$queryRawUnsafe(`SELECT 1 AS one FROM ${table} WHERE id = $1::uuid FOR UPDATE NOWAIT`, id))
      out.push(m === '' ? 'free' : /55P03|could not obtain lock/.test(m) ? 'busy' : `ERROR ${m.slice(0, 60)}`)
    }
    return out.join('/')
  }
  const rows84: [string, string][] = [['claims', ACON.staged.claimId], ['facilities', FS.id], [CASES, acon.caseId]]
  const locks84: Record<string, string> = {}
  for (const name of ['claim_locked', 'facility_locked', 'case_locked']) {
    const hold = holdAt(probe(name))
    const held = act(acon.caseId, 'RECORD_SNAPSHOT')
    await hold.arrived
    locks84[name] = await busyRows(rows84)
    hold.release()
    await held
  }
  clearConcurrencyProbes()
  check(
    'T084',
    'Lock order Claim, facility, case',
    ahdOpen.ok && !ahdOpen.value.replayed && ahdReplay.ok && ahdReplay.value.replayed && ahdHold.ok && same(seenNew, ['claim_locked', 'facility_locked', 'before_case', 'case_inserted', 'event_inserted', 'audited', 'committed']) &&
      same(seenReplay, ['claim_locked', 'facility_locked', 'case_locked', 'committed']) && same(seenEvent, ['claim_locked', 'facility_locked', 'case_locked', 'event_inserted', 'audited', 'committed']) &&
      same(locks84, { claim_locked: 'busy/free/free', facility_locked: 'busy/busy/free', case_locked: 'busy/busy/busy' }),
    `an opening, a replayed opening and an event reach their steps in one order (${seenEvent.join(' → ')}); seen from another transaction the Claim, facility and case rows become busy one after the other: ${Object.entries(locks84).map(([k, v]) => `${k} ${v}`).join(', ')}`,
  )
  const prior85 = await latestOf(ato32.body.caseId)
  const before85 = await reconCounts()
  const hold85 = holdAt(probe('case_locked'))
  const first85 = recordReconciliationEvent(ato32.body.caseId, { priorEventId: prior85, eventCode: 'PLACE_HUMAN_HOLD', reasonCode: 'SOURCE_CONFLICT' }, RA.id)
  await hold85.arrived
  const second85 = recordReconciliationEvent(ato32.body.caseId, { priorEventId: prior85, eventCode: 'CLOSE_UNRESOLVED', reasonCode: 'NO_EXTERNAL_PROOF' }, RB.id)
  type Session = { role: string; intx: boolean; waiting: boolean }
  let sessions85: Session[] = []
  const waited85 = await waitFor(async () => {
    sessions85 = await prisma.$queryRawUnsafe<Session[]>(`SELECT usename::text AS role, xact_start IS NOT NULL AS intx, coalesce(wait_event_type = 'Lock', false) AS waiting FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`)
    return sessions85.some((s) => s.waiting)
  }, 15_000)
  const writerTx85 = sessions85.filter((s) => s.role === RECONCILIATION_WRITER_ROLE && s.intx).length
  const waiters85 = sessions85.filter((s) => s.waiting).map((s) => s.role)
  hold85.release()
  const [r85a, r85b] = [await first85, await second85]
  clearConcurrencyProbes()
  check(
    'T085',
    'A busy row is waited for outside the write',
    waited85 && writerTx85 === 1 && waiters85.length === 1 && waiters85[0] !== RECONCILIATION_WRITER_ROLE && r85a.ok && refusedAs(r85b, 'CLAIMS_RECONCILIATION_PREDECESSOR_MISMATCH') && same(await reconCounts(), plus(before85, 0, 1)) && /FOR UPDATE NOWAIT/.test(migrationCode),
    `while one event held the rows, the competing one waited on the ordinary login (${waiters85.join(', ')}) with no write transaction of its own open (${writerTx85} writer transaction in all, the holder's); released, it decided again on a fresh snapshot, saw the new latest event and was refused (${verdict(r85a)}; ${verdict(r85b)})`,
  )
  const p2034 = () => new Prisma.PrismaClientKnownRequestError('Transaction failed due to a write conflict or a deadlock', { code: 'P2034', clientVersion: 'synthetic' })
  const faulted = async (caseId: string, name: string, error: () => Error) => {
    const before = await reconCounts()
    const once = failOnce(probe(name), error())
    const onceLocks = countAt(probe('claim_locked'))
    const r1 = await act(caseId, 'PLACE_HUMAN_HOLD', 'PENDING_INVESTIGATION')
    clearConcurrencyProbes()
    const mid = await reconCounts()
    const every = failEveryTime(probe(name), error)
    const everyLocks = countAt(probe('claim_locked'))
    const r2 = await act(caseId, 'RELEASE_HUMAN_HOLD')
    clearConcurrencyProbes()
    const ok =
      once.reached === 1 && onceLocks.reached === 2 && r1.ok && !r1.value.replayed && same(mid, plus(before, 0, 1)) && every.reached === 3 && everyLocks.reached === 3 && refusedAs(r2, 'CLAIMS_RECONCILIATION_CONFLICT') && !r2.ok && r2.check === 'RETRIES' && same(await reconCounts(), mid)
    return { ok, text: `once: ${onceLocks.reached} transactions, each starting again at the Claim lock, and ${verdict(r1)}; every time: ${everyLocks.reached} bounded transactions, then ${verdict(r2)} with nothing written` }
  }
  const fault86 = await faulted(awc32.body.caseId, 'event_inserted', p2034)
  const fault86b = await faulted(amix33.body.caseId, 'event_inserted', () => new Error('could not serialize access due to concurrent update (40001)'))
  check('T086', '40001 and P2034 retried on a fresh transaction', fault86.ok && fault86b.ok && /MAX_ATTEMPTS = 3/.test(serviceCode), `a P2034 after the event insert — ${fault86.text}; a 40001 behaves the same`)
  const fault87 = await faulted(aur32.body.caseId, 'audited', () => new DriverAdapterError({ kind: 'TransactionWriteConflict' } as never))
  const before87 = await reconCounts()
  const fail87 = failOnce(probe('audited'), 'synthetic unclassified failure')
  const thrown87 = await attempt(() => act(acon.caseId, 'RELEASE_HUMAN_HOLD'))
  clearConcurrencyProbes()
  check(
    'T087',
    'Commit-time adapter conflict recognized',
    fault87.ok && fail87.reached === 1 && /synthetic unclassified failure/.test(thrown87) && same(await reconCounts(), before87),
    `the adapter's form of a 40001 raised at COMMIT (TransactionWriteConflict) — ${fault87.text}; an unrelated error is never retried: reached ${fail87.reached} time, surfaced, nothing written`,
  )
  const transport88 = await transportDigest()
  const before88 = await reconCounts()
  const fail88 = failOnce(probe('before_case'), LOST)
  const locks88 = countAt(probe('claim_locked'))
  const r88 = await openReconciliationCase(idOf(AFLT), {}, RA.id)
  clearConcurrencyProbes()
  const outside88 = connectionHosts.filter((h) => !isLoopback(h))
  check(
    'T088',
    'Unknown outcome never retries the invocation',
    fail88.reached === 1 && locks88.reached === 1 && refusedAs(r88, 'CLAIMS_RECONCILIATION_UNAVAILABLE') && same(await reconCounts(), before88) && same(transport88, transportAtSetup) && same(await transportDigest(), transportAtSetup) && outside88.length === 0 && connectionHosts.length > 0,
    `a connection lost before the opening was written is not tried again (${locks88.reached} transaction) and answers ${verdict(r88)}, no conclusion; all ${connectionHosts.length} connections this process opened went to loopback hosts, and A9.6 still holds exactly the ${transport88.na} attempts and ${transport88.ne} events of the fixtures: nothing was invoked again`,
  )
  const backgroundCode = moduleProduction.code.match(/setInterval|setImmediate|new Worker|cron|schedule\(|\bfetch\(|XMLHttpRequest|WebSocket|createServer|\.listen\(|EventEmitter|process\.on\(|\bqueueMicrotask\b/gi) ?? []
  const timers89 = [...moduleProduction.code.matchAll(/setTimeout\([^\n]*/g)].map((m) => m[0])
  check(
    'T089',
    'No timer, job, queue, fetch or endpoint',
    backgroundCode.length === 0 && timers89.length === 1 && /jitter = \(\) => new Promise\(\(resolve\) => setTimeout\(resolve, 5 \+/.test(serviceCode) && networkImports.length === 0 && appAdded.every((l) => APP_PATTERN.test(l)),
    `the module's production code starts no interval, worker, scheduler, listener, queue or request and imports no network module (${backgroundCode.length} matches); its one timer is the 5–25 ms pause between two tries of a request that is still being answered`,
  )
  const index90 = await indexDef(`${ATTEMPTS}_outbox_intent_id_key`)
  const second90 = await byApp(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE ${ATTEMPTS} DISABLE TRIGGER USER`)
    await tx.$executeRawUnsafe(`INSERT INTO ${ATTEMPTS} SELECT (jsonb_populate_record(t, jsonb_build_object('id', gen_random_uuid()))).* FROM ${ATTEMPTS} t WHERE t.id = $1::uuid`, idOf(AUNK))
  })
  const perIntent90 = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT coalesce(max(c), 0)::int AS n FROM (SELECT count(*) AS c FROM ${ATTEMPTS} GROUP BY outbox_intent_id) x`))[0].n
  check(
    'T090',
    'A9.6 one-attempt-per-intent boundary intact',
    /CREATE UNIQUE INDEX .*\(outbox_intent_id\)$/.test(index90) && /outbox_intent_id_key/.test(second90) && perIntent90 === 1,
    `A9.6's unique index on the outbox intent stands; a second attempt for AUNK's intent is refused by it even with every trigger off, and no intent has more than ${perIntent90} attempt after every case operation`,
  )

  // ---------------------------------------------------------------- 10: unknown commit and late evidence (T091–T100)
  section('10 Unknown commit and late evidence: a crash at each step leaves nothing, an unknown COMMIT is looked up by the exact event, late and concurrent evidence is N or N+1, a closed case never reopens itself, a database outage gives an operational answer and no conclusion')
  const crashOpening = (name: string) => {
    const url = (path: string) => JSON.stringify(pathToFileURL(resolve(path)).href)
    const code = [
      `const { setConcurrencyProbe } = await import(${url('src/shared/testing/concurrency-probe.ts')})`,
      `const service = await import(${url('src/modules/claims-exchange-reconciliation/reconciliation.service.ts')})`,
      `setConcurrencyProbe(${JSON.stringify(probe(name))}, async () => { console.log('CRASHING'); process.exit(9) })`,
      `await service.openReconciliationCase(${JSON.stringify(idOf(AFLT))}, {}, ${JSON.stringify(RA.id)})`,
      "console.log('NOT CRASHED')",
    ].join('\n')
    const out = spawnSync(process.execPath, ['--env-file=.env', '--input-type=module', '-e', code], { encoding: 'utf8', cwd: process.cwd(), env: childEnv(), maxBuffer: 16 * 1024 * 1024, timeout: 120_000 })
    return out.status === 9 && /CRASHING/.test(out.stdout ?? '') && !/NOT CRASHED/.test(out.stdout ?? '')
  }
  const crashes: [string, string, string, string][] = [
    ['T091', 'Crash before the case insert: zero records', 'before_case', 'before inserting the case'],
    ['T092', 'Crash after the case insert rolls back', 'case_inserted', 'after inserting the case and before its OPEN_CASE'],
    ['T093', 'Crash before the journal rolls back all', 'event_inserted', 'after inserting the case and its OPEN_CASE and before the journal entry'],
  ]
  for (const [id, title, name, when] of crashes) {
    const before = await reconCounts()
    const crashed = crashOpening(name)
    await pause(300)
    const after = await reconCounts()
    check(id, title, crashed && same(after, before) && (await casesOf(AFLT)).length === 0, `a separate process opening AFLT's attempt was ended ${when} (${crashed ? 'exit 9' : 'DID NOT CRASH THERE'}): no case, event or journal entry remains`)
  }
  const before94 = await reconCounts()
  const fail94a = failOnce(probe('audited'), LOST)
  const r94a = await openReconciliationCase(idOf(AFLT), {}, RA.id)
  clearConcurrencyProbes()
  const mid94 = await reconCounts()
  const fail94b = failOnce(probe('committed'), LOST)
  const r94b = await openReconciliationCase(idOf(AFLT), {}, RA.id)
  clearConcurrencyProbes()
  const aflt = (await casesOf(AFLT))[0]?.id ?? ''
  check(
    'T094',
    'Unknown COMMIT of an opening reconciled',
    fail94a.reached === 1 && refusedAs(r94a, 'CLAIMS_RECONCILIATION_CONFLICT') && !r94a.ok && r94a.check === 'UNKNOWN_OUTCOME' && same(mid94, before94) && fail94b.reached === 1 && r94b.ok && !r94b.value.replayed && r94b.value.case.caseId === aflt && viewExact(r94b.value.case) &&
      same(await reconCounts(), plus(before94, 1, 1)),
    `a connection lost before the commit: the exact event was looked up, not found, and the answer is ${verdict(r94a)} with nothing inserted again; lost after the commit: the lookup found it and the recorded case is answered (${verdict(r94b)}); exactly one case exists`,
  )
  const before95 = await reconCounts()
  const fail95a = failOnce(probe('audited'), LOST)
  const r95a = await act(aflt, 'PLACE_HUMAN_HOLD', 'SOURCE_CONFLICT')
  clearConcurrencyProbes()
  const mid95 = await reconCounts()
  const fail95b = failOnce(probe('committed'), LOST)
  const r95b = await act(aflt, 'PLACE_HUMAN_HOLD', 'SOURCE_CONFLICT')
  clearConcurrencyProbes()
  check(
    'T095',
    'Unknown COMMIT of an event reconciled',
    fail95a.reached === 1 && refusedAs(r95a, 'CLAIMS_RECONCILIATION_CONFLICT') && same(mid95, before95) && fail95b.reached === 1 && r95b.ok && !r95b.value.replayed && r95b.value.case.lastSequence === 2 && r95b.value.case.caseState === 'HUMAN_HOLD' &&
      same(await reconCounts(), plus(before95, 0, 1)) && (await latestOf(aflt)) === r95b.value.case.lastEventId,
    `for a hold on AFLT's case: lost before the commit ${verdict(r95a)}, nothing written; lost after it the exact event and sequence are found and answered (${verdict(r95b)}); one event exists`,
  )
  const rows96 = await eventRowsOf(aflt)
  await bound('S01-RECEIPT', AFLT)
  const late96 = (await caseHttp(aflt)).body
  const afterLate96 = await eventRowsOf(aflt)
  const digestN = await independentDigest(idOf(AFLT))
  const hold96 = holdAt(probe('case_locked'))
  const snapshot96 = act(aflt, 'RECORD_SNAPSHOT')
  await hold96.arrived
  const arriving96 = bound('S03-REJECT-BUSINESS', AFLT)
  await pause(500)
  hold96.release()
  const r96 = await snapshot96
  await arriving96
  clearConcurrencyProbes()
  const digestN1 = await independentDigest(idOf(AFLT))
  const row96 = (await eventRowsOf(aflt)).at(-1) as EventRow
  const now96 = (await caseHttp(aflt)).body
  check(
    'T096',
    'Late evidence changes the digest, not events',
    late96.evidenceChanged === true && late96.sourceSnapshotSha256 === rows96.at(-1)?.sha && same(afterLate96, rows96) && r96.ok && row96.event_code === 'RECORD_SNAPSHOT' && digestN !== digestN1 && ((row96.b === 1 && row96.sha === digestN) || (row96.b === 2 && row96.sha === digestN1)) &&
      now96.evidenceChanged === (row96.b === 1) && now96.boundSignalCount === 2 && same((await eventRowsOf(aflt)).slice(0, rows96.length), rows96),
    `a record arriving after AFLT's events set evidenceChanged and left every stored event byte-identical; a record arriving while a snapshot was being taken gave a complete checkpoint of ${row96.b} record(s) (N or N+1) whose digest equals the independent hash of exactly that many, never a partial one (register change to T096)`,
  )
  const close97 = await act(aflt, 'CLOSE_UNRESOLVED', 'PENDING_FUTURE_PROVIDER_CHECK')
  const before97 = await reconCounts()
  await bound('S04-PENDING', AFLT)
  const reads97 = [await caseHttp(aflt), await get(casePath(idOf(AFLT))), await caseHttp(aflt, V.who)]
  check(
    'T097',
    'Closed case shows evidenceChanged; stays closed',
    close97.ok && reads97.every((r) => r.status === 200 && r.body.caseState === 'CLOSED_UNRESOLVED' && r.body.evidenceChanged === true && r.body.lastSequence === 4 && r.body.boundSignalCount === 3) && same(await reconCounts(), before97),
    `a record arriving after AFLT's case was closed: three reads answer CLOSED_UNRESOLVED with evidenceChanged true and the current count; nothing reopened the case and no event or journal entry was written`,
  )
  const reopen98 = await eventHttp(aflt, await latestOf(aflt), 'REOPEN_NEW_EVIDENCE')
  const after98 = await reconCounts()
  const again98 = await eventHttp(aflt, await latestOf(aflt), 'REOPEN_NEW_EVIDENCE')
  check(
    'T098',
    'Explicit REOPEN appends exactly one event',
    reopen98.status === 201 && reopen98.body.caseState === 'OPEN' && reopen98.body.lastSequence === 5 && reopen98.body.events[4].eventCode === 'REOPEN_NEW_EVIDENCE' && reopen98.body.events[4].actorUserId === RA.id && reopen98.body.evidenceChanged === false &&
      same(after98, plus(before97, 0, 1)) && httpRefused(again98, 409, 'CLAIMS_RECONCILIATION_TRANSITION_REFUSED') && same(await reconCounts(), after98),
    `a person holding claimsReconciliation.record reopened the case on the new checkpoint: one event at sequence 5 and one journal entry; a second reopening is refused`,
  )
  const aflt99 = (await transportRead(idOf(AFLT))).body
  check(
    'T099',
    'Late evidence never alters the A9.6 attempt',
    same(await transportDigest(), transportAtSetup) && aflt99.state === 'INVOCATION_UNKNOWN' && aflt99.lastEventId === AFLT.view.lastEventId && aflt99.externalReceiptStatus === 'NOT_ESTABLISHED',
    `after three late records and five case events AFLT's attempt is still ${aflt99.state} at the same latest event, and every A9.6 attempt and event hashes as after the fixtures`,
  )
  warningPhase = 'A9.8 recovery'
  const before100 = await reconCounts()
  const digest100 = await tableDigest([CASES, CEVENTS])
  const read100 = await caseHttp(M.caseId)
  outageWindow = true
  const hold100 = holdAt(probe('facility_locked'))
  const opening100 = openReconciliationCase(idOf(ABULK), {}, RA.id).then(
    (r) => verdict(r),
    (e) => `THREW ${String((e as Error)?.message ?? e).slice(0, 120)}`,
  )
  await hold100.arrived
  const stopped = spawnSync('docker', ['stop', dbContainer], { encoding: 'utf8' }).status === 0
  const downReady = await waitFor(async () => (await ready()) === 503, 30_000)
  hold100.release()
  const answer100 = await opening100
  clearConcurrencyProbes()
  // The same outage inside this process: a new opening and a case read, each on a connection that is refused.
  const downHere = [await openReconciliationCase(idOf(ABULK), {}, RA.id), await getReconciliationCase(M.caseId)].map((r) => (r.ok ? 'ANSWERED' : r.code))
  const down100 = [await caseHttp(M.caseId), await openHttp(ABULK), await get(queuePath(FS.id))]
  const downHealth = await health()
  const started = spawnSync('docker', ['start', dbContainer], { encoding: 'utf8' }).status === 0
  const recovered = await waitFor(async () => (await ready()) === 200, 90_000)
  await waitFor(databaseUp, 60_000)
  await disconnectReconciliationWriter()
  await disconnectInboundWriter()
  outageWindow = false
  const after100 = await reconCounts()
  const none100 = (await casesOf(ABULK)).length === 0 && same(await tableDigest([CASES, CEVENTS]), digest100)
  const again100 = await openHttp(ABULK)
  const reread100 = await caseHttp(M.caseId)
  check(
    'T100',
    'Outage: operational error, no conclusion',
    stopped && downReady && downHealth === 200 && /^CLAIMS_RECONCILIATION_(UNAVAILABLE|CONFLICT)/.test(answer100) && downHere.every((code) => code === 'CLAIMS_RECONCILIATION_UNAVAILABLE') && down100.every((r) => r.status >= 500 && r.status < 600 && !rawError(r.body) && !r.body?.caseId) && started && recovered && same(after100, before100) && none100 &&
      (await openedExactly(again100, ABULK, 'REFERRED_UNRESOLVED', 'MIXED_BOUND_SIGNALS', [250, 200, 50])) && stable(reread100.body) === stable(read100.body),
    `the database was stopped while ABULK's 250-record checkpoint was being opened: the answer was ${answer100}, a new opening and a case read during the outage answered ${downHere.join(' and ')}, and over HTTP ${down100.map(httpVerdict).join(', ')}, with no case, digest or database text; restored, nothing had been written, the same opening then recorded all 250 records (${httpVerdict(again100)}), and AUNK's case reads as before (register change to T100)`,
  )
  warningPhase = 'A9.8 operations'

  // ---------------------------------------------------------------- 11: API and privacy boundaries (T101–T110)
  section('11 API and privacy boundaries: empty-body opening, strict event body, metadata-only answers with three counts, exact attempt scope, a bounded ordered queue, no ingest, resend, payment or adjudication route, fixed messages, no background work, one journal entry per event')
  const before101 = await reconCounts()
  const empty101 = [await openHttp(AUNK), await post(casePath(idOf(AUNK)), undefined, RA.who)]
  const refused101 = [await post(`${casePath(idOf(AUNK))}?reason=x`, {}, RA.who), await openHttp(AUNK, RA.who, { priorEventId: M.lastEventId }), await openHttp(AUNK, RA.who, { eventCode: 'OPEN_CASE' }), await openHttp(AUNK, RA.who, [{}])]
  check(
    'T101',
    'Opening accepts only an empty body',
    empty101.every((r) => r.status === 200 && r.body.caseId === M.caseId && r.body.openReason === 'INVOCATION_UNKNOWN') && refused101.every((r) => httpRefused(r, 400, 'VALIDATION_ERROR')) && same(await reconCounts(), before101),
    `no body and an empty object are the only accepted requests and the reason comes from the attempt's own state; a query parameter, any field and an array answer 400, with nothing written`,
  )
  const bodies102: unknown[] = [
    [], { ...HOLD_BODY, priorEventId: 5 }, { ...HOLD_BODY, priorEventId: null }, { ...HOLD_BODY, priorEventId: 'not-a-uuid' }, { ...HOLD_BODY, priorEventId: ` ${M.lastEventId}` }, { ...HOLD_BODY, eventCode: 'place_human_hold' },
    { ...HOLD_BODY, eventCode: ['PLACE_HUMAN_HOLD'] }, { ...HOLD_BODY, eventCode: null }, { ...HOLD_BODY, reasonCode: 'SOURCE_CONFLICT ' }, { ...HOLD_BODY, reasonCode: { code: 'SOURCE_CONFLICT' } }, { ...HOLD_BODY, reasonCode: 'free text' },
    { prior_event_id: M.lastEventId, event_code: 'PLACE_HUMAN_HOLD', reason_code: 'SOURCE_CONFLICT' },
  ]
  const answers102 = []
  for (const body of bodies102) answers102.push(await post(`${caseUrl(M.caseId)}/events`, body, RA.who))
  answers102.push(await post(`${caseUrl(M.caseId)}/events`, undefined, RA.who))
  const strict102 = await eventHttp(M.caseId, M.lastEventId.toUpperCase(), 'PLACE_HUMAN_HOLD', 'SOURCE_CONFLICT')
  check(
    'T102',
    'Event body: predecessor, code and reason only',
    answers102.every((r) => httpRefused(r, 400, 'VALIDATION_ERROR')) && strict102.status === 201 && strict102.body.lastSequence === 2 && same(await reconCounts(), plus(before101, 0, 1)),
    `${answers102.length} bodies with a wrong type, casing, spacing, name, free text or no content answer 400; exactly { priorEventId, eventCode, reasonCode } is recorded (${httpVerdict(strict102)})`,
  )
  const counted = async (a: { view: any }) =>
    (await prisma.$queryRawUnsafe<{ b: number; u: number }[]>(`SELECT count(*)::int AS b, count(*) FILTER (WHERE normalized_signal = 'UNMAPPED_SIGNAL')::int AS u FROM ${NORMS} WHERE matched_attempt_id = $1::uuid AND correlation = 'BOUND'`, idOf(a)))[0]
  const views103: { label: string; body: any; ok: boolean }[] = []
  for (const [label, a] of Object.entries({ AUNK, AUM, AMIX, AFLT, ABULK })) {
    const r = await get(casePath(idOf(a)))
    const c = await counted(a)
    views103.push({ label, body: r.body, ok: r.status === 200 && viewExact(r.body) && r.body.boundSignalCount === c.b && r.body.unmappedBoundCount === c.u && r.body.knownSignalCount === c.b - c.u })
  }
  const copied103 = await copied()
  check(
    'T103',
    'GET case: metadata and three counts only',
    views103.every((v) => v.ok) && copied103.length === 0 && same([...RECONCILIATION_VIEW_KEYS], PACKAGE.viewKeys),
    `each of ${views103.length} cases answers exactly the ${PACKAGE.viewKeys.length} metadata keys with bound, known and unmapped counts equal to the stored evidence (${views103.map((v) => `${v.label} ${v.body?.boundSignalCount}/${v.body?.knownSignalCount}/${v.body?.unmappedBoundCount}`).join(', ')}); no signal name, envelope id, digest or byte appears in any answer (register change to T103)`,
  )
  const byAttempt104 = await get(casePath(idOf(AMIX)))
  const byCase104 = await caseHttp(amix33.body.caseId)
  const none104 = await get(casePath(idOf(AOBS)))
  const foreign104 = await get(casePath(idOf(AMIX)), O.who)
  check(
    'T104',
    'GET attempt case is exactly scoped',
    byAttempt104.status === 200 && byAttempt104.body.attemptId === idOf(AMIX) && stable(byAttempt104.body) === stable(byCase104.body) && none104.status === 404 && foreign104.status === 404 && strip(none104.body) === strip(foreign104.body) && !Array.isArray(byAttempt104.body),
    `AMIX's attempt answers its one case, the same as the case route; an attempt without a case and another tenant's caller get the identical 404; there is no list and no wider scope`,
  )
  const order105 = (await prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT id::text AS id FROM ${CASES} WHERE facility_id = $1::uuid ORDER BY opened_at, id`, FS.id)).map((r) => r.id)
  const walk = async (limit: number) => {
    const ids: string[] = []
    const sizes: number[] = []
    let after: string | null = null
    do {
      const r: { status: number; body: any } = await get(`${queuePath(FS.id)}?limit=${limit}${after === null ? '' : `&after=${encodeURIComponent(after)}`}`)
      if (r.status !== 200) return { ids: [`HTTP ${r.status}`], sizes }
      ids.push(...r.body.items.map((i: any) => i.caseId))
      sizes.push(r.body.items.length)
      after = r.body.nextCursor
    } while (after !== null && sizes.length < 50)
    return { ids, sizes }
  }
  const walks105 = [await walk(5), await walk(1), await walk(100)]
  const whole105 = await get(queuePath(FS.id), V.who)
  const bad105 = []
  for (const q of ['limit=0', 'limit=101', 'limit=-1', 'limit=1.5', 'limit=01', 'limit=abc', 'limit=', 'after=xyz', 'after=', 'limit=1&limit=2', 'facilityId=x', 'state=OPEN']) bad105.push(await get(`${queuePath(FS.id)}?${q}`))
  const itemKeys = ['caseId', 'attemptId', 'outboxIntentId', 'caseState', 'openReason', 'sourceSnapshotSha256', 'boundSignalCount', 'unmappedBoundCount', 'lastEventId', 'lastSequence', 'openedAt', 'retryAuthorized', 'externalOutcome']
  check(
    'T105',
    'Facility queue: fixed bounds, stable order',
    order105.length >= 10 && walks105.every((w) => same(w.ids, order105)) && walks105[0].sizes.slice(0, -1).every((n) => n === 5) && whole105.status === 200 && whole105.body.nextCursor === null && same(Object.keys(whole105.body), ['facilityId', 'items', 'nextCursor', 'quarantinedEvidence', 'evaluatedAt']) &&
      whole105.body.items.every((i: any) => same(Object.keys(i), itemKeys)) && bad105.every((r) => httpRefused(r, 400, 'VALIDATION_ERROR')),
    `FS's ${order105.length} cases come in the one order (opened_at, id) whether read 5, 1 or 100 at a time, each once; ${bad105.length} limits outside 1–100, malformed cursors, repeated or unknown parameters answer 400, never a clamped page`,
  )
  const before106 = await reconCounts()
  const attemptBase = `/api/claim-transport-attempts/${idOf(AUNK)}`
  const verbs106: [string, string][] = [
    ['POST', `${attemptBase}/inbound-signals`], ['POST', '/api/claim-inbound-evidence'], ['POST', `${casePath(idOf(AUNK))}/ingest`], ['POST', `${caseUrl(M.caseId)}/resend`], ['POST', `${caseUrl(M.caseId)}/retry`], ['POST', `${attemptBase}/retry`],
    ['POST', `${attemptBase}/resend`], ['GET', `${caseUrl(M.caseId)}/live-status`], ['POST', `${caseUrl(M.caseId)}/query`], ['PATCH', caseUrl(M.caseId)], ['PUT', caseUrl(M.caseId)], ['DELETE', caseUrl(M.caseId)], ['PATCH', casePath(idOf(AUNK))],
    ['PUT', `${caseUrl(M.caseId)}/status`], ['DELETE', `${caseUrl(M.caseId)}/events/${M.lastEventId}`],
  ]
  const answers106 = []
  for (const [method, path] of verbs106) answers106.push(await api(method, path, method === 'GET' ? undefined : {}, RA.who))
  check(
    'T106',
    'No ingest, live query, resend or status patch',
    answers106.every((r) => r.status === 404) && same(routesDeclared, PACKAGE.routes) && routesDeclared.filter((r) => /^(PUT|PATCH|DELETE|ALL)/.test(r)).length === 0 && same(await reconCounts(), before106),
    `${verbs106.length} requests to ingest, resend, retry, query a payer or change, patch or delete a case each answer 404; the module declares only its ${routesDeclared.length} routes and nothing was written`,
  )
  const paths107 = ['payout', 'payment', 'remittance', 'adjudication', 'denial', 'acknowledgement'].flatMap((w) => [`${caseUrl(M.caseId)}/${w}`, `${attemptBase}/${w}`])
  const answers107 = await Promise.all(paths107.map((path) => get(path)))
  check(
    'T107',
    'No payout, adjudication or remittance route',
    answers107.every((r) => r.status === 404) && !routesDeclared.some((r) => /pay|remit|adjud|denial|acknowl/i.test(r)) && !/amount|(?<!con)currency|remittance|adjudicat|settle/i.test(moduleProduction.code),
    `${paths107.length} payout, payment, remittance, adjudication, denial and acknowledgement paths answer 404; the module's production code holds no amount, currency, remittance, adjudication or settlement`,
  )
  const refusals = reconBodies.filter((b) => b.status >= 400 && b.body?.error)
  const known108 = new Set<string>([...Object.values(MESSAGES)])
  const ownRefusals = refusals.filter((b) => b.status === 400 || b.status === 409 || b.status === 503)
  const secrets108 = [org, otherOrg, FS.id, F2.id, FO.id, ...Object.values(attempts).flatMap((a) => [idOf(a), a.staged.claimId, a.staged.submissionId, a.staged.intentId]), ...runCases.map((c) => c.id)]
  const leaked108 = refusals.filter((b) => rawError(b.body) || secrets108.some((id) => JSON.stringify(b.body).includes(id)))
  const keys108 = new Set(ownRefusals.flatMap((b) => Object.keys(b.body.error)))
  check(
    'T108',
    'Fixed refusal messages without detail',
    refusals.length > 150 && leaked108.length === 0 && ownRefusals.filter((b) => b.status !== 503).every((b) => known108.has(b.body.error.message)) && !keys108.has('check') && serverErrors === 0 && connectionResets === 0,
    `${refusals.length} refusals of this run carry no database text, internal check name or id of either tenant; every 400 and 409 uses one of the ${known108.size} fixed messages; ${serverErrors} 5xx answers outside the deliberate outage (${explainedServerErrors} during it), ${connectionResets} connection resets${leaked108.length ? ` — LEAKED: ${leaked108.slice(0, 3).map((b) => `${b.method} ${b.path}`).join(', ')}` : ''}`,
  )
  // While one read, one replayed opening and one queue read run in this process, every interval and request is counted.
  const real109 = { setInterval: globalThis.setInterval, fetch: globalThis.fetch }
  const started109: string[] = []
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    started109.push('setInterval')
    return real109.setInterval(...args)
  }) as typeof setInterval
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    started109.push('fetch')
    return real109.fetch(...args)
  }) as typeof fetch
  const digest109 = await tableDigest([CASES, CEVENTS, ATTEMPTS, TEVENTS, INTENTS, OEVENTS, ENVELOPES, NORMS, 'audit_events'])
  const replay109 = await openReconciliationCase(idOf(AUNK), {}, RA.id)
  const read109 = await withReadSnapshot(undefined, (tx) => getReconciliationCaseOf(M.caseId, tx))
  globalThis.setInterval = real109.setInterval
  globalThis.fetch = real109.fetch
  const http109 = [await caseHttp(M.caseId), await openHttp(AUNK), await get(queuePath(FS.id))]
  await pause(2_000)
  const later109 = await tableDigest([CASES, CEVENTS, ATTEMPTS, TEVENTS, INTENTS, OEVENTS, ENVELOPES, NORMS, 'audit_events'])
  check(
    'T109',
    'No background work on a read or a POST',
    replay109.ok && replay109.value.replayed && read109.ok && http109.every((r) => r.status === 200) && started109.length === 0 && same(later109, digest109) && backgroundCode.length === 0,
    `a replayed opening and a case read in this process started ${started109.length} intervals or requests; two seconds after reads and a replayed POST over HTTP, the reconciliation, A9.5, A9.6, A9.7 and journal tables hash exactly as before`,
  )
  const journal110 = await prisma.$queryRawUnsafe<{ entity_id: string; entity_type: string; before_state: unknown; after_state: any; ok: boolean }[]>(
    `SELECT j.entity_id::text AS entity_id, j.entity_type, j.before_state, j.after_state,
            (e.id IS NOT NULL AND j.organization_id = e.organization_id AND j.actor_user_id = e.actor_user_id AND j.after_state->>'caseId' = e.case_id::text AND j.after_state->>'attemptId' = c.attempt_id::text
              AND j.after_state->>'eventCode' = e.event_code AND (j.after_state->>'reasonCode') IS NOT DISTINCT FROM e.reason_code AND (j.after_state->>'sequence')::int = e.sequence
              AND j.after_state->>'sourceSnapshotSha256' = e.source_snapshot_sha256::text AND (j.after_state->>'boundSignalCount')::int = e.bound_signal_count AND (j.after_state->>'unmappedBoundCount')::int = e.unmapped_bound_count) AS ok
       FROM audit_events j LEFT JOIN ${CEVENTS} e ON e.id = j.entity_id LEFT JOIN ${CASES} c ON c.id = e.case_id WHERE j.action_code = $1`,
    AUDIT_ACTION,
  )
  const orphans = async () =>
    (
      await prisma.$queryRawUnsafe<{ e: number; c: number; j: number }[]>(
        `SELECT (SELECT count(*)::int FROM ${CEVENTS} e WHERE (SELECT count(*) FROM audit_events j WHERE j.action_code = $1 AND j.entity_id = e.id) <> 1) AS e,
                (SELECT count(*)::int FROM ${CASES} c WHERE (SELECT count(*) FROM ${CEVENTS} e WHERE e.case_id = c.id AND e.event_code = 'OPEN_CASE' AND e.sequence = 1) <> 1) AS c,
                (SELECT count(*)::int FROM audit_events j WHERE j.action_code = $1 AND NOT EXISTS (SELECT 1 FROM ${CEVENTS} e WHERE e.id = j.entity_id)) AS j`,
        AUDIT_ACTION,
      )
    )[0]
  const orphans110 = await orphans()
  const counts110 = await reconCounts()
  check(
    'T110',
    'One metadata-only journal entry per event',
    journal110.length === counts110.events && journal110.every((j) => j.ok && j.entity_type === 'CLAIMS_EXCHANGE_RECONCILIATION_EVENT' && j.before_state === null && sameSet(Object.keys(j.after_state), PACKAGE.journalKeys)) && same(orphans110, { e: 0, c: 0, j: 0 }),
    `${counts110.events} events and ${journal110.length} ${AUDIT_ACTION} entries, one each, in the actor's name with exactly the ${PACKAGE.journalKeys.length} metadata keys equal to the event's own row; ${orphans110.e} events without one entry, ${orphans110.c} cases without one OPEN_CASE, ${orphans110.j} entries without an event`,
  )

  // ---------------------------------------------------------------- 12: historical protection (T111–T120)
  section('12 Historical protection: the A9.5, A9.6, A9.7, A6.7, A6.8, A6.9, CRG and A7/A8 rows and files unchanged by every case operation, A9.7 invoked (nesting A9.6 -> … -> A1 and the CRG paths) with every substantive check PASS, a scratch replay with the same schema, grants, lock function and triggers')
  const preservation = await preservedState()
  const groupCheck = async (id: string, title: string, groups: string[], codeDirs: string[], extra: { ok: boolean; text: string }) => {
    const tables = preservation.tables.filter((t) => groups.includes(groupOf(t)))
    const changed = tables.filter((t) => preservation.changed.includes(t))
    // audit_events is the one shared table the reconciliation writer appends to (its journal entry, by design; T110).
    const writableHere = tables.filter((t) => t !== 'audit_events' && writable.includes(t))
    const code = ownerFilesUnchanged(codeDirs)
    check(
      id,
      title,
      tables.length > 0 && changed.length === 0 && writableHere.length === 0 && code.files.length > 0 && code.changed.length === 0 && extra.ok,
      `${tables.length} table(s) (${tables.slice(0, 8).join(', ')}${tables.length > 8 ? ', …' : ''}): every pre-run row byte-identical${changed.length ? ` — CHANGED: ${changed.join(', ')}` : ''}; the reconciliation writer may write none of them${writableHere.length ? ` — WRITABLE: ${writableHere.join(', ')}` : ''}; ${code.files.length} owner file(s) unchanged${code.changed.length ? ` — CHANGED: ${code.changed.join(', ')}` : ''}; ${extra.text}`,
    )
  }
  const outbox111 = await outboxDigest()
  await groupCheck('T111', 'A9.5 intent and event rows unchanged', ['A95'], [A95_DIR], {
    ok: same(outbox111, outboxAtSetup),
    text: `this run's own A9.5 rows hash as after the fixtures (${outbox111.ni} intents, ${outbox111.ne} events)`,
  })
  const transport112 = await transportDigest()
  await groupCheck('T112', 'A9.6 attempt and event rows unchanged', ['A96'], [A96_DIR], {
    ok: same(transport112, transportAtSetup),
    text: `this run's own A9.6 rows hash as after the fixtures (${transport112.na} attempts, ${transport112.ne} events, ${transport112.j} A9.6 journal entries)`,
  })
  const evidence113 = await evidenceIntact()
  const inboundJournal = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM audit_events WHERE action_code = $1`, INBOUND_AUDIT_ACTION))[0].n
  await groupCheck('T113', 'A9.7 envelope and normalization unchanged', ['A97'], [A97_DIR], {
    ok: evidence113.ok && inboundJournal === evidence113.rows,
    text: `each of the ${evidence113.rows} A9.7 records hashes as when it was recorded, with one A9.7 journal entry each; none exists that A9.7's own staging call did not write`,
  })
  const freezesNow = await freezesDigest()
  await groupCheck('T114', 'A6.7 payload, manifest and seal unchanged', ['A67'], ['backend/src/modules/claim-submission', 'backend/src/modules/claim-evidence', 'backend/src/modules/claim-payload'], {
    ok: freezesNow === freezesAtSetup,
    text: `the freezes, payload bytes, manifests and seals of this run's ${stagedClaims.length} released Claims hash as after the fixtures`,
  })
  const memberIds = [RA.id, RB.id, V.id, PT.id, O.id]
  const actedOn = async (table: string) => (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${table} WHERE actor_user_id = ANY($1::uuid[])`, memberIds))[0].n
  const lifecycle115 = await actedOn('claim_freeze_lifecycle_events')
  await groupCheck('T115', 'A6.8 release and hold history unchanged', ['A68'], ['backend/src/modules/claim-lifecycle'], { ok: lifecycle115 === 0, text: `${lifecycle115} lifecycle events were written by any reconciliation member` })
  const links116 = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM claim_correction_links`))[0].n
  await groupCheck('T116', 'A6.9 correction links unchanged', ['A69'], A69_OWNER_DIRS, { ok: !preservation.grown.includes('claim_correction_links'), text: `no correction link was added (${links116} in all)` })
  const crgTables = preservation.tables.filter((t) => /^(crg_|coding_|reference_dataset|rule_)/.test(t))
  await groupCheck('T117', 'CRG coding receipts and rights unchanged', ['A3', 'A4', 'A5'], CRG_OWNER_DIRS, {
    ok: crgTables.length > 0 && crgTables.every((t) => !preservation.changed.includes(t) && !preservation.grown.includes(t)),
    text: `the ${crgTables.length} rule, dataset, coding-release and CRG tables neither changed nor gained a row`,
  })
  const unexpectedGrowth = preservation.grown.filter((t) => !allowedGrowth(t))
  const everyOwner = ownerFilesUnchanged(modulesAt('origin/main'))
  await groupCheck('T118', 'A7 and A8 histories unchanged', ['A7A8', 'A6', 'A9', 'A1A2'], [...A9_PROFILE_ROUTE_DIRS, A93_DIR, A94_DIR], {
    ok: unexpectedGrowth.length === 0 && everyOwner.changed.every((p) => EXTENSION_POINTS.includes(p)),
    text: `the A7 revenue and A8 exception histories keep every row and gained none; new rows appear only where this run's fixtures and cases write${unexpectedGrowth.length ? ` — UNEXPECTED: ${unexpectedGrowth.join(', ')}` : ''}; across all ${everyOwner.files.length} files of the merged modules only the registered extension point(s) ${everyOwner.changed.map((p) => p.split('/').pop()).join(', ')} differ`,
  })

  // The partial role's last use: removed now, because the nested suites each require that no SYNTHETIC_ role exists.
  await removeSyntheticRoles()
  const foreignSyntheticRoles = (await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_' } }, select: { code: true, createdAt: true } })).map((r) => `${r.code} (created ${r.createdAt.toISOString()})`)
  progress(foreignSyntheticRoles.length === 0 ? 'no SYNTHETIC_ role exists before the nested chain' : `SYNTHETIC_ role(s) left by another suite before the nested chain: ${foreignSyntheticRoles.join(', ')}`)
  await apiReady('the A9.7 and backward regression chain')
  const a97Chain = run(`npm run ${A97_SCRIPT}`)
  const a97Log = `a98-nested-a97-${runId}.log`
  writeFileSync(a97Log, a97Chain.output)
  await waitFor(databaseUp, 90_000)
  await apiReady('the checks after the regression chain')
  const a97Rows = suiteLines(a97Chain.output, 'A9.7')
  const a97Failing = a97Rows.filter((row) => row.verdict === 'FAIL').map((row) => row.id)
  const a97Summary = a97Chain.output.match(/\[A9\.7\] automated summary: (\d+)\/(\d+) PASS/)
  const a97Ran = a97Summary !== null && a97Rows.some((row) => row.id === 'T130') && !/\[A9\.7\] RUN ABORTED|\[A9\.7\] uncaught error|\[A9\.7\] INVALID RUN/.test(a97Chain.output)
  const a97Passing = a97Rows.filter((row) => row.verdict === 'PASS').length
  for (const text of a97Chain.output.split(/\r?\n/).filter((l) => /^\[A9\.7\] T\d{3} .* \.{3,} FAIL|RUN ABORTED|uncaught error|INVALID RUN/.test(l))) progress(`nested: ${text.slice(0, 300)}`)

  // A9.7 asserts facts about its own branch, and every suite it nests (A9.5 … A6.6 and the CRG paths) asserts facts about
  // its own: branch name and parity, allowlist, no new migration or table, its pushed HEAD, its PR. On A9.8 those
  // statements no longer hold by design, and each such failure propagates upward through every aggregate that nests it.
  // a98-nested.ts holds the written rule of every such suite and check (its category and the cause it names) and re-proves
  // that cause against THIS branch from the facts below. A failure with no rule is undocumented; a rule whose cause does
  // not hold here is unproved. Either fails T124 or T126, and no FAIL line is removed or relabelled.
  const a97Digests = new Map([...a97Chain.output.matchAll(/(a97-[a-z0-9-]+-A97-\d{13}\.log) ([0-9a-f]{64})/g)].map((m) => [m[1], m[2]]))
  const nested = nestedEntriesOf(a97Chain.output, (name) => (existsSync(name) ? readFileSync(name) : null), sha256Of)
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
      branch: a98Branch,
      moduleDir: MODULE_DIR,
      harnessDir: HARNESS_DIR,
      migrationDir: MIGRATION_DIR,
      ownTables: [CASES, CEVENTS],
      priorTables: [INTENTS, OEVENTS, ATTEMPTS, TEVENTS, ENVELOPES, NORMS],
      priorReferencers: [ATTEMPTS, TEVENTS],
      transportReferencers: [NORMS],
      priorModuleDirs: [A95_DIR, A96_DIR, A97_DIR],
      // A9.7's staging call is used outside A9.7 only by this suite's own harness, never by production code.
      stagingOwner: { moduleDir: A97_DIR, service: `${A97_DIR}/inbound.service.ts`, harnessDir: 'backend/src/integration/a9-inbound-evidence', functionName: 'ingestSyntheticInboundFixture' },
      mergedPackages: {
        'A9.5': { branch: a95Branch, register: A95_REGISTER_DOC, migrationDir: A95_MIGRATION_DIR },
        'A9.6': { branch: a96Branch, register: A96_REGISTER_DOC, migrationDir: A96_MIGRATION_DIR },
        'A9.7': { branch: a97Branch, register: A97_REGISTER_DOC, migrationDir: A97_MIGRATION_DIR },
      },
      a94Merge: A94_MERGE,
      modelPattern: /^ClaimsExchangeReconciliation(Case|Event)$/,
      contractAdded: `${MODULE_DIR}/reconciliation.types.ts:RECON_CONTRACT=${RECON_CONTRACT}`,
      appPattern: APP_PATTERN,
      appLineCount: 4,
      ownPath,
      script: SCRIPT,
      permissions: PACKAGE.permissions,
      errors: PACKAGE.errors,
      auditActions: [AUDIT_ACTION],
      priorOwnerDirs: A9_OWNER_DIRS,
      // A9.2's service is read by its own route and by the approved consumers: the A9.3 service, the A9.4 and A9.5 owner
      // readers, and the A9.6 service (each through the A9.2 service, never its repository). A9.7 and A9.8 add none.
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
    { headNow: git('rev-parse HEAD'), atThisHead: gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a98Branch}`]) === git('rev-parse HEAD') && git('rev-parse HEAD') === headAtStart, cleanAtStart: dirtyAtStart.length === 0 },
  )
  const prover = createProver(nested.entries, nestedFacts)
  const verdictOf = (e: NestedEntry) => (e.rule === null ? 'UNCATEGORIZED' : prover.proved(e) ? 'proved' : 'NOT PROVED')
  const a97Top = nested.entries.filter((e) => e.full.length === 1)
  const a97Undocumented = a97Failing.filter((id) => !RULES['A9.7']?.[id])
  const a97Unproved = a97Top.filter((e) => verdictOf(e) !== 'proved').map((e) => e.id)
  const a97Substantive = a97Rows.filter((row) => !RULES['A9.7']?.[row.id])
  // The nine deeper raw logs, one per level that keeps its nested output, by name: a missing or an extra one is a failure.
  const NESTED_LOGS = ['A9.6', 'A9.5', 'A9.4', 'A9.3', 'A9.2', 'A9.1', 'A8.10', 'A8.9', 'CRG-01B']
  const conditions119: Record<string, boolean> = {
    'A9.7 ran to its summary of 130 checks': a97Ran && Number(a97Summary?.[2]) === 130,
    'its summary agrees with its printed lines': Number(a97Summary?.[2]) - Number(a97Summary?.[1]) === a97Failing.length && a97Passing === 130 - a97Failing.length,
    'every failure is a written rule': a97Undocumented.length === 0,
    'every cause is re-proved here': a97Unproved.length === 0 && same(a97Top.map((e) => e.id), a97Failing),
    'every substantive check passes': a97Substantive.length > 0 && a97Substantive.every((row) => row.verdict === 'PASS'),
    'its raw log is kept byte for byte': existsSync(a97Log) && sha256Of(readFileSync(a97Log)) === sha256Of(Buffer.from(a97Chain.output)),
    'the nine deeper logs match their digests': nested.complete && same(nested.logs.map((l) => l.outer), NESTED_LOGS),
    'parents and children agree': nested.disagreeing.length === 0 && nested.compared > 0,
    'A9.7 names its evidence digests': a97Digests.size >= 3,
    'no foreign SYNTHETIC_ role at the start': foreignSyntheticRoles.length === 0,
    'the memo folder started empty': memoStartOk,
  }
  const broken119 = Object.entries(conditions119).filter(([, ok]) => !ok).map(([name]) => name)
  check(
    'T119',
    'Nested A9.7 to A9.1 and A8.10 to A1 retained',
    broken119.length === 0,
    !a97Ran
      ? 'the A9.7 suite did not complete'
      : a97Undocumented.length > 0
        ? `undocumented A9.7 failures: ${a97Undocumented.join(', ')}`
        : a97Unproved.length > 0
          ? `A9.7 failures whose cause is not re-proved on this branch: ${a97Unproved.join(', ')}`
          : !nested.complete
            ? `a nested raw log was not named by its parent or did not match the digest its parent printed: ${nested.logs.filter((l) => !l.verified).map((l) => `${l.outer} ${l.name || '(none)'}`).join(', ')}`
            : nested.disagreeing.length > 0
              ? `nested lines a parent printed that are not in the child's log: ${nested.disagreeing.slice(0, 5).join(' | ')}`
              : broken119.length > 0
                ? `not met: ${broken119.join('; ')}`
                : `nested ${(a97Chain.output.match(/\[A9\.7\] automated summary: [^\n]*/) ?? ['no summary'])[0].replace('[A9.7] automated summary: ', 'A9.7 ')}: every one of its ${a97Substantive.length} checks outside its written rules PASS, and its ${a97Failing.length} failures (${a97Failing.join(', ') || 'none'}) are each a written branch, HEAD, scope or aggregate rule whose cause is re-proved on this branch; its output is kept byte for byte in backend/${a97Log} and ${nested.logs.length} deeper raw logs (${nested.logs.map((l) => l.outer).join(', ')}) match the digests their parents printed; the chain started with no SYNTHETIC_ role and ${memoDir === '' ? 'no memo folder (a local run)' : 'an empty memo folder'}`,
  )

  // T120 — the repository's own replay proves columns, constraints, indexes and triggers. The grants, functions and
  // trigger definitions are compared here, on a second scratch database this suite creates and drops itself.
  warningPhase = 'scratch replay'
  const replay = run('npm run db:verify:replay')
  const appliedCount = Number((replay.output.match(/(\d+) migrations applied cleanly/) ?? [])[1] ?? -1)
  const replaySummary = (replay.output.match(/(\d+) passed, (\d+) failed/) ?? []).slice(1).map(Number)
  const a98ReplayLines = replay.output.split(/\r?\n/).filter((l) => /claims_exchange_reconciliation_|A9\.8/.test(l))
  const verifyStrict = run(`${PROVISION_COMMAND} verify`)
  const verifyDev = run(`${PROVISION_COMMAND} verify --allow-superuser-app-login`)
  const verifyLines = (output: string) => output.split(/\r?\n/).filter((l) => /^\[reconciliation-writer\] (PASS|FAIL) /.test(l))
  const strictFails = verifyLines(verifyStrict.output).filter((l) => l.startsWith('[reconciliation-writer] FAIL '))
  const [appLoginRow] = await prisma.$queryRawUnsafe<{ superuser: boolean }[]>(`SELECT rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`)
  const strictOk = appLoginRow.superuser ? verifyStrict.status === 1 && strictFails.length === 1 && /role assumption by the application login/.test(strictFails[0]) : verifyStrict.ok && strictFails.length === 0
  const SCRATCH = `sbn_a98_scratch_${runToken}`
  const urlOf = (database: string) => {
    const url = new URL(process.env.DATABASE_URL as string)
    url.pathname = `/${database}`
    return url.toString()
  }
  const onDatabase = async <T>(connectionString: string, work: (client: Client) => Promise<T>) => {
    const client = new Client({ connectionString })
    await client.connect()
    try {
      return await work(client)
    } finally {
      await client.end()
    }
  }
  const catalogOf = (client: Client) =>
    client
      .query<{ kind: string; name: string; fact: string }>(
        `SELECT 'grant' AS kind, c.relname::text AS name, concat_ws(',', CASE WHEN has_table_privilege($1::name, c.oid, 'SELECT') THEN 'S' END, CASE WHEN has_table_privilege($1::name, c.oid, 'INSERT') THEN 'I' END, CASE WHEN has_table_privilege($1::name, c.oid, 'UPDATE') THEN 'U' END,
                CASE WHEN has_table_privilege($1::name, c.oid, 'DELETE') THEN 'D' END, CASE WHEN has_table_privilege($1::name, c.oid, 'TRUNCATE') THEN 'T' END) AS fact
           FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND has_table_privilege($1::name, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
         UNION ALL
         SELECT 'public grant', c.relname::text, coalesce((SELECT string_agg(a.privilege_type, ',' ORDER BY a.privilege_type) FROM aclexplode(c.relacl) a WHERE a.grantee = 0), 'none') FROM pg_class c WHERE c.relname = ANY($2::text[])
         UNION ALL
         SELECT 'function', p.proname::text, md5(pg_get_functiondef(p.oid)) || ' definer=' || p.prosecdef::text || ' writer=' || has_function_privilege($1::name, p.oid, 'EXECUTE') || ' public=' ||
                (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0)) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'claims_exchange_reconciliation%'
         UNION ALL
         SELECT 'trigger', t.tgname::text, t.tgenabled::text || ' ' || pg_get_triggerdef(t.oid) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgrelid = ANY($2::text[]::regclass[])
         ORDER BY 1, 2, 3`,
        [RECONCILIATION_WRITER_ROLE, [CASES, CEVENTS]],
      )
      .then((r) => r.rows.map((row) => `${row.kind} ${row.name}: ${row.fact}`))
  let scratchCatalog: string[] = []
  let scratchProblem = ''
  await onDatabase(urlOf('postgres'), (client) => client.query(`CREATE DATABASE "${SCRATCH}"`))
  try {
    const deployed = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], { encoding: 'utf8', cwd: process.cwd(), env: childEnv({ DATABASE_URL: urlOf(SCRATCH) }), maxBuffer: 64 * 1024 * 1024 })
    if (deployed.status === 0) scratchCatalog = await onDatabase(urlOf(SCRATCH), catalogOf)
    else scratchProblem = `the scratch deploy ended with exit ${deployed.status}`
  } finally {
    await onDatabase(urlOf('postgres'), (client) => client.query(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`))
  }
  const liveCatalog = await onDatabase(process.env.DATABASE_URL as string, catalogOf)
  const catalogDiff = [...liveCatalog.filter((l) => !scratchCatalog.includes(l)), ...scratchCatalog.filter((l) => !liveCatalog.includes(l))]
  const grants120 = liveCatalog.filter((l) => l.startsWith('grant ')).map((l) => l.slice(6))
  const expectedGrants = [...[CASES, CEVENTS, 'audit_events'].map((t) => `${t}: S,I`), ...[INTENTS, OEVENTS, ATTEMPTS, TEVENTS, ENVELOPES, NORMS].map((t) => `${t}: S`)]
  const lock120 = liveCatalog.find((l) => l.startsWith('function claims_exchange_reconciliation_lock_row:')) ?? ''
  check(
    'T120',
    'Scratch replay: same schema and guards',
    replay.ok && appliedCount === headMigrationDirs.length && replaySummary[1] === 0 && /ALL CHECKS PASS/.test(replay.output) && a98ReplayLines.length >= 20 && a98ReplayLines.every((l) => /PASS/.test(l)) && strictOk && verifyDev.ok && verifyLines(verifyDev.output).length === 7 &&
      verifyLines(verifyDev.output).every((l) => l.startsWith('[reconciliation-writer] PASS ')) && scratchProblem === '' && catalogDiff.length === 0 && sameSet(grants120, expectedGrants) && / definer=true writer=true public=false$/.test(lock120) && liveCatalog.filter((l) => l.startsWith('trigger ')).length === 9,
    `the empty-scratch replay applied ${appliedCount} of ${headMigrationDirs.length} migrations (${replaySummary[0] ?? '?'} catalog checks passed, ${replaySummary[1] ?? '?'} failed; ${a98ReplayLines.length} name A9.8); a second scratch database holds the same writer grants (${grants120.length} tables, none with UPDATE, DELETE or TRUNCATE), functions and 9 trigger definitions as the working one${catalogDiff.length || scratchProblem ? ` — DIFFERENT: ${scratchProblem || catalogDiff.slice(0, 3).join(' | ')}` : ''}, and only the writer may execute the lock function; the administrator's verify: ${verifyLines(verifyDev.output).filter((l) => l.includes(' PASS ')).length}/7 with the development flag, without it ${verifyStrict.ok ? 'passed' : `refused for: ${strictFails.map((l) => l.replace('[reconciliation-writer] FAIL ', '').split(':')[0]).join(', ')}`}${appLoginRow.superuser ? ' because the application login is a superuser here (R-A95-1)' : ''} (register change to T120)`,
  )

  // ---------------------------------------------------------------- 13: production gates and evidence (T121–T130)
  section('13 Production gates and evidence: typecheck and unit tests, frontend lint and build, no frontend, dependency or earlier migration change, every check once, this run\'s own identity at the exact pushed HEAD, the contract registry, the digest manifest, every nested mismatch classified and re-proved, a real open PR without self-merge')
  warningPhase = 'completion'
  const unitAll = run('npm run test:unit')
  const unitOwn = run(`node --test ${UNIT_TESTS.map((file) => file.replace('backend/', '')).join(' ')}`)
  const typecheck = run('npm run typecheck')
  // Every pg client warning of this process, kept verbatim with the phase that produced it.
  const ownWarnings = driverWarnings.filter((w) => !w.phase.startsWith('fixtures'))
  const inheritedHere = driverWarnings.filter((w) => w.phase.startsWith('fixtures'))
  const unexplainedHere = inheritedHere.filter((w) => w.phase !== 'fixtures: A5.7 recorder')
  const serverLogWarnings = pgWarnings(serverLogText())
  const warningLog = `a98-pg-warnings-${runId}.log`
  writeFileSync(
    warningLog,
    [
      `A9.8 — pg client warnings, run ${runId}`,
      `A9.8's own operations in this process: ${ownWarnings.length}; in the server log of this run: ${serverLogWarnings}`,
      ...ownWarnings.map((w) => `OWN [${w.phase}] ${w.message}`),
      ...inheritedHere.map((w) => (w.phase === 'fixtures: A5.7 recorder' ? `INHERITED [${w.phase}] ${w.message}\n    origin: A5.7 validation-run recorder (recordValidationRunInTransaction), open concern C-14` : `UNEXPLAINED [${w.phase}] ${w.message}`)),
      '',
    ].join('\n'),
  )
  const passText = (output: string) => `${(output.match(/ℹ pass \d+/) ?? ['no count'])[0].replace('ℹ ', '')}, ${(output.match(/ℹ fail \d+/) ?? ['no count'])[0].replace('ℹ ', '')}`
  check(
    'T121',
    'Typecheck and reconciliation unit tests PASS',
    unitAll.ok && /ℹ fail 0/.test(unitAll.output) && unitOwn.ok && /ℹ fail 0/.test(unitOwn.output) && /ℹ pass (2[1-9]|[3-9]\d)/.test(unitOwn.output) && typecheck.ok && serverLogPath !== null && serverLogWarnings === 0 && ownWarnings.length === 0 && unexplainedHere.length === 0,
    `typecheck ${typecheck.ok ? 'clean' : 'FAILED'}; the backend unit suite ${passText(unitAll.output)}; the three A9.8 unit files ${passText(unitOwn.output)}; ${ownWarnings.length} pg client warnings from A9.8's own operations and ${serverLogWarnings} in the server log${serverLogPath === null ? ' (NOT FOUND)' : ''}, ${inheritedHere.length} inherited ones kept in backend/${warningLog}`,
  )
  const lint = run('npm run lint --prefix ../frontend')
  const lintLog = `a98-frontend-lint-${runId}.log`
  writeFileSync(lintLog, `$ npm run lint --prefix ../frontend\nexit ${lint.status}\n${lint.output}`)
  const build = run('npm run build --prefix ../frontend')
  const buildLog = `a98-frontend-build-${runId}.log`
  writeFileSync(buildLog, `$ npm run build --prefix ../frontend\nexit ${build.status}\n${build.output}`)
  check(
    'T122',
    'Frontend lint and production build PASS',
    lint.ok && build.ok && /built in [\dms.]+/.test(build.output),
    `executed in this run: \`npm run lint --prefix ../frontend\` exit ${lint.status} and \`npm run build --prefix ../frontend\` exit ${build.status}, ${(build.output.match(/built in [\dms.]+/) ?? ['no "built in" line'])[0]}; full output in backend/${lintLog} and backend/${buildLog}`,
  )
  const frontendChanged = changedPaths.filter((p) => p.startsWith('frontend/'))
  const dependencyChanged = changedPaths.filter((p) => /(^|\/)(package-lock\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml|\.npmrc|\.nvmrc)$/.test(p))
  check(
    'T123',
    'No frontend, dependency or old migration change',
    frontendChanged.length === 0 && dependencyChanged.length === 0 && pkgRest(pkgHead) === pkgRest(pkgMain) && same(headMigrationDirs.slice(0, -1), mainMigrationDirs) && migrationBytesOf('HEAD', mainMigrationDirs) === migrationBytesOf('origin/main', mainMigrationDirs) && removed('backend/prisma/schema.prisma').filter((l) => l.trim() !== '').length === 0,
    `against main ${shortMain}: ${frontendChanged.length} frontend paths and ${dependencyChanged.length} lockfiles changed; package.json differs in its scripts only; all ${mainMigrationDirs.length} earlier migrations are byte-identical and schema.prisma only gains lines`,
  )
  const printedIds = () => state.printed.map((line) => line.match(new RegExp(`^\\[${TAG.replace('.', '\\.')}\\] (T\\d{3}) `))?.[1]).filter((id): id is string => !!id)
  const expectedIds = (n: number) => Array.from({ length: n }, (_, i) => `T${String(i + 1).padStart(3, '0')}`)
  check(
    'T124',
    'T001–T130 executed once each',
    same(printedIds(), expectedIds(123)) && state.printed.filter((line) => /^\[A9\.8\] T\d{3} /.test(line)).every((line) => / \.{3,} (PASS|FAIL) - .{12,}/.test(line)),
    `T001–T123 were each printed exactly once, in order, each with PASS or FAIL and what was observed; T124–T130 follow, and the summary requires exactly 130 passing checks`,
  )
  const earlierRuns = readdirSync('.').filter((name) => /^a98-nested-a97-A98-\d{13}\.log$/.test(name)).map((name) => name.replace(/^a98-nested-a97-|\.log$/g, '')).filter((id) => id !== runId)
  const fixturesOfThisRun = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM claims WHERE id = ANY($1::uuid[]) AND created_at >= $2`, stagedClaims.map((c) => c.claimId), runStartedAt))[0].n
  const ciRun = process.env.GITHUB_RUN_ID ? `CI run ${process.env.GITHUB_RUN_ID} attempt ${process.env.GITHUB_RUN_ATTEMPT ?? '?'} job ${process.env.GITHUB_JOB ?? '?'}` : 'a local run (no CI run id)'
  const headNow = git('rev-parse HEAD')
  const originHead = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a98Branch}`])
  const atThisHead = originHead === headNow && headNow === headAtStart
  check(
    'T125',
    'Independent official run on the exact HEAD',
    /^A98-\d{13}$/.test(runId) && fixturesOfThisRun === stagedClaims.length && atThisHead && headNow.length === 40,
    `run ${runId} (${ciRun}) at HEAD ${headNow.slice(0, 12)} used only fixtures, members, attempts, evidence and cases it created itself (${fixturesOfThisRun} of ${stagedClaims.length} Claims created in this run; ${earlierRuns.length} earlier run(s) in this checkout); each official run is its own CI job on a fresh runner and database, and the compare job (E1–E8) requires two of them at one HEAD`,
  )
  const contractsAt = (ref: string) =>
    gitArgs(['grep', '-hE', "export const [A-Z_0-9]*(CONTRACT|VERSION)[A-Z_0-9]* = '", ref, '--', ':(top)backend/src/modules'])
      .split(/\r?\n/)
      .map((l) => l.match(/export const ([A-Z_0-9]+) = '([^']+)'/))
      .filter((m): m is RegExpMatchArray => m !== null)
      .map((m) => `${m[1]}=${m[2]}`)
      .sort()
  const contractsAdded = contractsAt('HEAD').filter((c) => !contractsAt('origin/main').includes(c))
  const contractsLost = contractsAt('origin/main').filter((c) => !contractsAt('HEAD').includes(c))
  const failedBefore126 = state.failed
  check(
    'T126',
    '130/130 and the exact contract registry',
    failedBefore126 === 0 && state.passed === 125 && same(contractsAdded, [`RECON_CONTRACT=${RECON_CONTRACT}`]) && contractsLost.length === 0,
    `this run: ${state.passed} of the 125 checks before this one PASS, ${failedBefore126} FAIL; the contract registry is main's ${contractsAt('origin/main').length} literals plus exactly ${contractsAdded.join(', ') || 'none'}${contractsLost.length ? ` — LOST: ${contractsLost.join(', ')}` : ''}; the second official run must show the same (E1–E8)`,
  )
  const TRACKING = `${a98Branch}...origin/${a98Branch}`
  const trackingNow = git('status -sb').split(/\r?\n/)[0]
  const dirtyNow = git('status --porcelain').split(/\r?\n/).filter(Boolean)
  check(
    'T127',
    'Clean worktree and remote SHA parity',
    atThisHead && trackingNow === `## ${TRACKING}` && dirtyAtStart.length === 0 && dirtyNow.length === 0 && git('rev-parse origin/main') === originMain,
    `${trackingNow}; HEAD ${headNow.slice(0, 12)} ${atThisHead ? '=' : '≠'} origin/${a98Branch} from start to end; the worktree was clean at the start and is clean now (${dirtyNow.length} path(s)); origin/main unchanged`,
  )
  // The nested evidence: every original FAIL line of every level, verbatim, read from the raw log each parent ran and
  // judged, with its level, rule and re-proof; and every pg client warning in the nested logs, verbatim, with the suite in
  // whose output it appears (change 2.2, safeguard 2).
  const nestedEvidence = nested.entries
  const uncategorized = nestedEvidence.filter((e) => e.rule === null)
  const unproved = nestedEvidence.filter((e) => e.rule !== null && !prover.proved(e))
  const nestedTexts: { name: string; text: string }[] = [
    { name: a97Log, text: a97Chain.output },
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
  const evidenceLog = `a98-nested-evidence-${runId}.log`
  const proofKinds = [...new Set(nestedEvidence.flatMap((e) => e.rule?.proofs ?? []))].sort()
  const evidenceText = [
    `A9.8 — nested regression evidence, run ${runId} at HEAD ${headNow}`,
    'Every original FAIL line of every nested level, verbatim, with the written rule of its own suite and check (category BRANCH | HEAD | SCOPE | AGGREGATE, and the cause it names) and whether that cause was re-proved on this branch.',
    'A cut line (its parent kept 300 characters) is proved through the same check of the same suite printed in full in another chain.',
    '',
    '== raw logs, each found through the digest its parent printed',
    `A9.7 ${a97Log} (this suite's own capture)`,
    ...nested.logs.map((l) => `${l.outer} ${l.name || '(not named by its parent)'} ${l.sha256 || '-'} ${l.verified ? 'digest verified' : 'NOT VERIFIED'}`),
    `${nested.compared} nested lines printed by the parents each begin a line of the child's log; disagreeing: ${nested.disagreeing.length}${nested.disagreeing.length ? ` (${nested.disagreeing.slice(0, 5).join(' | ')})` : ''}`,
    '',
    '== what each proof re-proves on this branch',
    ...proofKinds.map((kind) => `${kind}: ${PROOF_TEXT[kind as keyof typeof PROOF_TEXT]}`),
    '',
    '== branch facts',
    ...Object.entries(nestedFacts.checks).map(([name, ok]) => `${name}: ${ok}`),
    `tables outside main's migrations: ${nestedFacts.offMainTables.join(', ') || 'none'}; changed paths: ${nestedFacts.changedPaths.length}; outside the A9.8 allowlist: ${nestedFacts.outOfScope.length}`,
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
  for (const id of a97Failing) if (RULES['A9.7']?.[id]) state.notApplicable += 1
  const categoryCounts = (['BRANCH', 'HEAD', 'SCOPE', 'AGGREGATE'] as const).map((c) => `${nestedEvidence.filter((e) => e.rule?.category === c).length} ${c}`).join(', ')
  const levels = new Set(nestedEvidence.map((e) => e.full[e.full.length - 1]))
  const registerLog = `a98-evidence-register-${runId}.log`
  const verdictRecord = state.printed.filter((line) => /^\[A9\.8\] T\d{3} /.test(line)).map((line) => `${line.match(/T\d{3}/)?.[0]} ${/ \.{3,} PASS/.test(line) ? 'PASS' : 'FAIL'}`)
  const verdictSha = sha256Of(Buffer.from(verdictRecord.join('\n'), 'utf8'))
  const ownLogs = [a97Log, evidenceLog, warningLog, lintLog, buildLog]
  const sources = [
    ...ownLogs.map((name) => ({ name, by: 'A9.8', expected: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' })),
    ...[...a97Digests.entries()].map(([name, sha]) => ({ name, by: 'A9.7', expected: sha })),
  ]
  const evidenceSources = sources.map((s) => ({ ...s, actual: existsSync(s.name) ? sha256Of(readFileSync(s.name)) : 'MISSING' }))
  const registerText = [
    `A9.8 — evidence source register, run ${runId} at HEAD ${headNow} (branch ${a98Branch}, tree ${treeOf(headNow)})`,
    `contract ${RECON_CONTRACT}; register ${REGISTER_DOC} SHA-256 ${sha256Of(Buffer.from(registerAtHead, 'utf8'))}`,
    `verdicts T001–T${String(verdictRecord.length).padStart(3, '0')}: ${verdictRecord.filter((v) => v.endsWith('PASS')).length} PASS, ${verdictRecord.filter((v) => v.endsWith('FAIL')).length} FAIL; SHA-256 ${verdictSha}`,
    `server log ${serverLogPath ?? 'NOT FOUND'}; ${ciRun}`,
    ...evidenceSources.map((s) => `${s.name}\tproduced by ${s.by}\tSHA-256 ${s.actual}${s.actual === s.expected ? '' : ` (expected ${s.expected})`}`),
    '',
  ].join('\n')
  writeFileSync(registerLog, registerText)
  const ownDigests = [...ownLogs, registerLog].map((name) => ({ name, sha: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' }))
  check(
    'T128',
    'SHA-256 manifest verifies every evidence log',
    ownDigests.every((d) => d.sha !== 'MISSING') && sha256Of(Buffer.from(a97Chain.output)) === ownDigests[0].sha && sha256Of(Buffer.from(evidenceText)) === ownDigests[1].sha && sha256Of(Buffer.from(registerText)) === ownDigests[ownDigests.length - 1].sha &&
      evidenceSources.every((s) => s.actual === s.expected && s.actual !== 'MISSING') && a97Digests.size >= 3 && evidenceSources.every((s) => registerText.includes(s.name)),
    `${ownDigests.map((d) => `backend/${d.name} ${d.sha}`).join('; ')}; each re-read from disk equals what this run wrote; all ${evidenceSources.length - ownLogs.length} logs A9.7 named with a digest are kept and match it; backend/${registerLog} lists all ${evidenceSources.length} sources`,
  )
  const recordComplete = same(verdictRecord.map((v) => v.slice(0, 4)), expectedIds(127)) && registerText.includes(verdictSha) && registerText.includes(headNow)
  check(
    'T129',
    'E1–E8 record; every nested mismatch justified',
    state.failed === 0 && recordComplete && atThisHead && a97Ran && nested.complete && a97Top.length === a97Failing.length && uncategorized.length === 0 && unproved.length === 0 && nestedEvidence.every((e) => evidenceText.includes(`[${e.rule?.category}] ${e.line}`)) &&
      unattributed.length === 0 && nestedWarnings.every((w) => evidenceText.includes(w.text)) && answered().every((v) => v.retryAuthorized === false && v.externalOutcome === NOT_ESTABLISHED),
    uncategorized.length > 0
      ? `not a documented branch-only item of its level: ${uncategorized.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
      : unproved.length > 0
        ? `cause not re-proved on this branch: ${unproved.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
        : unattributed.length > 0
          ? `pg client warnings in the nested logs with no originating suite: ${unattributed.map((w) => `${w.name}:${w.line}`).join(', ').slice(0, 300)}`
          : `all ${nestedEvidence.length} original nested FAIL lines of ${levels.size} levels (A9.7 ${a97Top.length}; ${nestedEvidence.filter((e) => e.cut).length} cut by their parent) are kept verbatim in backend/${evidenceLog}, each a written rule of its own suite and check (${categoryCounts}) whose cause is re-proved on this branch; ${nestedWarnings.length} inherited pg client warning(s) are kept with their originating suite (${[...new Set(nestedWarnings.map((w) => w.origin))].join(', ') || 'none'}); this run's comparable record (HEAD, tree, contract, verdicts T001–T127, SHA-256 ${verdictSha.slice(0, 12)}…) is in backend/${registerLog} for the CI compare job, which requires 0 divergent verdicts`,
  )
  const merged = gitOk(`merge-base --is-ancestor ${headNow} origin/main`)
  const branchMerges = gitArgs(['rev-list', '--merges', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)
  // T130: the pull request itself is proved, never assumed. GitHub's REST API must list exactly one open, non-draft,
  // unmerged PR from this branch into main of this repository whose head is this run's exact pushed HEAD, and
  // refs/pull/<n>/head on origin must agree. With no open PR the check FAILs as PENDING (a pre-PR execution claims no
  // PR); an unreadable API FAILs as NOT VERIFIED. This lookup is the harness's only non-loopback connection and is made
  // after T088 has judged this process's connections.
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
    const query = `state=open&head=${encodeURIComponent(`${PR_REPO.split('/')[0]}:${a98Branch}`)}&per_page=100`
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
        pull.head.ref === a98Branch && pull.head.repo?.full_name === PR_REPO ? '' : `head branch ${pull.head.repo?.full_name ?? '?'}:${pull.head.ref}`,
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
        ? `PR submission PENDING: GitHub lists no open pull request from ${a98Branch}; this is a pre-PR execution and claims no PR`
        : openPulls.length > 1
          ? `more than one open pull request from ${a98Branch}: ${openPulls.map((p) => `#${p.number}`).join(', ')}`
          : pullMismatches.length > 0
            ? `open PR #${pull?.number} does not match: ${pullMismatches.join('; ')}`
            : `open PR #${pull?.number} (not draft, unmerged) from ${a98Branch} into main of ${PR_REPO}; its head ${headNow.slice(0, 12)} is this run's exact pushed HEAD, per the API and refs/pull/${pull?.number}/head`
  check(
    'T130',
    'Real open PR at this HEAD; no self-merge',
    pullVerified && branchMerges.length === 0 && !merged && dirtyNow.length === 0 && registerFlat.includes('**R-A95-1 and A10-RISK-01 stay OPEN. Self-merge is prohibited.**'),
    `${pullStatus} (API read ${tokenUsed ? "with the CI job's read-only token" : 'anonymously'}); tree ${treeOf(headNow).slice(0, 12)}; this branch holds no merge commit and HEAD is not yet on main (${merged ? 'MERGED' : 'unmerged'}): it is never merged by its author; the register keeps R-A95-1 and A10-RISK-01 OPEN; formal owner acceptance is separate from this output`,
  )

  say(`\n[${TAG}] run ${runId} — HEAD ${git('rev-parse HEAD')}`)
  if (state.failures.length > 0) {
    say(`[${TAG}] ${state.failures.length} FAILED:`)
    for (const failure of state.failures) say(`          ${failure}`)
  }
  if (state.notApplicable > 0) say(`[${TAG}] ${state.notApplicable} nested item(s) reported N/A with an explicit reason (never a substantive check)`)
  say(`[${TAG}] automated summary: ${state.passed}/${state.passed + state.failed} PASS`)
  say(state.failed === 0 && state.passed === 130 ? `[${TAG}] A9.8 ENGINEERING ACCEPTANCE COMPLETE (engineering only; a reconciliation case is never a payer outcome, a payment or a permission to send again)` : `[${TAG}] A9.8 FINAL FAIL`)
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
  .finally(() => Promise.all([prisma.$disconnect(), disconnectInboundWriter(), disconnectReconciliationWriter()]))
