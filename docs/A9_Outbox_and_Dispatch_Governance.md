# A9.5 Durable Outbox: Dispatch Governance & Immutable Route Binding — Register (A9-OUTBOX-INTENT-1)

A9.5 persists one governed, duplicate-safe **internal dispatch intent** for one exact A6.7 frozen submission on one
registered route and environment. It is one narrow backend module, two append-only tables, a pure reducer and
facility-scoped routes. It never contacts a payer, dispatches or serializes bytes, schedules a worker, retries a
delivery, or asserts receipt, acceptance or payment.

**FENCE.** Frozen ≠ released. Released ≠ queued. Queued ≠ sent. Sent ≠ received. Received ≠ accepted or paid.

## Approval record

- **Contract:** `A9-OUTBOX-INTENT-1`, as specified in the A9.5 Contract Approval Packet **v4** (14 December 2026),
  from the source document `SBN_A9_5_Durable_Outbox_and_Dispatch_Governance.docx` (09 December 2026).
- **History:**
  - v1 (11 December 2026) received CONDITIONAL ARCHITECTURE APPROVAL with five corrections: C1 replay precedence,
    C2 frozen facility and tenant (SC1–SC9), C3 system vs human holds, C4 database enforcement without the service,
    C5 the A9.4 / A9.6 boundary;
  - v2 (12 December 2026) answered C1–C5, which the review accepted, and received CONDITIONAL ARCHITECTURE APPROVAL
    with three final clarifications: K1 direct-SQL safety, K2 frozen-byte integrity, K3 current execution
    eligibility; Q15–Q17 and Q19 were accepted;
  - v3 (13 December 2026) answered K1–K3 only, and raised Q21 and Q22. It received CONDITIONAL ARCHITECTURE APPROVAL
    on 14 December 2026: K2 (the service is the full canonical validator; SQL is a secondary fail-closed check) and K3
    (`STAGED_SYNTHETIC` is recorded history, not current eligibility) were approved; K1 was approved in part, with two
    corrections: Q21 writer credential isolation and Q22 role provisioning;
  - v4 (14 December 2026) answers Q21 and Q22 only. It keeps K2, K3, every accepted decision and the 130 acceptance
    tests.
- **Final confirmation:** FINAL ARCHITECTURE APPROVAL of packet **v4**, given on **2026-12-15** by the **architecture
  owner (auditor)**, limited to the documented synthetic internal-governance scope. Q21 and Q22 were accepted: the
  separate writer login, the external provisioning, the fail-closed migration and the credential-boundary checks.
  The review was of packet v4, the code at HEAD `77a93809d11d35dd65d5c896f3a3489cf6688ad8` and CI run `49306958377`
  (124/130 in both runs, E1–E8 passed). Engineering FINAL PASS was **not** given with it; it stays on hold until the
  corrections of the same review are done and two official runs pass 130/130 at the pull request's exact HEAD.
- **Corrections required by the 2026-12-15 review (before engineering FINAL PASS):**
  - T124/T125: every uncategorized nested failure is investigated; a genuine branch or scope difference is categorized
    only with exact supporting evidence, and the original requirement is re-proved independently on this branch. No
    failed check is suppressed, relabelled or bypassed (see "Nested regression evidence" below);
  - T005: this approval is recorded here with its date, and the implementation-timing disclosure below is kept;
  - the separate provisioning-workflow change is accepted and merged before this branch relies on it, and the exact
    tooling and feature SHAs are kept in the evidence (see "Tooling predecessor" below);
  - R-A95-1 stays explicitly open; development and CI results certify no production security;
  - then the pull request is opened against clean main, and two independent official runs at its exact pushed HEAD
    must each pass 130/130, with E1–E8 and complete evidence checksums.
- **Authorization limit:** A9.5 remains internal dispatch governance only. No external send, worker activation or
  payer outcome is authorized.
- **Implementation timing (disclosed):** the implementation was started on **2026-12-13**, after packet v3 was
  written and **before** FINAL ARCHITECTURE APPROVAL was given, by the head developer's decision. Packet v3 itself
  states that nothing begins before that approval. The implementation follows packet v3 exactly, and the architecture
  owner reviews it at the pushed SHA; if the review changes v3, the code is adapted. A later approval does not make
  the original start gate retrospectively satisfied: the start-gate condition "no product code before FINAL
  ARCHITECTURE APPROVAL" was not met. The v3 review's Q21 and Q22 corrections were then applied to the same code and
  are what packet v4 describes.
