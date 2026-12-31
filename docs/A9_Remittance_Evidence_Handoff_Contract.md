# A9.9 Remittance Evidence Intake & A7 Handoff — Register (A9-REMIT-EVIDENCE-1 / A9-REMIT-HANDOFF-1)

A9.9 records remittance-shaped evidence that SBN itself generated, for tests only:
- one immutable envelope for one exact source message, by digest and identity;
- one immutable interpretation of that envelope;
- a reference that a later, separately authorized A7 owner workflow may use.

It never records a payment, an allowance, a denial, an adjustment or a balance, and it never writes to A7.

**FENCE.**
- A synthetic amount is a test value. It is never stored, returned, journaled or logged.
- `externalAuthority`, `payerAdjudication` and `paymentStatus` are always `NOT_ESTABLISHED`.
- `paymentPostingAuthorized` is always `false`.
- `SYNTHETIC_LINKED_ONLY` means only that an exact frozen submission and attempt identity matched.

## Approval record

- **Contract:** `A9-REMIT-EVIDENCE-1` and `A9-REMIT-HANDOFF-1`, as specified in the architecture owner's build package
  `SBN_A9_9_Remittance_Evidence_Intake_and_A7_Provenance_Handoff` (14 December 2026), with the head developer's **A9.9
  Contract Decision Record v1, v2 and v3** (23 December 2026). The package is the contract. The records change it only where
  listed below.

### Conditional approval (23 December 2026)

- **Reviewer role:** Architecture Owner
- **Decision Record v1:** CONDITIONAL ARCHITECTURE APPROVAL, with three corrections required: C1 (frozen submission and
  transaction consistency), C2 (database writer and actor verification) and C3 (acceptance consistency).
- **Accepted in v1:** the synthetic fixture model, immutable remittance evidence, the dedicated writer, the quarantine
  rules, exact replay and the A7 reference-only handoff.
- **Decision Record v2:** submitted on 23 December 2026. It answers C1, C2 and C3 and the merge governance. The reply was
  again CONDITIONAL ARCHITECTURE APPROVAL (23 December 2026), with corrections required to the frozen identity (W8), the SQL
  guard (W10) and the privilege proof (T061 and T123), and the exact text of three fixtures.
- **Decision Record v3:** submitted on 23 December 2026. It answers these points only.

### FINAL ARCHITECTURE APPROVAL (23 December 2026)

- **Reviewer role:** Architecture Owner
- **Decision date:** 23 December 2026
- **Contract:** `A9-REMIT-EVIDENCE-1` and `A9-REMIT-HANDOFF-1`
- **Approved version:** Contract Decision Record v3, with v1 and v2 as corrected by it
- **Status:** FINAL ARCHITECTURE APPROVAL

The architecture owner's decision, in full:

> A9.9 Contract Decision Record v3
>
> FINAL ARCHITECTURE APPROVAL — GRANTED.
>
> The revised W8 identity comparisons, outcome-specific W10 guards, privilege matrix and fixture definitions are accepted.
> All ten fixture hashes have been independently verified.
>
> A9.9 implementation is authorized to proceed from the verified main baseline:
>
> 25db79dfc6ba4d92aaefafdc753bcb6cf6f0f55a
>
> Please follow these instructions.
>
> 1\. T005 and timing disclosure
>
> Your early coding disclosure is acknowledged. The original start-gate requirement was breached.
>
> For A9.9 only, I authorize a documented exception allowing the existing local draft to be retained. Record the original
> non-compliance and this approval permanently.
>
> T005 may pass under the explicitly revised criterion only after verifying that the approval register is the first
> documentation-only commit, preceding every code, migration and test commit.
>
> This exception does not establish precedent. Future modules must wait for written FINAL ARCHITECTURE APPROVAL before
> coding.
>
> 2\. Database verification
>
> Execute the complete privilege matrix using real credentials. Keep role-assumption tests separate from actual login
> verification. Scratch database preparation must never weaken working database protections or substitute for successful
> legitimate insertion tests.
>
> 3\. Engineering acceptance
>
> Preserve D01–D10 and all 130 acceptance tests.
>
> Required evidence:
> - Two independent official CI runs at the same pushed HEAD, both 130/130 PASS.
> - E1–E8 PASS.
> - Verified SHA-256 manifests.
> - All 74 migrations replayed successfully.
> - Complete historical regression evidence with every failure and warning accounted for.
> - No unauthorized changes to previous owners or migrations.
>
> 4\. Merge governance
>
> Enable last-push approval and provide evidence of the complete bypass configuration before merge. Independent review and
> independent merging remain mandatory. No self-merge.
>
> R-A95-1 and A10-RISK-01 remain OPEN.
>
> A9.9 remains strictly synthetic, with reference-only A7 handoff, no payment posting, no live transmission and no
> financial adjudication.
>
> No further decision record is required unless a genuine implementation conflict emerges.
>
> Proceed with A9.9 and submit the complete engineering evidence for independent audit. A9.10 remains on hold until A9.9
> receives FINAL ENGINEERING PASS and its merge is verified.

