import 'dotenv/config'
import { spawnSync } from 'node:child_process'

// Acceptance for the harness-only correction of the A1 regression check in A4.1–A4.5 (docs/Harness_Corrections.md §5,
// "A1 on Linux: 28/28 accepted beside the Windows 27/28"), made before the GitHub Actions regression CI.
//
// A1's T25 (worker graceful stop) cannot be exercised on Windows, so A1 ends 27/28 there, and A4.1–A4.5 accepted exactly
// that. On Linux (the CI runner) T25 runs and PASSES, A1 ends 28/28, and the five checks refused the better result. This
// suite proves that the correction is exactly the original predicate OR "28/28 with T25 itself PASS", in all five
// suites, that it rejects any other A1 result, that nothing else changed, and then runs the A4.5 → A1 chain once.
// Read-only; the nested suites write their own synthetic fixtures.

const TAG = 'HC4'
let passed = 0
let failed = 0
const failures: string[] = []
const say = (line: string) => console.log(line)

function check(id: string, title: string, condition: boolean, detail = '') {
  const dots = '.'.repeat(Math.max(3, 50 - title.length))
  if (condition) {
    passed += 1
    say(`[${TAG}] ${id} ${title} ${dots} PASS${detail ? ` - ${detail}` : ''}`)
  } else {
    failed += 1
    failures.push(`${id} ${title} ${detail}`)
    say(`[${TAG}] ${id} ${title} ${dots} FAIL${detail ? ` - ${detail}` : ''}`)
  }
}

function run(command: string): { ok: boolean; output: string } {
  const out = spawnSync(command, { encoding: 'utf8', shell: true, cwd: process.cwd(), maxBuffer: 256 * 1024 * 1024 })
  return { ok: out.status === 0, output: `${out.stdout ?? ''}${out.stderr ?? ''}` }
}
const gitArgs = (args: string[]) => (spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout ?? '').replace(/\s+$/, '')
const committedText = (path: string) => gitArgs(['show', `HEAD:${path}`])

const V1 = String.raw`/27\/28 PASS/.test(a1.output) && /worker graceful stop/.test(a1.output)`
const ALT = String.raw`/automated summary: 28\/28 PASS/.test(a1.output) && /T25 worker graceful stop \.+ PASS/.test(a1.output)`
const CORRECTED = `(${V1}) || (${ALT})`
const OWNERS: [tag: string, dir: string, id: string][] = [
  ['A4.1', 'a4-patient', 'T49'],
  ['A4.2', 'a4-clinician-assignment', 'T69'],
  ['A4.3', 'a4-insurance-membership', 'T66'],
  ['A4.4', 'a4-encounter', 'T78'],
  ['A4.5', 'a4-encounter-diagnosis', 'T74'],
]
const ownerPath = (dir: string) => `backend/src/integration/${dir}/${dir}.integration.ts`
const SELF = 'backend/src/integration/harness-corrections-a4/harness-corrections-a4.integration.ts'
const DOC = 'docs/Harness_Corrections.md'
const SCRIPT = 'test:harness-corrections:a4'

// The predicate text of an owner's A1 regression check, exactly as committed.
const predicateOf = (dir: string, id: string) => {
  const text = committedText(ownerPath(dir))
  const head = `check('${id}', 'A1 regression', `
  const start = text.indexOf(head)
  const end = start < 0 ? -1 : text.indexOf(', `', start + head.length)
  return start < 0 || end < 0 ? '' : text.slice(start + head.length, end)
}
const evaluate = (predicate: string, output: string) => (new Function('a1', `return ${predicate}`) as (a1: { output: string }) => boolean)({ output })

const WINDOWS = '[A1.10] T25 worker graceful stop .......... FAIL - graceful SIGTERM could not be delivered in this environment (Windows sandbox limitation)\n[A1.10] automated summary: 27/28 PASS\n'
const LINUX = '[A1.10] T25 worker graceful stop .......... PASS\n[A1.10] automated summary: 28/28 PASS\n'
const NEGATIVES: [name: string, output: string][] = [
  ['26/28 (another check failed too)', '[A1.10] T25 worker graceful stop .......... FAIL - x\n[A1.10] T10 health .......... FAIL - y\n[A1.10] automated summary: 26/28 PASS\n'],
  ['28/28 with no T25 line', '[A1.10] automated summary: 28/28 PASS\n'],
  ['no output', ''],
  ['an aborted run', '[A1.10] uncaught error: connection refused\n'],
]

