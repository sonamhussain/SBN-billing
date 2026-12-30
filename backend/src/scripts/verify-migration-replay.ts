import 'dotenv/config'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { Client } from 'pg'

// Audit F12 / C34 — a fresh empty-chain deployment is not the same thing as an intermediate
// database that already contains data. This script proves they converge: it replays every applied
// migration, in order, into a brand-new empty database, then compares that schema against the
// working database (which reached the same point by upgrading in place, with rows present).
//
// It never resets, rewrites or touches the working database — it only reads its catalog. The
// scratch database is created and dropped by this script alone.

const REPLAY_DB = 'sbn_migration_replay_proof'

let passed = 0
let failed = 0

function check(label: string, condition: boolean, detail = '') {
  if (condition) {
    passed += 1
    console.log(`  PASS  ${label}`)
  } else {
    failed += 1
    console.log(`  FAIL  ${label} ${detail}`)
  }
}

const columnsQuery = `
  SELECT table_name || '.' || column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, '-') AS line
  FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1`

const constraintsQuery = `
  SELECT conrelid::regclass || ':' || conname || ':' || pg_get_constraintdef(oid) AS line
  FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1`

const indexesQuery = `
  SELECT indexname || ':' || indexdef AS line FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`

const triggersQuery = `
  SELECT c.relname || ':' || t.tgname AS line
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
  WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace ORDER BY 1`

async function catalog(url: string): Promise<Record<string, string[]>> {
  const client = new Client({ connectionString: url })
  await client.connect()
  try {
    const read = async (sql: string) => (await client.query<{ line: string }>(sql)).rows.map((row) => row.line)
    return {
      columns: await read(columnsQuery),
      constraints: await read(constraintsQuery),
      indexes: await read(indexesQuery),
      triggers: await read(triggersQuery),
    }
  } finally {
    await client.end()
  }
}

function firstDifference(a: string[], b: string[]): string {
  const missing = a.filter((line) => !b.includes(line))
  const extra = b.filter((line) => !a.includes(line))
  return JSON.stringify({ onlyInWorking: missing.slice(0, 3), onlyInReplay: extra.slice(0, 3) })
}

async function withAdmin<T>(url: string, run: (client: Client) => Promise<T>): Promise<T> {
  const admin = new URL(url)
  admin.pathname = '/postgres'
  const client = new Client({ connectionString: admin.toString() })
  await client.connect()
  try {
    return await run(client)
  } finally {
    await client.end()
  }
}