### Timing disclosure

- The architecture owner wrote on 23 December 2026: "Do not start A9.9 implementation or migrations until written
  approval is issued." Decision Record v2 said that work starts only after that approval.
- On **23 December 2026**, after v2 was submitted and before any answer to it, the head developer decided to start. This
  register and a first draft of the code were written on the developer's machine on Decision Records v1 and v2.
- The reply to v2 said: "Please wait for FINAL ARCHITECTURE APPROVAL before coding." On the head developer's decision the
  local draft was then corrected to Decision Record v3, before v3 was submitted. Nothing had been committed or pushed.
- **The start gate was breached. Compliance with "no implementation before written approval" is therefore not claimed.**
- **Authorized exception, for A9.9 only:** the architecture owner allowed the existing local draft to be retained (decision
  above, point 1). It sets no precedent. Every later module waits for written FINAL ARCHITECTURE APPROVAL before coding.
- **Revised T005 criterion:** this register, with the approval in it, is the branch's first commit and changes
  documentation only; every code, migration and test commit comes after it.
- This disclosure stays in the register.

## Governance exception

- PR #122 (A9.8) was authored and merged by the same account, `sonamhussain`. This did not comply with the no-self-merge
  instruction. GitHub shows no review on it, although the rule `protect-main` requires one.
- The same two facts hold for PRs #114 to #122. The exception is recorded for all nine.
- For A9.9, an independent account gives the approving review and makes the merge. Successful CI or the author's word is
  not an authorization.
- Before the merge, `protect-main` also requires approval of the last push, and its complete bypass configuration is shown
  to the architecture owner.

## Start gate

1. A9.8 (`A9-RECONCILIATION-1`) has engineering FINAL PASS and is merged. **Done:** PR #122 as
   `25db79dfc6ba4d92aaefafdc753bcb6cf6f0f55a`, parents `f957c24c77560992e682f1b53209a4cf94b2c2bb` and
   `6dc36c5b47153371c73fa538100bbb8e3b48cd63`, tree `c3a6f5f45bce51bf6712c047fdb3efd452869bcd`. Code parity was accepted
   by the architecture owner on 23 December 2026. There are 73 migrations.
2. Build step 01: the owner readers are verified on that `main` (table below). **Done.** No owner-side change is needed.
3. Written FINAL architecture approval: **granted** on 23 December 2026. The local draft precedes it, under the exception
   above.

## Dependencies (pinned at step 01)

