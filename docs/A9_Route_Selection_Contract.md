# A9.2 Claims Exchange Adapter Contracts & Route Selection — Register (A9-ROUTE-SELECT-1)

A9.2 is **candidate-selection infrastructure only**. For one facility, one claims-exchange route and one environment
it reads A9.1's published configuration facts and A2's facility identity in one read-only snapshot, checks that those
facts agree with each other, and returns at most one route candidate. A route candidate is **never** permission to
connect or transmit: `transportAuthorized` is `false` in every response. A9.2 has no persistence, no external call,
no secret retrieval, no mapping, no dispatch and no transmission.

## Approval record

- **Contract:** `A9-ROUTE-SELECT-1`, with the adapter interface `A9-ADAPTER-INTERFACE-1`, as specified in the A9.2
  Contract Approval Packet **v3** (8 December 2026).
- **History:**
  - v1 (7 December 2026) received CONDITIONAL ARCHITECTURE APPROVAL with four corrections;
  - v2 (8 December 2026) received CONDITIONAL ARCHITECTURE APPROVAL: the four corrections and the consistency checks
    K1–K11 were accepted, decisions **C1** and **C2** were approved, and three clarifications were requested;
  - v3 incorporates those three clarifications only.
- **Final confirmation:** FINAL ARCHITECTURE APPROVAL of packet **v3**, given on **2026-12-08** by the **architecture
  owner (auditor)**, for contract `A9-ROUTE-SELECT-1`. The approval reviewed packet v3 together with the implementation
  at HEAD `3060605cb7a34e90f692049ff007f256a680edf6` and its two trial runs (129/130, only T005 failing while this
  record read PENDING; E1–E8 PASS). It found the three v2 clarifications implemented (authoritative history order,
  timestamp-aware determinism, exact `supports()` semantics) and requested no further architectural or functional
  change. It is not engineering FINAL PASS and not merge authorization.
- **Implementation timing (disclosed):** the implementation was started on **2026-12-08**, after packet v3 was
  written and **before** FINAL ARCHITECTURE APPROVAL was given, by the head developer's decision. The architecture
  owner's v2 review had asked that no feature branch or product code begin before that approval. The implementation
  follows packet v3 exactly; the architecture owner reviewed it at the pushed SHA. The later approval does not make
  the original start gate retrospectively satisfied: the start-gate condition "no product code before FINAL
  ARCHITECTURE APPROVAL" was not met.

## Confirmed decisions

| ID | Point | Decision (v2 review) |
|---|---|---|
| **C1** | `ROUTE_ENVIRONMENT_MISMATCH` | **Approved:** removed. The reason vocabulary has 8 values. An unsupported combination is a 400 `VALIDATION_ERROR`, never a candidate. |
| **C2** | Malformed facility UUID | **Approved:** 404, identical to a missing facility (the existing privacy-safe behaviour) |

## Start gate

| Package | PR | Merge | Accepted HEAD |
|---|---|---|---|
| A8.10 (FINAL PASS) | #110 | `1991bc49eb5578cbf4b46a6707287906f6fb91b4` | `c5b544c` (identical tree) |
| A9.1 (FINAL PASS) | #114 | `5cd1bc2cd046dcec8123dae037e8a0f977acf3c0` | `7d57ef3` (identical tree) |

- **Owner readers consumed.** A9.1 `getProfileScopeOn(facilityId, routeType, environment, tx)` and
  `getProfileVersionOn(facilityId, versionId, tx)`; A2 `findFacilityById(id, db)`.
- **Branch.** `feature/a9-2-route-selection` is cut from clean, synchronized `origin/main` at `5cd1bc2`.

## Scope (§9 allowlist, as delivered)

**New:**
- `backend/src/modules/claims-exchange-route/`: `route.types.ts`, `route.validation.ts`, `route.selector.ts`,
  `route.registry.ts`, `route.service.ts`, `route.route.ts`, `route.selector.test.ts`, `route.validation.test.ts`;