- **Additions not in the packet (disclosed):**
  - two read-only evaluation exports, `evaluateOutboxRegistrationOf` and `evaluateOutboxEventOf`, which run the
    registration and event decisions on a caller's transaction without writing. They follow the A9.4 precedent of
    exported pure seams and exist so the harness can judge planted owner states inside a rolled-back transaction.
    They perform no authorization and no write; the routes never call them;
  - three acceptance titles differ from the source document in one word only, because the document's word is a
    restricted vocabulary item of the A3.9 scope scan: T003 names the CRG submission coding reader by its exact owner
    name; T054 reads "Legacy coding status …"; T057 reads "… edition binding …". The assertions are unchanged.
- **`EXTERNAL_CONFORMANCE_PENDING` is unreachable here (disclosed):** that registration needs a verified CRG coding
  status on a usable Dubai route. A V2 freeze exists only under the ENABLED SYNTHETIC CRG scope, whose regulatory
  profile A9.1 never configures for the Dubai route, and every V1 freeze is legacy. Every Dubai intent recorded in
  this environment is therefore HELD with `RIGHTS_NOT_ESTABLISHED` or `PROFILE_UNUSABLE`. The branch is proved by the
  code and the SQL CHECK only. This is a limit of the present source data, not a change to the contract.

## Start gate

| Package | PR | Merge | Accepted HEAD |
|---|---|---|---|
| A9.1 (FINAL PASS) | #114 | `5cd1bc2cd046dcec8123dae037e8a0f977acf3c0` | `7d57ef3` (identical tree) |
| A9.2 (FINAL PASS) | #115 | `6445566ad0872136c79340af5584d662541da41f` | `49aa054` (identical tree) |
| A9.3 (FINAL PASS) | #116 | `17146fd1890bfba20b0d893b68ea7df4276f6937` | `2004b72` (identical tree) |
| A9.4 (FINAL PASS) | #117 | `762683a3b487dcc5a8ce978aaec54e7f4dba6779` | `94852dc` (merge tree `b20b337` = accepted HEAD tree) |
| A8.10 | #110 | `1991bc49eb5578cbf4b46a6707287906f6fb91b4` | `c5b544c` |
| CRG-01 | #103, #105 | A `c8ebf2c4cc385dadeaacafca0bca69db5c534b7a`, B `4869df3c81ac4af5dcec988768666f7acd3d809e` | — |

- **Branch.** `feature/a9-5-outbox-intent` is cut from clean, synchronized `origin/main` at `762683a`. Not stacked.
- **Owner readers consumed.**
  - A6.7 `getFrozenSubmission`, `packageSealSha256`, `sha256Hex`.
  - A9.4 `decodeFrozenPayload` (strict decode with the A6.6 owner re-encode) and `prepareDubaiMappingOf` in
    `EXTERNAL_SCHEMA` mode.
  - A6.8 `getCurrentLifecycle`. A6.9 `getCorrectionChain`.
  - CRG-01 the submission coding reader of `coding-validation.service.ts`, by its exact owner name: one import and one
    call, in `outbox.service.ts`.
  - A9.2 `selectRouteCandidateOf`.
  - Shared `lockRowForUpdate`, `isLockUnavailable`, `withReadSnapshot`, `recordAuditEvent`, `concurrencyProbe`.

## Scope (§9 allowlist, as delivered)

**New:**
- `backend/src/modules/claims-exchange-outbox/`: `outbox.types.ts`, `outbox.validation.ts`, `outbox.reducer.ts`,
  `outbox.lineage.ts`, `outbox.owner-readers.ts`, `outbox.repository.ts`, `outbox.service.ts`, `outbox.route.ts`, and
  the unit tests `outbox.reducer.test.ts`, `outbox.validation.test.ts`;
- one migration, the 70th: `backend/prisma/migrations/20261213090000_a9_5_claims_exchange_outbox/`;
- the harness `backend/src/integration/a9-outbox-governance/`;
- the writer provisioning script `backend/src/scripts/provision-claims-outbox-writer.ts` (Q22), run by the database
  administrator or the deployment, never by the application or the migration;
- this register.

**Additive lines only:**
- `backend/prisma/schema.prisma`: the two models;
- `backend/src/shared/authorization/authorization.types.ts` and `backend/src/scripts/bootstrap-authz-dev.ts`: the three
  permissions and their grants;
- `backend/src/modules/audit/audit.types.ts`: the journal action and entity;
- `backend/src/shared/errors/error.types.ts`: the seven error codes;
- `backend/src/app.ts`: one import and one mount;
- `backend/package.json`: one script, `test:a9:outbox-intent`, and the two unit files in `test:unit`;
- `tools/regression/pr-suite.txt`: the PR suite is `test:a9:outbox-intent`;
- `backend/src/scripts/verify-migration-replay.ts`: one changed filter line and an additive A9.5 block.

**Unchanged:** every A1–A9.4 module, migration, harness, contract and record, and every CRG-01 boundary. There is no
dependency and no frontend change. The migration creates no role and grants no role membership (Q22); only the
provisioning script creates or alters the writer login.

