# Regression tooling (CI and local)

This folder is test tooling only. No product code imports it, and it changes no product contract, migration or record.

## What it does
The SBN harnesses form a nested chain: each suite runs its predecessor through `npm run test:<previous>`, down to A1. Without help, the ~56 suites run about 328 times per top-level run, and every build and database gate repeats each time.

`memo-npm.mjs`, behind the `npm` shim on PATH (`shim/npm.cmd` on Windows, `shim/npm` on Linux), memoizes the chain:

- The **first** call of a nested suite (`npm run test:*`) or a deterministic gate (`test:unit`, `typecheck`, `build`, `lint`, `db:validate`, `db:generate`, `db:status`, `db:verify:replay`) **runs for real**, in the same order and inside its parent's run window. Its exact stdout, stderr and exit status are saved.
- A **repeated identical call** (same arguments, directory, TZ, LANG, LC_ALL and git HEAD) returns that saved real output.
- **No individual test is ever replayed.** API calls, SQL, docker (database stop/start) and git always run for real.
- Crashed or abnormal results (exit status other than 0 or 1) are never saved. A replayed `test:unit` takes at least 11 s, as a real one does, so pg-pool's 10 s idle timeout behaves as in an unmemoized run.
- The shim removes exact duplicate PATH entries before npm starts. Windows `cmd` cannot find programs once PATH passes 8,191 characters.
- Every call is written to `manifest.tsv` as REAL, REPLAYED, PASS-THROUGH or REAL-ABNORMAL, with the SHA-256 of its output.
- `SBN_MEMO_MODE=record` disables replay completely (every call runs, every output is saved), for verification.

The equivalence of this method with the unmemoized chain was verified for A8.10 (PR #110): **8,722 per-test verdicts identical, 0 different**.

## GitHub Actions (`.github/workflows/regression.yml`)
- **Runs:**
  - by hand ("Run workflow": choose a branch and a top-level suite);
  - on every pull request to `main` from this repository (the suite comes from `pr-suite.txt`; a module PR updates that file to its own suite).
- **Runner:** Linux, Node 24.19.0, and Postgres 18.6 in Docker under the same container name, `sbn-billing-db-1`. The database is restored from the encrypted snapshot `ci-db.dump.enc`.
- **Two independent acceptance runs + a comparison** (A9.1 packet v3 §13). Each workflow run has three jobs:
  - `regression (run 1)` and `regression (run 2)`: the same suite at the same HEAD, each on its own fresh runner, its own database restored from the snapshot, and its own **empty** memo folder. Neither job can see the other's memo. Each fails on its own if its suite fails.
  - `compare`: runs after both (even when one failed), downloads both evidence artifacts and runs `ci-compare.mjs`. It fails unless every assertion holds and both runs are complete:

    | | Assertion |
    |---|---|
    | E1 | each run's evidence is complete and every file matches its `SHA256SUMS.txt` entry (no mismatched, missing or unlisted file) |
    | E2 | both runs ran at the same exact HEAD (on a pull request: the PR's head commit) |
    | E3 | both runs started with an empty memo folder; no saved output comes from another HEAD |
    | E4 | the top-level suite printed its summary, and each of its checks exactly once |
    | E5 | the top-level suite was executed directly, never replayed |
    | E6 | every REPLAYED call has an earlier REAL call with the same command, folder and output SHA-256 |
    | E7 | every saved real output still matches its recorded SHA-256 |
    | E8 | per-test verdicts are identical between the runs: the top level and every nested suite that ran for real |

    A suite that fails in both runs the same way still passes E8 (E8 compares, it does not judge); the regression jobs judge, and the report's last line, `ACCEPTANCE`, says whether both finished runs are complete: every check of the suite PASS in each. Verified evidence of an incomplete run is therefore never an acceptance. A flake in one run shows in E8 as the differences it caused.
- **Results:**
  - a summary table on the run page for each run (result, FAIL lines, memo counts, nested checkpoints) and the comparison report;
  - one evidence artifact per run, `regression-<run id>-<attempt>-run<N>`, kept for 90 days:
    - `run-identity.txt` (run, suite, target, HEAD, runner, job, snapshot SHA-256, memo entries at start, start/finish time, exit);
    - `regression.log`, `server.log`, `resources.log`, `kernel-oom.log`, `backend-logs/`;
    - `memo/` (manifest and every saved real output);
    - `SHA256SUMS.txt` over all of the above;
  - the comparison artifact, `regression-<run id>-<attempt>-compare` (`compare-report.md`).
- **Checking evidence by hand:** download both run artifacts, unzip each into its own folder, then
  `node tools/regression/ci-compare.mjs <run1 folder> <run2 folder> [expected HEAD]`.
- **Runner memory:** the deepest nested chain keeps about 40–50 node processes alive at once, close to the runner's 16 GB. One trial lost the whole runner (and with it every log). The "Runner guard" step therefore:
  - adds up to 16 GB of swap;
  - shields the runner's own processes from the kernel's OOM killer, so a shortage fails a test visibly instead of losing the job.
  
  Measured on the A8.10 suite (run 47134686259): lowest available memory 509 MB of 16 GB, about 15 minutes in, with 1 GB of swap used at the peak.

  The artifact also has `resources.log` (memory, swap, load and node processes every 30 s) and `kernel-oom.log`.
- **Secrets** (Settings → Secrets and variables → Actions). They are never committed and never uploaded:
  - `SBN_BACKEND_ENV`: the full content of `backend/.env`
  - `SBN_CI_SNAPSHOT_KEY`: the passphrase of `ci-db.dump.enc`
- **The repository is public:** logs and artifacts are visible to everyone, so only synthetic data is ever used.

## The CI database snapshot (`ci-db.dump.enc`)
A fresh database holding only the fixed-id synthetic baseline the harnesses need, encrypted with AES-256 (PBKDF2, 200,000 iterations). Rebuild it after a migration that the baseline depends on.

1. In the `sbn-billing-db-1` container, create an empty `sbn_billing_ci` (UTF8, `en_US.utf8`, template0).
2. With `DATABASE_URL` pointing at `sbn_billing_ci` (a shell value overrides `.env`; `.env` itself does not change), run from `backend/`:
   - `npm run db:migrate:deploy`, **from an LF checkout** (`git -c core.autocrlf=false clone …`). Prisma records each migration's checksum from the file's bytes, and CI checks out the committed LF files. A Windows working copy (CRLF, sometimes mixed) would record checksums that CI can never match.
   - `node --env-file=.env ../tools/regression/ci-baseline.mts base`
   - `AUTHZ_DEV_BOOTSTRAP=true node --env-file=.env src/scripts/bootstrap-authz-dev.ts`
   - `node --env-file=.env ../tools/regression/ci-baseline.mts viewer`
3. Check: `test:a1:integration` gives 27/28 on Windows (T25 is the Windows SIGTERM limitation) and `test:a2:integration` gives 36/36.
4. Warm-up: run `test:a5:validation-foundation` twice (the first run lacks cross-tenant data), with a server whose `DATABASE_URL` also points at `sbn_billing_ci`.
5. Dump inside the container (`pg_dump -Fc -d sbn_billing_ci`), copy it out, then encrypt it:
   `openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -in ci-db.dump -out ci-db.dump.enc -pass env:SBN_CI_SNAPSHOT_KEY`
6. Delete the unencrypted dump. Commit only `ci-db.dump.enc`.
