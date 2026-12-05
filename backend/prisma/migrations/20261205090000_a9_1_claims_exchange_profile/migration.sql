-- A9.1 — Integration Profile, Onboarding & Credential Governance (contract A9-PROFILE-1)
--
-- Creates exactly two append-only tables: claims_exchange_profile_versions (one internally governed configuration of a
-- facility for one claims-exchange route and environment) and claims_exchange_profile_events (one event sequence per
-- scope: facility + route + environment). Indexes, RESTRICT foreign keys (the events reach their version through a
-- composite key, so the scope copy can never diverge), CHECKs for the contract, the route registry, the field-specific
-- references, the evidence fields and the event shapes, insert guards that hold database time, the organization, the
-- regulatory profile selection, the acting membership and its permission, the custodian, the evidence, the frozen
-- fingerprint, the predecessor chain, the sequence, the transition and reviewer independence, a commit-time check that
-- every version has its registration, and append-only and TRUNCATE triggers. No applied migration is modified and no
-- existing table is altered.
--
-- A9.1 is configuration governance only. A stored VAULT_CREDENTIAL:/VAULT_CERTIFICATE: reference does not prove that a
-- credential or certificate exists, is valid or works; a stored EVIDENCE: reference with a checksum proves only which
-- document the internal reviewer examined. Nothing here grants transmission, connectivity or external onboarding. No
-- PHI, secret, payload or free text is stored.
-- CreateTable
CREATE TABLE "claims_exchange_profile_versions" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "facility_regulatory_profile_id" UUID NOT NULL,
    "route_type" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "endpoint_profile_reference" TEXT NOT NULL,
    "credential_owner_membership_id" UUID NOT NULL,
    "credential_secret_reference" TEXT,
    "certificate_secret_reference" TEXT,
    "onboarding_evidence_reference" TEXT NOT NULL,
    "evidence_issuer" TEXT NOT NULL,
    "evidence_retrieved_on" DATE NOT NULL,
    "evidence_checksum_sha256" TEXT,
    "evidence_valid_until" DATE,
    "supersedes_version_id" UUID,
    "recorded_by_user_id" UUID NOT NULL,
    "recorded_by_membership_id" UUID NOT NULL,
    "contract_version" TEXT NOT NULL,
    "configuration_fingerprint_sha256" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "claims_exchange_profile_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "claims_exchange_profile_events" (
    "id" UUID NOT NULL,
    "profile_version_id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "route_type" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "event_code" TEXT NOT NULL,
    "prior_event_id" UUID,
    "decision_code" TEXT,
    "reason_code" TEXT,
    "actor_user_id" UUID NOT NULL,
    "actor_membership_id" UUID NOT NULL,
    "contract_version" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "claims_exchange_profile_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "claims_exchange_profile_versions_organization_id_facility_i_idx" ON "claims_exchange_profile_versions"("organization_id", "facility_id", "route_type", "environment");

-- CreateIndex
CREATE INDEX "claims_exchange_profile_versions_facility_regulatory_profil_idx" ON "claims_exchange_profile_versions"("facility_regulatory_profile_id");

-- CreateIndex
CREATE INDEX "claims_exchange_profile_versions_credential_owner_membershi_idx" ON "claims_exchange_profile_versions"("credential_owner_membership_id");

-- CreateIndex
CREATE INDEX "claims_exchange_profile_versions_recorded_by_membership_id_idx" ON "claims_exchange_profile_versions"("recorded_by_membership_id");

-- CreateIndex
CREATE INDEX "claims_exchange_profile_versions_recorded_by_user_id_idx" ON "claims_exchange_profile_versions"("recorded_by_user_id");

-- CreateIndex
CREATE INDEX "claims_exchange_profile_versions_supersedes_version_id_idx" ON "claims_exchange_profile_versions"("supersedes_version_id");

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_profile_versions_scope_key" ON "claims_exchange_profile_versions"("id", "organization_id", "facility_id", "route_type", "environment");

-- CreateIndex
CREATE INDEX "claims_exchange_profile_events_profile_version_id_idx" ON "claims_exchange_profile_events"("profile_version_id");

-- CreateIndex
CREATE INDEX "claims_exchange_profile_events_prior_event_id_idx" ON "claims_exchange_profile_events"("prior_event_id");

