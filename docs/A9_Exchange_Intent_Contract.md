# A9.3 Eligibility & Prior Authorization Exchange Adapter Contracts — Register (A9-EXCHANGE-INTENT-1)

A9.3 is **internal intent planning only**. For one Encounter, one intent kind (`ELIGIBILITY_CHECK` or
`PRIOR_AUTH_CHECK`), one claims-exchange route and one environment, it reads the owners' current facts in one
read-only snapshot and answers whether an exchange of that kind could be **prepared**, and if not, why not. The answer
is an internal descriptor. It is **never** an eligibility or authorization outcome and never permission to connect or
send: `externalRequestAuthorized` is `false` in every response. A9.3 has no persistence, no external call, no secret
retrieval, no mapping, no dispatch and no A5 write.

## Approval record

- **Contract:** `A9-EXCHANGE-INTENT-1`, as specified in the A9.3 Contract Approval Packet **v3** (9 December 2026).
- **History:**
  - v1 (8 December 2026) received CONDITIONAL ARCHITECTURE APPROVAL with four corrections: prior-authorization
    version handling, exact owner-context validation, one deterministic state and reason procedure, and the reason
    vocabulary;
  - v2 (8 December 2026) received CONDITIONAL ARCHITECTURE APPROVAL: the four corrections were accepted, the A5.3
    `sourceRef` fields were approved as historical facts only, A5.2 `findVerificationById()` was approved as the
    verification reader, and two safeguards were requested;
  - v3 incorporates those two safeguards only: the A4.3 commercial-coherence re-check, and the exact
    prior-authorization parent verification.
- **Final confirmation:** FINAL ARCHITECTURE APPROVAL of packet **v3**, given on **2026-12-10** by the
  **architecture owner (auditor)**.
  - Both v2 safeguards were accepted: the A4.3 commercial-coherence re-check, and the exact prior-authorization
    parent verification.
  - The synthetic membership-coherence test procedure was accepted, provided its fixtures are restored and their
    original bytes verified.
  - The review accepted trial run 48334683294 as trial evidence: 129/130 in both runs, T005 the only failure while
    approval was pending, and E1–E8 PASS.
  - One acceptance-harness correction was required before engineering FINAL PASS: T130 must prove the pull request
    itself (see "Acceptance runs").
  - Engineering FINAL PASS and merge authorization remain on HOLD until two official runs at the final pushed HEAD
    pass 130/130.
- **Implementation timing (disclosed):** the implementation was started on **2026-12-09**, after packet v3 was
  written and **before** FINAL ARCHITECTURE APPROVAL was given, by the head developer's decision. The architecture
  owner's v1 and v2 reviews had asked that no feature branch or product implementation begin before that approval.
  The implementation follows packet v3 exactly, and the architecture owner reviews it at the pushed SHA. A later
  approval does not make the original start gate retrospectively satisfied: the start-gate condition "no product code
  before FINAL ARCHITECTURE APPROVAL" was not met.

## Confirmed decisions

| ID | Point | Decision |
|---|---|---|
| **D1** | Request | `kind`, `encounterId`, `routeType` and `environment` are explicit path values; an optional `sourceId` names one exact source. Nothing is guessed or auto-selected. (v1 review, approved) |
| **D2** | Route owner | A9.2 `selectRouteCandidateOf` decides the route on the same transaction. A9.3 reads no A9.1 table. (v1 review, approved) |
| **D3** | PA version | A named version is kept exactly, older or latest. `priorAuthorizationId`, `version` and `laterVersionRecorded` are historical facts only, never applicability, approval, supersession or eligibility for submission. (v2 review, approved) |
| **D4** | Verification reader | A5.2 `findVerificationById()`; the seven-fact comparison is A5.3 `eligibilityContextMatches()` only. (v2 review, approved) |
| **D5** | Commercial coherence | A4.3 `decideCommercialCoherence`, assembled through A4.3's ownership readers on the snapshot, before any descriptor; any refusal is 409. (packet v3, safeguard 1) |
| **D6** | PA parent | `findAuthorizationById(version.priorAuthorizationId, tx)`; missing or foreign parent is 404, an owned inconsistent relationship is 409. (packet v3, safeguard 2) |
| **D7** | Vocabulary | Five descriptor reasons; a separate two-value staged classification. No "unsupported intent" value. (v1 review, approved) |
| **D8** | A5.4 | Not invoked. No line, quantity or scope evaluation. (v1 review, approved) |