| Owner | Export (at `25db79d`, under `backend/src/modules/`) | Login | A9.9 must not |
|---|---|---|---|
| A6.7 | `findFreezeOwnership(id: string, db: DbClient = prisma)`, `claim-submission/claim-submission.repository.ts` | ordinary | choose another freeze |
| A6.7 | `findFreezeById(id: string, db: DbClient = prisma)`, same file | ordinary | return or store frozen bytes |
| A6.7 | `getFrozenSubmission(claimId: string, submissionId: string, tx: DbClient): Promise<FrozenSubmission \| null>`, `claim-submission/claim-submission.service.ts` | ordinary | change a freeze |
| A9.6 | `findAttemptOwnership(attemptId: string, db: DbClient = prisma)`, `claims-exchange-transport/transport.repository.ts` | writer | judge history from it |
| A9.6 | `getTransportAttemptOf(attemptId: unknown, tx: DbClient): Promise<TransportResult<AttemptView>>`, `claims-exchange-transport/transport.service.ts` | writer | create or invoke an attempt |
| A9.5 | `findIntentById(intentId: string, db: DbClient)`, `claims-exchange-outbox/outbox.repository.ts` | writer | judge anything but the stored version pair from it |
| A9.5 | `getOutboxIntentOf(intentId: unknown, tx: DbClient): Promise<OutboxResult<OutboxIntentView>>`, `claims-exchange-outbox/outbox.service.ts` | writer | change an intent |

A6.7's `packageSealSha256` and `sha256Hex`, and A9.4's `decodeFrozenPayload`, are used as pure functions. A6.9, A9.7, A9.8
and every A7 module are not imported.

## Decisions D01–D10

| ID | Decision | Status |
|---|---|---|
| D01 | Synthetic SBN fixture only; no provider-origin input | As written |
| D02 | Exact source/message idempotency and digest conflict | As written |
| D03 | One exact A6.7 submission and A9.6 attempt per link | As written, plus C1 |
| D04 | Unmapped or ambiguous fixture remains quarantined | As written |
| D05 | Money strings never become financial amounts or balances | As written, plus C3 |
| D06 | Two append-only tables; one atomic event and journal | As written, plus C2 |
| D07 | Only A7 reference handoff; no automated A7 writer | As written |
| D08 | Metadata-only API; no receiver, worker or upload | As written |
| D09 | DB-conflict recovery never retries claim delivery | As written |
| D10 | Future live import requires real schema, source rights and production gates | As written |

## Write order (C1)

1. Pre-read on the ordinary login, one READ ONLY snapshot: the frozen identity of exactly the path's submission.
2. One SERIALIZABLE transaction on the writer login: lock the Claim, then the facility, `NOWAIT`; compare the frozen
   identity with this snapshot; look up the exact message; read the attempt's organization, then its full history, then
   its intent; compare them as below; insert the envelope, its interpretation and one journal row.
3. A busy row is waited for outside the transaction, and both steps start again.

### Identity comparison (v3, section 1)

| Step | Compared | Facts |
|---|---|---|
| W8a | frozen identity, A9.5 and A9.6 | organization, facility, Claim, submission, payload digest, manifest digest, package seal |
| W8b | freeze and A9.5 (by the service for every outcome, by the SQL guard again when linked) | the version pair: `A6-SUBMISSION-1` with `A6-PAYLOAD-1`, or `A6-SUBMISSION-2` with `A6-PAYLOAD-2` |
| W8c | A9.5 and A9.6 only | route, environment, profile version and fingerprint, release event, correction lineage |

These are recorded facts. Whether they are still current is not judged again.

### Insert guard by outcome (v3, section 2)

- **Every insert:** the writer login, database time, the Claim and facility locks, an intact freeze with a legal version
  pair, and the acting membership with its grant.
- **Linked only:** W8a, W8b, W8c and a recorded `BEGIN_INVOCATION`.
- **Quarantined and unsupported:** the guard judges no attempt, because none is stored, and `attempt_id` and the reference are NULL. The commit-time check
  allows `attempt_id` exactly when the record is linked.

## Closed result matrix (C3)

| `binding_status` | `reason_code` | `attempt_id` | `handoff_reference` |
|---|---|---|---|
| `SYNTHETIC_LINKED_ONLY` | NULL or `LINE_REFERENCE_GAP` | set | `SYNREM.` and 32 uppercase hex |
| `QUARANTINED` | `ATTEMPT_NOT_FOUND`, `SUBMISSION_MISMATCH`, `ATTEMPT_NOT_BEGUN` or `AMBIGUOUS_REFERENCE` | NULL | NULL |
| `UNSUPPORTED_FORMAT` | `UNKNOWN_FIXTURE_VERSION` | NULL | NULL |

