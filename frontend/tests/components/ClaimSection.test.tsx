import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ClaimSection } from '../../src/features/claim/ClaimSection.tsx'
import { PermissionProvider } from '../../src/shared/auth/PermissionProvider.tsx'
import { OrganizationContext } from '../../src/shared/organization/organization-context.ts'

// The whole claim section against a scripted server: the four gaps of the re-audit at 6dedf6c.
const permissions = [
  'claim.read', 'claim.create', 'preClaimA6Handoff.read', 'claimPricing.read', 'claimPricing.create', 'claimLine.read',
  'claimLine.create', 'claimDiagnosis.read', 'encounterActivity.read', 'encounterDiagnosis.read', 'validationRun.read', 'codingRelease.read',
]
const assessment = {
  id: 'assessment-1', validationRunId: 'validation-1', readinessPolicyVersion: 'A5-READY-1', state: 'READY_FOR_REVIEW',
  assessedAt: '2026-12-30T10:00:00Z', createdAt: '2026-12-30T10:00:00Z',
}
const claim = {
  id: 'claim-1', encounterId: 'encounter-1', preClaimReadinessAssessmentId: assessment.id, claimContractVersion: 'A6-CLAIM-1',
  handoffSchemaVersion: 'PreClaimA6HandoffV1', createdByUserId: 'user-1', createdAt: '2026-12-30T10:00:00Z',
  source: { validationRunId: assessment.validationRunId, readinessState: 'READY_FOR_REVIEW' },
}
const handoff = (activityIds: string[]) => ({
  schemaVersion: 'PreClaimA6HandoffV1', readinessAssessmentId: assessment.id, readinessPolicyVersion: 'A5-READY-1',
  readinessState: 'READY_FOR_REVIEW', assessedAt: assessment.assessedAt,
  validationRun: { id: assessment.validationRunId, validatorVersion: 'A5-VAL-1', evaluatedAt: assessment.assessedAt, encounterId: 'encounter-1' },
  findingSummary: { total: 0, pass: 0, warning: 0, restrict: 0, fail: 0 }, findingRefs: [],
  exactReferences: {
    encounterActivityIds: activityIds, encounterDiagnosisIds: [], eligibilityVerificationIds: [], priorAuthorizationVersionIds: [],
    authorizationLineIds: [], evidenceRequirementIds: [], evidenceArtifactVersionIds: [], ruleVersionIds: [],
    governingSourceVersionIds: [], referenceDatasetVersionIds: [],
  },
})
const activity = (id: string) => ({
  id, encounterId: 'encounter-1', serviceId: null, procedureCodeId: null, quantity: '1', unitCode: null, modifierCodes: [], removedAt: null,
})
const run = {
  id: 'run-1', claimId: claim.id, tariffScheduleVersionId: 'tariff-1', evaluatedAt: '2026-12-30T11:00:00Z', overallResult: 'PRICED',
  lineCount: 0, pricedCount: 0, currencyCode: 'AED', totalExtendedTariffAmount: '0', lines: [],
}
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const refusal = (code: string, status = 409) => response({ error: { code, message: 'refused', requestId: 'request-1' } }, status)

type Answer = () => Response | Promise<Response>
let server: { claims: unknown[]; runs: unknown[]; handoff: Answer; receipts: Answer; createClaim: Answer; addLine: Answer; price: Answer }
let requests: string[]
const sent = (request: string) => requests.filter((entry) => entry === request).length
const HANDOFF = 'GET /api/pre-claim-readiness-assessments/assessment-1/a6-handoff'
const RECEIPTS = 'GET /api/validation-runs/validation-1/coding-receipts'
const CREATE = 'POST /api/pre-claim-readiness-assessments/assessment-1/claims'
const PRICE = 'POST /api/claims/claim-1/pricing-runs'
const ADD = 'POST /api/claims/claim-1/lines'

