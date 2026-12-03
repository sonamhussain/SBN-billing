// Prints a Markdown summary of one regression run for the GitHub job page.
// Usage: node ci-summary.mjs <regression.log> <memo folder> <backend folder>
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

const [logFile, memoDir, backendDir] = process.argv.slice(2)
const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '')
const log = read(logFile)
const lines = log.split(/\r?\n/)
const out = []
const say = (text = '') => out.push(text)

const first = (pattern) => lines.find((line) => pattern.test(line)) ?? ''
const runLine = first(/^\[[^\]]+\] .*\brun [A-Z0-9]+-\d{13}\b/)
const runId = (runLine.match(/\brun ([A-Z0-9]+-\d{13})\b/) ?? [])[1] ?? '(not started)'
const head = (first(/^\[[^\]]+\] HEAD [0-9a-f]{40}/).match(/[0-9a-f]{40}/) ?? [])[0] ?? '(unknown)'
const summaries = lines.filter((line) => /^\[[^\]]+\] automated summary: /.test(line))
const finals = lines.filter((line) => /^\[[^\]]+\] (\S+ FINAL (PASS|FAIL)|A\d PHASE .*COMPLETE)/.test(line))
const topFails = lines.filter((line) => /^\[[A-Z0-9.\-]+\] (T\d+|CRG-\d{3}|CRG-G\d{2}|CRGB-G\d{2}|B-G\d{2}) .* \.{2,} FAIL - /.test(line))

say(`## Regression: ${process.env.SUITE ?? ''} on \`${process.env.TARGET_REF ?? ''}\``)
say()
say(`| | |`)
say(`|---|---|`)
say(`| Run | \`${runId}\` |`)
say(`| HEAD | \`${head}\` |`)
say(`| Result | ${summaries.at(-1)?.replace(/^\[[^\]]+\] /, '') ?? 'no summary (the run did not finish)'} |`)
for (const line of finals) say(`| | ${line.replace(/^\[[^\]]+\] /, '')} |`)
say(`| Top-level FAIL lines | ${topFails.length} |`)

const manifest = read(path.join(memoDir ?? '', 'manifest.tsv')).split(/\r?\n/).filter(Boolean).map((line) => line.split('\t'))
const count = (kind) => manifest.filter((row) => row[1] === kind).length
say(`| Memo | ${count('REAL')} real, ${count('REPLAYED')} replayed, ${count('PASS-THROUGH')} pass-through, **${count('REAL-ABNORMAL')} abnormal** |`)

// Nested results the A8 phase closure checks (Checkpoint A: the A8.9 chain; Checkpoint B: CRG-01B).
const nested = (prefix, tag) => {
  const file = existsSync(backendDir ?? '') ? readdirSync(backendDir).find((name) => name === `${prefix}-${runId}.log`) : undefined
  if (!file) return
  const text = read(path.join(backendDir, file))
  const sum = (text.match(new RegExp(`^\\[${tag}\\] automated summary: [^\\n]*`, 'm')) ?? [''])[0].replace(/^\[[^\]]+\] /, '')
  const ids = [...text.matchAll(new RegExp(`^\\[${tag}\\] (\\S+) .* \\.{2,} FAIL - `, 'gm'))].map((m) => m[1]).join(' ')
  say(`| ${tag.replaceAll('\\', '')} (nested) | ${sum}; failing: ${ids || 'none'} |`)
}
nested('a810-nested-a89', 'A8\\.9')
nested('a810-nested-crgb', 'CRG-01B')

if (topFails.length) {
  say()
  say('<details><summary>Top-level FAIL lines</summary>')
  say()
  say('```')
  for (const line of topFails) say(line.slice(0, 300))
  say('```')
  say('</details>')
}
say()
say('All logs, the memo manifest and every saved real output are in this run\'s artifact.')
console.log(out.join('\n'))
