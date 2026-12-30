// Compares the two independent acceptance runs of one workflow run and verifies their memoized-nested evidence.
// Usage: node ci-compare.mjs <evidence folder of run 1> <evidence folder of run 2> [expected HEAD]
// Prints a Markdown report. E1–E8 judge the evidence, not the suite's own result, which each regression job's own Result step
// judges. After them comes the acceptance of the two runs together: both finished, each with every check of the suite PASS.
// Exits 1 if an assertion fails or the acceptance is not established, so a green compare job always means both.
//
// Assertions (A9.1 packet v3 §13):
//   E1  each run's evidence is complete and every file matches its SHA256SUMS.txt entry
//   E2  both runs ran at the same HEAD (and at the expected HEAD, when one is given)
//   E3  both runs started with an empty memo folder: every saved output and manifest row belongs to this run's HEAD
//   E4  the top-level suite printed its summary, and each of its checks exactly once
//   E5  the top-level suite and its own checks were executed directly, never replayed
//   E6  every REPLAYED call has an earlier REAL call with the same command, folder and output SHA-256
//   E7  every saved real output still matches its recorded SHA-256
//   E8  per-test verdicts are identical between the two runs: the top level and every nested suite both ran for real
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

const [dirA, dirB, expectedHead] = process.argv.slice(2)
const GATES = new Set(['typecheck', 'build', 'lint', 'db:validate', 'db:generate', 'db:status', 'db:verify:replay', 'test:unit', 'test:a3:scope'])
const VERDICT = /^\[([A-Z0-9.\-]+)\] (T\d+|CRG-\d{3}|CRG-G\d{2}|CRGB-G\d{2}|B-G\d{2}) .*? \.{2,} (PASS|FAIL|N\/A|EXCEPTION)\b/
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '')
const out = []
const say = (text = '') => out.push(text)
const results = []
const assert = (id, title, ok, detail) => results.push({ id, title, ok, detail })

const files = (dir, base = dir) =>
  readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    return statSync(full).isDirectory() ? files(full, base) : [path.relative(base, full).split(path.sep).join('/')]
  })

const verdicts = (text) => {
  const map = new Map()
  const repeats = []
  for (const line of text.split(/\r?\n/)) {
    const m = VERDICT.exec(line)
    if (!m) continue
    const key = `${m[1]} ${m[2]}`
    if (map.has(key)) repeats.push(key)
    map.set(key, m[3])
  }
  return { map, repeats }
}