- the harness `backend/src/integration/a9-route-selection/`;
- this register.

**Additive lines only:**
- `backend/src/app.ts`: one import and one `app.use`;
- `backend/package.json`: one script, `test:a9:route-selection`;
- `tools/regression/pr-suite.txt`: the PR suite is `test:a9:route-selection`.

**Unchanged:** every A1–A9.1 module, permission, migration, harness, contract and record, and every CRG-01
boundary. There is no migration, table, column or trigger, no new permission, no new error code, no dependency and
no frontend change.

## Contract register (`A9-ROUTE-SELECT-1`)

| Kind | Controlled values |
|---|---|
| Route types (A9.1's export) | `DUBAI_DHPO_ECLAIMLINK`, `CONTROLLED_SYNTHETIC` |
| Environments (A9.1's export) | `SYNTHETIC`, `SANDBOX`, `PRODUCTION` |
| Candidate statuses | `ROUTE_CANDIDATE`, `CONFIGURATION_ONLY`, `NOT_SELECTABLE` |
| Reasons (fixed order) | `PROFILE_ABSENT`, `PROFILE_NOT_REVIEWED`, `PROFILE_RETURNED`, `PROFILE_SUSPENDED`, `EVIDENCE_EXPIRED`, `CUSTODY_NOT_ELIGIBLE`, `REGULATORY_SCOPE_CHANGED`, `TRANSPORT_GATE_NOT_ESTABLISHED` |
| Refusal codes | `VALIDATION_ERROR` (400), `NOT_FOUND` (404), `INTEGRITY_CONFLICT` (409) |

`ROUTE_ENVIRONMENT_MISMATCH` does not exist (C1). `INTEGRITY_CONFLICT` is an HTTP refusal only, never a status.

**Frozen interface:**

```ts
interface RouteCandidate {
  contractVersion: 'A9-ROUTE-SELECT-1'
  organizationId: string
  facilityId: string
  routeType: RouteType
  environment: Environment
  profileVersionId: string | null
  profileFingerprintSha256: string | null
  regulatoryProfileId: string | null
  status: CandidateStatus
  reasons: readonly Reason[]      // fixed order; empty only for ROUTE_CANDIDATE
  transportAuthorized: false
  evaluatedAt: string             // transaction_timestamp() of the read snapshot, ISO 8601 UTC, milliseconds
}
interface ClaimsExchangeAdapterContract {
  readonly routeType: RouteType
  readonly adapterContractVersion: 'A9-ADAPTER-INTERFACE-1'
  supports(candidate: RouteCandidate): boolean
}
```

There is no `send`, `fetch`, `serialize`, `connect` or `credentials` member, and no boolean meaning "ready to send".

## Route matrix

| Route type | Environment | Possible results |
|---|---|---|
| `DUBAI_DHPO_ECLAIMLINK` | `SANDBOX` | `ROUTE_CANDIDATE` when A9.1 reports it usable; otherwise `NOT_SELECTABLE` |
| `DUBAI_DHPO_ECLAIMLINK` | `PRODUCTION` | `CONFIGURATION_ONLY` `[TRANSPORT_GATE_NOT_ESTABLISHED]` when `PRODUCTION_NOT_ENABLED` is A9.1's only blocking reason; otherwise `NOT_SELECTABLE`. Never `ROUTE_CANDIDATE`. |
| `CONTROLLED_SYNTHETIC` | `SYNTHETIC` | `ROUTE_CANDIDATE` when A9.1 reports it usable; otherwise `NOT_SELECTABLE` |
| `CONTROLLED_SYNTHETIC` | `SANDBOX`, `PRODUCTION` | 400 `VALIDATION_ERROR` (unregistered pair) |
| `DUBAI_DHPO_ECLAIMLINK` | `SYNTHETIC` | 400 `VALIDATION_ERROR` (unregistered pair) |
| any unknown, malformed, case or whitespace variant | — | 400 `VALIDATION_ERROR` |

A scope with no configuration is `NOT_SELECTABLE` `[PROFILE_ABSENT]` with every version field null.

**Mapping of A9.1 blocking reasons:**

| A9.1 blocking reason | A9.2 reason |
|---|---|
| `NOT_REVIEWED` | `PROFILE_NOT_REVIEWED` |
| `RETURNED` | `PROFILE_RETURNED` |
| `SUSPENDED` | `PROFILE_SUSPENDED` |
| `EVIDENCE_EXPIRED` | `EVIDENCE_EXPIRED` |
| `CUSTODY_INVALID` | `CUSTODY_NOT_ELIGIBLE` |
| `REGULATORY_PROFILE_NOT_CURRENT` | `REGULATORY_SCOPE_CHANGED` |
| `PRODUCTION_NOT_ENABLED` | `TRANSPORT_GATE_NOT_ESTABLISHED` |
| `REGULATORY_PROFILE_AMBIGUOUS` | none: 409 `INTEGRITY_CONFLICT` (K11) |

## Owner map

| Fact | Owner | How A9.2 reads it |
|---|---|---|
| Facility identity and organization | A2 | `findFacilityById(id, tx)` |
| Configuration version, fingerprint, state, usability, blocking reasons, history chain | A9.1 | `getProfileScopeOn` and `getProfileVersionOn` on the same transaction |
| Bound regulatory profile id | A9.1 (bound A2 profile) | the version view's `facilityRegulatoryProfile.id` |
| `evaluatedAt` | the database | `transaction_timestamp()` of the snapshot |
| Candidate status and reasons | **A9.2** | the pure selector, from the facts above only |

A9.2 imports none of A9.1's reducer, usability evaluator, regulatory selector or repository, runs no raw query on an
A2 or A9.1 table, and recomputes no evidence expiry, custody validity, regulatory currentness or history.

## Owner-fact consistency (K1–K11)

Every check must hold before any candidate. Any failure is 409 `INTEGRITY_CONFLICT` with a fixed message and no
database text.

| # | Check |
|---|---|
| K1 | Both views carry `contractVersion = 'A9-PROFILE-1'`. |
| K2 | Every enumerated value is known from A9.1's exported vocabularies. |
| K3 | `transmissionAuthority = 'NOT_GRANTED'`, `credentialValidity = 'NOT_ESTABLISHED'`, `externalOnboarding = 'NOT_ESTABLISHED'` in both views. |
| K4 | `NO_CONFIGURATION` ⇔ `latestVersion === null` ⇔ an empty chain. |
| K5 | Scope state equals the latest version's state; the chain tail is the latest version; the chain is consumed in A9.1's order and never re-sorted; `sequenceOfRegister` strictly increases; no version id repeats; every earlier entry is terminal; the version view's `supersedesVersionId` is the previous chain entry (or null). |
| K6 | The scope view echoes the validated request. |
| K7 | The version view's id, fingerprint, facility, route, environment and state equal the scope view's latest version and request. |
| K8 | The version view's usability, blocking reasons and `evaluatedOn` equal the scope view's; `evaluatedAt`'s date equals `evaluatedOn`. |
| K9 | State and usability are structurally consistent; reasons are unique and in A9.1's fixed order. |
| K10 | The A2 facility identity matches the A9.1 views. |
| K11 | `REGULATORY_PROFILE_AMBIGUOUS` is present. |

Any A9.1 refusal other than `NOT_FOUND` is also a 409.

## Adapter registry and `supports()`

`route.registry.ts` holds exactly two frozen descriptors, one per route type, each with `adapterContractVersion:
'A9-ADAPTER-INTERFACE-1'` and no member other than `routeType`, `adapterContractVersion` and `supports`.

`supports(candidate)` is pure and total: it reads only its argument, never mutates it, never throws, has no clock,
I/O or network, and returns the same answer for the same input. It returns `true` only when all of S1–S9 hold:

| # | Condition |
|---|---|
| S1 | A plain object with exactly the `RouteCandidate` key set |
| S2 | `contractVersion === 'A9-ROUTE-SELECT-1'` |
| S3 | `status === 'ROUTE_CANDIDATE'` with an empty `reasons` array |
| S4 | `transportAuthorized === false` |
| S5 | `routeType` is the descriptor's route type |
| S6 | `environment` can yield a candidate on that route: `SANDBOX` for Dubai, `SYNTHETIC` for synthetic |
| S7 | `organizationId`, `facilityId`, `profileVersionId`, `regulatoryProfileId` are lowercase canonical UUIDs |
| S8 | `profileFingerprintSha256` is 64 lowercase hexadecimal characters |
| S9 | `evaluatedAt` is a valid ISO 8601 UTC timestamp |

`true` means compatibility only. It is never permission to connect or transmit, and no code path uses it to
authorize anything.

## Determinism of `evaluatedAt`

`evaluatedAt` is constant within one snapshot. An identical fixed snapshot with the same timestamp gives
byte-identical output. Separate calls may carry different timestamps: every other field is equal, and each
`evaluatedAt` is validated on its own.

## Permissions and route

| # | Route | Permissions |
|---|---|---|
| R1 | `GET /api/facilities/:facilityId/claims-exchange-route-candidates/:routeType/:environment` | `facility.read` **and** `integrationProfile.read` |

| Condition | Response |
|---|---|
| No session | 401 `UNAUTHENTICATED`, before any lookup |
| Facility missing, malformed or foreign, or the caller is not a member | 404 `NOT_FOUND`, identical in every case |
| Member without either permission | 403 `FORBIDDEN` |
| Malformed, unknown or unregistered route/environment; any query string or body | 400 `VALIDATION_ERROR` |
| Owner refusal or failed consistency check | 409 `INTEGRITY_CONFLICT` |
| Valid scope | 200 with the candidate |

No permission is created. A9.1's permissions, routes and responses are unchanged. There is no POST, PUT, PATCH or
DELETE, no search, no secret retrieval and no outbound call.

**Exported function.** `selectRouteCandidateOf(facilityId, routeType, environment, tx)` performs **no
authorization**. It must be called only from an already authorized context. In A9.2 its only caller is R1, after
both permission checks. A later module may call it only under its own approved authorization.

## Snapshot and persistence

All reads of one selection share one `withReadSnapshot` transaction (REPEATABLE READ, READ ONLY). Nothing is locked,
written, journaled or audited. A database failure is a truthful operational error, never a candidate. There is no
migration, table, column, trigger or business writer.

## Output safety

No candidate, error or A9.2 log line contains an endpoint reference, vault locator, credential or certificate
reference (not even whether one is present), onboarding evidence, patient or member identifier, secret, payload or
remote URL. No network, HTTP-client, DNS, XML/XSD, SOAP or FHIR module is imported.

## Acceptance runs

There are two official runs of T001–T130 at the exact pushed HEAD, as two GitHub Actions jobs on fresh runners, and
a third job compares their evidence (E1–E8). The full historical chain runs nested (A9.1 → A8.10 → … → A1) with the
CRG gates, and the original nested logs are kept with SHA-256.

## Handoff

- **To A9.3 onward.** A later module receives only a `RouteCandidate`: the exact version id, the configuration
  fingerprint, the bound regulatory profile id, the status, the reasons and `transportAuthorized: false`. It
  receives no reference value, no secret, no vault access and no right to send.
- **Route binding.** A9.2 binds nothing to a ClaimSubmission; A9.5 owns durable route binding.
- **Before any use.** No candidate may be used to connect to, test against or send anything to any external system
  until A10 (security, operations and secret-custody readiness), A11 (production readiness and launch governance)
  and separate external clearance by the relevant authority and payer are complete and recorded. A10-RISK-01 stays
  OPEN.
- **What A9.2 does not claim.** A9.2 engineering completion is not an exchange mapping, credential activation, payer
  contact, remittance import, automatic sending, financial assertion, regulatory approval or production approval.
