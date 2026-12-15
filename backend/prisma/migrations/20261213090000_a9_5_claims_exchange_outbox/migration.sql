-- A9.5 — Durable Outbox: Dispatch Governance & Immutable Route Binding (contract A9-OUTBOX-INTENT-1, packet v4)
--
-- Creates exactly two append-only tables: claims_exchange_outbox_intents (one governed, duplicate-safe internal dispatch
-- intent for one exact A6.7 frozen submission on one registered route and environment) and
-- claims_exchange_outbox_events (the ordered internal events of one intent). Indexes, RESTRICT foreign keys (the events
-- reach their intent through a composite key, so the organization copy can never diverge), CHECKs for the contract, the
-- route registry, the contract pair, the digests, the event shapes and the NULL mapping columns, insert guards that hold
-- database time, the frozen scope (SC1, SC3, SC4, SC5, SC8, SC9), the frozen digests and seal, the A6.8 release, the A6.9
-- lineage, the acting membership and its permission, the predecessor chain, the sequence and the transition, a
-- commit-time check that every intent has exactly one REGISTER_INTENT, append-only and TRUNCATE triggers, and the K1
-- write boundary for the separate writer login. No applied migration is modified and no existing table is altered.
--
-- Q22 — this migration creates no role and grants no role membership. The writer login sbn_claims_outbox_writer is
-- provisioned beforehand by the database administrator or the deployment process
-- (backend/src/scripts/provision-claims-outbox-writer.ts). The migration only verifies it, fails closed when it is
-- missing or unsafe, and grants the writer its table privileges as the owner of those tables.

-- Q22 — fail closed before any object is created: the writer must exist, log in, hold no administrative attribute, and
-- no role may be a member of it (Q21: no other login can SET ROLE to it); it is itself a member of no role.
DO $$
DECLARE
  writer pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO writer FROM pg_roles WHERE rolname = 'sbn_claims_outbox_writer';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'claims_exchange_outbox_provisioning: the role sbn_claims_outbox_writer must be provisioned by the database administrator before this migration'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT writer.rolcanlogin OR writer.rolsuper OR writer.rolcreaterole OR writer.rolcreatedb OR writer.rolreplication OR writer.rolbypassrls OR writer.rolinherit THEN
    RAISE EXCEPTION 'claims_exchange_outbox_provisioning: sbn_claims_outbox_writer must be LOGIN, NOINHERIT and hold no SUPERUSER, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS attribute'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE roleid = writer.oid OR member = writer.oid) THEN
    RAISE EXCEPTION 'claims_exchange_outbox_provisioning: no role may be a member of sbn_claims_outbox_writer, and it may be a member of no role'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;
-- A9.5 records an INTERNAL governance intent only. It is not a deliverable claim payload: no claim bytes, mapped bytes,
-- output digest, schema package, delivery reference or PHI is stored. STAGED_SYNTHETIC is a recorded internal
-- disposition, never permission to send and never current execution eligibility. Nothing here dispatches, schedules,
-- retries a delivery or contacts a payer or regulator.
--
-- K2: this SQL is a SECONDARY consistency check. It recomputes the digests and the package seal with A6.7's own SQL
-- formula and reads the frozen header fail-closed through jsonb; jsonb keeps the last of duplicate keys and normalizes
-- order and whitespace, so SQL never establishes canonical form. The service is the only full validator.
--
-- K1/Q21: route usability is NOT evaluated in SQL. Only the separate writer login sbn_claims_outbox_writer may insert;
-- only the validated A9.5 write path holds its credential, and no other role can SET ROLE to it. Residual R-A95-1 (v4):
-- a holder of the writer credential itself, or a superuser (who can assume any role and disable triggers), is outside
-- this boundary.

-- CreateTable
CREATE TABLE "claims_exchange_outbox_intents" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "facility_regulatory_profile_id" UUID NOT NULL,
    "claim_id" UUID NOT NULL,
    "submission_id" UUID NOT NULL,
    "intent_kind" TEXT NOT NULL,
    "route_type" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "profile_version_id" UUID,
    "profile_fingerprint_sha256" CHAR(64),
    "submission_contract" TEXT NOT NULL,
    "payload_schema" TEXT NOT NULL,
    "payload_sha256" CHAR(64) NOT NULL,
    "manifest_sha256" CHAR(64) NOT NULL,
    "package_seal_sha256" CHAR(64) NOT NULL,
    "release_event_id" UUID NOT NULL,
    "release_last_sequence" INTEGER NOT NULL,
    "correction_lineage_digest" CHAR(64) NOT NULL,
    "mapping_package_id" TEXT,
    "mapping_digest" CHAR(64),
    "hold_reason_code" TEXT,
    "recorded_by_user_id" UUID NOT NULL,
    "recorded_by_membership_id" UUID NOT NULL,
    "contract_version" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "claims_exchange_outbox_intents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "claims_exchange_outbox_events" (
    "id" UUID NOT NULL,
    "intent_id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "event_code" TEXT NOT NULL,
    "reason_code" TEXT,
    "prior_event_id" UUID,
    "actor_user_id" UUID NOT NULL,
    "actor_membership_id" UUID NOT NULL,
    "contract_version" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "claims_exchange_outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_outbox_intents_key" ON "claims_exchange_outbox_intents"("organization_id", "submission_id", "route_type", "environment");

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_outbox_intents_id_organization_key" ON "claims_exchange_outbox_intents"("id", "organization_id");

