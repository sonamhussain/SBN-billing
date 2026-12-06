# A9.1 Integration Profile, Onboarding Evidence & Credential Custody Governance — Register (A9-PROFILE-1)

A9.1 is **configuration governance only**. It records, for one facility, one claims-exchange route and one
environment, an immutable configuration version that names non-secret references, a designated credential custodian
and the onboarding evidence a human reviewed, and it records an independent internal review and a suspension of that
configuration. A9.1 has no vault access, no connectivity, no payer communication, no transmission and no regulatory
activation. An internally reviewed configuration is **not** a connection, a certification, an onboarding approval, a
credential check or a right to send anything.

## Approval record

- **Contract:** `A9-PROFILE-1`, as specified in the A9.1 Contract Approval Packet **v3** (final corrected version,
  5 December 2026).
- **History:**
  - v1 received CONDITIONAL ARCHITECTURE APPROVAL with five corrections;
  - v2 received CONDITIONAL ARCHITECTURE APPROVAL with four clarifications;
  - v3 incorporates those four clarifications.
- **Final confirmation:** FINAL ARCHITECTURE APPROVAL of packet **v3**, given on **2026-12-06** by the
  **architecture owner (auditor)**, with no architectural or functional modification requested.
- **Implementation timing (disclosed):** the implementation was written on 2026-12-05, after packet v3 was final, on
  the head developer's understanding that v3 was approved. No written approval record existed then. The architecture
  owner granted the written approval on 2026-12-06, after reviewing the implementation in PR #114.
- **Packet version recorded:** the packet's T006 row named "packet version v2". At the architecture owner's
  instruction (2026-12-06) it was corrected to v3, the approved packet; this register records **v3**: v3 is v2 with
  only the four final clarifications applied.

## Start gate

| Package | PR | Merge | Accepted HEAD |
|---|---|---|---|
| A8.8 | #108 | `012d6fd` | `76aaaa2` |
| A8.9 | #109 | `bb82b01` | `34608a9` |
| A8.10 (FINAL PASS) | #110 | `1991bc49eb5578cbf4b46a6707287906f6fb91b4` | `c5b544c` (identical tree) |
| Harness correction §5 | #112 | `bc6e0b4` | — |
| Regression CI | #111 | `ef4594d` | — |
| Regression CI acceptance jobs | #113 | `d99d353` | — |

- **A8.4.** A8.4 stays closed as a duplicate of A8.3, exactly as the A8.9 register records it. No A8.4 module, table,
  script or permission exists.
- **A7.10 and CRG-01B.** Their owner files, migrations and contract literals are unchanged by A9.1.
- **Branch.** `feature/a9-1-integration-profile-governance` is cut from clean, synchronized `origin/main`.

## Scope (§14 allowlist, as delivered)

**New:**
- `backend/src/modules/claims-exchange-profile/`: types, validators, fingerprint, pure reducer, usability
  evaluator, repository, service, route and unit tests;
- one migration, `20261205090000_a9_1_claims_exchange_profile`;
- the harness `backend/src/integration/a9-integration-profile/`;
- this register;
- the Developer Tools panel `frontend/src/modules/claims-exchange-profile/ClaimsExchangeProfileCheck.tsx`.

**Additive lines only:**
- `schema.prisma`: two models and back-relations;
- the permission list (four permissions);
- the dev authorization bootstrap: the four permissions, all to `ORG_ADMIN`, read to `ORG_VIEWER`;
- the audit action and entity type;
- the error codes;
- `app.ts`: one router;
- `backend/package.json`: `test:a9:integration-profile`, and the two unit files in `test:unit`;
- the Developer Tools registry: one panel;
- `tools/regression/pr-suite.txt`.

**Disclosed change outside the §14 list (head developer decision, 2026-12-05).** One file,
`backend/src/scripts/verify-migration-replay.ts`, changes in two ways:
1. **An additive A9.1 block** that proves, after a clean replay, every A9.1 trigger, CHECK, key, unique index and
   column. This follows the precedent of every earlier migration package (A8.9 added its own block).
