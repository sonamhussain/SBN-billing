# A9.4 Dubai Claim Mapping & Schema Conformance — Register (A9-DUBAI-MAP-1)

A9.4 is a **read-only synthetic mapper**. For one exact A6.7 frozen submission it decodes the frozen bytes by their
declared version, binds the A9.2 route candidate and the CRG coding status, produces deterministic mapped bytes
against **one pinned synthetic schema package**, checks their structure, and returns a verdict with the package
identity and the output's SHA-256 and byte length. A9.4 has no table, migration, writer, audit event, network access,
send, queue, signature, release decision or payer fact, and it makes no claim of DHA conformance.

**HARD LINE.** A passing synthetic structural check is **not** DHA conformance, an eClaimLink registration, a coding
licence, payer receipt or authorization to transmit.

**PROVISIONAL SCHEMA GATE.** No authentic eClaimLink bundle has been supplied. Only `SYNTHETIC_FIXTURE` executes;
`EXTERNAL_SCHEMA` returns `SOURCE_NOT_ESTABLISHED`. No XSD tag, message field, namespace, date, endpoint URL or SOAP
method of the real standard is written anywhere.

## Approval record

- **Contract:** `A9-DUBAI-MAP-1`, as specified in the A9.4 Contract Approval Packet **v3** (10 December 2026).
- **History:**
  - v1 (9 December 2026) received CONDITIONAL ARCHITECTURE APPROVAL with four technical refinements: R1 D9
    reproducibility, R2 D15 handoff, R3 D4/D11 encoding and XML safety, R4 D7/D13 external-mode precedence;
  - v2 (10 December 2026) answered R1–R4, which the review accepted (C1–C4), and received CONDITIONAL ARCHITECTURE
    APPROVAL with two final corrections: S1 D9 duplicate binding rows, S2 executed T113/T114 frontend evidence;
  - v3 (10 December 2026) answers S1 and S2 only (C5, C6).
- **Final confirmation:** FINAL ARCHITECTURE APPROVAL of packet **v3**, given on **2026-12-12** by the **architecture
  owner (auditor)**, in the architecture-reviewer role, after review of the implementation at
  `f6bf8dd1a8c06947850b37a4ea0e25f568f619b6` and of the evidence of GitHub Actions run 48779636031. Both final
  corrections are approved: S1 (duplicate synthetic binding identity: matching A2.9 records are counted, not distinct
  values) and S2 (frontend lint and build executed in both runs, original output retained). Architecture approval is
  not engineering FINAL PASS: that follows the two official runs at the pull request's exact HEAD, and the module is
  never merged by its author.
- **Implementation timing (disclosed):** the implementation was started on **2026-12-10**, after packet v3 was
  written and **before** FINAL ARCHITECTURE APPROVAL was given, by the head developer's decision. The architecture
  owner's v2 review asked that no A9.4 product code begin before that approval. The implementation follows packet v3
  exactly, and the architecture owner reviews it at the pushed SHA; if the review changes v3, the code is adapted. A
  later approval does not make the original start gate retrospectively satisfied: the start-gate condition "no product
  code before FINAL ARCHITECTURE APPROVAL" was not met. The approval of 2026-12-12 did not change packet v3, and no
  product code was adapted after it.
- **V2 and the Dubai route (disclosed):** an `A6-SUBMISSION-2` freeze exists only under an ENABLED CRG validation
  scope. In this environment the only ENABLED scope is SYNTHETIC (a `SYN-` authority on an AE-DU facility); every DHA
  scope stays disabled. A9.1 accepts a `DUBAI_DHPO_ECLAIMLINK` configuration only on an AE-DU/DHA profile, so no V2
  freeze can reach a usable Dubai route here. Through the route, a real V2 freeze therefore answers `BLOCKED`
  [`PROFILE_UNUSABLE`], exactly as §5 step 6 requires. The V2 mapping (T064–T066) and the R4 external-mode rights rule
  (T063) are proved by the exported pure functions, run on that real V2 freeze's frozen bytes and the real CRG rights
  rows. This is a limit of the present source data, not a change to the contract; no owner was changed to work around
  it. An HTTP-level V2 `SYNTHETIC_CONFORMANT` needs an ENABLED DHA scope, which is a separately approved CRG decision.

