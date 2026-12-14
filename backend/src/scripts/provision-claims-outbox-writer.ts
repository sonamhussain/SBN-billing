import pg from 'pg'

// A9.5 Q22 — provisioning and verification of the outbox writer login, run by the database administrator or the
// deployment process, never by the application and never by the A9.5 migration.
//
//   node --env-file=.env src/scripts/provision-claims-outbox-writer.ts provision
//     Before the migration (and again after it, which is harmless). As the administrator connection, idempotently:
//     creates or re-asserts the login sbn_claims_outbox_writer (LOGIN, NOINHERIT, no SUPERUSER, CREATEROLE, CREATEDB,
//     REPLICATION or BYPASSRLS) with the password of CLAIMS_OUTBOX_DATABASE_URL; removes every membership in it and
//     every membership it holds, so no other login can SET ROLE to it (Q21); grants CONNECT and schema USAGE; once the
//     A9.5 tables exist and the application login does not own them, grants that login SELECT on them (reads only).
//
//   node --env-file=.env src/scripts/provision-claims-outbox-writer.ts verify [--allow-superuser-app-login]
//     After the migration. Changes nothing. Verifies the migration is applied; ownership; the writer's attributes and
//     memberships; its privileges (INSERT only on the two outbox tables and the journal, no UPDATE, DELETE or TRUNCATE
//     anywhere); role assumption under the real credentials (the writer logs in as itself and cannot SET ROLE to the
//     application login; the application login cannot SET ROLE to the writer); and trigger enforcement (every A9.5
//     trigger present and enabled, and an insert by the writer still refused by the guards). Exits 1 on any failure.
//     An application login that is a superuser can assume any role, so it FAILS unless --allow-superuser-app-login is
//     given; that flag exists only for development and CI, where the application login is the database superuser
//     (residual R-A95-1, disclosed in the register).
//
// Connections: the administrator is PROVISIONING_DATABASE_URL when set, otherwise DATABASE_URL (in development and CI
// the application login is the cluster administrator). The writer is CLAIMS_OUTBOX_DATABASE_URL. No password, URL or
// secret is ever printed; a refusal is reported by its SQLSTATE and message only.

const WRITER = 'sbn_claims_outbox_writer'
const TABLES = ['claims_exchange_outbox_intents', 'claims_exchange_outbox_events']
const WRITER_INSERT_TABLES = [...TABLES, 'audit_events'].sort()
const LOCK_FUNCTION = 'claims_exchange_outbox_lock_row'
const MIGRATION = '20261213090000_a9_5_claims_exchange_outbox'
const TRIGGERS = [
  'claims_exchange_outbox_intents_0_write_boundary_trg',
  'claims_exchange_outbox_intents_insert_guard_trg',
  'claims_exchange_outbox_intents_registered_trg',
  'claims_exchange_outbox_intents_append_only_trg',
  'claims_exchange_outbox_intents_no_truncate_trg',
  'claims_exchange_outbox_events_0_write_boundary_trg',
  'claims_exchange_outbox_events_insert_guard_trg',
  'claims_exchange_outbox_events_append_only_trg',
  'claims_exchange_outbox_events_no_truncate_trg',
]

const fail = (message: string): never => {
  console.error(`[outbox-writer] FAILED: ${message}`)
  process.exit(1)
}
const refusal = (error: unknown) => {
  const e = error as { code?: string; message?: string }
  return `${e?.code ?? 'ERROR'} ${String(e?.message ?? error).split('\n')[0]}`
}

const adminUrl = process.env.PROVISIONING_DATABASE_URL ?? process.env.DATABASE_URL
const appUrl = process.env.DATABASE_URL
const writerUrl = process.env.CLAIMS_OUTBOX_DATABASE_URL
if (!adminUrl || !appUrl) fail('DATABASE_URL (and optionally PROVISIONING_DATABASE_URL) is required')
if (!writerUrl) fail('CLAIMS_OUTBOX_DATABASE_URL is required: the writer login and its password are taken from it')
const writer = new URL(writerUrl as string)
const app = new URL(appUrl as string)
if (decodeURIComponent(writer.username) !== WRITER) fail(`CLAIMS_OUTBOX_DATABASE_URL must log in as ${WRITER}`)
if (!writer.password) fail('CLAIMS_OUTBOX_DATABASE_URL carries no password')
if (writer.pathname !== app.pathname) fail('CLAIMS_OUTBOX_DATABASE_URL must name the same database as DATABASE_URL')
const appLogin = decodeURIComponent(app.username)
if (appLogin === WRITER) fail('the application login must not be the writer login')