-- CreateIndex
CREATE INDEX "claims_exchange_profile_events_actor_user_id_idx" ON "claims_exchange_profile_events"("actor_user_id");

-- CreateIndex
CREATE INDEX "claims_exchange_profile_events_actor_membership_id_idx" ON "claims_exchange_profile_events"("actor_membership_id");

-- CreateIndex
CREATE UNIQUE INDEX "claims_exchange_profile_events_sequence_key" ON "claims_exchange_profile_events"("organization_id", "facility_id", "route_type", "environment", "sequence");

-- AddForeignKey
ALTER TABLE "claims_exchange_profile_versions" ADD CONSTRAINT "claims_exchange_profile_versions_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_profile_versions" ADD CONSTRAINT "claims_exchange_profile_versions_facility_id_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_profile_versions" ADD CONSTRAINT "claims_exchange_profile_versions_facility_regulatory_profi_fkey" FOREIGN KEY ("facility_regulatory_profile_id") REFERENCES "facility_regulatory_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_profile_versions" ADD CONSTRAINT "claims_exchange_profile_versions_credential_owner_membersh_fkey" FOREIGN KEY ("credential_owner_membership_id") REFERENCES "organization_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_profile_versions" ADD CONSTRAINT "claims_exchange_profile_versions_recorded_by_membership_id_fkey" FOREIGN KEY ("recorded_by_membership_id") REFERENCES "organization_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_profile_versions" ADD CONSTRAINT "claims_exchange_profile_versions_recorded_by_user_id_fkey" FOREIGN KEY ("recorded_by_user_id") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_profile_versions" ADD CONSTRAINT "claims_exchange_profile_versions_supersedes_version_id_fkey" FOREIGN KEY ("supersedes_version_id") REFERENCES "claims_exchange_profile_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_profile_events" ADD CONSTRAINT "claims_exchange_profile_events_version_scope_fkey" FOREIGN KEY ("profile_version_id", "organization_id", "facility_id", "route_type", "environment") REFERENCES "claims_exchange_profile_versions"("id", "organization_id", "facility_id", "route_type", "environment") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_profile_events" ADD CONSTRAINT "claims_exchange_profile_events_prior_event_id_fkey" FOREIGN KEY ("prior_event_id") REFERENCES "claims_exchange_profile_events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_profile_events" ADD CONSTRAINT "claims_exchange_profile_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claims_exchange_profile_events" ADD CONSTRAINT "claims_exchange_profile_events_actor_membership_id_fkey" FOREIGN KEY ("actor_membership_id") REFERENCES "organization_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;



-- Hand-written integrity (A9.1 §3–§11) -----------------------------------------------------------------------------

-- §3.2 — the evaluation date: the database transaction's UTC date. No client or facility-local clock is involved.
CREATE OR REPLACE FUNCTION claims_exchange_profile_evaluation_date()
RETURNS date AS $$
  SELECT (transaction_timestamp() AT TIME ZONE 'UTC')::date
$$ LANGUAGE sql STABLE;

-- §4 — a reference of one field: the exact namespace and key pattern, and none of the refused content.
CREATE OR REPLACE FUNCTION claims_exchange_profile_reference_ok(value text, namespace text)
RETURNS boolean AS $$
  SELECT value IS NOT NULL
    AND left(value, length(namespace)) = namespace
    AND substr(value, length(namespace) + 1) ~ '^[A-Za-z0-9._-]{1,128}$'
    AND value !~* '(bearer|-----begin|password|secret|token|apikey)'
    AND value !~ '[A-Za-z0-9+/]{40,}'
$$ LANGUAGE sql IMMUTABLE;

-- §5.1 — whether a membership's roles grant a permission now (A1: membership_roles -> role_permissions -> permissions).
CREATE OR REPLACE FUNCTION claims_exchange_profile_grants(membership uuid, permission_code text)
RETURNS boolean AS $$
  SELECT EXISTS (
    SELECT 1
    FROM "membership_roles" mr
    JOIN "role_permissions" rp ON rp."role_id" = mr."role_id"
    JOIN "permissions" p ON p."id" = rp."permission_id"
    WHERE mr."membership_id" = membership AND p."code" = permission_code
  )
$$ LANGUAGE sql STABLE;

