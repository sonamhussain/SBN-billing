-- A9.7 — Inbound Acknowledgements, Rejections & Status Normalization (contract A9-INBOUND-EVIDENCE-1)
--
-- Creates exactly two append-only tables: claims_exchange_inbound_envelopes (the exact bounded synthetic inbound bytes,
-- their SHA-256 and the trusted source scope) and claims_exchange_inbound_normalizations (exactly one immutable
-- correlation and signal per envelope). Indexes, RESTRICT foreign keys (the normalization reaches its envelope, and a
-- BOUND normalization reaches its A9.6 attempt, through composite keys, so the organization and facility copies can never
-- diverge), CHECKs for the contract, the source, the format, the encoding, the size, the digests and the Q1 correlation
-- and signal matrix, insert guards that hold database time, the recomputed digest, the tenant, the actor's membership,
-- the envelope-and-normalization pairing and the A9.6 BEGIN_INVOCATION of a BOUND attempt, a commit-time check that
-- every envelope has exactly one normalization, append-only and TRUNCATE triggers, and the write boundary for the
-- separate writer login. No applied migration is modified and no existing table is altered; the only changes outside
-- the two new tables are read grants to the new writer login.
--
-- This migration creates no role and grants no role membership. The writer login sbn_claims_inbound_writer is
-- provisioned beforehand by the database administrator or the deployment process
-- (backend/src/scripts/provision-claims-inbound-writer.ts). The migration only verifies it, fails closed when it is
-- missing or unsafe, and grants the writer its table privileges as the owner of those tables.

-- Fail closed before any object is created: the writer must exist, log in, hold no administrative attribute, and no
-- role may be a member of it (no other login can SET ROLE to it); it is itself a member of no role.
DO $$
DECLARE
  writer pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO writer FROM pg_roles WHERE rolname = 'sbn_claims_inbound_writer';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'claims_exchange_inbound_provisioning: the role sbn_claims_inbound_writer must be provisioned by the database administrator before this migration'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT writer.rolcanlogin OR writer.rolsuper OR writer.rolcreaterole OR writer.rolcreatedb OR writer.rolreplication OR writer.rolbypassrls OR writer.rolinherit THEN
    RAISE EXCEPTION 'claims_exchange_inbound_provisioning: sbn_claims_inbound_writer must be LOGIN, NOINHERIT and hold no SUPERUSER, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS attribute'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE roleid = writer.oid OR member = writer.oid) THEN
    RAISE EXCEPTION 'claims_exchange_inbound_provisioning: no role may be a member of sbn_claims_inbound_writer, and it may be a member of no role'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;

-- A9.7 records CONTROLLED_SYNTHETIC inbound evidence only. No payer receipt, acceptance, adjudication, denial amount,
-- payment, external transaction id, endpoint, credential or PHI is stored, and no A9.6 attempt or event is changed.
--
-- This SQL is a SECONDARY consistency check. The service is the only full validator: the trusted source, the pinned
-- manifest and templates, the encoding, the closed key set and the marker vocabulary are judged there, and the A9.6
-- correlation through A9.6's own reader. Residual: a holder of the writer credential itself, or a superuser (who can
-- assume any role and disable triggers), is outside this boundary, as for A9.5 and A9.6 (R-A95-1).

-- CreateTable
CREATE TABLE "claims_exchange_inbound_envelopes" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "fixture_source_id" TEXT NOT NULL,
    "fixture_message_id" TEXT NOT NULL,
    "fixture_manifest_sha256" CHAR(64) NOT NULL,
    "content_encoding" TEXT NOT NULL,
    "envelope_bytes" BYTEA NOT NULL,
    "envelope_sha256" CHAR(64) NOT NULL,
    "format_literal" TEXT NOT NULL,
    "source_authority" TEXT NOT NULL,
    "recorded_by_user_id" UUID NOT NULL,
    "recorded_by_membership_id" UUID NOT NULL,
    "contract_version" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "claims_exchange_inbound_envelopes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "claims_exchange_inbound_normalizations" (
    "id" UUID NOT NULL,
    "envelope_id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "matched_attempt_id" UUID,
    "correlation" TEXT NOT NULL,
    "quarantine_reason" TEXT,
    "normalized_signal" TEXT NOT NULL,
    "signal_reason" TEXT,
    "source_signal_code" TEXT,
    "raw_envelope_sha256" CHAR(64) NOT NULL,
    "normalizer_contract" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "claims_exchange_inbound_normalizations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_inbound_envelopes_message_key" ON "claims_exchange_inbound_envelopes"("organization_id", "fixture_source_id", "fixture_message_id");

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_inbound_envelopes_scope_key" ON "claims_exchange_inbound_envelopes"("id", "organization_id", "facility_id");