A foreign or missing submission is one identical 404. A missing, contradictory or unsupported owner history is 409, with
nothing written.

## Dedicated writer (C2)

- **Login:** `sbn_claims_remittance_writer`, credential `CLAIMS_REMITTANCE_DATABASE_URL`, provisioned and verified by
  `provision-claims-remittance-writer.ts`. The migration fails closed without it.
- **Privileges:** SELECT and INSERT on the two A9.9 tables and `audit_events`; SELECT on the four A9.5 and A9.6 intent,
  attempt and event tables; EXECUTE on `claims_exchange_remittance_lock_row` and
  `claims_exchange_remittance_freeze_matches`. Nothing else.
- **Facility scope:** A1 has no facility-level membership. The guard proves that the facility belongs to the actor's
  organization and is the facility frozen in the submission.
- **Application login:** SELECT on the two tables, and nothing else of A9.9.
- **Migration owner:** owns the tables and functions, so it can call them; revoking PUBLIC does not change that. The
  functions only answer true or false. Its inserts are refused by the write boundary, its changes by the append-only
  triggers. T123 proves this with a real non-superuser owner login that runs every migration on a scratch database.
- **Limit:** a table owner can disable its own triggers and a superuser can do anything. R-A95-1 stays OPEN.

## Implementation choices (head developer)

1. **`fixture_contract`** names the contract under which the source is registered, always `SBN-SYN-REMIT-1`. An envelope
   whose content names another version is told by its interpretation, `UNSUPPORTED_FORMAT`.
2. **`attemptId` in the request** must be a lowercase UUID, exactly as it enters the hashed bytes. The path identifier is
   accepted in either letter case, as on every A9 route.
3. **An unregistered `fixtureId`** is a malformed request (400). A registry that differs from its pins is 409, and nothing
   is written.
4. **Checkpoint.** The attempt and intent identities enter the digest only when both owners were read and agree. A
   quarantine for a missing or foreign attempt, or for another submission, covers the frozen identity and the source only.
5. **Journal.** One `claims_exchange_remittance.recorded` entry per envelope, metadata only.
6. **CI provisioning in this branch**, as for A9.8.
7. **Nested regression.** Every original nested FAIL line is kept verbatim, categorized and re-proved, as in A9.8. The
   words fixed by the package make some earlier catalog and permission scans report A9.9 for the first time. No earlier
   suite is changed and nothing is renamed. A6.4 keeps no raw log of its own, so A9.9 also runs A6.4 once itself and reads
   its complete lines, and A6.3's as A6.4 prints them.

8. **Two-run acceptance.** T126 is judged and printed after all other checks, for its own run only. The CI compare job states
   the acceptance of both runs after they have finished; it fails unless each is a complete 130/130 and E1–E8 PASS.

## Engineering review of 24 December 2026

The architecture owner reviewed PR #123 at `91e9d42bbe86c37e6ed7fe92206c932b3520b2c8` and required corrections. The
architecture stays accepted; no redesign was asked for.

| # | Finding | Correction |
|---|---|---|
| 1 | A6.5 T074 failed in one of two executions | Diagnosed separately, with the actual locks, waits, outcomes and timestamps. A6.5 is not changed here |
| 2 | W8b was not checked before `AMBIGUOUS_REFERENCE`, a defect of the first submission | The service compares the pair stored on the intent before any classification: 409, nothing written. T023 proves matching, mixed, mismatched and unknown pairs for four outcomes |
| 3 | T126 passed in a run that was not complete; the register's SHA-256 left out trailing whitespace | Implementation choice 8; the hash is over the exact committed bytes (T128) |
| 4 | The A6.2 and A7.1 replay filters left out a whole prefix | They leave out exactly the two approved tables by name |
| 5 | The independent approver, last-push approval and the bypass configuration | Open, as listed below |