function load(label, dir) {
  const run = { label, dir, ok: Boolean(dir) && existsSync(dir) }
  if (!run.ok) return run
  const listed = read(path.join(dir, 'SHA256SUMS.txt')).split(/\r?\n/).filter(Boolean).map((line) => line.match(/^([0-9a-f]{64}) [ *]?(.+)$/)).filter(Boolean)
  const present = files(dir).filter((name) => name !== 'SHA256SUMS.txt')
  const listedNames = new Set(listed.map((m) => m[2]))
  run.sums = {
    listed: listed.length,
    bad: listed.filter(([, hash, name]) => !existsSync(path.join(dir, name)) || sha256(readFileSync(path.join(dir, name))) !== hash).map((m) => m[2]),
    unlisted: present.filter((name) => !listedNames.has(name)),
  }
  run.identity = Object.fromEntries(read(path.join(dir, 'run-identity.txt')).split(/\r?\n/).filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
  run.head = read(path.join(dir, 'memo', 'head.txt')).trim()
  run.log = read(path.join(dir, 'regression.log'))
  run.rows = read(path.join(dir, 'memo', 'manifest.tsv')).split(/\r?\n/).filter(Boolean).map((line) => line.split('\t'))
  run.outputs = readdirSync(path.join(dir, 'memo')).filter((name) => name.endsWith('.json')).map((name) => JSON.parse(read(path.join(dir, 'memo', name))))
  return run
}

const runs = [load('run 1', dirA), load('run 2', dirB)]
say('## Acceptance evidence: run 1 vs run 2')
say()

// E1 — complete evidence, SHA-256 verified
assert(
  'E1',
  'Evidence complete and SHA-256 verified',
  runs.every((r) => r.ok && r.sums.listed > 0 && r.sums.bad.length === 0 && r.sums.unlisted.length === 0 && r.log && r.head),
  runs.map((r) => (r.ok ? `${r.label}: ${r.sums.listed} files listed, ${r.sums.bad.length} mismatched, ${r.sums.unlisted.length} unlisted` : `${r.label}: evidence missing`)).join('; '),
)
if (!runs.every((r) => r.ok)) {
  for (const r of results) say(`- **${r.id} ${r.ok ? 'PASS' : 'FAIL'}** ${r.title}: ${r.detail}`)
  console.log(out.join('\n'))
  process.exit(1)
}

// E2 — same HEAD
const heads = runs.map((r) => r.head)
assert('E2', 'Both runs at the same exact HEAD', /^[0-9a-f]{40}$/.test(heads[0]) && heads[0] === heads[1] && (!expectedHead || heads[0] === expectedHead), `${heads.join(' / ')}${expectedHead ? `; expected ${expectedHead}` : ''}`)

// E3 — empty memo start: every output and row is this run's own
const fresh = runs.map((r) => ({ start: r.identity.memoStartEntries, foreign: r.outputs.filter((o) => o.head !== r.head).length }))
assert('E3', 'Each run started with an empty memo folder', fresh.every((f) => f.start === '0' && f.foreign === 0), runs.map((r, i) => `${r.label}: memo entries at start ${fresh[i].start ?? 'unknown'}, outputs from another HEAD ${fresh[i].foreign}`).join('; '))

// E4 — top-level summary present, each top-level check printed once
const top = runs.map((r) => {
  const summary = [...r.log.matchAll(/^\[([A-Z0-9.\-]+)\] automated summary: [^\r\n]*/gm)].at(-1) ?? []
  const tag = summary[1]
  const all = verdicts(r.log)
  const own = new Map([...all.map].filter(([key]) => key.startsWith(`${tag} `)))
  return { tag, summary: summary[0] ?? '', own, repeats: all.repeats.filter((key) => key.startsWith(`${tag} `)) }
})
assert('E4', 'Top-level summary present; each check printed exactly once', top.every((t) => t.tag && t.own.size > 0 && t.repeats.length === 0), top.map((t, i) => `${runs[i].label}: ${t.summary.replace(/^\[[^\]]+\] /, '') || 'no summary'}, ${t.own.size} checks, ${t.repeats.length} repeated`).join('; '))

// E5 — the top-level suite was never replayed (it runs through the real npm, outside the shim)
const suite = runs.map((r) => r.identity.suite ?? '')
const topReplayed = runs.map((r, i) => r.rows.filter((row) => row[1] === 'REPLAYED' && row[6] === `run ${suite[i]}`).length)
assert('E5', 'Top-level suite and its checks executed directly', suite.every(Boolean) && topReplayed.every((n) => n === 0), runs.map((r, i) => `${r.label}: ${suite[i] || 'suite unknown'} replayed ${topReplayed[i]} time(s)`).join('; '))

// E6 + E7 — memo verification
const memo = runs.map((r) => {
  const firstReal = new Map()
  r.rows.forEach((row, i) => {
    const key = `${row[5]}\t${row[6]}`
    if (row[1] === 'REAL' && !firstReal.has(key)) firstReal.set(key, { i, digest: row[3] })
  })
  const replays = r.rows.map((row, i) => ({ row, i })).filter(({ row }) => row[1] === 'REPLAYED')
  const orphans = replays.filter(({ row, i }) => {
    const real = firstReal.get(`${row[5]}\t${row[6]}`)
    return !real || real.i > i || real.digest !== row[3]
  })
  const badDigest = r.outputs.filter((o) => sha256(Buffer.from(o.stdout + o.stderr, 'utf8')) !== o.digest)
  const counts = r.rows.reduce((acc, row) => ({ ...acc, [row[1]]: (acc[row[1]] ?? 0) + 1 }), {})
  const suites = replays.map(({ row }) => row[6].split(' ')[1]).filter((script) => !GATES.has(script))
  const bySuite = Object.entries(suites.reduce((acc, s) => ({ ...acc, [s]: (acc[s] ?? 0) + 1 }), {})).sort((a, b) => b[1] - a[1])
  return { orphans, badDigest, counts, gateReplays: replays.length - suites.length, bySuite }
})
assert('E6', 'Every replay has an identical earlier real execution', memo.every((m) => m.orphans.length === 0), memo.map((m, i) => `${runs[i].label}: ${m.counts.REPLAYED ?? 0} replays, ${m.orphans.length} orphan`).join('; '))
assert('E7', 'Every saved real output matches its SHA-256', memo.every((m) => m.badDigest.length === 0), memo.map((m, i) => `${runs[i].label}: ${runs[i].outputs.length} outputs, ${m.badDigest.length} mismatched`).join('; '))

// E8 — per-test verdicts identical (top level + every suite that ran for real in both runs)
const realSuites = runs.map((r) => new Map(r.outputs.filter((o) => !GATES.has(o.args[1])).map((o) => [o.args.join(' '), verdicts(o.stdout + o.stderr).map])))
const pairs = [['top level', top[0].own, top[1].own], ...[...realSuites[0].keys()].filter((key) => realSuites[1].has(key)).map((key) => [key, realSuites[0].get(key), realSuites[1].get(key)])]
const onlyOne = [...realSuites[0].keys()].filter((key) => !realSuites[1].has(key)).concat([...realSuites[1].keys()].filter((key) => !realSuites[0].has(key)))
let same = 0
const differences = []
for (const [name, a, b] of pairs) {
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    if (a.get(key) === b.get(key)) same += 1
    else differences.push(`${name} | ${key}: run 1 ${a.get(key) ?? 'absent'}, run 2 ${b.get(key) ?? 'absent'}`)
  }
}
assert('E8', 'Per-test verdicts identical between the runs', differences.length === 0 && onlyOne.length === 0, `${pairs.length} suites compared; ${same} verdicts identical, ${differences.length} different; suites executed in only one run: ${onlyOne.length}`)

