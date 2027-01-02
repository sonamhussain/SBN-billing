import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ClaimStructure } from '../../src/features/claim/ClaimStructure.tsx'
import type { PreClaimA6Handoff } from '../../src/features/readiness/readiness.types.ts'
import { PermissionProvider } from '../../src/shared/auth/PermissionProvider.tsx'
import { OrganizationContext } from '../../src/shared/organization/organization-context.ts'

const permissions = ['claimLine.read', 'claimLine.create', 'claimLine.update', 'claimDiagnosis.read', 'claimDiagnosis.update', 'encounterActivity.read', 'encounterDiagnosis.read']
const source = (id: string) => ({ encounterActivityId: id, serviceId: null, procedureCodeId: null, quantity: '1', unitCode: null, modifierCodes: [] })
const line = (activityId: string, sequence: number) => ({ id: `line-${activityId}`, claimId: 'claim-1', sequence, removedAt: null, claimDiagnosisIds: [], source: source(activityId) })
const activity = (id: string) => ({ ...source(id), id, encounterId: 'encounter-1', removedAt: null })
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

let saved: string[]
let writes: string[]
let scrolledTo: string[]

beforeEach(() => {
  saved = ['A', 'B']
  writes = []
  scrolledTo = []
  Element.prototype.scrollIntoView = function (this: Element) { scrolledTo.push(this.textContent ?? '') }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (init?.method && init.method !== 'GET') {
      writes.push(`${init.method} ${url}`)
      return response({ error: { code: 'CLAIM_LINE_SOURCE_ALREADY_ACTIVE', message: 'already on this claim', requestId: 'request-1' } }, 409)
    }
    if (url.endsWith('/lines')) return response({ items: saved.map((id, index) => line(id, index + 1)) })
    if (url.endsWith('/activities')) return response({ items: ['A', 'B', 'C'].map(activity) })
    if (url.endsWith('/diagnoses')) return response({ items: [] })
    throw new Error(`unexpected request ${url}`)
  }))
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <OrganizationContext.Provider value={{ organizationId: 'org-1', organizationName: 'Synthetic', permissions }}>
        <PermissionProvider permissions={permissions}>
          <ClaimStructure
            encounterId="encounter-1"
            claimId="claim-1"
            handoff={{ exactReferences: { encounterActivityIds: ['A', 'B', 'C'], encounterDiagnosisIds: [] } } as unknown as PreClaimA6Handoff}
            writable
            writesBlocked={false}
            onBusyChange={() => undefined}
            onStructureChanged={() => undefined}
            onDataConflictChange={() => undefined}
            onStaleConflict={async () => undefined}
            onRefreshHandoff={async () => undefined}
          />
        </PermissionProvider>
      </OrganizationContext.Provider>
    </QueryClientProvider>,
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
})

const grips = () => screen.findAllByRole('button', { name: /^Reorder line/ })
const shownOrder = () => screen.getAllByText(/^Source activity: /).slice(0, 2).map((row) => row.textContent)

test('an order changed in another tab is shown, not overwritten, and its message is scrolled to', async () => {
  const [, second] = await grips()
  expect(scrolledTo).toEqual([])
  saved = ['B', 'A']
  fireEvent.keyDown(second, { key: 'ArrowUp' })
  await waitFor(() => expect(scrolledTo).toEqual([expect.stringContaining('The structure changed while you were viewing it.')]))
  expect(screen.getByRole('alert').textContent).toContain('move the row again to confirm')
  expect(shownOrder()).toEqual(['Source activity: B', 'Source activity: A'])
  expect(writes).toEqual([])
})

test('a refused change is scrolled to each time, even with the same message', async () => {
  const add = await screen.findByRole('button', { name: 'Add service line' })
  await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false))
  for (const attempt of [1, 2]) {
    fireEvent.click(screen.getByRole('button', { name: 'Add service line' }))
    await waitFor(() => expect(scrolledTo).toHaveLength(attempt))
    expect(scrolledTo.at(-1)).toContain('CLAIM_LINE_SOURCE_ALREADY_ACTIVE')
    await waitFor(() => expect((screen.getByRole('button', { name: 'Add service line' }) as HTMLButtonElement).disabled).toBe(false))
  }
  expect(writes).toEqual(['POST /api/claims/claim-1/lines', 'POST /api/claims/claim-1/lines'])
})

test('Escape from Link diagnoses returns focus to the line button', async () => {
  const link = await screen.findAllByRole('button', { name: 'Link diagnoses' }).then((buttons) => buttons[0])
  fireEvent.click(link)
  await screen.findByRole('dialog', { name: 'Link line to diagnoses' })
  fireEvent.keyDown(document, { key: 'Escape' })
  await waitFor(() => expect(document.activeElement).toBe(link))
})
