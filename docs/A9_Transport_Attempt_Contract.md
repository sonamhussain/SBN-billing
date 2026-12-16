# A9.6 Transport Attempt & External Transaction Binding — Register (A9-TRANSPORT-ATTEMPT-1)

A9.6 binds one exact A9.5 durable outbox intent to one immutable, uniquely identifiable **internal execution attempt**
and its event trail, using a deterministic **in-process synthetic** port only. It never opens a network connection,
holds a credential, records an external transaction id, acknowledgement or payer result, or retries.

**FENCE.** Frozen ≠ released ≠ staged ≠ attempted ≠ accepted. A synthetic observation proves only that an in-process
fixture answered. It never proves that a payer received, accepted, processed or paid a claim.

## Approval record

- **Contract:** `A9-TRANSPORT-ATTEMPT-1`, as specified in the architecture owner's build package
  `SBN_A9_6_Transport_and_External_Transaction_Binding`, with the changes of the head developer's **A9.6 Decision
  Note v1** (14 December 2026). The note asked for approval of the package as written, plus changes 2.1 and 2.2; it
  did not send a separate packet, because the package is the contract.
- **Review of 15 December 2026** by the **architecture owner (auditor)** — Decision Note v1 against the package and
  A9.5's current implementation:
  - **Change 2.1 (synthetic payload binding) — ACCEPTED, with safeguard 1** (below). The review states that A9.4's
    mapping prerequisite is incompatible with the currently permitted A9.6 synthetic route.
  - **Change 2.2 (PostgreSQL warnings, T120) — ACCEPTED, with safeguard 2** (below).
  - D01–D03, D05–D07 and the remaining D08 requirements are kept unchanged.
  - The accepted decisions and safeguards are to be recorded in this register; T001–T130 and the original regression
    requirements are preserved.
- **CONTRACT APPROVAL:** given on **2026-12-15** by the **architecture owner (auditor)**, for contract
  `A9-TRANSPORT-ATTEMPT-1` = the build package `SBN_A9_6_Transport_and_External_Transaction_Binding` **with Decision
  Note v1** (changes 2.1 and 2.2, under safeguards 1 and 2). The start condition was met the same day: the A9.5
  engineering FINAL PASS message (2026-12-15) states that A9.6 implementation may begin after the A9.5 merge is
  confirmed, "using its separately approved contract", and A9.5 was merged as `aa8aed8` (start gate, below).
- **Authorization limit (2026-12-15 review):** implementation remains gated on A9.5 engineering FINAL PASS and its
  accepted merge. No automatic retry, live transport, external transaction id, fabricated ACK or payer result is
  authorized. **A10-RISK-01 stays OPEN. Self-merge is prohibited.**

## Start gate

No A9.6 branch, code or migration exists before all of these hold, in this order:

1. A9.5 (`A9-OUTBOX-INTENT-1`) has engineering FINAL PASS.
2. A9.5 is merged by the accepted process. **Done:** engineering FINAL PASS was granted on 2026-12-15 at HEAD
   `a658bc0002808ed45ba8c2153d8adf67d54ba309`. PR #119 was merged as `aa8aed866305643ec454a5b161cdaf07673b794b`
   (parents `6dacc94` and `a658bc0`; its tree `80357e0b454b4f71b8c128efd1a188b7ed4b4707` equals the accepted HEAD's
   tree; 70 migrations). Main at the start of A9.6 is `aa8aed866305643ec454a5b161cdaf07673b794b`.
3. Build step 01: the final A9.5 exports and SHAs are verified on that main, and the dependency table below is
   filled in. **Done** on 2026-12-15: every export A9.6 needs exists at `aa8aed8`, with the signature below; no
   owner-side change is needed. If an export A9.6 needs does not exist, work stops and a separate, narrowly approved owner-side change is
   raised. Private tables are never queried as a workaround.
4. This register is committed as the first commit of the A9.6 branch, before the migration.

## Dependencies (pinned at step 01)

Every export below is an exported, transaction-aware reader at `aa8aed8`. A9.6 calls each one on its own transaction
and judges its answer. The blob SHA (first 12 hex digits) pins the file's exact content at that main; T002–T004 and
T114–T117 compare against it.