-- CreateIndex
CREATE INDEX "claims_exchange_outbox_intents_submission_id_idx" ON "claims_exchange_outbox_intents"("submission_id");

-- CreateIndex
CREATE INDEX "claims_exchange_outbox_intents_claim_id_idx" ON "claims_exchange_outbox_intents"("claim_id");

-- CreateIndex
CREATE INDEX "claims_exchange_outbox_intents_facility_id_idx" ON "claims_exchange_outbox_intents"("facility_id");

-- CreateIndex
CREATE INDEX "claims_exchange_outbox_intents_facility_regulatory_profil_idx" ON "claims_exchange_outbox_intents"("facility_regulatory_profile_id");

-- CreateIndex
CREATE INDEX "claims_exchange_outbox_intents_profile_version_id_idx" ON "claims_exchange_outbox_intents"("profile_version_id");

-- CreateIndex
CREATE INDEX "claims_exchange_outbox_intents_release_event_id_idx" ON "claims_exchange_outbox_intents"("release_event_id");

-- CreateIndex
CREATE INDEX "claims_exchange_outbox_intents_recorded_by_user_id_idx" ON "claims_exchange_outbox_intents"("recorded_by_user_id");

-- CreateIndex
CREATE INDEX "claims_exchange_outbox_intents_recorded_by_membership_id_idx" ON "claims_exchange_outbox_intents"("recorded_by_membership_id");

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_outbox_events_intent_id_sequence_key" ON "claims_exchange_outbox_events"("intent_id", "sequence");

-- CreateIndex
CREATE INDEX "claims_exchange_outbox_events_intent_id_organization_id_idx" ON "claims_exchange_outbox_events"("intent_id", "organization_id");

-- CreateIndex
CREATE INDEX "claims_exchange_outbox_events_actor_user_id_idx" ON "claims_exchange_outbox_events"("actor_user_id");

-- CreateIndex
CREATE INDEX "claims_exchange_outbox_events_actor_membership_id_idx" ON "claims_exchange_outbox_events"("actor_membership_id");

-- AddForeignKey
ALTER TABLE "claims_exchange_outbox_intents" ADD CONSTRAINT "claims_exchange_outbox_intents_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_outbox_intents" ADD CONSTRAINT "claims_exchange_outbox_intents_facility_id_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_outbox_intents" ADD CONSTRAINT "claims_exchange_outbox_intents_facility_regulatory_profil_fkey" FOREIGN KEY ("facility_regulatory_profile_id") REFERENCES "facility_regulatory_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_outbox_intents" ADD CONSTRAINT "claims_exchange_outbox_intents_claim_id_fkey" FOREIGN KEY ("claim_id") REFERENCES "claims"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_outbox_intents" ADD CONSTRAINT "claims_exchange_outbox_intents_submission_id_fkey" FOREIGN KEY ("submission_id") REFERENCES "claim_freezes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_outbox_intents" ADD CONSTRAINT "claims_exchange_outbox_intents_profile_version_id_fkey" FOREIGN KEY ("profile_version_id") REFERENCES "claims_exchange_profile_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_outbox_intents" ADD CONSTRAINT "claims_exchange_outbox_intents_release_event_id_fkey" FOREIGN KEY ("release_event_id") REFERENCES "claim_freeze_lifecycle_events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_outbox_intents" ADD CONSTRAINT "claims_exchange_outbox_intents_recorded_by_user_id_fkey" FOREIGN KEY ("recorded_by_user_id") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_outbox_intents" ADD CONSTRAINT "claims_exchange_outbox_intents_recorded_by_membership_id_fkey" FOREIGN KEY ("recorded_by_membership_id") REFERENCES "organization_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_outbox_events" ADD CONSTRAINT "claims_exchange_outbox_events_intent_scope_fkey" FOREIGN KEY ("intent_id", "organization_id") REFERENCES "claims_exchange_outbox_intents"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_outbox_events" ADD CONSTRAINT "claims_exchange_outbox_events_prior_event_id_fkey" FOREIGN KEY ("prior_event_id") REFERENCES "claims_exchange_outbox_events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_outbox_events" ADD CONSTRAINT "claims_exchange_outbox_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_outbox_events" ADD CONSTRAINT "claims_exchange_outbox_events_actor_membership_id_fkey" FOREIGN KEY ("actor_membership_id") REFERENCES "organization_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;



-- Hand-written integrity (A9.5 D5, D5a, D6, D7a–D7c) ----------------------------------------------------------------

-- D6/D7a — an event can have only one successor, and an intent has one REGISTER_INTENT. Of two racing events naming
-- the same predecessor exactly one can commit (the other fails with 23505, or 40001 under SERIALIZABLE).
CREATE UNIQUE INDEX "claims_exchange_outbox_events_prior_event_id_key" ON "claims_exchange_outbox_events"("prior_event_id") WHERE "prior_event_id" IS NOT NULL;