const connect = async (url: string) => {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  return client
}

async function provision() {
  const admin = await connect(adminUrl as string)
  try {
    const [me] = (await admin.query(`SELECT current_user AS name, rolsuper OR rolcreaterole AS can FROM pg_roles WHERE rolname = current_user`)).rows
    if (!me?.can) fail(`the administrator connection (${me?.name}) cannot create or alter roles; provisioning needs a database administrator`)
    await admin.query('BEGIN')
    const exists = (await admin.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [WRITER])).rowCount === 1
    const attributes = 'LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
    const [statement] = (await admin.query(`SELECT format('${exists ? 'ALTER' : 'CREATE'} ROLE %I ${attributes} PASSWORD %L', $1::text, $2::text) AS sql`, [WRITER, decodeURIComponent(writer.password)])).rows
    await admin.query(statement.sql)
    // Q21 — nobody may be a member of the writer, and the writer is a member of nobody.
    const memberships = (
      await admin.query(
        `SELECT r.rolname AS role, m.rolname AS member, g.rolname AS grantor FROM pg_auth_members a
           JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles m ON m.oid = a.member JOIN pg_roles g ON g.oid = a.grantor
          WHERE r.rolname = $1 OR m.rolname = $1`,
        [WRITER],
      )
    ).rows
    for (const row of memberships) {
      const [revoke] = (await admin.query(`SELECT format('REVOKE %I FROM %I GRANTED BY %I CASCADE', $1::text, $2::text, $3::text) AS sql`, [row.role, row.member, row.grantor])).rows
      await admin.query(revoke.sql)
    }
    const [database] = (await admin.query(`SELECT current_database() AS name`)).rows
    await admin.query((await admin.query(`SELECT format('GRANT CONNECT ON DATABASE %I TO %I', $1::text, $2::text) AS sql`, [database.name, WRITER])).rows[0].sql)
    await admin.query((await admin.query(`SELECT format('GRANT USAGE ON SCHEMA public TO %I', $1::text) AS sql`, [WRITER])).rows[0].sql)
    // After the migration: the application login reads the two tables (GET routes) when it does not own them.
    const owners = (await admin.query(`SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1::text[])`, [TABLES])).rows
    let appRead = 'the A9.5 tables do not exist yet (run provision again after the migration)'
    if (owners.length === TABLES.length) {
      if (owners.every((o) => o.tableowner === appLogin)) appRead = `the application login ${appLogin} owns the A9.5 tables`
      else {
        for (const table of TABLES) await admin.query((await admin.query(`SELECT format('GRANT SELECT ON %I TO %I', $1::text, $2::text) AS sql`, [table, appLogin])).rows[0].sql)
        appRead = `the application login ${appLogin} was granted SELECT on the A9.5 tables`
      }
    }
    await admin.query('COMMIT')
    console.log(`[outbox-writer] provisioned ${WRITER}: ${exists ? 're-asserted' : 'created'} as ${attributes}; ${memberships.length} membership(s) removed; CONNECT and schema USAGE granted; ${appRead}`)
  } catch (error) {
    await admin.query('ROLLBACK').catch(() => undefined)
    fail(`provisioning refused: ${refusal(error)}`)
  } finally {
    await admin.end()
  }
}