## Confirmed decisions (packet v3, FINAL 2026-12-12)

| ID | Point | Decision |
|---|---|---|
| **D1** | Base | Branch `feature/a9-4-dubai-claim-mapping` from `main` at the A9.3 merge `17146fd`. |
| **D2** | Request | Five exact path values: `submissionId`, `messageFamily` (`CLAIM_SUBMISSION` only), `mode`, `routeType`, `environment`. The package is never named by the caller. Only `DUBAI_DHPO_ECLAIMLINK` maps; `CONTROLLED_SYNTHETIC` is `ROUTE_MISMATCH`. |
| **D3** | Frozen bytes | A6.7 `getFrozenSubmission` (owner-verified digests), the digest recomputed by A9.4, the seal recomputed with A6.7 `packageSealSha256`, and the exact contract pair. Never A6.6 preview or composition, never a current Claim row. |
| **D4** | Decoder | Fatal UTF-8, `JSON.parse`, dispatch on the literal `schemaVersion` only, and a byte-identical re-encode with the accepted A6 encoder of that version. Decimals stay strings. |
| **D5** | Scope | Organization, frozen facility, `AE-DU` and the frozen regulatory profile must equal A9.2's candidate; otherwise `SCOPE_MISMATCH`. |
| **D6** | Usability | `ROUTE_CANDIDATE` and `CONFIGURATION_ONLY` are usable for mapping; `NOT_SELECTABLE` is `PROFILE_UNUSABLE`. `transportAuthorized` is always `false`. |
| **D7** | Coding | CRG's submission coding-status reader, copied verbatim. External mode: `CODE_RIGHTS_BLOCKED` only when a **frozen** V2 code system's latest CRG rights are not `APPROVED` (no decision = BLOCKED); V1 rights are unknown and never approved. |
| **D8** | Lifecycle | A6.8 state copied verbatim, never a gate. A6.9 is not read. |
| **D9** | Bindings | Provider and payer references come only from A2.9 rows with `sourceSystem` = `SBN-SYNTHETIC-A94-MAP`. Rows are counted, never values (S1): 1 → accepted; 0 → `MISSING_FIELD`; 2 or more → `AMBIGUOUS_MAPPING`, even with identical values. Member is not mapped. |
| **D10** | Package | One in-code pinned package (below), with a byte-identical fixture copy. The external registry is empty. |
| **D11** | Serializer and checker | Hand-written, no dependency. XML 1.0 `Char` check before escaping; one-pass escaping; exact order, counts, namespace and null form; round-trip proof. |
| **D12** | Codes | Ids and frozen CRG receipt bindings only. No code value, descriptor or DRG logic. |
| **D13** | Verdicts | `SYNTHETIC_CONFORMANT`, `BLOCKED` and `SOURCE_NOT_ESTABLISHED` → 200 with the result; integrity → 409 with a fixed message. `SOURCE_CONFORMANT` is unreachable. |
| **D14** | Route | One GET, five existing permissions, no new permission. |
| **D15** | Handoff | `DubaiMappingIdentity` with `mappingIdentitySha256` (below). |
| **D16** | Frontend | No panel. T113/T114 execute the frontend lint and build, PASS required, with a separate no-change count. |
| **D17** | Restart | T099 re-executes the malformed-source refusal in a fresh process. |

## Start gate

| Package | PR | Merge | Accepted HEAD |
|---|---|---|---|
| A9.1 (FINAL PASS) | #114 | `5cd1bc2cd046dcec8123dae037e8a0f977acf3c0` | `7d57ef3` (identical tree) |
| A9.2 (FINAL PASS) | #115 | `6445566ad0872136c79340af5584d662541da41f` | `49aa054` (identical tree) |
| A9.3 (FINAL PASS) | #116 | `17146fd1890bfba20b0d893b68ea7df4276f6937` | `2004b72` (identical tree `40b23dd`) |
| A8.10 | #110 | `1991bc49eb5578cbf4b46a6707287906f6fb91b4` | `c5b544c` |
| CRG-01 | #103, #105 | A `c8ebf2c4cc385dadeaacafca0bca69db5c534b7a`, B `4869df3c81ac4af5dcec988768666f7acd3d809e` | — |

