import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { prisma } from '../../shared/database/prisma.ts'
import { auth } from '../../shared/auth/auth.ts'
import { formatDateOnly } from '../../shared/rules/date-only.ts'
import { callApi, extractCookieHeader } from '../a1-foundation/integration.http.ts'
import { clearConcurrencyProbes, setConcurrencyProbe } from '../../shared/testing/concurrency-probe.ts'
import { recordValidationRunInTransaction } from '../../modules/validation-run/validation-run.recorder.ts'
import { createPricingRun } from '../../modules/claim-pricing/claim-pricing.service.ts'
import { recordReviewDecision } from '../../modules/claim-review/claim-review.service.ts'

// Diagnosis of A6.5 T074 "Pricing waits for the decision". Diagnosis only: it is not part of any module's acceptance, it
// changes no accepted file, and it is not meant to be merged.
//
// T074 holds an approval at its Claim lock, starts a pricing run of the same Claim, sees that the pricing has not finished
// after 600 ms, releases the approval and compares four things in one condition. Its printed line does not say which one
// failed. This file repeats exactly that scenario, with the same owner functions, the same probe and the same 600 ms, on a
// new Claim each time, and records what the database itself says while the pricing waits and afterwards: which backend
// waits for which, both transactions' start times, both answers, both stored timestamps in microseconds and the final
// approval state. Nothing is retried, no wait is lengthened and no result is left out.
//
// The fixture code below is A6.5's own, copied from its harness. Every value is synthetic.

const TAG = 'A6.5-T074'
let passed = 0
let failed = 0
function check(id: string, title: string, condition: boolean, detail: string) {
  if (condition) passed += 1
  else failed += 1
  console.log(`[${TAG}] ${id} ${title} ${'.'.repeat(Math.max(3, 58 - title.length))} ${condition ? 'PASS' : 'FAIL'} - ${detail}`)
}
const git = (args: string) => (spawnSync('git', args.split(' '), { encoding: 'utf8' }).stdout ?? '').trim()
const runId = `T074-${Date.now()}`
const baseUrl = process.env.A1_IT_BASE_URL as string
const adminEmail = process.env.A1_IT_ADMIN_EMAIL as string
const adminPassword = process.env.A1_IT_ADMIN_PASSWORD as string
const org = process.env.A1_IT_ORGANIZATION_ID as string
const SERVICE_DATE = '2026-06-15'
// At least this many repetitions, then on until enough failures were seen, within a fixed limit.
const AT_LEAST = 150
const AT_MOST = 500
const ENOUGH_FAILURES = 5
const TIME_LIMIT_MS = 25 * 60_000

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const settledWithin = async (promise: Promise<unknown>, ms: number) => Promise.race([promise.then(() => true, () => true), pause(ms).then(() => false)])

type Waiter = { waiter: number; waiter_started: string; wait_event_type: string; waiter_query: string; blockers: number[]; blocker_started: string | null; blocker_state: string | null }
type Stored = { reviewed: string; evaluated: string; gap_us: number; same_ms: boolean }
type Capture = {
  n: number; waited: boolean; waiters: Waiter[]; approval: string; pricing: string; approvalTries: number; pricingTries: number; reviewedAt: string; evaluatedAt: string
  stored: Stored | null; state: string | undefined; original: boolean; failing: string[]
}

