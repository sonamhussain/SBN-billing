-- A9.6 — Transport Attempt & External Transaction Binding (contract A9-TRANSPORT-ATTEMPT-1)
--
-- Creates exactly two append-only tables: claims_exchange_transport_attempts (one immutable internal execution attempt
-- for one exact A9.5 outbox intent, synthetic only) and claims_exchange_transport_events (the ordered events of one
-- attempt). Indexes, RESTRICT foreign keys (the attempt reaches its intent, and the events reach their attempt, through
-- composite keys, so the organization and facility copies can never diverge), CHECKs for the contract, the synthetic
-- route, the digests, the pinned byte length, the NULL mapping columns (change 2.1), the CRG status, the event shapes and
-- the fixture fields, insert guards that hold database time, the exact A9.5 intent identity, the frozen bytes, the A6.8
-- release, the A6.9 lineage, the acting membership and its permission, the predecessor chain, the sequence, the
-- transition and the two-transaction rule around BEGIN (D05), a commit-time check that every attempt has exactly one
-- CREATE_ATTEMPT, append-only and TRUNCATE triggers, and the write boundary for the separate writer login. No applied
-- migration is modified and no existing table is altered; the only change outside the two new tables is a read grant
-- to the new writer login.
--
-- This migration creates no role and grants no role membership. The writer login sbn_claims_transport_writer is
-- provisioned beforehand by the database administrator or the deployment process
-- (backend/src/scripts/provision-claims-transport-writer.ts). The migration only verifies it, fails closed when it is
-- missing or unsafe, and grants the writer its table privileges as the owner of those tables.

-- Fail closed before any object is created: the writer must exist, log in, hold no administrative attribute, and no
-- role may be a member of it (no other login can SET ROLE to it); it is itself a member of no role.
DO $$
DECLARE
  writer pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO writer FROM pg_roles WHERE rolname = 'sbn_claims_transport_writer';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'claims_exchange_transport_provisioning: the role sbn_claims_transport_writer must be provisioned by the database administrator before this migration'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT writer.rolcanlogin OR writer.rolsuper OR writer.rolcreaterole OR writer.rolcreatedb OR writer.rolreplication OR writer.rolbypassrls OR writer.rolinherit THEN
    RAISE EXCEPTION 'claims_exchange_transport_provisioning: sbn_claims_transport_writer must be LOGIN, NOINHERIT and hold no SUPERUSER, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS attribute'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE roleid = writer.oid OR member = writer.oid) THEN
    RAISE EXCEPTION 'claims_exchange_transport_provisioning: no role may be a member of sbn_claims_transport_writer, and it may be a member of no role'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;

-- A9.6 records an INTERNAL synthetic execution attempt only. No claim bytes, mapped bytes, endpoint, credential,
-- external transaction id, acknowledgement, payer result or PHI is stored. A synthetic observation proves only that an
-- in-process fixture answered; it never proves receipt, acceptance, processing or payment.
--
-- This SQL is a SECONDARY consistency check. The service is the only full validator: route candidacy and profile
-- currency (A9.1/A9.2) and the CRG status are judged there, through the owners' own readers (Safeguard 1). Residual: a
-- holder of the writer credential itself, or a superuser (who can assume any role and disable triggers), is outside
-- this boundary, as for A9.5 (R-A95-1).

-- CreateTable
CREATE TABLE "claims_exchange_transport_attempts" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "outbox_intent_id" UUID NOT NULL,
    "claim_id" UUID NOT NULL,
    "submission_id" UUID NOT NULL,
    "route_type" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "profile_version_id" UUID NOT NULL,
    "profile_fingerprint_sha256" CHAR(64) NOT NULL,
    "payload_sha256" CHAR(64) NOT NULL,
    "manifest_sha256" CHAR(64) NOT NULL,
    "package_seal_sha256" CHAR(64) NOT NULL,
    "prepared_bytes_sha256" CHAR(64) NOT NULL,
    "prepared_bytes_length" INTEGER NOT NULL,
    "release_event_id" UUID NOT NULL,
    "correction_lineage_digest" CHAR(64) NOT NULL,
    "crg_coding_status" TEXT NOT NULL,
    "mapping_contract" TEXT,
    "mapping_digest" CHAR(64),
    "recorded_by_user_id" UUID NOT NULL,
    "recorded_by_membership_id" UUID NOT NULL,
    "contract_version" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "claims_exchange_transport_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "claims_exchange_transport_events" (
    "id" UUID NOT NULL,
    "attempt_id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "event_code" TEXT NOT NULL,
    "reason_code" TEXT,
    "prior_event_id" UUID,
    "synthetic_fixture_id" TEXT,
    "observed_sha256" CHAR(64),
    "actor_user_id" UUID NOT NULL,
    "actor_membership_id" UUID NOT NULL,
    "contract_version" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "claims_exchange_transport_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_transport_attempts_outbox_intent_id_key" ON "claims_exchange_transport_attempts"("outbox_intent_id");

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_transport_attempts_scope_key" ON "claims_exchange_transport_attempts"("id", "organization_id", "facility_id");