-- CreateIndex
CREATE INDEX "claims_exchange_inbound_envelopes_facility_recorded_idx" ON "claims_exchange_inbound_envelopes"("facility_id", "recorded_at", "id");

-- CreateIndex
CREATE INDEX "claims_exchange_inbound_envelopes_recorded_by_user_id_idx" ON "claims_exchange_inbound_envelopes"("recorded_by_user_id");

-- CreateIndex
CREATE INDEX "claims_exchange_inbound_envelopes_recorded_by_membership__idx" ON "claims_exchange_inbound_envelopes"("recorded_by_membership_id");

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_inbound_normalizations_envelope_id_key" ON "claims_exchange_inbound_normalizations"("envelope_id");

-- CreateIndex
CREATE INDEX "claims_exchange_inbound_normalizations_envelope_scope_idx" ON "claims_exchange_inbound_normalizations"("envelope_id", "organization_id", "facility_id");

-- CreateIndex
CREATE INDEX "claims_exchange_inbound_normalizations_attempt_scope_idx" ON "claims_exchange_inbound_normalizations"("matched_attempt_id", "organization_id", "facility_id");

-- CreateIndex
CREATE INDEX "claims_exchange_inbound_normalizations_facility_recorded_idx" ON "claims_exchange_inbound_normalizations"("facility_id", "recorded_at", "id");

