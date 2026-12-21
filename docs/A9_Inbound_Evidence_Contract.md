# A9.7 Inbound Acknowledgements, Rejections & Status Normalization — Register (A9-INBOUND-EVIDENCE-1)

A9.7 records one controlled synthetic inbound envelope:
- its exact bounded bytes and their SHA-256;
- an exact correlation to one A9.6 attempt, or a quarantine with a reason;
- exactly one immutable normalization.

It never infers payer receipt, acceptance, adjudication or payment. It never changes an A9.6 attempt or event, and
it never keeps a mutable "latest status".

**FENCE.**
- A transport observation is not an inbound acknowledgement.
- An inbound synthetic signal is not a payer decision.
- `sourceAuthority` is always `CONTROLLED_SYNTHETIC`.
- `externalReceiptAuthority`, `claimAdjudication` and `paymentStatus` are always `NOT_ESTABLISHED`.
- `transportAuthorized` is always false.

## Approval record

- **Contract:** `A9-INBOUND-EVIDENCE-1`, as specified in the architecture owner's build package
  `SBN_A9_7_Inbound_Acknowledgements_Rejection_and_Status_Normalization` (11 December 2026), with the changes of the
  head developer's **A9.7 Contract Decision Record v2** (18 December 2026). The package is the contract. The record
  changes it only where listed below.
- **Questions Q1–Q5** (head developer, 16 December 2026) were answered by the architecture owner on 18 December 2026.

### Conditional approval (18 December 2026)

- **Reviewer role:** Architecture Owner
- **Decision date:** 18 December 2026
- **Contract:** `A9-INBOUND-EVIDENCE-1`
- **Status:** CONDITIONAL ARCHITECTURE APPROVAL — five decisions (Q1–Q5) to be incorporated before FINAL approval;
  they are incorporated by Decision Record v2 and by this register.
- **FINAL ARCHITECTURE APPROVAL:** granted on 21 December 2026 on Decision Record v2, recorded verbatim below.

### Final architecture approval (21 December 2026)

- **Reviewer role:** Architecture Owner
- **Decision date:** 21 December 2026
- **Contract:** `A9-INBOUND-EVIDENCE-1`
- **Approved version:** Contract Decision Record v2
- **Status:** FINAL ARCHITECTURE APPROVAL
- The Q1–Q5 decisions and R1–R3 clarifications are accepted.
- To be preserved, as the approval lists them:
  1. independent correlation and normalization, including `BOUND + UNMAPPED_SIGNAL`;
  2. strict synthetic marker and fixture-manifest validation;
  3. identity-only encoding and bounded immutable evidence;
  4. tenant-scoped foreign keys and fail-closed integrity checks;
  5. a complete, paginated A9.8 evidence handoff that selects no winning signal;
  6. separate writer credentials and no public ingestion endpoint;
  7. all original T001–T130 acceptance requirements.
- The engineering review of the same date, at `8def9b938e859ce50aacf07fc18c8d6027d0fc43` with the manual run
  `50354093875` (129/130 in both executions, only T130 pending), is **PRE-PR ENGINEERING PASS**. Still required before
  merge: the A9.7 pull request against clean `main` at the exact pushed HEAD, two independent official PR-triggered
  executions at 130/130 each (T005 and T130 included), the E1–E8 comparison with the original nested evidence and
  SHA-256 manifests, and engineering FINAL PASS.
- **Authorization limit (18 and 21 December 2026 reviews):**
  - Controlled synthetic inbound evidence only.
  - No payer ACK, adjudication, financial posting, real ingestion or external transmission is authorized.
  - **R-A95-1 and A10-RISK-01 remain OPEN. Self-merge is prohibited.**

### Timing disclosure

- The architecture owner's review of 18 December 2026 states that the A9.7 branch, migration and product code are
  not to be created until A9.6 PR #120 is merged and A9.7 receives written final approval.
- A9.6 was merged on 17 December 2026 (start gate, below).
- On **18 December 2026** the head developer decided to start A9.7 **before** the written FINAL approval, on this
  register and Decision Record v2. The reason given: the architecture owner was not available to review at that
  time.