2. **One set-aside in the A6.2 check** "the claim tables are exactly claims plus the four A6.2 tables". That check
   selects tables by the prefix `^claim`, which also matches `claims_exchange_profile_*`.
   - Without the change, the line FAILs. Eight A6 harnesses require that exact PASS line, so the whole nested
     regression chain would break.
   - The change appends `&& !/^claims_exchange_profile_/.test(table)` to the existing exclusions, the same way A6.4,
     A6.5, A6.7, A6.8 and A6.9 each set aside their own tables.
   - The check label, the A6.2 expected set and every other check are unchanged.
   - The two A9.1 tables are configuration records, not claim records, and are proved by the A9.1 block itself.
   - No table was renamed to avoid the pattern.

**Disclosed later-phase corrections in two earlier harnesses (head developer decision, 2026-12-05).** Two accepted
harnesses judged "no A9 path exists" against HEAD. Committing the A9.1 harness
(`backend/src/integration/a9-integration-profile/`) makes both FAIL on every later branch, and so breaks the nested
regression chain. The head developer decided to correct both inside this PR, disclosed here, rather than in a separate
corrective PR first.
- `backend/src/integration/a8-exception-closure/a8-exception-closure.integration.ts`, A8.9 T130: the path check reads
  A8.9's own tree (the tree its merge closed) on a later branch, instead of HEAD.
- `backend/src/integration/a8-phase-closure/a8-phase-closure.integration.ts`, A8.10 T090: the path check reads A8.10's
  own tree and own diff (those its merge closed) on a later branch, instead of HEAD and the diff against main.

How the corrections are bounded:
- Both follow the recognition A7.10 T099/T100 already use, and the A7.5 T095 later-phase recognition (A8.9).
- On each suite's own branch the values are literally the same as before. Each pattern, label and every other check is
  unchanged.
- Paths that a later package adds are that package's to prove.
- Nothing was renamed to avoid either pattern.
- A9.1 T007 proves that each removed code line comes back exactly as declared, that the only new code lines are the
  declared ones, and that nothing else in either harness changed. A7.10 T100 needed no change, because it already reads
  A7.10's own merge tree.

**Disclosed CI workflow change (head developer decision, 2026-12-05).** The CI database snapshot holds main's
baseline. A9.1 is the first package tested on CI that adds a migration and permissions, so its first CI run stopped at
`npm run db:status` with the A9.1 migration pending. The head developer decided to fix this inside this PR.
`.github/workflows/regression.yml` adds two commands after the snapshot restore, before `npm run db:status`:
- `npm run db:migrate:deploy` applies only the migrations the tested branch adds, as a deployment would.
- `bootstrap-authz-dev.ts` (upsert only) grants the permissions the tested branch adds.

On main both commands change nothing. Nothing is removed, and the snapshot itself is unchanged. A9.1 T007 proves that
the workflow diff is exactly these two commands and their comment.

**Disclosed A3.4 retry correction (head developer decision, 2026-12-05).** In an official CI run of this branch
(47549091843, attempt 2, run 2) A3.4's own concurrency script (`npm run test:a3:concurrency`) saw one of ten concurrent
SUPERSEDES requests end in a raw `DriverAdapterError: TransactionWriteConflict` instead of a safe typed result. Postgres
raised the serialization failure (SQLSTATE 40001) at COMMIT; the pg driver adapter surfaces that as a
`DriverAdapterError` of kind `TransactionWriteConflict`, not as Prisma's P2034, and A3.4's retry recognized only P2034.
The failure cascaded through every nested suite above A3.10. It is not caused by A9.1. The head developer decided to
correct it inside this PR, disclosed here.
- `backend/src/modules/rule-source-relationship/rule-source-relationship.service.ts`: `isSerializationConflict` also
  recognizes that adapter error (by its name and kind), and is exported so that its behaviour can be judged. Nothing
  else in A3.4 changes: the bounded retry, its three attempts and its typed refusal are as accepted.
- A9.1 T007 proves the change line-exact and judges the predicate on the real error classes: the adapter's
  `TransactionWriteConflict` and Prisma's P2034 are conflicts; another adapter error kind, P2002 and a plain error with
  the same message are not.
- The A9.1 module's own retry predicate had the same gap and recognizes the same error; A9.1 T068 raises that exact
  error class inside a registration and proves one retry, one version and one REGISTER.