| Owner | Reader / fact A9.6 uses | Export, file and line at `aa8aed8` (blob) | A9.6 must not |
|---|---|---|---|
| A6.7 | frozen bytes, `payload_sha256`, manifest, package seal; contracts `A6-SUBMISSION-1` / `A6-SUBMISSION-2` | `getFrozenSubmission(claimId: string, submissionId: string, tx: DbClient): Promise<FrozenSubmission \| null>`, `claim-submission/claim-submission.service.ts:371` (`c6cf8d10acb6`); `SUBMISSION_CONTRACT_VERSION`, `SUBMISSION_CONTRACT_VERSION_V2`, `claim-submission.types.ts:13,15` (`3ddae5a01e24`) | rebuild, replace or re-encode the bytes; write a freeze |
| A6.8 | current lifecycle, must be `RELEASE_ELIGIBLE`; the exact event it rests on (`lastEventId`, `lastSequence`); contract `A6-LIFECYCLE-1` | `getCurrentLifecycle(submissionId: string, tx: DbClient): Promise<ClaimLifecycleResult<LifecycleStateDto>>`, `claim-lifecycle/claim-lifecycle.service.ts:95` (`7199b04a517f`); `LIFECYCLE_CONTRACT_VERSION`, `lifecycleStates`, `claim-lifecycle.types.ts:14,16` (`8d2e45079c73`) | release a hold; write lifecycle events |
| A6.9 | the correction chain: the freeze is still the intended one; contract `A6-CORRECTION-1` | `getCorrectionChain(claimId: string, tx: DbClient): Promise<ClaimCorrectionResult<CorrectionLinkListDto>>`, `claim-correction/claim-correction.service.ts:214` (`f045bb9568b2`); `CORRECTION_CONTRACT_VERSION`, `claim-correction.types.ts:11` (`cf99ac48c07b`) | correct or resubmit a prior freeze |
| CRG-01 | CRG coding status of the submission, verified or legacy | `getSubmissionCodingProvenanceOf(submissionId: string, tx: DbClient): Promise<CodingValidationResult<…>>`, `coding-validation/coding-validation.service.ts:228` (`896b772a4cff`) | promote an unverified historical status |
| A9.1 | the profile version: route, environment, stored fingerprint; contract `A9-PROFILE-1`; route types `CONTROLLED_SYNTHETIC`, environments `SYNTHETIC` | `getProfileVersionOn(facilityId: string, versionId: string, tx: DbClient)`, `claims-exchange-profile/claims-exchange-profile.service.ts:538` (`5bb30bce6cac`); `PROFILE_CONTRACT_VERSION`, `routeTypes`, `environments`, `claims-exchange-profile.types.ts:9,13,16` (`62d39e995155`) | read a vault; change a profile |
| A9.2 | the route candidate (`ROUTE_CANDIDATE`), `transportAuthorized` false; contracts `A9-ROUTE-SELECT-1`, `A9-ADAPTER-INTERFACE-1` | `selectRouteCandidateOf(facilityId: string, routeType: unknown, environment: unknown, tx: DbClient)`, `claims-exchange-route/route.service.ts:30` (`99d9ec57c191`); `ROUTE_SELECT_CONTRACT`, `ADAPTER_INTERFACE_CONTRACT`, `candidateStatuses`, `route.types.ts:13,14,17` (`e2d8dbe7d6ac`) | treat route candidacy as send authority |
| A9.4 | contract literal only (pinned, never used to bind bytes on this route) | `DUBAI_MAP_CONTRACT = 'A9-DUBAI-MAP-1'`, `dubai-claim-mapping/map.types.ts:13` (`33d733c249ff`) | invent a schema; treat frozen bytes as an approved Dubai format |
| A9.5 | the intent and its ordered events, recorded disposition `STAGED_SYNTHETIC`; contract `A9-OUTBOX-INTENT-1` | `getOutboxIntentOf(intentId: unknown, tx: DbClient): Promise<OutboxResult<OutboxIntentView>>` (the view carries `events`, `disposition`, `transportAuthorized: false`), `claims-exchange-outbox/outbox.service.ts:694` (`003b651e466d`); `reduceOutboxIntent(events)`, `outbox.reducer.ts:63` (`d60c865ccfae`); `OUTBOX_CONTRACT`, `outboxDispositions`, `OutboxIntentView`, `outbox.types.ts:18,31,87` (`83cfab83c598`); `correctionLineageDigest(claimId, links)` (A9-OUTBOX-LINEAGE-1, recomputed for Safeguard 1 item 6), `outbox.lineage.ts:17` (`45f92cbb889f`) | create a second outbox; change a governance disposition; treat the recorded disposition as current eligibility (K3) |

