-- A9.8 — Retry, Unknown Outcome & Exchange Reconciliation (contract A9-RECONCILIATION-1)
--
-- Creates exactly two append-only tables: claims_exchange_reconciliation_cases (one immutable investigation case for one
-- exact A9.6 attempt) and claims_exchange_reconciliation_events (the ordered events of one case, each with the SHA-256
-- checkpoint of the owners' facts at that instant). Indexes, RESTRICT foreign keys (the case reaches its attempt, and the
-- events reach their case, through tenant-scoped composite keys), CHECKs for the contract, the synthetic route, the event
-- shapes and reasons, the digest and the counts, insert guards that hold database time, the A9.6 and A9.5 identity, the
-- A9.6 event head, the acting membership and its permission, the predecessor, the sequence, the transition and the changed
-- checkpoint, a commit-time check that every case has exactly one OPEN_CASE, append-only and TRUNCATE triggers, and the
-- write boundary for the separate writer login. No applied migration is modified and no existing table is altered; the
-- only changes outside the two new tables are read grants to the new writer login and its journal grant.
--
-- This migration creates no role and grants no role membership. The writer login sbn_claims_reconciliation_writer is
-- provisioned beforehand by the database administrator or the deployment process
-- (backend/src/scripts/provision-claims-reconciliation-writer.ts). The migration only verifies it, fails closed when it is
-- missing or unsafe, and grants the writer its privileges as the owner of those objects.

-- Fail closed before any object is created: the writer must exist, log in, hold no administrative attribute, and no
-- role may be a member of it (no other login can SET ROLE to it); it is itself a member of no role.
DO $$
DECLARE
  writer pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO writer FROM pg_roles WHERE rolname = 'sbn_claims_reconciliation_writer';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'claims_exchange_reconciliation_provisioning: the role sbn_claims_reconciliation_writer must be provisioned by the database administrator before this migration'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT writer.rolcanlogin OR writer.rolsuper OR writer.rolcreaterole OR writer.rolcreatedb OR writer.rolreplication OR writer.rolbypassrls OR writer.rolinherit THEN
    RAISE EXCEPTION 'claims_exchange_reconciliation_provisioning: sbn_claims_reconciliation_writer must be LOGIN, NOINHERIT and hold no SUPERUSER, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS attribute'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE roleid = writer.oid OR member = writer.oid) THEN
    RAISE EXCEPTION 'claims_exchange_reconciliation_provisioning: no role may be a member of sbn_claims_reconciliation_writer, and it may be a member of no role'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;

-- A9.8 records an INTERNAL investigation of a synthetic transport effect. No retry authority, external outcome, payer
-- receipt, adjudication, denial amount, payment, external transaction id, endpoint, credential, envelope byte or PHI is
-- stored, and no A9.5, A9.6 or A9.7 row is changed.
--
-- This SQL is a SECONDARY consistency check. The service is the only full validator: the complete A9.7 evidence, the
-- counts and the digest are verified there through the owners' own readers, and no A9.7 table is read here. Residual: a
-- holder of the writer credential itself, or a superuser (who can assume any role and disable triggers), is outside this
-- boundary, as for A9.5–A9.7 (R-A95-1).