- The written FINAL approval was given on **21 December 2026**, three days after the work began.
- **Start-gate compliance is not claimed retrospectively.** The branch, the migration and the product code were created
  on 18 December 2026, before that approval.
- Until FINAL approval was given:
  - no pull request was opened;
  - the branch was pushed only so that the head developer could run the regression workflow by hand
    (`workflow_dispatch`): first the A9.6 suite on this branch, to prove the migration on PostgreSQL and to collect
    the exact nested lines this branch makes fail; later the A9.7 suite;
  - such a manual run is working evidence only, never an official run;
  - any correction the final review required was to be applied before submission; the final review required only
    this register's approval record, applied on 21 December 2026.
- This disclosure stays in the register.

## Start gate

1. A9.6 (`A9-TRANSPORT-ATTEMPT-1`) has engineering FINAL PASS. **Done:** granted on 17 December 2026 at HEAD
   `a296681d51f6352a38d563903dba4d7401217ae7`.
2. A9.6 is merged by the accepted process. **Done:**
   - PR #120 was merged as `6d26b8bd85b5f08e8924f84989e882b6924ee66e`.
   - Its parents are `aa8aed866305643ec454a5b161cdaf07673b794b` and
     `a296681d51f6352a38d563903dba4d7401217ae7`.
   - Its tree `4ea8b0c8f16671b7c19163a81d68de215b791c23` equals the approved HEAD's tree.
   - There are 71 migrations.
   - `main` at the start of A9.7 is `6d26b8bd85b5f08e8924f84989e882b6924ee66e`.
3. Build step 01: the final A9.6 exports and SHAs are verified on that `main`, and the dependency table below is
   filled in. **Done** on 18 December 2026:
   - Every export A9.7 needs exists at `6d26b8b`, and no owner-side change is needed.
   - If an export were missing, work would stop and a separate owner-side change would be raised.
   - Private tables are never queried as a workaround, except through the database's own foreign-key and guard
     checks named in this register.
4. Written FINAL architecture approval: **granted on 21 December 2026**, after the work began on 18 December 2026.
   This item was not met when the branch was created, and the register does not claim otherwise (timing disclosure,
   above).
5. This register is the first commit of the A9.7 branch, before the migration.

## Dependencies (pinned at step 01)