-- CreateIndex
CREATE INDEX "claims_exchange_transport_attempts_intent_scope_idx" ON "claims_exchange_transport_attempts"("outbox_intent_id", "organization_id");

-- CreateIndex
CREATE INDEX "claims_exchange_transport_attempts_organization_id_idx" ON "claims_exchange_transport_attempts"("organization_id");

-- CreateIndex
CREATE INDEX "claims_exchange_transport_attempts_facility_id_idx" ON "claims_exchange_transport_attempts"("facility_id");

-- CreateIndex
CREATE INDEX "claims_exchange_transport_attempts_claim_id_idx" ON "claims_exchange_transport_attempts"("claim_id");

-- CreateIndex
CREATE INDEX "claims_exchange_transport_attempts_submission_id_idx" ON "claims_exchange_transport_attempts"("submission_id");

-- CreateIndex
CREATE INDEX "claims_exchange_transport_attempts_profile_version_id_idx" ON "claims_exchange_transport_attempts"("profile_version_id");

-- CreateIndex
CREATE INDEX "claims_exchange_transport_attempts_release_event_id_idx" ON "claims_exchange_transport_attempts"("release_event_id");

-- CreateIndex
CREATE INDEX "claims_exchange_transport_attempts_recorded_by_user_id_idx" ON "claims_exchange_transport_attempts"("recorded_by_user_id");

-- CreateIndex
CREATE INDEX "claims_exchange_transport_attempts_recorded_by_membership_i_idx" ON "claims_exchange_transport_attempts"("recorded_by_membership_id");

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_transport_events_attempt_id_sequence_key" ON "claims_exchange_transport_events"("attempt_id", "sequence");

-- CreateIndex
CREATE INDEX "claims_exchange_transport_events_attempt_id_organization_id_idx" ON "claims_exchange_transport_events"("attempt_id", "organization_id", "facility_id");

-- CreateIndex
CREATE INDEX "claims_exchange_transport_events_actor_user_id_idx" ON "claims_exchange_transport_events"("actor_user_id");

-- CreateIndex
CREATE INDEX "claims_exchange_transport_events_actor_membership_id_idx" ON "claims_exchange_transport_events"("actor_membership_id");

-- AddForeignKey
ALTER TABLE "claims_exchange_transport_attempts" ADD CONSTRAINT "claims_exchange_transport_attempts_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_transport_attempts" ADD CONSTRAINT "claims_exchange_transport_attempts_facility_id_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_transport_attempts" ADD CONSTRAINT "claims_exchange_transport_attempts_intent_scope_fkey" FOREIGN KEY ("outbox_intent_id", "organization_id") REFERENCES "claims_exchange_outbox_intents"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_transport_attempts" ADD CONSTRAINT "claims_exchange_transport_attempts_claim_id_fkey" FOREIGN KEY ("claim_id") REFERENCES "claims"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_transport_attempts" ADD CONSTRAINT "claims_exchange_transport_attempts_submission_id_fkey" FOREIGN KEY ("submission_id") REFERENCES "claim_freezes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_transport_attempts" ADD CONSTRAINT "claims_exchange_transport_attempts_profile_version_id_fkey" FOREIGN KEY ("profile_version_id") REFERENCES "claims_exchange_profile_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_transport_attempts" ADD CONSTRAINT "claims_exchange_transport_attempts_release_event_id_fkey" FOREIGN KEY ("release_event_id") REFERENCES "claim_freeze_lifecycle_events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_transport_attempts" ADD CONSTRAINT "claims_exchange_transport_attempts_recorded_by_user_id_fkey" FOREIGN KEY ("recorded_by_user_id") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_transport_attempts" ADD CONSTRAINT "claims_exchange_transport_attempts_recorded_by_membership__fkey" FOREIGN KEY ("recorded_by_membership_id") REFERENCES "organization_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_transport_events" ADD CONSTRAINT "claims_exchange_transport_events_attempt_scope_fkey" FOREIGN KEY ("attempt_id", "organization_id", "facility_id") REFERENCES "claims_exchange_transport_attempts"("id", "organization_id", "facility_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_transport_events" ADD CONSTRAINT "claims_exchange_transport_events_prior_event_id_fkey" FOREIGN KEY ("prior_event_id") REFERENCES "claims_exchange_transport_events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_transport_events" ADD CONSTRAINT "claims_exchange_transport_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_transport_events" ADD CONSTRAINT "claims_exchange_transport_events_actor_membership_id_fkey" FOREIGN KEY ("actor_membership_id") REFERENCES "organization_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand-written integrity (A9.6 §04, D01, D02, D05, change 2.1) ----------------------------------------------------