async function main() {
  say(`[${TAG}] Harness correction §5: A1 on Linux (28/28) accepted beside Windows (27/28) in A4.1–A4.5`)
  say(`[${TAG}] HEAD ${gitArgs(['rev-parse', 'HEAD'])} on branch ${gitArgs(['rev-parse', '--abbrev-ref', 'HEAD'])}`)

  const changed = gitArgs(['diff', '--name-only', 'origin/main...HEAD']).split(/\r?\n/).filter(Boolean).sort()
  const expected = [...OWNERS.map(([, dir]) => ownerPath(dir)), DOC, 'backend/package.json', SELF].sort()
  check('T01', 'Changed files: the five checks, record, script', JSON.stringify(changed) === JSON.stringify(expected), `${changed.length} path(s): ${changed.join(', ')}`)

  const pkg = gitArgs(['diff', '-U0', 'origin/main...HEAD', '--', ':(top)backend/package.json']).split(/\r?\n/)
  const added = pkg.filter((l) => l.startsWith('+') && !l.startsWith('+++'))
  const removed = pkg.filter((l) => l.startsWith('-') && !l.startsWith('---'))
  check('T02', 'package.json: one added script line only', removed.length === 0 && added.length === 1 && added[0].includes(`"${SCRIPT}"`), added.join(' ').trim())

  const hunksOk = OWNERS.map(([tag, dir, id]) => {
    const diff = gitArgs(['diff', '-U0', 'origin/main...HEAD', '--', `:(top)${ownerPath(dir)}`]).split(/\r?\n/)
    const minus = diff.filter((l) => l.startsWith('-') && !l.startsWith('---'))
    const plus = diff.filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    const ok = minus.length === 1 && plus.length === 1 && minus[0].includes(`check('${id}', 'A1 regression', ${V1},`) && plus[0].slice(1) === minus[0].slice(1).replace(V1, CORRECTED)
    return { tag, ok }
  })
  check('T03', 'Each suite: exactly its A1 predicate line changed', hunksOk.every((h) => h.ok), hunksOk.map((h) => `${h.tag} ${h.ok ? 'one line, predicate only' : 'UNEXPECTED DIFF'}`).join('; '))

  const predicates = OWNERS.map(([, dir, id]) => predicateOf(dir, id))
  check('T04', 'Committed predicate identical; V1 term kept', predicates.every((p) => p === CORRECTED && p.includes(`(${V1})`)), `all five read (V1) || (28/28 with T25 PASS); V1 = ${V1}`)

  const accepts = predicates.every((p) => evaluate(p, WINDOWS) && evaluate(p, LINUX))
  check('T05', 'Accepts Windows 27/28 and Linux 28/28', accepts, 'every committed predicate is true for 27/28 with T25 the Windows limitation and for 28/28 with T25 PASS')

  const rejects = NEGATIVES.map(([name, output]) => ({ name, ok: predicates.every((p) => !evaluate(p, output)) }))
  check('T06', 'Rejects every other A1 result (negative test)', rejects.every((r) => r.ok), rejects.map((r) => `${r.name}: ${r.ok ? 'refused' : 'ACCEPTED'}`).join('; '))

  const v1 = (output: string) => evaluate(V1, output)
  check('T07', 'Original predicate unchanged on Windows', v1(WINDOWS) && !v1(LINUX), 'V1 alone still accepts Windows 27/28 and still refuses 28/28, so the Linux branch is the only new acceptance')

  const a1 = run('npm run test:a1:integration')
  const a1Summary = (a1.output.match(/automated summary: [^\n]*/) ?? ['no summary'])[0]
  check('T08', 'Real A1 run accepted by all five', predicates.every((p) => evaluate(p, a1.output)), `${a1Summary} on ${process.platform}`)

  const doc = committedText(DOC)
  const section = doc.split(/^## 5\. /m)[1] ?? ''
  check('T09', 'Record §5 names every corrected check', section.length > 0 && OWNERS.every(([, dir, id]) => section.includes(ownerPath(dir)) && section.includes(id)) && section.includes(SCRIPT), `${DOC} §5`)

  // A4.5 run on today's main: T70–T74 (A4.2, A4.1, A3, A2 and the corrected A1) must PASS. T68 and T69 already fail in
  // the accepted A8.10 runs, only for A4.4's and A4.3's long-known later-phase items (later phases' permissions and
  // tables, documented by A4.6 onwards); they may fail here for exactly those ids and nothing else.
  const chain = run('npm run test:a4:diagnoses')
  const lineOf = (id: string) => chain.output.split(/\r?\n/).find((l) => l.startsWith(`[A4.5] ${id} `)) ?? ''
  const passes = ['T70', 'T71', 'T72', 'T73', 'T74'].map((id) => ({ id, ok: / \.{3,} PASS/.test(lineOf(id)) }))
  const known = [
    { id: 'T68', ok: lineOf('T68').trimEnd().endsWith('FAIL - unexpected A4.4 failures: T06, T67, T73') || / \.{3,} PASS/.test(lineOf('T68')) },
    { id: 'T69', ok: lineOf('T69').trimEnd().endsWith('FAIL - unexpected A4.3 failures: T06') || / \.{3,} PASS/.test(lineOf('T69')) },
  ]
  check(
    'T10',
    'A4.5 → A1 chain: regressions as accepted, A1 PASS',
    passes.every((p) => p.ok) && known.every((k) => k.ok),
    `T70–T74 ${passes.map((p) => `${p.id} ${p.ok ? 'PASS' : 'FAIL'}`).join(', ')}; T68/T69 ${known.every((k) => k.ok) ? 'only the accepted later-phase items (A4.4 T06, T67, T73; A4.3 T06)' : 'DIFFERENT from the accepted runs'}`,
  )

  say('')
  if (failures.length) {
    say(`[${TAG}] ${failures.length} FAILED:`)
    for (const failure of failures) say(`          ${failure}`)
  }
  say(`[${TAG}] automated summary: ${passed}/${passed + failed} PASS`)
  say(`[${TAG}] ${failed === 0 ? 'HARNESS CORRECTION §5 ACCEPTED' : 'HARNESS CORRECTION §5 NOT ACCEPTED'}`)
  process.exitCode = failed === 0 ? 0 : 1
}

main().catch((error) => {
  say(`[${TAG}] uncaught error (this itself is a FAIL): ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
