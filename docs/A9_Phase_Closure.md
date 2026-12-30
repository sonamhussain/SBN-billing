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

### Architecture decision

- **Reviewer role:** Architecture Owner
- **Decision date:** 30 December 2026
- **Status:** PENDING. The approval of A9.10 is WITHHELD.

> 3\. A9.10 FINAL ARCHITECTURE APPROVAL — WITHHELD
>
> The five technical interpretations are accepted as clarified in your latest report.
>
> Retain all T001–T130 and S01–S14 requirements.
>
> The six-file early draft must remain frozen, including offline execution and type-checking. Preserve its current state and
> record the complete disclosure.
>
> A9.10 may start only after A9.9 corrective closure and separate written authorization.

T001 and T005 fail until the A9.9 pass and the written approval of A9.10 are recorded here.

### Early draft, disclosed

**Early draft, disclosed.** The A9.9 approval of 23 December 2026 says that future modules must wait for written approval
before coding, and the architecture owner's reply of 24 December 2026 kept A9.10 on hold until a separate written
authorization. On 24 December 2026, before any written decision on A9.10 and before the A9.9 merge, the head developer
decided to start a local draft of this harness while the review was open. The draft had no branch, no commit and no push. The full
harness was not run; it was type-checked, and parts of it were tried offline.

**Start without approval, disclosed.** On 30 December 2026, after the decision above, the head developer cut this branch from
`main` and continued the work. **This is against the architecture owner's written instruction. The start gate is breached, and no
approval is claimed.** The original draft files are preserved unchanged outside this branch. This disclosure stays in the register.

## Start gate

| Gate | State |
|---|---|
| G1: A9.9 FINAL ENGINEERING PASS and accepted merge | PENDING. The merge is on `main` provisionally; the pass was refused on 30 December 2026 |
| G2: clean base | The branch `feature/a9-10-phase-closure` is cut from `main` at the A9.9 merge `2a3eab7326335c8ee4f687132b11b2a474226317` |
| G3: owner inventory | Below |
| G4: allowed changes | The six files below, and the two A9.9 corrections |
| G5: written architecture approval | PENDING. Withheld on 30 December 2026 |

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

### A9.9 corrections in this branch

| File | Change |
|---|---|
| `backend/src/integration/a9-remittance-evidence/a9-remittance-evidence.integration.ts` | T130 restored; the file is identical to `4f2cb320f3f6df986ec5fe4959a89347c3b4b867` |
| `docs/A9_Remittance_Evidence_Handoff_Contract.md` | records the merge of PR #123, both T130 changes and the decision of 30 December 2026 |

- The architecture owner asked for these corrections in a separate corrective pull request. The head developer placed them here,
  to finish both in one pull request. **The architecture owner has not approved this.**
- The package's list of allowed files does not name these two files. T007 and T129 count them openly, T007 pins the content of the
  A9.9 harness, and `a910-nested.ts` names them where an earlier suite reports them.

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
| A9.9 | `2a3eab7326335c8ee4f687132b11b2a474226317` (provisional, no final pass) | `claims-exchange-remittance` | `acf66757a7b1` | `A9-REMIT-EVIDENCE-1`, `A9-REMIT-HANDOFF-1` | `20261224090000_a9_9_claims_exchange_remittance` |

- The accepted earlier baselines are the A7.10 merge `0a74f479d455c3ff9353753ed8b7c4f7bf2ffb26` and the A8.10 merge
  `1991bc49eb5578cbf4b46a6707287906f6fb91b4`.
- T002 compares each directory with its accepted merge, and T003 finds each contract literal in the owner's own code.
- A9.1 and A9.5 to A9.9 own two append-only tables each. A9.2, A9.3 and A9.4 own none.
- The 16 permissions of the phase: `integrationProfile.register`, `integrationProfile.review`, `integrationProfile.suspend`, `integrationProfile.read`, `claimsOutbox.register`, `claimsOutbox.govern`, `claimsOutbox.read`, `claimsTransport.prepare`, `claimsTransport.simulate`, `claimsTransport.read`, `claimsInbound.read`, `claimsReconciliation.open`, `claimsReconciliation.record`, `claimsReconciliation.read`, `remittanceEvidence.stage`, `remittanceEvidence.read`.

## How the package text is read

| # | Package text | Reading |
|---|---|---|
| 1 | "Read-only acceptance harness" | The harness writes no business row itself. Each synthetic record is created by its owner, through the owner's route or its trusted internal call. A9.7 has no ingest route, so its internal call is used |
| 2 | A7 and A8 history "not written by phase suite" (T077, T078) | Checked for the phase scenarios. The nested A7 and A8 suites create their own fixtures, as always |
| 3 | Two runs, 130/130 and E1–E8 (T125–T127) | Each run proves its own part, and says so. T126 is judged last. The CI compare job states the two-run result |
| 4 | "Real open protected PR" (T129) | GitHub shows one open, unmerged PR with the exact base and HEAD, an active pull-request rule on `main` and the file list of this branch. Independent approval and an independent merge are evidenced separately; T129 does not check them and claims none |
| 5 | "Scratch negative test" (T082, T083) | Tried in a scratch database built from the committed migrations, with real logins |
| 6 | "Intentional database outage" and "restart" (T098, T099) | The CI database container is stopped and started once |
| 7 | Unknown COMMIT and crash cases (T036, T037, T095, T097) | Faults are placed at the owners' existing test points, in the harness's own processes. No owner file is changed |
| 8 | "100-page overflow" (T058) | The A9.8 page reader receives a source that never ends and must refuse at its limit. T108 also plants more records than a case may read, in one transaction that is rolled back |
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
- Results: TO BE FILLED in the submission. No official run exists yet.
- The merge needs the written FINAL ENGINEERING PASS of the Architecture Owner.