beforeEach(() => {
  requests = []
  server = {
    claims: [claim],
    runs: [],
    handoff: () => response(handoff(['A', 'B'])),
    receipts: () => response({ validationRunId: 'validation-1', validatorVersion: 'A5-VAL-2', verificationStatus: 'VERIFIED_AS_RECORDED', manifest: { manifestId: 'manifest-1', manifestSha256: 'a'.repeat(64), receiptCount: 0, receipts: [] } }),
    createClaim: () => response(claim, 201),
    addLine: () => refusal('CLAIM_SOURCE_NOT_IN_HANDOFF'),
    price: () => response(run, 201),
  }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = `${init?.method ?? 'GET'} ${String(input)}`
    requests.push(request)
    if (request === HANDOFF) return server.handoff()
    if (request === RECEIPTS) return server.receipts()
    if (request === CREATE) return server.createClaim()
    if (request === PRICE) return server.price()
    if (request === ADD) return server.addLine()
    if (request === 'GET /api/encounters/encounter-1/claims') return response({ items: server.claims })
    if (request === 'GET /api/claims/claim-1') return response(claim)
    if (request === 'GET /api/claims/claim-1/pricing-runs') return response({ items: server.runs })
    if (request === 'GET /api/claims/claim-1/lines' || request === 'GET /api/claims/claim-1/diagnoses') return response({ items: [] })
    if (request === 'GET /api/encounters/encounter-1/activities') return response({ items: ['A', 'B'].map(activity) })
    if (request === 'GET /api/encounters/encounter-1/diagnoses') return response({ items: [] })
    throw new Error(`unexpected request ${request}`)
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function show(client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 15_000 }, mutations: { retry: 0 } } })) {
  const view = render(
    <QueryClientProvider client={client}>
      <OrganizationContext.Provider value={{ organizationId: 'org-1', organizationName: 'Synthetic', permissions }}>
        <PermissionProvider permissions={permissions}>
          <ClaimSection encounterId="encounter-1" selectedAssessment={assessment} blocked={false} />
        </PermissionProvider>
      </OrganizationContext.Provider>
    </QueryClientProvider>,
  )
  return { client, view }
}
const button = (name: string) => screen.findByRole('button', { name }) as Promise<HTMLButtonElement>
const press = async (name: string) => {
  const target = await button(name)
  await waitFor(() => expect(target.disabled).toBe(false))
  await userEvent.click(target)
}
const addButtons = () => screen.getAllByRole('button', { name: 'Add service line' }) as HTMLButtonElement[]
const writesOpen = () => waitFor(() => {
  expect((screen.getByRole('button', { name: 'Run pricing' }) as HTMLButtonElement).disabled).toBe(false)
  expect(addButtons().every((add) => !add.disabled)).toBe(true)
})
// Long enough for every scripted answer to arrive, so a block that only lasts while loading is caught.
const settle = () => new Promise((resolve) => setTimeout(resolve, 80))
const writesHeld = async () => {
  await settle()
  expect((await button('Run pricing')).disabled).toBe(true)
  expect(addButtons().every((add) => add.disabled)).toBe(true)
}

test('1: after a superseded readiness, refreshing the claims does not re-enable Create claim', async () => {
  server.claims = []
  server.createClaim = () => refusal('READINESS_SUPERSEDED_BY_NEWER_VALIDATION')
  show()
  const superseded = () => refusal('READINESS_SUPERSEDED_BY_NEWER_VALIDATION')
  const create = await button('Create claim')
  await waitFor(() => expect(create.disabled).toBe(false))
  let answer!: (value: Response) => void
  server.handoff = () => new Promise<Response>((resolve) => { answer = resolve })
  await userEvent.click(create)
  await press('Refresh encounter claims')
  await settle()
  expect((await button('Create claim')).disabled).toBe(true)
  server.handoff = superseded
  answer(superseded())
  await button('Refresh handoff')
  await settle()
  expect((await button('Create claim')).disabled).toBe(true)
  expect(sent(CREATE)).toBe(1)
  server.handoff = () => response(handoff(['A', 'B']))
  await press('Refresh handoff')
  await waitFor(async () => expect((await button('Create claim')).disabled).toBe(false))
})

test('2: reopening a claim reads the handoff again before any write', async () => {
  show()
  await press('Open claim')
  await writesOpen()
  await press('Close claim')
  await settle()
  const before = sent(HANDOFF)
  let answer!: (value: Response) => void
  server.handoff = () => new Promise<Response>((resolve) => { answer = resolve })
  await press('Open claim')
  await writesHeld()
  expect(sent(HANDOFF)).toBe(before + 1)
  answer(response(handoff(['A', 'B'])))
  await writesOpen()
})