- Other modules with a SERIALIZABLE retry are not changed by this PR; whether they need the same recognition is a
  separate decision of the head developer.

There is no A9.2–A9.9 logic: no adapter mapping, eligibility network, XML/XSD/SOAP serialization, outbox, transport,
inbox, retry worker or remittance.

## Contract register (`A9-PROFILE-1`)

| Kind | Controlled values |
|---|---|
| Event codes | `REGISTER_PROFILE`, `REVIEW_CONFIGURATION`, `SUSPEND_CONFIGURATION` |
| Review decisions | `APPROVE_INTERNAL_CONFIGURATION`, `RETURN_CONFIGURATION` |
| Return reasons | `EVIDENCE_INCOMPLETE`, `EVIDENCE_UNVERIFIED`, `EVIDENCE_EXPIRED`, `EVIDENCE_REVOKED`, `CREDENTIAL_OWNER_INVALID`, `ROUTE_SCOPE_MISMATCH`, `REFERENCE_FORMAT_UNSAFE` |
| Suspension reasons | `EVIDENCE_EXPIRED`, `EVIDENCE_REVOKED`, `CREDENTIAL_CUSTODY_CHANGED`, `SECURITY_CONCERN`, `ROUTE_RETIRED`, `FACILITY_SCOPE_CHANGED` |
| Version states (derived, never stored) | `CONFIGURATION_PENDING`, `CONFIGURATION_REVIEWED`, `CONFIGURATION_RETURNED`, `CONFIGURATION_SUSPENDED` |
| Scope state (derived) | `NO_CONFIGURATION`, or the state of the scope's latest version |
| Current usability (derived) | `USABLE_FOR_LATER_CONFORMANCE`, `NOT_USABLE` |
| Blocking reasons (fixed order) | `NOT_REVIEWED`, `RETURNED`, `SUSPENDED`, `PRODUCTION_NOT_ENABLED`, `EVIDENCE_EXPIRED`, `CUSTODY_INVALID`, `REGULATORY_PROFILE_NOT_CURRENT`, `REGULATORY_PROFILE_AMBIGUOUS` |
| Constants on every read | `credentialValidity: NOT_ESTABLISHED`, `externalOnboarding: NOT_ESTABLISHED`, `transmissionAuthority: NOT_GRANTED` |

There is no free text, no `LIVE`, no `APPROVED_BY_DHA` and no reactivation.

**`USABLE_FOR_LATER_CONFORMANCE` is internal readiness for later assessment only.** It means the configuration was
internally reviewed and nothing currently known blocks it. It does not mean:
- that a credential exists or works;
- that external onboarding is complete;
- that an endpoint is reachable;
- that conformance has passed;
- that anything may be sent.

## Route and environment policy

| Route type | Required regulatory profile | Environments |
|---|---|---|
| `DUBAI_DHPO_ECLAIMLINK` | jurisdiction `AE-DU` **and** authority `DHA` | `SANDBOX`, `PRODUCTION` |
| `CONTROLLED_SYNTHETIC` | any | `SYNTHETIC` only |

- `PRODUCTION` may be registered and reviewed. It is always `NOT_USABLE` (`PRODUCTION_NOT_ENABLED`) in A9.1.
- No other route exists. Abu Dhabi (AE-AZ/DOH) and the Northern Emirates need their own approved route and inherit
  nothing from Dubai.
- **Regulatory profile selection.** It uses the database transaction's UTC date and A2's inclusive convention, among
  `ACTIVE` profiles only. The Dubai filter (AE-DU and DHA) is applied before counting. Zero matches → 409 `MISSING`;
  more than one → 409 `AMBIGUOUS`.
- **The bound profile id is permanent.** At read time it is usable only if it is still ACTIVE, inside its period and
  route-compatible, **and** today's selection returns exactly that profile.

## Permissions and routes

| Permission | `ORG_ADMIN` | `ORG_VIEWER` |
|---|---|---|
| `integrationProfile.register` (also defines custody) | yes | no |
| `integrationProfile.review` | yes | no |
| `integrationProfile.suspend` | yes | no |
| `integrationProfile.read` | yes | yes |

