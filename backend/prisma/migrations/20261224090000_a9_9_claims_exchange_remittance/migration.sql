-- A9.9 — Remittance Evidence Intake & A7 Handoff (contracts A9-REMIT-EVIDENCE-1 and A9-REMIT-HANDOFF-1)
--
-- Creates exactly two append-only tables: claims_exchange_remittance_envelopes (one immutable envelope for one exact
-- message of the internal synthetic source, by identity and digest) and claims_exchange_remittance_interpretations (the one
-- interpretation of an envelope). Indexes, RESTRICT foreign keys (the attempt through its tenant-scoped composite key),
-- CHECKs for the source, the bounds and the closed result matrix, insert guards that hold database time, the A6.7 freeze,
-- the A9.5 and A9.6 identity, BEGIN_INVOCATION and the acting membership, a commit-time check that every envelope has
-- exactly one interpretation, append-only and TRUNCATE triggers, and the write boundary for the separate writer login. No
-- applied migration is modified and no existing table is altered; the only changes outside the two new tables are read
-- grants to the new writer login and its journal grant.
--
-- This migration creates no role and grants no role membership. The writer login sbn_claims_remittance_writer is
-- provisioned beforehand by the database administrator or the deployment process
-- (backend/src/scripts/provision-claims-remittance-writer.ts). The migration only verifies it, fails closed when it is
-- missing or unsafe, and grants the writer its privileges as the owner of those objects.

-- Fail closed before any object is created: the writer must exist, log in, hold no administrative attribute, and no
-- role may be a member of it (no other login can SET ROLE to it); it is itself a member of no role.
DO $$
DECLARE
  writer pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO writer FROM pg_roles WHERE rolname = 'sbn_claims_remittance_writer';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'claims_exchange_remittance_provisioning: the role sbn_claims_remittance_writer must be provisioned by the database administrator before this migration'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT writer.rolcanlogin OR writer.rolsuper OR writer.rolcreaterole OR writer.rolcreatedb OR writer.rolreplication OR writer.rolbypassrls OR writer.rolinherit THEN
    RAISE EXCEPTION 'claims_exchange_remittance_provisioning: sbn_claims_remittance_writer must be LOGIN, NOINHERIT and hold no SUPERUSER, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS attribute'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE roleid = writer.oid OR member = writer.oid) THEN
    RAISE EXCEPTION 'claims_exchange_remittance_provisioning: no role may be a member of sbn_claims_remittance_writer, and it may be a member of no role'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;

-- A9.9 records evidence that SBN itself generated. No amount, currency, line, balance, posting, adjudication, external
-- transaction id, endpoint, credential, source byte or PHI is stored, and no A6, A7 or A9 owner row is changed.
--
-- This SQL is a SECONDARY consistency check. The service is the only full validator: the parser, the owners' complete event
-- histories and the quarantine reason are judged there. Residual: a holder of the writer credential itself, or a superuser
-- (who can assume any role and disable triggers), is outside this boundary, as for A9.5–A9.8 (R-A95-1).

-- CreateTable
CREATE TABLE "claims_exchange_remittance_envelopes" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "source_id" TEXT NOT NULL,
    "source_message_id" TEXT NOT NULL,
    "submission_id" UUID NOT NULL,
    "attempt_id" UUID,
    "fixture_contract" TEXT NOT NULL,
    "source_kind" TEXT NOT NULL,
    "source_sha256" CHAR(64) NOT NULL,
    "manifest_sha256" CHAR(64) NOT NULL,
    "source_byte_length" INTEGER NOT NULL,
    "item_count" INTEGER NOT NULL,
    "actor_user_id" UUID NOT NULL,
    "actor_membership_id" UUID NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "claims_exchange_remittance_envelopes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "claims_exchange_remittance_interpretations" (
    "id" UUID NOT NULL,
    "envelope_id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "contract_version" TEXT NOT NULL,
    "binding_status" TEXT NOT NULL,
    "reason_code" TEXT,
    "source_checkpoint_sha256" CHAR(64) NOT NULL,
    "handoff_reference" TEXT,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "claims_exchange_remittance_interpretations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "claims_exchange_remittance_envelopes_submission_idx" ON "claims_exchange_remittance_envelopes"("submission_id", "recorded_at", "id");

-- CreateIndex
CREATE INDEX "claims_exchange_remittance_envelopes_attempt_scope_idx" ON "claims_exchange_remittance_envelopes"("attempt_id", "organization_id", "facility_id");