say('| Check | Result | Detail |')
say('|---|---|---|')
for (const r of results) say(`| ${r.id} ${r.title} | ${r.ok ? 'PASS' : '**FAIL**'} | ${r.detail.replaceAll('|', '/')} |`)
say()
say('| | Run 1 | Run 2 |')
say('|---|---|---|')
for (const key of ['runner', 'job', 'startedAt', 'finishedAt', 'snapshotSha256', 'exit'])
  say(`| ${key} | ${runs[0].identity[key] ?? ''} | ${runs[1].identity[key] ?? ''} |`)
for (const kind of ['REAL', 'REPLAYED', 'PASS-THROUGH', 'REAL-ABNORMAL'])
  say(`| memo ${kind} | ${memo[0].counts[kind] ?? 0} | ${memo[1].counts[kind] ?? 0} |`)
say(`| replayed gate calls | ${memo[0].gateReplays} | ${memo[1].gateReplays} |`)
say(`| replayed whole suites | ${memo[0].bySuite.map(([s, n]) => `${s}×${n}`).join(', ') || 'none'} | ${memo[1].bySuite.map(([s, n]) => `${s}×${n}`).join(', ') || 'none'} |`)
if (differences.length || onlyOne.length) {
  say()
  say('<details><summary>Differences</summary>')
  say()
  say('```')
  for (const line of [...differences, ...onlyOne.map((key) => `only in one run: ${key}`)].slice(0, 200)) say(line)
  say('```')
  say('</details>')
}
const failed = results.filter((r) => !r.ok)
// The acceptance: in each finished run the summary is N/N, exactly N checks were printed, and every one of them is a PASS.
const complete = top.map((t, i) => {
  const [, passed, total] = t.summary.match(/automated summary: (\d+)\/(\d+) PASS/) ?? []
  const notPassed = [...t.own].filter(([, verdict]) => verdict !== 'PASS').map(([key]) => key.split(' ')[1])
  const ok = Boolean(total) && Number(total) > 0 && passed === total && t.own.size === Number(total) && notPassed.length === 0 && runs[i].identity.exit === '0' && Boolean(runs[i].identity.finishedAt)
  return { ok, total, text: `${runs[i].label} ${total ? `${passed}/${total}` : 'without a summary'}${notPassed.length ? ` (not PASS: ${notPassed.join(', ')})` : ''}, exit ${runs[i].identity.exit ?? 'unknown'}` }
})
const accepted = failed.length === 0 && complete.every((c) => c.ok) && complete[0].total === complete[1].total
say()
say(failed.length ? `**ACCEPTANCE EVIDENCE NOT VERIFIED:** ${failed.map((r) => r.id).join(', ')}` : '**ACCEPTANCE EVIDENCE VERIFIED:** E1–E8 PASS')
say()
say(`**${accepted ? 'ACCEPTANCE: BOTH RUNS COMPLETE' : 'ACCEPTANCE: NOT ESTABLISHED'}:** ${complete.map((c) => c.text).join('; ')}`)
console.log(out.join('\n'))
process.exit(accepted ? 0 : 1)