-- §3.1 — whether a regulatory profile fits the route's rule.
CREATE OR REPLACE FUNCTION claims_exchange_profile_fits_route(route text, jurisdiction text, authority text)
RETURNS boolean AS $$
  SELECT CASE route
    WHEN 'DUBAI_DHPO_ECLAIMLINK' THEN jurisdiction = 'AE-DU' AND authority = 'DHA'
    WHEN 'CONTROLLED_SYNTHETIC' THEN true
    ELSE false
  END
$$ LANGUAGE sql IMMUTABLE;

-- §3.2 — the route-filtered ACTIVE profiles of the facility covering the date (A2's inclusive convention). The caller
-- requires exactly one.
CREATE OR REPLACE FUNCTION claims_exchange_profile_selection(facility uuid, route text, on_date date)
RETURNS SETOF uuid AS $$
  SELECT p."id" FROM "facility_regulatory_profiles" p
  WHERE p."facility_id" = facility AND p."status" = 'ACTIVE'
    AND p."effective_from" <= on_date AND COALESCE(p."effective_to", on_date) >= on_date
    AND claims_exchange_profile_fits_route(route, p."jurisdiction_code", p."regulatory_authority_code")
$$ LANGUAGE sql STABLE;

-- §10.1 — the frozen canonical text: 16 name=value lines joined by LF, null as ~, the credential and certificate
-- references as presence only.
CREATE OR REPLACE FUNCTION claims_exchange_profile_canonical_text(v "claims_exchange_profile_versions")
RETURNS text AS $$
  SELECT concat_ws(E'\n',
    'contract_version=' || v."contract_version",
    'organization_id=' || v."organization_id"::text,
    'facility_id=' || v."facility_id"::text,
    'facility_regulatory_profile_id=' || v."facility_regulatory_profile_id"::text,
    'route_type=' || v."route_type",
    'environment=' || v."environment",
    'endpoint_profile_reference=' || v."endpoint_profile_reference",
    'credential_owner_membership_id=' || v."credential_owner_membership_id"::text,
    'credential_secret_reference=' || CASE WHEN v."credential_secret_reference" IS NULL THEN '~' ELSE 'present' END,
    'certificate_secret_reference=' || CASE WHEN v."certificate_secret_reference" IS NULL THEN '~' ELSE 'present' END,
    'onboarding_evidence_reference=' || v."onboarding_evidence_reference",
    'evidence_issuer=' || v."evidence_issuer",
    'evidence_retrieved_on=' || to_char(v."evidence_retrieved_on", 'YYYY-MM-DD'),
    'evidence_checksum_sha256=' || COALESCE(v."evidence_checksum_sha256", '~'),
    'evidence_valid_until=' || COALESCE(to_char(v."evidence_valid_until", 'YYYY-MM-DD'), '~'),
    'supersedes_version_id=' || COALESCE(v."supersedes_version_id"::text, '~'))
$$ LANGUAGE sql STABLE;

-- §4/§10 — the version's fixed contract, registered route pair, field-specific references and bounded evidence.
ALTER TABLE "claims_exchange_profile_versions"
  ADD CONSTRAINT "claims_exchange_profile_versions_contract_chk" CHECK ("contract_version" IS NOT NULL AND "contract_version" = 'A9-PROFILE-1');

ALTER TABLE "claims_exchange_profile_versions"
  ADD CONSTRAINT "claims_exchange_profile_versions_route_chk" CHECK (
    ("route_type" = 'DUBAI_DHPO_ECLAIMLINK' AND "environment" IN ('SANDBOX', 'PRODUCTION'))
    OR ("route_type" = 'CONTROLLED_SYNTHETIC' AND "environment" = 'SYNTHETIC')
  );

ALTER TABLE "claims_exchange_profile_versions"
  ADD CONSTRAINT "claims_exchange_profile_versions_reference_chk" CHECK (
    claims_exchange_profile_reference_ok("endpoint_profile_reference", 'ENDPOINT:')
    AND claims_exchange_profile_reference_ok("onboarding_evidence_reference", 'EVIDENCE:')
    AND ("credential_secret_reference" IS NULL OR claims_exchange_profile_reference_ok("credential_secret_reference", 'VAULT_CREDENTIAL:'))
    AND ("certificate_secret_reference" IS NULL OR claims_exchange_profile_reference_ok("certificate_secret_reference", 'VAULT_CERTIFICATE:'))
    AND ("credential_secret_reference" IS NULL OR "certificate_secret_reference" IS NULL OR "credential_secret_reference" <> "certificate_secret_reference")
  );

ALTER TABLE "claims_exchange_profile_versions"
  ADD CONSTRAINT "claims_exchange_profile_versions_evidence_chk" CHECK (
    "evidence_issuer" ~ '^[A-Za-z0-9 .,&()''/-]{2,120}$' AND "evidence_issuer" = btrim("evidence_issuer") AND position('  ' IN "evidence_issuer") = 0
    AND ("evidence_checksum_sha256" IS NULL OR "evidence_checksum_sha256" ~ '^[0-9a-f]{64}$')
    AND ("evidence_valid_until" IS NULL OR "evidence_valid_until" >= "evidence_retrieved_on")
  );

ALTER TABLE "claims_exchange_profile_versions"
  ADD CONSTRAINT "claims_exchange_profile_versions_fingerprint_chk" CHECK ("configuration_fingerprint_sha256" ~ '^[0-9a-f]{64}$');

ALTER TABLE "claims_exchange_profile_versions"
  ADD CONSTRAINT "claims_exchange_profile_versions_supersedes_chk" CHECK ("supersedes_version_id" IS NULL OR "supersedes_version_id" <> "id");

-- §6 — one first version per scope and at most one successor per version: the chain is linear.
CREATE UNIQUE INDEX "claims_exchange_profile_versions_chain_key" ON "claims_exchange_profile_versions"("organization_id", "facility_id", "route_type", "environment", "supersedes_version_id") NULLS NOT DISTINCT;

-- §2/§10 — the event's fixed contract, a positive sequence and the exact shape of each event.
ALTER TABLE "claims_exchange_profile_events"
  ADD CONSTRAINT "claims_exchange_profile_events_contract_chk" CHECK ("contract_version" IS NOT NULL AND "contract_version" = 'A9-PROFILE-1');

ALTER TABLE "claims_exchange_profile_events"
  ADD CONSTRAINT "claims_exchange_profile_events_sequence_chk" CHECK ("sequence" IS NOT NULL AND "sequence" >= 1);

ALTER TABLE "claims_exchange_profile_events"
  ADD CONSTRAINT "claims_exchange_profile_events_shape_chk" CHECK (
    ("event_code" = 'REGISTER_PROFILE' AND "prior_event_id" IS NULL AND "decision_code" IS NULL AND "reason_code" IS NULL)
    OR ("event_code" = 'REVIEW_CONFIGURATION' AND "prior_event_id" IS NOT NULL
        AND (("decision_code" = 'APPROVE_INTERNAL_CONFIGURATION' AND "reason_code" IS NULL)
          OR ("decision_code" = 'RETURN_CONFIGURATION' AND "reason_code" IN ('EVIDENCE_INCOMPLETE', 'EVIDENCE_UNVERIFIED', 'EVIDENCE_EXPIRED', 'EVIDENCE_REVOKED', 'CREDENTIAL_OWNER_INVALID', 'ROUTE_SCOPE_MISMATCH', 'REFERENCE_FORMAT_UNSAFE'))))
    OR ("event_code" = 'SUSPEND_CONFIGURATION' AND "prior_event_id" IS NOT NULL AND "decision_code" IS NULL
        AND "reason_code" IN ('EVIDENCE_EXPIRED', 'EVIDENCE_REVOKED', 'CREDENTIAL_CUSTODY_CHANGED', 'SECURITY_CONCERN', 'ROUTE_RETIRED', 'FACILITY_SCOPE_CHANGED'))
  );

-- §10 — one registration, one review and one suspension per version.
CREATE UNIQUE INDEX "claims_exchange_profile_events_one_per_code_key" ON "claims_exchange_profile_events"("profile_version_id", "event_code");

-- §11.2 (second level) — a version is recorded at the database's own time, in the facility's organization, bound to the
-- facility's one route-eligible ACTIVE regulatory profile covering today's UTC date, by the acting user's own membership
-- of that organization granting integrationProfile.register, for a custodian membership of the same organization
-- granting integrationProfile.register, with evidence retrieved by today and valid through today, with the fingerprint
-- recomputed here, and superseding exactly the scope's terminal latest version (nothing for the first). The service
-- checks the same facts first, on rows it has locked; this guard holds them against any direct write. The A1 and A2
-- tables are read here and never written.
CREATE OR REPLACE FUNCTION claims_exchange_profile_versions_insert_guard()
RETURNS TRIGGER AS $$
DECLARE
  on_date date := claims_exchange_profile_evaluation_date();
  facility_org uuid;
  profile RECORD;
  selected uuid[];
  latest_version uuid := NULL;
  latest_terminal boolean := false;
BEGIN
  IF NEW."recorded_at" IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'claims_exchange_profile_time: a version is recorded at the database''s own time'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT f."organization_id" INTO facility_org FROM "facilities" f WHERE f."id" = NEW."facility_id";
  IF NOT FOUND THEN
    RETURN NEW; -- the foreign key reports a missing facility
  END IF;
  IF NEW."organization_id" IS DISTINCT FROM facility_org THEN
    RAISE EXCEPTION 'claims_exchange_profile_coherence: the organization must be the facility''s'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT p."facility_id", p."status", p."effective_from", p."effective_to", p."jurisdiction_code", p."regulatory_authority_code" INTO profile
  FROM "facility_regulatory_profiles" p WHERE p."id" = NEW."facility_regulatory_profile_id";
  IF NOT FOUND OR profile."facility_id" IS DISTINCT FROM NEW."facility_id" THEN
    RAISE EXCEPTION 'claims_exchange_profile_regulatory: the regulatory profile must be the facility''s own'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT claims_exchange_profile_fits_route(NEW."route_type", profile."jurisdiction_code", profile."regulatory_authority_code") THEN
    RAISE EXCEPTION 'claims_exchange_profile_regulatory: the regulatory profile does not fit the route'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT array_agg(s) INTO selected FROM claims_exchange_profile_selection(NEW."facility_id", NEW."route_type", on_date) s;
  IF profile."status" IS DISTINCT FROM 'ACTIVE' OR profile."effective_from" > on_date OR COALESCE(profile."effective_to", on_date) < on_date
     OR COALESCE(array_length(selected, 1), 0) <> 1 OR selected[1] IS DISTINCT FROM NEW."facility_regulatory_profile_id" THEN
    RAISE EXCEPTION 'claims_exchange_profile_regulatory: a version binds the facility''s one route-eligible ACTIVE regulatory profile of today'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "organization_memberships" m
    WHERE m."id" = NEW."recorded_by_membership_id" AND m."organization_id" = NEW."organization_id" AND m."user_id" = NEW."recorded_by_user_id"
  ) OR NOT claims_exchange_profile_grants(NEW."recorded_by_membership_id", 'integrationProfile.register') THEN
    RAISE EXCEPTION 'claims_exchange_profile_member: a version is recorded through the acting user''s own membership granting integrationProfile.register'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "organization_memberships" m WHERE m."id" = NEW."credential_owner_membership_id" AND m."organization_id" = NEW."organization_id"
  ) OR NOT claims_exchange_profile_grants(NEW."credential_owner_membership_id", 'integrationProfile.register') THEN
    RAISE EXCEPTION 'claims_exchange_profile_custody: the custodian must be a same-organization membership granting integrationProfile.register'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."evidence_retrieved_on" > on_date THEN
    RAISE EXCEPTION 'claims_exchange_profile_evidence: evidence cannot be retrieved after today'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."evidence_valid_until" IS NOT NULL AND NEW."evidence_valid_until" < on_date THEN
    RAISE EXCEPTION 'claims_exchange_profile_evidence_expired: the onboarding evidence has expired'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."configuration_fingerprint_sha256" IS DISTINCT FROM encode(sha256(convert_to(claims_exchange_profile_canonical_text(NEW), 'UTF8')), 'hex') THEN
    RAISE EXCEPTION 'claims_exchange_profile_fingerprint: the configuration fingerprint does not match its canonical text'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT e."profile_version_id" INTO latest_version FROM "claims_exchange_profile_events" e
  WHERE e."organization_id" = NEW."organization_id" AND e."facility_id" = NEW."facility_id" AND e."route_type" = NEW."route_type"
    AND e."environment" = NEW."environment" AND e."event_code" = 'REGISTER_PROFILE'
  ORDER BY e."sequence" DESC LIMIT 1;
  IF latest_version IS NULL THEN
    IF NEW."supersedes_version_id" IS NOT NULL THEN
      RAISE EXCEPTION 'claims_exchange_profile_predecessor: the first version of a scope supersedes nothing'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    SELECT EXISTS (
      SELECT 1 FROM "claims_exchange_profile_events" e
      WHERE e."profile_version_id" = latest_version
        AND (e."event_code" = 'SUSPEND_CONFIGURATION' OR (e."event_code" = 'REVIEW_CONFIGURATION' AND e."decision_code" = 'RETURN_CONFIGURATION'))
    ) INTO latest_terminal;
    IF NOT latest_terminal THEN
      RAISE EXCEPTION 'claims_exchange_profile_live: the scope already has a pending or reviewed version'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."supersedes_version_id" IS DISTINCT FROM latest_version THEN
      RAISE EXCEPTION 'claims_exchange_profile_predecessor: a new version supersedes exactly the scope''s latest version'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER claims_exchange_profile_versions_insert_guard_trg
  BEFORE INSERT ON "claims_exchange_profile_versions"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_profile_versions_insert_guard();