- **Owner readers consumed.**
  - A6.7 `findFreezeById`, `findFreezeOwnership`, `getFrozenSubmission`, `packageSealSha256`.
  - A6.6 `encodeCanonicalPayload`, `encodeCanonicalPayloadV2`, `PayloadEncodingError`.
  - CRG-01 the submission coding-status reader of `coding-validation.service.ts`, and `findLatestRights`.
  - A6.8 `getCurrentLifecycle`.
  - A9.2 `selectRouteCandidateOf`.
  - A2.9 `findExternalIdentifiersByOrganizationId`.
- **Branch.** `feature/a9-4-dubai-claim-mapping` is cut from clean, synchronized `origin/main` at `17146fd`.

## Scope (§9 allowlist, as delivered)

**New:**
- `backend/src/modules/dubai-claim-mapping/`: `map.types.ts`, `map.validation.ts`, `map.decoder.ts`, `map.policy.ts`,
  `map.mapper.ts`, `map.schema.ts`, `map.owner-readers.ts`, `map.service.ts`, `map.route.ts`, `map.mapper.test.ts`,
  `map.decoder.test.ts`, `map.schema.test.ts`;
- the harness `backend/src/integration/a9-dubai-claim-mapping/`;
- the fixtures `fixtures/a9/dubai/synthetic-only/`: `SBN-SYNTHETIC-DUBAI-CLAIM-1.package.json`,
  `s1-golden-input.json`, `s1-golden-output.xml` (synthetic UUIDs only);
- this register.

**Additive lines only:**
- `backend/src/app.ts`: one import and one `app.use`;
- `backend/package.json`: one script, `test:a9:dubai-claim-mapping`;
- `tools/regression/pr-suite.txt`: the PR suite is `test:a9:dubai-claim-mapping`.

**Unchanged:** every A1–A9.3 module, permission, migration, harness, contract and record, and every CRG-01 boundary.
There is no migration, table, column or trigger, no new permission, no new error code, no dependency and no frontend
change.

## Contract register (`A9-DUBAI-MAP-1`)

| Vocabulary | Values (fixed order) |
|---|---|
| Message families | `CLAIM_SUBMISSION` |
| Modes | `SYNTHETIC_FIXTURE`, `EXTERNAL_SCHEMA` |
| Verdicts | `SYNTHETIC_CONFORMANT`, `SOURCE_CONFORMANT` (unreachable), `BLOCKED`, `SOURCE_NOT_ESTABLISHED`, `INTEGRITY_CONFLICT` |
| Failure codes | `UNSUPPORTED_PAYLOAD`, `ROUTE_MISMATCH`, `PROFILE_UNUSABLE`, `PAYLOAD_DIGEST_MISMATCH`, `MISSING_FIELD`, `AMBIGUOUS_MAPPING`, `CODE_RIGHTS_BLOCKED`, `SCHEMA_MISSING`, `SCHEMA_INVALID`, `SCOPE_MISMATCH` |
| Contract pairs | `A6-SUBMISSION-1` ↔ `A6-PAYLOAD-1`; `A6-SUBMISSION-2` ↔ `A6-PAYLOAD-2` |

**Result keys, in order:** `contractVersion`, `submissionId`, `claimId`, `organizationId`, `facilityId`,
`submissionContractVersion`, `payloadSchemaVersion`, `payloadSha256`, `messageFamily`, `mode`, `routeType`,
`environment`, `routeCandidateContract`, `routeProfileVersionId`, `routeFingerprintSha256`, `schemaPackage`,
`codingVerificationStatus`, `lifecycleState`, `verdict`, `failures`, `sourceBindingSha256`, `outputByteLength`,
`outputSha256`, `identity`, `externalReady`, `transportAuthorized`, `evaluatedAt`.