CREATE UNIQUE INDEX "claims_exchange_outbox_events_one_register_key" ON "claims_exchange_outbox_events"("intent_id") WHERE "event_code" = 'REGISTER_INTENT';

-- D2/D5/§6 — the intent's fixed contract and kind, the registered route pair, the exact contract pair, lowercase
-- digests, the bound profile pair, the release sequence, the NULL mapping columns (C5) and the hold reason rule. A CHECK
-- passes when its expression is NULL, so every comparison on a nullable column is guarded by an explicit IS NOT NULL.
ALTER TABLE "claims_exchange_outbox_intents"
  ADD CONSTRAINT "claims_exchange_outbox_intents_contract_chk" CHECK ("contract_version" = 'A9-OUTBOX-INTENT-1' AND "intent_kind" = 'CLAIM_SUBMISSION');

ALTER TABLE "claims_exchange_outbox_intents"
  ADD CONSTRAINT "claims_exchange_outbox_intents_route_chk" CHECK (
    ("route_type" = 'DUBAI_DHPO_ECLAIMLINK' AND "environment" IN ('SANDBOX', 'PRODUCTION'))
    OR ("route_type" = 'CONTROLLED_SYNTHETIC' AND "environment" = 'SYNTHETIC')
  );

ALTER TABLE "claims_exchange_outbox_intents"
  ADD CONSTRAINT "claims_exchange_outbox_intents_contract_pair_chk" CHECK (
    ("submission_contract" = 'A6-SUBMISSION-1' AND "payload_schema" = 'A6-PAYLOAD-1')
    OR ("submission_contract" = 'A6-SUBMISSION-2' AND "payload_schema" = 'A6-PAYLOAD-2')
  );

ALTER TABLE "claims_exchange_outbox_intents"
  ADD CONSTRAINT "claims_exchange_outbox_intents_digest_chk" CHECK (
    "payload_sha256" ~ '^[0-9a-f]{64}$' AND "manifest_sha256" ~ '^[0-9a-f]{64}$' AND "package_seal_sha256" ~ '^[0-9a-f]{64}$'
    AND "correction_lineage_digest" ~ '^[0-9a-f]{64}$'
  );

ALTER TABLE "claims_exchange_outbox_intents"
  ADD CONSTRAINT "claims_exchange_outbox_intents_profile_chk" CHECK (
    ("profile_version_id" IS NULL AND "profile_fingerprint_sha256" IS NULL)
    OR ("profile_version_id" IS NOT NULL AND "profile_fingerprint_sha256" IS NOT NULL AND "profile_fingerprint_sha256" ~ '^[0-9a-f]{64}$')
  );

ALTER TABLE "claims_exchange_outbox_intents"
  ADD CONSTRAINT "claims_exchange_outbox_intents_release_chk" CHECK ("release_last_sequence" >= 1);

ALTER TABLE "claims_exchange_outbox_intents"
  ADD CONSTRAINT "claims_exchange_outbox_intents_mapping_chk" CHECK ("mapping_package_id" IS NULL AND "mapping_digest" IS NULL);

ALTER TABLE "claims_exchange_outbox_intents"
  ADD CONSTRAINT "claims_exchange_outbox_intents_hold_chk" CHECK (
    ("hold_reason_code" IS NULL AND "route_type" = 'CONTROLLED_SYNTHETIC' AND "profile_version_id" IS NOT NULL)
    OR ("hold_reason_code" IS NOT NULL AND "hold_reason_code" IN ('EXTERNAL_CONFORMANCE_PENDING', 'RIGHTS_NOT_ESTABLISHED', 'PROFILE_UNUSABLE'))
  );

-- D2/D6 — the event's fixed contract, a positive sequence and the exact shape of each event: REGISTER first with no
-- predecessor and NULL or a system reason; PLACE with a human reason; CLEAR without a reason; CANCEL with a cancel
-- reason. No free text.
ALTER TABLE "claims_exchange_outbox_events"
  ADD CONSTRAINT "claims_exchange_outbox_events_contract_chk" CHECK ("contract_version" = 'A9-OUTBOX-INTENT-1');

ALTER TABLE "claims_exchange_outbox_events"
  ADD CONSTRAINT "claims_exchange_outbox_events_sequence_chk" CHECK ("sequence" >= 1);

ALTER TABLE "claims_exchange_outbox_events"
  ADD CONSTRAINT "claims_exchange_outbox_events_shape_chk" CHECK (
    ("event_code" = 'REGISTER_INTENT' AND "prior_event_id" IS NULL AND "sequence" = 1
      AND ("reason_code" IS NULL OR "reason_code" IN ('EXTERNAL_CONFORMANCE_PENDING', 'RIGHTS_NOT_ESTABLISHED', 'PROFILE_UNUSABLE')))
    OR ("event_code" = 'PLACE_INTERNAL_HOLD' AND "prior_event_id" IS NOT NULL AND "reason_code" IS NOT NULL AND "reason_code" IN ('RELEASE_CHANGED', 'CORRECTION_REVIEW', 'SECURITY_REVIEW'))
    OR ("event_code" = 'CLEAR_INTERNAL_HOLD' AND "prior_event_id" IS NOT NULL AND "reason_code" IS NULL)
    OR ("event_code" = 'CANCEL_INTENT' AND "prior_event_id" IS NOT NULL AND "reason_code" IS NOT NULL AND "reason_code" IN ('REQUEST_WITHDRAWN', 'SUPERSEDED_BY_CORRECTION', 'GOVERNANCE_DIRECTION'))
  );

