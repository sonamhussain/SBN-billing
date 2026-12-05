import { useState, type FormEvent } from 'react'
import { readApiError } from '../../shared/api-error.ts'

// A9.1 — minimal read-only engineering check that shows the claims-exchange profile scope of one facility, route and
// environment, and optionally one configuration version of it. Synthetic development data only. The page reads once on
// request, never records an event, never polls, keeps nothing in browser storage and logs nothing. A credential or
// certificate reference is shown only as present or absent; its value never reaches this page. An internally reviewed
// configuration is not a connection, a certification, an onboarding approval or a right to transmit.

type ScopeView = {
  contractVersion: string
  routeType: string
  environment: string
  scopeState: string
  latestVersion: { versionId: string; configurationFingerprintSha256: string; state: string; currentUsability: string; blockingReasons: string[] } | null
  chain: { versionId: string; sequenceOfRegister: number; state: string }[]
  evaluatedOn: string
  credentialValidity: string
  externalOnboarding: string
  transmissionAuthority: string
}

type VersionView = {
  versionId: string
  state: string
  facilityRegulatoryProfile: { jurisdictionCode: string; regulatoryAuthorityCode: string }
  credentialSecretReference: { present: boolean }
  certificateSecretReference: { present: boolean }
  onboardingEvidence: { issuer: string; retrievedOn: string; validUntil: string | null; checksumSha256: string | null }
  supersedesVersionId: string | null
  configurationFingerprintSha256: string
  events: { eventId: string; sequence: number; eventCode: string; decisionCode: string | null; reasonCode: string | null; actorMembershipId: string; recordedAt: string }[]
  currentUsability: string
  blockingReasons: string[]
}

const ROUTES = [
  { routeType: 'DUBAI_DHPO_ECLAIMLINK', environment: 'SANDBOX' },
  { routeType: 'DUBAI_DHPO_ECLAIMLINK', environment: 'PRODUCTION' },
  { routeType: 'CONTROLLED_SYNTHETIC', environment: 'SYNTHETIC' },
]

async function readJson<T>(path: string): Promise<T> {
  const response = await fetch(path)
  if (!response.ok) {
    const apiError = await readApiError(response)
    throw new Error(`${apiError.message} (requestId: ${apiError.requestId ?? 'unknown'})`)
  }
  return (await response.json()) as T
}

export default function ClaimsExchangeProfileCheck() {
  const [facilityId, setFacilityId] = useState('')
  const [route, setRoute] = useState(0)
  const [versionId, setVersionId] = useState('')
  const [scope, setScope] = useState<ScopeView | null>(null)
  const [version, setVersion] = useState<VersionView | null>(null)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)

  async function handleRead(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setNotice('')
    setScope(null)
    setVersion(null)
    const base = `/api/facilities/${facilityId.trim()}/claims-exchange-profiles`
    const { routeType, environment } = ROUTES[route]
    try {
      setScope(await readJson<ScopeView>(`${base}/scopes/${routeType}/${environment}`))
      if (versionId.trim() !== '') setVersion(await readJson<VersionView>(`${base}/${versionId.trim()}`))
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Request failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="mt-6 border-t border-slate-200 pt-6">
      <h2 className="text-lg font-semibold text-slate-900">Claims Exchange Profile Check (A9.1)</h2>
      <p className="mt-1 text-sm text-slate-600">
        Synthetic development data only, read only. Shows the internally reviewed configuration of one facility, route and environment. Nothing is connected, certified or
        sent; transmission authority is never granted here and credential references are shown only as present or absent.
      </p>

      <form className="mt-4 grid gap-2" onSubmit={handleRead}>
        <input className="rounded-md border border-slate-300 px-3 py-2" value={facilityId} onChange={(event) => setFacilityId(event.target.value)} placeholder="Facility UUID" aria-label="Facility UUID" />
        <select className="rounded-md border border-slate-300 px-3 py-2" value={route} onChange={(event) => setRoute(Number(event.target.value))} aria-label="Route and environment">
          {ROUTES.map((option, index) => (
            <option key={`${option.routeType}-${option.environment}`} value={index}>
              {option.routeType} / {option.environment}
            </option>
          ))}
        </select>
        <input className="rounded-md border border-slate-300 px-3 py-2" value={versionId} onChange={(event) => setVersionId(event.target.value)} placeholder="Version UUID (optional)" aria-label="Version UUID" />
        <button className="rounded-md bg-slate-900 px-4 py-2 text-white disabled:opacity-50" disabled={busy} type="submit">
          Read profile (read only)
        </button>
      </form>

      {notice && <p className="mt-3 text-sm text-slate-700">{notice}</p>}

      {scope && (
        <div className="mt-3 rounded-md bg-slate-100 p-3 text-sm text-slate-800">
          <p>
            {scope.routeType} / {scope.environment}: {scope.scopeState} (evaluated on {scope.evaluatedOn})
          </p>
          {scope.latestVersion && (
            <p className="break-all">
              latest {scope.latestVersion.versionId}: {scope.latestVersion.state}, {scope.latestVersion.currentUsability}
              {scope.latestVersion.blockingReasons.length > 0 && ` — ${scope.latestVersion.blockingReasons.join(', ')}`}
            </p>
          )}
          <p>
            credential validity {scope.credentialValidity}; external onboarding {scope.externalOnboarding}; transmission {scope.transmissionAuthority}
          </p>
          <ol className="mt-2 grid gap-1">
            {scope.chain.map((entry) => (
              <li key={entry.versionId} className="break-all">
                #{entry.sequenceOfRegister} {entry.versionId} — {entry.state}
              </li>
            ))}
          </ol>
        </div>
      )}

      {version && (
        <div className="mt-3 rounded-md bg-slate-100 p-3 text-sm text-slate-800">
          <p className="break-all">
            {version.versionId}: {version.state}, {version.currentUsability}
            {version.blockingReasons.length > 0 && ` — ${version.blockingReasons.join(', ')}`}
          </p>
          <p>
            {version.facilityRegulatoryProfile.jurisdictionCode} / {version.facilityRegulatoryProfile.regulatoryAuthorityCode}; credential reference{' '}
            {version.credentialSecretReference.present ? 'present' : 'absent'}; certificate reference {version.certificateSecretReference.present ? 'present' : 'absent'}
          </p>
          <p>
            evidence from {version.onboardingEvidence.issuer}, retrieved {version.onboardingEvidence.retrievedOn}, valid until {version.onboardingEvidence.validUntil ?? 'open'},
            checksum {version.onboardingEvidence.checksumSha256 ? 'recorded' : 'not recorded'}
          </p>
          <p className="break-all">fingerprint {version.configurationFingerprintSha256}</p>
          <ol className="mt-2 grid gap-1">
            {version.events.map((item) => (
              <li key={item.eventId} className="break-all">
                {item.sequence}. {item.recordedAt} — {item.eventCode} {item.decisionCode ?? ''} {item.reasonCode ?? ''} — membership {item.actorMembershipId}
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  )
}
