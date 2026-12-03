// SBN memoized regression shim (regression tooling, not product code). See tools/regression/README.md.
//
// `shim/npm.cmd` (Windows) or `shim/npm` (Linux, CI) sits first on the harness's PATH. Every harness runs its nested
// suites and its build/database gates as `npm run <script>` through the shell, so each such call reaches the shim,
// which asks this file what to do.
//
// Rule: the FIRST call of a nested suite (`npm run test:*`) or of a deterministic gate (typecheck, build, lint,
// db:validate, db:generate, db:status, db:verify:replay) runs for real, through the real npm, and its exact stdout,
// stderr and exit status are saved. A LATER call of the identical command (same arguments, same directory, same
// TZ/LANG/LC_ALL) at the same git HEAD returns that saved real result instead of running it again.
// Everything else passes straight through to the real npm. Every call is written to manifest.tsv as REAL, REPLAYED,
// PASS-THROUGH or REAL-ABNORMAL, with the SHA-256 of the output.
//
// Memory: this node process is SHORT-LIVED. It decides and exits; while a real suite runs, only npm.cmd's cmd.exe waits
// (the same process shape as a plain nested run). A result that ended abnormally (a crash, an out-of-memory abort, any
// exit status other than 0 or 1) is passed on but never saved, so it is never replayed.
//
// PATH: on Windows, cmd.exe cannot find ANY program once PATH exceeds 8191 characters, and every nested `npm run`
// prepends the same ~322 characters (node_modules\.bin of each parent folder and node-gyp-bin). A deep chain passes
// that limit. Before npm starts, the decision therefore carries PATH with repeated entries removed, keeping the FIRST
// occurrence of each, so the search order (and so which program is found) is unchanged; only exact duplicates go.
//
// Modes: begin <token> <npm args...>  -> writes the decision to <os temp dir>/sbn-memo-<token>.txt
//        end <base> <exit status>     -> saves a real result and prints it
//        pass <exit status> <npm args...> -> records a pass-through call
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const [mode, ...rest] = process.argv.slice(2)
const memoDir = process.env.SBN_MEMO_DIR
// npm's own entry point: next to node.exe on Windows, under ../lib/node_modules on Linux and macOS.
const npmCliCandidates = [
  process.env.SBN_MEMO_NPM_CLI,
  path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
].filter(Boolean)
const npmCli = npmCliCandidates.find((candidate) => existsSync(candidate)) ?? npmCliCandidates[0]
const GATES = new Set(['typecheck', 'build', 'lint', 'db:validate', 'db:generate', 'db:status', 'db:verify:replay'])
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const now = () => new Date().toISOString()
const dedupedPath = () => {
  const seen = new Set()
  const kept = []
  const windows = process.platform === 'win32'
  for (const entry of (process.env.Path ?? process.env.PATH ?? '').split(path.delimiter)) {
    const trimmed = entry.trim().replace(/[\\/]+$/, '')
    const key = windows ? trimmed.toLowerCase() : trimmed
    if (!key || seen.has(key)) continue
    seen.add(key)
    kept.push(entry)
  }
  return kept.join(path.delimiter)
}
const signed = (status) => (status > 2147483647 ? status - 4294967296 : status)
const log = (kind, status, digest, ms, cwd, args) =>
  appendFileSync(path.join(memoDir, 'manifest.tsv'), [now(), kind, status, digest.slice(0, 16), ms, cwd, args.join(' ')].join('\t') + '\n')
const writeAll = (fd, text) => {
  const buffer = Buffer.from(text ?? '', 'utf8')
  let offset = 0
  while (offset < buffer.length) offset += writeSync(fd, buffer, offset, buffer.length - offset)
}