| Owner | Reader / fact A9.7 uses | Export, file and line at `6d26b8b` (blob) | A9.7 must not |
|---|---|---|---|
| A9.6 | the attempt: organization, facility, state and ordered events (BEGIN recorded or not); contract `A9-TRANSPORT-ATTEMPT-1` | `getTransportAttemptOf(attemptId: unknown, tx: DbClient): Promise<TransportResult<AttemptView>>`, `claims-exchange-transport/transport.service.ts:837` (`88a9338465a6`); `TRANSPORT_CONTRACT`, `transportEventCodes`, `attemptStates`, `EXTERNAL_RECEIPT_STATUS`, `TransportEventView`, `AttemptView`, `transport.types.ts:16,26,29,48,81,94` (`410427272b69`); `reduceTransportAttempt(events)`, `transport.reducer.ts:68` (`70a86bb0aaf2`) | begin another attempt; append or overwrite a transport event; treat an observation as a receipt |
| A9.6 | the attempt row's organization only, for the GET route's membership check (as A9.6's own GET route reads it) | `findAttemptOwnership(attemptId: string, db?: DbClient)`, `claims-exchange-transport/transport.repository.ts:52` (`51160f1bf708`) | judge history from it; read any other column |
| A9.6 (SQL) | unique key `claims_exchange_transport_attempts_scope_key (id, organization_id, facility_id)`, the target of the tenant-scoped foreign key; `BEGIN_INVOCATION` event per attempt (`claims_exchange_transport_events_one_begin_key`) | migration `20261215090000_a9_6_claims_exchange_transport/migration.sql` (`e85487fa6e11`), unchanged | alter, drop or rewrite any A9.6 object |
| A9.5 | contract literal (T002) | `OUTBOX_CONTRACT = 'A9-OUTBOX-INTENT-1'`, `claims-exchange-outbox/outbox.types.ts:18` (`83cfab83c598`) | read or change an intent |
| A9.1 | contract literal, route types and environments (T004): `CONTROLLED_SYNTHETIC`, `SYNTHETIC` | `PROFILE_CONTRACT_VERSION`, `routeTypes`, `environments`, `claims-exchange-profile/claims-exchange-profile.types.ts:9,13,16` (`62d39e995155`) | read a vault; change a profile |
| A9.2 | contract literals (T004) | `ROUTE_SELECT_CONTRACT`, `ADAPTER_INTERFACE_CONTRACT`, `claims-exchange-route/route.types.ts:13,14` (`e2d8dbe7d6ac`) | treat route candidacy as send authority |

- All paths are under `backend/src/modules/`.
- A9.7 decides correlation only from `getTransportAttemptOf`, called on its own SERIALIZABLE ingestion transaction.
  It never correlates from patient, payer, amount, date or "latest attempt".

## Decisions D01–D08

| ID | Decision | Status |
|---|---|---|
| D01 | Two-table immutable envelope + normalization model | As written, plus `signal_reason`, `content_encoding` and the normalization's tenant columns |
| D02 | Source-scoped message key and exact-digest replay | As written |
| D03 | BOUND / QUARANTINED rules and reason vocabulary | Changed by Q1 and by decisions R1–R2 (below) |
| D04 | Local fixture signal mapping; no provider codes | As written |
| D05 | Malformed retention; size and PHI bounds | As written, plus Q2, Q3 and decision R3 |
| D06 | A9.6 transaction-aware read contract and tenant FK | As written; reader confirmed at `6d26b8b`; the FK uses A9.6's existing unique key |
| D07 | Metadata-only GET, read permission, no ingress route | As written |
| D08 | A9.8 receives read-only evidence, not a resend directive | Changed by Q4 |

## Q1 — correlation and normalization are independent

| Input | Correlation | Signal | `signal_reason` | `quarantine_reason` | `matched_attempt_id` |
|---|---|---|---|---|---|
| Intact fixture, exact eligible attempt, known code | `BOUND` | mapped (below) | NULL | NULL | the attempt |
| Intact fixture, exact eligible attempt, unknown code | `BOUND` | `UNMAPPED_SIGNAL` | `UNMAPPED_CODE` | NULL | the attempt |
| Malformed fixture | `QUARANTINED` | `UNMAPPED_SIGNAL` | NULL | `MALFORMED_FIXTURE` | NULL |
| Attempt id unknown, or of another organization (R2) | `QUARANTINED` | `UNMAPPED_SIGNAL` | NULL | `ATTEMPT_NOT_FOUND` | NULL |
| Same organization, other facility (R2) | `QUARANTINED` | `UNMAPPED_SIGNAL` | NULL | `SCOPE_MISMATCH` | NULL |
| Attempt exists, no committed BEGIN | `QUARANTINED` | `UNMAPPED_SIGNAL` | NULL | `ATTEMPT_NOT_BEGUN` | NULL |

- `source_signal_code` keeps the fixture's code exactly. It is NULL only for `MALFORMED_FIXTURE`.
- An eligible attempt is any attempt whose events include `BEGIN_INVOCATION`: `INVOCATION_UNKNOWN`,
  `SYNTHETIC_OBSERVED` or `REFERRED_UNRESOLVED`. Binding never changes the attempt.

| Fixture code | Signal |
|---|---|
| `SYN_ACK_RECEIPT` | `RECEIPT_OBSERVED` |
| `SYN_REJECT_FORMAT` | `FORMAT_REJECTION_OBSERVED` |
| `SYN_REJECT_BUSINESS` | `BUSINESS_REJECTION_OBSERVED` |
| `SYN_STATUS_PENDING` | `PROCESSING_PENDING_OBSERVED` |
| any other code | `UNMAPPED_SIGNAL`, `signal_reason = UNMAPPED_CODE` (BOUND only) |

**SQL (normalization table):**
- controlled-value CHECKs on `correlation`, `normalized_signal`, `signal_reason` and `quarantine_reason`;
- a BOUND row needs an attempt, no quarantine reason and a source code;
- a QUARANTINED row needs no attempt, a reason, `UNMAPPED_SIGNAL` and no signal reason;
- `signal_reason = 'UNMAPPED_CODE'` exactly when the row is BOUND and unmapped, checked NULL-safe with
  `IS NOT DISTINCT FROM`;
- for BOUND, the code-to-signal pair is checked by a CASE CHECK;
- `MALFORMED_FIXTURE` exactly when there is no source code;
- the tenant-scoped composite FK to A9.6, and a BEFORE INSERT guard requiring a recorded `BEGIN_INVOCATION` for a
  BOUND attempt.

## Q2 — closed marker vocabulary (T028)

- The pinned manifest enumerates `CASE-001` to `CASE-999` as 999 literal entries.
- A marker is accepted only by exact membership in that list.
- Any other value is refused before persistence, with no row, no echo and no log of the value. This includes values
  like an Emirates ID, a policy or member reference, or an authorization reference.

## Q3 — content encoding (T024)

- The ingress metadata `contentEncoding` must be exactly `identity`. Anything else is refused before persistence.
- The envelope stores `content_encoding` with `CHECK (content_encoding = 'identity')`.
- There is no decompression code and no HTTP receiver.

## Q4 — A9.8 handoff

- `listInboundEvidenceForFacilityOf(facilityId, tx, page)`:
  - read-only, on the caller's transaction, scoped to one facility;
  - returns every record of that facility: QUARANTINED, BOUND unmapped and BOUND known.
- **Pagination:**
  - order `(recorded_at, id)`;
  - opaque cursor;
  - `limit` defaults to 50, maximum 100;
  - the result is `{ items, nextCursor }`.
- `listInboundSignalsForAttemptOf` and the GET route follow the same rules.
- Nothing is called resolved, no winner is chosen, and no payer outcome is inferred.

## Package contradictions resolved (head developer, 18 December 2026; Decision Record v2 section 6)

- **R1 — inconsistent A9.6 history:**
  - The answer is 409 `CLAIMS_INBOUND_INTEGRITY`, and zero rows are written.
  - `CONTRADICTORY_OWNER_FACTS` is removed from the vocabulary.
  - Basis: package section 05 and T039.
- **R2 — attempt of another organization:**
  - It gives `ATTEMPT_NOT_FOUND`, indistinguishable from an unknown id (T033).
  - The same organization with another facility gives `SCOPE_MISMATCH` (T034).
- **R3 — manifest pins every admissible envelope:**
  - The registry holds one source, `SBN-SYN-INBOUND-01`.
  - Its manifest, pinned by SHA-256 in code, lists:
    - the format literal `SBN-SYN-ACK-1`;
    - the four codes;
    - the markers;
    - the exact template of every envelope the source may present, pinned by SHA-256.
  - **Template pinning (head developer, 18 December 2026).** A9.6 attempt ids are created at run time, so a template
    is the exact envelope with the attempt id replaced by `00000000-0000-0000-0000-000000000000` at a fixed offset.
    An envelope is admitted only if it equals a pinned template byte for byte, apart from that 36-byte slot, which
    must hold a canonical lower-case UUID. Fixtures without a slot (malformed, invalid UTF-8) are pinned by their
    exact SHA-256.
  - An envelope matching no pinned template is refused before persistence.

## Implementation choices (head developer)

1. **Writer login.**
   - The writer is `sbn_claims_inbound_writer`, with credential `CLAIMS_INBOUND_DATABASE_URL`.
   - It is provisioned by the database administrator and verified (`provision-claims-inbound-writer.ts`:
     `provision`, `verify`).
   - It has no role membership. The application login cannot assume it, and the A9.5 and A9.6 writers are not
     reused.
   - The migration fails closed without it.
   - Residual: a holder of the writer credential is a separate trust boundary (R-A95-1 OPEN).
2. **Entry points.**
   - Ingestion is the internal function `ingestSyntheticInboundFixture(ingress, scope)`. It is called only by the
     harness and never mounted on HTTP.
   - The single route is `GET /api/claim-transport-attempts/:attemptId/inbound-signals`. It needs
     `claimsInbound.read` **and** `claimsTransport.read`.
   - The route finds the attempt's organization from the attempt row (`findAttemptOwnership`, as A9.6's own GET
     route). A missing attempt, a foreign one, or a caller who is not a member gets the identical 404; a member
     missing either permission gets 403.
   - **Inconsistent history is refused identically everywhere (head developer, 18 December 2026).** The read then
     judges the attempt through `getTransportAttemptOf` on the same snapshot with the same rule as ingestion
     (`attemptHistoryHolds`). An inconsistent history is 409 `CLAIMS_INBOUND_INTEGRITY`, as at ingestion (R1), never
     a 404 or an empty list. Every A9.6 refusal other than NOT_FOUND counts as inconsistent (fail closed).
   - Query: `after` (opaque cursor) and `limit` (1–100, default 50), each a single value; any other key or any body
     is 400. The answer is `{ items, nextCursor }`.
   - The cursor carries the database's own microsecond UTC text of `recorded_at` and the id. A millisecond value
     would repeat or skip rows recorded within the same millisecond.