-- §10 — at commit, every version has its registration (a version without its REGISTER_PROFILE never persists).
CREATE OR REPLACE FUNCTION claims_exchange_profile_versions_registered_check()
RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "claims_exchange_profile_events" e WHERE e."profile_version_id" = NEW."id" AND e."event_code" = 'REGISTER_PROFILE'
  ) THEN
    RAISE EXCEPTION 'claims_exchange_profile_registration: a version is committed only with its REGISTER_PROFILE event'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER claims_exchange_profile_versions_registered_trg
  AFTER INSERT ON "claims_exchange_profile_versions"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_profile_versions_registered_check();

-- §6–§7, §11.2 (second level) — an event is recorded at the database's own time, as the next number of its scope, by
-- the acting user's own membership of the organization holding the event's permission now, following exactly its
-- version's latest event:
--   REGISTER_PROFILE: the version's first event, by its recorder, and the version supersedes exactly the scope's
--     terminal latest version (nothing for the first);
--   REVIEW_CONFIGURATION: on a pending version that is the scope's latest, by a reviewer independent of the registrant
--     (user and membership); an approval also needs a valid custodian, unexpired evidence with a checksum, a credential
--     reference on a Dubai route, and the bound regulatory profile still the one route-eligible ACTIVE profile of today;
--   SUSPEND_CONFIGURATION: on an approved version that is the scope's latest (no independence requirement).
CREATE OR REPLACE FUNCTION claims_exchange_profile_events_insert_guard()
RETURNS TRIGGER AS $$
DECLARE
  on_date date := claims_exchange_profile_evaluation_date();
  v RECORD;
  profile RECORD;
  selected uuid[];
  last_sequence integer := 0;
  latest_event RECORD;
  registration RECORD;
  scope_latest uuid := NULL;
  scope_latest_terminal boolean := false;
  required_permission text;