-- D02 — an event can have only one successor; an attempt has one CREATE_ATTEMPT and one BEGIN_INVOCATION. Of two racing
-- events naming the same predecessor exactly one can commit (the other fails with 23505, or 40001 under SERIALIZABLE).
CREATE UNIQUE INDEX "claims_exchange_transport_events_prior_event_id_key" ON "claims_exchange_transport_events"("prior_event_id") WHERE "prior_event_id" IS NOT NULL;

CREATE UNIQUE INDEX "claims_exchange_transport_events_one_create_key" ON "claims_exchange_transport_events"("attempt_id") WHERE "event_code" = 'CREATE_ATTEMPT';

CREATE UNIQUE INDEX "claims_exchange_transport_events_one_begin_key" ON "claims_exchange_transport_events"("attempt_id") WHERE "event_code" = 'BEGIN_INVOCATION';

-- §04 / change 2.1 — the attempt's fixed contract, the synthetic route only, lowercase digests, the prepared bytes equal
-- to the frozen payload (same digest, positive length), the NULL mapping columns and A9.6's two CRG status names. A
-- CHECK passes when its expression is NULL, so every comparison on a nullable column is explicit.
ALTER TABLE "claims_exchange_transport_attempts"
  ADD CONSTRAINT "claims_exchange_transport_attempts_contract_check" CHECK ("contract_version" = 'A9-TRANSPORT-ATTEMPT-1');

ALTER TABLE "claims_exchange_transport_attempts"
  ADD CONSTRAINT "claims_exchange_transport_attempts_route_check" CHECK ("route_type" = 'CONTROLLED_SYNTHETIC' AND "environment" = 'SYNTHETIC');

ALTER TABLE "claims_exchange_transport_attempts"
  ADD CONSTRAINT "claims_exchange_transport_attempts_digest_check" CHECK (
    "profile_fingerprint_sha256" ~ '^[0-9a-f]{64}$' AND "payload_sha256" ~ '^[0-9a-f]{64}$' AND "manifest_sha256" ~ '^[0-9a-f]{64}$'
    AND "package_seal_sha256" ~ '^[0-9a-f]{64}$' AND "prepared_bytes_sha256" ~ '^[0-9a-f]{64}$' AND "correction_lineage_digest" ~ '^[0-9a-f]{64}$'
  );

ALTER TABLE "claims_exchange_transport_attempts"
  ADD CONSTRAINT "claims_exchange_transport_attempts_prepared_bytes_check" CHECK ("prepared_bytes_sha256" = "payload_sha256" AND "prepared_bytes_length" > 0);

ALTER TABLE "claims_exchange_transport_attempts"
  ADD CONSTRAINT "claims_exchange_transport_attempts_mapping_null_check" CHECK ("mapping_contract" IS NULL AND "mapping_digest" IS NULL);

ALTER TABLE "claims_exchange_transport_attempts"
  ADD CONSTRAINT "claims_exchange_transport_attempts_crg_status_check" CHECK ("crg_coding_status" IN ('VERIFIED_AS_RECORDED', 'LEGACY_UNVERIFIED'));

-- D02 / implementation choice 7 — the event's fixed contract, a positive sequence, the exact shape of each event (CREATE
-- first with no predecessor; ABANDON and REFER with a reason of their list; every other event without a reason) and the
-- fixture fields (set on RECORD_SYNTHETIC_OBSERVATION only, with a known fixture and a lowercase digest). No free text.
ALTER TABLE "claims_exchange_transport_events"
  ADD CONSTRAINT "claims_exchange_transport_events_contract_check" CHECK ("contract_version" = 'A9-TRANSPORT-ATTEMPT-1' AND "sequence" > 0);