ALTER TABLE "claims_exchange_outbox_events"
  ADD CONSTRAINT "claims_exchange_outbox_events_prior_chk" CHECK ("prior_event_id" IS NULL OR "prior_event_id" <> "id");

-- D7a (actors) — whether a membership's roles grant a permission now (A1: membership_roles -> role_permissions ->
-- permissions), A9.5's own copy of the A1 join.
CREATE OR REPLACE FUNCTION claims_exchange_outbox_grants(membership uuid, permission_code text)
RETURNS boolean AS $$
  SELECT EXISTS (
    SELECT 1
    FROM "membership_roles" mr
    JOIN "role_permissions" rp ON rp."role_id" = mr."role_id"
    JOIN "permissions" p ON p."id" = rp."permission_id"
    WHERE mr."membership_id" = membership AND p."code" = permission_code
  )
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

-- D7c — the secondary, fail-closed read of the frozen header from the A6.7 bytes: strict UTF-8 text, then jsonb, an
-- object with a string schemaVersion and a "header" object whose facilityId and facilityRegulatoryProfileId are
-- lowercase UUID strings and whose jurisdictionCode is a string. Any conversion error, a missing field, a wrong type or
-- a non-UUID refuses with check_violation. jsonb keeps the last of duplicate keys and normalizes order and whitespace,
-- so this never establishes canonical form: the service's strict decode with the owner re-encode does (K2).
CREATE OR REPLACE FUNCTION claims_exchange_outbox_frozen_header(bytes bytea,
  OUT facility_id uuid, OUT regulatory_profile_id uuid, OUT jurisdiction_code text, OUT schema_version text)
AS $$
DECLARE
  document jsonb;
  header jsonb;
  uuid_shape constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
  BEGIN
    document := convert_from(bytes, 'UTF8')::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'claims_exchange_outbox_header: the frozen bytes are not UTF-8 JSON'
      USING ERRCODE = 'check_violation';
  END;
  IF jsonb_typeof(document) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'claims_exchange_outbox_header: the frozen bytes are not a JSON object'
      USING ERRCODE = 'check_violation';
  END IF;
  header := document->'header';
  IF jsonb_typeof(header) IS DISTINCT FROM 'object'
     OR jsonb_typeof(document->'schemaVersion') IS DISTINCT FROM 'string'
     OR jsonb_typeof(header->'facilityId') IS DISTINCT FROM 'string'
     OR jsonb_typeof(header->'facilityRegulatoryProfileId') IS DISTINCT FROM 'string'
     OR jsonb_typeof(header->'jurisdictionCode') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'claims_exchange_outbox_header: the frozen header is missing a field or has a wrong type'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (header->>'facilityId') !~ uuid_shape OR (header->>'facilityRegulatoryProfileId') !~ uuid_shape THEN
    RAISE EXCEPTION 'claims_exchange_outbox_header: a frozen header identifier is not a lowercase UUID'
      USING ERRCODE = 'check_violation';
  END IF;
  facility_id := (header->>'facilityId')::uuid;
  regulatory_profile_id := (header->>'facilityRegulatoryProfileId')::uuid;
  jurisdiction_code := header->>'jurisdictionCode';
  schema_version := document->>'schemaVersion';
END;
$$ LANGUAGE plpgsql STABLE;

-- D7b (K1, Q21) — the write boundary. The writer is a separate login with its own credential, used only by the A9.5
-- write path, whose whole transaction (locks, owner reads, inserts, journal) runs on that login's connection. Writes on
-- both tables are revoked from PUBLIC; only the writer holds INSERT (and SELECT, for RETURNING). The application login
-- is granted nothing here and is never a member of the writer.
REVOKE ALL ON "claims_exchange_outbox_intents", "claims_exchange_outbox_events" FROM PUBLIC;
GRANT SELECT, INSERT ON "claims_exchange_outbox_intents", "claims_exchange_outbox_events" TO sbn_claims_outbox_writer;

-- Q21 — least privilege for the rest of the write transaction: read-only access to exactly the owner tables the A9.5
-- decision reads through the owner readers (A6.7, A6.8, A6.9, CRG-01, A9.1/A9.2, A9.4 and A1/A2), and the journal row.
-- No UPDATE, DELETE or TRUNCATE on any table. The Claim and facility rows are locked only through the function below.
GRANT SELECT ON
  "claims", "claim_freezes", "claim_freeze_evidence_manifests", "claim_freeze_lifecycle_events", "claim_correction_links",
  "encounters", "patients", "pre_claim_readiness_assessments", "validation_runs", "validation_findings",
  "facilities", "facility_regulatory_profiles", "external_identifiers", "organization_memberships", "user",
  "membership_roles", "role_permissions", "permissions",
  "claims_exchange_profile_versions", "claims_exchange_profile_events",
  "crg_code_system_datasets", "crg_code_system_rights", "crg_release_code_memberships", "crg_release_imports",
  "crg_validation_code_receipts", "crg_validation_receipt_manifests", "crg_validation_scopes",
  "reference_datasets", "reference_dataset_versions"
  TO sbn_claims_outbox_writer;