3. **Vocabulary.**

   | Item | Values |
   |---|---|
   | Correlation | `BOUND`, `QUARANTINED` |
   | Signals | `RECEIPT_OBSERVED`, `FORMAT_REJECTION_OBSERVED`, `BUSINESS_REJECTION_OBSERVED`, `PROCESSING_PENDING_OBSERVED`, `UNMAPPED_SIGNAL` |
   | Signal reason | `UNMAPPED_CODE` |
   | Quarantine reasons | `MALFORMED_FIXTURE`, `ATTEMPT_NOT_FOUND`, `SCOPE_MISMATCH`, `ATTEMPT_NOT_BEGUN` |
   | Fixture source | `SBN-SYN-INBOUND-01`; format literal `SBN-SYN-ACK-1`; `contentEncoding` `identity` |
   | Journal action | `claims_exchange_inbound.recorded`, one per new envelope, metadata only, none on replay |
   | Results | `VALIDATION_ERROR`, `NOT_FOUND`, `FORBIDDEN`, `CLAIMS_INBOUND_SOURCE_REFUSED`, `CLAIMS_INBOUND_CONFLICT` (409), `CLAIMS_INBOUND_INTEGRITY` (409) |
   | Permission | `claimsInbound.read`: Admin and Viewer. No write permission |