ALTER TABLE "claims_exchange_transport_events"
  ADD CONSTRAINT "claims_exchange_transport_events_shape_check" CHECK (
    ("event_code" = 'CREATE_ATTEMPT' AND "sequence" = 1 AND "prior_event_id" IS NULL AND "reason_code" IS NULL)
    OR ("event_code" = 'BEGIN_INVOCATION' AND "sequence" > 1 AND "prior_event_id" IS NOT NULL AND "reason_code" IS NULL)
    OR ("event_code" = 'RECORD_SYNTHETIC_OBSERVATION' AND "sequence" > 1 AND "prior_event_id" IS NOT NULL AND "reason_code" IS NULL)
    OR ("event_code" = 'ABANDON_BEFORE_START' AND "sequence" > 1 AND "prior_event_id" IS NOT NULL
        AND "reason_code" IS NOT NULL AND "reason_code" IN ('REQUEST_WITHDRAWN', 'OWNER_STATE_CHANGED', 'GOVERNANCE_DIRECTION'))
    OR ("event_code" = 'REFER_TO_A9_8' AND "sequence" > 1 AND "prior_event_id" IS NOT NULL
        AND "reason_code" IS NOT NULL AND "reason_code" IN ('SYNTHETIC_TIMEOUT', 'CORRELATION_MISMATCH', 'OUTCOME_NOT_RECORDED'))
  );

ALTER TABLE "claims_exchange_transport_events"
  ADD CONSTRAINT "claims_exchange_transport_events_fixture_check" CHECK (
    ("event_code" = 'RECORD_SYNTHETIC_OBSERVATION'
      AND "synthetic_fixture_id" IS NOT NULL AND "synthetic_fixture_id" IN ('SYN-OBSERVED-1', 'SYN-TIMEOUT-1', 'SYN-WRONG-CORRELATION-1', 'SYN-ABORT-AFTER-BEGIN-1')
      AND "observed_sha256" IS NOT NULL AND "observed_sha256" ~ '^[0-9a-f]{64}$')
    OR ("event_code" <> 'RECORD_SYNTHETIC_OBSERVATION' AND "synthetic_fixture_id" IS NULL AND "observed_sha256" IS NULL)
  );

-- D06 (actors) — whether a membership's roles grant a permission now (A1: membership_roles -> role_permissions ->
-- permissions), A9.6's own copy of the A1 join.
CREATE OR REPLACE FUNCTION claims_exchange_transport_grants(membership uuid, permission_code text)
RETURNS boolean AS $$
  SELECT EXISTS (
    SELECT 1
    FROM "membership_roles" mr
    JOIN "role_permissions" rp ON rp."role_id" = mr."role_id"
    JOIN "permissions" p ON p."id" = rp."permission_id"
    WHERE mr."membership_id" = membership AND p."code" = permission_code
  );
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

