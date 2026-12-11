import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { prisma } from '../../shared/database/prisma.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { auth } from '../../shared/auth/auth.ts'
import { formatDateOnly } from '../../shared/rules/date-only.ts'
import { withReadSnapshot } from '../../shared/database/read-snapshot.ts'
import { callApi, extractCookieHeader } from '../a1-foundation/integration.http.ts'
import { recordValidationRunInTransaction } from '../../modules/validation-run/validation-run.recorder.ts'
import { activateReferenceDatasetVersion, importReferenceDataset, importReferenceDatasetVersion, validateReferenceDatasetVersion } from '../../modules/reference-dataset/reference-dataset.maintenance.ts'
import { importRelease, recordRightsDecision, registerDatasetCodeSystem } from '../../modules/coding-release/coding-release.service.ts'
import { findLatestRights } from '../../modules/coding-release/coding-release.repository.ts'
import { evaluateCodingRelease, recordCodingReceipts, recordValidationScope } from '../../modules/coding-validation/coding-validation.service.ts'
import { verificationStatuses } from '../../modules/coding-validation/coding-validation.types.ts'
import { packageSealSha256 } from '../../modules/claim-evidence/claim-evidence.hash.ts'
import { getFrozenSubmission } from '../../modules/claim-submission/claim-submission.service.ts'
import { PROFILE_CONTRACT_VERSION } from '../../modules/claims-exchange-profile/claims-exchange-profile.types.ts'
import { fitsRoute } from '../../modules/claims-exchange-profile/claims-exchange-profile.usability.ts'
import { ROUTE_SELECT_CONTRACT } from '../../modules/claims-exchange-route/route.types.ts'
import { selectRouteCandidateOf } from '../../modules/claims-exchange-route/route.service.ts'
import { EXCHANGE_INTENT_CONTRACT } from '../../modules/exchange-intent/exchange-intent.types.ts'
import { decodeFrozenPayload, type DecodedPayload } from '../../modules/dubai-claim-mapping/map.decoder.ts'
import { mapFrozenClaim, valueTreeOf } from '../../modules/dubai-claim-mapping/map.mapper.ts'
import {
  codingRightsOutcome,
  externalModeFailures,
  frozenDigestFailures,
  identityMatches,
  mappingIdentitySha256Of,
  packageFailures,
  resolveSyntheticBinding,
  routeAndScopeFailures,
  type BindingRow,
} from '../../modules/dubai-claim-mapping/map.policy.ts'
import {
  SYNTHETIC_PACKAGE,
  SYNTHETIC_PACKAGE_SHA256,
  externalRegistrySize,
  packageBytes,
  selectPackage,
  validateMappedBytes,
  validatePackage,
  type PinnedSchema,
} from '../../modules/dubai-claim-mapping/map.schema.ts'
import { prepareDubaiMapping, prepareDubaiMappingDetailOf, prepareDubaiMappingOf, resolveMappingInputsOf } from '../../modules/dubai-claim-mapping/map.service.ts'
import {
  CONTRACT_PAIR,
  DUBAI_MAP_CONTRACT,
  DUBAI_MAPPING_IDENTITY_KEYS,
  MAPPING_TABLE_VERSION,
  MESSAGES,
  REQUIRED_PERMISSIONS,
  RESULT_KEYS,
  SYNTHETIC_BINDING_SOURCE,
  failureCodes,
  mappingModes,
  messageFamilies,
  verdicts,
  type DubaiMappingIdentity,
} from '../../modules/dubai-claim-mapping/map.types.ts'
import {
  RunAborted,
  TAG,
  childEnv,
  committedBlob,
  committedCode,
  committedFiles,
  committedProductionCodeOf,
  committedText,
  connectionHosts,
  createReporter,
  git,
  gitArgs,
  gitOk,
  importsOf,
  isLoopback,
  pause,
  pgWarnings,
  run,
  same,
  sameSet,
  sha256Of,
  stable,
  suiteLines,
  type SuiteLine,
} from './a94-support.ts'

// A9.4 — focused acceptance for Dubai Claim Mapping & Schema Conformance (A9-DUBAI-MAP-1, packet v3, T001–T130).
//
// Every facility, regulatory profile, clinician, assignment, payer, contract, tariff, code, patient, Encounter, Claim,
// line, diagnosis, pricing run, assessment, approval, freeze, correction link and A2.9 identifier is created through
// its accepted owner route by synthetic members of two synthetic organizations, and every A9.1 configuration through
// the A9.1 routes. The READY_FOR_REVIEW validation runs are recorded through the A5.7 recorder (and, for A5-VAL-2, the
// CRG coding-release findings and receipts on the same transaction), exactly as the merged CRG-01B acceptance records
// them; the synthetic CRG editions, rights and the one SYNTHETIC validation scope go through the CRG writers. No
// REGULATORY scope is ever recorded: every real DHA scope stays disabled.
//
// Owner states no route can produce are planted the accepted ways only, inside a transaction that is ALWAYS rolled
// back (the A6.7 precedent, session_replication_role = replica): altered frozen bytes, a removed evidence package, a
// wrong seal, an inexact contract pair and a re-sealed undecodable payload. Test-memory copies prove the pure rules.
//
// V2 and the Dubai route (disclosed in the register): an A6-SUBMISSION-2 freeze exists only under an ENABLED CRG
// scope, which is SYNTHETIC (SYN- authority) while every DHA scope stays disabled, and the Dubai route is usable only
// on an AE-DU/DHA profile. A V2 freeze therefore never reaches a usable Dubai route here: its API answer is BLOCKED
// [PROFILE_UNUSABLE], and the V2 mapping and the R4 rights rule are proved by the pure functions on that real freeze's
// bytes and real CRG rights rows. Nothing in this suite connects to, tests against or sends anything to any external
// system.

const { state, say, check, section, progress } = createReporter()

const runId = `A94-${Date.now()}`
const runToken = runId.toLowerCase().replace(/[^a-z0-9]/g, '')
const baseUrl = process.env.A1_IT_BASE_URL as string
const adminEmail = process.env.A1_IT_ADMIN_EMAIL as string
const adminPassword = process.env.A1_IT_ADMIN_PASSWORD as string
const org = process.env.A1_IT_ORGANIZATION_ID as string
const otherOrg = process.env.A1_IT_OTHER_ORGANIZATION_ID as string
const dbContainer = process.env.A3_IT_DB_CONTAINER ?? 'sbn-billing-db-1'
const a94Branch = 'feature/a9-4-dubai-claim-mapping'
const a93Branch = 'feature/a9-3-exchange-intent'
const a92Branch = 'feature/a9-2-route-selection'
const a91Branch = 'feature/a9-1-integration-profile-governance'
const a810Branch = 'feature/a8-10-phase-closure'
// The accepted merges this branch stands on, as the start gate and the register record them.
const A93_MERGE = '17146fd1890bfba20b0d893b68ea7df4276f6937'
const A93_ACCEPTED_HEAD = '2004b72'
const A92_MERGE = '6445566ad0872136c79340af5584d662541da41f'
const A92_ACCEPTED_HEAD = '49aa054'
const A91_MERGE = '5cd1bc2cd046dcec8123dae037e8a0f977acf3c0'
const A91_ACCEPTED_HEAD = '7d57ef3eae1f19798efa820d05ff61d3fbdcd7d3'
const A810_MERGE = '1991bc49eb5578cbf4b46a6707287906f6fb91b4'
const A810_ACCEPTED_HEAD = 'c5b544c89ab1c425f186df5f0e367d940d73fb73'
const CRGA_MERGE = 'c8ebf2c4cc385dadeaacafca0bca69db5c534b7a'
const CRGB_MERGE = '4869df3c81ac4af5dcec988768666f7acd3d809e'
const MISSING = '11111111-1111-4111-8111-111111111111'
const MODULE_DIR = 'backend/src/modules/dubai-claim-mapping'
const HARNESS_DIR = 'backend/src/integration/a9-dubai-claim-mapping'
const FIXTURE_DIR = 'fixtures/a9/dubai/synthetic-only'
const REGISTER_DOC = 'docs/A9_Dubai_Claim_Mapping_Contract.md'
const SCRIPT = 'test:a9:dubai-claim-mapping'
const SCRIPT_COMMAND = 'node --env-file=.env src/integration/a9-dubai-claim-mapping/a9-dubai-claim-mapping.integration.ts'
const A93_SCRIPT = 'test:a9:exchange-intent'
const MODULE_FILES = [
  'map.types.ts',
  'map.validation.ts',
  'map.decoder.ts',
  'map.policy.ts',
  'map.mapper.ts',
  'map.schema.ts',
  'map.owner-readers.ts',
  'map.service.ts',
  'map.route.ts',
  'map.mapper.test.ts',
  'map.decoder.test.ts',
  'map.schema.test.ts',
].map((f) => `${MODULE_DIR}/${f}`)
const UNIT_TESTS = ['map.mapper.test.ts', 'map.decoder.test.ts', 'map.schema.test.ts'].map((f) => `${MODULE_DIR}/${f}`)
const FIXTURE_FILES = ['SBN-SYNTHETIC-DUBAI-CLAIM-1.package.json', 's1-golden-input.json', 's1-golden-output.xml'].map((f) => `${FIXTURE_DIR}/${f}`)
// §9 — the additive-only paths besides the new module, harness, fixtures and register.
const ALLOWED = ['backend/src/app.ts', 'backend/package.json', 'tools/regression/pr-suite.txt', REGISTER_DOC]
const A6_OWNER_DIRS = ['backend/src/modules/claim-submission', 'backend/src/modules/claim-evidence', 'backend/src/modules/claim-payload', 'backend/src/modules/claim-lifecycle', 'backend/src/modules/claim-correction']
const CRG_OWNER_DIRS = ['backend/src/modules/coding-release', 'backend/src/modules/coding-validation']
const A9_OWNER_DIRS = ['backend/src/modules/claims-exchange-profile', 'backend/src/modules/claims-exchange-route', 'backend/src/modules/exchange-intent']
// The packet's vocabulary (§4), copied here from packet v3 so that the code is judged against it.
const PACKET = {
  families: ['CLAIM_SUBMISSION'],
  modes: ['SYNTHETIC_FIXTURE', 'EXTERNAL_SCHEMA'],
  verdicts: ['SYNTHETIC_CONFORMANT', 'SOURCE_CONFORMANT', 'BLOCKED', 'SOURCE_NOT_ESTABLISHED', 'INTEGRITY_CONFLICT'],
  failures: [
    'UNSUPPORTED_PAYLOAD', 'ROUTE_MISMATCH', 'PROFILE_UNUSABLE', 'PAYLOAD_DIGEST_MISMATCH', 'MISSING_FIELD', 'AMBIGUOUS_MAPPING', 'CODE_RIGHTS_BLOCKED', 'SCHEMA_MISSING', 'SCHEMA_INVALID', 'SCOPE_MISMATCH',
  ],
  resultKeys: [
    'contractVersion', 'submissionId', 'claimId', 'organizationId', 'facilityId', 'submissionContractVersion', 'payloadSchemaVersion', 'payloadSha256', 'messageFamily', 'mode', 'routeType', 'environment',
    'routeCandidateContract', 'routeProfileVersionId', 'routeFingerprintSha256', 'schemaPackage', 'codingVerificationStatus', 'lifecycleState', 'verdict', 'failures', 'sourceBindingSha256', 'outputByteLength',
    'outputSha256', 'identity', 'externalReady', 'transportAuthorized', 'evaluatedAt',
  ],
  identityKeys: [
    'contractVersion', 'mappingTableVersion', 'submissionId', 'payloadSchemaVersion', 'payloadSha256', 'facilityId', 'messageFamily', 'mode', 'routeType', 'environment', 'routeCandidateContract',
    'routeProfileVersionId', 'routeFingerprintSha256', 'schemaPackageId', 'schemaPackageSha256', 'sourceBindingSha256', 'verdict', 'outputSha256', 'outputByteLength', 'mappingIdentitySha256',
  ],
  permissions: ['claimFreeze.read', 'codingRelease.read', 'facility.read', 'integrationProfile.read', 'external_identifier.read'],
}
const DUBAI_ROUTE = 'DUBAI_DHPO_ECLAIMLINK'
const SYNTHETIC_ROUTE = 'CONTROLLED_SYNTHETIC'
const FAMILY = 'CLAIM_SUBMISSION'
const SYN = 'SYNTHETIC_FIXTURE'
const EXT = 'EXTERNAL_SCHEMA'
const SERVICE_DATE = '2026-06-15'
const [VERIFIED_STATUS, LEGACY_STATUS] = verificationStatuses
const NOT_COMMITTED = 'A94_ROLLED_BACK'

