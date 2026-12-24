import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import { prisma } from '../../shared/database/prisma.ts'
import { formatDateOnly } from '../../shared/rules/date-only.ts'
import { callApi, extractCookieHeader } from '../a1-foundation/integration.http.ts'
import { clearConcurrencyProbes, setConcurrencyProbe } from '../../shared/testing/concurrency-probe.ts'
import { recordValidationRunInTransaction } from '../../modules/validation-run/validation-run.recorder.ts'
import { createPricingRun } from '../../modules/claim-pricing/claim-pricing.service.ts'
import { createDraftAssessment } from '../../modules/claim-draft/claim-draft.service.ts'

// Diagnosis of A6.4 T109 "Pricing waits for assessment". Diagnosis only: it is not part of any module's acceptance, it changes
// no accepted file, and it is not meant to be merged.
//
// T109 holds a draft assessment at its Claim lock, starts a pricing run of the same Claim, sees that the pricing has not
// finished after 600 ms, releases the assessment and compares four things in one condition. Its printed line does not say which
// one failed. This file repeats exactly that scenario, with the same owner functions, the same probe and the same 600 ms, on
// a new Claim each time, and records which backend waits for which, both transactions' start times, both answers, both
// stored timestamps and what is stored in the end. Nothing is retried, no wait is lengthened and no result is left out.
//
// Both owners read the database time into a JavaScript date before they store it, so both stored times are the start of
// their transaction cut to the millisecond. The real starts are read from the server while the pricing waits.
//
// The fixture code below is A6.5's, copied from its harness. Every value is synthetic.

const TAG = 'A6.4-T109'
let passed = 0
let failed = 0
function check(id: string, title: string, condition: boolean, detail: string) {
  if (condition) passed += 1
  else failed += 1
  console.log(`[${TAG}] ${id} ${title} ${'.'.repeat(Math.max(3, 58 - title.length))} ${condition ? 'PASS' : 'FAIL'} - ${detail}`)
}
const git = (args: string) => (spawnSync('git', args.split(' '), { encoding: 'utf8' }).stdout ?? '').trim()
const runId = `T109-${Date.now()}`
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
type Stored = { assessed: string; priced: string; same_ms: boolean; assessments: number; pricing_runs: number }
type Capture = {
  n: number; waited: boolean; waiters: Waiter[]; assessment: string; pricing: string; assessmentTries: number; pricingTries: number; assessedAt: string; pricedAt: string
  ownRun: boolean; stored: Stored | null; original: boolean; failing: string[]
}