-- AddForeignKey
ALTER TABLE "claims_exchange_inbound_envelopes" ADD CONSTRAINT "claims_exchange_inbound_envelopes_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_inbound_envelopes" ADD CONSTRAINT "claims_exchange_inbound_envelopes_facility_id_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_inbound_envelopes" ADD CONSTRAINT "claims_exchange_inbound_envelopes_recorded_by_user_id_fkey" FOREIGN KEY ("recorded_by_user_id") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_inbound_envelopes" ADD CONSTRAINT "claims_exchange_inbound_envelopes_recorded_by_membership_fkey" FOREIGN KEY ("recorded_by_membership_id") REFERENCES "organization_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_inbound_normalizations" ADD CONSTRAINT "claims_exchange_inbound_normalizations_envelope_scope_fkey" FOREIGN KEY ("envelope_id", "organization_id", "facility_id") REFERENCES "claims_exchange_inbound_envelopes"("id", "organization_id", "facility_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey (D06 — tenant-scoped, to A9.6's existing unique key; MATCH SIMPLE, so a quarantined row with no attempt
-- is not checked)
ALTER TABLE "claims_exchange_inbound_normalizations" ADD CONSTRAINT "claims_exchange_inbound_normalizations_attempt_scope_fkey" FOREIGN KEY ("matched_attempt_id", "organization_id", "facility_id") REFERENCES "claims_exchange_transport_attempts"("id", "organization_id", "facility_id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand-written integrity (A9.7 §06–§07, Q1–Q3, R3) ---------------------------------------------------------------

-- §06 / Q3 / R3 — the envelope's fixed contract, the one trusted source, the format literal, the source authority, the
-- identity encoding, canonical message keys, 1–8192 bytes and lowercase digests. A CHECK passes when its expression is
-- NULL, so every column compared here is NOT NULL.
ALTER TABLE "claims_exchange_inbound_envelopes"
  ADD CONSTRAINT "claims_exchange_inbound_envelopes_contract_check" CHECK (
    "contract_version" = 'A9-INBOUND-EVIDENCE-1' AND "format_literal" = 'SBN-SYN-ACK-1'
    AND "source_authority" = 'CONTROLLED_SYNTHETIC' AND "fixture_source_id" = 'SBN-SYN-INBOUND-01'
  );

ALTER TABLE "claims_exchange_inbound_envelopes"
  ADD CONSTRAINT "claims_exchange_inbound_envelopes_encoding_check" CHECK ("content_encoding" = 'identity');

ALTER TABLE "claims_exchange_inbound_envelopes"
  ADD CONSTRAINT "claims_exchange_inbound_envelopes_message_id_check" CHECK ("fixture_message_id" ~ '^[A-Z0-9]([A-Z0-9-]{0,62}[A-Z0-9])?$');

ALTER TABLE "claims_exchange_inbound_envelopes"
  ADD CONSTRAINT "claims_exchange_inbound_envelopes_bytes_check" CHECK (octet_length("envelope_bytes") BETWEEN 1 AND 8192);

ALTER TABLE "claims_exchange_inbound_envelopes"
  ADD CONSTRAINT "claims_exchange_inbound_envelopes_digest_check" CHECK (
    "envelope_sha256" ~ '^[0-9a-f]{64}$' AND "fixture_manifest_sha256" ~ '^[0-9a-f]{64}$'
  );

-- Q1 — the normalization's controlled values and the legal correlation / signal / reason combinations.
ALTER TABLE "claims_exchange_inbound_normalizations"
  ADD CONSTRAINT "claims_exchange_inbound_normalizations_contract_check" CHECK (
    "normalizer_contract" = 'A9-INBOUND-EVIDENCE-1' AND "raw_envelope_sha256" ~ '^[0-9a-f]{64}$'
  );

ALTER TABLE "claims_exchange_inbound_normalizations"
  ADD CONSTRAINT "claims_exchange_inbound_normalizations_values_check" CHECK (
    "correlation" IN ('BOUND', 'QUARANTINED')
    AND "normalized_signal" IN ('RECEIPT_OBSERVED', 'FORMAT_REJECTION_OBSERVED', 'BUSINESS_REJECTION_OBSERVED', 'PROCESSING_PENDING_OBSERVED', 'UNMAPPED_SIGNAL')
    AND ("signal_reason" IS NULL OR "signal_reason" = 'UNMAPPED_CODE')
    AND ("quarantine_reason" IS NULL OR "quarantine_reason" IN ('MALFORMED_FIXTURE', 'ATTEMPT_NOT_FOUND', 'SCOPE_MISMATCH', 'ATTEMPT_NOT_BEGUN'))
    AND ("source_signal_code" IS NULL OR "source_signal_code" ~ '^[A-Z][A-Z0-9_]{0,63}$')
  );

ALTER TABLE "claims_exchange_inbound_normalizations"
  ADD CONSTRAINT "claims_exchange_inbound_normalizations_bound_check" CHECK (
    "correlation" <> 'BOUND'
    OR ("matched_attempt_id" IS NOT NULL AND "quarantine_reason" IS NULL AND "source_signal_code" IS NOT NULL)
  );

ALTER TABLE "claims_exchange_inbound_normalizations"
  ADD CONSTRAINT "claims_exchange_inbound_normalizations_quarantined_check" CHECK (
    "correlation" <> 'QUARANTINED'
    OR ("matched_attempt_id" IS NULL AND "quarantine_reason" IS NOT NULL AND "normalized_signal" = 'UNMAPPED_SIGNAL' AND "signal_reason" IS NULL)
  );

-- NULL-safe: a NULL comparison would let a CHECK pass, so IS NOT DISTINCT FROM is used.
ALTER TABLE "claims_exchange_inbound_normalizations"
  ADD CONSTRAINT "claims_exchange_inbound_normalizations_signal_reason_check" CHECK (
    ("normalized_signal" = 'UNMAPPED_SIGNAL' AND "correlation" = 'BOUND') = ("signal_reason" IS NOT DISTINCT FROM 'UNMAPPED_CODE')
  );

-- §04 — on a BOUND row the code-to-signal pair is the local manifest's, and nothing else.
ALTER TABLE "claims_exchange_inbound_normalizations"
  ADD CONSTRAINT "claims_exchange_inbound_normalizations_signal_map_check" CHECK (
    "correlation" <> 'BOUND'
    OR "normalized_signal" = CASE "source_signal_code"
      WHEN 'SYN_ACK_RECEIPT' THEN 'RECEIPT_OBSERVED'
      WHEN 'SYN_REJECT_FORMAT' THEN 'FORMAT_REJECTION_OBSERVED'
      WHEN 'SYN_REJECT_BUSINESS' THEN 'BUSINESS_REJECTION_OBSERVED'
      WHEN 'SYN_STATUS_PENDING' THEN 'PROCESSING_PENDING_OBSERVED'
      ELSE 'UNMAPPED_SIGNAL' END
  );

-- A malformed fixture has no trusted code; every other quarantine keeps the code exactly as sent.
ALTER TABLE "claims_exchange_inbound_normalizations"
  ADD CONSTRAINT "claims_exchange_inbound_normalizations_malformed_check" CHECK (
    ("quarantine_reason" IS NOT DISTINCT FROM 'MALFORMED_FIXTURE') = ("source_signal_code" IS NULL)
  );

-- The write boundary. The writer is a separate login with its own credential, used only by the A9.7 ingestion path,
-- whose whole transaction (A9.6 read, inserts, journal) runs on that login's connection. Writes on both tables are
-- revoked from PUBLIC; only the writer holds INSERT (and SELECT, for RETURNING and the exact-key re-read). The
-- application login is granted nothing here and is never a member of the writer.
REVOKE ALL ON "claims_exchange_inbound_envelopes", "claims_exchange_inbound_normalizations" FROM PUBLIC;
GRANT SELECT, INSERT ON "claims_exchange_inbound_envelopes", "claims_exchange_inbound_normalizations" TO sbn_claims_inbound_writer;

-- Least privilege for the rest of the ingestion transaction: read-only access to exactly what it reads — the A9.6
-- attempt and its events (through A9.6's own reader), the facility and the actor's membership — and the journal row.
-- No UPDATE, DELETE or TRUNCATE on any table.
GRANT SELECT ON
  "claims_exchange_transport_attempts", "claims_exchange_transport_events",
  "facilities", "organization_memberships"
  TO sbn_claims_inbound_writer;
GRANT SELECT, INSERT ON "audit_events" TO sbn_claims_inbound_writer;

-- The first BEFORE INSERT trigger on each table, in invoker mode (its name sorts first): any insert whose current_user is
-- not the writer login is refused with 42501, the application login and the table owner included.
CREATE OR REPLACE FUNCTION claims_exchange_inbound_write_boundary()
RETURNS TRIGGER AS $$
BEGIN
  IF current_user <> 'sbn_claims_inbound_writer' THEN
    RAISE EXCEPTION 'claims_exchange_inbound_boundary: only the inbound writer role may insert into %', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER claims_exchange_inbound_envelopes_0_write_boundary_trg
  BEFORE INSERT ON "claims_exchange_inbound_envelopes"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_inbound_write_boundary();

CREATE TRIGGER claims_exchange_inbound_normalizations_0_write_boundary_trg
  BEFORE INSERT ON "claims_exchange_inbound_normalizations"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_inbound_write_boundary();

-- §06–§08 — an envelope is recorded at the database's own time (T091), with its digest recomputed from its bytes (T027,
-- T056), in a facility of its own organization (T054), by the actor's own membership of that organization.
-- SECURITY DEFINER with a fixed search_path: the writer role needs no further grant.
CREATE OR REPLACE FUNCTION claims_exchange_inbound_envelopes_insert_guard()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."recorded_at" IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'claims_exchange_inbound_time: an envelope is recorded at the database''s own time'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."envelope_sha256" IS DISTINCT FROM encode(sha256(NEW."envelope_bytes"), 'hex') THEN
    RAISE EXCEPTION 'claims_exchange_inbound_digest: the envelope digest is the SHA-256 of its exact bytes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "facilities" f WHERE f."id" = NEW."facility_id" AND f."organization_id" = NEW."organization_id") THEN
    RAISE EXCEPTION 'claims_exchange_inbound_scope: an envelope belongs to a facility of its own organization'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "organization_memberships" m
    WHERE m."id" = NEW."recorded_by_membership_id" AND m."organization_id" = NEW."organization_id" AND m."user_id" = NEW."recorded_by_user_id"
  ) THEN
    RAISE EXCEPTION 'claims_exchange_inbound_member: an envelope is recorded through the actor''s own membership of its organization'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