-- Whether the A9.5 intent's recorded disposition is STAGED_SYNTHETIC now: its latest event is a REGISTER_INTENT without
-- a reason or a CLEAR_INTERNAL_HOLD (A9.5's own transition table, read, never written). A secondary check only; the
-- service reduces the full chain with A9.5's own reducer.
CREATE OR REPLACE FUNCTION claims_exchange_transport_intent_staged(intent uuid)
RETURNS boolean AS $$
  SELECT COALESCE((
    SELECT (e."event_code" = 'REGISTER_INTENT' AND e."reason_code" IS NULL) OR e."event_code" = 'CLEAR_INTERNAL_HOLD'
    FROM "claims_exchange_outbox_events" e
    WHERE e."intent_id" = intent
    ORDER BY e."sequence" DESC
    LIMIT 1
  ), false);
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

-- The write boundary. The writer is a separate login with its own credential, used only by the A9.6 write path, whose
-- whole transaction (locks, owner reads, inserts, journal) runs on that login's connection. Writes on both tables are
-- revoked from PUBLIC; only the writer holds INSERT (and SELECT, for RETURNING). The application login is granted
-- nothing here and is never a member of the writer.
REVOKE ALL ON "claims_exchange_transport_attempts", "claims_exchange_transport_events" FROM PUBLIC;
GRANT SELECT, INSERT ON "claims_exchange_transport_attempts", "claims_exchange_transport_events" TO sbn_claims_transport_writer;

-- Least privilege for the rest of the write transaction: read-only access to exactly the owner tables the A9.6 steps
-- read through the owner readers (A6.7, A6.8, A6.9, CRG-01, A9.1/A9.2, A9.5 and A1/A2), and the journal row. No UPDATE,
-- DELETE or TRUNCATE on any table. The Claim and facility rows are locked only through the function below.
GRANT SELECT ON
  "claims", "claim_freezes", "claim_freeze_evidence_manifests", "claim_freeze_lifecycle_events", "claim_correction_links",
  "encounters", "patients", "pre_claim_readiness_assessments", "validation_runs", "validation_findings",
  "facilities", "facility_regulatory_profiles", "external_identifiers", "organization_memberships", "user",
  "membership_roles", "role_permissions", "permissions",
  "claims_exchange_profile_versions", "claims_exchange_profile_events",
  "claims_exchange_outbox_intents", "claims_exchange_outbox_events",
  "crg_code_system_datasets", "crg_code_system_rights", "crg_release_code_memberships", "crg_release_imports",
  "crg_validation_code_receipts", "crg_validation_receipt_manifests", "crg_validation_scopes",
  "reference_datasets", "reference_dataset_versions"
  TO sbn_claims_transport_writer;
GRANT SELECT, INSERT ON "audit_events" TO sbn_claims_transport_writer;

-- The row locks of the write path (Claim first, then facility). A row lock needs UPDATE privilege on its table, which the
-- writer must not hold; this function takes exactly the Claim or the facility row FOR UPDATE NOWAIT for the caller's
-- transaction and nothing else (a busy row raises 55P03, as the shared helper does). Only the writer may execute it.
CREATE OR REPLACE FUNCTION claims_exchange_transport_lock_row(target text, row_id uuid)
RETURNS boolean AS $$
BEGIN
  IF target = 'claims' THEN
    PERFORM 1 FROM "claims" WHERE "id" = row_id FOR UPDATE NOWAIT;
  ELSIF target = 'facilities' THEN
    PERFORM 1 FROM "facilities" WHERE "id" = row_id FOR UPDATE NOWAIT;
  ELSE
    RAISE EXCEPTION 'claims_exchange_transport_lock: % is not lockable', target USING ERRCODE = 'check_violation';
  END IF;
  RETURN FOUND;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION claims_exchange_transport_lock_row(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claims_exchange_transport_lock_row(text, uuid) TO sbn_claims_transport_writer;

-- The first BEFORE INSERT trigger on each table, in invoker mode (its name sorts first): any insert whose current_user is
-- not the writer login is refused with 42501, the application login and the table owner included.
CREATE OR REPLACE FUNCTION claims_exchange_transport_write_boundary()
RETURNS TRIGGER AS $$
BEGIN
  IF current_user <> 'sbn_claims_transport_writer' THEN
    RAISE EXCEPTION 'claims_exchange_transport_boundary: only the transport writer role may insert into %', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER claims_exchange_transport_attempts_0_write_boundary_trg
  BEFORE INSERT ON "claims_exchange_transport_attempts"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_transport_write_boundary();

CREATE TRIGGER claims_exchange_transport_events_0_write_boundary_trg
  BEFORE INSERT ON "claims_exchange_transport_events"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_transport_write_boundary();

-- §04 / Phase A — an attempt is recorded at the database's own time, after taking the Claim row then the facility row
-- FOR UPDATE (the service's own order; a no-op when the service already holds them). It then holds:
--   T016/T017/T054  every pinned identity equals the A9.5 intent's: organization, facility, Claim, submission, route,
--                   environment, profile version and fingerprint, payload, manifest and seal digests, release event and
--                   lineage digest; the intent is on the synthetic route;
--   T031–T033       the intent's recorded disposition is STAGED_SYNTHETIC now;
--   T021/T045       prepared bytes digest = SHA-256 of the A6.7 frozen bytes = the freeze's payload digest, and the
--                   length = the frozen bytes' octet length;
--   T022            manifest digest and seal = the A6.7 evidence package's;
--   T023–T026       the submission's latest A6.8 event is an AUTHORIZE_RELEASE with exactly the pinned id;
--   T028/T029       the submission is the prior of no A6.9 correction link;
--   T093            the recorder's own membership of the organization grants claimsTransport.prepare now.
-- SECURITY DEFINER with a fixed search_path: the writer role needs no further grant.
CREATE OR REPLACE FUNCTION claims_exchange_transport_attempts_insert_guard()
RETURNS TRIGGER AS $$
DECLARE
  intent RECORD;
  frozen RECORD;
  evidence RECORD;
  latest_release RECORD;
BEGIN
  IF NEW."recorded_at" IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'claims_exchange_transport_time: an attempt is recorded at the database''s own time'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM "claims" WHERE "id" = NEW."claim_id" FOR UPDATE;
  PERFORM 1 FROM "facilities" WHERE "id" = NEW."facility_id" FOR UPDATE;

  SELECT i."organization_id", i."facility_id", i."claim_id", i."submission_id", i."route_type", i."environment",
         i."profile_version_id", i."profile_fingerprint_sha256", i."payload_sha256", i."manifest_sha256",
         i."package_seal_sha256", i."release_event_id", i."correction_lineage_digest"
    INTO intent
  FROM "claims_exchange_outbox_intents" i WHERE i."id" = NEW."outbox_intent_id";
  IF NOT FOUND THEN
    RETURN NEW; -- the foreign key reports a missing intent
  END IF;
  IF intent."organization_id" IS DISTINCT FROM NEW."organization_id"
     OR intent."facility_id" IS DISTINCT FROM NEW."facility_id"
     OR intent."claim_id" IS DISTINCT FROM NEW."claim_id"
     OR intent."submission_id" IS DISTINCT FROM NEW."submission_id"
     OR intent."route_type" IS DISTINCT FROM NEW."route_type"
     OR intent."environment" IS DISTINCT FROM NEW."environment"
     OR intent."profile_version_id" IS DISTINCT FROM NEW."profile_version_id"
     OR intent."profile_fingerprint_sha256" IS DISTINCT FROM NEW."profile_fingerprint_sha256"
     OR intent."payload_sha256" IS DISTINCT FROM NEW."payload_sha256"
     OR intent."manifest_sha256" IS DISTINCT FROM NEW."manifest_sha256"
     OR intent."package_seal_sha256" IS DISTINCT FROM NEW."package_seal_sha256"
     OR intent."release_event_id" IS DISTINCT FROM NEW."release_event_id"
     OR intent."correction_lineage_digest" IS DISTINCT FROM NEW."correction_lineage_digest" THEN
    RAISE EXCEPTION 'claims_exchange_transport_identity: every pinned identity of an attempt is its A9.5 intent''s'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT claims_exchange_transport_intent_staged(NEW."outbox_intent_id") THEN
    RAISE EXCEPTION 'claims_exchange_transport_intent: an attempt is prepared only for an intent whose recorded disposition is STAGED_SYNTHETIC'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT f."claim_id", f."payload_sha256", f."canonical_payload_bytes" INTO frozen
  FROM "claim_freezes" f WHERE f."id" = NEW."submission_id";
  IF frozen."claim_id" IS DISTINCT FROM NEW."claim_id"
     OR NEW."prepared_bytes_sha256" IS DISTINCT FROM frozen."payload_sha256"
     OR NEW."prepared_bytes_sha256" IS DISTINCT FROM encode(sha256(frozen."canonical_payload_bytes"), 'hex')
     OR NEW."prepared_bytes_length" IS DISTINCT FROM octet_length(frozen."canonical_payload_bytes") THEN
    RAISE EXCEPTION 'claims_exchange_transport_bytes: the prepared bytes are exactly the A6.7 frozen bytes (digest and length)'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT m."manifest_sha256", m."package_seal_sha256" INTO evidence
  FROM "claim_freeze_evidence_manifests" m WHERE m."claim_submission_id" = NEW."submission_id";
  IF NEW."manifest_sha256" IS DISTINCT FROM evidence."manifest_sha256" OR NEW."package_seal_sha256" IS DISTINCT FROM evidence."package_seal_sha256" THEN
    RAISE EXCEPTION 'claims_exchange_transport_seal: the manifest digest and seal are the A6.7 evidence package''s'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT l."id", l."event_code" INTO latest_release FROM "claim_freeze_lifecycle_events" l
  WHERE l."claim_submission_id" = NEW."submission_id" ORDER BY l."sequence" DESC LIMIT 1;
  IF latest_release."id" IS DISTINCT FROM NEW."release_event_id" OR latest_release."event_code" IS DISTINCT FROM 'AUTHORIZE_RELEASE' THEN
    RAISE EXCEPTION 'claims_exchange_transport_release: an attempt is prepared only while the pinned release is the latest lifecycle event'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM "claim_correction_links" k WHERE k."prior_submission_id" = NEW."submission_id") THEN
    RAISE EXCEPTION 'claims_exchange_transport_correction: a corrected submission is never attempted'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "organization_memberships" m
    WHERE m."id" = NEW."recorded_by_membership_id" AND m."organization_id" = NEW."organization_id" AND m."user_id" = NEW."recorded_by_user_id"
  ) OR NOT claims_exchange_transport_grants(NEW."recorded_by_membership_id", 'claimsTransport.prepare') THEN
    RAISE EXCEPTION 'claims_exchange_transport_member: an attempt is recorded through the recorder''s own membership holding claimsTransport.prepare'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

CREATE TRIGGER claims_exchange_transport_attempts_insert_guard_trg
  BEFORE INSERT ON "claims_exchange_transport_attempts"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_transport_attempts_insert_guard();

-- T055/T060 — at commit, every attempt has exactly one CREATE_ATTEMPT, at sequence 1 (an attempt without it never
-- persists).
CREATE OR REPLACE FUNCTION claims_exchange_transport_attempts_created_check()
RETURNS TRIGGER AS $$
BEGIN
  IF (SELECT count(*) FROM "claims_exchange_transport_events" e
      WHERE e."attempt_id" = NEW."id" AND e."event_code" = 'CREATE_ATTEMPT' AND e."sequence" = 1) <> 1 THEN
    RAISE EXCEPTION 'claims_exchange_transport_creation: an attempt is committed only with exactly one CREATE_ATTEMPT at sequence 1'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

CREATE CONSTRAINT TRIGGER claims_exchange_transport_attempts_created_trg
  AFTER INSERT ON "claims_exchange_transport_attempts"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_transport_attempts_created_check();

-- §03 / D05 — an event is recorded at the database's own time, as the next number of its attempt, following exactly its
-- attempt's latest event, by the acting user's own membership of the organization holding the event's permission now
-- (claimsTransport.prepare for CREATE_ATTEMPT, claimsTransport.simulate otherwise). The state is derived from the latest
-- event:
--   CREATE_ATTEMPT: the attempt's first event, written by the transaction that wrote the attempt;
--   BEGIN_INVOCATION and ABANDON_BEFORE_START: only when the latest is CREATE_ATTEMPT (PREPARED). BEGIN is written in a
--     transaction OTHER than the one that created the attempt (D05), after taking the Claim then the facility lock, and
--     re-checks the A6.8 release (the pinned event, still the latest), the A6.9 lineage (the submission is no link's
--     prior), the A9.5 disposition (still STAGED_SYNTHETIC) and the frozen bytes (digest and length) — Safeguard 1, the
--     SQL part;
--   RECORD_SYNTHETIC_OBSERVATION and REFER_TO_A9_8: only when the latest is BEGIN_INVOCATION (INVOCATION_UNKNOWN), and
--     in a transaction OTHER than the one that wrote the BEGIN, so the BEGIN was committed before the invocation (T071);
--   nothing follows SYNTHETIC_OBSERVED, ABANDONED_PRE_START or REFERRED_UNRESOLVED (T067).
CREATE OR REPLACE FUNCTION claims_exchange_transport_events_insert_guard()
RETURNS TRIGGER AS $$
DECLARE
  attempt RECORD;
  last_sequence integer := 0;
  latest_event RECORD;
  required_permission text;
  latest_release RECORD;
  frozen RECORD;
BEGIN
  IF NEW."recorded_at" IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'claims_exchange_transport_time: an event is recorded at the database''s own time'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT a.xmin AS row_xmin, a."outbox_intent_id", a."claim_id", a."facility_id", a."submission_id", a."release_event_id",
         a."prepared_bytes_sha256", a."prepared_bytes_length"
    INTO attempt
  FROM "claims_exchange_transport_attempts" a WHERE a."id" = NEW."attempt_id";
  IF NOT FOUND THEN
    RETURN NEW; -- the foreign key reports a missing attempt
  END IF;

  required_permission := CASE NEW."event_code" WHEN 'CREATE_ATTEMPT' THEN 'claimsTransport.prepare' ELSE 'claimsTransport.simulate' END;
  IF NOT EXISTS (
    SELECT 1 FROM "organization_memberships" m
    WHERE m."id" = NEW."actor_membership_id" AND m."organization_id" = NEW."organization_id" AND m."user_id" = NEW."actor_user_id"
  ) OR NOT claims_exchange_transport_grants(NEW."actor_membership_id", required_permission) THEN
    RAISE EXCEPTION 'claims_exchange_transport_member: an event is recorded through the acting user''s own membership holding the event''s permission'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT COALESCE(max(e."sequence"), 0) INTO last_sequence FROM "claims_exchange_transport_events" e WHERE e."attempt_id" = NEW."attempt_id";
  IF NEW."sequence" IS DISTINCT FROM last_sequence + 1 THEN
    RAISE EXCEPTION 'claims_exchange_transport_sequence: an event is the next number of its attempt'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."event_code" = 'CREATE_ATTEMPT' THEN
    IF last_sequence <> 0 OR attempt.row_xmin <> pg_current_xact_id()::xid THEN
      RAISE EXCEPTION 'claims_exchange_transport_transition: CREATE_ATTEMPT is written once, by the transaction that wrote its attempt'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  SELECT e.xmin AS row_xmin, e."id", e."event_code" INTO latest_event FROM "claims_exchange_transport_events" e
  WHERE e."attempt_id" = NEW."attempt_id" ORDER BY e."sequence" DESC LIMIT 1;
  IF latest_event."id" IS NULL OR NEW."prior_event_id" IS DISTINCT FROM latest_event."id" THEN
    RAISE EXCEPTION 'claims_exchange_transport_predecessor: an event follows exactly its attempt''s latest event'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."event_code" IN ('BEGIN_INVOCATION', 'ABANDON_BEFORE_START') AND latest_event."event_code" IS DISTINCT FROM 'CREATE_ATTEMPT' THEN
    RAISE EXCEPTION 'claims_exchange_transport_transition: % follows only a PREPARED attempt', NEW."event_code"
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."event_code" IN ('RECORD_SYNTHETIC_OBSERVATION', 'REFER_TO_A9_8') THEN
    IF latest_event."event_code" IS DISTINCT FROM 'BEGIN_INVOCATION' THEN
      RAISE EXCEPTION 'claims_exchange_transport_transition: % follows only BEGIN_INVOCATION', NEW."event_code"
        USING ERRCODE = 'check_violation';
    END IF;
    IF latest_event.row_xmin = pg_current_xact_id()::xid THEN
      RAISE EXCEPTION 'claims_exchange_transport_begin: BEGIN_INVOCATION is committed before any outcome of the invocation is recorded'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW."event_code" = 'BEGIN_INVOCATION' THEN
    IF attempt.row_xmin = pg_current_xact_id()::xid THEN
      RAISE EXCEPTION 'claims_exchange_transport_begin: BEGIN_INVOCATION is written in its own transaction, after the attempt was committed'
        USING ERRCODE = 'check_violation';
    END IF;
    PERFORM 1 FROM "claims" WHERE "id" = attempt."claim_id" FOR UPDATE;
    PERFORM 1 FROM "facilities" WHERE "id" = attempt."facility_id" FOR UPDATE;
    SELECT l."id", l."event_code" INTO latest_release FROM "claim_freeze_lifecycle_events" l
    WHERE l."claim_submission_id" = attempt."submission_id" ORDER BY l."sequence" DESC LIMIT 1;
    IF latest_release."id" IS DISTINCT FROM attempt."release_event_id" OR latest_release."event_code" IS DISTINCT FROM 'AUTHORIZE_RELEASE' THEN
      RAISE EXCEPTION 'claims_exchange_transport_release: BEGIN_INVOCATION is written only while the pinned release is the latest lifecycle event'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "claim_correction_links" k WHERE k."prior_submission_id" = attempt."submission_id") THEN
      RAISE EXCEPTION 'claims_exchange_transport_correction: a corrected submission is never invoked'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT claims_exchange_transport_intent_staged(attempt."outbox_intent_id") THEN
      RAISE EXCEPTION 'claims_exchange_transport_intent: BEGIN_INVOCATION is written only while the intent''s recorded disposition is STAGED_SYNTHETIC'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT f."canonical_payload_bytes" INTO frozen FROM "claim_freezes" f WHERE f."id" = attempt."submission_id";
    IF encode(sha256(frozen."canonical_payload_bytes"), 'hex') IS DISTINCT FROM attempt."prepared_bytes_sha256"
       OR octet_length(frozen."canonical_payload_bytes") IS DISTINCT FROM attempt."prepared_bytes_length" THEN
      RAISE EXCEPTION 'claims_exchange_transport_bytes: BEGIN_INVOCATION is written only while the frozen bytes are exactly the prepared ones'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