async function main() {
  for (const [name, value] of Object.entries({ baseUrl, adminEmail, adminPassword, org })) if (!value) throw new Error(`missing integration env for ${name}`)
  console.log(`[${TAG}] diagnosis run ${runId} at HEAD ${git('rev-parse HEAD')} on branch ${git('rev-parse --abbrev-ref HEAD')} against ${baseUrl}`)
  const changedOwners = git('diff --name-only origin/main...HEAD').split(/\r?\n/).filter((p) => p && !/a6-t(074|109)-diagnosis|^backend\/package\.json$/.test(p))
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
  // The Claim of T109: its structure and one PRICED run.
  const raceClaim = async (label: string) => {
    const claim = await draftClaim(label)
    return { ...claim, run: await price(claim.claimId) }
  }

  // Who waits for whom right now, from the server's own view: every backend blocked by another one, with the start of both
  // transactions. A transaction's now() is its start, so these are the instants the two owners will store.
  const waitersNow = () =>
    prisma.$queryRaw<Waiter[]>`
      SELECT w.pid AS waiter, to_char(w.xact_start AT TIME ZONE 'UTC', 'HH24:MI:SS.US') AS waiter_started, w.wait_event_type, left(regexp_replace(w.query, '\\s+', ' ', 'g'), 60) AS waiter_query,
             pg_blocking_pids(w.pid) AS blockers, to_char(b.xact_start AT TIME ZONE 'UTC', 'HH24:MI:SS.US') AS blocker_started, b.state AS blocker_state
        FROM pg_stat_activity w LEFT JOIN pg_stat_activity b ON b.pid = (pg_blocking_pids(w.pid))[1]
       WHERE w.datname = current_database() AND cardinality(pg_blocking_pids(w.pid)) > 0`
  const storedTimes = async (claimId: string, assessmentId: string, pricingRunId: string) =>
    (
      await prisma.$queryRaw<Stored[]>`
        SELECT to_char(a.evaluated_at AT TIME ZONE 'UTC', 'HH24:MI:SS.US') AS assessed, to_char(p.evaluated_at AT TIME ZONE 'UTC', 'HH24:MI:SS.US') AS priced,
               date_trunc('milliseconds', a.evaluated_at) = date_trunc('milliseconds', p.evaluated_at) AS same_ms,
               (SELECT count(*)::int FROM claim_draft_assessments WHERE claim_id = ${claimId}::uuid) AS assessments, (SELECT count(*)::int FROM claim_pricing_runs WHERE claim_id = ${claimId}::uuid) AS pricing_runs
          FROM claim_draft_assessments a, claim_pricing_runs p WHERE a.id = ${assessmentId}::uuid AND p.id = ${pricingRunId}::uuid`
    )[0] ?? null

  // Probes are one-shot, so each one arms itself again: it counts every try of a transaction. Only the first assessment try is held.
  const arm = () => {
    clearConcurrencyProbes()
    const tries = { assessment: 0, pricing: 0 }
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let reached: () => void = () => {}
    const arrived = new Promise<void>((resolve) => (reached = resolve))
    const assessmentProbe = async () => {
      tries.assessment += 1
      setConcurrencyProbe('claimDraft.claim_locked', assessmentProbe)
      if (tries.assessment > 1) return
      reached()
      await held
    }
    const pricingProbe = async () => {
      tries.pricing += 1
      setConcurrencyProbe('claimPricing.create', pricingProbe)
    }
    setConcurrencyProbe('claimDraft.claim_locked', assessmentProbe)
    setConcurrencyProbe('claimPricing.create', pricingProbe)
    return { arrived, release, tries }
  }

  const once = async (n: number): Promise<Capture> => {
    const C9 = await raceClaim(`race assessment vs pricing ${n}`)
    const hold9 = arm()
    // From here to the release: the statements of T109, with one read of the server's activity view during the wait.
    const assess9 = createDraftAssessment(C9.claimId, { pricingRunId: C9.run.id }, creatorId)
    await Promise.race([hold9.arrived, assess9])
    const pricing9 = createPricingRun(C9.claimId, {}, creatorId)
    const [settled, waiters] = await Promise.all([settledWithin(pricing9, 600), pause(300).then(waitersNow)])
    hold9.release()
    const [r9Assess, r9Pricing] = await Promise.all([assess9, pricing9])
    clearConcurrencyProbes()
    const waited = !settled
    const assessedAt = r9Assess.ok ? r9Assess.value.evaluatedAt : ''
    const pricedAt = r9Pricing.ok ? r9Pricing.value.evaluatedAt : ''
    const parts = { 'the pricing waited': waited, 'the assessment succeeded': r9Assess.ok, 'the pricing succeeded': r9Pricing.ok, 'the pricing time is later than the assessment time (JavaScript dates)': new Date(pricedAt) > new Date(assessedAt) }
    return {
      n, waited, waiters, assessment: r9Assess.ok ? r9Assess.value.outcome : r9Assess.code, pricing: r9Pricing.ok ? r9Pricing.value.overallResult : r9Pricing.code, assessmentTries: hold9.tries.assessment, pricingTries: hold9.tries.pricing, assessedAt, pricedAt,
      ownRun: r9Assess.ok && r9Assess.value.pricingRunId === C9.run.id, stored: r9Assess.ok && r9Pricing.ok ? await storedTimes(C9.claimId, r9Assess.value.id, r9Pricing.value.id) : null,
      original: Object.values(parts).every(Boolean), failing: Object.entries(parts).filter(([, ok]) => !ok).map(([name]) => name),
    }
  }
  const lineOf = (c: Capture) => {
    const w = c.waiters[0]
    return `#${c.n} T109 condition ${c.original ? 'true' : `FALSE (not met: ${c.failing.join('; ')})`} | ${w ? `backend ${w.waiter} (transaction started ${w.waiter_started}) waits on ${w.wait_event_type} for backend ${w.blockers.join(',')} (started ${w.blocker_started}, ${w.blocker_state})` : 'NO WAITING BACKEND SEEN'} | waited ${c.waited} | assessment ${c.assessment} in ${c.assessmentTries} try, pricing ${c.pricing} in ${c.pricingTries} | stored assessment ${c.stored?.assessed} pricing ${c.stored?.priced} | answered ${c.assessedAt} / ${c.pricedAt} | final ${c.stored?.assessments} assessment of ${c.ownRun ? 'its own' : 'ANOTHER'} run, ${c.stored?.pricing_runs} pricing runs`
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
  // The real distance between the two starts, in microseconds, from the server's own view.
  const micros = (t: string | null | undefined) => (t ? t.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) * 1e6 : NaN)
  const gaps = all.map((c) => Math.round(micros(c.waiters[0]?.waiter_started) - micros(c.waiters[0]?.blocker_started))).sort((a, b) => a - b)
  const cutToMs = (t: string | null | undefined) => (t ? `${t.slice(0, -3)}000` : 'none')
  const locked = not((c) => c.waited && c.waiters.length === 1 && c.waiters[0].wait_event_type === 'Lock' && c.waiters[0].blockers.length === 1)
  const linked = not((c) => cutToMs(c.waiters[0]?.waiter_started) === c.stored?.priced && cutToMs(c.waiters[0]?.blocker_started) === c.stored?.assessed)
  const answers = not((c) => c.assessment === 'REVIEWABLE' && c.pricing === 'PRICED' && c.assessmentTries === 1 && c.pricingTries === 1)
  const states = not((c) => c.ownRun && c.stored?.assessments === 1 && c.stored?.pricing_runs === 2)
  const order = not((c) => micros(c.waiters[0]?.waiter_started) > micros(c.waiters[0]?.blocker_started))
  const unexplained = not((c) => c.original === !(c.stored?.same_ms ?? false))
  const otherCause = failures.filter((c) => c.failing.length !== 1 || !c.failing[0].startsWith('the pricing time'))
  console.log('')
  console.log(`[${TAG}] ${all.length} repetitions in ${Math.round((Date.now() - began) / 1000)} s; the T109 condition was false in ${failures.length} (${numbers(failures)}); distance between the two real starts: min ${gaps[0]}, median ${gaps[Math.floor(gaps.length / 2)]}, max ${gaps[gaps.length - 1]} us`)
  check('T001', 'Accepted code unchanged', changedOwners.length === 0, changedOwners.length ? `changed: ${changedOwners.join(', ')}` : 'this branch differs from main only by this diagnosis and its npm script')
  check('T002', 'The pricing waits for the assessment on a lock', locked.length === 0, `in every repetition exactly one backend was blocked, on a Lock, by exactly one other, and the pricing had not finished after 600 ms; otherwise: ${numbers(locked)}`)
  check('T003', 'The waiting pair is this assessment and this pricing', linked.length === 0, `each stored time is the start of the blocking or the blocked transaction, cut to the millisecond; otherwise: ${numbers(linked)}`)
  check('T004', 'Both succeed at the first try', answers.length === 0, `every assessment REVIEWABLE, every pricing PRICED, one try each; otherwise: ${numbers(answers)}`)
  check('T005', 'The final records are right', states.length === 0, `one assessment, of the run it was given, and two pricing runs; otherwise: ${numbers(states)}`)
  check('T006', 'The pricing really started later', order.length === 0, `in microseconds, from the server's view of both transactions; otherwise: ${numbers(order)}`)
  check('T007', 'The T109 failure was reproduced', failures.length > 0, failures.length > 0 ? 'at least one repetition made the original condition false' : 'NOT reproduced, so this run explains nothing')
  check('T008', 'Only the timestamp comparison ever fails', otherCause.length === 0, `no failing repetition misses another part of the condition; otherwise: ${numbers(otherCause)}`)
  check('T009', 'It fails exactly when both fall into one millisecond', unexplained.length === 0, `the condition is false if and only if both stored times share a millisecond; otherwise: ${numbers(unexplained)}`)
  console.log(`[${TAG}] automated summary: ${passed}/${passed + failed} PASS`)
  if (failed > 0) process.exitCode = 1
}

main()
  .catch((error) => {
    console.error(`[${TAG}] stopped before a result:`, error)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