-- CreateIndex
CREATE INDEX "claims_exchange_remittance_envelopes_facility_id_idx" ON "claims_exchange_remittance_envelopes"("facility_id");

-- CreateIndex
CREATE INDEX "claims_exchange_remittance_envelopes_actor_user_id_idx" ON "claims_exchange_remittance_envelopes"("actor_user_id");

-- CreateIndex
CREATE INDEX "claims_exchange_remittance_envelopes_actor_membership_id_idx" ON "claims_exchange_remittance_envelopes"("actor_membership_id");

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_remittance_envelopes_message_key" ON "claims_exchange_remittance_envelopes"("organization_id", "source_id", "source_message_id");

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_remittance_envelopes_scope_key" ON "claims_exchange_remittance_envelopes"("id", "organization_id");

-- CreateIndex
CREATE INDEX "claims_exchange_remittance_interpretations_envelope_scope_idx" ON "claims_exchange_remittance_interpretations"("envelope_id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_remittance_interpretations_contract_key" ON "claims_exchange_remittance_interpretations"("envelope_id", "contract_version");

-- AddForeignKey
ALTER TABLE "claims_exchange_remittance_envelopes" ADD CONSTRAINT "claims_exchange_remittance_envelopes_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_remittance_envelopes" ADD CONSTRAINT "claims_exchange_remittance_envelopes_facility_id_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_remittance_envelopes" ADD CONSTRAINT "claims_exchange_remittance_envelopes_submission_id_fkey" FOREIGN KEY ("submission_id") REFERENCES "claim_freezes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_remittance_envelopes" ADD CONSTRAINT "claims_exchange_remittance_envelopes_attempt_scope_fkey" FOREIGN KEY ("attempt_id", "organization_id", "facility_id") REFERENCES "claims_exchange_transport_attempts"("id", "organization_id", "facility_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_remittance_envelopes" ADD CONSTRAINT "claims_exchange_remittance_envelopes_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_remittance_envelopes" ADD CONSTRAINT "claims_exchange_remittance_envelopes_actor_membership_id_fkey" FOREIGN KEY ("actor_membership_id") REFERENCES "organization_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_remittance_interpretations" ADD CONSTRAINT "claims_exchange_remittance_interpretations_envelope_scope_fkey" FOREIGN KEY ("envelope_id", "organization_id") REFERENCES "claims_exchange_remittance_envelopes"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand-written integrity (A9.9 §06, D01–D06, C1–C3) ----------------------------------------------------------------

-- The one internal synthetic source. A message identity is compared exactly, letter case included.
ALTER TABLE "claims_exchange_remittance_envelopes"
  ADD CONSTRAINT "claims_exchange_remittance_envelopes_source_check" CHECK (
    "source_id" = 'SBN-SYN-REMIT-01' AND "fixture_contract" = 'SBN-SYN-REMIT-1' AND "source_kind" = 'INTERNAL_SYNTHETIC'
    AND "source_message_id" ~ '^REMIT-[A-Za-z0-9._-]{1,58}$'
  );

-- Lowercase SHA-256 values, at most 8 KiB and at most 25 items.
ALTER TABLE "claims_exchange_remittance_envelopes"
  ADD CONSTRAINT "claims_exchange_remittance_envelopes_bounds_check" CHECK (
    "source_sha256" ~ '^[0-9a-f]{64}$' AND "manifest_sha256" ~ '^[0-9a-f]{64}$'
    AND "source_byte_length" BETWEEN 1 AND 8192 AND "item_count" BETWEEN 1 AND 25
  );

ALTER TABLE "claims_exchange_remittance_interpretations"
  ADD CONSTRAINT "claims_exchange_remittance_interpretations_contract_check" CHECK (
    "contract_version" = 'A9-REMIT-EVIDENCE-1' AND "source_checkpoint_sha256" ~ '^[0-9a-f]{64}$'
  );

-- C3 — the closed result matrix. A CHECK passes when its expression is NULL, so every comparison on a nullable column is
-- explicit. No free text.
ALTER TABLE "claims_exchange_remittance_interpretations"
  ADD CONSTRAINT "claims_exchange_remittance_interpretations_matrix_check" CHECK (
    ("binding_status" = 'SYNTHETIC_LINKED_ONLY'
        AND ("reason_code" IS NULL OR "reason_code" = 'LINE_REFERENCE_GAP')
        AND "handoff_reference" IS NOT NULL AND "handoff_reference" ~ '^SYNREM[.][0-9A-F]{32}$')
    OR ("binding_status" = 'QUARANTINED' AND "handoff_reference" IS NULL
        AND "reason_code" IS NOT NULL AND "reason_code" IN ('ATTEMPT_NOT_FOUND', 'SUBMISSION_MISMATCH', 'ATTEMPT_NOT_BEGUN', 'AMBIGUOUS_REFERENCE'))
    OR ("binding_status" = 'UNSUPPORTED_FORMAT' AND "handoff_reference" IS NULL
        AND "reason_code" IS NOT NULL AND "reason_code" = 'UNKNOWN_FIXTURE_VERSION')
  );

-- C2 — the write boundary. The writer is a separate login with its own credential, used only by the A9.9 write path, whose
-- whole transaction (locks, owner reads, inserts, journal) runs on that login's connection. Only the writer holds INSERT
-- (and SELECT, for RETURNING and the replay lookup). The application login is granted nothing here and is never a member of
-- the writer.
REVOKE ALL ON "claims_exchange_remittance_envelopes", "claims_exchange_remittance_interpretations" FROM PUBLIC;
GRANT SELECT, INSERT ON "claims_exchange_remittance_envelopes", "claims_exchange_remittance_interpretations" TO sbn_claims_remittance_writer;

-- Least privilege for the rest of the write transaction: read-only access to exactly the tables the pinned A9.5 and A9.6
-- readers query, and the journal row. No UPDATE, DELETE or TRUNCATE on any table, and no access to a Claim, freeze,
-- facility, patient, membership or permission row except through the functions below.
GRANT SELECT ON
  "claims_exchange_outbox_intents", "claims_exchange_outbox_events",
  "claims_exchange_transport_attempts", "claims_exchange_transport_events"
  TO sbn_claims_remittance_writer;
GRANT SELECT, INSERT ON "audit_events" TO sbn_claims_remittance_writer;

-- The row locks of the write path (Claim, then facility). A row lock needs UPDATE privilege on its table, which the writer
-- must not hold; this function takes exactly one such row FOR UPDATE NOWAIT for the caller's transaction and nothing else
-- (a busy row raises 55P03).
CREATE FUNCTION claims_exchange_remittance_lock_row(target text, row_id uuid)
RETURNS boolean AS $$
BEGIN
  IF target = 'claims' THEN
    PERFORM 1 FROM "claims" WHERE "id" = row_id FOR UPDATE NOWAIT;
  ELSIF target = 'facilities' THEN
    PERFORM 1 FROM "facilities" WHERE "id" = row_id FOR UPDATE NOWAIT;
  ELSE
    RAISE EXCEPTION 'claims_exchange_remittance_lock: only a claim or a facility row is lockable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN FOUND;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- C1 — whether the A6.7 freeze has exactly this identity in the caller's snapshot: its Claim, the Claim's organization, the
-- facility frozen in its header (read by A9.5's own function) and that facility's organization, both digests recomputed
-- from the stored bytes, the package seal and both contract versions, which must be one of the two legal pairs (Decision
-- Record v3, section 1). The answer is one boolean: a NULL, unknown, damaged or
-- unequal value is false, without saying which one.
CREATE FUNCTION claims_exchange_remittance_freeze_matches(
  submission uuid, claim uuid, organization uuid, facility uuid,
  payload text, manifest text, seal text, submission_contract text, payload_schema text)
RETURNS boolean AS $$
DECLARE
  submission_row RECORD;
  frozen RECORD;
BEGIN
  SELECT f."claim_id", f."submission_contract_version", f."payload_schema_version", f."canonical_payload_bytes",
         f."payload_sha256"::text AS payload_sha256, m."manifest_bytes", m."manifest_sha256"::text AS manifest_sha256,
         m."package_seal_sha256"::text AS package_seal_sha256, p."organization_id" AS claim_organization
    INTO submission_row
  FROM "claim_freezes" f
  JOIN "claim_freeze_evidence_manifests" m ON m."claim_submission_id" = f."id"
  JOIN "claims" c ON c."id" = f."claim_id"
  JOIN "encounters" e ON e."id" = c."encounter_id"
  JOIN "patients" p ON p."id" = e."patient_id"
  WHERE f."id" = submission;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  BEGIN
    SELECT * INTO frozen FROM claims_exchange_outbox_frozen_header(submission_row."canonical_payload_bytes");
  EXCEPTION WHEN check_violation THEN
    RETURN false;
  END;
  RETURN COALESCE(
    submission_row."claim_id" = claim
    AND submission_row.claim_organization = organization
    AND frozen.facility_id = facility
    AND EXISTS (SELECT 1 FROM "facilities" x WHERE x."id" = facility AND x."organization_id" = organization)
    AND submission_row.payload_sha256 = payload AND encode(sha256(submission_row."canonical_payload_bytes"), 'hex') = payload
    AND submission_row.manifest_sha256 = manifest AND encode(sha256(submission_row."manifest_bytes"), 'hex') = manifest
    AND submission_row.package_seal_sha256 = seal
    AND submission_row."submission_contract_version" = submission_contract
    AND submission_row."payload_schema_version" = payload_schema AND frozen.schema_version = payload_schema
    AND ((submission_contract = 'A6-SUBMISSION-1' AND payload_schema = 'A6-PAYLOAD-1')
      OR (submission_contract = 'A6-SUBMISSION-2' AND payload_schema = 'A6-PAYLOAD-2')),
    false);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

-- C2 — whether this user holds this membership of this organization, and its roles grant remittanceEvidence.stage now (A1:
-- membership_roles -> role_permissions -> permissions). The permission is fixed here and is not an input. Only the insert
-- guard calls it.
CREATE FUNCTION claims_exchange_remittance_actor_may_stage(membership uuid, actor uuid, organization uuid)
RETURNS boolean AS $$
  SELECT EXISTS (
    SELECT 1
    FROM "organization_memberships" m
    JOIN "membership_roles" mr ON mr."membership_id" = m."id"
    JOIN "role_permissions" rp ON rp."role_id" = mr."role_id"
    JOIN "permissions" p ON p."id" = rp."permission_id"
    WHERE m."id" = membership AND m."user_id" = actor AND m."organization_id" = organization AND p."code" = 'remittanceEvidence.stage'
  );
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

-- The first BEFORE INSERT trigger on each table, in invoker mode (its name sorts first): any insert whose current_user is
-- not the writer login is refused with 42501, the application login and the table owner included.
CREATE FUNCTION claims_exchange_remittance_write_boundary()
RETURNS TRIGGER AS $$
BEGIN
  IF current_user <> 'sbn_claims_remittance_writer' THEN
    RAISE EXCEPTION 'claims_exchange_remittance_boundary: only the remittance writer role may insert into %', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

CREATE TRIGGER claims_exchange_remittance_envelopes_0_write_boundary_trg
  BEFORE INSERT ON "claims_exchange_remittance_envelopes"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_remittance_write_boundary();

CREATE TRIGGER claims_exchange_remittance_interpretations_0_write_boundary_trg
  BEFORE INSERT ON "claims_exchange_remittance_interpretations"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_remittance_write_boundary();

-- §06 — an envelope is recorded at the database's own time, after taking the Claim row then the facility row FOR UPDATE (the
-- service's own order; a no-op when the service already holds them). Decision Record v3, section 2:
--   for EVERY envelope, whatever its outcome, the freeze is intact with a legal version pair, its organization and frozen
--   facility are the envelope's, and the acting user's own membership of that organization grants remittanceEvidence.stage
--   now;
--   for a LINKED envelope only (attempt_id set), W8a the attempt and its A9.5 intent have the freeze's organization,
--   facility, Claim, submission and three digests; W8b the intent's stored version pair is the freeze's; W8c the attempt has
--   the intent's own route, environment, profile version and fingerprint, release event and correction lineage, on the
--   synthetic route; W9 the attempt's BEGIN_INVOCATION is recorded;
--   for a quarantined or unsupported envelope (attempt_id NULL) no attempt is judged. The commit-time check below lets
--   attempt_id be set exactly when the interpretation is linked, so the linked conditions cannot be avoided.
-- Every refusal is one fixed text without any owner value.
CREATE FUNCTION claims_exchange_remittance_envelopes_insert_guard()
RETURNS TRIGGER AS $$
DECLARE
  submission_row RECORD;
BEGIN
  IF NEW."recorded_at" IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'claims_exchange_remittance_time: an envelope is recorded at the database''s own time'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT f."claim_id", f."submission_contract_version", f."payload_schema_version", f."payload_sha256", m."manifest_sha256", m."package_seal_sha256"
    INTO submission_row
  FROM "claim_freezes" f JOIN "claim_freeze_evidence_manifests" m ON m."claim_submission_id" = f."id"
  WHERE f."id" = NEW."submission_id";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'claims_exchange_remittance_freeze: an envelope names an intact frozen submission of its organization and frozen facility'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM "claims" WHERE "id" = submission_row."claim_id" FOR UPDATE;
  PERFORM 1 FROM "facilities" WHERE "id" = NEW."facility_id" FOR UPDATE;
  IF NOT claims_exchange_remittance_freeze_matches(
    NEW."submission_id", submission_row."claim_id", NEW."organization_id", NEW."facility_id",
    submission_row."payload_sha256"::text, submission_row."manifest_sha256"::text, submission_row."package_seal_sha256"::text,
    submission_row."submission_contract_version", submission_row."payload_schema_version") THEN
    RAISE EXCEPTION 'claims_exchange_remittance_freeze: an envelope names an intact frozen submission of its organization and frozen facility'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT claims_exchange_remittance_actor_may_stage(NEW."actor_membership_id", NEW."actor_user_id", NEW."organization_id") THEN
    RAISE EXCEPTION 'claims_exchange_remittance_member: an envelope is recorded through the acting user''s own membership holding remittanceEvidence.stage'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."attempt_id" IS NULL THEN
    RETURN NEW; -- the commit-time check allows this only for an envelope that is not linked
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM "claims_exchange_transport_attempts" a
    JOIN "claims_exchange_outbox_intents" i ON i."id" = a."outbox_intent_id"
    WHERE a."id" = NEW."attempt_id"
      AND a."organization_id" = NEW."organization_id" AND i."organization_id" = NEW."organization_id"
      AND a."facility_id" = NEW."facility_id" AND i."facility_id" = NEW."facility_id"
      AND a."claim_id" = submission_row."claim_id" AND i."claim_id" = submission_row."claim_id"
      AND a."submission_id" = NEW."submission_id" AND i."submission_id" = NEW."submission_id"
      AND a."payload_sha256" = submission_row."payload_sha256" AND i."payload_sha256" = submission_row."payload_sha256"
      AND a."manifest_sha256" = submission_row."manifest_sha256" AND i."manifest_sha256" = submission_row."manifest_sha256"
      AND a."package_seal_sha256" = submission_row."package_seal_sha256" AND i."package_seal_sha256" = submission_row."package_seal_sha256"
      AND i."submission_contract" = submission_row."submission_contract_version" AND i."payload_schema" = submission_row."payload_schema_version"
      AND a."profile_version_id" = i."profile_version_id" AND a."profile_fingerprint_sha256" = i."profile_fingerprint_sha256"
      AND a."release_event_id" = i."release_event_id" AND a."correction_lineage_digest" = i."correction_lineage_digest"
      AND a."route_type" = 'CONTROLLED_SYNTHETIC' AND i."route_type" = 'CONTROLLED_SYNTHETIC'
      AND a."environment" = 'SYNTHETIC' AND i."environment" = 'SYNTHETIC'
  ) THEN
    RAISE EXCEPTION 'claims_exchange_remittance_identity: a linked attempt and its intent have exactly the frozen submission''s identity and the same recorded facts'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "claims_exchange_transport_events" t WHERE t."attempt_id" = NEW."attempt_id" AND t."event_code" = 'BEGIN_INVOCATION') THEN
    RAISE EXCEPTION 'claims_exchange_remittance_begin: a linked attempt has its BEGIN_INVOCATION recorded'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

CREATE TRIGGER claims_exchange_remittance_envelopes_insert_guard_trg
  BEFORE INSERT ON "claims_exchange_remittance_envelopes"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_remittance_envelopes_insert_guard();

-- An interpretation is written at the database's own time, only by the transaction that wrote its envelope, and its
-- reference is the one its envelope's own source digest gives.
CREATE FUNCTION claims_exchange_remittance_interpretations_insert_guard()
RETURNS TRIGGER AS $$
DECLARE
  envelope RECORD;
BEGIN
  IF NEW."recorded_at" IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'claims_exchange_remittance_time: an interpretation is recorded at the database''s own time'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT e.xmin AS row_xmin, e."organization_id", e."source_sha256"::text AS source_sha256 INTO envelope
  FROM "claims_exchange_remittance_envelopes" e WHERE e."id" = NEW."envelope_id";
  IF NOT FOUND OR envelope.row_xmin <> pg_current_xact_id()::xid OR envelope."organization_id" IS DISTINCT FROM NEW."organization_id" THEN
    RAISE EXCEPTION 'claims_exchange_remittance_pair: an interpretation is written once, in the transaction that wrote its envelope'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."handoff_reference" IS NOT NULL AND NEW."handoff_reference" <> 'SYNREM.' || upper(left(envelope.source_sha256, 32)) THEN
    RAISE EXCEPTION 'claims_exchange_remittance_handoff: a reference is the one its envelope''s source digest gives'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

CREATE TRIGGER claims_exchange_remittance_interpretations_insert_guard_trg
  BEFORE INSERT ON "claims_exchange_remittance_interpretations"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_remittance_interpretations_insert_guard();

-- C3 — at commit, every envelope has exactly one interpretation, and it names an attempt exactly when it is linked.
CREATE FUNCTION claims_exchange_remittance_envelopes_interpreted_check()
RETURNS TRIGGER AS $$
DECLARE
  interpretations integer;
  linked integer;
BEGIN
  SELECT count(*), count(*) FILTER (WHERE n."binding_status" = 'SYNTHETIC_LINKED_ONLY') INTO interpretations, linked
  FROM "claims_exchange_remittance_interpretations" n WHERE n."envelope_id" = NEW."id";
  IF interpretations <> 1 OR (linked = 1) <> (NEW."attempt_id" IS NOT NULL) THEN
    RAISE EXCEPTION 'claims_exchange_remittance_interpreted: an envelope is committed only with exactly one interpretation, and with an attempt only when linked'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

CREATE CONSTRAINT TRIGGER claims_exchange_remittance_envelopes_interpreted_trg
  AFTER INSERT ON "claims_exchange_remittance_envelopes"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_remittance_envelopes_interpreted_check();

-- D06 — envelopes and interpretations are history: never updated (not even a no-op update), never deleted and never wiped
-- in bulk (a TRUNCATE ... CASCADE included), by any role, the writer role and the table owner included.
CREATE FUNCTION claims_exchange_remittance_append_only()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

CREATE TRIGGER claims_exchange_remittance_envelopes_append_only_trg
  BEFORE UPDATE OR DELETE ON "claims_exchange_remittance_envelopes"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_remittance_append_only();

CREATE TRIGGER claims_exchange_remittance_envelopes_no_truncate_trg
  BEFORE TRUNCATE ON "claims_exchange_remittance_envelopes"
  FOR EACH STATEMENT EXECUTE FUNCTION claims_exchange_remittance_append_only();

CREATE TRIGGER claims_exchange_remittance_interpretations_append_only_trg
  BEFORE UPDATE OR DELETE ON "claims_exchange_remittance_interpretations"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_remittance_append_only();

CREATE TRIGGER claims_exchange_remittance_interpretations_no_truncate_trg
  BEFORE TRUNCATE ON "claims_exchange_remittance_interpretations"
  FOR EACH STATEMENT EXECUTE FUNCTION claims_exchange_remittance_append_only();

-- C2 — no function keeps PostgreSQL's default EXECUTE for PUBLIC. The writer may call the first two only. The migration owner
-- keeps EXECUTE by ownership; none of these functions writes, and its inserts are refused by the write boundary.
REVOKE ALL ON FUNCTION
  claims_exchange_remittance_lock_row(text, uuid),
  claims_exchange_remittance_freeze_matches(uuid, uuid, uuid, uuid, text, text, text, text, text),
  claims_exchange_remittance_actor_may_stage(uuid, uuid, uuid),
  claims_exchange_remittance_write_boundary(),
  claims_exchange_remittance_envelopes_insert_guard(),
  claims_exchange_remittance_interpretations_insert_guard(),
  claims_exchange_remittance_envelopes_interpreted_check(),
  claims_exchange_remittance_append_only()
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  claims_exchange_remittance_lock_row(text, uuid),
  claims_exchange_remittance_freeze_matches(uuid, uuid, uuid, uuid, text, text, text, text, text)
  TO sbn_claims_remittance_writer;

-- There is deliberately no amount, currency, line, balance, paid, denied, status, latest, posting, endpoint, credential or
-- external transaction column, no source bytes or PHI, and no new column on any A1–A9.8 table.