GRANT SELECT, INSERT ON "audit_events" TO sbn_claims_outbox_writer;

-- Q21 — the B1/B2 row locks of the write path. A row lock needs UPDATE privilege on its table, which the writer must not
-- hold; this function takes exactly the Claim or the facility row FOR UPDATE NOWAIT for the caller's transaction and
-- nothing else (a busy row raises 55P03, as the shared helper does). Only the writer may execute it.
CREATE OR REPLACE FUNCTION claims_exchange_outbox_lock_row(target text, row_id uuid)
RETURNS boolean AS $$
BEGIN
  IF target = 'claims' THEN
    PERFORM 1 FROM "claims" WHERE "id" = row_id FOR UPDATE NOWAIT;
  ELSIF target = 'facilities' THEN
    PERFORM 1 FROM "facilities" WHERE "id" = row_id FOR UPDATE NOWAIT;
  ELSE
    RAISE EXCEPTION 'claims_exchange_outbox_lock: % is not lockable', target USING ERRCODE = 'check_violation';
  END IF;
  RETURN FOUND;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION claims_exchange_outbox_lock_row(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claims_exchange_outbox_lock_row(text, uuid) TO sbn_claims_outbox_writer;

-- D7b — the first BEFORE INSERT trigger on each table, in invoker mode (its name sorts first): any insert whose
-- current_user is not the writer login is refused with 42501, the application login and the table owner included.
CREATE OR REPLACE FUNCTION claims_exchange_outbox_write_boundary()
RETURNS TRIGGER AS $$
BEGIN
  IF current_user <> 'sbn_claims_outbox_writer' THEN
    RAISE EXCEPTION 'claims_exchange_outbox_boundary: only the outbox writer role may insert into %', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER claims_exchange_outbox_intents_0_write_boundary_trg
  BEFORE INSERT ON "claims_exchange_outbox_intents"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_outbox_write_boundary();

CREATE TRIGGER claims_exchange_outbox_events_0_write_boundary_trg
  BEFORE INSERT ON "claims_exchange_outbox_events"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_outbox_write_boundary();

-- D7a/D7c — an intent is recorded at the database's own time, after taking the Claim row then the facility row FOR UPDATE
-- (the service's own order; a no-op when the service already holds them, and for a direct-SQL caller it serializes with
-- every A6.8/A6.9 Claim writer and A9.1/A2 facility writer). It then holds:
--   SC1  the freeze belongs to the Claim; the contract pair is the freeze's;
--   K2   payload digest = SHA-256 of the frozen bytes = the freeze's; manifest digest = SHA-256 of the manifest bytes =
--        the package's; seal = A6.7's own SQL seal = the package's; the decoded schemaVersion = the freeze's schema;
--   SC3  the frozen header facility = the intent's facility = the Claim's current encounter facility;
--   SC4  the frozen header regulatory profile = the intent's, and belongs to that facility;
--   SC5  the facility's organization = the intent's = the Claim's patient organization;
--   SC8  a Dubai route needs the frozen jurisdiction AE-DU;
--   SC9  a bound profile version has exactly this scope and its stored fingerprint;
--   the submission's latest A6.8 event is an AUTHORIZE_RELEASE with exactly this id and sequence;
--   the submission is the prior of no A6.9 correction link;
--   the recorder's own membership of the organization grants claimsOutbox.register now.
-- Route usability is NOT evaluated here (K1); the write boundary makes direct SQL fail closed. The owner tables are read
-- and locked, never written. SECURITY DEFINER with a fixed search_path: the writer role needs no grant on them.
CREATE OR REPLACE FUNCTION claims_exchange_outbox_intents_insert_guard()
RETURNS TRIGGER AS $$
DECLARE
  source_freeze RECORD;
  evidence RECORD;
  frozen RECORD;
  encounter_facility uuid;
  claim_organization uuid;
  facility_organization uuid;
  profile_facility uuid;
  bound RECORD;
  latest_release RECORD;
BEGIN
  IF NEW."recorded_at" IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'claims_exchange_outbox_time: an intent is recorded at the database''s own time'
      USING ERRCODE = 'check_violation';
  END IF;

  PERFORM 1 FROM "claims" WHERE "id" = NEW."claim_id" FOR UPDATE;
  PERFORM 1 FROM "facilities" WHERE "id" = NEW."facility_id" FOR UPDATE;

  SELECT f."claim_id", f."submission_contract_version", f."payload_schema_version", f."payload_sha256", f."canonical_payload_bytes",
         f."draft_assessment_id", f."approval_review_event_id", f."pricing_run_id"
    INTO source_freeze FROM "claim_freezes" f WHERE f."id" = NEW."submission_id";
  IF NOT FOUND THEN
    RETURN NEW; -- the foreign key reports a missing freeze
  END IF;
  IF source_freeze."claim_id" IS DISTINCT FROM NEW."claim_id" THEN
    RAISE EXCEPTION 'claims_exchange_outbox_scope: SC1 the frozen submission does not belong to the claim'
      USING ERRCODE = 'check_violation';
  END IF;
  IF source_freeze."submission_contract_version" IS DISTINCT FROM NEW."submission_contract" OR source_freeze."payload_schema_version" IS DISTINCT FROM NEW."payload_schema" THEN
    RAISE EXCEPTION 'claims_exchange_outbox_integrity: the contract pair is not the freeze''s'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."payload_sha256" IS DISTINCT FROM source_freeze."payload_sha256"
     OR NEW."payload_sha256" IS DISTINCT FROM encode(sha256(source_freeze."canonical_payload_bytes"), 'hex') THEN
    RAISE EXCEPTION 'claims_exchange_outbox_integrity: the payload digest is not the SHA-256 of the frozen bytes'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT m."manifest_bytes", m."manifest_sha256", m."package_seal_sha256" INTO evidence
  FROM "claim_freeze_evidence_manifests" m WHERE m."claim_submission_id" = NEW."submission_id";
  IF NOT FOUND
     OR NEW."manifest_sha256" IS DISTINCT FROM evidence."manifest_sha256"
     OR NEW."manifest_sha256" IS DISTINCT FROM encode(sha256(evidence."manifest_bytes"), 'hex') THEN
    RAISE EXCEPTION 'claims_exchange_outbox_integrity: the manifest digest is not the SHA-256 of the frozen manifest bytes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."package_seal_sha256" IS DISTINCT FROM evidence."package_seal_sha256"
     OR NEW."package_seal_sha256" IS DISTINCT FROM encode(sha256(
       convert_to('SBN-A6-SUBMISSION-1' || chr(10), 'UTF8') || decode(source_freeze."payload_sha256", 'hex') || decode(evidence."manifest_sha256", 'hex')
       || uuid_send(source_freeze."claim_id") || uuid_send(source_freeze."draft_assessment_id") || uuid_send(source_freeze."approval_review_event_id") || uuid_send(source_freeze."pricing_run_id")), 'hex') THEN
    RAISE EXCEPTION 'claims_exchange_outbox_integrity: the package seal is not the A6-SUBMISSION-1 seal of this freeze'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT * INTO frozen FROM claims_exchange_outbox_frozen_header(source_freeze."canonical_payload_bytes");
  IF frozen.schema_version IS DISTINCT FROM NEW."payload_schema" THEN
    RAISE EXCEPTION 'claims_exchange_outbox_integrity: the frozen schemaVersion is not the freeze''s payload schema'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT e."facility_id", p."organization_id" INTO encounter_facility, claim_organization
  FROM "claims" c JOIN "encounters" e ON e."id" = c."encounter_id" JOIN "patients" p ON p."id" = e."patient_id"
  WHERE c."id" = NEW."claim_id";
  IF frozen.facility_id IS DISTINCT FROM NEW."facility_id" OR encounter_facility IS DISTINCT FROM NEW."facility_id" THEN
    RAISE EXCEPTION 'claims_exchange_outbox_scope: SC3 the intent facility is not the frozen header facility and the current encounter facility'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT rp."facility_id" INTO profile_facility FROM "facility_regulatory_profiles" rp WHERE rp."id" = NEW."facility_regulatory_profile_id";
  IF frozen.regulatory_profile_id IS DISTINCT FROM NEW."facility_regulatory_profile_id" OR profile_facility IS DISTINCT FROM NEW."facility_id" THEN
    RAISE EXCEPTION 'claims_exchange_outbox_scope: SC4 the regulatory profile is not the frozen header profile of this facility'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT f."organization_id" INTO facility_organization FROM "facilities" f WHERE f."id" = NEW."facility_id";
  IF facility_organization IS DISTINCT FROM NEW."organization_id" OR claim_organization IS DISTINCT FROM NEW."organization_id" THEN
    RAISE EXCEPTION 'claims_exchange_outbox_scope: SC5 the organization is not the facility''s and the claim''s'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."route_type" = 'DUBAI_DHPO_ECLAIMLINK' AND frozen.jurisdiction_code IS DISTINCT FROM 'AE-DU' THEN
    RAISE EXCEPTION 'claims_exchange_outbox_scope: SC8 a Dubai route needs the frozen jurisdiction AE-DU'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."profile_version_id" IS NOT NULL THEN
    SELECT v."organization_id", v."facility_id", v."route_type", v."environment", v."configuration_fingerprint_sha256" INTO bound
    FROM "claims_exchange_profile_versions" v WHERE v."id" = NEW."profile_version_id";
    IF NOT FOUND OR bound."organization_id" IS DISTINCT FROM NEW."organization_id" OR bound."facility_id" IS DISTINCT FROM NEW."facility_id"
       OR bound."route_type" IS DISTINCT FROM NEW."route_type" OR bound."environment" IS DISTINCT FROM NEW."environment"
       OR bound."configuration_fingerprint_sha256" IS DISTINCT FROM NEW."profile_fingerprint_sha256" THEN
      RAISE EXCEPTION 'claims_exchange_outbox_scope: SC9 the profile version is not a version of this exact scope and fingerprint'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  SELECT l."id", l."sequence", l."event_code" INTO latest_release FROM "claim_freeze_lifecycle_events" l
  WHERE l."claim_submission_id" = NEW."submission_id" ORDER BY l."sequence" DESC LIMIT 1;
  IF latest_release."id" IS NULL OR latest_release."event_code" IS DISTINCT FROM 'AUTHORIZE_RELEASE'
     OR latest_release."id" IS DISTINCT FROM NEW."release_event_id" OR latest_release."sequence" IS DISTINCT FROM NEW."release_last_sequence" THEN
    RAISE EXCEPTION 'claims_exchange_outbox_release: the submission''s latest lifecycle event is not this AUTHORIZE_RELEASE'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM "claim_correction_links" k WHERE k."prior_submission_id" = NEW."submission_id") THEN
    RAISE EXCEPTION 'claims_exchange_outbox_correction: a corrected submission is never registered'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "organization_memberships" m
    WHERE m."id" = NEW."recorded_by_membership_id" AND m."organization_id" = NEW."organization_id" AND m."user_id" = NEW."recorded_by_user_id"
  ) OR NOT claims_exchange_outbox_grants(NEW."recorded_by_membership_id", 'claimsOutbox.register') THEN
    RAISE EXCEPTION 'claims_exchange_outbox_member: an intent is recorded through the acting user''s own membership granting claimsOutbox.register'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