CREATE TRIGGER claims_exchange_inbound_envelopes_insert_guard_trg
  BEFORE INSERT ON "claims_exchange_inbound_envelopes"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_inbound_envelopes_insert_guard();

-- §06 / §08 — a normalization is recorded at the database's own time, by the transaction that wrote its envelope (the
-- pair is atomic, T071–T074), with the envelope's exact digest (T056); a BOUND normalization names an A9.6 attempt whose
-- BEGIN_INVOCATION is recorded (T035). The tenant of the envelope and of the attempt is held by the composite keys
-- (T054, T055). A9.6 rows are read, never written.
CREATE OR REPLACE FUNCTION claims_exchange_inbound_normalizations_insert_guard()
RETURNS TRIGGER AS $$
DECLARE
  envelope RECORD;
BEGIN
  IF NEW."recorded_at" IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'claims_exchange_inbound_time: a normalization is recorded at the database''s own time'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT e.xmin AS row_xmin, e."envelope_sha256" INTO envelope FROM "claims_exchange_inbound_envelopes" e WHERE e."id" = NEW."envelope_id";
  IF NOT FOUND THEN
    RETURN NEW; -- the foreign key reports a missing envelope
  END IF;
  IF envelope.row_xmin <> pg_current_xact_id()::xid THEN
    RAISE EXCEPTION 'claims_exchange_inbound_pair: a normalization is written by the transaction that wrote its envelope'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."raw_envelope_sha256" IS DISTINCT FROM envelope."envelope_sha256" THEN
    RAISE EXCEPTION 'claims_exchange_inbound_digest: a normalization carries its envelope''s exact digest'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."correlation" = 'BOUND' AND NOT EXISTS (
    SELECT 1 FROM "claims_exchange_transport_events" t
    WHERE t."attempt_id" = NEW."matched_attempt_id" AND t."event_code" = 'BEGIN_INVOCATION'
  ) THEN
    RAISE EXCEPTION 'claims_exchange_inbound_begin: a BOUND normalization names an attempt whose BEGIN_INVOCATION is recorded'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

