import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const frontend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../frontend')
const checks = [
  ['T001', 'Frontend TypeScript and production build', 'build'],
  ['T002', 'Frontend lint', 'lint'],
  ['T003', 'FE-04.1 state regression tests', 'test'],
]

let passed = 0
let failed = 0

for (const [id, title, script] of checks) {
  const command = process.platform === 'win32' ? 'cmd.exe' : 'npm'
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', `npm.cmd run ${script}`] : ['run', script]
  const result = spawnSync(command, args, {
    cwd: frontend,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })

  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)

  const succeeded = result.status === 0
  if (succeeded) passed += 1
  else failed += 1

  console.log(`[FE04.1] ${id} ${title} ${'.'.repeat(Math.max(3, 46 - title.length))} ${succeeded ? 'PASS' : 'FAIL'}`)
  if (result.error) console.error(`[FE04.1] ${id} could not start npm: ${result.error.message}`)
  if (result.signal) console.error(`[FE04.1] ${id} npm terminated by ${result.signal}`)
}

console.log(`[FE04.1] automated summary: ${passed}/${checks.length} PASS`)
console.log(failed === 0 ? '[FE04.1] FRONTEND REGRESSION PASS' : '[FE04.1] FRONTEND REGRESSION FAIL')
if (failed > 0) process.exitCode = 1