CREATE TRIGGER claims_exchange_outbox_intents_insert_guard_trg
  BEFORE INSERT ON "claims_exchange_outbox_intents"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_outbox_intents_insert_guard();

-- D7a — at commit, every intent has exactly one REGISTER_INTENT, at sequence 1 (an intent without it never persists).
CREATE OR REPLACE FUNCTION claims_exchange_outbox_intents_registered_check()
RETURNS TRIGGER AS $$
BEGIN
  IF (SELECT count(*) FROM "claims_exchange_outbox_events" e
      WHERE e."intent_id" = NEW."id" AND e."event_code" = 'REGISTER_INTENT' AND e."sequence" = 1) <> 1 THEN
    RAISE EXCEPTION 'claims_exchange_outbox_registration: an intent is committed only with exactly one REGISTER_INTENT at sequence 1'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

CREATE CONSTRAINT TRIGGER claims_exchange_outbox_intents_registered_trg
  AFTER INSERT ON "claims_exchange_outbox_intents"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_outbox_intents_registered_check();

-- D6/D7a — an event is recorded at the database's own time, as the next number of its intent, following exactly its
-- intent's latest event, by the acting user's own membership of the organization holding the event's permission now
-- (claimsOutbox.register for REGISTER_INTENT, claimsOutbox.govern otherwise). The current state is derived here from
-- (a) the REGISTER_INTENT reason and (b) the latest event:
--   REGISTER_INTENT: the intent's first event, written by the transaction that wrote the intent, with the intent's own
--     hold_reason_code;
--   PLACE_INTERNAL_HOLD: only when the latest is a REGISTER_INTENT without a reason (registered STAGED) or a CLEAR;
--   CLEAR_INTERNAL_HOLD: only when the latest is a PLACE_INTERNAL_HOLD (a human hold of a registered-STAGED intent);
--     it takes the Claim then the facility lock and re-checks the A6.8 release (the same event, still the latest) and
--     the A6.9 lineage (the submission is no link's prior);
--   CANCEL_INTENT: from any state but CANCELLED; nothing follows a CANCEL_INTENT.
-- Route usability is not evaluated here (K1).
CREATE OR REPLACE FUNCTION claims_exchange_outbox_events_insert_guard()
RETURNS TRIGGER AS $$
DECLARE
  intent RECORD;
  last_sequence integer := 0;
  latest_event RECORD;
  registered_reason text;
  required_permission text;
  latest_release RECORD;
BEGIN
  IF NEW."recorded_at" IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'claims_exchange_outbox_time: an event is recorded at the database''s own time'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT i.xmin AS row_xmin, i."claim_id", i."facility_id", i."submission_id", i."release_event_id", i."hold_reason_code"
    INTO intent
  FROM "claims_exchange_outbox_intents" i WHERE i."id" = NEW."intent_id";
  IF NOT FOUND THEN
    RETURN NEW; -- the foreign key reports a missing intent
  END IF;

  required_permission := CASE NEW."event_code" WHEN 'REGISTER_INTENT' THEN 'claimsOutbox.register' ELSE 'claimsOutbox.govern' END;
  IF NOT EXISTS (
    SELECT 1 FROM "organization_memberships" m
    WHERE m."id" = NEW."actor_membership_id" AND m."organization_id" = NEW."organization_id" AND m."user_id" = NEW."actor_user_id"
  ) OR NOT claims_exchange_outbox_grants(NEW."actor_membership_id", required_permission) THEN
    RAISE EXCEPTION 'claims_exchange_outbox_member: an event is recorded through the acting user''s own membership holding the event''s permission'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT COALESCE(max(e."sequence"), 0) INTO last_sequence FROM "claims_exchange_outbox_events" e WHERE e."intent_id" = NEW."intent_id";
  IF NEW."sequence" IS DISTINCT FROM last_sequence + 1 THEN
    RAISE EXCEPTION 'claims_exchange_outbox_sequence: an event is the next number of its intent'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."event_code" = 'REGISTER_INTENT' THEN
    IF last_sequence <> 0 OR intent.row_xmin <> pg_current_xact_id()::xid THEN
      RAISE EXCEPTION 'claims_exchange_outbox_transition: REGISTER_INTENT is written once, by the transaction that wrote its intent'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."reason_code" IS DISTINCT FROM intent."hold_reason_code" THEN
      RAISE EXCEPTION 'claims_exchange_outbox_transition: the REGISTER_INTENT reason is the intent''s hold reason'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  SELECT e."id", e."event_code" INTO latest_event FROM "claims_exchange_outbox_events" e
  WHERE e."intent_id" = NEW."intent_id" ORDER BY e."sequence" DESC LIMIT 1;
  IF latest_event."id" IS NULL OR NEW."prior_event_id" IS DISTINCT FROM latest_event."id" THEN
    RAISE EXCEPTION 'claims_exchange_outbox_predecessor: an event follows exactly its intent''s latest event'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT e."reason_code" INTO registered_reason FROM "claims_exchange_outbox_events" e
  WHERE e."intent_id" = NEW."intent_id" AND e."event_code" = 'REGISTER_INTENT';

  IF latest_event."event_code" = 'CANCEL_INTENT' THEN
    RAISE EXCEPTION 'claims_exchange_outbox_transition: nothing follows CANCEL_INTENT'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."event_code" = 'PLACE_INTERNAL_HOLD'
     AND NOT ((latest_event."event_code" = 'REGISTER_INTENT' AND registered_reason IS NULL) OR latest_event."event_code" = 'CLEAR_INTERNAL_HOLD') THEN
    RAISE EXCEPTION 'claims_exchange_outbox_transition: an internal hold is placed only on a STAGED_SYNTHETIC intent'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."event_code" = 'CLEAR_INTERNAL_HOLD' THEN
    IF latest_event."event_code" IS DISTINCT FROM 'PLACE_INTERNAL_HOLD' OR registered_reason IS NOT NULL THEN
      RAISE EXCEPTION 'claims_exchange_outbox_transition: only a human hold of an intent registered STAGED is cleared'
        USING ERRCODE = 'check_violation';
    END IF;
    PERFORM 1 FROM "claims" WHERE "id" = intent."claim_id" FOR UPDATE;
    PERFORM 1 FROM "facilities" WHERE "id" = intent."facility_id" FOR UPDATE;
    SELECT l."id", l."event_code" INTO latest_release FROM "claim_freeze_lifecycle_events" l
    WHERE l."claim_submission_id" = intent."submission_id" ORDER BY l."sequence" DESC LIMIT 1;
    IF latest_release."id" IS DISTINCT FROM intent."release_event_id" OR latest_release."event_code" IS DISTINCT FROM 'AUTHORIZE_RELEASE' THEN
      RAISE EXCEPTION 'claims_exchange_outbox_release: a hold is cleared only while the recorded release is still the latest lifecycle event'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "claim_correction_links" k WHERE k."prior_submission_id" = intent."submission_id") THEN
      RAISE EXCEPTION 'claims_exchange_outbox_correction: a hold of a corrected submission is never cleared'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