**Outside this branch (disclosed):** the regression workflow `.github/workflows/regression.yml` runs the provisioning
script before and after the migrations when a branch carries it. That change is a separate tooling pull request,
merged before this one; this branch does not edit the workflow.

### Tooling predecessor

- **Branch:** `tooling/claims-outbox-writer-provisioning`, cut from `main` at `762683a`.
- **First commit:** `2427d9d9b53356c8e6b1277a93c1512f32b9ae52`. It provisions and verifies the A9.5 writer login in CI.
  Every pre-PR run of this branch, up to and including `49306958377`, used the workflow of that commit ("Use workflow
  from" = the tooling branch).
- **Second change, after the 2026-12-15 review:** the workflow passes its own read-only job token
  (`SBN_GITHUB_TOKEN`; contents and pull requests, read only) to the regression step. In run `49306958377`, the
  anonymous pull-request lookup of T130 was answered HTTP 403 (rate limit) on one runner. With the token, T130 reads
  the pull request as an authenticated, read-only client. The token is sent only to `api.github.com` and is never
  printed. That commit is `29c10637fc9add340a360c159450cbc68c3e1438`; the first official-evidence run with it was the
  pre-PR run `49557014198` (both runs 129/130, only T130 pending; E1–E8 PASS).
- **Pull request #118**, approved for merge by the architecture owner at exact HEAD
  `29c10637fc9add340a360c159450cbc68c3e1438` (tree `6f673a354956e35d7f3c213a064090e317dce7e7`), was merged into `main`
  as `6dacc941c673226dad27e59812b9b96ebede42fc` (parents `762683a` and `29c1063`; its tree equals the approved HEAD's
  tree; it changes only `.github/workflows/regression.yml`, +15 lines).
- **Order:** the tooling pull request was reviewed, accepted and merged into `main` first. This branch was then rebased
  onto that `main` (`6dacc94`) without any merge commit (T001 and T130 require a branch with no merge commit, based on
  current `main`), and its pull request is opened. The rebase changed no content: each of the seven commits is
  identical to its predecessor. The earlier SHAs, based on `762683a`, stay recorded here and in the evidence as
  history:

  | Before the rebase | After the rebase | Content |
  |---|---|---|
  | `cfc7ef2` | `8dd02c7` | module, migration 70, harness T001–T130, register |
  | `2a6afbb` | `10663e2` | Q21 separate writer login, Q22 provisioning (packet v4) |
  | `71295f7` | `be1bcdf` | writer reads the A1 permission tables used by the A9.2 reviewer check |
  | `6b229a1` | `8c15a86` | harness: suspend VR1 before its successor |
  | `8b9dd22` | `8d01581` | NULL-safe CHECKs; harness fixes T052, T057, T099, T110 |
  | `77a9380` | `2df989e` | harness: `INVALID_JSON` (T097), `requestId` set aside (T100) |
  | `097034e` | `2cec88d` | per-level nested categorization (T124/T125), FINAL ARCH APPROVAL v4 recorded, CI token for T130 |

  The pre-PR runs (among them `49306958377` at `77a9380` and `49557014198` at `097034e`) were made at the earlier SHAs.

## Contract register (`A9-OUTBOX-INTENT-1`)

| Vocabulary | Values (fixed order) |
|---|---|
| Intent kind | `CLAIM_SUBMISSION` |
| Event codes | `REGISTER_INTENT`, `PLACE_INTERNAL_HOLD`, `CLEAR_INTERNAL_HOLD`, `CANCEL_INTENT` |
| Dispositions (derived) | `STAGED_SYNTHETIC`, `HELD`, `CANCELLED` |
| Hold kinds (derived) | `SYSTEM`, `HUMAN` |
| System hold reasons (registration only) | `EXTERNAL_CONFORMANCE_PENDING`, `RIGHTS_NOT_ESTABLISHED`, `PROFILE_UNUSABLE` |
| Human hold reasons (`PLACE_INTERNAL_HOLD` only) | `RELEASE_CHANGED`, `CORRECTION_REVIEW`, `SECURITY_REVIEW` |
| Cancel reasons | `REQUEST_WITHDRAWN`, `SUPERSEDED_BY_CORRECTION`, `GOVERNANCE_DIRECTION` |
| Lineage algorithm | `A9-OUTBOX-LINEAGE-1` |
| Writer login | `sbn_claims_outbox_writer` (LOGIN, NOINHERIT, no administrative attribute, member of no role and with no member; its own credential, `CLAIMS_OUTBOX_DATABASE_URL`) |
| Transport authority | `NOT_GRANTED`; every output carries `transportAuthorized: false` |

**Intent view keys, in order:** `contractVersion`, `intentId`, `intentKind`, `submissionId`, `claimId`,
`organizationId`, `facilityId`, `facilityRegulatoryProfileId`, `routeType`, `environment`, `profileVersionId`,
`profileFingerprintSha256`, `payloadSha256`, `manifestSha256`, `packageSealSha256`, `releaseEventId`,
`releaseLastSequence`, `correctionLineageDigest`, `registeredDisposition`, `disposition`, `holdKind`, `holdReason`,
`latestEventId`, `lastSequence`, `events`, `transportAuthorized`, `evaluatedAt`.

- `facilityId` and `facilityRegulatoryProfileId` are the **frozen header** values, never the Claim's current ones.
- `disposition` is the **recorded** internal disposition. It is never current execution eligibility.
- A registration answers `{ replayed, intent }`: 201 for a new intent, 200 for a replay.

**Lineage digest (`A9-OUTBOX-LINEAGE-1`):** the lowercase hex SHA-256 of the UTF-8 text, LF-joined, without a
trailing LF: `A9-OUTBOX-LINEAGE-1`, `claim=<claimId>`, then one line
`<correctionLinkId>|<priorSubmissionId>|<correctedSubmissionId>|<reasonCode>` per A6.9 link in chain order.

## Boundary statements (§2.4, frozen)

A9.5 records a durable **internal governance intent**. It is **not a deliverable claim payload**. Under
`A9-OUTBOX-INTENT-1`, these five statements are frozen:

1. **No A9.4 mapping identity or bytes are bound to an A9.5 intent as transport-ready evidence.** The mapping columns
   are NULL by CHECK. A9.4's `EXTERNAL_SCHEMA` result today is `SOURCE_NOT_ESTABLISHED`, and A9.5 never states or
   implies that a Dubai mapping passed an approved external schema.
2. **A9.6 cannot infer an available delivery payload from an A9.5 intent.** The intent names the frozen submission and
   its digests for identity only. It carries no mapped bytes, no output digest and no schema package.
3. **Synthetic staging is not permission to send.** `STAGED_SYNTHETIC` is an internal disposition.
   `transportAuthorized` is the literal `false` on every A9.5 output: the API DTOs, the internal reader and the
   journal metadata.
4. **Any future external mapping identity or exact-byte binding requires separately approved governance.** That means
   a new contract, and a new migration that relaxes the NULL CHECK. This contract grants none.
5. **`STAGED_SYNTHETIC` is a recorded internal disposition, not current execution eligibility (K3).** It states only
   what the registration or clear event recorded under the gates of that moment. A later release withdrawal,
   correction or profile suspension does not alter that record, and the record never permits an A9.6 attempt. A9.6
   must independently revalidate the A6.7 integrity, the A6.8 release (the same release event, still the latest), the
   A6.9 lineage, the A9.2 route usability, and SC1–SC9, and refuse if any current gate fails.

## Schema decision

One additive migration, the 70th. **No frozen data is stored again:** only ids, codes, digests and database times.

**`claims_exchange_outbox_intents`:** `id`; `organization_id`; `facility_id` (the frozen header facility);
`facility_regulatory_profile_id` (the frozen header profile); `claim_id`; `submission_id`; `intent_kind`;
`route_type`; `environment`; `profile_version_id` and `profile_fingerprint_sha256` (both NULL or both set);
`submission_contract` and `payload_schema` (an exact pair); `payload_sha256`, `manifest_sha256`,
`package_seal_sha256`; `release_event_id` (NOT NULL) and `release_last_sequence`; `correction_lineage_digest`;
`mapping_package_id` and `mapping_digest` (**CHECK both NULL**); `hold_reason_code`; `recorded_by_user_id`,
`recorded_by_membership_id`; `contract_version`; `recorded_at`.

**`claims_exchange_outbox_events`:** `id`; `intent_id` and `organization_id` (a composite FK to the intent);
`sequence`; `event_code`; `reason_code`; `prior_event_id`; `actor_user_id`, `actor_membership_id`;
`contract_version`; `recorded_at`.

- **Keys:** `UNIQUE (organization_id, submission_id, route_type, environment)`; `UNIQUE (id, organization_id)`;
  `UNIQUE (intent_id, sequence)`; a partial `UNIQUE (prior_event_id)`; one `REGISTER_INTENT` per intent.
- **CHECKs:** intents `contract_chk`, `route_chk`, `contract_pair_chk`, `digest_chk`, `profile_chk`, `release_chk`,
  `mapping_chk`, `hold_chk` (NULL reason ⇒ synthetic route with a bound profile version; Dubai ⇒ a reason); events
  `contract_chk`, `sequence_chk`, `shape_chk` (event/reason combinations), `prior_chk`.
- **Foreign keys:** thirteen, every one `ON DELETE RESTRICT`.
- **Write boundary (D7b, K1, Q21):** writes on both tables are revoked from PUBLIC; only the writer login
  `sbn_claims_outbox_writer` holds `SELECT, INSERT`. The first BEFORE INSERT trigger on each table, in invoker mode,
  refuses with `42501` any insert whose `current_user` is not the writer, the application login and the table owner
  included. The validation functions are `SECURITY DEFINER` with a fixed `search_path`.
- **Writer privileges (Q21):** besides the two tables, the writer holds `SELECT` on the owner tables the write
  transaction reads, `SELECT, INSERT` on `audit_events` (the journal row), and `EXECUTE` on
  `claims_exchange_outbox_lock_row(target, row_id)`, a `SECURITY DEFINER` function that takes the claim or facility
  row `FOR UPDATE NOWAIT` (a row lock needs `UPDATE`, which the writer never holds). It holds no `UPDATE`, `DELETE` or
  `TRUNCATE` on any table.
- **Provisioning check (Q22):** before it creates any object, the migration refuses (`42501`,
  `claims_exchange_outbox_provisioning`) unless the writer exists as a LOGIN role with `NOINHERIT` and no
  `SUPERUSER`, `CREATEROLE`, `CREATEDB`, `REPLICATION` or `BYPASSRLS`, and no role is a member of it or held by it.
- **Intent insert guard:** takes `claims` then `facilities` `FOR UPDATE` (the service's order); checks SC1, SC3, SC4,
  SC5 and SC8; recomputes the payload digest, the manifest digest and the package seal with A6.7's own SQL formula;
  reads the frozen header fail-closed (D7c); requires the submission's latest A6.8 event to be the
  `AUTHORIZE_RELEASE` named by `release_event_id` / `release_last_sequence`; requires the submission to be no A6.9
  link's prior; checks the SC9 profile version scope and fingerprint; and requires the recorder to grant
  `claimsOutbox.register` now.
- **Deferred registration check:** a `DEFERRABLE INITIALLY DEFERRED` constraint trigger refuses, at COMMIT, any intent
  without exactly one `REGISTER_INTENT` at sequence 1.
- **Event insert guard:** contiguous sequence and the exact latest predecessor; `REGISTER_INTENT` only in its intent's
  own transaction, with the intent's `hold_reason_code`; the D6 transitions derived in SQL; for
  `CLEAR_INTERNAL_HOLD`, the same two locks and the release and correction checks again; the actor grants
  `claimsOutbox.register` (REGISTER) or `claimsOutbox.govern` (others) now.
- **Immutability:** UPDATE (a no-op included), DELETE and TRUNCATE (CASCADE included) are refused on both tables.
- **Database time:** `recorded_at` is the transaction's timestamp (`now()`, which is `transaction_timestamp()`); any
  other value is refused.

**Stated limits (K2):** SQL is a secondary consistency check. `jsonb` keeps the last of duplicate keys and
normalizes whitespace and order, so SQL never establishes canonical form. Canonical integrity is established only by
the service, before the writer login writes.

## State decision

There is **no state or status column**. The pure reducer derives everything from the ordered events:
`registeredDisposition`, `disposition`, `holdKind`, `holdReason`, `latestEventId`, `lastSequence`. A history that is
empty, has a gap, names a wrong predecessor, holds an unknown event, an illegal transition or a wrong reason reduces
to an error, and every read of it answers 409 `CLAIMS_EXCHANGE_OUTBOX_INTEGRITY`.

**Registration (D3):** 401 → 400 → 404/403 → 409 `INTEGRITY` (source/scope) → { existing key: 200 replay | 409
`KEY_CONFLICT` } → { new key: 409 `NOT_RELEASED` → 409 `CORRECTION_CONFLICT` → 409 `INTEGRITY` (A9.4) → 201 }.
An existing key never receives `NOT_RELEASED` or `CORRECTION_CONFLICT`.

| Route | Condition (new key) | Registered as | REGISTER reason |
|---|---|---|---|
| `CONTROLLED_SYNTHETIC` | candidate `ROUTE_CANDIDATE` | `STAGED_SYNTHETIC` | NULL |
| `CONTROLLED_SYNTHETIC` | candidate `CONFIGURATION_ONLY` / `NOT_SELECTABLE` | `HELD` (system) | `PROFILE_UNUSABLE` |
| `DUBAI_DHPO_ECLAIMLINK` | candidate not `ROUTE_CANDIDATE` | `HELD` (system) | `PROFILE_UNUSABLE` |
| `DUBAI_DHPO_ECLAIMLINK` | coding status is the legacy status | `HELD` (system) | `RIGHTS_NOT_ESTABLISHED` |
| `DUBAI_DHPO_ECLAIMLINK` | otherwise, any A9.4 verdict | `HELD` (system) | `EXTERNAL_CONFORMANCE_PENDING` |

**Replay (D4):** an existing key answers 200 with the existing intent and its full history only if R1 it is not
cancelled, R2 its history reduces, R3 every immutable registration fact equals the fresh fact, and R4 a fresh matrix
evaluation gives the same registered disposition and reason. Anything else is 409 `KEY_CONFLICT`, with no write and
no journal. The current disposition is returned, not compared (Q15).

**Transitions (D6):**

| Current (derived) | Event | Next |
|---|---|---|
| none | `REGISTER_INTENT` | `STAGED_SYNTHETIC` or `HELD`/SYSTEM |
| `STAGED_SYNTHETIC` | `PLACE_INTERNAL_HOLD` (human reason) | `HELD`/HUMAN |
| `HELD`/HUMAN of an intent registered STAGED | `CLEAR_INTERNAL_HOLD` (no reason), after fresh revalidation | `STAGED_SYNTHETIC` |
| `HELD`/SYSTEM | `CLEAR_INTERNAL_HOLD` | refused 409 |
| `HELD`/any | `PLACE_INTERNAL_HOLD` | refused 409 |
| `STAGED_SYNTHETIC` or `HELD`/any | `CANCEL_INTENT` (cancel reason) | `CANCELLED` (terminal) |
| `CANCELLED` | any | refused 409 |

- `CLEAR_INTERNAL_HOLD` revalidates under the claim and facility locks: SC1–SC9; A6.8 still `RELEASE_ELIGIBLE` with
  the same `release_event_id` (Q16); the same lineage digest; candidate `ROUTE_CANDIDATE` with the same profile
  version and fingerprint. Any failure is 409 `TRANSITION_REFUSED`, and the intent stays HELD.
- A Dubai intent is only ever HELD/SYSTEM, then possibly CANCELLED. A synthetic intent registered system-held can only
  be cancelled, and its key is consumed (Q17).
- The event POST checks the intent's organization (404), `priorEventId` = the latest event (409
  `PREDECESSOR_MISMATCH`), legality (409 `TRANSITION_REFUSED`), then the `CLEAR` revalidation.

**Locks, retries and unknown outcome (D7, D8):** one SERIALIZABLE transaction; the claim row, then the frozen header
facility row, both `FOR UPDATE NOWAIT`; a busy row is waited out outside the transaction and the decision restarts
fresh. Write conflicts (`40001`, `23505`, deadlock, the adapter's write-conflict form) are retried, bounded at three
attempts, then 409 `CLAIMS_EXCHANGE_OUTBOX_CONFLICT`. An unknown commit outcome is reconciled by the exact key, or by
intent, sequence, code and actor, and is never re-inserted.

## Permission decision

| Code | Admin | Viewer |
|---|---|---|
| `claimsOutbox.register` | ✅ | ❌ |
| `claimsOutbox.govern` | ✅ | ❌ |
| `claimsOutbox.read` | ✅ | ✅ |

| Operation | Permission | Answer |
|---|---|---|
| `POST /api/claim-submissions/:submissionId/outbox-intents` | `claimsOutbox.register` | 201 new / 200 replay / 409 per D3–D4 |
| `POST /api/claim-outbox-intents/:intentId/events` | `claimsOutbox.govern` | 201 / 409 per D6 |
| `GET /api/claim-outbox-intents/:intentId` | `claimsOutbox.read` | one view |
| `GET /api/claim-submissions/:submissionId/outbox-intents` | `claimsOutbox.read` | `{ items }` |

- The actor is the authenticated session user. A missing or foreign submission or intent, or a caller who is not a
  member of its organization, gets the identical 404. A member missing the permission gets 403.
- **Errors:** `CLAIMS_EXCHANGE_OUTBOX_` + `NOT_RELEASED` | `CORRECTION_CONFLICT` | `KEY_CONFLICT` |
  `TRANSITION_REFUSED` | `PREDECESSOR_MISMATCH` | `CONFLICT` | `INTEGRITY`. The internal check id (for example
  SC1–SC9) is never sent to the client.
- **Journal:** action `claims_exchange_outbox.recorded`, entity `CLAIMS_EXCHANGE_OUTBOX_EVENT`, one row per accepted
  event, in the same transaction, written by the writer login. Its metadata holds ids, codes, sequence, route,
  environment, profile version, fingerprint, release event, lineage digest, contract and `transportAuthorized: false`.
  No row on a replay, a read or a refusal.
- **Database permission (Q21):** every write transaction (its locks, its owner reads, its inserts and its journal row)
  runs on a separate connection that logs in as `sbn_claims_outbox_writer` with its own credential. The application
  login is not a member of the writer and cannot `SET ROLE` to it; the service never switches role. Reads, and the
  wait for a busy row outside the transaction, use the application login.

## Writer login and provisioning (Q21, Q22)

- **Trust boundary.** Only a connection authenticated as `sbn_claims_outbox_writer` can insert an outbox row. The
  credential is `CLAIMS_OUTBOX_DATABASE_URL`, held by the deployment beside, but separate from, the application's
  `DATABASE_URL`; it is never logged, returned or stored in the repository. Without it the service writes nothing.
- **Role membership.** The writer is a member of no role and no role is a member of it. The application login and the
  migration owner hold no membership in it; the writer cannot assume the application login.
- **Authorized invocation.** The A9.5 service is the only code that opens the writer connection, and only after
  authentication, the `claimsOutbox.register` or `claimsOutbox.govern` permission and every service check have
  passed. The database guards then re-check what SQL can check (K1, K2).
- **Provisioning.** `provision-claims-outbox-writer.ts provision`, run by the database administrator or the
  deployment with an administrator connection (`PROVISIONING_DATABASE_URL`, else `DATABASE_URL`), creates or re-asserts
  the writer login and its attributes and password from `CLAIMS_OUTBOX_DATABASE_URL`, removes any membership, grants
  `CONNECT` and schema `USAGE`, and, once the tables exist, grants the application login `SELECT` on them when it does
  not own them. It is idempotent, prints no secret, and stops with a non-zero exit when the administrator cannot
  create roles. The migration owner, the application login and the writer stay three separate privilege sets.
- **Verification.** `provision-claims-outbox-writer.ts verify` checks, and fails closed on any failure: the migration
  is applied; the tables and the lock function are owned by the migration owner and the writer owns nothing; the
  writer's attributes and memberships; its privileges (INSERT only on the two tables and the journal, no UPDATE,
  DELETE or TRUNCATE); role assumption under the writer's own credential (it logs in as itself, cannot `SET ROLE` to
  the application login and cannot write an owner table); trigger enforcement (all nine A9.5 triggers enabled, and a
  back-dated intent inserted by the writer itself is refused by the intent guard); and role assumption by the
  application login, which must be refused. Migration replay is proved by `db:verify:replay`.