All paths are under `backend/src/modules/`. `getOutboxIntentOf` is A9.5's D12 reader for A9.6: it returns the
recorded disposition only, evaluates no current gate and returns no payload. A9.6 re-establishes every gate itself
(Safeguard 1). The A9.4 mapper (`prepareDubaiMappingOf`) is **not** called on the synthetic route (change 2.1).

`correctionLineageDigest` was added to this table on 2026-12-16 (head developer decision): Safeguard 1 item 6
recomputes the lineage digest with A9.5's own frozen algorithm, so the algorithm is imported, never copied.

## Decisions D01–D08

| ID | Decision | Status after the 2026-12-15 review |
|---|---|---|
| D01 | One attempt per A9.5 intent; terminal after observation or referral; no automatic retry | Accepted as written; unchanged |
| D02 | Append-only attempt and event tables; SQL-level chronology and uniqueness | Accepted as written; unchanged |
| D03 | Synthetic-only invocation port; no live endpoint or credential path | Accepted as written; unchanged |
| D04 | CRG and mapping conditions for preparing a synthetic attempt | Accepted **as changed by 2.1, with safeguard 1** |
| D05 | Two transactions around BEGIN; any outcome after BEGIN is UNKNOWN | Accepted as written; unchanged |
| D06 | Metadata-only routes; permissions `claimsTransport.prepare`, `claimsTransport.simulate`, `claimsTransport.read`; journal | Accepted as written; unchanged |
| D07 | A9.7 / A9.8 handoff: attempt identity and event history only; no ACK and no retry ownership | Accepted as written; unchanged |
| D08 | Official regression acceptance (T001–T130, two runs, E1–E8); live transport only by a separate contract | Accepted **as changed by 2.2, with safeguard 2**; the remaining D08 requirements unchanged |

Conditions restated by the review, unchanged: **one intent permits only one attempt; BEGIN must commit before
invocation; any uncertain outcome remains UNKNOWN.**

## Change 2.1 — synthetic payload binding (D04)

**Why.** A9.4 maps only the Dubai route (`DUBAI_DHPO_ECLAIMLINK`). In A9.5 a Dubai intent is always `HELD` and can
never become `STAGED_SYNTHETIC`. A9.6 attempts only `STAGED_SYNTHETIC` intents on `CONTROLLED_SYNTHETIC` / `SYNTHETIC`.
No intent A9.6 may attempt therefore has an A9.4 mapping, and the package's mapping prerequisite could never pass.

**Accepted binding:**

- The synthetic port receives **only the exact A6.7 frozen bytes**, for controlled in-process simulation. A9.6 stores
  no bytes.
- `mapping_contract` and `mapping_digest` are **NULL**, enforced by a SQL CHECK, so no mapping identity can be claimed.
- The attempt pins **`prepared_bytes_sha256`**, which must equal the A6.7 `payload_sha256`, and the **exact byte
  length** of the frozen bytes (`prepared_bytes_length`).
- The bytes are **never reconstructed, replaced, re-encoded or reinterpreted** as an approved Dubai format, XML or a
  payer format. They never leave the process.

### Safeguard 1 — independent re-validation before BEGIN

Before `BEGIN_INVOCATION` is committed, in the BEGIN transaction and independently of what was read when the attempt
was prepared, A9.6 re-reads and validates every item below through its owner's reader. **Any mismatch is refused, and
nothing is invoked.**

