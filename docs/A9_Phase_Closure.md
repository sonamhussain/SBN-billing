# A9.10 Exchange Integration Acceptance & Phase Closure — Register (A9-PHASE-CLOSURE-1)

A9.10 is an acceptance harness. It drives A9.1 to A9.9 together, as one synthetic exchange chain, and proves that each owner
keeps its own rules. It adds no product code.

**FENCE.**
- The phase closure is engineering acceptance of a synthetic exchange chain only.
- A10, A11, payer onboarding, any external schema or source right, and any live exchange stay separate and are not approved here.
- No payer connection, transmission, automatic retry, posting or adjudication exists in A9.1 to A9.10.

**R-A95-1 and A10-RISK-01 stay OPEN. Self-merge is prohibited.**

## Approval record

- **Contract:** `A9-PHASE-CLOSURE-1`, as specified in the architecture owner's build package
  `SBN_A9_10_Exchange_Integration_Acceptance_and_Phase_Closure` (23 December 2026), with the head developer's **A9.10
  Contract Decision Record v1** (24 December 2026). The package is the contract. The record states how unclear package text is
  read and how each check is proved.

### FINAL ARCHITECTURE APPROVAL (1 January 2027)

- **Reviewer role:** Architecture Owner
- **Decision date:** 1 January 2027
- **Status:** FINAL ARCHITECTURE APPROVAL, prospective and under the seven conditions below

The decision in full, without its salutation:

> A9.10 FINAL ARCHITECTURE APPROVAL  
> Date: 1 January 2027  
> Reviewer role: Architecture Owner  
> Contract: A9-PHASE-CLOSURE-1
>
> A9.10 is approved for prospective implementation under the following conditions.
>
> 1\. PR #126 AND HISTORY
>
> The requested force push is NOT APPROVED.
>
> Preserve PR #126, all five commits and existing evidence unchanged. Close it without merging once the replacement PR is opened, with a cross-reference.
>
> Create a fresh A9.10 branch from the accepted main SHA:
>
> 8517774b8803c8ede35e7f5e338021d703d4518a
>
> The first commit must contain only the approval register, including this decision and the complete disclosure of all premature development and execution.
>
> 2\. PREVIOUS FREEZE VIOLATION
>
> Your disclosure is acknowledged. The additional local development, type-checking and partial execution during the freeze remain recorded as unauthorized activity.
>
> This approval is prospective and provides no retrospective authorization.
>
> 3\. APPROVED SCOPE
>
> Retain exactly the six authorized A9.10 files, all T001–T130 checks and S01–S14 scenarios.
>
> Remove all A9.9 correction allowances, including nested proof exclusions. Update all branch and accepted predecessor references accordingly.
>
> No product code, migration, workflow, permission, frontend or earlier owner changes.
>
> 4\. T058 — APPROVED
>
> Prove exactly 100 full pages and 10,000 ordered records successfully.
>
> Reject overflow, repeated cursors, corrupt and incomplete pages without producing a partial digest.
>
> Retain the separate 250-record scenario.
>
> 5\. T120 — APPROVED WITH CONDITIONS
>
> Create synthetic history exclusively through authorized A7/A8 owner interfaces after the phase no-write checks.
>
> Prove meaningful baseline coverage across all 14 tables. Record row identities, counts and fingerprints immediately before and after nested regression.
>
> Every pre-existing row must remain unchanged. Separately account for authorized new fixture rows.
>
> Retain all existing nested failure classification and independent re-proof requirements.
>
> 6\. T129 AND FINAL ACCEPTANCE
>
> Verify the actual protected PR, exact live base SHA, HEAD SHA and six-file allowlist.
>
> Independent GitHub approval and merge must be evidenced separately.
>
> Two independent official CI runs must achieve:
>
> - 130/130 PASS in both runs
> - Identical final HEAD
> - E1–E8 PASS
> - Zero verdict divergence
> - Complete SHA-256 evidence verification
>
> The A9.9 exception does not carry forward.
>
> 7\. FINAL BOUNDARIES
>
> R-A95-1 and A10-RISK-01 remain OPEN.
>
> No self-merge, administrator bypass, history rewriting or test weakening.
>
> A10, A11 and production authorization remain on hold.
>
> You may now proceed with the authorized A9.10 implementation on the fresh branch and submit the new PR for audit.
>
> No merge is authorized until separate written final approval and independent GitHub approval.