async function main() {
  for (const [name, value] of Object.entries({ baseUrl, adminEmail, adminPassword, org })) if (!value) throw new Error(`missing integration env for ${name}`)
  console.log(`[${TAG}] diagnosis run ${runId} at HEAD ${git('rev-parse HEAD')} on branch ${git('rev-parse --abbrev-ref HEAD')} against ${baseUrl}`)
  const changedOwners = git('diff --name-only origin/main...HEAD').split(/\r?\n/).filter((p) => p && !/a6-t074-diagnosis|^backend\/package\.json$/.test(p))
  const httpCall = (path: string, init?: RequestInit) => callApi(baseUrl, path, init)
  const signIn = async (email: string, password: string) => {
    const res = await httpCall('/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: baseUrl }, body: JSON.stringify({ email, password }) })
    return { status: res.status, cookie: extractCookieHeader(res.setCookies) }
  }
  const admin = await signIn(adminEmail, adminPassword)
  if (admin.status !== 200) throw new Error(`sign-in failed (${admin.status})`)
  const as = (cookie: string) => (init: RequestInit = {}) => ({ ...init, headers: { ...init.headers, 'Content-Type': 'application/json', Cookie: cookie } })
  const asAdmin = as(admin.cookie)
  type Who = (init?: RequestInit) => RequestInit
  const api = async (method: string, path: string, body?: unknown, who: Who = asAdmin) => {
    const res = await httpCall(path, who(body === undefined ? { method } : { method, body: JSON.stringify(body) }))
    return { status: res.status, body: res.body as any }
  }
  const post = (path: string, body: unknown, who: Who = asAdmin) => api('POST', path, body, who)
  const must = <T extends { id?: string }>(label: string, body: T) => {
    if (!body?.id) throw new Error(`fixture ${label} could not be created through its owner route: ${JSON.stringify(body).slice(0, 250)}`)
    return body as T & { id: string }
  }
  const creatorId = (await prisma.user.findFirstOrThrow({ where: { email: adminEmail }, select: { id: true } })).id
  const key = (suffix: string) => `${runId}-${suffix}`
  const authContext = await auth.$context
  const adminRole = await prisma.role.findUniqueOrThrow({ where: { code: 'ORG_ADMIN' }, select: { id: true } })
  const provisionReviewer = async (label: string) => {
    const email = `${runId.toLowerCase()}-${label}@reviewers.sbn.test`
    const secretValue = randomBytes(24).toString('base64url')
    const user = await authContext.internalAdapter.createUser({ email, name: `Synthetic reviewer ${label}`, emailVerified: false }, { method: 'email-password' })
    await authContext.internalAdapter.linkAccount({ userId: user.id, providerId: 'credential', issuer: 'local:credential', accountId: user.id, password: await authContext.password.hash(secretValue) })
    const membership = await prisma.organizationMembership.create({ data: { organizationId: org, userId: user.id } })
    await prisma.membershipRole.create({ data: { membershipId: membership.id, roleId: adminRole.id } })
    const signed = await signIn(email, secretValue)
    if (signed.status !== 200) throw new Error(`fixture reviewer ${label} could not sign in (${signed.status})`)
    return { id: user.id as string, membershipId: membership.id, who: as(signed.cookie) }
  }
  const B = await provisionReviewer('b')
  const authority = (claimId: string, who: Who = asAdmin) => api('GET', `/api/claims/${claimId}/review-authority`, undefined, who)
  const patient = must('patient', (await post(`/api/organizations/${org}/patients`, { givenName: 'Synthetic', familyName: `${runId}-P`, dateOfBirth: '1990-01-01' })).body)
  const facility = must('facility', (await post(`/api/organizations/${org}/facilities`, { name: `${runId} facility` })).body)
  const profile = must('profile', (await post(`/api/facilities/${facility.id}/regulatory-profiles`, { jurisdictionCode: 'AE-DU', regulatoryAuthorityCode: 'DHA', effectiveFrom: '2025-01-01', effectiveTo: null })).body)
  if ((await post(`/api/facility-regulatory-profiles/${profile.id}/activate`, {})).status !== 200) throw new Error('fixture profile activation failed')
  const clinician = must('clinician', (await post(`/api/organizations/${org}/clinicians`, { displayName: `${runId} clinician` })).body)
  must('assignment', (await post(`/api/clinicians/${clinician.id}/facility-assignments`, { facilityId: facility.id, effectiveFrom: '2025-01-01', effectiveTo: null })).body)
  const svcB = must('service B', (await post(`/api/organizations/${org}/services`, { internalCode: key('SB'), displayName: 'Synthetic service B' })).body)
  const procA = must('procedure A', (await post(`/api/organizations/${org}/procedure-codes`, { internalCode: key('PA'), displayName: 'Synthetic procedure A', codeSystem: 'SYNTHETIC', externalCode: key('XA') })).body)
  const dx: { id: string }[] = []
  for (const letter of ['A', 'B', 'C']) dx.push(must(`diagnosis ${letter}`, (await post(`/api/organizations/${org}/diagnosis-codes`, { code: key(`DX${letter}`), displayName: `Synthetic diagnosis ${letter}` })).body))

  const payer = must('payer', (await post(`/api/organizations/${org}/payers`, { displayName: `${runId} payer` })).body)
  const contract = must('contract', (await post(`/api/organizations/${org}/provider-contracts`, { contractKey: key('C'), displayName: `${runId} contract`, payerId: payer.id, effectiveFrom: '2025-01-01', effectiveTo: null })).body)
  must('contract facility', (await post(`/api/provider-contracts/${contract.id}/contract-facilities`, { facilityId: facility.id })).body)
  const schedule = must('schedule', (await post(`/api/provider-contracts/${contract.id}/tariff-schedules`, { tariffKey: key('T'), displayName: `${runId} tariff` })).body)
  const version = must('version', (await post(`/api/tariff-schedules/${schedule.id}/versions`, { version: key('V'), effectiveFrom: '2026-01-01', effectiveTo: null })).body)
  must('rate A', (await post(`/api/tariff-schedule-versions/${version.id}/rates`, { selectorKind: 'PROCEDURE_CODE', procedureCodeId: procA.id, modifierCodes: [], currencyCode: 'AED', unitTariffAmount: '125.2500' })).body)
  must('rate B', (await post(`/api/tariff-schedule-versions/${version.id}/rates`, { selectorKind: 'SERVICE', serviceId: svcB.id, modifierCodes: [], currencyCode: 'AED', unitTariffAmount: '12.1250' })).body)
  if ((await post(`/api/tariff-schedule-versions/${version.id}/verification`, { verificationStatus: 'VERIFIED' })).status !== 200) throw new Error('fixture: the tariff version could not be verified')
  const world = { payerId: payer.id as string, contractId: contract.id as string, scheduleId: schedule.id as string, versionId: version.id as string }

  const plainContext = async (encounterId: string) => {
    const row = await prisma.encounter.findUniqueOrThrow({ where: { id: encounterId }, select: { facilityId: true, facilityRegulatoryProfileId: true, serviceDate: true } })
    return {
      serviceDate: formatDateOnly(row.serviceDate) as string, facilityId: row.facilityId, facilityRegulatoryProfileId: row.facilityRegulatoryProfileId,
      insuranceMembershipId: null, payerId: world.payerId as string | null, tpaId: null, networkId: null, insuranceProductId: null,
      providerContractId: world.contractId as string | null, tariffScheduleId: world.scheduleId as string | null, tariffScheduleVersionId: world.versionId as string | null,
    }
  }
  const finding = (outcome: string, overrides: Record<string, unknown> = {}) => ({ layer: 'TECHNICAL', outcome, findingCode: `SYNTHETIC_${outcome}`, message: 'Synthetic finding.', ...overrides })
  const recordRun = async (encounterId: string, activityIds: string[], diagnosisIds: string[]) => {
    const contextSnapshot = await plainContext(encounterId)
    const findings = [
      finding('WARNING', { layer: 'CODING' }),
      ...activityIds.map((encounterActivityId) => finding('PASS', { encounterActivityId })),
      ...diagnosisIds.map((encounterDiagnosisId) => finding('PASS', { layer: 'CODING', encounterDiagnosisId })),
    ]
    const result = await prisma.$transaction(async (tx) => recordValidationRunInTransaction({ encounterId, contextSnapshot, validatorVersion: 'A5-VAL-1', findings }, creatorId, tx))
    if (!result.ok) throw new Error(`a valid synthetic run was refused by the A5.7 recorder: ${result.message}`)
    return result.value.id
  }
  const setPointers = async (lineId: string, claimDiagnosisIds: string[]) => {
    const res = await api('PUT', `/api/claim-lines/${lineId}/diagnosis-pointers`, { claimDiagnosisIds })
    if (res.status !== 200) throw new Error(`fixture pointers refused with ${res.status}: ${JSON.stringify(res.body).slice(0, 200)}`)
  }

  type Spec = { lineCount?: number; spareDiagnoses?: number; roles?: string[] }
  // An Encounter with two activities (1.5 x procedure A, 1 x service B = AED 200.01 when priced), its
  // diagnoses named by one READY run, its Claim (created by the creator Admin), one line per activity (or
  // the first lineCount), one ClaimDiagnosis per role and every line pointing to the PRIMARY.
  const draftClaim = async (label: string, spec: Spec = {}) => {
    const encounter = must(label, (await post(`/api/patients/${patient.id}/encounters`, { facilityId: facility.id, clinicianId: clinician.id, serviceDate: SERVICE_DATE, insuranceMembershipId: null })).body)
    const activityIds: string[] = []
    for (const activity of [{ procedureCodeId: procA.id, quantity: '1.5' }, { serviceId: svcB.id, quantity: '1' }]) activityIds.push(must(`${label} activity`, (await post(`/api/encounters/${encounter.id}/activities`, activity)).body).id)
    const roles = spec.roles ?? ['PRIMARY']
    const encounterDiagnosisIds: string[] = []
    for (let i = 0; i < roles.length + (spec.spareDiagnoses ?? 0); i += 1)
      encounterDiagnosisIds.push(must(`${label} encounter diagnosis`, (await post(`/api/encounters/${encounter.id}/diagnoses`, { diagnosisCodeId: dx[i].id })).body).id)
    const validationRunId = await recordRun(encounter.id, activityIds, encounterDiagnosisIds)
    const readiness = await post(`/api/validation-runs/${validationRunId}/readiness-assessments`, {})
    if (readiness.status !== 201 || readiness.body?.state !== 'READY_FOR_REVIEW') throw new Error(`fixture ${label}: a valid READY assessment was refused with ${readiness.status}`)
    const claim = must(`${label} claim`, (await post(`/api/pre-claim-readiness-assessments/${readiness.body.id}/claims`, {})).body)
    const lineIds: string[] = []
    for (const activityId of activityIds.slice(0, spec.lineCount ?? activityIds.length)) lineIds.push(must('line', (await post(`/api/claims/${claim.id}/lines`, { encounterActivityId: activityId })).body).id)
    const claimDiagnosisIds: string[] = []
    for (let i = 0; i < roles.length; i += 1) claimDiagnosisIds.push(must('claim diagnosis', (await post(`/api/claims/${claim.id}/diagnoses`, { encounterDiagnosisId: encounterDiagnosisIds[i], roleCode: roles[i] })).body).id)
    for (const lineId of lineIds) await setPointers(lineId, [claimDiagnosisIds[0]])
    return { encounterId: encounter.id as string, claimId: claim.id as string, activityIds, encounterDiagnosisIds, claimDiagnosisIds, lineIds, validationRunId }
  }
  const price = async (claimId: string) => {
    const res = await post(`/api/claims/${claimId}/pricing-runs`, {})
    if (res.status !== 201) throw new Error(`fixture pricing refused with ${res.status}: ${JSON.stringify(res.body).slice(0, 200)}`)
    return res.body as any
  }
  const assess = async (claimId: string, pricingRunId: string, who: Who = asAdmin) => {
    const res = await post(`/api/claims/${claimId}/draft-assessments`, { pricingRunId }, who)
    if (res.status !== 201) throw new Error(`fixture assessment refused with ${res.status}: ${JSON.stringify(res.body).slice(0, 200)}`)
    return res.body as { id: string; outcome: string; assemblyFingerprint: string; pricingRunId: string; createdByUserId: string }
  }
  // A Claim, its exact PRICED run and its REVIEWABLE assessment, all created by the creator Admin.
  const reviewable = async (label: string, spec: Spec = {}) => {
    const claim = await draftClaim(label, spec)
    const pricing = await price(claim.claimId)
    const assessment = await assess(claim.claimId, pricing.id)
    if (assessment.outcome !== 'REVIEWABLE') throw new Error(`fixture ${label}: expected a REVIEWABLE assessment, got ${assessment.outcome}`)
    return { ...claim, pricing, assessment }
  }
  type Assessed = { id: string; assemblyFingerprint: string }
  const approveBody = (a: Assessed) => ({ draftAssessmentId: a.id, assemblyFingerprint: a.assemblyFingerprint, decisionCode: 'APPROVE' })
  const stateOf = async (claimId: string) => (await authority(claimId)).body?.state as string | undefined

  const reviewDecisionOf = (claimId: string, body: Record<string, unknown>, reviewer = B.id) => recordReviewDecision(claimId, body, reviewer)

  // Who waits for whom right now, from the server's own view: every backend blocked by another one, with the start of both
  // transactions. A transaction's now() is its start, so these are the instants the two owners will store.
  const waitersNow = () =>
    prisma.$queryRaw<Waiter[]>`
      SELECT w.pid AS waiter, to_char(w.xact_start AT TIME ZONE 'UTC', 'HH24:MI:SS.US') AS waiter_started, w.wait_event_type, left(regexp_replace(w.query, '\\s+', ' ', 'g'), 60) AS waiter_query,
             pg_blocking_pids(w.pid) AS blockers, to_char(b.xact_start AT TIME ZONE 'UTC', 'HH24:MI:SS.US') AS blocker_started, b.state AS blocker_state
        FROM pg_stat_activity w LEFT JOIN pg_stat_activity b ON b.pid = (pg_blocking_pids(w.pid))[1]
       WHERE w.datname = current_database() AND cardinality(pg_blocking_pids(w.pid)) > 0`
  const storedTimes = async (decisionId: string, pricingRunId: string) =>
    (
      await prisma.$queryRaw<Stored[]>`
        SELECT to_char(e.reviewed_at AT TIME ZONE 'UTC', 'HH24:MI:SS.US') AS reviewed, to_char(p.evaluated_at AT TIME ZONE 'UTC', 'HH24:MI:SS.US') AS evaluated,
               round(extract(epoch FROM (p.evaluated_at - e.reviewed_at)) * 1000000)::int AS gap_us, date_trunc('milliseconds', p.evaluated_at) = date_trunc('milliseconds', e.reviewed_at) AS same_ms
          FROM claim_review_events e, claim_pricing_runs p WHERE e.id = ${decisionId}::uuid AND p.id = ${pricingRunId}::uuid`
    )[0] ?? null

  // Probes are one-shot, so each one arms itself again: it counts every try of a transaction. Only the first approval try is held.
  const arm = () => {
    clearConcurrencyProbes()
    const tries = { approval: 0, pricing: 0 }
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let reached: () => void = () => {}
    const arrived = new Promise<void>((resolve) => (reached = resolve))
    const approvalProbe = async () => {
      tries.approval += 1
      setConcurrencyProbe('claimReview.claim_locked', approvalProbe)
      if (tries.approval > 1) return
      reached()
      await held
    }
    const pricingProbe = async () => {
      tries.pricing += 1
      setConcurrencyProbe('claimPricing.create', pricingProbe)
    }
    setConcurrencyProbe('claimReview.claim_locked', approvalProbe)
    setConcurrencyProbe('claimPricing.create', pricingProbe)
    return { arrived, release, tries }
  }

  const once = async (n: number): Promise<Capture> => {
    const K4 = await reviewable(`race pricing ${n}`)
    const hold4 = arm()
    // From here to the release: the statements of T074, with one read of the server's activity view during the wait.
    const approve4 = reviewDecisionOf(K4.claimId, approveBody(K4.assessment))
    await Promise.race([hold4.arrived, approve4])
    const pricing4 = createPricingRun(K4.claimId, {}, creatorId)
    const [settled, waiters] = await Promise.all([settledWithin(pricing4, 600), pause(300).then(waitersNow)])
    hold4.release()
    const [r4Approve, r4Pricing] = await Promise.all([approve4, pricing4])
    clearConcurrencyProbes()
    const waited = !settled
    const state = await stateOf(K4.claimId)
    const reviewedAt = r4Approve.ok ? r4Approve.value.decision.reviewedAt : ''
    const evaluatedAt = r4Pricing.ok ? r4Pricing.value.evaluatedAt : ''
    const parts = { 'the pricing waited': waited, 'the approval succeeded': r4Approve.ok, 'the pricing succeeded': r4Pricing.ok, 'evaluatedAt is later than reviewedAt (JavaScript dates)': new Date(evaluatedAt) > new Date(reviewedAt), 'the approval is current': state === 'APPROVED_CURRENT' }
    return {
      n, waited, waiters, approval: r4Approve.ok ? r4Approve.value.authority.state : r4Approve.code, pricing: r4Pricing.ok ? r4Pricing.value.overallResult : r4Pricing.code, approvalTries: hold4.tries.approval, pricingTries: hold4.tries.pricing, reviewedAt, evaluatedAt,
      stored: r4Approve.ok && r4Pricing.ok ? await storedTimes(r4Approve.value.decision.id, r4Pricing.value.id) : null, state,
      original: Object.values(parts).every(Boolean), failing: Object.entries(parts).filter(([, ok]) => !ok).map(([name]) => name),
    }
  }
  const lineOf = (c: Capture) => {
    const w = c.waiters[0]
    return `#${c.n} T074 condition ${c.original ? 'true' : `FALSE (not met: ${c.failing.join('; ')})`} | ${w ? `backend ${w.waiter} (transaction started ${w.waiter_started}) waits on ${w.wait_event_type} for backend ${w.blockers.join(',')} (started ${w.blocker_started}, ${w.blocker_state})` : 'NO WAITING BACKEND SEEN'} | waited ${c.waited} | approval ${c.approval} in ${c.approvalTries} try, pricing ${c.pricing} in ${c.pricingTries} | stored reviewed_at ${c.stored?.reviewed} evaluated_at ${c.stored?.evaluated} gap ${c.stored?.gap_us} us | answered ${c.reviewedAt} / ${c.evaluatedAt} | final ${c.state}`
  }

  const began = Date.now()
  const all: Capture[] = []
  while (all.length < AT_MOST && Date.now() - began < TIME_LIMIT_MS && (all.length < AT_LEAST || all.filter((c) => !c.original).length < ENOUGH_FAILURES)) {
    const c = await once(all.length + 1)
    all.push(c)
    console.log(lineOf(c))
  }

  const failures = all.filter((c) => !c.original)
  const numbers = (list: Capture[]) => (list.length ? list.map((c) => `#${c.n}`).join(', ') : 'none')
  const not = (ok: (c: Capture) => boolean) => all.filter((c) => !ok(c))
  const gaps = all.map((c) => c.stored?.gap_us ?? NaN).sort((a, b) => a - b)
  const at = (q: number) => gaps[Math.min(gaps.length - 1, Math.floor(q * gaps.length))]
  const locked = not((c) => c.waited && c.waiters.length === 1 && c.waiters[0].wait_event_type === 'Lock' && c.waiters[0].blockers.length === 1)
  const linked = not((c) => c.waiters[0]?.waiter_started === c.stored?.evaluated && c.waiters[0]?.blocker_started === c.stored?.reviewed)
  const answers = not((c) => c.approval === 'APPROVED_CURRENT' && c.pricing === 'PRICED' && c.approvalTries === 1 && c.pricingTries === 1)
  const states = not((c) => c.state === 'APPROVED_CURRENT')
  const order = not((c) => (c.stored?.gap_us ?? -1) > 0)
  const unexplained = not((c) => c.original === !(c.stored?.same_ms ?? false))
  const otherCause = failures.filter((c) => c.failing.length !== 1 || !c.failing[0].startsWith('evaluatedAt'))
  console.log('')
  console.log(`[${TAG}] ${all.length} repetitions in ${Math.round((Date.now() - began) / 1000)} s; the T074 condition was false in ${failures.length} (${numbers(failures)}); gap between the two stored instants: min ${gaps[0]}, median ${at(0.5)}, 90% ${at(0.9)}, max ${gaps[gaps.length - 1]} us`)
  check('T001', 'Accepted code unchanged', changedOwners.length === 0, changedOwners.length ? `changed: ${changedOwners.join(', ')}` : 'this branch differs from main only by this diagnosis and its npm script')
  check('T002', 'The pricing waits for the approval on a database lock', locked.length === 0, `in every repetition exactly one backend was blocked, on a Lock, by exactly one other, and the pricing had not finished after 600 ms; otherwise: ${numbers(locked)}`)
  check('T003', 'The waiting pair is this approval and this pricing', linked.length === 0, `the start of the blocked transaction is the stored evaluated_at, and the start of the blocking one is the stored reviewed_at, to the microsecond; otherwise: ${numbers(linked)}`)
  check('T004', 'Both succeed at the first try', answers.length === 0, `every approval APPROVED_CURRENT, every pricing PRICED, one transaction each; otherwise: ${numbers(answers)}`)
  check('T005', 'The final approval state is APPROVED_CURRENT', states.length === 0, `otherwise: ${numbers(states)}`)
  check('T006', 'The stored instants are in the right order', order.length === 0, `evaluated_at is later than reviewed_at in microseconds; otherwise: ${numbers(order)}`)
  check('T007', 'The T074 failure was reproduced', failures.length > 0, failures.length > 0 ? 'at least one repetition made the original condition false' : 'NOT reproduced, so this run explains nothing')
  check('T008', 'Only the timestamp comparison ever fails', otherCause.length === 0, `no failing repetition misses another part of the condition; otherwise: ${numbers(otherCause)}`)
  check('T009', 'It fails exactly when both fall into one millisecond', unexplained.length === 0, `the condition is false if and only if reviewed_at and evaluated_at share a millisecond, which a JavaScript date cannot tell apart; otherwise: ${numbers(unexplained)}`)
  console.log(`[${TAG}] automated summary: ${passed}/${passed + failed} PASS`)
  if (failed > 0) process.exitCode = 1
}

main()
  .catch((error) => {
    console.error(`[${TAG}] stopped before a result:`, error)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