| # | Route | Permission |
|---|---|---|
| R1 | `POST /api/facilities/:facilityId/claims-exchange-profiles` | register |
| R2 | `POST /api/facilities/:facilityId/claims-exchange-profiles/:versionId/reviews` | review |
| R3 | `POST /api/facilities/:facilityId/claims-exchange-profiles/:versionId/suspensions` | suspend |
| R4 | `GET /api/facilities/:facilityId/claims-exchange-profiles/:versionId` | read |
| R5 | `GET /api/facilities/:facilityId/claims-exchange-profiles/scopes/:routeType/:environment` | read |

No route provides org-wide search, secret retrieval, test-connection, send, submission, webhook, inbox, queue, DNS
probe or any outbound call.

## Internal review is not regulatory conformance

An `APPROVE_INTERNAL_CONFIGURATION` event records only this: an independent member of the same organization,
holding `integrationProfile.review`, examined this exact configuration and its cited evidence, and found nothing
blocking **inside SBN**. It is never:
- DHA or eClaimLink technical conformance;
- a payer's acknowledgement;
- a facility's regulatory registration;
- a vendor or intermediary authorization;
- a security assessment;
- a production activation.

## What stored references do not prove (§5.3)

A stored `VAULT_CREDENTIAL:`/`VAULT_CERTIFICATE:` reference does **not** prove that a credential or certificate
exists, is valid, or works. A stored `EVIDENCE:` reference with a checksum proves only **which document the internal
reviewer examined**. It does **not** prove that external onboarding was completed or approved. A9.1 has no vault
access and makes no external call to check either.

| Case | Registration (R1) | Approval (R2 `APPROVE`) | Current usability |
|---|---|---|---|
| A mandatory reference or field missing | 400 `INVALID`; nothing written | n/a | n/a |
| Dubai route with no credential reference | allowed | 409 `CREDENTIAL_REFERENCE_MISSING`; `RETURN` allowed | `NOT_USABLE [NOT_REVIEWED]` while pending |
| `CONTROLLED_SYNTHETIC` with no credential or certificate reference | allowed | allowed | not blocked by it |
| No certificate reference (any route) | allowed | allowed | not blocked by it |
| Evidence expired (`validUntil` before the UTC date; inclusive) | 409 `EVIDENCE_EXPIRED` | 409 `EVIDENCE_EXPIRED`; `RETURN EVIDENCE_EXPIRED` allowed | `NOT_USABLE [EVIDENCE_EXPIRED]` from the day after `validUntil` |
| Evidence unverified (no checksum) | allowed | 409 `EVIDENCE_UNVERIFIED`; `RETURN EVIDENCE_UNVERIFIED` allowed | it can never be reviewed without the checksum |
| Evidence judged unverified by the reviewer | n/a | `RETURN EVIDENCE_UNVERIFIED` | `NOT_USABLE [RETURNED]` |
| Revocation recorded on a pending version | n/a | `RETURN EVIDENCE_REVOKED` | `NOT_USABLE [RETURNED]` |
| Revocation recorded on a reviewed version | n/a | n/a | `SUSPEND EVIDENCE_REVOKED` → `NOT_USABLE [SUSPENDED]` |
| Custodian loses `integrationProfile.register` | 409 `CUSTODY_INVALID` | 409 `CUSTODY_INVALID` | `NOT_USABLE [CUSTODY_INVALID]` |

Revocation is known to the system only when a human records it. A9.1 never infers revocation and never checks an
external source.

## NOT ESTABLISHED register

Each of the following is unknown to SBN today, is never assumed by A9.1, and is never claimed by any code, DTO,
document or output.

| Fact | Status | Who must establish it |
|---|---|---|
| Real DHPO/eClaimLink endpoint identifiers | NOT ESTABLISHED | approved integration source documentation (A9.2+) |
| Issued credential types and their format | NOT ESTABLISHED | the issuing authority, through the onboarding owner |
| Vendor or intermediary registration requirements | NOT ESTABLISHED | DHA/eClaimLink onboarding, outside SBN |
| Permitted data fields for exchange | NOT ESTABLISHED | approved exchange specification |
| Code-set rights for exchange | NOT ESTABLISHED | CRG-01 rights evidence, unchanged by A9.1 |
| Credential validity | NOT ESTABLISHED (constant `credentialValidity`) | a later approved vault/credential check |
| External onboarding approval | NOT ESTABLISHED (constant `externalOnboarding`) | the external authority |
| Network reachability and conformance | NOT ESTABLISHED | A9.2 onward, under A10/A11 |
| Right to transmit | NOT GRANTED (constant `transmissionAuthority`) | A10, A11 and separate external clearance |