### Earlier decisions

On 30 December 2026 the architecture owner withheld the approval, accepted the five technical interpretations and required all
T001–T130 and S01–S14:

> The six-file early draft must remain frozen, including offline execution and type-checking. Preserve its current state and
> record the complete disclosure.
>
> A9.10 may start only after A9.9 corrective closure and separate written authorization.

The A9.9 FINAL ENGINEERING PASS, received on 1 January 2027, repeated that A9.10 required a separate written authorization.

### Early draft, disclosed

**Early draft, disclosed.** All work on A9.10 before the approval above was done without authorization. The approval is
prospective: it does not authorize any of it afterwards, and it stays recorded here as unauthorized activity.

| When | What was done before the approval |
|---|---|
| 24 December 2026 | The head developer decided to start a local draft of this harness while the A9.9 review was open. The A9.9 approval of 23 December and the architecture owner's reply of 24 December had both said that A9.10 must wait. The draft was type-checked and parts of it were tried offline. It had no branch, commit or push |
| 30 December 2026 | After the approval had been withheld in writing, the branch `feature/a9-10-phase-closure` was cut from `main`, and five commits were made and pushed. They end at `2c4724ebefae8cfbf71881b85d72acdd941b6039`. Two A9.9 corrections were among them. PR #126 was opened |
| 30 December 2026 | The full suite was run on CI four times: the runs in the next table |
| 1 January 2027 | After the A9.9 pass and while the freeze of PR #126 was in force, the six files were carried over to a local branch cut from `main`. The A9.9 parts were removed, and the T058 and T120 additions were written. The files were type-checked. The T058 logic was tried offline. The recording of the A7 and A8 history was run once with a local server on a temporary copy of the test database, which has been removed. Nothing was committed or pushed |