| # | Re-read and validated | Must hold |
|---|---|---|
| 1 | A6.7 frozen bytes | read again; exact length equals the pinned length |
| 2 | Digest | SHA-256 of the bytes recomputed; equals `prepared_bytes_sha256` and the A6.7 `payload_sha256` |
| 3 | Seal | manifest and package seal equal the A6.7 values and the values the A9.5 intent pinned |
| 4 | A9.5 disposition | the intent's event chain, reduced now, is `STAGED_SYNTHETIC` (not `HELD`, not `CANCELLED`); recorded `STAGED_SYNTHETIC` is history, not current eligibility (A9.5 K3) |
| 5 | A6.8 release | the current lifecycle is `RELEASE_ELIGIBLE`, and its release event equals the one the intent pinned |
| 6 | A6.9 lineage | the correction lineage digest recomputed now equals the one the intent pinned; the freeze is still the intended one |
| 7 | CRG coding status | read through `getSubmissionCodingProvenanceOf`; unchanged since the attempt was prepared; an unverified historical status is never promoted |
| 8 | A9.2 route / profile | the route is still the same candidate; profile version and fingerprint equal the pinned values; `transportAuthorized` is false |

**A refused re-validation writes nothing (head developer decision, 2026-12-15).** The invocation request is answered
with the package's controlled `409` refusal, naming the item that does not hold. No `BEGIN_INVOCATION` and no other
event is appended, no journal entry is written, and the adapter is not called. The attempt stays `PREPARED`.

- Nothing was invoked, so no transport effect is possible, and the attempt keeps its one-attempt-per-intent identity.
- A later invocation request is an explicit new request by an authorized caller, judged again by every check above. It
  is not a retry: A9.6 schedules nothing and repeats nothing on its own (D01).
- `ABANDON_BEFORE_START` is not appended automatically on a refusal. It remains a separate explicit event of the
  package's state model.
- Chosen over appending `ABANDON_BEFORE_START` on refusal because a mismatch can be temporary (for example an A6.8
  hold that is later cleared), and a terminal event would close the intent's only attempt permanently.

### T041–T045 (numbers and executable proofs preserved)

| Test | Package title (original) | Accepted proof on this route |
|---|---|---|
| T041 | Exact A9.4 mapping contract pinned | The A9.4 contract literal is pinned; a Dubai-route intent is refused before any attempt exists |
| T042 | Synthetic verdict alone never external certified | No attempt, event, DTO or journal entry claims conformance or certification |
| T043 | Mapping digest binds output identity | The mapping columns are NULL on this route, enforced by SQL (a direct insert with a value is refused) |
| T044 | Unexpected package id refused | A HELD Dubai intent never reaches an attempt, and an unexpected package id is refused |
| T045 | Prepared bytes digest recomputed | The digest is recomputed from the re-read bytes before BEGIN and equals the A6.7 payload digest; a changed length or digest is refused with no invocation |

Each is an executable assertion against the database and the API, with expected and observed values in its line.

## Change 2.2 — PostgreSQL warnings (T120, D08)

**Why.** A known `pg` warning from merged A5.7 code (a query issued while the client is already executing one; open
concern **C-14**) already appears in the nested regression output. It is not caused by A9.6.

**Accepted rule:**

- T120 establishes **zero `pg` warnings from A9.6's own operations**: its requests, service, repository and harness
  code paths.

### Safeguard 2 — inherited warnings with evidence

- Every inherited warning is **preserved**: its original log line, verbatim, the **originating module**, and the
  **supporting evidence** for that attribution.
- No warning is suppressed, filtered or silenced.
- **An unexplained warning is never classified as an accepted exception.** A warning whose origin cannot be shown with
  evidence fails T120.
- The A5.7 warning remains **C-14** (A10 or a separate corrective PR). A9.6 does not fix or change A5.7.

## Implementation choices (head developer, recorded for information)

These were stated in Decision Note v1, section 3. The 2026-12-15 review did not comment on them.

1. **Writer login.** A9.6 writes through its own least-privileged login, `sbn_claims_transport_writer`, provisioned
   and verified like the A9.5 writer (Q21/Q22 pattern). The application login cannot assume it. The migration fails
   closed if the login is not provisioned. The A9.5 writer is not reused.
2. **Lock order and uniqueness.** A9.5 tables refuse UPDATE, so the A9.5 intent row is not locked directly:
   - the claim is locked first (the existing NOWAIT discipline);
   - `UNIQUE (outbox_intent_id)` enforces one attempt per intent;
   - the unique event sequence and the exact predecessor check stop two concurrent BEGINs;
   - the losers re-read and recover the same attempt.