## Source and rights register

These sources are recorded as **governance links**. None is embedded as code, schema or mapping, and none is a
licence grant, a technical onboarding approval or a permission to embed restricted code content.

| Source | Reference | Use in A9.1 |
|---|---|---|
| DHA public circular | CIR-2026-00000200 / GC 06-2026, dated 30 October 2026 (link below) | context only: updated code sets, DRG/payment parameters and systems |
| eClaimLink information portal | https://www.eclaimlink.ae/ | context only |
| ISAHd regulations catalogue | https://www.isahd.ae/Home/LawAndRegulations | context only |

Circular link, as published:
`https://services.dha.gov.ae/sheryan/wps/portal/home/circular-details?circularRefNo=CIR-2026-00000200&fromHome=true&isPublicCircular=true`

**Coding boundaries.**
- The circular date changes no CRG-01 edition selection. Historic service dates keep their recorded edition.
- `LEGACY_PROVENANCE_UNVERIFIED` coding receipts keep that status exactly as recorded. They are never converted to
  `VERIFIED_AS_RECORDED`, and no modifier is inferred.
- No inpatient or day-case IR-DRG grouper, base-rate calculation, tariff recomputation, insurer contract change or
  remittance exists in A9.1.

## Onboarding evidence register

For every version, the evidence a human reviewer examined is recorded as:
- `EVIDENCE:` reference;
- issuer;
- retrieval date;
- checksum, if obtained;
- valid-until date, if stated.

The reviewer is the independent member whose `REVIEW_CONFIGURATION` event cites the version. Unknowns are listed in
the NOT ESTABLISHED register above.

**Synthetic worked example (every acceptance run).** The harness archives one example, with its run id, in its
worked-example log:

| Field | Synthetic value |
|---|---|
| Facility and route | a run-created synthetic facility with an ACTIVE AE-DU/DHA profile; `DUBAI_DHPO_ECLAIMLINK` / `SANDBOX` |
| Evidence source | `EVIDENCE:synthetic.<run>.onboarding-letter` (a synthetic pointer, no real document) |
| Issuer | `SBN Synthetic Onboarding Desk` |
| Retrieval date | the run's UTC date |
| Checksum | SHA-256 of the synthetic pointer text (no real document exists) |
| Credential custodian | a run-created membership granting `integrationProfile.register` |
| Reviewer | a second run-created membership, independent of the registrant, granting `integrationProfile.review` |
| Unknowns | every row of the NOT ESTABLISHED register |
| Outcome | `CONFIGURATION_REVIEWED`, `USABLE_FOR_LATER_CONFORMANCE`; `transmissionAuthority: NOT_GRANTED`; zero outbound connections |

## Acceptance runs

There are two official runs of T001–T130 at the exact pushed HEAD, as two GitHub Actions jobs on fresh runners. A
third job compares their evidence (`tools/regression/ci-compare.mjs`, E1–E8). The tooling was delivered in a separate
PR merged before this one. A9.1's own checks always execute directly and are never replayed.

## Handoff

- **To A9.2.** A9.2 receives only the **read-only R5 scope view**:
  - the exact version id;
  - the configuration fingerprint;
  - the state;
  - the current usability and blocking reasons;
  - the three constants, with `transmissionAuthority: NOT_GRANTED`.

  It receives no reference value, no secret, no vault access and no right to send.
- **Before any use.** No configuration recorded by A9.1 may be used to connect to, test against, or send anything
  to any external system until each of the following is complete and recorded:
  - **A10** (security, operations and secret-custody readiness);
  - **A11** (production readiness and launch governance);
  - **separate external clearance** by the relevant authority and payer.

  A10-RISK-01 stays OPEN.
- **What A9.1 does not claim.** A9.1 engineering completion is not:
  - regulatory certification;
  - onboarding approval;
  - connection readiness;
  - payer acknowledgement;
  - remittance;
  - a production launch.

  No production onboarding, certification or exchange success is claimed anywhere.