- `facilityId` is the frozen header facility. It is `null` only when the frozen bytes do not decode (step 4), because
  the frozen facility is then not read from bytes that failed their proof.
- `routeCandidateContract` is always `A9-ROUTE-SELECT-1`.
- `externalReady` and `transportAuthorized` are literal `false`.

## Procedure (§5)

The steps run in order. Within steps 6–8, every applicable failure is listed in the fixed failure-code order.

| Step | Condition | Result |
|---|---|---|
| 1 | Malformed `submissionId`; a `messageFamily`, `mode`, `routeType` or `environment` that is not an exact member; any query or body | **400** `VALIDATION_ERROR` |
| 2 | Submission missing or of another organization | **404**, identical |
| 3 | A6.7 digest refusal or A9.4's recomputed digest differs; seal mismatch; inexact contract pair; missing evidence package; CRG or A6.8 integrity conflict | **409** `INTEGRITY_CONFLICT` |
| 4 | The frozen bytes do not decode or re-encode under their literal version | `BLOCKED` [`UNSUPPORTED_PAYLOAD`]; the route fields are null and later steps are skipped. A decoded literal that differs from the stored version is the inexact pair of step 3 (409). |
| 5 | A9.2 refuses with `VALIDATION_ERROR` / `NOT_FOUND` or `INTEGRITY_CONFLICT` | **400** / **409** |
| 6 | `routeType` ≠ `DUBAI_DHPO_ECLAIMLINK`; A9.2 `NOT_SELECTABLE`; organization, facility, jurisdiction or regulatory-profile mismatch | `BLOCKED` [`ROUTE_MISMATCH`, `PROFILE_UNUSABLE`, `SCOPE_MISMATCH`] as applicable |
| 7 | `EXTERNAL_SCHEMA`, nothing at step 6 | `SOURCE_NOT_ESTABLISHED` [`CODE_RIGHTS_BLOCKED` only per D7, then `SCHEMA_MISSING` always]; no output, no identity |
| 8 | `SYNTHETIC_FIXTURE`: 0 matching binding rows or a required element without a frozen source / 2 or more rows | `BLOCKED` [`MISSING_FIELD`] / [`AMBIGUOUS_MAPPING`] with the path |
| 9 | A text value outside XML 1.0 `Char`; or the checker refuses the serialized bytes | `BLOCKED` [`SCHEMA_INVALID`] with the path (the second is unreachable for valid frozen input) |
| 10 | Everything passes | `SYNTHETIC_CONFORMANT` [] with `sourceBindingSha256`, `outputSha256`, `outputByteLength` and `identity` |

A regulatory-profile comparison is made only against a candidate that carries a profile id. A9.2 always carries one
for a usable Dubai candidate; a candidate without one is already `ROUTE_MISMATCH` or `PROFILE_UNUSABLE`.

## Synthetic schema package (`SBN-SYNTHETIC-DUBAI-CLAIM-1`)

| Field | Value |
|---|---|
| `packageId` / `version` | `SBN-SYNTHETIC-DUBAI-CLAIM-1` / `1` |
| `source` | `SBN_SYNTHETIC_FIXTURE` (authored by SBN for tests; not derived from any DHA, DHPO or eClaimLink artifact) |
| `jurisdiction` / `authority` / `messageFamily` | `AE-DU` / `DHA` / `CLAIM_SUBMISSION` (the scope it is evaluated for, never a claim of being from DHA) |
| `effectiveWindow` | `SYNTHETIC_ANY_SERVICE_DATE` |
| `technicalStandard` | `SBN-SYNTHETIC-XML-1` |
| `rightsDecision` | `SYNTHETIC_NO_EXTERNAL_RIGHTS` |
| `approvalStatus` | `SYNTHETIC_FIXTURE_ONLY` |
| `namespace` | `urn:sbn:synthetic:a9-dubai-map:claim:1` |
| `mappingTable` | `MAP-TABLE-1` |