3. **Synthetic fixtures and crash proof.** The in-process port answers from fixed fixtures, chosen by fixture id:
   observed success, timeout, wrong correlation, and abort after BEGIN. An abort after BEGIN commits leaves
   `INVOCATION_UNKNOWN`, re-read on a fresh connection and again across a server restart. No network client is
   imported (T102) and no socket is opened (T103).
4. **Nested regression.** From the first run, the harness categorizes each nested level's expected failures
   separately (A9.5 included), with a written rule per suite and check and an independent re-proof of each cause on
   the A9.6 branch.
5. **Pinning.** Exact exports and SHAs were pinned after the A9.5 merge, at `aa8aed8` (step 01, above).
6. **Entry points (head developer decision, 2026-12-15).** Exactly the package's three operations, and no other:
   - `POST /api/claim-outbox-intents/:intentId/synthetic-attempts` (`claimsTransport.prepare`) appends
     `CREATE_ATTEMPT` only, and never invokes;
   - `POST /api/claim-transport-attempts/:attemptId/synthetic-invocations` (`claimsTransport.simulate`) appends
     `BEGIN_INVOCATION` in its own committed transaction, then calls the in-process port once. It appends
     `RECORD_SYNTHETIC_OBSERVATION` for an exactly correlated answer, or `REFER_TO_A9_8` for a synthetic timeout or a
     wrong correlation. If the process stops after BEGIN, nothing more is appended, and the attempt stays
     `INVOCATION_UNKNOWN` for A9.8;
   - `GET /api/claim-transport-attempts/:attemptId` (`claimsTransport.read`).

   `ABANDON_BEFORE_START` has no route of its own. It stays a legal edge of the state model and of the SQL guards
   (T065, T066), for a later separately approved contract. Choosing it would add an operation the package does not
   list.
7. **Vocabulary (head developer decision, 2026-12-15).**

   | Item | Values |
   |---|---|
   | Event codes | `CREATE_ATTEMPT`, `BEGIN_INVOCATION`, `RECORD_SYNTHETIC_OBSERVATION`, `ABANDON_BEFORE_START`, `REFER_TO_A9_8` |
   | Reasons | `ABANDON_BEFORE_START`: `REQUEST_WITHDRAWN`, `OWNER_STATE_CHANGED`, `GOVERNANCE_DIRECTION`. `REFER_TO_A9_8`: `SYNTHETIC_TIMEOUT`, `CORRELATION_MISMATCH`, `OUTCOME_NOT_RECORDED`. Every other event: NULL |
   | Synthetic fixtures | `SYN-OBSERVED-1`, `SYN-TIMEOUT-1`, `SYN-WRONG-CORRELATION-1`, `SYN-ABORT-AFTER-BEGIN-1` |
   | Fixture fields | `synthetic_fixture_id` and `observed_sha256` are set on `RECORD_SYNTHETIC_OBSERVATION` only, and NULL on every other event (SQL CHECK) |
   | Audit action | `claims_exchange_transport.recorded`, one per accepted event, with metadata only |
   | Error codes | `CLAIMS_TRANSPORT_NOT_ELIGIBLE` (409, with a `reason` naming the failed check), `CLAIMS_TRANSPORT_PREDECESSOR_MISMATCH`, `CLAIMS_TRANSPORT_TRANSITION_REFUSED`, `CLAIMS_TRANSPORT_CONFLICT`, `CLAIMS_TRANSPORT_INTEGRITY` |
   | Permissions | `claimsTransport.prepare`, `claimsTransport.simulate`, `claimsTransport.read`: Admin all three; Viewer read only |
8. **CI provisioning in this branch (head developer decision, 2026-12-16).** The regression workflow change that
   provisions and verifies the transport writer travels in this feature branch, not in a separate tooling PR, so the
   package and its CI support are reviewed together. The change is confined to `.github/workflows/regression.yml`: the
   single A9.5 `PROVISION=` script becomes a list of the A9.5 outbox writer and the A9.6 transport writer, each run
   only when the branch under test carries its script, before the migrations (`provision`) and after them (`provision`
   and `verify --allow-superuser-app-login`). On every branch without the A9.6 script the behaviour is the A9.5
   behaviour. The writer credential is `CLAIMS_TRANSPORT_DATABASE_URL` in the `SBN_BACKEND_ENV` secret; no value is in
   the repository. T010 checks that the workflow change is exactly this.

