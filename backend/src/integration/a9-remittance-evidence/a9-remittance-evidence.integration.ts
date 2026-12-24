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
import { recordAuditEvent } from '../../modules/audit/audit.service.ts'
import { recordValidationRunInTransaction } from '../../modules/validation-run/validation-run.recorder.ts'
import { getOutboxIntentOf, recordOutboxEvent } from '../../modules/claims-exchange-outbox/outbox.service.ts'
import { getTransportAttemptOf, invokeSyntheticAttempt } from '../../modules/claims-exchange-transport/transport.service.ts'
import { disconnectOutboxWriter } from '../../modules/claims-exchange-outbox/outbox.repository.ts'
import { disconnectTransportWriter, insertTransportEvent, lockForWrite as lockForTransport, transportWriter } from '../../modules/claims-exchange-transport/transport.repository.ts'
import { TRANSPORT_CONTRACT, syntheticFixtureIds } from '../../modules/claims-exchange-transport/transport.types.ts'
import { ingestSyntheticInboundFixture } from '../../modules/claims-exchange-inbound/inbound.service.ts'
import { disconnectInboundWriter } from '../../modules/claims-exchange-inbound/inbound.repository.ts'
import { FIXTURE_SOURCE_ID as INBOUND_SOURCE_ID, PINNED_MANIFEST_SHA256 as INBOUND_MANIFEST_SHA256, envelopeFromTemplate } from '../../modules/claims-exchange-inbound/inbound.fixture.ts'
import { CONTENT_ENCODING, type InboundEvidenceDto, type IngestScope } from '../../modules/claims-exchange-inbound/inbound.types.ts'
import { SOURCE_REFERENCE_PATTERN } from '../../modules/revenue-evidence/revenue-evidence.types.ts'
import { PINNED_MANIFEST_SHA256, fixtureRegistry, manifestSha256Of, openRegistry, stagedSourceOf, type FixtureRegistry, type StagedSource } from '../../modules/claims-exchange-remittance/remittance.fixture.ts'
import { readFrozenIdentity } from '../../modules/claims-exchange-remittance/remittance.owner-readers.ts'
import { parseFixture } from '../../modules/claims-exchange-remittance/remittance.parser.ts'
import { sourceReferenceOf } from '../../modules/claims-exchange-remittance/remittance.policy.ts'
import { disconnectRemittanceWriter, remittanceWriter } from '../../modules/claims-exchange-remittance/remittance.repository.ts'
import {
  decideStagingOf,
  getRemittanceEvidence,
  getRemittanceHandoff,
  listRemittanceEvidence,
  stageSyntheticRemittance,
} from '../../modules/claims-exchange-remittance/remittance.service.ts'
import {
  CHECKPOINT_DOMAIN,
  FIXTURE_CONTRACT,
  FIXTURE_SOURCE_ID,
  HANDOFF_CONTRACT,
  HANDOFF_KEYS,
  MAX_BYTES,
  MAX_ITEMS,
  MESSAGES,
  NOT_ESTABLISHED,
  READ_PERMISSION,
  REMITTANCE_VIEW_KEYS,
  REMITTANCE_WRITER_ROLE,
  REMIT_CONTRACT,
  SOURCE_KIND,
  STAGE_PERMISSION,
  bindingStatuses,
  fixtureCurrencies,
  quarantineReasons,
  type FrozenIdentity,
} from '../../modules/claims-exchange-remittance/remittance.types.ts'
import {
  RunAborted,
  TAG,
  attempt,
  childEnv,
  clearConcurrencyProbes,
  committedBlob,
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
} from './a99-support.ts'
import { RULES, PROOF_TEXT, branchFactsOf, createProver, levelKey, nestedEntriesOf, type NestedEntry } from './a99-nested.ts'

// A9.9 — focused acceptance for Remittance Evidence Intake & A7 Handoff (A9-REMIT-EVIDENCE-1, A9-REMIT-HANDOFF-1: the
// build package with Decision Records v1 and v2 and the head developer's implementation choices; T001–T130, the assertions
// of Decision Record v2 section 5 placed inside the checks they name).
//
// Every facility, regulatory profile, clinician, assignment, payer, contract, tariff, code, patient, Encounter, Claim,
// line, diagnosis, pricing run, assessment, approval, freeze, lifecycle event and correction link is created through its
// accepted owner route by synthetic members of two synthetic organizations; every A9.1 configuration, A9.5 intent and
// hold, A9.6 attempt and BEGIN and A9.8 case and event through their owners' routes or service calls; every A9.7 envelope
// through A9.7's internal staging call with its pinned fixture templates. The READY_FOR_REVIEW validation runs are
// recorded through the A5.7 recorder, exactly as the merged A9.8 acceptance records them.
//
// One committed owner row has no route: A9.6 defines ABANDON_BEFORE_START but exposes no operation for it. It is appended
// through A9.6's own repository insert, on A9.6's own writer login and under every A9.6 guard, with the A9.6 journal entry
// that belongs to it (T027).
//
// Owner states nothing can commit (a corrupt history, a broken identity) are planted only inside a transaction that is
// ALWAYS rolled back (session_replication_role = replica for the planting, restored to origin before anything is judged)
// and judged there by the code that judges a real request. Direct SQL against the two A9.9 tables also runs only inside
// such a transaction, on the writer's own connection or on the application login's. The non-superuser application and
// owner logins exist only on a scratch database this suite creates and removes. Nothing in this suite connects to, tests
// against or sends anything to any external system.

const { state, say, check, section, progress } = createReporter()

