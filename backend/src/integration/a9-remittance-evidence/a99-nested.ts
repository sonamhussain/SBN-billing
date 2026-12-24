// A9.9 — the nested regression evidence (T120, T129; register implementation choice 7).
//
// A9.9 invokes A9.8, which nests A9.7 -> A9.6 -> A9.5 -> A9.4 -> A9.3 -> A9.2 -> A9.1 -> A8.10, and A8.10 runs two chains:
// A8.9 -> … -> A8.1 -> A7.10 -> … -> A7.1 -> A6.10 -> … -> A6.6, and CRG-01B -> (CRG-01 -> A8.3 -> …) and (A8.5 -> A8.3 ->
// …). Every suite asserts facts about its own branch, written before A9.9 existed. On this branch many of them FAIL for a
// reason that is a property of the branch and not of their owner: another branch name or HEAD, a path outside their
// allowlist, the one approved A9.9 migration, the two approved A9.9 tables, the A9.9 module, its contract literals and
// vocabulary (the word "remittance", fixed by the package, which some earlier scans look for), an acceptance harness staging
// synthetic evidence through A9.7's own internal call, and (for the suites written before A9.5–A9.8 were merged) the
// approved migrations and tables of those packages, now on main. Each such failure propagates upward as a failure of every
// suite that nests it.
//
// This module is A9.8's own (a98-nested.ts, unchanged) with A9.8 placed as the top level: A9.8's written branch-only
// checks added to the rules, the checks that meet the word "remittance" for the first time, and A9.9's own facts. It reads
// every original FAIL line of every level, verbatim, places each in the written rule of its own suite and check (RULES
// below), and re-proves the cause the rule names against THIS branch, from the facts the harness computes itself
// (NestedFacts). A line whose suite and check have no rule is UNCATEGORIZED, and a categorized line whose cause cannot be
// re-proved is UNPROVED; either fails T120 and T129. Nothing is removed, renamed or marked as passing: the FAIL lines stay
// FAIL in the evidence log, each with its category and the result of its re-proof.
//
// Pure: no database, no git, no network. The harness supplies the facts; an offline replay of a downloaded run can
// supply the same facts from the same commit.

export type Category = 'BRANCH' | 'HEAD' | 'SCOPE' | 'AGGREGATE'
export type ProofKind =
  | 'gate'
  | 'head'
  | 'pr'
  | 'diff'
  | 'paths'
  | 'migration'
  | 'tables'
  | 'dirs'
  | 'models'
  | 'contract'
  | 'vocab'
  | 'script'
  | 'route-readers'
  | 'new-module'
  | 'harness-dir'
  | 'crg-v1'
  | 'crg-patterns'
  | 'merged-package'
  | 'permission-scan' | 'app-lines' | 'staging-caller'
  | 'fk-truncate'
  | 'owner-clause'
  | 'aggregate'
export type Rule = { category: Category; proofs: ProofKind[]; pattern: RegExp | null }
export type NestedEntry = {
  line: string
  outer: string
  tags: string[]
  full: string[]
  id: string
  detail: string
  // The parent cut the line before its verdict (each parent keeps 300 characters of a nested line).
  cut: boolean
  rule: Rule | null
}

// What each proof kind re-proves on this branch (written into the evidence log).
export const PROOF_TEXT: Record<ProofKind, string> = {
  gate: "BRANCH: the line names this branch (or a cut prefix of it) and every commit it names is an ancestor of HEAD; the historical start gate names another package's branch",
  head: 'HEAD: this run is at the exact pushed HEAD from start to end on a tree clean at the start; every HEAD or tracking value the line names is this branch\'s, and a stated FAIL count equals the FAIL lines of its level',
  pr: "HEAD: the historical package's pull request was merged (its merge is on main and an ancestor of HEAD); a lookup for its branch finds no open pull request, or the API did not answer, and nothing is claimed",
  diff: 'SCOPE: every path the line lists is a changed path of this branch (the last may be cut), and every changed path is on the A9.9 allowlist (T008)',
  paths: 'SCOPE: the changed paths matching the check\'s own pattern exist and are all A9.9 allowlist paths',
  migration: "SCOPE: the migrations are exactly main's plus the one approved A9.9 migration, main's files are byte-identical at HEAD and every applied checksum equals its committed file (T007); a migration the line names is main's or A9.9's",
  tables: "SCOPE: the only tables outside main's migrations are the two approved A9.9 tables (T007); a table the line names is an approved A9.9 table or one of the approved A9.5–A9.8 tables now on main (merged as aa8aed8, 6d26b8b, f957c24 and 25db79d); the check's own table pattern, where it has one, matches among the tables added since the A9.4 merge only those ten",
  dirs: "SCOPE: the module directories matching the check's own pattern that were added after the A9.4 merge are only the approved A9.5–A9.8 module directories (on main) and A9.9's own, and this branch adds no other module directory matching it",
  models: 'SCOPE: schema.prisma differs from main by exactly the two A9.9 models, added, plus their back-relation fields, with nothing removed',
  contract: "SCOPE: every contract and version literal of main is unchanged at HEAD, and the only ones added are A9.9's own (REMIT_CONTRACT, HANDOFF_CONTRACT, FIXTURE_CONTRACT and the reason UNKNOWN_FIXTURE_VERSION)",
  vocab: "SCOPE: every contract literal, error code, permission and audit action of main is unchanged; the only additions are A9.9's own (two permissions, three error codes and one audit action); app.ts gains only A9.9's import and mounts; migrations as for 'migration'",
  script: "SCOPE: package.json adds exactly A9.9's script and changes only test:unit; the line's own script value is main's",
  'route-readers': "SCOPE: the A9.2 files are main's, and the production importers of the A9.2 service are exactly the A9.2 route and the approved consumers (A9.3 service, A9.4 and A9.5 owner readers, A9.6 service); A9.9 adds none",
  'new-module': "SCOPE: the only new module directory is A9.9's, every changed path is on the A9.9 allowlist and no A9.1–A9.9 owner file changed",
  'harness-dir': 'SCOPE: every changed integration path is inside the A9.9 harness directory; no earlier suite changed',
  'crg-v1': 'BRANCH: the CRG-01 register still states FINAL v2.0 supersedes v1.0, no v1 table exists and the module holds no v1 term',
  'crg-patterns': "SCOPE: for each of the four bundled A7 patterns CRG-G08 reviews, the live tables it matches among the tables added since the A9.4 merge are only the approved A9.5–A9.8 and A9.9 tables",
  'merged-package': "BRANCH: the historical package's own register and migration were added on its own branch, which is merged on main and an ancestor of HEAD, and both are byte-identical at HEAD; on this branch they are main's, so a commit adding them is absent by design",
  'permission-scan': "SCOPE: every permission of main is unchanged, and the codes the check's own pattern finds among all permissions are exactly A9.9's two approved ones, whose name the package fixes",
  'app-lines': "SCOPE: the module the check reads is byte-identical to main and the line states 0 matches in it; app.ts loses no line and gains only A9.9's import and mounts, none of which matches the check's own pattern of that package's lines",
  'staging-caller': "SCOPE: A9.7's module is byte-identical to main; outside its service and its own harness the only code naming its internal staging function is the A9.8 acceptance harness (byte-identical to main) and the A9.9 acceptance harness, which stage the synthetic evidence their checks read; no production file, route or job calls it",
  'fk-truncate': "SCOPE: TRUNCATE of the A9.5 tables is still refused; where it is refused by PostgreSQL's foreign-key rule (0A000) instead of the A9.5 guard (23001 naming its own table), the only tables holding a foreign key into the A9.5 tables are the approved A9.6 tables (on main), and every foreign key into the A9.6 tables is A9.7's or A9.8's (on main) or A9.9's own (catalog)",
  'owner-clause': "SCOPE: every path the line lists is a changed A9.9 allowlist path, and every other clause (the last may be cut) names an earlier owner change that is on main: that owner's directory is byte-identical at HEAD and main and still holds the export the clause names; a line its parents cut inside 'changed: ' is judged on the same facts",
  aggregate: 'AGGREGATE: every nested failure the line names (or, where it names none, every failure below it) is itself categorized and re-proved here',
}