## Start gate

| Package | PR | Merge | Accepted HEAD |
|---|---|---|---|
| A9.1 (FINAL PASS) | #114 | `5cd1bc2cd046dcec8123dae037e8a0f977acf3c0` | `7d57ef3` (identical tree) |
| A9.2 (FINAL PASS) | #115 | `6445566ad0872136c79340af5584d662541da41f` | `49aa054` (identical tree) |

- **Owner readers consumed.**
  - A9.2 `selectRouteCandidateOf(facilityId, routeType, environment, tx)`.
  - A5.3 `findEncounterContext`, `findMembershipCommercialContext`, `findVersionById`, `findAuthorizationById`,
    `findMaxVersionNumber`, `findAuthorizationsByEncounter`, `findEncounterOwnership`, `eligibilityContextMatches`.
  - A5.2 `findVerificationById`, `findVerificationsByEncounter`.
  - A4.3 `decideCommercialCoherence`, `findPayerOwnership`, `findTpaOwnership`, `findNetworkOwnership`,
    `findInsuranceProductOwnership`; commercial coverage `findProductNetworkByProductAndNetwork`.
- **Branch.** `feature/a9-3-exchange-intent` is cut from clean, synchronized `origin/main` at `6445566`.

## Scope (§9 allowlist, as delivered)

**New:**
- `backend/src/modules/exchange-intent/`: `exchange-intent.types.ts`, `exchange-intent.validation.ts`,
  `exchange-intent.policy.ts`, `exchange-intent.adapter.ts`, `exchange-intent.service.ts`, `exchange-intent.route.ts`,
  `exchange-intent.policy.test.ts`, `exchange-intent.validation.test.ts`;
- the harness `backend/src/integration/a9-exchange-intent/`;
- this register.

**Additive lines only:**
- `backend/src/app.ts`: one import and one `app.use`;
- `backend/package.json`: one script, `test:a9:exchange-intent`;
- `tools/regression/pr-suite.txt`: the PR suite is `test:a9:exchange-intent`.

**Unchanged:** every A1–A9.2 module, permission, migration, harness, contract and record, and every CRG-01 boundary.
There is no migration, table, column or trigger, no new permission, no new error code, no dependency and no frontend
change.

## Contract register (`A9-EXCHANGE-INTENT-1`)

| Vocabulary | Values (fixed order) |
|---|---|
| Intent kinds | `ELIGIBILITY_CHECK`, `PRIOR_AUTH_CHECK` |
| States | `NOT_PREPARABLE`, `PREPARED_SYNTHETIC`, `DEFERRED_EXTERNAL` |
| Descriptor reasons | `ROUTE_NOT_SELECTABLE`, `EXTERNAL_SCHEMA_UNVERIFIED`, `RIGHTS_NOT_ESTABLISHED`, `CONTEXT_MISMATCH`, `MISSING_AUTHORITATIVE_BASIS` |
| Staged labels | `TEST_RESPONSE_WITH_EVIDENCE`, `TEST_TIMEOUT`, `TEST_EMPTY`, `TEST_MALFORMED`, `TEST_UNKNOWN_CODE`, `TEST_DUPLICATE` |
| Staged classifications | `SOURCE_NOT_NORMALIZED`, `EVIDENCE_NOT_ESTABLISHED` |

**Descriptor keys, in order:** `contractVersion`, `kind`, `state`, `reasons`, `organizationId`, `facilityId`,
`encounterId`, `routeCandidateContract`, `routeProfileVersionId`, `routeFingerprintSha256`, `routeType`,
`environment`, `sourceRef`, `externalRequestAuthorized`, `evaluatedAt`.