- **Canonical bytes:** sorted-key, compact UTF-8 JSON of the package, 5,281 bytes.
- **Pinned SHA-256:** `c974dd082939e9a7b3b8de900a17289e10e1ed117f15ea5fdff6aa3561acbb5b` (in `map.schema.ts` and here).
- **Fixture copy:** `fixtures/a9/dubai/synthetic-only/SBN-SYNTHETIC-DUBAI-CLAIM-1.package.json`, byte-identical.
- **S1 golden output:** `fixtures/a9/dubai/synthetic-only/s1-golden-output.xml`, 3,642 bytes, SHA-256
  `f86b98897d55032edaa7f1ea90b79ebb096cc7ec80070809529d60c9672939ff`, from `s1-golden-input.json`.

## MAP-TABLE-1

Root `SyntheticClaim` in namespace `urn:sbn:synthetic:a9-dubai-map:claim:1`. Children, in this exact order:

| # | Element | Source |
|---|---|---|
| 1 | `submission` → `submissionId`, `payloadSha256`, `payloadSchemaVersion` | A6.7 metadata |
| 2 | `header` → `claimId`, `encounterId`, `serviceDate`, `facilityId`, `facilityRegulatoryProfileId`, `jurisdictionCode` | `header.*` |
| 3 | `provider` → `externalRef` | D9 `FACILITY` binding |
| 4 | `commercial` → `providerContractId`, `payerId`, `tpaId`, `networkId`, `insuranceProductId`, `currencyCode` | `commercial.*` (nullable fields as `null="true"`) |
| 5 | `payer` → `externalRef` | D9 `PAYER` binding |
| 6 | `lines` → `line`* → `sequence`, `serviceId`, `procedureCodeId`, `quantity`, `unitCode`, `modifiers` → `modifier`*, `unitTariffAmount`, `extendedAmount`, `diagnosisRefs` → `claimDiagnosisId`* | `lines[*]`, contiguous sequence from 1 |
| 7 | `diagnoses` → `diagnosis`* → `sequence`, `roleCode`, `diagnosisCodeId` | `diagnoses[*]`, contiguous |
| 8 | `coding` → `manifestSha256`, `receipt`* → `receiptId`, `codeSystem`, `referenceDatasetVersionId`, `membershipId`, `sourceRowSha256` | V2 `coding.*` (diagnosis receipts, then line receipts); V1 `<coding null="true"/>` |
| 9 | `financial` → `totalExtendedAmount`, `currencyCode` | `financial.*` |

Never emitted: patient, member or policy values; code values or descriptors; the evidence or approval sections;
reviewer ids. Bytes are UTF-8 without a byte-order mark, one fixed declaration, no whitespace between elements, no
comments, processing instructions, CDATA or entity declarations. Empty repeated containers are `<x></x>`.

## Source and rights register (T010)

| Source | Status |
|---|---|
| `SBN-SYNTHETIC-DUBAI-CLAIM-1` | SBN-authored synthetic fixture; `SYNTHETIC_NO_EXTERNAL_RIGHTS`; for tests only |
| Authentic eClaimLink / DHPO claim schema bundle | **NOT ESTABLISHED.** Not acquired, versioned, licensed or approved. |
| Code-system rights for outbound use | **NOT ESTABLISHED** beyond CRG's recorded decisions |
| Real provider / payer / member identifiers | **NOT ESTABLISHED.** Synthetic A2.9 bindings only (`SBN-SYNTHETIC-A94-MAP`). |

## Binding fingerprint and handoff identity

- **`sourceBindingSha256`** = SHA-256 of the UTF-8 bytes of
  `JSON.stringify(['A9-DUBAI-MAP-1/BINDINGS', provider, payer])`, each binding being
  `[role, targetType, targetId, a29RowId, sourceSystem, externalValue]`, roles in the order `PROVIDER`, `PAYER`.
  `updatedAt` is not included. It is computed only when each role has exactly one matching row.