test('2: a claim whose readiness was superseded meanwhile reopens read-only', async () => {
  server.runs = [run]
  show()
  await press('Open claim')
  await writesOpen()
  await press('Close claim')
  await settle()
  server.handoff = () => refusal('READINESS_SUPERSEDED_BY_NEWER_VALIDATION')
  await press('Open claim')
  await screen.findAllByText(/READINESS_SUPERSEDED_BY_NEWER_VALIDATION/)
  await settle()
  expect((await button('Run pricing')).disabled).toBe(true)
  expect(screen.queryByRole('button', { name: 'Add service line' })).toBeNull()
  expect((await button('Inspect run')).disabled).toBe(false)
})

test('3: CLAIM_SOURCE_NOT_IN_HANDOFF holds edits and pricing until the source is no longer offered', async () => {
  const { client, view } = show()
  await press('Open claim')
  await writesOpen()
  await userEvent.click(addButtons()[0])
  await screen.findByText(/The server refused source A/)
  await writesHeld()

  await press('Close claim')
  await press('Open claim')
  await writesHeld()

  // Another assessment chosen and this one again: the section is mounted anew.
  view.unmount()
  show(client)
  await press('Open claim')
  await writesHeld()

  // The refreshed handoff still offers A: nothing is resolved.
  await press('Refresh claim and encounter sources')
  await writesHeld()

  server.handoff = () => response(handoff(['B']))
  await press('Refresh claim and encounter sources')
  await writesOpen()
  expect(screen.queryByText(/The server refused source A/)).toBeNull()
  expect(addButtons()).toHaveLength(1)
  expect(sent(ADD)).toBe(1)
})

test('4: a pricing reply lost after the claim was reopened holds every write until the runs are checked', async () => {
  let lose!: (reason: Error) => void
  server.price = () => new Promise<Response>((_, reject) => { lose = reject })
  show()
  await press('Open claim')
  await writesOpen()
  await press('Run pricing')
  await press('Close claim')
  await press('Open claim')
  // The run was saved, only its answer is lost.
  server.runs = [run]
  lose(new TypeError('Failed to fetch'))
  await screen.findByText(/a run may already be saved/)
  await writesHeld()

  await press('Close claim')
  await press('Open claim')
  await screen.findByText(/a run may already be saved/)
  await writesHeld()

  expect(screen.queryByRole('button', { name: 'I have checked the runs' })).toBeNull()
  await press('Refresh claim and pricing history')
  await button('I have checked the runs')
  await button('Inspect run')
  await writesHeld()
  await press('I have checked the runs')
  await writesOpen()
  expect(sent(PRICE)).toBe(1)
})

test('4: a pricing request lost while the claim is closed is still held on reopening', async () => {
  let lose!: (reason: Error) => void
  server.price = () => new Promise<Response>((_, reject) => { lose = reject })
  show()
  await press('Open claim')
  await writesOpen()
  await press('Run pricing')
  await press('Close claim')
  lose(new TypeError('Failed to fetch'))
  await settle()
  await press('Open claim')
  await screen.findByText(/a run may already be saved/)
  await writesHeld()
  expect(sent(PRICE)).toBe(1)
})

test('4: a refused pricing request saved nothing, so a refresh alone releases it', async () => {
  server.price = () => refusal('PRICING_COMMERCIAL_CONTEXT_UNRESOLVED')
  show()
  await press('Open claim')
  await writesOpen()
  await press('Run pricing')
  await screen.findByText(/no pricing run was saved/)
  await writesHeld()
  await press('Refresh claim and pricing history')
  await writesOpen()
})

test('receipt verification failure stays visible and blocks writes after details are hidden', async () => {
  const v1 = handoff(['A', 'B'])
  const v2 = {
    ...v1,
    schemaVersion: 'PreClaimA6HandoffV2',
    readinessPolicyVersion: 'A5-READY-2',
    validationRun: { ...v1.validationRun, validatorVersion: 'A5-VAL-2' },
    codingReceipts: { manifestId: 'manifest-1', manifestSha256: 'a'.repeat(64), receiptCount: 0, receipts: [] },
  }
  server.handoff = () => response(v2)
  server.receipts = () => refusal('RECEIPTS_TEMPORARILY_UNAVAILABLE', 500)
  server.claims = []
  show()
  await press('Show receipt details')
  await screen.findByText(/Coding receipt details could not be verified/)
  await press('Hide receipt details')
  await screen.findByText(/A coding receipt check failed for this validation run/)
  expect((await button('Create claim')).disabled).toBe(true)
  expect(sent(RECEIPTS)).toBe(1)
})