**`sourceRef`:**
- `{ owner: 'A4.9', id: encounterId }` when no source is named;
- `{ owner: 'A5.2', id }` for a named verification;
- `{ owner: 'A5.3', id, priorAuthorizationId, version, laterVersionRecorded }` for a named version.

## Procedure

**Phase A: refusals.** The first applicable refusal wins, and no descriptor is produced.

| Step | Condition | Response |
|---|---|---|
| A1 | Unknown kind, route type or environment; unregistered pair; malformed `sourceId`; any query or body | 400 |
| A2 | Encounter malformed or missing | 404 |
| A3 | Named source missing, or the PA version's parent missing | 404 |
| A4 | Named source on another Encounter or organization; for PA, by the parent | 404 (identical to A3) |
| A5 | A9.2 refusal, or an A9.2 answer outside its contract | 400, 404 or 409, as A9.2 |
| A6a | Owned PA parent/version relationship inconsistent | 409 |
| A6b | Selected membership missing, or not the Encounter's patient's | 409 |
| A6c | A4.3 commercial coherence refused | 409, with a fixed message |

**Phase B: blockers.** Every blocker is evaluated; none short-circuits another.

| Blocker | Condition | Reason |
|---|---|---|
| B1 | No selected membership | `CONTEXT_MISMATCH` |
| B2 | Named source's frozen context ≠ the current context | `CONTEXT_MISMATCH` |
| B3 | No source named, but records of the kind exist | `MISSING_AUTHORITATIVE_BASIS` |
| B4 | A9.2 `NOT_SELECTABLE` | `ROUTE_NOT_SELECTABLE` |
| B5 | Any non-synthetic route | `EXTERNAL_SCHEMA_UNVERIFIED` and `RIGHTS_NOT_ESTABLISHED` |

**Phase C: order.** Reasons are deduplicated and emitted in the fixed vocabulary order.

**Phase D: state.** The state is derived from the complete reason set:

| Reason set | State |
|---|---|
| Contains any of `ROUTE_NOT_SELECTABLE`, `CONTEXT_MISMATCH`, `MISSING_AUTHORITATIVE_BASIS` | `NOT_PREPARABLE` |
| Otherwise non-empty | `DEFERRED_EXTERNAL` |
| Empty | `PREPARED_SYNTHETIC` |

No A5 status, freshness, validity date or authorization reference enters any step.

## Owner map

| Fact | Owner | Reader |
|---|---|---|
| Encounter, facility, clinician, selected membership, service date, organization | A4 | A5.3 `findEncounterContext` |
| Membership commercial identities | A4 | A5.3 `findMembershipCommercialContext` |
| Commercial coherence | A4.3 | `decideCommercialCoherence` and its ownership readers |
| Verification frozen context | A5.2 | `findVerificationById` |
| PA version, parent case and sequence | A5.3 | `findVersionById`, `findAuthorizationById`, `findMaxVersionNumber` |
| Seven-fact comparison | A5.3 | `eligibilityContextMatches` |
| Route candidate | A9.2 | `selectRouteCandidateOf` |

## Synthetic staged-response classifier

`classifyStagedResponse(label)` is pure:
- The response-with-evidence, malformed, unknown-code and duplicate labels classify as `SOURCE_NOT_NORMALIZED`.
- The timeout and empty labels classify as `EVIDENCE_NOT_ESTABLISHED`.
- Any other value is a `VALIDATION_ERROR`.
- `recordable` is always `false`.

No endpoint exposes it, and it can never create, modify or link an A5 record.

## Permissions and route

| # | Route | Permissions |
|---|---|---|
| R1 | `GET /api/encounters/:encounterId/exchange-intents/:kind/:routeType/:environment{/:sourceId}` | `encounter.read`, `facility.read`, `integrationProfile.read`, plus `eligibilityVerification.read` (eligibility) or `priorAuthorization.read` (prior authorization) |