async function main() {
  const workingUrl = process.env.DATABASE_URL
  if (!workingUrl) throw new Error('DATABASE_URL is required')

  const replayUrl = new URL(workingUrl)
  const workingName = replayUrl.pathname.replace(/^\//, '')
  replayUrl.pathname = `/${REPLAY_DB}`
  console.log(`[replay] working database ${workingName} -> scratch replay database ${REPLAY_DB}`)

  await withAdmin(workingUrl, async (client) => {
    await client.query(`DROP DATABASE IF EXISTS "${REPLAY_DB}" WITH (FORCE)`)
    await client.query(`CREATE DATABASE "${REPLAY_DB}"`)
  })

  try {
    console.log('[replay] applying every migration into the empty database...')
    // The Prisma CLI entry point is invoked directly rather than through npx, so this works the
    // same on Windows and POSIX without a shell.
    execFileSync(process.execPath, [createRequire(import.meta.url).resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: replayUrl.toString() },
      stdio: 'pipe',
    })

    const [working, replay] = [await catalog(workingUrl), await catalog(replayUrl.toString())]

    for (const part of ['columns', 'constraints', 'indexes', 'triggers'] as const) {
      const a = working[part]
      const b = replay[part]
      check(
        `${part}: the in-place upgrade and the clean replay agree (${a.length})`,
        a.length === b.length && a.every((line, index) => line === b[index]),
        firstDifference(a, b),
      )
    }

    // The hand-written objects the Migration Drift Guard exists to protect must survive a full
    // replay, not only the incremental path.
    const required = [
      'rule_applicabilities_exact_scope_uq',
      'rule_source_scopes_exact_scope_uq',
      'reference_dataset_versions_one_active_uq',
      'rule_packs_scope_pack_key_uq',
      'rule_pack_versions_one_active_uq',
      // A4.5: the two active-row partial unique indexes Prisma cannot express.
      'encounter_diagnoses_active_code_uidx',
      'encounter_diagnoses_active_sequence_uidx',
      // A4.6: modifier position and code are each unique within one activity.
      'encounter_activity_modifiers_encounter_activity_id_sequence_key',
      'encounter_activity_modifiers_encounter_activity_id_code_key',
      // A4.8: the two lookup indexes for the additive Patient/Encounter identity targets.
      'external_identifiers_patient_id_idx',
      'external_identifiers_encounter_id_idx',
      // A5.1: version numbering is unique per artifact, which is half of what makes the
      // sequence gap-free; the row lock in the service is the other half.
      'evidence_artifact_versions_evidence_artifact_id_version_key',
      // A5.2: the lookup indexes a verification history is read through. There is deliberately no
      // unique index among them — repeated verification of one encounter is legitimate, and one
      // external response may support more than one encounter.
      'eligibility_verifications_encounter_id_idx',
      'eligibility_verifications_response_evidence_version_id_idx',
      'eligibility_verifications_responded_at_idx',
      'eligibility_verifications_valid_through_idx',
      // A5.3: version numbering is unique per authorization, which is half of what makes the
      // sequence gap-free; the parent row lock in the service is the other half. The evidence
      // triple stops the same version being linked to the same evidence twice in one role.
      'prior_authorization_versions_prior_authorization_id_version_key',
      'prior_authorization_version_evidence_prior_authorization_ve_key',
      'prior_authorizations_encounter_id_idx',
      'prior_authorization_versions_status_idx',
      'prior_authorization_versions_valid_through_idx',
      // A5.4: line numbering is unique per authorization version. There is deliberately no unique index
      // on the service, procedure or diagnosis combination.
      'authorization_lines_prior_authorization_version_id_sequence_key',
      'authorization_lines_prior_authorization_version_id_idx',
      'authorization_lines_status_idx',
      // A5.6: one payload per RuleVersion, one row per accepted document type, and — as a partial
      // index the Prisma model cannot express — one ACTIVE link per Encounter and evidence version.
      'evidence_requirements_rule_version_id_key',
      'evidence_requirement_document_types_evidence_requirement_id_key',
      'encounter_evidence_links_active_uq',
      'encounter_evidence_links_encounter_id_removed_at_idx',
    ]
    for (const name of required) {
      check(`${name} is present after a clean replay`, replay.indexes.some((line) => line.startsWith(`${name}:`)))
    }
    // A4.1–A4.7: the hand-written Patient, assignment-period, coverage-period, diagnosis-sequence,
    // activity identity/quantity/unit/modifier and observation typed-value CHECKs (plus the two
    // observation anchor FKs) must survive a clean replay too.
    for (const name of [
      'patients_given_name_not_blank_chk',
      'patients_family_name_not_blank_chk',
      'patients_middle_name_not_blank_chk',
      'clinician_facility_assignments_effective_period_chk',
      'clinician_specialty_assignments_effective_period_chk',
      'insurance_memberships_coverage_period_chk',
      'encounter_diagnoses_sequence_positive_chk',
      'encounter_activities_identity_chk',
      'encounter_activities_quantity_positive_chk',
      'encounter_activities_unit_code_nonblank_chk',
      'encounter_activity_modifiers_sequence_positive_chk',
      'encounter_activity_modifiers_code_nonblank_chk',
      'encounter_observations_fact_key_nonblank_chk',
      'encounter_observations_value_type_chk',
      'encounter_observations_text_nonblank_chk',
      'encounter_observations_unit_nonblank_chk',
      'encounter_observations_typed_value_chk',
      'encounter_observations_encounter_id_fkey',
      'encounter_observations_encounter_activity_id_fkey',
      // A4.8: the exact-one-target gate is dropped and re-added under its original name, so a
      // replay that lost it would leave the identity table with no target invariant at all.
      // Its column list is asserted separately below.
      'external_identifiers_exactly_one_target_chk',
      'external_identifiers_patient_id_fkey',
      'external_identifiers_encounter_id_fkey',
      // A5.1: the four evidence-version CHECKs and the three RESTRICT foreign keys that
      // keep evidence, its organization and its author from being deleted out from under it.
      'evidence_artifact_versions_version_positive_chk',
      'evidence_artifact_versions_storage_ref_nonblank_chk',
      'evidence_artifact_versions_content_hash_nonblank_chk',
      'evidence_artifact_versions_document_type_nonblank_chk',
      'evidence_artifacts_organization_id_fkey',
      'evidence_artifact_versions_evidence_artifact_id_fkey',
      'evidence_artifact_versions_created_by_user_id_fkey',
      // A5.2: the closed status and method vocabularies, the two timestamp-ordering CHECKs, and
      // the RESTRICT foreign keys that stop a verification losing the encounter, membership,
      // commercial identity or evidence it was recorded against. A replay that lost the status
      // CHECK would leave a table where a verification could claim a result this domain has never
      // defined.
      'eligibility_verifications_status_chk',
      'eligibility_verifications_method_chk',
      'eligibility_verifications_request_response_order_chk',
      'eligibility_verifications_validity_order_chk',
      'eligibility_verifications_encounter_id_fkey',
      'eligibility_verifications_insurance_membership_id_fkey',
      'eligibility_verifications_payer_id_fkey',
      'eligibility_verifications_tpa_id_fkey',
      'eligibility_verifications_network_id_fkey',
      'eligibility_verifications_insurance_product_id_fkey',
      'eligibility_verifications_request_evidence_version_id_fkey',
      'eligibility_verifications_response_evidence_version_id_fkey',
      // A5.3: the three closed vocabularies, the numbering and ordering CHECKs, the rule that a
      // decision must say when it was made, and the RESTRICT foreign keys that stop an authorization
      // losing the encounter, membership, commercial identity, provider, eligibility or evidence it
      // was recorded against. A replay that lost the status CHECK would leave a table where an
      // authorization could claim a result this domain has never defined.
      'prior_authorization_versions_version_positive_chk',
      'prior_authorization_versions_kind_chk',
      'prior_authorization_versions_status_chk',
      'prior_authorization_versions_reference_nonblank_chk',
      'prior_authorization_versions_timing_order_chk',
      'prior_authorization_versions_validity_order_chk',
      'prior_authorization_versions_decision_response_chk',
      'prior_authorization_version_evidence_role_chk',
      'prior_authorizations_encounter_id_fkey',
      'prior_authorizations_insurance_membership_id_fkey',
      'prior_authorizations_facility_id_fkey',
      'prior_authorizations_clinician_id_fkey',
      'prior_authorization_versions_prior_authorization_id_fkey',
      'prior_authorization_versions_eligibility_verification_id_fkey',
      'prior_authorization_versions_created_by_user_id_fkey',
      'prior_authorization_version_evidence_prior_authorization_v_fkey',
      'prior_authorization_version_evidence_evidence_artifact_ver_fkey',
      // A5.4: identity, quantity, unit, date and status CHECKs, and the RESTRICT foreign keys that stop a
      // line losing the version, masters or author it was recorded against.
      'authorization_lines_sequence_positive_chk',
      'authorization_lines_identity_chk',
      'authorization_lines_requested_qty_positive_chk',
      'authorization_lines_approved_qty_nonnegative_chk',
      'authorization_lines_unit_code_nonblank_chk',
      'authorization_lines_approved_dates_order_chk',
      'authorization_lines_status_chk',
      'authorization_lines_prior_authorization_version_id_fkey',
      'authorization_lines_service_id_fkey',
      'authorization_lines_procedure_code_id_fkey',
      'authorization_lines_diagnosis_code_id_fkey',
      'authorization_lines_created_by_user_id_fkey',
      // A5.6: requirement CHECKs, the trimmed document-type CHECK, and the RESTRICT foreign keys that
      // stop a payload losing its RuleVersion or a link losing its Encounter, evidence or author.
      'evidence_requirements_minimum_count_chk',
      'evidence_requirements_max_source_age_nonnegative_chk',
      'evidence_requirements_freshness_requires_date_chk',
      'evidence_requirement_document_types_document_type_chk',
      'evidence_requirements_rule_version_id_fkey',
      'evidence_requirement_document_types_evidence_requirement_i_fkey',
      'encounter_evidence_links_encounter_id_fkey',
      'encounter_evidence_links_evidence_artifact_version_id_fkey',
      'encounter_evidence_links_created_by_user_id_fkey',
    ]) {
      check(`${name} is present after a clean replay`, replay.constraints.some((line) => line.includes(name)))
    }

    check(
      'the append-only trigger on the dataset history is present after a clean replay',
      replay.triggers.some((line) => line.includes('reference_dataset_lifecycle_events_append_only_trg')),
    )

    // A5.1 — the immutability of evidence versions is the package's central promise, and it is
    // kept by a trigger rather than by convention. A replay that lost it would leave a database
    // where a past representation could be edited after a decision had been made against it.
    check(
      'the append-only trigger on evidence versions is present after a clean replay',
      replay.triggers.some((line) => line.includes('evidence_artifact_versions_append_only_trg')),
    )

    // A5.2 — an eligibility verification is a historical event, so correcting one means recording a
    // new row. A replay that lost this trigger would leave a database where a past verification's
    // status, timing or evidence could be rewritten after a decision had been made against it.
    check(
      'the append-only trigger on eligibility verifications is present after a clean replay',
      replay.triggers.some((line) => line.includes('eligibility_verifications_append_only_trg')),
    )

    // A5.3 — an authorization case, its lifecycle versions and the evidence backing them are all
    // historical fact. A replay that lost any of these three triggers would leave a database where a
    // past authorization's status, validity or evidence could be rewritten after a decision had been
    // made against it.
    for (const [table, trigger] of [
      ['prior authorizations', 'prior_authorizations_append_only_trg'],
      ['prior authorization versions', 'prior_authorization_versions_append_only_trg'],
      ['prior authorization evidence links', 'prior_authorization_version_evidence_append_only_trg'],
    ] as const) {
      check(`the append-only trigger on ${table} is present after a clean replay`, replay.triggers.some((line) => line.includes(trigger)))
    }

    // A5.3 — line scope belongs to A5.4. A5.3 records the authorization header; it must never grow a
    // service, procedure, diagnosis, quantity or approved-date column, and there must be no current
    // or satisfied flag. This is asserted structurally so a future migration cannot add one quietly.
    const authorizationColumns = replay.columns.filter((line) => line.startsWith('prior_authorization'))
    const lineScope = authorizationColumns.filter((line) =>
      /(service_id|procedure|diagnosis|quantity|approved_from|approved_through|line_status|is_current|is_active|is_satisfied|current_version)/i.test(line),
    )
    check(
      'prior authorization tables carry no A5.4 line scope or current-state flag after a clean replay',
      authorizationColumns.length > 0 && lineScope.length === 0,
      authorizationColumns.length === 0 ? 'the column catalog did not reach the tables, so this absence is unproven' : lineScope.join(', '),
    )

    // A5.4 — an authorization line is reported scope for one exact version. A replay that lost the
    // trigger would leave a database where approved quantities or dates could be rewritten after a
    // decision had been made against them.
    check(
      'the append-only trigger on authorization lines is present after a clean replay',
      replay.triggers.some((line) => line.includes('authorization_lines_append_only_trg')),
    )

    // A5.4 §23 — matching is computed, never stored. No line may carry the activity or claim line it
    // matched, a consumed quantity, a readiness or satisfaction state, or a price, and no table may
    // persist match results. Asserted structurally so a future migration cannot add one quietly.
    const lineColumns = replay.columns.filter((line) => line.startsWith('authorization_lines.'))
    const forbiddenLineColumns = lineColumns.filter((line) =>
      /(matched|encounter_activity|claim_line|consumed|utilized|is_current|is_satisfied|satisfied|ready|readiness|price|amount|tariff|contract)/i.test(line),
    )
    const matchTables = replay.columns.filter((line) => /^(authorization_line_match|scope_evaluation|authorization_match)/i.test(line))
    check(
      'authorization lines carry no match, claim-line, readiness or pricing column, and no match table exists, after a clean replay',
      lineColumns.length > 0 && forbiddenLineColumns.length === 0 && matchTables.length === 0,
      lineColumns.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : [...forbiddenLineColumns, ...matchTables].join(', '),
    )

    // A5.6 — requirement payloads and their document types are immutable, and an evidence link is
    // corrected only by one-way removal. A replay that lost any of these triggers would leave a
    // database where a governed requirement or the evidence history could be rewritten.
    for (const [trigger, label] of [
      ['evidence_requirements_append_only_trg', 'evidence requirements'],
      ['evidence_requirement_document_types_append_only_trg', 'evidence requirement document types'],
      ['encounter_evidence_links_guard_trg', 'encounter evidence links'],
    ] as const) {
      check(
        `the immutability trigger on ${label} is present after a clean replay`,
        replay.triggers.some((line) => line.includes(trigger)),
      )
    }

    // A5.6 §19 — completeness is computed, never stored, and a link copies nothing about the evidence.
    // No completeness-result table, no copied A3 scope on a requirement, and no storage metadata on
    // a link. Asserted structurally so a future migration cannot add one quietly.
    const requirementColumns = replay.columns.filter((line) => line.startsWith('evidence_requirements.'))
    const linkColumns = replay.columns.filter((line) => line.startsWith('encounter_evidence_links.'))
    const copiedScope = requirementColumns.filter((line) =>
      /(payer|tpa|network|product|contract|tariff|service|procedure|diagnosis|jurisdiction|facility)/i.test(line),
    )
    const copiedEvidence = linkColumns.filter((line) => /(storage|content_hash|document_type|source_date|received_at)/i.test(line))
    // validation_runs and validation_findings are A5.7's own tables, asserted below; a completeness
    // result table remains forbidden.
    const resultTables = replay.columns.filter((line) => /^(evidence_completeness|completeness_result)/i.test(line))
    check(
      'evidence requirements copy no A3 scope, links copy no evidence metadata, and no completeness-result table exists, after a clean replay',
      requirementColumns.length > 0 && linkColumns.length > 0 && copiedScope.length === 0 && copiedEvidence.length === 0 && resultTables.length === 0,
      requirementColumns.length === 0 || linkColumns.length === 0
        ? 'the column catalog did not reach the tables, so this absence is unproven'
        : [...copiedScope, ...copiedEvidence, ...resultTables].join(', '),
    )

    // A5.7 — a run and its findings are historical evidence: neither can be updated or deleted, a
    // finding can only be recorded in its run's own transaction, and a run cannot commit empty. A
    // replay that lost any of these would leave validation history editable or incomplete.
    for (const [trigger, label] of [
      ['validation_runs_append_only_trg', 'the append-only trigger on validation runs'],
      ['validation_findings_append_only_trg', 'the append-only trigger on validation findings'],
      ['validation_findings_same_transaction_trg', 'the same-transaction trigger on validation findings'],
      ['validation_runs_require_findings_trg', 'the deferred non-empty-run trigger on validation runs'],
    ] as const) {
      check(`${label} is present after a clean replay`, replay.triggers.some((line) => line.includes(trigger)))
    }

    // A5.7 §13 — the vocabularies, safe-text bounds, sequence rule and every RESTRICT foreign key.
    for (const name of [
      'validation_runs_validator_version_chk',
      'validation_findings_sequence_positive_chk',
      'validation_findings_layer_chk',
      'validation_findings_outcome_chk',
      'validation_findings_finding_code_chk',
      'validation_findings_message_chk',
      'validation_findings_field_path_chk',
      'validation_runs_encounter_id_fkey',
      'validation_runs_facility_id_fkey',
      'validation_runs_facility_regulatory_profile_id_fkey',
      'validation_runs_insurance_membership_id_fkey',
      'validation_runs_payer_id_fkey',
      'validation_runs_tpa_id_fkey',
      'validation_runs_network_id_fkey',
      'validation_runs_insurance_product_id_fkey',
      'validation_runs_provider_contract_id_fkey',
      'validation_runs_tariff_schedule_id_fkey',
      'validation_runs_tariff_schedule_version_id_fkey',
      'validation_runs_created_by_user_id_fkey',
      'validation_findings_validation_run_id_fkey',
      'validation_findings_rule_version_id_fkey',
      'validation_findings_governing_source_version_id_fkey',
      'validation_findings_reference_dataset_version_id_fkey',
      'validation_findings_encounter_activity_id_fkey',
      'validation_findings_encounter_diagnosis_id_fkey',
      'validation_findings_eligibility_verification_id_fkey',
      'validation_findings_prior_authorization_version_id_fkey',
      'validation_findings_authorization_line_id_fkey',
      'validation_findings_evidence_requirement_id_fkey',
      'validation_findings_evidence_artifact_version_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(name)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    for (const name of ['validation_findings_validation_run_id_sequence_key', 'validation_runs_encounter_id_evaluated_at_idx', 'validation_findings_finding_code_idx']) {
      check(`${name} is present after a clean replay`, replay.indexes.some((line) => line.startsWith(`${name}:`)))
    }

    // A5.7 §3/§23 — no run status, no current/latest pointer, no overall outcome or readiness, no
    // organization copy, no sensitive identity copy, no ClaimLine and no generic JSON blob. Asserted
    // structurally so a future migration cannot add one quietly.
    const runColumns = replay.columns.filter((line) => line.startsWith('validation_runs.'))
    const findingColumns = replay.columns.filter((line) => line.startsWith('validation_findings.'))
    const forbiddenRunColumns = runColumns.filter((line) =>
      /\.(status|is_current|is_latest|current|latest|overall_outcome|outcome|readiness|ready|approved_for_submission|payer_accepted|organization_id|member_identifier|policy_identifier|authorization_reference)\b/i.test(line),
    )
    const forbiddenFindingColumns = findingColumns.filter((line) => /\.(claim_line_id|claim_id|readiness|is_current)\b/i.test(line))
    const jsonColumns = [...runColumns, ...findingColumns].filter((line) => /\b(json|jsonb)\b/i.test(line))
    check(
      'validation runs and findings carry no status, current/latest, overall outcome, readiness, organization, sensitive identity, ClaimLine or JSON column after a clean replay',
      runColumns.length > 0 && findingColumns.length > 0 && forbiddenRunColumns.length === 0 && forbiddenFindingColumns.length === 0 && jsonColumns.length === 0,
      runColumns.length === 0 || findingColumns.length === 0
        ? 'the column catalog did not reach the tables, so this absence is unproven'
        : [...forbiddenRunColumns, ...forbiddenFindingColumns, ...jsonColumns].join(', '),
    )

    // A5.8 — the normalized A3-PROV-1 provenance of governed findings. All four tables are append-only,
    // and a row can only be written with its own finding. A replay that lost any of these would leave
    // the decision basis of a historical finding editable, or attachable after the fact.
    const provenanceTables = [
      'validation_finding_rule_provenances',
      'validation_finding_supporting_bindings',
      'validation_finding_matched_applicabilities',
      'validation_finding_reference_dataset_versions',
    ]
    // Trigger names are listed exactly: Postgres truncates an identifier beyond 63 characters, so a
    // derived name could silently stop matching the trigger it means.
    for (const trigger of [
      'validation_finding_rule_provenances_append_only_trg',
      'validation_finding_supporting_bindings_append_only_trg',
      'validation_finding_matched_applicabilities_append_only_trg',
      'validation_finding_reference_dataset_versions_append_only_trg',
      'validation_finding_rule_provenances_same_transaction_trg',
      'validation_finding_supporting_bindings_same_transaction_trg',
      'validation_finding_matched_applicabilities_same_transaction_trg',
      'validation_finding_ref_dataset_versions_same_transaction_trg',
    ]) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const table of provenanceTables) {
      check(`${table}_pkey is present after a clean replay`, replay.constraints.some((line) => line.includes(`${table}_pkey`)))
    }
    // §16 — every provenance foreign key is ON DELETE RESTRICT, and the two label CHECKs survive.
    for (const name of [
      'validation_finding_rule_provenances_contract_version_chk',
      'validation_finding_rule_provenances_policy_version_chk',
      'validation_finding_rule_provenances_validation_finding_id_fkey',
      'validation_finding_rule_provenances_rule_pack_version_id_fkey',
      'validation_finding_rule_provenances_governing_binding_id_fkey',
      'validation_finding_rule_provenances_governing_source_inter_fkey',
      'validation_finding_supporting_bindings_validation_finding__fkey',
      'validation_finding_supporting_bindings_rule_source_binding_fkey',
      'validation_finding_matched_applicabilities_validation_find_fkey',
      'validation_finding_matched_applicabilities_rule_applicabil_fkey',
      'validation_finding_reference_dataset_versions_validation_f_fkey',
      'validation_finding_reference_dataset_versions_reference_da_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(name)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    // §16 — no provenance JSON/JSONB column anywhere in the four tables.
    const provenanceColumns = replay.columns.filter((line) => provenanceTables.some((table) => line.startsWith(`${table}.`)))
    const provenanceJson = provenanceColumns.filter((line) => /\b(json|jsonb)\b/i.test(line))
    check(
      'the four provenance tables carry no JSON or JSONB column after a clean replay',
      provenanceColumns.length > 0 && provenanceJson.length === 0,
      provenanceColumns.length === 0 ? 'the column catalog did not reach the tables, so this absence is unproven' : provenanceJson.join(', '),
    )

    // A5.9 — a readiness assessment is historical business truth: the database refuses UPDATE and
    // DELETE, holds the state vocabulary and the policy label, keeps one assessment per run and policy,
    // and restricts deletion of the run and the actor it names.
    check(
      'pre_claim_readiness_assessments_append_only_trg is present after a clean replay',
      replay.triggers.some((line) => line.endsWith(':pre_claim_readiness_assessments_append_only_trg')),
    )
    for (const name of [
      'pre_claim_readiness_assessments_pkey',
      'pre_claim_readiness_assessments_state_chk',
      'pre_claim_readiness_assessments_policy_version_chk',
      'pre_claim_readiness_assessments_validation_run_id_fkey',
      'pre_claim_readiness_assessments_created_by_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(name)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    check(
      'the one-assessment-per-run-and-policy unique index is present after a clean replay',
      replay.indexes.some((line) => line.startsWith('pre_claim_readiness_assessments_validation_run_id_readiness_key:') && /UNIQUE/i.test(line)),
    )
    // §6 — the assessment copies no counts, reasons, context, claim or payer state, and there is no
    // handoff, reason or current-pointer table: the A6 handoff is a read-time contract.
    const readinessColumns = replay.columns.filter((line) => line.startsWith('pre_claim_readiness_assessments.'))
    const forbiddenReadinessColumns = readinessColumns.filter((line) =>
      /\.(\w*count\w*|\w*reason\w*|encounter_id|facility_id|payer_id|organization_id|is_current|is_latest|current|latest|claim\w*|approved\w*|submitted\w*|status)[:]|[:](json|jsonb)[:]/i.test(line),
    )
    const handoffTables = replay.columns.filter((line) => /^(pre_claim_a6_handoff|a6_handoff|pre_claim_readiness_reason|readiness_current)/i.test(line))
    check(
      'readiness assessments copy no counts, reasons, context, claim or payer state, and no handoff or pointer table exists, after a clean replay',
      readinessColumns.length > 0 && forbiddenReadinessColumns.length === 0 && handoffTables.length === 0,
      readinessColumns.length === 0
        ? 'the column catalog did not reach the table, so this absence is unproven'
        : [...forbiddenReadinessColumns, ...handoffTables].join(', '),
    )

    // A6.1 — the Claim is a stable identity bound to one exact readiness assessment of its own
    // Encounter. The database holds both contract labels, keeps one Claim per assessment, refuses a
    // cross-Encounter binding and refuses any change to the identity or a delete.
    for (const trigger of ['claims_binding_coherence_trg', 'claims_identity_guard_trg']) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'claims_pkey',
      'claims_claim_contract_version_chk',
      'claims_handoff_schema_version_chk',
      'claims_encounter_id_fkey',
      'claims_pre_claim_readiness_assessment_id_fkey',
      'claims_created_by_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(name)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const contractCheck = replay.constraints.find((line) => line.includes('claims_claim_contract_version_chk')) ?? ''
    const handoffCheck = replay.constraints.find((line) => line.includes('claims_handoff_schema_version_chk')) ?? ''
    check(
      'the two Claim CHECKs pin A6-CLAIM-1 and PreClaimA6HandoffV1 after a clean replay',
      contractCheck.includes("'A6-CLAIM-1'") && handoffCheck.includes("'PreClaimA6HandoffV1'"),
      `${contractCheck.slice(0, 120)} | ${handoffCheck.slice(0, 120)}`,
    )
    check(
      'the one-Claim-per-assessment unique index is present after a clean replay',
      replay.indexes.some((line) => line.startsWith('claims_pre_claim_readiness_assessment_id_key:') && /UNIQUE/i.test(line)),
    )
    // §6/§T027 — many Claims may exist for one Encounter, and no A5 context, money, lifecycle,
    // approval, payload or current pointer is copied onto the row.
    check(
      'no unique index on claims.encounter_id after a clean replay',
      !replay.indexes.some((line) => line.startsWith('claims_') && /UNIQUE/i.test(line) && /\(encounter_id\)/.test(line)),
    )
    const claimColumns = replay.columns.filter((line) => line.startsWith('claims.'))
    const allowedClaimColumns = ['id', 'encounter_id', 'pre_claim_readiness_assessment_id', 'claim_contract_version', 'handoff_schema_version', 'created_by_user_id', 'created_at']
    const unexpectedClaimColumns = claimColumns.filter((line) => !allowedClaimColumns.includes(line.slice('claims.'.length).split(':')[0]))
    check(
      'claims carries exactly its seven identity columns after a clean replay',
      claimColumns.length === allowedClaimColumns.length && unexpectedClaimColumns.length === 0,
      claimColumns.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : unexpectedClaimColumns.join(', '),
    )

    // A6.2 — the Claim's draft line and diagnosis structure. Positions, contracts and roles are held by
    // the database; sources must be of the Claim's Encounter and in its bound handoff reference set; a
    // pointer joins an active line and an active diagnosis of the same Claim; history is one-way and
    // nothing is deleted. Exactly four tables, none carrying a copied source fact, price or payload.
    for (const trigger of [
      'claim_lines_insert_guard_trg',
      'claim_lines_source_required_trg',
      'claim_lines_history_guard_trg',
      'claim_line_source_activities_insert_guard_trg',
      'claim_line_source_activities_append_only_trg',
      'claim_diagnoses_insert_guard_trg',
      'claim_diagnoses_history_guard_trg',
      'claim_line_diagnosis_pointers_insert_guard_trg',
      'claim_line_diagnosis_pointers_history_guard_trg',
    ]) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'claim_lines_pkey',
      'claim_lines_sequence_chk',
      'claim_lines_contract_version_chk',
      'claim_lines_claim_id_fkey',
      'claim_lines_created_by_user_id_fkey',
      'claim_line_source_activities_pkey',
      'claim_line_source_activities_claim_line_id_fkey',
      'claim_line_source_activities_encounter_activity_id_fkey',
      'claim_diagnoses_pkey',
      'claim_diagnoses_sequence_chk',
      'claim_diagnoses_contract_version_chk',
      'claim_diagnoses_role_code_chk',
      'claim_diagnoses_claim_id_fkey',
      'claim_diagnoses_encounter_diagnosis_id_fkey',
      'claim_diagnoses_created_by_user_id_fkey',
      'claim_line_diagnosis_pointers_pkey',
      'claim_line_diagnosis_pointers_claim_line_id_fkey',
      'claim_line_diagnosis_pointers_claim_diagnosis_id_fkey',
      'claim_line_diagnosis_pointers_created_by_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const lineContract = replay.constraints.find((line) => line.includes('claim_lines_contract_version_chk')) ?? ''
    const diagnosisContract = replay.constraints.find((line) => line.includes('claim_diagnoses_contract_version_chk')) ?? ''
    const roleCheck = replay.constraints.find((line) => line.includes('claim_diagnoses_role_code_chk')) ?? ''
    check(
      'the A6.2 CHECKs pin A6-LINE-1, A6-DX-1 and exactly PRIMARY, SECONDARY and ADMITTING after a clean replay',
      lineContract.includes("'A6-LINE-1'") && diagnosisContract.includes("'A6-DX-1'") && ['PRIMARY', 'SECONDARY', 'ADMITTING'].every((role) => roleCheck.includes(`'${role}'`)),
      `${lineContract.slice(0, 80)} | ${diagnosisContract.slice(0, 80)} | ${roleCheck.slice(0, 120)}`,
    )
    for (const [name, columns] of [
      ['claim_lines_active_sequence_uidx', '(claim_id, sequence)'],
      ['claim_diagnoses_active_sequence_uidx', '(claim_id, sequence)'],
      ['claim_diagnoses_active_source_uidx', '(claim_id, encounter_diagnosis_id)'],
      ['claim_line_diagnosis_pointers_active_uidx', '(claim_line_id, claim_diagnosis_id)'],
    ] as const) {
      const line = replay.indexes.find((candidate) => candidate.startsWith(`${name}:`)) ?? ''
      check(`${name} is a partial unique index on ${columns} over active rows after a clean replay`, /UNIQUE/i.test(line) && line.includes(columns) && /WHERE \(removed_at IS NULL\)/.test(line), line.slice(0, 200))
    }
    const a62Tables = {
      claim_lines: ['id', 'claim_id', 'sequence', 'claim_line_contract_version', 'removed_at', 'created_by_user_id', 'created_at', 'updated_at'],
      claim_line_source_activities: ['id', 'claim_line_id', 'encounter_activity_id', 'created_at'],
      claim_diagnoses: ['id', 'claim_id', 'encounter_diagnosis_id', 'sequence', 'role_code', 'claim_diagnosis_contract_version', 'removed_at', 'created_by_user_id', 'created_at', 'updated_at'],
      claim_line_diagnosis_pointers: ['id', 'claim_line_id', 'claim_diagnosis_id', 'removed_at', 'created_by_user_id', 'created_at', 'updated_at'],
    }
    for (const [table, allowed] of Object.entries(a62Tables)) {
      const columns = replay.columns.filter((line) => line.startsWith(`${table}.`)).map((line) => line.slice(table.length + 1).split(':')[0])
      const unexpected = columns.filter((column) => !allowed.includes(column))
      check(
        `${table} carries exactly its ${allowed.length} A6.2 columns after a clean replay`,
        columns.length === allowed.length && unexpected.length === 0,
        columns.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : unexpected.join(', '),
      )
    }
    // No other claim-line, claim-diagnosis, lifecycle, payload or submission table exists. The two A6.3
    // pricing tables, the two A6.4 draft tables, the A6.5 review decision table, the A6.7/A6.8 freeze tables
    // and the A6.9 correction link table are owned and verified by their own blocks below, so they are set
    // aside here. So are the two A9.1 claims-exchange profile tables, which are configuration, not claim records.
    // So are the two A9.5 claims-exchange outbox tables, owned and verified by their own block below.
    // So are the two A9.6 claims-exchange transport tables, owned and verified by their own block below.
    // So are the two A9.7 claims-exchange inbound tables, owned and verified by their own block below.
    // So are the two A9.8 claims-exchange reconciliation tables, owned and verified by their own block below.
    // So are the two A9.9 claims-exchange remittance evidence tables, owned and verified by their own block below.
    const claimTables = [
      ...new Set(
        replay.columns.map((line) => line.split('.')[0]).filter((table) => /^claim/.test(table) && !/^claim_(pricing|draft|review)_/.test(table) && !/^claim_freeze/.test(table) && !/^claim_correction/.test(table) && !/^claims_exchange_profile_/.test(table) && !/^claims_exchange_outbox_/.test(table) && !/^claims_exchange_transport_/.test(table) && !/^claims_exchange_inbound_/.test(table) && !/^claims_exchange_reconciliation_/.test(table) && !/^claims_exchange_remittance_(envelopes|interpretations)$/.test(table)),
      ),
    ].sort()
    check(
      'the claim tables are exactly claims plus the four A6.2 tables after a clean replay',
      JSON.stringify(claimTables) === JSON.stringify(['claim_diagnoses', 'claim_line_diagnosis_pointers', 'claim_line_source_activities', 'claim_lines', 'claims']),
      claimTables.join(', '),
    )

    // A6.3 — governed tariff rates and immutable draft pricing runs. Selector, currency, amount, unit and
    // contract are held by the database; an active rate identity is unique (NULLS NOT DISTINCT); rates are
    // written and retired only under an UNVERIFIED version and never deleted; a run prices exactly the
    // Claim's bound commercial lineage, is complete at commit and is append-only with its line results.
    for (const trigger of [
      'tariff_rates_insert_guard_trg',
      'tariff_rates_history_guard_trg',
      'claim_pricing_runs_insert_guard_trg',
      'claim_pricing_runs_append_only_trg',
      'claim_pricing_runs_complete_trg',
      'claim_pricing_line_results_insert_guard_trg',
      'claim_pricing_line_results_append_only_trg',
    ]) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'tariff_rates_pkey',
      'tariff_rates_selector_chk',
      'tariff_rates_currency_chk',
      'tariff_rates_amount_chk',
      'tariff_rates_unit_code_chk',
      'tariff_rates_contract_version_chk',
      'tariff_rates_tariff_schedule_version_id_fkey',
      'tariff_rates_service_id_fkey',
      'tariff_rates_procedure_code_id_fkey',
      'tariff_rates_created_by_user_id_fkey',
      'claim_pricing_runs_pkey',
      'claim_pricing_runs_contract_version_chk',
      'claim_pricing_runs_counts_chk',
      'claim_pricing_runs_result_chk',
      'claim_pricing_runs_fingerprint_chk',
      'claim_pricing_runs_claim_id_fkey',
      'claim_pricing_runs_tariff_schedule_version_id_fkey',
      'claim_pricing_runs_provider_contract_id_fkey',
      'claim_pricing_runs_tariff_schedule_id_fkey',
      'claim_pricing_runs_created_by_user_id_fkey',
      'claim_pricing_line_results_pkey',
      'claim_pricing_line_results_outcome_chk',
      'claim_pricing_line_results_quantity_chk',
      'claim_pricing_line_results_sequence_chk',
      'claim_pricing_line_results_fingerprint_chk',
      'claim_pricing_line_results_pricing_run_id_fkey',
      'claim_pricing_line_results_claim_line_id_fkey',
      'claim_pricing_line_results_encounter_activity_id_fkey',
      'claim_pricing_line_results_tariff_rate_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const rateContract = replay.constraints.find((line) => line.includes('tariff_rates_contract_version_chk')) ?? ''
    const pricingContract = replay.constraints.find((line) => line.includes('claim_pricing_runs_contract_version_chk')) ?? ''
    check(
      'the A6.3 CHECKs pin A6-RATE-1 and A6-PRICE-1 after a clean replay',
      rateContract.includes("'A6-RATE-1'") && pricingContract.includes("'A6-PRICE-1'"),
      `${rateContract.slice(0, 100)} | ${pricingContract.slice(0, 100)}`,
    )
    const rateIdentityIndex = replay.indexes.find((line) => line.startsWith('tariff_rates_active_identity_uidx:')) ?? ''
    check(
      'tariff_rates_active_identity_uidx is a partial NULLS NOT DISTINCT unique index over active rates after a clean replay',
      /UNIQUE/i.test(rateIdentityIndex) && /NULLS NOT DISTINCT/i.test(rateIdentityIndex) && /WHERE \(removed_at IS NULL\)/.test(rateIdentityIndex),
      rateIdentityIndex.slice(0, 220),
    )
    check(
      'one result per line per pricing run is unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('claim_pricing_line_results_pricing_run_id_claim_line_id_key:') && /UNIQUE/i.test(line)),
    )
    const a63Tables = {
      tariff_rates: ['id', 'tariff_schedule_version_id', 'selector_kind', 'service_id', 'procedure_code_id', 'unit_code_key', 'modifier_signature', 'currency_code', 'unit_tariff_amount', 'rate_contract_version', 'removed_at', 'created_by_user_id', 'created_at'],
      claim_pricing_runs: ['id', 'claim_id', 'pricing_contract_version', 'tariff_schedule_version_id', 'provider_contract_id', 'tariff_schedule_id', 'evaluated_at', 'created_by_user_id', 'input_structure_fingerprint', 'overall_result', 'line_count', 'priced_count', 'currency_code', 'total_extended_amount', 'created_at'],
      claim_pricing_line_results: ['id', 'pricing_run_id', 'claim_line_id', 'encounter_activity_id', 'tariff_rate_id', 'line_sequence_at_evaluation', 'outcome', 'unit_tariff_amount', 'quantity_at_evaluation', 'extended_amount', 'currency_code', 'input_fingerprint', 'created_at'],
    }
    for (const [table, allowed] of Object.entries(a63Tables)) {
      const columns = replay.columns.filter((line) => line.startsWith(`${table}.`)).map((line) => line.slice(table.length + 1).split(':')[0])
      const unexpected = columns.filter((column) => !allowed.includes(column))
      check(
        `${table} carries exactly its ${allowed.length} A6.3 columns after a clean replay`,
        columns.length === allowed.length && unexpected.length === 0,
        columns.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : unexpected.join(', '),
      )
    }
    const pricingTables = [...new Set(replay.columns.map((line) => line.split('.')[0]).filter((table) => /^claim_pricing_|^tariff_rate/.test(table)))].sort()
    check(
      'the A6.3 tables are exactly tariff_rates, claim_pricing_runs and claim_pricing_line_results after a clean replay',
      JSON.stringify(pricingTables) === JSON.stringify(['claim_pricing_line_results', 'claim_pricing_runs', 'tariff_rates']),
      pricingTables.join(', '),
    )

    // A6.4 — immutable claim draft assessments and their structured findings. The contract, the four
    // outcomes, the fingerprints, the finding vocabulary and the 1..N ordinals are held by the database; an
    // assessment judges only a pricing run of its own Claim under that Claim's bound readiness assessment,
    // a finding is written with its own assessment about that Claim's rows, both are append-only, and an
    // assessment is complete at commit with REVIEWABLE exactly when no finding is a blocker.
    for (const trigger of [
      'claim_draft_assessments_insert_guard_trg',
      'claim_draft_assessments_append_only_trg',
      'claim_draft_assessments_complete_trg',
      'claim_draft_findings_insert_guard_trg',
      'claim_draft_findings_append_only_trg',
    ]) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'claim_draft_assessments_pkey',
      'claim_draft_assessments_contract_version_chk',
      'claim_draft_assessments_outcome_chk',
      'claim_draft_assessments_fingerprint_chk',
      'claim_draft_assessments_counts_chk',
      'claim_draft_assessments_claim_id_fkey',
      'claim_draft_assessments_pricing_run_id_fkey',
      'claim_draft_assessments_handoff_assessment_id_fkey',
      'claim_draft_assessments_created_by_user_id_fkey',
      'claim_draft_findings_pkey',
      'claim_draft_findings_ordinal_chk',
      'claim_draft_findings_code_chk',
      'claim_draft_findings_severity_chk',
      'claim_draft_findings_owner_scope_chk',
      'claim_draft_findings_draft_assessment_id_fkey',
      'claim_draft_findings_related_claim_line_id_fkey',
      'claim_draft_findings_related_claim_diagnosis_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const draftContract = replay.constraints.find((line) => line.includes('claim_draft_assessments_contract_version_chk')) ?? ''
    const draftOutcome = replay.constraints.find((line) => line.includes('claim_draft_assessments_outcome_chk')) ?? ''
    check(
      'the A6.4 CHECKs pin A6-DRAFT-1 and exactly REVIEWABLE, INCOMPLETE, STALE and INVALID after a clean replay',
      draftContract.includes("'A6-DRAFT-1'") && ['REVIEWABLE', 'INCOMPLETE', 'STALE', 'INVALID'].every((outcome) => draftOutcome.includes(`'${outcome}'`)) && !/APPROV|SUBMIT/i.test(draftOutcome),
      `${draftContract.slice(0, 100)} | ${draftOutcome.slice(0, 160)}`,
    )
    check(
      'one finding per ordinal per assessment is unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('claim_draft_findings_draft_assessment_id_ordinal_key:') && /UNIQUE/i.test(line)),
    )
    const a64Tables = {
      claim_draft_assessments: ['id', 'claim_id', 'pricing_run_id', 'draft_contract_version', 'handoff_assessment_id', 'outcome', 'assembly_fingerprint', 'pricing_input_fingerprint', 'active_line_count', 'active_diagnosis_count', 'finding_count', 'evaluated_at', 'created_by_user_id', 'created_at'],
      claim_draft_findings: ['id', 'draft_assessment_id', 'ordinal', 'finding_code', 'severity', 'owner_scope', 'related_claim_line_id', 'related_claim_diagnosis_id', 'created_at'],
    }
    for (const [table, allowed] of Object.entries(a64Tables)) {
      const columns = replay.columns.filter((line) => line.startsWith(`${table}.`)).map((line) => line.slice(table.length + 1).split(':')[0])
      const unexpected = columns.filter((column) => !allowed.includes(column))
      check(
        `${table} carries exactly its ${allowed.length} A6.4 columns after a clean replay`,
        columns.length === allowed.length && unexpected.length === 0,
        columns.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : unexpected.join(', '),
      )
    }
    const draftTables = [...new Set(replay.columns.map((line) => line.split('.')[0]).filter((table) => /^claim_draft_/.test(table)))].sort()
    check(
      'the A6.4 tables are exactly claim_draft_assessments and claim_draft_findings after a clean replay',
      JSON.stringify(draftTables) === JSON.stringify(['claim_draft_assessments', 'claim_draft_findings']),
      draftTables.join(', '),
    )

    // A6.5 — immutable human review decisions. The contract, the four decision codes, the controlled reason
    // vocabulary, the per-decision shape and the positive sequence are held by the database; a decision is
    // about an assessment of its own Claim at exactly the next Claim-local sequence and at the database's
    // own time, an APPROVE names a REVIEWABLE assessment with its own fingerprint and a separate reviewer, a
    // REVOKE withdraws exactly the latest approval, and the table is append-only.
    for (const trigger of ['claim_review_events_insert_guard_trg', 'claim_review_events_append_only_trg']) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'claim_review_events_pkey',
      'claim_review_events_contract_version_chk',
      'claim_review_events_decision_chk',
      'claim_review_events_sequence_chk',
      'claim_review_events_reason_chk',
      'claim_review_events_shape_chk',
      'claim_review_events_claim_id_fkey',
      'claim_review_events_draft_assessment_id_fkey',
      'claim_review_events_reviewer_user_id_fkey',
      'claim_review_events_referenced_approval_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const reviewContract = replay.constraints.find((line) => line.includes('claim_review_events_contract_version_chk')) ?? ''
    const reviewDecision = replay.constraints.find((line) => line.includes('claim_review_events_decision_chk')) ?? ''
    check(
      'the A6.5 CHECKs pin A6-REVIEW-1 and exactly APPROVE, RETURN, REJECT and REVOKE after a clean replay',
      reviewContract.includes("'A6-REVIEW-1'") && ['APPROVE', 'RETURN', 'REJECT', 'REVOKE'].every((code) => reviewDecision.includes(`'${code}'`)) && !/SUBMIT|APPROVED/i.test(reviewDecision),
      `${reviewContract.slice(0, 100)} | ${reviewDecision.slice(0, 160)}`,
    )
    check(
      'one decision per sequence per claim and one revocation per approval are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('claim_review_events_claim_id_sequence_key:') && /UNIQUE/i.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claim_review_events_referenced_approval_id_key:') && /UNIQUE/i.test(line)),
    )
    const a65Columns = ['id', 'claim_id', 'draft_assessment_id', 'reviewer_user_id', 'decision_code', 'sequence', 'approval_fingerprint', 'reason_code', 'referenced_approval_id', 'reviewed_at', 'review_contract_version', 'created_at']
    const reviewColumns = replay.columns.filter((line) => line.startsWith('claim_review_events.')).map((line) => line.slice('claim_review_events.'.length).split(':')[0])
    check(
      `claim_review_events carries exactly its ${a65Columns.length} A6.5 columns after a clean replay`,
      reviewColumns.length === a65Columns.length && reviewColumns.every((column) => a65Columns.includes(column)),
      reviewColumns.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : reviewColumns.filter((column) => !a65Columns.includes(column)).join(', '),
    )
    const reviewTables = [...new Set(replay.columns.map((line) => line.split('.')[0]).filter((table) => /^claim_review_/.test(table)))].sort()
    check(
      'the A6.5 tables are exactly claim_review_events after a clean replay',
      JSON.stringify(reviewTables) === JSON.stringify(['claim_review_events']),
      reviewTables.join(', '),
    )

    // A6.7 — the immutable claim freeze (ClaimSubmission), its evidence package and ordered entries. The
    // contracts, digest shapes, kind/role vocabulary, version and content-hash rules are held by the
    // database; the insert guards recompute the payload digest, manifest digest and seal and refuse any
    // reference outside the freeze's own lineage; completeness is checked at commit; all three tables are
    // append-only. One freeze per approval, one package per freeze, one entry per ordinal.
    for (const trigger of [
      'claim_freezes_insert_guard_trg',
      'claim_freezes_require_evidence_package_trg',
      'claim_freezes_append_only_trg',
      'claim_freeze_evidence_manifests_insert_guard_trg',
      'claim_freeze_evidence_manifests_append_only_trg',
      'claim_freeze_evidence_entries_insert_guard_trg',
      'claim_freeze_evidence_entries_append_only_trg',
    ]) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'claim_freezes_pkey',
      'claim_freezes_contract_version_chk',
      'claim_freezes_payload_schema_version_chk',
      'claim_freezes_digest_shape_chk',
      'claim_freezes_claim_id_fkey',
      'claim_freezes_draft_assessment_id_fkey',
      'claim_freezes_approval_review_event_id_fkey',
      'claim_freezes_pricing_run_id_fkey',
      'claim_freezes_created_by_user_id_fkey',
      'claim_freeze_evidence_manifests_pkey',
      'claim_freeze_evidence_manifests_contract_version_chk',
      'claim_freeze_evidence_manifests_shape_chk',
      'claim_freeze_evidence_manifests_claim_submission_id_fkey',
      'claim_freeze_evidence_entries_pkey',
      'claim_freeze_evidence_entries_ordinal_chk',
      'claim_freeze_evidence_entries_kind_chk',
      'claim_freeze_evidence_entries_role_chk',
      'claim_freeze_evidence_entries_version_chk',
      'claim_freeze_evidence_entries_content_hash_chk',
      'claim_freeze_evidence_entries_evidence_package_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const freezeContract = replay.constraints.find((line) => line.includes('claim_freezes_contract_version_chk')) ?? ''
    const manifestContract = replay.constraints.find((line) => line.includes('claim_freeze_evidence_manifests_contract_version_chk')) ?? ''
    check(
      'the A6.7 CHECKs pin A6-SUBMISSION-1 and A6-EVIDENCE-1 after a clean replay',
      freezeContract.includes("'A6-SUBMISSION-1'") && manifestContract.includes("'A6-EVIDENCE-1'"),
      `${freezeContract.slice(0, 100)} | ${manifestContract.slice(0, 100)}`,
    )
    check(
      'one freeze per approval, one package per freeze and one entry per ordinal are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('claim_freezes_approval_review_event_id_key:') && /UNIQUE/i.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claim_freeze_evidence_manifests_claim_submission_id_key:') && /UNIQUE/i.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claim_freeze_evidence_entries_evidence_package_id_ordinal_key:') && /UNIQUE/i.test(line)),
    )
    const a67Columns: Record<string, string[]> = {
      claim_freezes: [
        'id',
        'claim_id',
        'draft_assessment_id',
        'approval_review_event_id',
        'pricing_run_id',
        'submission_contract_version',
        'payload_schema_version',
        'approved_assembly_fingerprint',
        'canonical_payload_bytes',
        'payload_sha256',
        'frozen_at',
        'created_by_user_id',
        'created_at',
      ],
      claim_freeze_evidence_manifests: ['id', 'claim_submission_id', 'manifest_contract_version', 'entry_count', 'manifest_bytes', 'manifest_sha256', 'package_seal_sha256', 'created_at'],
      claim_freeze_evidence_entries: ['id', 'evidence_package_id', 'ordinal', 'reference_kind', 'reference_id', 'reference_version_id', 'content_hash', 'evidence_role', 'created_at'],
    }
    for (const [table, allowed] of Object.entries(a67Columns)) {
      const columns = replay.columns.filter((line) => line.startsWith(`${table}.`)).map((line) => line.slice(table.length + 1).split(':')[0])
      check(
        `${table} carries exactly its ${allowed.length} A6.7 columns after a clean replay`,
        columns.length === allowed.length && columns.every((column) => allowed.includes(column)),
        columns.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : columns.filter((column) => !allowed.includes(column)).join(', '),
      )
    }
    // The A6.8 lifecycle table belongs to claim_freezes but is owned and verified by its own block below.
    const freezeTables = [...new Set(replay.columns.map((line) => line.split('.')[0]).filter((table) => /^claim_freeze/.test(table) && !/^claim_freeze_lifecycle/.test(table)))].sort()
    check(
      'the A6.7 tables are exactly claim_freezes and its evidence manifest and entry tables after a clean replay',
      JSON.stringify(freezeTables) === JSON.stringify(['claim_freeze_evidence_entries', 'claim_freeze_evidence_manifests', 'claim_freezes']),
      freezeTables.join(', '),
    )

    // A6.8 — the append-only internal lifecycle events of a frozen submission. The contract, the four event
    // codes, the positive sequence and the event/reason shape are held by the database; an event is recorded
    // at the database's own time, at exactly the next submission-local sequence and only as a legal
    // A6-LIFECYCLE-1 edge from the current disposition; the table is append-only and stores no state.
    for (const trigger of ['claim_freeze_lifecycle_events_insert_guard_trg', 'claim_freeze_lifecycle_events_append_only_trg']) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'claim_freeze_lifecycle_events_pkey',
      'claim_freeze_lifecycle_events_contract_version_chk',
      'claim_freeze_lifecycle_events_event_code_chk',
      'claim_freeze_lifecycle_events_sequence_chk',
      'claim_freeze_lifecycle_events_reason_chk',
      'claim_freeze_lifecycle_events_claim_submission_id_fkey',
      'claim_freeze_lifecycle_events_actor_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const lifecycleContract = replay.constraints.find((line) => line.includes('claim_freeze_lifecycle_events_contract_version_chk')) ?? ''
    const lifecycleEvents = replay.constraints.find((line) => line.includes('claim_freeze_lifecycle_events_event_code_chk')) ?? ''
    check(
      'the A6.8 CHECKs pin A6-LIFECYCLE-1 and exactly PLACE_HOLD, RELEASE_HOLD, AUTHORIZE_RELEASE and WITHDRAW_INTERNAL after a clean replay',
      lifecycleContract.includes("'A6-LIFECYCLE-1'") && ['PLACE_HOLD', 'RELEASE_HOLD', 'AUTHORIZE_RELEASE', 'WITHDRAW_INTERNAL'].every((code) => lifecycleEvents.includes(`'${code}'`)) && !/SEND|SUBMIT|ACK|PAID/i.test(lifecycleEvents),
      `${lifecycleContract.slice(0, 100)} | ${lifecycleEvents.slice(0, 160)}`,
    )
    check(
      'one lifecycle event per sequence per frozen submission is unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('claim_freeze_lifecycle_events_claim_submission_id_sequence_key:') && /UNIQUE/i.test(line)),
    )
    const a68Columns = ['id', 'claim_submission_id', 'sequence', 'event_code', 'reason_code', 'actor_user_id', 'occurred_at', 'lifecycle_contract_version', 'created_at']
    const lifecycleColumns = replay.columns.filter((line) => line.startsWith('claim_freeze_lifecycle_events.')).map((line) => line.slice('claim_freeze_lifecycle_events.'.length).split(':')[0])
    check(
      `claim_freeze_lifecycle_events carries exactly its ${a68Columns.length} A6.8 columns after a clean replay`,
      lifecycleColumns.length === a68Columns.length && lifecycleColumns.every((column) => a68Columns.includes(column)),
      lifecycleColumns.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : lifecycleColumns.filter((column) => !a68Columns.includes(column)).join(', '),
    )
    const lifecycleTables = [...new Set(replay.columns.map((line) => line.split('.')[0]).filter((table) => /lifecycle/.test(table) && /^claim/.test(table)))].sort()
    check(
      'the A6.8 tables are exactly claim_freeze_lifecycle_events after a clean replay',
      JSON.stringify(lifecycleTables) === JSON.stringify(['claim_freeze_lifecycle_events']),
      lifecycleTables.join(', '),
    )

    // A6.9 — append-only correction links between two freezes of one Claim. The contract, the controlled
    // reason vocabulary and two distinct freezes are held by CHECKs; one prior and one correction per freeze
    // by UNIQUE keys (no fork, no join); the insert guard holds database time, the same Claim, distinct draft
    // assessments, strict chronology and growth at the chain's tail; the table is append-only.
    for (const trigger of ['claim_correction_links_insert_guard_trg', 'claim_correction_links_append_only_trg']) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'claim_correction_links_pkey',
      'claim_correction_links_contract_version_chk',
      'claim_correction_links_reason_chk',
      'claim_correction_links_distinct_chk',
      'claim_correction_links_claim_id_fkey',
      'claim_correction_links_prior_submission_id_fkey',
      'claim_correction_links_corrected_submission_id_fkey',
      'claim_correction_links_recorded_by_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const correctionContract = replay.constraints.find((line) => line.includes('claim_correction_links_contract_version_chk')) ?? ''
    const correctionReasons = replay.constraints.find((line) => line.includes('claim_correction_links_reason_chk')) ?? ''
    check(
      'the A6.9 CHECKs pin A6-CORRECTION-1 and exactly the five controlled correction reasons after a clean replay',
      correctionContract.includes("'A6-CORRECTION-1'") && ['CORRECTED_CODING', 'CORRECTED_SOURCE', 'CORRECTED_PRICING', 'CORRECTED_DOCUMENTATION', 'INTERNAL_OTHER'].every((code) => correctionReasons.includes(`'${code}'`)) && /IS NOT NULL/i.test(correctionReasons),
      `${correctionContract.slice(0, 100)} | ${correctionReasons.slice(0, 160)}`,
    )
    check(
      'one correction per prior freeze and one prior per corrected freeze are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('claim_correction_links_prior_submission_id_key:') && /UNIQUE/i.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claim_correction_links_corrected_submission_id_key:') && /UNIQUE/i.test(line)),
    )
    const a69Columns = ['id', 'claim_id', 'prior_submission_id', 'corrected_submission_id', 'reason_code', 'recorded_by_user_id', 'recorded_at', 'contract_version', 'created_at']
    const correctionColumns = replay.columns.filter((line) => line.startsWith('claim_correction_links.')).map((line) => line.slice('claim_correction_links.'.length).split(':')[0])
    check(
      `claim_correction_links carries exactly its ${a69Columns.length} A6.9 columns after a clean replay`,
      correctionColumns.length === a69Columns.length && correctionColumns.every((column) => a69Columns.includes(column)),
      correctionColumns.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : correctionColumns.filter((column) => !a69Columns.includes(column)).join(', '),
    )
    const correctionTables = [...new Set(replay.columns.map((line) => line.split('.')[0]).filter((table) => /correction|successor|supersed|resubmi/.test(table)))].sort()
    check(
      'the A6.9 tables are exactly claim_correction_links after a clean replay',
      JSON.stringify(correctionTables) === JSON.stringify(['claim_correction_links']),
      correctionTables.join(', '),
    )

    // A7.1 — append-only revenue source evidence for exact frozen submissions. The contract, the one accepted
    // kind (INTERNAL_SYNTHETIC), the opaque reference shape and the absent digest are held by CHECKs; the stable
    // identity by a UNIQUE index; the insert guard holds database time and the owning organization; the table is
    // append-only. No amount, payer, status or remittance column or table exists.
    for (const trigger of ['revenue_source_evidence_insert_guard_trg', 'revenue_source_evidence_append_only_trg', 'revenue_source_evidence_no_truncate_trg']) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'revenue_source_evidence_pkey',
      'revenue_source_evidence_version_chk',
      'revenue_source_evidence_kind_chk',
      'revenue_source_evidence_reference_chk',
      'revenue_source_evidence_digest_chk',
      'revenue_source_evidence_organization_id_fkey',
      'revenue_source_evidence_claim_submission_id_fkey',
      'revenue_source_evidence_recorded_by_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const revenueVersion = replay.constraints.find((line) => line.includes('revenue_source_evidence_version_chk')) ?? ''
    const revenueKind = replay.constraints.find((line) => line.includes('revenue_source_evidence_kind_chk')) ?? ''
    const revenueDigest = replay.constraints.find((line) => line.includes('revenue_source_evidence_digest_chk')) ?? ''
    check(
      'the A7.1 CHECKs pin A7-REVENUE-SOURCE-1, INTERNAL_SYNTHETIC only and no source digest after a clean replay',
      revenueVersion.includes("'A7-REVENUE-SOURCE-1'") && revenueKind.includes("'INTERNAL_SYNTHETIC'") && !revenueKind.includes('EXTERNAL_VERIFIED') && /IS NOT NULL/i.test(revenueKind) && /source_digest_sha256 IS NULL/i.test(revenueDigest),
      `${revenueVersion.slice(0, 100)} | ${revenueKind.slice(0, 100)} | ${revenueDigest.slice(0, 80)}`,
    )
    check(
      'one registration per submission, kind, reference and contract is unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('revenue_source_evidence_identity_key:') && /UNIQUE/i.test(line) && /claim_submission_id, source_kind, source_reference, source_version/.test(line)),
    )
    const a71Columns = ['id', 'organization_id', 'claim_submission_id', 'source_kind', 'source_reference', 'source_version', 'source_digest_sha256', 'received_at', 'recorded_by_user_id', 'created_at']
    const revenueColumns = replay.columns.filter((line) => line.startsWith('revenue_source_evidence.')).map((line) => line.slice('revenue_source_evidence.'.length).split(':')[0])
    check(
      `revenue_source_evidence carries exactly its ${a71Columns.length} A7.1 columns after a clean replay`,
      revenueColumns.length === a71Columns.length && revenueColumns.every((column) => a71Columns.includes(column)),
      revenueColumns.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : revenueColumns.filter((column) => !a71Columns.includes(column)).join(', '),
    )
    const revenueTables = [...new Set(replay.columns.map((line) => line.split('.')[0]).filter((table) => /revenue|remittance|payment|receivable|adjudicat|denial|settlement|posting/.test(table) && !/^claims_exchange_remittance_(envelopes|interpretations)$/.test(table)))].sort()
    check(
      'the A7.1 tables are exactly revenue_source_evidence after a clean replay',
      JSON.stringify(revenueTables) === JSON.stringify(['revenue_source_evidence']),
      revenueTables.join(', '),
    )

    // A7.2 — append-only, server-derived classifications of A7.1 source records. The contract, the five codes
    // (external verification disabled), the three outcomes, the six reasons and the fingerprint shape are held by
    // CHECKs; one classification per source and contract by a UNIQUE index; the insert guard holds database
    // time, the source's organization, the re-derived classification and the recomputed fingerprint; the table
    // is append-only and cannot be truncated. No amount, payer, status or verdict column or table exists.
    for (const trigger of ['source_evidence_classifications_insert_guard_trg', 'source_evidence_classifications_append_only_trg', 'source_evidence_classifications_no_truncate_trg']) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'source_evidence_classifications_pkey',
      'source_evidence_classifications_contract_chk',
      'source_evidence_classifications_code_chk',
      'source_evidence_classifications_verified_disabled_chk',
      'source_evidence_classifications_outcome_chk',
      'source_evidence_classifications_reason_chk',
      'source_evidence_classifications_fingerprint_chk',
      'source_evidence_classifications_organization_id_fkey',
      'source_evidence_classifications_source_evidence_id_fkey',
      'source_evidence_classifications_recorded_by_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const classificationContract = replay.constraints.find((line) => line.includes('source_evidence_classifications_contract_chk')) ?? ''
    const classificationCodes = replay.constraints.find((line) => line.includes('source_evidence_classifications_code_chk')) ?? ''
    const classificationVerified = replay.constraints.find((line) => line.includes('source_evidence_classifications_verified_disabled_chk')) ?? ''
    const classificationOutcomes = replay.constraints.find((line) => line.includes('source_evidence_classifications_outcome_chk')) ?? ''
    const classificationReasons = replay.constraints.find((line) => line.includes('source_evidence_classifications_reason_chk')) ?? ''
    check(
      'the A7.2 CHECKs pin A7-EVIDENCE-CLASS-1, the controlled codes, outcomes and reasons, and disable external verification after a clean replay',
      classificationContract.includes("'A7-EVIDENCE-CLASS-1'") &&
        ['INTERNAL_DECLARATION', 'EXTERNAL_SOURCE_UNVERIFIED', 'INSUFFICIENT_CONTEXT', 'UNSUPPORTED_SOURCE'].every((code) => classificationCodes.includes(`'${code}'`)) &&
        /IS NOT NULL/i.test(classificationCodes) &&
        /<> 'EXTERNAL_SOURCE_VERIFIED'/.test(classificationVerified) &&
        ['CLASSIFIED', 'NEEDS_REVIEW', 'UNSUPPORTED'].every((outcome) => classificationOutcomes.includes(`'${outcome}'`)) &&
        ['SYNTHETIC_INTERNAL_SOURCE', 'EXTERNAL_PROOF_ABSENT', 'SOURCE_CONTEXT_MISSING', 'SOURCE_CONTEXT_CONTRADICTORY', 'SOURCE_KIND_UNSUPPORTED', 'SOURCE_CONTRACT_UNSUPPORTED'].every((reason) => classificationReasons.includes(`'${reason}'`)) &&
        /IS NOT NULL/i.test(classificationReasons),
      `${classificationContract.slice(0, 100)} | ${classificationVerified.slice(0, 100)}`,
    )
    check(
      'one classification per source record and contract is unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('source_evidence_classifications_identity_key:') && /UNIQUE/i.test(line) && /source_evidence_id, contract_version/.test(line)),
    )
    const a72Columns = ['id', 'organization_id', 'source_evidence_id', 'contract_version', 'classification_code', 'normalization_outcome', 'reason_code', 'source_fingerprint_sha256', 'recorded_by_user_id', 'recorded_at', 'created_at']
    const classificationColumns = replay.columns.filter((line) => line.startsWith('source_evidence_classifications.')).map((line) => line.slice('source_evidence_classifications.'.length).split(':')[0])
    check(
      `source_evidence_classifications carries exactly its ${a72Columns.length} A7.2 columns after a clean replay`,
      classificationColumns.length === a72Columns.length && classificationColumns.every((column) => a72Columns.includes(column)),
      classificationColumns.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : classificationColumns.filter((column) => !a72Columns.includes(column)).join(', '),
    )
    // The tables the A7.2 migration itself creates, read from its committed file (never by a name pattern, so a later
    // phase's table is never counted as A7.2's), and each must exist after the clean replay (harness correction before
    // CRG-01, as for A8.1).
    const a72Created = [...readFileSync(new URL('../../prisma/migrations/20261022090000_a7_2_evidence_classification/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    const a72ReplayedTables = new Set(replay.columns.map((line) => line.split('.')[0]))
    const classificationTables = a72Created.filter((table) => a72ReplayedTables.has(table))
    check(
      'the A7.2 tables are exactly source_evidence_classifications after a clean replay',
      JSON.stringify(a72Created) === JSON.stringify(['source_evidence_classifications']) && JSON.stringify(classificationTables) === JSON.stringify(a72Created),
      classificationTables.join(', '),
    )

    // A7.3 — append-only internal adjudication-readiness results of A7.2 classifications. The contract, the three
    // storable readiness codes and reasons (no ready, adjudicated, paid or denied code), their pairing and the
    // fingerprint shape are held by CHECKs; one result per classification and contract by a UNIQUE index; the insert
    // guard holds database time, source/classification linkage, the organization, the derivation from the stored
    // classification and the copied fingerprint; the table is append-only and cannot be truncated.
    for (const trigger of ['evidence_gate_results_insert_guard_trg', 'evidence_gate_results_append_only_trg', 'evidence_gate_results_no_truncate_trg']) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'evidence_gate_results_pkey',
      'evidence_gate_results_contract_chk',
      'evidence_gate_results_readiness_chk',
      'evidence_gate_results_reason_chk',
      'evidence_gate_results_pairing_chk',
      'evidence_gate_results_fingerprint_chk',
      'evidence_gate_results_organization_id_fkey',
      'evidence_gate_results_source_evidence_id_fkey',
      'evidence_gate_results_classification_id_fkey',
      'evidence_gate_results_recorded_by_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const gateContract = replay.constraints.find((line) => line.includes('evidence_gate_results_contract_chk')) ?? ''
    const gateReadiness = replay.constraints.find((line) => line.includes('evidence_gate_results_readiness_chk')) ?? ''
    const gateReasons = replay.constraints.find((line) => line.includes('evidence_gate_results_reason_chk')) ?? ''
    check(
      'the A7.3 CHECKs pin A7-ADJ-READINESS-1 and exactly the three readiness codes and reasons, with no positive verdict, after a clean replay',
      gateContract.includes("'A7-ADJ-READINESS-1'") &&
        ['NOT_READY_FOR_ADJUDICATION', 'SOURCE_REQUIRES_REVIEW', 'SOURCE_UNSUPPORTED'].every((code) => gateReadiness.includes(`'${code}'`)) &&
        ['EXTERNAL_ADJUDICATION_EVIDENCE_ABSENT', 'CLASSIFICATION_REVIEW_REQUIRED', 'CLASSIFICATION_UNSUPPORTED'].every((reason) => gateReasons.includes(`'${reason}'`)) &&
        /IS NOT NULL/i.test(gateReadiness) && /IS NOT NULL/i.test(gateReasons) &&
        !/'(READY|READY_FOR_ADJUDICATION|ADJUDICATED|PAID|ALLOWED|DENIED|SETTLED|REMITTED|BALANCE_READY|CONFLICT)'/.test(gateReadiness),
      `${gateContract.slice(0, 100)} | ${gateReadiness.slice(0, 160)}`,
    )
    check(
      'one readiness result per classification and contract is unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('evidence_gate_results_identity_key:') && /UNIQUE/i.test(line) && /classification_id, contract_version/.test(line)),
    )
    const a73Columns = ['id', 'organization_id', 'source_evidence_id', 'classification_id', 'contract_version', 'readiness_code', 'reason_code', 'classification_fingerprint_sha256', 'recorded_by_user_id', 'recorded_at', 'created_at']
    const gateColumns = replay.columns.filter((line) => line.startsWith('evidence_gate_results.')).map((line) => line.slice('evidence_gate_results.'.length).split(':')[0])
    check(
      `evidence_gate_results carries exactly its ${a73Columns.length} A7.3 columns after a clean replay`,
      gateColumns.length === a73Columns.length && gateColumns.every((column) => a73Columns.includes(column)),
      gateColumns.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : gateColumns.filter((column) => !a73Columns.includes(column)).join(', '),
    )
    const gateTables = [...new Set(replay.columns.map((line) => line.split('.')[0]).filter((table) => /(^|_)gate(_|$)|adjudicat/.test(table)))].sort()
    check(
      'the A7.3 tables are exactly evidence_gate_results after a clean replay',
      JSON.stringify(gateTables) === JSON.stringify(['evidence_gate_results']),
      gateTables.join(', '),
    )

    // A7.4 — append-only case snapshots of frozen submissions (header and ordered entries). The contract, the three
    // assembly codes and their counts, the three entry reasons and their link shape, ordinals and the manifest
    // shape are held by CHECKs; one snapshot per submission and contract, one entry per ordinal and per source by
    // UNIQUE indexes; insert guards hold database time, organization and every exact link; a commit-time check
    // holds completeness, order, counts and the manifest digest; both tables are append-only and cannot be
    // truncated.
    for (const trigger of [
      'evidence_case_snapshots_insert_guard_trg',
      'evidence_case_snapshots_completeness_trg',
      'evidence_case_snapshots_append_only_trg',
      'evidence_case_snapshots_no_truncate_trg',
      'evidence_case_entries_insert_guard_trg',
      'evidence_case_entries_append_only_trg',
      'evidence_case_entries_no_truncate_trg',
    ]) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'evidence_case_snapshots_pkey',
      'evidence_case_snapshots_contract_chk',
      'evidence_case_snapshots_code_chk',
      'evidence_case_snapshots_counts_chk',
      'evidence_case_snapshots_code_counts_chk',
      'evidence_case_snapshots_manifest_chk',
      'evidence_case_snapshots_organization_id_fkey',
      'evidence_case_snapshots_claim_submission_id_fkey',
      'evidence_case_snapshots_recorded_by_user_id_fkey',
      'evidence_case_entries_pkey',
      'evidence_case_entries_ordinal_chk',
      'evidence_case_entries_reason_chk',
      'evidence_case_entries_shape_chk',
      'evidence_case_entries_assembly_id_fkey',
      'evidence_case_entries_source_evidence_id_fkey',
      'evidence_case_entries_classification_id_fkey',
      'evidence_case_entries_readiness_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const caseContract = replay.constraints.find((line) => line.includes('evidence_case_snapshots_contract_chk')) ?? ''
    const caseCodes = replay.constraints.find((line) => line.includes('evidence_case_snapshots_code_chk')) ?? ''
    const entryReasons = replay.constraints.find((line) => line.includes('evidence_case_entries_reason_chk')) ?? ''
    check(
      'the A7.4 CHECKs pin A7-REVENUE-CASE-1, exactly the three assembly codes and entry reasons, with no verdict, after a clean replay',
      caseContract.includes("'A7-REVENUE-CASE-1'") &&
        ['INVENTORY_COMPLETE', 'INVENTORY_INCOMPLETE', 'NO_REVENUE_SOURCES'].every((code) => caseCodes.includes(`'${code}'`)) &&
        ['SOURCE_ONLY', 'CLASSIFIED_NO_READINESS', 'LINKED'].every((reason) => entryReasons.includes(`'${reason}'`)) &&
        /IS NOT NULL/i.test(caseCodes) && /IS NOT NULL/i.test(entryReasons) &&
        !/'(READY|READY_FOR_ADJUDICATION|ADJUDICATED|PAID|DENIED|SETTLED|BALANCE)'/.test(caseCodes),
      `${caseContract.slice(0, 100)} | ${caseCodes.slice(0, 160)}`,
    )
    check(
      'one case per submission and contract, one entry per ordinal and per source are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('evidence_case_snapshots_identity_key:') && /UNIQUE/i.test(line) && /claim_submission_id, contract_version/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('evidence_case_entries_ordinal_key:') && /UNIQUE/i.test(line) && /assembly_id, ordinal/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('evidence_case_entries_source_key:') && /UNIQUE/i.test(line) && /assembly_id, source_evidence_id/.test(line)),
    )
    const a74Columns: Record<string, string[]> = {
      evidence_case_snapshots: ['id', 'organization_id', 'claim_submission_id', 'contract_version', 'assembly_code', 'source_count', 'classified_count', 'readiness_count', 'item_count', 'manifest_sha256', 'recorded_by_user_id', 'recorded_at', 'created_at'],
      evidence_case_entries: ['id', 'assembly_id', 'ordinal', 'source_evidence_id', 'classification_id', 'readiness_id', 'item_reason_code'],
    }
    for (const [table, expected] of Object.entries(a74Columns)) {
      const actual = replay.columns.filter((line) => line.startsWith(`${table}.`)).map((line) => line.slice(table.length + 1).split(':')[0])
      check(
        `${table} carries exactly its ${expected.length} A7.4 columns after a clean replay`,
        actual.length === expected.length && actual.every((column) => expected.includes(column)),
        actual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : actual.filter((column) => !expected.includes(column)).join(', '),
      )
    }
    // The A9.8 claims-exchange reconciliation cases are not A7.4 evidence cases; their own block below owns them.
    const caseTables = [...new Set(replay.columns.map((line) => line.split('.')[0]).filter((table) => /(^|_)cases?(_|$)/.test(table) && table !== 'claims_exchange_reconciliation_cases'))].sort()
    check(
      'the A7.4 tables are exactly evidence_case_entries and evidence_case_snapshots after a clean replay',
      JSON.stringify(caseTables) === JSON.stringify(['evidence_case_entries', 'evidence_case_snapshots']),
      caseTables.join(', '),
    )

    // A7.5 — append-only closure-prerequisite assessments of exact case snapshots. The contract, the five outcomes,
    // the five bases, their 1:1 pairing and the digest shape are held by CHECKs; one assessment per case and contract
    // by a UNIQUE index; an insert guard holds database time, organization, the copied digest and the outcome
    // re-derived from the stored case; the table is append-only and cannot be truncated.
    for (const trigger of ['evidence_prereq_results_insert_guard_trg', 'evidence_prereq_results_append_only_trg', 'evidence_prereq_results_no_truncate_trg']) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'evidence_prereq_results_pkey',
      'evidence_prereq_results_contract_chk',
      'evidence_prereq_results_code_chk',
      'evidence_prereq_results_basis_chk',
      'evidence_prereq_results_pairing_chk',
      'evidence_prereq_results_digest_chk',
      'evidence_prereq_results_organization_id_fkey',
      'evidence_prereq_results_evidence_case_id_fkey',
      'evidence_prereq_results_recorded_by_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const prereqContract = replay.constraints.find((line) => line.includes('evidence_prereq_results_contract_chk')) ?? ''
    const prereqCodes = replay.constraints.find((line) => line.includes('evidence_prereq_results_code_chk')) ?? ''
    const prereqBases = replay.constraints.find((line) => line.includes('evidence_prereq_results_basis_chk')) ?? ''
    check(
      'the A7.5 CHECKs pin A7-CLOSURE-PREREQ-1, exactly the five outcomes and five bases, with no closure or payment code, after a clean replay',
      prereqContract.includes("'A7-CLOSURE-PREREQ-1'") &&
        ['NO_SOURCE_BASIS', 'INCOMPLETE_SOURCE_CHAIN', 'EXTERNAL_FINANCIAL_EVIDENCE_ABSENT', 'REVIEW_REQUIRED', 'UNSUPPORTED_SOURCE_BASIS'].every((code) => prereqCodes.includes(`'${code}'`)) &&
        ['NO_REGISTERED_SOURCES', 'SOURCE_LINKS_INCOMPLETE', 'EXTERNAL_REMITTANCE_NOT_ESTABLISHED', 'EVIDENCE_REVIEW_REQUIRED', 'UNSUPPORTED_EVIDENCE'].every((code) => prereqBases.includes(`'${code}'`)) &&
        /IS NOT NULL/i.test(prereqCodes) && /IS NOT NULL/i.test(prereqBases) &&
        !/'(READY|READY_FOR_CLOSURE|CLOSED|PAID|SETTLED|POSTED|BALANCE)'/.test(`${prereqCodes} ${prereqBases}`),
      `${prereqContract.slice(0, 100)} | ${prereqCodes.slice(0, 160)}`,
    )
    check(
      'one assessment per case and contract is unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('evidence_prereq_results_identity_key:') && /UNIQUE/i.test(line) && /evidence_case_id, contract_version/.test(line)),
    )
    const prereqExpected = ['id', 'organization_id', 'evidence_case_id', 'contract_version', 'assessment_code', 'basis_code', 'case_manifest_sha256', 'recorded_by_user_id', 'recorded_at', 'created_at']
    const prereqActual = replay.columns.filter((line) => line.startsWith('evidence_prereq_results.')).map((line) => line.slice('evidence_prereq_results.'.length).split(':')[0])
    check(
      `evidence_prereq_results carries exactly its ${prereqExpected.length} A7.5 columns after a clean replay`,
      prereqActual.length === prereqExpected.length && prereqActual.every((column) => prereqExpected.includes(column)),
      prereqActual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : prereqActual.filter((column) => !prereqExpected.includes(column)).join(', '),
    )
    const prereqTables = [...new Set(replay.columns.map((line) => line.split('.')[0]).filter((table) => /prereq/.test(table)))].sort()
    check('the A7.5 tables are exactly evidence_prereq_results after a clean replay', JSON.stringify(prereqTables) === JSON.stringify(['evidence_prereq_results']), prereqTables.join(', '))

    // A8.1 — append-only exception intakes of exact source records. The contract, the two source kinds with their
    // contracts, the five controlled reasons, the only owner-establishable (kind, reason) pairs, the digest shapes
    // and the deterministic identity are held by CHECKs and a UNIQUE index; an insert guard holds database time,
    // organization, membership, source coherence, the copied digest, the specific owner-backed basis and the identity
    // digest; each enabled reason is paired with its controlled basis; the table is append-only and cannot be truncated.
    for (const trigger of ['exception_intake_records_insert_guard_trg', 'exception_intake_records_append_only_trg', 'exception_intake_records_no_truncate_trg']) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'exception_intake_records_pkey',
      'exception_intake_records_contract_chk',
      'exception_intake_records_source_kind_chk',
      'exception_intake_records_reason_chk',
      'exception_intake_records_pairing_chk',
      'exception_intake_records_basis_chk',
      'exception_intake_records_fingerprint_chk',
      'exception_intake_records_identity_chk',
      'exception_intake_records_organization_id_fkey',
      'exception_intake_records_claim_id_fkey',
      'exception_intake_records_recorded_by_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const intakeContract = replay.constraints.find((line) => line.includes('exception_intake_records_contract_chk')) ?? ''
    const intakeReasons = replay.constraints.find((line) => line.includes('exception_intake_records_reason_chk')) ?? ''
    check(
      'the A8.1 CHECKs pin A8-EXCEPTION-INTAKE-1 and exactly the five controlled reasons, with no payment, denial or closure reason, after a clean replay',
      intakeContract.includes("'A8-EXCEPTION-INTAKE-1'") &&
        ['PROVENANCE_CONFLICT', 'SOURCE_REFERENCE_UNAVAILABLE', 'CONTRACT_VERSION_UNSUPPORTED', 'HISTORICAL_RECORD_INCONSISTENT', 'OPERATOR_REVIEW_REQUIRED'].every((code) => intakeReasons.includes(`'${code}'`)) &&
        /IS NOT NULL/i.test(intakeReasons) &&
        !/'(PAID|DENIED|CLOSED|SETTLED|OVERPAID|UNDERPAID|RESOLVED|ASSIGNED|OPEN)'/.test(intakeReasons),
      `${intakeContract.slice(0, 100)} | ${intakeReasons.slice(0, 160)}`,
    )
    check(
      'one intake per deterministic identity is unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('exception_intake_records_identity_key:') && /UNIQUE/i.test(line) && /\(identity_key\)/.test(line)),
    )
    const intakeExpected = ['id', 'organization_id', 'claim_id', 'contract_version', 'source_kind', 'source_record_id', 'source_contract_version', 'source_fingerprint_sha256', 'exception_reason_code', 'basis_code', 'basis_record_id', 'identity_key', 'recorded_by_user_id', 'recorded_at', 'created_at']
    const intakeActual = replay.columns.filter((line) => line.startsWith('exception_intake_records.')).map((line) => line.slice('exception_intake_records.'.length).split(':')[0])
    check(
      `exception_intake_records carries exactly its ${intakeExpected.length} A8.1 columns after a clean replay`,
      intakeActual.length === intakeExpected.length && intakeActual.every((column) => intakeExpected.includes(column)),
      intakeActual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : intakeActual.filter((column) => !intakeExpected.includes(column)).join(', '),
    )
    const intakeBasis = replay.constraints.find((line) => line.includes('exception_intake_records_basis_chk')) ?? ''
    check(
      'the A8.1 basis CHECK pairs each enabled reason with exactly its owner-backed basis after a clean replay',
      ['UNLINKED_FROZEN_SUBMISSION', 'ASSESSMENT_CASE_ORGANIZATION_MISMATCH', 'ASSESSMENT_CASE_DIGEST_MISMATCH', 'ASSESSMENT_REVIEW_REQUIRED'].every((code) => intakeBasis.includes(`'${code}'`)) && /IS NOT NULL/i.test(intakeBasis),
      intakeBasis.slice(0, 200),
    )
    // The tables the A8.1 migration itself creates, read from its committed file (never by a name pattern, so a later
    // phase's table is never counted as A8.1's), and each must exist after the clean replay.
    const a81Created = [...readFileSync(new URL('../../prisma/migrations/20261028090000_a8_1_exception_intake/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    const replayedTables = new Set(replay.columns.map((line) => line.split('.')[0]))
    const intakeTables = a81Created.filter((table) => replayedTables.has(table))
    check('the A8.1 tables are exactly exception_intake_records after a clean replay', JSON.stringify(a81Created) === JSON.stringify(['exception_intake_records']) && JSON.stringify(intakeTables) === JSON.stringify(a81Created), intakeTables.join(', '))

    // A8.2 — the append-only, numbered triage history of one A8.1 intake. The contract, a positive sequence, the four
    // controlled events and each event's exact shape are held by CHECKs, one number per intake by a UNIQUE index; an
    // insert guard holds database time, the parent's organization and Claim, the acting member, the contiguous
    // sequence, the legal transition and the assignee's current eligibility; the table is append-only and cannot be
    // truncated; every key is ON DELETE RESTRICT.
    for (const trigger of ['exception_triage_events_insert_guard_trg', 'exception_triage_events_append_only_trg', 'exception_triage_events_no_truncate_trg']) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'exception_triage_events_pkey',
      'exception_triage_events_contract_chk',
      'exception_triage_events_sequence_chk',
      'exception_triage_events_event_code_chk',
      'exception_triage_events_shape_chk',
      'exception_triage_events_exception_intake_id_fkey',
      'exception_triage_events_organization_id_fkey',
      'exception_triage_events_claim_id_fkey',
      'exception_triage_events_assigned_member_id_fkey',
      'exception_triage_events_recorded_by_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const triageContract = replay.constraints.find((line) => line.includes('exception_triage_events_contract_chk')) ?? ''
    const triageCodes = replay.constraints.find((line) => line.includes('exception_triage_events_event_code_chk')) ?? ''
    const triageShape = replay.constraints.find((line) => line.includes('exception_triage_events_shape_chk')) ?? ''
    check(
      'the A8.2 CHECKs pin A8-EXCEPTION-TRIAGE-1, exactly the four triage events and their controlled codes, with no investigation, resolution or payment code, after a clean replay',
      triageContract.includes("'A8-EXCEPTION-TRIAGE-1'") &&
        ['TRIAGE_CLASSIFY', 'ASSIGN_OWNER', 'REASSIGN_OWNER', 'RETURN_TO_TRIAGE'].every((code) => triageCodes.includes(`'${code}'`)) &&
        ['PROVENANCE_INTEGRITY', 'SOURCE_REFERENCE', 'CONTRACT_COMPATIBILITY', 'HISTORICAL_COHERENCE', 'HUMAN_REVIEW', 'ROUTINE', 'ELEVATED', 'URGENT', 'ASSIGNEE_UNAVAILABLE', 'ASSIGNMENT_INCORRECT', 'CLASSIFICATION_REVIEW_NEEDED'].every((code) => triageShape.includes(`'${code}'`)) &&
        /IS NOT NULL/i.test(triageCodes) &&
        !/'(INVESTIGAT\w*|RESOLVE\w*|CLOSE\w*|ESCALATE\w*|PAID|DENIED|SETTLED)'/.test(`${triageCodes} ${triageShape}`),
      `${triageContract.slice(0, 100)} | ${triageCodes.slice(0, 160)}`,
    )
    check(
      'one triage event per (intake, sequence) is unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('exception_triage_events_sequence_key:') && /UNIQUE/i.test(line) && /\(exception_intake_id, sequence\)/.test(line)),
    )
    const triageExpected = ['id', 'exception_intake_id', 'organization_id', 'claim_id', 'contract_version', 'sequence', 'event_code', 'category_code', 'priority_code', 'assigned_member_id', 'reason_code', 'recorded_by_user_id', 'recorded_at', 'created_at']
    const triageActual = replay.columns.filter((line) => line.startsWith('exception_triage_events.')).map((line) => line.slice('exception_triage_events.'.length).split(':')[0])
    check(
      `exception_triage_events carries exactly its ${triageExpected.length} A8.2 columns, with no status, current or SLA column, after a clean replay`,
      triageActual.length === triageExpected.length && triageActual.every((column) => triageExpected.includes(column)),
      triageActual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : triageActual.filter((column) => !triageExpected.includes(column)).join(', '),
    )
    // The tables the A8.2 migration itself creates, read from its committed file, and each must exist after the replay.
    const a82Created = [...readFileSync(new URL('../../prisma/migrations/20261031090000_a8_2_exception_triage/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    const triageTables = a82Created.filter((table) => replayedTables.has(table))
    check('the A8.2 tables are exactly exception_triage_events after a clean replay', JSON.stringify(a82Created) === JSON.stringify(['exception_triage_events']) && JSON.stringify(triageTables) === JSON.stringify(a82Created), triageTables.join(', '))

    // A8.3 — the append-only, numbered evidence-link and finding history of one A8.1 intake. The contract, a positive
    // sequence, the two controlled events and each event's exact shape are held by CHECKs, one number per intake and one
    // link per (intake, kind, record) by UNIQUE indexes; an insert guard holds database time, the parent's organization
    // and Claim, the acting membership, the current A8.2 assignment and its eligibility, the contiguous sequence, the
    // evidence reference and the finding's earlier link; the table is append-only and cannot be truncated; every key is
    // ON DELETE RESTRICT.
    for (const trigger of ['exception_investigation_events_insert_guard_trg', 'exception_investigation_events_append_only_trg', 'exception_investigation_events_no_truncate_trg']) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'exception_investigation_events_pkey',
      'exception_investigation_events_contract_chk',
      'exception_investigation_events_sequence_chk',
      'exception_investigation_events_event_code_chk',
      'exception_investigation_events_shape_chk',
      'exception_investigation_events_exception_intake_id_fkey',
      'exception_investigation_events_organization_id_fkey',
      'exception_investigation_events_claim_id_fkey',
      'exception_investigation_events_linked_evidence_event_id_fkey',
      'exception_investigation_events_recorded_by_membership_id_fkey',
      'exception_investigation_events_recorded_by_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const investigationContract = replay.constraints.find((line) => line.includes('exception_investigation_events_contract_chk')) ?? ''
    const investigationCodes = replay.constraints.find((line) => line.includes('exception_investigation_events_event_code_chk')) ?? ''
    const investigationShape = replay.constraints.find((line) => line.includes('exception_investigation_events_shape_chk')) ?? ''
    check(
      'the A8.3 CHECKs pin A8-EXCEPTION-INVESTIGATION-1, exactly the two investigation events, the three evidence kinds with their contracts and the controlled codes, with no resolution or payment code, after a clean replay',
      investigationContract.includes("'A8-EXCEPTION-INVESTIGATION-1'") &&
        ['LINK_EVIDENCE_REFERENCE', 'RECORD_FINDING'].every((code) => investigationCodes.includes(`'${code}'`)) &&
        ['INTAKE_BASIS', 'TRIAGE_EVENT', 'A7_CASE_ASSESSMENT', 'A8-EXCEPTION-INTAKE-1', 'A8-EXCEPTION-TRIAGE-1', 'A7-CLOSURE-PREREQ-1', 'EVIDENCE_CONFIRMS_RECORDED_CONFLICT', 'EVIDENCE_INCONCLUSIVE', 'FURTHER_REVIEW_REQUIRED'].every((code) => investigationShape.includes(`'${code}'`)) &&
        /IS NOT NULL/i.test(investigationCodes) &&
        !/'(RESOLVE\w*|CLOSE\w*|ESCALATE\w*|REMEDIAT\w*|PAID|DENIED|SETTLED)'/.test(`${investigationCodes} ${investigationShape}`),
      `${investigationContract.slice(0, 100)} | ${investigationCodes.slice(0, 160)}`,
    )
    check(
      'one investigation event per (intake, sequence) and one link per (intake, kind, record) are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('exception_investigation_events_sequence_key:') && /UNIQUE/i.test(line) && /\(exception_intake_id, sequence\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('exception_investigation_events_link_key:') && /UNIQUE/i.test(line) && /\(exception_intake_id, evidence_kind, evidence_record_id\)/.test(line)),
    )
    const investigationExpected = [
      'id', 'exception_intake_id', 'organization_id', 'claim_id', 'contract_version', 'sequence', 'event_code', 'evidence_kind', 'evidence_record_id', 'evidence_contract_version',
      'evidence_basis_code', 'linked_evidence_event_id', 'finding_code', 'recorded_by_membership_id', 'recorded_by_user_id', 'recorded_at', 'created_at',
    ]
    const investigationActual = replay.columns.filter((line) => line.startsWith('exception_investigation_events.')).map((line) => line.slice('exception_investigation_events.'.length).split(':')[0])
    check(
      `exception_investigation_events carries exactly its ${investigationExpected.length} A8.3 columns, with no status, resolution, digest or narrative column, after a clean replay`,
      investigationActual.length === investigationExpected.length && investigationActual.every((column) => investigationExpected.includes(column)),
      investigationActual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : investigationActual.filter((column) => !investigationExpected.includes(column)).join(', '),
    )
    // The tables the A8.3 migration itself creates, read from its committed file, and each must exist after the replay.
    const a83Created = [...readFileSync(new URL('../../prisma/migrations/20261103090000_a8_3_exception_investigation/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    const investigationTables = a83Created.filter((table) => replayedTables.has(table))
    check('the A8.3 tables are exactly exception_investigation_events after a clean replay', JSON.stringify(a83Created) === JSON.stringify(['exception_investigation_events']) && JSON.stringify(investigationTables) === JSON.stringify(a83Created), investigationTables.join(', '))

    // A8.5 — the append-only, numbered proposal-and-review history of one A8.1 intake. The contract, a positive sequence,
    // the two controlled events and each event's exact shape are held by CHECKs, one number per intake and one review per
    // proposal by UNIQUE indexes; an insert guard holds database time, the parent's organization and Claim, the acting
    // membership, the current A8.2 assignment, the proposer's and reviewer's permissions, the A8.3 finding, the
    // outstanding proposal, the reviewer's independence and the contiguous sequence; the table is append-only and cannot
    // be truncated; every key is ON DELETE RESTRICT.
    for (const trigger of ['exception_remediation_events_insert_guard_trg', 'exception_remediation_events_append_only_trg', 'exception_remediation_events_no_truncate_trg']) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'exception_remediation_events_pkey',
      'exception_remediation_events_contract_chk',
      'exception_remediation_events_sequence_chk',
      'exception_remediation_events_event_code_chk',
      'exception_remediation_events_shape_chk',
      'exception_remediation_events_exception_intake_id_fkey',
      'exception_remediation_events_organization_id_fkey',
      'exception_remediation_events_claim_id_fkey',
      'exception_remediation_events_a8_3_finding_event_id_fkey',
      'exception_remediation_events_proposal_event_id_fkey',
      'exception_remediation_events_recorded_by_membership_id_fkey',
      'exception_remediation_events_recorded_by_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const remediationContract = replay.constraints.find((line) => line.includes('exception_remediation_events_contract_chk')) ?? ''
    const remediationCodes = replay.constraints.find((line) => line.includes('exception_remediation_events_event_code_chk')) ?? ''
    const remediationShape = replay.constraints.find((line) => line.includes('exception_remediation_events_shape_chk')) ?? ''
    check(
      'the A8.5 CHECKs pin A8-REMEDIATION-PLAN-1, exactly the two remediation events and the controlled action, rationale, decision and reason codes, with no execution, resolution or payment code, after a clean replay',
      remediationContract.includes("'A8-REMEDIATION-PLAN-1'") &&
        ['PROPOSE_ACTION', 'REVIEW_ACTION'].every((code) => remediationCodes.includes(`'${code}'`)) &&
        [
          'REVIEW_SOURCE_PROVENANCE', 'REQUEST_INTERNAL_DOCUMENTATION_CHECK', 'RECHECK_CODING_REFERENCE', 'REFER_FOR_POLICY_REVIEW', 'RECORDED_CONFLICT', 'INSUFFICIENT_EVIDENCE', 'POLICY_CLARIFICATION_NEEDED',
          'APPROVE_PROPOSAL', 'RETURN_PROPOSAL', 'INSUFFICIENT_SUPPORT', 'WRONG_SCOPE', 'NEEDS_MORE_INVESTIGATION',
        ].every((code) => remediationShape.includes(`'${code}'`)) &&
        /IS NOT NULL/i.test(remediationCodes) &&
        !/'(EXECUTE\w*|RESOLVE\w*|CLOSE\w*|ESCALATE\w*|PAID|DENIED|SETTLED|AUTO_APPROVE\w*)'/.test(`${remediationCodes} ${remediationShape}`),
      `${remediationContract.slice(0, 100)} | ${remediationCodes.slice(0, 160)}`,
    )
    check(
      'one remediation event per (intake, sequence) and one review per proposal are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('exception_remediation_events_sequence_key:') && /UNIQUE/i.test(line) && /\(exception_intake_id, sequence\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('exception_remediation_events_proposal_event_id_key:') && /UNIQUE/i.test(line) && /\(proposal_event_id\)/.test(line)),
    )
    const remediationExpected = [
      'id', 'exception_intake_id', 'organization_id', 'claim_id', 'contract_version', 'sequence', 'event_code', 'action_code', 'a8_3_finding_event_id', 'rationale_code', 'proposal_event_id',
      'decision_code', 'review_reason_code', 'recorded_by_membership_id', 'recorded_by_user_id', 'recorded_at', 'created_at',
    ]
    const remediationActual = replay.columns.filter((line) => line.startsWith('exception_remediation_events.')).map((line) => line.slice('exception_remediation_events.'.length).split(':')[0])
    check(
      `exception_remediation_events carries exactly its ${remediationExpected.length} A8.5 columns, with no status, execution, resolution, digest or narrative column, after a clean replay`,
      remediationActual.length === remediationExpected.length && remediationActual.every((column) => remediationExpected.includes(column)),
      remediationActual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : remediationActual.filter((column) => !remediationExpected.includes(column)).join(', '),
    )
    // The tables the A8.5 migration itself creates, read from its committed file, and each must exist after the replay.
    const a85Created = [...readFileSync(new URL('../../prisma/migrations/20261105090000_a8_5_exception_remediation/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    const remediationTables = a85Created.filter((table) => replayedTables.has(table))
    check('the A8.5 tables are exactly exception_remediation_events after a clean replay', JSON.stringify(a85Created) === JSON.stringify(['exception_remediation_events']) && JSON.stringify(remediationTables) === JSON.stringify(a85Created), remediationTables.join(', '))

    // CRG-01 Checkpoint B — the validation scopes, the coding receipts and their manifests, the CRG guards on
    // validation_runs and claim_freezes, and the three version CHECKs redefined under their exact names.
    for (const trigger of [
      'crg_validation_scopes_insert_guard_trg', 'crg_validation_code_receipts_insert_guard_trg', 'crg_validation_receipt_manifests_insert_guard_trg', 'crg_validation_receipt_manifests_verify_trg',
      'crg_validation_runs_scope_guard_trg', 'crg_validation_runs_receipts_complete_trg', 'crg_claim_freezes_scope_guard_trg', 'crg_validation_scopes_append_only_trg', 'crg_validation_scopes_no_truncate_trg',
      'crg_validation_code_receipts_append_only_trg', 'crg_validation_code_receipts_no_truncate_trg', 'crg_validation_receipt_manifests_append_only_trg', 'crg_validation_receipt_manifests_no_truncate_trg',
    ]) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'crg_validation_scopes_class_chk', 'crg_validation_scopes_checkpoint_b_chk', 'crg_validation_scopes_status_chk', 'crg_validation_scopes_contract_chk', 'crg_validation_code_receipts_target_chk',
      'crg_validation_code_receipts_decision_chk', 'crg_validation_code_receipts_contract_chk', 'crg_validation_receipt_manifests_shape_chk', 'claim_freezes_version_pair_chk',
      'crg_validation_code_receipts_validation_run_id_fkey', 'crg_validation_code_receipts_validation_finding_id_fkey', 'crg_validation_code_receipts_reference_dataset_version_id_fkey',
      'crg_validation_code_receipts_membership_id_fkey', 'crg_validation_receipt_manifests_validation_run_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const redefined = ['claims_handoff_schema_version_chk', 'claim_freezes_payload_schema_version_chk', 'claim_freezes_contract_version_chk'].map((name) => replay.constraints.find((line) => line.includes(name)) ?? '')
    const literals = (line: string) => [...line.matchAll(/'([A-Za-z0-9-]+)'::text/g)].map((m) => m[1]).filter((v) => v !== '').sort()
    check(
      'each redefined version CHECK admits exactly its V1 and V2 values after a clean replay',
      JSON.stringify(literals(redefined[0]).filter((v) => /^PreClaimA6Handoff/.test(v))) === JSON.stringify(['PreClaimA6HandoffV1', 'PreClaimA6HandoffV2']) &&
        JSON.stringify(literals(redefined[1])) === JSON.stringify(['A6-PAYLOAD-1', 'A6-PAYLOAD-2']) && JSON.stringify(literals(redefined[2])) === JSON.stringify(['A6-SUBMISSION-1', 'A6-SUBMISSION-2']),
      redefined.map((line) => line.slice(0, 120)).join(' | '),
    )
    check(
      'one receipt per finding, one per run target and one manifest per run are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('crg_validation_code_receipts_finding_key:') && /UNIQUE/i.test(line)) && replay.indexes.some((line) => line.startsWith('crg_validation_code_receipts_target_key:') && /UNIQUE/i.test(line)) &&
        replay.indexes.some((line) => line.startsWith('crg_validation_receipt_manifests_run_key:') && /UNIQUE/i.test(line)) && replay.indexes.some((line) => line.startsWith('crg_validation_scopes_sequence_key:') && /UNIQUE/i.test(line)),
    )
    const crgbCreated = [...readFileSync(new URL('../../prisma/migrations/20261106090000_crg_01b_coding_validation_freeze/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    check(
      'the Checkpoint B tables are exactly crg_validation_code_receipts, crg_validation_receipt_manifests, crg_validation_scopes after a clean replay',
      JSON.stringify(crgbCreated) === JSON.stringify(['crg_validation_code_receipts', 'crg_validation_receipt_manifests', 'crg_validation_scopes']) && crgbCreated.every((table) => replayedTables.has(table)),
      crgbCreated.join(', '),
    )

    // A8.6 — the append-only, numbered report-and-verification history of one A8.1 intake against its one approved A8.5
    // proposal. The contract, a positive sequence, the two controlled events and each event's exact shape are held by
    // CHECKs, one number per intake and one verification per report by UNIQUE indexes; an insert guard holds database
    // time, the parent's organization and Claim, the acting membership, the current A8.2 assignment, the reporter's and
    // verifier's permissions, the approved A8.5 proposal, the 1:1 work code, the A8.3 evidence record and its kind, the
    // outstanding report, the verifier's independence and the contiguous sequence; the table is append-only and cannot be
    // truncated; every key is ON DELETE RESTRICT.
    for (const trigger of ['exception_remediation_work_events_insert_guard_trg', 'exception_remediation_work_events_append_only_trg', 'exception_remediation_work_events_no_truncate_trg']) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'exception_remediation_work_events_pkey',
      'exception_remediation_work_events_contract_chk',
      'exception_remediation_work_events_sequence_chk',
      'exception_remediation_work_events_event_code_chk',
      'exception_remediation_work_events_shape_chk',
      'exception_remediation_work_events_exception_intake_id_fkey',
      'exception_remediation_work_events_organization_id_fkey',
      'exception_remediation_work_events_claim_id_fkey',
      'exception_remediation_work_events_approved_proposal_event__fkey',
      'exception_remediation_work_events_basis_reference_id_fkey',
      'exception_remediation_work_events_work_report_event_id_fkey',
      'exception_remediation_work_events_recorded_by_membership_i_fkey',
      'exception_remediation_work_events_recorded_by_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const workContract = replay.constraints.find((line) => line.includes('exception_remediation_work_events_contract_chk')) ?? ''
    const workCodes = replay.constraints.find((line) => line.includes('exception_remediation_work_events_event_code_chk')) ?? ''
    const workShape = replay.constraints.find((line) => line.includes('exception_remediation_work_events_shape_chk')) ?? ''
    check(
      'the A8.6 CHECKs pin A8-REMEDIATION-WORK-1, exactly the two work events and the controlled work, evidence-kind, verification and reason codes, with no execution, resolution or payment code, after a clean replay',
      workContract.includes("'A8-REMEDIATION-WORK-1'") &&
        ['RECORD_WORK_REPORT', 'VERIFY_WORK_REPORT'].every((code) => workCodes.includes(`'${code}'`)) &&
        [
          'SOURCE_PROVENANCE_REVIEWED', 'DOCUMENTATION_CHECK_REPORTED', 'CODING_REFERENCE_REVIEW_REPORTED', 'POLICY_REVIEW_REFERRED', 'INVESTIGATION_EVIDENCE_LINK', 'INVESTIGATION_FINDING',
          'A8-EXCEPTION-INVESTIGATION-1', 'EVIDENCE_SUPPORTED', 'EVIDENCE_NOT_VERIFIED', 'SOURCE_MISSING', 'SOURCE_MISMATCH', 'INSUFFICIENT_SUPPORT',
        ].every((code) => workShape.includes(`'${code}'`)) &&
        /IS NOT NULL/i.test(workCodes) &&
        !/'(EXECUTE\w*|RESOLVE\w*|CLOSE\w*|ESCALATE\w*|PAID|DENIED|SETTLED|AUTO_\w*)'/.test(`${workCodes} ${workShape}`),
      `${workContract.slice(0, 100)} | ${workCodes.slice(0, 160)}`,
    )
    check(
      'one work event per (intake, sequence) and one verification per report are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('exception_remediation_work_events_sequence_key:') && /UNIQUE/i.test(line) && /\(exception_intake_id, sequence\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('exception_remediation_work_events_work_report_event_id_key:') && /UNIQUE/i.test(line) && /\(work_report_event_id\)/.test(line)),
    )
    const workExpected = [
      'id', 'exception_intake_id', 'organization_id', 'claim_id', 'contract_version', 'sequence', 'event_code', 'approved_proposal_event_id', 'work_code', 'basis_reference_kind', 'basis_reference_id',
      'basis_reference_contract_version', 'work_report_event_id', 'verification_code', 'reason_code', 'recorded_by_membership_id', 'recorded_by_user_id', 'recorded_at', 'created_at',
    ]
    const workActual = replay.columns.filter((line) => line.startsWith('exception_remediation_work_events.')).map((line) => line.slice('exception_remediation_work_events.'.length).split(':')[0])
    check(
      `exception_remediation_work_events carries exactly its ${workExpected.length} A8.6 columns, with no status, execution, resolution, digest or narrative column, after a clean replay`,
      workActual.length === workExpected.length && workActual.every((column) => workExpected.includes(column)),
      workActual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : workActual.filter((column) => !workExpected.includes(column)).join(', '),
    )
    // The tables the A8.6 migration itself creates, read from its committed file, and each must exist after the replay.
    const a86Created = [...readFileSync(new URL('../../prisma/migrations/20261107090000_a8_6_exception_remediation_work/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    const workTables = a86Created.filter((table) => replayedTables.has(table))
    check('the A8.6 tables are exactly exception_remediation_work_events after a clean replay', JSON.stringify(a86Created) === JSON.stringify(['exception_remediation_work_events']) && JSON.stringify(workTables) === JSON.stringify(a86Created), workTables.join(', '))

    // A8.7 — the append-only, numbered request-and-decision history of one A8.1 intake against its one independently
    // verified A8.6 work record. The contract, a positive sequence, the two controlled events and each event's exact shape
    // are held by CHECKs, one number per intake and one decision per request by UNIQUE indexes; an insert guard holds
    // database time, the parent's organization and Claim, the acting membership, the current A8.2 assignment, the
    // requester's and decider's permissions, the verified A8.6 basis on its approved A8.5 plan, the pending request, the
    // decider's independence, the terminal states and the contiguous sequence; the table is append-only and cannot be
    // truncated; every key is ON DELETE RESTRICT.
    for (const trigger of ['exception_resolution_events_insert_guard_trg', 'exception_resolution_events_append_only_trg', 'exception_resolution_events_no_truncate_trg']) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'exception_resolution_events_pkey',
      'exception_resolution_events_contract_chk',
      'exception_resolution_events_sequence_chk',
      'exception_resolution_events_event_code_chk',
      'exception_resolution_events_shape_chk',
      'exception_resolution_events_exception_intake_id_fkey',
      'exception_resolution_events_organization_id_fkey',
      'exception_resolution_events_claim_id_fkey',
      'exception_resolution_events_verification_event_id_fkey',
      'exception_resolution_events_request_event_id_fkey',
      'exception_resolution_events_recorded_by_membership_id_fkey',
      'exception_resolution_events_recorded_by_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const resolutionContract = replay.constraints.find((line) => line.includes('exception_resolution_events_contract_chk')) ?? ''
    const resolutionCodes = replay.constraints.find((line) => line.includes('exception_resolution_events_event_code_chk')) ?? ''
    const resolutionShape = replay.constraints.find((line) => line.includes('exception_resolution_events_shape_chk')) ?? ''
    check(
      'the A8.7 CHECKs pin A8-RESOLUTION-DECISION-1, exactly the two resolution events and the controlled reason, decision and return reason codes, with no execution, closure or payment code, after a clean replay',
      resolutionContract.includes("'A8-RESOLUTION-DECISION-1'") &&
        ['REQUEST_INTERNAL_RESOLUTION', 'DECIDE_INTERNAL_RESOLUTION'].every((code) => resolutionCodes.includes(`'${code}'`)) &&
        ['VERIFIED_INTERNAL_WORK', 'CONFIRM_INTERNAL_RESOLUTION', 'RETURN_FOR_REWORK', 'INSUFFICIENT_SUPPORT', 'SOURCE_INTEGRITY_CONCERN', 'ADDITIONAL_WORK_REQUIRED'].every((code) => resolutionShape.includes(`'${code}'`)) &&
        /IS NOT NULL/i.test(resolutionCodes) &&
        !/'(EXECUTE\w*|CLOSE\w*|ESCALATE\w*|PAID|DENIED|SETTLED|AUTO_\w*)'/.test(`${resolutionCodes} ${resolutionShape}`),
      `${resolutionContract.slice(0, 100)} | ${resolutionCodes.slice(0, 160)}`,
    )
    check(
      'one resolution event per (intake, sequence) and one decision per request are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('exception_resolution_events_sequence_key:') && /UNIQUE/i.test(line) && /\(exception_intake_id, sequence\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('exception_resolution_events_request_event_id_key:') && /UNIQUE/i.test(line) && /\(request_event_id\)/.test(line)),
    )
    const resolutionExpected = [
      'id', 'exception_intake_id', 'organization_id', 'claim_id', 'contract_version', 'sequence', 'event_code', 'verification_event_id', 'request_event_id', 'reason_code', 'decision_code',
      'return_reason_code', 'recorded_by_membership_id', 'recorded_by_user_id', 'recorded_at', 'created_at',
    ]
    const resolutionActual = replay.columns.filter((line) => line.startsWith('exception_resolution_events.')).map((line) => line.slice('exception_resolution_events.'.length).split(':')[0])
    check(
      `exception_resolution_events carries exactly its ${resolutionExpected.length} A8.7 columns, with no status, execution, closure, digest or narrative column, after a clean replay`,
      resolutionActual.length === resolutionExpected.length && resolutionActual.every((column) => resolutionExpected.includes(column)),
      resolutionActual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : resolutionActual.filter((column) => !resolutionExpected.includes(column)).join(', '),
    )
    // The tables the A8.7 migration itself creates, read from its committed file, and each must exist after the replay.
    const a87Created = [...readFileSync(new URL('../../prisma/migrations/20261110090000_a8_7_exception_resolution/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    const resolutionTables = a87Created.filter((table) => replayedTables.has(table))
    check('the A8.7 tables are exactly exception_resolution_events after a clean replay', JSON.stringify(a87Created) === JSON.stringify(['exception_resolution_events']) && JSON.stringify(resolutionTables) === JSON.stringify(a87Created), resolutionTables.join(', '))

    // A8.8 — the append-only, numbered escalation and follow-up history of one A8.1 intake. The contract, a positive
    // sequence, the four controlled events and each event's exact shape are held by CHECKs; one number per intake, one
    // escalation, acknowledgement and return per intake and one (code, source) per follow-up by UNIQUE indexes; an insert
    // guard holds database time, the parent's organization and Claim, the acting membership, the current A8.2 assignment,
    // the A8.7 resolution state, every actor's permission and role, the nominated member's eligibility, the exact cited
    // A8.3/A8.6 source, independence, the terminal state and the contiguous sequence; the table is append-only and cannot
    // be truncated; every key is ON DELETE RESTRICT.
    for (const trigger of ['exception_escalation_events_insert_guard_trg', 'exception_escalation_events_append_only_trg', 'exception_escalation_events_no_truncate_trg']) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'exception_escalation_events_pkey',
      'exception_escalation_events_contract_chk',
      'exception_escalation_events_sequence_chk',
      'exception_escalation_events_event_code_chk',
      'exception_escalation_events_shape_chk',
      'exception_escalation_events_exception_intake_id_fkey',
      'exception_escalation_events_organization_id_fkey',
      'exception_escalation_events_claim_id_fkey',
      'exception_escalation_events_target_member_id_fkey',
      'exception_escalation_events_escalation_event_id_fkey',
      'exception_escalation_events_acknowledgement_event_id_fkey',
      'exception_escalation_events_recorded_by_membership_id_fkey',
      'exception_escalation_events_recorded_by_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const escalationContract = replay.constraints.find((line) => line.includes('exception_escalation_events_contract_chk')) ?? ''
    const escalationCodes = replay.constraints.find((line) => line.includes('exception_escalation_events_event_code_chk')) ?? ''
    const escalationShape = replay.constraints.find((line) => line.includes('exception_escalation_events_shape_chk')) ?? ''
    check(
      'the A8.8 CHECKs pin A8-ESCALATION-1, exactly the four escalation events and the controlled reason, follow-up, source-kind and return reason codes, with no resolution, closure, SLA or payment code, after a clean replay',
      escalationContract.includes("'A8-ESCALATION-1'") &&
        ['ESCALATE_FOR_REVIEW', 'ACKNOWLEDGE_ESCALATION', 'RECORD_FOLLOWUP', 'RETURN_TO_OWNER'].every((code) => escalationCodes.includes(`'${code}'`)) &&
        [
          'NEEDS_SUPERVISOR_REVIEW', 'EVIDENCE_INCOMPLETE', 'POLICY_GUIDANCE_REQUIRED', 'SOURCE_RECHECK_RECORDED', 'ADDITIONAL_INFORMATION_REQUESTED', 'INTERNAL_POLICY_REVIEWED',
          'INVESTIGATION_EVIDENCE_LINK', 'INVESTIGATION_FINDING', 'WORK_REPORT', 'WORK_VERIFICATION', 'FOLLOWUP_RECORDED', 'FURTHER_WORK_REQUIRED',
        ].every((code) => escalationShape.includes(`'${code}'`)) &&
        /IS NOT NULL/i.test(escalationCodes) &&
        !/'(EXECUTE\w*|CLOSE\w*|RESOLVE\w*|REOPEN\w*|SLA\w*|OVERDUE\w*|PAID|DENIED|SETTLED|AUTO_\w*)'/.test(`${escalationCodes} ${escalationShape}`),
      `${escalationContract.slice(0, 100)} | ${escalationCodes.slice(0, 160)}`,
    )
    check(
      'one escalation event per (intake, sequence), one escalation, acknowledgement and return per intake and one (code, source) per follow-up are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('exception_escalation_events_sequence_key:') && /UNIQUE/i.test(line) && /\(exception_intake_id, sequence\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('exception_escalation_events_one_cycle_key:') && /UNIQUE/i.test(line) && /\(exception_intake_id, event_code\)/.test(line) && /WHERE/i.test(line)) &&
        replay.indexes.some((line) => line.startsWith('exception_escalation_events_followup_key:') && /UNIQUE/i.test(line) && /\(exception_intake_id, followup_code, source_event_id\)/.test(line) && /WHERE/i.test(line)),
    )
    const escalationExpected = [
      'id', 'exception_intake_id', 'organization_id', 'claim_id', 'contract_version', 'sequence', 'event_code', 'reason_code', 'target_member_id', 'escalation_event_id',
      'acknowledgement_event_id', 'followup_code', 'source_event_id', 'source_event_kind', 'return_reason_code', 'recorded_by_membership_id', 'recorded_by_user_id', 'recorded_at', 'created_at',
    ]
    const escalationActual = replay.columns.filter((line) => line.startsWith('exception_escalation_events.')).map((line) => line.slice('exception_escalation_events.'.length).split(':')[0])
    check(
      `exception_escalation_events carries exactly its ${escalationExpected.length} A8.8 columns, with no status, timer, SLA, closure, digest or narrative column, after a clean replay`,
      escalationActual.length === escalationExpected.length && escalationActual.every((column) => escalationExpected.includes(column)),
      escalationActual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : escalationActual.filter((column) => !escalationExpected.includes(column)).join(', '),
    )
    // The tables the A8.8 migration itself creates, read from its committed file, and each must exist after the replay.
    const a88Created = [...readFileSync(new URL('../../prisma/migrations/20261111090000_a8_8_exception_escalation/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    const escalationTables = a88Created.filter((table) => replayedTables.has(table))
    check('the A8.8 tables are exactly exception_escalation_events after a clean replay', JSON.stringify(a88Created) === JSON.stringify(['exception_escalation_events']) && JSON.stringify(escalationTables) === JSON.stringify(a88Created), escalationTables.join(', '))

    // A8.9 — the append-only internal closure of one A8.1 intake: at most one per intake. The contract, a positive
    // sequence, the one controlled event and its exact shape (each basis kind with its own reason and owner contract) are
    // held by CHECKs; one number per intake and one closure per intake by UNIQUE indexes; an insert guard holds database
    // time, the parent's organization and Claim, the acting membership and its confirm permission, the assignment, the
    // confirmed A8.7 decision, the confirmer's independence, the A8.8 position and the exact basis, the terminal state and
    // the sequence; the table is append-only and cannot be truncated; every key is ON DELETE RESTRICT.
    for (const trigger of ['exception_closure_events_insert_guard_trg', 'exception_closure_events_append_only_trg', 'exception_closure_events_no_truncate_trg']) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'exception_closure_events_pkey',
      'exception_closure_events_contract_chk',
      'exception_closure_events_sequence_chk',
      'exception_closure_events_event_code_chk',
      'exception_closure_events_shape_chk',
      'exception_closure_events_exception_intake_id_fkey',
      'exception_closure_events_organization_id_fkey',
      'exception_closure_events_claim_id_fkey',
      'exception_closure_events_resolution_decision_event_id_fkey',
      'exception_closure_events_recorded_by_membership_id_fkey',
      'exception_closure_events_recorded_by_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const closureContract = replay.constraints.find((line) => line.includes('exception_closure_events_contract_chk')) ?? ''
    const closureCodes = replay.constraints.find((line) => line.includes('exception_closure_events_event_code_chk')) ?? ''
    const closureShape = replay.constraints.find((line) => line.includes('exception_closure_events_shape_chk')) ?? ''
    check(
      'the A8.9 CHECKs pin A8-CLOSURE-1, exactly the one closure event and the controlled reasons, basis kinds and basis owner contracts, with no reopen, payment or adjudication code, after a clean replay',
      closureContract.includes("'A8-CLOSURE-1'") && closureCodes.includes("'CONFIRM_INTERNAL_CLOSURE'") &&
        ['VERIFIED_INTERNAL_RESOLUTION', 'TERMINAL_FOLLOWUP_REVIEWED', 'RESOLUTION_DECISION', 'ESCALATION_RETURN', 'A8-RESOLUTION-DECISION-1', 'A8-ESCALATION-1'].every((code) => closureShape.includes(`'${code}'`)) &&
        /IS NOT NULL/i.test(closureCodes) && !/'(REOPEN\w*|PAID|DENIED|SETTLED|ADJUDICAT\w*|AUTO_\w*)'/.test(`${closureCodes} ${closureShape}`),
      `${closureContract.slice(0, 100)} | ${closureCodes.slice(0, 160)}`,
    )
    check(
      'one closure event per (intake, sequence) and one closure per intake are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('exception_closure_events_sequence_key:') && /UNIQUE/i.test(line) && /\(exception_intake_id, sequence\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('exception_closure_events_exception_intake_id_key:') && /UNIQUE/i.test(line) && /\(exception_intake_id\)/.test(line)),
    )
    const closureExpected = [
      'id', 'exception_intake_id', 'organization_id', 'claim_id', 'contract_version', 'sequence', 'event_code', 'resolution_decision_event_id', 'basis_reference_kind', 'basis_reference_id',
      'basis_owner_contract_version', 'closure_reason_code', 'recorded_by_membership_id', 'recorded_by_user_id', 'recorded_at', 'created_at',
    ]
    const closureActual = replay.columns.filter((line) => line.startsWith('exception_closure_events.')).map((line) => line.slice('exception_closure_events.'.length).split(':')[0])
    check(
      `exception_closure_events carries exactly its ${closureExpected.length} A8.9 columns, with no status, closed flag, reopen, digest or narrative column, after a clean replay`,
      closureActual.length === closureExpected.length && closureActual.every((column) => closureExpected.includes(column)),
      closureActual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : closureActual.filter((column) => !closureExpected.includes(column)).join(', '),
    )
    // The tables the A8.9 migration itself creates, read from its committed file, and each must exist after the replay.
    const a89Created = [...readFileSync(new URL('../../prisma/migrations/20261112090000_a8_9_exception_closure/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    const closureTables = a89Created.filter((table) => replayedTables.has(table))
    check('the A8.9 tables are exactly exception_closure_events after a clean replay', JSON.stringify(a89Created) === JSON.stringify(['exception_closure_events']) && JSON.stringify(closureTables) === JSON.stringify(a89Created), closureTables.join(', '))

    // A9.1 — two append-only claims-exchange profile tables: the immutable configuration versions of one facility,
    // route and environment, and the numbered register/review/suspend events of that scope. CHECKs hold the contract,
    // the registered route/environment pairs, the reference namespaces, the evidence dates, the fingerprint shape and
    // the exact event shapes with the controlled return and suspension reasons; UNIQUE indexes hold one number per scope,
    // one predecessor per scope (nulls not distinct) and one event of each code per version; insert guards hold database
    // time, coherence, the acting membership and its permission, custody, evidence, the recomputed fingerprint, the
    // predecessor chain, the stale and independence rules and the approval preconditions; a deferred constraint trigger
    // refuses a version committed without its REGISTER_PROFILE event; both tables are append-only and cannot be
    // truncated; every key is ON DELETE RESTRICT.
    for (const trigger of [
      'claims_exchange_profile_versions_insert_guard_trg',
      'claims_exchange_profile_versions_registered_trg',
      'claims_exchange_profile_versions_append_only_trg',
      'claims_exchange_profile_versions_no_truncate_trg',
      'claims_exchange_profile_events_insert_guard_trg',
      'claims_exchange_profile_events_append_only_trg',
      'claims_exchange_profile_events_no_truncate_trg',
    ]) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'claims_exchange_profile_versions_pkey',
      'claims_exchange_profile_versions_contract_chk',
      'claims_exchange_profile_versions_route_chk',
      'claims_exchange_profile_versions_reference_chk',
      'claims_exchange_profile_versions_evidence_chk',
      'claims_exchange_profile_versions_fingerprint_chk',
      'claims_exchange_profile_versions_supersedes_chk',
      'claims_exchange_profile_versions_organization_id_fkey',
      'claims_exchange_profile_versions_facility_id_fkey',
      'claims_exchange_profile_versions_facility_regulatory_profi_fkey',
      'claims_exchange_profile_versions_credential_owner_membersh_fkey',
      'claims_exchange_profile_versions_supersedes_version_id_fkey',
      'claims_exchange_profile_versions_recorded_by_membership_id_fkey',
      'claims_exchange_profile_versions_recorded_by_user_id_fkey',
      'claims_exchange_profile_events_pkey',
      'claims_exchange_profile_events_contract_chk',
      'claims_exchange_profile_events_sequence_chk',
      'claims_exchange_profile_events_shape_chk',
      'claims_exchange_profile_events_version_scope_fkey',
      'claims_exchange_profile_events_prior_event_id_fkey',
      'claims_exchange_profile_events_actor_membership_id_fkey',
      'claims_exchange_profile_events_actor_user_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const profileContracts = replay.constraints.filter((line) => /claims_exchange_profile_(versions|events)_contract_chk/.test(line))
    const profileRoutes = replay.constraints.find((line) => line.includes('claims_exchange_profile_versions_route_chk')) ?? ''
    const profileShape = replay.constraints.find((line) => line.includes('claims_exchange_profile_events_shape_chk')) ?? ''
    check(
      'the A9.1 CHECKs pin A9-PROFILE-1, exactly the two registered routes and their environments and the three controlled events with their decisions and reasons, with no send, transmit, certify or activate code, after a clean replay',
      profileContracts.length === 2 && profileContracts.every((line) => line.includes("'A9-PROFILE-1'")) &&
        ['DUBAI_DHPO_ECLAIMLINK', 'SANDBOX', 'PRODUCTION', 'CONTROLLED_SYNTHETIC', 'SYNTHETIC'].every((code) => profileRoutes.includes(`'${code}'`)) &&
        ['REGISTER_PROFILE', 'REVIEW_CONFIGURATION', 'SUSPEND_CONFIGURATION', 'APPROVE_INTERNAL_CONFIGURATION', 'RETURN_CONFIGURATION', 'EVIDENCE_REVOKED', 'SECURITY_CONCERN'].every((code) => profileShape.includes(`'${code}'`)) &&
        !/'(SEND\w*|TRANSMIT\w*|CERTIF\w*|ACTIVATE\w*|REACTIVATE\w*|CONNECT\w*|LIVE\w*)'/.test(`${profileRoutes} ${profileShape}`),
      `${profileRoutes.slice(0, 120)} | ${profileShape.slice(0, 160)}`,
    )
    check(
      'one event per (scope, sequence), one predecessor per scope, one event of each code per version and the composite version scope are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('claims_exchange_profile_events_sequence_key:') && /UNIQUE/i.test(line) && /\(organization_id, facility_id, route_type, environment, sequence\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_profile_versions_chain_key:') && /UNIQUE/i.test(line) && /NULLS NOT DISTINCT/i.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_profile_events_one_per_code_key:') && /UNIQUE/i.test(line) && /\(profile_version_id, event_code\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_profile_versions_scope_key:') && /UNIQUE/i.test(line)),
    )
    const profileExpected: Record<string, string[]> = {
      claims_exchange_profile_versions: [
        'id', 'organization_id', 'facility_id', 'facility_regulatory_profile_id', 'route_type', 'environment', 'endpoint_profile_reference', 'credential_owner_membership_id', 'credential_secret_reference',
        'certificate_secret_reference', 'onboarding_evidence_reference', 'evidence_issuer', 'evidence_retrieved_on', 'evidence_checksum_sha256', 'evidence_valid_until', 'supersedes_version_id',
        'recorded_by_user_id', 'recorded_by_membership_id', 'contract_version', 'configuration_fingerprint_sha256', 'recorded_at',
      ],
      claims_exchange_profile_events: [
        'id', 'profile_version_id', 'organization_id', 'facility_id', 'route_type', 'environment', 'sequence', 'event_code', 'prior_event_id', 'decision_code', 'reason_code', 'actor_user_id',
        'actor_membership_id', 'contract_version', 'recorded_at',
      ],
    }
    for (const [table, expected] of Object.entries(profileExpected)) {
      const actual = replay.columns.filter((line) => line.startsWith(`${table}.`)).map((line) => line.slice(table.length + 1).split(':')[0])
      check(
        `${table} carries exactly its ${expected.length} A9.1 columns, with no status, current, latest, secret-value or password column, after a clean replay`,
        actual.length === expected.length && actual.every((column) => expected.includes(column)),
        actual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : actual.filter((column) => !expected.includes(column)).join(', '),
      )
    }
    // The tables the A9.1 migration itself creates, read from its committed file, and each must exist after the replay.
    const a91Created = [...readFileSync(new URL('../../prisma/migrations/20261205090000_a9_1_claims_exchange_profile/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    const profileTables = a91Created.filter((table) => replayedTables.has(table))
    check(
      'the A9.1 tables are exactly claims_exchange_profile_events and claims_exchange_profile_versions after a clean replay',
      JSON.stringify(a91Created) === JSON.stringify(['claims_exchange_profile_events', 'claims_exchange_profile_versions']) && JSON.stringify(profileTables) === JSON.stringify(a91Created),
      profileTables.join(', '),
    )


    // A9.5 — two append-only claims-exchange outbox tables: one immutable intent per (organization, submission, route,
    // environment) and its numbered internal events. CHECKs hold the contract, the registered route pairs, the A6
    // contract pair, the digest shapes, the profile pair, the release sequence, the absent mapping columns, the system
    // hold reasons and the exact event shapes; UNIQUE indexes hold the key, one event per sequence, one successor per
    // predecessor and one REGISTER_INTENT per intent; insert guards hold database time, the locked source, digests, seal,
    // frozen header, scope SC1-SC9, the current release, the uncorrected submission, the acting membership and its
    // permission and the transition table; a deferred constraint trigger refuses an intent committed without its
    // REGISTER_INTENT; a write-boundary trigger sorts first on both tables; both are append-only and cannot be
    // truncated; every key is ON DELETE RESTRICT.
    for (const trigger of [
      'claims_exchange_outbox_intents_0_write_boundary_trg',
      'claims_exchange_outbox_intents_insert_guard_trg',
      'claims_exchange_outbox_intents_registered_trg',
      'claims_exchange_outbox_intents_append_only_trg',
      'claims_exchange_outbox_intents_no_truncate_trg',
      'claims_exchange_outbox_events_0_write_boundary_trg',
      'claims_exchange_outbox_events_insert_guard_trg',
      'claims_exchange_outbox_events_append_only_trg',
      'claims_exchange_outbox_events_no_truncate_trg',
    ]) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'claims_exchange_outbox_intents_pkey',
      'claims_exchange_outbox_intents_contract_chk',
      'claims_exchange_outbox_intents_route_chk',
      'claims_exchange_outbox_intents_contract_pair_chk',
      'claims_exchange_outbox_intents_digest_chk',
      'claims_exchange_outbox_intents_profile_chk',
      'claims_exchange_outbox_intents_release_chk',
      'claims_exchange_outbox_intents_mapping_chk',
      'claims_exchange_outbox_intents_hold_chk',
      'claims_exchange_outbox_intents_organization_id_fkey',
      'claims_exchange_outbox_intents_facility_id_fkey',
      'claims_exchange_outbox_intents_facility_regulatory_profil_fkey',
      'claims_exchange_outbox_intents_claim_id_fkey',
      'claims_exchange_outbox_intents_submission_id_fkey',
      'claims_exchange_outbox_intents_profile_version_id_fkey',
      'claims_exchange_outbox_intents_release_event_id_fkey',
      'claims_exchange_outbox_intents_recorded_by_user_id_fkey',
      'claims_exchange_outbox_intents_recorded_by_membership_id_fkey',
      'claims_exchange_outbox_events_pkey',
      'claims_exchange_outbox_events_contract_chk',
      'claims_exchange_outbox_events_sequence_chk',
      'claims_exchange_outbox_events_shape_chk',
      'claims_exchange_outbox_events_prior_chk',
      'claims_exchange_outbox_events_intent_scope_fkey',
      'claims_exchange_outbox_events_prior_event_id_fkey',
      'claims_exchange_outbox_events_actor_user_id_fkey',
      'claims_exchange_outbox_events_actor_membership_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const outboxContracts = replay.constraints.filter((line) => /claims_exchange_outbox_(intents|events)_contract_chk/.test(line))
    const outboxRoutes = replay.constraints.find((line) => line.includes('claims_exchange_outbox_intents_route_chk')) ?? ''
    const outboxHold = replay.constraints.find((line) => line.includes('claims_exchange_outbox_intents_hold_chk')) ?? ''
    const outboxShape = replay.constraints.find((line) => line.includes('claims_exchange_outbox_events_shape_chk')) ?? ''
    check(
      'the A9.5 CHECKs pin A9-OUTBOX-INTENT-1, the two registered routes and their environments, the system and human hold reasons and the four internal events, with no send, transmit, dispatch, deliver, retry or acknowledge code, after a clean replay',
      outboxContracts.length === 2 && outboxContracts.every((line) => line.includes("'A9-OUTBOX-INTENT-1'")) &&
        ['DUBAI_DHPO_ECLAIMLINK', 'SANDBOX', 'PRODUCTION', 'CONTROLLED_SYNTHETIC', 'SYNTHETIC'].every((code) => outboxRoutes.includes(`'${code}'`)) &&
        ['EXTERNAL_CONFORMANCE_PENDING', 'RIGHTS_NOT_ESTABLISHED', 'PROFILE_UNUSABLE'].every((code) => outboxHold.includes(`'${code}'`)) &&
        ['REGISTER_INTENT', 'PLACE_INTERNAL_HOLD', 'CLEAR_INTERNAL_HOLD', 'CANCEL_INTENT', 'RELEASE_CHANGED', 'CORRECTION_REVIEW', 'SECURITY_REVIEW', 'REQUEST_WITHDRAWN', 'SUPERSEDED_BY_CORRECTION', 'GOVERNANCE_DIRECTION'].every((code) => outboxShape.includes(`'${code}'`)) &&
        !/'(SEND\w*|TRANSMIT\w*|DISPATCH\w*|DELIVER\w*|RETRY\w*|ACKNOWLEDGE\w*|SUBMIT\w*)'/.test(`${outboxRoutes} ${outboxHold} ${outboxShape}`),
      `${outboxRoutes.slice(0, 120)} | ${outboxShape.slice(0, 160)}`,
    )
    check(
      'one intent per key, the composite intent scope, one event per (intent, sequence), one successor per predecessor and one REGISTER_INTENT per intent are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('claims_exchange_outbox_intents_key:') && /UNIQUE/i.test(line) && /\(organization_id, submission_id, route_type, environment\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_outbox_intents_id_organization_key:') && /UNIQUE/i.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_outbox_events_intent_id_sequence_key:') && /UNIQUE/i.test(line) && /\(intent_id, sequence\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_outbox_events_prior_event_id_key:') && /UNIQUE/i.test(line) && /prior_event_id IS NOT NULL/i.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_outbox_events_one_register_key:') && /UNIQUE/i.test(line) && /REGISTER_INTENT/.test(line)),
    )
    const outboxExpected: Record<string, string[]> = {
      claims_exchange_outbox_intents: [
        'id', 'organization_id', 'facility_id', 'facility_regulatory_profile_id', 'claim_id', 'submission_id', 'intent_kind', 'route_type', 'environment', 'profile_version_id',
        'profile_fingerprint_sha256', 'submission_contract', 'payload_schema', 'payload_sha256', 'manifest_sha256', 'package_seal_sha256', 'release_event_id', 'release_last_sequence',
        'correction_lineage_digest', 'mapping_package_id', 'mapping_digest', 'hold_reason_code', 'recorded_by_user_id', 'recorded_by_membership_id', 'contract_version', 'recorded_at',
      ],
      claims_exchange_outbox_events: [
        'id', 'intent_id', 'organization_id', 'sequence', 'event_code', 'reason_code', 'prior_event_id', 'actor_user_id', 'actor_membership_id', 'contract_version', 'recorded_at',
      ],
    }
    for (const [table, expected] of Object.entries(outboxExpected)) {
      const actual = replay.columns.filter((line) => line.startsWith(`${table}.`)).map((line) => line.slice(table.length + 1).split(':')[0])
      check(
        `${table} carries exactly its ${expected.length} A9.5 columns, with no status, current, payload-byte, endpoint, credential or delivery column, after a clean replay`,
        actual.length === expected.length && actual.every((column) => expected.includes(column)),
        actual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : actual.filter((column) => !expected.includes(column)).join(', '),
      )
    }
    // The tables the A9.5 migration itself creates, read from its committed file, and each must exist after the replay.
    const a95Created = [...readFileSync(new URL('../../prisma/migrations/20261213090000_a9_5_claims_exchange_outbox/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    const outboxTables = a95Created.filter((table) => replayedTables.has(table))
    check(
      'the A9.5 tables are exactly claims_exchange_outbox_events and claims_exchange_outbox_intents after a clean replay',
      JSON.stringify(a95Created) === JSON.stringify(['claims_exchange_outbox_events', 'claims_exchange_outbox_intents']) && JSON.stringify(outboxTables) === JSON.stringify(a95Created),
      outboxTables.join(', '),
    )

    // A9.6 — two append-only claims-exchange transport tables: one immutable synthetic attempt per A9.5 outbox intent and
    // its numbered events. CHECKs hold the contract, the synthetic route only, the digest shapes, the prepared bytes equal
    // to the frozen payload with a positive length, the NULL mapping columns (change 2.1), the two CRG statuses, the exact
    // event shapes and the fixture fields; UNIQUE indexes hold one attempt per intent, the composite attempt scope, one
    // event per sequence, one successor per predecessor, one CREATE_ATTEMPT and one BEGIN_INVOCATION per attempt; insert
    // guards hold database time, the intent identity, the frozen bytes, the release, the lineage, the acting membership
    // and its permission, the transition table and the two-transaction rule around BEGIN; a deferred constraint trigger
    // refuses an attempt committed without its CREATE_ATTEMPT; a write-boundary trigger sorts first on both tables; both
    // are append-only and cannot be truncated; every key is ON DELETE RESTRICT.
    for (const trigger of [
      'claims_exchange_transport_attempts_0_write_boundary_trg',
      'claims_exchange_transport_attempts_insert_guard_trg',
      'claims_exchange_transport_attempts_created_trg',
      'claims_exchange_transport_attempts_append_only_trg',
      'claims_exchange_transport_attempts_no_truncate_trg',
      'claims_exchange_transport_events_0_write_boundary_trg',
      'claims_exchange_transport_events_insert_guard_trg',
      'claims_exchange_transport_events_append_only_trg',
      'claims_exchange_transport_events_no_truncate_trg',
    ]) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'claims_exchange_transport_attempts_pkey',
      'claims_exchange_transport_attempts_contract_check',
      'claims_exchange_transport_attempts_route_check',
      'claims_exchange_transport_attempts_digest_check',
      'claims_exchange_transport_attempts_prepared_bytes_check',
      'claims_exchange_transport_attempts_mapping_null_check',
      'claims_exchange_transport_attempts_crg_status_check',
      'claims_exchange_transport_attempts_organization_id_fkey',
      'claims_exchange_transport_attempts_facility_id_fkey',
      'claims_exchange_transport_attempts_intent_scope_fkey',
      'claims_exchange_transport_attempts_claim_id_fkey',
      'claims_exchange_transport_attempts_submission_id_fkey',
      'claims_exchange_transport_attempts_profile_version_id_fkey',
      'claims_exchange_transport_attempts_release_event_id_fkey',
      'claims_exchange_transport_attempts_recorded_by_user_id_fkey',
      'claims_exchange_transport_attempts_recorded_by_membership__fkey',
      'claims_exchange_transport_events_pkey',
      'claims_exchange_transport_events_contract_check',
      'claims_exchange_transport_events_shape_check',
      'claims_exchange_transport_events_fixture_check',
      'claims_exchange_transport_events_attempt_scope_fkey',
      'claims_exchange_transport_events_prior_event_id_fkey',
      'claims_exchange_transport_events_actor_user_id_fkey',
      'claims_exchange_transport_events_actor_membership_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const transportContracts = replay.constraints.filter((line) => /claims_exchange_transport_(attempts|events)_contract_check/.test(line))
    const transportRoute = replay.constraints.find((line) => line.includes('claims_exchange_transport_attempts_route_check')) ?? ''
    const transportMapping = replay.constraints.find((line) => line.includes('claims_exchange_transport_attempts_mapping_null_check')) ?? ''
    const transportShape = replay.constraints.find((line) => line.includes('claims_exchange_transport_events_shape_check')) ?? ''
    const transportFixture = replay.constraints.find((line) => line.includes('claims_exchange_transport_events_fixture_check')) ?? ''
    check(
      'the A9.6 CHECKs pin A9-TRANSPORT-ATTEMPT-1, the synthetic route only, NULL mapping columns, the five events with their reasons and the four synthetic fixtures, with no send, transmit, dispatch, deliver, retry, acknowledge or live code, after a clean replay',
      transportContracts.length === 2 && transportContracts.every((line) => line.includes("'A9-TRANSPORT-ATTEMPT-1'")) &&
        ['CONTROLLED_SYNTHETIC', 'SYNTHETIC'].every((code) => transportRoute.includes(`'${code}'`)) &&
        !['DUBAI_DHPO_ECLAIMLINK', 'SANDBOX', 'PRODUCTION'].some((code) => transportRoute.includes(`'${code}'`)) &&
        /mapping_contract IS NULL/i.test(transportMapping) && /mapping_digest IS NULL/i.test(transportMapping) &&
        ['CREATE_ATTEMPT', 'BEGIN_INVOCATION', 'RECORD_SYNTHETIC_OBSERVATION', 'ABANDON_BEFORE_START', 'REFER_TO_A9_8', 'REQUEST_WITHDRAWN', 'OWNER_STATE_CHANGED', 'GOVERNANCE_DIRECTION', 'SYNTHETIC_TIMEOUT', 'CORRELATION_MISMATCH', 'OUTCOME_NOT_RECORDED'].every((code) => transportShape.includes(`'${code}'`)) &&
        ['SYN-OBSERVED-1', 'SYN-TIMEOUT-1', 'SYN-WRONG-CORRELATION-1', 'SYN-ABORT-AFTER-BEGIN-1'].every((code) => transportFixture.includes(`'${code}'`)) &&
        !/'(SEND\w*|TRANSMIT\w*|DISPATCH\w*|DELIVER\w*|RETRY\w*|ACKNOWLEDGE\w*|SUBMIT\w*|LIVE\w*)'/.test(`${transportRoute} ${transportShape} ${transportFixture}`),
      `${transportRoute.slice(0, 120)} | ${transportShape.slice(0, 160)}`,
    )
    check(
      'one attempt per intent, the composite attempt scope, one event per (attempt, sequence), one successor per predecessor, one CREATE_ATTEMPT and one BEGIN_INVOCATION per attempt are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('claims_exchange_transport_attempts_outbox_intent_id_key:') && /UNIQUE/i.test(line) && /\(outbox_intent_id\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_transport_attempts_scope_key:') && /UNIQUE/i.test(line) && /\(id, organization_id, facility_id\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_transport_events_attempt_id_sequence_key:') && /UNIQUE/i.test(line) && /\(attempt_id, sequence\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_transport_events_prior_event_id_key:') && /UNIQUE/i.test(line) && /prior_event_id IS NOT NULL/i.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_transport_events_one_create_key:') && /UNIQUE/i.test(line) && /CREATE_ATTEMPT/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_transport_events_one_begin_key:') && /UNIQUE/i.test(line) && /BEGIN_INVOCATION/.test(line)),
    )
    const transportExpected: Record<string, string[]> = {
      claims_exchange_transport_attempts: [
        'id', 'organization_id', 'facility_id', 'outbox_intent_id', 'claim_id', 'submission_id', 'route_type', 'environment', 'profile_version_id',
        'profile_fingerprint_sha256', 'payload_sha256', 'manifest_sha256', 'package_seal_sha256', 'prepared_bytes_sha256', 'prepared_bytes_length',
        'release_event_id', 'correction_lineage_digest', 'crg_coding_status', 'mapping_contract', 'mapping_digest', 'recorded_by_user_id',
        'recorded_by_membership_id', 'contract_version', 'recorded_at',
      ],
      claims_exchange_transport_events: [
        'id', 'attempt_id', 'organization_id', 'facility_id', 'sequence', 'event_code', 'reason_code', 'prior_event_id', 'synthetic_fixture_id',
        'observed_sha256', 'actor_user_id', 'actor_membership_id', 'contract_version', 'recorded_at',
      ],
    }
    for (const [table, expected] of Object.entries(transportExpected)) {
      const actual = replay.columns.filter((line) => line.startsWith(`${table}.`)).map((line) => line.slice(table.length + 1).split(':')[0])
      check(
        `${table} carries exactly its ${expected.length} A9.6 columns, with no status, state, current, payload-byte, endpoint, credential, external transaction or acknowledgement column, after a clean replay`,
        actual.length === expected.length && actual.every((column) => expected.includes(column)),
        actual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : actual.filter((column) => !expected.includes(column)).join(', '),
      )
    }
    // The tables the A9.6 migration itself creates, read from its committed file, and each must exist after the replay.
    const a96Created = [...readFileSync(new URL('../../prisma/migrations/20261215090000_a9_6_claims_exchange_transport/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    const transportTables = a96Created.filter((table) => replayedTables.has(table))
    check(
      'the A9.6 tables are exactly claims_exchange_transport_attempts and claims_exchange_transport_events after a clean replay',
      JSON.stringify(a96Created) === JSON.stringify(['claims_exchange_transport_attempts', 'claims_exchange_transport_events']) && JSON.stringify(transportTables) === JSON.stringify(a96Created),
      transportTables.join(', '),
    )

    // A9.7 — two append-only claims-exchange inbound tables: one controlled synthetic inbound envelope (exact bounded
    // bytes and their SHA-256) and exactly one immutable normalization. CHECKs hold the contract, the synthetic source and
    // format, the identity encoding, the canonical message id, 1–8192 bytes, the digest shapes, the closed vocabularies,
    // the Q1 combinations (BOUND names an attempt and no quarantine reason; QUARANTINED names no attempt; UNMAPPED_SIGNAL
    // iff UNMAPPED_CODE; a malformed fixture has no source code), and the fixed signal map; UNIQUE indexes hold one
    // envelope per (organization, source, message id), the composite envelope scope and one normalization per envelope;
    // insert guards hold database time, the recomputed digest, the facility's organization, the actor's own membership,
    // the same-transaction pair, the raw digest and a BEGIN_INVOCATION behind every BOUND row; a deferred constraint
    // trigger refuses an envelope committed without its normalization; a write-boundary trigger sorts first on both
    // tables; both are append-only and cannot be truncated; every key is ON DELETE RESTRICT.
    for (const trigger of [
      'claims_exchange_inbound_envelopes_0_write_boundary_trg',
      'claims_exchange_inbound_envelopes_insert_guard_trg',
      'claims_exchange_inbound_envelopes_normalized_trg',
      'claims_exchange_inbound_envelopes_append_only_trg',
      'claims_exchange_inbound_envelopes_no_truncate_trg',
      'claims_exchange_inbound_normalizations_0_write_boundary_trg',
      'claims_exchange_inbound_normalizations_insert_guard_trg',
      'claims_exchange_inbound_normalizations_append_only_trg',
      'claims_exchange_inbound_normalizations_no_truncate_trg',
    ]) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'claims_exchange_inbound_envelopes_pkey',
      'claims_exchange_inbound_envelopes_contract_check',
      'claims_exchange_inbound_envelopes_encoding_check',
      'claims_exchange_inbound_envelopes_message_id_check',
      'claims_exchange_inbound_envelopes_bytes_check',
      'claims_exchange_inbound_envelopes_digest_check',
      'claims_exchange_inbound_envelopes_organization_id_fkey',
      'claims_exchange_inbound_envelopes_facility_id_fkey',
      'claims_exchange_inbound_envelopes_recorded_by_user_id_fkey',
      'claims_exchange_inbound_envelopes_recorded_by_membership_fkey',
      'claims_exchange_inbound_normalizations_pkey',
      'claims_exchange_inbound_normalizations_contract_check',
      'claims_exchange_inbound_normalizations_values_check',
      'claims_exchange_inbound_normalizations_bound_check',
      'claims_exchange_inbound_normalizations_quarantined_check',
      'claims_exchange_inbound_normalizations_signal_reason_check',
      'claims_exchange_inbound_normalizations_signal_map_check',
      'claims_exchange_inbound_normalizations_malformed_check',
      'claims_exchange_inbound_normalizations_envelope_scope_fkey',
      'claims_exchange_inbound_normalizations_attempt_scope_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const inboundContracts = replay.constraints.filter((line) => /claims_exchange_inbound_(envelopes|normalizations)_contract_check/.test(line))
    const inboundEncoding = replay.constraints.find((line) => line.includes('claims_exchange_inbound_envelopes_encoding_check')) ?? ''
    const inboundValues = replay.constraints.find((line) => line.includes('claims_exchange_inbound_normalizations_values_check')) ?? ''
    const inboundMap = replay.constraints.find((line) => line.includes('claims_exchange_inbound_normalizations_signal_map_check')) ?? ''
    check(
      'the A9.7 CHECKs pin A9-INBOUND-EVIDENCE-1, the controlled synthetic source and format, identity encoding only, the two correlations, five signals, one signal reason, four quarantine reasons and the four mapped codes, with no adjudication, payment, remittance, denial, approval or resolved code, after a clean replay',
      inboundContracts.length === 2 && inboundContracts.every((line) => line.includes("'A9-INBOUND-EVIDENCE-1'")) &&
        inboundContracts.some((line) => line.includes("'SBN-SYN-INBOUND-01'") && line.includes("'SBN-SYN-ACK-1'") && line.includes("'CONTROLLED_SYNTHETIC'")) &&
        inboundEncoding.includes("'identity'") && !/'(gzip|deflate|br|base64)'/i.test(inboundEncoding) &&
        ['BOUND', 'QUARANTINED', 'RECEIPT_OBSERVED', 'FORMAT_REJECTION_OBSERVED', 'BUSINESS_REJECTION_OBSERVED', 'PROCESSING_PENDING_OBSERVED', 'UNMAPPED_SIGNAL', 'UNMAPPED_CODE', 'MALFORMED_FIXTURE', 'ATTEMPT_NOT_FOUND', 'SCOPE_MISMATCH', 'ATTEMPT_NOT_BEGUN'].every((code) => inboundValues.includes(`'${code}'`)) &&
        ['SYN_ACK_RECEIPT', 'SYN_REJECT_FORMAT', 'SYN_REJECT_BUSINESS', 'SYN_STATUS_PENDING'].every((code) => inboundMap.includes(`'${code}'`)) &&
        !/'(\w*ADJUDICAT\w*|\w*PAID\w*|PAYMENT\w*|REMITTANCE\w*|DENIED\w*|APPROVED\w*|RESOLVED\w*|CONTRADICTORY_OWNER_FACTS)'/.test(`${inboundValues} ${inboundMap}`),
      `${inboundValues.slice(0, 160)} | ${inboundMap.slice(0, 120)}`,
    )
    check(
      'one envelope per (organization, source, message id), the composite envelope scope and one normalization per envelope are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('claims_exchange_inbound_envelopes_message_key:') && /UNIQUE/i.test(line) && /\(organization_id, fixture_source_id, fixture_message_id\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_inbound_envelopes_scope_key:') && /UNIQUE/i.test(line) && /\(id, organization_id, facility_id\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_inbound_normalizations_envelope_id_key:') && /UNIQUE/i.test(line) && /\(envelope_id\)/.test(line)),
    )
    const inboundExpected: Record<string, string[]> = {
      claims_exchange_inbound_envelopes: [
        'id', 'organization_id', 'facility_id', 'fixture_source_id', 'fixture_message_id', 'fixture_manifest_sha256', 'content_encoding',
        'envelope_bytes', 'envelope_sha256', 'format_literal', 'source_authority', 'recorded_by_user_id', 'recorded_by_membership_id',
        'contract_version', 'recorded_at',
      ],
      claims_exchange_inbound_normalizations: [
        'id', 'envelope_id', 'organization_id', 'facility_id', 'matched_attempt_id', 'correlation', 'quarantine_reason', 'normalized_signal',
        'signal_reason', 'source_signal_code', 'raw_envelope_sha256', 'normalizer_contract', 'recorded_at',
      ],
    }
    for (const [table, expected] of Object.entries(inboundExpected)) {
      const actual = replay.columns.filter((line) => line.startsWith(`${table}.`)).map((line) => line.slice(table.length + 1).split(':')[0])
      check(
        `${table} carries exactly its ${expected.length} A9.7 columns, with no status, state, current, latest, resolved, payer, adjudication, payment or external transaction column, after a clean replay`,
        actual.length === expected.length && actual.every((column) => expected.includes(column)),
        actual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : actual.filter((column) => !expected.includes(column)).join(', '),
      )
    }
    // The tables the A9.7 migration itself creates, read from its committed file, and each must exist after the replay.
    const a97Created = [...readFileSync(new URL('../../prisma/migrations/20261218090000_a9_7_claims_exchange_inbound/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    const inboundTables = a97Created.filter((table) => replayedTables.has(table))
    check(
      'the A9.7 tables are exactly claims_exchange_inbound_envelopes and claims_exchange_inbound_normalizations after a clean replay',
      JSON.stringify(a97Created) === JSON.stringify(['claims_exchange_inbound_envelopes', 'claims_exchange_inbound_normalizations']) && JSON.stringify(inboundTables) === JSON.stringify(a97Created),
      inboundTables.join(', '),
    )
    // A9.8 — two append-only claims-exchange reconciliation tables: one immutable case per A9.6 attempt and its ordered
    // events, each with a source checkpoint digest. CHECKs hold the contract, the synthetic route, the exact shape and
    // controlled reason of each event, the digest shape and the counts; UNIQUE indexes hold one case per attempt, one number
    // and one successor per event and one OPEN_CASE per case; insert guards hold database time, the A9.6 and A9.5 identity,
    // the A9.6 event head, the acting membership, the sequence, the predecessor, the transition and the changed checkpoint;
    // a deferred constraint trigger refuses a case committed without its OPEN_CASE; a write-boundary trigger sorts first on
    // both tables; both are append-only and cannot be truncated; every key is ON DELETE RESTRICT.
    for (const trigger of [
      'claims_exchange_reconciliation_cases_0_write_boundary_trg',
      'claims_exchange_reconciliation_cases_insert_guard_trg',
      'claims_exchange_reconciliation_cases_opened_trg',
      'claims_exchange_reconciliation_cases_append_only_trg',
      'claims_exchange_reconciliation_cases_no_truncate_trg',
      'claims_exchange_reconciliation_events_0_write_boundary_trg',
      'claims_exchange_reconciliation_events_insert_guard_trg',
      'claims_exchange_reconciliation_events_append_only_trg',
      'claims_exchange_reconciliation_events_no_truncate_trg',
    ]) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'claims_exchange_reconciliation_cases_pkey',
      'claims_exchange_reconciliation_cases_contract_check',
      'claims_exchange_reconciliation_cases_route_check',
      'claims_exchange_reconciliation_cases_organization_id_fkey',
      'claims_exchange_reconciliation_cases_facility_id_fkey',
      'claims_exchange_reconciliation_cases_attempt_scope_fkey',
      'claims_exchange_reconciliation_cases_opened_by_fkey',
      'claims_exchange_reconciliation_events_pkey',
      'claims_exchange_reconciliation_events_contract_check',
      'claims_exchange_reconciliation_events_shape_check',
      'claims_exchange_reconciliation_events_snapshot_check',
      'claims_exchange_reconciliation_events_mixed_check',
      'claims_exchange_reconciliation_events_case_scope_fkey',
      'claims_exchange_reconciliation_events_prior_event_id_fkey',
      'claims_exchange_reconciliation_events_actor_user_id_fkey',
      'claims_exchange_reconciliation_events_actor_membership_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const reconContracts = replay.constraints.filter((line) => /claims_exchange_reconciliation_(cases|events)_contract_check/.test(line))
    const reconRoute = replay.constraints.find((line) => line.includes('claims_exchange_reconciliation_cases_route_check')) ?? ''
    const reconShape = replay.constraints.find((line) => line.includes('claims_exchange_reconciliation_events_shape_check')) ?? ''
    check(
      'the A9.8 CHECKs pin A9-RECONCILIATION-1, the controlled synthetic route, the six events and the three reason families, with no retry, resend, delivery, payer or payment code, after a clean replay',
      reconContracts.length === 2 && reconContracts.every((line) => line.includes("'A9-RECONCILIATION-1'")) &&
        reconRoute.includes("'CONTROLLED_SYNTHETIC'") && reconRoute.includes("'SYNTHETIC'") &&
        ['OPEN_CASE', 'RECORD_SNAPSHOT', 'PLACE_HUMAN_HOLD', 'RELEASE_HUMAN_HOLD', 'CLOSE_UNRESOLVED', 'REOPEN_NEW_EVIDENCE', 'INVOCATION_UNKNOWN', 'REFERRED_UNRESOLVED', 'MIXED_SYNTHETIC_SIGNALS', 'SOURCE_CONFLICT', 'PENDING_INVESTIGATION', 'NO_EXTERNAL_PROOF', 'PENDING_FUTURE_PROVIDER_CHECK', 'OPERATOR_DIRECTION'].every((code) => reconShape.includes(`'${code}'`)) &&
        !/'(\w*RETRY\w*|\w*RESEND\w*|\w*DELIVERED\w*|SENT|NOT_SENT|\w*PAID\w*|PAYMENT\w*|DENIED\w*|ACCEPTED\w*|RESOLVED\w*)'/.test(`${reconRoute} ${reconShape}`),
      `${reconRoute.slice(0, 120)} | ${reconShape.slice(0, 160)}`,
    )
    check(
      'one case per attempt, the composite case scope, one number and one successor per event and one OPEN_CASE per case are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('claims_exchange_reconciliation_cases_attempt_id_key:') && /UNIQUE/i.test(line) && /\(attempt_id\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_reconciliation_cases_scope_key:') && /UNIQUE/i.test(line) && /\(id, organization_id\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_reconciliation_events_case_id_sequence_key:') && /UNIQUE/i.test(line) && /\(case_id, sequence\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_reconciliation_events_prior_event_id_key:') && /UNIQUE/i.test(line) && /\(prior_event_id\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_reconciliation_events_one_open_key:') && /UNIQUE/i.test(line) && /OPEN_CASE/.test(line)),
    )
    const reconExpected: Record<string, string[]> = {
      claims_exchange_reconciliation_cases: [
        'id', 'contract_version', 'organization_id', 'facility_id', 'attempt_id', 'outbox_intent_id', 'claim_id', 'submission_id',
        'route_type', 'environment', 'opened_by_membership_id', 'opened_at',
      ],
      claims_exchange_reconciliation_events: [
        'id', 'case_id', 'organization_id', 'sequence', 'prior_event_id', 'event_code', 'reason_code', 'source_snapshot_sha256',
        'source_attempt_event_id', 'source_attempt_sequence', 'bound_signal_count', 'unmapped_bound_count', 'actor_user_id',
        'actor_membership_id', 'contract_version', 'recorded_at',
      ],
    }
    for (const [table, expected] of Object.entries(reconExpected)) {
      const actual = replay.columns.filter((line) => line.startsWith(`${table}.`)).map((line) => line.slice(table.length + 1).split(':')[0])
      check(
        `${table} carries exactly its ${expected.length} A9.8 columns, with no status, state, current, latest, resolved, retry, sent, delivered, payer, payment or external transaction column, after a clean replay`,
        actual.length === expected.length && actual.every((column) => expected.includes(column)),
        actual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : actual.filter((column) => !expected.includes(column)).join(', '),
      )
    }
    // The tables the A9.8 migration itself creates, read from its committed file, and each must exist after the replay.
    const a98Created = [...readFileSync(new URL('../../prisma/migrations/20261222090000_a9_8_claims_exchange_reconciliation/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    const reconTables = a98Created.filter((table) => replayedTables.has(table))
    check(
      'the A9.8 tables are exactly claims_exchange_reconciliation_cases and claims_exchange_reconciliation_events after a clean replay',
      JSON.stringify(a98Created) === JSON.stringify(['claims_exchange_reconciliation_cases', 'claims_exchange_reconciliation_events']) && JSON.stringify(reconTables) === JSON.stringify(a98Created),
      reconTables.join(', '),
    )

    // A9.9 — two append-only claims-exchange remittance evidence tables: one immutable envelope for one exact message of the
    // internal synthetic source, and its one interpretation. CHECKs hold the source, the bounds, the digests and the closed
    // result matrix; UNIQUE indexes hold one envelope per organization, source and message and one interpretation per
    // envelope and contract; insert guards hold database time, the A6.7 freeze, the A9.5 and A9.6 identity, BEGIN_INVOCATION,
    // the acting membership and its grant, and the reference its own digest gives; a deferred constraint trigger refuses an
    // envelope committed without its interpretation; a write-boundary trigger sorts first on both tables; both are
    // append-only and cannot be truncated; every key is ON DELETE RESTRICT.
    for (const trigger of [
      'claims_exchange_remittance_envelopes_0_write_boundary_trg',
      'claims_exchange_remittance_envelopes_insert_guard_trg',
      'claims_exchange_remittance_envelopes_interpreted_trg',
      'claims_exchange_remittance_envelopes_append_only_trg',
      'claims_exchange_remittance_envelopes_no_truncate_trg',
      'claims_exchange_remittance_interpretations_0_write_boundary_trg',
      'claims_exchange_remittance_interpretations_insert_guard_trg',
      'claims_exchange_remittance_interpretations_append_only_trg',
      'claims_exchange_remittance_interpretations_no_truncate_trg',
    ]) {
      check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
    }
    for (const name of [
      'claims_exchange_remittance_envelopes_pkey',
      'claims_exchange_remittance_envelopes_source_check',
      'claims_exchange_remittance_envelopes_bounds_check',
      'claims_exchange_remittance_envelopes_organization_id_fkey',
      'claims_exchange_remittance_envelopes_facility_id_fkey',
      'claims_exchange_remittance_envelopes_submission_id_fkey',
      'claims_exchange_remittance_envelopes_attempt_scope_fkey',
      'claims_exchange_remittance_envelopes_actor_user_id_fkey',
      'claims_exchange_remittance_envelopes_actor_membership_id_fkey',
      'claims_exchange_remittance_interpretations_pkey',
      'claims_exchange_remittance_interpretations_contract_check',
      'claims_exchange_remittance_interpretations_matrix_check',
      'claims_exchange_remittance_interpretations_envelope_scope_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present after a clean replay`, line !== '' && (!name.endsWith('_fkey') || line.includes('ON DELETE RESTRICT')), line.slice(0, 160))
    }
    const remitSource = replay.constraints.find((line) => line.includes('claims_exchange_remittance_envelopes_source_check')) ?? ''
    const remitBounds = replay.constraints.find((line) => line.includes('claims_exchange_remittance_envelopes_bounds_check')) ?? ''
    const remitContract = replay.constraints.find((line) => line.includes('claims_exchange_remittance_interpretations_contract_check')) ?? ''
    const remitMatrix = replay.constraints.find((line) => line.includes('claims_exchange_remittance_interpretations_matrix_check')) ?? ''
    check(
      'the A9.9 CHECKs pin the one synthetic source, 8192 bytes, 25 items, A9-REMIT-EVIDENCE-1 and the closed result matrix, with no paid, denied, allowed, settled, posted or accepted code, after a clean replay',
      ["'SBN-SYN-REMIT-01'", "'SBN-SYN-REMIT-1'", "'INTERNAL_SYNTHETIC'"].every((value) => remitSource.includes(value)) && remitBounds.includes('8192') && remitBounds.includes('25') && remitContract.includes("'A9-REMIT-EVIDENCE-1'") &&
        ['SYNTHETIC_LINKED_ONLY', 'QUARANTINED', 'UNSUPPORTED_FORMAT', 'LINE_REFERENCE_GAP', 'ATTEMPT_NOT_FOUND', 'SUBMISSION_MISMATCH', 'ATTEMPT_NOT_BEGUN', 'AMBIGUOUS_REFERENCE', 'UNKNOWN_FIXTURE_VERSION'].every((code) => remitMatrix.includes(`'${code}'`)) &&
        !/'(\w*PAID\w*|PAYMENT\w*|DENIED\w*|DENIAL\w*|ALLOWED\w*|SETTLED\w*|POSTED\w*|ACCEPTED\w*|ADJUDICATED\w*|EXTERNAL_VERIFIED)'/.test(`${remitSource} ${remitContract} ${remitMatrix}`),
      `${remitSource.slice(0, 120)} | ${remitMatrix.slice(0, 160)}`,
    )
    check(
      'one envelope per organization, source and message, the composite envelope scope and one interpretation per envelope and contract are unique after a clean replay',
      replay.indexes.some((line) => line.startsWith('claims_exchange_remittance_envelopes_message_key:') && /UNIQUE/i.test(line) && /\(organization_id, source_id, source_message_id\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_remittance_envelopes_scope_key:') && /UNIQUE/i.test(line) && /\(id, organization_id\)/.test(line)) &&
        replay.indexes.some((line) => line.startsWith('claims_exchange_remittance_interpretations_contract_key:') && /UNIQUE/i.test(line) && /\(envelope_id, contract_version\)/.test(line)),
    )
    const remitExpected: Record<string, string[]> = {
      claims_exchange_remittance_envelopes: [
        'id', 'organization_id', 'facility_id', 'source_id', 'source_message_id', 'submission_id', 'attempt_id', 'fixture_contract', 'source_kind',
        'source_sha256', 'manifest_sha256', 'source_byte_length', 'item_count', 'actor_user_id', 'actor_membership_id', 'recorded_at',
      ],
      claims_exchange_remittance_interpretations: [
        'id', 'envelope_id', 'organization_id', 'contract_version', 'binding_status', 'reason_code', 'source_checkpoint_sha256', 'handoff_reference', 'recorded_at',
      ],
    }
    for (const [table, expected] of Object.entries(remitExpected)) {
      const actual = replay.columns.filter((line) => line.startsWith(`${table}.`)).map((line) => line.slice(table.length + 1).split(':')[0])
      check(
        `${table} carries exactly its ${expected.length} A9.9 columns, with no amount, currency, line, balance, paid, denied, posting, latest, payer or external transaction column, after a clean replay`,
        actual.length === expected.length && actual.every((column) => expected.includes(column)),
        actual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : actual.filter((column) => !expected.includes(column)).join(', '),
      )
    }
    // The tables the A9.9 migration itself creates, read from its committed file, and each must exist after the replay.
    const a99Created = [...readFileSync(new URL('../../prisma/migrations/20261224090000_a9_9_claims_exchange_remittance/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    const remitTables = a99Created.filter((table) => replayedTables.has(table))
    check(
      'the A9.9 tables are exactly claims_exchange_remittance_envelopes and claims_exchange_remittance_interpretations after a clean replay',
      JSON.stringify(a99Created) === JSON.stringify(['claims_exchange_remittance_envelopes', 'claims_exchange_remittance_interpretations']) && JSON.stringify(remitTables) === JSON.stringify(a99Created),
      remitTables.join(', '),
    )

    // CRG-01 FINAL Checkpoint A — five append-only CRG-owned tables beside the reused A3 reference-dataset model:
    // the code-system identity of a dataset, numbered rights decisions, one complete import per edition, its immutable
    // membership and retirement classifications. CHECKs hold the contract and every controlled value; insert guards
    // hold database time and each record's coherence with its A3 parent; a deferred constraint trigger refuses an
    // import whose rows do not reproduce its count and SHA-256 at commit; every key is ON DELETE RESTRICT.
    const crgTablesExpected = ['crg_code_system_datasets', 'crg_code_system_rights', 'crg_release_code_memberships', 'crg_release_imports', 'crg_retirement_classifications']
    for (const table of crgTablesExpected) {
      for (const suffix of ['append_only_trg', 'no_truncate_trg', 'insert_guard_trg']) {
        const trigger = `${table}_${suffix}`
        check(`${trigger} is present after a clean replay`, replay.triggers.some((line) => line.endsWith(`:${trigger}`)))
      }
      const contract = replay.constraints.find((line) => line.includes(`:${table}_contract_chk:`)) ?? ''
      check(`${table}_contract_chk pins CRG-CODESET-1 after a clean replay`, contract.includes("'CRG-CODESET-1'") && /IS NOT NULL/i.test(contract), contract.slice(0, 120))
    }
    check('crg_release_imports_complete_trg is present after a clean replay', replay.triggers.some((line) => line.endsWith(':crg_release_imports_complete_trg')))
    for (const name of [
      'crg_code_system_datasets_dataset_id_fkey', 'crg_release_imports_dataset_version_id_fkey', 'crg_release_code_memberships_import_id_fkey',
      'crg_release_code_memberships_dataset_version_id_fkey', 'crg_retirement_classifications_dataset_version_id_fkey',
    ]) {
      const line = replay.constraints.find((candidate) => candidate.includes(`:${name}:`)) ?? ''
      check(`${name} is present and ON DELETE RESTRICT after a clean replay`, line.includes('ON DELETE RESTRICT'), line.slice(0, 160))
    }
    const crgSystems = replay.constraints.find((line) => line.includes('crg_release_code_memberships_code_system_chk')) ?? ''
    check(
      'the CRG CHECKs pin exactly ICD-10-CM, CPT and HCPCS-LEVEL-II, CLAIM_CODING, APPROVED/BLOCKED and PROSPECTIVE/HISTORICALLY_INVALIDATED after a clean replay',
      ['ICD-10-CM', 'CPT', 'HCPCS-LEVEL-II'].every((code) => crgSystems.includes(`'${code}'`)) && (replay.constraints.find((line) => line.includes('crg_code_system_datasets_purpose_chk')) ?? '').includes("'CLAIM_CODING'") &&
        ['APPROVED', 'BLOCKED'].every((code) => (replay.constraints.find((line) => line.includes('crg_code_system_rights_status_chk')) ?? '').includes(`'${code}'`)) &&
        ['PROSPECTIVE', 'HISTORICALLY_INVALIDATED'].every((code) => (replay.constraints.find((line) => line.includes('crg_retirement_classifications_value_chk')) ?? '').includes(`'${code}'`)),
      crgSystems.slice(0, 160),
    )
    // Audit CRG-F01/F02: two separate fingerprints on every import, only the synthetic artifact format, and no
    // release-size ceiling (any positive count).
    const crgImportFingerprint = replay.constraints.find((line) => line.includes('crg_release_imports_fingerprint_chk')) ?? ''
    const crgImportArtifact = replay.constraints.find((line) => line.includes('crg_release_imports_artifact_chk')) ?? ''
    const crgImportRows = replay.constraints.find((line) => line.includes('crg_release_imports_row_count_chk')) ?? ''
    check(
      'every CRG import carries a source artifact SHA-256 and a separate membership fingerprint, only the synthetic artifact format and no release-size ceiling after a clean replay',
      /source_file_sha256/.test(crgImportFingerprint) && /membership_fingerprint_sha256/.test(crgImportFingerprint) && crgImportArtifact.includes("'CRG-SYNTHETIC-TSV-1'") && /expected_row_count >= 1/.test(crgImportRows) && !/5000|BETWEEN/i.test(crgImportRows),
      `${crgImportArtifact.slice(0, 120)} | ${crgImportRows.slice(0, 120)}`,
    )
    check(
      'one identity per dataset, one import per edition, one membership per (edition, system, code) and per (import, source row), one classification per edition and numbered rights are unique after a clean replay',
      [
        ['crg_code_system_datasets_dataset_key', /\(dataset_id\)/], ['crg_release_imports_version_key', /\(dataset_version_id\)/], ['crg_release_code_memberships_code_key', /\(dataset_version_id, code_system, code\)/],
        ['crg_release_code_memberships_row_key', /\(import_id, source_row_id\)/], ['crg_retirement_classifications_version_key', /\(dataset_version_id\)/],
        ['crg_code_system_rights_sequence_key', /\(jurisdiction_code, authority_code, code_system, sequence\)/],
      ].every(([name, columns]) => replay.indexes.some((line) => line.startsWith(`${name}:`) && /UNIQUE/i.test(line) && (columns as RegExp).test(line))),
    )
    const crgColumns: Record<string, string[]> = {
      crg_code_system_datasets: ['id', 'dataset_id', 'code_system', 'purpose', 'jurisdiction_code', 'authority_code', 'contract_version', 'recorded_at', 'created_at'],
      crg_code_system_rights: ['id', 'jurisdiction_code', 'authority_code', 'code_system', 'sequence', 'rights_status', 'decision_reference', 'contract_version', 'recorded_at', 'created_at'],
      crg_release_imports: ['id', 'dataset_version_id', 'code_system', 'source_file_sha256', 'artifact_format', 'artifact_byte_length', 'membership_fingerprint_sha256', 'source_uri', 'publisher', 'expected_row_count', 'contract_version', 'recorded_at', 'created_at'],
      crg_release_code_memberships: ['id', 'import_id', 'dataset_version_id', 'code_system', 'code', 'source_row_id', 'source_row_sha256', 'release_content_hash', 'contract_version', 'recorded_at', 'created_at'],
      crg_retirement_classifications: ['id', 'dataset_version_id', 'classification', 'contract_version', 'recorded_at', 'created_at'],
    }
    for (const [table, expected] of Object.entries(crgColumns)) {
      const actual = replay.columns.filter((line) => line.startsWith(`${table}.`)).map((line) => line.slice(table.length + 1).split(':')[0])
      check(
        `${table} carries exactly its ${expected.length} CRG columns, with no descriptor, status or claim column, after a clean replay`,
        actual.length === expected.length && actual.every((column) => expected.includes(column)),
        actual.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : actual.filter((column) => !expected.includes(column)).join(', '),
      )
    }
    const crgCreated = [...readFileSync(new URL('../../prisma/migrations/20261104090000_crg_01_final_coding_release/migration.sql', import.meta.url), 'utf8').matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort()
    const crgTables = crgCreated.filter((table) => replayedTables.has(table))
    check('the CRG Checkpoint A tables are exactly its five crg_ tables after a clean replay', JSON.stringify(crgCreated) === JSON.stringify(crgTablesExpected) && JSON.stringify(crgTables) === JSON.stringify(crgCreated), crgTables.join(', '))

    // A5.2 — freshness is derived from valid_through at read time and must never become a column.
    // A stored flag would be wrong the moment the clock moved past it, and FRESH would start to be
    // read as ELIGIBLE, which it never means. This is asserted structurally so a future migration
    // cannot add one quietly.
    const verificationColumns = replay.columns.filter((line) => line.startsWith('eligibility_verifications.'))
    check(
      'eligibility verifications store no freshness column after a clean replay',
      verificationColumns.length > 0 && !verificationColumns.some((line) => /fresh|stale|is_current|is_primary/i.test(line)),
      verificationColumns.length === 0 ? 'the column catalog did not reach the table, so this absence is unproven' : '',
    )

    // A4.8 — the exact-one-target CHECK surviving is not enough: after a clean replay it must
    // still name all twelve approved target columns. A replay that rebuilt the A2.9 version
    // would pass the presence check above while silently allowing a Patient or Encounter row
    // to carry a second target.
    const exactOneTarget = replay.constraints.find((line) => line.includes('external_identifiers_exactly_one_target_chk')) ?? ''
    const targetColumns = [
      'organization_target_id',
      'facility_id',
      'clinician_id',
      'specialty_id',
      'payer_id',
      'tpa_id',
      'network_id',
      'service_id',
      'procedure_code_id',
      'diagnosis_code_id',
      'patient_id',
      'encounter_id',
    ]
    const missingTargets = targetColumns.filter((column) => !exactOneTarget.includes(column))
    check(
      'the exact-one-target CHECK names all 12 approved targets after a clean replay',
      missingTargets.length === 0 && exactOneTarget.includes('= 1'),
      JSON.stringify({ missingTargets, definition: exactOneTarget.slice(0, 200) }),
    )

    const appliedCount = await (async () => {
      const client = new Client({ connectionString: replayUrl.toString() })
      await client.connect()
      try {
        const rows = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`,
        )
        return Number(rows.rows[0].count)
      } finally {
        await client.end()
      }
    })()
    console.log(`[replay] ${appliedCount} migrations applied cleanly from empty`)
    check('every migration applied without a failure or rollback', appliedCount > 0)
  } finally {
    await withAdmin(workingUrl, async (client) => {
      await client.query(`DROP DATABASE IF EXISTS "${REPLAY_DB}" WITH (FORCE)`)
    })
    console.log('[replay] scratch database dropped; the working database was only ever read')
  }

  console.log(`\n[replay] ${passed} passed, ${failed} failed`)
  console.log(failed === 0 ? '[replay] ALL CHECKS PASS' : '[replay] CHECKS FAILED')
  process.exitCode = failed === 0 ? 0 : 1
}

main().catch((error) => {
  console.error('[replay] uncaught error (this itself is a FAIL):', error)
  process.exitCode = 1
})