BEGIN
  IF NEW."recorded_at" IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'claims_exchange_profile_time: an event is recorded at the database''s own time'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO v FROM "claims_exchange_profile_versions" x WHERE x."id" = NEW."profile_version_id";
  IF NOT FOUND THEN
    RETURN NEW; -- the foreign key reports a missing version
  END IF;

  SELECT COALESCE(max(e."sequence"), 0) INTO last_sequence FROM "claims_exchange_profile_events" e
  WHERE e."organization_id" = NEW."organization_id" AND e."facility_id" = NEW."facility_id" AND e."route_type" = NEW."route_type" AND e."environment" = NEW."environment";
  IF NEW."sequence" IS DISTINCT FROM last_sequence + 1 THEN
    RAISE EXCEPTION 'claims_exchange_profile_sequence: an event is the next number of its scope'
      USING ERRCODE = 'check_violation';
  END IF;

  required_permission := CASE NEW."event_code"
    WHEN 'REGISTER_PROFILE' THEN 'integrationProfile.register'
    WHEN 'REVIEW_CONFIGURATION' THEN 'integrationProfile.review'
    WHEN 'SUSPEND_CONFIGURATION' THEN 'integrationProfile.suspend'
  END;
  IF required_permission IS NULL OR NOT EXISTS (
    SELECT 1 FROM "organization_memberships" m
    WHERE m."id" = NEW."actor_membership_id" AND m."organization_id" = NEW."organization_id" AND m."user_id" = NEW."actor_user_id"
  ) OR NOT claims_exchange_profile_grants(NEW."actor_membership_id", required_permission) THEN
    RAISE EXCEPTION 'claims_exchange_profile_member: an event is recorded through the acting user''s own membership holding the event''s permission'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT e."profile_version_id" INTO scope_latest FROM "claims_exchange_profile_events" e
  WHERE e."organization_id" = NEW."organization_id" AND e."facility_id" = NEW."facility_id" AND e."route_type" = NEW."route_type"
    AND e."environment" = NEW."environment" AND e."event_code" = 'REGISTER_PROFILE'
  ORDER BY e."sequence" DESC LIMIT 1;
  SELECT e."id", e."event_code", e."decision_code" INTO latest_event FROM "claims_exchange_profile_events" e
  WHERE e."profile_version_id" = NEW."profile_version_id" ORDER BY e."sequence" DESC LIMIT 1;

  IF NEW."event_code" = 'REGISTER_PROFILE' THEN
    IF latest_event."id" IS NOT NULL THEN
      RAISE EXCEPTION 'claims_exchange_profile_transition: a version is registered once'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."actor_user_id" IS DISTINCT FROM v."recorded_by_user_id" OR NEW."actor_membership_id" IS DISTINCT FROM v."recorded_by_membership_id" THEN
      RAISE EXCEPTION 'claims_exchange_profile_member: a version is registered by its recorder'
        USING ERRCODE = 'check_violation';
    END IF;
    IF scope_latest IS NULL THEN
      IF v."supersedes_version_id" IS NOT NULL THEN
        RAISE EXCEPTION 'claims_exchange_profile_predecessor: the first version of a scope supersedes nothing'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSE
      SELECT EXISTS (
        SELECT 1 FROM "claims_exchange_profile_events" e
        WHERE e."profile_version_id" = scope_latest
          AND (e."event_code" = 'SUSPEND_CONFIGURATION' OR (e."event_code" = 'REVIEW_CONFIGURATION' AND e."decision_code" = 'RETURN_CONFIGURATION'))
      ) INTO scope_latest_terminal;
      IF NOT scope_latest_terminal THEN
        RAISE EXCEPTION 'claims_exchange_profile_live: the scope already has a pending or reviewed version'
          USING ERRCODE = 'check_violation';
      END IF;
      IF v."supersedes_version_id" IS DISTINCT FROM scope_latest THEN
        RAISE EXCEPTION 'claims_exchange_profile_predecessor: a new version supersedes exactly the scope''s latest version'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- REVIEW and SUSPEND: on the scope's latest version, following its latest event exactly.
  IF scope_latest IS DISTINCT FROM NEW."profile_version_id" OR latest_event."id" IS NULL THEN
    RAISE EXCEPTION 'claims_exchange_profile_transition: an event acts only on the scope''s latest registered version'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."prior_event_id" IS DISTINCT FROM latest_event."id" THEN
    RAISE EXCEPTION 'claims_exchange_profile_stale: an event follows exactly its version''s latest event'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."event_code" = 'REVIEW_CONFIGURATION' THEN
    IF latest_event."event_code" IS DISTINCT FROM 'REGISTER_PROFILE' THEN
      RAISE EXCEPTION 'claims_exchange_profile_transition: only a pending version is reviewed'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT e."actor_user_id", e."actor_membership_id" INTO registration FROM "claims_exchange_profile_events" e
    WHERE e."profile_version_id" = NEW."profile_version_id" AND e."event_code" = 'REGISTER_PROFILE';
    IF NEW."actor_user_id" = registration."actor_user_id" OR NEW."actor_membership_id" = registration."actor_membership_id" THEN
      RAISE EXCEPTION 'claims_exchange_profile_independence: a version is never reviewed by its registrant'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."decision_code" = 'APPROVE_INTERNAL_CONFIGURATION' THEN
      IF NOT EXISTS (
        SELECT 1 FROM "organization_memberships" m WHERE m."id" = v."credential_owner_membership_id" AND m."organization_id" = v."organization_id"
      ) OR NOT claims_exchange_profile_grants(v."credential_owner_membership_id", 'integrationProfile.register') THEN
        RAISE EXCEPTION 'claims_exchange_profile_custody: an approval needs a valid custodian'
          USING ERRCODE = 'check_violation';
      END IF;
      IF v."evidence_valid_until" IS NOT NULL AND v."evidence_valid_until" < on_date THEN
        RAISE EXCEPTION 'claims_exchange_profile_evidence_expired: an approval needs unexpired evidence'
          USING ERRCODE = 'check_violation';
      END IF;
      IF v."evidence_checksum_sha256" IS NULL THEN
        RAISE EXCEPTION 'claims_exchange_profile_evidence_unverified: an approval needs the evidence checksum'
          USING ERRCODE = 'check_violation';
      END IF;
      IF v."route_type" = 'DUBAI_DHPO_ECLAIMLINK' AND v."credential_secret_reference" IS NULL THEN
        RAISE EXCEPTION 'claims_exchange_profile_credential_missing: a Dubai route is approved only with a credential reference'
          USING ERRCODE = 'check_violation';
      END IF;
      SELECT p."status", p."effective_from", p."effective_to", p."jurisdiction_code", p."regulatory_authority_code" INTO profile
      FROM "facility_regulatory_profiles" p WHERE p."id" = v."facility_regulatory_profile_id";
      SELECT array_agg(s) INTO selected FROM claims_exchange_profile_selection(v."facility_id", v."route_type", on_date) s;
      IF profile."status" IS DISTINCT FROM 'ACTIVE' OR profile."effective_from" > on_date OR COALESCE(profile."effective_to", on_date) < on_date
         OR NOT claims_exchange_profile_fits_route(v."route_type", profile."jurisdiction_code", profile."regulatory_authority_code")
         OR COALESCE(array_length(selected, 1), 0) <> 1 OR selected[1] IS DISTINCT FROM v."facility_regulatory_profile_id" THEN
        RAISE EXCEPTION 'claims_exchange_profile_regulatory: an approval needs the bound profile to be today''s one route-eligible ACTIVE profile'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- SUSPEND_CONFIGURATION
  IF latest_event."event_code" IS DISTINCT FROM 'REVIEW_CONFIGURATION' OR latest_event."decision_code" IS DISTINCT FROM 'APPROVE_INTERNAL_CONFIGURATION' THEN
    RAISE EXCEPTION 'claims_exchange_profile_transition: only a reviewed version is suspended'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER claims_exchange_profile_events_insert_guard_trg
  BEFORE INSERT ON "claims_exchange_profile_events"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_profile_events_insert_guard();