| Condition | Response |
|---|---|
| No session | 401 `UNAUTHENTICATED`, before any lookup |
| Encounter missing, malformed or foreign, or the caller is not a member | 404 `NOT_FOUND`, identical in every case |
| Member without any required permission | 403 `FORBIDDEN` |
| Phase A refusal | 400, 404 or 409 with a fixed message |
| Otherwise | 200 with the descriptor |

No permission is created. There is no POST, PUT, PATCH or DELETE, no staged-response endpoint and no outbound call.

**Exported function.** `planExchangeIntentOf(input, tx)` performs **no authorization**. It must be called only from
an already authorized context. In A9.3 its only caller is R1, after every permission check.

## Snapshot and persistence

All reads of one plan share one `withReadSnapshot` transaction (REPEATABLE READ, READ ONLY), and A9.2 runs on that
same transaction, so `evaluatedAt` is A9.2's snapshot instant.
- Nothing is locked, written, journaled or audited.
- A database failure is a truthful operational error, never a descriptor.
- There is no migration, table, column, trigger or business writer.

## Output safety

No descriptor, error or A9.3 log line contains any of the following: a member or policy identifier, patient name or
date of birth, authorization reference, A5 status, freshness or validity, evidence bytes, credential, endpoint or
onboarding reference. No network, HTTP-client, DNS, XML/XSD, SOAP or FHIR module is imported.

## Acceptance runs

There are two official runs of T001–T130 at the exact pushed HEAD, as two GitHub Actions jobs on fresh runners, and a
third job compares their evidence (E1–E8).
- The full historical chain runs nested (A9.2 → A9.1 → A8.10 → … → A1) with the CRG gates.
- The original nested logs are kept with SHA-256.
- The two prior-authorization relationship cases that the database itself makes impossible are executed through the
  pure relationship check, with a catalog proof of the constraint.
- Commercial incoherence follows the accepted A5.2 corrupt-and-restore precedent on a synthetic membership.

**T130 proves the pull request itself (correction required by the FINAL architecture review, 2026-12-10).**

T130 PASSes only when all of the following hold:
- the existing conditions: no merge commit on the branch, HEAD not on `main`, and A10-RISK-01 OPEN;
- GitHub's REST API lists exactly one **open**, non-draft, unmerged pull request from `feature/a9-3-exchange-intent`
  into `main` of `sonamhussain/SBN-billing`;
- that pull request's head SHA equals this run's exact pushed HEAD;
- `refs/pull/<number>/head` on `origin` equals the same HEAD.

Every other outcome is a FAIL that says exactly what was found:
- **PENDING:** no open pull request exists yet. Such a run is a **pre-PR execution**, and it claims no PR.
- **NOT VERIFIED:** the API could not be read, for example because of a rate limit.
- **A mismatch,** named field by field.

The trial runs 21–24 (`48306768051`, `48315305880`, `48325151074`, `48334683294`) were pre-PR executions. Their T130
did not check a pull request. The official runs are made after the pull request is opened, at its exact head.

The lookup is the harness's only non-loopback connection. It is made after T098 has judged the connections of this
process, and the module itself still opens none. Self-merge remains prohibited.

## Handoff

- **To later modules.** A later module receives only a descriptor:
  - the state and reasons;
  - the exact A9.2 version id and fingerprint;
  - the exact source identity;
  - `externalRequestAuthorized: false`.

  It receives no status, reference, secret or right to send. Any future recording of a response is a separately
  approved, evidence-bound A5 flow.
- **Before any use.** No descriptor may be used to connect to, test against or send anything to any external system
  until A10 (security, operations and secret-custody readiness), A11 (production readiness and launch governance) and
  separate external clearance by the relevant authority and payer are complete and recorded. A10-RISK-01 stays OPEN.
- **What A9.3 does not claim.** A9.3 engineering completion is not any of the following: a DHA, DHPO, eClaimLink or
  payer interface; an eligibility or authorization decision; credential activation; payer contact; automatic sending;
  regulatory approval; production approval.