- **Internal reader for A9.6 (D12):** `getOutboxIntentOf(intentId, tx)` returns the same view and ordered events,
  read-only on the caller's transaction, with no payload, mapped bytes or delivery reference. It reports the recorded
  disposition only and claims no eligibility.

## Reads

One READ ONLY snapshot per read; no lock, journal or network; deterministic order. A corrupted history answers 409
`CLAIMS_EXCHANGE_OUTBOX_INTEGRITY`.

## Output safety

No answer, error, journal row or A9.5 log line contains frozen or mapped bytes, a patient, member or policy value, an
external identifier value, code text, a credential or an endpoint. No network or HTTP-client module is imported.

## Residual R-A95-1 (disclosed)

**v4 (after Q21).** An application login that is not a superuser can no longer write an outbox row: it holds no
membership in the writer and cannot `SET ROLE` to it. Two holders stay outside the boundary:

- **a holder of the writer credential itself** can insert rows directly. The database guards still refuse every row
  that SQL can judge invalid, but SQL alone cannot establish route usability, by design (K1);
- **a superuser** can assume any role and disable triggers. In development and CI the application login is a
  superuser, so there the boundary is not established. `verify` fails on such a login and passes only with
  `--allow-superuser-app-login`, which the regression workflow uses and which a deployment must not use.