async function main() {
  for (const [key, value] of Object.entries({ baseUrl, adminEmail, adminPassword, org, otherOrg })) if (!value) throw new Error(`missing integration env for ${key}`)
  const driverWarnings: string[] = []
  process.on('warning', (warning) => {
    if (/Calling client\.query\(\) when the client is already executing a query/.test(warning.message)) driverWarnings.push(warning.message)
  })

  const headAtStart = git('rev-parse HEAD')
  say(`[${TAG}] A9.4 Dubai claim mapping and schema conformance (${DUBAI_MAP_CONTRACT}) — run ${runId}`)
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
    if (!(await waitFor(async () => (await ready()) === 200, 60_000))) throw new RunAborted(`the API at ${baseUrl} is not ready before ${what}; start it with \`npm start\``)
  }

  // A synthetic partial role left by an interrupted earlier run (T032) is removed before anything is judged.
  const removeSyntheticRoles = async () => {
    for (const role of await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_A94_' } }, select: { id: true } })) {
      await prisma.membershipRole.deleteMany({ where: { roleId: role.id } })
      await prisma.rolePermission.deleteMany({ where: { roleId: role.id } })
      await prisma.role.delete({ where: { id: role.id } })
    }
  }
  await removeSyntheticRoles()

  // ---------------------------------------------------------------- 01: start and scope (T001–T010)
  section('01 Start and scope: the A9.3, A9.2, A9.1 and A8.10 merges, the owner contract literals, CRG-B intact, a clean synchronized base, the §9 allowlist, the A6.7 contracts unchanged, no migration, the register')
  const branch = git('rev-parse --abbrev-ref HEAD')
  const originMain = git('rev-parse origin/main')
  const shortMain = originMain.slice(0, 7)
  const onMainAndHead = (sha: string) => sha.length === 40 && gitOk(`merge-base --is-ancestor ${sha} origin/main`) && gitOk(`merge-base --is-ancestor ${sha} HEAD`)
  const treeOf = (sha: string) => gitArgs(['rev-parse', `${sha}^{tree}`])
  const mergeOf = (name: string) => gitArgs(['log', 'origin/main', '--merges', `--grep=${name}$`, '-n', '1', '--format=%H'])
  const dirtyAtStart = git('status --porcelain').split(/\r?\n/).filter(Boolean)
  const localMain = gitArgs(['rev-parse', '--verify', '--quiet', 'refs/heads/main'])
  const originBranchHead = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a94Branch}`])
  const a93Merge = mergeOf(a93Branch)
  const a93Second = gitArgs(['rev-parse', `${A93_MERGE}^2`])
  check(
    'T001',
    'A9.3 FINAL PASS and merge ancestor confirmed',
    a93Merge === A93_MERGE && committedText(REGISTER_DOC).includes('| A9.3 (FINAL PASS) | #116 | `17146fd1890bfba20b0d893b68ea7df4276f6937` |') && onMainAndHead(A93_MERGE) && a93Second.startsWith(A93_ACCEPTED_HEAD) && treeOf(A93_MERGE) === treeOf(a93Second) && gitOk(`merge-base --is-ancestor ${A92_MERGE} ${A93_MERGE}`),
    `A9.3 merged as ${a93Merge.slice(0, 7) || 'NOT FOUND'} (PR #116, FINAL PASS), an ancestor of origin/main ${shortMain} and of HEAD; its second parent is the accepted HEAD ${a93Second.slice(0, 7)} and the trees are equal`,
  )
  const a92Merge = mergeOf(a92Branch)
  const a91Merge = mergeOf(a91Branch)
  check(
    'T002',
    'A9.2 and A9.1 merged ancestors confirmed',
    a92Merge === A92_MERGE && onMainAndHead(A92_MERGE) && gitArgs(['rev-parse', `${A92_MERGE}^2`]).startsWith(A92_ACCEPTED_HEAD) && treeOf(A92_MERGE) === treeOf(`${A92_MERGE}^2`) &&
      a91Merge === A91_MERGE && onMainAndHead(A91_MERGE) && gitArgs(['rev-parse', `${A91_MERGE}^2`]) === A91_ACCEPTED_HEAD && treeOf(A91_MERGE) === treeOf(A91_ACCEPTED_HEAD) &&
      gitOk(`merge-base --is-ancestor ${A91_MERGE} ${A92_MERGE}`),
    `A9.2 merged as ${a92Merge.slice(0, 7) || 'NOT FOUND'} (PR #115; tree = accepted HEAD ${A92_ACCEPTED_HEAD}); A9.1 merged as ${a91Merge.slice(0, 7) || 'NOT FOUND'} (PR #114; tree = accepted HEAD ${A91_ACCEPTED_HEAD.slice(0, 7)}), before A9.2; both ancestors of main and HEAD`,
  )
  const a810Merge = mergeOf(a810Branch)
  check(
    'T003',
    'A8.10 exact accepted merge ancestor confirmed',
    a810Merge === A810_MERGE && onMainAndHead(A810_MERGE) && gitArgs(['rev-parse', `${A810_MERGE}^2`]) === A810_ACCEPTED_HEAD && treeOf(A810_MERGE) === treeOf(A810_ACCEPTED_HEAD) &&
      gitOk(`merge-base --is-ancestor ${A810_MERGE} ${A91_MERGE}`),
    `A8.10 merged as ${a810Merge.slice(0, 7) || 'NOT FOUND'} (FINAL PASS; tree = accepted HEAD ${A810_ACCEPTED_HEAD.slice(0, 7)}), an ancestor of the A9.1 merge, of main and of HEAD`,
  )
  const ownerFilesUnchanged = (dirs: string[]) => {
    const files = dirs.flatMap((dir) => committedFiles(dir))
    const changed = files.filter((f) => committedText(f) !== committedText(f, 'origin/main'))
    return { files, changed }
  }
  const a9Owners = ownerFilesUnchanged(A9_OWNER_DIRS)
  check(
    'T004',
    'A9.1/2/3 owner contract literals pinned',
    PROFILE_CONTRACT_VERSION === 'A9-PROFILE-1' && ROUTE_SELECT_CONTRACT === 'A9-ROUTE-SELECT-1' && EXCHANGE_INTENT_CONTRACT === 'A9-EXCHANGE-INTENT-1' && a9Owners.files.length >= 20 && a9Owners.changed.length === 0 &&
      committedCode(`${MODULE_DIR}/map.types.ts`).includes("export const ROUTE_CANDIDATE_CONTRACT = 'A9-ROUTE-SELECT-1' as const"),
    `${PROFILE_CONTRACT_VERSION}, ${ROUTE_SELECT_CONTRACT} and ${EXCHANGE_INTENT_CONTRACT}; all ${a9Owners.files.length} A9.1, A9.2 and A9.3 files byte-identical to main${a9Owners.changed.length ? ` — CHANGED: ${a9Owners.changed.join(', ')}` : ''}; A9.4 binds the candidate contract ${ROUTE_SELECT_CONTRACT} literally`,
  )
  const crgOwners = ownerFilesUnchanged(CRG_OWNER_DIRS)
  check(
    'T005',
    'CRG Checkpoint B intact',
    onMainAndHead(CRGA_MERGE) && onMainAndHead(CRGB_MERGE) && crgOwners.files.length >= 8 && crgOwners.changed.length === 0,
    `CRG-A ${CRGA_MERGE.slice(0, 7)} (PR #103) and CRG-B ${CRGB_MERGE.slice(0, 7)} (PR #105) are ancestors of main and HEAD; all ${crgOwners.files.length} coding-release and coding-validation files byte-identical to main${crgOwners.changed.length ? ` — CHANGED: ${crgOwners.changed.join(', ')}` : ''}`,
  )
  const tracking = git('status -sb').split(/\r?\n/)[0]
  const branchMerges = git('rev-list --merges origin/main..HEAD').split(/\r?\n/).filter(Boolean)
  const branchCommits = git('rev-list origin/main..HEAD').split(/\r?\n/).filter(Boolean)
  const foreignHolders = branchCommits.flatMap((sha) =>
    gitArgs(['branch', '-r', '--contains', sha]).split(/\r?\n/).map((b) => b.trim()).filter((b) => b && b !== `origin/${a94Branch}` && !b.startsWith('origin/HEAD')),
  )
  check(
    'T006',
    'Feature branch based on clean synchronized main',
    dirtyAtStart.length === 0 && originBranchHead === headAtStart && (localMain === '' || localMain === originMain) && branch === a94Branch && gitArgs(['merge-base', 'HEAD', 'origin/main']) === originMain &&
      tracking.includes(`origin/${a94Branch}`) && !/ahead|behind/.test(tracking) && branchCommits.length >= 1 && branchMerges.length === 0 && foreignHolders.length === 0,
    `branch ${branch}; working tree ${dirtyAtStart.length === 0 ? 'clean' : `NOT clean (${dirtyAtStart.length} path(s))`}; HEAD ${headAtStart.slice(0, 12)} ${originBranchHead === headAtStart ? '=' : '≠'} origin/${a94Branch} (${originBranchHead.slice(0, 12) || 'not pushed'}); origin/main ${shortMain} is the merge base; ${tracking}; ${branchCommits.length} commit(s) of this branch alone, no merge commit${foreignHolders.length ? ` — ALSO IN ${[...new Set(foreignHolders)].join(', ')}` : ''}`,
  )
  const changedPaths = git('diff --name-only origin/main...HEAD').split(/\r?\n/).filter(Boolean)
  const ownPath = (p: string) => MODULE_FILES.includes(p) || p.startsWith(`${HARNESS_DIR}/`) || FIXTURE_FILES.includes(p) || ALLOWED.includes(p)
  const outOfScope = changedPaths.filter((p) => !ownPath(p))
  const moduleNow = committedFiles(MODULE_DIR)
  const fixturesNow = committedFiles(FIXTURE_DIR)
  const appDiff = gitArgs(['diff', 'origin/main...HEAD', '--', ':(top)backend/src/app.ts']).split(/\r?\n/)
  const addedAppLines = appDiff.filter((l) => /^\+[^+]/.test(l)).map((l) => l.slice(1).replace(/\r$/, ''))
  const removedAppLines = appDiff.filter((l) => /^-[^-]/.test(l))
  const prSuite = committedText('tools/regression/pr-suite.txt').trim()
  const pkgHead = JSON.parse(committedText('backend/package.json') || '{}')
  const pkgMain = JSON.parse(committedText('backend/package.json', 'origin/main') || '{}')
  const scriptsAdded = Object.keys(pkgHead.scripts ?? {}).filter((k) => !(k in (pkgMain.scripts ?? {})))
  const scriptsChanged = Object.keys(pkgMain.scripts ?? {}).filter((k) => pkgHead.scripts?.[k] !== pkgMain.scripts[k])
  const pkgRest = (p: any) => JSON.stringify({ ...p, scripts: undefined })
  const lockOrFrontendPkg = changedPaths.filter((p) => /package-lock\.json$|bun\.lockb?$|yarn\.lock$|pnpm-lock\.yaml$|frontend\/package\.json$/.test(p))
  const laterWriterPaths = changedPaths.filter((p) => /outbox|transport|dispatch|inbound|acknowledg|retry|remittance|a9-5|a9-6|a9-7|a9-8|a9-9/i.test(p))
  check(
    'T007',
    'Scope allowlist excludes A9.5–A9.9 writers',
    changedPaths.length > 0 && outOfScope.length === 0 && sameSet(moduleNow, MODULE_FILES) && sameSet(fixturesNow, FIXTURE_FILES) && removedAppLines.length === 0 &&
      same(addedAppLines, ["import { dubaiClaimMappingRouter } from './modules/dubai-claim-mapping/map.route.ts'", "app.use('/api/claim-submissions', dubaiClaimMappingRouter)"]) && prSuite === SCRIPT &&
      same(scriptsAdded, [SCRIPT]) && pkgHead.scripts?.[SCRIPT] === SCRIPT_COMMAND && scriptsChanged.length === 0 && pkgRest(pkgHead) === pkgRest(pkgMain) && lockOrFrontendPkg.length === 0 && laterWriterPaths.length === 0,
    outOfScope.length === 0
      ? `${changedPaths.length} path(s): the ${moduleNow.length} module files, the harness, the ${fixturesNow.length} fixtures, the register and the three additive changes; app.ts gains exactly one import and one app.use; one script (${scriptsAdded.join(', ')}); the PR suite is ${prSuite}; no outbox, transport, inbound, retry or remittance path`
      : `outside §9: ${outOfScope.join(', ').slice(0, 300)}`,
  )
  const contractConstantsAt = (ref: string) =>
    gitArgs(['ls-tree', '-r', '--name-only', '--full-tree', ref, 'backend/src/modules'])
      .split(/\r?\n/)
      .filter((path) => /\.(types|hash|serializer|v2)\.ts$/.test(path) && !path.startsWith(`${MODULE_DIR}/`))
      .flatMap((path) => [...gitArgs(['show', `${ref}:${path}`]).matchAll(/export const ([A-Z_0-9]*(?:CONTRACT|VERSION)[A-Z_0-9]*) = '([^']+)'/g)].map((m) => `${path}:${m[1]}=${m[2]}`))
      .sort()
  const contractsHead = contractConstantsAt('HEAD')
  const contractsMain = contractConstantsAt('origin/main')
  const a6Owners = ownerFilesUnchanged(A6_OWNER_DIRS)
  const constraintDef = async (name: string) => (await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = $1`, name))[0]?.d ?? ''
  const freezeChecks = await Promise.all(['claim_freezes_payload_schema_version_chk', 'claim_freezes_contract_version_chk'].map(constraintDef))
  check(
    'T008',
    'A6.7 immutable freeze contracts unchanged',
    a6Owners.files.length >= 15 && a6Owners.changed.length === 0 && same(contractsHead, contractsMain) && contractsHead.length >= 10 && freezeChecks.every((d) => /A6-(SUBMISSION|PAYLOAD)-1/.test(d) && /A6-(SUBMISSION|PAYLOAD)-2/.test(d)),
    `all ${a6Owners.files.length} A6.6–A6.9 files byte-identical to main${a6Owners.changed.length ? ` — CHANGED: ${a6Owners.changed.join(', ')}` : ''}; all ${contractsHead.length} earlier contract and version literals equal main's; the freeze CHECKs admit exactly their V1 and V2 values`,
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
  const appliedChecksums = await prisma.$queryRawUnsafe<{ migration_name: string; checksum: string }[]>(`SELECT migration_name, checksum FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`)
  const checksumMismatch = headMigrationDirs.filter((dir) => {
    const name = dir.split('/').pop() as string
    const applied = appliedChecksums.find((row) => row.migration_name === name)
    const blob = committedBlob(`${dir}/migration.sql`)
    const onDisk = `prisma/migrations/${name}/migration.sql`
    return !applied || !((blob.length > 0 && sha256Of(blob) === applied.checksum) || (existsSync(onDisk) && sha256Of(readFileSync(onDisk)) === applied.checksum))
  })
  check(
    'T009',
    'No new schema migration unless separately approved',
    prismaChanged.length === 0 && same(headMigrationDirs, mainMigrationDirs) && migrationBytesOf('HEAD', headMigrationDirs) === migrationBytesOf('origin/main', mainMigrationDirs) && branchTables.length === 0 &&
      checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length,
    `no path under backend/prisma changed; the ${headMigrationDirs.length} migrations are exactly main's, byte for byte, and each applied checksum equals its committed file; the working database holds no table outside main's migrations${branchTables.length ? ` — EXTRA: ${branchTables.join(', ')}` : ''}; ${triggersAtStart} triggers and the column set are re-read at T090`,
  )
  const registerAtHead = committedText(REGISTER_DOC)
  const registerFlat = registerAtHead.replace(/\s+/g, ' ')
  const finalApproval = registerFlat.match(/FINAL ARCHITECTURE APPROVAL of packet \*\*v3\*\*, given on \*\*(\d{4}-\d{2}-\d{2})\*\* by the \*\*architecture owner \(auditor\)\*\*/)
  const timingDisclosed = registerFlat.includes(
    "**Implementation timing (disclosed):** the implementation was started on **2026-12-10**, after packet v3 was written and **before** FINAL ARCHITECTURE APPROVAL was given, by the head developer's decision.",
  )
  const v2GapDisclosed = /\*\*V2 and the Dubai route \(disclosed\):\*\*/.test(registerFlat)
  const REQUIRED_SECTIONS = [
    '## Approval record', '## Confirmed decisions', '## Start gate', '## Scope (§9 allowlist, as delivered)', '## Contract register (`A9-DUBAI-MAP-1`)', '## Procedure (§5)',
    '## Synthetic schema package (`SBN-SYNTHETIC-DUBAI-CLAIM-1`)', '## MAP-TABLE-1', '## Source and rights register (T010)', '## Binding fingerprint and handoff identity', '## Permissions and route',
    '## Snapshot and persistence', '## Output safety', '## Acceptance runs', '## Non-claims (T129)',
  ]
  const missingSections = REQUIRED_SECTIONS.filter((s) => !registerAtHead.includes(s))
  const sourceRows = ['| `SBN-SYNTHETIC-DUBAI-CLAIM-1` | SBN-authored synthetic fixture', '| Authentic eClaimLink / DHPO claim schema bundle | **NOT ESTABLISHED.**', '| Code-system rights for outbound use | **NOT ESTABLISHED**', '| Real provider / payer / member identifiers | **NOT ESTABLISHED.**']
  check(
    'T010',
    'One complete source/rights register published',
    missingSections.length === 0 && sourceRows.every((r) => registerAtHead.includes(r)) && registerAtHead.includes(SYNTHETIC_PACKAGE_SHA256) && finalApproval !== null && finalApproval[1] >= '2026-12-10' &&
      !/\*\*Final confirmation:\*\* \*\*PENDING\.\*\*/.test(registerFlat) && timingDisclosed && v2GapDisclosed,
    finalApproval
      ? `${REGISTER_DOC} holds all ${REQUIRED_SECTIONS.length} sections, the four source and rights rows and the pinned package SHA-256 ${SYNTHETIC_PACKAGE_SHA256.slice(0, 12)}…; it records FINAL ARCHITECTURE APPROVAL of packet v3 on ${finalApproval[1]} and discloses the early start and the V2/Dubai-route limit`
      : `the register does not record a FINAL ARCHITECTURE APPROVAL of packet v3 (date, approver role, packet version)${/\*\*PENDING\.\*\*/.test(registerFlat) ? '; it still reads PENDING' : ''}; sections ${missingSections.length === 0 ? 'complete' : `missing ${missingSections.join(', ')}`}; timing disclosure ${timingDisclosed ? 'present' : 'MISSING'}; V2 limit disclosure ${v2GapDisclosed ? 'present' : 'MISSING'}`,
  )

  // Every earlier owner's table, digested before this suite writes anything; T087–T089 compare against it. Not digested
  // here: what this suite itself writes through the owners' own paths; those are digested after the fixtures.
  const SUITE_WRITTEN = new Set([
    'user', 'account', 'session', 'verification', 'organization_memberships', 'membership_roles', 'roles', 'role_permissions', 'permissions', 'facilities', 'facility_regulatory_profiles', 'clinicians',
    'clinician_facility_assignments', 'payers', 'provider_contracts', 'contract_facilities', 'tariff_schedules', 'tariff_schedule_versions', 'tariff_rates', 'services', 'diagnosis_codes', 'procedure_codes',
    'patients', 'encounters', 'encounter_diagnoses', 'encounter_activities', 'external_identifiers', 'validation_runs', 'validation_findings', 'pre_claim_readiness_assessments', 'claims', 'claim_lines',
    'claim_diagnoses', 'claim_line_diagnosis_pointers', 'claim_pricing_runs', 'claim_pricing_line_results', 'claim_draft_assessments', 'claim_review_events', 'claim_freezes', 'claim_freeze_evidence_manifests',
    'claim_freeze_evidence_entries', 'claim_freeze_lifecycle_events', 'claim_correction_links', 'reference_datasets', 'reference_dataset_versions', 'audit_events', 'claims_exchange_profile_versions',
    'claims_exchange_profile_events', '_prisma_migrations',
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
  const ownerTablesAtStart = await tableDigest((await allTables()).filter((t) => !SUITE_WRITTEN.has(t) && !/^crg_/.test(t)))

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
  // Every A9.4 response body of the run is kept, so the security checks can search all of them.
  const mappingBodies: { method: string; path: string; status: number; body: any }[] = []
  const api = async (method: string, path: string, body?: unknown, who: Who = asAdmin) => {
    const res = await httpCall(path, who(body === undefined ? { method } : { method, body: JSON.stringify(body) }))
    if (res.status >= 500) {
      if (outageWindow) explainedServerErrors += 1
      else serverErrors += 1
    }
    if (path.includes('/dubai-claim-mappings')) mappingBodies.push({ method, path, status: res.status, body: res.body })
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
    return /\bat [\w.$<>]+ \(|\.ts:\d+:\d+|prisma|SELECT |INSERT |constraint|trigger/i.test(text) || /claim_freezes|external_identifiers|crg_|claims_exchange_profile_/.test(text)
  }
  // Raw HTTP for header and body cases (fetch refuses a body on GET).
  const rawHttp = (method: string, path: string, headers: Record<string, string>, body?: string) =>
    new Promise<{ status: number; body: any }>((resolvePromise, reject) => {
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
          mappingBodies.push({ method, path, status: res.statusCode ?? 0, body: parsed })
          resolvePromise({ status: res.statusCode ?? 0, body: parsed })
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
    const email = `${runToken}-${label}@mappings.sbn.test`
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
  // the creator); NR is a member without any role; PT holds a synthetic role this run narrows permission by permission;
  // O is the other tenant's Admin.
  const REG = await provisionMember('reg')
  const REV = await provisionMember('rev')
  const SUS = await provisionMember('sus')
  const B = await provisionMember('b')
  const NR = await provisionMember('norole', org, null)
  const PT = await provisionMember('partial', org, null)
  const O = await provisionMember('o', otherOrg)
  const partialRole = await prisma.role.create({ data: { code: `SYNTHETIC_A94_${runToken.toUpperCase()}`, name: `Synthetic A9.4 partial role ${runId}` } })
  await prisma.membershipRole.create({ data: { membershipId: PT.membershipId, roleId: partialRole.id } })
  const permissionId = async (code: string) => (await prisma.permission.findUniqueOrThrow({ where: { code }, select: { id: true } })).id
  const grantPartial = async (codes: readonly string[]) => {
    await prisma.rolePermission.deleteMany({ where: { roleId: partialRole.id } })
    for (const code of codes) await prisma.rolePermission.create({ data: { roleId: partialRole.id, permissionId: await permissionId(code) } })
  }
  const creatorId = (await prisma.user.findFirstOrThrow({ where: { email: adminEmail }, select: { id: true } })).id
  const utcDate = async () => (await prisma.$queryRaw<{ d: string }[]>`SELECT to_char((transaction_timestamp() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS d`)[0].d
  const today = await utcDate()
  const shiftDay = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10)
  const yesterday = shiftDay(today, -1)
  const key = (suffix: string) => `${runId}-${suffix}`
  const must = (label: string, res: { status: number; body: any }, expected = 201) => {
    if (res.status !== expected) throw new Error(`fixture ${label}: expected ${expected}, got ${res.status} ${errorCode(res.body) ?? ''} ${String(res.body?.error?.message ?? '').slice(0, 160)}`)
    return res.body
  }
  const okValue = <T>(label: string, result: { ok: true; value: T } | { ok: false; message: string }): T => {
    if (!result.ok) throw new Error(`fixture ${label} was refused: ${result.message}`)
    return result.value
  }

  // ---------------------------------------------------------------- fixtures: CRG, A2, A9.1, A4–A6 and A2.9
  section('Fixtures through the CRG writers and the A2, A9.1, A4, A5, A6 and A2.9 owner routes: one SYNTHETIC CRG scope (the only scope this run enables), DHA facilities with A9.1 configurations, an Abu Dhabi facility, a V2 facility, frozen Claims, corrections and synthetic bindings')
  const maintenanceActor = { actorRef: `a94-harness:${runId}`, reason: 'synthetic A9.4 fixture' }
  const JUR = 'AE-DU'
  // Codes from the run's digits only: CRG stores every code in its canonical (upper-case) form, and the membership
  // fingerprint this suite declares must be computed over exactly those stored codes (as CRG-01B's fixtures are).
  const codeToken = runId.slice(4)
  const CODE1 = `Q${codeToken}.1`
  const CODE2 = `Q${codeToken}.2`
  const CODE3 = `Q${codeToken}.3`
  const PCODE = `P${codeToken}`
  // The authority likewise: CRG and A2 store it upper-cased, so it is built upper-case from the run's digits.
  const AUTH_A = `SYN-A94-${codeToken}`
  const AUTH_B = `${AUTH_A}-B`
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
      (await importRelease({ datasetVersionId: versionId, artifactFormat: 'CRG-SYNTHETIC-TSV-1', artifactBase64: artifact.bytes.toString('base64'), sourceFileSha256: artifact.sha, membershipFingerprintSha256: artifact.fingerprint, sourceUri: `synthetic:${runId}/${label}`, publisher: 'Synthetic A9.4 fixture', expectedRowCount: codes.length })) as never,
    )
    okValue('validate', await validateReferenceDatasetVersion(versionId, 'VALIDATED', maintenanceActor))
    okValue('activate', await activateReferenceDatasetVersion(versionId, maintenanceActor))
    return versionId
  }
  // AUTH_A: ICD-10-CM editions 2021 (to 2026-12-31) and 2027, a CPT edition, both systems APPROVED, its scope ENABLED.
  // AUTH_B: rights only — ICD-10-CM BLOCKED and CPT with no decision (R4, judged on the real V2 freeze's systems).
  await rights(AUTH_A, 'ICD-10-CM', 'APPROVED')
  await rights(AUTH_A, 'CPT', 'APPROVED')
  await rights(AUTH_B, 'ICD-10-CM', 'BLOCKED')
  const DXSET = await datasetFor('dx', AUTH_A, 'ICD-10-CM')
  const EDITION_2021 = await editionOf('2021', DXSET, '2021-01-01', '2026-12-31', [CODE1, CODE2])
  const EDITION_2027 = await editionOf('2027', DXSET, '2027-01-01', null, [CODE1, CODE3])
  const EDITION_CPT = await editionOf('cpt', await datasetFor('px', AUTH_A, 'CPT'), '2021-01-01', null, [PCODE])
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
  // FD: Dubai SANDBOX and PRODUCTION reviewed, and a CONTROLLED_SYNTHETIC configuration. FSU: Dubai SANDBOX suspended.
  // FQ: Dubai SANDBOX reviewed, suspended later (T092). FPC: its A2 profile changed after the service date (T039). FAZ:
  // Abu Dhabi DOH, no configuration. FV2: the SYNTHETIC CRG authority (A6-SUBMISSION-2 freezes; no Dubai route can fit).
  const FD = await makeFacility('dubai', [DUBAI])
  const FSU = await makeFacility('suspended', [DUBAI])
  const FQ = await makeFacility('suspend-later', [DUBAI])
  const FPC = await makeFacility('profile-changed', [{ ...DUBAI, effectiveFrom: '2025-01-01', effectiveTo: yesterday }, { ...DUBAI, effectiveFrom: today, effectiveTo: null }])
  const FAZ = await makeFacility('abu-dhabi', [{ jurisdictionCode: 'AE-AZ', regulatoryAuthorityCode: 'DOH' }])
  const FV2 = await makeFacility('v2-synthetic-authority', [{ jurisdictionCode: JUR, regulatoryAuthorityCode: AUTH_A, effectiveFrom: '2020-01-01' }])

  const P = (facility: { id: string }) => `/api/facilities/${facility.id}/claims-exchange-profiles`
  const register = (facility: { id: string }, body: unknown, who: Who = REG.who) => post(P(facility), body, who)
  const review = (facility: { id: string }, versionId: string, body: unknown, who: Who = REV.who) => post(`${P(facility)}/${versionId}/reviews`, body, who)
  const suspend = (facility: { id: string }, versionId: string, body: unknown, who: Who = SUS.who) => post(`${P(facility)}/${versionId}/suspensions`, body, who)
  let refCounter = 0
  const ref = (namespace: string, what: string) => `${namespace}synthetic.${runToken}.${what}-${(refCounter += 1)}`
  // Every reference value this run issues to A9.1: none may appear in any A9.4 answer, this output or the server log (T084).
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
  const approve = (priorEventId: string) => ({ priorEventId, decisionCode: 'APPROVE_INTERNAL_CONFIGURATION', reasonCode: null })
  const suspension = (priorEventId: string, reasonCode: string) => ({ priorEventId, reasonCode })
  const lastEventOf = (view: any) => view?.events?.[view.events.length - 1]?.eventId as string
  const approvedOn = async (facility: Facility, body: Record<string, unknown> = registration()) => {
    const v = must(`${facility.label} register`, await register(facility, body))
    return must(`${facility.label} approve`, await review(facility, v.versionId, approve(lastEventOf(v))))
  }
  const VD = await approvedOn(FD)
  const VDP = await approvedOn(FD, registration({ environment: 'PRODUCTION' }))
  const VDS = await approvedOn(FD, registration({ routeType: SYNTHETIC_ROUTE, environment: 'SYNTHETIC', credentialSecretReference: null }))
  const VSU0 = await approvedOn(FSU)
  must('FSU suspend', await suspend(FSU, VSU0.versionId, suspension(lastEventOf(VSU0), 'SECURITY_CONCERN')))
  const VQ = await approvedOn(FQ)
  const VPC = await approvedOn(FPC)
  // The V2 facility's profile is AE-DU under a SYNTHETIC authority: A9.1 itself refuses a Dubai configuration on it (T036).
  const v2DubaiRegistration = await register(FV2, registration())

  // A2 masters, the A4 patient and Encounters, the commercial context, and A5.7 runs (A5-VAL-2 with CRG findings and
  // receipts on the same transaction, as CRG-01B records them).
  const clinician = must('clinician', await post(`/api/organizations/${org}/clinicians`, { displayName: `${runId} clinician` }))
  for (const f of [FD, FSU, FQ, FPC, FAZ, FV2]) must(`assignment ${f.label}`, await post(`/api/clinicians/${clinician.id}/facility-assignments`, { facilityId: f.id, effectiveFrom: '2020-01-01', effectiveTo: null }))
  const patient = must('patient', await post(`/api/organizations/${org}/patients`, { givenName: 'Synthetic', familyName: `${runId}-P`, dateOfBirth: '1990-01-01' }))
  const dx = async (code: string) => must(`diagnosis ${code}`, await post(`/api/organizations/${org}/diagnosis-codes`, { code, displayName: `${runId} synthetic diagnosis` })).id as string
  const DX1 = await dx(CODE1)
  const DX2 = await dx(CODE2)
  const PCPT = must('procedure', await post(`/api/organizations/${org}/procedure-codes`, { internalCode: key('pcpt'), displayName: `${runId} synthetic procedure`, codeSystem: 'CPT', externalCode: PCODE })).id as string
  const svc = must('service', await post(`/api/organizations/${org}/services`, { internalCode: key('SB'), displayName: `${runId} service` }))
  const payer = must('payer', await post(`/api/organizations/${org}/payers`, { displayName: `${runId} payer` }))
  const contract = must('contract', await post(`/api/organizations/${org}/provider-contracts`, { contractKey: key('C'), displayName: `${runId} contract`, payerId: payer.id, effectiveFrom: '2020-01-01', effectiveTo: null }))
  for (const f of [FD, FSU, FQ, FPC, FAZ, FV2]) must('contract facility', await post(`/api/provider-contracts/${contract.id}/contract-facilities`, { facilityId: f.id }))
  const schedule = must('schedule', await post(`/api/provider-contracts/${contract.id}/tariff-schedules`, { tariffKey: key('T'), displayName: `${runId} tariff` }))
  const tariffVersion = must('tariff version', await post(`/api/tariff-schedules/${schedule.id}/versions`, { version: key('V'), effectiveFrom: '2026-01-01', effectiveTo: null }))
  must('service rate', await post(`/api/tariff-schedule-versions/${tariffVersion.id}/rates`, { modifierCodes: [], currencyCode: 'AED', selectorKind: 'SERVICE', serviceId: svc.id, unitTariffAmount: '12.1250' }))
  must('procedure rate', await post(`/api/tariff-schedule-versions/${tariffVersion.id}/rates`, { modifierCodes: [], currencyCode: 'AED', selectorKind: 'PROCEDURE_CODE', procedureCodeId: PCPT, unitTariffAmount: '125.2500' }))
  must('tariff verification', await post(`/api/tariff-schedule-versions/${tariffVersion.id}/verification`, { verificationStatus: 'VERIFIED' }), 200)
  type Built = { id: string; diagnoses: string[]; activities: string[] }
  const encounterAt = async (facility: Facility, serviceDate: string, diagnoses: string[]): Promise<Built> => {
    const e = must(`encounter ${facility.label}`, await post(`/api/patients/${patient.id}/encounters`, { facilityId: facility.id, clinicianId: clinician.id, serviceDate, insuranceMembershipId: null }))
    const built: Built = { id: e.id, diagnoses: [], activities: [] }
    for (const diagnosisCodeId of diagnoses) built.diagnoses.push(must('encounter diagnosis', await post(`/api/encounters/${e.id}/diagnoses`, { diagnosisCodeId })).id)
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
  type Claimed = { claimId: string; pricingRunId: string; draft: Assessed; approvalId: string; submissionId: string; encounterId: string }
  const assess = async (claimId: string, pricingRunId: string): Promise<Assessed> => {
    const draft = await post(`/api/claims/${claimId}/draft-assessments`, { pricingRunId })
    if (draft.status !== 201 || draft.body.outcome !== 'REVIEWABLE') throw new Error(`fixture draft ${draft.status} ${draft.body?.outcome}`)
    return draft.body
  }
  const approveClaim = async (claimId: string, draft: Assessed) =>
    must('approval', await post(`/api/claims/${claimId}/review-decisions`, { draftAssessmentId: draft.id, assemblyFingerprint: draft.assemblyFingerprint, decisionCode: 'APPROVE' }, B.who)).decision.id as string
  const freezeNow = async (claimId: string, draft: Assessed, approvalId: string) =>
    must('freeze', await post(`/api/claims/${claimId}/submissions`, { draftAssessmentId: draft.id, approvalDecisionId: approvalId })).submissionId as string
  const claimThrough = async (built: Built, validatorVersion: 'A5-VAL-1' | 'A5-VAL-2'): Promise<Claimed> => {
    const assessed = must('readiness', await post(`/api/validation-runs/${await readyRun(built, validatorVersion)}/readiness-assessments`, {}))
    if (assessed.state !== 'READY_FOR_REVIEW') throw new Error(`fixture readiness ${assessed.state}`)
    const claim = must('claim', await post(`/api/pre-claim-readiness-assessments/${assessed.id}/claims`, {}))
    const lines: string[] = []
    for (const encounterActivityId of built.activities) lines.push(must('claim line', await post(`/api/claims/${claim.id}/lines`, { encounterActivityId })).id)
    const claimDiagnoses: string[] = []
    for (const [i, encounterDiagnosisId] of built.diagnoses.entries()) claimDiagnoses.push(must('claim diagnosis', await post(`/api/claims/${claim.id}/diagnoses`, { encounterDiagnosisId, roleCode: i === 0 ? 'PRIMARY' : 'SECONDARY' })).id)
    for (const lineId of lines) must('pointers', await api('PUT', `/api/claim-lines/${lineId}/diagnosis-pointers`, { claimDiagnosisIds: [claimDiagnoses[0]] }), 200)
    const pricing = must('pricing', await post(`/api/claims/${claim.id}/pricing-runs`, {}))
    const draft = await assess(claim.id, pricing.id)
    const approvalId = await approveClaim(claim.id, draft)
    return { claimId: claim.id, pricingRunId: pricing.id, draft, approvalId, submissionId: await freezeNow(claim.id, draft, approvalId), encounterId: built.id }
  }
  // A6.9 correction: the current approval revoked, a NEW draft assessment approved and frozen, then the link.
  const corrected = async (c: Claimed): Promise<Claimed> => {
    must('revoke', await post(`/api/claims/${c.claimId}/review-decisions`, { draftAssessmentId: c.draft.id, assemblyFingerprint: c.draft.assemblyFingerprint, decisionCode: 'REVOKE', referencedApprovalId: c.approvalId }, B.who))
    const draft = await assess(c.claimId, c.pricingRunId)
    const approvalId = await approveClaim(c.claimId, draft)
    const submissionId = await freezeNow(c.claimId, draft, approvalId)
    must('correction link', await post(`/api/claims/${c.claimId}/correction-links`, { priorSubmissionId: c.submissionId, correctedSubmissionId: submissionId, reasonCode: 'CORRECTED_CODING' }))
    return { ...c, draft, approvalId, submissionId }
  }
  const CD = await claimThrough(await encounterAt(FD, SERVICE_DATE, [DX1, DX2]), 'A5-VAL-1') // the conformant V1 freeze
  const CX = await claimThrough(await encounterAt(FD, SERVICE_DATE, [DX1]), 'A5-VAL-1') // corrected below
  const frozenRowOf = async (submissionId: string) => (await prisma.$queryRawUnsafe<{ j: string }[]>('SELECT row_to_json(f)::text AS j FROM claim_freezes f WHERE id = $1::uuid', submissionId))[0]?.j ?? ''
  const cxPriorRow = await frozenRowOf(CX.submissionId)
  const CX2c = await corrected(CX)
  const CX2 = CX2c.submissionId
  const CSU = await claimThrough(await encounterAt(FSU, SERVICE_DATE, [DX1]), 'A5-VAL-1')
  const CQ = await claimThrough(await encounterAt(FQ, SERVICE_DATE, [DX1]), 'A5-VAL-1')
  const CPC = await claimThrough(await encounterAt(FPC, SERVICE_DATE, [DX1]), 'A5-VAL-1')
  const CAZ = await claimThrough(await encounterAt(FAZ, SERVICE_DATE, [DX1]), 'A5-VAL-1')
  const W = await claimThrough(await encounterAt(FV2, SERVICE_DATE, [DX1]), 'A5-VAL-2') // V2, edition 2021
  const WB = await claimThrough(await encounterAt(FV2, '2026-12-31', [DX2]), 'A5-VAL-2') // V2 on the last day of edition 2021
  const wbPriorRow = await frozenRowOf(WB.submissionId)
  const WB2c = await corrected(WB)
  const WB2 = WB2c.submissionId

  // D9 synthetic A2.9 bindings (test data only): one provider row per DHA, Abu Dhabi and V2 facility, one payer row.
  const bindingValue = (what: string) => `SYN-${what}-${runToken}`
  const identifier = (targetType: 'FACILITY' | 'PAYER', targetId: string, externalValue: string, sourceSystem: string = SYNTHETIC_BINDING_SOURCE) =>
    post(`/api/organizations/${org}/external-identifiers`, { sourceSystem, externalValue, target: { type: targetType, id: targetId } })
  const bindings: Record<string, { id: string; externalValue: string }> = {}
  for (const f of [FD, FSU, FQ, FPC, FAZ, FV2]) bindings[f.label] = must(`binding ${f.label}`, await identifier('FACILITY', f.id, bindingValue(`PRV-${f.label}`)))
  bindings.payer = must('payer binding', await identifier('PAYER', payer.id, bindingValue('PAYER')))
  // A non-synthetic identifier of the same facility: A9.4 must ignore it (T052).
  const otherSource = must('other-source identifier', await identifier('FACILITY', FD.id, bindingValue('OTHER'), `SBN-OTHER-${runToken}`))
  const a29Row = async (id: string) => (await prisma.$queryRawUnsafe<{ j: string }[]>('SELECT row_to_json(e)::text AS j FROM external_identifiers e WHERE id = $1::uuid', id))[0]?.j ?? ''
  const fixtureRows = new Set([...Object.values(bindings).map((b) => b.id), otherSource.id])
  progress(`fixtures ready: CRG authority ${AUTH_A} (ICD-10-CM 2021/2027 and CPT, both APPROVED), ${AUTH_B} (ICD-10-CM BLOCKED, CPT no decision); ${[CD, CX, CSU, CQ, CPC, CAZ].length} V1 freezes plus a correction, ${[W, WB].length} V2 freezes plus a correction; ${fixtureRows.size} A2.9 identifiers`)

  // ---------------------------------------------------------------- request helpers
  type Req = { submissionId: string; messageFamily?: string; mode?: string; routeType?: string; environment?: string }
  const reqOf = (r: Req) => ({ submissionId: r.submissionId, messageFamily: r.messageFamily ?? FAMILY, mode: r.mode ?? SYN, routeType: r.routeType ?? DUBAI_ROUTE, environment: r.environment ?? 'SANDBOX' })
  const pathOf = (r: Req) => {
    const q = reqOf(r)
    return `/api/claim-submissions/${q.submissionId}/dubai-claim-mappings/${q.messageFamily}/${q.mode}/${q.routeType}/${q.environment}`
  }
  const map = (r: Req, who: Who = asAdmin) => get(pathOf(r), who)
  const fn = (r: Req) => prepareDubaiMapping(reqOf(r))
  const fnIn = (r: Req, tx: DbClient) => prepareDubaiMappingDetailOf(reqOf(r), tx)
  const is = (res: { status: number; body: any }, verdict: string, codes: string[]) => res.status === 200 && res.body?.verdict === verdict && same((res.body?.failures ?? []).map((f: any) => f.code), codes)
  const show = (res: { status: number; body: any }) => (res.status === 200 ? `${res.body.verdict} [${(res.body.failures ?? []).map((f: any) => f.code + (f.path ? `@${f.path}` : '')).join(', ')}]` : `${res.status} ${errorCode(res.body) ?? ''}`)
  const refusedAs = (res: { status: number; body: any }, status: number, code: string, message: string) => res.status === status && errorCode(res.body) === code && res.body?.error?.message === message && !rawError(res.body) && !('verdict' in (res.body ?? {}))
  const missing = await map({ submissionId: MISSING })
  const notFound = (res: { status: number; body: any }) => res.status === 404 && strip(res.body) === strip(missing.body)
  // Planted owner states, always rolled back (the A6.7 precedent): triggers off with session_replication_role = replica.
  const rolledBack = async <T>(work: (tx: DbClient) => Promise<T>): Promise<{ value?: T; message: string }> => {
    const out: { value?: T } = {}
    let message = ''
    try {
      await prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica')
          out.value = await work(tx)
          throw new Error(NOT_COMMITTED)
        },
        { timeout: 120_000 },
      )
    } catch (e) {
      message = String((e as Error)?.message ?? e)
    }
    return { ...out, message }
  }
  const neverCommitted = (r: { message: string }) => r.message === NOT_COMMITTED
  const plantedDetail = (r: Req, plant: (tx: DbClient) => Promise<unknown>) => rolledBack(async (tx) => {
    await plant(tx)
    return fnIn(r, tx)
  })
  const stepOf = (outcome: any) => (outcome && !outcome.ok ? `${outcome.code}@${outcome.step}` : outcome?.ok ? `${outcome.value.result.verdict}` : 'NONE')
  const freezeDigest = async () => tableDigest(['claim_freezes', 'claim_freeze_evidence_manifests', 'claim_freeze_evidence_entries', 'claim_freeze_lifecycle_events', 'claim_correction_links'])
  const frozenBytesOf = async (c: { claimId: string; submissionId: string }) => withReadSnapshot(undefined, async (tx) => (await getFrozenSubmission(c.claimId, c.submissionId, tx)) as NonNullable<Awaited<ReturnType<typeof getFrozenSubmission>>>)
  const conformant = await map({ submissionId: CD.submissionId })
  const conformantFn = await fn({ submissionId: CD.submissionId })
  if (!is(conformant, 'SYNTHETIC_CONFORMANT', []) || !conformantFn.ok) throw new Error(`the main V1 fixture does not map as SYNTHETIC_CONFORMANT: ${show(conformant)} — every later check depends on it`)
  const CD_BYTES = conformantFn.value.outputBytes as Buffer

  // ---------------------------------------------------------------- 02: request (T011–T020)
  section('02 Request: canonical path values only, the explicit V1 and V2 decoders, refusals before any owner read')
  let ownerTouches = 0
  const untouchable = new Proxy({}, { get: () => { ownerTouches += 1; throw new Error('owner read attempted') } }) as unknown as DbClient
  const malformed = ['not-a-uuid', '1234', `${CD.submissionId}x`, CD.submissionId.replace(/-/g, ''), '%20']
  const t011 = await Promise.all(malformed.map((id) => map({ submissionId: id })))
  const t011Fn = await Promise.all(['not-a-uuid', '', 42, null].map((id) => prepareDubaiMappingDetailOf({ ...reqOf({ submissionId: '' }), submissionId: id }, untouchable)))
  const upper = await map({ submissionId: CD.submissionId.toUpperCase() })
  check(
    'T011',
    'Submission UUID malformed refused',
    t011.every((r) => refusedAs(r, 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR)) && t011Fn.every((o: any) => !o.ok && o.step === 'S1_REQUEST') && ownerTouches === 0 &&
      stable(upper.body) === stable(conformant.body),
    `${malformed.length} malformed ids each answered 400 VALIDATION_ERROR "${MESSAGES.VALIDATION_ERROR}"; the function refused 4 more at S1_REQUEST with ${ownerTouches} owner read; the upper-case form of a valid id answers exactly as its canonical form`,
  )
  const pairPlants = [
    await rolledBack((tx) => tx.$executeRawUnsafe(`UPDATE claim_freezes SET submission_contract_version = 'A6-SUBMISSION-2' WHERE id = $1::uuid`, CD.submissionId)),
    await rolledBack((tx) => tx.$executeRawUnsafe(`UPDATE claim_freezes SET submission_contract_version = 'A6-SUBMISSION-9' WHERE id = $1::uuid`, CD.submissionId)),
    await rolledBack((tx) => tx.$executeRawUnsafe(`UPDATE claim_freezes SET payload_schema_version = 'A6-PAYLOAD-1' WHERE id = $1::uuid`, W.submissionId)),
  ]
  const serviceCode = committedCode(`${MODULE_DIR}/map.service.ts`)
  check(
    'T012',
    'Unknown schema contract refused',
    same(CONTRACT_PAIR, { 'A6-SUBMISSION-1': 'A6-PAYLOAD-1', 'A6-SUBMISSION-2': 'A6-PAYLOAD-2' }) && pairPlants.every((p) => !neverCommitted(p) && /check constraint|23514/i.test(p.message)) &&
      /!isSubmissionContract\(head\.submissionContractVersion\) \|\| CONTRACT_PAIR\[head\.submissionContractVersion\] !== head\.payloadSchemaVersion\)\s*return refused\('INTEGRITY_CONFLICT', 'S3_CONTRACT_PAIR'\)/.test(serviceCode),
    `A9.4 accepts exactly the pairs A6-SUBMISSION-1/A6-PAYLOAD-1 and A6-SUBMISSION-2/A6-PAYLOAD-2 and refuses anything else as 409 at S3_CONTRACT_PAIR; the database itself refuses an inexact pair, an unknown contract and a downgraded V2 even with triggers off (${pairPlants.map((p) => (p.message.match(/claim_freezes_\w+/) ?? ['refused'])[0]).join(', ')}), so no such freeze can exist`,
  )
  const cdFrozen = await frozenBytesOf(CD)
  const wFrozen = await frozenBytesOf(W)
  const cdDecoded = decodeFrozenPayload(cdFrozen.canonicalPayloadBytes)
  const wDecoded = decodeFrozenPayload(wFrozen.canonicalPayloadBytes)
  const textOf = (bytes: Uint8Array) => Buffer.from(bytes).toString('utf8')
  const relabelled = (bytes: Uint8Array, from: string, to: string) => Buffer.from(textOf(bytes).replace(`"schemaVersion":"${from}"`, `"schemaVersion":"${to}"`), 'utf8')
  const v1AsV2 = decodeFrozenPayload(relabelled(cdFrozen.canonicalPayloadBytes, 'A6-PAYLOAD-1', 'A6-PAYLOAD-2'))
  check(
    'T013',
    'A6-PAYLOAD-1 explicitly decoded',
    cdDecoded.ok && cdDecoded.value.version === 'A6-PAYLOAD-1' && !('coding' in (cdDecoded.value.payload as object)) && !v1AsV2.ok && conformant.body.payloadSchemaVersion === 'A6-PAYLOAD-1' &&
      conformant.body.submissionContractVersion === 'A6-SUBMISSION-1',
    `the real V1 freeze decodes under its literal A6-PAYLOAD-1 and re-encodes byte-identically through A6.6's V1 encoder; relabelled as A6-PAYLOAD-2 in test memory it is refused (${v1AsV2.ok ? 'ACCEPTED' : v1AsV2.reason}); the API answers ${conformant.body.submissionContractVersion}/${conformant.body.payloadSchemaVersion}`,
  )
  const wMap = await map({ submissionId: W.submissionId })
  const withoutCoding = (() => {
    const parsed = JSON.parse(textOf(wFrozen.canonicalPayloadBytes))
    delete parsed.coding
    return decodeFrozenPayload(Buffer.from(JSON.stringify(parsed), 'utf8'))
  })()
  const wCoding = wDecoded.ok && wDecoded.value.version === 'A6-PAYLOAD-2' ? wDecoded.value.payload.coding : null
  check(
    'T014',
    'A6-PAYLOAD-2 explicitly decoded',
    wCoding !== null && wCoding.diagnoses.length === 1 && wCoding.lines.length === 1 && !withoutCoding.ok &&
      wMap.status === 200 && wMap.body.payloadSchemaVersion === 'A6-PAYLOAD-2' && wMap.body.submissionContractVersion === 'A6-SUBMISSION-2' && wMap.body.facilityId === FV2.id,
    `the real V2 freeze decodes under A6-PAYLOAD-2 with its coding section (${wCoding ? `${wCoding.diagnoses.length} diagnosis and ${wCoding.lines.length} line binding(s)` : 'NOT DECODED'}) through A6.6's V2 encoder; without that section it is refused (${withoutCoding.ok ? 'ACCEPTED' : withoutCoding.reason}); the API answers ${wMap.body?.submissionContractVersion}/${wMap.body?.payloadSchemaVersion} for the frozen facility`,
  )
  // A re-sealed undecodable payload: new bytes, their digest and the recomputed seal planted together, rolled back.
  const resealed = (c: Claimed, frozen: typeof cdFrozen, bytes: Buffer) => async (tx: DbClient) => {
    const sha = sha256Of(bytes)
    const seal = packageSealSha256(sha, frozen.submission.evidencePackage.manifestSha256, { claimId: c.claimId, draftAssessmentId: frozen.submission.draftAssessmentId, approvalReviewEventId: frozen.submission.approvalDecisionId, pricingRunId: frozen.submission.pricingRunId })
    await tx.$executeRawUnsafe('UPDATE claim_freezes SET canonical_payload_bytes = $1, payload_sha256 = $2 WHERE id = $3::uuid', bytes, sha, c.submissionId)
    await tx.$executeRawUnsafe('UPDATE claim_freeze_evidence_manifests SET package_seal_sha256 = $1 WHERE claim_submission_id = $2::uuid', seal, c.submissionId)
  }
  const unknownLiteral = relabelled(cdFrozen.canonicalPayloadBytes, 'A6-PAYLOAD-1', 'A6-PAYLOAD-3')
  const t015Pure = decodeFrozenPayload(unknownLiteral)
  const t015 = await plantedDetail({ submissionId: CD.submissionId }, resealed(CD, cdFrozen, unknownLiteral))
  const t015Result: any = (t015.value as any)?.ok ? (t015.value as any).value.result : null
  check(
    'T015',
    'Unknown A6 payload literal refused',
    !t015Pure.ok && t015Pure.reason === 'UNKNOWN_VERSION' && neverCommitted(t015) && t015Result?.verdict === 'BLOCKED' && same(t015Result.failures, [{ code: 'UNSUPPORTED_PAYLOAD', path: '$.schemaVersion' }]) &&
      t015Result.facilityId === null && t015Result.identity === null && (await map({ submissionId: CD.submissionId })).body?.verdict === 'SYNTHETIC_CONFORMANT',
    `A6-PAYLOAD-3 in test memory: ${t015Pure.ok ? 'DECODED' : t015Pure.reason}; planted as a re-sealed freeze (digest and seal recomputed, rolled back): ${t015Result ? `${t015Result.verdict} [${t015Result.failures.map((f: any) => `${f.code}@${f.path}`)}], facility null, no identity` : stepOf(t015.value)}; never guessed as V1 or V2; the freeze maps as before afterwards`,
  )
  const badMode = [await map({ submissionId: CD.submissionId, mode: 'SOURCE_SCHEMA' }), await map({ submissionId: CD.submissionId, mode: 'synthetic_fixture' }), await map({ submissionId: CD.submissionId, mode: 'SYNTHETIC_FIXTURE ' })]
  check(
    'T016',
    'Unknown mapping mode refused',
    same(mappingModes, PACKET.modes) && badMode.every((r) => refusedAs(r, 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR)),
    `the modes are exactly ${mappingModes.join(' and ')}; SOURCE_SCHEMA, a lower-case and a padded mode each answered ${badMode.map((r) => r.status).join('/')}`,
  )
  const badFamily = [await map({ submissionId: CD.submissionId, messageFamily: 'REMITTANCE' }), await map({ submissionId: CD.submissionId, messageFamily: 'ELIGIBILITY' }), await map({ submissionId: CD.submissionId, messageFamily: 'claim_submission' })]
  check(
    'T017',
    'Unknown message family refused',
    same(messageFamilies, PACKET.families) && badFamily.every((r) => refusedAs(r, 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR)),
    `the only family is CLAIM_SUBMISSION; REMITTANCE, ELIGIBILITY and a lower-case family each answered ${badFamily.map((r) => r.status).join('/')}`,
  )
  const badRoute = [
    await map({ submissionId: CD.submissionId, routeType: 'ABU_DHABI_SHAFAFIYA' }), await map({ submissionId: CD.submissionId, routeType: 'dubai_dhpo_eclaimlink' }),
    await map({ submissionId: CD.submissionId, environment: 'LIVE' }), await map({ submissionId: CD.submissionId, environment: 'sandbox' }),
  ]
  check(
    'T018',
    'Unknown route/environment refused',
    badRoute.every((r) => refusedAs(r, 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR)),
    `an unknown and a lower-case route type, an unknown and a lower-case environment each answered ${badRoute.map((r) => r.status).join('/')} through A9.1's own route and environment vocabulary`,
  )
  const cdPath = pathOf({ submissionId: CD.submissionId })
  const clientFacts = [
    await get(`${cdPath}?actorUserId=${creatorId}`), await get(`${cdPath}?evaluatedAt=2020-01-01T00:00:00Z`), await get(`${cdPath}?organizationId=${otherOrg}`), await get(`${cdPath}?facilityId=${FSU.id}`),
    await rawHttp('GET', cdPath, { Cookie: admin.cookie, 'Content-Type': 'application/json' }, JSON.stringify({ organizationId: otherOrg })),
  ]
  check(
    'T019',
    'Client-supplied actor, clock, tenant refused',
    clientFacts.every((r) => refusedAs(r, 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR)) && /carriesQueryOrBody\(req\.query, req\.body\)/.test(committedCode(`${MODULE_DIR}/map.route.ts`)),
    `an actor, a clock, a tenant and a facility as query values and a tenant in a GET body each answered ${clientFacts.map((r) => r.status).join('/')}; only the five path values are read`,
  )
  const unsafe = [
    await get(`/api/claim-submissions/${CD.submissionId}/dubai-claim-mappings/CLAIM_SUBMISSION%3Cx%3E/${SYN}/${DUBAI_ROUTE}/SANDBOX`),
    await get(`/api/claim-submissions/${CD.submissionId}/dubai-claim-mappings/${FAMILY}/${SYN}/${DUBAI_ROUTE}/SANDBOX%00`),
    await get(`/api/claim-submissions/${CD.submissionId}/dubai-claim-mappings/${FAMILY}/${SYN}/${DUBAI_ROUTE}/SANDBOX/extra`),
    await get(`${cdPath}?schemaPackage=https%3A%2F%2Fexample.invalid%2Fx.xsd`),
  ]
  check(
    'T020',
    'Extra keys and unsafe labels refused',
    unsafe.slice(0, 2).every((r) => refusedAs(r, 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR)) && unsafe[2].status === 404 && !('verdict' in (unsafe[2].body ?? {})) && refusedAs(unsafe[3], 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR) &&
      unsafe.every((r) => !JSON.stringify(r.body ?? {}).includes('<x>') && !JSON.stringify(r.body ?? {}).includes('example.invalid')),
    `a markup label and a NUL label answered ${unsafe[0].status}/${unsafe[1].status}, an extra path segment ${unsafe[2].status} (no such route), a package URL as a query key ${unsafe[3].status}; no answer echoes the label`,
  )

  // ---------------------------------------------------------------- 03: frozen identity (T021–T030)
  section('03 Frozen identity: A6.7 bytes only, the digest recomputed, missing bytes, a wrong seal and a wrong relation refused in rolled-back transactions, frozen facts retained, corrections mapped separately')
  const ownerReadersCode = committedCode(`${MODULE_DIR}/map.owner-readers.ts`)
  const moduleProduction = committedProductionCodeOf([MODULE_DIR])
  check(
    'T021',
    'A6.7 frozen byte reader used, never preview',
    /getFrozenSubmission\(claimId, submissionId, tx\)/.test(ownerReadersCode) && !/preview|composeClaim|assembleClaim|buildCanonical|encodeCanonicalPayload\(/i.test(moduleProduction.code.replace(/encodeCanonicalPayload(V2)?\(parsed/g, '')) &&
      cdDecoded.ok && sha256Of(cdFrozen.canonicalPayloadBytes) === conformant.body.payloadSha256,
    `A9.4 reads the bytes through A6.7's getFrozenSubmission on its own transaction and calls no preview or composer (the A6.6 encoders run only as the re-encode proof); the API's payloadSha256 ${String(conformant.body.payloadSha256).slice(0, 12)}… is the SHA-256 of exactly those stored bytes`,
  )
  const t022 = await plantedDetail({ submissionId: CD.submissionId }, (tx) => tx.$executeRawUnsafe(`UPDATE claim_freezes SET payload_sha256 = $1 WHERE id = $2::uuid`, sha256Of(Buffer.from('other')), CD.submissionId))
  check(
    'T022',
    'Stored frozen payload SHA-256 recomputed',
    neverCommitted(t022) && stepOf(t022.value) === 'INTEGRITY_CONFLICT@S3_PAYLOAD_DIGEST' && same(frozenDigestFailures(cdFrozen.canonicalPayloadBytes, conformant.body.payloadSha256), []) &&
      /frozenDigestFailures\(frozen\.value\.canonicalPayloadBytes, head\.payloadSha256\)/.test(serviceCode),
    `a stored digest that does not match the bytes (planted, rolled back) refused as ${stepOf(t022.value)}; A9.4 recomputes the digest itself as well as A6.7 does; the real bytes and digest agree`,
  )
  const flipped = Buffer.from(cdFrozen.canonicalPayloadBytes)
  flipped[Math.floor(flipped.length / 2)] ^= 0x01
  const t023Plant = await plantedDetail({ submissionId: CD.submissionId }, (tx) => tx.$executeRawUnsafe('UPDATE claim_freezes SET canonical_payload_bytes = $1 WHERE id = $2::uuid', flipped, CD.submissionId))
  const freezesBefore23 = await freezeDigest()
  check(
    'T023',
    'One flipped byte raises integrity conflict',
    same(frozenDigestFailures(flipped, conformant.body.payloadSha256), [{ code: 'PAYLOAD_DIGEST_MISMATCH', path: null }]) && neverCommitted(t023Plant) && stepOf(t023Plant.value) === 'INTEGRITY_CONFLICT@S3_PAYLOAD_DIGEST' &&
      same(await freezeDigest(), freezesBefore23) && (await frozenRowOf(CD.submissionId)).length > 0,
    `one byte flipped in a test-memory copy: [PAYLOAD_DIGEST_MISMATCH]; the same flip planted in a rolled-back transaction: ${stepOf(t023Plant.value)}; nothing was persisted and the stored freeze is unchanged`,
  )
  const t024 = [
    await plantedDetail({ submissionId: CD.submissionId }, (tx) => tx.$executeRawUnsafe(`UPDATE claim_freezes SET canonical_payload_bytes = ''::bytea WHERE id = $1::uuid`, CD.submissionId)),
    await plantedDetail({ submissionId: CD.submissionId }, (tx) => tx.$executeRawUnsafe('DELETE FROM claim_freeze_evidence_manifests WHERE claim_submission_id = $1::uuid', CD.submissionId)),
  ]
  check(
    'T024',
    'Missing frozen bytes fail closed',
    (stepOf(t024[0].value) === 'INTEGRITY_CONFLICT@S3_PAYLOAD_DIGEST' ? neverCommitted(t024[0]) : t024[0].value === undefined && /claim_freezes_digest_shape_chk|23514/.test(t024[0].message)) &&
      frozenDigestFailures(Buffer.alloc(0), conformant.body.payloadSha256).length > 0 && neverCommitted(t024[1]) && stepOf(t024[1].value) === 'INTEGRITY_CONFLICT@S3_EVIDENCE_PACKAGE',
    `empty frozen bytes: ${t024[0].value === undefined ? `refused by the database itself even with triggers off (${(t024[0].message.match(/claim_freezes_\w+/) ?? ['refused'])[0]}), so no such freeze can exist` : stepOf(t024[0].value)}, and in test memory empty bytes fail A9.4's own digest recomputation; the evidence package removed: ${stepOf(t024[1].value)}; both planted and rolled back, neither repaired nor mapped`,
  )
  const t025 = await plantedDetail({ submissionId: CD.submissionId }, (tx) => tx.$executeRawUnsafe(`UPDATE claim_freeze_evidence_manifests SET package_seal_sha256 = repeat('0', 64) WHERE claim_submission_id = $1::uuid`, CD.submissionId))
  check(
    'T025',
    'Wrong manifest seal refused',
    neverCommitted(t025) && stepOf(t025.value) === 'INTEGRITY_CONFLICT@S3_SEAL' && /recomputedSeal\(frozen\.value\) !== frozen\.value\.submission\.evidencePackage\.packageSealSha256/.test(serviceCode),
    `a stored package seal of zeros (planted, rolled back): ${stepOf(t025.value)}; A9.4 recomputes the seal with A6.7's packageSealSha256 over the stored digests and identity`,
  )
  const t026 = await plantedDetail({ submissionId: CD.submissionId }, (tx) => tx.$executeRawUnsafe('UPDATE claim_freezes SET claim_id = $1::uuid WHERE id = $2::uuid', CSU.claimId, CD.submissionId))
  const t026Http = await map({ submissionId: CD.submissionId })
  check(
    'T026',
    'Claim-submission relation is exact',
    neverCommitted(t026) && stepOf(t026.value) === 'INTEGRITY_CONFLICT@S3_SEAL' && t026Http.body.claimId === CD.claimId && t026Http.body.submissionId === CD.submissionId &&
      cdDecoded.ok && cdDecoded.value.payload.header.claimId === CD.claimId,
    `the freeze re-pointed at another Claim of this organization (planted, rolled back): ${stepOf(t026.value)} — the seal binds the Claim id; the answer names exactly the frozen Claim ${CD.claimId.slice(0, 8)} and submission`,
  )
  const cdHeader = cdDecoded.ok ? cdDecoded.value.payload.header : null
  const cdEncounter = await prisma.encounter.findUniqueOrThrow({ where: { id: CD.encounterId }, select: { facilityId: true, facilityRegulatoryProfileId: true, serviceDate: true } })
  const cdXml = CD_BYTES.toString('utf8')
  check(
    'T027',
    'Frozen provider, facility, service date retained',
    cdHeader !== null && cdHeader.facilityId === FD.id && cdHeader.facilityRegulatoryProfileId === cdEncounter.facilityRegulatoryProfileId && cdHeader.serviceDate === SERVICE_DATE && conformant.body.facilityId === FD.id &&
      cdXml.includes(`<facilityId>${FD.id}</facilityId>`) && cdXml.includes(`<serviceDate>${SERVICE_DATE}</serviceDate>`) && cdXml.includes(`<facilityRegulatoryProfileId>${cdHeader.facilityRegulatoryProfileId}</facilityRegulatoryProfileId>`) &&
      cdXml.includes(`<provider><externalRef>${bindings.dubai.externalValue}</externalRef></provider>`),
    `the frozen header facility ${FD.id.slice(0, 8)}, its regulatory profile and the service date ${SERVICE_DATE} are the mapped values and the answer's facility; the provider reference is the frozen facility's binding`,
  )
  // The live Claim is changed after its freeze (a later A6.9 approval revoke and re-approval of CX): the mapping of the
  // frozen submission does not move.
  const cxPriorMap = await map({ submissionId: CX.submissionId })
  const cxPriorFn = await fn({ submissionId: CX.submissionId })
  check(
    'T028',
    'No current Claim re-composition',
    !/claim-lines|claim-diagnoses|claim-assembly|claim-pricing|findClaim|prisma\.claim\b|claims\s+WHERE/i.test(moduleProduction.code) && is(cxPriorMap, 'SYNTHETIC_CONFORMANT', []) && cxPriorFn.ok &&
      decodeFrozenPayload((await frozenBytesOf(CX)).canonicalPayloadBytes).ok && cxPriorMap.body.payloadSha256 === sha256Of((await frozenBytesOf(CX)).canonicalPayloadBytes),
    `A9.4 imports no Claim, line, diagnosis, assembly or pricing reader; CX's first freeze, whose Claim was since revoked, re-assessed, re-approved and frozen again, still maps from its own frozen bytes (${show(cxPriorMap)})`,
  )
  const cx2Map = await map({ submissionId: CX2 })
  const cx2Fn = await fn({ submissionId: CX2 })
  const ids29 = [cxPriorFn.ok ? cxPriorFn.value.result.identity : null, cx2Fn.ok ? cx2Fn.value.result.identity : null]
  check(
    'T029',
    'Distinct corrected freeze maps separately',
    is(cx2Map, 'SYNTHETIC_CONFORMANT', []) && ids29.every((i) => i !== null) && ids29[0]!.submissionId === CX.submissionId && ids29[1]!.submissionId === CX2 && ids29[0]!.mappingIdentitySha256 !== ids29[1]!.mappingIdentitySha256 &&
      ids29[0]!.payloadSha256 === cxPriorMap.body.payloadSha256 && ids29[1]!.payloadSha256 === cx2Map.body.payloadSha256,
    `the prior freeze and its A6.9 correction each map on their own: identities ${ids29.map((i) => i?.mappingIdentitySha256.slice(0, 12)).join(' ≠ ')}; each bound to its own frozen digest; lifecycle states copied from A6.8 (${cxPriorMap.body.lifecycleState} / ${cx2Map.body.lifecycleState}), never merged`,
  )
  check(
    'T030',
    'Prior freeze bytes remain unchanged',
    (await frozenRowOf(CX.submissionId)) === cxPriorRow && (await frozenRowOf(WB.submissionId)) === wbPriorRow && cxPriorRow.length > 0,
    'the prior V1 and V2 freezes (CX and WB) are byte-identical, row for row, to before their corrections and every mapping of this run',
  )

  // ---------------------------------------------------------------- 04: tenant and route (T031–T040)
  section('04 Tenant and route: 401 before lookup, each permission required, foreign submissions hidden, the frozen organization and facility, AE-DU/DHA only, no fallback, the A9.2 fingerprint, unusable profiles refused')
  const t031 = [await map({ submissionId: CD.submissionId }, anonymous), await map({ submissionId: MISSING }, anonymous), await map({ submissionId: W.submissionId }, anonymous)]
  check(
    'T031',
    'No session returns 401 before lookup',
    t031.every((r) => r.status === 401 && !('verdict' in (r.body ?? {}))) && strip(t031[0].body) === strip(t031[1].body) && strip(t031[1].body) === strip(t031[2].body),
    `without a session an existing V1 submission, a missing one and a V2 one each answered ${t031.map((r) => r.status).join('/')} with identical bodies: nothing is looked up or revealed`,
  )
  const t032: { without: string; status: number; code?: string }[] = []
  for (const permission of REQUIRED_PERMISSIONS) {
    await grantPartial(REQUIRED_PERMISSIONS.filter((p) => p !== permission))
    const res = await map({ submissionId: CD.submissionId }, PT.who)
    t032.push({ without: permission, status: res.status, code: errorCode(res.body) })
  }
  await grantPartial(REQUIRED_PERMISSIONS)
  const allFive = await map({ submissionId: CD.submissionId }, PT.who)
  await grantPartial([])
  const noRole = await map({ submissionId: CD.submissionId }, NR.who)
  check(
    'T032',
    'Missing read permission returns 403',
    same([...REQUIRED_PERMISSIONS], PACKET.permissions) && t032.length === 5 && t032.every((r) => r.status === 403 && r.code === 'FORBIDDEN') && stable(allFive.body) === stable(conformant.body) && noRole.status === 403,
    `a member holding four of the five permissions is refused for each missing one (${t032.map((r) => `${r.without} ${r.status}`).join(', ')}); with all five the same member reads the identical answer; a member without any role ${noRole.status}`,
  )
  const t033 = [await map({ submissionId: CD.submissionId }, O.who), await map({ submissionId: W.submissionId }, O.who), await map({ submissionId: CX2 }, O.who), await map({ submissionId: MISSING }, O.who)]
  check(
    'T033',
    'Foreign submission returns privacy-safe 404',
    t033.every((r) => r.status === 404 && strip(r.body) === strip(t033[3].body)) && notFound(t033[3]),
    `the other organization's Admin asked for this organization's V1, V2 and corrected submissions: each ${t033.slice(0, 3).map((r) => r.status).join('/')}, byte-identical to a missing submission; no verdict, facility or digest`,
  )
  const routeCode = committedCode(`${MODULE_DIR}/map.route.ts`)
  const t034 = [await map({ submissionId: CSU.submissionId }, O.who), await map({ submissionId: CAZ.submissionId }, O.who), await get(`${pathOf({ submissionId: CD.submissionId })}?facilityId=${FD.id}`, O.who)]
  check(
    'T034',
    'Foreign facility returns privacy-safe 404',
    t034.every((r) => notFound(r)) && /'\/:submissionId\/dubai-claim-mappings\/:messageFamily\/:mode\/:routeType\/:environment'/.test(routeCode) && !/facilityId/.test(routeCode),
    `submissions frozen at facilities foreign to the caller (a suspended Dubai and an Abu Dhabi facility) answered ${t034.map((r) => r.status).join('/')}, identical to a missing submission, even with a facility named in the query; the facility is never a request input — it is the frozen header's`,
  )
  const candidateOf = (facility: Facility, routeType: string, environment: string) => withReadSnapshot(undefined, (tx) => selectRouteCandidateOf(facility.id, routeType, environment, tx))
  const fdCandidate = await candidateOf(FD, DUBAI_ROUTE, 'SANDBOX')
  const scopeOf = { organizationId: org, facilityId: FD.id, jurisdictionCode: 'AE-DU', facilityRegulatoryProfileId: FD.profiles[0] }
  const fdValue = fdCandidate.ok ? fdCandidate.value : null
  check(
    'T035',
    'Facility and submission organization match',
    conformant.body.organizationId === org && fdValue !== null && fdValue.organizationId === org && fdValue.facilityId === conformant.body.facilityId &&
      same(routeAndScopeFailures(DUBAI_ROUTE, { ...fdValue, organizationId: otherOrg }, scopeOf), [{ code: 'SCOPE_MISMATCH', path: null }]) &&
      same(routeAndScopeFailures(DUBAI_ROUTE, { ...fdValue, facilityId: FSU.id }, scopeOf), [{ code: 'SCOPE_MISMATCH', path: null }]) && same(routeAndScopeFailures(DUBAI_ROUTE, fdValue, scopeOf), []),
    `the submission's organization, the frozen facility and A9.2's candidate agree (${org.slice(0, 8)}, ${FD.id.slice(0, 8)}); a candidate of another organization or another facility is SCOPE_MISMATCH, never mapped`,
  )
  const wDubai = await map({ submissionId: W.submissionId })
  check(
    'T036',
    'AE-DU and DHA required for Dubai route',
    fitsRoute(DUBAI_ROUTE, { jurisdictionCode: 'AE-DU', regulatoryAuthorityCode: 'DHA' }) && !fitsRoute(DUBAI_ROUTE, { jurisdictionCode: 'AE-DU', regulatoryAuthorityCode: AUTH_A }) &&
      !fitsRoute(DUBAI_ROUTE, { jurisdictionCode: 'AE-AZ', regulatoryAuthorityCode: 'DHA' }) && v2DubaiRegistration.status >= 400 && v2DubaiRegistration.status < 500 && is(wDubai, 'BLOCKED', ['PROFILE_UNUSABLE']) &&
      wDubai.body.identity === null,
    `A9.1's rule fits AE-DU/DHA only (an AE-DU profile under a synthetic authority and an AE-AZ DHA profile do not fit); A9.1 refused a Dubai configuration on the synthetic-authority facility (${v2DubaiRegistration.status} ${errorCode(v2DubaiRegistration.body) ?? ''}); its V2 freeze maps as ${show(wDubai)}`,
  )
  const t037 = [await map({ submissionId: CAZ.submissionId }), await map({ submissionId: CAZ.submissionId, environment: 'PRODUCTION' }), await map({ submissionId: CAZ.submissionId, routeType: SYNTHETIC_ROUTE, environment: 'SYNTHETIC' })]
  check(
    'T037',
    'No Abu Dhabi/Northern fallback',
    is(t037[0], 'BLOCKED', ['PROFILE_UNUSABLE', 'SCOPE_MISMATCH']) && is(t037[1], 'BLOCKED', ['PROFILE_UNUSABLE', 'SCOPE_MISMATCH']) && is(t037[2], 'BLOCKED', ['ROUTE_MISMATCH', 'PROFILE_UNUSABLE', 'SCOPE_MISMATCH']) &&
      t037.every((r) => r.body.facilityId === FAZ.id && r.body.identity === null) && !/AE-AZ|AE-SH|AE-AJ|DOH|MOHAP|SHAFAFIYA|fallback/i.test(moduleProduction.code),
    `an Abu Dhabi (DOH) freeze on the Dubai route: SANDBOX ${show(t037[0])}, PRODUCTION ${show(t037[1])}; on the synthetic route ${show(t037[2])}; A9.4 names no other emirate, authority or fallback`,
  )
  const t038 = await map({ submissionId: CD.submissionId, routeType: SYNTHETIC_ROUTE, environment: 'SYNTHETIC' })
  check(
    'T038',
    'Synthetic environment cannot claim Dubai real source',
    is(t038, 'BLOCKED', ['ROUTE_MISMATCH']) && t038.body.routeProfileVersionId === VDS.versionId && t038.body.identity === null && t038.body.outputSha256 === null,
    `the conformant freeze on its facility's reviewed CONTROLLED_SYNTHETIC configuration: ${show(t038)}, naming that configuration; never a Dubai source or a mapping`,
  )
  const fdProduction = await map({ submissionId: CD.submissionId, environment: 'PRODUCTION' })
  const pcMap = await map({ submissionId: CPC.submissionId })
  const pcCandidate = await candidateOf(FPC, DUBAI_ROUTE, 'SANDBOX')
  const cpcHeader = decodeFrozenPayload((await frozenBytesOf(CPC)).canonicalPayloadBytes)
  check(
    'T039',
    'Profile revision fingerprint identity exact',
    fdValue !== null && conformant.body.routeProfileVersionId === fdValue.profileVersionId && conformant.body.routeFingerprintSha256 === fdValue.profileFingerprintSha256 && conformant.body.routeProfileVersionId === VD.versionId &&
      conformant.body.identity.routeFingerprintSha256 === fdValue.profileFingerprintSha256 && is(fdProduction, 'SYNTHETIC_CONFORMANT', []) && fdProduction.body.routeProfileVersionId === VDP.versionId &&
      fdProduction.body.routeFingerprintSha256 !== conformant.body.routeFingerprintSha256 && fdProduction.body.identity.mappingIdentitySha256 !== conformant.body.identity.mappingIdentitySha256 &&
      is(pcMap, 'BLOCKED', ['SCOPE_MISMATCH']) && pcCandidate.ok && pcCandidate.value.regulatoryProfileId === FPC.profiles[1] && cpcHeader.ok && cpcHeader.value.payload.header.facilityRegulatoryProfileId === FPC.profiles[0],
    `the answer binds exactly A9.2's candidate (version ${String(VD.versionId).slice(0, 8)}, fingerprint ${String(fdValue?.profileFingerprintSha256).slice(0, 12)}…); PRODUCTION (A9.2 CONFIGURATION_ONLY) binds its own version and fingerprint and so a different identity; a facility whose A2 profile changed after the service date (frozen profile ${FPC.profiles[0].slice(0, 8)}, configuration bound to ${FPC.profiles[1].slice(0, 8)}) is ${show(pcMap)}`,
  )
  const suMap = await map({ submissionId: CSU.submissionId })
  check(
    'T040',
    'Current unusable profile refuses mapping',
    is(suMap, 'BLOCKED', ['PROFILE_UNUSABLE']) && suMap.body.routeProfileVersionId === VSU0.versionId && suMap.body.identity === null && suMap.body.sourceBindingSha256 === null && suMap.body.outputSha256 === null,
    `a freeze at a facility whose Dubai configuration A9.1 suspended: ${show(suMap)}, still naming the suspended version; no binding digest, output or identity`,
  )

  // ---------------------------------------------------------------- 05: schema package (T041–T050)
  section('05 Schema package: the pinned synthetic package only, no external package, tampered copies refused, never regulator-approved, never selected by a caller')
  const packageFile = readFileSync(resolve('..', FIXTURE_DIR, 'SBN-SYNTHETIC-DUBAI-CLAIM-1.package.json'))
  const pkgIdentity = conformant.body.schemaPackage
  check(
    'T041',
    'Pinned package ID/version/digest required',
    sha256Of(packageBytes(SYNTHETIC_PACKAGE)) === SYNTHETIC_PACKAGE_SHA256 && packageFile.equals(packageBytes(SYNTHETIC_PACKAGE)) && validatePackage(SYNTHETIC_PACKAGE).ok &&
      same(pkgIdentity, { packageId: 'SBN-SYNTHETIC-DUBAI-CLAIM-1', version: '1', source: 'SBN_SYNTHETIC_FIXTURE', sha256: SYNTHETIC_PACKAGE_SHA256, approvalStatus: 'SYNTHETIC_FIXTURE_ONLY' }) &&
      conformant.body.identity.schemaPackageId === 'SBN-SYNTHETIC-DUBAI-CLAIM-1' && conformant.body.identity.schemaPackageSha256 === SYNTHETIC_PACKAGE_SHA256 && registerAtHead.includes(SYNTHETIC_PACKAGE_SHA256),
    `SBN-SYNTHETIC-DUBAI-CLAIM-1 version 1, SHA-256 ${SYNTHETIC_PACKAGE_SHA256.slice(0, 16)}… over its ${packageFile.length} canonical bytes: the committed fixture, the code, the answer, the identity and the register agree`,
  )
  const external = await map({ submissionId: CD.submissionId, mode: EXT })
  check(
    'T042',
    'Absent external package returns NOT_ESTABLISHED',
    externalRegistrySize() === 0 && selectPackage('EXTERNAL_SCHEMA', 'CLAIM_SUBMISSION') === null && is(external, 'SOURCE_NOT_ESTABLISHED', ['SCHEMA_MISSING']) && external.body.schemaPackage === null && external.body.identity === null,
    `the external registry is empty; EXTERNAL_SCHEMA for the conformant freeze answers ${show(external)} with no package, output or identity`,
  )
  const tamper = (over: Partial<PinnedSchema>) => ({ ...SYNTHETIC_PACKAGE, ...over }) as PinnedSchema
  const refusedPkg = (pkg: PinnedSchema) => {
    const v = validatePackage(pkg)
    return !v.ok && same(packageFailures(pkg), [{ code: 'SCHEMA_INVALID', path: null }]) ? (v as { check: string }).check : 'ACCEPTED'
  }
  const t043 = refusedPkg(tamper({ version: '2' }))
  check('T043', 'Mismatched package SHA-256 refused', t043 === 'DIGEST', `a test-memory copy whose canonical bytes no longer hash to the pinned SHA-256: refused at ${t043} as [SCHEMA_INVALID]`)
  const t044 = [refusedPkg(tamper({ jurisdiction: 'AE-AZ' })), refusedPkg(tamper({ authority: 'DOH' }))]
  check('T044', 'Wrong jurisdiction schema refused', t044.every((c) => c === 'DIGEST'), `an AE-AZ copy and a DOH copy: refused at ${t044.join('/')} as [SCHEMA_INVALID]`)
  const t045 = refusedPkg(tamper({ messageFamily: 'REMITTANCE' }))
  check('T045', 'Wrong message family schema refused', t045 === 'DIGEST' && selectPackage('SYNTHETIC_FIXTURE', 'REMITTANCE' as never) === null, `a REMITTANCE copy: refused at ${t045}; no package is selectable for another family`)
  const t046 = refusedPkg(tamper({ effectiveWindow: '2020-01-01/2020-12-31' }))
  check('T046', 'Unknown effective window refused', t046 === 'DIGEST', `a copy with a dated effective window: refused at ${t046} as [SCHEMA_INVALID]`)
  const t047 = refusedPkg(tamper({ technicalStandard: 'DHPO-XML-UNVERIFIED' }))
  check('T047', 'Unapproved technical standard refused', t047 === 'DIGEST', `a copy naming another technical standard: refused at ${t047} as [SCHEMA_INVALID]`)
  const t048 = refusedPkg(tamper({ rightsDecision: 'EXPIRED' }))
  check(
    'T048',
    'Expired source rights refuse external conformance',
    t048 === 'DIGEST' && same(externalModeFailures('KNOWN_UNAVAILABLE'), [{ code: 'CODE_RIGHTS_BLOCKED', path: null }, { code: 'SCHEMA_MISSING', path: null }]) &&
      same(externalModeFailures('KNOWN_AVAILABLE'), [{ code: 'SCHEMA_MISSING', path: null }]),
    `a copy with expired rights: refused at ${t048}; in external mode, unavailable code rights add CODE_RIGHTS_BLOCKED before SCHEMA_MISSING, and even available rights never reach a conformant verdict (T063, T080)`,
  )
  const allVerdicts = () => mappingBodies.filter((b) => b.status === 200).map((b) => b.body?.verdict)
  check(
    'T049',
    'Fixture package never labelled regulator-approved',
    SYNTHETIC_PACKAGE.approvalStatus === 'SYNTHETIC_FIXTURE_ONLY' && SYNTHETIC_PACKAGE.rightsDecision === 'SYNTHETIC_NO_EXTERNAL_RIGHTS' && SYNTHETIC_PACKAGE.namespace.startsWith('urn:sbn:synthetic:') &&
      !allVerdicts().includes('SOURCE_CONFORMANT') && mappingBodies.every((b) => !/"approvalStatus":"(APPROVED|REGULATOR)/.test(JSON.stringify(b.body ?? {}))) && cdXml.includes(`xmlns="${SYNTHETIC_PACKAGE.namespace}"`),
    `the package is SYNTHETIC_FIXTURE_ONLY with SYNTHETIC_NO_EXTERNAL_RIGHTS under ${SYNTHETIC_PACKAGE.namespace}; none of the ${mappingBodies.length} answers so far says SOURCE_CONFORMANT or a regulator approval`,
  )
  check(
    'T050',
    'Schema package cannot be selected by untrusted URL',
    refusedAs(unsafe[3], 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR) && /selectPackage\(mode, messageFamily\)/.test(serviceCode) && !/https?:|readFile|fetch\(|import\(/.test(moduleProduction.code),
    'a package URL in the query answered 400 (T020); the server selects the package from (mode, message family) alone, and A9.4 reads no file, URL or dynamic module',
  )

  // ---------------------------------------------------------------- 06: mapping (T051–T060)
  section('06 Mapping: MAP-TABLE-1 from the frozen source and the D9 bindings, missing and ambiguous bindings blocked, contiguous sequences, modifier order, exact decimals, null kept null')
  const rowsNow = async (organizationId = org) => withReadSnapshot(undefined, async (tx) => {
    const r = await resolveMappingInputsOf(CD.submissionId, tx)
    return r.ok ? r.value.bindingRows : []
  })
  const factsFor = (decoded: DecodedPayload, provider: string, payerRef: string, submission: { submissionId: string; payloadSha256: string; payloadSchemaVersion: 'A6-PAYLOAD-1' | 'A6-PAYLOAD-2' }) => ({ submission, decoded, provider: { externalRef: provider }, payer: { externalRef: payerRef } })
  const cdSubmission = { submissionId: CD.submissionId, payloadSha256: conformant.body.payloadSha256, payloadSchemaVersion: 'A6-PAYLOAD-1' as const }
  const independent = cdDecoded.ok ? mapFrozenClaim(factsFor(cdDecoded.value, bindings.dubai.externalValue, bindings.payer.externalValue, cdSubmission), SYNTHETIC_PACKAGE) : null
  const headerXml = cdHeader
    ? `<header><claimId>${cdHeader.claimId}</claimId><encounterId>${cdHeader.encounterId}</encounterId><serviceDate>${cdHeader.serviceDate}</serviceDate><facilityId>${cdHeader.facilityId}</facilityId><facilityRegulatoryProfileId>${cdHeader.facilityRegulatoryProfileId}</facilityRegulatoryProfileId><jurisdictionCode>${cdHeader.jurisdictionCode}</jurisdictionCode></header>`
    : 'NONE'
  check(
    'T051',
    'Exact claim header mapping from frozen source',
    independent !== null && independent.ok && independent.bytes.equals(CD_BYTES) && cdXml.includes(headerXml) && cdHeader?.claimId === CD.claimId && cdHeader?.encounterId === CD.encounterId,
    `the header element is exactly the frozen header's claim, Encounter, service date, facility, regulatory profile and jurisdiction; mapping the decoded freeze independently gives the same ${CD_BYTES.length} bytes as the service`,
  )
  const cdCommercial = cdDecoded.ok ? cdDecoded.value.payload.commercial : null
  check(
    'T052',
    'Commercial references source-backed or blocked',
    cdCommercial !== null && cdCommercial.payerId === payer.id && cdCommercial.providerContractId === contract.id && cdXml.includes(`<payerId>${payer.id}</payerId>`) && cdXml.includes(`<providerContractId>${contract.id}</providerContractId>`) &&
      cdXml.includes('<tpaId null="true"/>') && cdXml.includes(`<payer><externalRef>${bindings.payer.externalValue}</externalRef></payer>`) && !cdXml.includes(otherSource.externalValue) &&
      (await rowsNow()).every((r) => r.sourceSystem === SYNTHETIC_BINDING_SOURCE),
    `the commercial ids are the frozen ones (contract ${String(contract.id).slice(0, 8)}, payer ${String(payer.id).slice(0, 8)}, absent TPA kept null); the payer reference is its one ${SYNTHETIC_BINDING_SOURCE} row; an identifier of another source system on the same facility is never read`,
  )
  const RETIRED = `SBN-SYNTHETIC-A94-RETIRED-${runToken}`
  const a29Count = async () => (await prisma.$queryRawUnsafe<{ n: number }[]>('SELECT count(*)::int AS n FROM external_identifiers WHERE organization_id = $1::uuid', org))[0].n
  const providerRowBefore = await a29Row(bindings.dubai.id)
  must('retire provider binding', await patch(`/api/external-identifiers/${bindings.dubai.id}`, { sourceSystem: RETIRED }), 200)
  const t053 = await map({ submissionId: CD.submissionId })
  const t053Pure = resolveSyntheticBinding([], 'PROVIDER', FD.id)
  must('restore provider binding', await patch(`/api/external-identifiers/${bindings.dubai.id}`, { sourceSystem: SYNTHETIC_BINDING_SOURCE }), 200)
  const t053After = await map({ submissionId: CD.submissionId })
  const restoredSame = (before: string, after: string) => {
    const a = JSON.parse(before)
    const b = JSON.parse(after)
    delete a.updated_at
    delete b.updated_at
    return same(a, b)
  }
  check(
    'T053',
    'Provider reference missing is blocked',
    is(t053, 'BLOCKED', ['MISSING_FIELD']) && same(t053.body.failures, [{ code: 'MISSING_FIELD', path: '/SyntheticClaim/provider/externalRef' }]) && t053.body.identity === null && t053.body.outputSha256 === null &&
      !t053Pure.ok && t053Pure.matchingRows === 0 && stable(t053After.body) === stable(conformant.body) && restoredSame(providerRowBefore, await a29Row(bindings.dubai.id)),
    `with the facility's only ${SYNTHETIC_BINDING_SOURCE} row moved to another source system through A2.9: ${show(t053)}, no output or identity; restored through A2.9, the row equals its original (but for its timestamp) and the answer is identical to before`,
  )
  // T054 (a): two rows with different values for the same payer, through A2.9; (b) identical values, pure; (c) the index.
  const countBefore54 = await a29Count()
  const second = must('second payer binding', await identifier('PAYER', payer.id, bindingValue('PAYER-2')))
  const countWith54 = await a29Count()
  const t054a = await map({ submissionId: CD.submissionId })
  const countAfterGet54 = await a29Count()
  must('retire second payer binding', await patch(`/api/external-identifiers/${second.id}`, { sourceSystem: RETIRED }), 200)
  const t054aAfter = await map({ submissionId: CD.submissionId })
  const row = (id: string, value: string): BindingRow => ({ id, sourceSystem: SYNTHETIC_BINDING_SOURCE, externalValue: value, facilityId: null, payerId: payer.id })
  const twins = [row(randomUUID(), 'SYN-SAME'), row(randomUUID(), 'SYN-SAME')]
  const triple = [...twins, row(randomUUID(), 'SYN-SAME')]
  const pureAnswers = [twins, [...twins].reverse(), triple, [...triple].reverse()].map((rows) => resolveSyntheticBinding(rows, 'PAYER', payer.id))
  const uniqueIndex = await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT indexdef AS d FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'external_identifiers' AND indexdef ILIKE 'CREATE UNIQUE INDEX%'`)
  const indexFact = uniqueIndex.some((r) => /\(organization_id, source_system, external_value\)/.test(r.d))
  const countBefore54c = await a29Count()
  const dupInsert = await rolledBack((tx) =>
    tx.$executeRawUnsafe(`INSERT INTO external_identifiers SELECT (jsonb_populate_record(NULL::external_identifiers, to_jsonb(e) || jsonb_build_object('id', gen_random_uuid()))).* FROM external_identifiers e WHERE e.id = $1::uuid`, bindings.payer.id),
  )
  const bodyText54 = JSON.stringify(t054a.body)
  check(
    'T054',
    'Payer identifier ambiguous is blocked',
    countWith54 === countBefore54 + 1 && countAfterGet54 === countWith54 && is(t054a, 'BLOCKED', ['AMBIGUOUS_MAPPING']) && same(t054a.body.failures, [{ code: 'AMBIGUOUS_MAPPING', path: '/SyntheticClaim/payer/externalRef' }]) &&
      !bodyText54.includes(bindings.payer.externalValue) && !bodyText54.includes(second.externalValue) && t054a.body.identity === null && t054a.body.sourceBindingSha256 === null &&
      stable(t054aAfter.body) === stable(conformant.body) &&
      pureAnswers.every((a) => !a.ok && same(a.failure, { code: 'AMBIGUOUS_MAPPING', path: '/SyntheticClaim/payer/externalRef' }) && !('binding' in a)) && pureAnswers.map((a) => (a as any).matchingRows).join() === '2,2,3,3' &&
      indexFact && !neverCommitted(dupInsert) && /23505|unique constraint/i.test(dupInsert.message) && (await a29Count()) === countBefore54c,
    `(a) a second ${SYNTHETIC_BINDING_SOURCE} row with a different value for the same payer, through A2.9: ${show(t054a)}, neither value echoed, no digest; the GET wrote nothing (rows ${countWith54} before and after); with the second row retired the answer is as before; (b) two and three identical-value rows, in either order, are AMBIGUOUS_MAPPING in the pure resolver and no row is returned; (c) the A2.9 unique index on (organization_id, source_system, external_value) exists and refused a duplicate insert (${(dupInsert.message.match(/23505|unique constraint "[^"]+"/) ?? ['refused'])[0]}), rolled back, the row count unchanged`,
  )
  const lineSeq = [...cdXml.matchAll(/<line><sequence>(\d+)<\/sequence>/g)].map((m) => m[1])
  const diagSeq = [...cdXml.matchAll(/<diagnosis><sequence>(\d+)<\/sequence>/g)].map((m) => m[1])
  const mutatedDecoded = (mutate: (p: any) => void) => {
    if (!cdDecoded.ok) return null
    const copy = structuredClone(cdDecoded.value) as DecodedPayload
    mutate(copy.payload)
    return mapFrozenClaim(factsFor(copy, bindings.dubai.externalValue, bindings.payer.externalValue, cdSubmission), SYNTHETIC_PACKAGE)
  }
  const swappedLines = mutatedDecoded((p) => p.lines.reverse())
  const gapLines = mutatedDecoded((p) => { p.lines[1].sequence = 3 })
  check(
    'T055',
    'Claim line sequence stays contiguous',
    same(lineSeq, ['1', '2']) && swappedLines !== null && !swappedLines.ok && same(swappedLines.failures.map((f) => f.code), ['SCHEMA_INVALID', 'SCHEMA_INVALID']) && gapLines !== null && !gapLines.ok &&
      same(gapLines.failures, [{ code: 'SCHEMA_INVALID', path: '/SyntheticClaim/lines/line[2]/sequence' }]),
    `the frozen lines map as sequences ${lineSeq.join(', ')} in frozen order; a test-memory copy with the lines reversed (${swappedLines && !swappedLines.ok ? swappedLines.failures.map((f) => f.path).join(', ') : 'ACCEPTED'}) or a gap (${gapLines && !gapLines.ok ? gapLines.failures.map((f) => f.path).join(', ') : 'ACCEPTED'}) is refused, never renumbered`,
  )
  const swappedDiag = mutatedDecoded((p) => p.diagnoses.reverse())
  check(
    'T056',
    'Diagnosis sequence stays contiguous',
    same(diagSeq, ['1', '2']) && swappedDiag !== null && !swappedDiag.ok && swappedDiag.failures[0]?.path === '/SyntheticClaim/diagnoses/diagnosis[1]/sequence',
    `the two frozen diagnoses map as sequences ${diagSeq.join(', ')}; a copy with them reversed is refused at ${swappedDiag && !swappedDiag.ok ? swappedDiag.failures.map((f) => f.path).join(', ') : 'NOWHERE'}`,
  )
  const golden = JSON.parse(readFileSync(resolve('..', FIXTURE_DIR, 's1-golden-input.json'), 'utf8'))
  const goldenOut = readFileSync(resolve('..', FIXTURE_DIR, 's1-golden-output.xml'))
  const goldenDecoded = decodeFrozenPayload(Buffer.from(golden.frozenPayloadText, 'utf8'))
  const goldenMapped = goldenDecoded.ok ? mapFrozenClaim({ submission: golden.submission, decoded: goldenDecoded.value, provider: golden.provider, payer: golden.payer }, SYNTHETIC_PACKAGE) : null
  const realModifiers = cdDecoded.ok ? cdDecoded.value.payload.lines.map((l) => l.modifierCodes) : []
  const realModifierXml = [...cdXml.matchAll(/<modifiers>(.*?)<\/modifiers>|<modifiers\/>/g)].map((m) => [...(m[1] ?? '').matchAll(/<modifier>([^<]*)<\/modifier>/g)].map((x) => x[1]))
  check(
    'T057',
    'Modifier order preserved',
    goldenMapped !== null && goldenMapped.ok && goldenMapped.bytes.equals(goldenOut) && goldenOut.toString('utf8').includes('<modifiers><modifier>M2</modifier><modifier>M1</modifier></modifiers>') &&
      same(realModifierXml, realModifiers),
    `the golden vector's modifiers M2, M1 are emitted in that frozen order (never sorted), byte-identical to the committed golden output; the real freeze's modifier lists map exactly as frozen (${JSON.stringify(realModifiers)})`,
  )
  const cdText = textOf(cdFrozen.canonicalPayloadBytes)
  const firstQuantity = (cdText.match(/"quantity":"([^"]+)"/) ?? [])[1] ?? '1'
  const firstExtended = (cdText.match(/"extendedAmount":"([^"]+)"/) ?? [])[1] ?? '0.00'
  const total = (cdText.match(/"totalExtendedAmount":"([^"]+)"/) ?? [])[1] ?? '0.00'
  const decimalCases: [string, string][] = [
    ['exponent', cdText.replace(`"quantity":"${firstQuantity}"`, `"quantity":"${firstQuantity}e0"`)],
    ['leading zero', cdText.replace(`"quantity":"${firstQuantity}"`, `"quantity":"0${firstQuantity}"`)],
    ['JSON number', cdText.replace(`"quantity":"${firstQuantity}"`, `"quantity":${firstQuantity}`)],
    ['scale short', cdText.replace(`"extendedAmount":"${firstExtended}"`, `"extendedAmount":"${firstExtended.slice(0, -1)}"`)],
    ['negative zero', cdText.replace(`"extendedAmount":"${firstExtended}"`, '"extendedAmount":"-0.00"')],
    ['1e3', cdText.replaceAll(`"${total}"`, '"1e3"')],
  ]
  const decimalAnswers = decimalCases.map(([label, text]) => ({ label, r: decodeFrozenPayload(Buffer.from(text, 'utf8')) }))
  const amountCode = ['map.mapper.ts', 'map.decoder.ts'].map((f) => committedCode(`${MODULE_DIR}/${f}`)).join('\n')
  check(
    'T058',
    'Decimal strings not converted through float',
    decimalAnswers.every((a) => !a.r.ok) && cdXml.includes(`<totalExtendedAmount>${total}</totalExtendedAmount>`) && cdXml.includes(`<quantity>${firstQuantity}</quantity>`) && !/\bNumber\(|parseFloat|parseInt|toFixed|Math\.|toLocale/.test(amountCode),
    `on test-memory copies of the real freeze, ${decimalAnswers.map((a) => `${a.label} → ${a.r.ok ? 'ACCEPTED' : a.r.reason}`).join(', ')} (each UNSUPPORTED_PAYLOAD at step 4); the frozen amounts ${firstQuantity}, ${firstExtended} and ${total} are emitted verbatim; the mapper and decoder use no Number, parseFloat, toFixed, Math or locale formatting`,
  )
  const nullCases = [cdText.replace('"tpaId":null', '"tpaId":""'), cdText.replace('"tpaId":null,', '')].map((t) => decodeFrozenPayload(Buffer.from(t, 'utf8')))
  const nullLeaf = mutatedDecoded((p) => { delete p.commercial.networkId })
  check(
    'T059',
    'Null and missing remain distinguished',
    cdXml.includes('<tpaId null="true"/>') && cdXml.includes('<networkId null="true"/>') && nullCases.every((r) => !r.ok) && nullLeaf !== null && !nullLeaf.ok &&
      same(nullLeaf.failures, [{ code: 'MISSING_FIELD', path: '/SyntheticClaim/commercial/networkId' }]),
    `a frozen null is emitted as an explicit null element; an empty string or a removed key in a frozen copy is refused at decode (${nullCases.map((r) => (r.ok ? 'ACCEPTED' : r.reason)).join(', ')}); a missing value reaching the mapper is MISSING_FIELD at its path, never null`,
  )
  const unmapped = mutatedDecoded((p) => { delete p.header.serviceDate; delete p.lines[0].unitTariffAmount })
  check(
    'T060',
    'Any unmapped mandatory field fails closed',
    unmapped !== null && !unmapped.ok && same(unmapped.failures, [{ code: 'MISSING_FIELD', path: '/SyntheticClaim/header/serviceDate' }, { code: 'MISSING_FIELD', path: '/SyntheticClaim/lines/line[1]/unitTariffAmount' }]),
    `two mandatory fields without a source in a test-memory copy: ${unmapped && !unmapped.ok ? unmapped.failures.map((f) => `${f.code}@${f.path}`).join(', ') : 'ACCEPTED'}; nothing is defaulted or emitted`,
  )

  // ---------------------------------------------------------------- 07: coding (T061–T070)
  // V2 limit (register, "V2 and the Dubai route"): the real V2 freezes are proved through the API up to their step-6
  // answer, and their mapping and the R4 rights rule through the pure functions on their real bytes and real CRG rights.
  section('07 Coding: CRG status copied, legacy stays legacy, R4 rights on the real V2 freeze, service-date editions kept, no code value, descriptor or DRG')
  const crgImports = importsOf(committedText(`${MODULE_DIR}/map.service.ts`)).filter((s) => /coding-validation|coding-release/.test(s))
  const crgSql = /crg_|code_receipts|receipt_manifests|validation_scopes/i.test(moduleProduction.code)
  const statusOf = async (submissionId: string) => (await map({ submissionId })).body?.codingVerificationStatus
  const statuses61 = { v1: await statusOf(CD.submissionId), v1c: await statusOf(CX2), v2: await statusOf(W.submissionId), v2c: await statusOf(WB2) }
  check(
    'T061',
    'CRG verification status read through owner',
    same(crgImports, ['../coding-validation/coding-validation.service.ts']) && !crgSql && statuses61.v1 === LEGACY_STATUS && statuses61.v1c === LEGACY_STATUS && statuses61.v2 === VERIFIED_STATUS && statuses61.v2c === VERIFIED_STATUS,
    `A9.4 reads the coding status only through CRG's own submission reader (one import, no CRG table touched): the V1 freezes answer ${statuses61.v1}, the V2 freezes ${statuses61.v2}, exactly CRG's two statuses`,
  )
  const v1External = [external, await map({ submissionId: CX2, mode: EXT }), await map({ submissionId: CD.submissionId, mode: EXT, environment: 'PRODUCTION' })]
  check(
    'T062',
    `${LEGACY_STATUS} remains legacy`,
    conformant.body.codingVerificationStatus === LEGACY_STATUS && v1External.every((r) => is(r, 'SOURCE_NOT_ESTABLISHED', ['SCHEMA_MISSING']) && r.body.codingVerificationStatus === LEGACY_STATUS && r.body.externalReady === false && r.body.transportAuthorized === false) &&
      mappingBodies.every((b) => b.status !== 200 || (b.body.externalReady === false && b.body.transportAuthorized === false)),
    `a legacy V1 freeze keeps ${LEGACY_STATUS} verbatim even when SYNTHETIC_CONFORMANT; in external mode it answers ${show(v1External[0])} (rights unknown, never approved and never reported as blocked); no answer is ever externalReady or transportAuthorized`,
  )
  const wSystems = wCoding ? [...wCoding.diagnoses, ...wCoding.lines].map((b) => b.codeSystem) : []
  const latest = async (authority: string) => new Map((await withReadSnapshot(undefined, (tx) => findLatestRights(JUR, authority, tx))).map((r) => [r.code_system, r.rights_status] as [string, string]))
  const rightsB = await latest(AUTH_B)
  const rightsA = await latest(AUTH_A)
  const r4Blocked = externalModeFailures(codingRightsOutcome(wSystems, rightsB))
  const r4Approved = externalModeFailures(codingRightsOutcome(wSystems, rightsA))
  const wExternal = await map({ submissionId: W.submissionId, mode: EXT })
  check(
    'T063',
    'Unlicensed coding source blocks external claim',
    sameSet(wSystems, ['ICD-10-CM', 'CPT']) && rightsB.get('ICD-10-CM') === 'BLOCKED' && !rightsB.has('CPT') && codingRightsOutcome(wSystems, rightsB) === 'KNOWN_UNAVAILABLE' &&
      same(r4Blocked, [{ code: 'CODE_RIGHTS_BLOCKED', path: null }, { code: 'SCHEMA_MISSING', path: null }]) && same(r4Approved, [{ code: 'SCHEMA_MISSING', path: null }]) &&
      /codingRightsOutcome\(frozenSystems, frozenSystems === null \? new Map\(\) : await readLatestRights\(tx\)\)/.test(serviceCode) && is(wExternal, 'BLOCKED', ['PROFILE_UNUSABLE']),
    `the real V2 freeze binds ${wSystems.join(' and ')}; with CRG's recorded rights of ${AUTH_B} (ICD-10-CM BLOCKED, CPT no decision) the external answer is [${r4Blocked.map((f) => f.code).join(', ')}], with ${AUTH_A} (both APPROVED) [${r4Approved.map((f) => f.code).join(', ')}]; through the API the same freeze stops earlier at ${show(wExternal)} because no Dubai route fits its synthetic-authority profile (disclosed V2 limit)`,
  )
  // The V2 mapping on the real bytes, with the real synthetic bindings of its facility and payer (pure).
  const v2Mapped = async (c: { claimId: string; submissionId: string }) => {
    const frozen = await frozenBytesOf(c)
    const decoded = decodeFrozenPayload(frozen.canonicalPayloadBytes)
    if (!decoded.ok) return null
    const mapped = mapFrozenClaim(factsFor(decoded.value, bindings['v2-synthetic-authority'].externalValue, bindings.payer.externalValue, { submissionId: c.submissionId, payloadSha256: sha256Of(frozen.canonicalPayloadBytes), payloadSchemaVersion: 'A6-PAYLOAD-2' }), SYNTHETIC_PACKAGE)
    return { decoded: decoded.value as Extract<DecodedPayload, { version: 'A6-PAYLOAD-2' }>, mapped }
  }
  const wPure = await v2Mapped(W)
  const wbPure = await v2Mapped(WB)
  const wb2Pure = await v2Mapped(WB2c)
  const editionsOf = (p: Awaited<ReturnType<typeof v2Mapped>>) => (p ? [...p.decoded.payload.coding.diagnoses, ...p.decoded.payload.coding.lines].map((b) => b.referenceDatasetVersionId) : [])
  const xmlOf = (p: Awaited<ReturnType<typeof v2Mapped>>) => (p?.mapped.ok ? p.mapped.bytes.toString('utf8') : '')
  check(
    'T064',
    `Service-date edition ${LEGACY_STATUS.split('_')[1].toLowerCase()} preserved`,
    wPure !== null && wPure.mapped.ok && same(editionsOf(wPure), [EDITION_2021, EDITION_CPT]) && xmlOf(wPure).includes(`<referenceDatasetVersionId>${EDITION_2021}</referenceDatasetVersionId>`) &&
      xmlOf(wPure).includes(`<manifestSha256>${wPure.decoded.payload.coding.manifestSha256}</manifestSha256>`) && validateMappedBytes(wPure.mapped.ok ? wPure.mapped.bytes : Buffer.alloc(0), SYNTHETIC_PACKAGE).ok,
    `the real V2 freeze (service date ${SERVICE_DATE}) maps its frozen CRG receipt bindings verbatim: the diagnosis under the 2021 ICD-10-CM edition, the line under the CPT edition, with the frozen receipt manifest digest; the ${wPure?.mapped.ok ? wPure.mapped.byteLength : 0} bytes pass the package checker`,
  )
  check(
    'T065',
    'Date boundary scenario retains old service edition',
    wbPure !== null && wbPure.mapped.ok && editionsOf(wbPure)[0] === EDITION_2021 && !xmlOf(wbPure).includes(EDITION_2027),
    `a V2 freeze on 2026-12-31, the last day of the 2021 edition, made while the 2027 edition was already active: its diagnosis stays bound to the 2021 edition and the 2027 edition never appears in its mapping`,
  )
  check(
    'T066',
    'Correction does not alter historic edition',
    wb2Pure !== null && wb2Pure.mapped.ok && editionsOf(wb2Pure)[0] === EDITION_2021 && (await frozenRowOf(WB.submissionId)) === wbPriorRow && same(editionsOf(wbPure), editionsOf(await v2Mapped(WB))),
    'the A6.9 correction of that freeze is bound to the same 2021 edition; the prior freeze row is byte-identical and maps to the same bindings as before the correction',
  )
  const v2Text = textOf(wFrozen.canonicalPayloadBytes)
  const incompatible = [
    decodeFrozenPayload(Buffer.from(v2Text.replace('"schemaVersion":"A6-PAYLOAD-2"', '"schemaVersion":"A6-PAYLOAD-1"'), 'utf8')),
    decodeFrozenPayload(Buffer.from(cdText.replace('"schemaVersion":"A6-PAYLOAD-1"', '"schemaVersion":"A6-PAYLOAD-2"'), 'utf8')),
    decodeFrozenPayload(Buffer.from(cdText.replace('"currencyCode":"AED"}', '"currencyCode":"AED","extra":"x"}'), 'utf8')),
    decodeFrozenPayload(Buffer.from(cdText.replace('"tpaId":null,', ''), 'utf8')),
  ]
  check(
    'T067',
    'V1/V2 incompatible field refused explicitly',
    incompatible.every((r) => !r.ok),
    `test-memory copies of the real freezes: V2 relabelled V1 → ${incompatible.map((r) => (r.ok ? 'ACCEPTED' : r.reason)).join(', ')} (V1 relabelled V2, an extra field, a missing field): each is UNSUPPORTED_PAYLOAD at step 4, never coerced`,
  )
  check(
    'T068',
    'No code selected from newest catalogue by default',
    !importsOf(moduleProduction.code).some((s) => /reference-dataset|coding-release\/coding-release\.service|encounter-diagnosis|diagnosis-code|procedure-code/.test(s)) && !xmlOf(wbPure).includes(EDITION_2027) && !xmlOf(wb2Pure).includes(EDITION_2027) &&
      !cdXml.includes(EDITION_2027),
    'A9.4 imports no reference dataset, edition, diagnosis-code or procedure-code reader; every coding value it emits is a frozen receipt binding, and the newest (2027) edition appears in no mapping',
  )
  const codeValues = [CODE1, CODE2, CODE3, PCODE, `${runId} synthetic diagnosis`, `${runId} synthetic procedure`, `${runId} service`]
  const allXml = [cdXml, xmlOf(wPure), xmlOf(wbPure), xmlOf(wb2Pure)].join('\n')
  check(
    'T069',
    'No fabricated HCPCS/CPT/ICD descriptor',
    codeValues.every((v) => !allXml.includes(v)) && !/<(code|codeValue|description|descriptor|displayName|display)>/.test(allXml) && !mappingBodies.some((b) => codeValues.some((v) => JSON.stringify(b.body ?? {}).includes(v))),
    `the V1 and V2 mappings carry ids, code-system names and receipt digests only: none of the ${codeValues.length} synthetic code values or display names appears in any mapping or answer, and no code, description or descriptor element exists`,
  )
  const elementNames = new Set<string>()
  const walk = (spec: any) => {
    elementNames.add(spec.name)
    if ('children' in spec.content) for (const c of spec.content.children) walk(c.element)
  }
  walk(SYNTHETIC_PACKAGE.structure)
  check(
    'T070',
    'No inpatient DRG interpretation in outpatient scope',
    ![...elementNames].some((n) => /drg|grouper|inpatient|admission|discharge/i.test(n)) && !/\bdrg\b|grouper|inpatient|admission|discharge/i.test(moduleProduction.code),
    `the ${elementNames.size} MAP-TABLE-1 elements include no DRG, grouper, admission or discharge field, and A9.4 code names none`,
  )

  // ---------------------------------------------------------------- 08: output determinism and structure (T071–T080)
  section('08 Output: R1 determinism and the changed identifier, the SHA-256 over the emitted bytes, the conformant verdict only in fixture mode, R3 characters and escaping, structural defects refused, no SOURCE_CONFORMANT')
  const sameSnapshot = await withReadSnapshot(undefined, async (tx) => [await prepareDubaiMappingOf(reqOf({ submissionId: CD.submissionId }), tx), await prepareDubaiMappingOf(reqOf({ submissionId: CD.submissionId }), tx)])
  const separate = [await fn({ submissionId: CD.submissionId }), await fn({ submissionId: CD.submissionId })]
  const fingerprint = (o: any) => (o?.ok ? `${(o.value.outputBytes as Buffer).toString('hex')}|${o.value.result.sourceBindingSha256}|${o.value.result.identity?.mappingIdentitySha256}` : 'REFUSED')
  const r1Same = [...sameSnapshot, ...separate].every((o) => fingerprint(o) === fingerprint(conformantFn))
  const valueBefore = bindings.dubai.externalValue
  const rowBefore71 = await a29Row(bindings.dubai.id)
  must('edit provider value', await patch(`/api/external-identifiers/${bindings.dubai.id}`, { externalValue: `${valueBefore}-EDITED` }), 200)
  const edited = await fn({ submissionId: CD.submissionId })
  // A2.9 refuses a PATCH that changes nothing, so the touch is a round trip: away and back to the edited value. The row's
  // timestamp moves; its value, source system and target do not.
  const editedRow = await a29Row(bindings.dubai.id)
  must('touch provider value (away)', await patch(`/api/external-identifiers/${bindings.dubai.id}`, { externalValue: `${valueBefore}-TOUCH` }), 200)
  must('touch provider value (back)', await patch(`/api/external-identifiers/${bindings.dubai.id}`, { externalValue: `${valueBefore}-EDITED` }), 200)
  const touchedRow = await a29Row(bindings.dubai.id)
  const touched = await fn({ submissionId: CD.submissionId })
  must('restore provider value', await patch(`/api/external-identifiers/${bindings.dubai.id}`, { externalValue: valueBefore }), 200)
  const restored71 = await fn({ submissionId: CD.submissionId })
  const r = (o: any) => o.value.result
  check(
    'T071',
    'Same input and package yields byte-identical output',
    r1Same && edited.ok && touched.ok && restored71.ok && conformantFn.ok &&
      r(edited).sourceBindingSha256 !== r(conformantFn).sourceBindingSha256 && r(edited).identity.mappingIdentitySha256 !== r(conformantFn).identity.mappingIdentitySha256 && r(edited).outputSha256 !== r(conformantFn).outputSha256 &&
      fingerprint(touched) === fingerprint(edited) && restoredSame(editedRow, touchedRow) && JSON.stringify(editedRow) !== JSON.stringify(touchedRow) && fingerprint(restored71) === fingerprint(conformantFn) && restoredSame(rowBefore71, await a29Row(bindings.dubai.id)),
    `two evaluations in one snapshot and two in separate snapshots give identical bytes, binding digest and identity; the provider value edited through A2.9 (test data) changes the binding digest, the output digest and the identity; a round trip back to the same value (only the row's timestamp moved) changes none of them; restored, the row equals its original (but for its timestamp) and the mapping is identical to the first`,
  )
  const flippedOut = Buffer.from(CD_BYTES)
  flippedOut[40] ^= 0x01
  check(
    'T072',
    'Output SHA-256 computed over emitted bytes',
    sha256Of(CD_BYTES) === conformant.body.outputSha256 && CD_BYTES.length === conformant.body.outputByteLength && conformant.body.identity.outputSha256 === conformant.body.outputSha256 &&
      sha256Of(flippedOut) !== conformant.body.outputSha256 && !validateMappedBytes(flippedOut, SYNTHETIC_PACKAGE).ok && !identityMatches(conformant.body.identity, conformant.body.identity, flippedOut),
    `outputSha256 ${String(conformant.body.outputSha256).slice(0, 12)}… and outputByteLength ${conformant.body.outputByteLength} are computed over exactly the emitted bytes; one flipped byte changes the digest, the checker refuses it, and the A9.5 comparison refuses it`,
  )
  const conformantBodies = () => mappingBodies.filter((b) => b.status === 200 && b.body?.verdict === 'SYNTHETIC_CONFORMANT')
  check(
    'T073',
    'SYNTHETIC_CONFORMANT only in fixture mode',
    conformantBodies().length >= 5 && conformantBodies().every((b) => b.body.mode === SYN && b.body.routeType === DUBAI_ROUTE && b.body.identity?.mode === SYN) &&
      mappingBodies.filter((b) => b.status === 200 && b.body?.mode === EXT).every((b) => b.body.verdict !== 'SYNTHETIC_CONFORMANT'),
    `${conformantBodies().length} conformant answers so far, every one in SYNTHETIC_FIXTURE mode on the Dubai route; no EXTERNAL_SCHEMA answer is conformant`,
  )
  // R3 — through A2.9 (test data): a control character in the provider value; then pure characters and escaping.
  must('control character', await patch(`/api/external-identifiers/${bindings.dubai.id}`, { externalValue: `${valueBefore}\u0001X` }), 200)
  const t074Api = await map({ submissionId: CD.submissionId })
  must('restore provider value', await patch(`/api/external-identifiers/${bindings.dubai.id}`, { externalValue: valueBefore }), 200)
  const pureChar = (value: string) => (cdDecoded.ok ? mapFrozenClaim(factsFor(cdDecoded.value, value, bindings.payer.externalValue, cdSubmission), SYNTHETIC_PACKAGE) : null)
  const illegal = ['﻿X', 'A\u0001B', 'A￾B', 'A\uD800B'].map(pureChar)
  const escapedSource = `A & <b> "c" 'd' &amp; ${runToken}`
  const escaped = pureChar(escapedSource)
  const escapedLeaves = escaped?.ok ? validateMappedBytes(escaped.bytes, SYNTHETIC_PACKAGE) : null
  const badUtf8 = Buffer.concat([CD_BYTES.subarray(0, 60), Buffer.from([0xc3, 0x28]), CD_BYTES.subarray(60)])
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), CD_BYTES])
  check(
    'T074',
    'Malformed mapped structure is refused',
    is(t074Api, 'BLOCKED', ['SCHEMA_INVALID']) && same(t074Api.body.failures, [{ code: 'SCHEMA_INVALID', path: '/SyntheticClaim/provider/externalRef' }]) && !JSON.stringify(t074Api.body).includes(valueBefore) &&
      illegal.slice(1).every((m) => m !== null && !m.ok && same(m.failures, [{ code: 'SCHEMA_INVALID', path: '/SyntheticClaim/provider/externalRef' }])) &&
      escaped !== null && escaped.ok && escaped.bytes.toString('utf8').includes(`&amp; &lt;b&gt; &quot;c&quot; &apos;d&apos; &amp;amp; ${runToken}`) && escapedLeaves !== null && escapedLeaves.ok && escapedLeaves.leaves.includes(escapedSource) &&
      ['INVALID_UTF8', 'MALFORMED', 'ILLEGAL_CHAR'].includes((validateMappedBytes(badUtf8, SYNTHETIC_PACKAGE) as any).issue) && !validateMappedBytes(bom, SYNTHETIC_PACKAGE).ok,
    `a U+0001 in the provider value stored through A2.9 (test data, restored after): ${show(t074Api)}, the value never echoed; in the pure mapper U+0001, U+FFFE and a lone surrogate are SCHEMA_INVALID at the same path; & < > " ' and an already escaped &amp; are escaped once and read back as the exact source string; invalid UTF-8 and a byte-order mark in output copies are refused (${(validateMappedBytes(badUtf8, SYNTHETIC_PACKAGE) as any).issue}, ${(validateMappedBytes(bom, SYNTHETIC_PACKAGE) as any).issue})`,
  )
  const issueOf = (text: string) => {
    const v = validateMappedBytes(Buffer.from(text, 'utf8'), SYNTHETIC_PACKAGE)
    return v.ok ? 'OK' : `${v.issue} ${v.path}`
  }
  const encounterEl = `<encounterId>${cdHeader?.encounterId}</encounterId>`
  const claimEl = `<claimId>${cdHeader?.claimId}</claimId>`
  const t075 = issueOf(cdXml.replace(encounterEl, ''))
  check('T075', 'Missing required synthetic element refused', /^(MISSING|ORDER|UNEXPECTED) \/SyntheticClaim\/header/.test(t075), `the header without its Encounter id: ${t075}`)
  const t076 = issueOf(cdXml.replace(encounterEl, `${encounterEl}<memberId>X</memberId>`))
  check('T076', 'Unexpected synthetic element refused', /^UNEXPECTED \/SyntheticClaim\/header/.test(t076), `an extra element in the header: ${t076}`)
  const t077 = [issueOf(cdXml.replace(claimEl, `${claimEl}${claimEl}`)), issueOf(cdXml.replace('</provider>', '</provider><provider><externalRef>X</externalRef></provider>'))]
  check('T077', 'Duplicated synthetic element refused', t077.every((i) => /^(DUPLICATE|UNEXPECTED) /.test(i)), `a duplicated claim id: ${t077[0]}; a second provider group (a count off MAP-TABLE-1): ${t077[1]}`)
  const t078 = issueOf(cdXml.replace(`${claimEl}${encounterEl}`, `${encounterEl}${claimEl}`))
  check('T078', 'Wrong sort/ordering refused', /^(ORDER|UNEXPECTED|MISSING) \/SyntheticClaim\/header/.test(t078), `the claim and Encounter ids swapped: ${t078}`)
  const t079 = [issueOf(cdXml.replace(`xmlns="${SYNTHETIC_PACKAGE.namespace}"`, 'xmlns="urn:unknown"')), issueOf(cdXml.replace(` xmlns="${SYNTHETIC_PACKAGE.namespace}"`, ''))]
  check('T079', 'Unknown namespace rejected rather than guessed', t079.every((i) => i.startsWith('NAMESPACE /SyntheticClaim')), `another namespace: ${t079[0]}; no namespace: ${t079[1]}`)
  const sourceConformantInCode = /'SOURCE_CONFORMANT'/.test(committedCode(`${MODULE_DIR}/map.service.ts`) + committedCode(`${MODULE_DIR}/map.policy.ts`) + committedCode(`${MODULE_DIR}/map.mapper.ts`))
  check(
    'T080',
    'No SOURCE_CONFORMANT without approved package',
    !sourceConformantInCode && !allVerdicts().includes('SOURCE_CONFORMANT') && verdicts.includes('SOURCE_CONFORMANT') && externalRegistrySize() === 0 && same(r4Approved, [{ code: 'SCHEMA_MISSING', path: null }]) &&
      is(v1External[0], 'SOURCE_NOT_ESTABLISHED', ['SCHEMA_MISSING']),
    `SOURCE_CONFORMANT is a declared verdict that no code path returns: the external registry is empty, a V1 freeze answers [SCHEMA_MISSING] and the real V2 bindings with every system APPROVED give [SCHEMA_MISSING] only; none of the ${mappingBodies.length} answers says SOURCE_CONFORMANT`,
  )

  // ---------------------------------------------------------------- 09: privacy and no write (T081–T090)
  section('09 Privacy and no write: bounded answers without bytes or values, no patient, diagnosis, secret or network, no queue, no A5/A6/A7/A8 record, no audit on a GET')
  const answers200 = () => mappingBodies.filter((b) => b.status === 200)
  const bodyText = () => JSON.stringify(mappingBodies.map((b) => b.body))
  const cdBase64 = CD_BYTES.toString('base64')
  check(
    'T081',
    'No public response contains XML bytes',
    same([...RESULT_KEYS], PACKET.resultKeys) && same([...DUBAI_MAPPING_IDENTITY_KEYS], PACKET.identityKeys) && answers200().every((b) => same(Object.keys(b.body), PACKET.resultKeys)) &&
      answers200().every((b) => b.body.identity === null || same(Object.keys(b.body.identity), PACKET.identityKeys)) && !/<\?xml|<SyntheticClaim|&lt;SyntheticClaim/.test(bodyText()) && !bodyText().includes(cdBase64.slice(0, 40)) &&
      /res\.status\(200\)\.json\(outcome\.value\.result\)/.test(routeCode),
    `all ${answers200().length} successful answers carry exactly the ${RESULT_KEYS.length} result keys (and the ${DUBAI_MAPPING_IDENTITY_KEYS.length} identity keys when conformant); none of the ${mappingBodies.length} answers contains XML, the mapped bytes or their encoding — the route serializes the result only`,
  )
  // The server log of THIS run: the one the caller names (SBN_IT_SERVER_LOG) or the CI runner's (a fresh runner starts
  // the server into it for this job) is taken as given. backend/server.log is only a local fallback and counts only if it
  // was written during this run; an older file belongs to another server and proves nothing, so it is ignored.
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
  const everywhere = () => [bodyText(), state.printed.join('\n'), serverLogText()]
  const foundAnywhere = (values: string[]) => values.filter((v) => everywhere().some((text) => text.includes(v)))
  const personal = [patient.id, `${runId}-P`]
  const personalFound = foundAnywhere(personal).concat([...personal, '1990-01-01'].filter((v) => allXml.includes(v) || bodyText().includes(v)))
  const personalKeys = answers200().flatMap((b) => Object.keys(b.body)).filter((k) => /patient|member|policy|dateOfBirth|givenName|familyName|emirates|phone|email|address/i.test(k))
  check(
    'T082',
    'No patient name/member/policy value in logs',
    serverLogPath !== null && personalFound.length === 0 && personalKeys.length === 0,
    serverLogPath === null
      ? `the server log of this run was not found (SBN_IT_SERVER_LOG, the CI runner server.log, or a backend/server.log written during this run${staleLocalLog ? '; an older backend/server.log was ignored' : ''}), so its absence of patient values is unproven`
      : `the synthetic patient's id, family name and date of birth appear in none of the ${mappingBodies.length} answers, the mapped bytes, this output or the server log${personalFound.length ? ` — FOUND ${personalFound.join(', ')}` : ''}; no answer has a patient, member or policy key`,
  )
  const clinical = [`${runId} synthetic diagnosis`, CODE1, CODE2, PCODE, `${runId} clinician`]
  const clinicalFound = foundAnywhere(clinical)
  check(
    'T083',
    'No diagnosis or clinical narrative echoed',
    serverLogPath !== null && clinicalFound.length === 0 && answers200().every((b) => !Object.keys(b.body).some((k) => /diagnos|narrative|clinical|note/i.test(k))) && codeValues.every((v) => !allXml.includes(v)),
    `no diagnosis code value, display name or clinician name appears in any answer, mapping, this output or the server log${clinicalFound.length ? ` — FOUND ${clinicalFound.join(', ')}` : ''}; the mapping carries diagnosis ids only`,
  )
  const importSources = moduleProduction.files.flatMap((f) => importsOf(committedText(f)))
  const referencesFound = issuedReferences.flatMap((v) => [v, sha256Of(Buffer.from(v))]).filter((v) => everywhere().some((text) => text.includes(v)) || allXml.includes(v))
  check(
    'T084',
    'No secret or private key read',
    serverLogPath !== null && issuedReferences.length >= 15 && referencesFound.length === 0 && !importSources.some((s) => /vault|secret|kms|keyvault|credential|crypto-key/i.test(s)) &&
      !/getSecret|SecretClient|secretsmanager|KeyVault|process\.env|privateKey|credentialSecretReference|certificateSecretReference|endpointProfileReference/.test(moduleProduction.code),
    `${issuedReferences.length} credential, endpoint and evidence references issued to A9.1 (each also as its SHA-256) appear in no answer, mapping, output or server log; A9.4 imports no vault or secret module, reads no environment and names no credential, certificate or endpoint field`,
  )
  const nonLocal = connectionHosts.filter((h) => !isLoopback(h))
  check(
    'T085',
    'No outbound network request occurs',
    !importSources.some((s) => /^node:(http|https|net|tls|dgram|dns|child_process|fs)$|^(http|https|net|tls|dns)$|axios|undici|^got$|node-fetch|soap|wsdl/i.test(s)) && !/\bfetch\(|XMLHttpRequest|WebSocket|lookup\(/.test(moduleProduction.code) &&
      connectionHosts.length > 0 && nonLocal.length === 0,
    `A9.4 imports ${new Set(importSources).size} modules, none a network, HTTP-client, SOAP, DNS, file or process module, and calls no fetch; this process opened ${connectionHosts.length} connection(s), every one to a loopback host${nonLocal.length ? ` — NON-LOCAL: ${[...new Set(nonLocal)].join(', ')}` : ''}`,
  )
  const queueTables = (await dbTables()).filter((t) => /outbox|queue|job|message|transmission|retry|dispatch/i.test(t) && !mainTables.has(t))
  check(
    'T086',
    'No transport retry or queue registered',
    // `.emit(` is an event emission; the mapper's own XML element writer is a plain function named emit, called bare.
    queueTables.length === 0 && !/outbox|queue|enqueue|publish|\.emit\(|EventEmitter|bullmq|amqp|kafka|sqs|retry|setTimeout|setInterval|backoff/i.test(moduleProduction.code),
    'no outbox, queue, job, retry or transmission table outside main\'s migrations; A9.4 code schedules, retries, enqueues, publishes or emits nothing',
  )
  const ownerTablesNow = await tableDigest(Object.keys(ownerTablesAtStart))
  const changedOwner = (pattern: RegExp) => Object.keys(ownerTablesAtStart).filter((t) => pattern.test(t) && ownerTablesNow[t] !== ownerTablesAtStart[t])
  const eligibilityTables = Object.keys(ownerTablesAtStart).filter((t) => /eligib/.test(t))
  const authorizationTables = Object.keys(ownerTablesAtStart).filter((t) => /authoriz/.test(t))
  check(
    'T087',
    'No A5.2 eligibility record created',
    eligibilityTables.length >= 1 && changedOwner(/eligib/).length === 0 && !/eligib/i.test(moduleProduction.code),
    `the ${eligibilityTables.length} eligibility table(s) (${eligibilityTables.join(', ')}) are byte-identical to before this run; A9.4 names no eligibility record`,
  )
  check(
    'T088',
    'No A5.3 authorization version created',
    authorizationTables.length >= 1 && changedOwner(/authoriz/).length === 0 && !/priorAuthoriz|prior_authoriz|authorization-version/i.test(moduleProduction.code),
    `the ${authorizationTables.length} authorization table(s) are byte-identical to before this run; A9.4 names no authorization record`,
  )
  const everyTableDigest = async () => tableDigest((await allTables()).filter((t) => t !== 'session'))
  const auditCount = async () => (await prisma.$queryRawUnsafe<{ n: number }[]>('SELECT count(*)::int AS n FROM audit_events'))[0].n
  const mixedReads = async () => {
    for (const r of [
      { submissionId: CD.submissionId }, { submissionId: CD.submissionId, mode: EXT }, { submissionId: CD.submissionId, environment: 'PRODUCTION' }, { submissionId: CD.submissionId, routeType: SYNTHETIC_ROUTE, environment: 'SYNTHETIC' },
      { submissionId: W.submissionId }, { submissionId: CSU.submissionId }, { submissionId: CAZ.submissionId }, { submissionId: CPC.submissionId }, { submissionId: CX2 }, { submissionId: MISSING }, { submissionId: CD.submissionId, mode: 'NOPE' },
    ])
      await map(r)
  }
  const auditBefore = await auditCount()
  const everyBefore = await everyTableDigest()
  await mixedReads()
  const everyAfter = await everyTableDigest()
  const changedByReads = Object.keys({ ...everyBefore, ...everyAfter }).filter((t) => everyBefore[t] !== everyAfter[t])
  const laterOwnerChanged = changedOwner(/^(revenue|evidence|denial|appeal|recovery|case|escalat|remediat|resolution|intake|closure|work_item|triage)/)
  check(
    'T089',
    'No A6/A7/A8 business record changed',
    // A write is a model delegate call (tx.model.update(…)); createHash(…).update(…) feeds a digest and writes nothing.
    changedByReads.length === 0 && laterOwnerChanged.length === 0 && (await frozenRowOf(CD.submissionId)).length > 0 && !/\.\w+\.(create|update|upsert|delete)(Many)?\(|\$executeRaw|INSERT |UPDATE |DELETE /.test(moduleProduction.code),
    `11 mapping GETs (conformant, external, production, synthetic route, V2, suspended, Abu Dhabi, profile-changed, corrected, missing, invalid) left all ${Object.keys(everyAfter).length} tables byte-identical (every A6 freeze, manifest, lifecycle and correction row included)${changedByReads.length ? ` — CHANGED: ${changedByReads.join(', ')}` : ''}; every A7 and A8 table is as before this run; A9.4 code writes nothing`,
  )
  check(
    'T090',
    'No business activity record on pure GET',
    (await auditCount()) === auditBefore && !changedByReads.includes('audit_events') && !/recordAuditEvent|audit|journal|activityLog/i.test(moduleProduction.code) && (await triggerCount()) === triggersAtStart && (await columnDigest()) === columnsAtStart,
    `the audit table (${auditBefore} rows) is unchanged by those GETs; A9.4 records no audit, journal or activity; the ${triggersAtStart} triggers and the column set equal the start (T009)`,
  )

  // ---------------------------------------------------------------- 10: snapshot, concurrency and environment (T091–T100)
  section('10 Snapshot and concurrency: one READ ONLY snapshot, a suspension during a snapshot, fingerprint mismatch, a concurrent correction, 100 replays, locale, time zone, a fresh process, owner facts unavailable')
  const snapshotFacts = await withReadSnapshot(undefined, async (tx) => ({
    iso: ((await tx.$queryRawUnsafe('SHOW transaction_isolation')) as any[])[0]?.transaction_isolation,
    ro: ((await tx.$queryRawUnsafe('SHOW transaction_read_only')) as any[])[0]?.transaction_read_only,
    at: ((await tx.$queryRawUnsafe(`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`)) as any[])[0]?.at,
    mapped: await prepareDubaiMappingOf(reqOf({ submissionId: CD.submissionId }), tx),
  }))
  let writeError = ''
  try {
    await withReadSnapshot(undefined, async (tx) => tx.$executeRawUnsafe('UPDATE claim_freezes SET id = id WHERE false'))
  } catch (e) {
    writeError = String((e as Error).message ?? e)
  }
  check(
    'T091',
    'All reads share one consistent snapshot',
    /return withReadSnapshot\(undefined, \(tx\) => prepareDubaiMappingOf\(request, tx\)\)/.test(serviceCode) && snapshotFacts.iso === 'repeatable read' && snapshotFacts.ro === 'on' && /read-only transaction/.test(writeError) &&
      snapshotFacts.mapped.ok && snapshotFacts.mapped.value.result.evaluatedAt === snapshotFacts.at && /readRouteCandidate\(header\.facilityId, routeType, environment, tx\)/.test(serviceCode),
    `the HTTP mapping runs in one withReadSnapshot: isolation ${snapshotFacts.iso}, read only ${snapshotFacts.ro}; a write inside it fails; A6.7, CRG, A6.8, A2.9 and A9.2 read on that one transaction and evaluatedAt is its timestamp (${snapshotFacts.at})`,
  )
  const qBefore = await map({ submissionId: CQ.submissionId })
  let release: () => void = () => {}
  const released = new Promise<void>((resolvePromise) => (release = resolvePromise))
  let first: () => void = () => {}
  const firstDone = new Promise<void>((resolvePromise) => (first = resolvePromise))
  const inSnapshot = withReadSnapshot(undefined, async (tx) => {
    const a = await prepareDubaiMappingOf(reqOf({ submissionId: CQ.submissionId }), tx)
    first()
    await released
    const b = await prepareDubaiMappingOf(reqOf({ submissionId: CQ.submissionId }), tx)
    return [a, b]
  }, { timeoutMs: 60_000 })
  await firstDone
  const suspendedQ = await suspend(FQ, VQ.versionId, suspension(lastEventOf(VQ), 'SECURITY_CONCERN'))
  release()
  const [snapA, snapB] = await inSnapshot
  const qAfter = await map({ submissionId: CQ.submissionId })
  check(
    'T092',
    'Profile suspension between reads cannot mix facts',
    is(qBefore, 'SYNTHETIC_CONFORMANT', []) && suspendedQ.status === 201 && fingerprint(snapA) === fingerprint(snapB) && snapA.ok && snapA.value.result.verdict === 'SYNTHETIC_CONFORMANT' &&
      is(qAfter, 'BLOCKED', ['PROFILE_UNUSABLE']) && qAfter.body.routeProfileVersionId === VQ.versionId && qAfter.body.identity === null,
    `FQ's freeze read ${show(qBefore)}; inside one snapshot it was mapped, A9.1 suspended FQ's configuration and committed (${suspendedQ.status}), and the same snapshot mapped it again identically (no mixed facts); the next snapshot answers ${show(qAfter)}`,
  )
  const accepted = conformant.body.identity as DubaiMappingIdentity
  const withField = (field: keyof DubaiMappingIdentity, value: unknown) => {
    const { mappingIdentitySha256: _drop, ...rest } = { ...accepted, [field]: value } as DubaiMappingIdentity
    return { ...rest, mappingIdentitySha256: mappingIdentitySha256Of(rest) } as DubaiMappingIdentity
  }
  const productionIdentity = fdProduction.body.identity as DubaiMappingIdentity
  check(
    'T093',
    'Route-fingerprint mismatch refused',
    identityMatches(accepted, accepted, CD_BYTES) && !identityMatches(accepted, withField('routeFingerprintSha256', 'f'.repeat(64)), CD_BYTES) && !identityMatches(accepted, productionIdentity, CD_BYTES) &&
      is(pcMap, 'BLOCKED', ['SCOPE_MISMATCH']) && is(qAfter, 'BLOCKED', ['PROFILE_UNUSABLE']),
    `the documented comparison accepts the identity against itself and refuses it with another route fingerprint, and against the PRODUCTION configuration's identity; a configuration bound to another regulatory profile is SCOPE_MISMATCH (T039) and a suspended one PROFILE_UNUSABLE (T092)`,
  )
  const cx2Row = await frozenRowOf(CX2)
  const cx2First = await fn({ submissionId: CX2 })
  const racing = Promise.all(Array.from({ length: 6 }, () => map({ submissionId: CX2 })))
  const CX3c = await corrected(CX2c)
  const raceReads = await racing
  const cx3Map = await map({ submissionId: CX3c.submissionId })
  check(
    'T094',
    'Concurrent A6 correction does not rewrite freeze',
    cx2First.ok && raceReads.every((o) => is(o, 'SYNTHETIC_CONFORMANT', []) && o.body.identity?.mappingIdentitySha256 === r(cx2First).identity.mappingIdentitySha256 && o.body.outputSha256 === r(cx2First).outputSha256) &&
      (await frozenRowOf(CX2)) === cx2Row && is(cx3Map, 'SYNTHETIC_CONFORMANT', []) && cx3Map.body.submissionId === CX3c.submissionId && cx3Map.body.identity.mappingIdentitySha256 !== r(cx2First).identity.mappingIdentitySha256,
    `6 HTTP mappings of the corrected freeze raced an A6.9 revoke, re-approval, freeze and correction link of the same Claim: every one returned the same bytes and identity; the freeze row is byte-identical afterwards; the new correction maps separately (${show(cx3Map)})`,
  )
  const replays: Awaited<ReturnType<typeof fn>>[] = []
  for (let i = 0; i < 100; i += 1) replays.push(await fn({ submissionId: CD.submissionId }))
  must('reactivate second payer binding', await patch(`/api/external-identifiers/${second.id}`, { sourceSystem: SYNTHETIC_BINDING_SOURCE }), 200)
  const ambiguousReplays: Awaited<ReturnType<typeof fn>>[] = []
  for (let i = 0; i < 20; i += 1) ambiguousReplays.push(await fn({ submissionId: CD.submissionId }))
  const liveRows = (await rowsNow()).filter((b) => b.payerId === payer.id)
  const pureOrders = [liveRows, [...liveRows].reverse()].map((rows) => resolveSyntheticBinding(rows, 'PAYER', payer.id))
  must('retire second payer binding', await patch(`/api/external-identifiers/${second.id}`, { sourceSystem: RETIRED }), 200)
  const ambiguousShape = (o: any) => o.ok && o.value.result.verdict === 'BLOCKED' && same(o.value.result.failures, [{ code: 'AMBIGUOUS_MAPPING', path: '/SyntheticClaim/payer/externalRef' }]) && o.value.outputBytes === null && o.value.result.identity === null && o.value.result.sourceBindingSha256 === null
  check(
    'T095',
    '100 deterministic replay outputs equal',
    replays.every((o) => fingerprint(o) === fingerprint(conformantFn)) && ambiguousReplays.every(ambiguousShape) && liveRows.length === 2 && pureOrders.every((a) => !a.ok && a.failure.code === 'AMBIGUOUS_MAPPING') &&
      stable(ambiguousReplays[0].ok && ambiguousReplays[0].value.result) === stable(ambiguousReplays[19].ok && ambiguousReplays[19].value.result),
    `100 replays of the conformant mapping gave one byte sequence, one binding digest and one identity; with two payer rows live, 20 replays each gave the same AMBIGUOUS_MAPPING with no output, identity or digest, and the pure resolver gives it for A2.9's row order and the reverse`,
  )
  check(
    'T096',
    'No locale-dependent sort/number transform',
    !/localeCompare|Intl\.|toLocale|toUpperCase\(\)|toLowerCase\(\)\.localeCompare/.test(moduleProduction.code.replace(/\.toLowerCase\(\)/g, '')) && !/\bNumber\(|parseFloat|toFixed/.test(amountCode) && cdXml.includes(`<quantity>${firstQuantity}</quantity>`),
    'A9.4 sorts only by the fixed failure order and code-unit key order, uses no locale comparison, Intl formatting or numeric conversion of amounts; frozen strings are emitted as they are',
  )
  const freshMap = (req: Req, env: Record<string, string> = {}) => {
    const code = [
      `const { prepareDubaiMapping } = await import(${JSON.stringify(pathToFileURL(resolve('src/modules/dubai-claim-mapping/map.service.ts')).href)})`,
      `const { prisma } = await import(${JSON.stringify(pathToFileURL(resolve('src/shared/database/prisma.ts')).href)})`,
      `const out = await prepareDubaiMapping(${JSON.stringify(reqOf(req))})`,
      'const o = Intl.DateTimeFormat().resolvedOptions()',
      "console.log('FRESH ' + JSON.stringify({ locale: o.locale, timeZone: o.timeZone, ok: out.ok, result: out.ok ? out.value.result : { code: out.code }, bytes: out.ok && out.value.outputBytes ? out.value.outputBytes.toString('base64') : null }))",
      'await prisma.$disconnect()',
    ].join('\n')
    const out = spawnSync(process.execPath, ['--env-file=.env', '--input-type=module', '-e', code], { encoding: 'utf8', cwd: process.cwd(), env: childEnv(env), maxBuffer: 16 * 1024 * 1024 })
    const line = `${out.stdout ?? ''}`.split(/\r?\n/).find((l) => l.startsWith('FRESH '))
    return line ? JSON.parse(line.slice(6)) : { error: `${out.stderr ?? ''}`.slice(0, 200) }
  }
  const arabic = freshMap({ submissionId: CD.submissionId }, { LANG: 'ar_AE.UTF-8', LC_ALL: 'ar_AE.UTF-8', LANGUAGE: 'ar_AE' })
  check(
    'T097',
    'Arabic locale yields equivalent mapping',
    arabic.ok === true && arabic.bytes === cdBase64 && stable(arabic.result) === stable(conformant.body),
    `a fresh process started with the locale ar-AE (Intl reports ${arabic.locale ?? 'NONE'}) produced the identical ${CD_BYTES.length} bytes and an answer identical to the server's on every field but evaluatedAt`,
  )
  const zones = ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Asia/Dubai'].map((TZ) => ({ TZ, out: freshMap({ submissionId: CD.submissionId }, { TZ }) }))
  check(
    'T098',
    'UTC date-only parsing is deterministic',
    zones.every((z) => z.out.ok === true && z.out.bytes === cdBase64) && !/new Date\(|Date\.parse|Date\.UTC|getTimezoneOffset|getDate\(|getHours\(/.test(moduleProduction.code) && cdXml.includes(`<serviceDate>${SERVICE_DATE}</serviceDate>`),
    `fresh processes in UTC+14, UTC−11 and Dubai time (${zones.map((z) => z.out.timeZone ?? 'NONE').join(', ')}) produced identical bytes; the service date is the frozen date-only string and A9.4 constructs no Date`,
  )
  must('control character', await patch(`/api/external-identifiers/${bindings.dubai.id}`, { externalValue: `${valueBefore}\u0001X` }), 200)
  const malformedHttp = await map({ submissionId: CD.submissionId })
  const malformedFresh = freshMap({ submissionId: CD.submissionId })
  must('restore provider value', await patch(`/api/external-identifiers/${bindings.dubai.id}`, { externalValue: valueBefore }), 200)
  const restoredFresh = freshMap({ submissionId: CD.submissionId })
  const stateless = !/^(let|var) /m.test(moduleProduction.code) && !/new (Weak)?Map\(|new Set\(|cache|memo/i.test(moduleProduction.code.replace(/new Map\(rows\.map|new Map\(\)/g, ''))
  check(
    'T099',
    'Malformed source remains refused after restart',
    is(malformedHttp, 'BLOCKED', ['SCHEMA_INVALID']) && malformedFresh.ok === true && stable(malformedFresh.result) === stable(malformedHttp.body) && restoredFresh.ok === true && restoredFresh.bytes === cdBase64 && stateless,
    `with a control character stored in the provider binding the server answered ${show(malformedHttp)} and a cold-started process answered identically; restored, a cold start maps the original bytes again; A9.4 keeps no module-level state, cache or memo`,
  )
  // Owner facts unavailable: each owner read of one mapping fails in turn (a transaction whose Nth call throws). Every
  // cut-off must end in an error or a refusal — never in a verdict built without that fact.
  const failingTx = (tx: DbClient, failAt: number) => {
    let calls = 0
    const wrap = (target: any): any =>
      new Proxy(target, {
        get(t, prop, receiver) {
          const value = Reflect.get(t, prop, receiver)
          if (typeof value === 'function') return (...args: unknown[]) => {
            if (calls++ === failAt) throw new Error('OWNER_FACT_UNAVAILABLE')
            return value.apply(t, args)
          }
          return value !== null && typeof value === 'object' ? wrap(value) : value
        },
      })
    return { tx: wrap(tx) as DbClient, calls: () => calls }
  }
  const counted = await withReadSnapshot(undefined, async (tx) => {
    const probe = failingTx(tx, -1)
    const outcome = await prepareDubaiMappingDetailOf(reqOf({ submissionId: CD.submissionId }), probe.tx)
    return { calls: probe.calls(), ok: outcome.ok }
  })
  const cutOffs: string[] = []
  for (let failAt = 0; failAt < counted.calls; failAt += 1) {
    const outcome = await withReadSnapshot(undefined, async (tx) => {
      try {
        const o = await prepareDubaiMappingDetailOf(reqOf({ submissionId: CD.submissionId }), failingTx(tx, failAt).tx)
        return o.ok ? `VERDICT ${o.value.result.verdict}` : `REFUSED ${(o as any).code}`
      } catch (e) {
        return /OWNER_FACT_UNAVAILABLE/.test(String((e as Error)?.message ?? e)) ? 'ERROR' : `OTHER ${String((e as Error)?.message ?? e).slice(0, 40)}`
      }
    })
    cutOffs.push(outcome)
  }
  check(
    'T100',
    'No silent fallback when owner facts unavailable',
    counted.ok && counted.calls >= 8 && cutOffs.length === counted.calls && cutOffs.every((o) => o === 'ERROR' || o.startsWith('REFUSED')),
    `one mapping makes ${counted.calls} owner calls; failing each in turn ended ${cutOffs.filter((o) => o === 'ERROR').length} time(s) in an error and ${cutOffs.filter((o) => o.startsWith('REFUSED')).length} in a refusal${cutOffs.some((o) => o.startsWith('VERDICT') || o.startsWith('OTHER')) ? ` — VERDICT OR OTHER: ${cutOffs.filter((o) => o.startsWith('VERDICT') || o.startsWith('OTHER')).join(', ')}` : ''}; never a verdict without the fact`,
  )

  // ---------------------------------------------------------------- 11: forward gates (T101–T110)
  section('11 Forward gates: the bounded A9.5 identity, no transport right, inbound status, retry or remittance, A9.3 distinct, no HIE, no guessed DHPO schema, no certification claimed')
  const recomputedIdentity = sha256Of(Buffer.from(JSON.stringify(PACKET.identityKeys.slice(0, -1).map((k) => (accepted as Record<string, unknown>)[k])), 'utf8'))
  const identityTexts = conformantBodies().map((b) => JSON.stringify(b.body.identity))
  check(
    'T101',
    'A9.5 receives only bounded proposed mapping identity',
    same([...DUBAI_MAPPING_IDENTITY_KEYS], PACKET.identityKeys) && recomputedIdentity === accepted.mappingIdentitySha256 && accepted.contractVersion === DUBAI_MAP_CONTRACT && accepted.mappingTableVersion === MAPPING_TABLE_VERSION &&
      Object.values(accepted).every((v) => typeof v === 'number' || (typeof v === 'string' && v.length <= 64)) && identityTexts.every((t) => !t.includes('<') && !t.includes(cdBase64.slice(0, 24))) &&
      mappingBodies.filter((b) => b.status === 200 && b.body?.verdict !== 'SYNTHETIC_CONFORMANT').every((b) => b.body.identity === null),
    `the identity has exactly the ${DUBAI_MAPPING_IDENTITY_KEYS.length} D15 keys in order; its mappingIdentitySha256 recomputed here independently equals the service's; every value is an id, a literal, a digest or the byte length — no bytes; every non-conformant answer carries no identity`,
  )
  check(
    'T102',
    'A9.5 must independently recheck release authority',
    !PACKET.identityKeys.some((k) => /approv|authori[sz]|release|permission|reviewer/i.test(k)) && registerFlat.includes('and recheck release authority independently. The identity carries no bytes.') &&
      mappingBodies.every((b) => b.status !== 200 || b.body.transportAuthorized === false) && !/reviewerUserId|releaseAuthority/.test(moduleProduction.code) &&
      // The approval id is read exactly once: as A6.7's package-seal input (D3 step 3), never as an authority.
      (moduleProduction.code.match(/approvalDecisionId/g) ?? []).length === 1 && /packageSealSha256\([^)]*approvalReviewEventId: submission\.approvalDecisionId,/.test(moduleProduction.code) &&
      !PACKET.resultKeys.some((k) => /approv|reviewer|release/i.test(k)) && conformantBodies().every((b) => !/approv|reviewer/i.test(JSON.stringify(b.body.identity))),
    'the identity carries no approval, authority, release or reviewer field, so A9.5 cannot inherit one; the register binds A9.5 to recheck release authority independently; A9.4 reads the approval id only once, as an input to the A6.7 package seal it recomputes (D3 step 3), and never reads a reviewer or release authority',
  )
  const writeProbes = await Promise.all(['POST', 'PUT', 'PATCH', 'DELETE'].map((m) => rawHttp(m, pathOf({ submissionId: CD.submissionId }), { Cookie: admin.cookie, 'Content-Type': 'application/json' }, '{}')))
  check(
    'T103',
    'A9.6 does not receive transport rights from A9.4',
    writeProbes.every((p) => p.status === 404 || p.status === 405) && (routeCode.match(/dubaiClaimMappingRouter\.(get|post|put|patch|delete|all|use)\(/g) ?? []).length === 1 &&
      !PACKET.resultKeys.some((k) => /endpoint|credential|certificate|url|host|transport(?!Authorized)|send/i.test(k)) && answers200().every((b) => b.body.transportAuthorized === false && b.body.externalReady === false),
    `POST, PUT, PATCH and DELETE on the mapping path answered ${writeProbes.map((p) => p.status).join('/')}; the router has exactly one GET; no answer has an endpoint, credential or transport field and every one is transportAuthorized false`,
  )
  const inboundProbes = await Promise.all(['acknowledgements', 'status', 'responses', 'verdicts'].map((p) => post(`${pathOf({ submissionId: CD.submissionId })}/${p}`, { verdict: 'SOURCE_CONFORMANT' })))
  check(
    'T104',
    'A9.7 inbound status cannot be forged here',
    inboundProbes.every((p) => p.status === 404) && same([...verdicts], PACKET.verdicts) && same([...failureCodes], PACKET.failures) && !/acknowledg|inbound|webhook|callback|remittance|adjudicat/i.test(moduleProduction.code),
    `inbound acknowledgement, status, response and verdict writes answered ${inboundProbes.map((p) => p.status).join('/')}; the verdict and failure vocabularies are exactly the packet's and A9.4 has no inbound, acknowledgement or callback code`,
  )
  check(
    'T105',
    'A9.8 retry identity never created here',
    queueTables.length === 0 && !PACKET.identityKeys.some((k) => /attempt|retry|idempot|sequence|nonce/i.test(k)) && !/attempt|retry|idempot|nonce/i.test(moduleProduction.code),
    'no retry or attempt table exists outside main (T086); the identity has no attempt, retry or idempotency key, and A9.4 code names none',
  )
  const remittanceTables = (await dbTables()).filter((t) => /remittance|payment_advice|settlement/i.test(t) && !mainTables.has(t))
  check(
    'T106',
    'A9.9 remittance records never generated here',
    remittanceTables.length === 0 && same([...messageFamilies], ['CLAIM_SUBMISSION']) && !/remittance|settlement|payment/i.test(moduleProduction.code),
    'no remittance table outside main; CLAIM_SUBMISSION is the only message family; A9.4 code names no remittance, settlement or payment',
  )
  check(
    'T107',
    'A9.3 eligibility intent remains distinct',
    a9Owners.changed.length === 0 && !importSources.some((s) => /exchange-intent/.test(s)) && !/eligib|priorAuthoriz|exchangeIntent/i.test(moduleProduction.code) && changedOwner(/eligib|authoriz/).length === 0,
    'the A9.3 module is byte-identical to main and A9.4 neither imports nor names it, nor any eligibility or authorization record (T087, T088)',
  )
  check(
    'T108',
    'Claims exchange and clinical HIE remain separate',
    !/\bhie\b|fhir|hl7|nabidh|malaffi|riayati|clinical[-_ ]?document|observation/i.test(moduleProduction.code) && ![...elementNames].some((n) => /observation|note|narrative|vital|clinical/i.test(n)),
    'A9.4 names no HIE, FHIR, HL7, NABIDH, Malaffi or Riayati module and maps no observation, note or narrative: claims exchange only',
  )
  const branchFiles = committedFiles('.')
  check(
    'T109',
    'No real DHPO schema or WSDL guessed',
    !/dhpo|eclaimlink|wsdl|soap|\bxsd\b|UploadTransaction|DownloadTransaction|eclaim\.dha/i.test(moduleProduction.code.replace(/'DUBAI_DHPO_ECLAIMLINK'/g, '')) && SYNTHETIC_PACKAGE.namespace.startsWith('urn:sbn:synthetic:') &&
      !branchFiles.some((p) => /\.(xsd|wsdl)$/i.test(p)) && fixturesNow.every((p) => p.startsWith(`${FIXTURE_DIR}/`)),
    `A9.4 names no DHPO or eClaimLink schema, WSDL, SOAP method or host beyond A9.1's route literal; its only namespace is synthetic; the repository holds no .xsd or .wsdl file; the ${fixturesNow.length} fixtures live under ${FIXTURE_DIR}`,
  )
  check(
    'T110',
    'No production success certification claimed',
    registerFlat.includes('`SYNTHETIC_CONFORMANT` is not regulatory conformance, registration, licence, payer receipt or permission to send.') && is(fdProduction, 'SYNTHETIC_CONFORMANT', []) &&
      fdProduction.body.externalReady === false && fdProduction.body.transportAuthorized === false && !PACKET.resultKeys.some((k) => /certif|production|live/i.test(k)),
    'even a PRODUCTION configuration only yields SYNTHETIC_CONFORMANT with externalReady and transportAuthorized false; the register states that this is not regulatory conformance, registration, licence, payer receipt or permission to send',
  )

  // ---------------------------------------------------------------- 12: build and regression (T111–T120)
  section('12 Build and regression: unit tests, typecheck, executed frontend lint and build, migration parity, then A9.3 invoked (nesting A9.2 -> A9.1 -> A8.10 -> … -> A1, CRG-01B -> CRG-01A), one chain, never in parallel')
  const unitAll = run('npm run test:unit')
  const unitOwn = run(`node --test ${UNIT_TESTS.map((file) => file.replace('backend/', '')).join(' ')}`)
  check(
    'T111',
    'Backend unit tests pass',
    unitAll.ok && /ℹ fail 0/.test(unitAll.output) && unitOwn.ok && /ℹ fail 0/.test(unitOwn.output) && /ℹ pass \d+/.test(unitOwn.output),
    `backend unit suite: ${(unitAll.output.match(/ℹ pass \d+/) ?? ['no count'])[0]}, ${(unitAll.output.match(/ℹ fail \d+/) ?? ['no count'])[0]}; the three A9.4 unit files: ${(unitOwn.output.match(/ℹ pass \d+/) ?? ['no count'])[0]}, ${(unitOwn.output.match(/ℹ fail \d+/) ?? ['no count'])[0]}`,
  )
  const typecheck = run('npm run typecheck')
  check('T112', 'TypeScript typecheck passes', typecheck.ok, `backend typecheck (tsc) ${typecheck.ok ? 'clean' : 'FAILED'}, including the A9.4 module and this harness`)
  const sinceA93 = gitArgs(['diff', '--name-only', `${A93_MERGE}...HEAD`]).split(/\r?\n/).filter(Boolean)
  const frontendSource = sinceA93.filter((p) => p.startsWith('frontend/') && p !== 'frontend/package.json')
  const dependencyFiles = sinceA93.filter((p) => p === 'frontend/package.json' || /(^|\/)(package-lock\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml)$/.test(p))
  const lintLog = `a94-frontend-lint-${runId}.log`
  const buildLog = `a94-frontend-build-${runId}.log`
  const lint = run('npm run lint --prefix ../frontend')
  writeFileSync(lintLog, `$ npm run lint --prefix ../frontend\nexit ${lint.status}\n${lint.output}`)
  check(
    'T113',
    'Frontend lint passes if frontend touched',
    lint.ok && frontendSource.length === 0,
    `executed \`npm run lint --prefix ../frontend\` (oxlint): exit ${lint.status}; full output in backend/${lintLog} (SHA-256 in T126); ${frontendSource.length} frontend source path(s) changed since the A9.3 merge ${A93_MERGE.slice(0, 7)}`,
  )
  const build = run('npm run build --prefix ../frontend')
  writeFileSync(buildLog, `$ npm run build --prefix ../frontend\nexit ${build.status}\n${build.output}`)
  check(
    'T114',
    'Frontend build passes if frontend touched',
    build.ok && /built in [\dms.]+/.test(build.output) && dependencyFiles.length === 0,
    `executed \`npm run build --prefix ../frontend\` (tsc -b && vite build): exit ${build.status}, ${(build.output.match(/built in [\dms.]+/) ?? ['no "built in" line'])[0]}; full output in backend/${buildLog}; ${dependencyFiles.length} dependency or lockfile path(s) changed since ${A93_MERGE.slice(0, 7)} (backend/package.json gains only its one script, T007)`,
  )
  const statusNow = run('npm run db:status')
  const replay = run('npm run db:verify:replay')
  const appliedCount = Number((replay.output.match(/(\d+) migrations applied cleanly/) ?? [])[1] ?? -1)
  check(
    'T115',
    'Migration status/hash parity retained',
    statusNow.ok && /Database schema is up to date/.test(statusNow.output) && checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length && replay.ok && appliedCount === headMigrationDirs.length && same(headMigrationDirs, mainMigrationDirs),
    `the working database is up to date (never reset) and each of its ${appliedChecksums.length} applied migrations carries the checksum of its committed file; ${appliedCount} of ${headMigrationDirs.length} committed migrations (exactly main's) replayed cleanly into an empty scratch database`,
  )
  // The partial role's last use: removed now, because the nested suites each require that no SYNTHETIC_ role exists.
  await removeSyntheticRoles()
  // Any other SYNTHETIC_ role still present (another suite's leftover) would fail those nested checks; name it so the
  // nested failure can be traced to its owner. This suite never deletes another suite's role.
  const foreignSyntheticRoles = (await prisma.role.findMany({ where: { code: { startsWith: 'SYNTHETIC_' } }, select: { code: true, createdAt: true } })).map((r) => `${r.code} (created ${r.createdAt.toISOString()})`)
  progress(foreignSyntheticRoles.length === 0 ? 'no SYNTHETIC_ role exists before the nested chain' : `SYNTHETIC_ role(s) left by another suite before the nested chain: ${foreignSyntheticRoles.join(', ')}`)
  await apiReady('the A9.3 and backward regression chain')
  const a93Chain = run(`npm run ${A93_SCRIPT}`)
  const a93Log = `a94-nested-a93-${runId}.log`
  writeFileSync(a93Log, a93Chain.output)
  await waitFor(databaseUp, 90_000)
  await apiReady('the checks after the regression chain')
  const a93Rows = suiteLines(a93Chain.output, 'A9.3')
  const a93Failing = a93Rows.filter((row) => row.verdict === 'FAIL').map((row) => row.id)
  const a93Verdict = (id: string) => a93Rows.find((row) => row.id === id)?.verdict ?? 'missing'
  // A9.3 asserts facts about its own branch (name, parity, allowlist, its pushed HEAD, its PR) and re-proves its nested
  // causes against that branch. On A9.4 those statements are obsolete by design: A9.3 is on main. T125 re-proves every
  // cause independently on THIS branch, down to A7.9.
  const a93NonApplicable: Record<string, string> = {
    T004: "A9.3 'Clean, pushed, on current main, not stacked' requires the A9.3 feature branch and its origin; THIS branch's base, parity and stacking are proved by T006, T123 and T124 here",
    T007: "A9.3 'Exact §9 allowlist; no A1–A9.2 owner file' counts every path outside A9.3's own as an owner path; the A9.4 paths are this branch's §9 allowlist (T007 here), and no A1–A9.3 owner file is changed (T004, T005, T008)",
    T010: "A9.3 'No A9.4–A9.9 implementation' was written before A9.4 existed; A9.4 is the approved mapping package (packet v3), its only module is the dubai-claim-mapping module, and no A9.5–A9.9 writer exists (T007, T103–T106 here)",
    T118: "A9.3 'A9.2 regression nested PASS' fails only by naming A9.2 T101, which counts A9.4's own synthetic XML fixture path; A9.2's files equal main's and hold no XML or XSD, re-proved by T116 and T125 here",
    T126: "A9.3 'The same exact pushed HEAD' compares HEAD with origin/feature/a9-3-…; THIS run's HEAD and parity are proved by T122 and T123 here",
    T127: "A9.3 'Clean tree in this run' requires the A9.3 tracking branch; THIS branch's clean tree is proved by T124 here",
    T129: "A9.3 'Every nested FAIL categorized and re-proved' re-proves each nested cause against the A9.3 branch; here every one is re-proved on this branch, down to A7.9 (T125)",
    T130: "A9.3 'PR submitted; no self-merge' looks for an open pull request from the A9.3 branch, which was merged as 17146fd (PR #116); THIS branch's own pull request is proved by T130 here",
  }
  const a93Undocumented = a93Failing.filter((id) => !(id in a93NonApplicable))
  const a93Summary = a93Chain.output.match(/\[A9\.3\] automated summary: (\d+)\/(\d+) PASS/)
  const a93Ran = a93Summary !== null && a93Rows.some((row) => row.id === 'T130') && !/\[A9\.3\] RUN ABORTED|\[A9\.3\] uncaught error|\[A9\.3\] INVALID RUN/.test(a93Chain.output)
  const a93Passing = a93Rows.filter((row) => row.verdict === 'PASS').length
  for (const text of a93Chain.output.split(/\r?\n/).filter((l) => /^\[A9\.3\] T\d{3} .* \.{3,} FAIL|RUN ABORTED|uncaught error|INVALID RUN/.test(l))) progress(`nested: ${text.slice(0, 300)}`)
  // Each level's own logs, verified against the SHA-256 its parent printed: A9.3's (its T128), A9.2's, A9.1's, A8.10's.
  const verifiedBy = (digests: Map<string, string>, name: string) => (name !== '' && existsSync(name) && sha256Of(readFileSync(name)) === digests.get(name) ? readFileSync(name, 'utf8') : null)
  const digestsIn = (text: string, prefix: string, idTag: string) => new Map([...text.matchAll(new RegExp(`(${prefix}-[a-z0-9-]+-${idTag}-\\d{13}\\.log) ([0-9a-f]{64})`, 'g'))].map((m) => [m[1], m[2]]))
  const fileOf = (digests: Map<string, string>, start: string) => [...digests.keys()].find((name) => name.startsWith(start)) ?? ''
  const a93Digests = digestsIn(a93Chain.output, 'a93', 'A93')
  const a92Text = verifiedBy(a93Digests, fileOf(a93Digests, 'a93-nested-a92-'))
  const a92Rows = suiteLines(a92Text ?? '', 'A9.2')
  const a92Verdict = (id: string) => a92Rows.find((row) => row.id === id)?.verdict ?? 'missing'
  const a92Digests = digestsIn(a92Text ?? '', 'a92', 'A92')
  const a91Text = verifiedBy(a92Digests, fileOf(a92Digests, 'a92-nested-a91-'))
  const a91Rows = suiteLines(a91Text ?? '', 'A9.1')
  const a91Verdict = (id: string) => a91Rows.find((row) => row.id === id)?.verdict ?? 'missing'
  const a91Digests = digestsIn(a91Text ?? '', 'a91', 'A91')
  const a810Text = verifiedBy(a91Digests, fileOf(a91Digests, 'a91-nested-a810-'))
  const a810Rows = suiteLines(a810Text ?? '', 'A8.10')
  const a810Verdict = (id: string) => a810Rows.find((row) => row.id === id)?.verdict ?? 'missing'
  const A92_DIR = 'backend/src/modules/claims-exchange-route'
  // A9.2 T101 'No XML/XSD import' also counts every changed path naming xml; on this branch the only one is A9.4's own
  // synthetic golden-output fixture. Re-proved here: A9.2's files are exactly main's and hold no XML or XSD, every xml
  // path is an A9.4 path outside A9.2's folder, and A9.2's own probes answered 404/404.
  const failDetail = (rows: SuiteLine[], id: string) => rows.find((row) => row.id === id && row.verdict === 'FAIL')?.line.split(' FAIL - ').slice(1).join(' FAIL - ') ?? null
  const a92Files = committedFiles(A92_DIR)
  const xmlPaths = changedPaths.filter((p) => /xml|xsd/i.test(p))
  const a92T101Detail = failDetail(a92Rows, 'T101')
  const a92T101Reproved =
    a92T101Detail === 'A9.2 code and paths hold no XML or XSD; xml, serialize under the A9.2 path answer 404/404' &&
    a92Files.length > 0 && same(a92Files, committedFiles(A92_DIR, 'origin/main')) && a92Files.every((f) => committedText(f) === committedText(f, 'origin/main')) &&
    !/xml|xsd/i.test(committedProductionCodeOf([A92_DIR]).code) && xmlPaths.length > 0 && xmlPaths.every((p) => ownPath(p) && !p.startsWith(`${A92_DIR}/`))
  // A9.3 T118 'A9.2 regression nested PASS' fails only by naming A9.2 items that are branch-only here (A9.2 T101).
  const a93T118Named = ((failDetail(a93Rows, 'T118') ?? '').match(/^undocumented A9\.2 failures: (.*)$/)?.[1] ?? '').split(', ').filter(Boolean)
  const a93T118BranchOnly = a93T118Named.length > 0 && a93T118Named.every((id) => id === 'T101') && a92Verdict('T101') === 'FAIL' && a92T101Reproved
  check(
    'T116',
    'A9.3/2/1 substantive chain passes',
    a93Ran && a93Undocumented.length === 0 && Number(a93Summary?.[2]) - Number(a93Summary?.[1]) === a93Failing.length && a93Passing === 130 - a93Failing.length && a93Passing >= 120 &&
      (a93Verdict('T118') === 'PASS' || a93T118BranchOnly) && a92Text !== null && a92Verdict('T117') === 'PASS' && a92Verdict('T118') === 'PASS' && a91Text !== null,
    !a93Ran
      ? 'the A9.3 suite did not complete'
      : a93Undocumented.length > 0
        ? `undocumented A9.3 failures: ${a93Undocumented.join(', ')}`
        : `${(a93Chain.output.match(/\[A9\.3\] automated summary: [^\n]*/) ?? ['no summary'])[0].replace('[A9.3] automated summary: ', 'A9.3 ')}; all ${a93Passing} substantive checks PASS and every failure (${a93Failing.join(', ')}) is a documented branch-only item; A9.3 T118 (A9.2 nested) ${a93Verdict('T118')}${a93T118BranchOnly ? ` only for A9.2 ${a93T118Named.join(', ')} (A9.4's own XML fixture path; A9.2's files equal main's and hold no XML — re-proved here)` : ''}; A9.2 T117 (A9.1 nested) ${a92Verdict('T117')} and T118 (A8.10 nested) ${a92Verdict('T118')}, read from the logs verified against their printed digests`,
  )
  const chainIds = ['T101', 'T102', 'T103', 'T104', 'T105', 'T106', 'T107', 'T109']
  check(
    'T117',
    'A8.10→A1 substantive chain passes',
    a91Text !== null && a810Text !== null && chainIds.every((id) => a91Verdict(id) === 'PASS') && a93Verdict('T120') === 'PASS',
    `A9.3 T120 (A8.10 → A1) ${a93Verdict('T120')}; A9.1 T101–T107 and T109 (A8.10 → A8.9 → … → A1, A3 and A2) ${chainIds.map((id) => a91Verdict(id)).join('/')}`,
  )
  check(
    'T118',
    'A6.7/8/9 frozen claim chain passes',
    a91Verdict('T108') === 'PASS' && a810Verdict('T110') === 'PASS' && a93Verdict('T119') === 'PASS',
    `A9.1 T108 (A6.10 → A6.1 and A5.10) ${a91Verdict('T108')}; A8.10 T110 (A6.10 → A6.1, every freeze, manifest, lifecycle event and correction link byte-identical) ${a810Verdict('T110')}; A9.3 T119 ${a93Verdict('T119')}`,
  )
  check(
    'T119',
    'CRG-A/B substantive chain passes',
    a91Verdict('T110') === 'PASS' && a810Verdict('T113') === 'PASS' && a810Verdict('T114') === 'PASS',
    `A9.1 T110 (CRG-A/B V1/V2 historical coding) ${a91Verdict('T110')}; A8.10 T113 (CRG-01B V2 frozen coding and golden vectors) ${a810Verdict('T113')}, T114 (CRG-01A release, rights and service date) ${a810Verdict('T114')}`,
  )
  const chainLogNames = [...a93Digests.keys(), ...a92Digests.keys(), ...a91Digests.keys()].filter((name) => existsSync(name))
  const chainLogText = chainLogNames.map((name) => readFileSync(name, 'utf8')).join('\n')
  check(
    'T120',
    'Zero unexpected HTTP 5xx or DB warnings',
    serverErrors === 0 && connectionResets === 0 && explainedServerErrors === 0 && driverWarnings.length === 0 && pgWarnings(serverLogText()) === 0 && pgWarnings(a93Chain.output) === 0 && pgWarnings(chainLogText) === 0 && serverLogPath !== null,
    `${serverErrors} HTTP 5xx and ${connectionResets} connection resets in this suite; ${driverWarnings.length} pg client.query() warnings in this process, ${pgWarnings(serverLogText())} in the server log (${serverLogPath ?? 'NOT FOUND'}) and ${pgWarnings(a93Chain.output) + pgWarnings(chainLogText)} across the A9.3 output and the ${chainLogNames.length} nested logs`,
  )

  // ---------------------------------------------------------------- 13: completion (T121–T130)
  section('13 Completion: one executed assertion per check, two independent runs at the exact pushed HEAD on a clean tree, the original nested logs kept with their digests, every nested FAIL categorized and re-proved, no PHI, the A9.5 handoff, NOT ESTABLISHED kept, a PR without self-merge')
  const printedIds = state.printed.map((line) => line.match(new RegExp(`^\\[${TAG.replace('.', '\\.')}\\] (T\\d{3}) `))?.[1]).filter((id): id is string => !!id)
  const expectedSoFar = Array.from({ length: 120 }, (_, i) => `T${String(i + 1).padStart(3, '0')}`)
  check(
    'T121',
    'All 130 checks print once per run',
    same(printedIds, expectedSoFar) && state.printed.filter((line) => /^\[A9\.4\] T\d{3} /.test(line)).every((line) => / \.{3,} (PASS|FAIL) - .{12,}/.test(line)),
    'T001–T120 were each printed exactly once, in order, each with PASS or FAIL and its observed proof; T121–T130 follow, and the summary requires exactly 130 passing checks',
  )
  const headNow = git('rev-parse HEAD')
  const originHead = gitArgs(['rev-parse', '--verify', '--quiet', `origin/${a94Branch}`])
  const earlierRuns = readdirSync('.').filter((name) => /^a94-nested-a93-A94-\d{13}\.log$/.test(name) && name !== a93Log).map((name) => name.replace(/^a94-nested-a93-|\.log$/g, ''))
  check(
    'T122',
    'Second independent run same exact pushed HEAD',
    /^A94-\d{13}$/.test(runId) && !earlierRuns.includes(runId) && a93Ran && headNow === headAtStart && headNow === originHead && headNow.length === 40,
    `run ${runId} with fixtures, members and references it created itself, distinct from ${earlierRuns.length} earlier run(s) in this checkout, at HEAD ${headNow} from start to end, equal to origin/${a94Branch} (${originHead.slice(0, 12) || 'not pushed'}); each official run is its own CI job on a fresh runner, and the compare job checks the two (E1–E8)`,
  )
  const trackingNow = git('status -sb').split(/\r?\n/)[0]
  const originMainNow = git('rev-parse origin/main')
  check(
    'T123',
    'Branch and remote parity at completion',
    headNow === originHead && trackingNow.includes(`origin/${a94Branch}`) && !/ahead|behind/.test(trackingNow) && originMainNow === originMain && gitArgs(['merge-base', 'HEAD', 'origin/main']) === originMain,
    `${trackingNow}; HEAD ${headNow.slice(0, 12)} ${headNow === originHead ? '=' : '≠'} origin/${a94Branch}; origin/main ${originMainNow.slice(0, 7)} unchanged during the run and still the merge base`,
  )
  const dirtyNow = git('status --porcelain').split(/\r?\n/).filter(Boolean)
  check(
    'T124',
    'Clean tracked tree captured',
    dirtyAtStart.length === 0 && dirtyNow.length === 0,
    `the tracked tree was clean at the start and is clean after every check (${dirtyNow.length} path(s) now); the run logs are ignored output`,
  )

  // The nested evidence: every original nested FAIL line of the A9.3 chain, verbatim, each placed in a documented
  // branch-only set of its own level, and each cause re-proved on THIS branch from its own line, all the way down to
  // A7.9 (the accepted pattern of A9.3 T129, one level deeper). A9.3 prints its own lines; A9.2's are read from A9.3's
  // log of it, A9.1's from A9.2's, A8.10's from A9.1's, and the deeper levels from A8.10's own nested logs, each
  // verified against the digest its parent printed.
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
    'A9.3': { T004: 'BRANCH', T007: 'SCOPE', T010: 'SCOPE', T118: 'AGGREGATE', T126: 'HEAD', T127: 'HEAD', T129: 'AGGREGATE', T130: 'HEAD' },
    'A9.2': { T003: 'HEAD', T004: 'BRANCH', T007: 'SCOPE', T009: 'SCOPE', T010: 'SCOPE', T031: 'SCOPE', T101: 'SCOPE', T123: 'HEAD', T124: 'HEAD', T127: 'AGGREGATE' },
    'A9.1': { T005: 'BRANCH', T007: 'SCOPE', T008: 'SCOPE', T089: 'SCOPE', T121: 'SCOPE', T122: 'HEAD', T124: 'HEAD', T125: 'AGGREGATE' },
    'A8.10': { T008: 'BRANCH', T009: 'SCOPE', T010: 'SCOPE', T071: 'SCOPE', T117: 'SCOPE', T124: 'AGGREGATE', T125: 'HEAD', T126: 'HEAD', T128: 'HEAD' },
    'A8.9': { T001: 'BRANCH', T005: 'HEAD', T006: 'SCOPE', T010: 'SCOPE', T125: 'HEAD', T126: 'HEAD', T127: 'SCOPE', T128: 'AGGREGATE' },
    'CRG-01B': { 'CRGB-G01': 'BRANCH', 'CRGB-G05': 'SCOPE', 'B-G06': 'SCOPE', 'CRG-124': 'AGGREGATE', 'CRG-127': 'HEAD' },
  }
  const topAggregator: Record<string, string> = { 'A9.3': 'T129', 'A9.2': 'T127', 'A9.1': 'T125', 'A8.10': 'T124', 'A8.9': 'T128', 'CRG-01B': 'CRG-124' }
  const a92NonApplicable: Record<string, string> = {
    T003: "A9.2 'Clean tree; HEAD = origin branch; mains equal' compares HEAD with origin/feature/a9-2-…; THIS branch's clean tree and parity are proved by T006, T123 and T124 here",
    T004: "A9.2 'Based on current origin/main; nothing stacked' requires the A9.2 feature branch name; THIS branch's base and stacking are proved by T006 here",
    T007: "A9.2 'No A1–A9.1 owner file changed' counts every path outside A9.2's own as an owner path; the A9.4 paths are this branch's §9 allowlist (T007 here), and no A1–A9.3 owner file is changed",
    T009: "A9.2 'No dependency changed; one script added' requires its own script to be the one added; A9.4 adds exactly its own script and no dependency (T007, T114 here)",
    T010: "A9.2 'Diff within §9; app.ts one import and one use' applies A9.2's allowlist; A9.2's lines are on main since the A9.2 merge, and A9.4's own allowlist is proved by T007 here",
    T031: "A9.2 'A9.1 via its readers on the caller tx; no authz' requires the A9.2 route to be the only production importer of the A9.2 service; the A9.3 service and A9.4's owner readers are the approved consumers (A9.3 D2, A9.4 D6: selectRouteCandidateOf on the same transaction), and every other part of the check is re-proved on this branch with the A9.2 files unchanged from main",
    T101: "A9.2 'No XML/XSD import' also counts every changed path naming xml; the only one is A9.4's synthetic golden-output fixture (§9 allowlist, T007 here), A9.2's files are exactly main's with no XML or XSD, and its probes answered 404",
    T123: "A9.2 'Both at the identical exact pushed HEAD' compares HEAD with origin/feature/a9-2-…; THIS run's identity is proved by T122 here",
    T124: "A9.2 'Clean tree in this run' requires the A9.2 tracking branch; THIS branch's clean tree is proved by T124 here",
    T127: "A9.2 'Every N/A item is justified' re-proves each nested cause against the A9.2 branch; here every one is re-proved on this branch, down to A7.9 (T125)",
  }
  const a91NonApplicable: Record<string, string> = {
    T005: "A9.1 'Based on current main; HEAD = origin; not stacked' requires the A9.1 feature branch and its origin; THIS branch's base, parity and stacking are proved by T006 and T123 here",
    T007: "A9.1 'Diff within §14 allowlist; no A9.2–A9.9' applies A9.1's own allowlist and its disclosed corrections, which are on main since the A9.1 merge; A9.4's own allowlist is proved by T007 here",
    T008: "A9.1 'One additive migration; older ones untouched' requires A9.1's migration in this branch's diff; it is on main since the A9.1 merge, and A9.4 adds no migration (T009 here)",
    T089: "A9.1 'No A9.2 adapter, A9.3 eligibility network or A9.4 XML' requires the A9.1 tables to be added by this branch; they are on main, A9.4 adds no table, and A9.4 is the approved synthetic mapping serializer with no network, SOAP or WSDL (T009, T085 and T109 here)",
    T121: "A9.1 'Exact allowed paths; old contracts unchanged' requires A9.1's allowlist and additions in this diff; they are on main, and A9.4 adds no permission, audit action or migration and changes no earlier contract (T007–T009 here)",
    T122: "A9.1 'Clean tracked tree equals pushed HEAD and origin' compares HEAD with origin/feature/a9-1-…; THIS branch's clean tree and parity are proved by T123 and T124 here",
    T124: "A9.1 'Run 2 independently repeats at same HEAD' compares HEAD with origin/feature/a9-1-…; THIS run's identity is proved by T122 here",
    T125: "A9.1 'Nested logs kept with N/A causes and replacements' re-proves each nested cause against the A9.1 branch; here every one is re-proved on this branch, down to A7.9 (T125)",
  }
  type Entry = { line: string; outer: string; tags: string[]; id: string; detail: string; level: Level | null; category: Category | null }
  const levelPathOf = (outer: string, tags: string[]): Level[] | null => {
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
        const levels = tags.length === 0 ? null : levelPathOf(outer, tags)
        const level = levels ? levels[tags.length - 1] : null
        const category = tags.length === 0 ? (topCategory[outer]?.[m[3]] ?? null) : (level?.ids[m[3]] ?? null)
        return { line, outer, tags, id: m[3], detail: m[4], level, category }
      })
  const a810Digests = digestsIn(a810Text ?? '', 'a810', 'A810')
  const a810File = (kind: string) => fileOf(a810Digests, `a810-nested-${kind}-`)
  const a89Text = verifiedBy(a810Digests, a810File('a89'))
  const crgbText = verifiedBy(a810Digests, a810File('crgb'))
  const a93Top = entriesOf(a93Chain.output, 'A9.3').filter((e) => e.tags.length === 0)
  const a92Top = entriesOf(a92Text ?? '', 'A9.2').filter((e) => e.tags.length === 0)
  const a91Top = entriesOf(a91Text ?? '', 'A9.1').filter((e) => e.tags.length === 0)
  const a810Top = entriesOf(a810Text ?? '', 'A8.10').filter((e) => e.tags.length === 0)
  // The nested lines each parent printed are the same lines as in its log of the child (each cut at 300 characters).
  const printedBy = (text: string, parent: string, child: string) =>
    text.split(/\r?\n/).map((line) => line.match(new RegExp(`^\\[${parent.replace('.', '\\.')}\\] +nested: (\\[${child.replace('.', '\\.')}\\] .*)$`))?.[1]).filter((t): t is string => !!t)
  const inLog = (text: string, log: string) => log.split(/\r?\n/).some((line) => line.slice(0, 300) === text)
  const printedDeeper = (a810Text ?? '').split(/\r?\n/).map((line) => line.match(/^\[A8\.10\] +nested: (\[(?:A8\.9|CRG-01B)\] .*)$/)?.[1]).filter((text): text is string => !!text)
  const ownPrinted = state.printed.map((line) => line.match(/^\[A9\.4\] +nested: (\[A9\.3\] .*)$/)?.[1]).filter((t): t is string => !!t)
  const nestedLinesAgree =
    ownPrinted.every((t) => inLog(t, a93Chain.output)) &&
    printedBy(a93Chain.output, 'A9.3', 'A9.2').every((t) => inLog(t, a92Text ?? '')) &&
    printedBy(a92Text ?? '', 'A9.2', 'A9.1').every((t) => inLog(t, a91Text ?? '')) &&
    printedBy(a91Text ?? '', 'A9.1', 'A8.10').every((t) => inLog(t, a810Text ?? '')) &&
    printedDeeper.every((t) => inLog(t, a89Text ?? '') || inLog(t, crgbText ?? ''))
  const nestedEvidence: Entry[] = [...a93Top, ...a92Top, ...a91Top, ...a810Top, ...entriesOf(a89Text ?? '', 'A8.9'), ...entriesOf(crgbText ?? '', 'CRG-01B')]
  const levelKey = (e: { outer: string; tags: string[] }) => [e.outer, ...e.tags].join('>')
  const childrenOf = (e: Entry, childTag?: string) => nestedEvidence.filter((c) => c.outer === e.outer && c.tags.length === e.tags.length + 1 && same(c.tags.slice(0, -1), e.tags) && (!childTag || c.tags[c.tags.length - 1] === childTag))
  const listAfter = (text: string, label: RegExp) => ((text.match(label) ?? ['', ''])[1] ?? '').split(/[,;] /).map((s) => s.trim().replace(/[,;]$/, '')).filter(Boolean)
  const TRACKING = `${a94Branch}...origin/${a94Branch}`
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
  const A89_REGISTER = 'docs/A8_Exception_Closure.md'
  const A92_SCRIPT = 'test:a9:route-selection'
  const listAt = (ref: string, path: string, pattern: RegExp) => [...gitArgs(['show', `${ref}:${path}`]).matchAll(pattern)].map((m) => m[1])
  const errorsAt = (ref: string) => listAt(ref, 'backend/src/shared/errors/error.types.ts', /^\s+'([A-Z_]+)',/gm)
  const permissionsAt = (ref: string) => listAt(ref, 'backend/src/shared/authorization/authorization.types.ts', /^\s+'([A-Za-z_]+\.[A-Za-z_]+)',/gm)
  const auditsAt = (ref: string) => listAt(ref, 'backend/src/modules/audit/audit.types.ts', /^\s+'([a-z_]+\.[a-z_]+)',/gm)
  // Every earlier literal, code, permission, audit action and migration exactly as main holds them (A9.4 adds none).
  const earlierUnchanged =
    same(contractsHead, contractsMain) && errorsAt('HEAD').length > 0 && same(errorsAt('HEAD'), errorsAt('origin/main')) && same(permissionsAt('HEAD'), permissionsAt('origin/main')) &&
    same(auditsAt('HEAD'), auditsAt('origin/main')) && same(headMigrationDirs, mainMigrationDirs) && migrationBytesOf('HEAD', headMigrationDirs) === migrationBytesOf('origin/main', mainMigrationDirs) &&
    checksumMismatch.length === 0 && appliedChecksums.length === headMigrationDirs.length
  const A91_DISCLOSED = ['backend/src/scripts/verify-migration-replay.ts', 'backend/src/integration/a8-exception-closure/a8-exception-closure.integration.ts', 'backend/src/integration/a8-phase-closure/a8-phase-closure.integration.ts', '.github/workflows/regression.yml', 'backend/src/modules/rule-source-relationship/rule-source-relationship.service.ts']
  const a91DisclosedOnMain = A91_DISCLOSED.every((p) => gitOk(`diff --quiet origin/main HEAD -- :(top)${p}`) && gitArgs(['diff', '--name-only', `${A810_MERGE}`, A91_MERGE, '--', `:(top)${p}`]) === p)
  const a91TablesOnMain = mainTables.has('claims_exchange_profile_versions') && mainTables.has('claims_exchange_profile_events') && mainMigrationDirs.some((d) => d.endsWith('_a9_1_claims_exchange_profile'))
  const a91LaterProbes = await Promise.all(['adapter-mappings', 'eligibility-checks', 'xml', 'serializations', 'payloads'].map(async (p) => (await post(`${P(FD)}/${VD.versionId}/${p}`, {}, REG.who)).status))
  const noNetwork = !/soap|wsdl/i.test(moduleProduction.code) && !importSources.some((s) => /^node:(http|https|net|tls|dgram|dns)$|axios|undici|node-fetch/i.test(s))
  // A9.2 T031 on this branch: the A9.2 files are those of main, the A9.2 service still reads A9.1 only through its two
  // readers and performs no authorization, the route calls it after both permission checks, and its production importers
  // are exactly the A9.2 route and the two approved consumers (A9.3 D2, A9.4 D6).
  const a92ServicePath = `${A92_DIR}/route.service.ts`
  const a92RoutePath = `${A92_DIR}/route.route.ts`
  const a92ServiceCode = committedCode(a92ServicePath)
  const a92Importers = committedProductionCodeOf(['backend/src']).files.filter((f) => !f.startsWith('backend/src/integration/') && /claims-exchange-route\/route\.service\.ts'|from '\.\/route\.service\.ts'/.test(committedCode(f)))
  const a92T031Reproved =
    committedText(a92ServicePath) === committedText(a92ServicePath, 'origin/main') && committedText(a92RoutePath) === committedText(a92RoutePath, 'origin/main') &&
    /import \{ getProfileScopeOn, getProfileVersionOn \} from '\.\.\/claims-exchange-profile\/claims-exchange-profile\.service\.ts'/.test(a92ServiceCode) &&
    !/requireMemberPermission|getEffectivePermissions|requireOrganizationPermission|auth\.api|PERMISSION/.test(a92ServiceCode) &&
    /\.get\('\/:facilityId\/claims-exchange-route-candidates\/:routeType\/:environment', canReadFacility, canReadProfile, async/.test(committedCode(a92RoutePath)) &&
    sameSet(a92Importers, ['backend/src/modules/exchange-intent/exchange-intent.service.ts', `${MODULE_DIR}/map.owner-readers.ts`, a92RoutePath]) &&
    /import \{ selectRouteCandidateOf \} from '\.\.\/claims-exchange-route\/route\.service\.ts'/.test(committedCode(`${MODULE_DIR}/map.owner-readers.ts`))
  const newModules = gitArgs(['ls-tree', '-d', '--name-only', '--full-tree', 'HEAD', 'backend/src/modules/']).split(/\r?\n/).filter((m) => m && !gitArgs(['ls-tree', '-d', '--name-only', '--full-tree', 'origin/main', 'backend/src/modules/']).split(/\r?\n/).includes(m))
  const proved = (e: Entry): boolean => {
    const d = e.detail
    if (e.category === null) return false
    if (e.category === 'AGGREGATE') {
      // A9.3's second aggregator, over A9.2 alone: every A9.2 item it names is categorized and re-proved here.
      if (e.outer === 'A9.3' && e.tags.length === 0 && e.id === 'T118') {
        const named = listAfter(d, /^undocumented A9\.2 failures: (.*)$/)
        return named.length > 0 && a93T118BranchOnly && same(named, a93T118Named) && named.every((id) => nestedEvidence.some((x) => x.outer === 'A9.2' && x.tags.length === 0 && x.id === id && x.category === 'SCOPE' && proved(x)))
      }
      const aggregator = e.tags.length === 0 ? topAggregator[e.outer] : e.level?.aggregator
      if (e.id !== aggregator) return false
      if ((e.outer === 'A9.3' || e.outer === 'A9.2' || e.outer === 'A9.1' || e.outer === 'A8.10') && e.tags.length === 0) {
        // "cause not re-proved on this branch: <level> <id>, …" (or "not a documented branch-only item of its level:",
        // cut at 400 characters): each named item is a failure of the chains below, at exactly that level; only the last
        // may be cut.
        const named = listAfter(d, /^(?:cause not re-proved on this branch|not a documented branch-only item of its level): (.*)$/)
        return named.length > 0 && named.every((item, i) => {
          const [k, id = ''] = item.split(' ')
          return nestedEvidence.some((x) => x.outer !== e.outer && (i === named.length - 1 ? levelKey(x).startsWith(k) && x.id.startsWith(id) : levelKey(x) === k && x.id === id))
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
      const levels = e.tags.length === 0 ? null : levelPathOf(e.outer, e.tags)
      const deepest = levels !== null && e.tags.length === levels.length
      if (deepest) return named.length > 0 && new Set(named).size === named.length && named.every((id) => A78_ITEMS.includes(id))
      const below = childrenOf(e).map((c) => c.id)
      return named.length > 0 && new Set(named).size === named.length && named.every((id) => below.includes(id))
    }
    if (e.category === 'BRANCH') {
      if (e.id === 'CRG-001') return /supersedes CRG-01 v1\.0/.test(crgARegister) && /CRG-01 FINAL/.test(crgARegister) && v1Tables === 0 && !/coding_release_codes|coding_release_dataset_systems|CODE_IDENTITY_AMBIGUOUS/.test(crgACode)
      const named = namedShas(d)
      const onThisBranch = d.startsWith(`branch ${a94Branch}`)
      const cutInTracking = onThisBranch && /## [^;]*$/.test(d) && TRACKING.startsWith(d.split('## ').pop() ?? '-')
      return (onThisBranch || named.length > 0) && named.every((sha) => gitOk(`merge-base --is-ancestor ${sha} HEAD`)) && (!d.includes('## ') || thisBranchClean(d) || cutInTracking)
    }
    if (e.category === 'SCOPE') {
      if (e.outer === 'A9.3' && e.tags.length === 0) {
        if (e.id === 'T007') return outOfScope.length === 0 && pathsInScope(listAfter(d, /^outside §9: (.*)$/))
        // A9.3's "no A9.4–A9.9" predates A9.4: the only new module is A9.4's own, every path is in A9.4's allowlist.
        if (e.id === 'T010') return outOfScope.length === 0 && same(newModules, [MODULE_DIR]) && d.startsWith(`the only new module is ${MODULE_DIR};`) && a9Owners.changed.length === 0
        return false
      }
      if (e.outer === 'A9.2' && e.tags.length === 0) {
        if (e.id === 'T007') return outOfScope.length === 0 && pathsInScope(listAfter(d, /^owner paths changed: (.*)$/))
        // A9.2 prints the added script's name with the value of its OWN script, test:a9:route-selection, which is main's.
        if (e.id === 'T009') return outOfScope.length === 0 && typeof pkgMain.scripts?.[A92_SCRIPT] === 'string' && pkgHead.scripts?.[A92_SCRIPT] === pkgMain.scripts[A92_SCRIPT] && d.includes(`(${SCRIPT} = "${pkgMain.scripts[A92_SCRIPT]}")`) && pkgHead.scripts?.[SCRIPT] === SCRIPT_COMMAND && same(scriptsAdded, [SCRIPT]) && scriptsChanged.length === 0 && pkgRest(pkgHead) === pkgRest(pkgMain) && lockOrFrontendPkg.length === 0
        if (e.id === 'T010') return outOfScope.length === 0 && pathsInScope(listAfter(d, /^outside §9: (.*)$/))
        if (e.id === 'T031') return outOfScope.length === 0 && a92T031Reproved && /\((\S+) = \1\)$/.test(d)
        if (e.id === 'T101') return outOfScope.length === 0 && a92T101Reproved && d === a92T101Detail
        return false
      }
      if (e.outer === 'A9.1' && e.tags.length === 0) {
        if (e.id === 'T007') return outOfScope.length === 0 && a91DisclosedOnMain && (/^unexpected: /.test(d) ? pathsInScope(listAfter(d, /^unexpected: (.*)$/)) : true)
        if (e.id === 'T008') return outOfScope.length === 0 && prismaChanged.length === 0 && earlierUnchanged && a91TablesOnMain
        if (e.id === 'T089') return outOfScope.length === 0 && branchTables.length === 0 && a91TablesOnMain && a91LaterProbes.every((s) => s === 404) && noNetwork
        if (e.id === 'T121') return outOfScope.length === 0 && earlierUnchanged && a91DisclosedOnMain
        return false
      }
      if (e.outer === 'A8.10' && e.tags.length === 0 && (e.id === 'T009' || e.id === 'T010' || e.id === 'T071')) return outOfScope.length === 0 && earlierUnchanged && !changedPaths.includes(CRGA_HARNESS)
      if (e.outer === 'A8.10' && e.tags.length === 0 && e.id === 'T117') return outOfScope.length === 0 && lint.ok && /^frontend lint clean/.test(d) && frontendSource.length === 0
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
    // HEAD: the historical branch's tree, parity, run identity or pull request, which here names THIS clean, exact
    // pushed HEAD (and A9.3's merged PR #116).
    if (e.outer === 'A9.3' && e.tags.length === 0 && e.id === 'T130') return /^PR submission PENDING: GitHub lists no open pull request from feature\/a9-3-exchange-intent;/.test(d) && onMainAndHead(A93_MERGE) && atThisHead
    const failCount = nestedEvidence.filter((x) => levelKey(x) === levelKey(e)).length
    const counted = d.match(/^(\d+) of the 129 checks before this one PASS, (\d+) FAIL/)
    return atThisHead && (d.includes(headNow) || d.includes(headNow.slice(0, 12)) || thisBranchClean(d)) && (!counted || (Number(counted[2]) === failCount - 1 && Number(counted[1]) === 129 - (failCount - 1)))
  }
  const uncategorized = nestedEvidence.filter((e) => e.category === null)
  const duplicated = nestedEvidence.filter((e, i) => nestedEvidence.findIndex((x) => levelKey(x) === levelKey(e) && x.id === e.id) !== i)
  const unproved = nestedEvidence.filter((e) => e.category !== null && !proved(e))
  const reasonOf = (e: Entry) => (e.tags.length === 0 ? (e.outer === 'A9.3' ? a93NonApplicable[e.id] : e.outer === 'A9.2' ? a92NonApplicable[e.id] : e.outer === 'A9.1' ? a91NonApplicable[e.id] : undefined) : undefined)
  const evidenceLog = `a94-nested-evidence-${runId}.log`
  const evidenceText = [
    `A9.4 — nested regression evidence, run ${runId} at HEAD ${headNow}`,
    'Every original nested FAIL result of the A9.3 chain, verbatim, with its N/A category (BRANCH | HEAD | SCOPE | AGGREGATE) and whether its cause was re-proved on this branch; an A9.3, A9.2 or A9.1 item also carries its reason.',
    `The full A9.3 output is kept in ${a93Log}; A9.2's in A9.3's log ${fileOf(a93Digests, 'a93-nested-a92-') || '(missing)'}; A9.1's in A9.2's log ${fileOf(a92Digests, 'a92-nested-a91-') || '(missing)'}; A8.10's in A9.1's log ${fileOf(a91Digests, 'a91-nested-a810-') || '(missing)'}; the deeper levels in A8.10's own logs ${a810File('a89') || '(missing)'} and ${a810File('crgb') || '(missing)'}, each verified against the SHA-256 its parent printed.`,
    '',
    ...(['A9.3', 'A9.2', 'A9.1', 'A8.10', 'A8.9', 'CRG-01B'] as const).flatMap((outer) => [
      `== ${outer}`,
      ...nestedEvidence.filter((e) => e.outer === outer).flatMap((e) => [`[${e.category ?? 'UNCATEGORIZED'}] ${e.line}`, `    cause re-proved on this branch: ${e.category !== null && proved(e) ? 'yes' : 'NO'}`, ...(reasonOf(e) ? [`    reason: ${reasonOf(e)}`] : [])]),
      '',
    ]),
  ].join('\n')
  writeFileSync(evidenceLog, evidenceText)
  for (const id of a93Failing) if (a93NonApplicable[id]) state.notApplicable += 1
  const categoryCounts = (['BRANCH', 'HEAD', 'SCOPE', 'AGGREGATE'] as Category[]).map((c) => `${nestedEvidence.filter((e) => e.category === c).length} ${c}`).join(', ')
  const evidenceLines = evidenceText.split('\n')
  check(
    'T125',
    'Nested raw logs and branch-only reasons preserved',
    a93Ran && a93Undocumented.length === 0 && uncategorized.length === 0 && duplicated.length === 0 && unproved.length === 0 && nestedEvidence.length > 0 && nestedLinesAgree &&
      nestedEvidence.every((e) => evidenceLines.includes(`[${e.category ?? 'UNCATEGORIZED'}] ${e.line}`)) && a93Failing.every((id) => a93Top.some((e) => e.id === id) && !!a93NonApplicable[id]) &&
      a92Top.every((e) => !!a92NonApplicable[e.id]) && a91Top.every((e) => !!a91NonApplicable[e.id]),
    uncategorized.length > 0
      ? `not a documented branch-only item of its level: ${uncategorized.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
      : duplicated.length > 0
        ? `listed twice at one level: ${duplicated.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
        : unproved.length > 0
          ? `cause not re-proved on this branch: ${unproved.map((e) => `${levelKey(e)} ${e.id}`).join(', ').slice(0, 400)}`
          : `all ${nestedEvidence.length} original nested FAIL lines (A9.3 ${a93Top.length}, A9.2 ${a92Top.length}, A9.1 ${a91Top.length}, A8.10 ${a810Top.length}, A8.9 levels ${nestedEvidence.filter((e) => e.outer === 'A8.9').length}, CRG-01B levels ${nestedEvidence.filter((e) => e.outer === 'CRG-01B').length}) are kept verbatim in backend/${evidenceLog}, each a documented branch-only item of its own level (${categoryCounts}) whose cause is re-proved on this branch down to A7.9; the A9.3, A9.2 and A9.1 items carry written reasons`,
  )
  const registerLog = `a94-evidence-register-${runId}.log`
  const ownLogs = [a93Log, evidenceLog, lintLog, buildLog]
  const sources = [
    ...ownLogs.map((name) => ({ name, by: 'A9.4', expected: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' })),
    ...[...a93Digests.entries()].map(([name, sha]) => ({ name, by: 'A9.3', expected: sha })),
    ...[...a92Digests.entries()].map(([name, sha]) => ({ name, by: 'A9.2', expected: sha })),
    ...[...a91Digests.entries()].map(([name, sha]) => ({ name, by: 'A9.1', expected: sha })),
    ...[...a810Digests.entries()].map(([name, sha]) => ({ name, by: 'A8.10', expected: sha })),
  ]
  const evidenceSources = sources.map((s) => ({ ...s, actual: existsSync(s.name) ? sha256Of(readFileSync(s.name)) : 'MISSING' }))
  const registerText = [
    `A9.4 — evidence source register, run ${runId} at HEAD ${headNow} (branch ${a94Branch})`,
    `contract ${DUBAI_MAP_CONTRACT}; package ${SYNTHETIC_PACKAGE.packageId} ${SYNTHETIC_PACKAGE_SHA256}; register ${REGISTER_DOC}`,
    `server log ${serverLogPath ?? 'NOT FOUND'}`,
    ...evidenceSources.map((s) => `${s.name}\tproduced by ${s.by}\tSHA-256 ${s.actual}${s.actual === s.expected ? '' : ` (expected ${s.expected})`}`),
    '',
  ].join('\n')
  writeFileSync(registerLog, registerText)
  const ownDigests = [...ownLogs, registerLog].map((name) => ({ name, sha: existsSync(name) ? sha256Of(readFileSync(name)) : 'MISSING' }))
  check(
    'T126',
    'All original SHA-256 hashes match',
    ownDigests.every((d) => d.sha !== 'MISSING') && sha256Of(Buffer.from(a93Chain.output)) === ownDigests[0].sha && sha256Of(Buffer.from(evidenceText)) === ownDigests[1].sha && sha256Of(Buffer.from(registerText)) === ownDigests[4].sha &&
      evidenceSources.every((s) => s.actual === s.expected && s.actual !== 'MISSING') && a92Text !== null && a91Text !== null && a810Text !== null && a89Text !== null && crgbText !== null &&
      a93Digests.size >= 3 && a92Digests.size >= 3 && a91Digests.size >= 3 && a810Digests.size >= 4 && evidenceSources.every((s) => registerText.includes(s.name)),
    `${ownDigests.map((d) => `backend/${d.name} ${d.sha}`).join('; ')}; each re-read from disk equals what this run wrote; all ${evidenceSources.length - ownLogs.length} logs A9.3, A9.2, A9.1 and A8.10 named with a digest are kept and match it; backend/${registerLog} lists all ${evidenceSources.length} sources`,
  )
  const emiratesId = /784-?\d{4}-?\d{7}-?\d/
  const fixtureTexts = FIXTURE_FILES.map((f) => committedText(f))
  const goldenIds = [...golden.frozenPayloadText.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g)].map((m: RegExpMatchArray) => m[0])
  check(
    'T127',
    'Synthetic fixtures do not leak real PHI',
    FIXTURE_DIR.endsWith('synthetic-only') && goldenIds.length > 0 && goldenIds.every((id: string) => id.startsWith('00000000-0000-4000-8000-')) && fixtureTexts.every((t) => !emiratesId.test(t) && !/@(?!mappings\.sbn\.test)[\w-]+\.\w+/.test(t)) &&
      !emiratesId.test(bodyText()) && !emiratesId.test(allXml) && Object.values(bindings).every((b) => b.externalValue.startsWith('SYN-')) && patient.givenName === 'Synthetic',
    `the ${FIXTURE_FILES.length} committed fixtures live under ${FIXTURE_DIR} and carry only 00000000-0000-4000-8000-… ids and SYN- references; no Emirates ID pattern or e-mail address appears in them, in any answer or mapping; every runtime patient, member and binding of this run is synthetic`,
  )
  const mutations = PACKET.identityKeys.filter((k) => k !== 'mappingIdentitySha256').map((k) => ({ k, refused: !identityMatches(accepted, withField(k as keyof DubaiMappingIdentity, typeof accepted[k as keyof DubaiMappingIdentity] === 'number' ? (accepted.outputByteLength + 1) : `${String(accepted[k as keyof DubaiMappingIdentity])}x`), CD_BYTES) }))
  const listedKeys = registerFlat.includes(PACKET.identityKeys.map((k) => `\`${k}\``).join(', ') + '.')
  check(
    'T128',
    'Exact A9.5 handoff contract recorded',
    identityMatches(accepted, accepted, CD_BYTES) && mutations.every((m) => m.refused) && !identityMatches(accepted, accepted, flippedOut) && !identityMatches(accepted, accepted, null) && listedKeys &&
      registerFlat.includes('require every field and `mappingIdentitySha256` to equal the accepted identity, require the bytes to hash to `outputSha256` with `outputByteLength`') && queueTables.length === 0,
    `the register lists the ${PACKET.identityKeys.length} identity keys in order and the A9.5 rule; the documented comparison accepts the identity with its bytes, and refuses each of the ${mutations.length} fields mutated in turn, altered bytes and absent bytes; A9.4 builds no outbox (T086)`,
  )
  const nonClaims = [
    'A9.4 makes no claim about any DHA, DHPO or eClaimLink schema, field, namespace, date, endpoint or SOAP method.',
    'Three facts a real claim would need are **NOT ESTABLISHED** in the frozen source: the member / insurance card identifier; actual code values (only ids and CRG receipt bindings are frozen); approved regulatory provider and payer identifiers.',
    '**A10-RISK-01 stays OPEN.** No connection, credential activation, claim dispatch or payer transmission is authorized.',
  ]
  check(
    'T129',
    'External unverified fields still NOT ESTABLISHED',
    nonClaims.every((t) => registerFlat.includes(t)) && evidenceSources.length > 0 && externalRegistrySize() === 0 && !/memberIdentifier|insuranceCard|policyNumber/.test(cdXml) && codeValues.every((v) => !allXml.includes(v)),
    'the register keeps the authentic schema, outbound code rights and real identifiers NOT ESTABLISHED, names the member identifier, code values and regulatory provider and payer identifiers as absent from the frozen source, and keeps A10-RISK-01 OPEN; no mapping carries any of them',
  )
  const merged = gitOk(`merge-base --is-ancestor ${headNow} origin/main`)
  // T130: the pull request itself is proved, never assumed (as A9.3's T130). GitHub's REST API must list exactly one open,
  // non-draft, unmerged PR from this branch into main of this repository whose head is this run's exact pushed HEAD, and
  // refs/pull/<n>/head on origin must agree. With no open PR the check FAILs as PENDING (a pre-PR execution claims no PR);
  // an unreadable API FAILs as NOT VERIFIED. This lookup is the harness's only non-loopback connection and is made after
  // T085 has judged this process's connections.
  type OpenPull = { number: number; state: string; draft?: boolean; merged_at: string | null; base: { ref: string; repo: { full_name: string } | null }; head: { ref: string; sha: string; repo: { full_name: string } | null } }
  const PR_REPO = 'sonamhussain/SBN-billing'
  const originUrl = git('remote get-url origin')
  const originIsRepo = originUrl === `https://github.com/${PR_REPO}` || originUrl === `https://github.com/${PR_REPO}.git`
  let openPulls: OpenPull[] | null = null
  let lookupProblem = ''
  try {
    const query = `state=open&head=${encodeURIComponent(`${PR_REPO.split('/')[0]}:${a94Branch}`)}&per_page=100`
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
        pull.head.ref === a94Branch && pull.head.repo?.full_name === PR_REPO ? '' : `head branch ${pull.head.repo?.full_name ?? '?'}:${pull.head.ref}`,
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
        ? `PR submission PENDING: GitHub lists no open pull request from ${a94Branch}; this is a pre-PR execution and claims no PR`
        : openPulls.length > 1
          ? `more than one open pull request from ${a94Branch}: ${openPulls.map((p) => `#${p.number}`).join(', ')}`
          : pullMismatches.length > 0
            ? `open PR #${pull?.number} does not match: ${pullMismatches.join('; ')}`
            : `open PR #${pull?.number} (not draft, unmerged) from ${a94Branch} into main of ${PR_REPO}; its head ${headNow.slice(0, 12)} is this run's exact pushed HEAD, per the API and refs/pull/${pull?.number}/head`
  check(
    'T130',
    'Architecture owner receives PR; no self-merge',
    pullVerified && branchMerges.length === 0 && !merged && registerFlat.includes('A10-RISK-01 stays OPEN.') && registerFlat.includes('Self-merge is prohibited.'),
    `${pullStatus}; this branch holds no merge commit and HEAD is not yet on main (${merged ? 'MERGED' : 'unmerged'}): it is never merged by its author; the register keeps A10-RISK-01 OPEN; formal owner acceptance is separate from this output`,
  )

  say(`\n[${TAG}] run ${runId} — HEAD ${git('rev-parse HEAD')}`)
  if (state.failures.length > 0) {
    say(`[${TAG}] ${state.failures.length} FAILED:`)
    for (const failure of state.failures) say(`          ${failure}`)
  }
  if (state.notApplicable > 0) say(`[${TAG}] ${state.notApplicable} nested item(s) reported N/A with an explicit reason (never a substantive check)`)
  say(`[${TAG}] automated summary: ${state.passed}/${state.passed + state.failed} PASS`)
  say(state.failed === 0 && state.passed === 130 ? `[${TAG}] A9.4 ENGINEERING ACCEPTANCE COMPLETE (engineering only; SYNTHETIC_CONFORMANT is never regulatory conformance or permission to send)` : `[${TAG}] A9.4 FINAL FAIL`)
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
  .finally(() => prisma.$disconnect())