if (mode === 'begin') {
  const [token, ...args] = rest
  const decide = (line) => writeFileSync(path.join(os.tmpdir(), `sbn-memo-${token}.txt`), line + (process.platform === 'win32' ? '\r\n' : '\n'))
  const script = args[0] === 'run' ? args[1] : undefined
  const memoizable = Boolean(memoDir) && Boolean(script) && (script.startsWith('test:') || GATES.has(script)) && script !== process.env.SBN_MEMO_TOP
  if (!memoizable) {
    decide(`PASS|${npmCli}|-|${dedupedPath()}`)
    process.exit(0)
  }
  const head = (spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout ?? '').trim()
  const expectedHead = readFileSync(path.join(memoDir, 'head.txt'), 'utf8').trim()
  if (!head || head !== expectedHead) {
    writeAll(2, `[memo-npm] REFUSED: HEAD ${head || '(none)'} is not the run's HEAD ${expectedHead}\n`)
    process.exit(97)
  }
  const key = JSON.stringify({ args, cwd: process.cwd().toLowerCase(), TZ: process.env.TZ ?? '', LANG: process.env.LANG ?? '', LC_ALL: process.env.LC_ALL ?? '', head })
  // Record mode (verification, v5): SBN_MEMO_MODE=record never replays anything. Every call runs for real, exactly as
  // in a plain nested run, and each execution's output is saved under its own numbered name so that every repeat
  // can be compared with the output a memoized run replayed. Without SBN_MEMO_MODE the behaviour is v4's, unchanged.
  const record = process.env.SBN_MEMO_MODE === 'record'
  let base = path.join(memoDir, sha256(key).slice(0, 24))
  if (record) {
    let n = 1
    while (existsSync(`${base}-${n}.json`) || existsSync(`${base}-${n}.start`)) n += 1
    base = `${base}-${n}`
  }
  if (!record && existsSync(`${base}.json`)) {
    const saved = JSON.parse(readFileSync(`${base}.json`, 'utf8'))
    // Timing (v4): a harness's pg pool closes a connection idle for 10 s (pg-pool's default), but only while the
    // harness waits. A real unit-test gate takes 10 s or more, and suites run it right before their nested chain;
    // an older suite (A5.1) then queries the database straight after that chain, which restarts the database. With an
    // instant replay the idle connection was never closed, died in the restart, and crashed A5.1. So a replayed unit
    // test gate takes at least 11 s, as a real one does; its result is unchanged.
    const hold = args[1] === 'test:unit' ? 11000 : 0
    if (hold) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, hold)
    writeAll(1, saved.stdout)
    writeAll(2, saved.stderr)
    log('REPLAYED', saved.status, saved.digest, hold, process.cwd(), args)
    decide(`REPLAYED|${signed(saved.status)}|-|-`)
    process.exit(0)
  }
  writeFileSync(`${base}.start`, JSON.stringify({ args, cwd: process.cwd(), head, startedAt: now() }))
  decide(`REAL|${base}|${npmCli}|${dedupedPath()}`)
  process.exit(0)
}

if (mode === 'end') {
  const [base, statusText] = rest
  const status = signed(Number(statusText))
  const start = JSON.parse(readFileSync(`${base}.start`, 'utf8'))
  const stdout = existsSync(`${base}.out`) ? readFileSync(`${base}.out`, 'utf8') : ''
  const stderr = existsSync(`${base}.err`) ? readFileSync(`${base}.err`, 'utf8') : ''
  const digest = sha256(stdout + stderr)
  const normal = status === 0 || status === 1
  const record = process.env.SBN_MEMO_MODE === 'record'
  // In record mode every output is kept (it is never replayed), so an abnormal one is kept too, for comparison.
  if (normal || record) writeFileSync(`${base}.json`, JSON.stringify({ ...start, status, digest, finishedAt: now(), stdout, stderr }))
  for (const ext of ['.out', '.err', '.start']) rmSync(`${base}${ext}`, { force: true })
  writeAll(1, stdout)
  writeAll(2, stderr)
  log(!normal ? 'REAL-ABNORMAL' : record ? 'RECORDED' : 'REAL', status, digest, Date.now() - Date.parse(start.startedAt), start.cwd, start.args)
  process.exit(0)
}

if (mode === 'pass') {
  const [statusText, ...args] = rest
  if (memoDir) log('PASS-THROUGH', signed(Number(statusText)), '-', 0, process.cwd(), args)
  process.exit(0)
}

writeAll(2, `[memo-npm] unknown mode ${mode}\n`)
process.exit(98)