Custody of the writer credential, and running the application as a non-superuser login, are deployment controls. The
production custody procedure is proposed as an A10 hardening item; this contract does not claim it.

**Status: OPEN** (kept open by the 2026-12-15 review). Both limitations above stay open. No development or CI result,
and no FINAL approval of this package, certifies production security.

## Nested regression evidence (T124, T125)

A9.5 invokes A9.4, which nests A9.3 → A9.2 → A9.1 → A8.10. A8.10 runs two chains: A8.9 → A8.8 → … → A8.1 → A7.10 → …
→ A7.1 → A6.10 → … → A6.6, and CRG-01B → (CRG-01 → A8.3 → …) and (A8.5 → A8.3 → …). Every one of these suites
asserts facts about its own branch, written before A9.5 existed. In run `49306958377` (both runs 124/130) A9.4 failed
16 checks and the chain printed 892 nested FAIL lines, 668 of which A9.4's own evidence log left UNCATEGORIZED. T124
and T125 failed for that reason and for no other.

**Investigation.** Each of the 892 lines was traced to its suite's committed check at main and to the condition that
fails on this branch. Every one fails for a property of this branch, not of its owner:

- **BRANCH** — the start gate names the suite's own feature branch, or main and approval commits checked against it;
- **HEAD** — the suite's pushed HEAD, tracking branch, PR lookup or "checks before this one" count names its own branch;
- **SCOPE** — the one approved A9.5 migration (70 against main's 69), the two approved A9.5 tables, the A9.5 module
  directory, its two schema models, its contract literal `OUTBOX_CONTRACT`, its vocabulary (three permissions, seven
  error codes, one audit action, the `app.ts` mounts), its `package.json` script, or its paths in the diff. The deepest
  is A6.6 T081, which fails on any table matching `outbox`; CRG-01 CRG-G08 fails because two of the four A7 patterns it
  reviews contain `outbox` and the A9.5 tables are not yet on main;
- **AGGREGATE** — a check that requires a nested suite to pass, and so fails because of the items above.

No line was found whose cause is a change of an earlier owner's behaviour, data or code.

**What T124 and T125 now prove.** `backend/src/integration/a9-outbox-governance/a95-nested.ts` holds one written rule for
each suite and check that fails here: its category and the cause it names, with the check's own table or path pattern
copied from its committed harness. For every line, the harness re-proves that cause on this branch from facts it
computes itself:

- the line names this branch, or a commit that is an ancestor of HEAD, and this run is at the exact pushed HEAD on a
  tree clean at the start;
- the migrations are main's plus the one A9.5 migration, main's files are unchanged and every applied checksum matches;
- the only live tables outside main's migrations are the two A9.5 tables, and each check's own pattern matches nothing
  else outside main;
- every changed path is on the A9.5 §9 allowlist; the only new module directory is A9.5's; the schema adds only the two
  A9.5 models; the only contract literal added is `OUTBOX_CONTRACT`; the vocabulary added is exactly the packet's;
- the A9.1–A9.4 owner directories and the CRG-01 module are unchanged; the importers of the A9.2 service are its route
  and the approved consumers; every changed integration path is in the A9.5 harness directory;
- for an aggregate, every nested failure the line names (or, where it names none, every failure below it) is itself
  categorized and re-proved.

The raw logs are read level by level, each through the SHA-256 its parent printed, and every nested line a parent printed
must begin a line of the child's log. A line its parent cut at 300 characters is proved through the same check of the
same suite printed in full in another chain. A FAIL with no rule is UNCATEGORIZED, and a rule whose cause does not hold
is NOT PROVED; either fails T125, and T124 fails if any A9.4 failure is either. Nothing is suppressed, relabelled or
bypassed: every original FAIL line is kept verbatim in `backend/a95-nested-evidence-<run>.log` with its rule and the
result of its re-proof.

**Offline replay.** The rules were replayed against the downloaded logs of both runs of `49306958377` at HEAD
`77a9380`: 892 lines each, 0 uncategorized, 0 not proved, 0 disagreeing parent lines. Breaking any single branch fact in
the replay (a path outside the allowlist, an extra table, a changed contract or vocabulary, another HEAD, a changed
migration, an unknown commit, the CRG facts, the harness directory) leaves lines NOT PROVED, and an injected unknown FAIL
line is UNCATEGORIZED.

## Acceptance runs

**PENDING.** Two official runs of T001–T130 are made after the pull request is opened, at its exact pushed HEAD, as two
GitHub Actions jobs on fresh runners, and a third job compares their evidence (E1–E8). T122 writes the frontend lint
and build outputs to `backend/a95-frontend-lint-<run>.log` and `backend/a95-frontend-build-<run>.log`. T130 proves the
open pull request itself. Self-merge is prohibited.

## Non-claims (NOT ESTABLISHED)

- A9.5 records an internal governance intent, **not a deliverable claim payload**.
- **No A9.4 mapping identity or bytes are bound as transport-ready evidence.** A Dubai intent never implies that a
  mapping passed an approved external schema.
- **A9.6 cannot infer an available delivery payload from an A9.5 intent.**
- **Synthetic staging is not permission to send.** `transportAuthorized` is false on every output.
- **Any future external mapping identity or exact-byte binding requires separately approved governance.**
- No DHA, eClaimLink or payer registration, credential, connectivity or conformance.
- No live transmission, credential activation, automatic dispatch, external acknowledgement or payer claim-status
  assertion.
- **`STAGED_SYNTHETIC` is not current execution eligibility** (K3). A9.5 makes no claim about any gate after its
  recorded event.
- **The database write boundary does not cover a holder of the writer credential or a superuser** (R-A95-1). In
  development and CI the application login is a superuser.
- **SQL never establishes canonical decoding** (K2). Only the service does.
- No financial fact.
- **A10-RISK-01 stays OPEN.** No connection, credential activation, claim dispatch or payer transmission is authorized.
