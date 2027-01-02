import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DriverAdapterError } from '@prisma/driver-adapter-utils'
import { Client } from 'pg'
import { prisma } from '../../shared/database/prisma.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { auth } from '../../shared/auth/auth.ts'
import { formatDateOnly } from '../../shared/rules/date-only.ts'
import { withReadSnapshot } from '../../shared/database/read-snapshot.ts'
import { setConcurrencyProbe } from '../../shared/testing/concurrency-probe.ts'
import { callApi, extractCookieHeader } from '../a1-foundation/integration.http.ts'
import { recordAuditEvent } from '../../modules/audit/audit.service.ts'
import { recordValidationRunInTransaction } from '../../modules/validation-run/validation-run.recorder.ts'
import { WORK_CODE_OF_ACTION } from '../../modules/exception-remediation-work/exception-remediation-work.types.ts'
import { getCurrentLifecycle } from '../../modules/claim-lifecycle/claim-lifecycle.service.ts'
import { getCorrectionChain } from '../../modules/claim-correction/claim-correction.service.ts'
import { selectRouteCandidateOf } from '../../modules/claims-exchange-route/route.service.ts'
import { planExchangeIntentOf } from '../../modules/exchange-intent/exchange-intent.service.ts'
import { prepareDubaiMappingOf } from '../../modules/dubai-claim-mapping/map.service.ts'
import { externalRegistrySize } from '../../modules/dubai-claim-mapping/map.schema.ts'
import { getOutboxIntentOf, recordOutboxEventDetail, registerOutboxIntentDetail } from '../../modules/claims-exchange-outbox/outbox.service.ts'
import { disconnectOutboxWriter, outboxWriter } from '../../modules/claims-exchange-outbox/outbox.repository.ts'
import { evaluateInvocationOf, getTransportAttemptOf, invokeSyntheticAttemptDetail, prepareSyntheticAttemptDetail } from '../../modules/claims-exchange-transport/transport.service.ts'
import { disconnectTransportWriter, insertTransportEvent, lockForWrite as lockForTransport, transportWriter } from '../../modules/claims-exchange-transport/transport.repository.ts'
import { TRANSPORT_CONTRACT, syntheticFixtureIds } from '../../modules/claims-exchange-transport/transport.types.ts'
import { ingestSyntheticInboundFixture, listInboundSignalsForAttemptOf } from '../../modules/claims-exchange-inbound/inbound.service.ts'
import { disconnectInboundWriter, inboundWriter } from '../../modules/claims-exchange-inbound/inbound.repository.ts'
import { FIXTURE_SOURCE_ID as INBOUND_SOURCE_ID, envelopeFromTemplate } from '../../modules/claims-exchange-inbound/inbound.fixture.ts'
import type { FixtureIngress, IngestScope } from '../../modules/claims-exchange-inbound/inbound.types.ts'
import { evaluateOpeningOf, getReconciliationCaseOf, openReconciliationCase, recordReconciliationEvent } from '../../modules/claims-exchange-reconciliation/reconciliation.service.ts'
import { disconnectReconciliationWriter, reconciliationWriter } from '../../modules/claims-exchange-reconciliation/reconciliation.repository.ts'
import { assembleCheckpoint, boundSignalsOf, readEveryPage, scopeOfAttempt, snapshotSha256, type EvidencePageSource } from '../../modules/claims-exchange-reconciliation/reconciliation.snapshot.ts'
import { PINNED_MANIFEST_SHA256 as REMIT_MANIFEST_IN_CODE, fixtureRegistry } from '../../modules/claims-exchange-remittance/remittance.fixture.ts'
import { readFrozenIdentity } from '../../modules/claims-exchange-remittance/remittance.owner-readers.ts'
import { parseFixture } from '../../modules/claims-exchange-remittance/remittance.parser.ts'
import { getExceptionIntakesOf } from '../../modules/exception-intake/exception-intake.service.ts'
import { getRevenueSourceEvidenceOf } from '../../modules/revenue-evidence/revenue-evidence.service.ts'
import { disconnectRemittanceWriter, findEnvelopeById, remittanceWriter } from '../../modules/claims-exchange-remittance/remittance.repository.ts'
import { getRemittanceEvidence, listRemittanceEvidence, stageSyntheticRemittance } from '../../modules/claims-exchange-remittance/remittance.service.ts'
import {
  RunAborted,
  TAG,
  childEnv,
  clearConcurrencyProbes,
  committedBlob,
  committedCode,
  committedFiles,
  committedProductionCodeOf,
  importsOf,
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
} from './a910-support.ts'
import { PROOF_TEXT, RULES, branchFactsOf, createProver, levelKey, nestedEntriesOf, type NestedEntry } from './a910-nested.ts'

// A9.10 — exchange integration acceptance and phase closure (A9-PHASE-CLOSURE-1): T001–T130 over the accepted owners
// A9.1–A9.9, as the build package and the Contract Decision Record read them.
//
// This suite owns nothing. It adds no table, route, permission, journal action or product code, and it writes no business
// row itself: every facility, configuration, Claim, freeze, release, correction, intent, attempt, case and remittance
// record is created by its owner, through the owner's route or its service call; every A9.7 envelope through A9.7's
// trusted internal staging call, which is its only entrance (there is no ingest route). Expected results are fixed values
// written here: no reducer, policy or eligibility rule of an owner is repeated.
//
// One committed owner row has no route: A9.6 defines ABANDON_BEFORE_START but exposes no operation for it. As in the
// accepted A9.9 suite it is appended through A9.6's own repository, on A9.6's own writer login, under every A9.6 guard and
// with its journal entry (T064).
//
// Faults are placed only at the owners' existing test points. Damaged owner states and direct SQL live only inside a
// transaction that is ALWAYS rolled back, or on a scratch database this suite creates and removes. The database container
// is stopped and started once (T098, T099). Nothing here connects to, or sends anything to, an external system; the one
// non-loopback call of the run is GitHub's API, for T129.
//
// This is engineering acceptance of a synthetic chain. It establishes no external receipt, adjudication, payment or
// production authority.

const { state, say, check, section, progress } = createReporter()
// Set once the scratch database of T009 exists; it runs again when the process ends, so that nothing is left behind.
let removeScratch: () => Promise<unknown> = async () => undefined

const PHASE_CONTRACT = 'A9-PHASE-CLOSURE-1'
const runId = `A910-${Date.now()}`
const runToken = runId.toLowerCase().replace(/[^a-z0-9]/g, '')
const baseUrl = process.env.A1_IT_BASE_URL as string
const adminEmail = process.env.A1_IT_ADMIN_EMAIL as string
const adminPassword = process.env.A1_IT_ADMIN_PASSWORD as string
const org = process.env.A1_IT_ORGANIZATION_ID as string
const otherOrg = process.env.A1_IT_OTHER_ORGANIZATION_ID as string
const dbContainer = process.env.A3_IT_DB_CONTAINER ?? 'sbn-billing-db-1'
const a910Branch = 'feature/a9-10-exchange-acceptance'
const MISSING = '11111111-1111-4111-8111-111111111111'
const NOT_COMMITTED = 'A910_ROLLED_BACK'
const LOST = 'Connection terminated unexpectedly'
const SERIALIZATION = 'could not serialize access due to read/write dependencies among transactions'
const DEADLOCK = 'deadlock detected'

const MODULES = 'backend/src/modules'
const HARNESS_DIR = 'backend/src/integration/a9-phase-closure'
const REGISTER_DOC = 'docs/A9_Phase_Closure.md'
const SCRIPT = 'test:a9:phase-closure'
const SCRIPT_COMMAND = 'node --env-file=.env src/integration/a9-phase-closure/a9-phase-closure.integration.ts'
const A99_SCRIPT = 'test:a9:remittance-evidence'
const PR_SUITE = 'tools/regression/pr-suite.txt'
// The whole branch: the six files of the Decision Record, section 1.
const ALLOWLIST = [`${HARNESS_DIR}/a9-phase-closure.integration.ts`, `${HARNESS_DIR}/a910-support.ts`, `${HARNESS_DIR}/a910-nested.ts`, REGISTER_DOC, 'backend/package.json', PR_SUITE]

// The accepted owners. `merge` is the accepted merge on main and `tree` the git tree of the module directory at that merge.
// For A9.9 it is the merge of PR #127, which the FINAL ENGINEERING PASS names.
type Owner = { tag: string; branch: string; merge: string; dir: string; tree: string; types: string; contracts: string[]; register: string; migration: string | null }
const OWNERS: Owner[] = [
  { tag: 'A9.1', branch: 'feature/a9-1-integration-profile-governance', merge: '5cd1bc2cd046dcec8123dae037e8a0f977acf3c0', dir: `${MODULES}/claims-exchange-profile`, tree: '41ea1d2cfa2f', types: 'claims-exchange-profile.types.ts', contracts: ['A9-PROFILE-1'], register: 'docs/A9_Integration_Profile_Governance.md', migration: '20261205090000_a9_1_claims_exchange_profile' },
  { tag: 'A9.2', branch: 'feature/a9-2-route-selection', merge: '6445566ad0872136c79340af5584d662541da41f', dir: `${MODULES}/claims-exchange-route`, tree: 'be37d05c4d2e', types: 'route.types.ts', contracts: ['A9-ROUTE-SELECT-1', 'A9-ADAPTER-INTERFACE-1'], register: 'docs/A9_Route_Selection_Contract.md', migration: null },
  { tag: 'A9.3', branch: 'feature/a9-3-exchange-intent', merge: '17146fd1890bfba20b0d893b68ea7df4276f6937', dir: `${MODULES}/exchange-intent`, tree: 'ba44efcd4db5', types: 'exchange-intent.types.ts', contracts: ['A9-EXCHANGE-INTENT-1'], register: 'docs/A9_Exchange_Intent_Contract.md', migration: null },
  { tag: 'A9.4', branch: 'feature/a9-4-dubai-claim-mapping', merge: '762683a3b487dcc5a8ce978aaec54e7f4dba6779', dir: `${MODULES}/dubai-claim-mapping`, tree: '33d6c534d8f5', types: 'map.types.ts', contracts: ['A9-DUBAI-MAP-1'], register: 'docs/A9_Dubai_Claim_Mapping_Contract.md', migration: null },
  { tag: 'A9.5', branch: 'feature/a9-5-outbox-intent', merge: 'aa8aed866305643ec454a5b161cdaf07673b794b', dir: `${MODULES}/claims-exchange-outbox`, tree: 'ff3a0cc432a5', types: 'outbox.types.ts', contracts: ['A9-OUTBOX-INTENT-1'], register: 'docs/A9_Outbox_and_Dispatch_Governance.md', migration: '20261213090000_a9_5_claims_exchange_outbox' },
  { tag: 'A9.6', branch: 'feature/a9-6-transport-attempt', merge: '6d26b8bd85b5f08e8924f84989e882b6924ee66e', dir: `${MODULES}/claims-exchange-transport`, tree: '7c15b56f5cce', types: 'transport.types.ts', contracts: ['A9-TRANSPORT-ATTEMPT-1'], register: 'docs/A9_Transport_Attempt_Contract.md', migration: '20261215090000_a9_6_claims_exchange_transport' },
  { tag: 'A9.7', branch: 'feature/a9-7-inbound-evidence', merge: 'f957c24c77560992e682f1b53209a4cf94b2c2bb', dir: `${MODULES}/claims-exchange-inbound`, tree: 'a9cd16e2c010', types: 'inbound.types.ts', contracts: ['A9-INBOUND-EVIDENCE-1'], register: 'docs/A9_Inbound_Evidence_Contract.md', migration: '20261218090000_a9_7_claims_exchange_inbound' },
  { tag: 'A9.8', branch: 'feature/a9-8-exchange-reconciliation', merge: '25db79dfc6ba4d92aaefafdc753bcb6cf6f0f55a', dir: `${MODULES}/claims-exchange-reconciliation`, tree: '64dff687f5ed', types: 'reconciliation.types.ts', contracts: ['A9-RECONCILIATION-1'], register: 'docs/A9_Reconciliation_Contract.md', migration: '20261222090000_a9_8_claims_exchange_reconciliation' },
  { tag: 'A9.9', branch: 'feature/a9-9-remittance-evidence', merge: '8517774b8803c8ede35e7f5e338021d703d4518a', dir: `${MODULES}/claims-exchange-remittance`, tree: 'acf66757a7b1', types: 'remittance.types.ts', contracts: ['A9-REMIT-EVIDENCE-1', 'A9-REMIT-HANDOFF-1'], register: 'docs/A9_Remittance_Evidence_Handoff_Contract.md', migration: '20261224090000_a9_9_claims_exchange_remittance' },
]
const ownerOf = (tag: string) => OWNERS.find((o) => o.tag === tag) as Owner
const A99 = ownerOf('A9.9')
const A810_MERGE = '1991bc49eb5578cbf4b46a6707287906f6fb91b4'
const A710_MERGE = '0a74f479d455c3ff9353753ed8b7c4f7bf2ffb26'
const A6_OWNER_DIRS = ['claim-submission', 'claim-evidence', 'claim-payload', 'claim-lifecycle', 'claim-correction'].map((d) => `${MODULES}/${d}`)
const A7_OWNER_DIRS = ['revenue-evidence', 'evidence-classification', 'evidence-gate', 'evidence-case', 'case-prerequisite', 'closure-basis-trace', 'revenue-timeline', 'revenue-delta', 'revenue-continuity'].map((d) => `${MODULES}/${d}`)
const A8_OWNER_DIRS = ['intake', 'triage', 'investigation', 'resolution', 'remediation', 'remediation-work', 'escalation', 'closure'].map((d) => `${MODULES}/exception-${d}`)

const PROFILES = 'claims_exchange_profile_versions'
const PEVENTS = 'claims_exchange_profile_events'
const INTENTS = 'claims_exchange_outbox_intents'
const OEVENTS = 'claims_exchange_outbox_events'
const ATTEMPTS = 'claims_exchange_transport_attempts'
const TEVENTS = 'claims_exchange_transport_events'
const INBOUND = 'claims_exchange_inbound_envelopes'
const NORMS = 'claims_exchange_inbound_normalizations'
const CASES = 'claims_exchange_reconciliation_cases'
const CEVENTS = 'claims_exchange_reconciliation_events'
const ENVS = 'claims_exchange_remittance_envelopes'
const INTERPS = 'claims_exchange_remittance_interpretations'
// The five writers of the phase, each with its two tables: the parent row and the row that must be committed with it.
type Writer = { tag: string; role: string; parent: string; child: string; link: string; childEntity: boolean; script: string; env: string; client: () => typeof prisma }
const WRITERS: Writer[] = [
  { tag: 'A9.5', role: 'sbn_claims_outbox_writer', parent: INTENTS, child: OEVENTS, link: 'intent_id', childEntity: true, script: 'src/scripts/provision-claims-outbox-writer.ts', env: 'CLAIMS_OUTBOX_DATABASE_URL', client: () => outboxWriter() as typeof prisma },
  { tag: 'A9.6', role: 'sbn_claims_transport_writer', parent: ATTEMPTS, child: TEVENTS, link: 'attempt_id', childEntity: true, script: 'src/scripts/provision-claims-transport-writer.ts', env: 'CLAIMS_TRANSPORT_DATABASE_URL', client: () => transportWriter() as typeof prisma },
  { tag: 'A9.7', role: 'sbn_claims_inbound_writer', parent: INBOUND, child: NORMS, link: 'envelope_id', childEntity: false, script: 'src/scripts/provision-claims-inbound-writer.ts', env: 'CLAIMS_INBOUND_DATABASE_URL', client: () => inboundWriter() as typeof prisma },
  { tag: 'A9.8', role: 'sbn_claims_reconciliation_writer', parent: CASES, child: CEVENTS, link: 'case_id', childEntity: true, script: 'src/scripts/provision-claims-reconciliation-writer.ts', env: 'CLAIMS_RECONCILIATION_DATABASE_URL', client: () => reconciliationWriter() as typeof prisma },
  { tag: 'A9.9', role: 'sbn_claims_remittance_writer', parent: ENVS, child: INTERPS, link: 'envelope_id', childEntity: false, script: 'src/scripts/provision-claims-remittance-writer.ts', env: 'CLAIMS_REMITTANCE_DATABASE_URL', client: () => remittanceWriter() as typeof prisma },
]
const WRITER_TABLES = WRITERS.flatMap((w) => [w.parent, w.child])
const A9_TABLES = [PROFILES, PEVENTS, ...WRITER_TABLES]
const A7_TABLES = ['revenue_source_evidence', 'source_evidence_classifications', 'evidence_gate_results', 'evidence_case_snapshots', 'evidence_case_entries', 'evidence_prereq_results']
const A9_PERMISSIONS = [
  'integrationProfile.register', 'integrationProfile.review', 'integrationProfile.suspend', 'integrationProfile.read', 'claimsOutbox.register', 'claimsOutbox.govern', 'claimsOutbox.read', 'claimsTransport.prepare', 'claimsTransport.simulate',
  'claimsTransport.read', 'claimsInbound.read', 'claimsReconciliation.open', 'claimsReconciliation.record', 'claimsReconciliation.read', 'remittanceEvidence.stage', 'remittanceEvidence.read',
]

const SYNTHETIC_ROUTE = 'CONTROLLED_SYNTHETIC'
const DUBAI_ROUTE = 'DUBAI_DHPO_ECLAIMLINK'
const SYN_KEY = { routeType: SYNTHETIC_ROUTE, environment: 'SYNTHETIC' }
const SANDBOX_KEY = { routeType: DUBAI_ROUTE, environment: 'SANDBOX' }
const PRODUCTION_KEY = { routeType: DUBAI_ROUTE, environment: 'PRODUCTION' }
const SERVICE_DATE = '2026-06-15'
const [OBSERVED, TIMEOUT, WRONG_CORRELATION, ABORT_AFTER_BEGIN] = syntheticFixtureIds
// The two pinned fixture manifests, fixed here so that a changed registry is a failure and not a new expectation.
const INBOUND_MANIFEST = 'd342871969cebdc17f0460eb9ccd2eecb4a8d12c6a835c6cacca678aeaa9038f'
const REMIT_MANIFEST = '117ac563e0ad3ea3c8e628799ae8f57aa963ee23bbffbfaa9266f43db86f2352'
const S01_LINKED_SHA = '4bce3fcf4cf35606069b94248d432218a50af1434b6eef8b1646c56dc7e19aae'
// The statements the closure register must hold, word for word (T100, T130).
// The journal entity each A7 and A8 owner records for a row of its table.
const HISTORY_ENTITY: Record<string, string> = {
  revenue_source_evidence: 'REVENUE_SOURCE_EVIDENCE',
  source_evidence_classifications: 'EVIDENCE_CLASSIFICATION',
  evidence_gate_results: 'ADJUDICATION_READINESS',
  evidence_case_snapshots: 'REVENUE_EVIDENCE_CASE',
  evidence_prereq_results: 'EVIDENCE_CASE_PREREQUISITE',
  exception_intake_records: 'EXCEPTION_INTAKE',
  exception_triage_events: 'EXCEPTION_TRIAGE_EVENT',
  exception_investigation_events: 'EXCEPTION_INVESTIGATION_EVENT',
  exception_remediation_events: 'EXCEPTION_REMEDIATION_EVENT',
  exception_remediation_work_events: 'EXCEPTION_REMEDIATION_WORK_EVENT',
  exception_escalation_events: 'EXCEPTION_ESCALATION_EVENT',
  exception_resolution_events: 'EXCEPTION_RESOLUTION_EVENT',
  exception_closure_events: 'EXCEPTION_CLOSURE_EVENT',
}
// S14: the whole answer of the two accepted owner readers, field by field. They refer to a source and to an exception; none
// of these fields is an amount, a payment, a payer decision or an instruction.
const REVENUE_FIELDS = ['revenueSourceEvidenceId', 'claimSubmissionId', 'sourceKind', 'sourceReference', 'sourceVersion', 'sourceDigestSha256', 'receivedAt', 'recordedByUserId']
const INTAKE_FIELDS = [
  'exceptionIntakeId', 'contractVersion', 'organizationId', 'claimId', 'sourceKind', 'sourceRecordId', 'sourceContractVersion', 'sourceFingerprintSha256', 'exceptionReasonCode', 'basisCode', 'basisRecordId', 'identityKey', 'recordedByUserId', 'recordedAt',
]
// Every row of `before` that is no longer there under its identity with the same fingerprint. A new row is not a change.
const lostRows = (before: Record<string, Map<string, string>>, after: Record<string, Map<string, string>>) =>
  Object.entries(before).flatMap(([table, rows]) => {
    const lost = [...rows].filter(([id, sha]) => after[table]?.get(id) !== sha).length
    return lost > 0 ? [`${table} ${lost}`] : []
  })
const RISK_LINE = '**R-A95-1 and A10-RISK-01 stay OPEN. Self-merge is prohibited.**'
const CLOSURE_LINES = [
  'The phase closure is engineering acceptance of a synthetic exchange chain only.',
  'A10, A11, payer onboarding, any external schema or source right, and any live exchange stay separate and are not approved here.',
  'No payer connection, transmission, automatic retry, posting or adjudication exists in A9.1 to A9.10.',
]

async function main() {
  for (const [key, value] of Object.entries({ baseUrl, adminEmail, adminPassword, org, otherOrg })) if (!value) throw new Error(`missing integration env for ${key}`)
  // Every pg client warning this process sees is kept with the phase that produced it (T121).
  const driverWarnings: { phase: string; message: string }[] = []
  let warningPhase = 'setup'
  process.on('warning', (warning) => {
    if (/Calling client\.query\(\) when the client is already executing a query/.test(warning.message)) driverWarnings.push({ phase: warningPhase, message: warning.message })
  })

  const headAtStart = git('rev-parse HEAD')
  // T120: the nested memo folder the CI workflow gives this run (SBN_MEMO_DIR), as it stands before any nested call: only
  // the workflow's head.txt and, at most, the manifest row of this top-level call itself. A local run has no memo folder.
  const memoDir = process.env.SBN_MEMO_DIR ?? ''
  const memoAtStart = memoDir !== '' && existsSync(memoDir) ? readdirSync(memoDir) : []
  const memoManifestAtStart = memoDir !== '' && existsSync(resolve(memoDir, 'manifest.tsv')) ? readFileSync(resolve(memoDir, 'manifest.tsv'), 'utf8').split(/\r?\n/).filter(Boolean) : []
  const memoStartOk =
    memoDir === '' ||
    (memoAtStart.every((name) => name === 'head.txt' || name === 'manifest.tsv') && memoManifestAtStart.every((line) => line.includes(SCRIPT)) && readFileSync(resolve(memoDir, 'head.txt'), 'utf8').trim() === headAtStart)
  say(`[${TAG}] A9.10 exchange integration acceptance and phase closure (${PHASE_CONTRACT}) — run ${runId}`)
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
    for (const role of await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_A910_' } }, select: { id: true } })) {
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

  // Preservation (T077, T078, T090): every table but the auth runtime's own, digested before this suite writes
  // anything. At the end, the rows older than this cutoff (by the table's creation or recording timestamp) must hash
  // exactly as they did: rows this run adds through the owner routes are new rows, never changes. A table without such a
  // timestamp keeps every starting row hash.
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
  const preservedTables = (await allTables()).filter((t) => !PRESERVE_EXCLUDED.has(t))
  const cutoff = (await prisma.$queryRaw<{ at: Date }[]>`SELECT clock_timestamp() AS at`)[0].at
  const startDigest = await tableDigest(preservedTables)
  const startRowHashes: Record<string, string[]> = {}
  for (const t of preservedTables.filter((name) => !tsColumns.has(name)))
    startRowHashes[t] = (await prisma.$queryRawUnsafe<{ h: string }[]>(`SELECT hashtextextended(t::text, 0)::text AS h FROM "${t}" t`)).map((r) => r.h)
  const groupOf = (t: string) => {
    if (/^claims_exchange_remittance_/.test(t)) return 'A99'
    if (/^claims_exchange_reconciliation_/.test(t)) return 'A98'
    if (/^claims_exchange_inbound_/.test(t)) return 'A97'
    if (/^claims_exchange_transport_/.test(t)) return 'A96'
    if (/^claims_exchange_outbox_/.test(t)) return 'A95'
    if (/^claims_exchange_profile_/.test(t)) return 'A9'
    if (A7_TABLES.includes(t)) return 'A7'
    if (/^exception_/.test(t)) return 'A8'
    if (t === 'claim_freeze_lifecycle_events') return 'A68'
    if (t === 'claim_correction_links') return 'A69'
    if (/^claim_freeze/.test(t)) return 'A67'
    return 'EARLIER'
  }
  // The tables this suite's own fixtures, owner-route writes and evidence writes add rows to.
  const SUITE_WRITTEN = new Set([
    'user', 'account', 'session', 'verification', 'organization_memberships', 'membership_roles', 'roles', 'role_permissions', 'permissions', 'facilities', 'facility_regulatory_profiles', 'clinicians',
    'clinician_facility_assignments', 'payers', 'provider_contracts', 'contract_facilities', 'tariff_schedules', 'tariff_schedule_versions', 'tariff_rates', 'services', 'diagnosis_codes', 'procedure_codes',
    'patients', 'encounters', 'audit_events', 'claims', 'claims_exchange_profile_versions', 'claims_exchange_profile_events', INTENTS, OEVENTS, ATTEMPTS, TEVENTS, INBOUND, NORMS, CASES, CEVENTS, ENVS, INTERPS,
    '_prisma_migrations',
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
  const runStartedAt = new Date(Number(runId.slice(5)))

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
  // Every response of an A9 route is kept, so the privacy and authority checks can search all of them.
  const phaseBodies: { method: string; path: string; status: number; body: any }[] = []
  const api = async (method: string, path: string, body?: unknown, who: Who = asAdmin) => {
    const res = await httpCall(path, who(body === undefined ? { method } : { method, body: JSON.stringify(body) }))
    if (res.status >= 500) {
      if (outageWindow) explainedServerErrors += 1
      else serverErrors += 1
    }
    if (/claims-exchange|exchange-intents|dubai-claim-mappings|outbox-intents|claim-transport-attempts|reconciliation|remittance/.test(path)) phaseBodies.push({ method, path, status: res.status, body: res.body })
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
    return /\bat [\w.$<>]+ \(|\.ts:\d+:\d+|prisma|SELECT |INSERT |constraint|trigger|sqlstate|55P03|40001/i.test(text) || /claims_exchange_(remittance|reconciliation|inbound|transport|outbox)_|sbn_claims_(remittance|reconciliation|inbound|transport|outbox)_writer/.test(text)
  }

  // Synthetic users: Better Auth's own server-side user and credential creation, then a membership.
  const authContext = await auth.$context
  const roleId = async (code: string) => (await prisma.role.findUniqueOrThrow({ where: { code }, select: { id: true } })).id
  const adminRoleId = await roleId('ORG_ADMIN')
  const viewerRoleId = await roleId('ORG_VIEWER')
  type Member = { id: string; email: string; membershipId: string; who: Who; cookie: string }
  const provisionMember = async (label: string, organizationId = org, role: string | null = adminRoleId): Promise<Member> => {
    const email = `${runToken}-${label}@phase.sbn.test`
    const secretValue = randomBytes(24).toString('base64url')
    const user = await authContext.internalAdapter.createUser({ email, name: `Synthetic member ${label}`, emailVerified: false }, { method: 'email-password' })
    await authContext.internalAdapter.linkAccount({ userId: user.id, providerId: 'credential', issuer: 'local:credential', accountId: user.id, password: await authContext.password.hash(secretValue) })
    const membership = await prisma.organizationMembership.create({ data: { organizationId, userId: user.id } })
    if (role) await prisma.membershipRole.create({ data: { membershipId: membership.id, roleId: role } })
    const signed = await signIn(email, secretValue)
    if (signed.status !== 200) throw new Error(`fixture member ${label} could not sign in (${signed.status})`)
    return { id: user.id as string, email, membershipId: membership.id as string, who: as(signed.cookie), cookie: signed.cookie }
  }
  // REG registers A9.1 configurations and REV reviews them; B approves Claims (A6.5 requires a reviewer other than the
  // creator); OR and OG register and govern outbox intents; TA and TB prepare and invoke A9.6 attempts; IA is the synthetic
  // operator who stages A9.7 fixtures; RA and RB open and act on A9.8 cases; SA and SB stage remittance evidence; V is a
  // Viewer; NR has no role; PT holds a synthetic role this run narrows permission by permission; O and O2 are the other
  // tenant's Admins.
  const REG = await provisionMember('reg')
  const REV = await provisionMember('rev')
  const B = await provisionMember('b')
  const OR = await provisionMember('outbox-registrar')
  const OG = await provisionMember('outbox-governor')
  const TA = await provisionMember('transport-a')
  const TB = await provisionMember('transport-b')
  const IA = await provisionMember('inbound-operator')
  const RA = await provisionMember('reconciler-a')
  const RB = await provisionMember('reconciler-b')
  const SA = await provisionMember('stager-a')
  const SB = await provisionMember('stager-b')
  const V = await provisionMember('viewer', org, viewerRoleId)
  const NR = await provisionMember('norole', org, null)
  const PT = await provisionMember('partial', org, null)
  const O = await provisionMember('o', otherOrg)
  const O2 = await provisionMember('o2', otherOrg)
  const members = [REG, REV, B, OR, OG, TA, TB, IA, RA, RB, SA, SB, V, NR, PT, O, O2]
  const partialRole = await prisma.role.create({ data: { code: `SYNTHETIC_A910_${runToken.toUpperCase()}`, name: `Synthetic A9.10 partial role ${runId}` } })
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
  section('Fixtures through the A2, A9.1, A4, A5, A6, A9.5 and A9.6 owner routes: three DHA facilities of this organization and one of the other tenant with synthetic A9.1 configurations, released Claims, their STAGED_SYNTHETIC A9.5 intents and A9.6 attempts, prepared and begun')
  warningPhase = 'fixtures'
  // The people and masters one organization's fixtures are made with: the same builders serve both tenants, so the other
  // tenant's attempt has a complete, lawful owner history of its own (T047, T085).
  type Facility = { id: string; label: string }
  type Tenant = {
    label: string; organizationId: string; creator: Who; creatorId: string; approver: Who; registrar: Member; reviewer: Who; outbox: Who; transport: Who
    clinicianId: string; patientId: string; diagnosisId: string; procedureId: string; serviceId: string; payerId: string; contractId: string; scheduleId: string; versionId: string; facilities: Facility[]
  }
  let refCounter = 0
  const ref = (namespace: string, what: string) => `${namespace}synthetic.${runToken}.${what}-${(refCounter += 1)}`
  // Every reference value this run issues to A9.1: none may appear in any A9 answer or evidence file (T106).
  const issuedReferences: string[] = []
  const makeTenant = async (label: string, organizationId: string, people: Pick<Tenant, 'creator' | 'creatorId' | 'approver' | 'registrar' | 'reviewer' | 'outbox' | 'transport'>, facilityLabels: string[]): Promise<Tenant> => {
    const who = people.creator
    const base = `/api/organizations/${organizationId}`
    const token = `${label.toUpperCase()}${runId.slice(5)}`
    const facilities: Facility[] = []
    for (const name of facilityLabels) {
      const id = must(`facility ${name}`, await post(`${base}/facilities`, { name: `${runId} ${name}` }, who)).id as string
      const profile = must(`${name} regulatory profile`, await post(`/api/facilities/${id}/regulatory-profiles`, { jurisdictionCode: 'AE-DU', regulatoryAuthorityCode: 'DHA', effectiveFrom: '2025-01-01', effectiveTo: null }, who))
      must(`${name} profile activation`, await post(`/api/facility-regulatory-profiles/${profile.id}/activate`, {}, who), 200)
      const endpoint = ref('ENDPOINT:', 'endpoint')
      const evidenceRef = ref('EVIDENCE:', 'onboarding-letter')
      issuedReferences.push(endpoint, evidenceRef)
      const configs = `/api/facilities/${id}/claims-exchange-profiles`
      const registered = must(`${name} configuration`, await post(configs, {
        ...SYN_KEY, endpointProfileReference: endpoint, credentialOwnerMembershipId: people.registrar.membershipId, credentialSecretReference: null, certificateSecretReference: null,
        onboardingEvidence: { reference: evidenceRef, issuer: 'SBN Synthetic Onboarding Desk', retrievedOn: today, checksumSha256: sha256Of(Buffer.from(evidenceRef)), validUntil: null }, supersedesVersionId: null,
      }, people.registrar.who))
      must(`${name} configuration review`, await post(`${configs}/${registered.versionId}/reviews`, { priorEventId: registered.events[registered.events.length - 1].eventId, decisionCode: 'APPROVE_INTERNAL_CONFIGURATION', reasonCode: null }, people.reviewer))
      facilities.push({ id, label: name })
    }
    const clinicianId = must('clinician', await post(`${base}/clinicians`, { displayName: `${runId} clinician` }, who)).id as string
    for (const f of facilities) must(`assignment ${f.label}`, await post(`/api/clinicians/${clinicianId}/facility-assignments`, { facilityId: f.id, effectiveFrom: '2020-01-01', effectiveTo: null }, who))
    const patientId = must('patient', await post(`${base}/patients`, { givenName: 'Synthetic', familyName: `${runId}-${label}-P`, dateOfBirth: '1990-01-01' }, who)).id as string
    const diagnosisId = must('diagnosis', await post(`${base}/diagnosis-codes`, { code: `Q${token}.1`, displayName: `${runId} synthetic diagnosis` }, who)).id as string
    const procedureId = must('procedure', await post(`${base}/procedure-codes`, { internalCode: key(`${label}-pcpt`), displayName: `${runId} synthetic procedure`, codeSystem: 'CPT', externalCode: `P${token}` }, who)).id as string
    const serviceId = must('service', await post(`${base}/services`, { internalCode: key(`${label}-SB`), displayName: `${runId} service` }, who)).id as string
    const payerId = must('payer', await post(`${base}/payers`, { displayName: `${runId} payer` }, who)).id as string
    const contractId = must('contract', await post(`${base}/provider-contracts`, { contractKey: key(`${label}-C`), displayName: `${runId} contract`, payerId, effectiveFrom: '2020-01-01', effectiveTo: null }, who)).id as string
    for (const f of facilities) must('contract facility', await post(`/api/provider-contracts/${contractId}/contract-facilities`, { facilityId: f.id }, who))
    const scheduleId = must('schedule', await post(`/api/provider-contracts/${contractId}/tariff-schedules`, { tariffKey: key(`${label}-T`), displayName: `${runId} tariff` }, who)).id as string
    const versionId = must('tariff version', await post(`/api/tariff-schedules/${scheduleId}/versions`, { version: key(`${label}-V`), effectiveFrom: '2026-01-01', effectiveTo: null }, who)).id as string
    must('service rate', await post(`/api/tariff-schedule-versions/${versionId}/rates`, { modifierCodes: [], currencyCode: 'AED', selectorKind: 'SERVICE', serviceId, unitTariffAmount: '12.1250' }, who))
    must('procedure rate', await post(`/api/tariff-schedule-versions/${versionId}/rates`, { modifierCodes: [], currencyCode: 'AED', selectorKind: 'PROCEDURE_CODE', procedureCodeId: procedureId, unitTariffAmount: '125.2500' }, who))
    must('tariff verification', await post(`/api/tariff-schedule-versions/${versionId}/verification`, { verificationStatus: 'VERIFIED' }, who), 200)
    return { ...people, label, organizationId, clinicianId, patientId, diagnosisId, procedureId, serviceId, payerId, contractId, scheduleId, versionId, facilities }
  }
  const HOME = await makeTenant('H', org, { creator: asAdmin, creatorId, approver: B.who, registrar: REG, reviewer: REV.who, outbox: OR.who, transport: TA.who }, ['main', 'second', 'suspended later'])
  const AWAY = await makeTenant('W', otherOrg, { creator: O.who, creatorId: O.id, approver: O2.who, registrar: O, reviewer: O2.who, outbox: O.who, transport: O.who }, ['other tenant'])
  const [FS, F2, F3] = HOME.facilities
  const [FO] = AWAY.facilities
  // The main facility also holds one reviewed Dubai configuration for SANDBOX and one for PRODUCTION (S02).
  const configPath = (facilityId: string) => `/api/facilities/${facilityId}/claims-exchange-profiles`
  const dubaiBody = (environment: string, validUntil: string | null = null) => {
    const [endpoint, credential, evidenceRef] = [ref('ENDPOINT:', 'dubai-endpoint'), ref('VAULT_CREDENTIAL:', 'dubai-credential'), ref('EVIDENCE:', 'dubai-letter')]
    issuedReferences.push(endpoint, credential, evidenceRef)
    return {
      routeType: DUBAI_ROUTE, environment, endpointProfileReference: endpoint, credentialOwnerMembershipId: REG.membershipId, credentialSecretReference: credential, certificateSecretReference: null,
      onboardingEvidence: { reference: evidenceRef, issuer: 'SBN Synthetic Onboarding Desk', retrievedOn: today, checksumSha256: sha256Of(Buffer.from(evidenceRef)), validUntil }, supersedesVersionId: null,
    }
  }
  const lastEventOf = (view: any) => view?.events?.[view.events.length - 1]?.eventId as string
  const dubaiConfigs: Record<string, any> = {}
  for (const environment of ['SANDBOX', 'PRODUCTION']) {
    const registered = must(`Dubai ${environment} configuration`, await post(configPath(FS.id), dubaiBody(environment), REG.who))
    dubaiConfigs[environment] = must(`Dubai ${environment} review`, await post(`${configPath(FS.id)}/${registered.versionId}/reviews`, { priorEventId: lastEventOf(registered), decisionCode: 'APPROVE_INTERNAL_CONFIGURATION', reasonCode: null }, REV.who))
  }

  const synthetic = (layer: string, findingCode: string, extra: Record<string, unknown> = {}) => ({ layer, outcome: 'PASS', findingCode, message: 'Synthetic finding.', ...extra })
  type Assessed = { id: string; assemblyFingerprint: string }
  type Claimed = { label: string; tenant: Tenant; facility: Facility; claimId: string; submissionId: string; pricingId: string; draft: Assessed; approvalId: string }
  // A draft assessment, its approval by another person and one A6.7 freeze.
  const freezeOf = async (tenant: Tenant, claimId: string, pricingId: string) => {
    const drafted = await post(`/api/claims/${claimId}/draft-assessments`, { pricingRunId: pricingId }, tenant.creator)
    if (drafted.status !== 201 || drafted.body.outcome !== 'REVIEWABLE') throw new Error(`fixture draft ${drafted.status} ${drafted.body?.outcome}`)
    const draft: Assessed = drafted.body
    const approvalId = must('approval', await post(`/api/claims/${claimId}/review-decisions`, { draftAssessmentId: draft.id, assemblyFingerprint: draft.assemblyFingerprint, decisionCode: 'APPROVE' }, tenant.approver)).decision.id as string
    const submissionId = must('freeze', await post(`/api/claims/${claimId}/submissions`, { draftAssessmentId: draft.id, approvalDecisionId: approvalId }, tenant.creator)).submissionId as string
    return { draft, approvalId, submissionId }
  }
  const claimThrough = async (label: string, tenant: Tenant, facility: Facility): Promise<Claimed> => {
    const who = tenant.creator
    const e = must(`encounter ${facility.label}`, await post(`/api/patients/${tenant.patientId}/encounters`, { facilityId: facility.id, clinicianId: tenant.clinicianId, serviceDate: SERVICE_DATE, insuranceMembershipId: null }, who))
    const diagnosisId = must('encounter diagnosis', await post(`/api/encounters/${e.id}/diagnoses`, { diagnosisCodeId: tenant.diagnosisId }, who)).id as string
    const activities = [
      must('procedure activity', await post(`/api/encounters/${e.id}/activities`, { procedureCodeId: tenant.procedureId, quantity: '1' }, who)).id as string,
      must('service activity', await post(`/api/encounters/${e.id}/activities`, { serviceId: tenant.serviceId, quantity: '1' }, who)).id as string,
    ]
    const row = await prisma.encounter.findUniqueOrThrow({ where: { id: e.id }, select: { facilityId: true, facilityRegulatoryProfileId: true, serviceDate: true } })
    const contextSnapshot = {
      serviceDate: formatDateOnly(row.serviceDate) as string, facilityId: row.facilityId, facilityRegulatoryProfileId: row.facilityRegulatoryProfileId, insuranceMembershipId: null, payerId: tenant.payerId as string | null, tpaId: null,
      networkId: null, insuranceProductId: null, providerContractId: tenant.contractId as string | null, tariffScheduleId: tenant.scheduleId as string | null, tariffScheduleVersionId: tenant.versionId as string | null,
    }
    const findings = [
      synthetic('TECHNICAL', 'TECHNICAL_CONTEXT_VALID'),
      synthetic('CODING', 'SYNTHETIC_PASS', { encounterDiagnosisId: diagnosisId }),
      ...activities.map((encounterActivityId) => synthetic('CONTRACT', 'SYNTHETIC_PASS', { encounterActivityId })),
    ]
    // The A5.7 recorder runs on this process's own client: any pg client warning it raises is kept under its own phase,
    // with the module that raised it (T121).
    warningPhase = 'fixtures: A5.7 recorder'
    let runOf: string
    try {
      runOf = await prisma.$transaction(async (tx) => {
        const recorded = await recordValidationRunInTransaction({ encounterId: e.id, contextSnapshot, validatorVersion: 'A5-VAL-1', findings }, tenant.creatorId, tx)
        if (!recorded.ok) throw new Error(`fixture run refused: ${recorded.message}`)
        return recorded.value.id
      })
    } finally {
      await pause(0)
      warningPhase = 'fixtures'
    }
    const assessed = must('readiness', await post(`/api/validation-runs/${runOf}/readiness-assessments`, {}, who))
    if (assessed.state !== 'READY_FOR_REVIEW') throw new Error(`fixture readiness ${assessed.state}`)
    const claim = must('claim', await post(`/api/pre-claim-readiness-assessments/${assessed.id}/claims`, {}, who))
    const lines: string[] = []
    for (const encounterActivityId of activities) lines.push(must('claim line', await post(`/api/claims/${claim.id}/lines`, { encounterActivityId }, who)).id)
    const claimDiagnosis = must('claim diagnosis', await post(`/api/claims/${claim.id}/diagnoses`, { encounterDiagnosisId: diagnosisId, roleCode: 'PRIMARY' }, who)).id
    for (const lineId of lines) must('pointers', await api('PUT', `/api/claim-lines/${lineId}/diagnosis-pointers`, { claimDiagnosisIds: [claimDiagnosis] }, who), 200)
    const pricingId = must('pricing', await post(`/api/claims/${claim.id}/pricing-runs`, {}, who)).id as string
    return { label, tenant, facility, claimId: claim.id, pricingId, ...(await freezeOf(tenant, claim.id, pricingId)) }
  }
  const lifecycleEvent = (submissionId: string, eventCode: string, reasonCode: string | null = null, who: Who = asAdmin) => post(`/api/claim-submissions/${submissionId}/lifecycle-events`, { eventCode, reasonCode }, who)
  const release = async (c: Claimed) => must(`release ${c.label}`, await lifecycleEvent(c.submissionId, 'AUTHORIZE_RELEASE', null, c.tenant.creator))
  const intentPath = (submissionId: string) => `/api/claim-submissions/${submissionId}/outbox-intents`
  const registerHttp = (c: { submissionId: string }, key: unknown = SYN_KEY, who: Who = OR.who) => post(intentPath(c.submissionId), key, who)
  type Staged = Claimed & { intentId: string; intent: any }
  type Fixture = Staged & { attemptId: string; view: any }
  const releasedIn = async (label: string, facility: Facility = FS, tenant: Tenant = HOME): Promise<Claimed> => {
    const c = await claimThrough(label, tenant, facility)
    await release(c)
    return c
  }
  const stagedIn = async (label: string, facility: Facility = FS, tenant: Tenant = HOME): Promise<Staged> => {
    const c = await releasedIn(label, facility, tenant)
    const intent = must(`${label} intent`, await registerHttp(c, SYN_KEY, tenant.outbox))
    if (intent.disposition !== 'STAGED_SYNTHETIC') throw new Error(`fixture ${label}: the synthetic intent is ${intent.disposition}, not STAGED_SYNTHETIC`)
    return { ...c, intentId: intent.intentId, intent }
  }
  const TRANSPORT_PATH = '/api/claim-transport-attempts'
  const prepareHttp = (s: { intentId: string }, who: Who = TA.who) => post(`/api/claim-outbox-intents/${s.intentId}/synthetic-attempts`, {}, who)
  const invokeHttp = (a: { attemptId: string; view: any }, fixtureId: string = OBSERVED, who: Who = TA.who) => post(`${TRANSPORT_PATH}/${a.attemptId}/synthetic-invocations`, { priorEventId: a.view.lastEventId, fixtureId }, who)
  const attemptIn = async (label: string, fixtureId: string | null, facility: Facility = FS, tenant: Tenant = HOME): Promise<Fixture> => {
    const s = await stagedIn(label, facility, tenant)
    const view = must(`${label} prepare`, await prepareHttp(s, tenant.transport))
    const a: Fixture = { ...s, attemptId: view.attemptId, view }
    if (fixtureId !== null) a.view = must(`${label} invocation`, await invokeHttp(a, fixtureId, tenant.transport))
    return a
  }
  // A6.9: the approval revoked, a new assessment approved and frozen, then the correction link.
  const correct = async (c: Claimed) => {
    must('revoke', await post(`/api/claims/${c.claimId}/review-decisions`, { draftAssessmentId: c.draft.id, assemblyFingerprint: c.draft.assemblyFingerprint, decisionCode: 'REVOKE', referencedApprovalId: c.approvalId }, c.tenant.approver))
    const next = await freezeOf(c.tenant, c.claimId, c.pricingId)
    must('correction link', await post(`/api/claims/${c.claimId}/correction-links`, { priorSubmissionId: c.submissionId, correctedSubmissionId: next.submissionId, reasonCode: 'CORRECTED_CODING' }, c.tenant.creator))
    return next.submissionId
  }
  warningPhase = 'fixtures: A9.6 attempts'
  const AG = await attemptIn('AG golden chain', OBSERVED)
  const AO = await attemptIn('AO one known category', OBSERVED)
  const AV = await attemptIn('AV conflicting signals reversed', OBSERVED)
  const AU = await attemptIn('AU unknown, no signal', ABORT_AFTER_BEGIN)
  const AT = await attemptIn('AT timeout, unmapped only', TIMEOUT)
  const AQ = await attemptIn('AQ 250 records', TIMEOUT)
  const AW = await attemptIn('AW case race', WRONG_CORRELATION)
  const AE = await attemptIn('AE case events', ABORT_AFTER_BEGIN)
  const AF = await attemptIn('AF faults', ABORT_AFTER_BEGIN)
  const AN = await attemptIn('AN case faults', ABORT_AFTER_BEGIN)
  const AC = await attemptIn('AC corrected after evidence', ABORT_AFTER_BEGIN)
  const AD = await attemptIn('AD held after BEGIN', ABORT_AFTER_BEGIN)
  const AS = await attemptIn('AS second facility', ABORT_AFTER_BEGIN, F2)
  const AP = await attemptIn('AP prepared, never begun', null)
  const AX = await attemptIn('AX abandoned before BEGIN', null)
  const AH = await attemptIn('AH held after preparation', null)
  const AL = await attemptIn('AL release changed', null)
  const AM = await attemptIn('AM corrected after preparation', null)
  const AY = await attemptIn('AY configuration suspended', null, F3)
  const AR = await attemptIn('AR order of BEGIN', null)
  const AK = await attemptIn('AK crash after BEGIN', null)
  const AI = await attemptIn('AI outcome never recorded', null)
  const AJ = await attemptIn('AJ unknown commit of BEGIN', null)
  const BO = await attemptIn('BO other tenant', ABORT_AFTER_BEGIN, FO, AWAY)
  const attempts: Record<string, Fixture> = { AG, AO, AV, AU, AT, AQ, AW, AE, AF, AN, AC, AD, AS, AP, AX, AH, AL, AM, AY, AR, AK, AI, AJ, BO }
  const expectedStates: Record<string, string> = {
    AG: 'SYNTHETIC_OBSERVED', AO: 'SYNTHETIC_OBSERVED', AV: 'SYNTHETIC_OBSERVED', AU: 'INVOCATION_UNKNOWN', AT: 'REFERRED_UNRESOLVED', AQ: 'REFERRED_UNRESOLVED', AW: 'REFERRED_UNRESOLVED', AE: 'INVOCATION_UNKNOWN', AF: 'INVOCATION_UNKNOWN',
    AN: 'INVOCATION_UNKNOWN', AC: 'INVOCATION_UNKNOWN', AD: 'INVOCATION_UNKNOWN', AS: 'INVOCATION_UNKNOWN', AP: 'PREPARED', AX: 'PREPARED', AH: 'PREPARED', AL: 'PREPARED', AM: 'PREPARED', AY: 'PREPARED', AR: 'PREPARED', AK: 'PREPARED', AI: 'PREPARED',
    AJ: 'PREPARED', BO: 'INVOCATION_UNKNOWN',
  }
  for (const [label, a] of Object.entries(attempts)) if (a.view.state !== expectedStates[label]) throw new Error(`fixture ${label}: the A9.6 attempt is ${a.view.state}, not ${expectedStates[label]}`)
  // Staged intents without an attempt, released Claims without an intent, and one frozen Claim that was never released.
  warningPhase = 'fixtures'
  const IH = await stagedIn('IH human hold')
  const IC = await stagedIn('IC cancelled')
  const IR = await stagedIn('IR release changed')
  const IL = await stagedIn('IL corrected after staging')
  const IP = await stagedIn('IP preparation commit lost')
  const IQ = await stagedIn('IQ preparation lost before commit')
  const CK = await releasedIn('CK twenty registrations')
  const CJ = await releasedIn('CJ twenty registrations by two members')
  const CR = await releasedIn('CR registration retries')
  const CU = await releasedIn('CU registration commit lost')
  const CZ = await releasedIn('CZ registration crash')
  const CN = await claimThrough('CN frozen, never released', HOME, FS)
  const everyClaim: Claimed[] = [...Object.values(attempts), IH, IC, IR, IL, IP, IQ, CK, CJ, CR, CU, CZ, CN]
  progress(`fixtures ready: ${HOME.facilities.length} facilities and one of the other tenant with reviewed synthetic configurations, ${Object.keys(dubaiConfigs).length} Dubai configurations; ${everyClaim.length} frozen Claims, ${Object.keys(attempts).length} A9.6 attempts (${Object.entries(attempts).map(([label, a]) => `${label} ${a.view.state}`).join(', ')})`)
  // ---------------------------------------------------------------- helpers: answers, digests, events, direct SQL
  type Answer = { status: number; body: any }
  type Row = Record<string, unknown>
  // The names of the conditions that do not hold, for the printed line of a check that has several.
  const notMet = (conditions: Record<string, boolean>) => Object.entries(conditions).filter(([, ok]) => !ok).map(([name]) => name)
  const notMetText = (names: string[]) => (names.length ? ` — NOT MET: ${names.join(', ')}` : '')
  const refused = (r: Answer, status: number, code: string, reason?: string) => r.status === status && errorCode(r.body) === code && (reason === undefined || reasonOf(r.body) === reason) && !rawError(r.body)
  const said = (r: Answer) => `${r.status}${errorCode(r.body) ? ` ${errorCode(r.body)}` : ''}${reasonOf(r.body) ? `/${reasonOf(r.body)}` : ''}`
  // The refusal of a Detail or service call, as one comparable text.
  const outcomeOf = (r: { ok: boolean; code?: string; check?: string | null }) => (r.ok ? 'OK' : `${r.code}${r.check ? `/${r.check}` : ''}`)
  const JOURNAL: Record<string, string> = {
    'A9.1': 'claims_exchange_profile.recorded', 'A9.5': 'claims_exchange_outbox.recorded', 'A9.6': 'claims_exchange_transport.recorded', 'A9.7': 'claims_exchange_inbound.recorded', 'A9.8': 'claims_exchange_reconciliation.recorded', 'A9.9': 'claims_exchange_remittance.recorded',
  }
  const tablesOf = (tag: string) => (tag === 'A9.1' ? [PROFILES, PEVENTS] : WRITERS.filter((w) => w.tag === tag).flatMap((w) => [w.parent, w.child]))
  const journalDigest = async (tags: string[]) =>
    (await prisma.$queryRawUnsafe<{ h: string }[]>(`SELECT count(*)::text || ':' || coalesce(sum(hashtextextended(t::text, 0)), 0)::text AS h FROM audit_events t WHERE action_code = ANY($1::text[])`, tags.map((t) => JOURNAL[t])))[0].h
  const OWNER_TAGS = Object.keys(JOURNAL)
  // The complete content of the named owners: every row of their tables and every entry they journaled.
  const stateOf = async (tags: string[] = OWNER_TAGS) => ({ ...(await tableDigest(tags.flatMap(tablesOf))), journal: await journalDigest(tags) })
  // The answer of `work`, and whether the named owners hold exactly what they held before it.
  const during = async <T>(work: () => Promise<T>, tags: string[] = OWNER_TAGS): Promise<{ r: T; still: boolean }> => {
    const before = await stateOf(tags)
    const r = await work()
    return { r, still: same(await stateOf(tags), before) }
  }
  const countsOf = async (tag: string) => {
    const [parent, child] = tablesOf(tag)
    const [row] = await prisma.$queryRawUnsafe<{ p: number; c: number; j: number }[]>(
      `SELECT (SELECT count(*)::int FROM ${parent}) AS p, (SELECT count(*)::int FROM ${child}) AS c, (SELECT count(*)::int FROM audit_events WHERE action_code = $1) AS j`, JOURNAL[tag])
    return [row.p, row.c, row.j]
  }
  const grew = (before: number[], after: number[], by: number[]) => same(after, before.map((n, i) => n + by[i]))
  const rowsOf = async (table: string, where: string, ...params: unknown[]): Promise<any[]> => (await prisma.$queryRawUnsafe<{ r: any }[]>(`SELECT row_to_json(t) AS r FROM ${table} t WHERE ${where}`, ...params)).map((x) => x.r)
  const rowText = async (table: string, where: string, ...params: unknown[]) => (await prisma.$queryRawUnsafe<{ r: string }[]>(`SELECT t::text AS r FROM ${table} t WHERE ${where} ORDER BY t.id`, ...params)).map((x) => x.r)
  const childRows = (w: Writer, parentId: string) => rowsOf(w.child, `${w.link} = $1::uuid ORDER BY t.id`, parentId).then((rows) => (w.childEntity ? rows.sort((a, b) => a.sequence - b.sequence) : rows))
  const journalOf = async (entityIds: string[]) => (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM audit_events WHERE entity_id = ANY($1::uuid[]) AND action_code = ANY($2::text[])`, entityIds, Object.values(JOURNAL)))[0].n
  const writerOf = (tag: string) => WRITERS.find((w) => w.tag === tag) as Writer
  const [W5, W6, W7, W8, W9] = ['A9.5', 'A9.6', 'A9.7', 'A9.8', 'A9.9'].map(writerOf)

  // Owner routes used by several sections.
  const candidatePath = (facilityId: string, k: { routeType: string; environment: string } = SYN_KEY) => `/api/facilities/${facilityId}/claims-exchange-route-candidates/${k.routeType}/${k.environment}`
  const intentRead = (intentId: string, who: Who = OR.who) => get(`/api/claim-outbox-intents/${intentId}`, who)
  const intentEvent = (intentId: string, body: unknown, who: Who = OG.who) => post(`/api/claim-outbox-intents/${intentId}/events`, body, who)
  const attemptRead = (attemptId: string, who: Who = TA.who) => get(`${TRANSPORT_PATH}/${attemptId}`, who)
  const signalsPath = (attemptId: string) => `${TRANSPORT_PATH}/${attemptId}/inbound-signals`
  const casesPath = (attemptId: string) => `${TRANSPORT_PATH}/${attemptId}/reconciliation-cases`
  const CASE_PATH = '/api/claim-reconciliation-cases'
  const openCase = (a: { attemptId: string }, who: Who = RA.who) => post(casesPath(a.attemptId), {}, who)
  const caseRead = (caseId: string, who: Who = RA.who) => get(`${CASE_PATH}/${caseId}`, who)
  const caseEvent = (view: any, eventCode: string, reasonCode: string | null = null, who: Who = RA.who) => post(`${CASE_PATH}/${view.caseId}/events`, { priorEventId: view.lastEventId, eventCode, reasonCode }, who)
  const queuePath = (facilityId: string) => `/api/facilities/${facilityId}/reconciliation-queue`
  const stagePath = (submissionId: string) => `/api/claim-submissions/${submissionId}/synthetic-remittance-evidence`
  const inventoryPath = (submissionId: string) => `/api/claim-submissions/${submissionId}/remittance-evidence`
  const evidencePath = (envelopeId: string) => `/api/remittance-evidence/${envelopeId}`
  const handoffPath = (envelopeId: string) => `${evidencePath(envelopeId)}/a7-handoff`
  const msg = (name: string) => `REMIT-${runToken.toUpperCase()}-${name}`
  const stageHttp = (submissionId: string, fixtureId: string, name: string, attemptId: string, who: Who = SA.who) => post(stagePath(submissionId), { fixtureId, messageId: msg(name), attemptId }, who)

  // A9.7 has no ingest route: its trusted internal staging call, by the synthetic operator, in one facility's scope.
  const scopeOf = (facility: Facility = FS): IngestScope => ({ organizationId: org, facilityId: facility.id, actorUserId: IA.id, actorMembershipId: IA.membershipId })
  const awayScope: IngestScope = { organizationId: otherOrg, facilityId: FO.id, actorUserId: O.id, actorMembershipId: O.membershipId }
  let inboundCounter = 0
  const ingressOf = (templateId: string, attemptId: string | null, over: Partial<FixtureIngress> = {}): FixtureIngress => ({
    fixtureSourceId: INBOUND_SOURCE_ID, fixtureMessageId: `${runToken.toUpperCase()}-E-${(inboundCounter += 1)}`, sourceManifestSha256: INBOUND_MANIFEST, contentEncoding: 'identity', envelopeBytes: envelopeFromTemplate(templateId, attemptId), ...over,
  })
  const ingest = (templateId: string, attemptId: string | null, over: Partial<FixtureIngress> = {}, scope: IngestScope = scopeOf()) => ingestSyntheticInboundFixture(ingressOf(templateId, attemptId, over), scope)
  const bound = async (templateId: string, a: Fixture, scope: IngestScope = scopeOf(a.facility)) => {
    const r = await ingest(templateId, a.attemptId, {}, scope)
    if (!r.ok || r.value.replayed || r.value.evidence.correlation !== 'BOUND' || r.value.evidence.attemptId !== a.attemptId) throw new Error(`fixture evidence ${templateId} for ${a.label}: ${r.ok ? r.value.evidence.correlation : r.code}`)
    return r.value.evidence
  }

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
  // What `judge` answers on a planted owner state. The plant itself must hold and must never commit.
  const judgedOn = async <T>(statements: Array<[string, ...unknown[]]>, judge: (tx: DbClient) => Promise<T>): Promise<T | string> => {
    const r = await rolledBack(async (tx) => {
      await planting(tx, statements)
      return judge(tx)
    })
    return neverCommitted(r) ? (r.value as T) : `PLANT FAILED ${r.message.slice(0, 160)}`
  }
  // A direct statement in an always-rolled-back transaction: '' when accepted, else the refusal.
  const directOn = async (client: typeof prisma, work: (tx: DbClient) => Promise<unknown>) => {
    const r = await rolledBackOn(client, work)
    return neverCommitted(r) ? '' : r.message || 'NO ANSWER'
  }
  // One row given as JSON. The database's own clock fills the recording time, as for the owner's own insert.
  const insertRow = (tx: DbClient, table: string, row: Row) => {
    const cols = Object.keys(row).filter((c) => c !== 'recorded_at' && c !== 'opened_at').map((c) => `"${c}"`).join(', ')
    return tx.$executeRawUnsafe(`INSERT INTO ${table} (${cols}) SELECT ${cols} FROM jsonb_populate_record(NULL::${table}, $1::jsonb)`, JSON.stringify(row))
  }
  // A committed pair of rows, taken out with the triggers off and inserted again by the owner's writer role with every guard
  // on: unchanged it must be accepted (the control); with one row left out or one value replaced, the guards must refuse it.
  const replant = async (w: Writer, parentId: string, o: { parent?: Row | null; child?: Row | null } = {}) => {
    const [parent] = await rowsOf(w.parent, 'id = $1::uuid', parentId)
    const child = (await childRows(w, parentId))[0]
    if (!parent || !child) return 'NO SUCH PAIR'
    return directOn(prisma, async (tx) => {
      await planting(tx, [[`DELETE FROM ${w.child} WHERE ${w.link} = $1::uuid`, parentId], [`DELETE FROM ${w.parent} WHERE id = $1::uuid`, parentId]])
      await tx.$executeRawUnsafe(`SET LOCAL ROLE ${w.role}`)
      if (o.parent !== null) await insertRow(tx, w.parent, { ...parent, ...o.parent })
      if (o.child !== null) await insertRow(tx, w.child, { ...child, ...o.child })
      await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE')
    })
  }
  // The guard, key or privilege that refused, by name.
  const guardOf = (m: string) => m.match(/claims_exchange_[a-z_]+(?:_fkey|_key|_check|_pkey)|claims_exchange_[a-z_]+(?=:)|append-only|permission denied/)?.[0] ?? (m.slice(0, 70) || 'ACCEPTED')
  const constraintDef = async (name: string) => (await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = $1`, name))[0]?.d ?? ''
  const indexDef = async (name: string) => (await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname = $1`, name))[0]?.d ?? ''
  const registerAtHead = committedText(REGISTER_DOC)
  const registerFlat = registerAtHead.replace(/\s+/g, ' ')
  const phaseProduction = committedProductionCodeOf(OWNERS.map((o) => o.dir))
  // The server log of this run (T121): the file the CI runner or the operator names, or a backend/server.log
  // written during this run. An older file is not this run's log and is ignored.
  const runStartedMs = Number(runId.slice(5))
  const explicitLogs = [process.env.SBN_IT_SERVER_LOG, process.env.RUNNER_TEMP ? `${process.env.RUNNER_TEMP}/server.log` : undefined].filter((p): p is string => !!p)
  const staleLocalLog = explicitLogs.every((p) => !existsSync(p)) && existsSync('server.log') && statSync('server.log').mtimeMs < runStartedMs
  const serverLogPath = explicitLogs.find((p) => existsSync(p)) ?? (existsSync('server.log') && statSync('server.log').mtimeMs >= runStartedMs ? 'server.log' : null)
  if (staleLocalLog) progress(`backend/server.log was last written before this run started (${statSync('server.log').mtime.toISOString()}); it is not this run's server log and is ignored`)
  const serverLogText = () => {
    if (!serverLogPath) return ''
    const bytes = readFileSync(serverLogPath)
    return bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8')
  }
  // A process of its own that stops at a probe, without closing anything: a crash.
  const crashChild = (probe: string, service: string, call: string) => {
    const code = [
      `const { setConcurrencyProbe } = await import(${JSON.stringify(pathToFileURL(resolve('src/shared/testing/concurrency-probe.ts')).href)})`,
      `const service = await import(${JSON.stringify(pathToFileURL(resolve(service)).href)})`,
      `setConcurrencyProbe(${JSON.stringify(probe)}, async () => { console.log('CRASHING'); process.exit(9) })`,
      `await service.${call}`,
      "console.log('NOT CRASHED')",
    ].join('\n')
    const out = spawnSync(process.execPath, ['--env-file=.env', '--input-type=module', '-e', code], { encoding: 'utf8', cwd: process.cwd(), env: childEnv(), maxBuffer: 16 * 1024 * 1024, timeout: 120_000 })
    return { status: out.status, crashed: out.status === 9 && /CRASHING/.test(out.stdout ?? '') && !/NOT CRASHED/.test(out.stdout ?? '') }
  }
  // ABANDON_BEFORE_START through A9.6's own repository, on its own writer login, under its guards and with its journal
  // entry: no A9.6 route or service call appends it (see the header).
  const abandon = async (a: Fixture) => {
    const v = a.view
    const event = {
      id: randomUUID(), attemptId: a.attemptId, organizationId: v.organizationId, facilityId: v.facilityId, sequence: v.lastSequence + 1, eventCode: 'ABANDON_BEFORE_START', reasonCode: 'REQUEST_WITHDRAWN', priorEventId: v.lastEventId,
      syntheticFixtureId: null, observedSha256: null, actorUserId: TA.id, actorMembershipId: TA.membershipId, contractVersion: TRANSPORT_CONTRACT,
    }
    await transportWriter().$transaction(async (tx) => {
      if (!(await lockForTransport(tx, 'claims', a.claimId)) || !(await lockForTransport(tx, 'facilities', a.facility.id))) throw new Error('the Claim or facility of the attempt was not found')
      await insertTransportEvent(event, tx)
      await recordAuditEvent(
        {
          organizationId: event.organizationId, actorUserId: event.actorUserId, actionCode: 'claims_exchange_transport.recorded', entityType: 'CLAIMS_EXCHANGE_TRANSPORT_EVENT', entityId: event.id, beforeState: null,
          afterState: {
            attemptId: event.attemptId, eventId: event.id, outboxIntentId: v.outboxIntentId, submissionId: v.submissionId, eventCode: event.eventCode, reasonCode: event.reasonCode, sequence: event.sequence, syntheticFixtureId: null, observedSha256: null,
            routeType: v.routeType, environment: v.environment, preparedBytesSha256: v.preparedBytesSha256, preparedBytesLength: v.preparedBytesLength, releaseEventId: v.releaseEventId, correctionLineageDigest: v.correctionLineageDigest,
            crgCodingStatus: v.crgCodingStatus, contractVersion: TRANSPORT_CONTRACT, externalTransactionId: null, transportAuthorized: false,
          },
        },
        tx,
      )
    })
  }
  warningPhase = 'phase checks'

  // ---------------------------------------------------------------- 01: prerequisites and scope (T001–T010)
  section('01 Prerequisites and scope: the accepted A9.9 merge, one unstacked branch from main, every A9 owner at its accepted tree and contract, the A7.10 and A8.10 closures, the written approval, the exact pushed HEAD, six changed files and nothing that could own anything')
  const treeAt = (sha: string, path: string) => gitArgs(['rev-parse', '--verify', '--quiet', `${sha}:${path}`])
  const isSha = (sha: string) => /^[0-9a-f]{40}$/.test(sha)
  const a99Parents = isSha(A99.merge) ? [gitArgs(['rev-parse', `${A99.merge}^1`]), gitArgs(['rev-parse', `${A99.merge}^2`])] : ['', '']
  const notAncestors = OWNERS.filter((o) => !isSha(o.merge) || mergeOf(o.branch) !== o.merge || !onMainAndHead(o.merge)).map((o) => o.tag)
  const modulesTree = [treeAt('HEAD', MODULES), treeAt('origin/main', MODULES)]
  const cond1 = {
    'every A9 owner merge is on main and an ancestor of HEAD': notAncestors.length === 0,
    'the A9.9 merge holds exactly its accepted HEAD': isSha(a99Parents[1]) && treeOf(A99.merge) === treeOf(a99Parents[1]),
    'the register names the A9.9 merge': isSha(A99.merge) && registerAtHead.includes(A99.merge),
    'the register records the A9.9 FINAL ENGINEERING PASS': registerFlat.includes('| G1: A9.9 FINAL ENGINEERING PASS and accepted merge | **GRANTED** |'),
    'the modules at HEAD are main’s': isSha(modulesTree[0]) && modulesTree[0] === modulesTree[1],
  }
  check(
    'T001',
    'A9.9 final PASS merge is ancestor of base/HEAD; no speculative exports',
    notMet(cond1).length === 0,
    `A9.9 is merged as ${isSha(A99.merge) ? A99.merge.slice(0, 7) : A99.merge}, with the tree of its accepted HEAD ${a99Parents[1].slice(0, 7) || 'NOT FOUND'}, an ancestor of origin/main ${shortMain} and of HEAD ${headAtStart.slice(0, 7)}; ${OWNERS.length - notAncestors.length} of ${OWNERS.length} owner merges found${notAncestors.length ? ` (missing: ${notAncestors.join(', ')})` : ''}; the module directory at HEAD is byte for byte main's (tree ${modulesTree[0].slice(0, 12)}), so A9.10 exports nothing${notMetText(notMet(cond1))}`,
  )
  const branchOrder = gitArgs(['rev-list', '--reverse', '--topo-order', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)
  const mergeCommits = gitArgs(['rev-list', '--merges', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)
  const mergeBase = gitArgs(['merge-base', 'HEAD', 'origin/main'])
  const ownerBranchesThere = OWNERS.map((o) => o.branch).filter((b) => gitOk(`rev-parse --verify --quiet origin/${b}`))
  const stackedOn = branchOrder.filter((sha) => ownerBranchesThere.some((b) => gitOk(`merge-base --is-ancestor ${sha} origin/${b}`)))
  const unmergedOwners = ownerBranchesThere.filter((b) => !gitOk(`merge-base --is-ancestor origin/${b} origin/main`))
  const cond2 = {
    'the merge base is main': mergeBase === originMain && isSha(originMain),
    'main holds the A9.9 merge': isSha(A99.merge) && gitOk(`merge-base --is-ancestor ${A99.merge} ${originMain}`),
    'no stacked commit': stackedOn.length === 0,
    'no merge commit': mergeCommits.length === 0,
    'no unmerged owner branch': unmergedOwners.length === 0,
    'the branch has commits': branchOrder.length > 0,
  }
  check(
    'T002',
    'Main and PR merge-base equal; no stacked owner commits',
    notMet(cond2).length === 0,
    `merge base ${mergeBase.slice(0, 12)} ${mergeBase === originMain ? '=' : '≠'} origin/main ${originMain.slice(0, 12)}; ${branchOrder.length} commit(s) on top of it, ${mergeCommits.length} of them merges and ${stackedOn.length} on an owner's branch; unmerged owner branches: ${unmergedOwners.join(', ') || 'none'}${notMetText(notMet(cond2))}`,
  )
  const treeProblems = OWNERS.filter((o) => !treeAt('HEAD', o.dir).startsWith(o.tree) || treeAt('origin/main', o.dir) !== treeAt('HEAD', o.dir) || !isSha(o.merge) || treeAt(o.merge, o.dir) !== treeAt('HEAD', o.dir)).map((o) => o.tag)
  const contractProblems = OWNERS.flatMap((o) => o.contracts.filter((c) => !committedCode(`${o.dir}/${o.types}`).includes(`= '${c}'`) || !registerAtHead.includes(c)))
  const registerProblems = OWNERS.filter((o) => committedText(o.register) === '' || !registerAtHead.includes(o.merge)).map((o) => o.tag)
  check(
    'T003',
    'A9.1–A9.9 contract literals and owner paths pinned to accepted SHAs',
    treeProblems.length === 0 && contractProblems.length === 0 && registerProblems.length === 0,
    `${OWNERS.map((o) => `${o.tag} ${o.contracts.join(' + ')} ${o.tree}`).join('; ')}: each directory has the pinned tree at its accepted merge, on main and at HEAD${treeProblems.length ? ` — DIFFERENT: ${treeProblems.join(', ')}` : ''}; each literal stands in the owner's types file and in the register${contractProblems.length ? ` — MISSING: ${contractProblems.join(', ')}` : ''}; each owner register exists and the phase register names its merge${registerProblems.length ? ` — MISSING: ${registerProblems.join(', ')}` : ''}`,
  )
  const changedSince = (sha: string, dirs: string[]) => dirs.filter((dir) => !isSha(treeAt(sha, dir)) || treeAt(sha, dir) !== treeAt('HEAD', dir))
  const identity4 = { 'A7 since A7.10': changedSince(A710_MERGE, A7_OWNER_DIRS), 'A6 since A8.10': changedSince(A810_MERGE, A6_OWNER_DIRS), 'A7 since A8.10': changedSince(A810_MERGE, A7_OWNER_DIRS), 'A8 since A8.10': changedSince(A810_MERGE, A8_OWNER_DIRS) }
  check(
    'T004',
    'A7.10/A8.10 accepted ancestor and unchanged owner identities',
    onMainAndHead(A710_MERGE) && onMainAndHead(A810_MERGE) && gitOk(`merge-base --is-ancestor ${A710_MERGE} ${A810_MERGE}`) && Object.values(identity4).every((l) => l.length === 0),
    `the A7.10 merge ${A710_MERGE.slice(0, 7)} and the A8.10 merge ${A810_MERGE.slice(0, 7)} are ancestors of main and HEAD; module directories changed since: ${Object.entries(identity4).map(([k, l]) => `${k} ${l.length ? l.join(', ') : 'none'}`).join('; ')} (${A6_OWNER_DIRS.length} A6 freeze and lifecycle, ${A7_OWNER_DIRS.length} A7 and ${A8_OWNER_DIRS.length} A8 directories)`,
  )
  // The register with the written decision is the branch's first commit and changes nothing else; the decision is looked
  // for in that first commit's own version of the register too, not only in the present one.
  const approvalOf = (flat: string): Record<string, boolean> => ({
    'dated heading': /### FINAL ARCHITECTURE APPROVAL \(\d{1,2} \w+ 20\d\d\)/.test(flat),
    'reviewer role': flat.includes('**Reviewer role:** Architecture Owner'),
    status: flat.includes('**Status:** FINAL ARCHITECTURE APPROVAL'),
    'nothing left open': !/PENDING|NOT RECEIVED YET|TO BE FILLED/.test(flat),
    'early draft disclosed': flat.includes('**Early draft, disclosed.**') && flat.includes('This disclosure stays in the register.'),
  })
  const approvalNow = approvalOf(registerFlat)
  const firstCommit = branchOrder[0] ?? ''
  const pathsOf = (sha: string) => gitArgs(['diff-tree', '--no-commit-id', '--name-only', '-r', sha]).split(/\r?\n/).filter(Boolean)
  const firstPaths = firstCommit === '' ? [] : pathsOf(firstCommit)
  const approvalAtFirst = firstCommit === '' ? { 'a first commit': false } : approvalOf(gitArgs(['show', `${firstCommit}:${REGISTER_DOC}`]).replace(/\s+/g, ' '))
  const codeCommits = branchOrder.filter((sha) => pathsOf(sha).some((p) => !p.startsWith('docs/')))
  check(
    'T005',
    'Written A9.10 architecture approval recorded before branch implementation',
    Object.values(approvalNow).every(Boolean) && Object.values(approvalAtFirst).every(Boolean) && same(firstPaths, [REGISTER_DOC]) && codeCommits.length > 0 && !codeCommits.includes(firstCommit),
    `${REGISTER_DOC} now: ${Object.entries(approvalNow).map(([n, ok]) => `${n} ${ok ? 'yes' : 'NO'}`).join(', ')}; in the branch's first commit ${firstCommit.slice(0, 7) || '(none)'}: ${Object.values(approvalAtFirst).every(Boolean) ? 'all of them' : `MISSING ${notMet(approvalAtFirst).join(', ')}`}; that commit changes ${firstPaths.join(', ') || 'nothing'}, and the ${codeCommits.length} commit(s) with code come after it; the local draft begun before the approval is disclosed, not hidden`,
  )
  const branchAtStart = git('rev-parse --abbrev-ref HEAD')
  const originHeadAtStart = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a910Branch}`])
  check(
    'T006',
    'Clean HEAD equals pushed origin branch in both independent jobs',
    branchAtStart === a910Branch && originHeadAtStart === headAtStart && dirtyAtStart.length === 0 && memoStartOk,
    `this job: branch ${branchAtStart}, HEAD ${headAtStart.slice(0, 12)} ${originHeadAtStart === headAtStart ? '=' : '≠'} origin/${a910Branch} ${originHeadAtStart.slice(0, 12) || '(not pushed)'}, ${dirtyAtStart.length} uncommitted path(s)${dirtyAtStart.length ? ` (${dirtyAtStart.slice(0, 5).join(', ')})` : ''}, the nested-result folder ${memoStartOk ? 'empty at the start' : 'NOT EMPTY AT THE START'}; the other job makes the same check on its own runner, and the compare job compares the two HEADs`,
  )
  const pkgHead = JSON.parse(committedText('backend/package.json') || '{}')
  const pkgMain = JSON.parse(committedText('backend/package.json', 'origin/main') || '{}')
  const withoutScript = (p: any) => {
    const { [SCRIPT]: _own, ...scripts } = p.scripts ?? {}
    return JSON.stringify({ ...p, scripts })
  }
  const prSuite = [committedText(PR_SUITE).trim(), committedText(PR_SUITE, 'origin/main').trim()]
  const harnessFiles = committedFiles(HARNESS_DIR)
  const cond7 = {
    'exactly the six paths': sameSet(changedPaths, ALLOWLIST),
    'the harness holds its three files': sameSet(harnessFiles, ALLOWLIST.slice(0, 3)),
    'one script added, nothing else in package.json': !(SCRIPT in (pkgMain.scripts ?? {})) && pkgHead.scripts?.[SCRIPT] === SCRIPT_COMMAND && withoutScript(pkgHead) === withoutScript(pkgMain),
    'the regression list names this suite': prSuite[0] === SCRIPT && prSuite[1] === A99_SCRIPT,
  }
  check(
    'T007',
    'Allowed paths contain harness, register, npm and regression list only',
    notMet(cond7).length === 0,
    `${changedPaths.length} changed path(s): ${changedPaths.join(', ') || 'none'}; package.json gains only ${SCRIPT}; the regression list goes from ${prSuite[1]} to ${prSuite[0]}${notMetText(notMet(cond7))}`,
  )
  // What could add an owner: the schema, the migrations, the routes' registration, the permission catalog, the journal and
  // error vocabularies, the shared code and the CI definition. Each is the same object as on main.
  const UNCHANGED = ['backend/prisma', 'backend/src/modules', 'backend/src/shared', 'backend/src/app.ts', 'backend/src/server.ts', 'backend/src/routes', 'backend/src/jobs', 'backend/src/integrations', 'backend/src/scripts', 'backend/prisma.config.ts', 'backend/tsconfig.json', 'backend/package-lock.json', 'frontend', '.github', 'compose.yaml', 'fixtures']
  const objectAt = (ref: string, path: string) => gitArgs(['rev-parse', '--verify', '--quiet', `${ref}:${path}`])
  const changedObjects = UNCHANGED.filter((p) => objectAt('HEAD', p) === '' || objectAt('HEAD', p) !== objectAt('origin/main', p))
  const tablesNow = (await dbTables()).filter((t) => t !== '_prisma_migrations')
  const strangeTables = tablesNow.filter((t) => !mainTables.has(t))
  const phaseNamed = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT (SELECT count(*) FROM permissions WHERE code ~* 'a9.?10|phase.?closure')::int + (SELECT count(*) FROM audit_events WHERE action_code ~* 'a9.?10|phase.?closure')::int AS n`)
  check(
    'T008',
    'Exactly zero new migrations, models, routes, permissions or journal actions',
    changedObjects.length === 0 && same(headMigrationDirs, mainMigrationDirs) && strangeTables.length === 0 && phaseNamed[0].n === 0,
    `${UNCHANGED.length} objects that could add an owner are identical to main (${UNCHANGED.join(', ')})${changedObjects.length ? ` — CHANGED: ${changedObjects.join(', ')}` : ''}; ${headMigrationDirs.length} migrations at HEAD and on main; the database's ${tablesNow.length} tables are all created by main's migrations${strangeTables.length ? ` — UNKNOWN: ${strangeTables.join(', ')}` : ''}; ${phaseNamed[0].n} permission or journal action names this phase`,
  )

  // A scratch database, built from the committed migrations by a login that is no superuser and owns it. It is compared
  // with the working database here and carries the append-only tries of T082 and T083; both are removed whatever happens.
  const SCRATCH = `sbn_a910_scratch_${runToken}`
  const urlOn = (base: string, database: string, login?: { name: string; secret: string }) => {
    const url = new URL(base)
    url.pathname = `/${database}`
    if (login) [url.username, url.password] = [login.name, login.secret]
    return url.toString()
  }
  const adminUrl = (database: string) => urlOn(process.env.DATABASE_URL as string, database)
  const onDatabase = async <T>(connectionString: string, work: (client: Client) => Promise<T>) => {
    const client = new Client({ connectionString })
    await client.connect()
    try {
      return await work(client)
    } finally {
      await client.end()
    }
  }
  const scratchLogin = (what: string) => ({ name: `sbn_a910_${what}_${runToken}`, secret: randomBytes(24).toString('hex') })
  const scratchOwner = scratchLogin('owner')
  const scratchApp = scratchLogin('app')
  removeScratch = async () =>
    onDatabase(adminUrl('postgres'), async (client) => {
      await client.query(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`)
      for (const login of [scratchOwner, scratchApp]) await client.query(`DROP ROLE IF EXISTS "${login.name}"`)
    })
  // Columns, constraints, indexes, triggers and functions of the public schema, and what each writer role may do there.
  const catalogOf = (client: Client) =>
    client
      .query<{ fact: string }>(
        `SELECT 'column ' || c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '') AS fact
           FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
         UNION ALL SELECT 'constraint ' || k.conrelid::regclass || ' ' || k.conname || ' ' || pg_get_constraintdef(k.oid) || k.condeferrable::text || k.condeferred::text FROM pg_constraint k WHERE k.connamespace = 'public'::regnamespace AND k.conrelid <> 0
         UNION ALL SELECT 'index ' || i.indexdef FROM pg_indexes i WHERE i.schemaname = 'public'
         UNION ALL SELECT 'trigger ' || t.tgenabled::text || ' ' || pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace
         UNION ALL SELECT 'function ' || p.oid::regprocedure || ' ' || md5(p.prosrc) || ' definer ' || p.prosecdef::text || ' ' || coalesce(array_to_string(p.proconfig, ';'), '') FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
         UNION ALL SELECT 'right ' || r.rolname || ' ' || c.relname || ' ' || v.p FROM pg_roles r, pg_class c, unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS v(p)
           WHERE r.rolname = ANY($1::text[]) AND c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND has_table_privilege(r.rolname, c.oid, v.p)
         ORDER BY 1`,
        [WRITERS.map((w) => w.role)],
      )
      .then((r) => r.rows.map((row) => row.fact))
  await onDatabase(adminUrl('postgres'), async (client) => {
    for (const login of [scratchOwner, scratchApp]) await client.query(`CREATE ROLE "${login.name}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${login.secret}'`)
    await client.query(`CREATE DATABASE "${SCRATCH}" OWNER "${scratchOwner.name}"`)
  })
  const deployed = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], { encoding: 'utf8', cwd: process.cwd(), env: childEnv({ DATABASE_URL: urlOn(process.env.DATABASE_URL as string, SCRATCH, scratchOwner) }), maxBuffer: 64 * 1024 * 1024 })
  const deployText = `${deployed.stdout ?? ''}${deployed.stderr ?? ''}`.split(scratchOwner.secret).join('***').replace(/\s+/g, ' ')
  const [catalogHere, catalogScratch] = [await onDatabase(process.env.DATABASE_URL as string, catalogOf), await onDatabase(adminUrl(SCRATCH), catalogOf)]
  const catalogOnly = [catalogHere.filter((f) => !catalogScratch.includes(f)), catalogScratch.filter((f) => !catalogHere.includes(f))]
  const blobsDiffer = mainMigrationDirs.filter((dir) => committedBlob(`${dir}/migration.sql`).length === 0 || sha256Of(committedBlob(`${dir}/migration.sql`)) !== sha256Of(committedBlob(`${dir}/migration.sql`, 'origin/main')))
  const ownerMigrations = OWNERS.filter((o) => o.migration !== null)
  const ownerMigrationsDiffer = ownerMigrations.filter((o) => !isSha(o.merge) || objectAt(o.merge, `backend/prisma/migrations/${o.migration}`) !== objectAt('HEAD', `backend/prisma/migrations/${o.migration}`)).map((o) => o.tag)
  check(
    'T009',
    'Earlier migrations remain byte-identical; catalog baseline parity',
    deployed.status === 0 && blobsDiffer.length === 0 && ownerMigrationsDiffer.length === 0 && checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length && catalogHere.length > 1000 && same(catalogHere, catalogScratch),
    `all ${mainMigrationDirs.length} migration files are byte for byte main's${blobsDiffer.length ? ` — DIFFERENT: ${blobsDiffer.join(', ')}` : ''}, the ${ownerMigrations.length} A9 ones as at their accepted merges${ownerMigrationsDiffer.length ? ` — DIFFERENT: ${ownerMigrationsDiffer.join(', ')}` : ''}, and each applied one carries its committed checksum${checksumMismatch.length ? ` — MISMATCH: ${checksumMismatch.join(', ')}` : ''}; a scratch database built from them (exit ${deployed.status}${deployed.status === 0 ? '' : `: ${deployText.slice(-200)}`}) has the same ${catalogScratch.length} catalog facts as the working one's ${catalogHere.length} (columns, constraints, indexes, triggers, functions, writer rights)${same(catalogHere, catalogScratch) ? '' : ` — ONLY HERE: ${catalogOnly[0].slice(0, 3).join(' | ').slice(0, 300)} — ONLY IN SCRATCH: ${catalogOnly[1].slice(0, 3).join(' | ').slice(0, 300)}`}`,
  )
  const moduleNames = gitArgs(['ls-tree', '-d', '--name-only', '--full-tree', 'HEAD', `${MODULES}/`]).split(/\r?\n/).filter(Boolean).map((p) => p.slice(MODULES.length + 1))
  const a9Modules = moduleNames.filter((m) => /exchange|dubai|dhpo|eclaim|remit|payout|transmi|sender|adapter/.test(m))
  const productMentions = gitArgs(['grep', '-lE', 'A9-PHASE-CLOSURE|A9\\.10', 'HEAD', '--', ':(top)backend/src', `:(top,exclude)${HARNESS_DIR}`, ':(top)backend/prisma', ':(top)frontend']).split(/\r?\n/).filter(Boolean)
  const NETWORK = /^node:(worker_threads|child_process|cluster|http|https|http2|net|tls|dgram|dns)$|^(http|https|net|tls|dgram|dns)$|axios|undici|node-fetch|got$|cron|bull|amqp|kafka|soap|ws$|multer|busboy/i
  const networkImports = [...phaseProduction.code.matchAll(/from '([^']+)'/g)].map((m) => m[1]).filter((s) => NETWORK.test(s))
  check(
    'T010',
    'No unapproved A9.10 transport, worker, billing or payout owner exists',
    sameSet(a9Modules.map((m) => `${MODULES}/${m}`), OWNERS.map((o) => o.dir)) && productMentions.length === 0 && networkImports.length === 0 && !/\bfetch\(|setInterval\(|https?:\/\//.test(phaseProduction.code),
    `the exchange modules are exactly the ${OWNERS.length} accepted ones (${a9Modules.join(', ')}); product files that name A9.10: ${productMentions.join(', ') || 'none'}; the ${phaseProduction.files.length} production files of the phase import no network, socket, queue, worker or scheduler (${networkImports.join(', ') || 'none'}), call no fetch or interval and hold no URL`,
  )

  // ---------------------------------------------------------------- 02: profile, route, mapping and authority (T011–T020)
  section('02 Profile, route, mapping and authority: A9.1 to A9.4 judged again on this run’s own facilities — a reviewed version that never moves, unusable evidence, candidates that carry no send permission, an exchange intent without a payer fact, a synthetic mapping that is no conformance, and nothing said to another tenant')
  for (const table of ['insurance_memberships', 'evidence_artifacts', 'evidence_artifact_versions', 'eligibility_verifications', 'external_identifiers']) SUITE_WRITTEN.add(table)
  const versionPath = (facilityId: string, versionId: string) => `${configPath(facilityId)}/${versionId}`
  const fsCandidate = must('FS candidate', await get(candidatePath(FS.id), REG.who), 200)
  const fsVersion = must('FS version', await get(versionPath(FS.id, fsCandidate.profileVersionId), REG.who), 200)
  const profileRows = async (versionId: string) => [...(await rowText(PROFILES, 'id = $1::uuid', versionId)), ...(await rowText(PEVENTS, 'profile_version_id = $1::uuid', versionId))]
  const rows11 = await profileRows(fsVersion.versionId)
  const again11 = await during(async () => ({
    read: await get(versionPath(FS.id, fsVersion.versionId), REV.who),
    review: await post(`${versionPath(FS.id, fsVersion.versionId)}/reviews`, { priorEventId: fsVersion.events[0].eventId, decisionCode: 'APPROVE_INTERNAL_CONFIGURATION', reasonCode: null }, REV.who),
    secondVersion: await post(configPath(FS.id), { ...SYN_KEY, endpointProfileReference: ref('ENDPOINT:', 'second'), credentialOwnerMembershipId: REG.membershipId, credentialSecretReference: null, certificateSecretReference: null,
      onboardingEvidence: { reference: ref('EVIDENCE:', 'second'), issuer: 'SBN Synthetic Onboarding Desk', retrievedOn: today, checksumSha256: 'a'.repeat(64), validUntil: null }, supersedesVersionId: null }, REG.who),
  }))
  const cond11 = {
    'reviewed once, by another person': same(fsVersion.events.map((e: any) => e.eventCode), ['REGISTER_PROFILE', 'REVIEW_CONFIGURATION']) && fsVersion.state === 'CONFIGURATION_REVIEWED' && fsVersion.currentUsability === 'USABLE_FOR_LATER_CONFORMANCE',
    'the same version reads the same': again11.r.read.status === 200 && stable(again11.r.read.body) === stable(fsVersion),
    'a second review is refused': refused(again11.r.review, 409, 'CLAIMS_EXCHANGE_PROFILE_TRANSITION_REFUSED'),
    'a second live version is refused': refused(again11.r.secondVersion, 409, 'CLAIMS_EXCHANGE_PROFILE_LIVE_VERSION_EXISTS'),
    'no row moved': again11.still && same(await profileRows(fsVersion.versionId), rows11) && rows11.length === 3,
  }
  check(
    'T011',
    'A9.1 scoped profile version and immutable review replay unchanged',
    notMet(cond11).length === 0,
    `FS's synthetic version ${fsVersion.versionId.slice(0, 8)}… (${fsVersion.state}, two events) reads identically for a second member; reviewing it again answers ${said(again11.r.review)} and registering another live version ${said(again11.r.secondVersion)}; its three rows and the journal are unchanged${notMetText(notMet(cond11))}`,
  )
  const dayShift = (days: number) => new Date(Date.parse(`${today}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10)
  const expiredRegistration = await during(() => post(configPath(F2.id), { ...dubaiBody('SANDBOX', dayShift(-1)), onboardingEvidence: { ...dubaiBody('SANDBOX', dayShift(-1)).onboardingEvidence, retrievedOn: dayShift(-10) } }, REG.who))
  const f2Candidate = must('F2 candidate', await get(candidatePath(F2.id), REG.who), 200)
  const expiredPlant = await judgedOn(
    [[`UPDATE ${PROFILES} SET evidence_retrieved_on = $2::date, evidence_valid_until = $3::date WHERE id = $1::uuid`, f2Candidate.profileVersionId, dayShift(-10), dayShift(-1)]],
    (tx) => selectRouteCandidateOf(F2.id, SYNTHETIC_ROUTE, 'SYNTHETIC', tx),
  )
  const f3Before = must('F3 candidate', await get(candidatePath(F3.id), REG.who), 200)
  const f3Version = must('F3 version', await get(versionPath(F3.id, f3Before.profileVersionId), REG.who), 200)
  const f3Suspended = must('F3 suspension', await post(`${versionPath(F3.id, f3Version.versionId)}/suspensions`, { priorEventId: lastEventOf(f3Version), reasonCode: 'EVIDENCE_REVOKED' }, REV.who))
  const f3After = await get(candidatePath(F3.id), REG.who)
  const expiredValue = typeof expiredPlant === 'string' ? null : expiredPlant.ok ? expiredPlant.value : null
  const cond12 = {
    'expired evidence is not registered': refused(expiredRegistration.r, 409, 'CLAIMS_EXCHANGE_PROFILE_EVIDENCE_EXPIRED') && expiredRegistration.still,
    'the control is a candidate': f2Candidate.status === 'ROUTE_CANDIDATE' && f3Before.status === 'ROUTE_CANDIDATE',
    'expiry makes it unusable': expiredValue?.status === 'NOT_SELECTABLE' && same(expiredValue.reasons, ['EVIDENCE_EXPIRED']) && expiredValue.transportAuthorized === false,
    'withdrawal makes it unusable': f3Suspended.state === 'CONFIGURATION_SUSPENDED' && f3Suspended.currentUsability === 'NOT_USABLE' && f3After.status === 200 && f3After.body.status === 'NOT_SELECTABLE' && same(f3After.body.reasons, ['PROFILE_SUSPENDED']),
    'the planted expiry never stayed': (await get(candidatePath(F2.id), REG.who)).body?.status === 'ROUTE_CANDIDATE',
  }
  check(
    'T012',
    'A9.1 expired/withdrawn evidence produces unusable candidate',
    notMet(cond12).length === 0,
    `registering evidence valid until yesterday answers ${said(expiredRegistration.r)}; F2's reviewed version with that expiry (planted, rolled back) is ${expiredValue ? `${expiredValue.status} [${expiredValue.reasons.join(', ')}]` : String(expiredPlant).slice(0, 160)}; F3's evidence was withdrawn through A9.1 (${f3Suspended.state}) and its candidate went from ${f3Before.status} to ${f3After.body?.status} [${f3After.body?.reasons?.join(', ')}]${notMetText(notMet(cond12))}`,
  )
  const CANDIDATE_KEYS = ['contractVersion', 'organizationId', 'facilityId', 'routeType', 'environment', 'profileVersionId', 'profileFingerprintSha256', 'regulatoryProfileId', 'status', 'reasons', 'transportAuthorized', 'evaluatedAt']
  check(
    'T013',
    'A9.2 synthetic candidate remains non-transmitting',
    same(Object.keys(fsCandidate), CANDIDATE_KEYS) && fsCandidate.contractVersion === 'A9-ROUTE-SELECT-1' && fsCandidate.status === 'ROUTE_CANDIDATE' && same(fsCandidate.reasons, []) && fsCandidate.transportAuthorized === false && fsVersion.transmissionAuthority === 'NOT_GRANTED',
    `FS's synthetic candidate is ${fsCandidate.status} with transportAuthorized ${fsCandidate.transportAuthorized}; it holds exactly the ${CANDIDATE_KEYS.length} contract keys, no endpoint, credential or send member; A9.1 says transmissionAuthority ${fsVersion.transmissionAuthority}`,
  )
  const dubaiCandidates = { SANDBOX: await get(candidatePath(FS.id, SANDBOX_KEY), REG.who), PRODUCTION: await get(candidatePath(FS.id, PRODUCTION_KEY), REG.who) }
  // IH's freeze also gets the two Dubai intents every later section reads (T025).
  const dubaiIntents = { SANDBOX: must('IH Dubai SANDBOX intent', await registerHttp(IH, SANDBOX_KEY)), PRODUCTION: must('IH Dubai PRODUCTION intent', await registerHttp(IH, PRODUCTION_KEY)) }
  const dubaiPrepared = await during(async () => ({ SANDBOX: await prepareHttp(dubaiIntents.SANDBOX), PRODUCTION: await prepareHttp(dubaiIntents.PRODUCTION) }))
  const cond14 = {
    'the SANDBOX configuration is a candidate only': dubaiCandidates.SANDBOX.body?.status === 'ROUTE_CANDIDATE' && dubaiCandidates.SANDBOX.body?.transportAuthorized === false,
    'PRODUCTION is configuration only': dubaiCandidates.PRODUCTION.body?.status === 'CONFIGURATION_ONLY' && same(dubaiCandidates.PRODUCTION.body?.reasons, ['TRANSPORT_GATE_NOT_ESTABLISHED']) && dubaiCandidates.PRODUCTION.body?.transportAuthorized === false,
    'both intents are held': dubaiIntents.SANDBOX.disposition === 'HELD' && dubaiIntents.PRODUCTION.disposition === 'HELD' && dubaiIntents.SANDBOX.transportAuthorized === false && dubaiIntents.PRODUCTION.transportAuthorized === false,
    'no attempt can be prepared': Object.values(dubaiPrepared.r).every((r) => refused(r, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'ROUTE_NOT_SYNTHETIC')) && dubaiPrepared.still,
  }
  check(
    'T014',
    'A9.2 Dubai route cannot obtain send permission from candidate',
    notMet(cond14).length === 0,
    `reviewed Dubai configurations answer SANDBOX ${dubaiCandidates.SANDBOX.body?.status} and PRODUCTION ${dubaiCandidates.PRODUCTION.body?.status} [${dubaiCandidates.PRODUCTION.body?.reasons?.join(', ')}], both transportAuthorized false; IH's Dubai intents are HELD, and preparing an attempt on them answers ${said(dubaiPrepared.r.SANDBOX)} and ${said(dubaiPrepared.r.PRODUCTION)}, with nothing written${notMetText(notMet(cond14))}`,
  )
  // A4 and A5 facts of one Encounter, through their owner routes: a coverage, and an ELIGIBLE verification that A9.3 may
  // name but never repeat.
  const memberIdentifier = `MEM-${runToken}`
  const coverage = must('coverage', await post(`/api/patients/${HOME.patientId}/insurance-memberships`, { payerId: HOME.payerId, memberIdentifier, coverageFrom: '2025-01-01', coverageTo: null }))
  const insuredEncounter = async () => must('insured encounter', await post(`/api/patients/${HOME.patientId}/encounters`, { facilityId: FS.id, clinicianId: HOME.clinicianId, serviceDate: SERVICE_DATE, insuranceMembershipId: coverage.id })).id as string
  const [plainEncounter, verifiedEncounter] = [await insuredEncounter(), await insuredEncounter()]
  const artifact = must('response evidence', await post(`/api/organizations/${org}/evidence-artifacts`, { storageRef: `synthetic://evidence/${runId}/response`, contentHash: sha256Of(Buffer.from(`${runId}-response`)), documentType: `SYNTHETIC_PHASE_DOCUMENT_${runId.slice(-6)}`, sourceDate: null, receivedAt: '2026-06-15T09:30:00.000Z' }))
  const verification = must('verification', await post(`/api/encounters/${verifiedEncounter}/eligibility-verifications`, { verificationMethod: 'PORTAL', status: 'ELIGIBLE', requestedAt: null, respondedAt: '2026-06-15T09:31:00.000Z', validThrough: null, authorizationRequired: null, referralRequired: null, requestEvidenceVersionId: null, responseEvidenceVersionId: artifact.latestVersion.id }))
  const a5Tables = ['eligibility_verifications', 'evidence_artifact_versions', 'insurance_memberships', 'prior_authorizations', 'prior_authorization_versions']
  const a5Before = await tableDigest(a5Tables)
  const exchangePath = (encounterId: string, kind: string, k = SYN_KEY, sourceId = '') => `/api/encounters/${encounterId}/exchange-intents/${kind}/${k.routeType}/${k.environment}${sourceId ? `/${sourceId}` : ''}`
  const plans = {
    eligibility: await get(exchangePath(plainEncounter, 'ELIGIBILITY_CHECK')),
    authorization: await get(exchangePath(plainEncounter, 'PRIOR_AUTH_CHECK')),
    'named verification': await get(exchangePath(verifiedEncounter, 'ELIGIBILITY_CHECK', SYN_KEY, verification.id)),
    'unnamed verification': await get(exchangePath(verifiedEncounter, 'ELIGIBILITY_CHECK')),
    Dubai: await get(exchangePath(plainEncounter, 'ELIGIBILITY_CHECK', SANDBOX_KEY)),
  }
  const DESCRIPTOR_KEYS = ['contractVersion', 'kind', 'state', 'reasons', 'organizationId', 'facilityId', 'encounterId', 'routeCandidateContract', 'routeProfileVersionId', 'routeFingerprintSha256', 'routeType', 'environment', 'sourceRef', 'externalRequestAuthorized', 'evaluatedAt']
  const plan15 = Object.fromEntries(Object.entries(plans).map(([k, r]) => [k, `${r.status} ${r.body?.state} [${r.body?.reasons?.join(', ')}]`]))
  const cond15 = {
    'the five plans': same(plan15, {
      eligibility: '200 PREPARED_SYNTHETIC []', authorization: '200 PREPARED_SYNTHETIC []', 'named verification': '200 PREPARED_SYNTHETIC []', 'unnamed verification': '200 NOT_PREPARABLE [MISSING_AUTHORITATIVE_BASIS]',
      Dubai: '200 DEFERRED_EXTERNAL [EXTERNAL_SCHEMA_UNVERIFIED, RIGHTS_NOT_ESTABLISHED]',
    }),
    'exact keys, no request authority': Object.values(plans).every((r) => same(Object.keys(r.body ?? {}), DESCRIPTOR_KEYS) && r.body.externalRequestAuthorized === false),
    'no payer fact': Object.values(plans).every((r) => !JSON.stringify(r.body).includes('"ELIGIBLE"') && !JSON.stringify(r.body).includes(memberIdentifier) && !JSON.stringify(r.body).includes(HOME.payerId)),
    'the source is named by id only': same(plans['named verification'].body?.sourceRef, { owner: 'A5.2', id: verification.id }),
    'A5 unchanged': same(await tableDigest(a5Tables), a5Before),
  }
  check(
    'T015',
    'A9.3 exchange intent provides no eligibility/PA payer fact',
    notMet(cond15).length === 0,
    `${Object.entries(plan15).map(([k, v]) => `${k}: ${v}`).join('; ')}; each answer has exactly the ${DESCRIPTOR_KEYS.length} descriptor keys with externalRequestAuthorized false; the ELIGIBLE status A5.2 recorded, the member number and the payer appear in none; no A5 row changed${notMetText(notMet(cond15))}`,
  )
  for (const [what, target] of [['provider', { type: 'FACILITY', id: FS.id }], ['payer', { type: 'PAYER', id: HOME.payerId }]] as const)
    must(`synthetic ${what} binding`, await post(`/api/organizations/${org}/external-identifiers`, { sourceSystem: 'SBN-SYNTHETIC-A94-MAP', externalValue: `SYN-${what.toUpperCase()}-${runToken}`, target }))
  const mappingPath = (submissionId: string, mode: string, k = SANDBOX_KEY) => `/api/claim-submissions/${submissionId}/dubai-claim-mappings/CLAIM_SUBMISSION/${mode}/${k.routeType}/${k.environment}`
  const syntheticMap = await get(mappingPath(IH.submissionId, 'SYNTHETIC_FIXTURE'))
  const stillHeld = await intentRead(dubaiIntents.SANDBOX.intentId)
  const cond16 = {
    'the mapping is synthetic only': syntheticMap.status === 200 && syntheticMap.body?.verdict === 'SYNTHETIC_CONFORMANT' && syntheticMap.body?.schemaPackage?.packageId === 'SBN-SYNTHETIC-DUBAI-CLAIM-1' && syntheticMap.body?.schemaPackage?.approvalStatus === 'SYNTHETIC_FIXTURE_ONLY',
    'it is not ready for anyone': syntheticMap.body?.externalReady === false && syntheticMap.body?.transportAuthorized === false && syntheticMap.body?.identity?.mode === 'SYNTHETIC_FIXTURE',
    'no DHA conformance': syntheticMap.body?.verdict !== 'SOURCE_CONFORMANT' && !/DHA_|CERTIFIED|ACCREDITED/i.test(JSON.stringify(syntheticMap.body)),
    'the Dubai intent stays held': stillHeld.body?.disposition === 'HELD' && stillHeld.body?.holdReason === 'RIGHTS_NOT_ESTABLISHED',
  }
  check(
    'T016',
    'A9.4 synthetic mapping cannot be promoted to DHA conformance',
    notMet(cond16).length === 0,
    `IH's freeze maps on the synthetic package ${syntheticMap.body?.schemaPackage?.packageId} (${syntheticMap.body?.schemaPackage?.approvalStatus}) as ${syntheticMap.body?.verdict}, externalReady ${syntheticMap.body?.externalReady} and transportAuthorized ${syntheticMap.body?.transportAuthorized}; its Dubai SANDBOX intent still reads ${stillHeld.body?.disposition}/${stillHeld.body?.holdReason}${notMetText(notMet(cond16))}`,
  )
  const externalMaps = { SANDBOX: await get(mappingPath(IH.submissionId, 'EXTERNAL_SCHEMA')), PRODUCTION: await get(mappingPath(IH.submissionId, 'EXTERNAL_SCHEMA', PRODUCTION_KEY)) }
  check(
    'T017',
    'A9.4 external schema source absent remains explicit non-established',
    externalRegistrySize() === 0 && Object.values(externalMaps).every((r) => r.status === 200 && r.body?.verdict === 'SOURCE_NOT_ESTABLISHED' && same(r.body?.failures?.map((f: any) => f.code), ['SCHEMA_MISSING']) && r.body?.schemaPackage === null && r.body?.identity === null && r.body?.outputSha256 === null && r.body?.externalReady === false),
    `the external schema registry holds ${externalRegistrySize()} packages; the external mode answers ${Object.entries(externalMaps).map(([k, r]) => `${k} ${r.status} ${r.body?.verdict} [${r.body?.failures?.map((f: any) => f.code).join(', ')}]`).join(' and ')}, with no package, identity or output`,
  )
  const FZ = must('Abu Dhabi facility', await post(`/api/organizations/${org}/facilities`, { name: `${runId} abu dhabi` })).id as string
  const fzProfile = must('Abu Dhabi regulatory profile', await post(`/api/facilities/${FZ}/regulatory-profiles`, { jurisdictionCode: 'AE-AZ', regulatoryAuthorityCode: 'DOH', effectiveFrom: '2025-01-01', effectiveTo: null }))
  must('Abu Dhabi profile activation', await post(`/api/facility-regulatory-profiles/${fzProfile.id}/activate`, {}), 200)
  const wrong18 = await during(async () => ({
    'Dubai route at an Abu Dhabi facility': await post(configPath(FZ), dubaiBody('SANDBOX'), REG.who),
    'FS’s version under F2': await get(versionPath(F2.id, fsVersion.versionId), REG.who),
    'reviewing FS’s version under F2': await post(`${versionPath(F2.id, fsVersion.versionId)}/reviews`, { priorEventId: lastEventOf(fsVersion), decisionCode: 'APPROVE_INTERNAL_CONFIGURATION', reasonCode: null }, REV.who),
  }))
  const fzCandidate = await get(candidatePath(FZ, SANDBOX_KEY), REG.who)
  const [doh, underF2, reviewF2] = Object.values(wrong18.r)
  check(
    'T018',
    'Wrong facility/regulatory profile refused by existing owner',
    refused(doh, 409, 'CLAIMS_EXCHANGE_PROFILE_REGULATORY_PROFILE_MISSING') && refused(underF2, 404, 'NOT_FOUND') && refused(reviewF2, 404, 'NOT_FOUND') && wrong18.still && fzCandidate.body?.status === 'NOT_SELECTABLE' && same(fzCandidate.body?.reasons, ['PROFILE_ABSENT']),
    `${Object.entries(wrong18.r).map(([k, r]) => `${k}: ${said(r)}`).join('; ')}; nothing was written, and the Dubai candidate of the Abu Dhabi facility is ${fzCandidate.body?.status} [${fzCandidate.body?.reasons?.join(', ')}]`,
  )
  const pairs19: Record<string, [Answer, Answer]> = {
    'route candidate': [await get(candidatePath(FS.id), O.who), await get(candidatePath(MISSING), O.who)],
    'profile version': [await get(versionPath(FS.id, fsVersion.versionId), O.who), await get(versionPath(MISSING, MISSING), O.who)],
    'profile scope': [await get(`${configPath(FS.id)}/scopes/${SYNTHETIC_ROUTE}/SYNTHETIC`, O.who), await get(`${configPath(MISSING)}/scopes/${SYNTHETIC_ROUTE}/SYNTHETIC`, O.who)],
    'exchange intent': [await get(exchangePath(plainEncounter, 'ELIGIBILITY_CHECK'), O.who), await get(exchangePath(MISSING, 'ELIGIBILITY_CHECK'), O.who)],
    mapping: [await get(mappingPath(IH.submissionId, 'EXTERNAL_SCHEMA'), O.who), await get(mappingPath(MISSING, 'EXTERNAL_SCHEMA'), O.who)],
    'own facility, foreign version': [await get(versionPath(FO.id, fsVersion.versionId), O.who), await get(versionPath(FO.id, MISSING), O.who)],
  }
  const silent = (all: Record<string, [Answer, Answer]>) => Object.entries(all).filter(([, [foreign, missing]]) => !(refused(foreign, 404, 'NOT_FOUND') && missing.status === 404 && strip(foreign.body) === strip(missing.body))).map(([k]) => k)
  check(
    'T019',
    'Cross-organization route/profile lookup gives no foreign detail',
    silent(pairs19).length === 0,
    `the other tenant's Admin asking for this organization's ${Object.keys(pairs19).join(', ')} gets the same 404 body as for an id that does not exist${silent(pairs19).length ? ` — DIFFERENT: ${silent(pairs19).join(', ')}` : ''}`,
  )
  const repeat20 = async () => ({
    candidate: await get(candidatePath(FS.id), REG.who), Dubai: await get(candidatePath(FS.id, PRODUCTION_KEY), REG.who), version: await get(versionPath(FS.id, fsVersion.versionId), REG.who), intent: await get(exchangePath(plainEncounter, 'ELIGIBILITY_CHECK')),
    mapping: await get(mappingPath(IH.submissionId, 'SYNTHETIC_FIXTURE')), external: await get(mappingPath(IH.submissionId, 'EXTERNAL_SCHEMA')),
  })
  const runs20 = await during(async () => [await repeat20(), await repeat20(), await repeat20()])
  const inProcess20 = await withReadSnapshot(undefined, async (tx) => ({
    candidate: await selectRouteCandidateOf(FS.id, SYNTHETIC_ROUTE, 'SYNTHETIC', tx),
    intent: await planExchangeIntentOf({ kind: 'ELIGIBILITY_CHECK', encounterId: plainEncounter, ...SYN_KEY }, tx),
    mapping: await prepareDubaiMappingOf({ submissionId: IH.submissionId, messageFamily: 'CLAIM_SUBMISSION', mode: 'SYNTHETIC_FIXTURE', ...SANDBOX_KEY }, tx),
  }))
  const firstRun = runs20.r[0]
  const cond20 = {
    'every answer is 200': runs20.r.every((all) => Object.values(all).every((r) => r.status === 200)),
    'three times the same': runs20.r.every((all) => stable(all) === stable(firstRun)),
    'the owner functions agree with the routes': inProcess20.candidate.ok && stable(inProcess20.candidate.value) === stable(firstRun.candidate.body) && inProcess20.intent.ok && stable(inProcess20.intent.value) === stable(firstRun.intent.body) &&
      inProcess20.mapping.ok && stable(inProcess20.mapping.value.result) === stable(firstRun.mapping.body),
    'nothing written': runs20.still,
  }
  check(
    'T020',
    'Owner decisions repeat identically on unchanged synthetic facts',
    notMet(cond20).length === 0,
    `the candidate, the Dubai candidate, the version, the exchange intent and both mappings, each asked three times, answer identically but for the instant of reading; the owners' snapshot functions give the same candidate, plan and mapping in this process; no A9 row or journal entry was written${notMetText(notMet(cond20))}`,
  )

  // ---------------------------------------------------------------- 03: outbox governance (T021–T030)
  section('03 Outbox governance: one intent per freeze and route, pinned to the exact release, lineage and profile; a replay writes nothing, a changed fact is a conflict; Dubai stays held by the system; a cancelled key stays cancelled; the rows cannot be rewritten and only the writer login inserts them')
  const HOLD = 'INTERNAL_DATA_REVIEW'
  const lifecycleOf = async (submissionId: string) => {
    const r = await withReadSnapshot(undefined, (tx) => getCurrentLifecycle(submissionId, tx))
    return r.ok ? r.value : null
  }
  const releaseAgain = async (c: Claimed) => {
    must(`${c.label} hold`, await lifecycleEvent(c.submissionId, 'PLACE_HOLD', HOLD))
    must(`${c.label} hold released`, await lifecycleEvent(c.submissionId, 'RELEASE_HOLD', HOLD))
    must(`${c.label} released again`, await lifecycleEvent(c.submissionId, 'AUTHORIZE_RELEASE'))
  }
  const freezeRow = async (submissionId: string) =>
    (await prisma.$queryRawUnsafe<{ bytes: Uint8Array; sha: string }[]>('SELECT canonical_payload_bytes AS bytes, payload_sha256 AS sha FROM claim_freezes WHERE id = $1::uuid', submissionId))[0]
  const refused21 = await during(async () => ({ 'never released': await registerHttp(CN), 'no such submission': await registerHttp({ submissionId: MISSING }), 'a claimed release event': await registerHttp(CN, { ...SYN_KEY, releaseEventId: MISSING }) }))
  const [ihLife, ihFreeze] = [await lifecycleOf(IH.submissionId), await freezeRow(IH.submissionId)]
  const cond21 = {
    'a freeze that was never released is refused': refused(refused21.r['never released'], 409, 'CLAIMS_EXCHANGE_OUTBOX_NOT_RELEASED') && (await lifecycleOf(CN.submissionId))?.state === 'FROZEN',
    'an unknown freeze is refused': refused(refused21.r['no such submission'], 404, 'NOT_FOUND'),
    'the caller cannot name a release': refused(refused21.r['a claimed release event'], 400, 'VALIDATION_ERROR'),
    'nothing was written': refused21.still,
    'the intent pins the exact freeze': IH.intent.submissionId === IH.submissionId && IH.intent.claimId === IH.claimId && IH.intent.facilityId === FS.id && IH.intent.payloadSha256 === sha256Of(ihFreeze.bytes) && IH.intent.payloadSha256 === ihFreeze.sha,
    'and the exact release': ihLife?.state === 'RELEASE_ELIGIBLE' && IH.intent.releaseEventId === ihLife.lastEventId && IH.intent.releaseLastSequence === ihLife.lastSequence,
  }
  check(
    'T021',
    'Frozen submission/release exact identity required for registration',
    notMet(cond21).length === 0,
    `${Object.entries(refused21.r).map(([k, r]) => `${k}: ${said(r)}`).join('; ')}, with nothing written; IH's intent pins the SHA-256 of A6.7's stored bytes (${IH.intent.payloadSha256.slice(0, 12)}…) and A6.8's latest event ${String(ihLife?.lastEventId).slice(0, 8)}… at sequence ${ihLife?.lastSequence}${notMetText(notMet(cond21))}`,
  )
  const replay22 = await during(async () => [await registerHttp(IH), await registerHttp(IH, SYN_KEY, OG.who), await registerHttp(IH)])
  const inProcess22 = await during(() => registerOutboxIntentDetail(IH.submissionId, SYN_KEY, OR.id))
  check(
    'T022',
    'Exact same-key outbox registration replays without journal write',
    replay22.r.every((r) => r.status === 200 && stable(r.body) === stable(IH.intent)) && replay22.still && inProcess22.r.ok && inProcess22.r.value.replayed && stable(inProcess22.r.value.intent) === stable(IH.intent) && inProcess22.still,
    `registering IH's key three times more (two members) answers ${replay22.r.map((r) => r.status).join('/')} with the first intent, unchanged but for the instant of reading; the service calls it a replay (${outcomeOf(inProcess22.r)}); every row and journal entry of the six owners is unchanged`,
  )
  const controls23 = await during(async () => [await registerHttp(IR), await registerHttp(IL)])
  await releaseAgain(IR)
  const ilCorrected = await correct(IL)
  const changed23 = await during(async () => ({ 'released again': await registerHttp(IR), 'corrected since': await registerHttp(IL), 'configuration suspended': await registerHttp(AY) }))
  const checks23 = await during(async () => [await registerOutboxIntentDetail(IR.submissionId, SYN_KEY, OR.id), await registerOutboxIntentDetail(IL.submissionId, SYN_KEY, OR.id), await registerOutboxIntentDetail(AY.submissionId, SYN_KEY, OR.id)])
  check(
    'T023',
    'Same key with changed release/profile/lineage returns conflict',
    controls23.r.every((r) => r.status === 200) && controls23.still && Object.values(changed23.r).every((r) => refused(r, 409, 'CLAIMS_EXCHANGE_OUTBOX_KEY_CONFLICT')) && changed23.still && checks23.r.every((r) => !r.ok && r.code === 'CLAIMS_EXCHANGE_OUTBOX_KEY_CONFLICT') && checks23.still,
    `before the change IR and IL replayed (${controls23.r.map((r) => r.status).join('/')}); then ${Object.entries(changed23.r).map(([k, r]) => `${k}: ${said(r)}`).join('; ')} (rules ${checks23.r.map(outcomeOf).join(', ')}); nothing was written or replaced`,
  )
  const [irIntent, ilIntent] = [await intentRead(IR.intentId), await intentRead(IL.intentId)]
  const prepare24 = await during(async () => ({ IR: await prepareHttp(IR), IL: await prepareHttp(IL) }))
  const cond24 = {
    'the register still says staged': [irIntent, ilIntent].every((r) => r.status === 200 && r.body.disposition === 'STAGED_SYNTHETIC' && r.body.registeredDisposition === 'STAGED_SYNTHETIC'),
    'it authorizes nothing': [irIntent, ilIntent].every((r) => r.body.transportAuthorized === false),
    'A9.6 judges the facts again': refused(prepare24.r.IR, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'RELEASE_CHANGED') && refused(prepare24.r.IL, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'CORRECTION_CHANGED'),
    'no attempt exists': prepare24.still && (await rowsOf(ATTEMPTS, 'outbox_intent_id = ANY($1::uuid[])', [IR.intentId, IL.intentId])).length === 0,
  }
  check(
    'T024',
    'Synthetic staged disposition is historical, not send authority',
    notMet(cond24).length === 0,
    `IR and IL still read ${irIntent.body?.disposition}/${ilIntent.body?.disposition} with transportAuthorized false, yet preparing an attempt answers ${said(prepare24.r.IR)} and ${said(prepare24.r.IL)}; no attempt was made${notMetText(notMet(cond24))}`,
  )
  const events25 = await during(async () => {
    const answers: Record<string, Answer> = {}
    for (const [k, intent] of Object.entries(dubaiIntents))
      for (const [eventCode, reasonCode] of [['CLEAR_INTERNAL_HOLD', null], ['PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW']] as const) answers[`${k} ${eventCode}`] = await intentEvent(intent.intentId, { priorEventId: intent.latestEventId, eventCode, reasonCode })
    return answers
  })
  const cond25 = {
    'SANDBOX is held by the system': dubaiIntents.SANDBOX.disposition === 'HELD' && dubaiIntents.SANDBOX.holdKind === 'SYSTEM' && dubaiIntents.SANDBOX.holdReason === 'RIGHTS_NOT_ESTABLISHED',
    'PRODUCTION is held by the system': dubaiIntents.PRODUCTION.disposition === 'HELD' && dubaiIntents.PRODUCTION.holdKind === 'SYSTEM' && dubaiIntents.PRODUCTION.holdReason === 'PROFILE_UNUSABLE',
    'no event clears or replaces it': Object.values(events25.r).every((r) => refused(r, 409, 'CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED')) && events25.still,
    'no Dubai intent was ever staged': (await rowsOf(INTENTS, `route_type = $1 AND hold_reason_code IS NULL`, DUBAI_ROUTE)).length === 0,
  }
  check(
    'T025',
    'Dubai intent remains system HELD and cannot be cleared',
    notMet(cond25).length === 0,
    `SANDBOX ${dubaiIntents.SANDBOX.disposition}/${dubaiIntents.SANDBOX.holdReason}, PRODUCTION ${dubaiIntents.PRODUCTION.disposition}/${dubaiIntents.PRODUCTION.holdReason}, both holdKind SYSTEM; ${Object.entries(events25.r).map(([k, r]) => `${k}: ${said(r)}`).join('; ')}; the table holds no Dubai intent without a system hold${notMetText(notMet(cond25))}`,
  )
  // T034 reads this: AY's BEGIN, judged while its intent is still staged and only its configuration is suspended.
  const ayBegin = await during(() => invokeHttp(AY))
  const eventOn = (view: any, eventCode: string, reasonCode: string | null = null) => ({ priorEventId: view.latestEventId, eventCode, reasonCode })
  const ihStart = (await intentRead(IH.intentId)).body
  const viewerHold = await during(() => intentEvent(IH.intentId, eventOn(ihStart, 'PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW'), V.who))
  const ihHeld = must('IH hold', await intentEvent(IH.intentId, eventOn(ihStart, 'PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW')))
  const illegal26 = await during(async () => ({
    'a second hold': await intentEvent(IH.intentId, eventOn(ihHeld, 'PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW')),
    'a stale predecessor': await intentEvent(IH.intentId, eventOn(ihStart, 'CLEAR_INTERNAL_HOLD')),
    'an event that does not exist': await intentEvent(IH.intentId, eventOn(ihHeld, 'SEND')),
  }))
  const ihCleared = must('IH clear', await intentEvent(IH.intentId, eventOn(ihHeld, 'CLEAR_INTERNAL_HOLD')))
  const heldLate: Record<string, any> = {}
  for (const [k, s] of Object.entries({ IR, IL, AY })) heldLate[k] = must(`${k} hold`, await intentEvent(s.intentId, eventOn((await intentRead(s.intentId)).body, 'PLACE_INTERNAL_HOLD', k === 'IL' ? 'CORRECTION_REVIEW' : 'RELEASE_CHANGED')))
  const clear26 = await during(async () => {
    const answers: Record<string, string> = {}
    for (const [k, view] of Object.entries(heldLate)) answers[k] = outcomeOf(await recordOutboxEventDetail(view.intentId, eventOn(view, 'CLEAR_INTERNAL_HOLD'), OG.id))
    return answers
  })
  const T_REFUSED = 'CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED'
  const cond26 = {
    'a Viewer cannot hold': refused(viewerHold.r, 403, 'FORBIDDEN') && viewerHold.still,
    'the hold is human': ihHeld.disposition === 'HELD' && ihHeld.holdKind === 'HUMAN' && ihHeld.lastSequence === 2,
    'illegal events are refused': refused(illegal26.r['a second hold'], 409, T_REFUSED) && refused(illegal26.r['a stale predecessor'], 409, 'CLAIMS_EXCHANGE_OUTBOX_PREDECESSOR_MISMATCH') && refused(illegal26.r['an event that does not exist'], 400, 'VALIDATION_ERROR') && illegal26.still,
    'unchanged facts clear': ihCleared.disposition === 'STAGED_SYNTHETIC' && ihCleared.lastSequence === 3 && ihCleared.transportAuthorized === false,
    'changed facts do not': same(clear26.r, { IR: `${T_REFUSED}/CLEAR_RELEASE`, IL: `${T_REFUSED}/CLEAR_LINEAGE`, AY: `${T_REFUSED}/CLEAR_ROUTE` }) && clear26.still,
  }
  check(
    'T026',
    'Human hold/CLEAR only via legal event and revalidated owner gates',
    notMet(cond26).length === 0,
    `IH held (${ihHeld.holdKind}) and cleared again at sequence ${ihCleared.lastSequence}; a Viewer's hold ${said(viewerHold.r)}; ${Object.entries(illegal26.r).map(([k, r]) => `${k}: ${said(r)}`).join('; ')}; CLEAR judges release, lineage and route afresh: ${Object.entries(clear26.r).map(([k, r]) => `${k} ${r}`).join(', ')}${notMetText(notMet(cond26))}`,
  )
  const icCancelled = must('IC cancel', await intentEvent(IC.intentId, eventOn(IC.intent, 'CANCEL_INTENT', 'REQUEST_WITHDRAWN')))
  const after27 = await during(async () => ({
    'registered again': await registerHttp(IC), 'registered again by another member': await registerHttp(IC, SYN_KEY, OG.who), 'clear': await intentEvent(IC.intentId, eventOn(icCancelled, 'CLEAR_INTERNAL_HOLD')),
    'hold': await intentEvent(IC.intentId, eventOn(icCancelled, 'PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW')), 'cancel twice': await intentEvent(IC.intentId, eventOn(icCancelled, 'CANCEL_INTENT', 'REQUEST_WITHDRAWN')), 'attempt': await prepareHttp(IC),
  }))
  const [again27, again27b, clear27, hold27, cancel27, attempt27] = Object.values(after27.r)
  const icRead = await intentRead(IC.intentId)
  check(
    'T027',
    'Cancellation terminal; cancelled key never silently restaged',
    icCancelled.disposition === 'CANCELLED' && [again27, again27b].every((r) => refused(r, 409, 'CLAIMS_EXCHANGE_OUTBOX_KEY_CONFLICT')) && [clear27, hold27, cancel27].every((r) => refused(r, 409, T_REFUSED)) && refused(attempt27, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'INTENT_NOT_STAGED') &&
      after27.still && stable(icRead.body) === stable(icCancelled) && (await rowsOf(INTENTS, 'submission_id = $1::uuid', IC.submissionId)).length === 1,
    `IC is ${icCancelled.disposition}; ${Object.entries(after27.r).map(([k, r]) => `${k}: ${said(r)}`).join('; ')}; it still reads ${icRead.body?.disposition}, one intent row, nothing written`,
  )
  const before28 = await countsOf('A9.5')
  const burst28 = await Promise.all(Array.from({ length: 20 }, () => registerHttp(CK)))
  const after28 = await countsOf('A9.5')
  const ckIntents = await rowsOf(INTENTS, 'submission_id = $1::uuid', CK.submissionId)
  const ckEvents = ckIntents.length === 1 ? await childRows(W5, ckIntents[0].id) : []
  const statuses28 = [201, 200].map((s) => burst28.filter((r) => r.status === s).length)
  check(
    'T028',
    '20-way same-key race creates one durable intent/REGISTER',
    same(statuses28, [1, 19]) && new Set(burst28.map((r) => r.body?.intentId)).size === 1 && ckIntents.length === 1 && burst28[0].body?.intentId === ckIntents[0].id && same(ckEvents.map((e) => e.event_code), ['REGISTER_INTENT']) && grew(before28, after28, [1, 1, 1]),
    `20 simultaneous registrations of CK: ${statuses28[0]}×201 and ${statuses28[1]}×200, all naming ${new Set(burst28.map((r) => r.body?.intentId)).size} intent; the tables grew by ${after28.map((n, i) => n - before28[i]).join('/')} (intent/event/journal)`,
  )
  // Tries that change nothing, that change something, and that remove rows, on the application login (which development
  // runs as a superuser) and on the writer login. Each is rolled back even if it were accepted.
  const rewriteTries = async (w: Writer, parentId: string) => {
    const statements = {
      'no-op UPDATE': `UPDATE ${w.parent} SET id = id WHERE id = '${parentId}'::uuid`, 'no-op UPDATE of the event': `UPDATE ${w.child} SET id = id WHERE ${w.link} = '${parentId}'::uuid`,
      UPDATE: `UPDATE ${w.child} SET organization_id = '${MISSING}'::uuid WHERE ${w.link} = '${parentId}'::uuid`, 'DELETE of the event': `DELETE FROM ${w.child} WHERE ${w.link} = '${parentId}'::uuid`, DELETE: `DELETE FROM ${w.parent} WHERE id = '${parentId}'::uuid`,
      TRUNCATE: `TRUNCATE ${w.parent} CASCADE`, 'TRUNCATE of the events': `TRUNCATE ${w.child}`,
    }
    const accepted: string[] = []
    for (const [what, sql] of Object.entries(statements)) {
      const byApp = await directOn(prisma, (tx) => tx.$executeRawUnsafe(sql))
      const byWriter = await directOn(w.client(), (tx) => tx.$executeRawUnsafe(sql))
      if (!/is append-only: (UPDATE|DELETE|TRUNCATE) is not permitted/.test(byApp)) accepted.push(`application login ${what}: ${byApp.slice(0, 80) || 'ACCEPTED'}`)
      if (!/permission denied/.test(byWriter)) accepted.push(`writer login ${what}: ${byWriter.slice(0, 80) || 'ACCEPTED'}`)
    }
    return { tries: Object.keys(statements), accepted }
  }
  const tries29 = await during(() => rewriteTries(W5, IH.intentId))
  check(
    'T029',
    'Outbox SQL protects UPDATE, DELETE and TRUNCATE including no-op',
    tries29.r.accepted.length === 0 && tries29.still,
    `${tries29.r.tries.join(', ')} on IH's intent and events: the triggers refuse each to the application login (append-only) and the missing privilege refuses each to the writer login${tries29.r.accepted.length ? ` — NOT REFUSED: ${tries29.r.accepted.join('; ')}` : ''}; both tables and the journal are unchanged`,
  )
  // The owner's own administrator script, once as a deployment runs it and once with the flag for a superuser application
  // login. The strict form must fail on exactly that one line in development and CI: the boundary is not claimed there.
  const verifyWriter = (w: Writer) => {
    const strict = run(`node --env-file=.env ${w.script} verify`)
    const flagged = run(`node --env-file=.env ${w.script} verify --allow-superuser-app-login`)
    const linesOf = (output: string, word: string) => output.split(/\r?\n/).filter((l) => new RegExp(`-writer\\] ${word}\\b`).test(l))
    return { strict: strict.ok, strictFails: linesOf(strict.output, 'FAIL'), flagged: flagged.ok, flaggedFails: linesOf(flagged.output, 'FAIL'), passes: linesOf(flagged.output, 'PASS').length }
  }
  const [appLogin] = await prisma.$queryRawUnsafe<{ s: boolean }[]>('SELECT rolsuper AS s FROM pg_roles WHERE rolname = session_user')
  const writerIsProved = async (w: Writer, parentId: string) => {
    const v = verifyWriter(w)
    const [login] = await w.client().$queryRawUnsafe<{ u: string; s: boolean }[]>('SELECT session_user::text AS u, rolsuper AS s FROM pg_roles WHERE rolname = session_user')
    const [row] = await rowsOf(w.parent, 'id = $1::uuid', parentId)
    const byApp = await directOn(prisma, (tx) => insertRow(tx, w.parent, { ...row, id: randomUUID() }))
    const met = {
      'the application login cannot insert': /_boundary: only the /.test(byApp),
      'the writer login is no superuser': login.u === w.role && login.s === false,
      'the owner’s verification passes with the development flag': v.flagged && v.flaggedFails.length === 0 && v.passes > 0,
      'and without it says what is not established': appLogin.s ? !v.strict && v.strictFails.length === 1 && /SUPERUSER/i.test(v.strictFails[0]) : v.strict && v.strictFails.length === 0,
    }
    return { met, passes: v.passes, strict: v.strictFails.length, refusal: guardOf(byApp) }
  }
  const writer30 = await during(() => writerIsProved(W5, IH.intentId))
  const outboxDoc = committedText(ownerOf('A9.5').register).replace(/\s+/g, ' ')
  const cond30 = {
    ...writer30.r.met,
    'nothing was written': writer30.still,
    'the owner’s register keeps the risk open': outboxDoc.includes('## Residual R-A95-1 (disclosed)') && outboxDoc.includes('**Status: OPEN**'),
    'the phase register does too': registerFlat.includes(RISK_LINE),
  }
  check(
    'T030',
    'Dedicated writer proof and residual R-A95-1 disclosed',
    notMet(cond30).length === 0,
    `an insert by the application login is refused (${writer30.r.refusal}); ${W5.role} is a login of its own without superuser rights; the owner's verification passes ${writer30.r.passes} points with the development flag and without it fails ${writer30.r.strict} (${appLogin.s ? 'the application login here is a superuser, so this run proves no production boundary' : 'no superuser login here'}); R-A95-1 stays OPEN in the A9.5 register and in this phase's${notMetText(notMet(cond30))}`,
  )

  // ---------------------------------------------------------------- 04: synthetic attempt (T031–T040)
  section('04 Synthetic attempt: one attempt per intent, every fact judged again before BEGIN, BEGIN committed before the in-process port is called, and everything uncertain after it left uncertain')
  const eventCodes = (view: any) => (view?.events ?? []).map((e: any) => e.eventCode)
  const beginBody = (a: { view: any }, fixtureId: string = OBSERVED) => ({ priorEventId: a.view.lastEventId, fixtureId })
  const agAgain = await during(async () => [await prepareHttp(AG), await prepareHttp(AG, TB.who)])
  const [agRow] = await rowsOf(ATTEMPTS, 'id = $1::uuid', AG.attemptId)
  const secondAttempt = await directOn(prisma, async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL ROLE ${W6.role}`)
    await insertRow(tx, ATTEMPTS, { ...agRow, id: randomUUID() })
  })
  const attemptKey = await indexDef('claims_exchange_transport_attempts_outbox_intent_id_key')
  const doubled = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM (SELECT outbox_intent_id FROM ${ATTEMPTS} GROUP BY 1 HAVING count(*) > 1) d`)
  check(
    'T031',
    'One attempt per exact A9.5 intent, verified by SQL unique key',
    agAgain.r.every((r) => r.status === 200 && r.body?.attemptId === AG.attemptId && stable(r.body) === stable(AG.view)) && agAgain.still && AG.view.outboxIntentId === AG.intentId && /outbox_intent_id_key/.test(secondAttempt) && /CREATE UNIQUE INDEX .*\(outbox_intent_id\)/.test(attemptKey) && doubled[0].n === 0,
    `preparing AG's intent again answers ${agAgain.r.map((r) => r.status).join('/')} with the same attempt; a second row with the exact facts, on the writer role, is refused by ${guardOf(secondAttempt)}; intents with two attempts in the table: ${doubled[0].n}`,
  )
  // A6.7's stored bytes and the attempt's own pins, changed with the triggers off and judged by A9.6's read-only BEGIN
  // decision; every plant is rolled back.
  const verdictOf = (r: string | { ok: boolean; code?: string; reason?: string; check?: string | null }) => (typeof r === 'string' ? r : r.ok ? 'ADMITTED' : `${r.code}/${r.reason ?? r.check ?? ''}`)
  const judgeBegin = async (a: Fixture, statements: Array<[string, ...unknown[]]>) => verdictOf(await judgedOn(statements, (tx) => evaluateInvocationOf(a.attemptId, beginBody(a), TA.id, tx)))
  const NOT_ELIGIBLE = (reason: string) => `CLAIMS_TRANSPORT_NOT_ELIGIBLE/${reason}`
  const arBytes = Buffer.from((await freezeRow(AR.submissionId)).bytes)
  const flipped = Buffer.from(arBytes)
  flipped[Math.floor(flipped.length / 2)] ^= 1
  const longer = Buffer.concat([arBytes, Buffer.from(' ')])
  const plant32 = await during(async () => ({
    'the true bytes': await judgeBegin(AR, []),
    'one byte changed, digest matching': await judgeBegin(AR, [['UPDATE claim_freezes SET canonical_payload_bytes = $1, payload_sha256 = $2 WHERE id = $3::uuid', flipped, sha256Of(flipped), AR.submissionId]]),
    'one byte changed, digest not': await judgeBegin(AR, [['UPDATE claim_freezes SET canonical_payload_bytes = $1 WHERE id = $2::uuid', flipped, AR.submissionId]]),
    'one byte longer': await judgeBegin(AR, [['UPDATE claim_freezes SET canonical_payload_bytes = $1, payload_sha256 = $2 WHERE id = $3::uuid', longer, sha256Of(longer), AR.submissionId]]),
    'another pinned length': await judgeBegin(AR, [[`UPDATE ${ATTEMPTS} SET prepared_bytes_length = prepared_bytes_length + 1 WHERE id = $1::uuid`, AR.attemptId]]),
    'another pinned seal': await judgeBegin(AR, [[`UPDATE ${ATTEMPTS} SET package_seal_sha256 = $2 WHERE id = $1::uuid`, AR.attemptId, '0'.repeat(64)]]),
  }))
  const bytesChanged = NOT_ELIGIBLE('FROZEN_BYTES_CHANGED')
  check(
    'T032',
    'Before BEGIN, revalidate frozen bytes, digest, seal and exact length',
    same(plant32.r, { 'the true bytes': 'ADMITTED', 'one byte changed, digest matching': bytesChanged, 'one byte changed, digest not': bytesChanged, 'one byte longer': bytesChanged, 'another pinned length': bytesChanged, 'another pinned seal': NOT_ELIGIBLE('SEAL_CHANGED') }) &&
      plant32.still && AR.view.preparedBytesLength === arBytes.length && AR.view.preparedBytesSha256 === sha256Of(arBytes),
    `AR pins ${arBytes.length} bytes with their SHA-256; ${Object.entries(plant32.r).map(([k, r]) => `${k}: ${r}`).join('; ')} (planted, rolled back)`,
  )
  const alBefore = await judgeBegin(AL, [])
  const amBefore = await judgeBegin(AM, [])
  await releaseAgain(AL)
  const amCorrected = await correct(AM)
  const begin33 = await during(async () => ({ AL: await invokeHttp(AL), AM: await invokeHttp(AM) }))
  const states33 = [await attemptRead(AL.attemptId), await attemptRead(AM.attemptId)]
  check(
    'T033',
    'Before BEGIN, revalidate A6.8 release and A6.9 lineage',
    alBefore === 'ADMITTED' && amBefore === 'ADMITTED' && refused(begin33.r.AL, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'RELEASE_CHANGED') && refused(begin33.r.AM, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'CORRECTION_CHANGED') && begin33.still && states33.every((r) => r.body?.state === 'PREPARED'),
    `both would have begun (${alBefore}, ${amBefore}); after AL's release was held and given again its BEGIN answers ${said(begin33.r.AL)}, and after AM's Claim was corrected ${said(begin33.r.AM)}; both attempts stay PREPARED and nothing was written`,
  )
  const ahHeld = must('AH hold', await intentEvent(AH.intentId, eventOn(AH.intent, 'PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW')))
  const ahBegin = await during(() => invokeHttp(AH))
  must('AH clear', await intentEvent(AH.intentId, eventOn(ahHeld, 'CLEAR_INTERNAL_HOLD')))
  const ahAfter = await judgeBegin(AH, [])
  const crgPlant = await judgeBegin(AH, [[`UPDATE ${ATTEMPTS} SET crg_coding_status = 'VERIFIED_AS_RECORDED' WHERE id = $1::uuid`, AH.attemptId]])
  const cond34 = {
    'a suspended profile': refused(ayBegin.r, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'ROUTE_NOT_CANDIDATE') && ayBegin.still,
    'a changed coding status': crgPlant === NOT_ELIGIBLE('CODING_STATUS_CHANGED') && AH.view.crgCodingStatus === 'LEGACY_UNVERIFIED',
    'a held intent': refused(ahBegin.r, 409, 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', 'INTENT_NOT_STAGED') && ahBegin.still,
    'the control': ahAfter === 'ADMITTED',
  }
  check(
    'T034',
    'Before BEGIN, revalidate A9.2 profile and CRG facts',
    notMet(cond34).length === 0,
    `with its configuration suspended AY's BEGIN answers ${said(ayBegin.r)}; AH pins the coding status ${AH.view.crgCodingStatus}, and with another one planted it is ${crgPlant}; while A9.5 held its intent ${said(ahBegin.r)}, after the hold was cleared ${ahAfter}${notMetText(notMet(cond34))}`,
  )
  const PROBES35 = ['claim_locked', 'facility_locked', 'inserted_begin', 'audited', 'committed_begin', 'before_invoke', 'before_outcome', 'claim_locked', 'facility_locked', 'inserted_outcome', 'audited', 'committed_outcome'].map((p) => `claimsTransport.${p}`)
  const order35 = recordProbes([...new Set(PROBES35)])
  let seenAtInvoke: string[] = []
  setConcurrencyProbe('claimsTransport.before_invoke', async () => {
    order35.push('claimsTransport.before_invoke')
    seenAtInvoke = (await childRows(W6, AR.attemptId)).map((e) => e.event_code)
  })
  const r35 = await invokeSyntheticAttemptDetail(AR.attemptId, beginBody(AR), TA.id)
  clearConcurrencyProbes()
  check(
    'T035',
    'Durable BEGIN committed before any in-process invocation',
    r35.ok && r35.value.attempt.state === 'SYNTHETIC_OBSERVED' && same(order35, PROBES35) && same(seenAtInvoke, ['CREATE_ATTEMPT', 'BEGIN_INVOCATION']),
    `AR's invocation passed ${order35.map((p) => p.replace('claimsTransport.', '')).join(' → ')}; when the port was about to be called, another connection already read ${seenAtInvoke.join(', ')}`,
  )
  const crash36 = crashChild('claimsTransport.before_invoke', 'src/modules/claims-exchange-transport/transport.service.ts', `invokeSyntheticAttempt(${JSON.stringify(AK.attemptId)}, ${JSON.stringify(beginBody(AK))}, ${JSON.stringify(TA.id)})`)
  const akRead = await attemptRead(AK.attemptId)
  const auRead = await attemptRead(AU.attemptId)
  const atEvents = AT.view.events
  const cond36 = {
    'the crash happened after BEGIN': crash36.crashed && same(eventCodes(akRead.body), ['CREATE_ATTEMPT', 'BEGIN_INVOCATION']),
    'it is unknown': akRead.body?.state === 'INVOCATION_UNKNOWN' && auRead.body?.state === 'INVOCATION_UNKNOWN' && same(eventCodes(auRead.body), ['CREATE_ATTEMPT', 'BEGIN_INVOCATION']),
    'a timeout is referred, not answered': AT.view.state === 'REFERRED_UNRESOLVED' && atEvents[2]?.eventCode === 'REFER_TO_A9_8' && atEvents[2]?.reasonCode === 'SYNTHETIC_TIMEOUT' && atEvents[2]?.observedSha256 === null,
    'nothing says not sent': !/NOT_SENT|FAILED|DELIVERED/.test(JSON.stringify([akRead.body, auRead.body, AT.view])),
  }
  check(
    'T036',
    'Crash/timeout after BEGIN remains INVOCATION_UNKNOWN',
    notMet(cond36).length === 0,
    `a process that stopped after AK's BEGIN (exit ${crash36.status}) left it ${akRead.body?.state}, and AU's aborted invocation ${auRead.body?.state}, each with BEGIN as its last event; AT's timeout keeps the outcome unknown and refers it to A9.8 (${AT.view.state}, ${atEvents[2]?.reasonCode}); none says that nothing was sent${notMetText(notMet(cond36))}`,
  )
  const before37 = await countsOf('A9.6')
  const lostA = failOnce('claimsTransport.committed_prepare', LOST)
  const ip37 = await prepareSyntheticAttemptDetail(IP.intentId, {}, TA.id)
  const lostB = failOnce('claimsTransport.audited', LOST)
  const iq37 = await prepareSyntheticAttemptDetail(IQ.intentId, {}, TA.id)
  const middle37 = await countsOf('A9.6')
  const lostC = failOnce('claimsTransport.committed_begin', LOST)
  const port37 = countAt('claimsTransport.before_invoke')
  const aj37 = await invokeSyntheticAttemptDetail(AJ.attemptId, beginBody(AJ), TA.id)
  clearConcurrencyProbes()
  const after37 = await countsOf('A9.6')
  const ajRead = await attemptRead(AJ.attemptId)
  const ipRows = await rowsOf(ATTEMPTS, 'outbox_intent_id = $1::uuid', IP.intentId)
  const cond37 = {
    'each fault was reached once': lostA.reached === 1 && lostB.reached === 1 && lostC.reached === 1,
    'a recorded preparation is found by its key': ip37.ok && ipRows.length === 1 && ip37.value.attempt.attemptId === ipRows[0].id && grew(before37, middle37, [1, 1, 1]),
    'an unrecorded one is not claimed': outcomeOf(iq37) === 'CLAIMS_TRANSPORT_CONFLICT/UNKNOWN_OUTCOME' && (await rowsOf(ATTEMPTS, 'outbox_intent_id = $1::uuid', IQ.intentId)).length === 0,
    'a BEGIN of unknown outcome invokes nothing': outcomeOf(aj37) === 'CLAIMS_TRANSPORT_CONFLICT/UNKNOWN_OUTCOME' && port37.reached === 0 && ajRead.body?.state === 'INVOCATION_UNKNOWN' && grew(middle37, after37, [0, 1, 1]),
  }
  check(
    'T037',
    'Unknown database COMMIT reconciled by exact attempt/event key',
    notMet(cond37).length === 0,
    `the connection lost after IP's commit: the exact event was found and its attempt answered (${outcomeOf(ip37)}), one row; lost before IQ's commit: ${outcomeOf(iq37)}, no row; lost after AJ's BEGIN: ${outcomeOf(aj37)}, the port called ${port37.reached} times, and AJ reads ${ajRead.body?.state}${notMetText(notMet(cond37))}`,
  )
  const fail38 = failEveryTime('claimsTransport.inserted_outcome', DEADLOCK)
  const port38 = countAt('claimsTransport.before_invoke')
  const ai38 = await invokeSyntheticAttemptDetail(AI.attemptId, beginBody(AI), TA.id)
  clearConcurrencyProbes()
  const settled38 = await stateOf(['A9.6'])
  await pause(2000)
  const quiet38 = same(await stateOf(['A9.6']), settled38)
  const aiRead = await attemptRead(AI.attemptId)
  const again38 = await during(async () => ({
    'AI naming its BEGIN': await invokeHttp({ attemptId: AI.attemptId, view: aiRead.body }), 'AI naming its CREATE': await invokeHttp(AI), 'AJ naming its BEGIN': await invokeHttp({ attemptId: AJ.attemptId, view: ajRead.body }), 'AU again': await invokeHttp(AU),
  }))
  const [aiBegin, aiCreate, ajBegin, auTwice] = Object.values(again38.r)
  const aiPrepared = await during(() => prepareHttp(AI))
  const cond38 = {
    'the outcome could not be recorded': outcomeOf(ai38) === 'CLAIMS_TRANSPORT_CONFLICT/RETRIES' && fail38.reached === 3,
    'the port was called once': port38.reached === 1,
    'nothing happened by itself': quiet38 && aiRead.body?.state === 'INVOCATION_UNKNOWN' && aiRead.body?.events?.length === 2,
    'no second BEGIN': [aiBegin, ajBegin, auTwice].every((r) => refused(r, 409, 'CLAIMS_TRANSPORT_TRANSITION_REFUSED')) && refused(aiCreate, 409, 'CLAIMS_TRANSPORT_PREDECESSOR_MISMATCH') && again38.still,
    'no second attempt': aiPrepared.r.status === 200 && aiPrepared.r.body?.attemptId === AI.attemptId && aiPrepared.r.body?.state === 'INVOCATION_UNKNOWN' && aiPrepared.still,
  }
  check(
    'T038',
    'No automatic second attempt after uncertain invocation',
    notMet(cond38).length === 0,
    `AI's outcome met a deadlock on all ${fail38.reached} bounded tries (${outcomeOf(ai38)}) while the port was called ${port38.reached} time(s); two seconds later nothing more was written; ${Object.entries(again38.r).map(([k, r]) => `${k}: ${said(r)}`).join('; ')}; preparing AI's intent again returns the same unknown attempt (${aiPrepared.r.status})${notMetText(notMet(cond38))}`,
  )
  const agRead = await attemptRead(AG.attemptId)
  const agLast = agRead.body?.events?.[2]
  const expectedDigest = sha256Of(Buffer.from([TRANSPORT_CONTRACT, OBSERVED, AG.attemptId, AG.view.preparedBytesSha256, String(AG.view.preparedBytesLength)].join('\n')))
  const ACK = /acknowledg|accept|adjudicat|paid|approved|settle|delivered|"sent/i
  check(
    'T039',
    'Synthetic observed digest is not payer acknowledgement',
    agRead.body?.state === 'SYNTHETIC_OBSERVED' && agLast?.eventCode === 'RECORD_SYNTHETIC_OBSERVATION' && agLast.syntheticFixtureId === OBSERVED && agLast.observedSha256 === expectedDigest && agRead.body.externalReceiptStatus === 'NOT_ESTABLISHED' &&
      !ACK.test(JSON.stringify(agRead.body)),
    `AG is ${agRead.body?.state}: its digest is the SHA-256, computed again here, of the contract, the fixture id and AG's own pinned bytes — nothing an outside party answered; externalReceiptStatus ${agRead.body?.externalReceiptStatus}, and no word of an acknowledgement, acceptance or payment in the view`,
  )
  const reads40 = await Promise.all(Object.values(attempts).map((a) => attemptRead(a.attemptId, a.tenant.transport)))
  const bodies40 = phaseBodies.filter((b) => b.body && typeof b.body === 'object' && 'preparedBytesSha256' in b.body)
  const columns40 = (await prisma.$queryRawUnsafe<{ c: string }[]>(`SELECT column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1::text[]) AND column_name ~ 'external|transaction|authorized|receipt|endpoint|url'`, [ATTEMPTS, TEVENTS])).map((r) => r.c)
  const mapped40 = await rowsOf(ATTEMPTS, `mapping_contract IS NOT NULL OR mapping_digest IS NOT NULL OR route_type <> $1 OR environment <> 'SYNTHETIC'`, SYNTHETIC_ROUTE)
  const wrong40 = [...reads40.map((r) => r.body), ...bodies40.map((b) => b.body)].filter((b) => !(b && 'externalTransactionId' in b && b.externalTransactionId === null && b.transportAuthorized === false && b.externalReceiptStatus === 'NOT_ESTABLISHED'))
  check(
    'T040',
    'All attempts carry null external ID and transportAuthorized=false',
    reads40.every((r) => r.status === 200) && wrong40.length === 0 && bodies40.length >= reads40.length && columns40.length === 0 && mapped40.length === 0,
    `${reads40.length} attempts read and all ${bodies40.length} attempt answers of this run carry externalTransactionId null, transportAuthorized false and externalReceiptStatus NOT_ESTABLISHED${wrong40.length ? ` — ${wrong40.length} DO NOT` : ''}; the two tables have no column for an external id, receipt, endpoint or authorization${columns40.length ? ` — FOUND ${columns40.join(', ')}` : ''}; attempts with a mapping or on another route: ${mapped40.length}`,
  )

  // ---------------------------------------------------------------- 05: inbound evidence (T041–T050)
  section('05 Inbound evidence: a source of its own, pinned bytes only, a closed marker list, a controlled vocabulary, quarantine without a guessed link, and one unchangeable record for every admitted envelope')
  const outcomeText = (r: { ok: boolean; code?: string }) => (r.ok ? 'ADMITTED' : String(r.code))
  const evidenceOf = (r: Awaited<ReturnType<typeof ingest>>, what: string) => {
    if (!r.ok) throw new Error(`fixture evidence ${what}: ${r.code}`)
    return r.value.evidence
  }
  const runInbound = () => rowsOf(INBOUND, 'recorded_by_user_id = ANY($1::uuid[])', [IA.id, O.id])
  const before41 = await runInbound()
  const route41 = await during(async () => ({ list: await get(signalsPath(AG.attemptId), IA.who), post: await post(signalsPath(AG.attemptId), { signal: 'RECEIPT_OBSERVED' }, IA.who) }))
  const transportImports = importsOf(committedProductionCodeOf([ownerOf('A9.6').dir]).code)
  const first41 = evidenceOf(await ingest('S10-RECEIPT', AG.attemptId), 'AG first')
  const after41 = await runInbound()
  const cond41 = {
    'AG was observed and nothing was ingested': AG.view.state === 'SYNTHETIC_OBSERVED' && before41.length === 0 && route41.r.list.status === 200 && same(route41.r.list.body.items, []),
    'no route ingests': route41.r.post.status === 404 && route41.still,
    'A9.6 knows no inbound module': !transportImports.some((s) => /inbound/.test(s)),
    'only the trusted call records': after41.length === 1 && after41[0].id === first41.envelopeId && first41.correlation === 'BOUND' && first41.attemptId === AG.attemptId,
  }
  check(
    'T041',
    'Separate trusted synthetic ingress required; A9.6 observation does not ingest',
    notMet(cond41).length === 0,
    `after ${Object.keys(attempts).length} attempts and their synthetic observations this run held ${before41.length} inbound records; AG's list was empty and posting a signal to it answers ${route41.r.post.status}; A9.6 imports no inbound module; the trusted synthetic call then recorded exactly one envelope for AG${notMetText(notMet(cond41))}`,
  )
  const receipt = envelopeFromTemplate('S01-RECEIPT', AG.attemptId)
  const altered = Uint8Array.from(receipt)
  altered[altered.length - 3] ^= 1
  const pinned42 = await during(async () => ({
    'another source': outcomeText(await ingest('S01-RECEIPT', AG.attemptId, { fixtureSourceId: 'SBN-SYN-INBOUND-02' })),
    'another manifest': outcomeText(await ingest('S01-RECEIPT', AG.attemptId, { sourceManifestSha256: 'a'.repeat(64) })),
    'gzip encoding': outcomeText(await ingest('S01-RECEIPT', AG.attemptId, { contentEncoding: 'gzip' as never })),
    'no byte': outcomeText(await ingest('S01-RECEIPT', AG.attemptId, { envelopeBytes: new Uint8Array(0) })),
    '8193 bytes': outcomeText(await ingest('S01-RECEIPT', AG.attemptId, { envelopeBytes: new Uint8Array(8193).fill(0x20) })),
    'one byte altered': outcomeText(await ingest('S01-RECEIPT', AG.attemptId, { envelopeBytes: altered })),
    'another format literal': outcomeText(await ingest('T017-WRONG-FORMAT', AG.attemptId)),
  }))
  const largest = envelopeFromTemplate('T022-MAX-BOUNDARY', AO.attemptId)
  const largestDto = evidenceOf(await ingest('T022-MAX-BOUNDARY', AO.attemptId), 'AO largest')
  const [largestRow] = await rowsOf(INBOUND, 'id = $1::uuid', largestDto.envelopeId)
  check(
    'T042',
    'Pinned source/manifest, identity encoding and 8192-byte bound enforced',
    Object.values(pinned42.r).every((v) => v === 'CLAIMS_INBOUND_SOURCE_REFUSED') && pinned42.still && largest.length === 8192 && largestDto.correlation === 'BOUND' && largestDto.envelopeSha256 === sha256Of(largest) && largestRow.content_encoding === 'identity' &&
      largestRow.fixture_manifest_sha256 === INBOUND_MANIFEST,
    `${Object.entries(pinned42.r).map(([k, v]) => `${k}: ${v}`).join('; ')}, none leaving a row; an envelope of exactly ${largest.length} bytes is admitted with the pinned manifest and identity encoding`,
  )
  const MARKERS_REFUSED = ['T028-CASE-000', 'T028-CASE-1000', 'T028-LOWER-CASE', 'T028-TRAILING-SPACE', 'T028-SHORT', 'T028-EMIRATES-ID-LIKE', 'T028-POLICY-REF', 'T028-MEMBER-REF', 'T028-AUTHORIZATION-REF']
  const markers43 = await during(async () => {
    const answers: string[] = []
    for (const id of MARKERS_REFUSED) answers.push(outcomeText(await ingest(id, AO.attemptId)))
    return answers
  })
  const markersIn = [evidenceOf(await ingest('T028-CASE-500', AO.attemptId), 'CASE-500'), evidenceOf(await ingest('T028-CASE-999', AO.attemptId), 'CASE-999')]
  const LOOKALIKES = ['784-0000-0000000-0', 'POL-000001', 'MEM-000001', 'PA-0000-0001']
  const [leaked43] = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT (SELECT count(*) FROM ${INBOUND} e, unnest($1::text[]) m WHERE position(convert_to(m, 'UTF8') IN e.envelope_bytes) > 0)::int + (SELECT count(*) FROM audit_events a, unnest($1::text[]) m WHERE a.action_code = $2 AND position(m IN a::text) > 0)::int AS n`, LOOKALIKES, JOURNAL['A9.7'])
  check(
    'T043',
    'Closed marker list rejects synthetic PHI-shaped references',
    markers43.r.every((v) => v === 'CLAIMS_INBOUND_SOURCE_REFUSED') && markers43.still && markersIn.every((e) => e.correlation === 'BOUND') && leaked43.n === 0,
    `${MARKERS_REFUSED.length} pinned envelopes whose marker is outside CASE-001…CASE-999, four of them shaped like an identity, policy, member or authorization number, are each refused (${[...new Set(markers43.r)].join(', ')}) and leave no row; CASE-500 and CASE-999 are admitted; look-alike values found in A9.7's bytes or journal: ${leaked43.n}`,
  )
  const VOCABULARY = { 'S01-RECEIPT': 'RECEIPT_OBSERVED', 'S02-REJECT-FORMAT': 'FORMAT_REJECTION_OBSERVED', 'S03-REJECT-BUSINESS': 'BUSINESS_REJECTION_OBSERVED', 'S04-PENDING': 'PROCESSING_PENDING_OBSERVED' }
  const mapped44: Record<string, any> = {}
  for (const template of Object.keys(VOCABULARY)) mapped44[template] = await bound(template, AQ)
  const statusWords = ['externalReceiptAuthority', 'claimAdjudication', 'paymentStatus']
  check(
    'T044',
    'BOUND known signal maps to exact controlled vocabulary',
    same(Object.fromEntries(Object.entries(mapped44).map(([k, e]) => [k, e.signal])), VOCABULARY) && Object.values(mapped44).every((e) => e.signalReason === null && e.quarantineReason === null && e.sourceAuthority === 'CONTROLLED_SYNTHETIC' && e.transportAuthorized === false && statusWords.every((w) => e[w] === 'NOT_ESTABLISHED')),
    `${Object.entries(mapped44).map(([k, e]) => `${k} → ${e.signal}`).join(', ')}; each without a reason, from CONTROLLED_SYNTHETIC, with receipt authority, adjudication and payment NOT_ESTABLISHED`,
  )
  const unknown45 = [await bound('S05-UNKNOWN-CODE', AQ), await bound('S05-UNKNOWN-CODE', AO), await bound('S05-UNKNOWN-CODE', AT)]
  const normals45 = await rowsOf(NORMS, 'envelope_id = ANY($1::uuid[])', unknown45.map((e) => e.envelopeId))
  check(
    'T045',
    'BOUND unknown code becomes UNMAPPED_SIGNAL with signal reason',
    unknown45.every((e) => e.correlation === 'BOUND' && e.signal === 'UNMAPPED_SIGNAL' && e.signalReason === 'UNMAPPED_CODE' && e.quarantineReason === null) && normals45.length === 3 && normals45.every((n) => n.normalized_signal === 'UNMAPPED_SIGNAL' && n.signal_reason === 'UNMAPPED_CODE'),
    `the unknown code for AQ, AO and AT stays ${unknown45.map((e) => `${e.correlation} ${e.signal}/${e.signalReason}`).join(', ')}: bound to its attempt, never guessed into a known word`,
  )
  const MALFORMED = ['S06-INVALID-UTF8', 'S06-NOT-JSON', 'T025-EXTRA-KEY', 'T025-NESTED', 'T025-BAD-ATTEMPT-ID']
  // A9.7's accepted matrix (its Q1): a quarantined record reads UNMAPPED_SIGNAL without a signal reason and keeps no source code.
  const malformed46: any[] = []
  for (const template of MALFORMED) malformed46.push(evidenceOf(await ingest(template, AU.attemptId), template))
  const normals46 = await rowsOf(NORMS, 'envelope_id = ANY($1::uuid[])', malformed46.map((e) => e.envelopeId))
  const auSignals = await get(signalsPath(AU.attemptId), IA.who)
  check(
    'T046',
    'Malformed trusted fixture quarantined without guessed attempt link',
    malformed46.every((e) => e.correlation === 'QUARANTINED' && e.quarantineReason === 'MALFORMED_FIXTURE' && e.attemptId === null && e.signal === 'UNMAPPED_SIGNAL' && e.signalReason === null) && normals46.length === MALFORMED.length && normals46.every((n) => n.matched_attempt_id === null && n.source_signal_code === null) &&
      auSignals.status === 200 && same(auSignals.body.items, []),
    `${MALFORMED.join(', ')} are kept as QUARANTINED/MALFORMED_FIXTURE and ${[...new Set(malformed46.map((e) => e.signal))].join('/')}, with no attempt, source code or signal reason, although two of them carry AU's id in their bytes; AU's own list stays empty`,
  )
  const anonymousDto = (e: any) => stable({ ...e, envelopeId: null, fixtureMessageId: null, envelopeSha256: null, recordedAt: null })
  const foreign47 = evidenceOf(await ingest('S01-RECEIPT', BO.attemptId), 'foreign attempt')
  const missing47 = evidenceOf(await ingest('S01-RECEIPT', MISSING), 'missing attempt')
  const reverse47 = evidenceOf(await ingest('S01-RECEIPT', AG.attemptId, {}, awayScope), 'reverse foreign')
  const reads47 = [await get(signalsPath(BO.attemptId), IA.who), await get(signalsPath(MISSING), IA.who)]
  const lists47 = await get(signalsPath(BO.attemptId), O.who)
  check(
    'T047',
    'Foreign tenant attempt indistinguishable from unknown attempt',
    foreign47.quarantineReason === 'ATTEMPT_NOT_FOUND' && foreign47.attemptId === null && anonymousDto(foreign47) === anonymousDto(missing47) && anonymousDto(reverse47) === anonymousDto(missing47) && refused(reads47[0], 404, 'NOT_FOUND') && strip(reads47[0].body) === strip(reads47[1].body) &&
      same(lists47.body?.items, []),
    `an envelope naming the other tenant's attempt, one naming no attempt and the reverse case are the same record but for their own ids (QUARANTINED/${foreign47.quarantineReason}); reading the foreign attempt's signals answers the same ${reads47[0].status} body as an unknown one, and the other tenant's list shows nothing of it`,
  )
  // Two facility quarantines that T056 and T064 read again.
  const scope47 = evidenceOf(await ingest('S01-RECEIPT', AS.attemptId), 'attempt of the second facility')
  const never47 = evidenceOf(await ingest('S01-RECEIPT', AP.attemptId), 'attempt never begun')
  const pairless = await prisma.$queryRawUnsafe<{ n: number; e: number }[]>(`SELECT count(*) FILTER (WHERE x.n <> 1)::int AS n, count(*)::int AS e FROM (SELECT e.id, count(n.id) AS n FROM ${INBOUND} e LEFT JOIN ${NORMS} n ON n.envelope_id = e.id GROUP BY e.id) x`)
  const [norm48] = await rowsOf(NORMS, 'envelope_id = $1::uuid', first41.envelopeId)
  const second48 = await directOn(prisma, async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL ROLE ${W7.role}`)
    await insertRow(tx, NORMS, { ...norm48, id: randomUUID() })
  })
  // Beside its own envelope, in one transaction, the pair guard is satisfied and the unique key alone must refuse the second.
  const [envelope48] = await rowsOf(INBOUND, 'id = $1::uuid', first41.envelopeId)
  const twice48 = await directOn(prisma, async (tx) => {
    await planting(tx, [[`DELETE FROM ${NORMS} WHERE envelope_id = $1::uuid`, first41.envelopeId], [`DELETE FROM ${INBOUND} WHERE id = $1::uuid`, first41.envelopeId]])
    await tx.$executeRawUnsafe(`SET LOCAL ROLE ${W7.role}`)
    await insertRow(tx, INBOUND, envelope48)
    await insertRow(tx, NORMS, norm48)
    await insertRow(tx, NORMS, { ...norm48, id: randomUUID() })
  })
  const alone48 = await replant(W7, first41.envelopeId, { child: null })
  const tries48 = await during(() => rewriteTries(W7, first41.envelopeId))
  const cond48 = {
    'one each in the whole table': pairless[0].n === 0 && pairless[0].e > 0,
    'a later second is refused': /claims_exchange_inbound_pair/.test(second48),
    'a second beside the first is refused': /normalizations_envelope_id_key/.test(twice48),
    'none is refused': /claims_exchange_inbound_normalization/.test(alone48),
    'neither row can be rewritten': tries48.r.accepted.length === 0 && tries48.still,
    'the two scope quarantines': scope47.quarantineReason === 'SCOPE_MISMATCH' && never47.quarantineReason === 'ATTEMPT_NOT_BEGUN' && scope47.attemptId === null && never47.attemptId === null,
  }
  check(
    'T048',
    'Every admitted envelope has one immutable normalization',
    notMet(cond48).length === 0,
    `all ${pairless[0].e} stored envelopes have exactly one normalization; a second for the same envelope is refused by ${guardOf(second48)} in a later transaction and by ${guardOf(twice48)} in the same one, an envelope without one at commit by ${guardOf(alone48)}, and ${tries48.r.tries.length} kinds of rewriting on both logins${tries48.r.accepted.length ? ` — NOT REFUSED: ${tries48.r.accepted.join('; ')}` : ''}; quarantines too: ${scope47.quarantineReason}, ${never47.quarantineReason}${notMetText(notMet(cond48))}`,
  )
  const same49 = ingressOf('S10-REJECT-FORMAT', AG.attemptId)
  const firstOf49 = await ingestSyntheticInboundFixture(same49, scopeOf())
  const later49 = await during(async () => ({
    'the same again': await ingestSyntheticInboundFixture(same49, scopeOf()),
    'other bytes': await ingestSyntheticInboundFixture({ ...same49, envelopeBytes: envelopeFromTemplate('S10-RECEIPT', AG.attemptId) }, scopeOf()),
    'another facility': await ingestSyntheticInboundFixture(same49, scopeOf(F2)),
  }))
  const [again49, other49, elsewhere49] = Object.values(later49.r)
  check(
    'T049',
    'Repeated source message/digest replays; changed digest conflicts',
    firstOf49.ok && !firstOf49.value.replayed && again49.ok && again49.value.replayed && same(again49.value.evidence, firstOf49.value.evidence) && outcomeText(other49) === 'CLAIMS_INBOUND_CONFLICT' && outcomeText(elsewhere49) === 'CLAIMS_INBOUND_CONFLICT' && later49.still,
    `the same message and bytes again return the first record (replayed ${again49.ok ? again49.value.replayed : again49.code}); the same message with other bytes: ${outcomeText(other49)}, for another facility: ${outcomeText(elsewhere49)}; nothing was written`,
  )
  const agEarlier = await rowText(INBOUND, 'id = $1::uuid', first41.envelopeId)
  const avSignals = [await bound('S11-REJECT-BUSINESS', AV), await bound('S11-RECEIPT', AV)]
  const lists50 = { AG: await get(signalsPath(AG.attemptId), IA.who), AV: await get(signalsPath(AV.attemptId), IA.who) }
  const signals50 = Object.fromEntries(Object.entries(lists50).map(([k, r]) => [k, (r.body?.items ?? []).map((i: any) => i.signal)]))
  const states50 = [await attemptRead(AG.attemptId), await attemptRead(AV.attemptId)]
  check(
    'T050',
    'Late/conflicting inbound signals remain separate immutable records',
    same(signals50, { AG: ['RECEIPT_OBSERVED', 'FORMAT_REJECTION_OBSERVED'], AV: ['BUSINESS_REJECTION_OBSERVED', 'RECEIPT_OBSERVED'] }) && new Set(Object.values(lists50).flatMap((r) => r.body.items.map((i: any) => i.envelopeId))).size === 4 &&
      same(await rowText(INBOUND, 'id = $1::uuid', first41.envelopeId), agEarlier) && avSignals.every((e) => e.correlation === 'BOUND') && stable(states50[0].body) === stable(AG.view) && stable(states50[1].body) === stable(AV.view),
    `AG keeps ${signals50.AG.join(' and ')}, AV ${signals50.AV.join(' and ')}, each in the order received and as records of their own; the earlier row did not change, none wins, and both A9.6 attempts read exactly as before`,
  )

  // ---------------------------------------------------------------- 06: reconciliation case (T051–T060)
  section('06 Reconciliation case: one case for an uncertain attempt, a checkpoint over all of its bound evidence and nothing else, every page or no digest, and a person who may close and reopen but never resend')
  const auOpened = await openCase(AU)
  const auAgain = await during(async () => ({ 'opened again': await openCase(AU), 'by another member': await openCase(AU, RB.who), 'by the outbox intent id': await openCase({ attemptId: AU.intentId }), 'read by the outbox intent id': await get(casesPath(AU.intentId), RA.who) }))
  const [again51, other51, alias51, aliasRead51] = Object.values(auAgain.r)
  const [auCaseRow] = await rowsOf(CASES, 'attempt_id = $1::uuid', AU.attemptId)
  const second51 = await directOn(prisma, async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL ROLE ${W8.role}`)
    await insertRow(tx, CASES, { ...auCaseRow, id: randomUUID() })
  })
  check(
    'T051',
    'One reconciliation case per attempt; no alias by outbox ID',
    auOpened.status === 201 && [again51, other51].every((r) => r.status === 200 && r.body?.caseId === auOpened.body.caseId) && refused(alias51, 404, 'NOT_FOUND') && refused(aliasRead51, 404, 'NOT_FOUND') && auAgain.still && /cases_attempt_id_key/.test(second51) &&
      auCaseRow.id === auOpened.body.caseId && auCaseRow.outbox_intent_id === AU.intentId,
    `AU's case is opened once (${auOpened.status}), then ${Object.entries(auAgain.r).map(([k, r]) => `${k}: ${said(r)}`).join('; ')}; a second row for the attempt is refused by ${guardOf(second51)}`,
  )
  // The checkpoint digest, worked out here from the stored rows: the fixed domain, the scope, both owners' last events and
  // the bound evidence in the order of its envelope ids. Nothing of A9.8's own code is used.
  const digestOver = async (a: Fixture, keep: (signal: string) => boolean = () => true) => {
    const [intentRow] = await rowsOf(INTENTS, 'id = $1::uuid', a.intentId)
    const lastIntentEvent = (await childRows(W5, a.intentId)).pop()
    const lastAttemptEvent = (await childRows(W6, a.attemptId)).pop()
    const evidence = await prisma.$queryRawUnsafe<{ id: string; sha: string; signal: string }[]>(
      `SELECT e.id::text AS id, e.envelope_sha256 AS sha, n.normalized_signal AS signal FROM ${NORMS} n JOIN ${INBOUND} e ON e.id = n.envelope_id WHERE n.matched_attempt_id = $1::uuid AND n.correlation = 'BOUND' ORDER BY e.id::text COLLATE "C"`, a.attemptId)
    const material = ['A9-RECON-SNAPSHOT-1', intentRow.organization_id, intentRow.facility_id, a.attemptId, a.intentId, lastIntentEvent.id, lastIntentEvent.sequence, lastAttemptEvent.id, lastAttemptEvent.sequence, evidence.filter((e) => keep(e.signal)).map((e) => [e.id, e.sha, 'BOUND', e.signal])]
    return { digest: sha256Of(Buffer.from(JSON.stringify(material))), records: evidence.length }
  }
  const auView = auOpened.body
  const auDigest = await digestOver(AU)
  check(
    'T052',
    'INVOCATION_UNKNOWN can open even with no known signal',
    auView.openReason === 'INVOCATION_UNKNOWN' && auView.caseState === 'OPEN' && auView.evidenceCategory === 'NO_BOUND_SIGNAL' && same([auView.boundSignalCount, auView.knownSignalCount, auView.unmappedBoundCount], [0, 0, 0]) && auView.sourceSnapshotSha256 === auDigest.digest && auDigest.records === 0,
    `AU has ${auDigest.records} bound records and opens as ${auView.caseState}/${auView.openReason} with ${auView.evidenceCategory}; its digest over no evidence equals the one computed here`,
  )
  const atOpened = await openCase(AT)
  const atDigest = await digestOver(AT)
  check(
    'T053',
    'REFERRED_UNRESOLVED can open with unmapped-only evidence',
    atOpened.status === 201 && atOpened.body.openReason === 'REFERRED_UNRESOLVED' && atOpened.body.evidenceCategory === 'UNMAPPED_BOUND_ONLY' && same([atOpened.body.boundSignalCount, atOpened.body.knownSignalCount, atOpened.body.unmappedBoundCount], [1, 0, 1]),
    `AT, referred after a timeout and holding one unknown code only, opens (${atOpened.status}) as ${atOpened.body?.openReason} with ${atOpened.body?.evidenceCategory}, counts ${atOpened.body?.boundSignalCount}/${atOpened.body?.knownSignalCount}/${atOpened.body?.unmappedBoundCount} (bound/known/unmapped)`,
  )
  const oneCategory = await during(() => openCase(AO))
  const mixed54 = { AG: await openCase(AG), AV: await openCase(AV) }
  const [aoSignals] = await prisma.$queryRawUnsafe<{ known: number; bound: number }[]>(`SELECT count(DISTINCT normalized_signal) FILTER (WHERE normalized_signal <> 'UNMAPPED_SIGNAL')::int AS known, count(*)::int AS bound FROM ${NORMS} WHERE matched_attempt_id = $1::uuid`, AO.attemptId)
  check(
    'T054',
    'SYNTHETIC_OBSERVED opens only for mixed known categories',
    refused(oneCategory.r, 409, 'CLAIMS_RECONCILIATION_NOT_UNCERTAIN') && oneCategory.still && aoSignals.known === 1 && aoSignals.bound === 4 && Object.values(mixed54).every((r) => r.status === 201 && r.body.openReason === 'MIXED_SYNTHETIC_SIGNALS' && r.body.evidenceCategory === 'MIXED_BOUND_SIGNALS'),
    `AO, observed with ${aoSignals.bound} records of ${aoSignals.known} known category and an unknown code, is refused (${said(oneCategory.r)}); AG and AV, observed with two known categories in either order, open as ${Object.values(mixed54).map((r) => r.body?.openReason).join(' and ')}`,
  )
  const without55 = await digestOver(AT, (signal) => signal !== 'UNMAPPED_SIGNAL')
  await bound('S05-UNKNOWN-CODE', AT)
  const atSecond = await digestOver(AT)
  const atRead = await caseRead(atOpened.body.caseId)
  const atRecorded = must('AT snapshot', await caseEvent(atRead.body, 'RECORD_SNAPSHOT'))
  check(
    'T055',
    'All bound unmapped evidence contributes to checkpoint digest',
    atOpened.body.sourceSnapshotSha256 === atDigest.digest && atDigest.digest !== without55.digest && atSecond.digest !== atDigest.digest && atRead.body?.evidenceChanged === true && atRead.body.unmappedBoundCount === 2 && atRecorded.sourceSnapshotSha256 === atSecond.digest && atRecorded.evidenceChanged === false,
    `AT's recorded digest is the one over its unknown code (${atDigest.digest.slice(0, 12)}…), not the one without it (${without55.digest.slice(0, 12)}…); a second unknown code alone set evidenceChanged ${atRead.body?.evidenceChanged}, and the next snapshot is ${atRecorded.sourceSnapshotSha256?.slice(0, 12)}…, as computed here over both`,
  )
  const queueOf = async (facilityId: string) => {
    const r = await get(`${queuePath(facilityId)}?limit=100`, RA.who)
    return r.status === 200 ? r.body : null
  }
  const quarantinesIn = async (facilityId: string) => (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${NORMS} WHERE facility_id = $1::uuid AND correlation = 'QUARANTINED'`, facilityId))[0].n
  const [queue56, stored56] = [await queueOf(FS.id), await quarantinesIn(FS.id)]
  const near56 = [evidenceOf(await ingest('T025-EXTRA-KEY', AU.attemptId), 'malformed for AU'), evidenceOf(await ingest('S01-RECEIPT', AU.attemptId, {}, scopeOf(F2)), 'AU from the second facility')]
  const auAfter = await caseRead(auView.caseId)
  const queueAfter56 = await queueOf(FS.id)
  check(
    'T056',
    'Facility quarantines excluded from attempt checkpoint digest',
    near56.every((e) => e.correlation === 'QUARANTINED' && e.attemptId === null) && auAfter.body?.evidenceChanged === false && auAfter.body.boundSignalCount === 0 && auAfter.body.sourceSnapshotSha256 === auDigest.digest && (await digestOver(AU)).digest === auDigest.digest &&
      queue56?.quarantinedEvidence?.complete === true && queue56.quarantinedEvidence.total === stored56 && queueAfter56?.quarantinedEvidence?.total === stored56 + 1,
    `two new quarantines whose bytes name AU (${near56.map((e) => e.quarantineReason).join(', ')}) leave its case at evidenceChanged ${auAfter.body?.evidenceChanged}, ${auAfter.body?.boundSignalCount} signals and the same digest; the facility queue counts them apart (${stored56} → ${queueAfter56?.quarantinedEvidence?.total} at FS)`,
  )
  // AQ holds five records already; 245 more in the same rotation make 250, fifty of each kind.
  const ROTATION = ['S01-RECEIPT', 'S02-REJECT-FORMAT', 'S03-REJECT-BUSINESS', 'S04-PENDING', 'S05-UNKNOWN-CODE']
  for (let i = 5; i < 250; i += 1) await bound(ROTATION[i % ROTATION.length], AQ)
  const pages57: any[] = []
  for (let after = ''; pages57.length < 5; ) {
    const r = await get(`${signalsPath(AQ.attemptId)}?limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`, IA.who)
    pages57.push(r.body)
    if (r.status !== 200 || r.body.nextCursor === null) break
    after = r.body.nextCursor
  }
  const aqOpened = await openCase(AQ)
  const aqDigest = await digestOver(AQ)
  const aqFirstPage = pages57[0]?.items ?? []
  const partial57 = snapshotSha256({
    organizationId: org, facilityId: FS.id, attemptId: AQ.attemptId, outboxIntentId: AQ.intentId, outboxLastEventId: AQ.intent.latestEventId, outboxLastSequence: AQ.intent.lastSequence, attemptLastEventId: AQ.view.lastEventId, attemptLastSequence: AQ.view.lastSequence,
    boundSignals: aqFirstPage.map((i: any) => ({ envelopeId: i.envelopeId, envelopeSha256: i.envelopeSha256, correlation: 'BOUND', signal: i.signal })),
  })
  check(
    'T057',
    '250 bound evidence records over three pages yield complete digest',
    same(pages57.map((p) => p?.items?.length), [100, 100, 50]) && new Set(pages57.flatMap((p) => p.items.map((i: any) => i.envelopeId))).size === 250 && aqOpened.status === 201 && same([aqOpened.body.boundSignalCount, aqOpened.body.knownSignalCount, aqOpened.body.unmappedBoundCount], [250, 200, 50]) &&
      aqDigest.records === 250 && aqOpened.body.sourceSnapshotSha256 === aqDigest.digest && partial57.ok && partial57.value !== aqDigest.digest,
    `AQ's evidence reads over pages of ${pages57.map((p) => p?.items?.length).join('/')} records; its case counts ${aqOpened.body?.boundSignalCount} bound, ${aqOpened.body?.knownSignalCount} known and ${aqOpened.body?.unmappedBoundCount} unmapped, and its digest is the one computed here over all ${aqDigest.records} rows; the first page alone would give another`,
  )
  type PageAnswer = Awaited<ReturnType<EvidencePageSource>>
  const pageOf = (items: unknown[], nextCursor: unknown = null) => ({ ok: true, value: { items, nextCursor } }) as unknown as PageAnswer
  const scripted = (answers: unknown[]): EvidencePageSource => {
    let next = 0
    return async () => answers[Math.min((next += 1) - 1, answers.length - 1)] as PageAnswer
  }
  const [p1, p2, p3] = pages57.map((p) => p?.items ?? [])
  const REFUSED_PAGE = { ok: false, code: 'VALIDATION_ERROR', message: '' }
  let endless = 0
  const pageFaults: Record<string, [() => EvidencePageSource, string]> = {
    'a refused second page': [() => scripted([pageOf(p1, 'c1'), REFUSED_PAGE]), 'EVIDENCE_INCOMPLETE/PAGE_REFUSED'],
    'an empty second page': [() => scripted([pageOf(p1, 'c1'), pageOf([])]), 'EVIDENCE_INCOMPLETE/PAGE_EMPTY'],
    'a short page that promises more': [() => scripted([pageOf(p1, 'c1'), pageOf(p3, 'c2')]), 'EVIDENCE_INCOMPLETE/PAGE_SHORT'],
    'a repeated cursor': [() => scripted([pageOf(p1, 'c1'), pageOf(p2, 'c1')]), 'EVIDENCE_INCOMPLETE/CURSOR_REPEATED'],
    'a page of 101': [() => scripted([pageOf([...p1, p2[0]])]), 'EVIDENCE_INCOMPLETE/PAGE_SHAPE'],
    'a page without a list': [() => scripted([{ ok: true, value: { items: null, nextCursor: null } }]), 'EVIDENCE_INCOMPLETE/PAGE_SHAPE'],
    'pages without end': [() => {
      endless = 0
      return async () => pageOf(p1, `c${(endless += 1)}`)
    }, 'EVIDENCE_INCOMPLETE/PAGE_LIMIT'],
  }
  // The owner's own assembly of a checkpoint over the same pages, with AQ's true attempt and intent: a refusal must come
  // back as the refusal alone, with no digest, count or record beside it.
  const owners58 = await withReadSnapshot(undefined, async (tx) => ({ attempt: await getTransportAttemptOf(AQ.attemptId, tx), intent: await getOutboxIntentOf(AQ.intentId, tx) }))
  if (!owners58.attempt.ok || !owners58.intent.ok) throw new Error("AQ's attempt or intent cannot be read")
  const [attempt58, intent58] = [owners58.attempt.value, owners58.intent.value]
  const checkpoint58 = (source: EvidencePageSource) => assembleCheckpoint(scopeOfAttempt(attempt58), attempt58, intent58, source)
  const refusedBare = (r: object) => 'ok' in r && r.ok === false && !['value', 'items', 'snapshotSha256', 'digest'].some((key) => key in r)
  const partial58: string[] = []
  const judged58: Record<string, string> = {}
  let limitFlag = false
  for (const [what, [source]] of Object.entries(pageFaults)) {
    const r = await readEveryPage(source())
    const assembled = await checkpoint58(source())
    const sameReason = !r.ok && !r.refusal.ok && !assembled.ok && assembled.code === r.refusal.code && assembled.check === r.refusal.check
    if (!refusedBare(r) || !refusedBare(assembled) || !sameReason) partial58.push(what)
    judged58[what] = r.ok ? 'ACCEPTED' : `${String(r.refusal.ok ? '' : r.refusal.code).replace('CLAIMS_RECONCILIATION_', '')}/${r.refusal.ok ? '' : r.refusal.check}`
    if (what === 'pages without end') limitFlag = !r.ok && r.limitReached
  }
  const corrupt58: Record<string, string> = {}
  for (const [what, over] of Object.entries({ 'another attempt': { attemptId: AU.attemptId }, 'a changed digest text': { envelopeSha256: 'A'.repeat(64) }, 'an unknown signal': { signal: 'PAID' }, 'a quarantined record': { correlation: 'QUARANTINED' } })) {
    const r = boundSignalsOf(AQ.attemptId, [{ ...p1[0], ...over }])
    const assembled = await checkpoint58(scripted([pageOf([{ ...p1[0], ...over }])]))
    const sameReason = !r.ok && !assembled.ok && assembled.code === r.code && assembled.check === r.check
    if (!refusedBare(r) || !refusedBare(assembled) || !sameReason) partial58.push(what)
    corrupt58[what] = r.ok ? 'ACCEPTED' : r.code
  }
  const control58 = await readEveryPage(scripted([pageOf(p1, 'c1'), pageOf(p2, 'c2'), pageOf(p3)]))
  const reader58 = await withReadSnapshot(undefined, (tx) => readEveryPage((page) => listInboundSignalsForAttemptOf(AQ.attemptId, tx, page)))
  // The bound itself: exactly 100 full pages without a further cursor are complete; a cursor on the 100th page promises a
  // 101st, which is refused without being read. The records are AQ's own, each under an envelope id of its own.
  const full58 = Array.from({ length: 10_000 }, (_, i) => ({ ...p1[i % p1.length], envelopeId: randomUUID() }))
  const bounded58 = async (pages: number) => {
    let reads = 0
    const source = (): EvidencePageSource => {
      reads = 0
      return async () => {
        reads += 1
        return pageOf(full58.slice((reads - 1) * 100, reads * 100), reads < pages ? `c${reads}` : null)
      }
    }
    const checkpoint = await checkpoint58(source())
    return { result: await readEveryPage(source()), reads, checkpoint }
  }
  const exact58 = await bounded58(100)
  const over58 = await bounded58(101)
  // Its digest, computed here independently over the same 10,000 records.
  const material58 = [
    'A9-RECON-SNAPSHOT-1', attempt58.organizationId, attempt58.facilityId, AQ.attemptId, AQ.intentId, intent58.latestEventId, intent58.lastSequence, attempt58.lastEventId, attempt58.lastSequence,
    [...full58].sort((a, b) => (a.envelopeId < b.envelopeId ? -1 : 1)).map((i) => [i.envelopeId, i.envelopeSha256, 'BOUND', i.signal]),
  ]
  const control58Checkpoint = await checkpoint58(scripted([pageOf(p1, 'c1'), pageOf(p2, 'c2'), pageOf(p3)]))
  const controlOk58 = control58Checkpoint.ok && control58Checkpoint.value.snapshotSha256 === aqDigest.digest
  const exactOk58 =
    exact58.reads === 100 && exact58.result.ok && exact58.result.items.length === 10_000 && exact58.result.items.every((item, i) => item.envelopeId === full58[i].envelopeId) &&
    exact58.checkpoint.ok && exact58.checkpoint.value.boundSignalCount === 10_000 && exact58.checkpoint.value.snapshotSha256 === sha256Of(Buffer.from(JSON.stringify(material58)))
  const overOk58 = over58.reads === 100 && !over58.result.ok && over58.result.limitReached && !over58.result.refusal.ok && over58.result.refusal.check === 'PAGE_LIMIT' && refusedBare(over58.result) && refusedBare(over58.checkpoint)
  const wrong58 = Object.entries(pageFaults).filter(([what, [, expected]]) => judged58[what] !== expected).map(([what]) => what)
  check(
    'T058',
    'Corrupt/partial page or 100-page overflow yields fail-closed refusal',
    wrong58.length === 0 && partial58.length === 0 && controlOk58 && endless === 100 && limitFlag && exactOk58 && overOk58 && Object.values(corrupt58).every((v) => v === 'CLAIMS_RECONCILIATION_INTEGRITY') && control58.ok && control58.items.length === 250 && reader58.ok && reader58.items.length === 250,
    `${Object.entries(judged58).map(([k, v]) => `${k}: ${v.split('/')[1] ?? v}`).join('; ')} (stopped after ${endless} pages); corrupt records: ${Object.entries(corrupt58).map(([k, v]) => `${k} ${v.replace('CLAIMS_RECONCILIATION_', '')}`).join(', ')}; the three true pages and the owner's own reader give all 250; exactly 100 full pages ${exactOk58 ? 'are accepted with all 10,000 records in order and the digest of them all' : 'are NOT ACCEPTED COMPLETE'}, and a 101st page is ${overOk58 ? 'refused without being read' : 'NOT REFUSED AS IT SHOULD BE'}; none of these refusals carries a digest, a count or a record${partial58.length ? ` — NOT SO: ${partial58.join(', ')}` : ''}${wrong58.length ? ` — WRONG: ${wrong58.join(', ')}` : ''}`,
  )
  const aeOpened = must('AE case', await openCase(AE))
  const openRow59 = await rowText(CEVENTS, 'case_id = $1::uuid', aeOpened.caseId)
  await bound('S07-RECEIPT', AE)
  const aeLate = (await caseRead(aeOpened.caseId)).body
  const unchanged59 = same(await rowText(CEVENTS, 'case_id = $1::uuid', aeOpened.caseId), openRow59)
  const aeRecorded = must('AE snapshot', await caseEvent(aeLate, 'RECORD_SNAPSHOT'))
  const rows59 = await childRows(W8, aeOpened.caseId)
  check(
    'T059',
    'Late evidence raises evidenceChanged without altering old events',
    aeOpened.evidenceChanged === false && aeLate.evidenceChanged === true && aeLate.lastEventId === aeOpened.lastEventId && aeLate.sourceSnapshotSha256 === aeOpened.sourceSnapshotSha256 && unchanged59 && aeRecorded.evidenceChanged === false && aeRecorded.lastSequence === 2 &&
      same((await rowText(CEVENTS, 'case_id = $1::uuid AND sequence = 1', aeOpened.caseId)), openRow59) && rows59[0].source_snapshot_sha256 !== rows59[1].source_snapshot_sha256,
    `a receipt that arrived after AE's case was opened turned evidenceChanged ${aeOpened.evidenceChanged} → ${aeLate.evidenceChanged} by reading alone: the same last event, the same recorded digest; a person's snapshot then added event ${aeRecorded.lastSequence}, and the opening event is byte for byte what it was`,
  )
  const aeClosed = must('AE close', await caseEvent(aeRecorded, 'CLOSE_UNRESOLVED', 'NO_EXTERNAL_PROOF'))
  const RETRIES = ['RETRY', 'RESEND', 'RETRY_INVOCATION', 'RESEND_CLAIM', 'REQUEST_RETRY', 'REQUEST_RESEND', 'NEW_ATTEMPT']
  const early60 = await during(async () => ({ reopen: await recordReconciliationEvent(aeOpened.caseId, { priorEventId: aeClosed.lastEventId, eventCode: 'REOPEN_NEW_EVIDENCE', reasonCode: null }, RA.id), retries: await Promise.all(RETRIES.map((code) => caseEvent(aeClosed, code))) }))
  await bound('S08-RECEIPT', AE)
  const aeQuiet = (await caseRead(aeOpened.caseId)).body
  const aeReopened = must('AE reopen', await caseEvent(aeQuiet, 'REOPEN_NEW_EVIDENCE'))
  const cond60 = {
    'closed without an outcome': aeClosed.caseState === 'CLOSED_UNRESOLVED' && aeClosed.externalOutcome === 'NOT_ESTABLISHED',
    'the same checkpoint does not reopen': outcomeOf(early60.r.reopen) === 'CLAIMS_RECONCILIATION_TRANSITION_REFUSED/SAME_CHECKPOINT',
    'nothing resends': early60.r.retries.every((r) => refused(r, 409, 'CLAIMS_RECONCILIATION_RETRY_NOT_AUTHORIZED')) && early60.still,
    'new evidence alone does not reopen': aeQuiet.caseState === 'CLOSED_UNRESOLVED' && aeQuiet.evidenceChanged === true && aeQuiet.lastEventId === aeClosed.lastEventId,
    'a person does': aeReopened.caseState === 'OPEN' && aeReopened.events[aeReopened.events.length - 1].eventCode === 'REOPEN_NEW_EVIDENCE' && aeReopened.evidenceChanged === false,
    'retryAuthorized is false in every view': phaseBodies.filter((b) => b.body && typeof b.body === 'object' && 'retryAuthorized' in b.body).every((b) => b.body.retryAuthorized === false) && aeReopened.retryAuthorized === false,
    'the attempt is untouched': (await attemptRead(AE.attemptId)).body?.lastEventId === AE.view.lastEventId,
  }
  check(
    'T060',
    'Explicit human reopen only on changed checkpoint; retryAuthorized=false',
    notMet(cond60).length === 0,
    `AE is ${aeClosed.caseState}; reopening on the same checkpoint: ${outcomeOf(early60.r.reopen)}; ${RETRIES.length} words for sending again: ${[...new Set(early60.r.retries.map(said))].join(', ')}; new evidence left it ${aeQuiet.caseState} until a member reopened it (${aeReopened.caseState}, event ${aeReopened.lastSequence}); every case view says retryAuthorized false${notMetText(notMet(cond60))}`,
  )

  // ---------------------------------------------------------------- 07: remittance source and A7 handoff (T061–T070)
  section('07 Remittance source and A7 handoff: ten registered synthetic fixtures and no upload, one exact freeze and attempt, amounts that never leave the parser, and a reference that A7 has not recorded')
  const HANDOFF_KEYS = ['contractVersion', 'claimSubmissionId', 'sourceKind', 'sourceReference', 'status', 'recordableByA99', 'externalVerified']
  const linkedOnly = (v: any, a: Fixture, reasonCode: string | null = null) =>
    v?.submissionId === a.submissionId && v.attemptId === a.attemptId && v.bindingStatus === 'SYNTHETIC_LINKED_ONLY' && v.reasonCode === reasonCode && v.handoff !== null && ['externalAuthority', 'payerAdjudication', 'paymentStatus'].every((k) => v[k] === 'NOT_ESTABLISHED') && v.paymentPostingAuthorized === false
  const unlinked = (v: any, submissionId: string, status: string, reasonCode: string) =>
    v?.submissionId === submissionId && v.attemptId === null && v.bindingStatus === status && v.reasonCode === reasonCode && v.handoff === null && ['externalAuthority', 'payerAdjudication', 'paymentStatus'].every((k) => v[k] === 'NOT_ESTABLISHED') && v.paymentPostingAuthorized === false
  const templateHere = (id: string) => fixtureRegistry.templates.find((t) => t.id === id)
  const manifestHere = sha256Of(
    Buffer.from(JSON.stringify({ sourceId: 'SBN-SYN-REMIT-01', contract: 'A9-REMIT-EVIDENCE-1', fixture: 'SBN-SYN-REMIT-1', sourceKind: 'INTERNAL_SYNTHETIC', templates: fixtureRegistry.templates.map((t) => ({ id: t.id, declaredLines: t.declaredLines, sha256: sha256Of(Buffer.from(t.text)) })) })),
  )
  const cond61 = {
    'the accepted merge': isSha(A99.merge) && treeAt(A99.merge, A99.dir) === treeAt('HEAD', A99.dir) && treeAt('HEAD', A99.dir).startsWith(A99.tree),
    'the contract literals': A99.contracts.includes('A9-REMIT-EVIDENCE-1') && A99.contracts.includes('A9-REMIT-HANDOFF-1'),
    'the manifest pin': REMIT_MANIFEST_IN_CODE === REMIT_MANIFEST && fixtureRegistry.manifestSha256 === REMIT_MANIFEST && manifestHere === REMIT_MANIFEST,
    'the main fixture’s digest': templateHere('S01-LINKED')?.sha256 === S01_LINKED_SHA && sha256Of(Buffer.from(templateHere('S01-LINKED')?.text ?? '')) === S01_LINKED_SHA,
  }
  check(
    'T061',
    'A9.9 accepted version and source manifest pinned',
    notMet(cond61).length === 0,
    `A9.9 at ${isSha(A99.merge) ? A99.merge.slice(0, 7) : A99.merge} with tree ${A99.tree} under ${A99.contracts.join(' and ')}; the manifest over ${fixtureRegistry.templates.length} fixture texts, worked out again here, is ${manifestHere.slice(0, 12)}…, the pin of its register${notMetText(notMet(cond61))}`,
  )
  const strangers = ['S01', 's01-linked', 'S01-LINKED-2', 'PAYER-ERA-1', 'S01-RECEIPT']
  const own62 = { fixtureId: 'S01-LINKED', messageId: msg('T062'), attemptId: AG.attemptId }
  const refused62 = await during(async () => {
    const answers: Record<string, Answer> = {}
    for (const id of strangers) answers[id] = await stageHttp(AG.submissionId, id, 'T062', AG.attemptId)
    for (const [k, v] of Object.entries({ sourceId: 'SBN-SYN-REMIT-02', content: templateHere('S01-LINKED')?.text, fileUrl: 'file:///remit.json', sourceSha256: S01_LINKED_SHA })) answers[`with ${k}`] = await post(stagePath(AG.submissionId), { ...own62, [k]: v }, SA.who)
    return answers
  })
  const foreignVersion = parseFixture(Buffer.from(String(templateHere('S08-UNKNOWN-VERSION')?.text)))
  check(
    'T062',
    'Only server-owned SBN-SYN-REMIT-1 fixtures admitted',
    Object.values(refused62.r).every((r) => refused(r, 400, 'VALIDATION_ERROR')) && refused62.still && fixtureRegistry.sourceId === 'SBN-SYN-REMIT-01' && foreignVersion.ok && foreignVersion.value.kind === 'UNSUPPORTED_VERSION',
    `${strangers.length} unregistered fixture ids and ${Object.keys(refused62.r).length - strangers.length} requests that bring a source, content, file or digest of their own answer ${[...new Set(Object.values(refused62.r).map(said))].join(', ')} and write nothing; the parser reads no line of another fixture version`,
  )
  const G = must('AG remittance', await stageHttp(AG.submissionId, 'S01-LINKED', 'G-MAIN', AG.attemptId))
  const other63 = {
    'another submission’s attempt': must('mismatch', await stageHttp(AG.submissionId, 'S01-LINKED', 'T063-OTHER', AU.attemptId)),
    'no such attempt': must('missing', await stageHttp(AG.submissionId, 'S01-LINKED', 'T063-MISSING', MISSING)),
    'the other tenant’s attempt': must('foreign', await stageHttp(AG.submissionId, 'S01-LINKED', 'T063-FOREIGN', BO.attemptId)),
  }
  const [mismatch63, missing63, foreign63] = Object.values(other63)
  const noFreeze63 = await during(() => stageHttp(MISSING, 'S01-LINKED', 'T063-NOFREEZE', AG.attemptId))
  const [gRow] = await rowsOf(ENVS, 'id = $1::uuid', G.envelopeId)
  const cond63 = {
    'the exact pair links': linkedOnly(G, AG) && gRow.submission_id === AG.submissionId && gRow.attempt_id === AG.attemptId && gRow.facility_id === FS.id && gRow.organization_id === org,
    'another attempt does not': unlinked(mismatch63, AG.submissionId, 'QUARANTINED', 'SUBMISSION_MISMATCH'),
    'nor does a missing one': unlinked(missing63, AG.submissionId, 'QUARANTINED', 'ATTEMPT_NOT_FOUND'),
    'a foreign one looks missing': unlinked(foreign63, AG.submissionId, 'QUARANTINED', 'ATTEMPT_NOT_FOUND'),
    'no freeze, no record': refused(noFreeze63.r, 404, 'NOT_FOUND') && noFreeze63.still,
  }
  check(
    'T063',
    'One exact A6.7 submission and A9.6 attempt identity required',
    notMet(cond63).length === 0,
    `AG's own freeze and attempt link (${G.bindingStatus}); ${Object.entries(other63).map(([k, v]) => `${k}: ${v.bindingStatus}/${v.reasonCode}`).join('; ')}; a freeze that does not exist: ${said(noFreeze63.r)}${notMetText(notMet(cond63))}`,
  )
  await abandon(AX)
  const axRead = await attemptRead(AX.attemptId)
  const never64 = { 'AP prepared': must('AP remittance', await stageHttp(AP.submissionId, 'S01-LINKED', 'T064-AP', AP.attemptId)), 'AX abandoned': must('AX remittance', await stageHttp(AX.submissionId, 'S01-LINKED', 'T064-AX', AX.attemptId)) }
  const apRead = await attemptRead(AP.attemptId)
  const handoffs64 = [await get(handoffPath(never64['AP prepared'].envelopeId), SA.who), await get(handoffPath(never64['AX abandoned'].envelopeId), SA.who)]
  check(
    'T064',
    'A9.6 PREPARED/ABANDONED cannot be promoted into paid evidence',
    apRead.body?.state === 'PREPARED' && stable(apRead.body) === stable(AP.view) && axRead.body?.state === 'ABANDONED_PRE_START' && unlinked(never64['AP prepared'], AP.submissionId, 'QUARANTINED', 'ATTEMPT_NOT_BEGUN') && unlinked(never64['AX abandoned'], AX.submissionId, 'QUARANTINED', 'ATTEMPT_NOT_BEGUN') &&
      handoffs64.every((r) => r.status === 200 && r.body.handoff === null),
    `${Object.entries(never64).map(([k, v]) => `${k}: ${v.bindingStatus}/${v.reasonCode}, handoff ${v.handoff}`).join('; ')}; AP still reads ${apRead.body?.state} and AX ${axRead.body?.state}`,
  )
  const filled = (id: string) => String(templateHere(id)?.text).replace('{{MESSAGE_ID}}', 'REMIT-SAMPLE').replace('{{SUBMISSION_ID}}', MISSING).replace('{{ATTEMPT_ID}}', MISSING)
  const amountsOf = (text: string) => {
    const r = parseFixture(Buffer.from(text))
    return r.ok ? (r.value.kind === 'FIXTURE' ? r.value.fixture.lines.map((l) => l.syntheticAmount) : r.value.kind) : r.reason
  }
  const amounts65 = { 'S01-LINKED': ['250.00'], 'S09-ZERO': ['0.00'], 'T041-MARKER': ['731946205.37'], 'T046-MAX-AMOUNT': ['999999999999999999.99'] }
  const kept65 = Object.fromEntries(Object.keys(amounts65).map((id) => [id, amountsOf(filled(id))]))
  const spelled65 = Object.fromEntries(['250.00', '"250.0"', '"250"', '"1e2"', '"-1.00"', '"01.00"', '"1,000.00"', `"${'9'.repeat(19)}.99"`].map((raw) => [raw, amountsOf(filled('S01-LINKED').replace('"250.00"', raw))]))
  const marker65 = must('AG marker', await stageHttp(AG.submissionId, 'T041-MARKER', 'T065-MARKER', AG.attemptId))
  const [held65] = await prisma.$queryRawUnsafe<{ n: number; c: number }[]>(
    `SELECT ((SELECT count(*) FROM ${ENVS} t WHERE position($1 IN t::text) > 0) + (SELECT count(*) FROM ${INTERPS} t WHERE position($1 IN t::text) > 0) + (SELECT count(*) FROM audit_events t WHERE action_code = $2 AND position($1 IN t::text) > 0))::int AS n,
            (SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($3::text[]) AND (data_type IN ('numeric', 'double precision', 'real', 'money') OR column_name ~ 'amount|currency|balance')) AS c`, '731946205', JOURNAL['A9.9'], [ENVS, INTERPS])
  check(
    'T065',
    'Money values remain fixed-point test-only strings',
    same(kept65, amounts65) && Object.values(spelled65).every((v) => v === 'AMOUNT' || v === 'NOT_CANONICAL') && linkedOnly(marker65, AG) && !JSON.stringify(marker65).includes('731946205') && held65.n === 0 && held65.c === 0,
    `the production parser keeps ${Object.values(kept65).join(', ')} as exactly those strings and refuses ${Object.entries(spelled65).map(([k, v]) => `${k} ${v}`).join(', ')}; the staged marker amount is in no answer, row or journal entry (${held65.n}), and no column could hold one (${held65.c})`,
  )
  const broken66 = { 'a cut text': amountsOf(filled('S01-LINKED').slice(0, 60)), 'a repeated key': amountsOf(filled('S01-LINKED').replace('"currency":"AED"', '"currency":"AED","currency":"USD"')), 'an extra key': amountsOf(filled('S01-LINKED').replace('"currency":', '"paid":"250.00","currency":')) }
  const odd66 = {
    'S07-DUPLICATE-LINE': must('duplicate line', await stageHttp(AG.submissionId, 'S07-DUPLICATE-LINE', 'T066-TWICE', AG.attemptId)), 'S08-UNKNOWN-VERSION': must('unknown version', await stageHttp(AG.submissionId, 'S08-UNKNOWN-VERSION', 'T066-VERSION', AG.attemptId)),
    'T054-LINE-GAP': must('line gap', await stageHttp(AG.submissionId, 'T054-LINE-GAP', 'T066-GAP', AG.attemptId)),
  }
  check(
    'T066',
    'Malformed/ambiguous financial-shaped test fixture quarantined',
    same(broken66, { 'a cut text': 'NOT_JSON', 'a repeated key': 'NOT_CANONICAL', 'an extra key': 'KEYS' }) && unlinked(odd66['S07-DUPLICATE-LINE'], AG.submissionId, 'QUARANTINED', 'AMBIGUOUS_REFERENCE') && unlinked(odd66['S08-UNKNOWN-VERSION'], AG.submissionId, 'UNSUPPORTED_FORMAT', 'UNKNOWN_FIXTURE_VERSION') &&
      linkedOnly(odd66['T054-LINE-GAP'], AG, 'LINE_REFERENCE_GAP'),
    `the parser refuses ${Object.entries(broken66).map(([k, v]) => `${k} ${v}`).join(', ')}; registered odd fixtures are kept as ${Object.entries(odd66).map(([k, v]) => `${k} ${v.bindingStatus}/${v.reasonCode}`).join('; ')}: the ambiguous one has no attempt and no handoff`,
  )
  const gText = [...(await rowText(ENVS, 'id = $1::uuid', G.envelopeId)), ...(await rowText(INTERPS, 'envelope_id = $1::uuid', G.envelopeId))]
  const again67 = await during(async () => [await stageHttp(AG.submissionId, 'S01-LINKED', 'G-MAIN', AG.attemptId), await stageHttp(AG.submissionId, 'S01-LINKED', 'G-MAIN', AG.attemptId, SB.who)])
  const tries67 = await during(() => rewriteTries(W9, G.envelopeId))
  const keyed67 = await rowsOf(ENVS, 'organization_id = $1::uuid AND source_message_id = $2', org, msg('G-MAIN'))
  check(
    'T067',
    'Exact source-key replay yields one immutable envelope',
    again67.r.every((r) => r.status === 200 && stable(r.body) === stable(G)) && again67.still && keyed67.length === 1 && tries67.r.accepted.length === 0 && tries67.still,
    `staging the same message with the same bytes again, by two members, answers ${again67.r.map((r) => r.status).join('/')} with the first record; the key has ${keyed67.length} envelope, and ${tries67.r.tries.length} kinds of rewriting are refused on both logins${tries67.r.accepted.length ? ` — NOT REFUSED: ${tries67.r.accepted.join('; ')}` : ''}`,
  )
  const changed68 = await during(async () => ({
    'another amount': await stageHttp(AG.submissionId, 'S04-ALTERED-AMOUNT', 'G-MAIN', AG.attemptId), 'another attempt': await stageHttp(AG.submissionId, 'S01-LINKED', 'G-MAIN', AU.attemptId), 'another submission': await stageHttp(AU.submissionId, 'S01-LINKED', 'G-MAIN', AU.attemptId),
  }))
  const why68 = await stageSyntheticRemittance(AG.submissionId, { fixtureId: 'S04-ALTERED-AMOUNT', messageId: msg('G-MAIN'), attemptId: AG.attemptId }, SA.id)
  check(
    'T068',
    'Same key changed bytes/digest is a conflict, not overwrite',
    Object.values(changed68.r).every((r) => refused(r, 409, 'CLAIMS_REMITTANCE_CONFLICT')) && changed68.still && outcomeOf(why68) === 'CLAIMS_REMITTANCE_CONFLICT/MESSAGE_CHANGED' &&
      same([...(await rowText(ENVS, 'id = $1::uuid', G.envelopeId)), ...(await rowText(INTERPS, 'envelope_id = $1::uuid', G.envelopeId))], gText),
    `the recorded message with ${Object.entries(changed68.r).map(([k, r]) => `${k}: ${said(r)}`).join('; ')} (${outcomeOf(why68)}); the first envelope and its interpretation are byte for byte unchanged`,
  )
  const gHandoff = await get(handoffPath(G.envelopeId), SA.who)
  const gSourceSha = sha256Of(Buffer.from(String(templateHere('S01-LINKED')?.text).replace('{{MESSAGE_ID}}', msg('G-MAIN')).replace('{{SUBMISSION_ID}}', AG.submissionId).replace('{{ATTEMPT_ID}}', AG.attemptId)))
  const h69 = gHandoff.body?.handoff ?? {}
  check(
    'T069',
    'A7 handoff supplies only INTERNAL_SYNTHETIC reference metadata',
    gHandoff.status === 200 && same(Object.keys(gHandoff.body), ['handoff']) && same(Object.keys(h69), HANDOFF_KEYS) && h69.contractVersion === 'A9-REMIT-HANDOFF-1' && h69.claimSubmissionId === AG.submissionId && h69.sourceKind === 'INTERNAL_SYNTHETIC' &&
      G.sourceSha256 === gSourceSha && h69.sourceReference === `SYNREM.${gSourceSha.slice(0, 32).toUpperCase()}` && h69.status === 'REFERENCE_ONLY' && h69.recordableByA99 === false && h69.externalVerified === false && same(h69, G.handoff),
    `AG's handoff holds exactly ${HANDOFF_KEYS.join(', ')}: ${h69.sourceKind}, ${h69.status}, recordableByA99 ${h69.recordableByA99}, externalVerified ${h69.externalVerified}; its reference is made of the source digest worked out here, and it carries no amount, payer or status of a payment`,
  )
  const remitProduction = committedProductionCodeOf([A99.dir])
  const a7Imports = importsOf(remitProduction.code).filter((s) => /revenue|evidence-(classification|gate|case)|case-prerequisite|closure|exception|billing|payment|posting/.test(s))
  const a7Now = await tableDigest(A7_TABLES)
  const a7Grants = (await prisma.$queryRawUnsafe<{ f: string }[]>(`SELECT t || ' ' || p AS f FROM unnest($1::text[]) t, unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p WHERE has_table_privilege($2::name, t, p)`, A7_TABLES, W9.role)).map((r) => r.f)
  const posted70 = await during(() => post(handoffPath(G.envelopeId), {}, SA.who))
  check(
    'T070',
    'No A7 source registration, posting, adjudication or closure by A9.9',
    a7Imports.length === 0 && A7_TABLES.every((t) => a7Now[t] === startDigest[t]) && a7Grants.length === 0 && posted70.r.status === 404 && posted70.still && phaseBodies.filter((b) => b.body && typeof b.body === 'object' && 'paymentPostingAuthorized' in b.body).every((b) => b.body.paymentPostingAuthorized === false),
    `A9.9 imports no A7, exception, billing or payment module (${a7Imports.join(', ') || 'none'}), its writer holds no right on the ${A7_TABLES.length} A7 tables (${a7Grants.join(', ') || 'none'}) and they are exactly what they were when this run began; the handoff route takes no POST (${posted70.r.status}); posting is false in every answer`,
  )

  // ---------------------------------------------------------------- 08: the cross-owner chain (T071–T080)
  section('08 Cross-owner source chain: every owner read through its own reader in one read-only snapshot, one identity from the freeze to the remittance reference, and no owner’s history changed by a later one')
  const agCase = mixed54.AG.body
  const ownerRead = <T>(what: string, r: { ok: true; value: T } | { ok: false }): T => {
    if (!r.ok) throw new Error(`the owner reader of ${what} refused: ${JSON.stringify(r).slice(0, 200)}`)
    return r.value
  }
  // S14: what A7.1 and A8.1 themselves say of one Claim and its submission, on the caller's snapshot.
  const a7a8Of = async (ids: { claimId: string; submissionId: string }, tx: Parameters<typeof getExceptionIntakesOf>[1]) => ({
    revenue: ownerRead('A7.1', await getRevenueSourceEvidenceOf(ids.submissionId, tx)), exceptions: ownerRead('A8.1', await getExceptionIntakesOf(ids.claimId, tx)),
  })
  const readOnlyOf = async (tx: Parameters<typeof getExceptionIntakesOf>[1]) => (await tx.$queryRawUnsafe<{ ro: string }[]>("SELECT current_setting('transaction_read_only') AS ro"))[0].ro
  const a7a8Journal = async (groups: string[]) => (await prisma.$queryRawUnsafe<{ n: number }[]>('SELECT count(*)::int AS n FROM audit_events WHERE entity_type = ANY($1::text[]) AND occurred_at >= $2::timestamptz', groups, runStartedAt))[0].n
  const A7_ENTITIES = A7_TABLES.flatMap((t) => HISTORY_ENTITY[t] ?? [])
  const A8_ENTITIES = Object.entries(HISTORY_ENTITY).filter(([t]) => !A7_TABLES.includes(t)).map(([, entity]) => entity)
  // The whole chain of one attempt, each step through its owner's own reader on the same snapshot; no table of an owner is
  // joined here.
  const chainOf = (a: Fixture, caseId: string, envelopeId: string) =>
    withReadSnapshot(undefined, async (tx) => ({
      freeze: ownerRead('A6.7', await readFrozenIdentity(a.submissionId, tx)), lifecycle: ownerRead('A6.8', await getCurrentLifecycle(a.submissionId, tx)), lineage: ownerRead('A6.9', await getCorrectionChain(a.claimId, tx)),
      intent: ownerRead('A9.5', await getOutboxIntentOf(a.intentId, tx)), attempt: ownerRead('A9.6', await getTransportAttemptOf(a.attemptId, tx)), signals: ownerRead('A9.7', await listInboundSignalsForAttemptOf(a.attemptId, tx, { limit: 100 })),
      case: ownerRead('A9.8', await getReconciliationCaseOf(caseId, tx)), remittance: await findEnvelopeById(envelopeId, tx),
      ...(await a7a8Of(a, tx)), readOnly: await readOnlyOf(tx),
      // The same two readers asked for what is not this submission or Claim: an empty list is an answer about an existing one.
      strangers: [await getRevenueSourceEvidenceOf(a.claimId, tx), await getRevenueSourceEvidenceOf(randomUUID(), tx), await getExceptionIntakesOf(a.submissionId, tx), await getExceptionIntakesOf(randomUUID(), tx)].map((answer) => (answer.ok ? 'ANSWERED' : answer.code)),
    }), { timeoutMs: 60_000 })
  const chain = await chainOf(AG, agCase.caseId, G.envelopeId)
  const identity = { organizationId: org, facilityId: FS.id, claimId: AG.claimId, submissionId: AG.submissionId }
  const holds = (v: any, keys: (keyof typeof identity)[] = ['organizationId', 'facilityId', 'claimId', 'submissionId']) => keys.every((k) => v?.[k] === identity[k])
  const cond71 = {
    'freeze': holds(chain.freeze),
    'outbox': holds(chain.intent) && chain.intent.intentId === AG.intentId && chain.intent.payloadSha256 === chain.freeze.payloadSha256 && chain.intent.manifestSha256 === chain.freeze.manifestSha256 && chain.intent.packageSealSha256 === chain.freeze.packageSealSha256 && chain.intent.releaseEventId === chain.lifecycle.lastEventId,
    'attempt': holds(chain.attempt) && chain.attempt.outboxIntentId === chain.intent.intentId && chain.attempt.preparedBytesSha256 === chain.freeze.payloadSha256 && chain.attempt.releaseEventId === chain.intent.releaseEventId && chain.attempt.correctionLineageDigest === chain.intent.correctionLineageDigest && chain.attempt.profileVersionId === chain.intent.profileVersionId,
    'inbound': chain.signals.items.length === 2 && chain.signals.nextCursor === null && chain.signals.items.every((i) => i.attemptId === chain.attempt.attemptId && i.correlation === 'BOUND'),
    'reconciliation': holds(chain.case) && chain.case.attemptId === chain.attempt.attemptId && chain.case.outboxIntentId === chain.intent.intentId && chain.case.boundSignalCount === 2 && chain.case.sourceSnapshotSha256 === (await digestOver(AG)).digest,
  }
  check(
    'T071',
    'Freeze → outbox → attempt → inbound → reconciliation IDs consistent',
    notMet(cond71).length === 0,
    `in one read-only snapshot AG's freeze ${AG.submissionId.slice(0, 8)}…, intent ${chain.intent.intentId.slice(0, 8)}…, attempt ${chain.attempt.attemptId.slice(0, 8)}…, ${chain.signals.items.length} signals and case ${chain.case.caseId.slice(0, 8)}… name one organization, facility, Claim and submission, one payload digest, one release event and one lineage${notMetText(notMet(cond71))}`,
  )
  const remit72 = chain.remittance
  check(
    'T072',
    'A9.9 remittance reference traces to exact original freeze',
    remit72 !== null && remit72.submissionId === chain.freeze.submissionId && remit72.attemptId === chain.attempt.attemptId && remit72.organizationId === chain.freeze.organizationId && remit72.facilityId === chain.freeze.facilityId && remit72.sourceSha256 === gSourceSha &&
      remit72.interpretations.length === 1 && remit72.interpretations[0].handoffReference === `SYNREM.${gSourceSha.slice(0, 32).toUpperCase()}` && chain.freeze.payloadSha256 === sha256Of((await freezeRow(AG.submissionId)).bytes) && same(chain.lineage.items, []),
    `the reference ${remit72?.interpretations[0]?.handoffReference?.slice(0, 15)}… is made of the digest of source bytes that name submission ${AG.submissionId.slice(0, 8)}… and AG's attempt; that submission is A6.7's freeze whose stored bytes hash to ${chain.freeze.payloadSha256.slice(0, 12)}…, never corrected`,
  )
  // Everything the phase holds of one attempt, row by row.
  const phaseRowsOf = async (a: Fixture) => {
    const envelopes = (await rowsOf(ENVS, 'submission_id = $1::uuid', a.submissionId)).map((r) => r.id)
    return {
      freeze: await rowText('claim_freezes', 'id = $1::uuid', a.submissionId), intent: await rowText(INTENTS, 'id = $1::uuid', a.intentId), intentEvents: await rowText(OEVENTS, 'intent_id = $1::uuid', a.intentId), attempt: await rowText(ATTEMPTS, 'id = $1::uuid', a.attemptId),
      attemptEvents: await rowText(TEVENTS, 'attempt_id = $1::uuid', a.attemptId), inbound: await rowText(NORMS, 'matched_attempt_id = $1::uuid', a.attemptId), cases: await rowText(CASES, 'attempt_id = $1::uuid', a.attemptId),
      caseEvents: await rowText(CEVENTS, `case_id IN (SELECT id FROM ${CASES} WHERE attempt_id = $1::uuid)`, a.attemptId), envelopes: await rowText(ENVS, 'submission_id = $1::uuid', a.submissionId), interpretations: await rowText(INTERPS, 'envelope_id = ANY($1::uuid[])', envelopes),
    }
  }
  await bound('S09-RECEIPT', AC)
  const acCase = must('AC case', await openCase(AC))
  const acRemit = must('AC remittance', await stageHttp(AC.submissionId, 'S01-LINKED', 'T073-AC', AC.attemptId))
  const acBefore = await phaseRowsOf(AC)
  const acNext = await correct(AC)
  const acAfter = await phaseRowsOf(AC)
  const acInventory = [await get(inventoryPath(AC.submissionId), SA.who), await get(inventoryPath(acNext), SA.who)]
  const acOld = must('corrected freeze with the old attempt', await stageHttp(acNext, 'S01-LINKED', 'T073-NEXT', AC.attemptId))
  const acReads = [await caseRead(acCase.caseId), await get(evidencePath(acRemit.envelopeId), SA.who), await attemptRead(AC.attemptId)]
  const cond73 = {
    'no earlier row changed': same(acAfter, acBefore) && Object.values(acBefore).every((rows) => rows.length > 0),
    'the evidence stays with the freeze it was given for': same(acInventory[0].body?.items?.map((i: any) => i.envelopeId), [acRemit.envelopeId]) && same(acInventory[1].body?.items, []),
    'the successor does not inherit the attempt': unlinked(acOld, acNext, 'QUARANTINED', 'SUBMISSION_MISMATCH'),
    'every owner still names the original': acReads.every((r) => r.status === 200 && r.body.submissionId === AC.submissionId),
  }
  check(
    'T073',
    'A6.9 corrected successor never rewrites prior submission evidence',
    notMet(cond73).length === 0,
    `after AC's Claim was corrected, its ${Object.values(acBefore).flat().length} rows from the freeze to the interpretation are byte for byte the same; the successor's list is empty, and naming AC's attempt for it gives ${acOld.bindingStatus}/${acOld.reasonCode}${notMetText(notMet(cond73))}`,
  )
  const adEvents = await rowText(TEVENTS, 'attempt_id = $1::uuid', AD.attemptId)
  const adHeld = must('AD hold', await intentEvent(AD.intentId, eventOn(AD.intent, 'PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW')))
  const adRead = await attemptRead(AD.attemptId)
  const adCase = must('AD case', await openCase(AD))
  const adPrepare = await during(() => prepareHttp(AD))
  check(
    'T074',
    'A9.5 hold after attempt does not retroactively erase BEGIN',
    adHeld.disposition === 'HELD' && stable(adRead.body) === stable(AD.view) && same(eventCodes(adRead.body), ['CREATE_ATTEMPT', 'BEGIN_INVOCATION']) && same(await rowText(TEVENTS, 'attempt_id = $1::uuid', AD.attemptId), adEvents) && adPrepare.r.status === 200 && adPrepare.r.body?.attemptId === AD.attemptId && adPrepare.still &&
      adCase.openReason === 'INVOCATION_UNKNOWN',
    `AD's intent was held after its BEGIN; the attempt still reads ${adRead.body?.state} with ${eventCodes(adRead.body).join(', ')}, its rows unchanged; preparing again returns the same attempt, and it opens a case as ${adCase.openReason}`,
  )
  const transport75 = Object.fromEntries(await Promise.all([AG, AV, AO, AT, AQ].map(async (a) => [a.label, stable((await attemptRead(a.attemptId)).body) === stable(a.view) && (await childRows(W6, a.attemptId)).length === a.view.events.length] as const)))
  const counts75 = Object.fromEntries(await Promise.all([AG, AV, AO, AT, AQ].map(async (a) => [a.label, (await rowsOf(NORMS, 'matched_attempt_id = $1::uuid', a.attemptId)).length] as const)))
  check(
    'T075',
    'A9.7 conflicting signals never transform A9.6 transport state',
    Object.values(transport75).every(Boolean) && same(Object.values(counts75), [2, 2, 4, 2, 250]) && AG.view.state === 'SYNTHETIC_OBSERVED' && AT.view.state === 'REFERRED_UNRESOLVED',
    `after ${Object.entries(counts75).map(([k, n]) => `${k}: ${n}`).join(', ')} bound signals, conflicting ones among them, each attempt reads exactly as its invocation left it, with no event added${Object.values(transport75).every(Boolean) ? '' : ` — CHANGED: ${notMet(transport75).join(', ')}`}`,
  )
  const auClosed = must('AU close', await caseEvent((await caseRead(auView.caseId)).body, 'CLOSE_UNRESOLVED', 'PENDING_FUTURE_PROVIDER_CHECK'))
  const auRemit = must('AU remittance', await stageHttp(AU.submissionId, 'S01-LINKED', 'T076-AU', AU.attemptId))
  const auFinal = await caseRead(auView.caseId)
  const outcomeWords = ['externalOutcome', 'payerDecision', 'paymentStatus']
  check(
    'T076',
    'A9.8 administrative closed case is not payer settlement',
    auClosed.caseState === 'CLOSED_UNRESOLVED' && outcomeWords.every((k) => auClosed[k] === 'NOT_ESTABLISHED') && auClosed.retryAuthorized === false && linkedOnly(auRemit, AU) && auFinal.body?.caseState === 'CLOSED_UNRESOLVED' && auFinal.body.lastEventId === auClosed.lastEventId && outcomeWords.every((k) => auFinal.body[k] === 'NOT_ESTABLISHED') &&
      (await attemptRead(AU.attemptId)).body?.state === 'INVOCATION_UNKNOWN',
    `AU's case is ${auClosed.caseState}/${auClosed.events[auClosed.events.length - 1].reasonCode} with ${outcomeWords.map((k) => `${k} ${auClosed[k]}`).join(', ')}; a synthetic remittance staged afterwards stays ${auRemit.bindingStatus} with paymentStatus ${auRemit.paymentStatus} and changes neither the case nor the attempt (still INVOCATION_UNKNOWN)`,
  )
  const historyOf = async (group: string) => {
    const tables = preservedTables.filter((t) => groupOf(t) === group)
    const now = await tableDigest(tables)
    return { tables, changed: tables.filter((t) => now[t] !== startDigest[t]) }
  }
  const a7History = await historyOf('A7')
  // S14, the read-through: AG's own submission and Claim, read by A7.1 and A8.1 in the snapshot of the whole chain above. The
  // reference A9.9 offers stays a reference: no A7 record was made of it.
  const handoff77 = remit72?.interpretations[0]?.handoffReference ?? ''
  const [registered77] = await prisma.$queryRawUnsafe<{ n: number }[]>('SELECT count(*)::int AS n FROM revenue_source_evidence WHERE source_reference = $1 OR claim_submission_id = $2::uuid', handoff77, AG.submissionId)
  const cond77 = {
    'read in the one read-only snapshot': chain.readOnly === 'on' && holds(chain.freeze),
    "A7.1's own answer for AG's submission": same(Object.keys(chain.revenue), ['items']) && same(chain.revenue.items, []),
    'another identity is not found': same(chain.strangers.slice(0, 2), ['NOT_FOUND', 'NOT_FOUND']),
    'the A9.9 reference is offered, not registered': handoff77.startsWith('SYNREM.') && registered77.n === 0,
    'no A7 action journaled in this run': (await a7a8Journal(A7_ENTITIES)) === 0,
  }
  check(
    'T077',
    'A7.1–A7.10 existing source/case history not written by phase suite',
    sameSet(a7History.tables, A7_TABLES) && a7History.changed.length === 0 && notMet(cond77).length === 0,
    `the ${a7History.tables.length} A7 tables (${a7History.tables.join(', ')}) hold exactly the rows they held before this suite's first fixture${a7History.changed.length ? ` — CHANGED: ${a7History.changed.join(', ')}` : ''}: no scenario of this phase registered, classified, gated or closed anything there. S14: in the read-only snapshot of AG's whole chain, A7.1's own reader answers for submission ${AG.submissionId.slice(0, 8)}… with no registration, and NOT_FOUND for any other identity; the A9.9 reference ${handoff77.slice(0, 15)}… is only offered, and no A7 action was journaled${notMetText(notMet(cond77))}`,
  )
  const a8History = await historyOf('A8')
  const cond78 = {
    'read in the one read-only snapshot': chain.readOnly === 'on' && holds(chain.freeze),
    "A8.1's own answer for AG's Claim": same(Object.keys(chain.exceptions), ['items']) && same(chain.exceptions.items, []),
    'another identity is not found': same(chain.strangers.slice(2), ['NOT_FOUND', 'NOT_FOUND']),
    'no A8 action journaled in this run': (await a7a8Journal(A8_ENTITIES)) === 0,
  }
  check(
    'T078',
    'A8.1–A8.10 existing exception history not written by phase suite',
    a8History.tables.length > 0 && a8History.changed.length === 0 && notMet(cond78).length === 0,
    `the ${a8History.tables.length} A8 tables hold exactly the rows they held before this suite's first fixture${a8History.changed.length ? ` — CHANGED: ${a8History.changed.join(', ')}` : ''}: no exception was taken in, triaged, resolved or closed by a scenario of this phase. S14: in the same snapshot A8.1's own reader answers for Claim ${AG.claimId.slice(0, 8)}… with no exception, and NOT_FOUND for any other identity; no A8 action was journaled. T120 reads a recorded history through both readers${notMetText(notMet(cond78))}`,
  )
  // Every table that is not an A9 table or the journal: receipts and amounts may change none of them.
  const outside79 = preservedTables.filter((t) => !t.startsWith('claims_exchange_') && !['audit_events', 'session', 'user', 'account'].includes(t))
  const before79 = await tableDigest(outside79)
  const staged79 = {
    zero: must('zero amount', await stageHttp(AO.submissionId, 'S09-ZERO', 'T079-ZERO', AO.attemptId)), some: must('some amount', await stageHttp(AO.submissionId, 'S01-LINKED', 'T079-SOME', AO.attemptId)), largest: must('largest amount', await stageHttp(AO.submissionId, 'T046-MAX-AMOUNT', 'T079-MAX', AO.attemptId)),
    dollars: must('dollars', await stageHttp(AO.submissionId, 'S09-USD', 'T079-USD', AO.attemptId)),
  }
  const ack79 = await bound('S12-RECEIPT', AO)
  const facts79 = Object.values(staged79).map((v) => stable({ ...v, envelopeId: 0, messageId: 0, sourceSha256: 0, recordedAt: 0, handoff: { ...v.handoff, sourceReference: 0 } }))
  const after79 = await tableDigest(outside79)
  const moved79 = outside79.filter((t) => after79[t] !== before79[t])
  check(
    'T079',
    'No financial truth inferred from source-shaped amount or ACK',
    Object.values(staged79).every((v) => linkedOnly(v, AO)) && new Set(facts79).size === 1 && ack79.signal === 'RECEIPT_OBSERVED' && [ack79.externalReceiptAuthority, ack79.claimAdjudication, ack79.paymentStatus].every((v) => v === 'NOT_ESTABLISHED') && moved79.length === 0,
    `0.00, 250.00, the largest amount and dollars give the same statement but for identifiers and digests, none of them a payment; a receipt gives ${ack79.signal} with adjudication ${ack79.claimAdjudication}; ${outside79.length} tables outside A9 did not change${moved79.length ? ` — CHANGED: ${moved79.join(', ')}` : ''}`,
  )
  const avCase = mixed54.AV.body
  const snapshot80 = await withReadSnapshot(undefined, async (tx) => {
    const read = async () => ({ intent: ownerRead('A9.5', await getOutboxIntentOf(AV.intentId, tx)), attempt: ownerRead('A9.6', await getTransportAttemptOf(AV.attemptId, tx)), signals: ownerRead('A9.7', await listInboundSignalsForAttemptOf(AV.attemptId, tx)), case: ownerRead('A9.8', await getReconciliationCaseOf(avCase.caseId, tx)), ...(await a7a8Of(AV, tx)) })
    const first = await read()
    // Committed on other connections while this snapshot is open: one more signal, then a snapshot event on the case.
    await bound('S01-RECEIPT', AV)
    const recorded = await caseEvent(avCase, 'RECORD_SNAPSHOT')
    const second = await read()
    const write = await tx.$queryRawUnsafe<{ ro: string }[]>("SELECT current_setting('transaction_read_only') AS ro")
    return { first, second, recorded, readOnly: write[0].ro }
  }, { timeoutMs: 60_000 })
  const fresh80 = { signals: await get(signalsPath(AV.attemptId), IA.who), case: await caseRead(avCase.caseId) }
  check(
    'T080',
    'One read-only snapshot prevents mixed-timing owner conclusions',
    snapshot80.readOnly === 'on' && snapshot80.recorded.status === 201 && stable(snapshot80.second) === stable(snapshot80.first) && snapshot80.first.signals.items.length === 2 && snapshot80.second.case.evidenceChanged === false && snapshot80.second.case.lastSequence === 1 && fresh80.signals.body?.items?.length === 3 && fresh80.case.body?.lastSequence === 2,
    `while one read-only snapshot was open, a third signal and a case event for AV were committed elsewhere; the six owners (A9.5 to A9.8, A7.1 and A8.1) read inside it a second time gave exactly the first answers (${snapshot80.second.signals.items.length} signals, case at event ${snapshot80.second.case.lastSequence}), and a fresh read gives ${fresh80.signals.body?.items?.length} and ${fresh80.case.body?.lastSequence}: no conclusion mixes the two moments`,
  )

  // ---------------------------------------------------------------- 09: database integrity and authorization (T081–T090)
  section('09 Database integrity and authorization: every accepted key, a real append-only proof on a scratch database, atomic pairs, one identical 404, rights owner by owner, no identity from a client, five separate writers, foreign rows refused, untouched owners')
  const UNIQUE_KEYS: Record<string, string> = {
    profile_versions_scope_key: 'id, organization_id, facility_id, route_type, environment', profile_versions_chain_key: 'organization_id, facility_id, route_type, environment, supersedes_version_id',
    profile_events_sequence_key: 'organization_id, facility_id, route_type, environment, sequence', profile_events_one_per_code_key: 'profile_version_id, event_code',
    outbox_intents_key: 'organization_id, submission_id, route_type, environment', outbox_intents_id_organization_key: 'id, organization_id', outbox_events_intent_id_sequence_key: 'intent_id, sequence', outbox_events_prior_event_id_key: 'prior_event_id', outbox_events_one_register_key: 'intent_id',
    transport_attempts_outbox_intent_id_key: 'outbox_intent_id', transport_attempts_scope_key: 'id, organization_id, facility_id', transport_events_attempt_id_sequence_key: 'attempt_id, sequence', transport_events_prior_event_id_key: 'prior_event_id', transport_events_one_create_key: 'attempt_id',
    transport_events_one_begin_key: 'attempt_id', inbound_envelopes_message_key: 'organization_id, fixture_source_id, fixture_message_id', inbound_envelopes_scope_key: 'id, organization_id, facility_id', inbound_normalizations_envelope_id_key: 'envelope_id',
    reconciliation_cases_attempt_id_key: 'attempt_id', reconciliation_cases_scope_key: 'id, organization_id', reconciliation_events_case_id_sequence_key: 'case_id, sequence', reconciliation_events_prior_event_id_key: 'prior_event_id', reconciliation_events_one_open_key: 'case_id',
    remittance_envelopes_message_key: 'organization_id, source_id, source_message_id', remittance_envelopes_scope_key: 'id, organization_id', remittance_interpretations_contract_key: 'envelope_id, contract_version',
  }
  // Foreign keys that carry the tenant with the reference: the referencing columns and the owner's table.
  const TENANT_KEYS: Record<string, [string, string]> = {
    profile_events_version_scope_fkey: ['profile_version_id, organization_id, facility_id, route_type, environment', PROFILES], outbox_events_intent_scope_fkey: ['intent_id, organization_id', INTENTS], transport_attempts_intent_scope_fkey: ['outbox_intent_id, organization_id', INTENTS],
    transport_events_attempt_scope_fkey: ['attempt_id, organization_id, facility_id', ATTEMPTS], inbound_normalizations_envelope_scope_fkey: ['envelope_id, organization_id, facility_id', INBOUND], inbound_normalizations_attempt_scope_fkey: ['matched_attempt_id, organization_id, facility_id', ATTEMPTS],
    reconciliation_cases_attempt_scope_fkey: ['attempt_id, organization_id, facility_id', ATTEMPTS], reconciliation_events_case_scope_fkey: ['case_id, organization_id', CASES], remittance_envelopes_attempt_scope_fkey: ['attempt_id, organization_id, facility_id', ATTEMPTS],
    remittance_interpretations_envelope_scope_fkey: ['envelope_id, organization_id', ENVS],
  }
  const OWNER_KEYS: Record<string, string> = {
    outbox_intents_submission_id_fkey: 'claim_freezes', outbox_intents_claim_id_fkey: 'claims', outbox_intents_profile_version_id_fkey: PROFILES, outbox_intents_release_event_id_fkey: 'claim_freeze_lifecycle_events', transport_attempts_submission_id_fkey: 'claim_freezes',
    transport_attempts_claim_id_fkey: 'claims', transport_attempts_profile_version_id_fkey: PROFILES, transport_attempts_release_event_id_fkey: 'claim_freeze_lifecycle_events', remittance_envelopes_submission_id_fkey: 'claim_freezes',
    ...Object.fromEntries(['profile_versions', 'outbox_intents', 'transport_attempts', 'inbound_envelopes', 'reconciliation_cases', 'remittance_envelopes'].flatMap((t) => [[`${t}_organization_id_fkey`, 'organizations'], [`${t}_facility_id_fkey`, 'facilities']])),
  }
  const problems81: string[] = []
  const plain = (d: string) => d.replace(/"/g, '')
  for (const [name, columns] of Object.entries(UNIQUE_KEYS)) if (!plain(await indexDef(`claims_exchange_${name}`)).startsWith('CREATE UNIQUE INDEX') || !plain(await indexDef(`claims_exchange_${name}`)).includes(`(${columns})`)) problems81.push(name)
  for (const [name, [columns, table]] of Object.entries(TENANT_KEYS)) {
    const d = plain(await constraintDef(`claims_exchange_${name}`))
    if (!d.startsWith(`FOREIGN KEY (${columns}) REFERENCES ${table}(`) || !d.includes('ON DELETE RESTRICT') || d.includes('NOT VALID')) problems81.push(name)
  }
  for (const [name, table] of Object.entries(OWNER_KEYS)) {
    const d = plain(await constraintDef(`claims_exchange_${name}`))
    if (!d.includes(`REFERENCES ${table}(id)`) || !d.includes('ON DELETE RESTRICT') || d.includes('NOT VALID')) problems81.push(name)
  }
  const invalid81 = (
    await prisma.$queryRawUnsafe<{ n: string }[]>(
      `SELECT i.indexrelid::regclass::text AS n FROM pg_index i WHERE i.indrelid = ANY($1::text[]::regclass[]) AND NOT (i.indisvalid AND i.indisready)
       UNION ALL SELECT conname::text FROM pg_constraint WHERE conrelid = ANY($1::text[]::regclass[]) AND NOT convalidated`, A9_TABLES)
  ).map((r) => r.n)
  check(
    'T081',
    'All accepted A9 table FK and tenant keys remain present',
    problems81.length === 0 && invalid81.length === 0,
    `${Object.keys(UNIQUE_KEYS).length} unique keys, ${Object.keys(TENANT_KEYS).length} foreign keys that carry the tenant with the reference and ${Object.keys(OWNER_KEYS).length} to the earlier owners exist on the ${A9_TABLES.length} A9 tables with exactly their accepted columns${problems81.length ? ` — MISSING OR CHANGED: ${problems81.join(', ')}` : ''}; not one is invalid (${invalid81.length})`,
  )
  // One real committed pair of each owner is copied to the scratch database: UPDATE and DELETE need a row to be refused on.
  // Their owners' rows are not there, so the administrator plants them with the triggers off. That proves refusals only,
  // never that an insert is lawful. Then every login tries: the owner of the tables, an ordinary login with every table
  // right, and the five real writer logins.
  const PAIRS: [string, string, string, string][] = [
    ['A9.1', PROFILES, PEVENTS, 'profile_version_id'], ...WRITERS.map((w): [string, string, string, string] => [w.tag, w.parent, w.child, w.link]),
  ]
  const seedOf: Record<string, string> = { 'A9.1': AG.intent.profileVersionId, 'A9.5': AG.intentId, 'A9.6': AG.attemptId, 'A9.7': chain.signals.items[0].envelopeId, 'A9.8': agCase.caseId, 'A9.9': G.envelopeId }
  const scratchUrl = (base: string, login?: { name: string; secret: string }) => urlOn(base, SCRATCH, login)
  const mainUrl = process.env.DATABASE_URL as string
  await onDatabase(adminUrl(SCRATCH), async (client) => {
    await client.query('BEGIN')
    await client.query('SET LOCAL session_replication_role = replica')
    for (const [tag, parent, child, link] of PAIRS) {
      for (const [table, rows] of [[parent, await rowsOf(parent, 'id = $1::uuid', seedOf[tag])], [child, await rowsOf(child, `${link} = $1::uuid`, seedOf[tag])]] as [string, any[]][])
        for (const row of rows) await client.query(`INSERT INTO ${table} SELECT * FROM jsonb_populate_record(NULL::${table}, $1::jsonb)`, [JSON.stringify(row)])
    }
    await client.query('COMMIT')
    await client.query(`GRANT ALL ON ${A9_TABLES.join(', ')} TO "${scratchApp.name}"`)
  })
  const scratchRows = () => onDatabase(adminUrl(SCRATCH), async (client) => Object.fromEntries(await A9_TABLES.reduce<Promise<[string, string[]][]>>(async (all, t) => [...(await all), [t, (await client.query<{ r: string }>(`SELECT t::text AS r FROM ${t} t ORDER BY 1`)).rows.map((x) => x.r)]], Promise.resolve([]))))
  const seeded82 = await scratchRows()
  // Each statement alone in a rolled-back transaction: the refusal's code and text, or ACCEPTED.
  const triedBy = (url: string, statements: Record<string, string>) =>
    onDatabase(url, async (client) => {
      const out: Record<string, string> = {}
      for (const [what, sql] of Object.entries(statements)) {
        await client.query('BEGIN')
        out[what] = await client.query(sql).then(() => 'ACCEPTED', (e: { code?: string; message?: string }) => `${e.code ?? ''} ${e.message ?? ''}`)
        await client.query('ROLLBACK')
      }
      return out
    })
  const scratchTries = async (statementsFor: (table: string, column: string) => Record<string, string>) => {
    const problems: string[] = []
    let tries = 0
    const judge = (who: string, answers: Record<string, string>, expected: RegExp) => {
      for (const [what, m] of Object.entries(answers)) {
        tries += 1
        if (!expected.test(m)) problems.push(`${who}, ${what}: ${m.slice(0, 80)}`)
      }
    }
    for (const [tag, parent, child] of PAIRS) {
      const statements = { ...statementsFor(parent, 'organization_id'), ...statementsFor(child, 'organization_id') }
      for (const [who, login] of [['the owner of the tables', scratchOwner], ['a login with every right', scratchApp]] as const) judge(`${tag} ${who}`, await triedBy(scratchUrl(mainUrl, login), statements), /^23001 .* is append-only: (UPDATE|DELETE|TRUNCATE) is not permitted/)
      const writer = WRITERS.find((w) => w.tag === tag)
      if (writer) judge(`${tag} its writer login`, await triedBy(scratchUrl(process.env[writer.env] as string), statements), /^42501 permission denied for table/)
    }
    return { problems, tries }
  }
  const updates82 = await scratchTries((t, c) => ({ [`no-op UPDATE of ${t}`]: `UPDATE ${t} SET id = id`, [`UPDATE of ${t} to the same value`]: `UPDATE ${t} SET ${c} = ${c}`, [`UPDATE of ${t}`]: `UPDATE ${t} SET ${c} = '${MISSING}'::uuid` }))
  const after82 = await scratchRows()
  const seededAll = Object.values(seeded82).every((rows) => rows.length > 0)
  check(
    'T082',
    'Append-only UPDATE no-op rejected in scratch negative test',
    updates82.problems.length === 0 && seededAll && same(after82, seeded82),
    `on a scratch database with one real pair of each owner, ${updates82.tries} updates, two of three changing nothing, are refused on all ${A9_TABLES.length} tables: by the append-only trigger to the owner of the tables and to a login with every right, by the missing privilege to the five writer logins${updates82.problems.length ? ` — NOT SO: ${updates82.problems.slice(0, 4).join('; ')}` : ''}; the rows are byte for byte the same`,
  )
  const removals83 = await scratchTries((t) => ({ [`DELETE from ${t}`]: `DELETE FROM ${t}`, [`TRUNCATE ${t}`]: `TRUNCATE ${t} CASCADE` }))
  const after83 = await scratchRows()
  await removeScratch()
  const left83 = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT ((SELECT count(*) FROM pg_database WHERE datname = $1) + (SELECT count(*) FROM pg_roles WHERE rolname = ANY($2::text[])))::int AS n`, SCRATCH, [scratchOwner.name, scratchApp.name]))[0].n
  check(
    'T083',
    'DELETE and TRUNCATE refused without losing history',
    removals83.problems.length === 0 && seededAll && same(after83, seeded82) && left83 === 0,
    `${removals83.tries} removals by the same logins are refused in the same two ways${removals83.problems.length ? ` — NOT SO: ${removals83.problems.slice(0, 4).join('; ')}` : ''}, and every row is still there, unchanged; the scratch database and its logins are removed (${left83} left)`,
  )
  const agEnvelope = chain.signals.items[0].envelopeId
  const untouched: [Writer, string, string][] = [[W5, IQ.intentId, 'IQ intent'], [W6, AP.attemptId, 'AP attempt'], [W7, agEnvelope, 'AG signal'], [W8, adCase.caseId, 'AD case'], [W9, G.envelopeId, 'AG remittance']]
  const replanted84 = await during(async () => {
    const out: Record<string, { whole: string; parentAlone: string; childAlone: string }> = {}
    for (const [w, id, name] of untouched) out[name] = { whole: await replant(w, id), parentAlone: await replant(w, id, { child: null }), childAlone: await replant(w, id, { parent: null }) }
    return out
  })
  // Of everything this run recorded: owners' records without their first row or journal entry, and entries without a record.
  const pairs84: Record<string, number> = {}
  for (const w of WRITERS) {
    const time = w.tag === 'A9.8' ? 'opened_at' : 'recorded_at'
    const entity = w.childEntity ? w.child : w.parent
    const [row] = await prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT ((SELECT count(*) FROM ${w.parent} p WHERE p.${time} >= $2::timestamptz AND (SELECT count(*) FROM ${w.child} c WHERE c.${w.link} = p.id${w.childEntity ? ' AND c.sequence = 1 AND c.prior_event_id IS NULL' : ''}) <> 1)
             + (SELECT count(*) FROM ${entity} x WHERE x.recorded_at >= $2::timestamptz AND (SELECT count(*) FROM audit_events j WHERE j.action_code = $1 AND j.entity_id = x.id) <> 1)
             + (SELECT count(*) FROM audit_events j WHERE j.action_code = $1 AND NOT EXISTS (SELECT 1 FROM ${entity} x WHERE x.id = j.entity_id)))::int AS n`, JOURNAL[w.tag], cutoff)
    pairs84[w.tag] = row.n
  }
  check(
    'T084',
    'One-to-one event/evidence registrations retain atomicity',
    Object.values(replanted84.r).every((r) => r.whole === '' && /claims_exchange_/.test(r.parentAlone) && /claims_exchange_|violates foreign key/.test(r.childAlone)) && replanted84.still && Object.values(pairs84).every((n) => n === 0),
    `inserted again by its writer in a rolled-back transaction, each real pair is accepted whole and refused by halves: ${Object.entries(replanted84.r).map(([k, r]) => `${k}: whole ${r.whole === '' ? 'accepted' : guardOf(r.whole)}, record alone ${guardOf(r.parentAlone)}, first row alone ${guardOf(r.childAlone)}`).join('; ')}; records of this run without exactly one first row and one journal entry: ${Object.values(pairs84).join('/')}`,
  )
  type Reach = { facilityId: string; submissionId: string; intentId: string; attemptId: string; caseId: string; envelopeId: string }
  const readsOf = (x: Reach): Record<string, string> => ({
    candidate: candidatePath(x.facilityId), intents: intentPath(x.submissionId), intent: `/api/claim-outbox-intents/${x.intentId}`, attempt: `${TRANSPORT_PATH}/${x.attemptId}`, signals: signalsPath(x.attemptId), 'case of the attempt': casesPath(x.attemptId), case: `${CASE_PATH}/${x.caseId}`,
    queue: queuePath(x.facilityId), inventory: inventoryPath(x.submissionId), evidence: evidencePath(x.envelopeId), handoff: handoffPath(x.envelopeId),
  })
  const readAll = async (x: Reach, who: Who) => {
    const out: Record<string, Answer> = {}
    for (const [name, path] of Object.entries(readsOf(x))) out[name] = await get(path, who)
    return out
  }
  const OURS: Reach = { facilityId: FS.id, submissionId: AG.submissionId, intentId: AG.intentId, attemptId: AG.attemptId, caseId: agCase.caseId, envelopeId: G.envelopeId }
  const boCase = must('BO case', await openCase(BO, O.who))
  const boRemit = must('BO remittance', await stageHttp(BO.submissionId, 'S01-LINKED', 'T085-BO', BO.attemptId, O.who))
  const THEIRS: Reach = { facilityId: FO.id, submissionId: BO.submissionId, intentId: BO.intentId, attemptId: BO.attemptId, caseId: boCase.caseId, envelopeId: boRemit.envelopeId }
  const NOBODYS: Reach = { facilityId: MISSING, submissionId: MISSING, intentId: MISSING, attemptId: MISSING, caseId: MISSING, envelopeId: MISSING }
  const reads85 = { 'ours by the other tenant': await readAll(OURS, O.who), 'theirs by ours': await readAll(THEIRS, SA.who), 'missing by the other tenant': await readAll(NOBODYS, O.who), 'missing by ours': await readAll(NOBODYS, SA.who) }
  const control85 = [...Object.values(await readAll(OURS, SA.who)), ...Object.values(await readAll(THEIRS, O.who))]
  const differ85 = Object.keys(readsOf(OURS)).filter((name) => new Set(Object.values(reads85).map((r) => `${r[name].status} ${strip(r[name].body)}`)).size !== 1 || !refused(reads85['theirs by ours'][name], 404, 'NOT_FOUND'))
  check(
    'T085',
    'Cross-tenant exact read returns same safe 404 as missing',
    differ85.length === 0 && control85.every((r) => r.status === 200),
    `${Object.keys(readsOf(OURS)).length} reads of the phase, from the route candidate to the A7 handoff, by exact identifier: the other tenant's record, in both directions, answers the very same 404 as one that does not exist, apart from the request id${differ85.length ? ` — NOT SO: ${differ85.join(', ')}` : ''}; each tenant reads its own (${control85.filter((r) => r.status === 200).length} of ${control85.length})`,
  )
  const holdBody = async (id: string) => eventOn((await intentRead(id)).body, 'PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW')
  const writesOf = async (): Promise<Record<string, [string, unknown]>> => ({
    'register a configuration': [configPath(FS.id), dubaiBody('SANDBOX')], 'register an intent': [intentPath(CJ.submissionId), SYN_KEY], 'hold an intent': [`/api/claim-outbox-intents/${AG.intentId}/events`, await holdBody(AG.intentId)], 'prepare an attempt': [`/api/claim-outbox-intents/${IQ.intentId}/synthetic-attempts`, {}],
    'invoke an attempt': [`${TRANSPORT_PATH}/${AP.attemptId}/synthetic-invocations`, beginBody(AP)], 'open a case': [casesPath(AN.attemptId), {}], 'act on a case': [`${CASE_PATH}/${agCase.caseId}/events`, { priorEventId: agCase.lastEventId, eventCode: 'PLACE_HUMAN_HOLD', reasonCode: 'PENDING_INVESTIGATION' }],
    'stage remittance evidence': [stagePath(AG.submissionId), { fixtureId: 'S01-LINKED', messageId: msg('T086'), attemptId: AG.attemptId }],
  })
  const writes86 = await writesOf()
  const viewer86 = await during(async () => {
    const out: Record<string, Answer> = {}
    for (const [name, [path, body]] of Object.entries(writes86)) out[name] = await post(path, body, V.who)
    return out
  })
  const viewerReads = await readAll(OURS, V.who)
  const noRole86 = Object.values(await readAll(OURS, NR.who))
  // What a member who holds only these permissions may read: the owner's own views and no other owner's.
  const GRANTS: [string[], string[]][] = [
    [['claimsOutbox.read'], ['intents', 'intent']], [['claimsTransport.read'], ['attempt']], [['claimsInbound.read'], []], [['claimsTransport.read', 'claimsInbound.read'], ['attempt', 'signals']], [['claimsReconciliation.read'], ['case of the attempt', 'case', 'queue']],
    [['remittanceEvidence.read'], ['inventory', 'evidence', 'handoff']], [['integrationProfile.read'], []], [['facility.read', 'integrationProfile.read'], ['candidate']],
  ]
  const wrong86: string[] = []
  for (const [codes, allowed] of GRANTS) {
    await grantPartial(codes)
    const answers = await readAll(OURS, PT.who)
    for (const [name, r] of Object.entries(answers)) if (allowed.includes(name) ? r.status !== 200 : !refused(r, 403, 'FORBIDDEN')) wrong86.push(`${codes.join(' + ')} ${name}: ${said(r)}`)
  }
  await grantPartial([])
  const viewerGrants = (await prisma.$queryRawUnsafe<{ p: string }[]>(`SELECT p.code AS p FROM roles r JOIN role_permissions x ON x.role_id = r.id JOIN permissions p ON p.id = x.permission_id WHERE r.code = 'ORG_VIEWER' AND p.code = ANY($1::text[]) ORDER BY 1`, A9_PERMISSIONS)).map((r) => r.p)
  check(
    'T086',
    'Viewer denied stage/govern but can read only with owner grants',
    Object.values(viewer86.r).every((r) => refused(r, 403, 'FORBIDDEN')) && viewer86.still && Object.values(viewerReads).every((r) => r.status === 200) && sameSet(viewerGrants, A9_PERMISSIONS.filter((p) => p.endsWith('.read'))) && noRole86.every((r) => refused(r, 403, 'FORBIDDEN')) && wrong86.length === 0,
    `a Viewer is refused all ${Object.keys(viewer86.r).length} writes of the phase (${[...new Set(Object.values(viewer86.r).map(said))].join(', ')}), nothing written, and reads all ${Object.keys(viewerReads).length} views under exactly ${viewerGrants.join(', ')}; a member without a role reads none; with ${GRANTS.length} single or paired grants a member reads that owner's views only${wrong86.length ? ` — NOT SO: ${wrong86.slice(0, 4).join('; ')}` : ''}`,
  )
  const identity87: Record<string, unknown> = { organizationId: otherOrg, facilityId: F2.id, actorUserId: O.id, actorMembershipId: O.membershipId }
  const writes87 = Object.entries(await writesOf()).filter(([name]) => name !== 'register a configuration')
  const answers87 = await during(async () => {
    const out: [string, Answer][] = []
    for (const [name, [path, body]] of writes87) {
      for (const [k, v] of Object.entries(identity87)) out.push([`${name} with ${k}`, await post(path, { ...(body as object), [k]: v }, asAdmin)])
      out.push([`${name} with a query`, await post(`${path}?organizationId=${otherOrg}`, body, asAdmin)])
    }
    return out
  })
  const accepted87 = answers87.r.filter(([, r]) => !refused(r, 400, 'VALIDATION_ERROR')).map(([name, r]) => `${name}: ${said(r)}`)
  const spoofing: Who = (init: RequestInit = {}) => SA.who({ ...init, headers: { ...init.headers, 'x-organization-id': otherOrg, 'x-user-id': O.id, 'x-membership-id': O.membershipId, 'x-forwarded-user': O.email } })
  const spoofed87 = must('spoofed headers', await stageHttp(AG.submissionId, 'S01-LINKED', 'T087', AG.attemptId, spoofing))
  const [row87] = await rowsOf(ENVS, 'id = $1::uuid', spoofed87.envelopeId)
  check(
    'T087',
    'No actor/organization/facility accepted from user payload',
    accepted87.length === 0 && answers87.still && row87.organization_id === org && row87.facility_id === FS.id && row87.actor_user_id === SA.id && row87.actor_membership_id === SA.membershipId,
    `${answers87.r.length} requests to ${writes87.length} writing routes that name an organization, facility or actor in the body or the query answer 400 and write nothing${accepted87.length ? ` — NOT SO: ${accepted87.slice(0, 4).join('; ')}` : ''}; identity headers of another user are ignored: the record carries the signed-in member and the freeze's own organization and facility`,
  )
  const roles88 = WRITERS.map((w) => w.role)
  const rights88 = await prisma.$queryRawUnsafe<{ r: string; t: string; c: boolean }[]>(
    `SELECT r AS r, t AS t, has_table_privilege(r::name, t, 'UPDATE, DELETE, TRUNCATE') AS c FROM unnest($1::text[]) r, unnest($2::text[]) t WHERE has_table_privilege(r::name, t, 'INSERT, UPDATE, DELETE, TRUNCATE')`, roles88, preservedTables)
  const attributes88 = await prisma.$queryRawUnsafe<{ r: string }[]>(
    `SELECT rolname::text AS r FROM pg_roles WHERE rolname = ANY($1::text[]) AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR NOT rolcanlogin)
     UNION ALL SELECT pg_get_userbyid(member)::text || ' in ' || pg_get_userbyid(roleid)::text FROM pg_auth_members WHERE pg_get_userbyid(member)::text = ANY($1::text[]) OR pg_get_userbyid(roleid)::text = ANY($1::text[])`, roles88)
  const crossed88: string[] = []
  const tries88 = await during(async () => {
    let n = 0
    for (const w of WRITERS) {
      const others = WRITERS.filter((x) => x !== w)
      for (const x of others) {
        n += 2
        const insert = await directOn(w.client(), (tx) => tx.$executeRawUnsafe(`INSERT INTO ${x.parent} SELECT * FROM ${x.parent} LIMIT 0`))
        const assume = await directOn(w.client(), (tx) => tx.$executeRawUnsafe(`SET LOCAL ROLE ${x.role}`))
        if (!/permission denied/.test(insert)) crossed88.push(`${w.tag} inserts into ${x.parent}: ${insert.slice(0, 60) || 'ACCEPTED'}`)
        if (!/permission denied to set role/.test(assume)) crossed88.push(`${w.tag} becomes ${x.role}: ${assume.slice(0, 60) || 'ACCEPTED'}`)
      }
    }
    return n
  })
  const ownRights = WRITERS.every((w) => sameSet(rights88.filter((r) => r.r === w.role).map((r) => r.t), [w.parent, w.child, 'audit_events']))
  check(
    'T088',
    'A9.5–A9.9 writer role assumption boundaries intact',
    ownRights && rights88.every((r) => !r.c) && attributes88.length === 0 && crossed88.length === 0 && tries88.still,
    `each of the ${roles88.length} writer logins may insert into its own two tables and the journal and change nothing (${rights88.length} rights); none has an administrative attribute or a membership (${attributes88.map((r) => r.r).join(', ') || 'none'}); ${tries88.r} tries to write another owner's table or to become its role are refused${crossed88.length ? ` — NOT SO: ${crossed88.join('; ')}` : ''}`,
  )
  const foreign89 = await during(async () => ({
    'an attempt on the other tenant’s intent': await replant(W6, AP.attemptId, { parent: { outbox_intent_id: BO.intentId } }), 'an attempt in the other tenant’s name': await replant(W6, AP.attemptId, { parent: { organization_id: otherOrg }, child: { organization_id: otherOrg } }), 'an attempt in another facility': await replant(W6, AP.attemptId, { parent: { facility_id: F2.id }, child: { facility_id: F2.id } }),
    'a signal of the other tenant’s attempt': await replant(W7, agEnvelope, { child: { matched_attempt_id: BO.attemptId } }), 'a case on the other tenant’s attempt': await replant(W8, adCase.caseId, { parent: { attempt_id: BO.attemptId } }), 'a case in the other tenant’s name': await replant(W8, adCase.caseId, { parent: { organization_id: otherOrg }, child: { organization_id: otherOrg } }),
    'a case with another attempt’s claim': await replant(W8, adCase.caseId, { parent: { claim_id: AG.claimId } }), 'a remittance of the other tenant’s attempt': await replant(W9, G.envelopeId, { parent: { attempt_id: BO.attemptId } }), 'a remittance of the other tenant’s freeze': await replant(W9, G.envelopeId, { parent: { submission_id: BO.submissionId } }),
    'a remittance in the other tenant’s name': await replant(W9, G.envelopeId, { parent: { organization_id: otherOrg }, child: { organization_id: otherOrg } }), 'an interpretation in the other tenant’s name': await replant(W9, G.envelopeId, { child: { organization_id: otherOrg } }),
  }))
  check(
    'T089',
    'Direct SQL foreign attempt/remittance/case insertion refused',
    Object.values(foreign89.r).every((m) => /claims_exchange_/.test(m)) && foreign89.still && Object.values(replanted84.r).every((r) => r.whole === ''),
    `inserted by the owner's own writer role, with only the named value changed from a real pair that is accepted unchanged (T084): ${Object.entries(foreign89.r).map(([k, m]) => `${k}: ${guardOf(m)}`).join('; ')}`,
  )
  const preserved90 = await preservedState()
  const strangers90 = preserved90.grown.filter((t) => !allowedGrowth(t))
  const ownFacilities = [FS, F2, F3, FO].map((f) => f.id)
  const elsewhere90: string[] = []
  for (const w of WRITERS) {
    const [row] = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${w.parent} WHERE ${w.tag === 'A9.8' ? 'opened_at' : 'recorded_at'} >= $1::timestamptz AND NOT (facility_id = ANY($2::uuid[]))`, cutoff, ownFacilities)
    if (row.n > 0) elsewhere90.push(`${w.parent} ${row.n}`)
  }
  check(
    'T090',
    'Entire phase test leaves non-test owner data unchanged',
    preserved90.changed.length === 0 && strangers90.length === 0 && elsewhere90.length === 0,
    `every row that existed before this suite's first fixture, in all ${preserved90.tables.length} tables, is unchanged${preserved90.changed.length ? ` — CHANGED: ${preserved90.changed.join(', ')}` : ''}; new rows are only in the ${preserved90.grown.length} tables its own synthetic fixtures use${strangers90.length ? ` — ALSO: ${strangers90.join(', ')}` : ''}, and every new A9 record belongs to one of its own ${ownFacilities.length} facilities${elsewhere90.length ? ` — ALSO: ${elsewhere90.join(', ')}` : ''}`,
  )

  // ---------------------------------------------------------------- 10: concurrency, failure and restart (T091–T100)
  section('10 Concurrency, failure and restart: twenty-way races through two processes, one successor per event, bounded retries on fresh transactions, an unknown COMMIT looked up, a crash at every step, a real database outage')
  const statusOf = (r: { ok: boolean; value?: any }) => (r.ok ? (r.value.replayed ? 200 : 201) : 409)
  const before91 = await countsOf('A9.5')
  const race91 = await Promise.all([
    ...Array.from({ length: 10 }, (_, i) => registerHttp(CJ, SYN_KEY, i % 2 ? OR.who : OG.who).then((r) => ({ status: r.status, id: r.body?.intentId }))),
    ...Array.from({ length: 10 }, (_, i) => registerOutboxIntentDetail(CJ.submissionId, SYN_KEY, i % 2 ? OR.id : OG.id).then((r) => ({ status: statusOf(r), id: r.ok ? r.value.intent.intentId : outcomeOf(r) }))),
  ])
  const cjRows = await rowsOf(INTENTS, 'submission_id = $1::uuid', CJ.submissionId)
  const new91 = race91.filter((r) => r.status === 201).length
  check(
    'T091',
    'Twenty concurrent A9.5 same-key registrations are duplicate-safe',
    new91 === 1 && race91.filter((r) => r.status === 200).length === 19 && new Set(race91.map((r) => r.id)).size === 1 && cjRows.length === 1 && grew(before91, await countsOf('A9.5'), [1, 1, 1]),
    `ten registrations of CJ over HTTP and ten in this process at once, by two members: ${new91} new and ${race91.filter((r) => r.status === 200).length} replays of ${new Set(race91.map((r) => r.id)).size} intent; one intent, one REGISTER and one journal entry were added`,
  )
  const before92 = await countsOf('A9.8')
  const race92 = await Promise.all([
    ...Array.from({ length: 10 }, (_, i) => openCase(AW, i % 2 ? RA.who : RB.who).then((r) => ({ status: r.status, id: r.body?.caseId }))),
    ...Array.from({ length: 10 }, (_, i) => openReconciliationCase(AW.attemptId, {}, i % 2 ? RA.id : RB.id).then((r) => ({ status: statusOf(r), id: r.ok ? r.value.case.caseId : outcomeOf(r) }))),
  ])
  const awCases = await rowsOf(CASES, 'attempt_id = $1::uuid', AW.attemptId)
  const new92 = race92.filter((r) => r.status === 201).length
  check(
    'T092',
    'Twenty concurrent A9.8 case opens create one case',
    new92 === 1 && race92.filter((r) => r.status === 200).length === 19 && new Set(race92.map((r) => r.id)).size === 1 && awCases.length === 1 && grew(before92, await countsOf('A9.8'), [1, 1, 1]),
    `ten openings for AW over HTTP and ten in this process at once, by two members: ${new92} new and ${race92.filter((r) => r.status === 200).length} replays of ${new Set(race92.map((r) => r.id)).size} case; one case, one OPEN_CASE and one journal entry were added`,
  )
  const cjView = (await intentRead(cjRows[0].id)).body
  const awView = (await caseRead(awCases[0].id)).body
  const competing = {
    'A9.5': await Promise.all(Array.from({ length: 20 }, (_, i) => intentEvent(cjView.intentId, i % 2 ? eventOn(cjView, 'PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW') : eventOn(cjView, 'CANCEL_INTENT', 'REQUEST_WITHDRAWN')))),
    'A9.8': await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? caseEvent(awView, 'PLACE_HUMAN_HOLD', 'PENDING_INVESTIGATION') : caseEvent(awView, 'CLOSE_UNRESOLVED', 'NO_EXTERNAL_PROOF')))),
  }
  const successors = { 'A9.5': await rowsOf(OEVENTS, 'prior_event_id = $1::uuid', cjView.latestEventId), 'A9.8': await rowsOf(CEVENTS, 'prior_event_id = $1::uuid', awView.lastEventId) }
  const lost93 = { 'A9.5': 'CLAIMS_EXCHANGE_OUTBOX_PREDECESSOR_MISMATCH', 'A9.8': 'CLAIMS_RECONCILIATION_PREDECESSOR_MISMATCH' }
  const forked = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT ((SELECT count(*) FROM (SELECT 1 FROM ${OEVENTS} WHERE prior_event_id IS NOT NULL GROUP BY prior_event_id HAVING count(*) > 1) a) + (SELECT count(*) FROM (SELECT 1 FROM ${TEVENTS} WHERE prior_event_id IS NOT NULL GROUP BY prior_event_id HAVING count(*) > 1) b) + (SELECT count(*) FROM (SELECT 1 FROM ${CEVENTS} WHERE prior_event_id IS NOT NULL GROUP BY prior_event_id HAVING count(*) > 1) c))::int AS n`))[0].n
  check(
    'T093',
    'Same-predecessor competing events have one successor',
    (['A9.5', 'A9.8'] as const).every((t) => competing[t].filter((r) => r.status < 300).length === 1 && competing[t].filter((r) => refused(r, 409, lost93[t])).length === 19 && successors[t].length === 1) && forked === 0,
    `twenty competing events on one predecessor, two kinds of ten: ${(['A9.5', 'A9.8'] as const).map((t) => `${t} ${competing[t].filter((r) => r.status < 300).length} recorded (${successors[t].map((r) => r.event_code).join(', ')}), ${competing[t].filter((r) => refused(r, 409, lost93[t])).length} refused as PREDECESSOR_MISMATCH`).join('; ')}; no event of the three histories has two successors (${forked})`,
  )

  // One write of each of the five writers, repeatable word for word, with the probes inside and after its transaction.
  type Step = { tag: string; inserted: string; journaled: string; committed: string; conflict: string; run: () => Promise<{ ok: boolean; code?: string; check?: string | null; value?: any }>; idOf: (value: any) => string }
  const idOfStep: Record<string, (v: any) => string> = { 'A9.5': (v) => v.intent.intentId, 'A9.6': (v) => v.attempt.attemptId, 'A9.7': (v) => v.evidence.envelopeId, 'A9.8': (v) => v.case.caseId, 'A9.9': (v) => v.evidence.envelopeId }
  const intentIdOf = async (c: { submissionId: string }) => (await rowsOf(INTENTS, 'submission_id = $1::uuid', c.submissionId))[0]?.id as string
  const stepsFor = (name: string, c: { submissionId: string }, forCase: Fixture): Step[] => {
    const ingress = ingressOf('S01-RECEIPT', AF.attemptId)
    return [
      { tag: 'A9.5', inserted: 'claimsOutbox.inserted', journaled: 'claimsOutbox.audited', committed: 'claimsOutbox.committed', conflict: 'CLAIMS_EXCHANGE_OUTBOX_CONFLICT', run: () => registerOutboxIntentDetail(c.submissionId, SYN_KEY, OR.id), idOf: idOfStep['A9.5'] },
      { tag: 'A9.6', inserted: 'claimsTransport.inserted_prepare', journaled: 'claimsTransport.audited', committed: 'claimsTransport.committed_prepare', conflict: 'CLAIMS_TRANSPORT_CONFLICT', run: async () => prepareSyntheticAttemptDetail(await intentIdOf(c), {}, TA.id), idOf: idOfStep['A9.6'] },
      { tag: 'A9.7', inserted: 'claimsInbound.normalized', journaled: 'claimsInbound.journaled', committed: 'claimsInbound.committed', conflict: 'CLAIMS_INBOUND_CONFLICT', run: () => ingestSyntheticInboundFixture(ingress, scopeOf()), idOf: idOfStep['A9.7'] },
      { tag: 'A9.8', inserted: 'claimsReconciliation.event_inserted', journaled: 'claimsReconciliation.audited', committed: 'claimsReconciliation.committed', conflict: 'CLAIMS_RECONCILIATION_CONFLICT', run: () => openReconciliationCase(forCase.attemptId, {}, RA.id), idOf: idOfStep['A9.8'] },
      { tag: 'A9.9', inserted: 'claimsRemittance.interpretation_inserted', journaled: 'claimsRemittance.audited', committed: 'claimsRemittance.committed', conflict: 'CLAIMS_REMITTANCE_CONFLICT', run: () => stageSyntheticRemittance(AF.submissionId, { fixtureId: 'S01-LINKED', messageId: msg(name), attemptId: AF.attemptId }, SA.id), idOf: idOfStep['A9.9'] },
    ]
  }
  // Fails at the probe every time, and notes which database transaction of the writer had written its rows by then.
  const failNoting = (probe: string, role: string, failures: string[]) => {
    clearConcurrencyProbes()
    const transactions: string[] = []
    const handler = async () => {
      const rows = await prisma.$queryRawUnsafe<{ x: string }[]>(`SELECT backend_xid::text AS x FROM pg_stat_activity WHERE usename = $1::name AND datname = current_database() AND backend_xid IS NOT NULL`, role)
      transactions.push(rows.map((r) => r.x).join('+'))
      setConcurrencyProbe(probe, handler)
      throw new Error(failures[(transactions.length - 1) % failures.length])
    }
    setConcurrencyProbe(probe, handler)
    return transactions
  }
  const retried94: Record<string, { met: boolean; text: string }> = {}
  for (const step of stepsFor('T094', CR, AN)) {
    const role = writerOf(step.tag).role
    const transactions = failNoting(step.inserted, role, [SERIALIZATION, DEADLOCK])
    const exhausted = await during(step.run)
    clearConcurrencyProbes()
    const before = await countsOf(step.tag)
    const once = failOnce(step.inserted, SERIALIZATION)
    const second = countAt(step.journaled)
    const recovered = await step.run()
    clearConcurrencyProbes()
    const added = grew(before, await countsOf(step.tag), [1, 1, 1])
    // A9.7's answer names no reason beside its code.
    const gaveUp = !exhausted.r.ok && exhausted.r.code === step.conflict && (step.tag === 'A9.7' || exhausted.r.check === 'RETRIES')
    const fresh = transactions.length === 3 && new Set(transactions).size === 3 && transactions.every((x) => /^\d+$/.test(x))
    retried94[step.tag] = { met: gaveUp && fresh && exhausted.still && once.reached === 1 && second.reached === 1 && recovered.ok && recovered.value.replayed !== true && added, text: `${outcomeOf(exhausted.r)} after ${transactions.length} transactions (${new Set(transactions).size} different), then recorded after one failure: ${recovered.ok}` }
  }
  check(
    'T094',
    '40001/40P01 retry uses fresh DB transaction and bounded count',
    Object.values(retried94).every((r) => r.met),
    `a serialization failure and a deadlock in turn, after the rows were inserted: ${Object.entries(retried94).map(([k, r]) => `${k} ${r.text}`).join('; ')}; giving up writes nothing, and one failure leaves exactly one record, one first row and one journal entry${notMetText(notMet(Object.fromEntries(Object.entries(retried94).map(([k, r]) => [k, r.met]))))}`,
  )
  const unknown95: Record<string, { met: boolean; text: string }> = {}
  for (const step of stepsFor('T095', CU, AF)) {
    const lostBefore = failOnce(step.journaled, LOST)
    const none = await during(step.run)
    clearConcurrencyProbes()
    const before = await countsOf(step.tag)
    const lostAfter = failOnce(step.committed, LOST)
    const kept = await step.run()
    clearConcurrencyProbes()
    const once = grew(before, await countsOf(step.tag), [1, 1, 1])
    const again = await during(step.run)
    const refusedFirst = !none.r.ok && none.r.code === step.conflict && (step.tag === 'A9.7' || none.r.check === 'UNKNOWN_OUTCOME')
    const sameRecord = kept.ok && again.r.ok && step.idOf(kept.value) === step.idOf(again.r.value)
    unknown95[step.tag] = { met: lostBefore.reached === 1 && refusedFirst && none.still && lostAfter.reached === 1 && once && sameRecord && again.r.value?.replayed === true && again.still, text: `lost before the commit ${outcomeOf(none.r)}, lost after it ${outcomeOf(kept)} with one record, asked again the same one (${sameRecord})` }
  }
  check(
    'T095',
    'Unknown COMMIT outcome never blindly reinserts evidence',
    Object.values(unknown95).every((r) => r.met),
    `the connection is lost around the COMMIT of each writer, and the exact attempted record is looked up instead of being written again: ${Object.entries(unknown95).map(([k, r]) => `${k} ${r.text}`).join('; ')}${notMetText(notMet(Object.fromEntries(Object.entries(unknown95).map(([k, r]) => [k, r.met]))))}`,
  )
  // T094 recorded CR's attempt after its one failure: preparing again answers 200 with that same attempt.
  const crAttempt = must('CR attempt', await prepareHttp({ intentId: await intentIdOf(CR) }), 200)
  const cr: { attemptId: string; view: any } = { attemptId: crAttempt.attemptId, view: crAttempt }
  const hostsBefore = connectionHosts.length
  clearConcurrencyProbes()
  const portCalls = countAt('claimsTransport.before_invoke')
  const unknown96 = await invokeSyntheticAttemptDetail(cr.attemptId, beginBody(cr, ABORT_AFTER_BEGIN), TA.id)
  const callsFirst = portCalls.reached
  const crView = (await attemptRead(cr.attemptId)).body
  const more96 = await during(async () => ({
    'the same request': outcomeOf(await invokeSyntheticAttemptDetail(cr.attemptId, beginBody(cr, ABORT_AFTER_BEGIN), TA.id)), 'from the last event': outcomeOf(await invokeSyntheticAttemptDetail(cr.attemptId, beginBody({ view: crView }, OBSERVED), TA.id)), 'over HTTP': said(await invokeHttp({ attemptId: cr.attemptId, view: crView }, TIMEOUT)),
    'prepared again': (await prepareHttp({ intentId: crView.outboxIntentId })).body?.attemptId === cr.attemptId ? 'the same attempt' : 'ANOTHER ATTEMPT',
  }))
  clearConcurrencyProbes()
  const strangeHosts = connectionHosts.slice(hostsBefore).filter((h) => !isLoopback(h))
  check(
    'T096',
    'A9.6 unknown invocation never triggers network retry',
    unknown96.ok && crView.state === 'INVOCATION_UNKNOWN' && same(eventCodes(crView), ['CREATE_ATTEMPT', 'BEGIN_INVOCATION']) && callsFirst === 1 && portCalls.reached === 1 && more96.still && Object.entries(more96.r).every(([k, v]) => (k === 'prepared again' ? v === 'the same attempt' : v !== 'OK' && !/^2/.test(v))) && strangeHosts.length === 0,
    `an attempt whose invocation was cut after BEGIN is ${crView.state}; the in-process port was called ${portCalls.reached} time in all; ${Object.entries(more96.r).map(([k, v]) => `${k}: ${v}`).join('; ')}; nothing was added and no connection left this machine (${strangeHosts.length})`,
  )
  const FILES: Record<string, string> = { 'A9.5': 'outbox', 'A9.6': 'transport', 'A9.7': 'inbound', 'A9.8': 'reconciliation', 'A9.9': 'remittance' }
  const js = (...args: unknown[]) => args.map((a) => JSON.stringify(a)).join(', ')
  const ingress97 = ingressOf('S01-RECEIPT', AF.attemptId)
  const { envelopeBytes: bytes97, ...labels97 } = ingress97
  const czStep = stepsFor('T097', CZ, AS)
  const crashes: Record<string, { probes: string[]; call: () => string; finish: () => Promise<{ ok: boolean; value?: any }> }> = {
    'A9.5': { probes: ['claimsOutbox.inserted', 'claimsOutbox.audited'], call: () => `registerOutboxIntentDetail(${js(CZ.submissionId, SYN_KEY, OR.id)})`, finish: czStep[0].run },
    'A9.6': { probes: ['claimsTransport.inserted_prepare', 'claimsTransport.audited'], call: () => `prepareSyntheticAttemptDetail(${js(IQ.intentId, {}, TA.id)})`, finish: () => prepareSyntheticAttemptDetail(IQ.intentId, {}, TA.id) },
    'A9.7': { probes: ['claimsInbound.envelope_inserted', 'claimsInbound.normalized', 'claimsInbound.journaled'], call: () => `ingestSyntheticInboundFixture({ ...${js(labels97)}, envelopeBytes: Uint8Array.from(${js(Array.from(bytes97 as Uint8Array))}) }, ${js(scopeOf())})`, finish: () => ingestSyntheticInboundFixture(ingress97, scopeOf()) },
    'A9.8': { probes: ['claimsReconciliation.case_inserted', 'claimsReconciliation.event_inserted', 'claimsReconciliation.audited'], call: () => `openReconciliationCase(${js(AS.attemptId, {}, RA.id)})`, finish: czStep[3].run },
    'A9.9': { probes: ['claimsRemittance.envelope_inserted', 'claimsRemittance.interpretation_inserted', 'claimsRemittance.audited'], call: () => `stageSyntheticRemittance(${js(AF.submissionId, { fixtureId: 'S01-LINKED', messageId: msg('T097'), attemptId: AF.attemptId }, SA.id)})`, finish: czStep[4].run },
  }
  const crashed97: Record<string, { met: boolean; text: string }> = {}
  for (const [tag, c] of Object.entries(crashes)) {
    const died = await during(async () => c.probes.map((p) => crashChild(p, `${ownerOf(tag).dir.replace(/^backend\//, '')}/${FILES[tag]}.service.ts`, c.call())))
    const before = await countsOf(tag)
    const finished = await c.finish()
    const whole = grew(before, await countsOf(tag), [1, 1, 1])
    crashed97[tag] = { met: died.r.every((d) => d.crashed) && died.still && finished.ok && finished.value.replayed !== true && whole, text: `${died.r.filter((d) => d.crashed).length} of ${c.probes.length} processes ended at their step, ${died.still ? 'nothing left' : 'ROWS LEFT'}, afterwards recorded ${whole ? 'once and whole' : 'NOT WHOLE'}` }
  }
  check(
    'T097',
    'Crash between append/event/journal leaves no partial commit',
    Object.values(crashed97).every((r) => r.met),
    `a process of its own is ended after each insert of a write and after its journal entry, before the COMMIT: ${Object.entries(crashed97).map(([k, r]) => `${k} ${r.text}`).join('; ')}`,
  )

  // Everything that must be the same bytes after the restart, read before the database is stopped.
  const chainRows = async () => ({ ...(await phaseRowsOf(AG)), envelopesOfSignals: await rowText(INBOUND, `id IN (SELECT envelope_id FROM ${NORMS} WHERE matched_attempt_id = $1::uuid)`, AG.attemptId), configuration: await rowText(PROFILES, 'id = $1::uuid', AG.intent.profileVersionId) })
  const kept = { state: await stateOf(), rows: await chainRows(), reads: await readAll(OURS, SA.who) }
  warningPhase = 'database outage'
  outageWindow = true
  const hold98 = holdAt('claimsRemittance.facility_locked')
  const cut98 = stageSyntheticRemittance(AF.submissionId, { fixtureId: 'S01-LINKED', messageId: msg('T098'), attemptId: AF.attemptId }, SA.id).then(outcomeOf, (e) => `THREW ${String((e as Error)?.message ?? e).slice(0, 120)}`)
  await hold98.arrived
  const stopped = spawnSync('docker', ['stop', dbContainer], { encoding: 'utf8' }).status === 0
  const downReady = await waitFor(async () => (await ready()) === 503, 30_000)
  hold98.release()
  const answer98 = await cut98
  clearConcurrencyProbes()
  const downReads = Object.values(await readAll(OURS, SA.who))
  const downWrites: Answer[] = []
  for (const [name, [path, body]] of Object.entries(writes86)) if (name !== 'register a configuration') downWrites.push(await post(path, body, asAdmin))
  const downHealth = await health()
  const started = spawnSync('docker', ['start', dbContainer], { encoding: 'utf8' }).status === 0
  const recovered98 = await waitFor(async () => (await ready()) === 200, 90_000)
  await waitFor(databaseUp, 60_000)
  // The writer clients' idle connections died with the database: new ones are made on the next use.
  await Promise.all([disconnectRemittanceWriter(), disconnectReconciliationWriter(), disconnectInboundWriter(), disconnectTransportWriter(), disconnectOutboxWriter()])
  outageWindow = false
  warningPhase = 'phase checks'
  const state98 = await stateOf()
  const CONCLUSIONS = ['caseState', 'state', 'disposition', 'bindingStatus', 'items', 'handoff', 'externalOutcome', 'paymentStatus', 'status']
  const downAnswers = [...downReads, ...downWrites]
  const untruthful = downAnswers.filter((r) => r.status < 500 || r.status > 599 || rawError(r.body) || CONCLUSIONS.some((k) => r.body && typeof r.body === 'object' && k in r.body))
  const later98 = await stageSyntheticRemittance(AF.submissionId, { fixtureId: 'S01-LINKED', messageId: msg('T098'), attemptId: AF.attemptId }, SA.id)
  check(
    'T098',
    'Database outage returns truthful operational refusal',
    stopped && downReady && downHealth === 200 && /^CLAIMS_REMITTANCE_(UNAVAILABLE|CONFLICT)/.test(answer98) && untruthful.length === 0 && started && recovered98 && same(state98, kept.state) && later98.ok && later98.value.replayed === false,
    `the database was stopped while a remittance was being recorded: ${answer98}; during the outage ${downReads.length} reads and ${downWrites.length} writes of the phase answered ${[...new Set(downAnswers.map((r) => r.status))].join('/')} without evidence, a state or database text (${untruthful.length} did not), readiness said 503 and liveness ${downHealth}; restored, nothing had been written, and the same message was then recorded once`,
  )
  const back = { rows: await chainRows(), reads: await readAll(OURS, SA.who) }
  const changed99 = Object.keys(kept.state).filter((t) => (state98 as Record<string, string>)[t] !== (kept.state as Record<string, string>)[t])
  const digest99 = { stored: (await rowsOf(CEVENTS, 'case_id = $1::uuid AND sequence = 1', agCase.caseId))[0].source_snapshot_sha256, again: (await digestOver(AG)).digest }
  const frozen99 = await freezeRow(AG.submissionId)
  const differentReads = Object.keys(kept.reads).filter((k) => stable(back.reads[k].body) !== stable(kept.reads[k].body))
  check(
    'T099',
    'Restart leaves immutable source/event/checkpoint bytes unchanged',
    stopped && started && changed99.length === 0 && same(back.rows, kept.rows) && Object.values(kept.rows).every((rows) => rows.length > 0) && differentReads.length === 0 && Object.values(back.reads).every((r) => r.status === 200) && digest99.stored === digest99.again && sha256Of(frozen99.bytes) === frozen99.sha,
    `after the restart all ${A9_TABLES.length} A9 tables and their journal entries hash exactly as before it${changed99.length ? ` — CHANGED: ${changed99.join(', ')}` : ''}; AG's ${Object.values(kept.rows).flat().length} rows, its reads, its frozen bytes and the snapshot digest of its case, worked out again from the owners' rows, are the same${differentReads.length ? ` — READS DIFFER: ${differentReads.join(', ')}` : ''}`,
  )
  const risk100 = OWNERS.map((o) => ({ tag: o.tag, text: committedText(o.register).replace(/[>*\s]+/g, ' ') }))
  const silent100 = risk100.filter((r) => !/A10-RISK-01 (stays?|remains?) OPEN/i.test(r.text)).map((r) => r.tag)
  const closed100 = [...risk100, { tag: TAG, text: registerFlat.replace(/[>*\s]+/g, ' ') }].filter((r) => /A10-RISK-01 (is|was|has been|now) (closed|resolved|accepted)|A10-RISK-01: (closed|resolved)/i.test(r.text)).map((r) => r.tag)
  check(
    'T100',
    'A10-RISK-01 retained OPEN until dedicated production proof',
    silent100.length === 0 && closed100.length === 0 && registerFlat.includes(RISK_LINE),
    `the committed registers of ${risk100.length} owners say that A10-RISK-01 stays OPEN${silent100.length ? ` — NOT FOUND IN: ${silent100.join(', ')}` : ''}, none says it is closed (${closed100.join(', ') || 'none'}), and the phase register repeats it (${registerFlat.includes(RISK_LINE)}); the restart above is one local container, not the production proof that A10 owes`,
  )

  // ---------------------------------------------------------------- 11: privacy, scale and determinism (T101–T110)
  section('11 Privacy, scale and determinism: sign-in before anything else, one answer for foreign and missing, one fixed refusal, controlled 400s, nothing of a person or a secret in what this phase prints or logs, stable paging, complete evidence only, digests that depend on nothing local, no live endpoint')
  const PRIOR = randomUUID()
  // Every writing route of A9.5 to A9.9 at the given resources, each with a lawful body.
  const writesAt = (x: Reach): Record<string, [string, unknown]> => ({
    register: [intentPath(x.submissionId), SYN_KEY], 'outbox event': [`/api/claim-outbox-intents/${x.intentId}/events`, { priorEventId: PRIOR, eventCode: 'PLACE_INTERNAL_HOLD', reasonCode: 'SECURITY_REVIEW' }], prepare: [`/api/claim-outbox-intents/${x.intentId}/synthetic-attempts`, {}],
    invoke: [`${TRANSPORT_PATH}/${x.attemptId}/synthetic-invocations`, { priorEventId: PRIOR, fixtureId: OBSERVED }], open: [casesPath(x.attemptId), {}], 'case event': [`${CASE_PATH}/${x.caseId}/events`, { priorEventId: PRIOR, eventCode: 'PLACE_HUMAN_HOLD', reasonCode: 'PENDING_INVESTIGATION' }],
    stage: [stagePath(x.submissionId), { fixtureId: 'S01-LINKED', messageId: msg('T101'), attemptId: AG.attemptId }],
  })
  const writeAll = async (x: Reach, who: Who) => {
    const out: Record<string, Answer> = {}
    for (const [name, [path, body]] of Object.entries(writesAt(x))) out[name] = await post(path, body, who)
    return out
  }
  const everything = async (x: Reach, who: Who): Promise<Record<string, Answer>> => ({ ...(await readAll(x, who)), ...(await writeAll(x, who)) })
  const UNREADABLE: Reach = { facilityId: 'not-a-uuid', submissionId: 'not-a-uuid', intentId: 'not-a-uuid', attemptId: 'not-a-uuid', caseId: 'not-a-uuid', envelopeId: 'not-a-uuid' }
  const unsigned101 = await during(async () => {
    const out: Answer[] = []
    for (const who of [anonymous, as('better-auth.session_token=forged')]) for (const x of [OURS, THEIRS, NOBODYS, UNREADABLE]) out.push(...Object.values(await everything(x, who)))
    return out
  })
  check(
    'T101',
    'API 401 unauthenticated before identifying foreign records',
    unsigned101.r.every((r) => refused(r, 401, 'UNAUTHENTICATED')) && new Set(unsigned101.r.map((r) => strip(r.body))).size === 1 && unsigned101.still,
    `without a session and with a forged one, ${unsigned101.r.length} calls to every read and write of A9.2 and A9.5 to A9.9, for an existing, a foreign, a missing and a malformed resource, give ${new Set(unsigned101.r.map((r) => strip(r.body))).size} identical 401 answer; nothing was written`,
  )
  const pairs102 = await during(async () => [
    { who: 'the other tenant', foreign: await everything(OURS, O.who), missing: await everything(NOBODYS, O.who) }, { who: 'this tenant', foreign: await everything(THEIRS, SA.who), missing: await everything(NOBODYS, SA.who) },
  ])
  const unlike102 = pairs102.r.flatMap((p) => Object.keys(p.foreign).filter((name) => !refused(p.foreign[name], 404, 'NOT_FOUND') || `${p.foreign[name].status}${strip(p.foreign[name].body)}` !== `${p.missing[name].status}${strip(p.missing[name].body)}`).map((name) => `${p.who} ${name}`))
  check(
    'T102',
    'Missing/foreign resource produce indistinguishable not-found',
    unlike102.length === 0 && pairs102.still,
    `${Object.keys(pairs102.r[0].foreign).length} reads and writes, by an administrator of each tenant: a resource of the other tenant and one that does not exist answer the same 404, character for character apart from the request id${unlike102.length ? ` — NOT SO: ${unlike102.join(', ')}` : ''}; nothing was written`,
  )
  const noRole103 = await during(() => everything(OURS, NR.who))
  const fixed103 = new Set(Object.values(noRole103.r).map((r) => strip(r.body)))
  check(
    'T103',
    'Missing owner-grant gives 403 with fixed error body',
    Object.values(noRole103.r).every((r) => refused(r, 403, 'FORBIDDEN') && same(Object.keys(r.body), ['error']) && same(Object.keys(r.body.error), ['code', 'message', 'requestId'])) && fixed103.size === 1 && noRole103.still,
    `a member without a role gets the same 403 from all ${Object.keys(noRole103.r).length} reads and writes: ${[...fixed103].join(' | ')}; it names no permission, owner or record`,
  )
  const lawful104 = writesAt(OURS)
  const badBodies: Record<string, unknown[]> = {
    register: [{}, { routeType: SYNTHETIC_ROUTE }, { ...SYN_KEY, routeType: 5 }, { ...SYN_KEY, environment: null }, [SYN_KEY]], 'outbox event': [{}, { ...(lawful104['outbox event'][1] as object), priorEventId: 'not-a-uuid' }, { ...(lawful104['outbox event'][1] as object), eventCode: ['CANCEL_INTENT'] }, [1]],
    prepare: [{ note: 'x' }, [1]], invoke: [{}, { priorEventId: PRIOR }, { priorEventId: PRIOR, fixtureId: 5 }, { priorEventId: 'not-a-uuid', fixtureId: OBSERVED }, [1]], open: [{ note: 'x' }, [1]],
    'case event': [{}, { ...(lawful104['case event'][1] as object), priorEventId: 7 }, { ...(lawful104['case event'][1] as object), eventCode: 'PAID' }, [1]], stage: [{}, { fixtureId: 'S01-LINKED', messageId: 'no-prefix', attemptId: AG.attemptId }, { fixtureId: 'S01-LINKED', messageId: msg('T104'), attemptId: 'not-a-uuid' }, [1]],
  }
  const bad104 = await during(async () => {
    const out: [string, Answer, string][] = []
    for (const [name, bodies] of Object.entries(badBodies)) {
      for (const body of bodies) out.push([`${name} ${JSON.stringify(body).slice(0, 40)}`, await post(lawful104[name][0], body, asAdmin), 'VALIDATION_ERROR'])
      for (const body of ['text', null]) out.push([`${name} ${JSON.stringify(body)}`, await post(lawful104[name][0], body, asAdmin), 'INVALID_JSON'])
    }
    // The facility of a route candidate is resolved to its organization first: a malformed one is the same 404 as a missing
    // one, as A9.2 was accepted. Every other path id is judged before any lookup.
    for (const [name, r] of Object.entries(await everything(UNREADABLE, SA.who))) if (name !== 'candidate') out.push([`${name} at a malformed id`, r, 'VALIDATION_ERROR'])
    return out
  })
  const wrong104 = bad104.r.filter(([, r, code]) => !refused(r, 400, code)).map(([name, r]) => `${name}: ${said(r)}`)
  const candidate104 = await get(candidatePath('not-a-uuid'), SA.who)
  check(
    'T104',
    'Malformed identifiers and request bodies give controlled 400',
    wrong104.length === 0 && bad104.still && refused(candidate104, 404, 'NOT_FOUND'),
    `${bad104.r.length} malformed identifiers and bodies on every route of A9.5 to A9.9 answer 400 with a fixed message, no database text and no write${wrong104.length ? ` — NOT SO: ${wrong104.slice(0, 4).join('; ')}` : ''}; a malformed facility in A9.2's candidate route is its accepted ${candidate104.status}`,
  )
  // The answers of the evidence owners (A9.5 to A9.9): their keys and their text. A9.1 to A9.4 answer their own governed
  // configuration, plans and requirement names, which their own suites judge.
  const evidenceAnswers = phaseBodies.filter((b) => b.status < 300 && /outbox-intents|claim-transport-attempts|reconciliation|remittance/.test(b.path)).map((b) => b.body)
  const keysOf = (v: unknown, into: Set<string> = new Set()): Set<string> => {
    if (Array.isArray(v)) for (const x of v) keysOf(x, into)
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) keysOf(x, into.add(k))
    return into
  }
  const evidenceKeys = [...keysOf(evidenceAnswers)]
  const PERSONAL_KEY = /iban|account|bank|card|swift|patient|payerId|payerName|diagnos|phone|email|birth|clinician|memberId(?!entity)|memberIdentifier|policyNumber|amount|currency/i
  const people105 = [HOME.patientId, HOME.payerId, HOME.clinicianId, AWAY.patientId, AWAY.payerId, memberIdentifier, '1990-01-01', SERVICE_DATE, `${runId}-H-P`, `${runId}-W-P`, `${runId} clinician`, `${runId} payer`, ...members.map((m) => m.email)]
  const answersText = JSON.stringify(evidenceAnswers)
  const printedText = () => state.printed.join('\n')
  const named105 = [...people105.filter((t) => answersText.includes(t)).map(() => 'an answer'), ...people105.filter((t) => printedText().includes(t)).map(() => 'this output')]
  const personalKeys = evidenceKeys.filter((k) => PERSONAL_KEY.test(k))
  check(
    'T105',
    'No patient/member/payer/bank information in phase summary',
    evidenceAnswers.length > 100 && named105.length === 0 && personalKeys.length === 0,
    `${evidenceAnswers.length} answers of A9.5 to A9.9 with ${evidenceKeys.length} different keys, and every line this suite has printed, hold none of ${people105.length} identifiers, names, addresses and dates of its synthetic patients, members, payers and staff${named105.length ? ` — FOUND IN: ${[...new Set(named105)].join(', ')}` : ''}, and no key for a person, a bank or an amount (${personalKeys.join(', ') || 'none'})`,
  )
  const passwordOf = (value: string | undefined) => (value ? decodeURIComponent(new URL(value).password) : '')
  const secretList: [string, string][] = [
    ...WRITERS.map((w): [string, string] => [`the ${w.tag} writer password`, passwordOf(process.env[w.env])]), ['the application database password', passwordOf(process.env.DATABASE_URL)], ['the session secret', process.env.BETTER_AUTH_SECRET ?? ''], ['the administrator password', adminPassword], ['the job token', process.env.SBN_GITHUB_TOKEN ?? ''],
    ['a scratch password', scratchOwner.secret], ['a scratch password', scratchApp.secret], ...members.map((m): [string, string] => ['a session token', decodeURIComponent(m.cookie.split('=').slice(1).join('=')).split(';')[0]]),
  ]
  // A value shorter than twelve characters is an ordinary word in a development environment and proves nothing either way.
  // A writer password is always searched for from eight characters on: all five must be, whatever their length.
  const secrets = secretList.filter(([name, s]) => s.length >= (name.endsWith('writer password') ? 8 : 12))
  const secretsIn = (text: string) => [...new Set(secrets.filter(([, s]) => text.includes(s)).map(([name]) => name))]
  const agBytes = Buffer.from((await freezeRow(AG.submissionId)).bytes)
  const RAW = [agBytes.toString('base64').slice(0, 48), agBytes.toString('hex').slice(0, 48), agBytes.toString('utf8').slice(0, 48), '"syntheticAmount"', '731946205']
  const journalText = (await prisma.$queryRawUnsafe<{ t: string }[]>(`SELECT t::text AS t FROM audit_events t WHERE action_code = ANY($1::text[]) AND occurred_at >= $2::timestamptz`, Object.values(JOURNAL), cutoff)).map((r) => r.t).join('\n')
  const log106 = serverLogText()
  const places106 = { 'the server log': log106, 'the journal': journalText, 'the answers': answersText }
  const found106 = [
    ...Object.entries({ ...places106, 'this output': printedText() }).flatMap(([where, text]) => secretsIn(text).map((name) => `${name} in ${where}`)),
    ...Object.entries(places106).filter(([, text]) => RAW.some((r) => text.includes(r))).map(([where]) => `raw payload in ${where}`),
  ]
  check(
    'T106',
    'No secret, credential, raw payload or token in evidence artifacts',
    serverLogPath !== null && log106.length > 0 && journalText.length > 0 && secrets.filter(([n]) => n.endsWith('writer password')).length === WRITERS.length && found106.length === 0,
    `${secrets.length} passwords, tokens and secrets of this run are in none of the server log ${serverLogPath === null ? '(NOT FOUND)' : `(${log106.length} characters)`}, the journal, the answers and this output, and no frozen claim, envelope or amount is in the first three${found106.length ? ` — FOUND: ${found106.join('; ')}` : ''}; T128 repeats this for every evidence file once it is written`,
  )
  const sameInstant = '2026-01-01T00:00:00.123456Z'
  const paged107 = await judgedOn(
    [
      [`UPDATE ${NORMS} SET recorded_at = $2::timestamptz WHERE matched_attempt_id = $1::uuid`, AQ.attemptId, sameInstant],
      [`UPDATE ${INBOUND} SET recorded_at = $2::timestamptz WHERE id IN (SELECT envelope_id FROM ${NORMS} WHERE matched_attempt_id = $1::uuid)`, AQ.attemptId, sameInstant],
    ],
    async (tx) => {
      const walk = async (limit: number) => {
        const ids: string[] = []
        for (let after: string | undefined; ids.length <= 300; ) {
          const page = ownerRead('A9.7', await listInboundSignalsForAttemptOf(AQ.attemptId, tx, after === undefined ? { limit } : { limit, after }))
          ids.push(...page.items.map((i) => i.envelopeId))
          if (page.nextCursor === null) break
          after = page.nextCursor
        }
        return ids
      }
      const instants = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(DISTINCT e.recorded_at)::int AS n FROM ${INBOUND} e JOIN ${NORMS} x ON x.envelope_id = e.id WHERE x.matched_attempt_id = $1::uuid`, AQ.attemptId)
      return { instants: instants[0].n, walks: [await walk(7), await walk(100), await walk(7)] }
    },
  )
  const whole107 = await get(`${inventoryPath(AG.submissionId)}?limit=100`, SA.who)
  const steps107: string[] = []
  for (let after = ''; steps107.length <= 100; ) {
    const r = await get(`${inventoryPath(AG.submissionId)}?limit=1${after ? `&after=${encodeURIComponent(after)}` : ''}`, SA.who)
    if (r.status !== 200) break
    steps107.push(...r.body.items.map((i: any) => i.envelopeId))
    if (r.body.nextCursor === null) break
    after = r.body.nextCursor
  }
  check(
    'T107',
    'Cursor pagination stable across same-microsecond records',
    typeof paged107 !== 'string' && paged107.instants === 1 && paged107.walks.every((ids) => ids.length === 250 && new Set(ids).size === 250 && same(ids, paged107.walks[0])) && same(paged107.walks[0], [...paged107.walks[0]].sort()) && whole107.status === 200 && steps107.length > 5 && same(steps107, whole107.body.items.map((i: any) => i.envelopeId)),
    typeof paged107 === 'string'
      ? paged107
      : `with all 250 records of AQ planted on one microsecond (${paged107.instants} instant, rolled back), pages of 7, of 100 and of 7 again give each record once and in the same order, by identifier; the remittance inventory of AG read one by one gives the same ${steps107.length} records as in one page`,
  )
  // More evidence than the hundred pages a case may read, planted beside AQ's own and rolled back.
  const EXTRA = 9_751
  const copies = (table: string, where: string, over: string): [string, ...unknown[]] => [`INSERT INTO ${table} SELECT (jsonb_populate_record(t, jsonb_build_object(${over}))).* FROM ${table} t, generate_series(1, ${EXTRA}) n WHERE ${where}`, aqFirstPage[0].envelopeId]
  const overflow108 = await judgedOn(
    [
      copies(INBOUND, 't.id = $1::uuid', `'id', md5('t108-' || n)::uuid, 'fixture_message_id', 'T108-' || n`),
      copies(NORMS, 't.envelope_id = $1::uuid', `'id', md5('t108-n-' || n)::uuid, 'envelope_id', md5('t108-' || n)::uuid`),
    ],
    async (tx) => {
      const r = await getReconciliationCaseOf(aqOpened.body.caseId, tx)
      const [n] = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${NORMS} WHERE matched_attempt_id = $1::uuid`, AQ.attemptId)
      return { records: n.n, answer: r.ok ? `ANSWERED evidenceChanged ${r.value.evidenceChanged}` : r.code }
    },
  )
  const complete108 = (await caseRead(aqOpened.body.caseId)).body
  const cut108 = await readEveryPage(scripted([pageOf(p1, 'c1'), REFUSED_PAGE]))
  check(
    'T108',
    'Incomplete source pagination cannot be marked unchanged',
    typeof overflow108 !== 'string' && overflow108.records === 250 + EXTRA && overflow108.answer === 'CLAIMS_RECONCILIATION_EVIDENCE_INCOMPLETE' && complete108.evidenceChanged === false && complete108.boundSignalCount === 250 && !cut108.ok && partial57.ok && partial57.value !== complete108.sourceSnapshotSha256,
    `with ${typeof overflow108 === 'string' ? overflow108 : `${overflow108.records} records planted for AQ, one more than a case may read, its case answers ${overflow108.answer}`} instead of evidenceChanged false; a refused second page gives no evidence list at all; the first page alone would give another digest; read completely, the case is unchanged (${complete108.evidenceChanged})`,
  )
  const [aqSource] = await rowsOf(ATTEMPTS, 'id = $1::uuid', AQ.attemptId)
  const signals109 = pages57.flatMap((p) => p.items.map((i: any) => ({ envelopeId: i.envelopeId, envelopeSha256: i.envelopeSha256, correlation: 'BOUND', signal: i.signal })))
  const source109 = {
    organizationId: aqSource.organization_id, facilityId: aqSource.facility_id, attemptId: AQ.attemptId, outboxIntentId: AQ.intentId, outboxLastEventId: AQ.intent.latestEventId, outboxLastSequence: AQ.intent.lastSequence, attemptLastEventId: AQ.view.lastEventId, attemptLastSequence: AQ.view.lastSequence,
  }
  const moduleUrl = (file: string) => JSON.stringify(pathToFileURL(resolve(file)).href)
  // The same digests in processes of another language, time zone and arrival order.
  const digestsIn = (env: Record<string, string>, signals: unknown[]) => {
    const code = [
      `const { snapshotSha256 } = await import(${moduleUrl('src/modules/claims-exchange-reconciliation/reconciliation.snapshot.ts')})`,
      `const { fixtureRegistry, manifestSha256Of } = await import(${moduleUrl('src/modules/claims-exchange-remittance/remittance.fixture.ts')})`,
      `const { sourceReferenceOf } = await import(${moduleUrl('src/modules/claims-exchange-remittance/remittance.policy.ts')})`,
      `const { readFileSync } = await import('node:fs')`,
      `const input = JSON.parse(readFileSync(0, 'utf8'))`,
      `const snapshot = snapshotSha256(input.source)`,
      `console.log(JSON.stringify({ zone: Intl.DateTimeFormat().resolvedOptions().timeZone, digests: [snapshot.ok ? snapshot.value : snapshot.code, manifestSha256Of(fixtureRegistry), sourceReferenceOf(input.sha)] }))`,
    ].join('\n')
    const out = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', cwd: process.cwd(), env: childEnv(env), input: JSON.stringify({ source: { ...source109, boundSignals: signals }, sha: G.sourceSha256 }), maxBuffer: 16 * 1024 * 1024, timeout: 60_000 })
    return JSON.parse((out.stdout ?? '').split(/\r?\n/).find((l) => l.startsWith('{"zone"')) ?? `{"zone":"","digests":["exit ${out.status}"]}`) as { zone: string; digests: string[] }
  }
  const interleaved = [...signals109.filter((_, i) => i % 3 === 1), ...signals109.filter((_, i) => i % 3 === 0), ...signals109.filter((_, i) => i % 3 === 2)]
  const runs109 = [
    digestsIn({ LC_ALL: 'C', LANG: 'C', TZ: 'UTC' }, signals109), digestsIn({ LC_ALL: 'tr_TR.UTF-8', LANG: 'tr_TR.UTF-8', TZ: 'Asia/Dubai' }, [...signals109].reverse()), digestsIn({ LC_ALL: 'ar_AE.UTF-8', LANG: 'ar_AE.UTF-8', TZ: 'America/New_York' }, interleaved),
  ]
  const expected109 = [aqDigest.digest, REMIT_MANIFEST, h69.sourceReference]
  check(
    'T109',
    'Deterministic digests independent of locale/arrival order',
    runs109.every((r) => same(r.digests, expected109)) && new Set(runs109.map((r) => r.zone)).size === 3 && signals109.length === 250 && complete108.sourceSnapshotSha256 === aqDigest.digest,
    `in three processes with other languages and time zones (${runs109.map((r) => r.zone).join(', ')}), AQ's 250 records in order, reversed and interleaved give the snapshot digest ${aqDigest.digest.slice(0, 12)}… that is stored and that this suite works out from the rows itself, and the same fixture manifest and source reference${runs109.every((r) => same(r.digests, expected109)) ? '' : ` — GOT: ${runs109.map((r) => r.digests.map((d) => String(d).slice(0, 12)).join('/')).join(' | ')}`}`,
  )
  const ROUTES: Record<string, string[]> = {
    'A9.1': ['post BASE', 'post ${BASE}/:versionId/reviews', 'post ${BASE}/:versionId/suspensions', 'get ${BASE}/scopes/:routeType/:environment', 'get ${BASE}/:versionId'],
    'A9.2': ['get /:facilityId/claims-exchange-route-candidates/:routeType/:environment'], 'A9.3': ['get /:encounterId/exchange-intents/:kind/:routeType/:environment{/:sourceId}'], 'A9.4': ['get /:submissionId/dubai-claim-mappings/:messageFamily/:mode/:routeType/:environment'],
    'A9.5': ['post /:submissionId/outbox-intents', 'get /:submissionId/outbox-intents', 'post /:intentId/events', 'get /:intentId'], 'A9.6': ['post /:intentId/synthetic-attempts', 'post /:attemptId/synthetic-invocations', 'get /:attemptId'], 'A9.7': ['get /:attemptId/inbound-signals'],
    'A9.8': ['post /:attemptId/reconciliation-cases', 'get /:attemptId/reconciliation-cases', 'post /:caseId/events', 'get /:caseId', 'get /:facilityId/reconciliation-queue'],
    'A9.9': ['post /:id/synthetic-remittance-evidence', 'get /:id/remittance-evidence', 'get /:id', 'get /:id/a7-handoff'],
  }
  const declared110 = OWNERS.map((o) => ({ tag: o.tag, routes: [...committedProductionCodeOf([o.dir]).code.matchAll(/Router\.(get|post|put|patch|delete|all|use)\(\s*(?:[`']([^`']*)[`']|([A-Z]+))/g)].map((m) => `${m[1]} ${m[2] ?? m[3]}`) }))
  const otherRoutes = declared110.filter((d) => !sameSet(d.routes, ROUTES[d.tag])).map((d) => d.tag)
  const LIVE = /\b(fetch|setInterval|createServer|connect|request)\(|https?:\/\/|\bnew (Worker|WebSocket|XMLHttpRequest|Agent)\b|node-cron|nodemailer|sendMail/
  const live110 = phaseProduction.files.filter((f) => LIVE.test(committedCode(f)))
  const paths110: [string, string][] = [
    ['POST', '/api/claim-transport-attempts/send'], ['POST', `${TRANSPORT_PATH}/${AG.attemptId}/transmit`], ['POST', `/api/claim-outbox-intents/${AG.intentId}/dispatch`], ['POST', `/api/claim-submissions/${AG.submissionId}/send`], ['POST', '/api/webhooks/dhpo'], ['POST', '/api/webhooks/payer'], ['POST', signalsPath(AG.attemptId)],
    ['POST', '/api/inbound-evidence'], ['POST', '/api/payouts'], ['POST', '/api/payments'], ['POST', '/api/remittances'], ['POST', `${evidencePath(G.envelopeId)}/post`], ['POST', `${CASE_PATH}/${agCase.caseId}/resend`], ['POST', '/api/phase-closure'], ['GET', '/api/phase-closure'], ['POST', '/api/jobs'], ['POST', '/api/claims-exchange/live'],
  ]
  const answers110 = await during(async () => {
    const out: string[] = []
    for (const [method, path] of paths110) {
      const r = await api(method, path, method === 'GET' ? undefined : {}, asAdmin)
      if (r.status !== 404) out.push(`${method} ${path} ${r.status}`)
    }
    return out
  })
  const hosts110 = [...new Set(connectionHosts.filter((h) => !isLoopback(h)))]
  check(
    'T110',
    'No live endpoints, background workers, senders or payout routes added',
    otherRoutes.length === 0 && live110.length === 0 && networkImports.length === 0 && answers110.r.length === 0 && answers110.still && hosts110.length === 0 && objectAt('HEAD', 'backend/src/app.ts') === objectAt('origin/main', 'backend/src/app.ts'),
    `the nine modules declare exactly their ${Object.values(ROUTES).flat().length} accepted routes${otherRoutes.length ? ` — DIFFERENT: ${otherRoutes.join(', ')}` : ''}; no production file of the phase opens a connection, a server, a worker or an interval (${live110.join(', ') || 'none'}); ${paths110.length} sending, webhook, payment, payout, job and closure paths answer 404${answers110.r.length ? ` — NOT SO: ${answers110.r.join(', ')}` : ''}; every connection of this process so far stayed on this machine (${hosts110.join(', ') || 'none elsewhere'})`,
  )

  // ---------------------------------------------------------------- 12: full nested regression (T111–T120)
  section('12 Full nested regression: A9.9 run once, nesting A9.8 -> … -> A9.1 -> A8.10 -> … -> A6 and the CRG paths; every level read from its own complete log, every FAIL line kept with its suite and reason, and every branch-only cause proved again on this branch')
  const preserved111 = await preservedState()
  const strangers111 = preserved111.grown.filter((t) => !allowedGrowth(t))
  // The partial role's last use: removed now, because the nested suites each require that no SYNTHETIC_ role exists.
  await removeSyntheticRoles()
  const foreignSyntheticRoles = (await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_' } }, select: { code: true, createdAt: true } })).map((r) => `${r.code} (created ${r.createdAt.toISOString()})`)
  progress(foreignSyntheticRoles.length === 0 ? 'no SYNTHETIC_ role exists before the nested chain' : `SYNTHETIC_ role(s) left by another suite before the nested chain: ${foreignSyntheticRoles.join(', ')}`)
  await apiReady('the A9.9 and backward regression chain')
  // T120: what the A7 and A8 tables held before the chain must still be there after it. A fresh database holds no such row
  // and no scenario above writes one (T077, T078), so one complete synthetic history is recorded here first, each row
  // through its own owner's route: an empty table could not show that anything was kept.
  const historyTables120 = [...a7History.tables, ...a8History.tables]
  // Each row by its identity, with the SHA-256 of its whole stored text as its fingerprint.
  type HistoryRows = Record<string, Map<string, string>>
  const historyRows = async () => {
    const rows: HistoryRows = {}
    for (const t of historyTables120) rows[t] = new Map((await prisma.$queryRawUnsafe<{ id: string; sha: string }[]>(`SELECT id::text AS id, encode(sha256(convert_to(t::text, 'UTF8')), 'hex') AS sha FROM "${t}" t ORDER BY id`)).map((r) => [r.id, r.sha]))
    return rows
  }
  const databaseClock = async () => (await prisma.$queryRawUnsafe<{ t: string }[]>('SELECT clock_timestamp()::text AS t'))[0].t
  const newIds = (before: HistoryRows, after: HistoryRows, t: string) => [...after[t].keys()].filter((id) => !before[t].has(id))
  // A new row is accounted for only by the journal entry its own owner wrote for it in that time. The entries of an
  // evidence case are journaled as their case, so each must belong to a case that is accounted for.
  const accountFor = async (before: HistoryRows, after: HistoryRows, since: string) => {
    const unaccounted: string[] = []
    for (const t of historyTables120) {
      const ids = newIds(before, after, t)
      if (ids.length === 0) continue
      const entity = HISTORY_ENTITY[t]
      const [found] = t === 'evidence_case_entries'
        ? await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM evidence_case_entries e WHERE e.id = ANY($1::uuid[]) AND e.assembly_id = ANY($2::uuid[])`, ids, newIds(before, after, 'evidence_case_snapshots'))
        : await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(DISTINCT entity_id)::int AS n FROM audit_events WHERE entity_type = $1 AND entity_id = ANY($2::uuid[]) AND occurred_at >= $3::timestamptz`, entity ?? '', ids, since)
      if (found.n !== ids.length) unaccounted.push(`${t} ${ids.length - found.n}`)
    }
    return unaccounted
  }
  let historyRefs: { a7: { claimId: string; submissionId: string; id: string; reference: string }; a8: { claimId: string; submissionId: string; id: string } } | null = null
  const recordHistory = async () => {
    const c7 = await claimThrough('A7 history', HOME, FS)
    const reference = `SYN-${runToken}-HISTORY`.toUpperCase()
    const source = must('A7.1 source', await post(`/api/claim-submissions/${c7.submissionId}/revenue-source-evidence`, { sourceKind: 'INTERNAL_SYNTHETIC', sourceReference: reference })).revenueSourceEvidenceId
    const classification = must('A7.2 classification', await post(`/api/revenue-source-evidence/${source}/classifications`, {})).classificationId
    must('A7.3 readiness', await post(`/api/revenue-evidence-classifications/${classification}/adjudication-readiness`, {}))
    const evidenceCase = must('A7.4 case', await post(`/api/claim-submissions/${c7.submissionId}/revenue-evidence-cases`, {})).caseId
    must('A7.5 assessment', await post(`/api/revenue-evidence-cases/${evidenceCase}/closure-prerequisite-assessments`, {}))
    // A Claim frozen twice with no A6.9 link between the freezes: the condition A8.1 accepts as an exception. A8.2 to A8.9
    // then carry it to its internal closure, each step by a member its owner accepts.
    const c8 = await claimThrough('A8 history', HOME, FS)
    must('A8 revoke', await post(`/api/claims/${c8.claimId}/review-decisions`, { draftAssessmentId: c8.draft.id, assemblyFingerprint: c8.draft.assemblyFingerprint, decisionCode: 'REVOKE', referencedApprovalId: c8.approvalId }, HOME.approver))
    await freezeOf(HOME, c8.claimId, c8.pricingId)
    const intake = must('A8.1 intake', await post(`/api/claims/${c8.claimId}/exception-intake`, { sourceKind: 'REVENUE_TIMELINE', sourceRecordId: c8.claimId, sourceContractVersion: 'A7-REVENUE-TIMELINE-1', exceptionReasonCode: 'PROVENANCE_CONFLICT' }))
    const [assignee, reviewer, verifier, decider, target, returner, confirmer] = [OR, OG, TA, TB, RA, RB, SB]
    const step = async (route: string, idKey: string, body: Record<string, unknown>, who: Who) => must(`A8 ${String(body.eventCode)}`, await post(`/api/claims/${c8.claimId}/exceptions/${intake.exceptionIntakeId}/${route}`, body, who))[idKey] as string
    await step('triage-events', 'triageEventId', { eventCode: 'TRIAGE_CLASSIFY', categoryCode: 'HUMAN_REVIEW', priorityCode: 'ROUTINE' }, asAdmin)
    await step('triage-events', 'triageEventId', { eventCode: 'ASSIGN_OWNER', assignedMemberId: assignee.membershipId }, asAdmin)
    const link = await step('investigation-events', 'investigationEventId', { eventCode: 'LINK_EVIDENCE_REFERENCE', evidenceKind: 'INTAKE_BASIS', evidenceRecordId: intake.basisRecordId, evidenceContractVersion: 'A8-EXCEPTION-INTAKE-1' }, assignee.who)
    const finding = await step('investigation-events', 'investigationEventId', { eventCode: 'RECORD_FINDING', linkedEvidenceEventId: link, findingCode: 'FURTHER_REVIEW_REQUIRED' }, assignee.who)
    const actionCode = 'REQUEST_INTERNAL_DOCUMENTATION_CHECK'
    const proposal = await step('remediation-events', 'remediationEventId', { eventCode: 'PROPOSE_ACTION', actionCode, findingEventId: finding, rationaleCode: 'INSUFFICIENT_EVIDENCE' }, assignee.who)
    await step('remediation-events', 'remediationEventId', { eventCode: 'REVIEW_ACTION', proposalEventId: proposal, decisionCode: 'APPROVE_PROPOSAL' }, reviewer.who)
    const report = await step('remediation-work-events', 'workEventId', { eventCode: 'RECORD_WORK_REPORT', approvedProposalEventId: proposal, workCode: WORK_CODE_OF_ACTION[actionCode], basisReferenceKind: 'INVESTIGATION_FINDING', basisReferenceId: finding }, assignee.who)
    const verification = await step('remediation-work-events', 'workEventId', { eventCode: 'VERIFY_WORK_REPORT', workReportEventId: report, verificationCode: 'EVIDENCE_SUPPORTED' }, verifier.who)
    const escalation = await step('escalation-events', 'escalationEventId', { eventCode: 'ESCALATE_FOR_REVIEW', reasonCode: 'NEEDS_SUPERVISOR_REVIEW', targetMemberId: target.membershipId }, assignee.who)
    const acknowledgement = await step('escalation-events', 'escalationEventId', { eventCode: 'ACKNOWLEDGE_ESCALATION', escalationEventId: escalation }, target.who)
    await step('escalation-events', 'escalationEventId', { eventCode: 'RECORD_FOLLOWUP', acknowledgementEventId: acknowledgement, followupCode: 'SOURCE_RECHECK_RECORDED', sourceEventId: finding }, target.who)
    const returned = await step('escalation-events', 'escalationEventId', { eventCode: 'RETURN_TO_OWNER', escalationEventId: escalation, returnReasonCode: 'FOLLOWUP_RECORDED' }, returner.who)
    const request = await step('resolution-events', 'resolutionEventId', { eventCode: 'REQUEST_INTERNAL_RESOLUTION', verificationEventId: verification, reasonCode: 'VERIFIED_INTERNAL_WORK' }, assignee.who)
    const resolved = await step('resolution-events', 'resolutionEventId', { eventCode: 'DECIDE_INTERNAL_RESOLUTION', requestEventId: request, decisionCode: 'CONFIRM_INTERNAL_RESOLUTION' }, decider.who)
    await step('closure-events', 'closureEventId', { eventCode: 'CONFIRM_INTERNAL_CLOSURE', resolutionDecisionEventId: resolved, closureReasonCode: 'TERMINAL_FOLLOWUP_REVIEWED', basisReferenceKind: 'ESCALATION_RETURN', basisReferenceId: returned }, confirmer.who)
    historyRefs = { a7: { claimId: c7.claimId, submissionId: c7.submissionId, id: source, reference }, a8: { claimId: c8.claimId, submissionId: c8.submissionId, id: intake.exceptionIntakeId } }
  }
  // S14 on a history that exists: both owner readers, for both Claims and their submissions, in one read-only snapshot with the
  // A6.7 freeze each belongs to. What is wrong with the answers is returned by name.
  const readThrough = async () => {
    const refs = historyRefs
    if (refs === null) return { problems: ['no recorded history to read'], answer: '' }
    const of = async (ids: { claimId: string; submissionId: string }, tx: Parameters<typeof getExceptionIntakesOf>[1]) => ({ freeze: ownerRead('A6.7', await readFrozenIdentity(ids.submissionId, tx)), ...(await a7a8Of(ids, tx)) })
    const journalBefore = await a7a8Journal([...A7_ENTITIES, ...A8_ENTITIES])
    const before = await historyRows()
    const read = await withReadSnapshot(undefined, async (tx) => ({ a7: await of(refs.a7, tx), a8: await of(refs.a8, tx), readOnly: await readOnlyOf(tx) }), { timeoutMs: 60_000 }).catch((error: unknown) => (error instanceof Error ? error.message.slice(0, 200) : 'unknown error'))
    if (typeof read === 'string') return { problems: [read], answer: '' }
    const after = await historyRows()
    const [source, intake] = [read.a7.revenue.items[0], read.a8.exceptions.items[0]]
    const conditions = {
      'one read-only snapshot': read.readOnly === 'on',
      'each freeze names its Claim': read.a7.freeze.claimId === refs.a7.claimId && read.a7.freeze.submissionId === refs.a7.submissionId && read.a8.freeze.claimId === refs.a8.claimId && read.a8.freeze.submissionId === refs.a8.submissionId,
      'A7.1 identity': read.a7.revenue.items.length === 1 && source.revenueSourceEvidenceId === refs.a7.id && source.claimSubmissionId === refs.a7.submissionId && source.sourceKind === 'INTERNAL_SYNTHETIC' && source.sourceReference === refs.a7.reference,
      'A8.1 identity': read.a8.exceptions.items.length === 1 && intake.exceptionIntakeId === refs.a8.id && intake.claimId === refs.a8.claimId && intake.organizationId === read.a8.freeze.organizationId && intake.sourceRecordId === refs.a8.claimId,
      'neither history shows under the other Claim': read.a7.exceptions.items.length === 0 && read.a8.revenue.items.length === 0,
      'references only': read.a7.revenue.items.every((i) => sameSet(Object.keys(i), REVENUE_FIELDS)) && read.a8.exceptions.items.every((i) => sameSet(Object.keys(i), INTAKE_FIELDS)),
      'reading changed no row and journaled no action': lostRows(before, after).length === 0 && historyTables120.every((t) => after[t].size === before[t].size) && (await a7a8Journal([...A7_ENTITIES, ...A8_ENTITIES])) === journalBefore,
    }
    return { problems: notMet(conditions), answer: stable({ a7: read.a7, a8: read.a8 }) }
  }
  const historyStart = await historyRows()
  const historyClock = await databaseClock()
  // A refused step fails T120 with its reason; it does not end a run whose other checks can still be judged.
  const historyProblem = await recordHistory().then(
    () => '',
    (error: unknown) => {
      if (error instanceof RunAborted) throw error
      return error instanceof Error ? error.message.slice(0, 200) : 'unknown error'
    },
  )
  const historyBefore = await historyRows()
  const readBefore = await readThrough()
  const seedUnaccounted = await accountFor(historyStart, historyBefore, historyClock)
  const emptyHistory = historyTables120.filter((t) => historyBefore[t].size === 0)
  progress(historyProblem || emptyHistory.length ? `A7/A8 history before the chain INCOMPLETE: ${historyProblem || `no row in ${emptyHistory.join(', ')}`}` : `A7/A8 history before the chain: a row in each of ${historyTables120.length} tables`)
  warningPhase = 'nested chain'
  const chainClock = await databaseClock()
  const a99Chain = run(`npm run ${A99_SCRIPT}`)
  const a99Log = `a910-nested-a99-${runId}.log`
  writeFileSync(a99Log, a99Chain.output)
  await waitFor(databaseUp, 90_000)
  await apiReady('the checks after the regression chain')
  const historyAfter = await historyRows()
  const historyLost = lostRows(historyBefore, historyAfter)
  const readAfter = await readThrough()
  const readProblems = [...new Set([...readBefore.problems, ...readAfter.problems, ...(readBefore.answer === readAfter.answer ? [] : ['another answer after the chain'])])]
  const chainUnaccounted = await accountFor(historyBefore, historyAfter, chainClock)
  const historyCount = (rows: HistoryRows) => Object.values(rows).reduce((n, list) => n + list.size, 0)
  const historyKept = historyProblem === '' && historyTables120.length === 14 && emptyHistory.length === 0 && historyLost.length === 0 && seedUnaccounted.length === 0 && chainUnaccounted.length === 0 && readProblems.length === 0
  // Every row identity and fingerprint, immediately before and after the chain, in an evidence file of its own (T128).
  const historyLog = `a910-history-rows-${runId}.log`
  const historyRecord = [
    `A9.10 — the 14 A7 and A8 tables around the nested regression, run ${runId}: table, row identity, SHA-256 before, SHA-256 after`,
    ...historyTables120.flatMap((t) => [
      `${t}: ${historyBefore[t].size} row(s) before, ${historyAfter[t].size} after, ${newIds(historyBefore, historyAfter, t).length} new`,
      ...[...historyBefore[t]].map(([id, sha]) => `${t}\t${id}\t${sha}\t${historyAfter[t].get(id) ?? 'LOST'}`),
      ...newIds(historyBefore, historyAfter, t).map((id) => `${t}\t${id}\tNEW\t${historyAfter[t].get(id)}`),
    ]),
    '',
  ].join('\n')
  writeFileSync(historyLog, historyRecord)
  const historyText = historyKept
    ? `all ${historyCount(historyBefore)} rows the ${historyTables120.length} A7 and A8 tables held before the chain are there after it, each by its identity and SHA-256 (per table ${historyTables120.map((t) => historyBefore[t].size).join('/')}); the ${historyCount(historyAfter) - historyCount(historyBefore)} new rows of the nested suites are counted apart, each with the journal entry of its own owner; backend/${historyLog} lists them all. S14: A7.1's and A8.1's own readers, in one read-only snapshot with the A6.7 freezes, gave the recorded source and exception under exactly their own submission and Claim, as references without an amount or a payment, and the same answers after the chain; reading changed no row and journaled no action`
    : `A7/A8 HISTORY NOT PROVED KEPT: ${[historyProblem, emptyHistory.length ? `no row before the chain in ${emptyHistory.join(', ')}` : '', historyLost.length ? `rows lost or changed: ${historyLost.join(', ')}` : '', seedUnaccounted.length ? `rows of this suite without their owner's journal entry: ${seedUnaccounted.join(', ')}` : '', chainUnaccounted.length ? `new rows without their owner's journal entry: ${chainUnaccounted.join(', ')}` : '', readProblems.length ? `S14 read-through: ${readProblems.join(', ')}` : ''].filter(Boolean).join('; ') || `${historyTables120.length} tables, not 14`}`
  if (!historyKept) progress(historyText)
  const abortedText = /RUN ABORTED|uncaught error|INVALID RUN/
  for (const text of a99Chain.output.split(/\r?\n/).filter((l) => /^\[A9\.9\] T\d{3} .* \.{3,} FAIL/.test(l) || (l.startsWith('[A9.9] ') && abortedText.test(l)))) progress(`nested: ${text.slice(0, 300)}`)
  const a99Digests = new Map([...a99Chain.output.matchAll(/(a99-[a-z0-9-]+-A99-\d{13}\.log) ([0-9a-f]{64})/g)].map((m) => [m[1], m[2]]))
  const nested = nestedEntriesOf(a99Chain.output, (name) => (existsSync(name) ? readFileSync(name) : null), sha256Of)
  const liveTables = await dbTables()
  const referencing = async (targets: string[]) =>
    (
      await prisma.$queryRawUnsafe<{ t: string }[]>(
        `SELECT DISTINCT c.conrelid::regclass::text AS t FROM pg_constraint c WHERE c.contype = 'f' AND c.confrelid::regclass::text = ANY($1::text[]) AND NOT (c.conrelid::regclass::text = ANY($1::text[])) ORDER BY 1`,
        targets,
      )
    ).map((r) => r.t)
  const LATER = ['A9.5', 'A9.6', 'A9.7', 'A9.8', 'A9.9']
  const nestedFacts = branchFactsOf(
    { gitArgs, gitOk: (args) => spawnSync('git', args, { encoding: 'utf8' }).status === 0 },
    {
      branch: a910Branch,
      harnessDir: HARNESS_DIR,
      priorTables: [INTENTS, OEVENTS, ATTEMPTS, TEVENTS, INBOUND, NORMS, CASES, CEVENTS, ENVS, INTERPS],
      priorReferencers: [ATTEMPTS, TEVENTS],
      transportReferencers: [NORMS, CASES, ENVS],
      // A9.7's staging call is used outside A9.7 only by the merged A9.8 and A9.9 harnesses and this suite's own, never by
      // production code.
      stagingOwner: {
        moduleDir: ownerOf('A9.7').dir, service: `${ownerOf('A9.7').dir}/inbound.service.ts`, harnessDir: 'backend/src/integration/a9-inbound-evidence', functionName: 'ingestSyntheticInboundFixture',
        mergedCallerDirs: ['backend/src/integration/a9-exchange-reconciliation', 'backend/src/integration/a9-remittance-evidence'],
      },
      priorModuleDirs: LATER.map((tag) => ownerOf(tag).dir),
      mergedPackages: Object.fromEntries(LATER.map((tag) => [tag, { branch: ownerOf(tag).branch, register: ownerOf(tag).register, migrationDir: `backend/prisma/migrations/${ownerOf(tag).migration}` }])),
      a94Merge: ownerOf('A9.4').merge,
      ownPath: (path) => ALLOWLIST.includes(path),
      script: SCRIPT,
      remittancePermissions: A9_PERMISSIONS.filter((p) => p.includes('remittance')),
      priorOwnerDirs: OWNERS.map((o) => o.dir),
      // A9.2's service is read by its own route and by the approved consumers, each through the service, never its repository.
      routeServiceConsumers: [
        `${ownerOf('A9.2').dir}/route.route.ts`, `${ownerOf('A9.3').dir}/exchange-intent.service.ts`, `${ownerOf('A9.4').dir}/map.owner-readers.ts`, `${ownerOf('A9.5').dir}/outbox.owner-readers.ts`, `${ownerOf('A9.6').dir}/transport.service.ts`,
      ],
      // The four bundled A7 harnesses whose table patterns CRG-01's CRG-G08 reviews.
      crgBundledHarnesses: ['a7-evidence-classification', 'a7-evidence-gate', 'a7-evidence-case', 'a7-case-prerequisite'].map((dir) => committedFiles(`backend/src/integration/${dir}`).find((p) => p.endsWith('.integration.ts')) ?? ''),
    },
    {
      liveTables,
      appliedChecksumsMatch: checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length,
      v1CodingTables: liveTables.filter((t) => /^coding_release/.test(t)).length,
      referencingPrior: await referencing([INTENTS, OEVENTS]),
      referencingTransport: await referencing([ATTEMPTS, TEVENTS]),
    },
    { headNow: git('rev-parse HEAD'), atThisHead: gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a910Branch}`]) === git('rev-parse HEAD') && git('rev-parse HEAD') === headAtStart, cleanAtStart: dirtyAtStart.length === 0 },
  )
  const prover = createProver(nested.entries, nestedFacts)
  const proofOf = (e: NestedEntry) => (e.rule === null ? 'UNCATEGORIZED' : prover.proved(e) ? 'proved' : 'NOT PROVED')

  // One level, judged on its own complete output: it reached its summary, every one of T001 to T130 is printed once, the
  // summary agrees, each FAIL is a written rule whose cause holds on this branch, and every other check PASSes.
  type Level = { tag: string; log: string; failing: string[]; substantive: number; problems: string[]; summary: string }
  const verifiedText = (outer: string) => {
    const l = nested.logs.find((x) => x.outer === outer && x.verified)
    return l === undefined ? { name: '', text: '' } : { name: l.name, text: readFileSync(l.name).toString('utf8') }
  }
  const levelOf = (tag: string, name: string, text: string, entries: NestedEntry[]): Level => {
    const rows = suiteLines(text, tag).filter((row) => /^T\d{3}$/.test(row.id))
    const failing = rows.filter((row) => row.verdict === 'FAIL').map((row) => row.id)
    const summary = text.match(new RegExp(`^\\[${tag.replace('.', '\\.')}\\] automated summary: (\\d+)/(\\d+) PASS`, 'm'))
    const ruled = (id: string) => (RULES[tag]?.[id] ?? null) !== null
    const everyId = Array.from({ length: 130 }, (_, i) => `T${String(i + 1).padStart(3, '0')}`)
    const unproved = entries.filter((e) => proofOf(e) !== 'proved').map((e) => e.id)
    const unruled = rows.filter((row) => row.verdict !== 'PASS' && !ruled(row.id)).map((row) => row.id)
    const problems = [
      name === '' ? 'its log was not found through the digests of its parents' : '', summary === null ? 'no summary' : '',
      text.split(/\r?\n/).some((l) => l.startsWith(`[${tag}] `) && !/^\[[^\]]+\] +(?:nested: |T\d{3})/.test(l) && abortedText.test(l)) ? 'the run was aborted' : '',
      sameSet(rows.map((row) => row.id), everyId) && rows.length === 130 ? '' : `${rows.length} check lines instead of T001 to T130 once each`,
      Number(summary?.[1]) === 130 - failing.length && Number(summary?.[2]) === 130 ? '' : `its summary ${summary?.[1]}/${summary?.[2]} does not agree with its lines`,
      unruled.length ? `failures without a written rule: ${unruled.join(', ')}` : '', unproved.length ? `cause not re-proved on this branch: ${[...new Set(unproved)].join(', ')}` : '',
      sameSet([...new Set(entries.map((e) => e.id))], failing) ? '' : 'its failures and the nested evidence differ',
    ].filter(Boolean)
    return { tag, log: name, failing, substantive: rows.filter((row) => row.verdict === 'PASS' && !ruled(row.id)).length, problems, summary: summary === null ? 'no summary' : `${summary[1]}/${summary[2]}` }
  }
  const ownLines = (tag: string) => nested.entries.filter((e) => e.outer === tag && e.tags.length === 0)
  const levelText = (l: Level) =>
    l.problems.length
      ? `${l.tag}: ${l.problems.join('; ')}`
      : `${l.tag} ${l.summary}: all ${l.substantive} checks outside its written branch-only rules PASS; its ${l.failing.length} failure(s) (${l.failing.join(', ') || 'none'}) are written rules whose cause is proved again here`
  const a99Level = levelOf('A9.9', a99Log, a99Chain.output, ownLines('A9.9'))
  const nestedLevel = (tag: string) => {
    const l = verifiedText(tag)
    return levelOf(tag, l.name, l.text, ownLines(tag))
  }
  check('T111', 'A9.9 owner T001–T130 executes with substantive gates retained', a99Level.problems.length === 0 && a99Level.substantive >= 115 && existsSync(a99Log) && foreignSyntheticRoles.length === 0 && memoStartOk, `${levelText(a99Level)}; \`npm run ${A99_SCRIPT}\` ran as a separate process at this HEAD, its output kept in backend/${a99Log}`)
  const single = (id: string, title: string, tag: string) => {
    const level = nestedLevel(tag)
    check(id, title, level.problems.length === 0 && level.substantive >= 100, `${levelText(level)}; read from backend/${level.log || '(not found)'}, whose digest its parent printed`)
    return level
  }
  const levels112 = [
    single('T112', 'A9.8 owner T001–T130 executes with substantive gates retained', 'A9.8'), single('T113', 'A9.7 owner T001–T130 executes with substantive gates retained', 'A9.7'),
    single('T114', 'A9.6 owner T001–T130 executes with substantive gates retained', 'A9.6'), single('T115', 'A9.5 owner T001–T130 executes with substantive gates retained', 'A9.5'),
  ]
  const levels116 = ['A9.4', 'A9.3', 'A9.2', 'A9.1'].map(nestedLevel)
  check(
    'T116',
    'A9.4→A9.1 chain executes with owner requirements preserved',
    levels116.every((l) => l.problems.length === 0 && l.substantive >= 90),
    levels116.map(levelText).join(' | '),
  )
  // A7.10 is deeper than the last printed digest. Its log is reached by the names each verified level prints, and what
  // it says must be exactly what the digest-verified parents printed of it.
  const namedLogs = new Map<string, string>()
  const follow = [verifiedText('A8.9').text]
  while (follow.length > 0) {
    for (const [name] of (follow.pop() as string).matchAll(/\ba8\d-nested-A8\d-\d{13}\.log\b/g)) {
      if (namedLogs.has(name) || !existsSync(name)) continue
      const text = readFileSync(name).toString('utf8')
      namedLogs.set(name, text)
      follow.push(text)
    }
  }
  const a710Name = [...namedLogs.keys()].find((name) => name.startsWith('a81-nested-')) ?? ''
  const a710Entries = nested.entries.filter((e) => e.full[e.full.length - 1] === 'A7.10')
  const levels117 = [nestedLevel('A8.10'), levelOf('A7.10', a710Name, namedLogs.get(a710Name) ?? '', a710Entries)]
  check(
    'T117',
    'A8.10 and A7.10 integration closures remain materially true',
    levels117.every((l) => l.problems.length === 0 && l.substantive >= 100) && a710Entries.length > 0,
    `${levels117.map(levelText).join(' | ')}; A7.10 is read from backend/${a710Name || '(not found)'}, and its failures are those the digest-verified logs above it print`,
  )
  // The CRG checkpoints. CRG-01 defers what later packages were to prove: the validation, receipt and freeze part of it is
  // CRG-01B's, and every one of those must PASS there. CRG-01 has 139 checks: 56 deferred, 5 blocked, 78 judged. CRG-G08
  // fails on a branch that adds a table and passes on this one, which adds none, so 70 PASS here and 8 are written rules.
  type CrgLine = { id: string; verdict: string }
  const crgLines = (text: string, tag: string): CrgLine[] =>
    text.split(/\r?\n/).flatMap((line) => {
      const m = line.startsWith(`[${tag}] `) ? line.slice(tag.length + 3).match(/^((?:CRGB?|B)-[A-Z0-9]+) .* \.{2,} (PASS|FAIL|N\/A|DEFERRED|BLOCKED|EXCEPTION)\b/) : null
      return m ? [{ id: m[1], verdict: m[2] }] : []
    })
  const crgB = verifiedText('CRG-01B')
  const crgAName = crgB.text.match(/\bcrgb-nested-crga-CRGB-\d{13}\.log\b/)?.[0] ?? ''
  const bLines = crgLines(crgB.text, 'CRG-01B')
  const aLines = crgLines(crgAName !== '' && existsSync(crgAName) ? readFileSync(crgAName).toString('utf8') : '', 'CRG-01')
  const idsWith = (lines: CrgLine[], verdict: string) => lines.filter((l) => l.verdict === verdict).map((l) => l.id)
  const crgEntries = nested.entries.filter((e) => ['CRG-01', 'CRG-01B'].includes(e.full[e.full.length - 1]))
  const crgUnproved = crgEntries.filter((e) => proofOf(e) !== 'proved').map((e) => `${levelKey(e)} ${e.id}`)
  const crgUnruled = [...idsWith(aLines, 'FAIL').filter((id) => !RULES['CRG-01']?.[id]).map((id) => `CRG-01 ${id}`), ...idsWith(bLines, 'FAIL').filter((id) => !RULES['CRG-01B']?.[id]).map((id) => `CRG-01B ${id}`)]
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `CRG-${String(from + i).padStart(3, '0')}`)
  const MATERIAL = [...range(51, 90), 'CRG-119', 'CRG-122', 'CRG-126', 'B-G01', 'B-G02', 'B-G03', 'B-G04', 'B-G05', 'CRGB-G02', 'CRGB-G04', 'CRGB-G06', 'CRGB-G07']
  const bPass = idsWith(bLines, 'PASS')
  const immaterial = MATERIAL.filter((id) => !bPass.includes(id))
  const countsOf118 = (lines: CrgLine[]) => (['PASS', 'FAIL', 'DEFERRED', 'BLOCKED'] as const).map((v) => idsWith(lines, v).length).join('/')
  check(
    'T118',
    'CRG validation/receipt/freeze invariants remain materially true',
    immaterial.length === 0 && crgUnruled.length === 0 && crgUnproved.length === 0 && bLines.length === 64 && new Set(bLines.map((l) => l.id)).size === 64 && idsWith(bLines, 'PASS').length + idsWith(bLines, 'FAIL').length === 64 && idsWith(aLines, 'DEFERRED').length === 56 && idsWith(aLines, 'BLOCKED').length === 5 &&
      new Set(aLines.map((l) => l.id)).size === aLines.length && idsWith(aLines, 'PASS').length === 70 && idsWith(aLines, 'PASS').includes('CRG-G08') && idsWith(aLines, 'N/A').length + idsWith(aLines, 'EXCEPTION').length === 0,
    `CRG-01B: ${MATERIAL.length} checks of validation, receipts, handoff and freeze (CRG-051 to CRG-090, rollback, exact HEAD, 5xx and its gates) ${immaterial.length === 0 ? 'all PASS' : `— NOT PASS: ${immaterial.join(', ')}`}; PASS/FAIL/DEFERRED/BLOCKED ${countsOf118(bLines)} in CRG-01B and ${countsOf118(aLines)} in CRG-01, whose deferred and blocked items stay as accepted; every failure is a written rule proved again here${crgUnruled.length || crgUnproved.length ? ` — NOT SO: ${[...crgUnruled, ...crgUnproved].slice(0, 6).join(', ')}` : ''}`,
  )
  // The nested evidence: every original FAIL line of every level, verbatim, with its suite, reason, rule and re-proof, and
  // every pg client warning in the nested logs with the suite in whose output it appears.
  const nestedTexts: { name: string; text: string }[] = [{ name: a99Log, text: a99Chain.output }, ...nested.logs.filter((l) => l.verified).map((l) => ({ name: l.name, text: readFileSync(l.name).toString('utf8') }))]
  const nestedWarnings = nestedTexts.flatMap(({ name, text }) => {
    const lines = text.split(/\r?\n/)
    return lines.flatMap((line, i) => {
      if (!/Calling client\.query\(\) when the client is already executing a query/.test(line)) return []
      const before = lines.slice(0, i).findLast((l) => /^\[[A-Z][A-Z0-9.-]*\] /.test(l)) ?? ''
      return [{ name, line: i + 1, text: line, origin: before.match(/^\[([^\]]+)\]/)?.[1] ?? '', context: before.slice(0, 160) }]
    })
  })
  const unattributed = nestedWarnings.filter((w) => w.origin === '' || w.origin === TAG)
  const evidenceLog = `a910-nested-evidence-${runId}.log`
  const proofKinds = [...new Set(nested.entries.flatMap((e) => e.rule?.proofs ?? []))].sort()
  const evidenceText = [
    `A9.10 — nested regression evidence, run ${runId} at HEAD ${git('rev-parse HEAD')}`,
    'Every original FAIL line of every nested level, verbatim, with the written rule of its own suite and check (category BRANCH | HEAD | SCOPE | AGGREGATE, and the cause it names) and whether that cause was re-proved on this branch.',
    'A cut line (its parent kept 300 characters) is proved through the same check of the same suite printed in full in another chain.',
    '',
    '== raw logs, each found through the digest its parent printed',
    `A9.9 ${a99Log} (this suite's own capture)`,
    ...nested.logs.map((l) => `${l.outer} ${l.name || '(not named by its parent)'} ${l.sha256 || '-'} ${l.verified ? 'digest verified' : 'NOT VERIFIED'}`),
    `A7.10 ${a710Name || '(not found)'} (named by the levels above it; its failures compared with theirs)`,
    `CRG-01 ${crgAName || '(not found)'} (named by the digest-verified CRG-01B log)`,
    `${nested.compared} nested lines printed by the parents each begin a line of the child's log; disagreeing: ${nested.disagreeing.length}${nested.disagreeing.length ? ` (${nested.disagreeing.slice(0, 5).join(' | ')})` : ''}`,
    '',
    '== what each proof re-proves on this branch',
    ...proofKinds.map((kind) => `${kind}: ${PROOF_TEXT[kind]}`),
    '',
    '== branch facts',
    ...Object.entries(nestedFacts.checks).map(([name, ok]) => `${name}: ${ok}`),
    `tables outside main's migrations: ${nestedFacts.offMainTables.join(', ') || 'none'}; changed paths: ${nestedFacts.changedPaths.length}; outside the A9.10 allowlist: ${nestedFacts.outOfScope.length}`,
    '',
    '== inherited pg client warnings: the original line verbatim, the suite in whose output it appears, and the evidence',
    ...nestedWarnings.flatMap((w) => [w.text, `    origin: ${w.origin || 'UNATTRIBUTED'}; evidence: ${w.name} line ${w.line}, after "${w.context}"`]),
    '',
    '== entries',
    ...nested.entries.flatMap((e) => [
      `[${e.rule?.category ?? 'UNCATEGORIZED'}] ${e.line}`,
      `    level: ${levelKey(e)} ${e.id}; rule: ${e.rule ? e.rule.proofs.join('+') : 'NONE'}${e.cut ? '; cut by its parent' : ''}; cause re-proved on this branch: ${proofOf(e)}`,
    ]),
    '',
  ].join('\n')
  writeFileSync(evidenceLog, evidenceText)
  // Counted here without the nested reader: every line of each log whose own suite or a nested one says FAIL.
  const kept119 = new Set(readFileSync(evidenceLog).toString('utf8').split('\n').map((l) => l.replace(/^\[[A-Z]+\] /, '')))
  const failLines = nestedTexts.flatMap(({ name, text }) => {
    const outer = name === a99Log ? 'A9.9' : (nested.logs.find((l) => l.name === name)?.outer ?? '')
    const wide = ['A8.9', 'CRG-01B', 'A6.4'].includes(outer)
    return text.split(/\r?\n/).filter((l) => new RegExp(`^\\[${outer.replace('.', '\\.')}\\] ${wide ? '(?: *nested: \\[[^\\]]+\\])* *' : ''}(?:T\\d{3}|[A-Z]+-[A-Z0-9-]*\\d) .* \\.{3,} FAIL\\b`).test(l))
  })
  const lost119 = failLines.filter((l) => !kept119.has(l))
  const NESTED_LOGS = ['A9.8', 'A9.7', 'A9.6', 'A9.5', 'A9.4', 'A9.3', 'A9.2', 'A9.1', 'A8.10', 'A8.9', 'CRG-01B', 'A6.4']
  const conditions119: Record<string, boolean> = {
    'the A9.9 output is kept byte for byte': sha256Of(readFileSync(a99Log)) === sha256Of(Buffer.from(a99Chain.output)),
    'the twelve deeper logs match the digests their parents printed': nested.complete && same(nested.logs.map((l) => l.outer), NESTED_LOGS),
    'parents and children agree': nested.disagreeing.length === 0 && nested.compared > 0,
    'every FAIL line is in the evidence log, unchanged': failLines.length > 0 && lost119.length === 0,
    'each names its suite': nested.entries.every((e) => e.full.length > 0 && /^\[/.test(e.line)),
    'each complete line states its reason': nested.entries.every((e) => e.cut || e.detail.trim().length > 0),
    'every inherited driver warning has its suite': unattributed.length === 0,
  }
  const broken119 = Object.entries(conditions119).filter(([, ok]) => !ok).map(([name]) => name)
  const levels119 = new Set(nested.entries.map((e) => e.full[e.full.length - 1]))
  check(
    'T119',
    'Every nested FAIL line preserved with original suite and reason',
    broken119.length === 0,
    `${nested.entries.length} original FAIL lines of ${levels119.size} suites are kept verbatim with suite, path and reason in backend/${evidenceLog} (${nested.entries.filter((e) => e.cut).length} were cut by their parent and are kept in full in another chain); ${failLines.length} FAIL lines counted independently in ${nestedTexts.length} raw logs are all there; ${nestedWarnings.length} inherited driver warning(s) keep their suite (${[...new Set(nestedWarnings.map((w) => w.origin))].join(', ') || 'none'})${broken119.length ? ` — NOT MET: ${broken119.join('; ')}${lost119.length ? ` (${lost119[0].slice(0, 160)})` : ''}` : ''}`,
  )
  const uncategorized = nested.entries.filter((e) => e.rule === null)
  const unproved120 = nested.entries.filter((e) => e.rule !== null && !prover.proved(e))
  const listOf = (entries: NestedEntry[]) => [...new Set(entries.map((e) => `${levelKey(e)} ${e.id}`))].join(', ').slice(0, 400)
  const blanket = [a99Chain.output, ...nested.logs.filter((l) => l.verified && /^A9\./.test(l.outer)).map((l) => verifiedText(l.outer).text)].flatMap((text) => text.split(/\r?\n/).filter((l) => /^\[A9\.\d\] T\d{3} .* \.{3,} N\/A\b/.test(l)))
  const categoryCounts = (['BRANCH', 'HEAD', 'SCOPE', 'AGGREGATE'] as const).map((c) => `${nested.entries.filter((e) => e.rule?.category === c).length} ${c}`).join(', ')
  check(
    'T120',
    'Branch-only expected differences independently re-proved; no blanket N/A',
    nested.entries.length > 0 && uncategorized.length === 0 && unproved120.length === 0 && blanket.length === 0 && preserved111.changed.length === 0 && strangers111.length === 0 && historyKept,
    uncategorized.length > 0
      ? `not a documented branch-only item of its level: ${listOf(uncategorized)}`
      : unproved120.length > 0
        ? `cause not re-proved on this branch: ${listOf(unproved120)}`
        : `each of the ${nested.entries.length} lines is a written rule of its own suite and check (${categoryCounts}), and the cause it names was proved again from this branch's own git, files and database, never taken from the suite that failed; no A9 suite printed N/A for a check (${blanket.length}); before the chain no earlier row in ${preserved111.tables.length} tables had changed${preserved111.changed.length || strangers111.length ? ` — NOT SO: ${[...preserved111.changed, ...strangers111].join(', ')}` : ''}; ${historyText}`,
  )

  // ---------------------------------------------------------------- 13: official run and phase closure (T121–T130)
  section('13 Official run and phase closure: typecheck, unit tests, frontend, migration replay, evidence and hashes, the open protected pull request and the closure statement; T126 is judged last')
  warningPhase = 'completion'
  const unitAll = run('npm run test:unit')
  const typecheck = run('npm run typecheck')
  const INHERITED_PHASE = 'fixtures: A5.7 recorder'
  const ownWarnings = driverWarnings.filter((w) => w.phase !== INHERITED_PHASE)
  const inheritedHere = driverWarnings.filter((w) => w.phase === INHERITED_PHASE)
  const serverLogWarnings = pgWarnings(serverLogText())
  const warningLog = `a910-pg-warnings-${runId}.log`
  writeFileSync(
    warningLog,
    [
      `A9.10 — pg client warnings, run ${runId}`,
      `this suite's own operations: ${ownWarnings.length}; the server log of this run: ${serverLogWarnings}`,
      ...ownWarnings.map((w) => `OWN [${w.phase}] ${w.message}`),
      ...inheritedHere.map((w) => `INHERITED [${w.phase}] ${w.message}\n    origin: A5.7 validation-run recorder (recordValidationRunInTransaction), open concern C-14`),
      '',
    ].join('\n'),
  )
  const countText = (output: string) => `${(output.match(/ℹ pass \d+/) ?? ['no count'])[0].replace('ℹ ', '')}, ${(output.match(/ℹ fail \d+/) ?? ['no count'])[0].replace('ℹ ', '')}`
  const headNow = git('rev-parse HEAD')
  const originHead = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a910Branch}`])
  const atThisHead = originHead === headNow && headNow === headAtStart && /^[0-9a-f]{40}$/.test(headNow)
  const dirtyNow = git('status --porcelain').split(/\r?\n/).filter(Boolean)
  check(
    'T121',
    'Backend typecheck and unit suite exit zero on exact HEAD',
    unitAll.ok && /ℹ fail 0/.test(unitAll.output) && /ℹ pass [1-9]\d{3}/.test(unitAll.output) && typecheck.ok && atThisHead && dirtyNow.length === 0 && serverLogPath !== null && serverLogWarnings === 0 && ownWarnings.length === 0,
    `at HEAD ${headNow.slice(0, 12)} with ${dirtyNow.length} uncommitted path(s): \`npm run typecheck\` exit ${typecheck.status}, \`npm run test:unit\` exit ${unitAll.status} (${countText(unitAll.output)}); ${ownWarnings.length} pg client warnings from this suite and ${serverLogWarnings} in the server log${serverLogPath === null ? ' (NOT FOUND)' : ''}, ${inheritedHere.length} inherited one(s) kept in backend/${warningLog}`,
  )
  const lint = run('npm run lint --prefix ../frontend')
  const lintLog = `a910-frontend-lint-${runId}.log`
  writeFileSync(lintLog, `$ npm run lint --prefix ../frontend\nexit ${lint.status}\n${lint.output}`)
  const build = run('npm run build --prefix ../frontend')
  const buildLog = `a910-frontend-build-${runId}.log`
  writeFileSync(buildLog, `$ npm run build --prefix ../frontend\nexit ${build.status}\n${build.output}`)
  check(
    'T122',
    'Frontend lint and production build exit zero',
    lint.ok && build.ok && /built in [\dms.]+/.test(build.output),
    `\`npm run lint --prefix ../frontend\` exit ${lint.status}, \`npm run build --prefix ../frontend\` exit ${build.status}, ${(build.output.match(/built in [\dms.]+/) ?? ['no "built in" line'])[0]}; full output in backend/${lintLog} and backend/${buildLog}`,
  )
  warningPhase = 'scratch replay'
  const replay = run('npm run db:verify:replay')
  const replayLog = `a910-migration-replay-${runId}.log`
  writeFileSync(replayLog, `$ npm run db:verify:replay\nexit ${replay.status}\n${replay.output}`)
  warningPhase = 'completion'
  const appliedCount = Number((replay.output.match(/(\d+) migrations applied cleanly/) ?? [])[1] ?? -1)
  const replaySummary = (replay.output.match(/(\d+) passed, (\d+) failed/) ?? []).slice(1).map(Number)
  // No migration rewritten: each file at HEAD is main's, and each hashes to what this database recorded when it applied it.
  const migrationFile = (dir: string) => `${dir}/migration.sql`
  const rewritten = headMigrationDirs.filter((dir) => objectAt('HEAD', migrationFile(dir)) === '' || objectAt('HEAD', migrationFile(dir)) !== objectAt('origin/main', migrationFile(dir)))
  check(
    'T123',
    'Scratch migrations replay without historical rewrite',
    replay.ok && /ALL CHECKS PASS/.test(replay.output) && appliedCount === headMigrationDirs.length && replaySummary[0] > 0 && replaySummary[1] === 0 && rewritten.length === 0 && same(headMigrationDirs, mainMigrationDirs) && checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length,
    `an empty scratch database took ${appliedCount} of ${headMigrationDirs.length} migrations (${replaySummary[0] ?? '?'} catalog checks passed, ${replaySummary[1] ?? '?'} failed; backend/${replayLog}); ${rewritten.length} migration file(s) differ from main's${rewritten.length ? `: ${rewritten.join(', ')}` : ''} and ${checksumMismatch.length} from the checksum this database recorded when it applied them`,
  )
  const ownLine = /^\[A9\.10\] (T\d{3}) /
  const printedIds = () => state.printed.flatMap((line) => line.match(ownLine)?.[1] ?? [])
  const expectedIds = (n: number) => Array.from({ length: n }, (_, i) => `T${String(i + 1).padStart(3, '0')}`)
  const ownLines124 = state.printed.filter((line) => ownLine.test(line))
  const unexplained = ownLines124.filter((line) => !/ \.{3,} (PASS|FAIL) - .{12,}/.test(line))
  check(
    'T124',
    'T001–T130 each executes once; expected/observed proof recorded',
    same(printedIds(), expectedIds(123)) && unexplained.length === 0,
    `T001 to T123 were each printed exactly once and in order, each with PASS or FAIL and what was observed (${unexplained.length} without); T125 and T127 to T130 follow and T126 is last, which requires all the others printed once`,
  )
  // Every synthetic Claim of this suite, by its own rows: none was reused from an earlier run.
  const claimsUsed = [...new Set(everyClaim.map((c) => c.submissionId))]
  const [fresh125] = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM claim_freezes WHERE id = ANY($1::uuid[]) AND created_at >= $2::timestamptz`, claimsUsed, runStartedAt)
  const earlierRuns = readdirSync('.').flatMap((name) => name.match(/^a910-nested-a99-(A910-\d{13})\.log$/)?.[1] ?? []).filter((id) => id !== runId)
  const ciRun = process.env.GITHUB_RUN_ID ? `CI run ${process.env.GITHUB_RUN_ID} attempt ${process.env.GITHUB_RUN_ATTEMPT ?? '?'} job ${process.env.GITHUB_JOB ?? '?'}` : 'a local run (no CI run id)'
  check(
    'T125',
    'Two independent full official CI runs use identical HEAD',
    /^A910-\d{13}$/.test(runId) && atThisHead && memoStartOk && claimsUsed.length > 20 && fresh125.n === claimsUsed.length,
    `this run's part: ${runId} (${ciRun}) at the pushed HEAD ${headNow}, unchanged from start to end, with an empty nested-result folder at its start and ${fresh125.n} of its ${claimsUsed.length} submissions frozen in this run (${earlierRuns.length} earlier run(s) in this checkout); it cannot see the other run, and the compare job (E2, E3) requires both at one HEAD`,
  )
  // The record the compare job works from. E1 to E8 are its own statements, made after both runs have finished.
  const trackingNow = git('status -sb').split(/\r?\n/)[0]
  const verdictRecord = ownLines124.map((line) => `${line.match(ownLine)?.[1]} ${/ \.{3,} PASS/.test(line) ? 'PASS' : 'FAIL'}`)
  const verdictSha = sha256Of(Buffer.from(verdictRecord.join('\n'), 'utf8'))
  const compareNow = ['tools/regression/ci-compare.mjs', 'tools/regression/memo-npm.mjs', 'tools/regression/ci-summary.mjs', '.github/workflows/regression.yml'].filter((p) => objectAt('HEAD', p) === '' || objectAt('HEAD', p) !== objectAt('origin/main', p))
  check(
    'T127',
    'E1–E8 comparison has zero differing verdicts and matched sources',
    atThisHead && trackingNow === `## ${a910Branch}...origin/${a910Branch}` && dirtyAtStart.length === 0 && dirtyNow.length === 0 && git('rev-parse origin/main') === originMain && compareNow.length === 0 && nested.disagreeing.length === 0 && nested.complete && verdictRecord.length === 123,
    `this run's part: ${trackingNow}, a clean tree at the start and now, origin/main unchanged; its verdict record of T001 to T123 has SHA-256 ${verdictSha}, and its nested sources match their parents' digests; the comparison, its replay tool and the workflow are main's own files${compareNow.length ? ` — CHANGED: ${compareNow.join(', ')}` : ''}. The compare job requires E1 to E8 and no differing verdict of any suite; this check does not claim its result`,
  )
  // Every evidence file, re-read from disk and hashed, those the nested suites named with a digest included, and searched
  // for the secrets of this run (T106).
  const registerLog = `a910-evidence-register-${runId}.log`
  const ownLogs = [a99Log, historyLog, evidenceLog, warningLog, lintLog, buildLog, replayLog]
  const digestOnDisk = (name: string) => (existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING')
  const written: Record<string, string> = { [a99Log]: a99Chain.output, [historyLog]: historyRecord, [evidenceLog]: evidenceText }
  const sources = [
    ...ownLogs.map((name) => ({ name, by: 'A9.10', expected: written[name] === undefined ? digestOnDisk(name) : sha256Of(Buffer.from(written[name])) })), ...[...a99Digests].map(([name, sha]) => ({ name, by: 'A9.9', expected: sha })),
    ...nested.logs.map((l) => ({ name: l.name || `(${l.outer} not named)`, by: `the parent of ${l.outer}`, expected: l.sha256 || 'NOT NAMED' })),
  ].map((s) => ({ ...s, actual: digestOnDisk(s.name) }))
  const registerBytes = committedBlob(REGISTER_DOC)
  const registerSha = sha256Of(registerBytes)
  const registerExact = registerBytes.length > 0 && registerBytes.length === Number(gitArgs(['cat-file', '-s', `HEAD:${REGISTER_DOC}`]))
  const registerText = [
    `A9.10 — evidence source register, run ${runId} at HEAD ${headNow} (branch ${a910Branch}, tree ${treeOf(headNow)})`,
    `contract ${PHASE_CONTRACT}; register ${REGISTER_DOC} SHA-256 ${registerSha}; remittance fixture manifest ${REMIT_MANIFEST}`,
    `verdicts of T001 to T123: ${verdictRecord.filter((v) => v.endsWith('PASS')).length} PASS, ${verdictRecord.filter((v) => v.endsWith('FAIL')).length} FAIL; SHA-256 ${verdictSha}`,
    ...verdictRecord,
    `server log ${serverLogPath ?? 'NOT FOUND'}; ${ciRun}`,
    ...sources.map((s) => `${s.name}\tdigest from ${s.by}\tSHA-256 ${s.actual}${s.actual === s.expected ? '' : ` (expected ${s.expected})`}`),
    '',
  ].join('\n')
  writeFileSync(registerLog, registerText)
  const wrongSources = sources.filter((s) => s.actual === 'MISSING' || s.actual !== s.expected).map((s) => s.name)
  // Every log of this run is one of the declared ones: an undeclared file under this run's own name is a failure too.
  const undeclared = readdirSync('.').filter((name) => name.includes(runId) && ![...ownLogs, registerLog].includes(name))
  const leaking = [...new Set([...sources.map((s) => s.name), registerLog])].filter((name) => existsSync(name)).flatMap((name) => secretsIn(readFileSync(name).toString('utf8')).map((what) => `${what} in ${name}`))
  check(
    'T128',
    'All evidence files and manifests have verified SHA-256',
    wrongSources.length === 0 && undeclared.length === 0 && leaking.length === 0 && registerExact && digestOnDisk(registerLog) === sha256Of(Buffer.from(registerText)) && a99Digests.size >= 3 && REMIT_MANIFEST_IN_CODE === REMIT_MANIFEST,
    `${sources.length} evidence files re-read from disk match the digest they were written or named with${wrongSources.length ? ` — NOT SO: ${wrongSources.join(', ')}` : ''}; backend/${registerLog} (SHA-256 ${digestOnDisk(registerLog)}) lists them all with ${REGISTER_DOC}'s ${registerSha} over ${registerBytes.length} committed bytes; ${undeclared.length} undeclared file(s) of this run; none holds a password, token or secret of this run${leaking.length ? ` — FOUND: ${leaking.join('; ')}` : ''}. The CI job adds SHA256SUMS over the uploaded files, which E1 checks`,
  )
  // The pull request is proved, never assumed: GitHub must list exactly one open, non-draft, unmerged PR of this branch
  // into main whose head is this run's pushed HEAD, refs/pull/<n>/head on origin must agree, and main must have an active
  // pull-request rule. This is the only connection of this suite that leaves the machine, and it is made after T110 has judged
  // the others. The CI job's read-only token goes to api.github.com only and is never printed.
  type OpenPull = { number: number; state: string; draft?: boolean; merged_at: string | null; base: { ref: string; sha: string; repo: { full_name: string } | null }; head: { ref: string; sha: string; repo: { full_name: string } | null } }
  const PR_REPO = 'sonamhussain/SBN-billing'
  const originUrl = git('remote get-url origin')
  const originIsRepo = originUrl === `https://github.com/${PR_REPO}` || originUrl === `https://github.com/${PR_REPO}.git`
  const apiToken = process.env.SBN_GITHUB_TOKEN ?? ''
  const readFrom = async (path: string): Promise<{ body: unknown; problem: string }> => {
    try {
      const response = await fetch(`https://api.github.com/repos/${PR_REPO}/${path}`, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'sbn-regression-harness', 'x-github-api-version': '2022-11-28', ...(apiToken ? { authorization: `Bearer ${apiToken}` } : {}) },
        signal: AbortSignal.timeout(20_000),
      })
      if (!response.ok) return { body: null, problem: `the GitHub API answered HTTP ${response.status}${response.status === 403 || response.status === 429 ? ' (rate limit)' : ''}` }
      return { body: await response.json(), problem: '' }
    } catch (error) {
      return { body: null, problem: `the GitHub API could not be reached (${error instanceof Error ? error.name : 'unknown error'})` }
    }
  }
  const listFrom = async <T>(path: string): Promise<{ items: T[] | null; problem: string }> => {
    const { body, problem } = await readFrom(path)
    return Array.isArray(body) ? { items: body as T[], problem: '' } : { items: null, problem: problem || 'the GitHub API answered with something other than a list' }
  }
  const pulls = await listFrom<OpenPull>(`pulls?state=open&head=${encodeURIComponent(`${PR_REPO.split('/')[0]}:${a910Branch}`)}&per_page=100`)
  const rules = await listFrom<{ type: string }>('rules/branches/main')
  const pull = pulls.items !== null && pulls.items.length === 1 ? pulls.items[0] : null
  // The live state of main and the files of the pull request itself, as GitHub gives them now.
  const acceptedBase = ownerOf('A9.9').merge
  const liveMain = (await readFrom('branches/main')).body as { protected?: boolean; commit?: { sha?: string } } | null
  const liveMainSha = gitArgs(['ls-remote', 'origin', 'refs/heads/main']).split(/\s+/)[0] ?? ''
  const liveBaseOk = liveMain?.protected === true && liveMain.commit?.sha === acceptedBase && liveMainSha === acceptedBase && pull?.base.sha === acceptedBase
  const pullFiles = pull ? ((await listFrom<{ filename: string }>(`pulls/${pull.number}/files?per_page=100`)).items?.map((f) => f.filename) ?? []) : []
  const pullFilesOk = sameSet(pullFiles, ALLOWLIST)
  const pullRefSha = pull ? (gitArgs(['ls-remote', 'origin', `refs/pull/${pull.number}/head`]).split(/\s+/)[0] ?? '') : ''
  const pullMismatches = pull
    ? [
        pull.state === 'open' ? '' : `state ${pull.state}`, pull.draft === true ? 'draft' : '', pull.merged_at === null ? '' : 'merged',
        pull.base.ref === 'main' && pull.base.repo?.full_name === PR_REPO ? '' : `base ${pull.base.repo?.full_name ?? '?'}:${pull.base.ref}`,
        pull.head.ref === a910Branch && pull.head.repo?.full_name === PR_REPO ? '' : `head branch ${pull.head.repo?.full_name ?? '?'}:${pull.head.ref}`,
        pull.head.sha === headNow ? '' : `head ${pull.head.sha.slice(0, 12)} ≠ HEAD ${headNow.slice(0, 12)}`, pullRefSha === headNow ? '' : `refs/pull/${pull.number}/head ${pullRefSha.slice(0, 12) || 'absent'} ≠ HEAD`,
      ].filter(Boolean)
    : []
  const ruled129 = rules.items?.some((r) => r.type === 'pull_request') === true
  const merged = gitOk(`merge-base --is-ancestor ${headNow} origin/main`)
  const branchMerges = gitArgs(['rev-list', '--merges', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)
  const baseSha = gitArgs(['merge-base', 'origin/main', 'HEAD'])
  const outsideAllowlist = changedPaths.filter((p) => !ALLOWLIST.includes(p))
  const pullStatus = !originIsRepo
    ? `origin is not ${PR_REPO}, so no PR can be verified`
    : pulls.items === null
      ? `PR submission NOT VERIFIED: ${pulls.problem}; nothing is claimed`
      : pulls.items.length === 0
        ? `PR submission PENDING: GitHub lists no open pull request from ${a910Branch}; this is a pre-PR execution and claims no PR`
        : pulls.items.length > 1
          ? `more than one open pull request from ${a910Branch}: ${pulls.items.map((p) => `#${p.number}`).join(', ')}`
          : pullMismatches.length > 0
            ? `open PR #${pull?.number} does not match: ${pullMismatches.join('; ')}`
            : `open PR #${pull?.number} (not draft, unmerged) from ${a910Branch} into main of ${PR_REPO}; its head ${headNow.slice(0, 12)} is this run's exact pushed HEAD, per the API and refs/pull/${pull?.number}/head`
  check(
    'T129',
    'Real open protected PR has expected base/HEAD and approved allowlist',
    originIsRepo && pull !== null && pullMismatches.length === 0 && ruled129 && liveBaseOk && pullFilesOk && !merged && branchMerges.length === 0 && baseSha === originMain && baseSha === ownerOf('A9.9').merge && outsideAllowlist.length === 0 && changedPaths.length === ALLOWLIST.length,
    `${pullStatus} (read ${apiToken ? "with the CI job's read-only token" : 'anonymously'}); main ${ruled129 ? 'has an active pull-request rule' : `has no pull-request rule that could be read${rules.problem ? ` (${rules.problem})` : ''}`}; GitHub's live main and the PR's base ${liveBaseOk ? `are both ${acceptedBase}, and main is protected` : `are NOT both the protected ${acceptedBase.slice(0, 12)} (main ${liveMain?.commit?.sha?.slice(0, 12) ?? 'unread'}, protected ${liveMain?.protected ?? 'unread'}, PR base ${pull?.base.sha.slice(0, 12) ?? 'none'})`}; the PR's own file list ${pullFilesOk ? 'is exactly the six approved files' : `is NOT the six approved files (${pullFiles.length})`}; independent approval and merge are evidenced separately and not claimed here; the base ${baseSha.slice(0, 12)} is ${baseSha === ownerOf('A9.9').merge ? "the A9.9 merge and main's tip" : 'NOT the A9.9 merge'}; ${changedPaths.length} changed paths, ${outsideAllowlist.length} outside the allowlist; ${branchMerges.length} merge commit(s) on the branch, HEAD ${merged ? 'ALREADY ON MAIN' : 'not on main'}. Who approves is not checked here, and no approval is claimed`,
  )
  const missingLines = [...CLOSURE_LINES, RISK_LINE].filter((line) => !registerFlat.includes(line))
  // A sentence that would claim more than engineering acceptance of synthetic evidence.
  const claims130 = registerFlat.match(/[^.|]*\b(A10|A11|live|production|payer|external)\b[^.|]*\b(is|are|now) (approved|authori[sz]ed|ready|accepted|closed|enabled)\b[^.|]*/gi) ?? []
  const overclaims = claims130.filter((s) => !/\b(not|no|never|unless|until|only)\b/i.test(s))
  const riskClosed = /\b(A10-RISK-01|R-A95-1)\b[^.|]{0,60}\b(is|are|now) (closed|resolved)\b/i.test(registerFlat)
  check(
    'T130',
    'Engineering phase closure states synthetic-only; A10/A11/live rights unapproved',
    missingLines.length === 0 && overclaims.length === 0 && !riskClosed && registerFlat.includes(PHASE_CONTRACT) && externalRegistrySize() === 0,
    `${REGISTER_DOC} states the ${CLOSURE_LINES.length} closure sentences and keeps the open risks${missingLines.length ? ` — MISSING: ${missingLines.map((l) => l.slice(0, 60)).join(' | ')}` : ''}: engineering acceptance of a synthetic exchange chain only, with A10, A11, onboarding, external schemas and live exchange not approved; ${overclaims.length} sentence(s) claim more${overclaims.length ? ` — ${overclaims[0].trim().slice(0, 160)}` : ''}; the external schema registry holds ${externalRegistrySize()} packages. Phase acceptance itself is the Architecture Owner's and is not claimed by this output`,
  )

  // Judged and printed after every other check, so that it passes only when the whole run does. One run never proves the
  // other: the two-run acceptance is the compare job's own statement.
  const contractsAt = (ref: string) =>
    gitArgs(['grep', '-hE', "export const [A-Z_0-9]*(CONTRACT|VERSION)[A-Z_0-9]* = '", ref, '--', ':(top)backend/src/modules']).split(/\r?\n/).flatMap((l) => {
      const m = l.match(/export const ([A-Z_0-9]+) = '([^']+)'/)
      return m ? [`${m[1]}=${m[2]}`] : []
    }).sort()
  const [contractsHere, contractsMain] = [contractsAt('HEAD'), contractsAt('origin/main')]
  const others126 = { passed: state.passed, failed: state.failed }
  check(
    'T126',
    'Both official runs achieve exactly 130/130 PASS',
    others126.failed === 0 && others126.passed === 129 && same(printedIds(), expectedIds(130).filter((id) => id !== 'T126')) && contractsMain.length > 0 && same(contractsHere, contractsMain),
    `this run's part, judged after all other checks: ${others126.passed} of the other 129 PASS, ${others126.failed} FAIL, each printed once; the module contract literals are main's ${contractsMain.length}, none added and none lost${same(contractsHere, contractsMain) ? '' : ' — NOT SO'}; this is one run only: the compare job states the two-run result, and only when each run is a complete 130/130 and E1 to E8 PASS`,
  )

  say(`\n[${TAG}] run ${runId} — HEAD ${git('rev-parse HEAD')}`)
  if (state.failures.length > 0) {
    say(`[${TAG}] ${state.failures.length} FAILED:`)
    for (const failure of state.failures) say(`          ${failure}`)
  }
  say(`[${TAG}] automated summary: ${state.passed}/${state.passed + state.failed} PASS`)
  say(
    state.failed === 0 && state.passed === 130
      ? `[${TAG}] A9.10 RUN COMPLETE, 130/130 (this run only; the compare job states the two-run acceptance; engineering acceptance of a synthetic exchange chain only, no live exchange is approved)`
      : `[${TAG}] A9.10 FINAL FAIL`,
  )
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
  .finally(async () => {
    clearConcurrencyProbes()
    for (const close of [disconnectOutboxWriter, disconnectTransportWriter, disconnectInboundWriter, disconnectReconciliationWriter, disconnectRemittanceWriter, removeScratch, () => prisma.$disconnect()]) await close().catch(() => undefined)
  })
