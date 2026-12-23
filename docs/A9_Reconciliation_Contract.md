# A9.8 Retry, Unknown Outcome & Exchange Reconciliation — Register (A9-RECONCILIATION-1)

A9.8 records one controlled investigation of an uncertain synthetic transport effect:
- one case for one exact A9.6 attempt;
- an ordered, append-only event history, from which the case state is derived;
- a SHA-256 checkpoint of the owners' facts at each event.

It never resends, never creates a second attempt, and never concludes that a claim was sent, not sent, received,
accepted, denied or paid. It never changes an A9.5, A9.6 or A9.7 row.

**FENCE.**
- A committed A9.6 `BEGIN_INVOCATION` means the effect cannot be disproved. A timeout is not evidence of
  non-delivery.
- `retryAuthorized` is always `false`.
- `externalOutcome`, `payerDecision` and `paymentStatus` are always `NOT_ESTABLISHED`.
- `CLOSED_UNRESOLVED` is an administrative state only.

## Approval record

- **Contract:** `A9-RECONCILIATION-1`, as specified in the architecture owner's build package
  `SBN_A9_8_Retry_Unknown_Outcome_and_Exchange_Reconciliation` (14 December 2026), with the changes of the head
  developer's **A9.8 Contract Decision Record v2 and v3** (21 December 2026). The package is the contract. The
  records change it only where listed below.

### Conditional approval (21 December 2026)

- **Reviewer role:** Architecture Owner
- **Decision date:** 21 December 2026
- **Contract:** `A9-RECONCILIATION-1`
- **Decision Record v1:** CONDITIONAL ARCHITECTURE APPROVAL, with three corrections required: C1 (evidence
  classification), C2 (complete evidence checkpoint) and C3 (dedicated database writer).
- **Decision Record v2:** CONDITIONAL APPROVAL.
  - C1: ACCEPTED.
  - C3: ACCEPTED.
  - C2: ACCEPTED IN PRINCIPLE, with one interface correction (the A9.7 evidence item carries no organization or
    facility).
  - All other v2 corrections, D01–D10 and T001–T130 remain accepted.
- **Decision Record v3:** the C2 interface correction only.

### FINAL ARCHITECTURE APPROVAL (22 December 2026)

- **Reviewer role:** Architecture Owner
- **Decision date:** 22 December 2026
- **Contract:** `A9-RECONCILIATION-1`
- **Approved version:** Contract Decision Record v3, incorporating accepted v2 corrections C1–C3
- **Status:** FINAL ARCHITECTURE APPROVAL

The architecture owner's decision: "**FINAL ARCHITECTURE APPROVAL — GRANTED.**" "The remaining C2 interface correction is
accepted. The contract now correctly uses A9.5/A9.6 for organization, facility, Claim and submission identity, while
consuming only the actual A9.7 reader fields."

"A9.8 implementation is now authorized to begin" from clean main at `f957c24c77560992e682f1b53209a4cf94b2c2bb`. "The
approval register must be committed first and record this exact decision."

Technical implementation requirements, as written in the decision:

1. Pin the merged A9.5–A9.7 owner exports, exact DTO keys and four A9.7 scope constraints before implementation.
2. Preserve the one-snapshot checkpoint, complete pagination, 100-page ceiling and fail-closed behavior.
3. Include every BOUND signal in the digest, including unmapped signals; exclude QUARANTINED evidence.
4. Preserve `UNMAPPED_BOUND_ONLY`, the separate evidence counts and known-signal-only mixed classification.
5. Implement the dedicated `sbn_claims_reconciliation_writer` with separate credentials, least-privilege permissions and
   fail-closed provisioning.
6. Preserve the original immutable event transitions, one-case-per-attempt restriction and human-controlled reopening.
7. Execute all T001–T130 assertions, including cross-attempt isolation, corrupt evidence, database failures, concurrent
   ingestion and credential-boundary tests.
8. Do not modify accepted A1–A9.7 owners or historical migrations.

Submission conditions: two independent official CI runs at the same pushed HEAD, both 130/130 PASS, E1–E8 PASS and
complete SHA-256 evidence verification. No self-merge or premature engineering FINAL PASS. A9.8 remains strictly internal
synthetic reconciliation: `retryAuthorized` must remain `false`, and `externalOutcome`, `payerDecision` and
`paymentStatus` must remain `NOT_ESTABLISHED`. R-A95-1 and A10-RISK-01 remain OPEN.