-- CreateTable
CREATE TABLE "claims_exchange_reconciliation_cases" (
    "id" UUID NOT NULL,
    "contract_version" TEXT NOT NULL,
    "organization_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "attempt_id" UUID NOT NULL,
    "outbox_intent_id" UUID NOT NULL,
    "claim_id" UUID NOT NULL,
    "submission_id" UUID NOT NULL,
    "route_type" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "opened_by_membership_id" UUID NOT NULL,
    "opened_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "claims_exchange_reconciliation_cases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "claims_exchange_reconciliation_events" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "prior_event_id" UUID,
    "event_code" TEXT NOT NULL,
    "reason_code" TEXT,
    "source_snapshot_sha256" CHAR(64) NOT NULL,
    "source_attempt_event_id" UUID NOT NULL,
    "source_attempt_sequence" INTEGER NOT NULL,
    "bound_signal_count" INTEGER NOT NULL,
    "unmapped_bound_count" INTEGER NOT NULL,
    "actor_user_id" UUID NOT NULL,
    "actor_membership_id" UUID NOT NULL,
    "contract_version" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "claims_exchange_reconciliation_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_reconciliation_cases_attempt_id_key" ON "claims_exchange_reconciliation_cases"("attempt_id");

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_reconciliation_cases_scope_key" ON "claims_exchange_reconciliation_cases"("id", "organization_id");

-- CreateIndex
CREATE INDEX "claims_exchange_reconciliation_cases_attempt_scope_idx" ON "claims_exchange_reconciliation_cases"("attempt_id", "organization_id", "facility_id");

-- CreateIndex
CREATE INDEX "claims_exchange_reconciliation_cases_organization_id_idx" ON "claims_exchange_reconciliation_cases"("organization_id");

-- CreateIndex
CREATE INDEX "claims_exchange_reconciliation_cases_queue_idx" ON "claims_exchange_reconciliation_cases"("facility_id", "opened_at", "id");

-- CreateIndex
CREATE INDEX "claims_exchange_reconciliation_cases_opened_by_idx" ON "claims_exchange_reconciliation_cases"("opened_by_membership_id");

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_reconciliation_events_case_id_sequence_key" ON "claims_exchange_reconciliation_events"("case_id", "sequence");

-- CreateIndex
CREATE INDEX "claims_exchange_reconciliation_events_case_scope_idx" ON "claims_exchange_reconciliation_events"("case_id", "organization_id");

-- CreateIndex
CREATE INDEX "claims_exchange_reconciliation_events_actor_user_id_idx" ON "claims_exchange_reconciliation_events"("actor_user_id");

-- CreateIndex
CREATE INDEX "claims_exchange_reconciliation_events_actor_membership_id_idx" ON "claims_exchange_reconciliation_events"("actor_membership_id");

-- AddForeignKey
ALTER TABLE "claims_exchange_reconciliation_cases" ADD CONSTRAINT "claims_exchange_reconciliation_cases_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_reconciliation_cases" ADD CONSTRAINT "claims_exchange_reconciliation_cases_facility_id_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_reconciliation_cases" ADD CONSTRAINT "claims_exchange_reconciliation_cases_attempt_scope_fkey" FOREIGN KEY ("attempt_id", "organization_id", "facility_id") REFERENCES "claims_exchange_transport_attempts"("id", "organization_id", "facility_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_reconciliation_cases" ADD CONSTRAINT "claims_exchange_reconciliation_cases_opened_by_fkey" FOREIGN KEY ("opened_by_membership_id") REFERENCES "organization_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_reconciliation_events" ADD CONSTRAINT "claims_exchange_reconciliation_events_case_scope_fkey" FOREIGN KEY ("case_id", "organization_id") REFERENCES "claims_exchange_reconciliation_cases"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_reconciliation_events" ADD CONSTRAINT "claims_exchange_reconciliation_events_prior_event_id_fkey" FOREIGN KEY ("prior_event_id") REFERENCES "claims_exchange_reconciliation_events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_reconciliation_events" ADD CONSTRAINT "claims_exchange_reconciliation_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_reconciliation_events" ADD CONSTRAINT "claims_exchange_reconciliation_events_actor_membership_fkey" FOREIGN KEY ("actor_membership_id") REFERENCES "organization_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand-written integrity (A9.8 §03, §05, D01–D06, C1, C3) ----------------------------------------------------------

-- T074 — an event has at most one successor, and a case has one OPEN_CASE. Of two racing events naming the same
-- predecessor exactly one can commit (the other fails with 23505, or 40001 under SERIALIZABLE).
CREATE UNIQUE INDEX "claims_exchange_reconciliation_events_prior_event_id_key" ON "claims_exchange_reconciliation_events"("prior_event_id") WHERE "prior_event_id" IS NOT NULL;

CREATE UNIQUE INDEX "claims_exchange_reconciliation_events_one_open_key" ON "claims_exchange_reconciliation_events"("case_id") WHERE "event_code" = 'OPEN_CASE';

ALTER TABLE "claims_exchange_reconciliation_cases"
  ADD CONSTRAINT "claims_exchange_reconciliation_cases_contract_check" CHECK ("contract_version" = 'A9-RECONCILIATION-1');

ALTER TABLE "claims_exchange_reconciliation_cases"
  ADD CONSTRAINT "claims_exchange_reconciliation_cases_route_check" CHECK ("route_type" = 'CONTROLLED_SYNTHETIC' AND "environment" = 'SYNTHETIC');

ALTER TABLE "claims_exchange_reconciliation_events"
  ADD CONSTRAINT "claims_exchange_reconciliation_events_contract_check" CHECK ("contract_version" = 'A9-RECONCILIATION-1' AND "sequence" > 0);

-- §03 — the exact shape of each event (OPEN_CASE first with no predecessor) and its controlled reason. A CHECK passes
-- when its expression is NULL, so every comparison on a nullable column is explicit. No free text.
ALTER TABLE "claims_exchange_reconciliation_events"
  ADD CONSTRAINT "claims_exchange_reconciliation_events_shape_check" CHECK (
    ("event_code" = 'OPEN_CASE' AND "sequence" = 1 AND "prior_event_id" IS NULL
        AND "reason_code" IS NOT NULL AND "reason_code" IN ('INVOCATION_UNKNOWN', 'REFERRED_UNRESOLVED', 'MIXED_SYNTHETIC_SIGNALS'))
    OR ("event_code" IN ('RECORD_SNAPSHOT', 'RELEASE_HUMAN_HOLD', 'REOPEN_NEW_EVIDENCE') AND "sequence" > 1 AND "prior_event_id" IS NOT NULL
        AND "reason_code" IS NULL)
    OR ("event_code" = 'PLACE_HUMAN_HOLD' AND "sequence" > 1 AND "prior_event_id" IS NOT NULL
        AND "reason_code" IS NOT NULL AND "reason_code" IN ('SOURCE_CONFLICT', 'PENDING_INVESTIGATION', 'OPERATOR_DIRECTION'))
    OR ("event_code" = 'CLOSE_UNRESOLVED' AND "sequence" > 1 AND "prior_event_id" IS NOT NULL
        AND "reason_code" IS NOT NULL AND "reason_code" IN ('NO_EXTERNAL_PROOF', 'PENDING_FUTURE_PROVIDER_CHECK', 'OPERATOR_DIRECTION'))
  );

-- T077 — a lowercase SHA-256, a positive A9.6 sequence, and 0 <= unmapped <= bound <= 10000 (the checkpoint bound).
ALTER TABLE "claims_exchange_reconciliation_events"
  ADD CONSTRAINT "claims_exchange_reconciliation_events_snapshot_check" CHECK (
    "source_snapshot_sha256" ~ '^[0-9a-f]{64}$' AND "source_attempt_sequence" > 0
    AND "unmapped_bound_count" >= 0 AND "unmapped_bound_count" <= "bound_signal_count" AND "bound_signal_count" <= 10000
  );

-- C1 — a case opened for mixed signals rests on at least two known BOUND signals; unmapped evidence alone never opens one.
ALTER TABLE "claims_exchange_reconciliation_events"
  ADD CONSTRAINT "claims_exchange_reconciliation_events_mixed_check" CHECK (
    "reason_code" IS DISTINCT FROM 'MIXED_SYNTHETIC_SIGNALS' OR "bound_signal_count" - "unmapped_bound_count" >= 2
  );

-- Whether a membership's roles grant a permission now (A1: membership_roles -> role_permissions -> permissions), A9.8's
-- own copy of the A1 join.
CREATE OR REPLACE FUNCTION claims_exchange_reconciliation_grants(membership uuid, permission_code text)
RETURNS boolean AS $$
  SELECT EXISTS (
    SELECT 1
    FROM "membership_roles" mr
    JOIN "role_permissions" rp ON rp."role_id" = mr."role_id"
    JOIN "permissions" p ON p."id" = rp."permission_id"
    WHERE mr."membership_id" = membership AND p."code" = permission_code
  );
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

-- C3 — the write boundary. The writer is a separate login with its own credential, used only by the A9.8 write path, whose
-- whole transaction (locks, owner reads, inserts, journal) runs on that login's connection. Only the writer holds INSERT
-- (and SELECT, for RETURNING). The application login is granted nothing here and is never a member of the writer.
REVOKE ALL ON "claims_exchange_reconciliation_cases", "claims_exchange_reconciliation_events" FROM PUBLIC;
GRANT SELECT, INSERT ON "claims_exchange_reconciliation_cases", "claims_exchange_reconciliation_events" TO sbn_claims_reconciliation_writer;

-- Least privilege for the rest of the write transaction: read-only access to exactly the tables the three pinned owner
-- readers query (A9.5 getOutboxIntentOf, A9.6 getTransportAttemptOf, A9.7 listInboundSignalsForAttemptOf), and the journal
-- row. No UPDATE, DELETE or TRUNCATE on any table. The Claim, facility and case rows are locked only through the
-- function below; the acting membership is judged by the SECURITY DEFINER guards.
GRANT SELECT ON
  "claims_exchange_outbox_intents", "claims_exchange_outbox_events",
  "claims_exchange_transport_attempts", "claims_exchange_transport_events",
  "claims_exchange_inbound_envelopes", "claims_exchange_inbound_normalizations"
  TO sbn_claims_reconciliation_writer;
GRANT SELECT, INSERT ON "audit_events" TO sbn_claims_reconciliation_writer;

-- D08 — the row locks of the write path (Claim, then facility, then case). A row lock needs UPDATE privilege on its
-- table, which the writer must not hold; this function takes exactly one such row FOR UPDATE NOWAIT for the caller's
-- transaction and nothing else (a busy row raises 55P03). Only the writer may execute it.
CREATE OR REPLACE FUNCTION claims_exchange_reconciliation_lock_row(target text, row_id uuid)
RETURNS boolean AS $$
BEGIN
  IF target = 'claims' THEN
    PERFORM 1 FROM "claims" WHERE "id" = row_id FOR UPDATE NOWAIT;
  ELSIF target = 'facilities' THEN
    PERFORM 1 FROM "facilities" WHERE "id" = row_id FOR UPDATE NOWAIT;
  ELSIF target = 'cases' THEN
    PERFORM 1 FROM "claims_exchange_reconciliation_cases" WHERE "id" = row_id FOR UPDATE NOWAIT;
  ELSE
    RAISE EXCEPTION 'claims_exchange_reconciliation_lock: % is not lockable', target USING ERRCODE = 'check_violation';
  END IF;
  RETURN FOUND;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION claims_exchange_reconciliation_lock_row(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claims_exchange_reconciliation_lock_row(text, uuid) TO sbn_claims_reconciliation_writer;

-- The first BEFORE INSERT trigger on each table, in invoker mode (its name sorts first): any insert whose current_user is
-- not the writer login is refused with 42501, the application login and the table owner included.
CREATE OR REPLACE FUNCTION claims_exchange_reconciliation_write_boundary()
RETURNS TRIGGER AS $$
BEGIN
  IF current_user <> 'sbn_claims_reconciliation_writer' THEN
    RAISE EXCEPTION 'claims_exchange_reconciliation_boundary: only the reconciliation writer role may insert into %', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER claims_exchange_reconciliation_cases_0_write_boundary_trg
  BEFORE INSERT ON "claims_exchange_reconciliation_cases"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_reconciliation_write_boundary();

CREATE TRIGGER claims_exchange_reconciliation_events_0_write_boundary_trg
  BEFORE INSERT ON "claims_exchange_reconciliation_events"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_reconciliation_write_boundary();

-- §05 table A — a case is opened at the database's own time (T079), after taking the Claim row then the facility row FOR
-- UPDATE (the service's own order; a no-op when the service already holds them). It then holds:
--   T021–T024  every identity of the case equals the A9.6 attempt's and the A9.5 intent's: organization, facility,
--              outbox intent, Claim, submission, route and environment;
--   D02        the attempt's BEGIN_INVOCATION is recorded: without it nothing is uncertain;
--   T013       the opener's membership belongs to the organization and grants claimsReconciliation.open now.
-- SECURITY DEFINER with a fixed search_path: the writer role needs no further grant.
CREATE OR REPLACE FUNCTION claims_exchange_reconciliation_cases_insert_guard()
RETURNS TRIGGER AS $$
DECLARE
  attempt RECORD;
  intent RECORD;
BEGIN
  IF NEW."opened_at" IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'claims_exchange_reconciliation_time: a case is opened at the database''s own time'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM "claims" WHERE "id" = NEW."claim_id" FOR UPDATE;
  PERFORM 1 FROM "facilities" WHERE "id" = NEW."facility_id" FOR UPDATE;

  SELECT a."organization_id", a."facility_id", a."outbox_intent_id", a."claim_id", a."submission_id", a."route_type", a."environment"
    INTO attempt
  FROM "claims_exchange_transport_attempts" a WHERE a."id" = NEW."attempt_id";
  IF NOT FOUND THEN
    RETURN NEW; -- the foreign key reports a missing attempt
  END IF;
  SELECT i."organization_id", i."facility_id", i."claim_id", i."submission_id", i."route_type", i."environment"
    INTO intent
  FROM "claims_exchange_outbox_intents" i WHERE i."id" = NEW."outbox_intent_id";
  IF NOT FOUND
     OR attempt."organization_id" IS DISTINCT FROM NEW."organization_id" OR intent."organization_id" IS DISTINCT FROM NEW."organization_id"
     OR attempt."facility_id" IS DISTINCT FROM NEW."facility_id" OR intent."facility_id" IS DISTINCT FROM NEW."facility_id"
     OR attempt."outbox_intent_id" IS DISTINCT FROM NEW."outbox_intent_id"
     OR attempt."claim_id" IS DISTINCT FROM NEW."claim_id" OR intent."claim_id" IS DISTINCT FROM NEW."claim_id"
     OR attempt."submission_id" IS DISTINCT FROM NEW."submission_id" OR intent."submission_id" IS DISTINCT FROM NEW."submission_id"
     OR attempt."route_type" IS DISTINCT FROM NEW."route_type" OR intent."route_type" IS DISTINCT FROM NEW."route_type"
     OR attempt."environment" IS DISTINCT FROM NEW."environment" OR intent."environment" IS DISTINCT FROM NEW."environment" THEN
    RAISE EXCEPTION 'claims_exchange_reconciliation_identity: every identity of a case is its A9.6 attempt''s and its A9.5 intent''s'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "claims_exchange_transport_events" t WHERE t."attempt_id" = NEW."attempt_id" AND t."event_code" = 'BEGIN_INVOCATION') THEN
    RAISE EXCEPTION 'claims_exchange_reconciliation_uncertain: a case is opened only for an attempt whose BEGIN_INVOCATION is recorded'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "organization_memberships" m WHERE m."id" = NEW."opened_by_membership_id" AND m."organization_id" = NEW."organization_id"
  ) OR NOT claims_exchange_reconciliation_grants(NEW."opened_by_membership_id", 'claimsReconciliation.open') THEN
    RAISE EXCEPTION 'claims_exchange_reconciliation_member: a case is opened through the opener''s own membership holding claimsReconciliation.open'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

CREATE TRIGGER claims_exchange_reconciliation_cases_insert_guard_trg
  BEFORE INSERT ON "claims_exchange_reconciliation_cases"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_reconciliation_cases_insert_guard();

-- T075 — at commit, every case has exactly one OPEN_CASE, at sequence 1 (a case without it never persists).
CREATE OR REPLACE FUNCTION claims_exchange_reconciliation_cases_opened_check()
RETURNS TRIGGER AS $$
BEGIN
  IF (SELECT count(*) FROM "claims_exchange_reconciliation_events" e
      WHERE e."case_id" = NEW."id" AND e."event_code" = 'OPEN_CASE' AND e."sequence" = 1) <> 1 THEN
    RAISE EXCEPTION 'claims_exchange_reconciliation_opening: a case is committed only with exactly one OPEN_CASE at sequence 1'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

CREATE CONSTRAINT TRIGGER claims_exchange_reconciliation_cases_opened_trg
  AFTER INSERT ON "claims_exchange_reconciliation_cases"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_reconciliation_cases_opened_check();

-- §03 / table B — an event is recorded at the database's own time, after taking the Claim, the facility and the case row
-- FOR UPDATE, as the next number of its case, following exactly its case's latest event (T068, T076), by the acting
-- user's own membership holding the event's permission now. It names the attempt's latest A9.6 event and sequence (T067).
--   OPEN_CASE: the first event, written by the transaction that opened the case, by the opener, with the reason that the
--     attempt's latest A9.6 event gives: BEGIN_INVOCATION -> INVOCATION_UNKNOWN, REFER_TO_A9_8 -> REFERRED_UNRESOLVED,
--     RECORD_SYNTHETIC_OBSERVATION -> MIXED_SYNTHETIC_SIGNALS;
--   RECORD_SNAPSHOT: while OPEN or HUMAN_HOLD, and only with a digest other than the latest recorded one;
--   PLACE_HUMAN_HOLD: while OPEN; RELEASE_HUMAN_HOLD: while HUMAN_HOLD; CLOSE_UNRESOLVED: while OPEN or HUMAN_HOLD;
--   REOPEN_NEW_EVIDENCE: while CLOSED_UNRESOLVED, and only with a digest other than the closure's, which is the latest.
-- The state is derived from the latest event that is not a RECORD_SNAPSHOT. Nothing stores it.
CREATE OR REPLACE FUNCTION claims_exchange_reconciliation_events_insert_guard()
RETURNS TRIGGER AS $$
DECLARE
  owner_case RECORD;
  head RECORD;
  latest_event RECORD;
  last_sequence integer := 0;
  state_event text;
  derived_state text;
  required_permission text;
  expected_reason text;
BEGIN
  IF NEW."recorded_at" IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'claims_exchange_reconciliation_time: an event is recorded at the database''s own time'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT c.xmin AS row_xmin, c."claim_id", c."facility_id", c."attempt_id", c."opened_by_membership_id" INTO owner_case
  FROM "claims_exchange_reconciliation_cases" c WHERE c."id" = NEW."case_id";
  IF NOT FOUND THEN
    RETURN NEW; -- the foreign key reports a missing case
  END IF;
  PERFORM 1 FROM "claims" WHERE "id" = owner_case."claim_id" FOR UPDATE;
  PERFORM 1 FROM "facilities" WHERE "id" = owner_case."facility_id" FOR UPDATE;
  PERFORM 1 FROM "claims_exchange_reconciliation_cases" WHERE "id" = NEW."case_id" FOR UPDATE;

  required_permission := CASE NEW."event_code" WHEN 'OPEN_CASE' THEN 'claimsReconciliation.open' ELSE 'claimsReconciliation.record' END;
  IF NOT EXISTS (
    SELECT 1 FROM "organization_memberships" m
    WHERE m."id" = NEW."actor_membership_id" AND m."organization_id" = NEW."organization_id" AND m."user_id" = NEW."actor_user_id"
  ) OR NOT claims_exchange_reconciliation_grants(NEW."actor_membership_id", required_permission) THEN
    RAISE EXCEPTION 'claims_exchange_reconciliation_member: an event is recorded through the acting user''s own membership holding the event''s permission'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT t."id", t."sequence", t."event_code" INTO head FROM "claims_exchange_transport_events" t
  WHERE t."attempt_id" = owner_case."attempt_id" ORDER BY t."sequence" DESC LIMIT 1;
  IF head."id" IS DISTINCT FROM NEW."source_attempt_event_id" OR head."sequence" IS DISTINCT FROM NEW."source_attempt_sequence" THEN
    RAISE EXCEPTION 'claims_exchange_reconciliation_source: an event names exactly its attempt''s latest A9.6 event'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT COALESCE(max(e."sequence"), 0) INTO last_sequence FROM "claims_exchange_reconciliation_events" e WHERE e."case_id" = NEW."case_id";
  IF NEW."sequence" IS DISTINCT FROM last_sequence + 1 THEN
    RAISE EXCEPTION 'claims_exchange_reconciliation_sequence: an event is the next number of its case'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."event_code" = 'OPEN_CASE' THEN
    IF last_sequence <> 0 OR owner_case.row_xmin <> pg_current_xact_id()::xid OR NEW."actor_membership_id" IS DISTINCT FROM owner_case."opened_by_membership_id" THEN
      RAISE EXCEPTION 'claims_exchange_reconciliation_transition: OPEN_CASE is written once, by the opener, in the transaction that wrote its case'
        USING ERRCODE = 'check_violation';
    END IF;
    expected_reason := CASE head."event_code"
      WHEN 'BEGIN_INVOCATION' THEN 'INVOCATION_UNKNOWN'
      WHEN 'REFER_TO_A9_8' THEN 'REFERRED_UNRESOLVED'
      WHEN 'RECORD_SYNTHETIC_OBSERVATION' THEN 'MIXED_SYNTHETIC_SIGNALS'
    END;
    IF expected_reason IS NULL OR NEW."reason_code" IS DISTINCT FROM expected_reason THEN
      RAISE EXCEPTION 'claims_exchange_reconciliation_uncertain: the open reason is the one the attempt''s latest A9.6 event gives'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  SELECT e."id", e."event_code", e."source_snapshot_sha256" INTO latest_event FROM "claims_exchange_reconciliation_events" e
  WHERE e."case_id" = NEW."case_id" ORDER BY e."sequence" DESC LIMIT 1;
  IF latest_event."id" IS NULL OR NEW."prior_event_id" IS DISTINCT FROM latest_event."id" THEN
    RAISE EXCEPTION 'claims_exchange_reconciliation_predecessor: an event follows exactly its case''s latest event'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT e."event_code" INTO state_event FROM "claims_exchange_reconciliation_events" e
  WHERE e."case_id" = NEW."case_id" AND e."event_code" <> 'RECORD_SNAPSHOT' ORDER BY e."sequence" DESC LIMIT 1;
  derived_state := CASE state_event
    WHEN 'OPEN_CASE' THEN 'OPEN' WHEN 'RELEASE_HUMAN_HOLD' THEN 'OPEN' WHEN 'REOPEN_NEW_EVIDENCE' THEN 'OPEN'
    WHEN 'PLACE_HUMAN_HOLD' THEN 'HUMAN_HOLD' WHEN 'CLOSE_UNRESOLVED' THEN 'CLOSED_UNRESOLVED'
  END;
  IF NOT COALESCE(
    CASE NEW."event_code"
      WHEN 'RECORD_SNAPSHOT' THEN derived_state IN ('OPEN', 'HUMAN_HOLD')
      WHEN 'PLACE_HUMAN_HOLD' THEN derived_state = 'OPEN'
      WHEN 'RELEASE_HUMAN_HOLD' THEN derived_state = 'HUMAN_HOLD'
      WHEN 'CLOSE_UNRESOLVED' THEN derived_state IN ('OPEN', 'HUMAN_HOLD')
      WHEN 'REOPEN_NEW_EVIDENCE' THEN derived_state = 'CLOSED_UNRESOLVED'
    END, false) THEN
    RAISE EXCEPTION 'claims_exchange_reconciliation_transition: the event is not a legal next step of its case'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."event_code" IN ('RECORD_SNAPSHOT', 'REOPEN_NEW_EVIDENCE') AND NEW."source_snapshot_sha256" = latest_event."source_snapshot_sha256" THEN
    RAISE EXCEPTION 'claims_exchange_reconciliation_checkpoint: % needs a checkpoint other than the latest recorded one', NEW."event_code"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

CREATE TRIGGER claims_exchange_reconciliation_events_insert_guard_trg
  BEFORE INSERT ON "claims_exchange_reconciliation_events"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_reconciliation_events_insert_guard();

-- T078 — cases and events are history: never updated (not even a no-op update), never deleted and never wiped in bulk (a
-- TRUNCATE ... CASCADE included), by any role, the writer role and the table owner included.
CREATE OR REPLACE FUNCTION claims_exchange_reconciliation_append_only()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER claims_exchange_reconciliation_cases_append_only_trg
  BEFORE UPDATE OR DELETE ON "claims_exchange_reconciliation_cases"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_reconciliation_append_only();

CREATE TRIGGER claims_exchange_reconciliation_cases_no_truncate_trg
  BEFORE TRUNCATE ON "claims_exchange_reconciliation_cases"
  FOR EACH STATEMENT EXECUTE FUNCTION claims_exchange_reconciliation_append_only();

CREATE TRIGGER claims_exchange_reconciliation_events_append_only_trg
  BEFORE UPDATE OR DELETE ON "claims_exchange_reconciliation_events"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_reconciliation_append_only();

CREATE TRIGGER claims_exchange_reconciliation_events_no_truncate_trg
  BEFORE TRUNCATE ON "claims_exchange_reconciliation_events"
  FOR EACH STATEMENT EXECUTE FUNCTION claims_exchange_reconciliation_append_only();

-- T080 — there is deliberately no status, state, current, latest, resolved, retry, sent, delivered, external outcome,
-- payer, payment, amount, endpoint, credential or external transaction column, no evidence bytes or PHI, and no new
-- column on any A1–A9.7 table.