- **`DubaiMappingIdentity`** (internal A9.5 handoff, never transmission authorization), keys in this exact order:
  `contractVersion`, `mappingTableVersion`, `submissionId`, `payloadSchemaVersion`, `payloadSha256`, `facilityId`,
  `messageFamily`, `mode`, `routeType`, `environment`, `routeCandidateContract`, `routeProfileVersionId`,
  `routeFingerprintSha256`, `schemaPackageId`, `schemaPackageSha256`, `sourceBindingSha256`, `verdict`,
  `outputSha256`, `outputByteLength`, `mappingIdentitySha256`.
- **`mappingIdentitySha256`** = SHA-256 of `JSON.stringify` of every other identity value, as an array in that order.
- **What A9.5 must do (contract only; A9.5 owns its implementation).** In its own transaction, call
  `prepareDubaiMappingOf`, require every field and `mappingIdentitySha256` to equal the accepted identity, require
  the bytes to hash to `outputSha256` with `outputByteLength`, store those exact bytes, never treat a differing
  regeneration as equivalent, and recheck release authority independently. The identity carries no bytes.
- **Determinism (R1).** The same snapshot and the same source facts give byte-identical output and identity. An edited
  binding value or a different row gives a different `sourceBindingSha256` and `mappingIdentitySha256`. No claim is
  made that repeated evaluation against mutable current records always gives the same bytes.

## Permissions and route

```
GET /api/claim-submissions/:submissionId/dubai-claim-mappings/:messageFamily/:mode/:routeType/:environment
```

- Permissions (all existing): `claimFreeze.read`, `codingRelease.read`, `facility.read`, `integrationProfile.read`,
  `external_identifier.read`. No new permission.
- A malformed submission id is 400 before any lookup. No session is 401. The organization is resolved through the
  submission (A6.7 `findFreezeOwnership`): a missing or foreign submission, or a caller who is not a member, gets the
  identical 404. A member missing any permission gets 403.
- Any query or body is 400. There is no POST, PUT, PATCH or DELETE.
- The response is the bounded result only. Output bytes never leave the process.
- The exported functions perform no authorization; their caller does.

## Snapshot and persistence

All reads of one mapping share one `withReadSnapshot` transaction (REPEATABLE READ, READ ONLY): A6.7, CRG, A6.8, A2.9
and A9.2 (`selectRouteCandidateOf` for the frozen facility). `evaluatedAt` is that transaction's timestamp.
- Every fact comes from the owner's exported reader. There is no shadow SQL over an owner table.
- Nothing is locked, written, journaled or audited.
- A database failure is a truthful operational error, never a mapping.

## Output safety

No result, error or A9.4 log line contains output or frozen bytes or XML, a patient, member or policy value, an
external identifier value, diagnosis or code text, a credential or an endpoint. Errors carry fixed messages. Failure
paths name the element, never its value. No network, HTTP-client, DNS, XML/XSD library, SOAP or FHIR module is
imported.

## Acceptance runs

**PENDING.** Two official runs of T001–T130 are made after the pull request is opened, at its exact pushed HEAD, as two
GitHub Actions jobs on fresh runners, and a third job compares their evidence (E1–E8). T113/T114 write their full
outputs to `backend-logs/a94-frontend-lint-<run>.log` and `backend-logs/a94-frontend-build-<run>.log`. T130 proves the
open pull request itself, as A9.3's T130 does. Self-merge is prohibited.

## Non-claims (T129)

- A9.4 makes no claim about any DHA, DHPO or eClaimLink schema, field, namespace, date, endpoint or SOAP method.
- `SYNTHETIC_CONFORMANT` is not regulatory conformance, registration, licence, payer receipt or permission to send.
- Three facts a real claim would need are **NOT ESTABLISHED** in the frozen source: the member / insurance card
  identifier; actual code values (only ids and CRG receipt bindings are frozen); approved regulatory provider and payer
  identifiers. Closing any of them needs a separately approved owner change, not A9.4.
- **A10-RISK-01 stays OPEN.** No connection, credential activation, claim dispatch or payer transmission is authorized.