async function verify(allowSuperuserApp: boolean) {
  const results: { name: string; ok: boolean; detail: string }[] = []
  const check = (name: string, ok: boolean, detail: string) => results.push({ name, ok, detail })
  const admin = await connect(adminUrl as string)
  try {
    const applied = (await admin.query(`SELECT finished_at IS NOT NULL AND rolled_back_at IS NULL AS ok FROM _prisma_migrations WHERE migration_name = $1`, [MIGRATION])).rows
    check('migration applied', applied.some((r) => r.ok), `${MIGRATION}: ${applied.length} row(s), ${applied.filter((r) => r.ok).length} finished and not rolled back`)

    const owners = (await admin.query(`SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1::text[])`, [TABLES])).rows
    const [fn] = (await admin.query(`SELECT pg_get_userbyid(proowner) AS owner, prosecdef FROM pg_proc WHERE proname = $1`, [LOCK_FUNCTION])).rows
    const writerOwns = (await admin.query(`SELECT count(*)::int AS n FROM pg_class WHERE relowner = (SELECT oid FROM pg_roles WHERE rolname = $1)`, [WRITER])).rows[0].n
    const tableOwner = owners[0]?.tableowner
    check(
      'ownership',
      owners.length === 2 && owners.every((o) => o.tableowner === tableOwner && o.tableowner !== WRITER) && fn?.owner === tableOwner && fn?.prosecdef === true && writerOwns === 0,
      `both tables and ${LOCK_FUNCTION} (SECURITY DEFINER) owned by the migration owner ${tableOwner}; the writer owns ${writerOwns} relation(s)`,
    )

    const [role] = (await admin.query(`SELECT * FROM pg_roles WHERE rolname = $1`, [WRITER])).rows
    const members = (await admin.query(`SELECT count(*)::int AS n FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.roleid OR r.oid = a.member WHERE r.rolname = $1`, [WRITER])).rows[0].n
    check(
      'writer attributes and memberships',
      !!role && role.rolcanlogin && !role.rolinherit && !role.rolsuper && !role.rolcreaterole && !role.rolcreatedb && !role.rolreplication && !role.rolbypassrls && members === 0,
      role ? `LOGIN ${role.rolcanlogin}, INHERIT ${role.rolinherit}, SUPERUSER ${role.rolsuper}, CREATEROLE ${role.rolcreaterole}, CREATEDB ${role.rolcreatedb}, REPLICATION ${role.rolreplication}, BYPASSRLS ${role.rolbypassrls}; ${members} membership(s) in or of it` : 'the writer login does not exist',
    )

    const privileges = (
      await admin.query(
        `SELECT c.relname AS name, has_table_privilege($1, c.oid, 'INSERT') AS ins, has_table_privilege($1, c.oid, 'UPDATE') AS upd,
                has_table_privilege($1, c.oid, 'DELETE') AS del, has_table_privilege($1, c.oid, 'TRUNCATE') AS trunc
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`,
        [WRITER],
      )
    ).rows
    const inserts = privileges.filter((p) => p.ins).map((p) => p.name).sort()
    const mutations = privileges.filter((p) => p.upd || p.del || p.trunc).map((p) => p.name)
    check('writer privileges', JSON.stringify(inserts) === JSON.stringify(WRITER_INSERT_TABLES) && mutations.length === 0, `INSERT on ${inserts.join(', ')}; UPDATE/DELETE/TRUNCATE on ${mutations.length} table(s)`)

    const [appRole] = (await admin.query(`SELECT rolsuper FROM pg_roles WHERE rolname = $1`, [appLogin])).rows
    const writerConnection = await connect(writerUrl as string)
    try {
      const [who] = (await writerConnection.query(`SELECT current_user AS cu, session_user AS su`)).rows
      let setApp = ''
      try {
        await writerConnection.query('BEGIN')
        await writerConnection.query((await writerConnection.query(`SELECT format('SET LOCAL ROLE %I', $1::text) AS sql`, [appLogin])).rows[0].sql)
        setApp = 'ACCEPTED'
      } catch (error) {
        setApp = refusal(error)
      } finally {
        await writerConnection.query('ROLLBACK').catch(() => undefined)
      }
      let ownerWrite = ''
      try {
        await writerConnection.query('BEGIN')
        await writerConnection.query(`UPDATE claims SET created_at = created_at WHERE false`)
        ownerWrite = 'ACCEPTED'
      } catch (error) {
        ownerWrite = refusal(error)
      } finally {
        await writerConnection.query('ROLLBACK').catch(() => undefined)
      }
      // An intent the writer itself may insert by privilege, but stamped with a time other than the database's own: the
      // intent insert guard must refuse it (a trigger refusal, raised before any foreign key is checked).
      let guarded = ''
      let guardedBy = ''
      try {
        await writerConnection.query('BEGIN')
        await writerConnection.query(
          `INSERT INTO claims_exchange_outbox_intents (id, organization_id, facility_id, facility_regulatory_profile_id, claim_id, submission_id, intent_kind, route_type, environment,
             submission_contract, payload_schema, payload_sha256, manifest_sha256, package_seal_sha256, release_event_id, release_last_sequence, correction_lineage_digest,
             recorded_by_user_id, recorded_by_membership_id, contract_version, recorded_at)
           VALUES (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'CLAIM_SUBMISSION', 'CONTROLLED_SYNTHETIC', 'SYNTHETIC',
             'A6-SUBMISSION-1', 'A6-PAYLOAD-1', repeat('a', 64), repeat('a', 64), repeat('a', 64), gen_random_uuid(), 1, repeat('a', 64),
             gen_random_uuid(), gen_random_uuid(), 'A9-OUTBOX-INTENT-1', now() - interval '1 day')`,
        )
        guarded = 'ACCEPTED'
      } catch (error) {
        guarded = refusal(error)
        guardedBy = String((error as { where?: string })?.where ?? '')
      } finally {
        await writerConnection.query('ROLLBACK').catch(() => undefined)
      }
      check(
        'role assumption by the writer',
        who.cu === WRITER && who.su === WRITER && setApp.startsWith('42501') && ownerWrite.startsWith('42501'),
        `the writer logs in as ${who.su} (current_user ${who.cu}); SET ROLE ${appLogin}: ${setApp}; an UPDATE on claims: ${ownerWrite}`,
      )
      const triggers = (await admin.query(`SELECT tgname, tgenabled FROM pg_trigger WHERE tgname = ANY($1::text[])`, [TRIGGERS])).rows
      check(
        'trigger enforcement',
        triggers.length === TRIGGERS.length && triggers.every((t) => t.tgenabled === 'O') && guarded.startsWith('23514 claims_exchange_outbox_time') && /claims_exchange_outbox_intents_insert_guard/.test(guardedBy),
        `${triggers.length} of ${TRIGGERS.length} A9.5 triggers present, ${triggers.filter((t) => t.tgenabled === 'O').length} enabled; an intent the writer inserts with a back-dated time: ${guarded} (raised by ${guardedBy.split('\n')[0] || 'no trigger'})`,
      )
    } finally {
      await writerConnection.end()
    }

    const appConnection = await connect(appUrl as string)
    try {
      let setWriter = ''
      try {
        await appConnection.query('BEGIN')
        await appConnection.query(`SET LOCAL ROLE ${WRITER}`)
        setWriter = 'ACCEPTED'
      } catch (error) {
        setWriter = refusal(error)
      } finally {
        await appConnection.query('ROLLBACK').catch(() => undefined)
      }
      const superuser = appRole?.rolsuper === true
      check(
        'role assumption by the application login',
        superuser ? allowSuperuserApp : setWriter.startsWith('42501'),
        superuser
          ? `the application login ${appLogin} is a SUPERUSER and can assume any role (SET ROLE ${WRITER}: ${setWriter}) — ${allowSuperuserApp ? 'accepted for development/CI only by --allow-superuser-app-login (residual R-A95-1)' : 'not acceptable for a deployment'}`
          : `the application login ${appLogin} (not a superuser, not a member): SET ROLE ${WRITER}: ${setWriter}`,
      )
    } finally {
      await appConnection.end()
    }
  } finally {
    await admin.end()
  }
  for (const r of results) console.log(`[outbox-writer] ${r.ok ? 'PASS' : 'FAIL'} ${r.name}: ${r.detail}`)
  const failed = results.filter((r) => !r.ok).length
  console.log(`[outbox-writer] verify: ${results.length - failed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

const [mode, ...flags] = process.argv.slice(2)
if (mode === 'provision') await provision()
else if (mode === 'verify') await verify(flags.includes('--allow-superuser-app-login'))
else fail('usage: provision-claims-outbox-writer.ts provision | verify [--allow-superuser-app-login]')
