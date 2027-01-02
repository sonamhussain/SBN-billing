import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { PricingHistory } from '../../src/features/claim/PricingHistory.tsx'
import { claimKeys } from '../../src/features/claim/claim.queries.ts'
import { PermissionProvider } from '../../src/shared/auth/PermissionProvider.tsx'

const summary = {
  id: 'run-1',
  claimId: 'claim-1',
  tariffScheduleVersionId: 'tariff-1',
  evaluatedAt: '2026-12-30T10:00:00Z',
  overallResult: 'PRICED',
  lineCount: 1,
  pricedCount: 1,
  currencyCode: 'AED',
  totalExtendedTariffAmount: '10',
}

const run = {
  ...summary,
  lines: [{
    claimLineId: 'line-1',
    encounterActivityId: 'activity-1',
    lineSequenceAtEvaluation: 1,
    outcome: 'PRICED',
    tariffRateId: 'rate-1',
    unitTariffAmount: '10',
    quantityAtEvaluation: '1',
    extendedTariffAmount: '10',
    currencyCode: 'AED',
  }],
}

function wrapper(client: QueryClient, permissions = ['claimPricing.read', 'claimPricing.create']) {
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>
      <PermissionProvider permissions={permissions}>{children}</PermissionProvider>
    </QueryClientProvider>
  )
}

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  cleanup()
})

test('a refused run list hides cached selected-run amounts', async () => {
  let listStatus = 200
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/pricing-runs') && init?.method !== 'POST') {
      return listStatus === 200 ? response({ items: [summary] }) : response({ code: 'FORBIDDEN', message: 'denied' }, 403)
    }
    if (url.includes('/claim-pricing-runs/run-1')) return response(run)
    throw new Error(`unexpected request ${url}`)
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const user = userEvent.setup()
  const view = render(
    <PricingHistory organizationId="org-1" claimId="claim-1" structureWritable writesBlocked={false} onStaleConflict={async () => undefined} />,
    { wrapper: wrapper(client) },
  )
  await user.click(await screen.findByRole('button', { name: 'Inspect run' }))
  await screen.findByText('Total 10 AED')
  listStatus = 403
  await client.invalidateQueries({ queryKey: claimKeys.pricingRuns('org-1', 'claim-1') })
  await waitFor(() => expect(screen.queryByText('Total 10 AED')).toBeNull())
  view.unmount()
})

test('reopening during a pending pricing mutation keeps the claim locked', async () => {
  let resolvePost!: (value: Response) => void
  const postPending = new Promise<Response>((resolve) => { resolvePost = resolve })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/pricing-runs') && init?.method === 'POST') return postPending
    if (url.includes('/pricing-runs') && init?.method !== 'POST') return response({ items: [] })
    throw new Error(`unexpected request ${url}`)
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const user = userEvent.setup()
  const first = render(
    <PricingHistory organizationId="org-1" claimId="claim-1" structureWritable writesBlocked={false} onStaleConflict={async () => undefined} />,
    { wrapper: wrapper(client) },
  )
  await user.click(await screen.findByRole('button', { name: 'Run pricing' }))
  await screen.findByRole('button', { name: 'Running pricing…' })
  first.unmount()
  render(
    <PricingHistory organizationId="org-1" claimId="claim-1" structureWritable writesBlocked={false} onStaleConflict={async () => undefined} />,
    { wrapper: wrapper(client) },
  )
  const reopened = await screen.findByRole('button', { name: 'Running pricing…' })
  expect((reopened as HTMLButtonElement).disabled).toBe(true)
  resolvePost(response(run, 201))
})

test('choosing a run scrolls to its details, and choosing it again scrolls again', async () => {
  const scrolledTo: string[] = []
  Element.prototype.scrollIntoView = function (this: Element) { scrolledTo.push(this.textContent ?? '') }
  try {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/claim-pricing-runs/run-1')) return response(run)
      if (url.includes('/pricing-runs') && init?.method === 'POST') return response(run, 201)
      if (url.includes('/pricing-runs')) return response({ items: [summary] })
      throw new Error(`unexpected request ${url}`)
    }))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    const user = userEvent.setup()
    render(
      <PricingHistory organizationId="org-1" claimId="claim-1" structureWritable writesBlocked={false} onStaleConflict={async () => undefined} />,
      { wrapper: wrapper(client) },
    )
    const inspect = await screen.findByRole('button', { name: 'Inspect run' })
    expect(scrolledTo).toEqual([])
    await user.click(inspect)
    await waitFor(() => expect(scrolledTo.at(-1)).toContain('Total 10 AED'))
    const afterInspect = scrolledTo.length
    await user.click(screen.getByRole('button', { name: 'Selected run' }))
    expect(scrolledTo).toHaveLength(afterInspect + 1)
    await user.click(screen.getByRole('button', { name: 'Run pricing' }))
    await waitFor(() => expect(scrolledTo.length).toBeGreaterThan(afterInspect + 1))
    expect(scrolledTo.at(-1)).toContain('Total 10 AED')
  } finally {
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  }
})

test('without history access, every further pricing run needs its own Run again step', async () => {
  const requests: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    requests.push(method)
    if (String(input).includes('/pricing-runs') && method === 'POST') return response({ ...run, id: `run-${requests.length}` }, 201)
    throw new Error(`unexpected request ${method} ${String(input)}`)
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const user = userEvent.setup()
  render(
    <PricingHistory organizationId="org-1" claimId="claim-1" structureWritable writesBlocked={false} onStaleConflict={async () => undefined} />,
    { wrapper: wrapper(client, ['claimPricing.create']) },
  )
  for (const attempt of [1, 2, 3]) {
    await user.click(await screen.findByRole('button', { name: 'Run pricing' }))
    await screen.findByText(new RegExp(`Pricing run run-${attempt} was saved successfully`))
    const again = await screen.findByRole('button', { name: 'Run again' })
    expect((again as HTMLButtonElement).disabled).toBe(false)
    expect(requests).toHaveLength(attempt)
    await user.click(again)
    await screen.findByRole('button', { name: 'Run pricing' })
    expect(requests).toHaveLength(attempt)
  }
  expect(requests).toEqual(['POST', 'POST', 'POST'])
})