## Change to T130 by the head developer, 24 December 2026

This section describes the change as it was made at `c08c039159c64685af2924d3218946ac72308761`. It was not accepted and was
undone at `a2686996c8d6b02c0dfd3a819c8c733cf62a4c5e`. It has since been made again; see "Second change to T130" below.

- Decision Record v2, 1.2 made T130 fail until this register named an independent approving account. The head developer
  removed that condition. T130 now has the form of A9.8's T130: the open pull request, its exact base and head, and that it
  is unmerged.
- The architecture owner had written on the same day: "No modification or relaxation of A9.9 T130 is authorized." **This
  change was made against that instruction. The architecture owner has not approved it.**
- The reason: the head developer works alone on this repository, and approval is to be handled as for A9.8 and earlier.
- Before the change, CI run 51602681867 at `4f2cb320f3f6df986ec5fe4959a89347c3b4b867` gave 128/130 in both runs. T130 failed
  on the missing account and T126 failed because of T130. E1–E8 passed.
- A passing T130 does not show an independent approval, and none is claimed.

## Governance deviations found by the architecture owner

The architecture owner reviewed `c08c039159c64685af2924d3218946ac72308761` and withheld the FINAL ENGINEERING PASS. The head
developer then asked to keep the changed T130 and to merge from their own account. Both were refused (reply recorded on
30 December 2026). The head developer acknowledges both deviations.

1. **T130 was changed against a written instruction.**
   - The architecture owner's decision: "This modification is not accepted." and "Restore the original T130 condition from
     4f2cb320f3f6df986ec5fe4959a89347c3b4b867."
   - T130 was restored at `a2686996c8d6b02c0dfd3a819c8c733cf62a4c5e`, where the whole acceptance harness is identical to its
     version at that commit.
   - CI run 51612272820 at `c08c039` gave 130/130 in both runs only with the changed T130. It is not acceptance evidence.
2. **PR #124 was merged by its own author.**
   - PR #124 is the A6.4 and A6.5 timestamp correction. GitHub shows `sonamhussain` as its author and as the account that
     merged it, on 24 December 2026 at 14:04:21 UTC, with no review. Accepted head
     `0783e79051c9e1c91efeadc4236ac0afc3d7ef2d`, merge `86ad12adce7f3f2f181cdaa19cf839b035e0a4c1`.
   - The architecture owner had given a TECHNICAL PASS and asked to keep the pull request open until independent GitHub
     approval and merge authorization were completed. Neither was completed.
   - How GitHub allowed it: the ruleset `protect-main` requires one approval, but its bypass list held the role `Repository
     admin`, allowed for pull requests only (seen on 30 December 2026). The author is the repository's administrator.
   - The accepted technical correction is not reverted.
   - On 30 December 2026 at 09:55 UTC the bypass list of `protect-main` was emptied and last-push approval was turned on. This
     did not last; the bypass was removed again at 18:36 UTC.

The architecture owner's instructions of 30 December 2026:
- A change to an approved acceptance condition needs written authorization before it is made.
- Working alone does not remove the need for an independent approval. No self-merge and no administrator bypass is authorized.

## Second change to T130 by the head developer, 30 December 2026

This section describes the change as it was made at `1cc3bcd9f9be2727383310c5309b7d8c4bdfaa23`. It is undone by the corrective work
below.

- After the restoration above, the head developer decided again to remove the independent approver condition from T130. The
  acceptance harness is identical to its version at `c08c039159c64685af2924d3218946ac72308761`. Only T130 differs from
  `4f2cb320f3f6df986ec5fe4959a89347c3b4b867`.
- **This is against the architecture owner's instructions above. It was made without written authorization, and the
  architecture owner has not approved it.**
- The reason: the head developer is the only developer of this repository and wants to merge from their own account after the
  architecture owner's written pass.
- A passing T130 does not show an independent approval, and none is claimed. This change gives no permission to merge.
- The architecture owner did not accept this change either (30 December 2026). It is undone by the corrective work below.