4. **Validation order before any write:**
   1. source;
   2. manifest digest;
   3. encoding;
   4. canonical message id;
   5. size 1–8192;
   6. envelope matches a pinned template;
   7. UTF-8 and the closed key set (a failure is admitted as `MALFORMED_FIXTURE`);
   8. marker and format literal (a failure is refused).
5. **Transaction.**
   - One SERIALIZABLE transaction: exact-key re-read, then the trusted scope (facility of the organization, the
     actor's own membership), then the A9.6 reader, then envelope, normalization and journal.
   - **Journal actor (head developer, 18 December 2026).** `audit_events.actor_user_id` is required and there is no
     system identity. The trusted scope therefore carries `actorUserId` and `actorMembershipId`: the operator who
     stages the synthetic fixture.
     - The service verifies the membership belongs to that user and organization; the envelope insert guard checks
       it again in SQL.
     - The envelope stores `recorded_by_user_id` and `recorded_by_membership_id`.
     - No new permission: ingestion has no public entry point.
     - The writer has SELECT on `facilities` and `organization_memberships` for these checks.
   - Replay with the same digest returns the same evidence, with `replayed = true` and nothing written.
   - A different digest gives 409.
   - A bounded fresh retry runs only on proven 40001, P2034 or `TransactionWriteConflict`.
   - If the commit outcome is unknown, the exact key and digest are re-read before anything else.
6. **CI provisioning in this branch** (as A9.6 decision 8).
   - The writer joins the `PROVISIONS` list of `.github/workflows/regression.yml`, run only on branches that carry
     its script.
   - `SBN_BACKEND_ENV` gains `CLAIMS_INBOUND_DATABASE_URL`.
   - T010 checks that the workflow change is exactly this.
7. **Nested regression.**
   - The new FK into the A9.6 attempts table changes A9.6's TRUNCATE checks. This is proved by catalog evidence: a
     `pg_constraint` list of every FK into the A9.6 tables, each A9.7's own.
   - A9.6 T010 reports the A9.7 module on this branch. This is a branch rule for its own suite and check.
   - Every original nested FAIL line is kept verbatim and categorized per level with independent re-proof. Nothing
     is suppressed.

## Changed acceptance assertions (intent preserved; all others as in the package)

| Check | As updated |
|---|---|
| S05 | valid attempt, unknown code → `BOUND`, `UNMAPPED_SIGNAL`, `UNMAPPED_CODE`, no quarantine reason |
| S07 | unknown or foreign-organization attempt → `QUARANTINED` / `ATTEMPT_NOT_FOUND` |
| T005 | this approval record: the conditional approval (Architecture Owner, 18 December 2026), the final approval (Architecture Owner, 21 December 2026, `A9-INBOUND-EVIDENCE-1`, Decision Record v2, FINAL ARCHITECTURE APPROVAL), the timing disclosure and the start-gate line; no approval line still pending |
| T013 | manifest digest mismatch and an envelope matching no pinned template are both refused before any write |
| T024 | only `contentEncoding: identity` passes |
| T028 | closed marker list: positive `CASE-001`, `CASE-500`, `CASE-999`; negative out of range, non-canonical, Emirates ID-like, policy or member, authorization references |
| T033 | foreign-organization attempt gives exactly the unknown-id outcome |
| T034 | same organization, other facility → `SCOPE_MISMATCH` |
| T039 | inconsistent A9.6 history → 409 `CLAIMS_INBOUND_INTEGRITY`, zero rows; the GET for that attempt is the same 409 for a permitted member, and the identical 404 for anyone else |
| T045 | unknown code on a valid attempt → `BOUND` + `UNMAPPED_SIGNAL` + `UNMAPPED_CODE` |
| T046 | malformed fixture → `QUARANTINED` / `MALFORMED_FIXTURE`, no attempt link, exact bytes and digest kept |
| T057 | direct SQL refuses every illegal correlation, signal and reason combination |
| T096 | `listInboundEvidenceForFacilityOf` gives signal, signal reason and digest in `(recorded_at, id)` order, bounded at 100 |
| T097 | all three kinds of evidence appear in the facility handoff; no resolved or unresolved field exists |

## Fixture templates (build step 02)

Manifest SHA-256 (pinned in `inbound.fixture.ts` as `PINNED_MANIFEST_SHA256`):
`d342871969cebdc17f0460eb9ccd2eecb4a8d12c6a835c6cacca678aeaa9038f`.

The attempt id slot holds the placeholder `00000000-0000-0000-0000-000000000000` in each template. "exact" means a
slotless fixture, admitted only byte for byte.

| Template | Slot offset | Bytes | SHA-256 of the template |
|---|---|---|---|
| S01-RECEIPT | 41 | 130 | `e98dccea54e35155f664c6baf2dc9ea50152bc7acfac2a9c2e40b87ed6ea9722` |
| S02-REJECT-FORMAT | 41 | 132 | `d251ab71ab344b6862a2680b53a8275980c69bad38b239c4b956ab766d35ec01` |
| S03-REJECT-BUSINESS | 41 | 134 | `66cf738726ba42eef75c2ad02840b5169f731497976144c2ba419e2c5ff3820e` |
| S04-PENDING | 41 | 133 | `9ba6b203d0e17296f0011ddd214916c37a54ae474add49d39cf5077130d2feb7` |
| S05-UNKNOWN-CODE | 41 | 132 | `cb59c92cd3b8da5630d4cfd424e49899139b807ec803cb3ca5a6108de5e0b094` |
| S06-INVALID-UTF8 | exact | 7 | `02c0f18308ee8a104dd92bb778f9bb7d26477e2e34e13cbc821e000d14aecdc5` |
| S06-NOT-JSON | exact | 40 | `caea8510a4db7ef15ee349cf38f6689bee48d3b39a7d7dcf1d093a1cb39fb751` |
| S07-RECEIPT | 41 | 130 | `6fb0182132ab9c1c5bafed290e18744b84e77e95c179a16aca4dc27c71202979` |
| S08-RECEIPT | 41 | 130 | `0a2eb282eb729ba734f19d0631f5d0806eac855b6089f3b4866827da373287d9` |
| S09-RECEIPT | 41 | 130 | `3a65fead0c0cc5c921788dd2ad6ae91eb34f86e052f04b7e79c74a3d2bebe69c` |
| S10-RECEIPT | 41 | 130 | `657d7b52690ba3d6d7484888cbd7f4746b0444ccbd172797d4ccd130de668d8d` |
| S10-REJECT-FORMAT | 41 | 132 | `18f9886bad6160ef9d681d286e1f7aff8679044b0600d7ec7478867cf1999bc9` |
| S11-RECEIPT | 41 | 130 | `b3c368fecc4026dbf9a7284912c241f3c76880d7ab445585dde810dd7f73c478` |
| S11-REJECT-BUSINESS | 41 | 134 | `5cf42e6679253342ffe705a1e6eb14334ca940f3e8fa8fd42ca417848e7eb4c6` |
| S12-RECEIPT | 41 | 130 | `408e38dbdf76140c8002cb810db50af938a3a2d39247d97bdfc7f3d578afecb2` |
| T017-WRONG-FORMAT | 41 | 130 | `892254f7ebf24ccc0796e6ba74a2d5ec2d816ee80039903eb16c282a429de3c9` |
| T022-MAX-BOUNDARY | 41 | 8192 | `4c2fa23c117bbccbb4a1d4bd605089eba990b2662e15c3c973491c6ba03b45c9` |
| T025-EXTRA-KEY | 41 | 141 | `b65ab9ba3f710d2beac35456ef49641afa5ff619b1bb15f08bc608ba72c6a1da` |
| T025-NESTED | 41 | 140 | `d466179dc8c084e3e3da1060ba046ee0a789d1d488454f317fbfe9a90d15f113` |
| T025-BAD-ATTEMPT-ID | exact | 104 | `8ca61ff9927f95e6d5547ceb6f696363ed1a51e1226316734373cbae8bbb4ddf` |
| T028-CASE-500 | 41 | 130 | `d9a5f5bf81ccd46c3ef2c066d6359a8878e099369097e274cd60fc0e5a3f8d8c` |
| T028-CASE-999 | 41 | 130 | `0b8d02ec0400faf6e942a17f466b2279f91925471876f51fb7d0c3de1da45d1e` |
| T028-CASE-000 | 41 | 130 | `4dbcd2df927ba12a3c9d1e2dc287edfb222400a24d857d863ac599c04f176c0e` |
| T028-CASE-1000 | 41 | 131 | `d7bfc4ed71cf81487924b744b97f77224ec0d4d74ad20e999e44a9dd24604b17` |
| T028-LOWER-CASE | 41 | 130 | `15490f41de811c103c9648fc0ab1419a9fb7799b763e3ca6df41fba6b8392f44` |
| T028-TRAILING-SPACE | 41 | 131 | `45bd3538abb734290b885a5ef3c5c8b05f6c8c23d45aa18eef08f9ee7a653752` |
| T028-SHORT | 41 | 129 | `57c6fad5587bd4af4ebef46075fcb266403941db0c727a4f9ea69beace48594e` |
| T028-EMIRATES-ID-LIKE | 41 | 140 | `7f88b8ba1000827f876da5db78d6fe4294a2ca2f3a2b655a2c3aad608472c695` |
| T028-POLICY-REF | 41 | 132 | `5ac1691bef9e900ffff3c39923470c7871f85d4d91cf5aec1ce384a947f7b062` |
| T028-MEMBER-REF | 41 | 132 | `9764d46686306e001200c2466aab797edd00cac99cc764c13271d6ffe4092336` |
| T028-AUTHORIZATION-REF | 41 | 134 | `bc4fc18379e38be6983b0c358a8854e7ae2b153833da9a26438aeb871bb343f0` |

## Boundaries and non-claims

- No HTTP POST, webhook, callback, polling, DNS, SOAP, socket, payer SDK, vault or certificate.
- No external transaction id, payer ACK, adjudication, denial amount, remittance or payment.
- No change to the A1–A9.6 owners, their applied migrations, permission semantics or events.
- Live ingestion (gates I1–I8 of the package) needs a separate approved contract. It is never an environment flag.
- **R-A95-1 and A10-RISK-01 stay OPEN. Self-merge is prohibited.**

## Open before submission

1. FINAL ARCHITECTURE APPROVAL of Decision Record v2: **granted** on 21 December 2026 (approval record, above).
2. Fixture template SHA-256 values: **done** (table above).