CREATE TRIGGER claims_exchange_inbound_normalizations_insert_guard_trg
  BEFORE INSERT ON "claims_exchange_inbound_normalizations"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_inbound_normalizations_insert_guard();

-- T058 — at commit, every envelope has exactly one normalization (an envelope without it never persists).
CREATE OR REPLACE FUNCTION claims_exchange_inbound_envelopes_normalized_check()
RETURNS TRIGGER AS $$
BEGIN
  IF (SELECT count(*) FROM "claims_exchange_inbound_normalizations" n WHERE n."envelope_id" = NEW."id") <> 1 THEN
    RAISE EXCEPTION 'claims_exchange_inbound_normalization: an envelope is committed only with exactly one normalization'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

CREATE CONSTRAINT TRIGGER claims_exchange_inbound_envelopes_normalized_trg
  AFTER INSERT ON "claims_exchange_inbound_envelopes"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_inbound_envelopes_normalized_check();

-- T059 — envelopes and normalizations are evidence: never updated (not even a no-op update), never deleted and never
-- wiped in bulk (a TRUNCATE ... CASCADE included), by any role, the writer role and the table owner included.
CREATE OR REPLACE FUNCTION claims_exchange_inbound_append_only()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER claims_exchange_inbound_envelopes_append_only_trg
  BEFORE UPDATE OR DELETE ON "claims_exchange_inbound_envelopes"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_inbound_append_only();

CREATE TRIGGER claims_exchange_inbound_envelopes_no_truncate_trg
  BEFORE TRUNCATE ON "claims_exchange_inbound_envelopes"
  FOR EACH STATEMENT EXECUTE FUNCTION claims_exchange_inbound_append_only();

CREATE TRIGGER claims_exchange_inbound_normalizations_append_only_trg
  BEFORE UPDATE OR DELETE ON "claims_exchange_inbound_normalizations"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_inbound_append_only();

CREATE TRIGGER claims_exchange_inbound_normalizations_no_truncate_trg
  BEFORE TRUNCATE ON "claims_exchange_inbound_normalizations"
  FOR EACH STATEMENT EXECUTE FUNCTION claims_exchange_inbound_append_only();

-- T060 — there is deliberately no latest status, isPaid, isAccepted, payer decision, resolved flag, adjudication,
-- amount, endpoint, credential or external transaction column, no PHI, and no new column on any A1–A9.6 table.