const runId = `A99-${Date.now()}`
const runToken = runId.toLowerCase().replace(/[^a-z0-9]/g, '')
const baseUrl = process.env.A1_IT_BASE_URL as string
const adminEmail = process.env.A1_IT_ADMIN_EMAIL as string
const adminPassword = process.env.A1_IT_ADMIN_PASSWORD as string
const org = process.env.A1_IT_ORGANIZATION_ID as string
const otherOrg = process.env.A1_IT_OTHER_ORGANIZATION_ID as string
const dbContainer = process.env.A3_IT_DB_CONTAINER ?? 'sbn-billing-db-1'
const a99Branch = 'feature/a9-9-remittance-evidence'
const a98Branch = 'feature/a9-8-exchange-reconciliation'
const a97Branch = 'feature/a9-7-inbound-evidence'
const a96Branch = 'feature/a9-6-transport-attempt'
const a95Branch = 'feature/a9-5-outbox-intent'
// The accepted merges this branch stands on, as the start gate and the register record them.
const A98_MERGE = '25db79dfc6ba4d92aaefafdc753bcb6cf6f0f55a'
const A98_ACCEPTED_HEAD = '6dc36c5b47153371c73fa538100bbb8e3b48cd63'
const A97_MERGE = 'f957c24c77560992e682f1b53209a4cf94b2c2bb'
const A96_MERGE = '6d26b8bd85b5f08e8924f84989e882b6924ee66e'
const A95_MERGE = 'aa8aed866305643ec454a5b161cdaf07673b794b'
const A94_MERGE = '762683a3b487dcc5a8ce978aaec54e7f4dba6779'
const A93_MERGE = '17146fd1890bfba20b0d893b68ea7df4276f6937'
const A92_MERGE = '6445566ad0872136c79340af5584d662541da41f'
const A91_MERGE = '5cd1bc2cd046dcec8123dae037e8a0f977acf3c0'
const MISSING = '11111111-1111-4111-8111-111111111111'
const MODULE_DIR = 'backend/src/modules/claims-exchange-remittance'
const HARNESS_DIR = 'backend/src/integration/a9-remittance-evidence'
const REGISTER_DOC = 'docs/A9_Remittance_Evidence_Handoff_Contract.md'
const A98_REGISTER_DOC = 'docs/A9_Reconciliation_Contract.md'
const A97_REGISTER_DOC = 'docs/A9_Inbound_Evidence_Contract.md'
const A96_REGISTER_DOC = 'docs/A9_Transport_Attempt_Contract.md'
const A95_REGISTER_DOC = 'docs/A9_Outbox_and_Dispatch_Governance.md'
const A98_MIGRATION_DIR = 'backend/prisma/migrations/20261222090000_a9_8_claims_exchange_reconciliation'
const A97_MIGRATION_DIR = 'backend/prisma/migrations/20261218090000_a9_7_claims_exchange_inbound'
const A96_MIGRATION_DIR = 'backend/prisma/migrations/20261215090000_a9_6_claims_exchange_transport'
const A95_MIGRATION_DIR = 'backend/prisma/migrations/20261213090000_a9_5_claims_exchange_outbox'
// C2 — the administrator's provisioning and verification of the remittance writer login.
const PROVISION_SCRIPT = 'backend/src/scripts/provision-claims-remittance-writer.ts'
const PROVISION_COMMAND = 'node --env-file=.env src/scripts/provision-claims-remittance-writer.ts'
// Implementation choice 6: the CI provisioning change travels in this branch, confined to this one workflow file.
const CI_WORKFLOW = '.github/workflows/regression.yml'
// Engineering review of 24 December 2026, point 3: the compare job itself states whether both runs are complete.
const CI_COMPARE = 'tools/regression/ci-compare.mjs'
const CI_COMPARE_README = 'tools/regression/README.md'
const MIGRATION_NAME = '20261224090000_a9_9_claims_exchange_remittance'
const MIGRATION_DIR = `backend/prisma/migrations/${MIGRATION_NAME}`
const MIGRATION_FILE = `${MIGRATION_DIR}/migration.sql`
const SCRIPT = 'test:a9:remittance-evidence'
const SCRIPT_COMMAND = 'node --env-file=.env src/integration/a9-remittance-evidence/a9-remittance-evidence.integration.ts'
const A98_SCRIPT = 'test:a9:exchange-reconciliation'
const A64_SCRIPT = 'test:a6:claim-draft'
const UNIT_TESTS = ['remittance.parser.test.ts', 'remittance.fixture.test.ts', 'remittance.policy.test.ts', 'remittance.validation.test.ts'].map((f) => `${MODULE_DIR}/${f}`)
const MODULE_FILES = [
  ...['types', 'parser', 'fixture', 'policy', 'owner-readers', 'repository', 'validation', 'service', 'route'].map((f) => `${MODULE_DIR}/remittance.${f}.ts`),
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
const MODULES = 'backend/src/modules'
const A6_FREEZE_DIRS = [`${MODULES}/claim-submission`, `${MODULES}/claim-evidence`, `${MODULES}/claim-payload`]
const A7_OWNER_DIRS = ['revenue-evidence', 'evidence-classification', 'evidence-gate', 'evidence-case', 'case-prerequisite', 'closure-basis-trace', 'revenue-timeline', 'revenue-delta', 'revenue-continuity'].map((d) => `${MODULES}/${d}`)
const A8_OWNER_DIRS = ['intake', 'triage', 'investigation', 'resolution', 'remediation', 'remediation-work', 'escalation', 'closure'].map((d) => `${MODULES}/exception-${d}`)
const A9_PROFILE_ROUTE_DIRS = [`${MODULES}/claims-exchange-profile`, `${MODULES}/claims-exchange-route`]
const A93_DIR = `${MODULES}/exchange-intent`
const A94_DIR = `${MODULES}/dubai-claim-mapping`
const A95_DIR = `${MODULES}/claims-exchange-outbox`
const A96_DIR = `${MODULES}/claims-exchange-transport`
const A97_DIR = `${MODULES}/claims-exchange-inbound`
const A98_DIR = `${MODULES}/claims-exchange-reconciliation`
const A9_OWNER_DIRS = [...A9_PROFILE_ROUTE_DIRS, A93_DIR, A94_DIR, A95_DIR, A96_DIR, A97_DIR, A98_DIR]
const ENVS = 'claims_exchange_remittance_envelopes'
const INTERPS = 'claims_exchange_remittance_interpretations'
const CASES = 'claims_exchange_reconciliation_cases'
const CEVENTS = 'claims_exchange_reconciliation_events'
const INBOUND = 'claims_exchange_inbound_envelopes'
const NORMS = 'claims_exchange_inbound_normalizations'
const ATTEMPTS = 'claims_exchange_transport_attempts'
const TEVENTS = 'claims_exchange_transport_events'
const INTENTS = 'claims_exchange_outbox_intents'
const OEVENTS = 'claims_exchange_outbox_events'
const A7_TABLES = ['revenue_source_evidence', 'source_evidence_classifications', 'evidence_gate_results', 'evidence_case_snapshots', 'evidence_case_entries', 'evidence_prereq_results']
// This package's own contract literals, in the registry's order (T126).
const CONTRACTS_ADDED = ['FIXTURE_CONTRACT=SBN-SYN-REMIT-1', 'HANDOFF_CONTRACT=A9-REMIT-HANDOFF-1', 'REMIT_CONTRACT=A9-REMIT-EVIDENCE-1', 'UNKNOWN_FIXTURE_VERSION=UNKNOWN_FIXTURE_VERSION']
const AUDIT_ACTION = 'claims_exchange_remittance.recorded'
const SYNTHETIC_ROUTE = 'CONTROLLED_SYNTHETIC'
const SYN_KEY = { routeType: SYNTHETIC_ROUTE, environment: 'SYNTHETIC' }
const SERVICE_DATE = '2026-06-15'
const NOT_COMMITTED = 'A99_ROLLED_BACK'
const LOST = 'Connection terminated unexpectedly'
const [OBSERVED, , , ABORT_AFTER_BEGIN] = syntheticFixtureIds
// The accepted owner files A9.9 reads through, pinned at the A9.8 merge (register, dependency table).
const PINNED_BLOBS: Record<string, string> = {
  [`${MODULES}/claim-submission/claim-submission.repository.ts`]: '11258f44a837',
  [`${MODULES}/claim-submission/claim-submission.service.ts`]: 'c6cf8d10acb6',
  [`${A96_DIR}/transport.repository.ts`]: '51160f1bf708',
  [`${A96_DIR}/transport.service.ts`]: '88a9338465a6',
  [`${A95_DIR}/outbox.service.ts`]: '003b651e466d',
  [`${MODULES}/claim-evidence/claim-evidence.hash.ts`]: '66df736f9569',
  [`${A94_DIR}/map.decoder.ts`]: '2a36949bef1c',
}
// The six owner readers of Decision Record v2, section 2.1, by their exact signatures.
const OWNER_SIGNATURES: [string, string][] = [
  [`${MODULES}/claim-submission/claim-submission.repository.ts`, 'findFreezeOwnership(id: string, db: DbClient = prisma)'],
  [`${MODULES}/claim-submission/claim-submission.repository.ts`, 'findFreezeById(id: string, db: DbClient = prisma)'],
  [`${MODULES}/claim-submission/claim-submission.service.ts`, 'getFrozenSubmission(claimId: string, submissionId: string, tx: DbClient): Promise<FrozenSubmission | null>'],
  [`${A96_DIR}/transport.repository.ts`, 'findAttemptOwnership(attemptId: string, db: DbClient = prisma)'],
  [`${A96_DIR}/transport.service.ts`, 'getTransportAttemptOf(attemptId: unknown, tx: DbClient): Promise<TransportResult<AttemptView>>'],
  [`${A95_DIR}/outbox.repository.ts`, 'findIntentById(intentId: string, db: DbClient)'],
  [`${A95_DIR}/outbox.service.ts`, 'getOutboxIntentOf(intentId: unknown, tx: DbClient): Promise<OutboxResult<OutboxIntentView>>'],
]
// The contract's vocabulary and fixtures, copied here from the package and Decision Record v2 so that the code is judged
// against them. A template text is built here from the record's own description, never from the module.
const ONE: [string, string][] = [['LINE-1', '250.00']]
const PACKAGE = {
  statuses: ['SYNTHETIC_LINKED_ONLY', 'QUARANTINED', 'UNSUPPORTED_FORMAT'],
  quarantine: ['ATTEMPT_NOT_FOUND', 'SUBMISSION_MISMATCH', 'ATTEMPT_NOT_BEGUN', 'AMBIGUOUS_REFERENCE'],
  permissions: ['remittanceEvidence.stage', 'remittanceEvidence.read'],
  errors: ['CONFLICT', 'INTEGRITY', 'UNAVAILABLE'].map((c) => `CLAIMS_REMITTANCE_${c}`),
  viewKeys: [
    'contractVersion', 'envelopeId', 'submissionId', 'attemptId', 'messageId', 'sourceSha256', 'bindingStatus', 'reasonCode', 'externalAuthority', 'payerAdjudication', 'paymentStatus', 'paymentPostingAuthorized',
    'handoff', 'recordedAt',
  ],
  handoffKeys: ['contractVersion', 'claimSubmissionId', 'sourceKind', 'sourceReference', 'status', 'recordableByA99', 'externalVerified'],
  journalKeys: [
    'envelopeId', 'submissionId', 'attemptId', 'sourceId', 'messageId', 'sourceSha256', 'sourceCheckpointSha256', 'bindingStatus', 'reasonCode', 'contractVersion', 'externalAuthority', 'paymentPostingAuthorized',
  ],
  envelopeColumns: [
    'id', 'organization_id', 'facility_id', 'source_id', 'source_message_id', 'submission_id', 'attempt_id', 'fixture_contract', 'source_kind', 'source_sha256', 'manifest_sha256', 'source_byte_length', 'item_count',
    'actor_user_id', 'actor_membership_id', 'recorded_at',
  ],
  interpretationColumns: ['id', 'envelope_id', 'organization_id', 'contract_version', 'binding_status', 'reason_code', 'source_checkpoint_sha256', 'handoff_reference', 'recorded_at'],
  routes: ['POST /:id/synthetic-remittance-evidence', 'GET /:id/remittance-evidence', 'GET /:id', 'GET /:id/a7-handoff'],
  functions: {
    claims_exchange_remittance_lock_row: { definer: true, writer: true },
    claims_exchange_remittance_freeze_matches: { definer: true, writer: true },
    claims_exchange_remittance_actor_may_stage: { definer: true, writer: false },
    claims_exchange_remittance_write_boundary: { definer: false, writer: false },
    claims_exchange_remittance_envelopes_insert_guard: { definer: true, writer: false },
    claims_exchange_remittance_interpretations_insert_guard: { definer: true, writer: false },
    claims_exchange_remittance_envelopes_interpreted_check: { definer: true, writer: false },
    claims_exchange_remittance_append_only: { definer: false, writer: false },
  } as Record<string, { definer: boolean; writer: boolean }>,
  // [template, its SHA-256 in Decision Record v2 section 4.4, its lines, its currency, its version]
  templates: [
    ['S01-LINKED', '4bce3fcf4cf35606069b94248d432218a50af1434b6eef8b1646c56dc7e19aae', ONE, 'AED', 'SBN-SYN-REMIT-1'],
    ['S04-ALTERED-AMOUNT', 'c787dcf49105d7bac86cb9cddb5af94ff154771fd7ad6694ccdd5449b7688cea', [['LINE-1', '250.01']], 'AED', 'SBN-SYN-REMIT-1'],
    ['S07-DUPLICATE-LINE', '79d60242b79d84190cdc464656426c861a0bacc9f6014ec516c383cf3219ce86', [...ONE, ...ONE], 'AED', 'SBN-SYN-REMIT-1'],
    ['S08-UNKNOWN-VERSION', '838ac3ade0e576817052b8e503f59defc6bfe4f4c9225ab881dace6e037f0b6c', ONE, 'AED', 'SBN-SYN-REMIT-2'],
    ['S09-ZERO', '0994db7708d60a5fa063035e5196f7f64bb3ba3a604ab660b3b8f70e9f69e2dd', [['LINE-1', '0.00']], 'AED', 'SBN-SYN-REMIT-1'],
    ['S09-USD', '6351f4900da0c1e0611051c7cadb578877d26c03d23ee8d5aff8700dd753a258', ONE, 'USD', 'SBN-SYN-REMIT-1'],
    ['T016-MAX-LINES', '8343d3b210e1c885cda33b8c22800b0f56babc79ba955ad6ef31b45021ef46e0', Array.from({ length: 25 }, (_, i): [string, string] => [`LINE-${i + 1}`, '1.00']), 'AED', 'SBN-SYN-REMIT-1'],
    ['T041-MARKER', 'c66d8caa6143353d9a45777ac6408fdb8be209358f7003032f5694a0e7f69f5d', [['LINE-1', '731946205.37']], 'AED', 'SBN-SYN-REMIT-1'],
    ['T046-MAX-AMOUNT', '56166c433a11082bdcd5a6feda8ddbbf6f5f0f48fe76945d52c4a9c9c3edf0ff', [['LINE-1', '999999999999999999.99']], 'AED', 'SBN-SYN-REMIT-1'],
    ['T054-LINE-GAP', '1942d5a40d6970353d6ff1f5c1109b10ec57f935701f9ec05c8b5f2c27940d1d', [['LINE-9999', '250.00']], 'AED', 'SBN-SYN-REMIT-1'],
  ] as [string, string, [string, string][], string, string][],
}
const textOf = (lines: readonly [string, string][], currency = 'AED', version = 'SBN-SYN-REMIT-1', ids = { messageId: '{{MESSAGE_ID}}', submissionId: '{{SUBMISSION_ID}}', attemptId: '{{ATTEMPT_ID}}' }) =>
  `{"fixtureVersion":"${version}","messageId":"${ids.messageId}","submissionId":"${ids.submissionId}","attemptId":"${ids.attemptId}","currency":"${currency}","lines":[${lines.map(([ref, amount]) => `{"lineRef":"${ref}","syntheticAmount":"${amount}"}`).join(',')}]}`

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
  say(`[${TAG}] A9.9 remittance evidence and A7 handoff (${REMIT_CONTRACT}, ${HANDOFF_CONTRACT}) — run ${runId}`)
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
    for (const role of await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_A99_' } }, select: { id: true } })) {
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

  // Preservation (T111–T120): every table but the auth runtime's own, digested before this suite writes
  // anything. At the end, the rows older than this cutoff (by the table's creation or recording timestamp) must hash
  // exactly as they did: rows this run adds through the owner routes are new rows, never changes. A table without such a
  // timestamp keeps every starting row hash. The two A9.9 tables are included: their earlier rows are evidence too.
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
  // Every A9.9 response body of the run is kept, so the privacy checks can search all of them.
  const remitBodies: { method: string; path: string; status: number; body: any }[] = []
  const api = async (method: string, path: string, body?: unknown, who: Who = asAdmin) => {
    const res = await httpCall(path, who(body === undefined ? { method } : { method, body: JSON.stringify(body) }))
    if (res.status >= 500) {
      if (outageWindow) explainedServerErrors += 1
      else serverErrors += 1
    }
    if (/remittance/.test(path)) remitBodies.push({ method, path, status: res.status, body: res.body })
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
    const email = `${runToken}-${label}@remittance.sbn.test`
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
  // OR registers outbox intents and holds; TA prepares and invokes A9.6 attempts; IA is the synthetic operator who stages
  // the A9.7 fixtures; RA opens and acts on A9.8 cases; SA and SB stage remittance evidence; V is a Viewer; NR has no role;
  // PT holds a synthetic role this run narrows permission by permission; O and O2 are the other tenant's Admins; DM is an
  // Admin of both organizations (T028).
  const REG = await provisionMember('reg')
  const REV = await provisionMember('rev')
  const B = await provisionMember('b')
  const OR = await provisionMember('outbox-registrar')
  const TA = await provisionMember('transport-a')
  const IA = await provisionMember('inbound-operator')
  const RA = await provisionMember('reconciler-a')
  const SA = await provisionMember('stager-a')
  const SB = await provisionMember('stager-b')
  const V = await provisionMember('viewer', org, viewerRoleId)
  const NR = await provisionMember('norole', org, null)
  const PT = await provisionMember('partial', org, null)
  const O = await provisionMember('o', otherOrg)
  const O2 = await provisionMember('o2', otherOrg)
  const DM = await provisionMember('dual')
  const dualElsewhere = await prisma.organizationMembership.create({ data: { organizationId: otherOrg, userId: DM.id } })
  await prisma.membershipRole.create({ data: { membershipId: dualElsewhere.id, roleId: adminRoleId } })
  const partialRole = await prisma.role.create({ data: { code: `SYNTHETIC_A99_${runToken.toUpperCase()}`, name: `Synthetic A9.9 partial role ${runId}` } })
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
  section('Fixtures through the A2, A9.1, A4, A5, A6, A9.5, A9.6 and A9.8 owner routes: two DHA facilities of this organization and one of the other tenant with synthetic A9.1 configurations, released Claims, their STAGED_SYNTHETIC A9.5 intents and A9.6 attempts, prepared and begun')
  warningPhase = 'fixtures'
  // The people and masters one organization's fixtures are made with: the same builders serve both tenants, so the other
  // tenant's attempt has a complete, lawful owner history of its own (T028, T053).
  type Facility = { id: string; label: string }
  type Tenant = {
    label: string; organizationId: string; creator: Who; creatorId: string; approver: Who; registrar: Member; reviewer: Who; outbox: Who; transport: Who
    clinicianId: string; patientId: string; diagnosisId: string; procedureId: string; serviceId: string; payerId: string; contractId: string; scheduleId: string; versionId: string; facilities: Facility[]
  }
  let refCounter = 0
  const ref = (namespace: string, what: string) => `${namespace}synthetic.${runToken}.${what}-${(refCounter += 1)}`
  // Every reference value this run issues to A9.1: none may appear in any A9.9 answer, journal row or stored row.
  const issuedReferences: string[] = []
  const makeTenant = async (label: string, organizationId: string, people: Pick<Tenant, 'creator' | 'creatorId' | 'approver' | 'registrar' | 'reviewer' | 'outbox' | 'transport'>, facilityLabels: string[]): Promise<Tenant> => {
    const who = people.creator
    const base = `/api/organizations/${organizationId}`
    const token = `${label.toUpperCase()}${runId.slice(4)}`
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
  const HOME = await makeTenant('H', org, { creator: asAdmin, creatorId, approver: B.who, registrar: REG, reviewer: REV.who, outbox: OR.who, transport: TA.who }, ['main', 'second'])
  const AWAY = await makeTenant('W', otherOrg, { creator: O.who, creatorId: O.id, approver: O2.who, registrar: O, reviewer: O2.who, outbox: O.who, transport: O.who }, ['other tenant'])
  const [FS, F2] = HOME.facilities
  const [FO] = AWAY.facilities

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
  // A6.8 release by the creator, then the A9.5 intent by the registrar: the STAGED_SYNTHETIC intent A9.6 may attempt.
  type Fixture = Claimed & { intentId: string; intentEventId: string; attemptId: string; view: any }
  const TRANSPORT_PATH = '/api/claim-transport-attempts'
  const invokeHttp = (a: Fixture, fixtureId: string) => post(`${TRANSPORT_PATH}/${a.attemptId}/synthetic-invocations`, { priorEventId: a.view.lastEventId, fixtureId }, a.tenant.transport)
  const attemptIn = async (label: string, facility: Facility, fixtureId: string | null, tenant: Tenant = HOME): Promise<Fixture> => {
    const c = await claimThrough(label, tenant, facility)
    must(`release ${label}`, await post(`/api/claim-submissions/${c.submissionId}/lifecycle-events`, { eventCode: 'AUTHORIZE_RELEASE', reasonCode: null }, tenant.creator))
    const intent = must(`${label} intent`, await post(`/api/claim-submissions/${c.submissionId}/outbox-intents`, SYN_KEY, tenant.outbox))
    if (intent.disposition !== 'STAGED_SYNTHETIC') throw new Error(`fixture ${label}: the synthetic intent is ${intent.disposition}, not STAGED_SYNTHETIC`)
    const view = must(`${label} prepare`, await post(`/api/claim-outbox-intents/${intent.intentId}/synthetic-attempts`, {}, tenant.transport))
    const a: Fixture = { ...c, intentId: intent.intentId, intentEventId: intent.latestEventId, attemptId: view.attemptId, view }
    if (fixtureId !== null) a.view = must(`${label} invocation`, await invokeHttp(a, fixtureId))
    return a
  }
  warningPhase = 'fixtures: A9.6 attempts'
  const AM = await attemptIn('AM main', FS, ABORT_AFTER_BEGIN)
  const AF = await attemptIn('AF faults and concurrency', FS, ABORT_AFTER_BEGIN)
  const AP = await attemptIn('AP prepared, never begun', FS, null)
  const AB = await attemptIn('AB begun during a write', FS, null)
  const AX = await attemptIn('AX abandoned during a write', FS, null)
  const AC = await attemptIn('AC corrected during a write', FS, ABORT_AFTER_BEGIN)
  const AK = await attemptIn('AK acknowledgement only', FS, OBSERVED)
  const AR = await attemptIn('AR reconciliation case', FS, ABORT_AFTER_BEGIN)
  const AH = await attemptIn('AH moving owner heads', FS, null)
  const AS = await attemptIn('AS second facility', F2, ABORT_AFTER_BEGIN)
  const BO = await attemptIn('BO other tenant', FO, ABORT_AFTER_BEGIN, AWAY)
  const attempts = { AM, AF, AP, AB, AX, AC, AK, AR, AH, AS, BO }
  const expectedStates: Record<keyof typeof attempts, string> = {
    AM: 'INVOCATION_UNKNOWN', AF: 'INVOCATION_UNKNOWN', AP: 'PREPARED', AB: 'PREPARED', AX: 'PREPARED', AC: 'INVOCATION_UNKNOWN', AK: 'SYNTHETIC_OBSERVED', AR: 'INVOCATION_UNKNOWN', AH: 'PREPARED', AS: 'INVOCATION_UNKNOWN',
    BO: 'INVOCATION_UNKNOWN',
  }
  for (const [label, a] of Object.entries(attempts)) if (a.view.state !== expectedStates[label as keyof typeof attempts]) throw new Error(`fixture ${label}: the A9.6 attempt is ${a.view.state}`)
  const stagedClaims = Object.values(attempts)

  // ---------------------------------------------------------------- A9.7 evidence through its internal staging call
  warningPhase = 'fixtures: A9.7 evidence'
  const evidenceRowHashes = async (ids: string[] | null = null) =>
    prisma.$queryRawUnsafe<{ id: string; h: string }[]>(
      `SELECT e.id::text AS id, md5(row_to_json(e)::text || coalesce((SELECT string_agg(row_to_json(n)::text, '' ORDER BY n.id) FROM ${NORMS} n WHERE n.envelope_id = e.id), '')) AS h
         FROM ${INBOUND} e WHERE $1::uuid[] IS NULL OR e.id = ANY($1::uuid[])`,
      ids,
    )
  // Every A9.7 row as it stood when it was recorded: no A9.9 operation may change one (T079, T118).
  const evidenceHashes = new Map<string, string>()
  const remember = async (ids: string[] | null) => {
    for (const row of await evidenceRowHashes(ids)) evidenceHashes.set(row.id, row.h)
  }
  const evidenceIntact = async () => {
    const now = await evidenceRowHashes()
    return { ok: now.length === evidenceHashes.size && now.every((r) => evidenceHashes.get(r.id) === r.h), rows: now.length }
  }
  let inboundCounter = 0
  const inboundScope: IngestScope = { organizationId: org, facilityId: FS.id, actorUserId: IA.id, actorMembershipId: IA.membershipId }
  const bound = async (templateId: string, a: Fixture, messageId = `${runToken.toUpperCase()}-E-${(inboundCounter += 1)}`): Promise<InboundEvidenceDto> => {
    const r = await ingestSyntheticInboundFixture(
      { fixtureSourceId: INBOUND_SOURCE_ID, fixtureMessageId: messageId, sourceManifestSha256: INBOUND_MANIFEST_SHA256, contentEncoding: CONTENT_ENCODING, envelopeBytes: envelopeFromTemplate(templateId, a.attemptId) },
      inboundScope,
    )
    if (!r.ok || r.value.evidence.correlation !== 'BOUND' || r.value.evidence.attemptId !== a.attemptId) throw new Error(`fixture evidence ${templateId}: ${r.ok ? r.value.evidence.correlation : r.code}`)
    await remember([r.value.evidence.envelopeId])
    return r.value.evidence
  }
  await remember(null)

  // The owner rows as they stand now. A deliberate owner action of this suite (a BEGIN, a hold, a case event) runs through
  // ownerAct, which first proves that nothing moved since the last baseline and then takes a new one: any other change of
  // an A9.5, A9.6 or A9.8 row is a drift, whoever made it (T078, T116, T117, T119).
  const ownerRows = async () => tableDigest([INTENTS, OEVENTS, ATTEMPTS, TEVENTS, CASES, CEVENTS])
  let ownerBase = await ownerRows()
  const ownerDrift: string[] = []
  const ownerActs: string[] = []
  const ownerAct = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
    if (!same(await ownerRows(), ownerBase)) ownerDrift.push(`before ${what}`)
    const result = await work()
    ownerBase = await ownerRows()
    ownerActs.push(what)
    return result
  }
  const ownersStill = async () => ownerDrift.length === 0 && same(await ownerRows(), ownerBase)
  const frozenIds = stagedClaims.map((c) => c.submissionId)
  const freezesDigest = async () =>
    (await prisma.$queryRawUnsafe<{ h: string }[]>(
      `SELECT md5(coalesce((SELECT string_agg(row_to_json(f)::text, '' ORDER BY f.id) FROM claim_freezes f WHERE f.id = ANY($1::uuid[])), '') ||
                  coalesce((SELECT string_agg(row_to_json(m)::text, '' ORDER BY m.id) FROM claim_freeze_evidence_manifests m WHERE m.claim_submission_id = ANY($1::uuid[])), '')) AS h`,
      frozenIds,
    ))[0].h
  const freezesAtSetup = await freezesDigest()
  const a7AtSetup = await tableDigest(A7_TABLES)
  progress(`fixtures ready: ${HOME.facilities.length} facilities and one of the other tenant with approved synthetic A9.1 configurations; ${stagedClaims.length} released freezes with their A9.5 intents and A9.6 attempts (${Object.entries(attempts).map(([label, a]) => `${label} ${a.view.state}`).join(', ')})`)

  // ---------------------------------------------------------------- remittance helpers
  const stagePath = (submissionId: string) => `/api/claim-submissions/${submissionId}/synthetic-remittance-evidence`
  const listPath = (submissionId: string) => `/api/claim-submissions/${submissionId}/remittance-evidence`
  const evidencePath = (envelopeId: string) => `/api/remittance-evidence/${envelopeId}`
  const handoffPath = (envelopeId: string) => `${evidencePath(envelopeId)}/a7-handoff`
  const msg = (name: string) => `REMIT-${runToken.toUpperCase()}-${name}`
  const bodyOf = (fixtureId: string, messageId: string, attemptId: string) => ({ fixtureId, messageId, attemptId })
  // Every new record of this run, with the request that made it (T035).
  const recordedHere: { fixtureId: string; messageId: string; submissionId: string; attemptId: string; view: any }[] = []
  const stageHttp = async (a: { submissionId: string }, fixtureId: string, messageId: string, attemptId: string, who: Who = SA.who) => {
    const r = await post(stagePath(a.submissionId), bodyOf(fixtureId, messageId, attemptId), who)
    if (r.status === 201) recordedHere.push({ fixtureId, messageId, submissionId: a.submissionId, attemptId, view: r.body })
    return r
  }
  // The same operation in this process, by the given member: the write the probes can reach.
  const stageHere = async (a: Fixture, name: string, fixtureId = 'S01-LINKED', actorId = SA.id) => {
    const r = await stageSyntheticRemittance(a.submissionId, bodyOf(fixtureId, msg(name), a.attemptId), actorId)
    if (r.ok && !r.value.replayed) recordedHere.push({ fixtureId, messageId: msg(name), submissionId: a.submissionId, attemptId: a.attemptId, view: r.value.evidence })
    return r
  }
  type Answer = Awaited<ReturnType<typeof stageSyntheticRemittance>>
  const remitCounts = async () => {
    const [row] = await prisma.$queryRawUnsafe<{ e: number; i: number; j: number }[]>(
      `SELECT (SELECT count(*)::int FROM ${ENVS}) AS e, (SELECT count(*)::int FROM ${INTERPS}) AS i, (SELECT count(*)::int FROM audit_events WHERE action_code = $1) AS j`,
      AUDIT_ACTION,
    )
    return { envelopes: row.e, interpretations: row.i, journal: row.j }
  }
  type Counts = Awaited<ReturnType<typeof remitCounts>>
  const plus = (c: Counts, n: number): Counts => ({ envelopes: c.envelopes + n, interpretations: c.interpretations + n, journal: c.journal + n })
  // "No insert": the counts and the content of both tables and of the journal are unchanged.
  const remitDigest = async () => {
    const [journal] = await prisma.$queryRawUnsafe<{ h: string }[]>(`SELECT count(*)::text || ':' || coalesce(sum(hashtextextended(t::text, 0)), 0)::text AS h FROM audit_events t WHERE action_code = $1`, AUDIT_ACTION)
    return { ...(await tableDigest([ENVS, INTERPS])), journal: journal.h }
  }
  const envelopesOf = async (submissionId: string) => (await prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT id::text AS id FROM ${ENVS} WHERE submission_id = $1::uuid ORDER BY recorded_at, id`, submissionId)).map((r) => r.id)
  const storedOf = async (envelopeId: string) =>
    (
      await prisma.$queryRawUnsafe<any[]>(
        `SELECT row_to_json(e) AS e, (SELECT json_agg(row_to_json(n)) FROM ${INTERPS} n WHERE n.envelope_id = e.id) AS n, (SELECT json_agg(row_to_json(j)) FROM audit_events j WHERE j.action_code = $2 AND j.entity_id = e.id) AS j,
                md5(row_to_json(e)::text || (SELECT string_agg(row_to_json(n)::text, '') FROM ${INTERPS} n WHERE n.envelope_id = e.id)) AS h
           FROM ${ENVS} e WHERE e.id = $1::uuid`,
        envelopeId,
        AUDIT_ACTION,
      )
    )[0]
  const noConclusion = (v: any) => v?.externalAuthority === NOT_ESTABLISHED && v?.payerAdjudication === NOT_ESTABLISHED && v?.paymentStatus === NOT_ESTABLISHED && v?.paymentPostingAuthorized === false
  const handoffExact = (h: any, v: { submissionId: string; sourceSha256: string }) =>
    h !== null && typeof h === 'object' && same(Object.keys(h), PACKAGE.handoffKeys) && h.contractVersion === 'A9-REMIT-HANDOFF-1' && h.claimSubmissionId === v.submissionId && h.sourceKind === 'INTERNAL_SYNTHETIC' &&
    h.sourceReference === `SYNREM.${v.sourceSha256.slice(0, 32).toUpperCase()}` && h.status === 'REFERENCE_ONLY' && h.recordableByA99 === false && h.externalVerified === false
  const viewExact = (v: any) => v !== null && typeof v === 'object' && same(Object.keys(v), PACKAGE.viewKeys) && v.contractVersion === 'A9-REMIT-EVIDENCE-1' && noConclusion(v)
  const linkedExact = (v: any, a: Fixture, reason: string | null = null) =>
    viewExact(v) && v.submissionId === a.submissionId && v.attemptId === a.attemptId && v.bindingStatus === 'SYNTHETIC_LINKED_ONLY' && v.reasonCode === reason && handoffExact(v.handoff, v)
  const unlinkedExact = (v: any, submissionId: string, status: string, reason: string) =>
    viewExact(v) && v.submissionId === submissionId && v.attemptId === null && v.bindingStatus === status && v.reasonCode === reason && v.handoff === null
  const verdict = (r: Answer) => (r.ok ? `${r.value.replayed ? 'replayed' : 'recorded'} ${r.value.evidence.bindingStatus}${r.value.evidence.reasonCode ? `/${r.value.evidence.reasonCode}` : ''}` : `${r.code}${r.check ? `/${r.check}` : ''}`)
  const httpVerdict = (r: { status: number; body: any }) => `${r.status} ${errorCode(r.body) ?? ''}${r.body?.bindingStatus ?? ''}${r.body?.reasonCode ? `/${r.body.reasonCode}` : ''}`.trim()
  const refusedAs = (r: { ok: boolean }, code: keyof typeof MESSAGES) => !r.ok && (r as { code?: string }).code === code && (r as { message?: string }).message === MESSAGES[code]
  const httpRefused = (r: { status: number; body: any }, status: number, code: keyof typeof MESSAGES) => r.status === status && errorCode(r.body) === code && r.body?.error?.message === MESSAGES[code] && !rawError(r.body)
  // Every A9.9 evidence view and handoff this run was answered over HTTP, wherever it stood in the body (T058–T060, T129).
  const answered = () => remitBodies.filter((b) => b.status < 300).flatMap((b) => (Array.isArray(b.body?.items) ? b.body.items : b.body?.envelopeId ? [b.body] : []))
  const handoffsAnswered = () => [...answered().map((v) => v.handoff), ...remitBodies.filter((b) => b.status < 300 && b.body && 'handoff' in b.body && !('envelopeId' in b.body)).map((b) => b.body.handoff)].filter((h) => h !== null)
  // The checkpoint of a recorded envelope, from the owners' rows by plain SQL and hashed here with the contract's own key
  // order: nothing of A9.9's code takes part (T036, T076).
  const independentCheckpoint = async (envelopeId: string, attemptId: string | null) => {
    const [x] = await prisma.$queryRawUnsafe<any[]>(
      `SELECT e.source_message_id AS m, e.source_sha256::text AS s, e.manifest_sha256::text AS r, e.organization_id::text AS o, e.facility_id::text AS f, z.claim_id::text AS c, z.id::text AS z, z.submission_contract_version AS sv,
              z.payload_schema_version AS pv, z.payload_sha256::text AS p, k.manifest_sha256::text AS km, k.package_seal_sha256::text AS ks, a.id::text AS a, a.outbox_intent_id::text AS i,
              (SELECT t.id::text FROM ${TEVENTS} t WHERE t.attempt_id = a.id ORDER BY t.sequence DESC LIMIT 1) AS ae, (SELECT max(t.sequence)::int FROM ${TEVENTS} t WHERE t.attempt_id = a.id) AS an,
              (SELECT t.id::text FROM ${OEVENTS} t WHERE t.intent_id = a.outbox_intent_id ORDER BY t.sequence DESC LIMIT 1) AS ie, (SELECT max(t.sequence)::int FROM ${OEVENTS} t WHERE t.intent_id = a.outbox_intent_id) AS "in"
         FROM ${ENVS} e JOIN claim_freezes z ON z.id = e.submission_id JOIN claim_freeze_evidence_manifests k ON k.claim_submission_id = z.id LEFT JOIN ${ATTEMPTS} a ON a.id = $2::uuid WHERE e.id = $1::uuid`,
      envelopeId,
      attemptId,
    )
    return sha256Of(
      Buffer.from(
        JSON.stringify({
          domain: 'A9-REMIT-CHECKPOINT-1', sourceId: 'SBN-SYN-REMIT-01', messageId: x.m, sourceSha256: x.s, manifestSha256: x.r, organizationId: x.o, facilityId: x.f, claimId: x.c, submissionId: x.z, submissionContractVersion: x.sv,
          payloadSchemaVersion: x.pv, payloadSha256: x.p, evidenceManifestSha256: x.km, packageSealSha256: x.ks,
          attempt: x.a === null ? null : { id: x.a, lastEventId: x.ae, lastSequence: x.an }, intent: x.a === null ? null : { id: x.i, lastEventId: x.ie, lastSequence: x.in },
        }),
        'utf8',
      ),
    )
  }
  const checkpointOf = async (envelopeId: string) => (await storedOf(envelopeId)).n[0].source_checkpoint_sha256 as string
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
  const frozenOf = async (submissionId: string): Promise<FrozenIdentity> => {
    const read = await withReadSnapshot(undefined, (tx) => readFrozenIdentity(submissionId, tx))
    if (!read.ok) throw new Error(`the frozen identity of ${submissionId} could not be read (${read.reason})`)
    return read.value
  }
  const sourceOf = (submissionId: string, name: string, attemptId: string, fixtureId = 'S01-LINKED'): StagedSource => {
    const source = stagedSourceOf(submissionId, bodyOf(fixtureId, msg(name), attemptId))
    if (!source.ok) throw new Error(`the source ${fixtureId} was refused (${source.code}/${source.check})`)
    return source.value
  }
  // The real staging decision, as one comparable text: the binding, the reason and the checkpoint, or the refusal.
  const decisionOn = async (frozen: FrozenIdentity, source: StagedSource, tx: DbClient) => {
    const d = await decideStagingOf(frozen, source, tx)
    if (!d.ok) return `${d.code}/${d.check ?? ''}`
    if (d.value.kind === 'REPLAY') return 'REPLAY'
    return `NEW/${d.value.interpretation.bindingStatus}/${d.value.interpretation.reasonCode ?? 'null'}/${d.value.attemptId === null ? 'unlinked' : 'linked'}/${d.value.checkpointSha256}`
  }
  // The decision on a planted owner state. The plant itself must hold and must never commit.
  const judged = async (statements: Array<[string, ...unknown[]]>, frozen: FrozenIdentity, source: StagedSource) => {
    const r = await rolledBack(async (tx) => {
      await planting(tx, statements)
      return decisionOn(frozen, source, tx)
    })
    return neverCommitted(r) ? (r.value as string) : `PLANT FAILED ${r.message.slice(0, 120)}`
  }
  const isIntegrity = (v: string) => v.startsWith('CLAIMS_REMITTANCE_INTEGRITY/')
  const integrityText = (all: Record<string, string>) => Object.entries(all).map(([k, v]) => `${k}: ${isIntegrity(v) ? v.split('/')[1] : `NOT REFUSED ${v.slice(0, 80)}`}`).join(', ')
  const checksOf = async (table: string) => (await prisma.$queryRawUnsafe<{ n: string }[]>(`SELECT conname AS n FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'c'`, table)).map((r) => r.n)
  const dropChecks = async (table: string): Promise<Array<[string]>> => (await checksOf(table)).map((n) => [`ALTER TABLE ${table} DROP CONSTRAINT "${n}"`])
  // A direct statement in an always-rolled-back transaction on the writer's own login or the application login's: ''
  // when accepted, else the refusal.
  const directOn = async (client: typeof prisma, work: (tx: DbClient) => Promise<unknown>) => {
    const r = await rolledBackOn(client, async (tx) => {
      await work(tx)
      return 'ACCEPTED'
    })
    return neverCommitted(r) ? '' : r.message
  }
  const writer = () => remittanceWriter() as typeof prisma
  const byWriter = (work: (tx: DbClient) => Promise<unknown>) => directOn(writer(), work)
  const byApp = (work: (tx: DbClient) => Promise<unknown>) => directOn(prisma, work)
  const guardOf = (m: string) => m.match(/claims_exchange_remittance_(?:envelopes|interpretations)_[a-z_]+(?:_fkey|_key|_check)|claims_exchange_remittance_[a-z]+(?=:)|append-only|permission denied/)?.[0] ?? (m.slice(0, 60) || 'ACCEPTED')
  type Row = Record<string, unknown>
  const INT_COLS = new Set(['source_byte_length', 'item_count'])
  const TEXT_COLS = new Set(['source_id', 'source_message_id', 'fixture_contract', 'source_kind', 'source_sha256', 'manifest_sha256', 'contract_version', 'binding_status', 'reason_code', 'source_checkpoint_sha256', 'handoff_reference'])
  const insertSql = (tx: DbClient, table: string, row: Row) => {
    const cols = Object.keys(row)
    const cast = (c: string) => (INT_COLS.has(c) ? '::int' : TEXT_COLS.has(c) ? '' : c === 'recorded_at' ? '::timestamptz' : '::uuid')
    return tx.$executeRawUnsafe(`INSERT INTO ${table} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map((c, i) => `$${i + 1}${cast(c)}`).join(', ')})`, ...cols.map((c) => row[c]))
  }
  // The exact rows the service would write for a linked attempt, with overrides.
  const ROW_SHA = 'ab'.repeat(32)
  const ROW_REFERENCE = `SYNREM.${'AB'.repeat(16)}`
  let rowCounter = 0
  const envelopeRowOf = (a: Fixture, over: Row = {}): Row => ({
    id: randomUUID(), organization_id: a.tenant.organizationId, facility_id: a.facility.id, source_id: 'SBN-SYN-REMIT-01', source_message_id: msg(`ROW-${(rowCounter += 1)}`), submission_id: a.submissionId, attempt_id: a.attemptId,
    fixture_contract: 'SBN-SYN-REMIT-1', source_kind: 'INTERNAL_SYNTHETIC', source_sha256: ROW_SHA, manifest_sha256: PINNED_MANIFEST_SHA256, source_byte_length: 300, item_count: 1, actor_user_id: SA.id, actor_membership_id: SA.membershipId, ...over,
  })
  const interpretationRowOf = (envelopeId: unknown, over: Row = {}): Row => ({
    id: randomUUID(), envelope_id: envelopeId, organization_id: org, contract_version: 'A9-REMIT-EVIDENCE-1', binding_status: 'SYNTHETIC_LINKED_ONLY', reason_code: null, source_checkpoint_sha256: 'c'.repeat(64),
    handoff_reference: ROW_REFERENCE, ...over,
  })
  // The names of the conditions that do not hold, for the printed line of a check that has several.
  const notMet = (conditions: Record<string, boolean>) => Object.entries(conditions).filter(([, ok]) => !ok).map(([name]) => name)
  const notMetText = (names: string[]) => (names.length ? ` — NOT MET: ${names.join(', ')}` : '')
  // Every fact of W8a and W8c, on each owner row, changed to one other value (T023, T061). The checks of the owner table are
  // dropped inside the same transaction, so that a value they forbid can be planted; it is always rolled back.
  const plantedFacts = async () => {
    const values: Array<[string, unknown, string]> = [
      ['organization_id', otherOrg, '::uuid'], ['facility_id', F2.id, '::uuid'], ['claim_id', AM.claimId, '::uuid'], ['submission_id', MISSING, '::uuid'], ['payload_sha256', 'f'.repeat(64), ''], ['manifest_sha256', 'f'.repeat(64), ''], ['package_seal_sha256', 'f'.repeat(64), ''],
      ['route_type', 'EXTERNAL_LIVE', ''], ['environment', 'PRODUCTION', ''], ['profile_version_id', MISSING, '::uuid'], ['profile_fingerprint_sha256', 'f'.repeat(64), ''], ['release_event_id', MISSING, '::uuid'], ['correction_lineage_digest', 'f'.repeat(64), ''],
    ]
    const plants: Record<string, Array<[string, ...unknown[]]>> = {}
    for (const [owner, table, id] of [['A9.6 attempt', ATTEMPTS, AF.attemptId], ['A9.5 intent', INTENTS, AF.intentId]] as const) {
      const drops = await dropChecks(table)
      for (const [column, value, cast] of values) plants[`${owner} ${column}`] = [...drops, [`UPDATE ${table} SET ${column} = $2${cast} WHERE id = $1::uuid`, id, value]]
      if (table === INTENTS) plants[`${owner} without a profile`] = [...drops, [`UPDATE ${table} SET profile_version_id = NULL, profile_fingerprint_sha256 = NULL WHERE id = $1::uuid`, id]]
    }
    return plants
  }
  // The writer role inside the transaction that holds a planted owner value, which the writer's own session could not see.
  const asWriterAfter = (statements: Array<[string, ...unknown[]]>) => async (tx: DbClient) => {
    await planting(tx, statements)
    await tx.$executeRawUnsafe(`SET LOCAL ROLE ${REMITTANCE_WRITER_ROLE}`)
  }
  // A direct envelope and (unless null) its interpretation by the writer's own login, the deferred check run now.
  const directPair = (o: { row?: Row; interpretation?: Row | null; before?: (tx: DbClient) => Promise<unknown> } = {}, a: Fixture = AF, client = writer()) =>
    directOn(client, async (tx) => {
      if (o.before) await o.before(tx)
      const row = envelopeRowOf(a, o.row)
      await insertSql(tx, ENVS, row)
      if (o.interpretation !== null) await insertSql(tx, INTERPS, interpretationRowOf(row.id, { organization_id: row.organization_id, ...o.interpretation }))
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
  const moduleProduction = committedProductionCodeOf([MODULE_DIR])
  const codeOf = (name: string) => committedCode(`${MODULE_DIR}/remittance.${name}.ts`)
  const serviceCode = codeOf('service')
  const routeCode = codeOf('route')
  const repositoryCode = codeOf('repository')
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
  // Fixture text that must never reach an A9.9 row, answer, journal entry or log. A hexadecimal reference or a cursor may
  // hold the letters of a currency by chance, so a currency is looked for as a word of its own.
  const leaksFixture = (text: string) => [
    ...['731946205', 'LINE-1', 'LINE-9999', 'syntheticAmount', 'lineRef', 'fixtureVersion', '"currency"'].filter((t) => text.includes(t)),
    ...['AED', 'USD'].filter((c) => new RegExp(`(?<![A-Za-z0-9_-])${c}(?![A-Za-z0-9_-])`).test(text)),
  ]

  // The main record every later section reads: AM's begun attempt with the registered fixture S01-LINKED, over HTTP.
  warningPhase = 'A9.9 operations'
  const beforeMain = await remitCounts()
  const MAIN = await stageHttp(AM, 'S01-LINKED', msg('MAIN'), AM.attemptId)
  if (MAIN.status !== 201) throw new Error(`the main record could not be staged (${httpVerdict(MAIN)}) — every later check depends on it`)
  const afterMain = await remitCounts()
  const M = MAIN.body
  const mainStored = await storedOf(M.envelopeId)

  // ---------------------------------------------------------------- 01: prerequisites and scope (T001–T010)
  section('01 Prerequisites and scope: the A9.8 merge and the A9.1–A9.7 ancestry, the six pinned owner readers, the A7 contracts, the contract literals, the written approval record, the exact HEAD, one additive migration that fails closed, the changed-file allowlist, the open risks, no live provider')
  const a98Parents = [gitArgs(['rev-parse', `${A98_MERGE}^1`]), gitArgs(['rev-parse', `${A98_MERGE}^2`])]
  const ancestry = [A97_MERGE, A96_MERGE, A95_MERGE, A94_MERGE, A93_MERGE, A92_MERGE, A91_MERGE].every((sha) => onMainAndHead(sha) && gitOk(`merge-base --is-ancestor ${sha} ${A98_MERGE}`))
  const predecessorBranches = [a95Branch, a96Branch, a97Branch, a98Branch]
  const unmergedPredecessors = predecessorBranches.filter((b) => gitOk(`rev-parse --verify --quiet origin/${b}`) && !gitOk(`merge-base --is-ancestor origin/${b} origin/main`))
  check(
    'T001',
    'A9.8 final merged ancestor at branch HEAD',
    mergeOf(a98Branch) === A98_MERGE && onMainAndHead(A98_MERGE) && a98Parents[0] === A97_MERGE && a98Parents[1] === A98_ACCEPTED_HEAD && treeOf(A98_MERGE) === treeOf(A98_ACCEPTED_HEAD) && ancestry &&
      gitArgs(['merge-base', 'HEAD', 'origin/main']) === originMain && unmergedPredecessors.length === 0 && registerAtHead.includes(A98_MERGE),
    `A9.8 merged as ${mergeOf(a98Branch).slice(0, 7) || 'NOT FOUND'} (PR #122), an ancestor of origin/main ${shortMain} and of HEAD; its parents are A9.7 ${a98Parents[0].slice(0, 7)} and the accepted HEAD ${a98Parents[1].slice(0, 7)}, with equal trees; the merges of A9.1 to A9.7 are its ancestors; origin/main is the merge base; unmerged predecessor branches: ${unmergedPredecessors.join(', ') || 'none'}`,
  )
  const ownersA9 = ownerFilesUnchanged([A95_DIR, A96_DIR, A97_DIR, A98_DIR])
  const blobMismatch = Object.entries(PINNED_BLOBS).filter(([path, blob]) => !gitArgs(['rev-parse', `HEAD:${path}`]).startsWith(blob) || gitArgs(['rev-parse', `HEAD:${path}`]) !== gitArgs(['rev-parse', `${A98_MERGE}:${path}`]))
  const signatureProblems = OWNER_SIGNATURES.filter(([path, signature]) => !committedText(path).includes(`export async function ${signature}`) || !registerAtHead.includes(`\`${signature.replace(/ \| /g, ' \\| ')}\``)).map(([, signature]) => signature.split('(')[0])
  const contractOf = (dir: string, name: string) => committedCode(`${dir}/${name}.types.ts`)
  const literalsOk = contractOf(A95_DIR, 'outbox').includes("'A9-OUTBOX-INTENT-1'") && TRANSPORT_CONTRACT === 'A9-TRANSPORT-ATTEMPT-1' && contractOf(A97_DIR, 'inbound').includes("'A9-INBOUND-EVIDENCE-1'") && contractOf(A98_DIR, 'reconciliation').includes("'A9-RECONCILIATION-1'")
  check(
    'T002',
    'Exact A9.5-A9.8 owner contracts verified',
    ownersA9.files.length >= 30 && ownersA9.changed.length === 0 && blobMismatch.length === 0 && signatureProblems.length === 0 && OWNER_SIGNATURES.length === 7 && literalsOk,
    `all ${ownersA9.files.length} files of the four owners are byte-identical to main; the ${Object.keys(PINNED_BLOBS).length} pinned files are exactly those of the accepted merge ${A98_MERGE.slice(0, 7)}${blobMismatch.length ? ` — CHANGED: ${blobMismatch.map(([p]) => p).join(', ')}` : ''}; the ${OWNER_SIGNATURES.length} owner readers have the registered signatures in the merged source${signatureProblems.length ? ` — DIFFERENT: ${signatureProblems.join(', ')}` : ''}; the four contract literals are the merged ones`,
  )
  const modulesAt = (ref: string) => gitArgs(['ls-tree', '-d', '--name-only', '--full-tree', ref, 'backend/src/modules/']).split(/\r?\n/).filter(Boolean)
  const ownersA7 = ownerFilesUnchanged(A7_OWNER_DIRS)
  const a7Imports = importSources.filter((s) => /revenue-|evidence-classification|evidence-gate|evidence-case|case-prerequisite|closure-basis/.test(s))
  check(
    'T003',
    'A7.1-A7.10 accepted contracts unchanged',
    A7_OWNER_DIRS.every((dir) => committedFiles(dir).length > 0) && ownersA7.changed.length === 0 && String(SOURCE_REFERENCE_PATTERN) === '/^[A-Z0-9][A-Z0-9._-]{2,63}$/' && a7Imports.length === 0,
    `all ${ownersA7.files.length} files of the ${A7_OWNER_DIRS.length} A7 modules are byte-identical to main${ownersA7.changed.length ? ` — CHANGED: ${ownersA7.changed.join(', ')}` : ''}; A7.1's own reference pattern is ${String(SOURCE_REFERENCE_PATTERN)}; A9.9 imports none of these modules (${a7Imports.length})`,
  )
  const contractNames = [...new Set(gitArgs(['grep', '-hoE', 'A9-REMIT-(EVIDENCE|HANDOFF)-[0-9]+', 'HEAD', '--', `:(top)${MODULE_DIR}`, `:(top,exclude)${MODULE_DIR}/*.test.ts`, `:(top)${MIGRATION_FILE}`, `:(top)${REGISTER_DOC}`]).split(/\r?\n/).filter(Boolean))].sort()
  const contractCheck4 = await constraintDef(`${INTERPS}_contract_check`)
  const storedContracts = (await prisma.$queryRawUnsafe<{ c: string }[]>(`SELECT DISTINCT contract_version AS c FROM ${INTERPS}`)).map((r) => r.c)
  check(
    'T004',
    'A9-REMIT-EVIDENCE-1 exact literal',
    REMIT_CONTRACT === 'A9-REMIT-EVIDENCE-1' && same(contractNames, ['A9-REMIT-EVIDENCE-1', 'A9-REMIT-HANDOFF-1']) && contractCheck4.includes("'A9-REMIT-EVIDENCE-1'") && same(storedContracts, [REMIT_CONTRACT]) && M.contractVersion === REMIT_CONTRACT &&
      same([...bindingStatuses], PACKAGE.statuses) && same([...quarantineReasons], PACKAGE.quarantine) && same([STAGE_PERMISSION, READ_PERMISSION], PACKAGE.permissions) && same([...REMITTANCE_VIEW_KEYS], PACKAGE.viewKeys) && same([...HANDOFF_KEYS], PACKAGE.handoffKeys),
    `the module, the migration and the register name only ${contractNames.join(' and ')}; a CHECK holds the evidence contract, and every stored row and answer carries it; the three statuses, four quarantine reasons, two permissions, ${PACKAGE.viewKeys.length} view keys and ${PACKAGE.handoffKeys.length} handoff keys are exactly the approved ones`,
  )
  // T005, under the criterion the architecture owner revised for A9.9 only: the register with the written decision is the
  // branch's first commit and changes documentation only, and every code, migration and test commit comes after it. The
  // decision is looked for in that first commit's own version of the register, not only in the present one.
  const approvalOf = (registerFlat: string): Record<string, boolean> => ({
    'final heading': /### FINAL ARCHITECTURE APPROVAL \(\d{1,2} \w+ 20\d\d\)/.test(registerFlat),
    role: registerFlat.includes('**Reviewer role:** Architecture Owner'),
    'final status': registerFlat.includes('**Status:** FINAL ARCHITECTURE APPROVAL'),
    'nothing pending': !/PENDING/.test(registerFlat),
    'start gate': /3\. Written FINAL architecture approval: \*\*granted\*\*/.test(registerFlat),
    conditional: registerFlat.includes('CONDITIONAL ARCHITECTURE APPROVAL, with three corrections required'),
    'governance exception': registerFlat.includes('PR #122 (A9.8) was authored and merged by the same account') && registerFlat.includes('The same two facts hold for PRs #114 to #122.'),
    disclosure: registerFlat.includes('Compliance with "no implementation before written approval" is therefore not claimed.**') && registerFlat.includes('**The start gate was breached.') && registerFlat.includes('This disclosure stays in the register.'),
    exception: registerFlat.includes('For A9.9 only, I authorize a documented exception allowing the existing local draft to be retained.') && registerFlat.includes('This exception does not establish precedent.') && registerFlat.includes('**Revised T005 criterion:**'),
  })
  const approvalLines = approvalOf(registerFlat)
  const firstAdding = (path: string) => gitArgs(['log', '--diff-filter=A', '--format=%H', 'origin/main..HEAD', '--', `:(top)${path}`]).split(/\r?\n/).filter(Boolean).pop() ?? ''
  const registerCommit = firstAdding(REGISTER_DOC)
  const migrationCommit = firstAdding(MIGRATION_FILE)
  const branchOrder = gitArgs(['rev-list', '--reverse', '--topo-order', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)
  const firstBranchCommit = branchOrder[0] ?? ''
  const pathsOf = (sha: string) => gitArgs(['diff-tree', '--no-commit-id', '--name-only', '-r', sha]).split(/\r?\n/).filter(Boolean)
  const firstPaths = firstBranchCommit === '' ? [] : pathsOf(firstBranchCommit)
  const approvalAtFirst = firstBranchCommit !== '' && registerCommit === firstBranchCommit ? approvalOf(gitArgs(['show', `${firstBranchCommit}:${REGISTER_DOC}`]).replace(/\s+/g, ' ')) : { 'the register': false }
  const codeCommits = branchOrder.filter((sha) => pathsOf(sha).some((path) => !path.startsWith('docs/')))
  const codeAfterRegister = codeCommits.length > 0 && codeCommits.every((sha) => sha !== firstBranchCommit && gitOk(`merge-base --is-ancestor ${firstBranchCommit} ${sha}`))
  check(
    'T005',
    'Written A9.9 approval recorded before coding',
    Object.values(approvalLines).every(Boolean) && Object.values(approvalAtFirst).every(Boolean) && same(firstPaths, [REGISTER_DOC]) && codeAfterRegister && registerCommit !== '' && registerCommit === firstBranchCommit && migrationCommit !== '' && registerCommit !== migrationCommit && gitOk(`merge-base --is-ancestor ${registerCommit} ${migrationCommit}`),
    `${REGISTER_DOC}: ${Object.entries(approvalLines).map(([name, ok]) => `${name} ${ok ? 'yes' : 'NO'}`).join(', ')}; it is the branch's first commit (${registerCommit.slice(0, 7) || 'none'}${registerCommit === firstBranchCommit ? '' : ` ≠ first ${firstBranchCommit.slice(0, 7) || 'none'}`}), holds the decision in its own version ${Object.values(approvalAtFirst).every(Boolean) ? 'yes' : 'NO'}, changes ${firstPaths.length} file(s), documentation only ${same(firstPaths, [REGISTER_DOC]) ? 'yes' : 'NO'}, and precedes all ${codeCommits.length} code, migration and test commit(s) ${codeAfterRegister ? 'yes' : 'NO'} (the migration in ${migrationCommit.slice(0, 7) || 'none'}); judged under the criterion revised for A9.9 only: the draft written before the approval breached the start gate, stays disclosed, and no compliance is claimed for it`,
  )
  const originHeadAtStart = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a99Branch}`])
  const branchAtStart = git('rev-parse --abbrev-ref HEAD')
  const branchCommits = gitArgs(['rev-list', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)
  const mergeCommits = gitArgs(['rev-list', '--merges', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)
  const stackedOn = branchCommits.filter((sha) => predecessorBranches.some((b) => gitOk(`rev-parse --verify --quiet origin/${b}`) && gitOk(`merge-base --is-ancestor ${sha} origin/${b}`)))
  check(
    'T006',
    'Branch HEAD equals pushed remote',
    branchAtStart === a99Branch && originHeadAtStart === headAtStart && dirtyAtStart.length === 0 && stackedOn.length === 0 && mergeCommits.length === 0 && gitOk('merge-base --is-ancestor origin/main HEAD'),
    `branch ${branchAtStart}; HEAD ${headAtStart.slice(0, 12)} ${originHeadAtStart === headAtStart ? '=' : '≠'} origin/${a99Branch} ${originHeadAtStart.slice(0, 12) || '(not pushed)'}; ${dirtyAtStart.length} uncommitted path(s); ${branchCommits.length} commit(s) on top of origin/main ${shortMain}, ${mergeCommits.length} of them merges, ${stackedOn.length} on another feature branch`,
  )
  const createdTables = [...migrationSql.matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
  const alteredForeign = [...migrationSql.matchAll(/ALTER TABLE "([^"]+)"/g)].map((m) => m[1]).filter((t) => t !== ENVS && t !== INTERPS)
  const branchTables = (await dbTables()).filter((t) => !mainTables.has(t) && t !== '_prisma_migrations')
  // The migration's own provisioning check fails closed for a missing writer, an administrative attribute or a member.
  const provisioningBlock = migrationSql.match(/DO \$\$[\s\S]*?claims_exchange_remittance_provisioning[\s\S]*?\n\$\$;/)?.[0] ?? ''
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
    'missing writer': await failClosed([`ALTER ROLE ${REMITTANCE_WRITER_ROLE} RENAME TO sbn_a99_renamed_${runToken}`]),
    'INHERIT writer': await failClosed([`ALTER ROLE ${REMITTANCE_WRITER_ROLE} INHERIT`]),
    'CREATEROLE writer': await failClosed([`ALTER ROLE ${REMITTANCE_WRITER_ROLE} CREATEROLE`]),
    'writer with a member': await failClosed([`CREATE ROLE sbn_a99_member_${runToken} NOLOGIN`, `GRANT ${REMITTANCE_WRITER_ROLE} TO sbn_a99_member_${runToken}`]),
  }
  check(
    'T007',
    'Exactly one additive migration',
    same(headMigrationDirs, [...mainMigrationDirs, MIGRATION_DIR]) && same(createdTables, [ENVS, INTERPS]) && alteredForeign.length === 0 && sameSet(branchTables, [ENVS, INTERPS]) && !/\bDROP (TABLE|COLUMN|CONSTRAINT|INDEX|TRIGGER)\b/i.test(migrationCode) &&
      !/\bDELETE FROM\b|\bUPDATE\s+"?claim/i.test(migrationCode) && !/CREATE ROLE|GRANT\s+sbn_claims_remittance_writer\s+TO/i.test(migrationCode) && provisioningBlock !== '' && neverCommitted({ message: provisioned }) &&
      Object.values(closed).every((m) => /claims_exchange_remittance_provisioning/.test(m)),
    `${headMigrationDirs.length} migrations = main's ${mainMigrationDirs.length} plus ${MIGRATION_NAME}; it creates exactly ${createdTables.join(' and ')}, alters no earlier table, changes no row and drops nothing; the working database holds no other new table (${branchTables.join(', ')}); without its writer it fails closed: ${Object.entries(closed).map(([name, m]) => `${name} ${/_provisioning/.test(m) ? 'refused' : 'NOT REFUSED'}`).join(', ')}; the provisioned writer passes`,
  )
  const ownPath = (p: string) => MODULE_FILES.includes(p) || p.startsWith(`${HARNESS_DIR}/`) || p === MIGRATION_FILE || EXTENSION_POINTS.includes(p) || p === REGISTER_DOC || p === PROVISION_SCRIPT || p === CI_WORKFLOW || p === CI_COMPARE || p === CI_COMPARE_README
  const outOfScope = changedPaths.filter((p) => !ownPath(p))
  const ownerTouched = changedPaths.filter((p) => /^backend\/src\/(modules|shared)\//.test(p) && !p.startsWith(`${MODULE_DIR}/`) && !EXTENSION_POINTS.includes(p))
  const diffLines = (path: string) => gitArgs(['diff', 'origin/main...HEAD', '--', `:(top)${path}`]).split(/\r?\n/)
  const added = (path: string) => diffLines(path).filter((l) => /^\+(?!\+\+)/.test(l)).map((l) => l.slice(1).replace(/\r$/, ''))
  const removed = (path: string) => diffLines(path).filter((l) => /^-(?!--)/.test(l)).map((l) => l.slice(1).replace(/\r$/, ''))
  // A one-line list or union extended in place (the Viewer's permission line, the audit entity union) shows as one removed
  // and one added line. It is still purely additive when the added line is the removed line with one inserted span that
  // names only A9.9 vocabulary; every other removed line is a removal.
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
    return inserted !== null && /^,\s*'remittanceEvidence\.read'$|^'?,\s*'remittanceEvidence\.read$|^\s*\|\s*'CLAIMS_EXCHANGE_REMITTANCE_ENVELOPE'$|^'\s*\|\s*'CLAIMS_EXCHANGE_REMITTANCE_ENVELOPE$/.test(inserted) ? inserted : null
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
  const REPLAY_SCRIPT = 'backend/src/scripts/verify-migration-replay.ts'
  const notAdditive = EXTENSION_POINTS.filter((p) => !['backend/package.json', REPLAY_SCRIPT, 'tools/regression/pr-suite.txt'].includes(p)).filter((p) => realRemovals(p).length > 0)
  // Two catalog filters of the replay script name every claim table and every revenue-like table; each gains the same term,
  // which leaves out exactly A9.9's two approved tables by name (verified by A9.9's own block), and changes in nothing else.
  const REPLAY_FILTER = ' && !/^claims_exchange_remittance_(envelopes|interpretations)$/.test(table)'
  const replayLeavesOut = ['envelopes', 'interpretations', 'payments', 'envelopes_archive', 'interpretations2', ''].map((t) => `claims_exchange_remittance_${t}`).filter((t) => /^claims_exchange_remittance_(envelopes|interpretations)$/.test(t))
  const replayAdded = added(REPLAY_SCRIPT)
  const replaySpans = removed(REPLAY_SCRIPT).map((line) => replayAdded.map((l) => insertedSpan(line, l)).find((span) => span === REPLAY_FILTER) ?? 'NOT THE A9.9 FILTER TERM')
  const replayChangeOk = same(replaySpans, [REPLAY_FILTER, REPLAY_FILTER]) && same(replayLeavesOut, [ENVS, INTERPS])
  const pkgHead = JSON.parse(committedText('backend/package.json') || '{}')
  const pkgMain = JSON.parse(committedText('backend/package.json', 'origin/main') || '{}')
  const scriptsAdded = Object.keys(pkgHead.scripts ?? {}).filter((k) => !(k in (pkgMain.scripts ?? {})))
  const scriptsChanged = Object.keys(pkgMain.scripts ?? {}).filter((k) => pkgHead.scripts?.[k] !== pkgMain.scripts[k])
  const pkgRest = (p: any) => JSON.stringify({ ...p, scripts: undefined })
  const unitAppended = pkgHead.scripts?.['test:unit'] === `${pkgMain.scripts?.['test:unit']} ${UNIT_TESTS.map((f) => f.replace('backend/', '')).join(' ')}`
  const APP_PATTERN = /claims-exchange-remittance\/remittance\.route\.ts|submissionRemittanceRouter|remittanceEvidenceRouter/
  const appAdded = added('backend/src/app.ts').filter((l) => l.trim() !== '' && !l.trim().startsWith('//'))
  const prSuite = committedText('tools/regression/pr-suite.txt').trim()
  // The workflow change (implementation choice 6) is exactly the provisioning list: the one PROVISIONS line leaves, and
  // every line that arrives is a comment or a PROVISIONS line naming all five writer scripts.
  const workflowRemoved = removed(CI_WORKFLOW).filter((l) => l.trim() !== '')
  const workflowAdded = added(CI_WORKFLOW).filter((l) => l.trim() !== '')
  const workflowChangeOk =
    workflowRemoved.length === 1 && workflowRemoved.every((l) => /PROVISIONS=/.test(l)) && workflowAdded.length > 0 && workflowAdded.every((l) => l.trim().startsWith('#') || /PROVISIONS=/.test(l)) &&
    workflowAdded.some((l) => ['outbox', 'transport', 'inbound', 'reconciliation', 'remittance'].every((w) => l.includes(`src/scripts/provision-claims-${w}-writer.ts`)))
  // The comparison tool keeps every line of its E1–E8 assertions and gains the acceptance statement beside them.
  const assertionLines = (ref: string) => committedText(CI_COMPARE, ref).split(/\r?\n/).filter((l) => /^\s*(assert\(|'E\d'|const VERDICT|const GATES)/.test(l))
  const compareChangeOk = assertionLines('origin/main').length >= 9 && same(assertionLines('HEAD'), assertionLines('origin/main')) && /ACCEPTANCE: BOTH RUNS COMPLETE/.test(committedText(CI_COMPARE))
  const moduleNow = committedFiles(MODULE_DIR)
  const migrationBytesOf = (ref: string, dirs: string[]) => sha256Of(Buffer.from(dirs.map((dir) => gitArgs(['show', `${ref}:${dir}/migration.sql`])).join('\n')))
  const oldMigrationsSame = migrationBytesOf('HEAD', mainMigrationDirs) === migrationBytesOf('origin/main', mainMigrationDirs)
  const untouchable = changedPaths.filter((p) => p.startsWith('frontend/') || /(^|\/)(package-lock\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml|\.npmrc|\.nvmrc)$/.test(p))
  const allowlistOk =
    changedPaths.length > 0 && outOfScope.length === 0 && ownerTouched.length === 0 && untouchable.length === 0 && sameSet(moduleNow, MODULE_FILES) && notAdditive.length === 0 && replayChangeOk && same(scriptsAdded, [SCRIPT]) && pkgHead.scripts?.[SCRIPT] === SCRIPT_COMMAND &&
    same(scriptsChanged, ['test:unit']) && unitAppended && pkgRest(pkgHead) === pkgRest(pkgMain) && appAdded.length === 3 && appAdded.every((l) => APP_PATTERN.test(l)) && removed('backend/src/app.ts').length === 0 && prSuite === SCRIPT && workflowChangeOk && compareChangeOk
  check(
    'T008',
    'Earlier migration checksums unchanged',
    oldMigrationsSame && checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length && allowlistOk,
    outOfScope.length > 0
      ? `outside the allowlist: ${outOfScope.join(', ').slice(0, 300)}`
      : `main's ${mainMigrationDirs.length} migration files are byte-identical at HEAD and each of the ${appliedChecksums.length} applied migrations carries its committed checksum${checksumMismatch.length ? ` — MISMATCH: ${checksumMismatch.join(', ')}` : ''}; the ${changedPaths.length} changed path(s) are all on the allowlist, none is a frontend, dependency or A1–A9.8 owner file${ownerTouched.length ? ` — TOUCHED: ${ownerTouched.join(', ')}` : ''}; one-line lists extended in place: ${inlineInsertions.join('; ') || 'none'}${notAdditive.length ? ` — LINES REMOVED IN: ${notAdditive.join(', ')}` : ''}${replayChangeOk ? '' : ' — REPLAY FILTER CHANGE NOT AS EXPECTED'}; app.ts gains ${appAdded.length} line(s); scripts added ${scriptsAdded.join(', ') || 'none'}, changed ${scriptsChanged.join(', ') || 'none'}; the PR suite is ${prSuite || 'EMPTY'}; the CI workflow changes ${workflowChangeOk ? 'only its writer provisioning list' : 'MORE THAN ITS WRITER PROVISIONING LIST'}`,
  )
  const RISK_LINE = '**R-A95-1 and A10-RISK-01 stay OPEN. Self-merge is prohibited.**'
  check(
    'T009',
    'A10-RISK-01 remains OPEN',
    registerFlat.includes(RISK_LINE) && !/(A10-RISK-01|R-A95-1)[^.]{0,40}\b(closed|resolved)\b/i.test(registerFlat) && /D10 \| Future live import requires real schema, source rights and production gates/.test(registerFlat) && !/isProduction|NODE_ENV|ENABLE_|FEATURE_|liveMode|LIVE_/.test(moduleProduction.code),
    'the register keeps R-A95-1 and A10-RISK-01 OPEN, prohibits self-merge and puts any live import behind production gates (D10); the module reads no production, activation or feature flag',
  )
  const newModules = modulesAt('HEAD').filter((m) => !modulesAt('origin/main').includes(m))
  const laterPaths = changedPaths.filter((p) => /worker|scheduler|payment|dhpo|eclaimlink|adapter|a10-|a10_/i.test(p))
  const networkImports = importSources.filter((s) => /^node:(worker_threads|child_process|cluster|http|https|http2|net|tls|dgram|dns)$|^(http|https|net|tls|dgram|dns)$|axios|undici|node-fetch|got$|cron|bull|amqp|kafka|soap|xml|ws$|multer|busboy/i.test(s))
  const envReads = [...moduleProduction.code.matchAll(/process\.env\.(\w+)/g)].map((m) => m[1])
  check(
    'T010',
    'No live provider or real remittance adapter',
    same(newModules, [MODULE_DIR]) && laterPaths.length === 0 && networkImports.length === 0 && same(envReads, ['CLAIMS_REMITTANCE_DATABASE_URL']) &&
      !/https?:\/\/|endpointProfileReference|credentialSecretReference|certificateSecretReference|transportPortFor|syntheticPort|DHPO|eclaimlink|\bERA\b|835/i.test(moduleProduction.code),
    `the only new module is ${newModules.join(', ') || 'NONE'}; no worker, payment, DHPO, eClaimLink or adapter path (${laterPaths.length}); no network, socket, SOAP, XML, upload or queue import (${networkImports.join(', ') || 'none'}); the module reads one environment value, its own writer's database credential (${envReads.join(', ')}), and names no URL, endpoint, port, remittance format or provider credential`,
  )

  // ---------------------------------------------------------------- 02: the bounded source (T011–T020)
  section('02 Bounded source: one registered synthetic source with a pinned manifest, exact version, 8192 bytes, 25 lines, strict UTF-8 and canonical JSON, no A9.7 record that becomes a remittance')
  const bytesOf = (text: string) => new TextEncoder().encode(text)
  const SAMPLE = { messageId: 'REMIT-SAMPLE', submissionId: MISSING, attemptId: MISSING }
  const sampleOf = (lines: readonly [string, string][] = ONE, currency = 'AED', version = 'SBN-SYN-REMIT-1', ids = SAMPLE) => textOf(lines, currency, version, ids)
  const parseOf = (source: string | Uint8Array) => {
    const r = parseFixture(typeof source === 'string' ? bytesOf(source) : source)
    return r.ok ? r.value.kind : r.reason
  }
  const quoted = (all: Record<string, string>) => Object.entries(all).map(([k, v]) => `${k} ${v}`).join(', ')
  const untouched = await remitDigest()
  check(
    'T011',
    'Registered SBN fixture source accepted',
    MAIN.status === 201 && linkedExact(M, AM) && M.messageId === msg('MAIN') && same(afterMain, plus(beforeMain, 1)) && mainStored.e.source_id === 'SBN-SYN-REMIT-01' && mainStored.e.fixture_contract === 'SBN-SYN-REMIT-1' && mainStored.e.source_kind === 'INTERNAL_SYNTHETIC' &&
      mainStored.e.manifest_sha256 === PINNED_MANIFEST_SHA256 && mainStored.n.length === 1 && mainStored.j.length === 1 && openRegistry('SBN-SYN-REMIT-01') === fixtureRegistry && FIXTURE_SOURCE_ID === 'SBN-SYN-REMIT-01',
    `the registered fixture S01-LINKED for AM's begun attempt answered 201 and recorded one envelope, one interpretation and one journal entry, from source ${mainStored.e.source_id} under ${mainStored.e.fixture_contract}`,
  )
  const strangers = ['SBN-SYN-REMIT-02', 'sbn-syn-remit-01', 'SBN-SYN-REMIT-01 ', '', INBOUND_SOURCE_ID]
  const unknownFixtures = ['S01', 's01-linked', 'S01-LINKED-2', 'PAYER-ERA-1', 'S01-RECEIPT']
  const refused12 = []
  for (const fixtureId of unknownFixtures) refused12.push(await post(stagePath(AF.submissionId), bodyOf(fixtureId, msg('T012'), AF.attemptId), SA.who))
  const named12 = await post(stagePath(AF.submissionId), { ...bodyOf('S01-LINKED', msg('T012'), AF.attemptId), sourceId: 'SBN-SYN-REMIT-02' }, SA.who)
  const row12 = await keyOnly(ENVS, envelopeRowOf(AF, { source_id: 'SBN-SYN-REMIT-02' }))
  check(
    'T012',
    'Unknown source ID fails closed',
    strangers.every((id) => openRegistry(id) === null) && openRegistry('SBN-SYN-REMIT-01', { ...fixtureRegistry, sourceId: 'SBN-SYN-REMIT-02' }) === null && [...refused12, named12].every((r) => httpRefused(r, 400, 'VALIDATION_ERROR')) && /envelopes_source_check/.test(row12) && same(await remitDigest(), untouched),
    `${strangers.length} other source ids, A9.7's among them, open no registry; ${unknownFixtures.length} unregistered fixture ids and a request that names its own source answer 400; with every trigger off a row naming another source is refused by ${guardOf(row12)}; nothing was recorded`,
  )
  const versions13 = Object.fromEntries(['SBN-SYN-REMIT-2', 'sbn-syn-remit-1', 'SBN-SYN-REMIT-1 ', 'X12-835'].map((v) => [JSON.stringify(v), parseOf(sampleOf(ONE, 'AED', v))]))
  const noVersion13 = [parseOf(sampleOf().replace('"fixtureVersion":"SBN-SYN-REMIT-1",', '')), parseOf(sampleOf().replace('"SBN-SYN-REMIT-1"', '1'))]
  const row13 = await keyOnly(ENVS, envelopeRowOf(AF, { fixture_contract: 'SBN-SYN-REMIT-2' }))
  check(
    'T013',
    'Exact SBN-SYN-REMIT-1 version required',
    FIXTURE_CONTRACT === 'SBN-SYN-REMIT-1' && parseOf(sampleOf()) === 'FIXTURE' && Object.values(versions13).every((v) => v === 'UNSUPPORTED_VERSION') && noVersion13.every((v) => v === 'VERSION') && /envelopes_source_check/.test(row13),
    `only the exact literal is parsed as a fixture; ${Object.keys(versions13).join(', ')} are told apart as unsupported versions whose content is not read; a missing or numeric version is refused; the stored contract column accepts no other literal`,
  )
  const changedCopy = (change: (t: FixtureRegistry['templates'][number]) => FixtureRegistry['templates'][number]): FixtureRegistry => ({ ...fixtureRegistry, templates: fixtureRegistry.templates.map((t, i) => (i === 0 ? change(t) : t)) })
  const byteFlipped = changedCopy((t) => ({ ...t, text: t.text.replace('250.00', '250.01') }))
  const rehashed = changedCopy((t) => ({ ...t, text: t.text.replace('250.00', '250.01'), sha256: sha256Of(bytesOf(t.text.replace('250.00', '250.01'))) }))
  const copies14: Record<string, FixtureRegistry> = {
    'one changed byte': byteFlipped, 'the changed byte with its new digest': rehashed, 'that copy with its own manifest digest': { ...rehashed, manifestSha256: manifestSha256Of(rehashed) }, 'another declared count': changedCopy((t) => ({ ...t, declaredLines: 2 })),
    'a missing template': { ...fixtureRegistry, templates: fixtureRegistry.templates.slice(1) },
  }
  const independentTemplates = PACKAGE.templates.map(([id, sha256, lines, currency, version]) => ({ id, declaredLines: lines.length, sha256, computed: sha256Of(bytesOf(textOf(lines, currency, version))) }))
  const independentManifest = sha256Of(
    bytesOf(JSON.stringify({ sourceId: 'SBN-SYN-REMIT-01', contract: 'A9-REMIT-EVIDENCE-1', fixture: 'SBN-SYN-REMIT-1', sourceKind: 'INTERNAL_SYNTHETIC', templates: independentTemplates.map(({ id, declaredLines, sha256 }) => ({ id, declaredLines, sha256 })) })),
  )
  check(
    'T014',
    'Manifest SHA-256 verified',
    independentTemplates.length === 10 && independentTemplates.every((t) => t.computed === t.sha256) && same(fixtureRegistry.templates.map((t) => [t.id, t.sha256, t.declaredLines]), independentTemplates.map((t) => [t.id, t.sha256, t.declaredLines])) &&
      independentManifest === PINNED_MANIFEST_SHA256 && manifestSha256Of(fixtureRegistry) === PINNED_MANIFEST_SHA256 && Object.values(copies14).every((copy) => openRegistry('SBN-SYN-REMIT-01', copy) === null) && same(await remitDigest(), untouched),
    `the SHA-256 of all ${independentTemplates.length} template texts, rebuilt here from Decision Record v2, equals the record and the registry, and the manifest over them is the pinned ${PINNED_MANIFEST_SHA256.slice(0, 12)}…; ${Object.keys(copies14).join(', ')} each open no registry; nothing was recorded`,
  )
  const jsonOf = (length: number) => bytesOf(`"${'a'.repeat(length - 2)}"`)
  const rows15 = [await keyOnly(ENVS, envelopeRowOf(AF, { source_byte_length: 8193 })), await keyOnly(ENVS, envelopeRowOf(AF, { source_byte_length: 8192 })), await keyOnly(ENVS, envelopeRowOf(AF, { source_byte_length: 0 }))]
  const longest = Math.max(...PACKAGE.templates.map(([, , lines, currency, version]) => bytesOf(textOf(lines, currency, version, { ...SAMPLE, messageId: `REMIT-${'x'.repeat(58)}` })).length))
  check(
    'T015',
    '8193-byte fixture refused',
    MAX_BYTES === 8192 && jsonOf(8193).length === 8193 && parseOf(jsonOf(8193)) === 'TOO_LARGE' && parseOf(jsonOf(8192)) === 'NOT_AN_OBJECT' && /envelopes_bounds_check/.test(rows15[0]) && rows15[1] === '' && /envelopes_bounds_check/.test(rows15[2]) && longest <= 8192 && same(await remitDigest(), untouched),
    `8193 bytes are refused as too large before anything is decoded, while 8192 bytes are read (and refused for their content); a stored length of 8193 or 0 is refused by ${guardOf(rows15[0])}; the longest registered envelope has ${longest} bytes; nothing was recorded`,
  )
  const manyLines = (n: number) => Array.from({ length: n }, (_, i): [string, string] => [`LINE-${i + 1}`, '1.00'])
  const rows16 = [await keyOnly(ENVS, envelopeRowOf(AF, { item_count: 26 })), await keyOnly(ENVS, envelopeRowOf(AF, { item_count: 25 }))]
  const lines16 = [26, 25, 0].map((n) => parseOf(sampleOf(manyLines(n))))
  const max16 = await stageHttp(AF, 'T016-MAX-LINES', msg('T016'), AF.attemptId)
  check(
    'T016',
    'More than 25 rows refused',
    MAX_ITEMS === 25 && same(lines16, ['LINES', 'FIXTURE', 'LINES']) && /envelopes_bounds_check/.test(rows16[0]) && rows16[1] === '' && max16.status === 201 && linkedExact(max16.body, AF, 'LINE_REFERENCE_GAP') && (await storedOf(max16.body.envelopeId)).e.item_count === 25,
    `26 lines and none at all are refused, 25 are read; a stored count of 26 is refused by ${guardOf(rows16[0])}; the registered 25-line fixture is recorded with its count of 25 (${httpVerdict(max16)})`,
  )
  const after16 = await remitDigest()
  const spliced = (at: number, ...bytes: number[]) => Uint8Array.from([...bytesOf(sampleOf()).slice(0, at), ...bytes, ...bytesOf(sampleOf()).slice(at)])
  const encoding17 = { 'a lone continuation byte': parseOf(spliced(20, 0x80)), 'an overlong form': parseOf(spliced(20, 0xc0, 0xaf)), 'a surrogate': parseOf(spliced(20, 0xed, 0xa0, 0x80)), 'a cut sequence': parseOf(spliced(20, 0xe2, 0x82)), 'a byte order mark': parseOf(spliced(0, 0xef, 0xbb, 0xbf)) }
  check(
    'T017',
    'Invalid UTF-8 and BOM refused',
    Object.entries(encoding17).every(([k, v]) => v === (k === 'a byte order mark' ? 'BYTE_ORDER_MARK' : 'INVALID_UTF8')) && same(await remitDigest(), after16),
    `the exact production parser refuses ${quoted(encoding17)}; no replacement character is inserted and nothing was recorded`,
  )
  const repeated18 = {
    'a repeated messageId': parseOf(sampleOf().replace('"currency":', '"messageId":"REMIT-OTHER","currency":')), 'a repeated currency': parseOf(sampleOf().replace('"lines":', '"currency":"USD","lines":')),
    'an identical repeated key': parseOf(sampleOf().replace('"currency":"AED"', '"currency":"AED","currency":"AED"')), 'a repeated line key': parseOf(sampleOf().replace('"syntheticAmount":"250.00"', '"syntheticAmount":"0.00","syntheticAmount":"250.00"')),
    'white space': parseOf(sampleOf().replace('":"AED"', '": "AED"')), 'an escaped letter': parseOf(sampleOf().replace('"AED"', '"\\u0041ED"')),
  }
  check('T018', 'Duplicate JSON keys refused', Object.values(repeated18).every((v) => v === 'NOT_CANONICAL') && same(await remitDigest(), after16), `the production parser refuses ${quoted(repeated18)}: the text must be exactly its own canonical form, so a second value of a key is never dropped silently; nothing was recorded`)
  const keys19 = {
    'an unknown key': parseOf(sampleOf().replace('"lines":', '"payerId":"x","lines":')), 'a missing key': parseOf(sampleOf().replace('"currency":"AED",', '')), 'another key order': parseOf(sampleOf().replace(`"submissionId":"${MISSING}","attemptId":"${MISSING}"`, `"attemptId":"${MISSING}","submissionId":"${MISSING}"`)),
    'an unknown line key': parseOf(sampleOf().replace('"syntheticAmount":"250.00"', '"syntheticAmount":"250.00","denialCode":"x"')), 'a missing line key': parseOf(sampleOf().replace(',"syntheticAmount":"250.00"', '')), 'a line that is a list': parseOf(sampleOf().replace(/\[\{.*\}\]/, '[[]]')),
  }
  check(
    'T019',
    'Unknown object keys refused',
    Object.entries(keys19).every(([k, v]) => v === (/line/.test(k) ? 'LINE_KEYS' : 'KEYS')) && parseOf('[]') === 'NOT_AN_OBJECT' && parseOf('null') === 'NOT_AN_OBJECT' && parseOf('{') === 'NOT_JSON' && same(await remitDigest(), after16),
    `the production parser refuses ${quoted(keys19)}, a list, null and broken JSON; nothing was recorded`,
  )
  const ack20 = await bound('S01-RECEIPT', AK)
  const list20 = await get(listPath(AK.submissionId))
  check(
    'T020',
    'A9.7 ACK alone creates zero remittances',
    ack20.attemptId === AK.attemptId && AK.view.state === 'SYNTHETIC_OBSERVED' && (await envelopesOf(AK.submissionId)).length === 0 && list20.status === 200 && list20.body.items.length === 0 && same(await remitDigest(), after16) && !importSources.some((s) => /claims-exchange-inbound/.test(s)),
    `AK's attempt has a recorded A9.6 observation and a bound A9.7 receipt; no envelope, interpretation or A9.9 journal entry exists for its submission, its inventory is empty, and the module imports nothing of A9.7`,
  )

  // ---------------------------------------------------------------- 03: owner correlation (T021–T030)
  section('03 Owner correlation: the exact A6.7 freeze, the A9.6 attempt and the A9.5 intent through their own readers, one changed value at a time refused, BEGIN required, a foreign attempt told as a missing one, no later freeze, no meaning taken from an A9.8 case')
  const frozenAF = await frozenOf(AF.submissionId)
  const decide = (frozen: FrozenIdentity, source: StagedSource) => withReadSnapshot(undefined, (tx) => decisionOn(frozen, source, tx))
  const before21 = await remitDigest()
  const source21 = sourceOf(AF.submissionId, 'T021', AF.attemptId)
  const flip = (hex: string) => `${hex[0] === '0' ? '1' : '0'}${hex.slice(1)}`
  const PAIRS = [['A6-SUBMISSION-1', 'A6-PAYLOAD-1'], ['A6-SUBMISSION-2', 'A6-PAYLOAD-2']] as const
  const ownPair = PAIRS.some(([contract, schema]) => contract === frozenAF.submissionContractVersion && schema === frozenAF.payloadSchemaVersion)
  const otherPair = PAIRS.find(([contract]) => contract !== frozenAF.submissionContractVersion) ?? PAIRS[0]
  const changedFrozen: Record<string, FrozenIdentity> = {
    submission: { ...frozenAF, submissionId: AM.submissionId }, 'a missing submission': { ...frozenAF, submissionId: MISSING }, Claim: { ...frozenAF, claimId: AM.claimId }, organization: { ...frozenAF, organizationId: otherOrg }, facility: { ...frozenAF, facilityId: F2.id },
    'payload digest': { ...frozenAF, payloadSha256: flip(frozenAF.payloadSha256) }, 'manifest digest': { ...frozenAF, manifestSha256: flip(frozenAF.manifestSha256) }, 'package seal': { ...frozenAF, packageSealSha256: flip(frozenAF.packageSealSha256) },
    'submission contract': { ...frozenAF, submissionContractVersion: otherPair[0] }, 'payload schema': { ...frozenAF, payloadSchemaVersion: otherPair[1] }, 'the other legal version pair': { ...frozenAF, submissionContractVersion: otherPair[0], payloadSchemaVersion: otherPair[1] },
    'an unknown version pair': { ...frozenAF, submissionContractVersion: 'A6-SUBMISSION-9', payloadSchemaVersion: 'A6-PAYLOAD-9' },
  }
  const exact21 = await decide(frozenAF, source21)
  const stale21: Record<string, string> = {}
  for (const [name, frozen] of Object.entries(changedFrozen)) stale21[name] = await decide(frozen, source21)
  // A freeze that itself carries a mixed pair (planted, rolled back): refused by the pre-read, and by the write step although
  // the identity it is given agrees with the row in every value.
  const mixedFreeze: Array<[string, ...unknown[]]> = [...(await dropChecks('claim_freezes')), ['UPDATE claim_freezes SET submission_contract_version = $2 WHERE id = $1::uuid', AF.submissionId, otherPair[0]]]
  const mixedRead = await rolledBack(async (tx) => {
    await planting(tx, mixedFreeze)
    return readFrozenIdentity(AF.submissionId, tx)
  })
  const mixedPre = neverCommitted(mixedRead) && mixedRead.value && !mixedRead.value.ok && mixedRead.value.reason === 'INTEGRITY' ? mixedRead.value.check : `NOT REFUSED ${mixedRead.message.slice(0, 80)}`
  const mixedWrite = await judged(mixedFreeze, { ...frozenAF, submissionContractVersion: otherPair[0] }, source21)
  const [sqlFreeze] = await prisma.$queryRawUnsafe<any[]>(
    `SELECT f.id::text AS s, f.claim_id::text AS c, f.payload_sha256::text AS p, encode(sha256(f.canonical_payload_bytes), 'hex') AS pp, m.manifest_sha256::text AS m, encode(sha256(m.manifest_bytes), 'hex') AS mm, m.package_seal_sha256::text AS k
       FROM claim_freezes f JOIN claim_freeze_evidence_manifests m ON m.claim_submission_id = f.id WHERE f.id = $1::uuid`,
    AF.submissionId,
  )
  check(
    'T021',
    'Submission matches exact A6.7 freeze',
    /^NEW\/SYNTHETIC_LINKED_ONLY\/null\/linked\/[0-9a-f]{64}$/.test(exact21) && Object.values(stale21).every((v) => v === 'CLAIMS_REMITTANCE_INTEGRITY/STALE_FREEZE') && ownPair && mixedPre === 'FREEZE_VERSIONS' && mixedWrite === 'CLAIMS_REMITTANCE_INTEGRITY/STALE_FREEZE' && same(await remitDigest(), before21) && frozenAF.submissionId === sqlFreeze.s && frozenAF.claimId === sqlFreeze.c &&
      frozenAF.payloadSha256 === sqlFreeze.p && sqlFreeze.p === sqlFreeze.pp && frozenAF.manifestSha256 === sqlFreeze.m && sqlFreeze.m === sqlFreeze.mm && frozenAF.packageSealSha256 === sqlFreeze.k && frozenAF.organizationId === org && frozenAF.facilityId === FS.id,
    `the frozen identity read for AF equals its own row and the digests of its stored bytes; the production write step accepts exactly it and refuses it (409) with one value changed: ${Object.keys(changedFrozen).join(', ')}; its version pair ${frozenAF.submissionContractVersion}/${frozenAF.payloadSchemaVersion} is legal, and a freeze carrying a mixed pair is refused by the pre-read (${mixedPre}) and by the write step (${mixedWrite.split('/')[1]}); nothing was recorded`,
  )
  const ownerReads = codeOf('owner-readers')
  const reader22 = await withReadSnapshot(undefined, (tx) => getTransportAttemptOf(AM.attemptId, tx))
  check(
    'T022',
    'Attempt resolves through accepted A9.6 reader',
    reader22.ok && reader22.value.submissionId === AM.submissionId && mainStored.e.attempt_id === reader22.value.attemptId && /await findAttemptOwnership\(attemptId, tx\)[\s\S]*await getTransportAttemptOf\(attemptId, tx\)[\s\S]*await getOutboxIntentOf\(attempt\.outboxIntentId, tx\)/.test(ownerReads) &&
      !new RegExp([ATTEMPTS, TEVENTS, INTENTS, OEVENTS, 'claimsExchangeTransport', 'claimsExchangeOutbox'].join('|')).test(moduleProduction.code) && !/transport\.reducer|outbox\.reducer/.test(importSources.join(' ')),
    `the recorded attempt is the one A9.6's own reader answers for AM; the module reaches A9.6 and A9.5 only through their exported readers, reads the attempt's organization first, and names none of their tables, models or reducers`,
  )
  const DIGESTS = ['payload_sha256', 'manifest_sha256', 'package_seal_sha256']
  // The checks of the owner table are dropped inside the rolled-back transaction: A9.6 itself requires the prepared bytes'
  // digest to equal the payload digest, and would refuse the plant before A9.9 reads it.
  const digests23: Record<string, string> = {}
  for (const [owner, table, id] of [['A9.6 attempt', ATTEMPTS, AF.attemptId], ['A9.5 intent', INTENTS, AF.intentId]] as const)
    for (const column of DIGESTS) digests23[`${owner} ${column}`] = await judged([...(await dropChecks(table)), [`UPDATE ${table} SET ${column} = $2 WHERE id = $1::uuid`, id, 'f'.repeat(64)]], frozenAF, source21)
  // MISSING, not another real submission: A9.5 holds one intent per submission and route, and that key would answer first.
  const other23 = await judged([[`UPDATE ${INTENTS} SET submission_id = $2::uuid WHERE id = $1::uuid`, AF.intentId, MISSING]], frozenAF, source21)
  // W8c — the facts A6.7 does not have, compared between A9.5 and A9.6 only.
  const plants = await plantedFacts()
  const recorded23: Record<string, string> = {}
  for (const [name, statements] of Object.entries(plants)) if (/profile|release_event|lineage/.test(name)) recorded23[name] = await judged(statements, frozenAF, source21)
  // W8b — the version pair stored on the intent, at the decision itself and for every outcome that names a bound attempt. The
  // insert guard sees the attempt of a linked envelope only, so an ambiguous one is protected by this decision alone.
  const ownStored: [string, string] = [frozenAF.submissionContractVersion, frozenAF.payloadSchemaVersion]
  const storedPairs: Record<string, [string, string]> = {
    'the matching pair': ownStored, 'the other legal pair': [otherPair[0], otherPair[1]], "the freeze's contract with the other schema": [ownStored[0], otherPair[1]], "the other contract with the freeze's schema": [otherPair[0], ownStored[1]], 'an unknown pair': ['A6-SUBMISSION-9', 'A6-PAYLOAD-9'],
  }
  const frozenAP23 = await frozenOf(AP.submissionId)
  const versionCases: Record<string, { frozen: FrozenIdentity; source: StagedSource; intentId: string; expected: RegExp }> = {
    linked: { frozen: frozenAF, source: source21, intentId: AF.intentId, expected: /^NEW\/SYNTHETIC_LINKED_ONLY\/null\/linked\// },
    'a line gap': { frozen: frozenAF, source: sourceOf(AF.submissionId, 'T023-GAP', AF.attemptId, 'T054-LINE-GAP'), intentId: AF.intentId, expected: /^NEW\/SYNTHETIC_LINKED_ONLY\/LINE_REFERENCE_GAP\/linked\// },
    'an ambiguous reference': { frozen: frozenAF, source: sourceOf(AF.submissionId, 'T023-TWICE', AF.attemptId, 'S07-DUPLICATE-LINE'), intentId: AF.intentId, expected: /^NEW\/QUARANTINED\/AMBIGUOUS_REFERENCE\/unlinked\// },
    'an attempt not begun': { frozen: frozenAP23, source: sourceOf(AP.submissionId, 'T023-PREPARED', AP.attemptId), intentId: AP.intentId, expected: /^NEW\/QUARANTINED\/ATTEMPT_NOT_BEGUN\/unlinked\// },
  }
  const pairPlant = async (intentId: string, pair: [string, string]): Promise<Array<[string, ...unknown[]]>> => [...(await dropChecks(INTENTS)), [`UPDATE ${INTENTS} SET submission_contract = $2, payload_schema = $3 WHERE id = $1::uuid`, intentId, pair[0], pair[1]]]
  const versions23: string[] = []
  const versionWrong23: string[] = []
  for (const [outcome, c] of Object.entries(versionCases)) {
    const undamaged = await decide(c.frozen, c.source)
    for (const [name, pair] of Object.entries(storedPairs)) {
      const got = await judged(await pairPlant(c.intentId, pair), c.frozen, c.source)
      versions23.push(`${outcome} with ${name}`)
      if (!(pair === ownStored ? c.expected.test(undamaged) && got === undamaged : got === 'CLAIMS_REMITTANCE_INTEGRITY/VERSION_PAIR')) versionWrong23.push(`${outcome} with ${name}: ${got.slice(0, 90)}`)
    }
  }
  // A quarantine that never reads this submission's own intent keeps its answer: the contradiction is not the caller's to learn.
  const [foreignPlant, othersFrozen] = [await pairPlant(AF.intentId, storedPairs['the other legal pair']), await frozenOf(AM.submissionId)]
  const kept23 = {
    'another submission': [othersFrozen, sourceOf(AM.submissionId, 'T023-OTHER', AF.attemptId), /^NEW\/QUARANTINED\/SUBMISSION_MISMATCH\/unlinked\//],
    'a missing attempt': [frozenAF, sourceOf(AF.submissionId, 'T023-MISSING', MISSING), /^NEW\/QUARANTINED\/ATTEMPT_NOT_FOUND\/unlinked\//],
    'an unsupported format': [frozenAF, sourceOf(AF.submissionId, 'T023-FORMAT', AF.attemptId, 'S08-UNKNOWN-VERSION'), /^NEW\/UNSUPPORTED_FORMAT\/UNKNOWN_FIXTURE_VERSION\/unlinked\//],
  } as const
  for (const [name, [frozen, source, expected]] of Object.entries(kept23)) {
    const [undamaged, got] = [await decide(frozen, source), await judged(foreignPlant, frozen, source)]
    if (!expected.test(undamaged) || got !== undamaged) versionWrong23.push(`${name}: ${got.slice(0, 90)}`)
  }
  // The write step refuses on that decision before its first insert.
  const refusedFirst23 = /const decision = await decideStagingOf\(frozen, source, tx\)\s+if \(!decision\.ok\) throw new RemitRefusal\(decision\)[\s\S]*await insertEnvelope\(/.test(serviceCode)
  const [chain23] = await prisma.$queryRawUnsafe<{ ok: boolean }[]>(
    `SELECT bool_and(a.submission_id = i.submission_id AND a.payload_sha256 = i.payload_sha256 AND a.manifest_sha256 = i.manifest_sha256 AND a.package_seal_sha256 = i.package_seal_sha256 AND a.profile_version_id = i.profile_version_id AND a.profile_fingerprint_sha256 = i.profile_fingerprint_sha256 AND a.release_event_id = i.release_event_id
       AND a.correction_lineage_digest = i.correction_lineage_digest AND f.submission_contract_version = i.submission_contract AND f.payload_schema_version = i.payload_schema) AS ok
       FROM ${ENVS} e JOIN ${ATTEMPTS} a ON a.id = e.attempt_id JOIN ${INTENTS} i ON i.id = a.outbox_intent_id JOIN claim_freezes f ON f.id = e.submission_id`,
  )
  check(
    'T023',
    'Outbox submission and hashes equal A9.5',
    Object.keys(digests23).length === 6 && Object.values(digests23).every(isIntegrity) && isIntegrity(other23) && Object.keys(recorded23).length === 9 && Object.values(recorded23).every(isIntegrity) && versions23.length === 20 && versionWrong23.length === 0 && refusedFirst23 && chain23.ok && same(await remitDigest(), before21),
    `for every linked envelope the submission and the three digests are equal in A9.5 and A9.6, as are the profile version and fingerprint, the release event and the correction lineage, and the intent's version pair is the freeze's; in transactions that were rolled back, one changed value at a time in the attempt or the intent, or an intent of another submission, is refused with 409 (${integrityText({ ...digests23, 'intent submission': other23, ...recorded23 })}); the pair stored on the intent, planted matching, the other legal one, mixed both ways and unknown, for ${Object.keys(versionCases).join(', ')}: ${versionWrong23.length ? `WRONG ${versionWrong23.join('; ')}` : `the matching pair keeps each outcome and its checkpoint, and each of the ${versions23.length - Object.keys(versionCases).length} others is a 409 (VERSION_PAIR) before any classification and before any insert; ${Object.keys(kept23).join(', ')} stay quarantined or unsupported as before`}; nothing was recorded`,
  )
  const scope24 = {
    'attempt facility': await judged([[`UPDATE ${ATTEMPTS} SET facility_id = $2::uuid WHERE id = $1::uuid`, AF.attemptId, F2.id]], frozenAF, source21), 'intent facility': await judged([[`UPDATE ${INTENTS} SET facility_id = $2::uuid WHERE id = $1::uuid`, AF.intentId, F2.id]], frozenAF, source21),
    'intent organization': await judged([[`UPDATE ${INTENTS} SET organization_id = $2::uuid WHERE id = $1::uuid`, AF.intentId, otherOrg]], frozenAF, source21), 'attempt Claim': await judged([[`UPDATE ${ATTEMPTS} SET claim_id = $2::uuid WHERE id = $1::uuid`, AF.attemptId, AM.claimId]], frozenAF, source21),
  }
  const second24 = await stageHttp(AS, 'S01-LINKED', msg('T024'), AS.attemptId)
  const stored24 = second24.status === 201 ? await storedOf(second24.body.envelopeId) : null
  const wrong24 = await stageHttp(AF, 'S01-LINKED', msg('T024-OTHER'), AS.attemptId)
  check(
    'T024',
    'Organization and facility scope exact',
    Object.values(scope24).every(isIntegrity) && linkedExact(second24.body, AS) && stored24?.e.facility_id === F2.id && stored24?.e.organization_id === org && mainStored.e.facility_id === FS.id && mainStored.e.organization_id === org && wrong24.status === 201 && unlinkedExact(wrong24.body, AF.submissionId, 'QUARANTINED', 'SUBMISSION_MISMATCH'),
    `AM's envelope carries this organization and its first facility, AS's its second one, each the facility frozen in the submission; an owner row naming another facility, organization or Claim is refused (${integrityText(scope24)}); an attempt of another submission and facility is not linked (${httpVerdict(wrong24)})`,
  )
  const after24 = await remitDigest()
  const routes25: Record<string, string> = {}
  for (const [owner, table, id] of [['attempt', ATTEMPTS, AF.attemptId], ['intent', INTENTS, AF.intentId]] as const) {
    const dropped = await dropChecks(table)
    routes25[`${owner} route`] = await judged([...dropped, [`UPDATE ${table} SET route_type = 'EXTERNAL_LIVE' WHERE id = $1::uuid`, id]], frozenAF, source21)
    routes25[`${owner} environment`] = await judged([...dropped, [`UPDATE ${table} SET environment = 'PRODUCTION' WHERE id = $1::uuid`, id]], frozenAF, source21)
  }
  check(
    'T025',
    'Route and environment agree',
    reader22.ok && reader22.value.routeType === SYNTHETIC_ROUTE && reader22.value.environment === 'SYNTHETIC' && !Object.keys(frozenAF).some((key) => /route|environment/i.test(key)) && Object.keys(routes25).length === 4 && Object.values(routes25).every(isIntegrity) && same(await remitDigest(), after24),
    `the linked attempt and its intent are both ${SYNTHETIC_ROUTE}/SYNTHETIC, compared between A9.5 and A9.6 only (the frozen identity has neither); another route or environment planted in either one is refused with 409 (${integrityText(routes25)}); nothing was recorded`,
  )
  // A stage paused after its pre-read, outside any write transaction, while an owner commits another state.
  const during = async (a: Fixture, name: string, work: () => Promise<unknown>) => {
    const hold = holdAt('claimsRemittance.pre_read')
    const staged = stageHere(a, name)
    await hold.arrived
    try {
      await work()
    } finally {
      hold.release()
    }
    const answer = await staged
    clearConcurrencyProbes()
    return answer
  }
  const begun26 = await during(AB, 'T026', async () => {
    AB.view = await ownerAct("AB's BEGIN_INVOCATION", async () => must('AB invocation', await invokeHttp(AB, ABORT_AFTER_BEGIN)))
  })
  const direct26 = await directPair({}, AP)
  const known26 = await directPair()
  check(
    'T026',
    'A9.6 BEGIN marker required for linked status',
    begun26.ok && !begun26.value.replayed && linkedExact(begun26.value.evidence, AB) && (await independentCheckpoint(begun26.value.evidence.envelopeId, AB.attemptId)) === (await checkpointOf(begun26.value.evidence.envelopeId)) && /claims_exchange_remittance_begin/.test(direct26) && known26 === '',
    `AB's attempt was only PREPARED when the request read it; BEGIN_INVOCATION was committed before the write, which decided on it and linked (${verdict(begun26)}); the writer login linking AP's attempt, which has no BEGIN, is refused by ${guardOf(direct26)}, while the same insert for a begun attempt is accepted (and rolled back)`,
  )
  // No A9.6 route or service call appends ABANDON_BEFORE_START, so it is appended here through A9.6's own repository, on its
  // own writer login, under its guards and with its own journal entry (see the header).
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
  const abandoned27 = await during(AX, 'T027', () => ownerAct("AX's ABANDON_BEFORE_START", () => abandon(AX)))
  const state27 = await withReadSnapshot(undefined, (tx) => getTransportAttemptOf(AX.attemptId, tx))
  const prepared27 = await stageHttp(AP, 'S01-LINKED', msg('T027-PREPARED'), AP.attemptId)
  const ap27 = await withReadSnapshot(undefined, (tx) => getTransportAttemptOf(AP.attemptId, tx))
  check(
    'T027',
    'PREPARED attempt never means transmitted',
    abandoned27.ok && unlinkedExact(abandoned27.value.evidence, AX.submissionId, 'QUARANTINED', 'ATTEMPT_NOT_BEGUN') && state27.ok && state27.value.lastSequence === 2 && prepared27.status === 201 && unlinkedExact(prepared27.body, AP.submissionId, 'QUARANTINED', 'ATTEMPT_NOT_BEGUN') &&
      ap27.ok && ap27.value.state === 'PREPARED' && ap27.value.lastEventId === AP.view.lastEventId,
    `AP's prepared attempt is recorded as ${prepared27.body?.reasonCode} without a link, a handoff or a claim that anything was sent, and stays PREPARED; an attempt abandoned between the pre-read and the write is recorded the same way (${verdict(abandoned27)})`,
  )
  const missing28 = randomUUID()
  const three28 = {
    missing: await stageHttp(AM, 'S01-LINKED', msg('T028-A'), missing28), foreign: await stageHttp(AM, 'S01-LINKED', msg('T028-B'), BO.attemptId), 'foreign, by a member of both organizations': await stageHttp(AM, 'S01-LINKED', msg('T028-C'), BO.attemptId, DM.who),
  }
  const stored28 = await Promise.all(Object.values(three28).map((r) => storedOf(r.body.envelopeId)))
  const frozenAM = await frozenOf(AM.submissionId)
  const foreignSource = sourceOf(AM.submissionId, 'T028-D', BO.attemptId)
  const whole28 = await decide(frozenAM, foreignSource)
  const damaged28 = {
    'no events': await judged([[`DELETE FROM ${TEVENTS} WHERE attempt_id = $1::uuid`, BO.attemptId]], frozenAM, foreignSource), 'no intent': await judged([[`DELETE FROM ${OEVENTS} WHERE intent_id = $1::uuid`, BO.intentId], [`DELETE FROM ${INTENTS} WHERE id = $1::uuid`, BO.intentId]], frozenAM, foreignSource),
    'a changed digest': await judged([...(await dropChecks(ATTEMPTS)), [`UPDATE ${ATTEMPTS} SET payload_sha256 = $2 WHERE id = $1::uuid`, BO.attemptId, 'f'.repeat(64)]], frozenAM, foreignSource),
  }
  const shape28 = (s: any) => JSON.stringify([s.e.attempt_id, s.e.organization_id, s.e.item_count, s.e.source_byte_length, s.n[0].binding_status, s.n[0].reason_code, s.n[0].handoff_reference, Object.keys(s.j[0].after_state).sort(), s.j[0].after_state.attemptId, s.j[0].after_state.reasonCode])
  // Every A9.9 row and journal entry of this database, as text.
  const everythingStored = async () =>
    (await prisma.$queryRawUnsafe<{ t: string }[]>(`SELECT row_to_json(e)::text AS t FROM ${ENVS} e UNION ALL SELECT row_to_json(n)::text FROM ${INTERPS} n UNION ALL SELECT row_to_json(j)::text FROM audit_events j WHERE j.action_code = $1`, AUDIT_ACTION)).map((r) => r.t).join('\n')
  const amText28 = JSON.stringify(stored28) + JSON.stringify(Object.values(three28).map((r) => r.body))
  const ghost28 = [stagePath(MISSING), stagePath(BO.submissionId)]
  const ghosts28 = []
  for (const path of ghost28) ghosts28.push(await post(path, bodyOf('S01-LINKED', msg('T028-E'), AM.attemptId), SA.who))
  const everything28 = await everythingStored()
  const broken28 = notMet({
    'three identical quarantines': Object.values(three28).every((r) => r.status === 201 && unlinkedExact(r.body, AM.submissionId, 'QUARANTINED', 'ATTEMPT_NOT_FOUND')) && new Set(stored28.map(shape28)).size === 1,
    'the undamaged decision': whole28.startsWith('NEW/QUARANTINED/ATTEMPT_NOT_FOUND/unlinked/'),
    ...Object.fromEntries(Object.entries(damaged28).map(([name, v]) => [`the same decision with ${name}`, v === whole28])),
    'the named id in no answer, row or journal entry': [missing28, BO.attemptId].every((id) => !amText28.includes(id) && !everything28.includes(id)),
    'the missing id not in the server log': !serverLogText().includes(missing28),
    'one identical 404 for a missing and a foreign submission': ghosts28.every((r) => r.status === 404) && new Set(ghosts28.map((r) => strip(r.body))).size === 1,
  })
  check(
    'T028',
    'Foreign attempt indistinguishable from missing',
    broken28.length === 0,
    `on AM's submission a missing attempt, one of the other tenant and the same one named by a member of both organizations give the same status, keys, reason and journal shape (${new Set(stored28.map(shape28)).size} distinct); with that foreign attempt's history damaged (${Object.keys(damaged28).join(', ')}) the decision and its checkpoint do not change; the named attempt id is in no row, answer or journal entry, nor the missing one in the server log; a missing and a foreign submission are one identical 404${notMetText(broken28)}`,
  )
  // The A6.9 correction of AC's own Claim: its approval revoked, a new assessment approved and frozen, then the link.
  const first29 = await stageHttp(AC, 'S01-LINKED', msg('T029-BEFORE'), AC.attemptId)
  const hash29 = (await storedOf(first29.body.envelopeId)).h
  let correctedId = ''
  const during29 = await during(AC, 'T029', async () => {
    must('revoke', await post(`/api/claims/${AC.claimId}/review-decisions`, { draftAssessmentId: AC.draft.id, assemblyFingerprint: AC.draft.assemblyFingerprint, decisionCode: 'REVOKE', referencedApprovalId: AC.approvalId }, HOME.approver))
    correctedId = (await freezeOf(HOME, AC.claimId, AC.pricingId)).submissionId
    must('correction link', await post(`/api/claims/${AC.claimId}/correction-links`, { priorSubmissionId: AC.submissionId, correctedSubmissionId: correctedId, reasonCode: 'CORRECTED_CODING' }))
  })
  const listed29 = await get(listPath(correctedId))
  check(
    'T029',
    'Correction never substitutes another freeze',
    during29.ok && linkedExact(during29.value.evidence, AC) && correctedId !== '' && correctedId !== AC.submissionId && (await envelopesOf(correctedId)).length === 0 && listed29.status === 200 && listed29.body.items.length === 0 &&
      !/claim-correction|claim-lifecycle|findLatest|latestSubmission|findFreezesByClaim|listSubmissions/.test(moduleProduction.code + importSources.join(' ')),
    `a correction of the same Claim was frozen and linked between the pre-read and the write; the record names exactly the submission of the path (${verdict(during29)}) and the corrected submission has none; the module imports no correction, lifecycle or latest-submission reader`,
  )
  const CASE_PATH = `/api/claim-transport-attempts/${AR.attemptId}/reconciliation-cases`
  const case30 = await ownerAct("AR's reconciliation case", async () => must('AR case', await post(CASE_PATH, {}, RA.who)))
  const staged30 = await stageHttp(AR, 'S01-LINKED', msg('T030'), AR.attemptId)
  check(
    'T030',
    'Uncertain A9.8 case never means payment',
    case30.caseState === 'OPEN' && linkedExact(staged30.body, AR) && !JSON.stringify(staged30.body).includes(case30.caseId) && !JSON.stringify(await storedOf(staged30.body.envelopeId)).includes(case30.caseId) && !importSources.some((s) => /claims-exchange-reconciliation/.test(s)) && !moduleProduction.code.includes('claims_exchange_reconciliation'),
    `AR's attempt is uncertain and has an open A9.8 case; the staged evidence is linked by identity alone, names no case and keeps the payer, adjudication and payment facts NOT_ESTABLISHED; the module reads nothing of A9.8`,
  )

  // ---------------------------------------------------------------- 04: source identity and replay (T031–T040)
  section('04 Source identity and replay: one envelope per organization, source and message, an exact replay answered, a changed digest refused, letter case kept, the digest over the canonical bytes, a version-pinned checkpoint, bounded lengths')
  const twin31 = await keyOnly(ENVS, envelopeRowOf(AF, { source_message_id: msg('MAIN') }))
  const elsewhere31 = await keyOnly(ENVS, envelopeRowOf(AF, { source_message_id: msg('MAIN'), organization_id: otherOrg, facility_id: FO.id, attempt_id: null }))
  const tenant31 = await stageHttp(BO, 'S01-LINKED', msg('MAIN'), BO.attemptId, O.who)
  const index31 = await indexDef(`${ENVS}_message_key`)
  check(
    'T031',
    'UNIQUE(org,source,message) enforced',
    /envelopes_message_key/.test(twin31) && elsewhere31 === '' && /UNIQUE INDEX .*\(organization_id, source_id, source_message_id\)$/.test(index31) && tenant31.status === 201 && linkedExact(tenant31.body, BO) && tenant31.body.envelopeId !== M.envelopeId,
    `with every trigger off a second envelope with AM's message is refused by ${guardOf(twin31)}; the other tenant recorded the same message id for its own submission as a separate envelope (${httpVerdict(tenant31)})`,
  )
  const before32 = await remitDigest()
  const again32 = [await stageHttp(AM, 'S01-LINKED', msg('MAIN'), AM.attemptId), await stageHttp(AM, 'S01-LINKED', msg('MAIN'), AM.attemptId, SB.who), await post(stagePath(AM.submissionId.toUpperCase()), bodyOf('S01-LINKED', msg('MAIN'), AM.attemptId), SA.who)]
  check(
    'T032',
    'Exact repeated bytes return same envelope',
    again32.every((r) => r.status === 200 && stable(r.body) === stable(M)) && same(await remitDigest(), before32),
    `the same message with the same bytes, sent again by its first actor, by another member and with an upper-case path id, answers 200 each time with exactly the first record; no row and no journal entry was added`,
  )
  const changed33 = {
    'another amount (S04)': await stageHttp(AM, 'S04-ALTERED-AMOUNT', msg('MAIN'), AM.attemptId), 'another currency': await stageHttp(AM, 'S09-USD', msg('MAIN'), AM.attemptId), 'another attempt': await stageHttp(AM, 'S01-LINKED', msg('MAIN'), AF.attemptId),
    'another submission': await stageHttp(AF, 'S01-LINKED', msg('MAIN'), AF.attemptId),
  }
  check(
    'T033',
    'Same key changed digest conflicts',
    Object.values(changed33).every((r) => httpRefused(r, 409, 'CLAIMS_REMITTANCE_CONFLICT')) && same(await remitDigest(), before32) && (await storedOf(M.envelopeId)).h === mainStored.h,
    `under AM's message id, ${Object.keys(changed33).join(', ')} each answer 409; the first record is byte-identical and nothing was overwritten or added`,
  )
  const cases34 = [await stageHttp(AF, 'S01-LINKED', msg('Case-a'), AF.attemptId), await stageHttp(AF, 'S01-LINKED', msg('CASE-A'), AF.attemptId), await stageHttp(AF, 'S01-LINKED', msg('case.a_1'), AF.attemptId)]
  const stored34 = await Promise.all(cases34.map((r) => storedOf(r.body.envelopeId)))
  check(
    'T034',
    'Message ID case preserved without normalization',
    cases34.every((r) => r.status === 201) && new Set(cases34.map((r) => r.body.envelopeId)).size === 3 && same(cases34.map((r) => r.body.messageId), [msg('Case-a'), msg('CASE-A'), msg('case.a_1')]) && same(stored34.map((s) => s.e.source_message_id), cases34.map((r) => r.body.messageId)),
    `three ids that differ in letter case or punctuation are three messages, each stored and answered exactly as sent (${cases34.map((r) => String(r.body.messageId).slice(-8)).join(', ')})`,
  )
  // Every record so far, its envelope rebuilt here from Decision Record v2 and its own identifiers.
  const bytesProblems = []
  for (const r of recordedHere) {
    const [, , lines, currency, version] = PACKAGE.templates.find(([id]) => id === r.fixtureId) as (typeof PACKAGE.templates)[number]
    const bytes = bytesOf(textOf(lines, currency, version, { messageId: r.messageId, submissionId: r.submissionId, attemptId: r.attemptId }))
    const row = (await storedOf(r.view.envelopeId)).e
    if (sha256Of(bytes) !== r.view.sourceSha256 || row.source_sha256 !== r.view.sourceSha256 || row.source_byte_length !== bytes.length || row.manifest_sha256 !== independentManifest) bytesProblems.push(r.messageId)
  }
  // Complete: every envelope this run has committed so far is one of them, whichever way it was staged.
  const committed35 = (await prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT id::text AS id FROM ${ENVS} WHERE starts_with(source_message_id, $1)`, msg(''))).map((r) => r.id)
  const complete35 = committed35.length > 0 && sameSet(committed35, recordedHere.map((r) => String(r.view.envelopeId)))
  check(
    'T035',
    'Raw canonical bytes hash matches manifest',
    complete35 && bytesProblems.length === 0 && openRegistry('SBN-SYN-REMIT-01', byteFlipped) === null,
    `for all ${recordedHere.length} records made so far (${committed35.length} in the table${complete35 ? '' : ' — NOT THE SAME'}) the envelope bytes, rebuilt here from the approved template text, hash to the answered and stored digest and have the stored length, under the pinned manifest${bytesProblems.length ? ` — DIFFERENT: ${bytesProblems.join(', ')}` : ''}; a template with one changed byte is never opened`,
  )
  const checkpoint36 = [await independentCheckpoint(M.envelopeId, AM.attemptId), await independentCheckpoint(three28.missing.body.envelopeId, null)]
  const stored36 = [await checkpointOf(M.envelopeId), await checkpointOf(three28.missing.body.envelopeId)]
  check(
    'T036',
    'Digest domain and key order version-pinned',
    CHECKPOINT_DOMAIN === 'A9-REMIT-CHECKPOINT-1' && same(checkpoint36, stored36) && checkpoint36[0] !== checkpoint36[1],
    `the stored checkpoints of a linked and of a quarantined record equal digests computed here from the owners' rows alone, with the domain ${CHECKPOINT_DOMAIN} and the contract's own key order; the quarantined one covers no attempt or intent`,
  )
  const counts37 = PACKAGE.templates.map(([id, , lines]) => ({ id, declared: fixtureRegistry.templates.find((t) => t.id === id)?.declaredLines, lines: lines.length }))
  const items37 = await prisma.$queryRawUnsafe<{ m: string; n: number }[]>(`SELECT source_message_id AS m, item_count AS n FROM ${ENVS} WHERE source_message_id = ANY($1::text[]) AND organization_id = $2::uuid`, recordedHere.map((r) => r.messageId), org)
  check(
    'T037',
    'Source line count checked against declared count',
    counts37.every((c) => c.declared === c.lines) && items37.every((i) => i.n === counts37.find((c) => c.id === recordedHere.find((r) => r.messageId === i.m)?.fixtureId)?.lines) && openRegistry('SBN-SYN-REMIT-01', copies14['another declared count']) === null && /fixture\.lines\.length !== template\.declaredLines/.test(codeOf('fixture')),
    `each of the ${counts37.length} templates declares exactly the lines its text has, and the ${items37.length} stored counts are those numbers; a copy that declares another count is not opened, and the service compares the parsed lines with the declaration before anything is read or written`,
  )
  const currencies38 = Object.fromEntries(['EUR', 'aed', 'AEDX', '', ' AED', '784'].map((c) => [JSON.stringify(c), parseOf(sampleOf(ONE, c))]))
  const usd38 = await stageHttp(AF, 'S09-USD', msg('T038'), AF.attemptId)
  check(
    'T038',
    'Currency belongs to synthetic AED/USD list',
    same([...fixtureCurrencies], ['AED', 'USD']) && Object.values(currencies38).every((v) => v === 'CURRENCY') && parseOf(sampleOf().replace('"currency":"AED"', '"currency":null')) === 'CURRENCY' && parseOf(sampleOf(ONE, 'USD')) === 'FIXTURE' && linkedExact(usd38.body, AF),
    `AED and USD are the whole list; ${Object.keys(currencies38).join(', ')} and null are refused; the registered USD fixture is recorded (${httpVerdict(usd38)}) and its currency is kept nowhere`,
  )
  const longId = (n: number) => `${msg('L')}`.padEnd(n, 'x')
  const accepted39 = await stageHttp(AF, 'S01-LINKED', longId(64), AF.attemptId)
  const badIds39 = [longId(65), 'REMIT-', 'REMIT', 'remit-1', ' REMIT-1', 'REMIT-1 ', 'REMIT-a b', 'REMIT-a/b', 'REMIT-é', 'REMIT-a\n', '']
  const before39 = await remitDigest()
  const refused39 = []
  for (const id of badIds39) refused39.push(await post(stagePath(AF.submissionId), bodyOf('S01-LINKED', id, AF.attemptId), SA.who))
  const parsed39 = badIds39.filter((id) => !id.includes('\n')).map((id) => parseOf(sampleOf(ONE, 'AED', 'SBN-SYN-REMIT-1', { ...SAMPLE, messageId: id })))
  const rows39 = [await keyOnly(ENVS, envelopeRowOf(AF, { source_message_id: longId(65) })), await keyOnly(ENVS, envelopeRowOf(AF, { source_message_id: 'REMIT-' })), await keyOnly(ENVS, envelopeRowOf(AF, { source_message_id: 'REMIT-a\n' }))]
  check(
    'T039',
    'Source/message ID lengths bounded',
    accepted39.status === 201 && accepted39.body.messageId.length === 64 && refused39.every((r) => httpRefused(r, 400, 'VALIDATION_ERROR')) && parsed39.every((v) => v === 'MESSAGE_ID') && rows39.every((m) => /envelopes_source_check/.test(m)) && same(await remitDigest(), before39),
    `a message id of 64 characters is recorded; ${badIds39.length} others (65 characters, an empty suffix, another prefix, spaces, a slash, a line break, a non-ASCII letter) answer 400, the parser refuses them inside a fixture and the table refuses such a row; the source id is one fixed value`,
  )
  const inbound40 = await bound('S01-RECEIPT', AK, msg('SHARED'))
  const own40 = await stageHttp(AF, 'S01-LINKED', msg('SHARED'), AF.attemptId)
  const foreign40 = await post(stagePath(AK.submissionId), bodyOf('S01-LINKED', ack20.fixtureMessageId, AK.attemptId), SA.who)
  check(
    'T040',
    'No A9.7 message ID reused as remit identity',
    own40.status === 201 && linkedExact(own40.body, AF) && own40.body.envelopeId !== inbound40.envelopeId && !JSON.stringify(await storedOf(own40.body.envelopeId)).includes(inbound40.envelopeId) && httpRefused(foreign40, 400, 'VALIDATION_ERROR') && (await envelopesOf(AK.submissionId)).length === 0,
    `an A9.7 receipt that carries the very text of an A9.9 message id neither blocks nor feeds the A9.9 record of that id, which names nothing of it; an ordinary A9.7 message id is not an A9.9 one (400)`,
  )

  // ---------------------------------------------------------------- 05: money as test data (T041–T050)
  section('05 Money as test data: exact strings inside the parser only, no number, sign, exponent or rounding, a repeated line never resolved, no balance, denial or allowance, a zero that means nothing')
  const amounts41 = ['0.00', '250.00', '731946205.37', '999999999999999999.99']
  const kept41 = amounts41.map((amount) => {
    const r = parseFixture(bytesOf(sampleOf([['LINE-1', amount]])))
    return r.ok && r.value.kind === 'FIXTURE' ? r.value.fixture.lines[0].syntheticAmount : null
  })
  const marker41 = await stageHttp(AF, 'T041-MARKER', msg('T041'), AF.attemptId)
  const reads41 = [await get(evidencePath(marker41.body.envelopeId)), await get(handoffPath(marker41.body.envelopeId)), await get(listPath(AF.submissionId))]
  check(
    'T041',
    'All amounts are strings in parser and DTO',
    same(kept41, amounts41) && kept41.every((a) => typeof a === 'string') && linkedExact(marker41.body, AF) && reads41.every((r) => r.status === 200) && leaksFixture(JSON.stringify([marker41.body, ...reads41.map((r) => r.body)])).length === 0 && leaksFixture(await everythingStored()).length === 0,
    `the parser keeps ${amounts41.join(', ')} as exactly those strings; after staging the marker 731946205.37 all four routes, both tables and the journal hold neither the amount, nor a currency, nor a line reference (Decision Record v2: an amount exists inside the parser only)`,
  )
  const zero42 = await stageHttp(AF, 'S09-ZERO', msg('T042-ZERO'), AF.attemptId)
  const some42 = await stageHttp(AF, 'S01-LINKED', msg('T042-SOME'), AF.attemptId)
  const facts42 = (v: any) => JSON.stringify({ ...v, envelopeId: 0, messageId: 0, sourceSha256: 0, recordedAt: 0, handoff: { ...v.handoff, sourceReference: 0 } })
  check(
    'T042',
    '0.00 and 250.00 accepted only as synthetic',
    linkedExact(zero42.body, AF) && linkedExact(some42.body, AF) && facts42(zero42.body) === facts42(some42.body) && zero42.body.sourceSha256 !== some42.body.sourceSha256,
    `both fixtures are recorded, and apart from their identifiers, digest and time the two answers are equal: neither amount changes a status, a reason or any statement about a payer`,
  )
  const lineWith = (raw: string) => parseOf(sampleOf().replace('"250.00"', raw))
  const numeric43 = Object.fromEntries(['250.00', '250.5', '250', '0', '-1', 'null', 'true', '["250.00"]', '{}'].map((raw) => [raw, lineWith(raw)]))
  check('T043', 'JSON numeric money refused', Object.values(numeric43).every((v) => v === 'AMOUNT' || v === 'NOT_CANONICAL'), `written without quotes or as another JSON value, an amount is refused: ${quoted(numeric43)}`)
  const signed44 = Object.fromEntries(['-1.00', '+1.00', '-0.00', '\u22121.00', '(1.00)', '1.00-'].map((a) => [a, parseOf(sampleOf([['LINE-1', a]]))]))
  check('T044', 'Negative and signed amounts refused', Object.values(signed44).every((v) => v === 'AMOUNT'), `refused as amounts: ${Object.keys(signed44).join(', ')}`)
  const shapes45 = Object.fromEntries(['1e2', '1.0E2', '01.00', '00.00', '1', '1.0', '1.000', '.50', '1.', '1,000.00', ' 1.00', '1.00 ', '0x1.00', 'NaN', 'Infinity', '', '\u0661.\u0660\u0660'].map((a) => [JSON.stringify(a), parseOf(sampleOf([['LINE-1', a]]))]))
  check('T045', 'Exponent and leading zeros refused', Object.values(shapes45).every((v) => v === 'AMOUNT'), `${Object.keys(shapes45).length} other spellings are refused, none is normalized: ${Object.keys(shapes45).join(', ')}`)
  const digits46 = [parseOf(sampleOf([['LINE-1', `${'9'.repeat(18)}.99`]])), parseOf(sampleOf([['LINE-1', `${'9'.repeat(19)}.99`]])), parseOf(sampleOf([['LINE-1', `1${'0'.repeat(18)}.00`]]))]
  const max46 = await stageHttp(AF, 'T046-MAX-AMOUNT', msg('T046'), AF.attemptId)
  check('T046', '18-integer-digit limit enforced', same(digits46, ['FIXTURE', 'AMOUNT', 'AMOUNT']) && linkedExact(max46.body, AF), `18 integer digits are read and recorded (${httpVerdict(max46)}); 19 are refused, never rounded or cut`)
  const pureCode = ['parser', 'policy', 'fixture', 'owner-readers', 'repository', 'route'].map(codeOf).join('\n')
  const arithmetic47 = [...pureCode.matchAll(/\bNumber\b|parseFloat|parseInt|Math\.|toFixed|BigInt|Decimal|\bfloat\b|\bnumeric\b|\b(?:SUM|sum)\(|\.reduce\(/g)].map((m) => m[0])
  const amountFiles = committedFiles(MODULE_DIR).filter((f) => !f.endsWith('.test.ts') && /syntheticAmount/.test(committedCode(f))).map((f) => f.split('/').pop() as string)
  const moneyColumns = await prisma.$queryRawUnsafe<{ c: string }[]>(`SELECT table_name || '.' || column_name AS c FROM information_schema.columns WHERE table_name = ANY($1::text[]) AND data_type IN ('numeric', 'double precision', 'real', 'money', 'bigint')`, [ENVS, INTERPS])
  check(
    'T047',
    'No Number/parseFloat/float on money',
    arithmetic47.length === 0 && sameSet(amountFiles, ['remittance.types.ts', 'remittance.parser.ts', 'remittance.fixture.ts']) && !/syntheticAmount|\.amount\b/.test(serviceCode) && moneyColumns.length === 0,
    `the amount is named only in ${amountFiles.join(', ')}; the parser, policy, fixtures, owner readers, repository and routes hold no numeric conversion, rounding, sum or decimal type (${arithmetic47.length}), the service never names an amount, and no column could hold one (${moneyColumns.length})`,
  )
  const twice48 = await stageHttp(AF, 'S07-DUPLICATE-LINE', msg('T048'), AF.attemptId)
  check(
    'T048',
    'Duplicate line reference yields ambiguity',
    twice48.status === 201 && unlinkedExact(twice48.body, AF.submissionId, 'QUARANTINED', 'AMBIGUOUS_REFERENCE') && (await storedOf(twice48.body.envelopeId)).e.item_count === 2,
    `a fixture naming one line twice is recorded as ${twice48.body?.reasonCode}, with neither line chosen, no link and no handoff`,
  )
  const FINANCIAL = /amount|currency|balance|denial|denied|allowed|allowance|adjust|receivable|total|settle|paid|deduct|copay|coinsur/i
  const names49 = [...PACKAGE.envelopeColumns, ...PACKAGE.interpretationColumns, ...PACKAGE.viewKeys, ...PACKAGE.handoffKeys, ...PACKAGE.journalKeys]
  const columns49 = [await columnsOf(ENVS), await columnsOf(INTERPS)]
  check(
    'T049',
    'No computed balance, denial or allowed amount',
    same(columns49[0], PACKAGE.envelopeColumns) && same(columns49[1], PACKAGE.interpretationColumns) && names49.every((n) => !FINANCIAL.test(n)) && answered().every((v) => same(Object.keys(v), PACKAGE.viewKeys)) && !/balance|denial|(?<!permission )denied|allowedAmount|adjustment|receivable|settlement/i.test(moduleProduction.code),
    `the ${columns49[0].length + columns49[1].length} columns, ${PACKAGE.viewKeys.length} answer keys, ${PACKAGE.handoffKeys.length} handoff keys and ${PACKAGE.journalKeys.length} journal keys are exactly the approved ones, none of them an amount, balance, denial, allowance or settlement; the module computes none`,
  )
  check(
    'T050',
    'Zero synthetic amount never becomes zero receivable',
    noConclusion(zero42.body) && zero42.body.reasonCode === null && same(await tableDigest(A7_TABLES), a7AtSetup) && (await freezesDigest()) === freezesAtSetup,
    `after the 0.00 fixture the payer, adjudication and payment facts are still NOT_ESTABLISHED and posting is false; no A7 row was written and the frozen Claim keeps its own bytes`,
  )

  // ---------------------------------------------------------------- 06: controlled interpretation (T051–T060)
  section('06 Controlled interpretation: every registered template with exactly its approved result, receipts and closed cases that prove no payment, three facts that are never established')
  const EXPECTED: Record<string, [string, string | null]> = {
    'S01-LINKED': ['SYNTHETIC_LINKED_ONLY', null], 'S07-DUPLICATE-LINE': ['QUARANTINED', 'AMBIGUOUS_REFERENCE'], 'S08-UNKNOWN-VERSION': ['UNSUPPORTED_FORMAT', 'UNKNOWN_FIXTURE_VERSION'], 'S09-ZERO': ['SYNTHETIC_LINKED_ONLY', null], 'S09-USD': ['SYNTHETIC_LINKED_ONLY', null],
    'T016-MAX-LINES': ['SYNTHETIC_LINKED_ONLY', 'LINE_REFERENCE_GAP'], 'T041-MARKER': ['SYNTHETIC_LINKED_ONLY', null], 'T046-MAX-AMOUNT': ['SYNTHETIC_LINKED_ONLY', null], 'T054-LINE-GAP': ['SYNTHETIC_LINKED_ONLY', 'LINE_REFERENCE_GAP'],
  }
  const table51: Record<string, { status: number; body: any }> = {}
  for (const id of Object.keys(EXPECTED)) table51[id] = await stageHttp(AF, id, msg(`T051-${id}`), AF.attemptId)
  const altered51 = await stageHttp(AF, 'S04-ALTERED-AMOUNT', msg('T051-S01-LINKED'), AF.attemptId)
  const asExpected = (ids: string[]) => ids.every((id) => table51[id].status === 201 && (EXPECTED[id][0] === 'SYNTHETIC_LINKED_ONLY' ? linkedExact(table51[id].body, AF, EXPECTED[id][1]) : unlinkedExact(table51[id].body, AF.submissionId, EXPECTED[id][0], EXPECTED[id][1] as string)))
  const linkedIds = Object.keys(EXPECTED).filter((id) => EXPECTED[id][0] === 'SYNTHETIC_LINKED_ONLY' && EXPECTED[id][1] === null)
  check(
    'T051',
    'Exact bound fixture => SYNTHETIC_LINKED_ONLY',
    Object.keys(EXPECTED).length + 1 === PACKAGE.templates.length && linkedIds.length === 5 && asExpected(linkedIds) && httpRefused(altered51, 409, 'CLAIMS_REMITTANCE_CONFLICT'),
    `for AF's begun attempt ${linkedIds.join(', ')} are each linked without a reason and with a reference-only handoff; S04 under the message id of an S01 record answers ${httpVerdict(altered51)}: all ten templates give exactly the result of Decision Record v2, section 4.4 (T051, T054, T055)`,
  )
  const other52 = await stageHttp(AF, 'S01-LINKED', msg('T052-OTHER'), AM.attemptId)
  const none52 = await stageHttp(AF, 'S01-LINKED', msg('T052-NONE'), MISSING)
  check(
    'T052',
    'Missing link => QUARANTINED',
    unlinkedExact(none52.body, AF.submissionId, 'QUARANTINED', 'ATTEMPT_NOT_FOUND') && unlinkedExact(other52.body, AF.submissionId, 'QUARANTINED', 'SUBMISSION_MISMATCH') && !JSON.stringify([other52.body, await storedOf(other52.body.envelopeId)]).includes(AM.attemptId),
    `an attempt that does not exist and one of another submission of the same organization are recorded as ${none52.body?.reasonCode} and ${other52.body?.reasonCode}, without a link, a handoff or the named attempt`,
  )
  const reverse53 = await stageHttp(BO, 'S01-LINKED', msg('T053'), AM.attemptId, O.who)
  check(
    'T053',
    'Cross-tenant link => safe quarantine',
    unlinkedExact(reverse53.body, BO.submissionId, 'QUARANTINED', 'ATTEMPT_NOT_FOUND') && [three28.foreign, three28['foreign, by a member of both organizations']].every((r) => unlinkedExact(r.body, AM.submissionId, 'QUARANTINED', 'ATTEMPT_NOT_FOUND')) &&
      !JSON.stringify([reverse53.body, await storedOf(reverse53.body.envelopeId)]).includes(AM.attemptId) && Object.values(damaged28).every((v) => v === whole28),
    `in both directions an attempt of the other tenant is recorded exactly as a missing one, also when its history is damaged or the caller belongs to both organizations; no row or answer tells that it exists`,
  )
  check(
    'T054',
    'Ambiguous reference => controlled ambiguity',
    asExpected(['S07-DUPLICATE-LINE', 'T054-LINE-GAP', 'T016-MAX-LINES']) && frozenAF.lineSequences.length === 2,
    `a repeated line reference is ${EXPECTED['S07-DUPLICATE-LINE'][1]} without a chosen line; a reference the frozen Claim does not have (its lines are ${frozenAF.lineSequences.join(' and ')}) is linked with ${EXPECTED['T054-LINE-GAP'][1]}, a source gap and not a difference in money`,
  )
  const unread55 = await stageHttp(AF, 'S08-UNKNOWN-VERSION', msg('T055-MISSING'), MISSING)
  check(
    'T055',
    'Unknown fixture version => UNSUPPORTED_FORMAT',
    asExpected(['S08-UNKNOWN-VERSION']) && unlinkedExact(unread55.body, AF.submissionId, 'UNSUPPORTED_FORMAT', 'UNKNOWN_FIXTURE_VERSION') && (await independentCheckpoint(unread55.body.envelopeId, null)) === (await checkpointOf(unread55.body.envelopeId)),
    `a fixture of version SBN-SYN-REMIT-2 is recorded as ${unread55.body?.bindingStatus} whether its attempt is begun or does not exist: nothing behind an unknown version is read or guessed`,
  )
  const view56 = await get(listPath(AK.submissionId))
  check(
    'T056',
    'Receipt-only fixture never interpreted as payment',
    (await envelopesOf(AK.submissionId)).length === 0 && view56.body.items.length === 0 && (await evidenceIntact()).ok && !/inbound|signal|receipt/i.test(importSources.join(' ')),
    `with two A9.7 receipts bound to its attempt, AK's submission still has no remittance evidence; no A9.9 code path starts from a receipt`,
  )
  const closed57 = await ownerAct("AR's case closed unresolved", async () => must('AR closure', await post(`/api/claim-reconciliation-cases/${case30.caseId}/events`, { priorEventId: case30.lastEventId, eventCode: 'CLOSE_UNRESOLVED', reasonCode: 'NO_EXTERNAL_PROOF' }, RA.who)))
  const later57 = await stageHttp(AR, 'S01-LINKED', msg('T057'), AR.attemptId)
  const before57 = await get(evidencePath(staged30.body.envelopeId))
  check(
    'T057',
    'A9.8 CLOSED_UNRESOLVED is not settlement',
    closed57.caseState === 'CLOSED_UNRESOLVED' && linkedExact(later57.body, AR) && stable(before57.body) === stable(staged30.body) && noConclusion(later57.body) && noConclusion(before57.body),
    `after AR's case was closed unresolved the earlier record reads exactly as before and a new one is linked with the same three facts NOT_ESTABLISHED: a closed case settles nothing`,
  )
  const views58 = answered()
  check(
    'T058',
    'No externalAuthority other than NOT_ESTABLISHED',
    views58.length > 40 && views58.every((v) => v.externalAuthority === 'NOT_ESTABLISHED' && v.payerAdjudication === 'NOT_ESTABLISHED' && v.paymentStatus === 'NOT_ESTABLISHED') && !/externalAuthority: (?!NOT_ESTABLISHED|typeof NOT_ESTABLISHED)/.test(moduleProduction.code),
    `all ${views58.length} evidence views answered so far carry NOT_ESTABLISHED for the external authority, the adjudication and the payment; the code can assign no other value`,
  )
  const journal59 = await prisma.$queryRawUnsafe<{ n: number; ok: number }[]>(`SELECT count(*)::int AS n, count(*) FILTER (WHERE after_state->>'paymentPostingAuthorized' = 'false' AND after_state->>'externalAuthority' = 'NOT_ESTABLISHED')::int AS ok FROM audit_events WHERE action_code = $1`, AUDIT_ACTION)
  check(
    'T059',
    'All outputs paymentPostingAuthorized false',
    answered().every((v) => v.paymentPostingAuthorized === false) && journal59[0].n > 0 && journal59[0].n === journal59[0].ok && !/paymentPostingAuthorized: (?!false)/.test(moduleProduction.code),
    `false in all ${answered().length} answers and all ${journal59[0].n} journal entries; no line of the module can set it to anything else`,
  )
  const codes60 = await prisma.$queryRawUnsafe<{ s: string; r: string | null }[]>(`SELECT DISTINCT binding_status AS s, reason_code AS r FROM ${INTERPS}`)
  const matrix60 = await constraintDef(`${INTERPS}_matrix_check`)
  check(
    'T060',
    'No externally adjudicated claim status emitted',
    codes60.every((c) => PACKAGE.statuses.includes(c.s) && (c.r === null || [...PACKAGE.quarantine, 'LINE_REFERENCE_GAP', 'UNKNOWN_FIXTURE_VERSION'].includes(c.r))) && [...matrix60.matchAll(/'([A-Z_]+)'::text/g)].every((m) => [...PACKAGE.statuses, ...PACKAGE.quarantine, 'LINE_REFERENCE_GAP', 'UNKNOWN_FIXTURE_VERSION'].includes(m[1])) &&
      answered().every((v) => PACKAGE.statuses.includes(v.bindingStatus)),
    `the ${codes60.length} stored status and reason combinations use only the three statuses and six reasons of the closed matrix; the table's own CHECK knows no accepted, denied, paid or adjudicated code`,
  )

  // ---------------------------------------------------------------- 07: the immutable database (T061–T070)
  section('07 Immutable database: the tenant-scoped attempt key, the acting membership judged inside the write, one interpretation per envelope, lowercase digests, the closed matrix combination by combination, append-only history and database time under the real writer login, nothing of A7 written')
  const identities = [
    (await writer().$queryRawUnsafe<{ s: string; c: string }[]>('SELECT session_user::text AS s, current_user::text AS c'))[0],
    (await prisma.$queryRawUnsafe<{ s: string; c: string }[]>('SELECT session_user::text AS s, current_user::text AS c'))[0],
  ]
  const realLogins = identities[0].s === REMITTANCE_WRITER_ROLE && identities[0].c === REMITTANCE_WRITER_ROLE && identities[1].s !== REMITTANCE_WRITER_ROLE
  const before61 = await remitDigest()
  const fk61 = await constraintDef(`${ENVS}_attempt_scope_fkey`)
  const cross61 = [await keyOnly(ENVS, envelopeRowOf(AF, { facility_id: F2.id })), await keyOnly(ENVS, envelopeRowOf(AF, { organization_id: otherOrg })), await keyOnly(ENVS, envelopeRowOf(AF, { attempt_id: MISSING }))]
  const actor = (who: Member, over: Row = {}): Row => ({ actor_user_id: who.id, actor_membership_id: who.membershipId, ...over })
  const members61 = {
    "another user's membership": await directPair({ row: { actor_membership_id: SB.membershipId } }), 'a membership of the other organization': await directPair({ row: actor(O) }), "a dual member's other membership": await directPair({ row: actor(DM, { actor_membership_id: dualElsewhere.id }) }),
    'a Viewer without the grant': await directPair({ row: actor(V) }), 'a member without a role': await directPair({ row: actor(NR) }),
  }
  const shadow61 = await directPair({
    row: actor(V),
    // The writer may create temporary tables; they must not stand in for the real membership and permission tables.
    before: async (tx) => {
      await tx.$executeRawUnsafe('CREATE TEMP TABLE organization_memberships (id uuid, user_id uuid, organization_id uuid)')
      await tx.$executeRawUnsafe('CREATE TEMP TABLE membership_roles (membership_id uuid, role_id uuid)')
      await tx.$executeRawUnsafe('CREATE TEMP TABLE role_permissions (role_id uuid, permission_id uuid)')
      await tx.$executeRawUnsafe('CREATE TEMP TABLE permissions (id uuid, code text)')
      await tx.$executeRawUnsafe('INSERT INTO pg_temp.organization_memberships VALUES ($1::uuid, $2::uuid, $3::uuid)', V.membershipId, V.id, org)
      await tx.$executeRawUnsafe('INSERT INTO pg_temp.membership_roles VALUES ($1::uuid, $2::uuid)', V.membershipId, MISSING)
      await tx.$executeRawUnsafe('INSERT INTO pg_temp.role_permissions VALUES ($1::uuid, $1::uuid)', MISSING)
      await tx.$executeRawUnsafe("INSERT INTO pg_temp.permissions VALUES ($1::uuid, 'remittanceEvidence.stage')", MISSING)
    },
  })
  const facilities61 = { "the other organization's facility": await directPair({ row: { facility_id: FO.id } }), 'another facility of the same organization': await directPair({ row: { facility_id: F2.id } }) }
  await grantPartial([STAGE_PERMISSION, READ_PERMISSION])
  const hold61 = holdAt('claimsRemittance.pre_read')
  const revoked61 = stageHere(AF, 'T061', 'S01-LINKED', PT.id)
  await hold61.arrived
  await grantPartial([READ_PERMISSION])
  hold61.release()
  const removed61 = await revoked61
  clearConcurrencyProbes()
  const control61 = [await directPair(), await directPair({ row: actor(DM) })]
  const HIDDEN = [
    'organization_memberships', 'membership_roles', 'role_permissions', 'permissions', 'roles', 'patients', 'encounters', 'claims', 'claim_lines', 'facilities', 'claim_freezes', 'claim_freeze_evidence_manifests', 'claim_correction_links', INBOUND, NORMS, CASES, CEVENTS, ...A7_TABLES,
  ]
  const hidden61: string[] = []
  for (const table of HIDDEN) hidden61.push(await byWriter((tx) => tx.$queryRawUnsafe(`SELECT 1 AS one FROM "${table}" LIMIT 1`)))
  const actorCall61 = await byWriter((tx) => tx.$queryRawUnsafe('SELECT claims_exchange_remittance_actor_may_stage($1::uuid, $2::uuid, $3::uuid) AS a', SA.membershipId, SA.id, org))
  const isDenied = (m: string) => /42501|permission denied/.test(m)
  // The writer calls exactly the two functions it was granted; a trigger function cannot be called by it either.
  const triggerCalls61: string[] = []
  for (const name of Object.keys(PACKAGE.functions).filter((f) => /_(boundary|guard|check|only)$/.test(f))) triggerCalls61.push(await byWriter((tx) => tx.$queryRawUnsafe(`SELECT ${name}()::text AS a`)))
  const grantedCalls61 = [
    await byWriter((tx) => tx.$queryRawUnsafe("SELECT claims_exchange_remittance_lock_row('claims', $1::uuid) AS a", MISSING)),
    await byWriter((tx) => tx.$queryRawUnsafe("SELECT claims_exchange_remittance_freeze_matches($1::uuid, $1::uuid, $1::uuid, $1::uuid, '', '', '', '', '') AS a", MISSING)),
  ]
  // Decision Record v3, section 2, by ROLE ASSUMPTION: the wrong value is planted and never committed, so no other session,
  // the writer's own login included, could see it. These are guard tests; the login verification is above. Linked: every single W8a, W8b, W8c and W9 fact planted wrong is refused by the guard.
  const linked61: Record<string, string> = {}
  const intentDrops61 = await dropChecks(INTENTS)
  const plants61: Record<string, Array<[string, ...unknown[]]>> = {
    ...plants,
    'A9.5 intent with the other legal version pair': [...intentDrops61, [`UPDATE ${INTENTS} SET submission_contract = $2, payload_schema = $3 WHERE id = $1::uuid`, AF.intentId, otherPair[0], otherPair[1]]],
    'A9.5 intent with a mixed version pair': [...intentDrops61, [`UPDATE ${INTENTS} SET payload_schema = $2 WHERE id = $1::uuid`, AF.intentId, otherPair[1]]],
    'A9.6 attempt without BEGIN_INVOCATION': [[`DELETE FROM ${TEVENTS} WHERE attempt_id = $1::uuid AND event_code = 'BEGIN_INVOCATION'`, AF.attemptId]],
  }
  for (const [name, statements] of Object.entries(plants61)) linked61[name] = await directPair({ before: asWriterAfter(statements) }, AF, prisma)
  const linkedWrong61 = Object.entries(linked61).filter(([name, m]) => !(/BEGIN/.test(name) ? /claims_exchange_remittance_begin/ : /claims_exchange_remittance_identity/).test(m)).map(([name, m]) => `${name}: ${guardOf(m)}`)
  const plantedControl61 = await directPair({ before: asWriterAfter([]) }, AF, prisma)
  // Quarantined and unsupported: accepted for AP, whose attempt has no BEGIN, so neither W8 nor W9 is asked; still refused
  // with an actor without the grant, another facility, or a damaged freeze.
  const unlinked61: string[] = []
  const damagedFreeze: Array<[string, ...unknown[]]> = [['UPDATE claim_freezes SET payload_sha256 = $2 WHERE id = $1::uuid', AP.submissionId, 'f'.repeat(64)]]
  const outcomes61: Array<[string, string]> = [...PACKAGE.quarantine.map((reason): [string, string] => ['QUARANTINED', reason]), ['UNSUPPORTED_FORMAT', 'UNKNOWN_FIXTURE_VERSION']]
  for (const [status, reason] of outcomes61) {
    const interpretation = { binding_status: status, reason_code: reason, handoff_reference: null }
    const accepted = await directPair({ row: { attempt_id: null }, interpretation }, AP)
    const refused = {
      actor: await directPair({ row: { attempt_id: null, ...actor(V) }, interpretation }, AP), facility: await directPair({ row: { attempt_id: null, facility_id: F2.id }, interpretation }, AP),
      freeze: await directPair({ row: { attempt_id: null }, interpretation, before: asWriterAfter(damagedFreeze) }, AP, prisma),
    }
    if (accepted !== '') unlinked61.push(`${reason} refused: ${guardOf(accepted)}`)
    if (!/claims_exchange_remittance_member/.test(refused.actor)) unlinked61.push(`${reason} with another actor: ${guardOf(refused.actor)}`)
    for (const m of [refused.facility, refused.freeze]) if (!/claims_exchange_remittance_freeze/.test(m)) unlinked61.push(`${reason} with another facility or a damaged freeze: ${guardOf(m)}`)
  }
  check(
    'T061',
    'Envelope FK exact tenant/attempt when bound',
    realLogins && /FOREIGN KEY \(attempt_id, organization_id, facility_id\) REFERENCES claims_exchange_transport_attempts\(id, organization_id, facility_id\)/.test(fk61) && cross61.every((m) => /envelopes_attempt_scope_fkey/.test(m)) &&
      Object.values(members61).every((m) => /claims_exchange_remittance_member/.test(m)) && /claims_exchange_remittance_member/.test(shadow61) && Object.values(facilities61).every((m) => /claims_exchange_remittance_freeze/.test(m)) && refusedAs(removed61, 'FORBIDDEN') && control61.every((m) => m === '') &&
      hidden61.every(isDenied) && isDenied(actorCall61) && triggerCalls61.length === 5 && triggerCalls61.every(isDenied) && grantedCalls61.every((m) => m === '') && Object.keys(linked61).length === 30 && linkedWrong61.length === 0 && plantedControl61 === '' && outcomes61.length === 5 && unlinked61.length === 0 && same(await remitDigest(), before61),
    `with every trigger off another facility, organization or a missing attempt is refused by the composite key alone; logged in as ${identities[0].s}, ${Object.keys(members61).join(', ')} are refused by the membership guard, also behind temporary tables of the same names; a grant removed after the route's own check is refused inside the write (${verdict(removed61)}); ${Object.keys(facilities61).join(' and ')} are refused by the freeze guard; the writer may read none of ${HIDDEN.length} membership, permission, patient, Claim, freeze, A9.7, A9.8 and A7 tables and may call neither the actor function nor a trigger function; the lawful inserts by that login pass (and were rolled back). Separately, by role assumption in the transaction that holds a planted value, and not counted as login verification: a linked insert with one of ${Object.keys(linked61).length} owner facts planted wrong is refused by the guard${linkedWrong61.length ? ` — NOT AS EXPECTED: ${linkedWrong61.slice(0, 3).join(' | ')}` : ''}; each of the ${outcomes61.length} quarantined and unsupported outcomes is accepted from the real login without judging an attempt, refused to it with another actor or facility, and refused by role assumption on a damaged freeze${unlinked61.length ? ` — NOT AS EXPECTED: ${unlinked61.slice(0, 3).join(' | ')}` : ''}`,
  )
  // The envelope's own interpretation is removed first, inside the same rolled-back transaction: the one-per-contract key
  // (T063) would otherwise answer before the composite key this check is about.
  const foreignOrg62 = await byApp(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE ${INTERPS} DISABLE TRIGGER USER`)
    await tx.$executeRawUnsafe(`DELETE FROM ${INTERPS} WHERE envelope_id = $1::uuid`, M.envelopeId)
    await insertSql(tx, INTERPS, interpretationRowOf(M.envelopeId, { organization_id: otherOrg }))
  })
  const orphan62 = [await keyOnly(INTERPS, interpretationRowOf(MISSING)), foreignOrg62]
  const late62 = await byWriter((tx) => insertSql(tx, INTERPS, interpretationRowOf(M.envelopeId)))
  const foreignRow62 = await directPair({ interpretation: { organization_id: otherOrg } })
  check(
    'T062',
    'Interpretation belongs to one envelope',
    orphan62.every((m) => /interpretations_envelope_scope_fkey/.test(m)) && /claims_exchange_remittance_pair/.test(late62) && /claims_exchange_remittance_pair/.test(foreignRow62),
    `an interpretation without an envelope, or of another organization than its envelope, is refused by ${[...new Set(orphan62.map(guardOf))].join(' and ')}; the writer login may add none to an envelope recorded earlier (${guardOf(late62)}), nor one of another organization in its own transaction (${guardOf(foreignRow62)})`,
  )
  const second63 = await keyOnly(INTERPS, interpretationRowOf(M.envelopeId))
  const twice63 = await byWriter(async (tx) => {
    const row = envelopeRowOf(AF)
    await insertSql(tx, ENVS, row)
    await insertSql(tx, INTERPS, interpretationRowOf(row.id))
    await insertSql(tx, INTERPS, interpretationRowOf(row.id))
  })
  check(
    'T063',
    'UNIQUE envelope+contract interpretation',
    /interpretations_contract_key/.test(second63) && /interpretations_contract_key|23505/.test(twice63) && /UNIQUE INDEX .*\(envelope_id, contract_version\)$/.test(await indexDef(`${INTERPS}_contract_key`)),
    `a second interpretation of one envelope under the same contract is refused by ${guardOf(second63)}, with every trigger off and also inside the writer's own transaction`,
  )
  const before64 = await remitDigest()
  const replay64 = [await stageHttp(AM, 'S01-LINKED', msg('MAIN'), AM.attemptId), await stageHttp(AF, 'S07-DUPLICATE-LINE', msg('T048'), AF.attemptId), await stageHttp(AF, 'S08-UNKNOWN-VERSION', msg('T055-MISSING'), MISSING)]
  const pairs64 = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${ENVS} e WHERE (SELECT count(*) FROM ${INTERPS} n WHERE n.envelope_id = e.id) <> 1`))[0].n
  check(
    'T064',
    'No second interpretation on exact replay',
    replay64.every((r) => r.status === 200) && same(await remitDigest(), before64) && pairs64 === 0,
    `exact replays of a linked, a quarantined and an unsupported record answer 200 and add nothing; ${pairs64} envelopes have other than one interpretation`,
  )
  const digests65: Record<string, string> = {}
  for (const [name, value] of [['upper case', 'AB'.repeat(32)], ['63 characters', 'a'.repeat(63)], ['another letter', `${'a'.repeat(63)}g`], ['spaces', ' '.repeat(64)]] as const) {
    digests65[`source ${name}`] = await keyOnly(ENVS, envelopeRowOf(AF, { source_sha256: value }))
    digests65[`manifest ${name}`] = await keyOnly(ENVS, envelopeRowOf(AF, { manifest_sha256: value }))
    digests65[`checkpoint ${name}`] = await keyOnly(INTERPS, interpretationRowOf(M.envelopeId, { source_checkpoint_sha256: value }))
  }
  check(
    'T065',
    'Lowercase SHA-256 constraints',
    Object.keys(digests65).length === 12 && Object.entries(digests65).every(([k, m]) => (k.startsWith('checkpoint') ? /interpretations_contract_check/ : /envelopes_bounds_check/).test(m)),
    `for the source, manifest and checkpoint digests an upper-case, short, non-hexadecimal or blank value is refused by the table's own CHECK (${Object.keys(digests65).length} rows, every trigger off)`,
  )
  // Every combination of status, reason, attempt and handoff, as the writer login and with the commit-time check run now.
  const REASONS66 = [null, ...PACKAGE.quarantine, 'LINE_REFERENCE_GAP', 'UNKNOWN_FIXTURE_VERSION', 'PAYER_DENIED']
  const legal66 = (s: string, r: string | null, attempt: boolean, handoff: string) =>
    s === 'SYNTHETIC_LINKED_ONLY' ? attempt && handoff === 'its own' && (r === null || r === 'LINE_REFERENCE_GAP') : !attempt && handoff === 'none' && (s === 'QUARANTINED' ? r !== null && PACKAGE.quarantine.includes(r) : s === 'UNSUPPORTED_FORMAT' && r === 'UNKNOWN_FIXTURE_VERSION')
  const wrong66: string[] = []
  const tally66 = { accepted: 0, refused: 0 }
  for (const status of [...PACKAGE.statuses, 'PAID'])
    for (const reason of REASONS66)
      for (const attempt of [true, false])
        for (const [handoff, reference] of [['its own', ROW_REFERENCE], ['another', `SYNREM.${'0'.repeat(32)}`], ['none', null]] as const) {
          const m = await directPair({ row: attempt ? {} : { attempt_id: null }, interpretation: { binding_status: status, reason_code: reason, handoff_reference: reference } })
          const legal = legal66(status, reason, attempt, handoff)
          tally66[m === '' ? 'accepted' : 'refused'] += 1
          if ((m === '') !== legal || (m !== '' && !/interpretations_matrix_check|claims_exchange_remittance_(interpreted|handoff)/.test(m))) wrong66.push(`${status}/${reason}/${attempt ? 'attempt' : 'no attempt'}/${handoff}: ${guardOf(m)}`)
        }
  const alone66 = await directPair({ interpretation: null })
  const row66 = envelopeRowOf(AF)
  const commit66 = await attempt(() => writer().$transaction(async (tx) => insertSql(tx, ENVS, row66)))
  const left66 = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${ENVS} WHERE id = $1::uuid`, row66.id))[0].n
  check(
    'T066',
    'State/reason combinations constrained',
    wrong66.length === 0 && tally66.accepted === 7 && tally66.accepted + tally66.refused === 192 && /claims_exchange_remittance_interpreted/.test(alone66) && /claims_exchange_remittance_interpreted/.test(commit66) && left66 === 0 && same(await remitDigest(), before64),
    `of all ${tally66.accepted + tally66.refused} combinations of status, reason, attempt and handoff the database accepts exactly the ${tally66.accepted} of the closed matrix${wrong66.length ? ` — DIFFERENT: ${wrong66.slice(0, 4).join(' | ')}` : ''}; an envelope committed without its interpretation is refused at the COMMIT itself and leaves ${left66} rows`,
  )
  // On rows that exist: the writer login holds no such privilege, and the application login meets the triggers. The real
  // non-superuser application and owner logins repeat this on a scratch database (T123).
  const refusedBoth = async (statements: string[]) => {
    const answers = { writer: [] as string[], app: [] as string[] }
    for (const sql of statements) {
      answers.writer.push(await byWriter((tx) => tx.$executeRawUnsafe(sql)))
      answers.app.push(await byApp((tx) => tx.$executeRawUnsafe(sql)))
    }
    return answers
  }
  const mainInterpretation = mainStored.n[0].id as string
  const statements67 = [
    `UPDATE ${ENVS} SET source_message_id = 'REMIT-X' WHERE id = '${M.envelopeId}'::uuid`, `UPDATE ${ENVS} SET id = id WHERE id = '${M.envelopeId}'::uuid`, `UPDATE ${ENVS} SET recorded_at = recorded_at WHERE id = '${M.envelopeId}'::uuid`,
    `UPDATE ${INTERPS} SET binding_status = 'QUARANTINED' WHERE id = '${mainInterpretation}'::uuid`, `UPDATE ${INTERPS} SET id = id WHERE id = '${mainInterpretation}'::uuid`,
  ]
  const answers67 = await refusedBoth(statements67)
  check(
    'T067',
    'UPDATE denied even for no-op',
    realLogins && answers67.writer.every(isDenied) && answers67.app.every((m) => /is append-only: UPDATE is not permitted/.test(m)) && same(await remitDigest(), before64),
    `${statements67.length} updates of existing rows, no-op ones included, are refused to the writer login for want of privilege and to the application login ${identities[1].s} by the append-only triggers; both tables hash as before`,
  )
  const statements68 = [`DELETE FROM ${ENVS} WHERE id = '${M.envelopeId}'::uuid`, `DELETE FROM ${INTERPS} WHERE id = '${mainInterpretation}'::uuid`, `TRUNCATE ${ENVS} CASCADE`, `TRUNCATE ${INTERPS} CASCADE`, `TRUNCATE ${ENVS}, ${INTERPS}`]
  const answers68 = await refusedBoth(statements68)
  check(
    'T068',
    'DELETE and TRUNCATE denied',
    answers68.writer.every(isDenied) && answers68.app.every((m) => /is append-only: (DELETE|TRUNCATE) is not permitted/.test(m)) && same(await remitDigest(), before64),
    `deletes of existing rows and TRUNCATE, with CASCADE too, are refused to both logins (${statements68.length} statements each); both tables hash as before`,
  )
  const time69 = [await directPair({ row: { recorded_at: '2026-01-01T00:00:00Z' } }), await directPair({ row: { recorded_at: '2099-01-01T00:00:00Z' } }), await directPair({ interpretation: { recorded_at: '2026-01-01T00:00:00Z' } })]
  const defaults69 = await prisma.$queryRawUnsafe<{ d: string | null }[]>(`SELECT column_default AS d FROM information_schema.columns WHERE table_name = ANY($1::text[]) AND column_name = 'recorded_at'`, [ENVS, INTERPS])
  const inserts69 = repositoryCode.match(/INSERT INTO [\s\S]*?VALUES/g) ?? []
  const unequal69 = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${ENVS} e JOIN ${INTERPS} n ON n.envelope_id = e.id WHERE n.recorded_at <> e.recorded_at`))[0].n
  check(
    'T069',
    'DB timestamp cannot be forged',
    time69.every((m) => /claims_exchange_remittance_time/.test(m)) && defaults69.length === 2 && defaults69.every((d) => /CURRENT_TIMESTAMP/i.test(d.d ?? '')) && inserts69.length === 2 && !inserts69.join('').includes('recorded_at') && unequal69 === 0,
    `a past or future time given by the writer login is refused for an envelope and an interpretation (${guardOf(time69[0])}); both columns default to the transaction time, the module's two inserts never name them, and each pair carries one identical time`,
  )
  const a7Writes: string[] = []
  for (const table of A7_TABLES) a7Writes.push(await byWriter((tx) => tx.$executeRawUnsafe(`INSERT INTO ${table} SELECT * FROM ${table} LIMIT 0`)))
  check(
    'T070',
    'No A7 source or ledger row written',
    a7Writes.every(isDenied) && same(await tableDigest(A7_TABLES), a7AtSetup) && !/revenue|registerRevenueSourceEvidence|evidenceClassification|evidenceGate/i.test(moduleProduction.code),
    `the writer login may insert into none of the ${A7_TABLES.length} A7 tables; all of them hash exactly as before the first staging, and the module names no A7 function or table`,
  )

  // ---------------------------------------------------------------- 08: atomicity and concurrency (T071–T080)
  section('08 Atomicity and concurrency: one fixed order of steps, a twenty-way race, competing contents, a crash at every step, an unknown COMMIT looked up, bounded retries from a fresh pre-read, busy rows waited for outside the write, no invocation, a real outage without a conclusion')
  const probe = (name: string) => `claimsRemittance.${name}`
  const everyProbe = ['pre_read', 'claim_locked', 'facility_locked', 'before_envelope', 'envelope_inserted', 'interpretation_inserted', 'audited', 'committed']
  const before71 = await remitCounts()
  const order71 = recordProbes(everyProbe.map(probe))
  const new71 = await stageHere(AF, 'T071')
  const seenNew = order71.splice(0).map((p) => p.split('.')[1])
  const again71 = await stageHere(AF, 'T071')
  const seenReplay = order71.splice(0).map((p) => p.split('.')[1])
  clearConcurrencyProbes()
  const one71 = await remitCounts()
  const fail71 = failOnce(probe('audited'), 'synthetic unclassified failure')
  const thrown71 = await attempt(() => stageHere(AF, 'T071-FAILED'))
  clearConcurrencyProbes()
  // Which of the two rows another transaction finds busy while a write is held at a probe.
  const busyRows = async (rows: [string, string][]) => {
    const out: string[] = []
    for (const [table, id] of rows) {
      const m = await byApp((tx) => tx.$queryRawUnsafe(`SELECT 1 AS one FROM ${table} WHERE id = $1::uuid FOR UPDATE NOWAIT`, id))
      out.push(m === '' ? 'free' : /55P03|could not obtain lock/.test(m) ? 'busy' : `ERROR ${m.slice(0, 60)}`)
    }
    return out.join('/')
  }
  const locks71: Record<string, string> = {}
  for (const name of ['pre_read', 'claim_locked', 'facility_locked']) {
    const hold = holdAt(probe(name))
    const held = stageHere(AF, 'T071')
    await hold.arrived
    locks71[name] = await busyRows([['claims', AF.claimId], ['facilities', FS.id]])
    hold.release()
    await held
  }
  clearConcurrencyProbes()
  const orphans = async () =>
    (
      await prisma.$queryRawUnsafe<{ e: number; i: number; j: number }[]>(
        `SELECT (SELECT count(*)::int FROM ${ENVS} e WHERE (SELECT count(*) FROM audit_events j WHERE j.action_code = $1 AND j.entity_id = e.id) <> 1 OR (SELECT count(*) FROM ${INTERPS} n WHERE n.envelope_id = e.id) <> 1) AS e,
                (SELECT count(*)::int FROM ${INTERPS} n WHERE NOT EXISTS (SELECT 1 FROM ${ENVS} e WHERE e.id = n.envelope_id)) AS i,
                (SELECT count(*)::int FROM audit_events j WHERE j.action_code = $1 AND NOT EXISTS (SELECT 1 FROM ${ENVS} e WHERE e.id = j.entity_id)) AS j`,
        AUDIT_ACTION,
      )
    )[0]
  const orphans71 = await orphans()
  check(
    'T071',
    'Envelope+interpretation+journal all atomic',
    new71.ok && !new71.value.replayed && again71.ok && again71.value.replayed && same(seenNew, everyProbe) && same(seenReplay, ['pre_read', 'claim_locked', 'facility_locked', 'committed']) && same(one71, plus(before71, 1)) && fail71.reached === 1 && /synthetic unclassified failure/.test(thrown71) &&
      same(await remitCounts(), one71) && same(orphans71, { e: 0, i: 0, j: 0 }) && same(locks71, { pre_read: 'free/free', claim_locked: 'busy/free', facility_locked: 'busy/busy' }),
    `a new record passes ${seenNew.join(' → ')}, a replay stops after the locks; an unrelated error after the journal entry is never retried and leaves nothing; seen from another transaction the Claim and then the facility become busy (${Object.entries(locks71).map(([k, v]) => `${k} ${v}`).join(', ')}), and neither during the pre-read; every envelope has exactly one interpretation and one journal entry (${orphans71.e}/${orphans71.i}/${orphans71.j} orphans)`,
  )
  const before72 = await remitCounts()
  const burst72 = await Promise.all(Array.from({ length: 20 }, (_, i) => post(stagePath(AF.submissionId), bodyOf('S01-LINKED', msg('T072'), AF.attemptId), i % 2 === 0 ? SA.who : SB.who)))
  check(
    'T072',
    '20-way exact requests create one envelope',
    burst72.filter((r) => r.status === 201).length === 1 && burst72.filter((r) => r.status === 200).length === 19 && new Set(burst72.map((r) => stable(r.body))).size === 1 && same(await remitCounts(), plus(before72, 1)),
    `20 simultaneous requests of two members for one message: ${burst72.filter((r) => r.status === 201).length} recorded it and ${burst72.filter((r) => r.status === 200).length} were answered with that same record; one envelope, one interpretation, one journal entry`,
  )
  const before73 = await remitCounts()
  const race73 = await Promise.all([post(stagePath(AF.submissionId), bodyOf('S01-LINKED', msg('T073'), AF.attemptId), SA.who), post(stagePath(AF.submissionId), bodyOf('S04-ALTERED-AMOUNT', msg('T073'), AF.attemptId), SB.who)])
  const winner73 = race73.find((r) => r.status === 201)
  const read73 = winner73 ? await get(evidencePath(winner73.body.envelopeId)) : null
  check(
    'T073',
    'Two conflicting writes cannot overwrite',
    winner73 !== undefined && race73.filter((r) => httpRefused(r, 409, 'CLAIMS_REMITTANCE_CONFLICT')).length === 1 && same(await remitCounts(), plus(before73, 1)) && stable(read73?.body) === stable(winner73.body),
    `two different contents under one message id, sent together, answered ${race73.map(httpVerdict).join(' and ')}; the first one recorded stands unchanged and the other was refused`,
  )
  const crashAt = (name: string) => {
    const url = (path: string) => JSON.stringify(pathToFileURL(resolve(path)).href)
    const code = [
      `const { setConcurrencyProbe } = await import(${url('src/shared/testing/concurrency-probe.ts')})`,
      `const service = await import(${url('src/modules/claims-exchange-remittance/remittance.service.ts')})`,
      `setConcurrencyProbe(${JSON.stringify(probe(name))}, async () => { console.log('CRASHING'); process.exit(9) })`,
      `await service.stageSyntheticRemittance(${JSON.stringify(AF.submissionId)}, ${JSON.stringify(bodyOf('S01-LINKED', msg('T074'), AF.attemptId))}, ${JSON.stringify(SA.id)})`,
      "console.log('NOT CRASHED')",
    ].join('\n')
    const out = spawnSync(process.execPath, ['--env-file=.env', '--input-type=module', '-e', code], { encoding: 'utf8', cwd: process.cwd(), env: childEnv(), maxBuffer: 16 * 1024 * 1024, timeout: 120_000 })
    return out.status === 9 && /CRASHING/.test(out.stdout ?? '') && !/NOT CRASHED/.test(out.stdout ?? '')
  }
  const before74 = await remitDigest()
  const crashes74: Record<string, boolean> = {}
  for (const name of ['before_envelope', 'envelope_inserted', 'interpretation_inserted', 'audited']) {
    const crashed = crashAt(name)
    await pause(300)
    crashes74[name] = crashed && same(await remitDigest(), before74)
  }
  const after74 = await stageHttp(AF, 'S01-LINKED', msg('T074'), AF.attemptId)
  check(
    'T074',
    'Rollback leaves no orphan interpretation',
    Object.values(crashes74).every(Boolean) && after74.status === 201 && same(await orphans(), { e: 0, i: 0, j: 0 }),
    `a separate process recording one message was ended at each of ${Object.entries(crashes74).map(([k, ok]) => `${k} ${ok ? '(exit 9, nothing left)' : '(NOT AS EXPECTED)'}`).join(', ')}: no envelope, interpretation or journal entry remained, and the message was then recorded normally (${httpVerdict(after74)})`,
  )
  const before75 = await remitCounts()
  const fails75 = { 'before the envelope': 'before_envelope', 'before the commit': 'audited', 'after the commit': 'committed' }
  const answers75: Record<string, Answer> = {}
  const counts75: Record<string, Counts> = {}
  const tries75: number[] = []
  for (const [when, name] of Object.entries(fails75)) {
    const lost = failOnce(probe(name), LOST)
    const locks = countAt(probe('claim_locked'))
    answers75[when] = await stageHere(AF, 'T075')
    clearConcurrencyProbes()
    tries75.push(lost.reached, locks.reached)
    counts75[when] = await remitCounts()
  }
  const [a75, b75, c75] = Object.values(answers75)
  check(
    'T075',
    'Unknown COMMIT read-back by exact key',
    tries75.every((n) => n === 1) && refusedAs(a75, 'CLAIMS_REMITTANCE_UNAVAILABLE') && refusedAs(b75, 'CLAIMS_REMITTANCE_CONFLICT') && !b75.ok && b75.check === 'UNKNOWN_OUTCOME' && c75.ok && !c75.value.replayed && linkedExact(c75.value.evidence, AF) &&
      same(counts75['before the envelope'], before75) && same(counts75['before the commit'], before75) && same(counts75['after the commit'], plus(before75, 1)) && same(await envelopesOf(AF.submissionId).then((ids) => ids.includes(c75.ok ? c75.value.evidence.envelopeId : '')), true),
    `a connection lost ${Object.entries(answers75).map(([when, r]) => `${when}: ${verdict(r)}`).join('; ')}; each time one transaction, then the exact message and digest are looked up and nothing is inserted again; exactly one envelope exists`,
  )
  const faulted = async (name: string, at: string, error: () => Error) => {
    const before = await remitCounts()
    const once = failOnce(probe(at), error())
    const starts = countAt(probe('pre_read'))
    const r1 = await stageHere(AF, name)
    clearConcurrencyProbes()
    const mid = await remitCounts()
    const every = failEveryTime(probe(at), error)
    const everyStart = countAt(probe('pre_read'))
    const r2 = await stageHere(AF, `${name}-ALWAYS`)
    clearConcurrencyProbes()
    const ok = once.reached === 1 && starts.reached === 2 && r1.ok && !r1.value.replayed && same(mid, plus(before, 1)) && every.reached === 3 && everyStart.reached === 3 && refusedAs(r2, 'CLAIMS_REMITTANCE_CONFLICT') && !r2.ok && r2.check === 'RETRIES' && same(await remitCounts(), mid)
    return { ok, text: `${starts.reached} pre-reads then ${verdict(r1)}; every time: ${everyStart.reached} pre-reads then ${verdict(r2)}` }
  }
  const faults76 = {
    P2034: await faulted('T076-A', 'interpretation_inserted', () => new Prisma.PrismaClientKnownRequestError('Transaction failed due to a write conflict or a deadlock', { code: 'P2034', clientVersion: 'synthetic' })),
    '40001': await faulted('T076-B', 'envelope_inserted', () => new Error('could not serialize access due to concurrent update (40001)')),
    '40P01': await faulted('T076-C', 'audited', () => new Error('deadlock detected (40P01)')),
    'a 40001 at COMMIT': await faulted('T076-D', 'audited', () => new DriverAdapterError({ kind: 'TransactionWriteConflict' } as never)),
  }
  // An owner's event of AH, inserted and journaled but not yet committed, holds the Claim row; a stage that starts then
  // waits on the ordinary login, with no write transaction of its own, and decides after the owner's commit.
  type Session = { role: string; intx: boolean; waiting: boolean }
  const behindOwner = async (name: string, ownerProbe: string, ownerWork: () => Promise<{ ok: boolean }>) => {
    const hold = holdAt(ownerProbe)
    const owner = ownerWork()
    await hold.arrived
    const staged = stageHere(AH, name)
    let sessions: Session[] = []
    const waited = await waitFor(async () => {
      sessions = await prisma.$queryRawUnsafe<Session[]>(`SELECT usename::text AS role, xact_start IS NOT NULL AS intx, coalesce(wait_event_type = 'Lock', false) AS waiting FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`)
      return sessions.some((s) => s.waiting)
    }, 15_000)
    const answeredEarly = await Promise.race([staged.then(() => true), pause(50).then(() => false)])
    hold.release()
    const committed = await owner
    const answer = await staged
    clearConcurrencyProbes()
    const envelopeId = answer.ok ? answer.value.evidence.envelopeId : MISSING
    const waiters = sessions.filter((s) => s.waiting).map((s) => s.role)
    const writers = sessions.filter((s) => s.role === REMITTANCE_WRITER_ROLE && s.intx).length
    const complete = answer.ok && (await checkpointOf(envelopeId)) === (await independentCheckpoint(envelopeId, AH.attemptId))
    return { ok: waited && !answeredEarly && committed.ok && answer.ok && complete && writers === 0 && waiters.length === 1 && waiters[0] !== REMITTANCE_WRITER_ROLE, answer, waiters, writers }
  }
  const begin77 = await ownerAct("AH's BEGIN_INVOCATION", () => behindOwner('T077', 'claimsTransport.audited', () => invokeSyntheticAttempt(AH.attemptId, { priorEventId: AH.view.lastEventId, fixtureId: ABORT_AFTER_BEGIN }, TA.id)))
  const hold76 = await ownerAct("AH's A9.5 hold", () => behindOwner('T076', 'claimsOutbox.audited', () => recordOutboxEvent(AH.intentId, { priorEventId: AH.intentEventId, eventCode: 'PLACE_INTERNAL_HOLD', reasonCode: 'CORRECTION_REVIEW' }, OR.id)))
  const intent76 = await withReadSnapshot(undefined, (tx) => getOutboxIntentOf(AH.intentId, tx))
  check(
    'T076',
    'DB conflict retries from fresh snapshot',
    Object.values(faults76).every((f) => f.ok) && /MAX_ATTEMPTS = 3/.test(serviceCode) && hold76.ok && hold76.answer.ok && linkedExact(hold76.answer.value.evidence, AH) && intent76.ok && intent76.value.lastSequence === 2,
    `${Object.entries(faults76).map(([k, f]) => `${k}: ${f.text}`).join('; ')}; a stage begun while an A9.5 hold of the same Claim was not yet committed decided on a new snapshot, and its checkpoint is the complete state after that hold (${verdict(hold76.answer)})`,
  )
  check(
    'T077',
    'NOWAIT contention waited outside transaction',
    begin77.ok && begin77.answer.ok && linkedExact(begin77.answer.value.evidence, AH) && /FOR UPDATE NOWAIT/.test(migrationCode) && /LOCK_WAIT_BUDGET_MS = 30_000/.test(serviceCode),
    `while an uncommitted A9.6 BEGIN held the Claim row, the stage waited on the ordinary login (${begin77.waiters.join(', ')}) with ${begin77.writers} write transactions of its own open; after the commit it read again, saw the begun attempt and linked it (${verdict(begin77.answer)}), with one complete state in its checkpoint`,
  )
  const begins78 = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT coalesce(max(c), 0)::int AS n FROM (SELECT count(*) AS c FROM ${TEVENTS} WHERE event_code = 'BEGIN_INVOCATION' GROUP BY attempt_id) x`))[0].n
  const outside78 = connectionHosts.filter((h) => !isLoopback(h))
  const background78 = moduleProduction.code.match(/setInterval|setImmediate|new Worker|cron|schedule\(|\bfetch\(|XMLHttpRequest|WebSocket|createServer|\.listen\(|EventEmitter|process\.on\(|\bqueueMicrotask\b/gi) ?? []
  const timers78 = [...moduleProduction.code.matchAll(/setTimeout\([^\n]*/g)]
  check(
    'T078',
    'No A9.6 invocation repeated',
    (await ownersStill()) && begins78 === 1 && !/prepareSyntheticAttempt|invokeSyntheticAttempt|transport\.port|insertTransportEvent|transportWriter/.test(moduleProduction.code) && outside78.length === 0 && connectionHosts.length > 0 && background78.length === 0 && timers78.length === 1 &&
      /jitter = \(\) => new Promise\(\(resolve\) => setTimeout\(resolve, 5 \+/.test(serviceCode),
    `after every stage, replay, retry and lost commit no attempt has more than ${begins78} BEGIN_INVOCATION, and the A9.5, A9.6 and A9.8 rows changed only through this suite's ${ownerActs.length} named owner actions${ownerDrift.length ? ` — DRIFT: ${ownerDrift.join(', ')}` : ''}; the module calls no preparation or invocation and starts no request, worker or schedule (its one timer is the 5–25 ms pause between two tries); all ${connectionHosts.length} connections of this process went to loopback hosts`,
  )
  const evidence79 = await evidenceIntact()
  check('T079', 'No A9.7 normalized evidence mutated', evidence79.ok && evidence79.rows > 0 && !moduleProduction.code.includes('claims_exchange_inbound') && !moduleProduction.code.includes('claimsExchangeInbound'), `all ${evidence79.rows} A9.7 records are exactly as when they were recorded; the module names neither A9.7 table`)
  warningPhase = 'A9.9 recovery'
  const before80 = await remitDigest()
  const read80 = await get(evidencePath(M.envelopeId))
  outageWindow = true
  const hold80 = holdAt(probe('facility_locked'))
  const staging80 = stageHere(AF, 'T080').then(
    (r) => verdict(r),
    (e) => `THREW ${String((e as Error)?.message ?? e).slice(0, 120)}`,
  )
  await hold80.arrived
  const stopped = spawnSync('docker', ['stop', dbContainer], { encoding: 'utf8' }).status === 0
  const downReady = await waitFor(async () => (await ready()) === 503, 30_000)
  hold80.release()
  const answer80 = await staging80
  clearConcurrencyProbes()
  // The same outage inside this process, for the write and the three reads, each on a connection that is refused.
  const downHere = [await stageHere(AF, 'T080'), await getRemittanceEvidence(M.envelopeId), await getRemittanceHandoff(M.envelopeId), await listRemittanceEvidence(AM.submissionId, undefined)].map((r) => (r.ok ? 'ANSWERED' : r.code))
  const down80 = [await get(evidencePath(M.envelopeId)), await get(handoffPath(M.envelopeId)), await get(listPath(AM.submissionId)), await post(stagePath(AF.submissionId), bodyOf('S01-LINKED', msg('T080'), AF.attemptId), SA.who)]
  const downHealth = await health()
  const started = spawnSync('docker', ['start', dbContainer], { encoding: 'utf8' }).status === 0
  const recovered = await waitFor(async () => (await ready()) === 200, 90_000)
  await waitFor(databaseUp, 60_000)
  // The writer clients' idle connections died with the database: new ones are made on the next use.
  await Promise.all([disconnectRemittanceWriter(), disconnectInboundWriter(), disconnectTransportWriter(), disconnectOutboxWriter()])
  outageWindow = false
  const after80 = await remitDigest()
  const again80 = await stageHttp(AF, 'S01-LINKED', msg('T080'), AF.attemptId)
  const reread80 = await get(evidencePath(M.envelopeId))
  check(
    'T080',
    'DB failure produces operational error',
    stopped && downReady && downHealth === 200 && /^CLAIMS_REMITTANCE_(UNAVAILABLE|CONFLICT)/.test(answer80) && downHere.every((code) => code === 'CLAIMS_REMITTANCE_UNAVAILABLE') && down80.every((r) => r.status >= 500 && r.status < 600 && !rawError(r.body) && !r.body?.envelopeId && !r.body?.items && !('handoff' in (r.body ?? {}))) &&
      started && recovered && same(after80, before80) && linkedExact(again80.body, AF) && stable(reread80.body) === stable(read80.body),
    `the database was stopped while a record was being written: the answer was ${answer80}; during the outage the write and the three reads answered ${[...new Set(downHere)].join(', ')} in this process and ${down80.map((r) => r.status).join('/')} over HTTP, with no evidence and no database text; restored, nothing had been written, the same message was then recorded once (${httpVerdict(again80)}) and AM's record reads as before`,
  )
  warningPhase = 'A9.9 operations'

  // ---------------------------------------------------------------- 09: access and privacy (T081–T090)
  section('09 Access and privacy: sign-in first, one identical 404, the stage and read permissions apart, no identity from the client, metadata-only answers, nothing of a fixture or a credential in the logs, no global route, a strict body')
  const before81 = await remitDigest()
  const FOUR = (submissionId: string, envelopeId: string): [string, string, unknown?][] => [
    ['POST', stagePath(submissionId), bodyOf('S01-LINKED', msg('T081'), AM.attemptId)], ['GET', listPath(submissionId)], ['GET', evidencePath(envelopeId)], ['GET', handoffPath(envelopeId)],
  ]
  const fourAs = async (who: Who, submissionId: string, envelopeId: string) => {
    const out: { status: number; body: any }[] = []
    for (const [method, path, body] of FOUR(submissionId, envelopeId)) out.push(await api(method, path, body, who))
    return out
  }
  const unsigned81 = [...(await fourAs(anonymous, AM.submissionId, M.envelopeId)), ...(await fourAs(anonymous, MISSING, MISSING)), ...(await fourAs(anonymous, 'not-a-uuid', 'not-a-uuid')), ...(await fourAs(as('better-auth.session_token=forged'), AM.submissionId, M.envelopeId))]
  check(
    'T081',
    'Unauthenticated call returns 401',
    unsigned81.length === 16 && unsigned81.every((r) => r.status === 401 && errorCode(r.body) === 'UNAUTHENTICATED') && new Set(unsigned81.map((r) => strip(r.body))).size === 1 && same(await remitDigest(), before81),
    `without a session, and with a forged one, all four routes answer the same 401 for an existing, a missing and a malformed resource (${unsigned81.length} calls); nothing was recorded`,
  )
  const own404 = await fourAs(SA.who, MISSING, MISSING)
  const foreign404 = [...(await fourAs(SA.who, BO.submissionId, tenant31.body.envelopeId)), ...(await fourAs(O.who, AM.submissionId, M.envelopeId))]
  const malformed82 = await fourAs(SA.who, 'not-a-uuid', 'not-a-uuid')
  check(
    'T082',
    'Foreign/missing exact resource both 404',
    [...own404, ...foreign404].every((r) => r.status === 404 && errorCode(r.body) === 'NOT_FOUND') && new Set([...own404, ...foreign404].map((r) => strip(r.body))).size === 1 && malformed82.every((r) => httpRefused(r, 400, 'VALIDATION_ERROR')) && same(await remitDigest(), before81),
    `a missing resource and one of the other tenant, tried in both directions, give one identical 404 on all four routes, apart from the request id (${own404.length + foreign404.length} calls); a path that is no identifier answers 400 before any lookup; nothing was recorded`,
  )
  await grantPartial([READ_PERMISSION])
  const readOnly83 = await fourAs(PT.who, AM.submissionId, M.envelopeId)
  const wrongBody83 = await post(stagePath(AM.submissionId), { nonsense: true }, PT.who)
  const noRole83 = await fourAs(NR.who, AM.submissionId, M.envelopeId)
  const denied = (r: { status: number; body: any }) => r.status === 403 && errorCode(r.body) === 'FORBIDDEN' && !rawError(r.body)
  check(
    'T083',
    'Missing stage grant => 403',
    denied(readOnly83[0]) && denied(wrongBody83) && denied(noRole83[0]) && readOnly83.slice(1).every((r) => r.status === 200) && same(await remitDigest(), before81),
    `a member who holds only ${READ_PERMISSION} reads all three views but may not stage (403, also with a malformed body), and a member without a role neither; nothing was recorded`,
  )
  await grantPartial([STAGE_PERMISSION])
  const stageOnly84 = await fourAs(PT.who, AM.submissionId, M.envelopeId)
  check(
    'T084',
    'Missing read grant => 403',
    stageOnly84.slice(1).every(denied) && noRole83.slice(1).every(denied) && stageOnly84[0].status === 201 && linkedExact(stageOnly84[0].body, AM),
    `a member who holds only ${STAGE_PERMISSION} may stage (${httpVerdict(stageOnly84[0])}) but every read answers 403, as it does for a member without a role`,
  )
  const before85 = await remitDigest()
  const viewer85 = await fourAs(V.who, AM.submissionId, M.envelopeId)
  const grants85 = await prisma.$queryRawUnsafe<{ r: string; p: string }[]>(
    `SELECT r.code AS r, p.code AS p FROM roles r JOIN role_permissions rp ON rp.role_id = r.id JOIN permissions p ON p.id = rp.permission_id WHERE p.code LIKE 'remittanceEvidence.%' AND r.id <> $1::uuid ORDER BY 1, 2`,
    partialRole.id,
  )
  check(
    'T085',
    'Viewer cannot stage synthetic fixture',
    denied(viewer85[0]) && viewer85.slice(1).every((r) => r.status === 200) && same(grants85.map((g) => `${g.r}:${g.p}`), ['ORG_ADMIN:remittanceEvidence.read', 'ORG_ADMIN:remittanceEvidence.stage', 'ORG_VIEWER:remittanceEvidence.read']) && same(await remitDigest(), before85),
    `a Viewer reads the three views and is refused the staging with 403; the grants are exactly ${grants85.map((g) => `${g.r} ${g.p}`).join(', ')}`,
  )
  const lawful86 = bodyOf('S01-LINKED', msg('T086'), AF.attemptId)
  const injected86: Record<string, unknown> = {
    organizationId: otherOrg, actorUserId: O.id, actorMembershipId: O.membershipId, facilityId: F2.id, submissionId: AM.submissionId, recordedAt: '2020-01-01T00:00:00Z', bindingStatus: 'SYNTHETIC_LINKED_ONLY', sourceSha256: 'a'.repeat(64), syntheticAmount: '1.00',
  }
  const answers86 = []
  for (const [name, value] of Object.entries(injected86)) answers86.push(await post(stagePath(AF.submissionId), { ...lawful86, [name]: value }, SA.who))
  answers86.push(await post(`${stagePath(AF.submissionId)}?organizationId=${otherOrg}`, lawful86, SA.who))
  const refused86 = same(await remitDigest(), before85)
  const spoofing: Who = (init: RequestInit = {}) => SA.who({ ...init, headers: { ...init.headers, 'x-organization-id': otherOrg, 'x-user-id': O.id, 'x-membership-id': O.membershipId, 'x-forwarded-user': O.email } })
  const spoofed86 = await stageHttp(AF, 'S01-LINKED', msg('T086'), AF.attemptId, spoofing)
  const row86 = (await storedOf(spoofed86.body.envelopeId)).e
  const actors86 = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${ENVS} e WHERE NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.id = e.actor_membership_id AND m.user_id = e.actor_user_id AND m.organization_id = e.organization_id)`))[0].n
  check(
    'T086',
    'No client org or actor injection',
    answers86.every((r) => httpRefused(r, 400, 'VALIDATION_ERROR')) && refused86 && spoofed86.status === 201 && row86.organization_id === org && row86.actor_user_id === SA.id && row86.actor_membership_id === SA.membershipId && actors86 === 0 && refusedAs(removed61, 'FORBIDDEN'),
    `${answers86.length} requests that name an organization, actor, facility, submission, time, result, digest or amount answer 400; identity headers of another user are ignored, and the record carries the signed-in member and the submission's own organization; ${actors86} envelopes name a membership that is not their actor's`,
  )
  const inventory87 = await get(listPath(AF.submissionId))
  const answersText = JSON.stringify(remitBodies.filter((b) => b.status < 300).map((b) => b.body))
  const personal87 = [`${runId}-H-P`, `${runId}-W-P`, `${runId} clinician`, `${runId} payer`, `${runId} contract`, '1990-01-01', SERVICE_DATE, HOME.patientId, HOME.payerId, HOME.clinicianId, ...issuedReferences, SA.email, SA.id, SA.membershipId]
  const bytes87 = recordedHere.slice(0, 5).flatMap((r) => {
    const [, , lines, currency, version] = PACKAGE.templates.find(([id]) => id === r.fixtureId) as (typeof PACKAGE.templates)[number]
    const raw = Buffer.from(textOf(lines, currency, version, r))
    return [raw.toString('base64').slice(0, 40), raw.toString('hex').slice(0, 40)]
  })
  const BANKING = /iban|account|bank|card|swift|routing|member(?!ship)|patient|payerId|diagnos|phone|email|birth/i
  check(
    'T087',
    'No raw bytes, bank info or member PHI in DTO',
    same(Object.keys(inventory87.body), ['submissionId', 'items', 'nextCursor']) && answered().every(viewExact) && handoffsAnswered().every((h) => same(Object.keys(h), PACKAGE.handoffKeys)) && ![...PACKAGE.viewKeys, ...PACKAGE.handoffKeys].some((k) => BANKING.test(k)) &&
      personal87.every((t) => !answersText.includes(t)) && bytes87.every((t) => !answersText.includes(t)) && leaksFixture(answersText).length === 0,
    `all ${answered().length} views and ${handoffsAnswered().length} handoffs of this run have exactly the approved keys; no answer holds a patient, clinician, payer, contract, date of birth or service date, actor, endpoint or evidence reference, amount, currency or line, nor the source bytes in base64 or hexadecimal`,
  )
  const log88 = serverLogText()
  const passwordOf = (value: string | undefined) => (value ? decodeURIComponent(new URL(value).password) : '')
  const secrets88 = [passwordOf(process.env.CLAIMS_REMITTANCE_DATABASE_URL), process.env.BETTER_AUTH_SECRET ?? '', ...[SA, SB, V, O].map((m) => decodeURIComponent(m.cookie.split('=').slice(1).join('=')).split(';')[0])].filter((s) => s.length >= 12)
  const stored88 = await everythingStored()
  check(
    'T088',
    'No raw fixture or token in logs',
    serverLogPath !== null && log88.length > 0 && leaksFixture(log88).length === 0 && secrets88.length >= 5 && secrets88.every((s) => !log88.includes(s) && !stored88.includes(s)) && leaksFixture(stored88).length === 0 && !/console\.|process\.stdout|logger/.test(moduleProduction.code),
    `the server log of this run ${serverLogPath === null ? '(NOT FOUND)' : `(${log88.length} characters)`} and every A9.9 row and journal entry hold no fixture text, marker amount, line or currency, and none of ${secrets88.length} session tokens and secrets; the module writes to no log`,
  )
  const global89: [string, string][] = [
    ['GET', '/api/remittance-evidence'], ['GET', '/api/remittance-evidence?limit=10'], ['GET', '/api/remittances'], ['GET', `/api/organizations/${org}/remittance-evidence`], ['GET', `/api/facilities/${FS.id}/remittance-evidence`], ['GET', `/api/claims/${AM.claimId}/remittance-evidence`],
    ['GET', `/api/claim-transport-attempts/${AM.attemptId}/remittance-evidence`], ['POST', '/api/remittance-evidence'], ['POST', '/api/remittance-evidence/import'], ['POST', '/api/remittance-evidence/upload'], ['POST', '/api/webhooks/remittance'], ['PUT', evidencePath(M.envelopeId)],
    ['PATCH', evidencePath(M.envelopeId)], ['DELETE', evidencePath(M.envelopeId)], ['POST', `${evidencePath(M.envelopeId)}/post`], ['POST', handoffPath(M.envelopeId)], ['PUT', listPath(AM.submissionId)], ['DELETE', listPath(AM.submissionId)],
  ]
  const before89 = await remitDigest()
  const answers89 = []
  for (const [method, path] of global89) answers89.push(await api(method, path, method === 'GET' ? undefined : {}, SA.who))
  const large89 = await get(`${listPath(AF.submissionId)}?limit=101`)
  check(
    'T089',
    'No global/unbounded read endpoint',
    answers89.every((r) => r.status === 404) && same(routesDeclared, PACKAGE.routes) && httpRefused(large89, 400, 'VALIDATION_ERROR') && inventory87.body.items.length <= 50 && same(await remitDigest(), before89),
    `${global89.length} organization-wide, facility-wide, Claim-wide, import, upload, webhook, posting and changing paths answer 404; the module declares exactly ${routesDeclared.join('; ')}; a page holds 50 records unless 1 to 100 are asked for, and 101 is refused`,
  )
  const bodies90: unknown[] = [
    { ...lawful86, note: 'x' }, { ...lawful86, fixtureId: undefined }, { ...lawful86, messageId: undefined }, { ...lawful86, attemptId: undefined }, { ...lawful86, attemptId: AF.attemptId.toUpperCase() === AF.attemptId ? 'x' : AF.attemptId.toUpperCase() }, { ...lawful86, attemptId: null }, { ...lawful86, attemptId: 'not-a-uuid' },
    { ...lawful86, attemptId: ` ${AF.attemptId}` }, { ...lawful86, fixtureId: 5 }, { ...lawful86, fixtureId: ['S01-LINKED'] }, { ...lawful86, fixtureId: ' S01-LINKED' }, { ...lawful86, messageId: { id: msg('T090') } }, [lawful86], [], {},
    { fixture_id: 'S01-LINKED', message_id: msg('T090'), attempt_id: AF.attemptId }, { ...lawful86, fixture: sampleOf() },
  ]
  const answers90 = []
  for (const body of bodies90) answers90.push(await post(stagePath(AF.submissionId), body, SA.who))
  answers90.push(await post(stagePath(AF.submissionId), undefined, SA.who))
  // A body that is not a JSON object or list at all never reaches the route: the API's own parser refuses it.
  const scalars90 = [await post(stagePath(AF.submissionId), 'S01-LINKED', SA.who), await post(stagePath(AF.submissionId), null, SA.who)]
  const reads90 = [await get(`${evidencePath(M.envelopeId)}?raw=true`), await get(`${handoffPath(M.envelopeId)}?format=x`)]
  check(
    'T090',
    'Strict request extra fields => 400',
    [...answers90, ...reads90].every((r) => r.status === 400 && errorCode(r.body) === 'VALIDATION_ERROR' && !rawError(r.body)) && scalars90.every((r) => r.status === 400 && errorCode(r.body) === 'INVALID_JSON') && same(await remitDigest(), before89),
    `${answers90.length + scalars90.length} bodies with an extra, missing, renamed, padded, re-cased or wrongly typed field, or no object at all, and ${reads90.length} reads with a query parameter answer 400; nothing was recorded`,
  )

  // ---------------------------------------------------------------- 10: the A7 handoff (T091–T100)
  section('10 A7 handoff: internal synthetic, reference only, a stable reference A7.1 could accept, the exact submission, nothing registered, classified or marked ready in A7, no payer outcome')
  const everyId = (await prisma.$queryRawUnsafe<{ id: string; s: string; sha: string; h: string | null; b: string }[]>(
    `SELECT e.id::text AS id, e.submission_id::text AS s, e.source_sha256::text AS sha, n.handoff_reference AS h, n.binding_status AS b FROM ${ENVS} e JOIN ${INTERPS} n ON n.envelope_id = e.id WHERE e.organization_id = $1::uuid AND e.submission_id = ANY($2::uuid[]) ORDER BY e.recorded_at, e.id`,
    org,
    frozenIds,
  ))
  const handoffOfId = new Map<string, any>()
  for (const row of everyId) handoffOfId.set(row.id, await get(handoffPath(row.id)))
  const linkedRows = everyId.filter((r) => r.b === 'SYNTHETIC_LINKED_ONLY')
  const linkedHandoffs = linkedRows.map((r) => ({ row: r, h: handoffOfId.get(r.id)?.body?.handoff }))
  const allHandoffs = [...handoffsAnswered(), ...linkedHandoffs.map((x) => x.h)]
  check(
    'T091',
    'Handoff sourceKind INTERNAL_SYNTHETIC only',
    linkedRows.length > 20 && [...handoffOfId.values()].every((r) => r.status === 200 && same(Object.keys(r.body), ['handoff'])) && allHandoffs.every((h) => h?.sourceKind === 'INTERNAL_SYNTHETIC') && SOURCE_KIND === 'INTERNAL_SYNTHETIC' && !/EXTERNAL_VERIFIED|PROVIDER_ORIGIN/.test(moduleProduction.code),
    `the handoff route was read for all ${everyId.length} records of this run's submissions; every one of the ${linkedRows.length} handoffs is INTERNAL_SYNTHETIC, and the module knows no other source kind`,
  )
  check(
    'T092',
    'Handoff reference fits A7.1 regex',
    allHandoffs.every((h) => SOURCE_REFERENCE_PATTERN.test(h.sourceReference) && /^SYNREM\.[0-9A-F]{32}$/.test(h.sourceReference)),
    `all ${new Set(allHandoffs.map((h) => h.sourceReference)).size} distinct references match A7.1's own pattern ${String(SOURCE_REFERENCE_PATTERN)}, imported from the merged A7.1 module, and the stricter SYNREM form`,
  )
  const again93 = [await get(handoffPath(M.envelopeId)), await get(handoffPath(M.envelopeId), V.who), await get(evidencePath(M.envelopeId))]
  check(
    'T093',
    'Reference stable from source SHA-256',
    linkedHandoffs.every(({ row, h }) => h.sourceReference === `SYNREM.${row.sha.slice(0, 32).toUpperCase()}` && h.sourceReference === row.h) && new Set(linkedRows.map((r) => r.h)).size === new Set(linkedRows.map((r) => r.sha)).size && sourceReferenceOf(M.sourceSha256) === M.handoff.sourceReference &&
      stable(again93[0].body) === stable(again93[1].body) && stable(again93[2].body.handoff) === stable(again93[0].body.handoff) && stable(again93[0].body.handoff) === stable(M.handoff),
    `every reference is SYNREM. and the first 32 digits of its envelope's own source digest, in upper case; it is the same in the first answer, in every later read and for every reader, and different digests give different references`,
  )
  check('T094', 'Exact submission ID in reference', linkedHandoffs.every(({ row, h }) => h.claimSubmissionId === row.s) && M.handoff.claimSubmissionId === AM.submissionId, `each of the ${linkedRows.length} handoffs names exactly the submission stored in its own envelope, never a Claim or another freeze`)
  check(
    'T095',
    'A9-REMIT-HANDOFF-1 exact literal',
    HANDOFF_CONTRACT === 'A9-REMIT-HANDOFF-1' && allHandoffs.every((h) => h.contractVersion === 'A9-REMIT-HANDOFF-1' && same(Object.keys(h), PACKAGE.handoffKeys)),
    `every handoff carries the exact literal and exactly the ${PACKAGE.handoffKeys.length} approved keys`,
  )
  check('T096', 'REFERENCE_ONLY in every linked handoff', allHandoffs.every((h) => h.status === 'REFERENCE_ONLY' && h.recordableByA99 === false && h.externalVerified === false), `status REFERENCE_ONLY, recordableByA99 false and externalVerified false in all ${allHandoffs.length} handoffs answered`)
  // Whether an A7 table names a reference, an envelope or a submission of this run in any column.
  const mentionedIn = async (table: string) => {
    const [row] = await prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM "${table}" t WHERE t::text LIKE '%SYNREM.%' OR EXISTS (SELECT 1 FROM unnest($1::text[]) x WHERE position(x in t::text) > 0)`,
      [...frozenIds, ...everyId.map((r) => r.id)],
    )
    return row.n
  }
  const a7Now = await tableDigest(A7_TABLES)
  const untouchedA7 = async (tables: string[]) => {
    let n = 0
    for (const table of tables) n += await mentionedIn(table)
    return { ok: n === 0 && tables.every((t) => a7Now[t] === a7AtSetup[t]), n }
  }
  const source97 = await untouchedA7(['revenue_source_evidence'])
  const verified97 = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM revenue_source_evidence t WHERE t::text LIKE '%EXTERNAL_VERIFIED%' AND "${tsColumns.get('revenue_source_evidence') ?? 'recorded_at'}" >= $1::timestamptz`, cutoff))[0].n
  check('T097', 'No EXTERNAL_VERIFIED A7.1 row', source97.ok && verified97 === 0, `A7.1's table hashes as before the first staging; ${source97.n} of its rows name a submission, an envelope or a reference of this run, and no row recorded since this suite started claims EXTERNAL_VERIFIED (${verified97})`)
  const class98 = await untouchedA7(['source_evidence_classifications'])
  check('T098', 'No A7.2 classification write', class98.ok && isDenied(a7Writes[A7_TABLES.indexOf('source_evidence_classifications')]), `A7.2's table hashes as before the first staging and names nothing of this run (${class98.n} rows); the writer login may not insert into it`)
  const ready99 = await untouchedA7(['evidence_gate_results', 'evidence_case_snapshots', 'evidence_case_entries', 'evidence_prereq_results'])
  check('T099', 'No A7.3 readiness write', ready99.ok && isDenied(a7Writes[A7_TABLES.indexOf('evidence_gate_results')]), `the A7.3 gate table and the later A7 case and prerequisite tables hash as before the first staging and name nothing of this run (${ready99.n} rows); the writer login may not insert into them`)
  const OUTCOME = /paid|den(y|ied|ial)|approved|accepted|rejected|settled|remitted|adjudicated|allowed|balance|amount|\bpayer/i
  check(
    'T100',
    'No payer-paid/denied status in handoff',
    allHandoffs.every((h) => !OUTCOME.test(JSON.stringify(h))),
    `no key or value of any handoff names a payment, denial, acceptance, settlement, adjudication, balance or amount`,
  )

  // ---------------------------------------------------------------- 11: snapshot and late evidence (T101–T110)
  section('11 Snapshot and late evidence: every read in one READ ONLY repeatable-read snapshot, exact scope, a bounded ordered inventory, database time, later acknowledgements, corrections and case events that change no record, no journal entry on a read, a corrupt history refused')
  // While a read runs in this process, the transaction it opens is observed from inside.
  const observing = async <T>(work: () => Promise<T>, wrap: (run: (tx: DbClient) => Promise<unknown>, tx: DbClient) => Promise<unknown>): Promise<T> => {
    const target = prisma as unknown as { $transaction: (...args: unknown[]) => Promise<unknown> }
    const real = target.$transaction
    target.$transaction = (...args: unknown[]) => {
      const [run, options] = args as [(tx: DbClient) => Promise<unknown>, unknown]
      return real.call(prisma, async (tx: DbClient) => wrap(run, tx), options)
    }
    try {
      return await work()
    } finally {
      target.$transaction = real
    }
  }
  const modes101: { r: string; i: string }[] = []
  const observed101 = []
  for (const read of [() => getRemittanceEvidence(M.envelopeId), () => getRemittanceHandoff(M.envelopeId), () => listRemittanceEvidence(AF.submissionId, undefined)] as (() => Promise<{ ok: boolean }>)[])
    observed101.push(
      await observing(read, async (run, tx) => {
        const result = await run(tx)
        modes101.push(...(await tx.$queryRawUnsafe<{ r: string; i: string }[]>(`SELECT current_setting('transaction_read_only') AS r, current_setting('transaction_isolation') AS i`)))
        return result
      }),
    )
  check(
    'T101',
    'GET runs read-only repeatable-read',
    observed101.every((r) => r.ok) && modes101.length === 3 && modes101.every((m) => m.r === 'on' && m.i === 'repeatable read'),
    `each of the three reads opened exactly one transaction, observed from inside as ${[...new Set(modes101.map((m) => `read only ${m.r}, ${m.i}`))].join(' | ')}`,
  )
  const second102 = await get(evidencePath(second24.body.envelopeId))
  const lists102 = await Promise.all([AM, AF, AS, AK, AP].map(async (a) => ({ a, r: await get(`${listPath(a.submissionId)}?limit=100`) })))
  const ids102 = await Promise.all(lists102.map(({ a }) => envelopesOf(a.submissionId)))
  check(
    'T102',
    'GET envelope/interpretation exactly scoped',
    stable((await get(evidencePath(M.envelopeId))).body) === stable(M) && stable(second102.body) === stable(second24.body) && lists102.every(({ a, r }, i) => r.status === 200 && r.body.submissionId === a.submissionId && r.body.items.every((v: any) => v.submissionId === a.submissionId) && same(r.body.items.map((v: any) => v.envelopeId), ids102[i].slice(0, 100))) &&
      foreign404.every((r) => r.status === 404) && noRole83.slice(1).every(denied),
    `each envelope answers its own record exactly as first recorded; the inventories of ${lists102.length} submissions hold only their own envelopes (${lists102.map(({ r }) => r.body.items.length).join(', ')}); another tenant gets a 404 and a member without the permission a 403`,
  )
  const order103 = await envelopesOf(AF.submissionId)
  const walk = async (limit: number) => {
    const ids: string[] = []
    const sizes: number[] = []
    let after: string | null = null
    do {
      const r: { status: number; body: any } = await get(`${listPath(AF.submissionId)}?limit=${limit}${after === null ? '' : `&after=${encodeURIComponent(after)}`}`)
      if (r.status !== 200) return { ids: [`HTTP ${r.status}`], sizes }
      ids.push(...r.body.items.map((i: any) => i.envelopeId))
      sizes.push(r.body.items.length)
      after = r.body.nextCursor
    } while (after !== null && sizes.length < 500)
    return { ids, sizes }
  }
  const walks103 = [await walk(5), await walk(1), await walk(100)]
  const bad103 = []
  for (const q of ['limit=0', 'limit=101', 'limit=-1', 'limit=1.5', 'limit=01', 'limit=abc', 'limit=', 'after=xyz', 'after=', 'limit=1&limit=2', 'submissionId=x', 'status=QUARANTINED']) bad103.push(await get(`${listPath(AF.submissionId)}?${q}`))
  check(
    'T103',
    'Submission inventory bounded and ordered',
    order103.length > 20 && walks103.every((w) => same(w.ids, order103)) && walks103[0].sizes.slice(0, -1).every((n) => n === 5) && walks103[1].sizes.every((n) => n === 1) && bad103.every((r) => httpRefused(r, 400, 'VALIDATION_ERROR')),
    `AF's ${order103.length} records come in the one order (recorded_at, id) whether read 5, 1 or 100 at a time, each once; ${bad103.length} limits outside 1–100, malformed cursors, repeated or unknown parameters answer 400, never a clamped page`,
  )
  const clock = async () => (await prisma.$queryRaw<{ t: Date }[]>`SELECT clock_timestamp() AS t`)[0].t.getTime()
  const from104 = await clock()
  const timed104 = await stageHttp(AF, 'S01-LINKED', msg('T104'), AF.attemptId)
  const to104 = await clock()
  const at104 = Date.parse(timed104.body.recordedAt)
  const stored104 = await storedOf(timed104.body.envelopeId)
  check(
    'T104',
    'DB recordedAt differs from fixture time meaning',
    timed104.status === 201 && at104 >= from104 - 1 && at104 <= to104 + 1 && Date.parse(stored104.e.recorded_at) === at104 && stored104.n[0].recorded_at === stored104.e.recorded_at && !/date|time|period|\bat"/i.test(sampleOf()) && ![...PACKAGE.viewKeys, ...PACKAGE.envelopeColumns].some((k) => /paid|service_?date|remit.*date|settle/i.test(k)),
    `recordedAt is the database's own transaction time of the insert, inside the ${to104 - from104} ms of this request and equal in the answer, the envelope and the interpretation; a fixture carries no date at all, so no payment or service date can be read from it`,
  )
  const main105 = (await storedOf(M.envelopeId)).h
  await bound('S01-RECEIPT', AM)
  await bound('S03-REJECT-BUSINESS', AM)
  const after105 = await get(evidencePath(M.envelopeId))
  const replay105 = await stageHttp(AM, 'S01-LINKED', msg('MAIN'), AM.attemptId)
  check(
    'T105',
    'Late ACK does not mutate remittance envelope',
    main105 === mainStored.h && (await storedOf(M.envelopeId)).h === mainStored.h && stable(after105.body) === stable(M) && replay105.status === 200 && stable(replay105.body) === stable(M),
    `after a late synthetic receipt and a late rejection were bound to AM's attempt, its envelope and interpretation hash as when they were recorded, and a read and an exact replay answer the first record`,
  )
  const after106 = await get(evidencePath(first29.body.envelopeId))
  const links106 = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM claim_correction_links t WHERE position($1 in t::text) > 0 AND position($2 in t::text) > 0`, AC.submissionId, correctedId))[0].n
  check(
    'T106',
    'Late correction retains exact original submission',
    links106 === 1 && (await storedOf(first29.body.envelopeId)).h === hash29 && stable(after106.body) === stable(first29.body) && after106.body.submissionId === AC.submissionId && (await envelopesOf(correctedId)).length === 0 && same((await envelopesOf(AC.submissionId)).length, 2),
    `AC's submission was corrected through A6.9 after its first record: that record still names the original submission and hashes as before, the one made during the correction names it too, and the corrected submission has none`,
  )
  const hashesAR = async () => Promise.all((await envelopesOf(AR.submissionId)).map(async (id) => (await storedOf(id)).h))
  const before107 = await hashesAR()
  await bound('S01-RECEIPT', AR)
  const reopened107 = await ownerAct("AR's case reopened on new evidence", async () => must('AR reopening', await post(`/api/claim-reconciliation-cases/${case30.caseId}/events`, { priorEventId: closed57.lastEventId, eventCode: 'REOPEN_NEW_EVIDENCE', reasonCode: null }, RA.who)))
  check(
    'T107',
    'A9.8 reopen never changes remittance row',
    reopened107.caseState === 'OPEN' && before107.length === 2 && same(await hashesAR(), before107) && stable((await get(evidencePath(staged30.body.envelopeId))).body) === stable(staged30.body),
    `AR's case was opened, closed unresolved and reopened on new evidence; its ${before107.length} remittance records, one from each of the first two states, hash and read exactly as when they were recorded`,
  )
  const unlinked108 = everyId.filter((r) => r.b !== 'SYNTHETIC_LINKED_ONLY')
  const views108 = []
  for (const r of unlinked108) views108.push(await get(evidencePath(r.id)))
  check(
    'T108',
    'Quarantined envelope has null A7 handoff',
    unlinked108.length >= 8 && unlinked108.every((r) => r.h === null && handoffOfId.get(r.id)?.status === 200 && same(handoffOfId.get(r.id)?.body, { handoff: null })) && views108.every((r) => r.status === 200 && r.body.handoff === null && r.body.attemptId === null),
    `all ${unlinked108.length} quarantined and unsupported records of this run have no stored reference, answer {"handoff":null} on the handoff route and carry neither an attempt nor a handoff in their view`,
  )
  const journalRows = async () => (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM audit_events`))[0].n
  const everything109 = [ENVS, INTERPS, ATTEMPTS, TEVENTS, INTENTS, OEVENTS, INBOUND, NORMS, CASES, CEVENTS, 'audit_events']
  const before109 = await tableDigest(everything109)
  const rows109 = await journalRows()
  const reads109 = []
  for (const who of [SA.who, V.who]) for (const path of [evidencePath(M.envelopeId), handoffPath(M.envelopeId), listPath(AM.submissionId), `${listPath(AF.submissionId)}?limit=2`]) reads109.push(await get(path, who))
  const journal109 = await prisma.$queryRawUnsafe<{ keys: string[]; ok: boolean }[]>(
    `SELECT (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(j.after_state::jsonb) k) AS keys,
            (e.id IS NOT NULL AND j.entity_type = 'CLAIMS_EXCHANGE_REMITTANCE_ENVELOPE' AND (j.before_state IS NULL OR j.before_state::text = 'null') AND j.organization_id = e.organization_id AND j.actor_user_id = e.actor_user_id AND j.after_state->>'envelopeId' = e.id::text
              AND j.after_state->>'submissionId' = e.submission_id::text AND (j.after_state->>'attemptId') IS NOT DISTINCT FROM e.attempt_id::text AND j.after_state->>'messageId' = e.source_message_id AND j.after_state->>'sourceSha256' = e.source_sha256::text
              AND j.after_state->>'sourceCheckpointSha256' = n.source_checkpoint_sha256::text AND j.after_state->>'bindingStatus' = n.binding_status AND (j.after_state->>'reasonCode') IS NOT DISTINCT FROM n.reason_code) AS ok
       FROM audit_events j LEFT JOIN ${ENVS} e ON e.id = j.entity_id LEFT JOIN ${INTERPS} n ON n.envelope_id = e.id WHERE j.action_code = $1`,
    AUDIT_ACTION,
  )
  check(
    'T109',
    'GET creates zero journal rows',
    reads109.every((r) => r.status === 200) && (await journalRows()) === rows109 && same(await tableDigest(everything109), before109) && journal109.every((j) => j.ok && sameSet(j.keys, PACKAGE.journalKeys)) && same(await orphans(), { e: 0, i: 0, j: 0 }),
    `${reads109.length} reads by two members added no journal entry and changed none of ${everything109.length} tables; the journal holds exactly one entry for each of the ${journal109.length} envelopes, with the ${PACKAGE.journalKeys.length} metadata keys equal to its rows`,
  )
  const before110 = await remitDigest()
  const source110 = sourceOf(AF.submissionId, 'T110', AF.attemptId)
  const histories110: Record<string, string> = {}
  for (const [owner, table, column, id] of [['A9.6', TEVENTS, 'attempt_id', AF.attemptId], ['A9.5', OEVENTS, 'intent_id', AF.intentId]] as const) {
    const drops = await dropChecks(table)
    const last = `${column} = $1::uuid AND sequence = (SELECT max(sequence) FROM ${table} WHERE ${column} = $1::uuid)`
    histories110[`${owner} gap`] = await judged([...drops, [`UPDATE ${table} SET sequence = sequence + 5 WHERE ${last}`, id]], frozenAF, source110)
    histories110[`${owner} predecessor`] = await judged([...drops, [`UPDATE ${table} SET prior_event_id = $2::uuid WHERE ${last}`, id, MISSING]], frozenAF, source110)
    histories110[`${owner} event code`] = await judged([...drops, [`UPDATE ${table} SET event_code = 'PAYER_ACCEPTED' WHERE ${last}`, id]], frozenAF, source110)
    histories110[`${owner} contract`] = await judged([...drops, [`UPDATE ${table} SET contract_version = 'A9-UNKNOWN-9' WHERE ${last}`, id]], frozenAF, source110)
    histories110[`${owner} no events`] = await judged([[`DELETE FROM ${table} WHERE ${column} = $1::uuid`, id]], frozenAF, source110)
  }
  histories110['A9.5 missing intent'] = await judged([[`DELETE FROM ${OEVENTS} WHERE intent_id = $1::uuid`, AF.intentId], [`DELETE FROM ${INTENTS} WHERE id = $1::uuid`, AF.intentId]], frozenAF, source110)
  const whole110 = await decide(frozenAF, source110)
  // The stored rows themselves: a read of AM's record in a transaction in which one value was planted, always rolled back.
  const readPlanted = async (statements: Array<[string, ...unknown[]]>) => {
    try {
      const r = await observing(
        () => getRemittanceEvidence(M.envelopeId),
        async (run, tx) => {
          await planting(tx, statements)
          await run(tx)
          throw new Error(NOT_COMMITTED)
        },
      )
      return r.ok ? 'COMMITTED' : `${r.code}/${r.check}`
    } catch (error) {
      const message = String((error as Error).message)
      return message === NOT_COMMITTED ? 'ACCEPTED' : `PLANT FAILED ${message.slice(0, 120)}`
    }
  }
  const rowDrops = [...(await dropChecks(ENVS)), ...(await dropChecks(INTERPS))]
  const setInterpretation = (set: string): Array<[string, ...unknown[]]> => [...rowDrops, [`UPDATE ${INTERPS} SET ${set} WHERE envelope_id = $1::uuid`, M.envelopeId]]
  const setEnvelope = (set: string): Array<[string, ...unknown[]]> => [...rowDrops, [`UPDATE ${ENVS} SET ${set} WHERE id = $1::uuid`, M.envelopeId]]
  const rows110: Record<string, string> = {
    'no interpretation': await readPlanted([[`DELETE FROM ${INTERPS} WHERE envelope_id = $1::uuid`, M.envelopeId]]),
    'two interpretations': await readPlanted([[`DROP INDEX ${INTERPS}_contract_key`], [`INSERT INTO ${INTERPS} SELECT (jsonb_populate_record(t, jsonb_build_object('id', gen_random_uuid()))).* FROM ${INTERPS} t WHERE t.envelope_id = $1::uuid`, M.envelopeId]]),
    'another contract': await readPlanted(setInterpretation(`contract_version = 'A9-REMIT-EVIDENCE-2'`)), 'a payer status': await readPlanted(setInterpretation(`binding_status = 'PAID'`)), 'a payer reason': await readPlanted(setInterpretation(`reason_code = 'PAYER_DENIED'`)),
    'another reference': await readPlanted(setInterpretation(`handoff_reference = 'SYNREM.${'0'.repeat(32)}'`)), 'a linked row without its attempt': await readPlanted(setEnvelope('attempt_id = NULL')), 'another source': await readPlanted(setEnvelope(`source_id = 'PAYER-01'`)),
    'another source kind': await readPlanted(setEnvelope(`source_kind = 'EXTERNAL_VERIFIED'`)),
  }
  const control110 = await readPlanted([])
  check(
    'T110',
    'Corrupt source history fails closed',
    Object.keys(histories110).length === 11 && Object.values(histories110).every(isIntegrity) && Object.values({ ...digests23, ...recorded23 }).every(isIntegrity) && whole110.startsWith('NEW/SYNTHETIC_LINKED_ONLY/') && Object.values(rows110).every(isIntegrity) && control110 === 'ACCEPTED' && same(await remitDigest(), before110),
    `in transactions that were rolled back, each damaged owner history is refused with 409 and no insert (${integrityText(histories110)}), as are the changed digests and recorded facts of T023; a damaged A9.9 row is refused on read (${integrityText(rows110)}); the undamaged history and row are accepted`,
  )

  // ---------------------------------------------------------------- 12: owner preservation (T111–T120)
  section('12 Owner preservation: the A6.7, A6.8, A6.9, A7, A8, A9.5, A9.6, A9.7 and A9.8 rows and files unchanged by every A9.9 operation, A9.8 invoked (nesting A9.7 -> … -> A1 and the CRG paths) with every substantive check PASS')
  const preservation = await preservedState()
  const writable = (
    await prisma.$queryRawUnsafe<{ t: string }[]>(
      `SELECT c.relname::text AS t FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND has_table_privilege($1::name, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE') ORDER BY 1`,
      REMITTANCE_WRITER_ROLE,
    )
  ).map((r) => r.t)
  const groupCheck = async (id: string, title: string, groups: string[], codeDirs: string[], extra: { ok: boolean; text: string }) => {
    const tables = preservation.tables.filter((t) => groups.includes(groupOf(t)))
    const changed = tables.filter((t) => preservation.changed.includes(t))
    const writableHere = tables.filter((t) => writable.includes(t))
    const code = ownerFilesUnchanged(codeDirs)
    check(
      id,
      title,
      tables.length > 0 && changed.length === 0 && writableHere.length === 0 && code.files.length > 0 && code.changed.length === 0 && extra.ok,
      `${tables.length} table(s) (${tables.slice(0, 8).join(', ')}${tables.length > 8 ? ', …' : ''}): every pre-run row byte-identical${changed.length ? ` — CHANGED: ${changed.join(', ')}` : ''}; the remittance writer may write none of them${writableHere.length ? ` — WRITABLE: ${writableHere.join(', ')}` : ''}; ${code.files.length} owner file(s) unchanged${code.changed.length ? ` — CHANGED: ${code.changed.join(', ')}` : ''}; ${extra.text}`,
    )
  }
  await groupCheck('T111', 'A6.7 freeze bytes and seal unchanged', ['A67'], A6_FREEZE_DIRS, {
    ok: (await freezesDigest()) === freezesAtSetup,
    text: `the freezes, payload bytes, manifests and seals of this run's ${stagedClaims.length} released Claims hash as after the fixtures`,
  })
  const stagers = [SA.id, SB.id, V.id, PT.id, NR.id, DM.id]
  const lifecycle112 = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM claim_freeze_lifecycle_events WHERE actor_user_id = ANY($1::uuid[])`, stagers))[0].n
  await groupCheck('T112', 'A6.8 lifecycle events unchanged', ['A68'], [`${MODULES}/claim-lifecycle`], { ok: lifecycle112 === 0, text: `${lifecycle112} lifecycle events were written by any member who staged or read remittance evidence` })
  const links113 = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM claim_correction_links t WHERE EXISTS (SELECT 1 FROM unnest($1::text[]) x WHERE position(x in t::text) > 0)`, [...frozenIds, correctedId]))[0].n
  await groupCheck('T113', 'A6.9 corrections unchanged', ['A69'], [`${MODULES}/claim-correction`], { ok: links113 === 1, text: `the only correction link of this run's submissions is the one this suite made through A6.9's own route (T029): ${links113}` })
  await groupCheck('T114', 'A7.1-A7.10 tables unchanged', ['A7'], A7_OWNER_DIRS, {
    ok: same(await tableDigest(A7_TABLES), a7AtSetup) && !A7_TABLES.some((t) => preservation.grown.includes(t)),
    text: `all ${A7_TABLES.length} A7 tables hash as before the first staging and gained no row`,
  })
  const a8Tables = preservation.tables.filter((t) => groupOf(t) === 'A8')
  await groupCheck('T115', 'A8 exception histories unchanged', ['A8'], A8_OWNER_DIRS, { ok: !a8Tables.some((t) => preservation.grown.includes(t)), text: `none of the ${a8Tables.length} exception tables gained a row` })
  const quiet116 = await ownersStill()
  const actsText = `the A9.5, A9.6 and A9.8 rows changed only through this suite's named owner actions (${ownerActs.join('; ')})${ownerDrift.length ? ` — DRIFT: ${ownerDrift.join(', ')}` : ''}`
  const journaledBy = async (prefix: string) => (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM audit_events WHERE action_code LIKE $1 AND actor_user_id = ANY($2::uuid[])`, `${prefix}%`, stagers))[0].n
  const [outbox116, transport117, inbound118, cases119] = [await journaledBy('claims_exchange_outbox'), await journaledBy('claims_exchange_transport'), await journaledBy('claims_exchange_inbound'), await journaledBy('claims_exchange_reconciliation')]
  await groupCheck('T116', 'A9.5 intent/event rows unchanged', ['A95'], [A95_DIR], { ok: quiet116 && outbox116 === 0, text: `${actsText}; ${outbox116} A9.5 journal entries name a member who staged remittance evidence` })
  await groupCheck('T117', 'A9.6 attempt/event rows unchanged', ['A96'], [A96_DIR], { ok: quiet116 && transport117 === 0, text: `${actsText}; ${transport117} A9.6 journal entries name a member who staged remittance evidence` })
  const evidence118 = await evidenceIntact()
  await groupCheck('T118', 'A9.7 inbound rows unchanged', ['A97'], [A97_DIR], { ok: evidence118.ok && inbound118 === 0, text: `each of the ${evidence118.rows} A9.7 records hashes as when it was recorded, and none was recorded by a member who staged remittance evidence (${inbound118})` })
  const unexpectedGrowth = preservation.grown.filter((t) => !allowedGrowth(t))
  await groupCheck('T119', 'A9.8 case/event rows unchanged', ['A98'], [A98_DIR], { ok: quiet116 && cases119 === 0, text: `${actsText}; ${cases119} A9.8 journal entries name a member who staged remittance evidence` })

  // The A7 and exception groups are only part of the preservation: no table at all lost or changed an earlier row, and
  // new rows appear only where this run's fixtures and records write (T120).
  const everyOwner = ownerFilesUnchanged(modulesAt('origin/main'))
  const restOk = preservation.changed.length === 0 && unexpectedGrowth.length === 0 && everyOwner.changed.every((p) => EXTENSION_POINTS.includes(p))
  // The partial role's last use: removed now, because the nested suites each require that no SYNTHETIC_ role exists.
  await removeSyntheticRoles()
  const foreignSyntheticRoles = (await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_' } }, select: { code: true, createdAt: true } })).map((r) => `${r.code} (created ${r.createdAt.toISOString()})`)
  progress(foreignSyntheticRoles.length === 0 ? 'no SYNTHETIC_ role exists before the nested chain' : `SYNTHETIC_ role(s) left by another suite before the nested chain: ${foreignSyntheticRoles.join(', ')}`)
  await apiReady('the A9.8 and backward regression chain')
  const a98Chain = run(`npm run ${A98_SCRIPT}`)
  const a98Log = `a99-nested-a98-${runId}.log`
  writeFileSync(a98Log, a98Chain.output)
  await waitFor(databaseUp, 90_000)
  await apiReady('the checks after the regression chain')
  // A6.4 keeps no raw log of its own, and every parent cuts its nested lines at 300 characters, so its failures appear above
  // it only without their text. A9.9 therefore runs A6.4 once itself (in CI the memo answers with the identical real output
  // of the same HEAD, checked by E6 and E7) and reads its complete lines, and A6.3's as A6.4 prints them.
  const a64Run = run(`npm run ${A64_SCRIPT}`)
  const a64Log = `a99-nested-a64-${runId}.log`
  writeFileSync(a64Log, a64Run.output)
  const a98Rows = suiteLines(a98Chain.output, 'A9.8')
  const a98Failing = a98Rows.filter((row) => row.verdict === 'FAIL').map((row) => row.id)
  const a98Summary = a98Chain.output.match(/\[A9\.8\] automated summary: (\d+)\/(\d+) PASS/)
  const a98Ran = a98Summary !== null && a98Rows.some((row) => row.id === 'T130') && !/\[A9\.8\] RUN ABORTED|\[A9\.8\] uncaught error|\[A9\.8\] INVALID RUN/.test(a98Chain.output)
  const a98Passing = a98Rows.filter((row) => row.verdict === 'PASS').length
  for (const text of a98Chain.output.split(/\r?\n/).filter((l) => /^\[A9\.8\] T\d{3} .* \.{3,} FAIL|RUN ABORTED|uncaught error|INVALID RUN/.test(l))) progress(`nested: ${text.slice(0, 300)}`)

  // A9.8 asserts facts about its own branch, and every suite it nests (A9.7 … A6.6 and the CRG paths) asserts facts about
  // its own: branch name and parity, allowlist, no new migration or table, its pushed HEAD, its PR. On A9.9 those
  // statements no longer hold by design, and each such failure propagates upward through every aggregate that nests it.
  // a99-nested.ts holds the written rule of every such suite and check (its category and the cause it names) and re-proves
  // that cause against THIS branch from the facts below. A failure with no rule is undocumented; a rule whose cause does
  // not hold here is unproved. Either fails T120 or T129, and no FAIL line is removed or relabelled.
  const a98Digests = new Map([...a98Chain.output.matchAll(/(a98-[a-z0-9-]+-A98-\d{13}\.log) ([0-9a-f]{64})/g)].map((m) => [m[1], m[2]]))
  const nested = nestedEntriesOf(a98Chain.output, (name) => (existsSync(name) ? readFileSync(name) : null), sha256Of, a64Run.output)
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
      branch: a99Branch,
      moduleDir: MODULE_DIR,
      harnessDir: HARNESS_DIR,
      migrationDir: MIGRATION_DIR,
      ownTables: [ENVS, INTERPS],
      priorTables: [INTENTS, OEVENTS, ATTEMPTS, TEVENTS, INBOUND, NORMS, CASES, CEVENTS],
      priorReferencers: [ATTEMPTS, TEVENTS],
      transportReferencers: [NORMS, CASES],
      priorModuleDirs: [A95_DIR, A96_DIR, A97_DIR, A98_DIR],
      moduleDirOf: { 'A9.8': A98_DIR },
      // A9.7's staging call is used outside A9.7 only by the merged A9.8 harness and this suite's own, never by production
      // code.
      stagingOwner: {
        moduleDir: A97_DIR, service: `${A97_DIR}/inbound.service.ts`, harnessDir: 'backend/src/integration/a9-inbound-evidence', functionName: 'ingestSyntheticInboundFixture',
        mergedCallerDir: 'backend/src/integration/a9-exchange-reconciliation',
      },
      mergedPackages: {
        'A9.5': { branch: a95Branch, register: A95_REGISTER_DOC, migrationDir: A95_MIGRATION_DIR },
        'A9.6': { branch: a96Branch, register: A96_REGISTER_DOC, migrationDir: A96_MIGRATION_DIR },
        'A9.7': { branch: a97Branch, register: A97_REGISTER_DOC, migrationDir: A97_MIGRATION_DIR },
        'A9.8': { branch: a98Branch, register: A98_REGISTER_DOC, migrationDir: A98_MIGRATION_DIR },
      },
      a94Merge: A94_MERGE,
      modelPattern: /^ClaimsExchangeRemittance(Envelope|Interpretation)$/,
      contractsAdded: CONTRACTS_ADDED.map((c) => `${MODULE_DIR}/remittance.types.ts:${c}`),
      appPattern: APP_PATTERN,
      appLineCount: 3,
      ownPath,
      script: SCRIPT,
      permissions: PACKAGE.permissions,
      errors: PACKAGE.errors,
      auditActions: [AUDIT_ACTION],
      priorOwnerDirs: A9_OWNER_DIRS,
      // A9.2's service is read by its own route and by the approved consumers: the A9.3 service, the A9.4 and A9.5 owner
      // readers, and the A9.6 service (each through the A9.2 service, never its repository). A9.7 to A9.9 add none.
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
    { headNow: git('rev-parse HEAD'), atThisHead: gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a99Branch}`]) === git('rev-parse HEAD') && git('rev-parse HEAD') === headAtStart, cleanAtStart: dirtyAtStart.length === 0 },
  )
  const prover = createProver(nested.entries, nestedFacts)
  const verdictOf = (e: NestedEntry) => (e.rule === null ? 'UNCATEGORIZED' : prover.proved(e) ? 'proved' : 'NOT PROVED')
  const a98Top = nested.entries.filter((e) => e.full.length === 1)
  const a98Undocumented = a98Failing.filter((id) => !RULES['A9.8']?.[id])
  const a98Unproved = a98Top.filter((e) => verdictOf(e) !== 'proved').map((e) => e.id)
  const a98Substantive = a98Rows.filter((row) => !RULES['A9.8']?.[row.id])
  // The ten deeper raw logs, one per level that keeps its nested output, by name: a missing or an extra one is a failure.
  const NESTED_LOGS = ['A9.7', 'A9.6', 'A9.5', 'A9.4', 'A9.3', 'A9.2', 'A9.1', 'A8.10', 'A8.9', 'CRG-01B']
  const conditions120: Record<string, boolean> = {
    'A9.8 ran to its summary of 130 checks': a98Ran && Number(a98Summary?.[2]) === 130,
    'its summary agrees with its printed lines': Number(a98Summary?.[2]) - Number(a98Summary?.[1]) === a98Failing.length && a98Passing === 130 - a98Failing.length,
    'every failure is a written rule': a98Undocumented.length === 0,
    'every cause is re-proved here': a98Unproved.length === 0 && same(a98Top.map((e) => e.id), a98Failing),
    'every substantive check passes': a98Substantive.length > 0 && a98Substantive.every((row) => row.verdict === 'PASS'),
    'its raw log is kept byte for byte': existsSync(a98Log) && sha256Of(readFileSync(a98Log)) === sha256Of(Buffer.from(a98Chain.output)),
    'the ten deeper logs match their digests': nested.complete && same(nested.logs.map((l) => l.outer), NESTED_LOGS),
    'parents and children agree': nested.disagreeing.length === 0 && nested.compared > 0,
    'A6.4 ran to its summary': /\[A6\.4\] automated summary: \d+\/\d+ PASS/.test(a64Run.output),
    'A9.8 names its evidence digests': a98Digests.size >= 3,
    'every other earlier row and owner file is unchanged': restOk,
    'no foreign SYNTHETIC_ role at the start': foreignSyntheticRoles.length === 0,
    'the memo folder started empty': memoStartOk,
  }
  const broken120 = Object.entries(conditions120).filter(([, ok]) => !ok).map(([name]) => name)
  check(
    'T120',
    'Nested predecessors and CRG suites preserved',
    broken120.length === 0,
    !a98Ran
      ? 'the A9.8 suite did not complete'
      : a98Undocumented.length > 0
        ? `undocumented A9.8 failures: ${a98Undocumented.join(', ')}`
        : a98Unproved.length > 0
          ? `A9.8 failures whose cause is not re-proved on this branch: ${a98Unproved.join(', ')}`
          : !nested.complete
            ? `a nested raw log was not named by its parent or did not match the digest its parent printed: ${nested.logs.filter((l) => !l.verified).map((l) => `${l.outer} ${l.name || '(none)'}`).join(', ')}`
            : nested.disagreeing.length > 0
              ? `nested lines a parent printed that are not in the child's log: ${nested.disagreeing.slice(0, 5).join(' | ')}`
              : broken120.length > 0
                ? `not met: ${broken120.join('; ')}${restOk ? '' : ` (changed: ${preservation.changed.join(', ') || 'none'}; unexpected growth: ${unexpectedGrowth.join(', ') || 'none'})`}`
                : `nested ${(a98Chain.output.match(/\[A9\.8\] automated summary: [^\n]*/) ?? ['no summary'])[0].replace('[A9.8] automated summary: ', 'A9.8 ')}: every one of its ${a98Substantive.length} checks outside its written rules PASS, and its ${a98Failing.length} failures (${a98Failing.join(', ') || 'none'}) are each a written branch, HEAD, scope or aggregate rule whose cause is re-proved on this branch; its output is kept byte for byte in backend/${a98Log} and ${nested.logs.length} deeper raw logs (${nested.logs.map((l) => l.outer).join(', ')}) match the digests their parents printed; none of ${preservation.tables.length} tables lost or changed an earlier row and across ${everyOwner.files.length} files of the merged modules only the registered extension point(s) ${everyOwner.changed.map((p) => p.split('/').pop()).join(', ')} differ; the chain started with no SYNTHETIC_ role and ${memoDir === '' ? 'no memo folder (a local run)' : 'an empty memo folder'}`,
  )

  section('13 Release evidence: typecheck and unit tests, frontend lint and build, a scratch replay with the same catalog and the real application and owner logins refused, every check once, this run\'s own identity at the exact pushed HEAD, the contract registry, the digest manifest, every nested mismatch classified and re-proved, a real open PR whose author does not approve it')
  warningPhase = 'completion'
  const unitAll = run('npm run test:unit')
  const unitOwn = run(`node --test ${UNIT_TESTS.map((file) => file.replace('backend/', '')).join(' ')}`)
  const typecheck = run('npm run typecheck')
  // Every pg client warning of this process, kept verbatim with the phase that produced it.
  const ownWarnings = driverWarnings.filter((w) => !w.phase.startsWith('fixtures'))
  const inheritedHere = driverWarnings.filter((w) => w.phase.startsWith('fixtures'))
  const unexplainedHere = inheritedHere.filter((w) => w.phase !== 'fixtures: A5.7 recorder')
  const serverLogWarnings = pgWarnings(serverLogText())
  const warningLog = `a99-pg-warnings-${runId}.log`
  writeFileSync(
    warningLog,
    [
      `A9.9 — pg client warnings, run ${runId}`,
      `A9.9's own operations in this process: ${ownWarnings.length}; in the server log of this run: ${serverLogWarnings}`,
      ...ownWarnings.map((w) => `OWN [${w.phase}] ${w.message}`),
      ...inheritedHere.map((w) => (w.phase === 'fixtures: A5.7 recorder' ? `INHERITED [${w.phase}] ${w.message}\n    origin: A5.7 validation-run recorder (recordValidationRunInTransaction), open concern C-14` : `UNEXPLAINED [${w.phase}] ${w.message}`)),
      '',
    ].join('\n'),
  )
  const passText = (output: string) => `${(output.match(/ℹ pass \d+/) ?? ['no count'])[0].replace('ℹ ', '')}, ${(output.match(/ℹ fail \d+/) ?? ['no count'])[0].replace('ℹ ', '')}`
  check(
    'T121',
    'Backend typecheck and unit tests PASS',
    unitAll.ok && /ℹ fail 0/.test(unitAll.output) && unitOwn.ok && /ℹ fail 0/.test(unitOwn.output) && /ℹ pass (2[2-9]|[3-9]\d)/.test(unitOwn.output) && typecheck.ok && serverLogPath !== null && serverLogWarnings === 0 && ownWarnings.length === 0 && unexplainedHere.length === 0,
    `typecheck ${typecheck.ok ? 'clean' : 'FAILED'}; the backend unit suite ${passText(unitAll.output)}; the ${UNIT_TESTS.length} A9.9 unit files ${passText(unitOwn.output)}; ${ownWarnings.length} pg client warnings from A9.9's own operations and ${serverLogWarnings} in the server log${serverLogPath === null ? ' (NOT FOUND)' : ''}, ${inheritedHere.length} inherited ones kept in backend/${warningLog}`,
  )
  const lint = run('npm run lint --prefix ../frontend')
  const lintLog = `a99-frontend-lint-${runId}.log`
  writeFileSync(lintLog, `$ npm run lint --prefix ../frontend\nexit ${lint.status}\n${lint.output}`)
  const build = run('npm run build --prefix ../frontend')
  const buildLog = `a99-frontend-build-${runId}.log`
  writeFileSync(buildLog, `$ npm run build --prefix ../frontend\nexit ${build.status}\n${build.output}`)
  check(
    'T122',
    'Frontend lint and build executed PASS',
    lint.ok && build.ok && /built in [\dms.]+/.test(build.output),
    `executed in this run: \`npm run lint --prefix ../frontend\` exit ${lint.status} and \`npm run build --prefix ../frontend\` exit ${build.status}, ${(build.output.match(/built in [\dms.]+/) ?? ['no "built in" line'])[0]}; full output in backend/${lintLog} and backend/${buildLog}`,
  )
  // T123 — the repository's own replay proves columns, constraints, indexes and triggers. The grants, functions and trigger
  // definitions are compared here, on a second scratch database this suite creates and drops itself, where the real
  // non-superuser application and owner logins of Decision Record v3, section 3, are tried too.
  warningPhase = 'scratch replay'
  const replay = run('npm run db:verify:replay')
  const appliedCount = Number((replay.output.match(/(\d+) migrations applied cleanly/) ?? [])[1] ?? -1)
  const replaySummary = (replay.output.match(/(\d+) passed, (\d+) failed/) ?? []).slice(1).map(Number)
  const a99ReplayLines = replay.output.split(/\r?\n/).filter((l) => /claims_exchange_remittance_|A9\.9/.test(l))
  const verifyStrict = run(`${PROVISION_COMMAND} verify`)
  const verifyDev = run(`${PROVISION_COMMAND} verify --allow-superuser-app-login`)
  const verifyLines = (output: string) => output.split(/\r?\n/).filter((l) => /^\[remittance-writer\] (PASS|FAIL) /.test(l))
  const strictFails = verifyLines(verifyStrict.output).filter((l) => l.startsWith('[remittance-writer] FAIL '))
  const [appLoginRow] = await prisma.$queryRawUnsafe<{ superuser: boolean }[]>(`SELECT rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`)
  const strictOk = appLoginRow.superuser ? verifyStrict.status === 1 && strictFails.length === 1 && /role assumption by the application login/.test(strictFails[0]) : verifyStrict.ok && strictFails.length === 0
  const SCRATCH = `sbn_a99_scratch_${runToken}`
  const urlOf = (database: string, login?: { name: string; secret: string }) => {
    const url = new URL(process.env.DATABASE_URL as string)
    url.pathname = `/${database}`
    if (login) {
      url.username = login.name
      url.password = login.secret
    }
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
  // Effective rights on every table, and every right granted to the writer by name on anything at all.
  const catalogOf = (client: Client) =>
    client
      .query<{ kind: string; name: string; fact: string }>(
        `SELECT 'grant' AS kind, c.relname::text AS name, concat_ws(',', CASE WHEN has_table_privilege($1::name, c.oid, 'SELECT') THEN 'S' END, CASE WHEN has_table_privilege($1::name, c.oid, 'INSERT') THEN 'I' END, CASE WHEN has_table_privilege($1::name, c.oid, 'UPDATE') THEN 'U' END,
                CASE WHEN has_table_privilege($1::name, c.oid, 'DELETE') THEN 'D' END, CASE WHEN has_table_privilege($1::name, c.oid, 'TRUNCATE') THEN 'T' END) AS fact
           FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND has_table_privilege($1::name, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
         UNION ALL
         SELECT 'public grant', c.relname::text, coalesce((SELECT string_agg(a.privilege_type, ',' ORDER BY a.privilege_type) FROM aclexplode(c.relacl) a WHERE a.grantee = 0), 'none') FROM pg_class c WHERE c.relname = ANY($2::text[])
         UNION ALL
         SELECT 'named', x.name, x.what FROM (
           SELECT c.relname::text AS name, 'relation ' || a.privilege_type AS what, a.grantee FROM pg_class c, aclexplode(c.relacl) a
           UNION ALL SELECT c.relname::text || '.' || t.attname::text, 'column ' || a.privilege_type, a.grantee FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid, aclexplode(t.attacl) a
           UNION ALL SELECT p.proname::text, 'function ' || a.privilege_type, a.grantee FROM pg_proc p, aclexplode(p.proacl) a
           UNION ALL SELECT n.nspname::text, 'schema ' || a.privilege_type, a.grantee FROM pg_namespace n, aclexplode(n.nspacl) a
         ) x JOIN pg_roles r ON r.oid = x.grantee WHERE r.rolname = $1::name AND x.name <> 'public'
         UNION ALL
         SELECT 'function', p.proname::text, md5(pg_get_functiondef(p.oid)) || ' definer=' || p.prosecdef::text || ' writer=' || has_function_privilege($1::name, p.oid, 'EXECUTE') || ' public=' ||
                (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0)) || ' config=' || coalesce(array_to_string(p.proconfig, ';'), 'none') || ' owner=' || (p.proowner = (SELECT c.relowner FROM pg_class c WHERE c.oid = ($2::text[])[1]::regclass))
           FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'claims_exchange_remittance%'
         UNION ALL
         SELECT 'trigger', t.tgname::text, t.tgenabled::text || ' ' || pg_get_triggerdef(t.oid) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgrelid = ANY($2::text[]::regclass[])
         ORDER BY 1, 2, 3`,
        [REMITTANCE_WRITER_ROLE, [ENVS, INTERPS]],
      )
      .then((r) => r.rows.map((row) => `${row.kind} ${row.name}: ${row.fact}`))
  // Decision Record v3, section 3: two real logins without any administrative attribute, on the scratch database only. The
  // owner login owns that database and runs every migration itself, so its ownership is the real one. Their random
  // passwords are never printed; the database and the logins are removed whatever happens.
  const scratchLogin = (what: string) => ({ name: `sbn_a99_${what}_${runToken}`, secret: randomBytes(24).toString('hex') })
  const appLogin = scratchLogin('app')
  const ownerLogin = scratchLogin('owner')
  // Each statement alone in a rolled-back transaction: its answer, or the refusal's code and text.
  const answersOf = (login: { name: string; secret: string }, statements: Record<string, string>) =>
    onDatabase(urlOf(SCRATCH, login), async (client) => {
      const out: Record<string, string> = {}
      for (const [name, sql] of Object.entries(statements)) {
        await client.query('BEGIN')
        out[name] = await client.query(sql).then(
          (r) => `ACCEPTED ${JSON.stringify(r.rows)}`,
          (e: { code?: string; message?: string }) => `${e.code ?? ''} ${e.message ?? ''}`,
        )
        await client.query('ROLLBACK')
      }
      return out
    })
  // What one login effectively holds: rights on every table, EXECUTE on every A9.9 function, ownership and membership.
  const heldBy = (client: Client, login: string) =>
    client
      .query<{ fact: string }>(
        `SELECT 'table ' || c.relname || ': ' || concat_ws(',', CASE WHEN has_table_privilege($1::name, c.oid, 'SELECT') THEN 'S' END, CASE WHEN has_table_privilege($1::name, c.oid, 'INSERT') THEN 'I' END, CASE WHEN has_table_privilege($1::name, c.oid, 'UPDATE') THEN 'U' END,
                CASE WHEN has_table_privilege($1::name, c.oid, 'DELETE') THEN 'D' END, CASE WHEN has_table_privilege($1::name, c.oid, 'TRUNCATE') THEN 'T' END) || CASE WHEN pg_get_userbyid(c.relowner) = $1::name THEN ' owner' ELSE '' END AS fact
           FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND has_table_privilege($1::name, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
         UNION ALL
         SELECT 'function ' || p.proname || CASE WHEN pg_get_userbyid(p.proowner) = $1::name THEN ' owner' ELSE '' END FROM pg_proc p
           WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'claims_exchange_remittance%' AND has_function_privilege($1::name, p.oid, 'EXECUTE')
         UNION ALL
         SELECT 'member of the writer' WHERE $1::name <> $2::name AND pg_has_role($1::name, $2::name, 'MEMBER')
         ORDER BY 1`,
        [login, REMITTANCE_WRITER_ROLE],
      )
      .then((r) => r.rows.map((row) => row.fact))
  let scratchCatalog: string[] = []
  let scratchProblem = ''
  let deployedByOwner = -1
  let scratchTables = 0
  const answers123: Record<string, Record<string, string>> = {}
  const held123: Record<string, string[]> = {}
  let attributes123 = ''
  let seeded123: string[] = []
  const triggerFunctions = Object.keys(PACKAGE.functions).filter((f) => /_(boundary|guard|check|only)$/.test(f))
  try {
    await onDatabase(urlOf('postgres'), async (client) => {
      for (const login of [appLogin, ownerLogin]) await client.query(`CREATE ROLE "${login.name}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${login.secret}'`)
      await client.query(`CREATE DATABASE "${SCRATCH}" OWNER "${ownerLogin.name}"`)
      attributes123 = (await client.query<{ a: string }>(`SELECT string_agg(rolsuper::text || rolcreaterole::text || rolbypassrls::text, ',') AS a FROM pg_roles WHERE rolname = ANY($1::text[])`, [[appLogin.name, ownerLogin.name]])).rows[0].a
    })
    const deployed = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], { encoding: 'utf8', cwd: process.cwd(), env: childEnv({ DATABASE_URL: urlOf(SCRATCH, ownerLogin) }), maxBuffer: 64 * 1024 * 1024 })
    if (deployed.status === 0) {
      scratchCatalog = await onDatabase(urlOf(SCRATCH), catalogOf)
      const envelopeId = randomUUID()
      const envelopeInsert = (id: string, message: string) =>
        `INSERT INTO ${ENVS} (id, organization_id, facility_id, source_id, source_message_id, submission_id, fixture_contract, source_kind, source_sha256, manifest_sha256, source_byte_length, item_count, actor_user_id, actor_membership_id)
         VALUES ('${id}', '${MISSING}', '${MISSING}', 'SBN-SYN-REMIT-01', '${message}', '${MISSING}', 'SBN-SYN-REMIT-1', 'INTERNAL_SYNTHETIC', repeat('a', 64), repeat('b', 64), 1, 1, '${MISSING}', '${MISSING}')`
      const interpretationInsert = (id: string) => `INSERT INTO ${INTERPS} (id, envelope_id, organization_id, contract_version, binding_status, reason_code, source_checkpoint_sha256)
         VALUES ('${id}', '${envelopeId}', '${MISSING}', 'A9-REMIT-EVIDENCE-1', 'QUARANTINED', 'ATTEMPT_NOT_FOUND', repeat('c', 64))`
      const contentOf = () => onDatabase(urlOf(SCRATCH), async (client) => (await client.query<{ h: string }>(`SELECT md5(row_to_json(t)::text) AS h FROM ${ENVS} t UNION ALL SELECT md5(row_to_json(t)::text) FROM ${INTERPS} t`)).rows.map((r) => r.h))
      const statements: Record<string, string> = {
        'identity': `SELECT session_user::text || '/' || current_user::text AS answer`,
        'read envelopes': `SELECT count(*)::int AS answer FROM ${ENVS}`, 'read interpretations': `SELECT count(*)::int AS answer FROM ${INTERPS}`,
        'insert envelope': envelopeInsert(randomUUID(), 'REMIT-DIRECT'), 'insert interpretation': interpretationInsert(randomUUID()),
        'update': `UPDATE ${ENVS} SET source_message_id = 'REMIT-X'`, 'no-op update': `UPDATE ${INTERPS} SET id = id`, 'delete': `DELETE FROM ${INTERPS}`, 'truncate': `TRUNCATE ${ENVS} CASCADE`,
        'set role': `SET ROLE ${REMITTANCE_WRITER_ROLE}`,
        'call lock_row': `SELECT claims_exchange_remittance_lock_row('claims', '${MISSING}') AS answer`, 'call freeze_matches': `SELECT claims_exchange_remittance_freeze_matches('${MISSING}', '${MISSING}', '${MISSING}', '${MISSING}', '', '', '', '', '') AS answer`,
        'call actor_may_stage': `SELECT claims_exchange_remittance_actor_may_stage('${MISSING}', '${MISSING}', '${MISSING}') AS answer`,
        ...Object.fromEntries(triggerFunctions.map((f) => [`trigger function ${f.replace('claims_exchange_remittance_', '')}`, `SELECT ${f}()::text AS answer`])),
      }
      // One row pair, because UPDATE and DELETE need a row. Its owners do not exist, so the administrator plants it here, in
      // this one transaction, before any login is tried. It proves those refusals only, never that an insert is lawful.
      await onDatabase(urlOf(SCRATCH), async (client) => {
        await client.query('BEGIN')
        await client.query('SET LOCAL session_replication_role = replica')
        await client.query(envelopeInsert(envelopeId, 'REMIT-SEED'))
        await client.query(interpretationInsert(randomUUID()))
        await client.query('COMMIT')
        await client.query(`GRANT SELECT ON ${ENVS}, ${INTERPS} TO "${appLogin.name}"`)
        scratchTables = (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')`)).rows[0].n
        for (const [who, login] of [['application', appLogin.name], ['owner', ownerLogin.name], ['writer', REMITTANCE_WRITER_ROLE]] as const) held123[who] = await heldBy(client, login)
        deployedByOwner = (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`)).rows[0].n
      })
      seeded123 = await contentOf()
      answers123['application'] = await answersOf(appLogin, statements)
      answers123['owner'] = await answersOf(ownerLogin, statements)
      // The guards do not depend on the grants: the same login with every table right, on this scratch database only.
      await onDatabase(urlOf(SCRATCH), (client) => client.query(`GRANT ALL ON ${ENVS}, ${INTERPS} TO "${appLogin.name}"`))
      answers123['application with every table right'] = await answersOf(appLogin, statements)
      if (!same(await contentOf(), seeded123)) scratchProblem = 'the seeded rows changed'
    } else scratchProblem = `the owner login's own deploy ended with exit ${deployed.status}: ${`${deployed.stdout}${deployed.stderr}`.split(ownerLogin.secret).join('***').replace(/\s+/g, ' ').slice(-240)}`
  } finally {
    await onDatabase(urlOf('postgres'), async (client) => {
      await client.query(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`)
      for (const login of [appLogin, ownerLogin]) await client.query(`DROP ROLE IF EXISTS "${login.name}"`)
    })
  }
  const loginsLeft = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM pg_roles WHERE rolname = ANY($1::text[])`, [appLogin.name, ownerLogin.name]))[0].n
  // Decision Record v3, table 3.2. Without a table right the refusal is the missing privilege; with it, the write boundary for
  // an insert and the append-only triggers for a change. The owner has EXECUTE by ownership, and its writes are still refused.
  const expectedAnswer = (who: string, what: string): RegExp => {
    if (what === 'identity') return new RegExp(`"answer":"${(who === 'owner' ? ownerLogin : appLogin).name}/${(who === 'owner' ? ownerLogin : appLogin).name}"`)
    if (what.startsWith('read')) return /^ACCEPTED \[\{"answer":1\}\]$/
    if (what === 'set role') return /^42501 permission denied to set role/
    if (what.startsWith('call')) return who === 'owner' ? /^ACCEPTED \[\{"answer":false\}\]$/ : /^42501 permission denied for function/
    if (what.startsWith('trigger function')) return who === 'owner' ? /^0A000 / : /^42501 permission denied for function/
    if (who === 'application') return /^42501 permission denied for table/
    return what.startsWith('insert') ? /^42501 claims_exchange_remittance_boundary/ : /^23001 .* is append-only: (UPDATE|DELETE|TRUNCATE) is not permitted/
  }
  const loginProblems = Object.entries(answers123).flatMap(([who, answers]) => Object.entries(answers).filter(([what, m]) => !expectedAnswer(who, what).test(m)).map(([what, m]) => `${who}, ${what}: ${m.slice(0, 80)}`))
  const loginTries = Object.values(answers123).reduce((n, answers) => n + Object.keys(answers).length, 0)
  // The scratch rows prove refusals only. That lawful evidence is accepted is proved on the working database: records the real
  // service committed through the writer's own login (T011), and direct lawful inserts by that login (T061).
  const committed123 = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${ENVS} e JOIN ${INTERPS} i ON i.envelope_id = e.id WHERE i.binding_status = 'SYNTHETIC_LINKED_ONLY' AND e.id = $1::uuid`, M.envelopeId))[0].n
  const lawfulWorking = realLogins && committed123 === 1 && control61.every((m) => m === '')
  // Decision Record v3, table 3.1: the complete list of what each login holds.
  const expectedHeld: Record<string, string[]> = {
    application: [ENVS, INTERPS].map((t) => `table ${t}: S`),
    writer: [...[ENVS, INTERPS, 'audit_events'].map((t) => `table ${t}: S,I`), ...[INTENTS, OEVENTS, ATTEMPTS, TEVENTS].map((t) => `table ${t}: S`), ...Object.entries(PACKAGE.functions).filter(([, f]) => f.writer).map(([name]) => `function ${name}`)],
  }
  const ownerHeld = held123.owner ?? []
  const heldOk = sameSet(held123.application ?? [], expectedHeld.application) && sameSet(held123.writer ?? [], expectedHeld.writer) && sameSet(ownerHeld.filter((f) => f.startsWith('function ')), Object.keys(PACKAGE.functions).map((name) => `function ${name} owner`)) &&
    ownerHeld.filter((f) => f.startsWith('table ')).length === scratchTables && scratchTables > 0 && ownerHeld.filter((f) => f.startsWith('table ')).every((f) => f.endsWith(': S,I,U,D,T owner')) && !ownerHeld.includes('member of the writer')
  const liveCatalog = await onDatabase(process.env.DATABASE_URL as string, catalogOf)
  const catalogDiff = [...liveCatalog.filter((l) => !scratchCatalog.includes(l)), ...scratchCatalog.filter((l) => !liveCatalog.includes(l))]
  const factsOf = (kind: string) => liveCatalog.filter((l) => l.startsWith(`${kind} `)).map((l) => l.slice(kind.length + 1))
  const expectedGrants = [...[ENVS, INTERPS, 'audit_events'].map((t) => `${t}: S,I`), ...[INTENTS, OEVENTS, ATTEMPTS, TEVENTS].map((t) => `${t}: S`)]
  const expectedNamed = [
    ...[ENVS, INTERPS, 'audit_events'].flatMap((t) => [`${t}: relation INSERT`, `${t}: relation SELECT`]), ...[INTENTS, OEVENTS, ATTEMPTS, TEVENTS].map((t) => `${t}: relation SELECT`),
    ...Object.entries(PACKAGE.functions).filter(([, f]) => f.writer).map(([name]) => `${name}: function EXECUTE`),
  ]
  const expectedFunctions = Object.entries(PACKAGE.functions).map(([name, f]) => `${name}: definer=${f.definer} writer=${f.writer} public=false config=search_path=public, pg_temp owner=true`)
  const functions123 = factsOf('function').map((l) => l.replace(/: [0-9a-f]{32} /, ': '))
  const catalogOk = sameSet(factsOf('grant'), expectedGrants) && sameSet(factsOf('named'), expectedNamed) && sameSet(functions123, expectedFunctions) && same(factsOf('public grant').map((l) => l.split(': ')[1]), ['none', 'none']) && factsOf('trigger').length === 9 && factsOf('trigger').every((l) => /: O CREATE /.test(l))
  check(
    'T123',
    'Scratch migration and constraint replay PASS',
    replay.ok && appliedCount === headMigrationDirs.length && replaySummary[1] === 0 && /ALL CHECKS PASS/.test(replay.output) && a99ReplayLines.length >= 20 && a99ReplayLines.every((l) => /PASS/.test(l)) && strictOk && verifyDev.ok && verifyLines(verifyDev.output).length === 7 &&
      verifyLines(verifyDev.output).every((l) => l.startsWith('[remittance-writer] PASS ')) && scratchProblem === '' && catalogDiff.length === 0 && catalogOk && seeded123.length === 2 && attributes123 === 'falsefalsefalse,falsefalsefalse' && deployedByOwner === headMigrationDirs.length && triggerFunctions.length === 5 && heldOk && loginTries === 54 && lawfulWorking && loginProblems.length === 0 && loginsLeft === 0,
    `the empty-scratch replay applied ${appliedCount} of ${headMigrationDirs.length} migrations (${replaySummary[0] ?? '?'} catalog checks passed, ${replaySummary[1] ?? '?'} failed; ${a99ReplayLines.length} name A9.9); a second scratch database holds the same writer grants, functions and triggers as the working one${catalogDiff.length || scratchProblem ? ` — DIFFERENT: ${scratchProblem || catalogDiff.slice(0, 3).join(' | ')}` : ''}; the writer's whole privilege list is ${expectedNamed.length} named rights${catalogOk ? '' : ` — NOT AS APPROVED: ${[...factsOf('grant').filter((g) => !expectedGrants.includes(g)), ...factsOf('named').filter((g) => !expectedNamed.includes(g)), ...functions123.filter((g) => !expectedFunctions.includes(g))].slice(0, 4).join(' | ')}`}, the ${functions123.length} functions have the approved owner, DEFINER flag, search_path and EXECUTE; there a real owner login, not a superuser, ran all ${deployedByOwner} migrations itself, and what it, a real application login and the writer hold is ${heldOk ? 'exactly the approved table' : `NOT the approved table: ${JSON.stringify(held123).slice(0, 300)}`}; ${loginTries} statements by those two real logins, each confirmed by its own session_user, (the application reading only, then with every table right) were each answered as approved; the planted scratch row proves refusals only, and lawful inserts by the writer's real login succeeded on the working database ${lawfulWorking ? 'yes' : 'NO'}: every insert, change and role assumption refused, and only the owner may call the three functions, which answer false and write nothing${loginProblems.length ? ` — NOT AS EXPECTED: ${loginProblems.slice(0, 3).join(' | ')}` : ''}, and both logins are removed (${loginsLeft} left); the administrator's verify: ${verifyLines(verifyDev.output).filter((l) => l.includes(' PASS ')).length}/7 with the development flag, without it ${verifyStrict.ok ? 'passed' : `refused for: ${strictFails.map((l) => l.replace('[remittance-writer] FAIL ', '').split(':')[0]).join(', ')}`}${appLoginRow.superuser ? ' because the application login is a superuser here (R-A95-1)' : ''}`,
  )
  const printedIds = () => state.printed.map((line) => line.match(new RegExp(`^\\[${TAG.replace('.', '\\.')}\\] (T\\d{3}) `))?.[1]).filter((id): id is string => !!id)
  const expectedIds = (n: number) => Array.from({ length: n }, (_, i) => `T${String(i + 1).padStart(3, '0')}`)
  check(
    'T124',
    'T001-T130 each expected and observed PASS',
    same(printedIds(), expectedIds(123)) && state.printed.filter((line) => /^\[A9\.9\] T\d{3} /.test(line)).every((line) => / \.{3,} (PASS|FAIL) - .{12,}/.test(line)),
    `T001–T123 were each printed exactly once, in order, each with PASS or FAIL and what was observed; T124–T130 follow, T126 last of all, and the summary requires exactly 130 passing checks`,
  )
  const earlierRuns = readdirSync('.').filter((name) => /^a99-nested-a98-A99-\d{13}\.log$/.test(name)).map((name) => name.replace(/^a99-nested-a98-|\.log$/g, '')).filter((id) => id !== runId)
  const fixturesOfThisRun = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM claims WHERE id = ANY($1::uuid[]) AND created_at >= $2`, stagedClaims.map((c) => c.claimId), runStartedAt))[0].n
  const ciRun = process.env.GITHUB_RUN_ID ? `CI run ${process.env.GITHUB_RUN_ID} attempt ${process.env.GITHUB_RUN_ATTEMPT ?? '?'} job ${process.env.GITHUB_JOB ?? '?'}` : 'a local run (no CI run id)'
  const headNow = git('rev-parse HEAD')
  const originHead = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a99Branch}`])
  const atThisHead = originHead === headNow && headNow === headAtStart
  check(
    'T125',
    'Two independent official runs at exact HEAD',
    /^A99-\d{13}$/.test(runId) && fixturesOfThisRun === stagedClaims.length && atThisHead && headNow.length === 40,
    `run ${runId} (${ciRun}) at HEAD ${headNow.slice(0, 12)} used only fixtures, members, attempts and evidence it created itself (${fixturesOfThisRun} of ${stagedClaims.length} Claims created in this run; ${earlierRuns.length} earlier run(s) in this checkout); each official run is its own CI job on a fresh runner and database, and the compare job (E1–E8) requires two of them at one HEAD`,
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
  const TRACKING = `${a99Branch}...origin/${a99Branch}`
  const trackingNow = git('status -sb').split(/\r?\n/)[0]
  const dirtyNow = git('status --porcelain').split(/\r?\n/).filter(Boolean)
  check(
    'T127',
    'Clean tree and remote HEAD parity',
    atThisHead && trackingNow === `## ${TRACKING}` && dirtyAtStart.length === 0 && dirtyNow.length === 0 && git('rev-parse origin/main') === originMain,
    `${trackingNow}; HEAD ${headNow.slice(0, 12)} ${atThisHead ? '=' : '≠'} origin/${a99Branch} from start to end; the worktree was clean at the start and is clean now (${dirtyNow.length} path(s)); origin/main unchanged`,
  )
  // The nested evidence: every original FAIL line of every level, verbatim, read from the raw log each parent ran and
  // judged, with its level, rule and re-proof; and every pg client warning in the nested logs, verbatim, with the suite in
  // whose output it appears (change 2.2, safeguard 2).
  const nestedEvidence = nested.entries
  const uncategorized = nestedEvidence.filter((e) => e.rule === null)
  const unproved = nestedEvidence.filter((e) => e.rule !== null && !prover.proved(e))
  const nestedTexts: { name: string; text: string }[] = [
    { name: a98Log, text: a98Chain.output },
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
  const evidenceLog = `a99-nested-evidence-${runId}.log`
  const proofKinds = [...new Set(nestedEvidence.flatMap((e) => e.rule?.proofs ?? []))].sort()
  const evidenceText = [
    `A9.9 — nested regression evidence, run ${runId} at HEAD ${headNow}`,
    'Every original FAIL line of every nested level, verbatim, with the written rule of its own suite and check (category BRANCH | HEAD | SCOPE | AGGREGATE, and the cause it names) and whether that cause was re-proved on this branch.',
    'A cut line (its parent kept 300 characters) is proved through the same check of the same suite printed in full in another chain.',
    '',
    '== raw logs, each found through the digest its parent printed',
    `A9.8 ${a98Log} (this suite's own capture)`,
    ...nested.logs.map((l) => `${l.outer} ${l.name || '(not named by its parent)'} ${l.sha256 || '-'} ${l.verified ? 'digest verified' : 'NOT VERIFIED'}`),
    `${nested.compared} nested lines printed by the parents each begin a line of the child's log; disagreeing: ${nested.disagreeing.length}${nested.disagreeing.length ? ` (${nested.disagreeing.slice(0, 5).join(' | ')})` : ''}`,
    '',
    '== what each proof re-proves on this branch',
    ...proofKinds.map((kind) => `${kind}: ${PROOF_TEXT[kind as keyof typeof PROOF_TEXT]}`),
    '',
    '== branch facts',
    ...Object.entries(nestedFacts.checks).map(([name, ok]) => `${name}: ${ok}`),
    `tables outside main's migrations: ${nestedFacts.offMainTables.join(', ') || 'none'}; changed paths: ${nestedFacts.changedPaths.length}; outside the A9.9 allowlist: ${nestedFacts.outOfScope.length}`,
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
  for (const id of a98Failing) if (RULES['A9.8']?.[id]) state.notApplicable += 1
  const categoryCounts = (['BRANCH', 'HEAD', 'SCOPE', 'AGGREGATE'] as const).map((c) => `${nestedEvidence.filter((e) => e.rule?.category === c).length} ${c}`).join(', ')
  const levels = new Set(nestedEvidence.map((e) => e.full[e.full.length - 1]))
  const registerLog = `a99-evidence-register-${runId}.log`
  const verdictRecord = state.printed.filter((line) => /^\[A9\.9\] T\d{3} /.test(line)).map((line) => `${line.match(/T\d{3}/)?.[0]} ${/ \.{3,} PASS/.test(line) ? 'PASS' : 'FAIL'}`)
  const verdictSha = sha256Of(Buffer.from(verdictRecord.join('\n'), 'utf8'))
  const ownLogs = [a98Log, evidenceLog, warningLog, lintLog, buildLog, a64Log]
  const sources = [
    ...ownLogs.map((name) => ({ name, by: 'A9.9', expected: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' })),
    ...[...a98Digests.entries()].map(([name, sha]) => ({ name, by: 'A9.8', expected: sha })),
  ]
  const evidenceSources = sources.map((s) => ({ ...s, actual: existsSync(s.name) ? sha256Of(readFileSync(s.name)) : 'MISSING' }))
  // The exact committed bytes, final newline included. The text used elsewhere has its trailing whitespace removed.
  const registerBytes = committedBlob(REGISTER_DOC)
  const registerSha = sha256Of(registerBytes)
  const registerExact = registerBytes.length > 0 && registerBytes.length === Number(gitArgs(['cat-file', '-s', `HEAD:${REGISTER_DOC}`]))
  const registerText = [
    `A9.9 — evidence source register, run ${runId} at HEAD ${headNow} (branch ${a99Branch}, tree ${treeOf(headNow)})`,
    `contracts ${REMIT_CONTRACT}, ${HANDOFF_CONTRACT}; register ${REGISTER_DOC} SHA-256 ${registerSha}`,
    `verdicts of the ${verdictRecord.length} checks before T128 (T126 is judged last): ${verdictRecord.filter((v) => v.endsWith('PASS')).length} PASS, ${verdictRecord.filter((v) => v.endsWith('FAIL')).length} FAIL; SHA-256 ${verdictSha}`,
    `server log ${serverLogPath ?? 'NOT FOUND'}; ${ciRun}`,
    ...evidenceSources.map((s) => `${s.name}\tproduced by ${s.by}\tSHA-256 ${s.actual}${s.actual === s.expected ? '' : ` (expected ${s.expected})`}`),
    '',
  ].join('\n')
  writeFileSync(registerLog, registerText)
  const ownDigests = [...ownLogs, registerLog].map((name) => ({ name, sha: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' }))
  check(
    'T128',
    'Original SHA-256 log manifests verified',
    registerExact && registerText.includes(registerSha) && ownDigests.every((d) => d.sha !== 'MISSING') && sha256Of(Buffer.from(a98Chain.output)) === ownDigests[0].sha && sha256Of(Buffer.from(evidenceText)) === ownDigests[1].sha && sha256Of(Buffer.from(registerText)) === ownDigests[ownDigests.length - 1].sha &&
      evidenceSources.every((s) => s.actual === s.expected && s.actual !== 'MISSING') && a98Digests.size >= 3 && evidenceSources.every((s) => registerText.includes(s.name)),
    `${ownDigests.map((d) => `backend/${d.name} ${d.sha}`).join('; ')}; each re-read from disk equals what this run wrote; all ${evidenceSources.length - ownLogs.length} logs A9.8 named with a digest are kept and match it; backend/${registerLog} lists all ${evidenceSources.length} sources and the approval register's SHA-256 ${registerSha} over its ${registerBytes.length} exact committed bytes`,
  )
  const recordComplete = same(verdictRecord.map((v) => v.slice(0, 4)), expectedIds(127).filter((id) => id !== 'T126')) && registerText.includes(verdictSha) && registerText.includes(headNow)
  check(
    'T129',
    'E1-E8 compare; nested differences explained',
    state.failed === 0 && recordComplete && atThisHead && a98Ran && nested.complete && a98Top.length === a98Failing.length && uncategorized.length === 0 && unproved.length === 0 && nestedEvidence.every((e) => evidenceText.includes(`[${e.rule?.category}] ${e.line}`)) &&
      unattributed.length === 0 && nestedWarnings.every((w) => evidenceText.includes(w.text)) && answered().every(noConclusion),
    uncategorized.length > 0
      ? `not a documented branch-only item of its level: ${uncategorized.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
      : unproved.length > 0
        ? `cause not re-proved on this branch: ${unproved.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
        : unattributed.length > 0
          ? `pg client warnings in the nested logs with no originating suite: ${unattributed.map((w) => `${w.name}:${w.line}`).join(', ').slice(0, 300)}`
          : `all ${nestedEvidence.length} original nested FAIL lines of ${levels.size} levels (A9.8 ${a98Top.length}; ${nestedEvidence.filter((e) => e.cut).length} cut by their parent) are kept verbatim in backend/${evidenceLog}, each a written rule of its own suite and check (${categoryCounts}) whose cause is re-proved on this branch; ${nestedWarnings.length} inherited pg client warning(s) are kept with their originating suite (${[...new Set(nestedWarnings.map((w) => w.origin))].join(', ') || 'none'}); this run's comparable record (HEAD, tree, contract, verdicts T001–T125 and T127, SHA-256 ${verdictSha.slice(0, 12)}…) is in backend/${registerLog} for the CI compare job, which requires 0 divergent verdicts`,
  )
  const merged = gitOk(`merge-base --is-ancestor ${headNow} origin/main`)
  const branchMerges = gitArgs(['rev-list', '--merges', 'origin/main..HEAD']).split(/\r?\n/).filter(Boolean)
  // T130: the pull request itself is proved, never assumed. GitHub's REST API must list exactly one open, non-draft,
  // unmerged PR from this branch into main of this repository whose head is this run's exact pushed HEAD, and
  // refs/pull/<n>/head on origin must agree. With no open PR the check FAILs as PENDING (a pre-PR execution claims no
  // PR); an unreadable API FAILs as NOT VERIFIED. This lookup is the harness's only non-loopback connection and is made
  // after T078 has judged this process's connections.
  type OpenPull = { number: number; state: string; draft?: boolean; merged_at: string | null; base: { ref: string; repo: { full_name: string } | null }; head: { ref: string; sha: string; repo: { full_name: string } | null }; user: { login: string } | null }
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
    const query = `state=open&head=${encodeURIComponent(`${PR_REPO.split('/')[0]}:${a99Branch}`)}&per_page=100`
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
        pull.head.ref === a99Branch && pull.head.repo?.full_name === PR_REPO ? '' : `head branch ${pull.head.repo?.full_name ?? '?'}:${pull.head.ref}`,
        pull.head.sha === headNow ? '' : `head ${pull.head.sha.slice(0, 12)} ≠ HEAD ${headNow.slice(0, 12)}`,
        pullRefSha === headNow ? '' : `refs/pull/${pull.number}/head ${pullRefSha.slice(0, 12) || 'absent'} ≠ HEAD`,
      ].filter(Boolean)
    : []
  const pullVerified = originIsRepo && pull !== null && pullMismatches.length === 0
  // Decision Record v2, 1.2: the register names the independent account that approves and merges. Until it does, or when
  // the PR's author is that account, this check fails.
  const approver = registerFlat.match(/\*\*Independent approving account:\*\* `([A-Za-z0-9-]+)`/)?.[1] ?? ''
  const author = pull?.user?.login ?? ''
  const independent = approver !== '' && author !== '' && approver.toLowerCase() !== author.toLowerCase()
  const pullStatus = !originIsRepo
    ? `origin is not ${PR_REPO}, so no PR can be verified`
    : openPulls === null
      ? `PR submission NOT VERIFIED: ${lookupProblem}; nothing is claimed`
      : openPulls.length === 0
        ? `PR submission PENDING: GitHub lists no open pull request from ${a99Branch}; this is a pre-PR execution and claims no PR`
        : openPulls.length > 1
          ? `more than one open pull request from ${a99Branch}: ${openPulls.map((p) => `#${p.number}`).join(', ')}`
          : pullMismatches.length > 0
            ? `open PR #${pull?.number} does not match: ${pullMismatches.join('; ')}`
            : `open PR #${pull?.number} (not draft, unmerged) from ${a99Branch} into main of ${PR_REPO}; its head ${headNow.slice(0, 12)} is this run's exact pushed HEAD, per the API and refs/pull/${pull?.number}/head`
  check(
    'T130',
    'Open PR exact base/head and no self-merge',
    pullVerified && independent && branchMerges.length === 0 && !merged && dirtyNow.length === 0 && registerFlat.includes('**R-A95-1 and A10-RISK-01 stay OPEN. Self-merge is prohibited.**'),
    `${pullStatus} (API read ${tokenUsed ? "with the CI job's read-only token" : 'anonymously'}); tree ${treeOf(headNow).slice(0, 12)}; this branch holds no merge commit and HEAD is not yet on main (${merged ? 'MERGED' : 'unmerged'}): it is never merged by its author; the independent approving account in the register is ${approver || 'NOT NAMED YET'} and the PR's author is ${author || 'not known'}${independent ? '' : ' — NO INDEPENDENT APPROVAL IS SHOWN'}; the register keeps R-A95-1 and A10-RISK-01 OPEN; formal owner acceptance is separate from this output`,
  )

  // Judged and printed after every other check, so that it can only pass when the whole run does. One run never proves the
  // other: the two-run acceptance is the compare job's own statement, made after both runs have finished.
  const others126 = { passed: state.passed, failed: state.failed }
  const everyOther126 = expectedIds(130).filter((id) => id !== 'T126')
  check(
    'T126',
    'Both runs exactly 130/130',
    others126.failed === 0 && others126.passed === 129 && same(printedIds(), everyOther126) && same(contractsAdded, CONTRACTS_ADDED) && contractsLost.length === 0,
    `this run, judged after all other checks: ${others126.passed} of the other 129 PASS, ${others126.failed} FAIL; the contract registry is main's ${contractsAt('origin/main').length} literals plus exactly ${contractsAdded.join(', ') || 'none'}${contractsLost.length ? ` — LOST: ${contractsLost.join(', ')}` : ''}; this is one run only and establishes no two-run acceptance: the compare job states that after both runs have finished, and only when each is a complete 130/130 and E1–E8 PASS`,
  )

  say(`\n[${TAG}] run ${runId} — HEAD ${git('rev-parse HEAD')}`)
  if (state.failures.length > 0) {
    say(`[${TAG}] ${state.failures.length} FAILED:`)
    for (const failure of state.failures) say(`          ${failure}`)
  }
  if (state.notApplicable > 0) say(`[${TAG}] ${state.notApplicable} nested item(s) reported N/A with an explicit reason (never a substantive check)`)
  say(`[${TAG}] automated summary: ${state.passed}/${state.passed + state.failed} PASS`)
  say(state.failed === 0 && state.passed === 130 ? `[${TAG}] A9.9 RUN COMPLETE, 130/130 (this run only; the two-run acceptance is stated by the compare job; engineering only; synthetic remittance evidence is never a payment, an adjudication or a receivable)` : `[${TAG}] A9.9 FINAL FAIL`)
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
  .finally(() => Promise.all([prisma.$disconnect(), disconnectOutboxWriter(), disconnectTransportWriter(), disconnectInboundWriter(), disconnectRemittanceWriter()]))