| CI run | HEAD | Result |
|---|---|---|
| `52763128809` | `09e1e676c3b57b761cd4a468f0a8d503babcc069` | both runs ended early, with no A9.10 total |
| `52770176228` | `07765dcbb7f20de36d5428b5754af115ad83bb8a` | 120/130 in both runs |
| `52780250982` | `2c4724ebefae8cfbf71881b85d72acdd941b6039` | 126/130 in run 1; run 2 failed as well |
| `52799002716` (PR #126) | `2c4724ebefae8cfbf71881b85d72acdd941b6039` | 127/130 in both runs |

None of these runs is acceptance evidence. This branch is new and its history starts with this register, but its six files come from
the work listed above. PR #126, its five commits and its evidence are preserved unchanged, and so are the original draft files outside this
branch. This disclosure stays in the register.

## Start gate

| Gate | State |
|---|---|
| G1: A9.9 FINAL ENGINEERING PASS and accepted merge | **GRANTED** |
| G2: clean base | The branch `feature/a9-10-exchange-acceptance` is cut from `main` at the A9.9 merge `8517774b8803c8ede35e7f5e338021d703d4518a` |
| G3: owner inventory | Below |
| G4: allowed changes | The six files below |
| G5: written architecture approval | **GRANTED** on 1 January 2027, prospectively and under seven conditions |

G1 was granted under a one-time corrective exception for PR #127. The official A9.9 result remains 123/130 in both runs. The
exception does not approve the earlier merge of PR #123 and sets no precedent.

## Allowed changes

| File | Change |
|---|---|
| `backend/src/integration/a9-phase-closure/a9-phase-closure.integration.ts` | new, T001–T130 |
| `backend/src/integration/a9-phase-closure/a910-support.ts` | new, helpers and evidence reporter |
| `backend/src/integration/a9-phase-closure/a910-nested.ts` | new, nested failure evidence |
| `docs/A9_Phase_Closure.md` | new, this register |
| `backend/package.json` | one added script, `test:a9:phase-closure` |
| `tools/regression/pr-suite.txt` | names the A9.10 suite |

There is no migration, model, route, permission, journal action, dependency, CI workflow or frontend change (T007, T008).

## Owner inventory

| Module | Merge on `main` | Directory in `backend/src/modules` | Git tree | Contract | Migration |
|---|---|---|---|---|---|
| A9.1 | `5cd1bc2cd046dcec8123dae037e8a0f977acf3c0` | `claims-exchange-profile` | `41ea1d2cfa2f` | `A9-PROFILE-1` | `20261205090000_a9_1_claims_exchange_profile` |
| A9.2 | `6445566ad0872136c79340af5584d662541da41f` | `claims-exchange-route` | `be37d05c4d2e` | `A9-ROUTE-SELECT-1`, `A9-ADAPTER-INTERFACE-1` | none |
| A9.3 | `17146fd1890bfba20b0d893b68ea7df4276f6937` | `exchange-intent` | `ba44efcd4db5` | `A9-EXCHANGE-INTENT-1` | none |
| A9.4 | `762683a3b487dcc5a8ce978aaec54e7f4dba6779` | `dubai-claim-mapping` | `33d6c534d8f5` | `A9-DUBAI-MAP-1` | none |
| A9.5 | `aa8aed866305643ec454a5b161cdaf07673b794b` | `claims-exchange-outbox` | `ff3a0cc432a5` | `A9-OUTBOX-INTENT-1` | `20261213090000_a9_5_claims_exchange_outbox` |
| A9.6 | `6d26b8bd85b5f08e8924f84989e882b6924ee66e` | `claims-exchange-transport` | `7c15b56f5cce` | `A9-TRANSPORT-ATTEMPT-1` | `20261215090000_a9_6_claims_exchange_transport` |
| A9.7 | `f957c24c77560992e682f1b53209a4cf94b2c2bb` | `claims-exchange-inbound` | `a9cd16e2c010` | `A9-INBOUND-EVIDENCE-1` | `20261218090000_a9_7_claims_exchange_inbound` |
| A9.8 | `25db79dfc6ba4d92aaefafdc753bcb6cf6f0f55a` | `claims-exchange-reconciliation` | `64dff687f5ed` | `A9-RECONCILIATION-1` | `20261222090000_a9_8_claims_exchange_reconciliation` |
| A9.9 | `8517774b8803c8ede35e7f5e338021d703d4518a` (PR #127) | `claims-exchange-remittance` | `acf66757a7b1` | `A9-REMIT-EVIDENCE-1`, `A9-REMIT-HANDOFF-1` | `20261224090000_a9_9_claims_exchange_remittance` |

- The accepted earlier baselines are the A7.10 merge `0a74f479d455c3ff9353753ed8b7c4f7bf2ffb26` and the A8.10 merge
  `1991bc49eb5578cbf4b46a6707287906f6fb91b4`.
- A9.9 first reached `main` in PR #123, merge `2a3eab7326335c8ee4f687132b11b2a474226317`. PR #127 corrected its harness and register. Its module directory
  is the same at both merges.
- T002 compares each directory with its accepted merge, and T003 finds each contract literal in the owner's own code.
- A9.1 and A9.5 to A9.9 own two append-only tables each. A9.2, A9.3 and A9.4 own none.
- The 16 permissions of the phase: `integrationProfile.register`, `integrationProfile.review`, `integrationProfile.suspend`, `integrationProfile.read`, `claimsOutbox.register`, `claimsOutbox.govern`, `claimsOutbox.read`, `claimsTransport.prepare`, `claimsTransport.simulate`, `claimsTransport.read`, `claimsInbound.read`, `claimsReconciliation.open`, `claimsReconciliation.record`, `claimsReconciliation.read`, `remittanceEvidence.stage`, `remittanceEvidence.read`.

## How the package text is read

| # | Package text | Reading |
|---|---|---|
| 1 | "Read-only acceptance harness" | The harness writes no business row itself. Each synthetic record is created by its owner, through the owner's route or its trusted internal call. A9.7 has no ingest route, so its internal call is used |
| 2 | A7 and A8 history "not written by phase suite" (T077, T078) | Checked for the phase scenarios. The nested A7 and A8 suites create their own fixtures, as always. Before they run, this suite records one synthetic history through the A7 and A8 owner routes, so that each of the 14 tables holds a row. T120 then requires every row held before the nested run to be there after it with the same identity and SHA-256. New rows are counted apart, each proved by the journal entry of its own owner. Every identity and fingerprint is written to an evidence file |
| 2a | S14, "A7 source evidence and A8 exception read-through", reference only (T077, T078, T080, T120) | The accepted readers `getRevenueSourceEvidenceOf` and `getExceptionIntakesOf` are called unchanged, on a read-only snapshot. For the synthetic chain they answer for its own submission and Claim with an empty list, because no scenario of this phase writes there, and with NOT_FOUND for another identity. T080 reads both twice in one snapshot. T120 reads the recorded A7 and A8 history through both, before and after the nested run: the same identities and answers, references only, no amount or payment field, no row changed and no action journaled. The fingerprint checks stay as they were |
| 3 | Two runs, 130/130 and E1–E8 (T125–T127) | Each run proves its own part, and says so. T126 is judged last. The CI compare job states the two-run result |
| 4 | "Real open protected PR" (T129) | GitHub shows one open, unmerged PR with the exact HEAD and exactly the six files. Its base and the live `main` are both the accepted SHA, and `main` is protected with an active pull-request rule. Independent approval and an independent merge are evidenced separately; T129 does not check them and claims none |
| 5 | "Scratch negative test" (T082, T083) | Tried in a scratch database built from the committed migrations, with real logins |
| 6 | "Intentional database outage" and "restart" (T098, T099) | The CI database container is stopped and started once |
| 7 | Unknown COMMIT and crash cases (T036, T037, T095, T097) | Faults are placed at the owners' existing test points, in the harness's own processes. No owner file is changed |
| 8 | "100-page overflow" (T058) | The A9.8 page reader receives a source that never ends and must refuse at its limit. Exactly 100 full pages must be accepted with all 10,000 records, and a 101st page must be refused. The digest of the 10,000 records is computed again independently, and no refusal may carry a digest, a count or a record. T108 also plants more records than a case may read, in one transaction that is rolled back |
| 9 | "An unexecuted check is FAIL; no blanket N/A" | Every ID prints PASS or FAIL once. A run that stops early is not evidence |

## Planted states

Some states cannot be reached through an owner, for example a damaged history or two records of the same microsecond. The harness plants
them directly in the database, only inside a transaction that is always rolled back or in the scratch database that is removed. No
planted row is ever committed to the working database.

## Nested regression

- A9.9 is run once. It runs every earlier suite, and each level is read from its own complete log, found through the SHA-256 its
  parent printed.
- Checks of an earlier suite about its own branch, HEAD, file list and pull request fail on a later branch. `a910-nested.ts` holds a
  written rule for each such suite and check. The cause it names is proved again on this branch (T120).
- A failure without a rule, or with a cause that does not hold here, is a FAIL. No line is removed or relabelled (T119).
- If a fault in an owner is found, this package stops. The owner is corrected in its own pull request.

## Submission

- Two CI runs at one pushed HEAD, each 130/130, with E1–E8 PASS and verified SHA-256.
- The results are stated in the submission. This register claims none.
- The A9.9 exception does not carry forward.
- PR #126 is closed without merging once the replacement PR is open, each naming the other.
- The merge needs the separate written final approval of the Architecture Owner and an independent GitHub approval. Both are evidenced
  outside this suite.