-- §10 — versions and events are history: never updated (not even a no-op update), never deleted and never wiped in
-- bulk (a TRUNCATE ... CASCADE included).
CREATE OR REPLACE FUNCTION claims_exchange_profile_append_only()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER claims_exchange_profile_versions_append_only_trg
  BEFORE UPDATE OR DELETE ON "claims_exchange_profile_versions"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_profile_append_only();

CREATE TRIGGER claims_exchange_profile_versions_no_truncate_trg
  BEFORE TRUNCATE ON "claims_exchange_profile_versions"
  FOR EACH STATEMENT EXECUTE FUNCTION claims_exchange_profile_append_only();

CREATE TRIGGER claims_exchange_profile_events_append_only_trg
  BEFORE UPDATE OR DELETE ON "claims_exchange_profile_events"
  FOR EACH ROW EXECUTE FUNCTION claims_exchange_profile_append_only();

CREATE TRIGGER claims_exchange_profile_events_no_truncate_trg
  BEFORE TRUNCATE ON "claims_exchange_profile_events"
  FOR EACH STATEMENT EXECUTE FUNCTION claims_exchange_profile_append_only();

-- There is deliberately no status, current, latest, usability, credential validity, connectivity, conformance or
-- transmission column, no secret value, hash of a reference, payload or PHI, no queue, outbox, inbox or worker table,
-- and no new column on any A1–A8 or CRG table.