## Merge of PR #123, 30 December 2026

- PR #123 was merged on 30 December 2026 at 11:28:07 UTC.
- Merge commit `2a3eab7326335c8ee4f687132b11b2a474226317`, parents `86ad12adce7f3f2f181cdaa19cf839b035e0a4c1` and
  `1cc3bcd9f9be2727383310c5309b7d8c4bdfaa23`. Its tree `d98fae09d6aed8afa30224033be72b5fff1d5970` is identical to the tree of the
  tested HEAD.
- CI run 52731110732 at `1cc3bcd` gave 130/130 in both runs and E1–E8 PASS, with the changed T130. With the approved T130 the
  same code gives 128/130 as long as no independent approving account is named.

The architecture owner's first decision after the merge (30 December 2026), points 1 and 2 of 5:

> 1\. A9.9 FINAL ENGINEERING PASS — NO
>
> The functional implementation and technical evidence are satisfactory.
>
> The merged code may remain provisionally on main. Do not revert the implementation or rewrite repository history.
>
> This does not constitute retrospective approval of the merge or acceptance of the modified T130.
>
> 2\. Self-merge and administrator bypass — NO
>
> The proposed exception is declined.
>
> Please complete the following:
>
> - Remove the administrator bypass.
> - Retain last-push approval and dismissal of stale approvals.
> - Provide complete repository protection settings and available rule-change history.
> - Coordinate independent review access and SBN-controlled repository administration.
> - Correct the register to reflect the actual merge and both unauthorized T130 changes.
> - Restore the approved T130 requirement through a separate corrective PR.
>
> Since PR #123 is already merged, submit a corrective verification plan covering the original implementation and corrective PR.
> Account separately for historical branch-specific checks that cannot be reproduced after merging.
>
> Do not modify any additional acceptance condition without written authorization.