// One rule per suite and check: '<CATEGORY> <proof>[+<proof>…]': '<ids>'. A check that is not listed here is not a
// documented branch or scope item of its suite.
const RULE_SPEC: Record<string, Record<string, string>> = {
  // A9.8's own branch, HEAD, scope and aggregate checks on this branch: T004 the A9.9 module, T005 its register's first
  // commit, T006/T125/T127 its branch and HEAD, T007 the A9.9 tables in the working database, T008 the A9.9 paths outside
  // its allowlist, T089 the A9.9 lines in app.ts, T119/T126/T129 the nested failures it cannot re-prove against its own facts (re-proved here against
  // A9.9's) and, in T126, the contract registry, T130 its PR.
  'A9.8': { 'SCOPE new-module': 'T004', 'BRANCH merged-package': 'T005', 'HEAD head': 'T006 T125 T127', 'SCOPE migration+tables': 'T007', 'SCOPE diff': 'T008', 'SCOPE app-lines': 'T089', 'AGGREGATE aggregate': 'T119 T129', 'AGGREGATE aggregate+contract': 'T126', 'HEAD pr': 'T130' },
  // A9.7's own: T005 its register's first commit, T006/T123/T128 its branch and HEAD, T007 the A9.8 and A9.9 tables in the
  // working database, T009 the A9.9 paths outside its allowlist, T010 the A9.9 module, T020/T089 the later harnesses
  // staging synthetic evidence through its internal call, T095/T100 the A9.8 tables it states do not exist yet, T124/T126
  // the nested failures it cannot re-prove against its own facts, T130 its PR.
  'A9.7': { 'BRANCH merged-package': 'T005', 'HEAD head': 'T006 T123 T128', 'SCOPE migration+tables': 'T007', 'SCOPE diff': 'T009', 'SCOPE new-module': 'T010', 'SCOPE staging-caller': 'T020 T089', 'SCOPE tables': 'T095 T100', 'AGGREGATE aggregate': 'T124 T126', 'HEAD pr': 'T130' },
  // A9.6's own branch, HEAD, scope and aggregate checks, as they fail on this branch (the A9.6 suite run on it by hand,
  // working run 50304241160 at 76e1248): T005 its register's first commit, T006/T123/T128 its branch and HEAD, T007 the
  // later tables in the working database, T010 the later paths outside its allowlist, T124/T126 the nested failures it
  // cannot re-prove against its own facts (re-proved here against A9.9's), T130 its PR.
  'A9.6': { 'BRANCH merged-package': 'T005', 'HEAD head': 'T006 T123 T128', 'SCOPE migration+tables': 'T007', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T124 T126', 'HEAD pr': 'T130' },
  'A9.5': { 'BRANCH merged-package': 'T005', 'SCOPE diff': 'T007', 'SCOPE migration+tables': 'T008', 'SCOPE new-module': 'T010', 'SCOPE fk-truncate': 'T069', 'AGGREGATE aggregate': 'T124 T125', 'HEAD head': 'T127 T128', 'HEAD pr': 'T130' },
  'A9.4': { 'BRANCH gate': 'T006', 'SCOPE diff': 'T007', 'SCOPE contract': 'T008', 'SCOPE migration+tables': 'T009', 'SCOPE tables': 'T086 T105 T106 T128', 'SCOPE migration': 'T115', 'AGGREGATE aggregate': 'T116 T117 T118 T119 T125', 'HEAD head': 'T122 T123', 'HEAD pr': 'T130' },
  'A9.3': { 'BRANCH gate': 'T004', 'SCOPE diff': 'T007', 'SCOPE migration+tables': 'T008', 'SCOPE new-module': 'T010', 'SCOPE tables': 'T097 T113 T114 T115 T116 T117', 'AGGREGATE aggregate': 'T118 T119 T120 T129', 'SCOPE migration': 'T123', 'HEAD head': 'T126 T127', 'HEAD pr': 'T130' },
  'A9.2': { 'HEAD head': 'T003 T123 T124', 'BRANCH gate': 'T004', 'SCOPE diff': 'T007 T010', 'SCOPE migration+tables': 'T008', 'SCOPE script': 'T009', 'SCOPE route-readers': 'T031', 'SCOPE tables': 'T081 T082 T083 T084 T085 T086 T087 T088 T089', 'SCOPE paths': 'T105 T106 T109', 'SCOPE migration': 'T115', 'AGGREGATE aggregate': 'T117 T118 T119 T127' },
  'A9.1': { 'BRANCH gate': 'T005', 'SCOPE diff': 'T007', 'SCOPE migration': 'T008', 'SCOPE tables': 'T081 T082 T083 T084 T085 T086 T087 T088 T089 T098 T099', 'SCOPE tables+paths': 'T100', 'AGGREGATE aggregate': 'T101 T102 T103 T104 T105 T106 T107 T108 T109 T110 T125', 'SCOPE vocab': 'T121', 'HEAD head': 'T122 T124' },
  'A8.10': { 'BRANCH gate': 'T008', 'SCOPE diff': 'T009', 'SCOPE vocab': 'T010', 'SCOPE migration': 'T071', 'AGGREGATE aggregate': 'T101 T102 T103 T104 T105 T106 T107 T108 T109 T110 T111 T112 T113 T114 T124', 'HEAD head': 'T125 T126', 'HEAD head+diff+migration': 'T128' },
  'A8.9': { 'BRANCH gate': 'T001', 'HEAD head': 'T005 T125 T126', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T101 T102 T103 T104 T105 T106 T107 T108 T109 T128', 'SCOPE head+harness-dir': 'T127' },
  'A8.8': { 'BRANCH gate': 'T001', 'HEAD head': 'T005 T128 T129', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T111 T112 T113 T114 T115 T116 T117 T118 T119 T120' },
  'A8.7': { 'BRANCH gate': 'T001', 'HEAD head': 'T004 T128 T129', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T111 T112 T113 T114 T115 T116 T117 T118 T119 T120' },
  'A8.6': { 'BRANCH gate': 'T001 T003', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T101 T103 T104 T105 T106 T107 T108 T109 T110', 'HEAD head': 'T127 T129' },
  'A8.5': { 'BRANCH gate': 'T001 T003', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T101 T102 T103 T104 T105 T106 T107 T108 T109 T110', 'HEAD head': 'T127 T129' },
  'A8.3': { 'BRANCH gate': 'T001', 'HEAD head': 'T002 T130', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T111 T112 T113 T114 T115 T116 T117 T118 T119' },
  'A8.2': { 'BRANCH gate': 'T001', 'HEAD head': 'T002 T130', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T111 T112 T113 T114 T115 T116 T117 T118 T119 T120' },
  'A8.1': { 'BRANCH gate': 'T001', 'HEAD head': 'T002 T130', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T101 T102 T103 T104 T105 T106 T107 T108 T109 T110' },
  'A7.10': { 'BRANCH gate': 'T001', 'HEAD head': 'T002 T122 T123 T130', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T101 T102 T103 T104 T105 T106 T107 T108 T109 T110 T111 T120' },
  'A7.9': { 'BRANCH gate': 'T001', 'HEAD head': 'T002 T130', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T111 T112 T113 T114 T115 T116 T117 T118 T119 T120' },
  'A7.8': { 'BRANCH gate': 'T001', 'HEAD head': 'T002 T130', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T111 T112 T113 T114 T115 T116 T117 T118 T119 T120' },
  'A7.7': { 'BRANCH gate': 'T001', 'HEAD head': 'T002 T122 T130', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T101 T102 T103 T104 T105 T106 T107 T108 T109 T110', 'HEAD head+diff': 'T125', 'SCOPE tables': 'T129' },
  'A7.6': { 'BRANCH gate': 'T001', 'HEAD head': 'T002 T130', 'SCOPE diff': 'T010', 'SCOPE tables': 'T097', 'AGGREGATE aggregate': 'T111 T112 T113 T114 T115 T116 T117 T119 T120' },
  'A7.5': { 'BRANCH gate': 'T001', 'HEAD head': 'T002 T130', 'SCOPE migration': 'T004', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T111 T112 T113 T114 T115 T116 T118 T119 T120' },
  'A7.4': { 'BRANCH gate': 'T001', 'HEAD head': 'T002 T130', 'SCOPE migration': 'T004', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T111 T112 T113 T114 T115 T117 T118 T119 T120' },
  'A7.3': { 'BRANCH gate': 'T001', 'SCOPE migration': 'T004', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T111 T112 T113 T114 T115 T116 T117 T119 T120', 'HEAD head': 'T130' },
  'A7.2': { 'BRANCH gate': 'T001', 'SCOPE migration': 'T004', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T111 T112 T113 T114 T115 T116 T119 T120', 'HEAD head': 'T130' },
  'A7.1': { 'BRANCH gate': 'T001', 'SCOPE migration': 'T004', 'SCOPE diff': 'T010', 'SCOPE tables': 'T102', 'AGGREGATE aggregate': 'T111 T112 T113 T114 T115 T116 T120', 'HEAD head': 'T130' },
  'A6.10': { 'BRANCH gate': 'T001', 'SCOPE migration+diff': 'T004', 'SCOPE vocab': 'T007', 'SCOPE diff': 'T010', 'AGGREGATE aggregate': 'T111 T112 T113 T114 T115 T116 T117 T120', 'HEAD head': 'T130' },
  'A6.9': { 'BRANCH gate': 'T001', 'SCOPE migration': 'T004', 'SCOPE diff': 'T010', 'SCOPE vocab': 'T007', 'SCOPE tables': 'T099', 'AGGREGATE aggregate': 'T111 T112 T113 T114 T115 T116 T119 T120', 'HEAD head': 'T130' },
  'A6.8': { 'BRANCH gate': 'T001', 'SCOPE migration': 'T004', 'SCOPE diff': 'T010', 'SCOPE vocab': 'T007', 'SCOPE tables': 'T109', 'AGGREGATE aggregate': 'T111 T112 T113 T114 T115 T119 T120', 'HEAD head': 'T130' },
  'A6.7': { 'BRANCH gate': 'T001', 'SCOPE migration': 'T004', 'SCOPE diff': 'T010', 'SCOPE vocab': 'T007', 'SCOPE models': 'T105', 'SCOPE dirs': 'T107', 'SCOPE tables': 'T109', 'AGGREGATE aggregate': 'T111 T112 T113 T114 T118 T120', 'HEAD head': 'T130' },
  'A6.6': { 'BRANCH gate': 'T001', 'SCOPE migration+diff': 'T004', 'SCOPE migration': 'T006 T009', 'SCOPE diff': 'T010', 'SCOPE vocab': 'T007', 'SCOPE tables': 'T081', 'AGGREGATE aggregate': 'T111 T112 T113', 'HEAD head': 'T120' },
  // A6.5 is nested by A6.6 T111, which documents T001, T004, T009, T010 and T120 itself; T081 fails since A9.6, whose
  // two tables are the first to match its 'transport' pattern. Every A6.5 FAIL line is re-proved here all the same.
  'A6.5': { 'BRANCH gate': 'T001', 'SCOPE migration+tables': 'T004', 'SCOPE owner-clause': 'T009', 'SCOPE diff': 'T010', 'SCOPE vocab': 'T007', 'SCOPE tables': 'T081', 'AGGREGATE aggregate': 'T111 T112', 'HEAD head': 'T120' },
  // A6.4 and A6.3 T007 look for the word "remittance" in every permission code; A9.9's two approved codes are the first to
  // carry it. A6.5 and A6.4 document only the failures of their own time, so the new one propagates through A6.5 T111/T112
  // and the A6.4 and A6.3 regression checks of every suite above it.
  'A6.4': { 'BRANCH gate': 'T001', 'SCOPE migration+tables': 'T004', 'SCOPE permission-scan': 'T007', 'SCOPE diff': 'T009 T010', 'AGGREGATE aggregate': 'T111', 'HEAD head': 'T120' },
  'A6.3': { 'BRANCH gate': 'T001', 'SCOPE migration+tables': 'T004', 'SCOPE permission-scan': 'T007', 'SCOPE diff': 'T010', 'HEAD head': 'T100' },
  'CRG-01B': { 'SCOPE harness-dir': 'B-G06', 'AGGREGATE aggregate': 'CRG-123 CRG-124 CRG-125', 'HEAD head+migration': 'CRG-127', 'BRANCH gate': 'CRGB-G01', 'SCOPE diff': 'CRGB-G05' },
  'CRG-01': { 'BRANCH crg-v1': 'CRG-001', 'BRANCH gate': 'CRG-002', 'SCOPE diff': 'CRG-003', 'HEAD head': 'CRG-121', 'AGGREGATE aggregate': 'CRG-123 CRG-124 CRG-125', 'HEAD head+diff+migration': 'CRG-127', 'SCOPE crg-patterns': 'CRG-G08' },
}

// Each check's own pattern, copied from its committed harness at main (case-insensitive, as the originals are).
const PATTERN_SPEC: Record<string, string> = {
  'A9.7 T095': 'a9_8|claims_exchange_\\w*(resolution|reconcil|outcome|result)',
  'A9.7 T100': 'a9_8|claims_exchange_\\w*(resolution|reconcil|outcome|result)',
  'A9.4 T086': 'outbox|queue|job|message|transmission|retry|dispatch',
  'A9.4 T105': 'outbox|queue|job|message|transmission|retry|dispatch',
  'A9.4 T128': 'outbox|queue|job|message|transmission|retry|dispatch',
  'A9.4 T106': 'remittance|payment_advice|settlement',
  'A9.3 T097': 'outbox|queue|job|message|transmission',
  'A9.2 T105': 'outbox|enqueue',
  'A9.2 T109': 'remittance|remit\\b|\\bera\\b|payment',
  'A9.2 T106': 'worker|cron|\\bqueue\\b|setInterval|transport(?!Authorized|_GATE_NOT_ESTABLISHED)',
  // One pattern for both readings of the check: its paths ('drg|grouper|remittance|payment') and tables ('drg|remit|payment').
  'A9.1 T100': 'drg|grouper|remit|payment',
  'A7.7 T129': 'payment|remittance|ledger|receivable|balance|settle|adjudicat',
  'A7.6 T097': 'adjudicat|remittance|denial|allowed',
  'A7.1 T102': 'revenue|remittance|payment|receivable|adjudicat|denial|settlement|posting|ledger|outbox|queue|transmission|acknowledg',
  'A6.9 T099': 'correction|successor|supersed|resubmi|outbox|queue|job|transmission|acknowledg|remittance',
  'A6.8 T109': 'outbox|queue|job|transmission|acknowledg|remittance|successor|supersed|correction',
  'A6.7 T107': 'lifecycle|transport|outbox|remittance|dhpo|eclaimlink|adapter',
  'A6.7 T109': 'outbox|queue|job|transmission|acknowledg|remittance|submission_event',
  'A6.6 T081': 'payload|submission|canonical|evidence_package|transport|outbox',
  'A6.5 T081': 'submission|evidence_package|claim_snapshot|claim_payload|transport',
  'A6.4 T007': '(approve|approval|submit|transmit|signOff|patientShare|claimPayload|claimSubmission|remittance)',
  'A6.3 T007': '(approve|submit|transmit|patientShare|claimPayload|claimSubmission|remittance)',
  'A9.8 T089': 'claims-exchange-reconciliation\\/reconciliation\\.route\\.ts|reconciliation(Attempt|Case|Queue)Router',
}

export const RULES: Record<string, Record<string, Rule>> = (() => {
  const rules: Record<string, Record<string, Rule>> = {}
  for (const [tag, spec] of Object.entries(RULE_SPEC)) {
    rules[tag] = {}
    for (const [kind, ids] of Object.entries(spec)) {
      const [category, proofs] = kind.split(' ')
      for (const id of ids.split(' ')) {
        if (rules[tag][id]) throw new Error(`a99-nested: ${tag} ${id} has two rules`)
        const pattern = PATTERN_SPEC[`${tag} ${id}`]
        rules[tag][id] = { category: category as Category, proofs: proofs.split('+') as ProofKind[], pattern: pattern ? new RegExp(pattern, 'i') : null }
      }
    }
  }
  for (const key of Object.keys(PATTERN_SPEC)) {
    const [tag, id] = key.split(' ')
    if (!rules[tag]?.[id]) throw new Error(`a99-nested: pattern for ${key} has no rule`)
  }
  return rules
})()

// The suite each suite nests directly, for "cause not proven for: <ids>" (ids of the level below).
export const CHILD: Record<string, string> = {
  'A9.8': 'A9.7', 'A9.7': 'A9.6', 'A9.6': 'A9.5', 'A9.5': 'A9.4', 'A9.4': 'A9.3', 'A9.3': 'A9.2', 'A9.2': 'A9.1', 'A9.1': 'A8.10', 'A8.9': 'A8.8', 'A8.8': 'A8.7', 'A8.7': 'A8.6', 'A8.6': 'A8.5', 'A8.5': 'A8.3', 'A8.3': 'A8.2',
  'A8.2': 'A8.1', 'A8.1': 'A7.10', 'A7.10': 'A7.9', 'A7.9': 'A7.8', 'A7.8': 'A7.7', 'A7.7': 'A7.6', 'A7.6': 'A7.5', 'A7.5': 'A7.4', 'A7.4': 'A7.3', 'A7.3': 'A7.2',
  'A7.2': 'A7.1', 'A7.1': 'A6.10', 'A6.10': 'A6.9', 'A6.9': 'A6.8', 'A6.8': 'A6.7', 'A6.7': 'A6.6', 'A6.6': 'A6.5', 'A6.5': 'A6.4', 'A6.4': 'A6.3', 'CRG-01': 'A8.3',
}

const LINE = /^\[([^\]]+)\]((?: +(?:nested: )?\[[^\]]+\])*) +(T\d{3}|[A-Z]+-[A-Z0-9-]*\d) (.*)$/

// Every FAIL line of the suite `outer` in one log, with its nesting. topOnly keeps the suite's own lines (no nesting).
// prefix: the suites above `outer` in the chain this log belongs to (A9.8 first), so that every entry carries its full path.
export function entriesOf(text: string, outer: string, topOnly: boolean, prefix: string[] = []): NestedEntry[] {
  const entries: NestedEntry[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(LINE)
    if (!m || m[1] !== outer) continue
    const tags = [...m[2].matchAll(/\[([^\]]+)\]/g)].map((t) => t[1])
    if (topOnly && tags.length > 0) continue
    const rest = m[4]
    const verdict = rest.match(/ \.{3,} (PASS|FAIL|N\/A)(?: {1,2}- (.*))?$/)
    if (verdict && verdict[1] !== 'FAIL') continue
    if (!verdict && tags.length === 0) continue
    // A nested line the parent cut before its verdict or right after it (every parent keeps 300 characters of a nested
    // line, and prints only nested FAIL lines). Its detail is lost; it is proved through the same check of the same
    // suite printed in full in another chain.
    const cut = verdict === null || (tags.length > 0 && (verdict[2] ?? '').trim() === '')
    const last = tags.length ? tags[tags.length - 1] : outer
    entries.push({ line, outer, tags, full: [...prefix, outer, ...tags], id: m[3], detail: verdict?.[2] ?? '', cut, rule: RULES[last]?.[m[3]] ?? null })
  }
  return entries
}

// The A9.9 facts every proof is judged against, all computed by the harness on this branch.
export type NestedFacts = {
  branch: string
  headNow: string
  atThisHead: boolean
  cleanAtStart: boolean
  isAncestor: (sha: string) => boolean
  mergedOnMain: (branch: string) => boolean
  changedPaths: string[]
  outOfScope: string[]
  ownPath: (path: string) => boolean
  mainMigrationNames: string[]
  ownMigrationName: string
  migrationsAdditive: boolean
  ownTables: string[]
  // The approved tables added since the A9.4 merge: A9.5's to A9.8's (now on main) and A9.9's own.
  knownTables: string[]
  offMainTables: string[]
  offMainMatching: (pattern: RegExp) => string[]
  laterMatching: (pattern: RegExp) => string[]
  moduleDirsAdded: (pattern: RegExp) => string[]
  // Module directories matching a pattern that did not exist at the A9.4 merge, and the approved ones among them.
  laterModuleDirs: (pattern: RegExp) => string[]
  approvedModuleDirs: string[]
  ownModuleDir: string
  modelsAdditive: boolean
  contractOk: boolean
  vocabOk: boolean
  scriptOk: (detail: string) => boolean
  routeReadersOk: boolean
  newModuleOk: (detail: string) => boolean
  harnessDirOk: boolean
  crgV1Ok: boolean
  crgPatternsOk: boolean
  mergedPackageOk: (tag: string) => boolean
  // Tables (other than the A9.5 tables themselves) holding a foreign key into an A9.5 table, read from the live catalog,
  // and the approved tables that may (A9.6's, on main).
  referencingPrior: string[]
  priorReferencers: string[]
  // Tables (other than the A9.6 tables themselves) holding a foreign key into an A9.6 table, and the approved tables on
  // main that may (A9.7's and A9.8's).
  referencingTransport: string[]
  transportReferencers: string[]
  // Every permission code at HEAD matching a pattern equals A9.9's own (none of main's does), and main's are unchanged.
  permissionScanOk: (pattern: RegExp) => boolean
  // app.ts gains only A9.9's lines, none of them matching a pattern, and an owner directory is main's.
  appLinesOk: (pattern: RegExp, tag: string) => boolean
  // The only code naming A9.7's internal staging function beside A9.7 itself is A9.8's harness (main's) and this package's.
  stagingCallersOk: boolean
  // An earlier owner's directory is byte-identical at HEAD and main and its file still holds the named export.
  ownerOnMain: (dir: string, file: string, exportName: string) => boolean
}

const listAfter = (text: string, label: RegExp) => ((text.match(label) ?? ['', ''])[1] ?? '').split(/[,;] /).map((s) => s.trim().replace(/[,;.]$/, '')).filter(Boolean)
// Commit ids a line names (a printed log digest, 'SHA-256 <hex>…' or 64 hex, is not a commit).
const hexTokens = (text: string) => [...text.replace(/SHA-256 [0-9a-f]+…?/g, '').replace(/\b[0-9a-f]{64}\b/g, '').matchAll(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g)].map((m) => m[0])
const keyOf = (e: { full: string[] }) => e.full.join('>')
const startsWith = (a: string[], b: string[]) => b.length <= a.length && b.every((x, i) => a[i] === x)

export function createProver(all: NestedEntry[], f: NestedFacts) {
  const memo = new Map<NestedEntry, boolean | 'pending'>()
  const tracking = `${f.branch}...origin/${f.branch}`
  // A value the line names about the branch or tracking state, complete or cut at the end of the line.
  const branchNamed = (d: string) => {
    const name = d.match(/^branch (\S+?)(?:[;,]|$)/)?.[1] ?? d.match(/ branch (feature\/[\w.-]+)/)?.[1]
    return name === undefined || name === f.branch || (f.branch.startsWith(name) && d.trimEnd().endsWith(name))
  }
  const trackingNamed = (d: string) => {
    if (!d.includes('## ')) return true
    const segment = (d.split('## ')[1] ?? '').split(';')[0].trim()
    return segment === tracking || (tracking.startsWith(segment) && d.trimEnd().endsWith(segment))
  }
  const failsAtKey = (e: NestedEntry) => all.filter((x) => keyOf(x) === keyOf(e)).length
  const tablesNamedOk = (d: string) => {
    const named = [
      ...listAfter(d, /(?:EXTRA|unmapped tables): ([^;—]*)/),
      ...[...d.matchAll(/\bclaims_exchange_(?:outbox|transport|inbound|reconciliation|remittance)_\w*/g)].map((m) => m[0]),
    ]
    return named.every((t, i) => f.knownTables.includes(t) || ((i === named.length - 1 || d.trimEnd().endsWith(t)) && f.knownTables.some((known) => known.startsWith(t))))
  }
  const pathsListed = (d: string) => listAfter(d, /^(?:unexpected|changed|outside §9|outside the allowlist|owner paths changed): (.*)$/)
  const pathsInScope = (paths: string[], d: string) =>
    paths.every((p, i) => f.changedPaths.includes(p) || p === 'schema.prisma' || ((i === paths.length - 1 || d.trimEnd().endsWith(p)) && f.changedPaths.some((c) => c.startsWith(p))))

  const one = (e: NestedEntry, kind: ProofKind): boolean => {
    const d = e.detail
    switch (kind) {
      case 'gate':
        return branchNamed(d) && trackingNamed(d) && hexTokens(d).every((sha) => f.isAncestor(sha))
      case 'head': {
        if (!(f.atThisHead && f.cleanAtStart && branchNamed(d) && trackingNamed(d))) return false
        const shas = hexTokens(d).every((sha) => f.headNow.startsWith(sha) || f.isAncestor(sha))
        const counted = d.match(/^(\d+) of the 129 checks before this one PASS, (\d+) FAIL/) ?? d.match(/^(\d+)\/129 checks before this one PASS/)
        const countOk = !counted || 129 - Number(counted[1]) === failsAtKey(e) - 1
        return shas && countOk
      }
      case 'pr': {
        const branch = Object.entries(PR_BRANCH).find(([tag]) => tag === e.full[e.full.length - 1])?.[1] ?? ''
        return f.atThisHead && branch !== '' && f.mergedOnMain(branch) && /^PR submission (PENDING|NOT VERIFIED)\b/.test(d) && (!/^PR submission PENDING/.test(d) || d.includes(`from ${branch};`))
      }
      case 'diff':
        return f.outOfScope.length === 0 && pathsInScope(pathsListed(d), d)
      case 'paths': {
        const hits = e.rule?.pattern ? f.changedPaths.filter((p) => e.rule?.pattern?.test(p)) : []
        return hits.length > 0 && hits.every((p) => f.ownPath(p)) && f.outOfScope.length === 0
      }
      case 'migration': {
        const named = [...d.matchAll(/\b(\d{14}_[a-z0-9_]+)/g)].map((m) => m[1])
        return f.migrationsAdditive && named.every((n, i) => f.mainMigrationNames.includes(n) || n === f.ownMigrationName || ((i === named.length - 1 || d.trimEnd().endsWith(n)) && [...f.mainMigrationNames, f.ownMigrationName].some((m) => m.startsWith(n))))
      }
      case 'tables': {
        if (!(f.offMainTables.length === f.ownTables.length && f.ownTables.every((t) => f.offMainTables.includes(t)) && tablesNamedOk(d))) return false
        if (!e.rule?.pattern) return true
        const hits = f.laterMatching(e.rule.pattern)
        return hits.length > 0 && hits.every((t) => f.knownTables.includes(t))
      }
      case 'dirs': {
        if (!e.rule?.pattern) return false
        const later = f.laterModuleDirs(e.rule.pattern)
        return later.length > 0 && later.every((d) => f.approvedModuleDirs.includes(d)) && f.moduleDirsAdded(e.rule.pattern).every((d) => d === f.ownModuleDir)
      }
      case 'models':
        return f.modelsAdditive
      case 'contract':
        return f.contractOk
      case 'vocab':
        return f.vocabOk && f.contractOk && f.migrationsAdditive && f.outOfScope.length === 0 && pathsInScope(pathsListed(d), d)
      case 'script':
        return f.scriptOk(d)
      case 'route-readers':
        return f.routeReadersOk
      case 'new-module':
        return f.newModuleOk(d)
      case 'harness-dir':
        return f.harnessDirOk
      case 'crg-v1':
        return f.crgV1Ok
      case 'crg-patterns':
        return f.crgPatternsOk
      case 'merged-package':
        return f.mergedPackageOk(e.full[e.full.length - 1])
      case 'permission-scan':
        return e.rule?.pattern != null && f.permissionScanOk(e.rule.pattern)
      case 'app-lines':
        return e.rule?.pattern != null && /\(0 matches\)/.test(d) && f.appLinesOk(e.rule.pattern, e.full[e.full.length - 1])
      case 'staging-caller':
        return f.stagingCallersOk
      case 'fk-truncate': {
        const parts = (d.match(/\(([^()]*)\)?\s*$/)?.[1] ?? '').split(' | ').map((x) => x.trim()).filter(Boolean)
        const byGuard = (x: string) => /^23001 claims_exchange_outbox_/.test(x)
        const byForeignKey = (x: string) => /^0A000 cannot truncate a table referenced/.test(x)
        return /^TRUNCATE of the events/.test(d) && parts.length === 3 && parts.every((x) => byGuard(x) || byForeignKey(x)) && parts.some(byForeignKey) &&
          f.referencingPrior.length > 0 && f.referencingPrior.every((t) => f.priorReferencers.includes(t)) && f.referencingTransport.every((t) => f.ownTables.includes(t) || f.transportReferencers.includes(t))
      }
      case 'owner-clause': {
        // Judged on what the line shows, like 'diff': a line its parents cut inside 'changed: ' shows no path, and its
        // last clause may be cut. Every owner clause this rule knows must hold on this branch whatever the line shows.
        const [first, ...clauses] = d.split('; ')
        const paths = listAfter(first, /^changed: (.*)$/)
        const pathsOk = (d.length < 'changed: '.length && 'changed: '.startsWith(d)) || (paths.length > 0 && pathsInScope(paths, first))
        const clausesOk = clauses.every((c, i) => OWNER_CLAUSES[c.trim()] !== undefined || (i === clauses.length - 1 && Object.keys(OWNER_CLAUSES).some((k) => k.startsWith(c.trim()))))
        return f.outOfScope.length === 0 && pathsOk && clausesOk && Object.values(OWNER_CLAUSES).every((o) => f.ownerOnMain(o.dir, o.file, o.exportName))
      }
      case 'aggregate':
        return aggregate(e)
    }
  }

  // The nested failures an aggregate line names: "<suite> <id> (…) FAIL" mentions (a range "T101–T107" counts each id),
  // and the lists after "undocumented <suite> failures:", "cause not proven for:", "not a documented branch-only item
  // of its level:" and "undocumented: Checkpoint A …; A8.5 …". A mention followed by PASS names a passing check.
  type Ref = { key: string | null; tag: string; id: string; last: boolean; optional?: boolean }
  const named = (e: NestedEntry): Ref[] => {
    const d = e.detail
    const own = e.full[e.full.length - 1]
    const listed = d.match(/^(?:not a documented branch-only item of its level|cause not re-proved on this branch): (.*)$/)
    if (listed) {
      // A parent that cut its list (A9.7 T126 keeps 400 characters) may end it on the separator: the last item is then
      // complete and the trailing comma is the cut, not part of the id.
      const items = listed[1].replace(/,\s*$/, '').split(', ')
      return items.map((item, i) => {
        const [key, id = ''] = item.split(' ')
        return { key, tag: key.split('>').pop() ?? key, id, last: i === items.length - 1 }
      })
    }
    const refs: Ref[] = []
    let tag = d.match(/^undocumented (\S+) failures: /)?.[1] ?? CHILD[own] ?? ''
    const listAll = /^(undocumented \S+ failures|cause not proven for): /.test(d)
    // A parenthesis describes a check ("A8.10 T101 (A8.9 T001–T130, …) FAIL"); it names no failing item itself.
    const text = d.replace(/\([^()]*\)/g, '')
    // Items and verdicts in order. A run of items is closed by the next verdict: a single verdict applies to each item of
    // the run, and a list "FAIL/FAIL/PASS" of the same length applies item by item.
    const token = /(?:\b(A\d+\.\d+|CRG-01B|CRG-01|Checkpoint A)\s+)?\b(T\d{3}|CRG-\d{3}|CRG-G\d{2}|CRGB-G\d{2}|B-G\d{2})(?:–T(\d{3}))?|\b((?:PASS|FAIL|N\/A)(?:\/(?:PASS|FAIL|N\/A))*)\b/g
    let run: { tag: string; id: string }[] = []
    for (const m of text.matchAll(token)) {
      if (m[4]) {
        const verdicts = m[4].split('/')
        run.forEach((item, i) => {
          const verdict = verdicts.length === run.length ? verdicts[i] : verdicts[0]
          if (listAll || verdict === 'FAIL') refs.push({ key: null, tag: item.tag, id: item.id, last: false })
        })
        run = []
        continue
      }
      if (m[1]) tag = m[1] === 'Checkpoint A' ? 'CRG-01' : m[1]
      const first = Number(m[2].slice(1))
      const ids = m[3] ? Array.from({ length: Number(m[3]) - first + 1 }, (_, k) => `T${String(first + k).padStart(3, '0')}`) : [m[2]]
      for (const id of ids) run.push({ tag, id })
    }
    // Items with no verdict after them: the whole line lists failures ("undocumented … failures:", "cause not proven
    // for:"), or the parent cut the line before their verdict, in which case any failure of that item must be proved.
    for (const item of run) refs.push({ key: null, tag: item.tag, id: item.id, last: false, optional: !listAll })
    // The last item may be cut by the parent's 300 characters: it is matched as a prefix.
    if (refs.length) refs[refs.length - 1].last = true
    return refs
  }
  const aggregate = (e: NestedEntry): boolean => {
    const refs = named(e)
    const below = all.filter((x) => x !== e && startsWith(x.full, e.full) && x.full.length > e.full.length)
    if (refs.length === 0) {
      // No named item: every failure below it in its own chain, or, where the parent cut that chain, below the same
      // suite in another chain.
      const own = e.full[e.full.length - 1]
      const elsewhere = all.filter((x) => x !== e && x.full.slice(0, -1).includes(own) && x.full.indexOf(own) < x.full.length - 1)
      const scope = below.length > 0 ? below : elsewhere
      return scope.length > 0 && scope.every((x) => proved(x))
    }
    return refs.every((r) => {
      // "<path> [A7.8]": a lower level read a space-nested line "[A7.9] [A7.8] T111 …" and printed the inner suite where
      // the id belongs; it names every failure of that inner suite under that path.
      const inner = r.key !== null ? r.id.match(/^\[([^\]]*)\]?$/)?.[1] : undefined
      const path = inner !== undefined ? `${r.key}>${inner}` : ''
      const matches = (x: NestedEntry) =>
        inner !== undefined
          ? keyOf(x).endsWith(`>${path}`) || keyOf(x).includes(`>${path}>`) || (r.last && keyOf(x).includes(`>${path}`))
          : r.key !== null
          ? r.last
            ? (keyOf(x).endsWith(`>${r.key}`) || keyOf(x) === r.key || r.key.length > 0 && keyOf(x).includes(`>${r.key}`)) && x.id.startsWith(r.id)
            : (keyOf(x).endsWith(`>${r.key}`) || keyOf(x) === r.key) && x.id === r.id
          : x.full[x.full.length - 1] === r.tag && (r.last ? x.id.startsWith(r.id) : x.id === r.id)
      const candidates = all.filter((x) => x !== e && matches(x))
      const under = candidates.filter((x) => startsWith(x.full, e.full))
      const pool = under.length > 0 ? under : candidates
      return (pool.length > 0 || r.optional === true) && pool.every((x) => proved(x))
    })
  }

  const proved = (e: NestedEntry): boolean => {
    const seen = memo.get(e)
    if (seen === 'pending') return false
    if (seen !== undefined) return seen
    memo.set(e, 'pending')
    let result = false
    if (e.rule !== null) {
      if (e.cut) {
        const own = e.full[e.full.length - 1]
        result = all.some((x) => !x.cut && x !== e && x.full[x.full.length - 1] === own && x.id === e.id && proved(x))
      } else result = e.rule.proofs.every((kind) => one(e, kind))
    }
    memo.set(e, result)
    return result
  }
  return { proved, named }
}

// The facts of this branch that the proofs use, read from git at HEAD and origin/main, plus the database facts the
// harness reads itself (the live tables, the applied migration checksums, the CRG v1 tables and the tables at the A9.4
// merge).
export type GitIo = { gitArgs: (args: string[]) => string; gitOk: (args: string[]) => boolean }
export type BranchConstants = {
  branch: string
  moduleDir: string
  harnessDir: string
  migrationDir: string
  ownTables: string[]
  // The approved A9.5–A9.8 tables, on main since their merges (aa8aed8, 6d26b8b, f957c24, 25db79d).
  priorTables: string[]
  // The approved tables that hold a foreign key into the A9.5 tables (A9.6's).
  priorReferencers: string[]
  // The approved tables on main that hold a foreign key into the A9.6 tables (A9.7's and A9.8's).
  transportReferencers: string[]
  // A9.7's module and harness directories and the merged later harness that stages through it (A9.8's), for the
  // staging-caller proof.
  stagingOwner: { moduleDir: string; service: string; harnessDir: string; functionName: string; mergedCallerDir: string }
  // The approved A9.5–A9.8 module directories, on main since their merges.
  priorModuleDirs: string[]
  // The module directory of a suite whose own app.ts pattern a nested line judges.
  moduleDirOf: Record<string, string>
  // The historical packages whose register and migration are on main: suite tag -> branch, register, migration dir.
  mergedPackages: Record<string, { branch: string; register: string; migrationDir: string }>
  // The A9.4 merge: tables created by migrations at that commit are older than A9.5–A9.9.
  a94Merge: string
  // This package's own additions: its two models, its contract literals (file:NAME=value) and its app.ts lines.
  modelPattern: RegExp
  contractsAdded: readonly string[]
  appPattern: RegExp
  appLineCount: number
  ownPath: (path: string) => boolean
  script: string
  permissions: readonly string[]
  errors: readonly string[]
  auditActions: readonly string[]
  priorOwnerDirs: string[]
  routeServiceConsumers: string[]
  crgBundledHarnesses: string[]
}
export type DatabaseFacts = { liveTables: string[]; appliedChecksumsMatch: boolean; v1CodingTables: number; referencingPrior: string[]; referencingTransport: string[] }
export type RunFacts = { headNow: string; atThisHead: boolean; cleanAtStart: boolean }

export function branchFactsOf(io: GitIo, k: BranchConstants, db: DatabaseFacts, runFacts: RunFacts): NestedFacts & { checks: Record<string, boolean> } {
  const { gitArgs, gitOk } = io
  const show = (ref: string, path: string) => gitArgs(['show', `${ref}:${path}`])
  const filesAt = (ref: string, dir: string) => gitArgs(['ls-tree', '-r', '--name-only', '--full-tree', ref, dir]).split(/\r?\n/).filter(Boolean)
  const dirsAt = (ref: string, dir: string) => gitArgs(['ls-tree', '-d', '--name-only', '--full-tree', ref, dir]).split(/\r?\n/).filter(Boolean)
  const grepAt = (ref: string, pattern: string, dir: string) =>
    gitArgs(['grep', '--full-name', '-E', '-I', pattern, ref, '--', `:(top)${dir}`]).split(/\r?\n/).filter(Boolean).map((l) => l.slice(ref.length + 1))
  const ancestors = new Map<string, boolean>()
  const isAncestor = (sha: string) => {
    if (!ancestors.has(sha)) ancestors.set(sha, /^[0-9a-f]{7,40}$/.test(sha) && gitOk(['merge-base', '--is-ancestor', sha, 'HEAD']))
    return ancestors.get(sha) as boolean
  }
  const mergeOf = (name: string) => gitArgs(['log', 'origin/main', '--merges', `--grep=${name}$`, '-n', '1', '--format=%H'])
  const mergedOnMain = (name: string) => {
    const merge = mergeOf(name)
    return merge.length === 40 && gitOk(['merge-base', '--is-ancestor', merge, 'origin/main']) && isAncestor(merge)
  }
  const changedPaths = gitArgs(['diff', '--name-only', 'origin/main...HEAD']).split(/\r?\n/).filter(Boolean)
  const outOfScope = changedPaths.filter((p) => !k.ownPath(p))
  const diffOf = (path: string) => gitArgs(['diff', 'origin/main...HEAD', '--', `:(top)${path}`]).split(/\r?\n/)
  const addedIn = (path: string) => diffOf(path).filter((l) => /^\+(?!\+\+)/.test(l)).map((l) => l.slice(1).replace(/\r$/, ''))
  const removedIn = (path: string) => diffOf(path).filter((l) => /^-(?!--)/.test(l)).map((l) => l.slice(1).replace(/\r$/, ''))

  // Migrations: main's plus exactly the A9.9 one, main's bytes unchanged, every applied checksum equal (T008).
  const migrationDirsAt = (ref: string) => dirsAt(ref, 'backend/prisma/migrations/').filter((d) => /\/\d{14}_/.test(d))
  const headDirs = migrationDirsAt('HEAD')
  const mainDirs = migrationDirsAt('origin/main')
  const migrationsAdditive =
    JSON.stringify(headDirs) === JSON.stringify([...mainDirs, k.migrationDir]) && gitOk(['diff', '--quiet', 'origin/main', 'HEAD', '--', ...mainDirs.map((d) => `:(top)${d}`)]) && db.appliedChecksumsMatch
  const mainTables = new Set(grepAt('origin/main', 'CREATE TABLE "', 'backend/prisma/migrations').map((l) => l.match(/CREATE TABLE "([^"]+)"/)?.[1] ?? '').filter(Boolean))
  const offMainTables = db.liveTables.filter((t) => !mainTables.has(t) && t !== '_prisma_migrations')
  const offMainMatching = (pattern: RegExp) => offMainTables.filter((t) => pattern.test(t))
  const a94Tables = new Set(grepAt(k.a94Merge, 'CREATE TABLE "', 'backend/prisma/migrations').map((l) => l.match(/CREATE TABLE "([^"]+)"/)?.[1] ?? '').filter(Boolean))
  const laterTables = db.liveTables.filter((t) => !a94Tables.has(t) && t !== '_prisma_migrations')
  const laterMatching = (pattern: RegExp) => laterTables.filter((t) => pattern.test(t))
  const knownTables = [...k.priorTables, ...k.ownTables]

  // Module directories, schema models.
  const moduleDirsAt = (ref: string) => dirsAt(ref, 'backend/src/modules/')
  const mainModuleDirs = moduleDirsAt('origin/main')
  const newModules = moduleDirsAt('HEAD').filter((d) => !mainModuleDirs.includes(d))
  const moduleDirsAdded = (pattern: RegExp) => moduleDirsAt('HEAD').filter((d) => pattern.test(d) && !mainModuleDirs.includes(d))
  const a94ModuleDirs = moduleDirsAt(k.a94Merge)
  const laterModuleDirs = (pattern: RegExp) => moduleDirsAt('HEAD').filter((d) => pattern.test(d) && !a94ModuleDirs.includes(d))
  const approvedModuleDirs = [...k.priorModuleDirs, k.moduleDir]
  const schemaAdded = addedIn('backend/prisma/schema.prisma')
  const modelsAdded = schemaAdded.filter((l) => /^model /.test(l)).map((l) => l.replace(/^model (\w+).*/, '$1'))
  const modelsAdditive = removedIn('backend/prisma/schema.prisma').length === 0 && modelsAdded.length === k.ownTables.length && modelsAdded.every((m) => k.modelPattern.test(m)) &&
    k.ownTables.every((t) => schemaAdded.some((l) => l.includes(`@@map("${t}")`)))

  // Contract and version literals of every module, at HEAD and on main (the A9.4 T008 reading, over every module).
  const contractsAt = (ref: string) =>
    grepAt(ref, "export const [A-Z_0-9]*(CONTRACT|VERSION)[A-Z_0-9]* = '", 'backend/src/modules')
      .map((l) => l.match(/^([^:]+):.*export const ([A-Z_0-9]*(?:CONTRACT|VERSION)[A-Z_0-9]*) = '([^']+)'/))
      .filter((m): m is RegExpMatchArray => m !== null && /\.(types|hash|serializer|v2)\.ts$/.test(m[1]))
      .map((m) => `${m[1]}:${m[2]}=${m[3]}`)
      .sort()
  const contractsHead = contractsAt('HEAD')
  const contractsMain = contractsAt('origin/main')
  const contractsAdded = contractsHead.filter((c) => !contractsMain.includes(c))
  const contractOk = contractsMain.length >= 25 && contractsMain.every((c) => contractsHead.includes(c)) && JSON.stringify(contractsAdded) === JSON.stringify([...k.contractsAdded].sort())

  // Vocabulary: error codes, permissions and audit actions (the A9.4 readings), and the app.ts wiring.
  const listAt = (ref: string, path: string, pattern: RegExp) => [...show(ref, path).matchAll(pattern)].map((m) => m[1])
  const delta = (path: string, pattern: RegExp) => {
    const head = listAt('HEAD', path, pattern)
    const main = listAt('origin/main', path, pattern)
    return { kept: main.length > 0 && main.every((x) => head.includes(x)), added: head.filter((x) => !main.includes(x)) }
  }
  const sameList = (a: readonly string[], b: readonly string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())
  const errors = delta('backend/src/shared/errors/error.types.ts', /^\s+'([A-Z_]+)',/gm)
  const permissions = delta('backend/src/shared/authorization/authorization.types.ts', /^\s+'([A-Za-z_]+\.[A-Za-z_]+)',/gm)
  const audits = delta('backend/src/modules/audit/audit.types.ts', /^\s+'([a-z_]+\.[a-z_]+)',/gm)
  const appAdded = addedIn('backend/src/app.ts').filter((l) => l.trim() !== '' && !l.trim().startsWith('//'))
  const appOk = removedIn('backend/src/app.ts').length === 0 && appAdded.length === k.appLineCount && appAdded.every((l) => k.appPattern.test(l))
  const vocabOk = errors.kept && permissions.kept && audits.kept && sameList(errors.added, k.errors) && sameList(permissions.added, k.permissions) && sameList(audits.added, k.auditActions) && appOk

  const permissionsHead = listAt('HEAD', 'backend/src/shared/authorization/authorization.types.ts', /^\s+'([A-Za-z_]+\.[A-Za-z_]+)',/gm)
  const permissionScanOk = (pattern: RegExp) => permissions.kept && sameList(permissions.added, k.permissions) && sameList(permissionsHead.filter((p) => pattern.test(p)), k.permissions)
  const appLinesOk = (pattern: RegExp, tag: string) => {
    const dir = k.moduleDirOf[tag]
    return dir !== undefined && filesAt('HEAD', dir).length > 0 && gitOk(['diff', '--quiet', 'origin/main', 'HEAD', '--', `:(top)${dir}`]) && appOk && appAdded.length > 0 && appAdded.every((l) => !pattern.test(l))
  }

  // package.json: exactly the A9.9 script added, only test:unit changed, nothing else (the A9.9 T010 reading).
  const pkgHead = JSON.parse(show('HEAD', 'backend/package.json') || '{}')
  const pkgMain = JSON.parse(show('origin/main', 'backend/package.json') || '{}')
  const scriptsAdded = Object.keys(pkgHead.scripts ?? {}).filter((s) => !(s in (pkgMain.scripts ?? {})))
  const scriptsChanged = Object.keys(pkgMain.scripts ?? {}).filter((s) => pkgHead.scripts?.[s] !== pkgMain.scripts[s])
  const rest = (p: any) => JSON.stringify({ ...p, scripts: undefined })
  const lockfiles = changedPaths.filter((p) => /package-lock\.json$|bun\.lockb?$|yarn\.lock$|pnpm-lock\.yaml$|frontend\/package\.json$/.test(p))
  const packageOk = JSON.stringify(scriptsAdded) === JSON.stringify([k.script]) && JSON.stringify(scriptsChanged) === JSON.stringify(['test:unit']) && rest(pkgHead) === rest(pkgMain) && lockfiles.length === 0
  // A9.2 T009 prints the added script's name with the value of A9.2's OWN script (main's, unchanged).
  const a92Script = pkgMain.scripts?.['test:a9:route-selection'] ?? ''
  const scriptOk = (d: string) => {
    const printed = d.match(new RegExp(`\\(${k.script.replace(/[.:]/g, '\\$&')} = "([^"]*)"?`))?.[1] ?? ''
    return packageOk && a92Script !== '' && pkgHead.scripts?.['test:a9:route-selection'] === a92Script && printed.length > 0 && a92Script.startsWith(printed)
  }

  // A9.2 T031: the A9.2 files are main's, the service reads A9.1 only through its two readers, and its production
  // importers are the route and the approved consumers.
  const a92Dir = 'backend/src/modules/claims-exchange-route'
  const unchangedDir = (dir: string) => filesAt('HEAD', dir).length > 0 && gitOk(['diff', '--quiet', 'origin/main', 'HEAD', '--', `:(top)${dir}`])
  const a92Same = unchangedDir(a92Dir)
  const importers = [...new Set(grepAt('HEAD', "claims-exchange-route/route\\.service\\.ts'|from '\\./route\\.service\\.ts'", 'backend/src').map((l) => l.split(':')[0]))]
    .filter((p) => /\.ts$/.test(p) && !p.startsWith('backend/src/integration/') && !/\.test\.ts$/.test(p))
  const routeReadersOk = a92Same && sameList(importers, k.routeServiceConsumers)

  // A9.3 T010 / A9.5 T010 / A9.7 T010 / A9.8 T004: the only new module is A9.9's, all paths in scope, no prior A9 owner file changed.
  const priorOwnersSame = k.priorOwnerDirs.every(unchangedDir)
  const newModuleOk = (d: string) => JSON.stringify(newModules) === JSON.stringify([k.moduleDir]) && outOfScope.length === 0 && priorOwnersSame && d.startsWith(`the only new module is ${k.moduleDir};`)

  // B-G06 / A8.9 T127: no earlier suite changed; every changed integration path is in the A9.9 harness directory.
  const integrationChanged = changedPaths.filter((p) => p.startsWith('backend/src/integration/'))
  const harnessDirOk = integrationChanged.length > 0 && integrationChanged.every((p) => p.startsWith(`${k.harnessDir}/`))

  // CRG-001: CRG-01 FINAL v2.0 supersedes v1.0; no v1 table; no v1 term in its module or migration.
  const crgRegister = show('HEAD', 'docs/CRG-01_Coding_Release_Governance.md')
  const crgModule = filesAt('HEAD', 'backend/src/modules/coding-release').map((p) => show('HEAD', p))
  const crgMigration = show('HEAD', 'backend/prisma/migrations/20261104090000_crg_01_final_coding_release/migration.sql')
  const crgV1Ok = /supersedes CRG-01 v1\.0/.test(crgRegister) && /CRG-01 FINAL/.test(crgRegister) && db.v1CodingTables === 0 && crgModule.length > 0 && crgMigration.length > 0 &&
    !/coding_release_codes|coding_release_dataset_systems|CODE_IDENTITY_AMBIGUOUS/.test(crgModule.join('\n') + crgMigration) && gitOk(['diff', '--quiet', 'origin/main', 'HEAD', '--', ':(top)backend/src/modules/coding-release'])

  // CRG-G08: each bundled A7 pattern (the first `table_name ~* '(…)'` line that names import, as CRG-G08 reads it),
  // matched against the live tables added since the A9.4 merge, finds only the approved A9.5–A9.9 tables.
  const bundledPatterns = k.crgBundledHarnesses.map((path) => (show('HEAD', path).split(/\r?\n/).find((l) => /table_name ~\* '\([^']*\)'/.test(l) && /import/.test(l)) ?? '').match(/table_name ~\* '(\([^']*\))'/)?.[1] ?? '')
  const bundledHits = bundledPatterns.map((p) => (p ? laterMatching(new RegExp(p, 'i')) : null))
  const crgHarnessesSame = k.crgBundledHarnesses.every((p) => p !== '' && gitOk(['diff', '--quiet', 'origin/main', 'HEAD', '--', `:(top)${p}`]))
  const crgPatternsOk = crgHarnessesSame && bundledHits.every((hits) => hits !== null && hits.every((t) => knownTables.includes(t))) && bundledHits.some((hits) => (hits ?? []).length > 0)

  // A9.7 T020 / T089: the internal staging function is named (comments apart) by A9.7's service, A9.7's harness, A9.8's
  // harness (main's) and this package's harness only, and A9.7's module is main's.
  const stripped = (path: string) => show('HEAD', path).replace(/\/\*[\s\S]*?\*\//g, ' ').split(/\r?\n/).map((l) => l.replace(/(^|\s)\/\/.*$/, '$1')).join('\n')
  const stagingFiles = [...new Set(grepAt('HEAD', k.stagingOwner.functionName, 'backend/src').map((l) => l.split(':')[0]))].filter((p) => stripped(p).includes(k.stagingOwner.functionName))
  const laterCallers = stagingFiles.filter((p) => p !== k.stagingOwner.service && !p.startsWith(`${k.stagingOwner.harnessDir}/`))
  const stagingCallersOk = unchangedDir(k.stagingOwner.moduleDir) && unchangedDir(k.stagingOwner.harnessDir) && unchangedDir(k.stagingOwner.mergedCallerDir) && laterCallers.length > 0 &&
    laterCallers.every((p) => p.startsWith(`${k.harnessDir}/`) || p.startsWith(`${k.stagingOwner.mergedCallerDir}/`))

  // A9.5, A9.6, A9.7 and A9.8 T005: the historical package's register and migration were added on its own branch, merged on main, and are
  // byte-identical at HEAD (on this branch no commit in origin/main..HEAD adds them, by design).
  const mergedPackageOk = (tag: string) => {
    const pkg = k.mergedPackages[tag]
    if (!pkg) return false
    return mergedOnMain(pkg.branch) && filesAt('HEAD', pkg.register).length === 1 && filesAt('HEAD', pkg.migrationDir).length > 0 &&
      gitOk(['diff', '--quiet', 'origin/main', 'HEAD', '--', `:(top)${pkg.register}`, `:(top)${pkg.migrationDir}`]) &&
      gitArgs(['log', '--diff-filter=A', '--format=%H', 'origin/main..HEAD', '--', `:(top)${pkg.register}`, `:(top)${pkg.migrationDir}`]) === ''
  }

  return {
    branch: k.branch,
    headNow: runFacts.headNow,
    atThisHead: runFacts.atThisHead,
    cleanAtStart: runFacts.cleanAtStart,
    isAncestor,
    mergedOnMain,
    changedPaths,
    outOfScope,
    ownPath: k.ownPath,
    mainMigrationNames: mainDirs.map((d) => d.split('/').pop() as string),
    ownMigrationName: k.migrationDir.split('/').pop() as string,
    migrationsAdditive,
    ownTables: k.ownTables,
    knownTables,
    offMainTables,
    offMainMatching,
    laterMatching,
    moduleDirsAdded,
    laterModuleDirs,
    approvedModuleDirs,
    ownModuleDir: k.moduleDir,
    modelsAdditive,
    contractOk,
    vocabOk,
    scriptOk,
    routeReadersOk,
    newModuleOk,
    harnessDirOk,
    crgV1Ok,
    crgPatternsOk,
    mergedPackageOk,
    referencingPrior: db.referencingPrior,
    priorReferencers: k.priorReferencers,
    referencingTransport: db.referencingTransport,
    transportReferencers: k.transportReferencers,
    permissionScanOk,
    appLinesOk,
    stagingCallersOk,
    ownerOnMain: (dir: string, file: string, exportName: string) =>
      gitOk(['diff', '--quiet', 'origin/main', 'HEAD', '--', `:(top)${dir}`]) && new RegExp(`export (async )?function ${exportName}\\b`).test(show('HEAD', file)),
    checks: { migrationsAdditive, modelsAdditive, contractOk, vocabOk, packageOk, routeReadersOk, priorOwnersSame, harnessDirOk, crgV1Ok, crgPatternsOk, a95Merged: mergedPackageOk('A9.5'), a96Merged: mergedPackageOk('A9.6'), a97Merged: mergedPackageOk('A9.7'), a98Merged: mergedPackageOk('A9.8'), stagingCallersOk, offMainIsOwn: sameList(offMainTables, k.ownTables), referencingPriorApproved: db.referencingPrior.length > 0 && db.referencingPrior.every((t) => k.priorReferencers.includes(t)), referencingTransportApproved: db.referencingTransport.length > 0 && db.referencingTransport.every((t) => k.ownTables.includes(t) || k.transportReferencers.includes(t)) },
  }
}

// An earlier owner change a nested line names as missing from this branch's diff: on this branch it is on main.
const OWNER_CLAUSES: Record<string, { dir: string; file: string; exportName: string }> = {
  'the A6.4 owner change is not exactly the composer export': { dir: 'backend/src/modules/claim-draft', file: 'backend/src/modules/claim-draft/claim-draft.service.ts', exportName: 'composeCurrentDraft' },
}

// The historical branch whose pull request a 'pr' rule names, by suite.
const PR_BRANCH: Record<string, string> = {
  'A9.8': 'feature/a9-8-exchange-reconciliation',
  'A9.7': 'feature/a9-7-inbound-evidence',
  'A9.6': 'feature/a9-6-transport-attempt',
  'A9.5': 'feature/a9-5-outbox-intent',
  'A9.4': 'feature/a9-4-dubai-claim-mapping',
  'A9.3': 'feature/a9-3-exchange-intent',
}

export const levelKey = keyOf

// The raw log of every level, found through the chain of digests each parent printed (A9.8's output names A9.7's log
// and its digest, A9.7's names A9.6's, … A8.10's names the A8.9 and CRG-01B logs) and read only when its bytes match.
const CHAIN: { outer: string; parent: string; prefix: RegExp; topOnly: boolean; above: string[] }[] = [
  { outer: 'A9.7', parent: 'A9.8', prefix: /^a98-nested-a97-A98-\d{13}\.log$/, topOnly: true, above: ['A9.8'] },
  { outer: 'A9.6', parent: 'A9.7', prefix: /^a97-nested-a96-A97-\d{13}\.log$/, topOnly: true, above: ['A9.8', 'A9.7'] },
  { outer: 'A9.5', parent: 'A9.6', prefix: /^a96-nested-a95-A96-\d{13}\.log$/, topOnly: true, above: ['A9.8', 'A9.7', 'A9.6'] },
  { outer: 'A9.4', parent: 'A9.5', prefix: /^a95-nested-a94-A95-\d{13}\.log$/, topOnly: true, above: ['A9.8', 'A9.7', 'A9.6', 'A9.5'] },
  { outer: 'A9.3', parent: 'A9.4', prefix: /^a94-nested-a93-A94-\d{13}\.log$/, topOnly: true, above: ['A9.8', 'A9.7', 'A9.6', 'A9.5', 'A9.4'] },
  { outer: 'A9.2', parent: 'A9.3', prefix: /^a93-nested-a92-A93-\d{13}\.log$/, topOnly: true, above: ['A9.8', 'A9.7', 'A9.6', 'A9.5', 'A9.4', 'A9.3'] },
  { outer: 'A9.1', parent: 'A9.2', prefix: /^a92-nested-a91-A92-\d{13}\.log$/, topOnly: true, above: ['A9.8', 'A9.7', 'A9.6', 'A9.5', 'A9.4', 'A9.3', 'A9.2'] },
  { outer: 'A8.10', parent: 'A9.1', prefix: /^a91-nested-a810-A91-\d{13}\.log$/, topOnly: true, above: ['A9.8', 'A9.7', 'A9.6', 'A9.5', 'A9.4', 'A9.3', 'A9.2', 'A9.1'] },
  { outer: 'A8.9', parent: 'A8.10', prefix: /^a810-nested-a89-A810-\d{13}\.log$/, topOnly: false, above: ['A9.8', 'A9.7', 'A9.6', 'A9.5', 'A9.4', 'A9.3', 'A9.2', 'A9.1', 'A8.10'] },
  { outer: 'CRG-01B', parent: 'A8.10', prefix: /^a810-nested-crgb-A810-\d{13}\.log$/, topOnly: false, above: ['A9.8', 'A9.7', 'A9.6', 'A9.5', 'A9.4', 'A9.3', 'A9.2', 'A9.1', 'A8.10'] },
]
export type ChainLog = { outer: string; name: string; sha256: string; verified: boolean }
export function nestedEntriesOf(a98Output: string, read: (name: string) => Uint8Array | null, sha256: (bytes: Uint8Array) => string, a64Output: string) {
  const digests = (text: string) => [...text.matchAll(/\b([a-z0-9]+-nested-[a-z0-9]+-A\d+-\d{13}\.log) ([0-9a-f]{64})\b/g)].map((m) => ({ name: m[1], sha: m[2] }))
  const texts: Record<string, string> = { 'A9.8': a98Output }
  const logs: ChainLog[] = []
  for (const level of CHAIN) {
    const parentText = texts[level.parent] ?? ''
    const named = digests(parentText).find((d) => level.prefix.test(d.name))
    const bytes = named ? read(named.name) : null
    const verified = named !== undefined && bytes !== null && sha256(bytes) === named.sha
    logs.push({ outer: level.outer, name: named?.name ?? '', sha256: named?.sha ?? '', verified })
    if (verified && bytes) texts[level.outer] = Buffer.from(bytes).toString('utf8')
  }
  // Every nested line a parent printed (cut at its 300 characters) is the start of a line of the child's verified log:
  // the logs read here are the ones each parent ran and judged.
  const disagreeing: string[] = []
  let compared = 0
  for (const level of CHAIN) {
    const child = texts[level.outer]
    if (child === undefined) continue
    const childLines = child.split(/\r?\n/).filter((l) => l.startsWith(`[${level.outer}]`)).map((l) => l.slice(level.outer.length + 2).trimStart())
    const prefix = `[${level.parent}]`
    for (const line of (texts[level.parent] ?? '').split(/\r?\n/)) {
      if (!line.startsWith(prefix)) continue
      const m = line.slice(prefix.length).match(/^\s+nested: \[([^\]]+)\]\s?(.*)$/)
      if (!m || m[1] !== level.outer) continue
      const rest = m[2].trimStart().replace(/\s+$/, '')
      compared += 1
      if (!childLines.some((c) => c.startsWith(rest))) disagreeing.push(`${level.parent}>${level.outer}: ${rest.slice(0, 80)}`)
    }
  }
  const entries = [
    ...entriesOf(a98Output, 'A9.8', true, []),
    ...CHAIN.flatMap((level) => (texts[level.outer] === undefined ? [] : entriesOf(texts[level.outer], level.outer, level.topOnly, level.above))),
  ]
  // A6.4's own complete output, run by A9.9 itself. Every A6.4 or A6.3 line a parent printed or cut must be the start of a
  // line in it; otherwise it is not the output those parents judged, and it proves nothing.
  const own = entriesOf(a64Output, 'A6.4', false, ['A9.9'])
  const textOf = (e: NestedEntry) => `${e.id} ${(e.line.split(`] ${e.id} `).pop() ?? '').trimEnd()}`
  for (const e of entries.filter((x) => /^A6\.[34]$/.test(x.full[x.full.length - 1]))) {
    const level = e.full[e.full.length - 1]
    compared += 1
    if (!own.some((o) => o.full[o.full.length - 1] === level && textOf(o).startsWith(textOf(e)))) disagreeing.push(`${keyOf(e)}: ${textOf(e).slice(0, 80)}`)
  }
  entries.push(...own)
  return { entries, logs, disagreeing, compared, complete: logs.every((l) => l.verified) }
}