### Timing disclosure

- The architecture owner's review of Decision Record v2 stated: "Do not begin A9.8 coding or migrations until it is
  granted."
- On **22 December 2026**, before the FINAL approval above was received, the head developer decided to start. The local
  branch, this register, and a first draft of the migration, the module, the writer provisioning script and their unit
  tests were written on the developer's machine before that approval, on Decision Records v2 and v3.
- Nothing had been committed, pushed or run against a database when the approval was received later the same day. The
  approval changed nothing in v3, so the draft is kept.
- **Compliance with "no coding before FINAL approval" is therefore not claimed.** Every commit of this branch is made
  after the approval, this register first.
- This disclosure stays in the register.

## Start gate

1. A9.7 (`A9-INBOUND-EVIDENCE-1`) has engineering FINAL PASS and is merged by the accepted process. **Done:**
   - PR #121 was merged as `f957c24c77560992e682f1b53209a4cf94b2c2bb`.
   - Its parents are `6d26b8bd85b5f08e8924f84989e882b6924ee66e` and
     `d35a8ac42921dffade7059de72db53211198fbc2`.
   - Its tree `28486d7c6b17beb3f81b9df8195ec06ecf90f40e` equals the approved HEAD's tree.
   - There are 72 migrations.
   - The merge was accepted by the architecture owner on 21 December 2026.
   - `main` at the start of A9.8 is `f957c24c77560992e682f1b53209a4cf94b2c2bb`.
2. Build step 01: the owner readers are verified on that `main`, and the dependency table below is filled in.
   **Done** on 22 December 2026. Every export A9.8 needs exists at `f957c24`, and no owner-side change is needed.
3. Written FINAL architecture approval: **granted** on 22 December 2026 (above). The first local draft preceded it
   (timing disclosure, above).
4. This register is the first commit of the A9.8 branch, before the migration.

## Dependencies (pinned at step 01)

| Owner | Reader / fact A9.8 uses | Export, file and line at `f957c24` (blob) | A9.8 must not |
|---|---|---|---|
| A9.5 | the intent: identity, `latestEventId`, `lastSequence`; contract `A9-OUTBOX-INTENT-1` | `getOutboxIntentOf(intentId: unknown, tx: DbClient): Promise<OutboxResult<OutboxIntentView>>`, `claims-exchange-outbox/outbox.service.ts:694` (`003b651e466d`); `OUTBOX_CONTRACT`, `OutboxIntentView`, `outbox.types.ts:18,87` (`83cfab83c598`) | update the outbox; read STAGED as permission to send |
| A9.6 | the attempt: identity, `state`, `lastEventId`, `lastSequence`; contract `A9-TRANSPORT-ATTEMPT-1` | `getTransportAttemptOf(attemptId: unknown, tx: DbClient): Promise<TransportResult<AttemptView>>`, `claims-exchange-transport/transport.service.ts:837` (`88a9338465a6`); `TRANSPORT_CONTRACT`, `attemptStates`, `AttemptView`, `transport.types.ts:16,29,94` (`410427272b69`) | create an attempt; append a transport event |
| A9.6 | the attempt row's organization only, for the routes' membership check | `findAttemptOwnership(attemptId: string, db?: DbClient)`, `claims-exchange-transport/transport.repository.ts:52` (`51160f1bf708`) | judge history from it |
| A9.7 | the BOUND evidence of one attempt | `listInboundSignalsForAttemptOf(attemptId: unknown, tx: DbClient, page?: unknown): Promise<InboundResult<Page<InboundEvidenceDto>>>`, `claims-exchange-inbound/inbound.service.ts:312` (`d53f3e3303fe`); `INBOUND_CONTRACT`, `INBOUND_EVIDENCE_DTO_KEYS`, `inbound.types.ts:14,125` (`e96b2d8ec34c`) | normalize again; change correlation; query A9.7 tables |
| A9.7 | the evidence of one facility, for the quarantine counts of the queue only | `listInboundEvidenceForFacilityOf(facilityId: unknown, tx: DbClient, page?: unknown)`, `claims-exchange-inbound/inbound.service.ts:326` (`d53f3e3303fe`) | attach quarantined evidence to an attempt |

All paths are under `backend/src/modules/`.