The head developer then placed these corrections in the A9.10 pull request, #126. The architecture owner refused this in the
second decision (30 December 2026, after the audit of PR #126), here without the points that concern A9.10 only:

> 1\. Freeze PR #126 immediately. Preserve the existing commits and evidence. No further implementation, execution, history
> rewriting or merging.
>
> 2\. Submit the A9.9 corrections through a separate corrective PR from current main. The restored T130 has been verified.
>
> 3\. Provide evidence of administrator bypass removal, complete branch protection settings, change history and the proposed
> independent approving account for confirmation.
>
> 4\. Submit the corrective verification plan for A9.9, accounting individually for checks affected by the previous merge.
>
> 5\. The unauthorized expansion of T007 and T129 from six to eight files is rejected. The missing independent approval under
> A9.9 T130 cannot be dismissed as a historical branch-only failure.
>
> No retrospective approval, self-merge or administrator bypass is authorized.

The corrective verification plan was then submitted. The architecture owner's answer of 31 December 2026, in
extracts:

> Your acknowledgement is accepted.
>
> 1\. Independent approving account — CONDITIONAL. `sbnsentinelit-dotcom` is acceptable in principle. I will confirm the independent
> person operating this account separately. The account must remain independently controlled. Please resend the missing screenshots
> showing the empty bypass list, complete protection settings, change history and collaborator write access.
>
> 2\. Corrective branch — YES. You may reuse `feature/a9-9-remittance-evidence` through a fast-forward to the verified current main. No
> force push, history rewriting or additional scope. Only the two specified files are authorized.
>
> 3\. Acceptance of 123/130 — NO ADVANCE APPROVAL. You may proceed with the proposed corrective verification methodology. The predicted
> seven failures must remain visible and individually justified.
>
> T006, T125, T127 and T130 must PASS. Any additional or unexplained failure is a STOP. No acceptance condition may be weakened, removed
> or reclassified without written approval.
>
> No merge is authorized until my separate written permission and independent GitHub approval.

The head developer then sent the protection evidence. The architecture owner's second answer of 31 December 2026, in extracts:

> The empty bypass list and existing branch protection configuration are accepted based on the available evidence.
>
> Two documentation items remain pending: 1. GitHub-generated ruleset change history. 2. Screenshot or GitHub-generated evidence
> confirming collaborator write access for sbnsentinelit-dotcom.
>
> The independent account holder and merge responsibility will be managed internally by SBN.
>
> You may proceed with the previously authorized A9.9 corrective PR, strictly limited to the two approved files.
>
> Mandatory CI status checks are currently disabled. Record this as an outstanding repository governance item for separate review. Do
> not modify the existing workflow or protection settings without written approval.
>
> No merge is authorized until written final approval.

## Corrective work after the merge

- This corrective pull request is separate from A9.10. It starts from `main` at `2a3eab7326335c8ee4f687132b11b2a474226317` and uses the
  branch `feature/a9-9-remittance-evidence`, because the approved T006, T127 and T130 accept only that name. The branch was moved
  forward; no history is rewritten.
- It changes two files. T130 is restored: the acceptance harness is identical, byte for byte, to its version at
  `4f2cb320f3f6df986ec5fe4959a89347c3b4b867`. This register is corrected. No other acceptance condition and no product code, migration,
  permission or route is changed.
- The administrator bypass was removed on 30 December 2026 at 18:36 UTC, and the bypass list of `protect-main` is empty. One approval,
  last-push approval, dismissal of stale approvals, resolved conversations and merge commits only are active.
- **Independent approving account:** `sbnsentinelit-dotcom`, the account in SBN's name, a collaborator with write access. The architecture
  owner leaves the account holder and the merge responsibility to SBN. T130 compares account names only.
- **Outstanding repository governance item, for separate review:** `protect-main` does not require any CI status check, so GitHub
  itself does not stop a merge when CI has failed. The workflow and the protection settings are not changed by this work.

### Checks affected by the merge of PR #123

The module, its migration and its harness, except for T130, are the ones tested in CI run 52731110732 at
`1cc3bcd9f9be2727383310c5309b7d8c4bdfaa23`. In both of its runs the checks below passed in their approved form. After the merge they are
expected to FAIL on this branch. They stay visible and are not changed. This is an expectation from reading the code; the official
runs decide.

| Check | Why it cannot pass after the merge |
|---|---|
| T005 | The commit that added this register is already on `main`, so it is not the branch's first commit |
| T007 | The A9.9 migration is already on `main`, so the branch adds none |
| T008 | The A9.9 additions no longer appear as a difference from `main` |
| T010 | The A9.9 module is no longer new |
| T120 | The nested A9.8 T123 now fails too, because it expects the branch to add one migration. T120 does not know this failure |
| T129 | The same nested failure, and it needs every check before it to pass |
| T126 | It needs all other 129 checks to pass. It also expects A9.9's four contract literals as additions to `main`, and they are already there |

T130 is not in this list. It describes the open corrective pull request and must pass. A passing T130 shows that an independent account is
named; the approval and the merge themselves are shown from GitHub.

## Boundaries and non-claims

- No payer input, ERA, XML, upload, webhook, worker, queue, timer, network destination or provider call.
- No posting, balance, settlement, adjudication or retry, and no frontend change.
- No change to the A1–A9.8 owners or their applied migrations.
- **R-A95-1 and A10-RISK-01 stay OPEN. Self-merge is prohibited.**

## Open before the final pass

1. Two documents are still to be sent: the ruleset change history as GitHub shows it, and evidence of the write access of
   `sbnsentinelit-dotcom`.
2. Two official CI runs at one pushed HEAD of the corrective pull request, with E1–E8 PASS and SHA-256 verification.
3. The architecture owner's decision on the result. 123/130 has no advance acceptance; each of the seven failures is verified individually.
4. After the architecture owner's written final approval, the independent account approves the last push and merges.
5. Repository governance, for separate review: CI status checks are not mandatory, and SBN-controlled administration is not arranged.
   The repository is in the head developer's personal account.
6. The architecture owner's written FINAL ENGINEERING PASS. **A9.9 does not have it.** A9.10 has not been approved.