## Attempt model (from the package, unchanged)

Derived state, no mutable status column:

| State | Meaning | Permitted next |
|---|---|---|
| `PREPARED` | attempt row and CREATE event committed; nothing invoked | `BEGIN_INVOCATION` or `ABANDON_BEFORE_START` |
| `INVOCATION_UNKNOWN` | BEGIN durably committed; an effect cannot be disproved | `RECORD_SYNTHETIC_OBSERVATION` or `REFER_TO_A9_8` |
| `SYNTHETIC_OBSERVED` | a deterministic in-process fixture answer recorded | terminal for A9.6; never a payer ACK |
| `ABANDONED_PRE_START` | stopped before invocation; no effect possible | terminal |
| `REFERRED_UNRESOLVED` | A9.8 must decide under a separate approved contract | terminal for A9.6; not a resend signal |

A timeout, crash or lost response after `BEGIN_INVOCATION` is UNKNOWN. Neither A9.6 nor A9.5 may infer NOT_SENT or
retry.

## Acceptance requirements (T001–T130, preserved)

All 130 checks of the package are kept, with their numbers and titles. Only T041–T045 are given the executable proofs
above (change 2.1), and T120 the scope above (change 2.2). Each check prints PASS or FAIL with expected and observed
values and its evidence.

| Block | Checks |
|---|---|
| 01 Ancestry and contract | T001 A9.5 accepted merge is ancestor of main and HEAD · T002 Accepted A6.7/8/9 contract literals match · T003 A9.1/2 route contracts pinned exactly · T004 A9.4 synthetic mapping contract pinned · T005 Final A9.6 contract approval recorded · T006 Exact HEAD equals pushed branch; clean tree · T007 One additive migration only · T008 No earlier migration byte changed · T009 Scratch replay reaches identical schema · T010 No A9.7/8/9 implementation added |
| 02 Validated input and scope | T011 Wrong UUID is refused; no lookup leak · T012 Foreign or missing outbox intent gives identical 404 · T013 Invalid route/environment cannot be invoked · T014 Only synthetic route/environment accepted · T015 Unexpected JSON keys refused · T016 Outbox identity matches Claim and freeze · T017 Facility and organization immutable match · T018 Frozen submission version and sha validated · T019 Unknown payload version gives 409 · T020 No other tenant metadata returned |
| 03 Freeze, lifecycle and correction | T021 Frozen bytes hash matches A6.7 · T022 Manifest SHA and package seal retained · T023 HELD lifecycle blocks attempt · T024 WITHDRAWN_INTERNAL blocks attempt · T025 FROZEN without release blocks attempt · T026 RELEASE_ELIGIBLE exact freeze accepted · T027 A6.8 latest event checked immediately before BEGIN · T028 A6.9 chain coherence checked · T029 Prior corrected freeze cannot auto retransmit · T030 A6 owners byte-identical after run |
| 04 Outbox and route binding | T031 Only STAGED_SYNTHETIC accepted · T032 A9.5 HELD intent blocked · T033 A9.5 CANCELLED blocked · T034 A9.5 latest governance event rechecked · T035 A9.2 ROUTE_CANDIDATE exact same route · T036 Profile version and fingerprint pinned · T037 Profile drift blocks begin · T038 PRODUCTION rejected regardless of profile · T039 Dubai SANDBOX rejected from synthetic port · T040 TransportAuthorized stays false |
| 05 Mapping and coding | T041–T045 (above) · T046 Payload bytes never exposed in GET · T047 Unverified CRG never promoted to valid rights · T048 Malformed fixture input gives safe refusal · T049 No re-pricing/recomposing A6 bytes · T050 No source schema invented |
| 06 DB identity and SQL guards | T051 One attempt per outbox intent unique · T052 Composite FK refuses wrong organization · T053 Composite FK refuses wrong facility · T054 Cross-freeze reference refused by SQL · T055 One CREATE_ATTEMPT event required · T056 Gap in event sequence refused · T057 Wrong predecessor event refused · T058 Invalid event/state edge refused · T059 UPDATE/DELETE/TRUNCATE refused · T060 Missing event on commit refused |
| 07 Pure state machine | T061 No-event history is not PREPARED · T062 CREATE yields PREPARED · T063 BEGIN yields INVOCATION_UNKNOWN · T064 Synthetic observation yields terminal state · T065 ABANDON allowed only before BEGIN · T066 REFER_TO_A9_8 only after BEGIN · T067 Terminal history cannot reopen · T068 Unknown event code fails closed · T069 Reducer 1000 replays identical · T070 No mutable status/state column |
| 08 Invocation boundary | T071 No adapter invocation before BEGIN commits · T072 Stale BEGIN predecessor refused · T073 Two concurrent BEGINs yield one event · T074 Wrong fixture response correlation refused · T075 Observed response digest matched · T076 Timeout never reported as NOT_SENT · T077 Crash after BEGIN leaves UNKNOWN · T078 Crash after observation before commit stays UNKNOWN · T079 Synthetic call never reaches network · T080 No automatic second invocation |
| 09 Idempotency and race | T081 Duplicate POST returns same exact attempt · T082 20 concurrent posts create one attempt · T083 Different intent cannot reuse attempt id · T084 Adapter COMMIT 40001 bounded/reconciled · T085 Statement P2034 retried only if proven · T086 40P01 handled per frozen policy · T087 Unique conflict reconciles by exact key · T088 Unknown transaction commit re-read before new insert · T089 No blind replay after connection loss · T090 No orphan attempt/event/journal |
| 10 Authentication and privacy | T091 No session -> 401 before lookup · T092 Foreign vs missing -> identical 404 · T093 Missing claimsTransport.prepare -> 403 · T094 Missing claimsTransport.simulate -> 403 · T095 Missing claimsTransport.read -> 403 · T096 No secret/credential/vault URI in DTO · T097 No patient/payer payload in logs/errors · T098 No raw XML, URL or external id in response · T099 Only fixture ids and hashes in journal · T100 No org-wide attempt search |
| 11 Live negative capability | T101 No live adapter registered · T102 No HTTP/TLS/SOAP client imported · T103 No DNS or socket opened · T104 No live endpoint stored or fetched · T105 No credential vault dereference · T106 No automatic background scheduler · T107 No A9.7 ACK-normalization route · T108 No A9.8 retry/reconciliation worker · T109 No A9.9 remittance parsing · T110 No production activation flag |
| 12 Recovery and owner preservation | T111 Production config stays held/unavailable · T112 DB down yields truthful operational error · T113 Restart preserves immutable event history · T114 A9.5 governance rows unchanged · T115 A6.8 event rows unchanged · T116 A6.9 link rows unchanged · T117 A9.1/2/4 code and state unchanged · T118 A7/A8/CRG unaffected · T119 Zero unexplained server 5xx · T120 No pg client warnings (scope: change 2.2) |
| 13 Final independent delivery | T121 T001–T130 executed once each · T122 Two independent fresh CI runs · T123 Both exact pushed HEAD · T124 Both runs 130/130 PASS · T125 Original nested regression logs retained · T126 Every nested FAIL classified with original line · T127 SHA-256 manifest verifies every artifact · T128 E1–E8 cross-run comparison PASS · T129 Production endpoint/rights remain NOT ESTABLISHED · T130 PR opened; no author self-merge |

## Boundaries and non-claims

- No HTTP, DNS, TLS, SOAP or payer endpoint; no credential, certificate or vault.
- No scheduler, no worker, no automatic retry; retry and unknown-outcome decisions belong to A9.8.
- No external transaction id (`externalTransactionId` is always null), no ACK (A9.7), no payer receipt, acceptance,
  denial or payment; `externalReceiptStatus` is `NOT_ESTABLISHED`; `transportAuthorized` is always false.
- No change to the A1–A9.5 owners, their applied migrations, permission semantics or CRG status.
- External activation (gates G1–G8 of the package) needs a separate approved contract; it is not an environment flag.
- **A10-RISK-01 stays OPEN. Self-merge is prohibited.**

## Open before submission

1. ~~Approval line~~: **recorded** (2026-12-15, architecture owner; package + Decision Note v1).
2. ~~Step 01 values~~: **done** (2026-12-15, at `aa8aed8`).