CREATE TRIGGER claims_exchange_outbox_events_insert_guard_trg
  BEFORE INSERT ON "claims_exchange_outbox_events"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_outbox_events_insert_guard();

-- D7a — intents and events are history: never updated (not even a no-op update), never deleted and never wiped in bulk
-- (a TRUNCATE ... CASCADE included), by any role, the writer role and the table owner included.
CREATE OR REPLACE FUNCTION claims_exchange_outbox_append_only()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER claims_exchange_outbox_intents_append_only_trg
  BEFORE UPDATE OR DELETE ON "claims_exchange_outbox_intents"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_outbox_append_only();

CREATE TRIGGER claims_exchange_outbox_intents_no_truncate_trg
  BEFORE TRUNCATE ON "claims_exchange_outbox_intents"
  FOR EACH STATEMENT EXECUTE FUNCTION claims_exchange_outbox_append_only();

CREATE TRIGGER claims_exchange_outbox_events_append_only_trg
  BEFORE UPDATE OR DELETE ON "claims_exchange_outbox_events"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_outbox_append_only();

CREATE TRIGGER claims_exchange_outbox_events_no_truncate_trg
  BEFORE TRUNCATE ON "claims_exchange_outbox_events"
  FOR EACH STATEMENT EXECUTE FUNCTION claims_exchange_outbox_append_only();

-- There is deliberately no status, state, current, latest, attempt, sent, delivery, acknowledgement or eligibility
-- column, no payload, mapped bytes, output digest, schema package or PHI, and no new column on any A1–A9.4 or CRG table.