CREATE TRIGGER claims_exchange_transport_events_insert_guard_trg
  BEFORE INSERT ON "claims_exchange_transport_events"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_transport_events_insert_guard();

-- T059 — attempts and events are history: never updated (not even a no-op update), never deleted and never wiped in
-- bulk (a TRUNCATE ... CASCADE included), by any role, the writer role and the table owner included.
CREATE OR REPLACE FUNCTION claims_exchange_transport_append_only()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER claims_exchange_transport_attempts_append_only_trg
  BEFORE UPDATE OR DELETE ON "claims_exchange_transport_attempts"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_transport_append_only();

CREATE TRIGGER claims_exchange_transport_attempts_no_truncate_trg
  BEFORE TRUNCATE ON "claims_exchange_transport_attempts"
  FOR EACH STATEMENT EXECUTE FUNCTION claims_exchange_transport_append_only();

CREATE TRIGGER claims_exchange_transport_events_append_only_trg
  BEFORE UPDATE OR DELETE ON "claims_exchange_transport_events"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_transport_append_only();

CREATE TRIGGER claims_exchange_transport_events_no_truncate_trg
  BEFORE TRUNCATE ON "claims_exchange_transport_events"
  FOR EACH STATEMENT EXECUTE FUNCTION claims_exchange_transport_append_only();

-- T070 — there is deliberately no status, state, current, latest, sent, delivered, failed, acknowledgement, payer
-- result, endpoint, credential or external transaction column, no payload bytes or PHI, and no new column on any
-- A1–A9.5 or CRG table.