**The evidence item.** `InboundEvidenceDto` has exactly 16 keys and carries no organization or facility:
`contractVersion`, `envelopeId`, `attemptId`, `fixtureSourceId`, `fixtureMessageId`, `envelopeSha256`, `correlation`,
`signal`, `signalReason`, `quarantineReason`, `sourceAuthority`, `externalReceiptAuthority`, `claimAdjudication`,
`paymentStatus`, `transportAuthorized`, `recordedAt`.

**The evidence scope authority** is A9.7's own reader and these four constraints of migration
`20261218090000_a9_7_claims_exchange_inbound` (`a3f90efea752`), each pinned from `pg_constraint` with
`convalidated = true`:
- `claims_exchange_inbound_normalizations_attempt_scope_fkey`;
- `claims_exchange_inbound_normalizations_envelope_scope_fkey`;
- `claims_exchange_inbound_normalizations_bound_check`;
- `claims_exchange_inbound_normalizations_quarantined_check`.

**The tables the three pinned readers query** (from the readers' SQL), and so the only owner tables the writer may
read:

| Reader | Tables |
|---|---|
| `getOutboxIntentOf` | `claims_exchange_outbox_intents`, `claims_exchange_outbox_events` |
| `getTransportAttemptOf` | `claims_exchange_transport_attempts`, `claims_exchange_transport_events` |
| `listInboundSignalsForAttemptOf` | the two A9.6 tables above, `claims_exchange_inbound_envelopes`, `claims_exchange_inbound_normalizations` |

## Decisions D01–D10

| ID | Decision | Status |
|---|---|---|
| D01 | One case per exact A9.6 attempt; no alias by outbox or source message | As written |
| D02 | Open only UNKNOWN / REFERRED; observed only for mixed bound synthetic signals | As written; "mixed" is judged on known signals (C1) |
| D03 | Six event codes plus legal transitions; CLOSED is administrative only | As written |
| D04 | Reopen only by explicit actor and new source checkpoint digest | As written |
| D05 | Source checkpoint uses A9.5 / A9.6 heads and A9.7 BOUND signal digests | As written, plus C1 and C2 |
| D06 | Two immutable tables; one OPEN event at commit; no status mutation | As written, plus C3 |
| D07 | No retry; `retryAuthorized` always false | As written |
| D08 | Claim → facility → case lock order; bounded database-conflict retries only | As written |
| D09 | Facility-scoped read and quarantine separation; metadata-only output | As written |
| D10 | Future live reconciliation requires independent proof, protocol and approval | As written |

## C1 — evidence classification

- The digest holds every BOUND record of the exact attempt, `UNMAPPED_SIGNAL` included. QUARANTINED evidence never
  enters it.
- `boundSignalCount` = all BOUND records; `knownSignalCount` = BOUND with a known signal; `unmappedBoundCount` = BOUND
  with `UNMAPPED_SIGNAL`.

| Class | Condition |
|---|---|
| `NO_BOUND_SIGNAL` | `boundSignalCount = 0` only |
| `UNMAPPED_BOUND_ONLY` | `boundSignalCount > 0` and `knownSignalCount = 0` |
| `ONE_BOUND_SIGNAL` | exactly 1 known signal |
| `MULTIPLE_BOUND_SIGNALS` | 2 or more known signals, one category |
| `MIXED_BOUND_SIGNALS` | 2 or more known signals, different categories; all preserved, no winner |

| A9.6 state | Case |
|---|---|
| `PREPARED`, `ABANDONED_PRE_START` | none: `CLAIMS_RECONCILIATION_NOT_UNCERTAIN` |
| `INVOCATION_UNKNOWN` | opens in every class, reason `INVOCATION_UNKNOWN` |
| `REFERRED_UNRESOLVED` | opens in every class, reason `REFERRED_UNRESOLVED` |
| `SYNTHETIC_OBSERVED` | opens only for `MIXED_BOUND_SIGNALS`, reason `MIXED_SYNTHETIC_SIGNALS` |

## C2 — complete evidence checkpoint

- **One snapshot.** All three owners are read on one transaction: the SERIALIZABLE write transaction on the writer
  connection, or one REPEATABLE READ READ ONLY transaction for a GET.
- **Identity chain.** Organization, facility, Claim, submission, outbox intent, route and environment are equal across
  the case, the A9.6 attempt and the A9.5 intent.
- **Every page** of the A9.7 attempt reader is read with `limit` 100 until `nextCursor` is `null`, at most
  `MAX_CHECKPOINT_PAGES = 100` pages (10,000 records).
- **Every item** has the case's `attemptId`, correlation `BOUND`, no quarantine reason, a canonical lowercase envelope
  UUID that appears once, a 64-character lowercase hex digest, a signal of the closed set, and the pinned A9.7
  contract.
- **Refusals.** Nothing is written and no digest is returned:

| Fault | Answer |
|---|---|
| identity chain, corrupt owner history, invalid item, duplicate envelope | 409 `CLAIMS_RECONCILIATION_INTEGRITY` |
| unusable page answer, short non-final page, repeated cursor, more than 100 pages | 409 `CLAIMS_RECONCILIATION_EVIDENCE_INCOMPLETE` |
| database failure | 503 `CLAIMS_RECONCILIATION_UNAVAILABLE` |

- **A9.7's own refusals** (`NOT_FOUND`, `CLAIMS_INBOUND_INTEGRITY`) are `CLAIMS_RECONCILIATION_INTEGRITY`.
- The material is the package's `A9-RECON-SNAPSHOT-1`, in canonical lowercase envelope-UUID order.

## C3 — dedicated database writer

- **Login:** `sbn_claims_reconciliation_writer`, credential `CLAIMS_RECONCILIATION_DATABASE_URL`, provisioned and
  verified by `provision-claims-reconciliation-writer.ts`. It is a member of no role and no role is a member of it. The
  A9.5, A9.6 and A9.7 writers are not reused. The migration fails closed without it.
- **Privileges:**

| Object | Writer | Application login |
|---|---|---|
| the two reconciliation tables | SELECT, INSERT | SELECT |
| the six owner tables the pinned readers query | SELECT | unchanged |
| `audit_events` | SELECT, INSERT | unchanged |
| `claims_exchange_reconciliation_lock_row` | EXECUTE | none |
| anything else | none | unchanged |

- **Write boundary:** the first BEFORE INSERT trigger refuses any insert by another login, the application login and
  the table owner included (42501).
- Residual: a holder of the writer credential is a separate trust boundary (R-A95-1 OPEN).

## Implementation choices (head developer)

1. **Package typos.** T075 "REGISTER event" is read as `OPEN_CASE`; T062 "HELD" is read as `HUMAN_HOLD`.
2. **Permissions.** ORG_ADMIN has `claimsReconciliation.open`, `.record` and `.read`. ORG_VIEWER has `.read` only.
3. **Precedence.** As package section 07: 401, then the identical 404, then 403, then 400, then 409. A malformed path
   id is 400 before any lookup, as on every A9 route: it cannot name a resource, so it reveals nothing.
4. **Opening again** returns the existing case with 200. A changed checkpoint is recorded only by `RECORD_SNAPSHOT`.
5. **`RECORD_SNAPSHOT` with an unchanged checkpoint** returns 200 with the case as it stands and writes nothing.
6. **`CLAIMS_RECONCILIATION_RETRY_NOT_AUTHORIZED` (409)** is the package's `RETRY_NOT_AUTHORIZED`, returned when an
   event request names a resend or retry code. There is no retry route.
7. **Reasons.** `RECORD_SNAPSHOT`, `RELEASE_HUMAN_HOLD` and `REOPEN_NEW_EVIDENCE` carry `reasonCode: null`.
8. **The acting membership** is read on the ordinary login before the transaction, because the writer may read only
   the tables listed above. The SQL guards check the membership and its permission again inside the transaction.
9. **Owner heads in SQL.** The event guard holds the A9.6 event head and sequence. It does not read A9.7 tables: the
   counts and the digest are verified on the service path (package section 05).
10. **Foreign keys.** The case reaches its attempt through the tenant-scoped key `(attempt_id, organization_id,
    facility_id)`. The outbox intent, Claim and submission are held equal to the attempt and the intent by the insert
    guard; the immutable attempt row already references all three.
11. **The case view.** `sourceSnapshotSha256` is the latest recorded digest. `evidenceCategory` and the three counts
    describe the current checkpoint, and `evidenceChanged` compares the two. No raw signal name is returned.
12. **The facility queue.**
    - Order `(opened_at, id)`, opaque cursor, `limit` default 50 and maximum 100.
    - Every case of the facility is listed with its derived state and latest recorded digest. `evidenceChanged` is
      answered only by the case read.
    - The quarantine counts come from the A9.7 facility reader, read under the same 100-page bound. If the bound is
      exceeded, `complete` is `false` and no count is given: a partial count is never shown as a total.
13. **Journal.** One `claims_exchange_reconciliation.recorded` entry per accepted event, metadata only.
14. **CI provisioning in this branch** (as A9.6 decision 8). The writer joins the `PROVISIONS` list of
    `.github/workflows/regression.yml`, and `SBN_BACKEND_ENV` gains `CLAIMS_RECONCILIATION_DATABASE_URL`.
15. **Nested regression.** Every original nested FAIL line is kept verbatim, categorized and re-proved, as in A9.7.

## Changed acceptance assertions (intent preserved; all others as in the package)

| Check | Addition |
|---|---|
| T005 | this approval record, the timing disclosure and the start-gate line |
| T007 | the migration fails closed without the writer |
| T010 | the 16 DTO keys and the four A9.7 scope constraints are pinned from the merged code and the catalog |
| T023, T024 | organization, facility, Claim, submission, intent, route and environment agree across the case, A9.6 and A9.5; each single mismatch is refused |
| T027, T029 | A9.8 reads A9.7 only through its readers; no A9.7 table name or raw SQL in the module; no A9.7 write |
| T031, T032 | also open in `UNMAPPED_BOUND_ONLY` |
| T033, T036 | `SYNTHETIC_OBSERVED` opens only for known-signal `MIXED_BOUND_SIGNALS`; known and unmapped of one category is refused |
| T041 | 250 BOUND records over 3 pages: complete digest equals an independent hash; counts exact |
| T042 | a new unmapped BOUND envelope also changes the digest |
| T045 | canonical order holds over a multi-page set with shuffled arrival |
| T046 | QUARANTINED stays outside the digest, in multi-page sets too |
| T047 | the pinned signal name includes `UNMAPPED_SIGNAL` |
| T049 | every page refusal and every per-item refusal of C2 |
| T051 | `NO_BOUND_SIGNAL` only when `boundSignalCount = 0`; otherwise `UNMAPPED_BOUND_ONLY` |
| T052–T054 | classes judged on known signals with unmapped present; `unmappedBoundCount` exact |
| T055 | unmapped alone never opens a case, is never mixed and is never a success |
| T058 | evidence of another attempt, another facility, Organization B and quarantine never enters the checkpoint |
| T075, T078 | the COMMIT-time OPEN guard and immutability, under the writer's and the application login's real credentials |
| T077 | 0 ≤ `unmapped_bound_count` ≤ `bound_signal_count` |
| T080 | direct-SQL refusal and role isolation under real credentials |
| T096 | late and concurrent ingestion: N or N+1, never partial; recorded events unchanged |
| T100 | database outage during a 250-record checkpoint: no row, no digest, a 503 or 409 |
| T103 | the DTO carries the three counts |
| T120 | scratch replay creates the same grants, lock function and write-boundary triggers |

## Boundaries and non-claims

- No retry, resend, worker, queue, timer, provider call, network destination or credential for one.
- No external transaction id, payer receipt, adjudication, denial amount, remittance or payment.
- No change to the A1–A9.7 owners, their applied migrations, permission semantics or events, and no frontend change.
- Live reconciliation needs a separate approved contract (D10).
- **R-A95-1 and A10-RISK-01 stay OPEN. Self-merge is prohibited.**

## Open before submission

1. Two official CI runs at one pushed HEAD, both 130/130, with E1–E8 PASS and the pull request open (T130). The first
   harness run (workflow run 51062495981, HEAD `8a5a685`, before the pull request) was 124/130 in both runs, E1–E8 PASS.
   It found two defects, corrected since: a connection lost during an outage reached the caller as an unclassified error
   instead of 503 `CLAIMS_RECONCILIATION_UNAVAILABLE` (T100), and the replay script counted the A9.8 case table as an A7.4
   evidence-case table (T119, T120, T126, T129). A9.7's "no staging caller" checks (T020, T089) see this harness as a
   caller; the `staging-caller` rule re-proved in that run that no production code calls it.
   The second run (workflow run 51081496405, HEAD `51590a5`) was 126/130 in both runs with T100 and T120 PASS. T119 asked
   for ten deeper nested logs where the chain has nine (a harness count error, corrected to the nine exact names). In run 2
   the accepted A6.4 T109 (a race on timing) failed and run 1 passed it, so E8 differed; the same check also failed in one
   of the two runs of workflow run 50347027629, before A9.8. No A6.4 file is changed here.
