import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import net from 'node:net'
import { delimiter } from 'node:path'
import { clearConcurrencyProbes, setConcurrencyProbe } from '../../shared/testing/concurrency-probe.ts'

// A9.8 acceptance support: the reporter, git and process helpers, nested-suite parsing, the connection
// instrumentation and the deterministic concurrency barriers. Nothing here reads or writes the database. It is the A9.7
// support module (a97-support.ts, unchanged) with A9.8's tag and one probe counter; A9.7's own file is not changed.

export const TAG = 'A9.8'

export class RunAborted extends Error {}

export function createReporter() {
  const state = { passed: 0, failed: 0, notApplicable: 0, failures: [] as string[], printed: [] as string[] }
  const say = (line: string) => {
    state.printed.push(line)
    console.log(line)
  }
  const check = (id: string, title: string, condition: boolean, detail = '') => {
    const dots = '.'.repeat(Math.max(3, 46 - title.length))
    if (condition) {
      state.passed += 1
      say(`[${TAG}] ${id} ${title} ${dots} PASS${detail ? ` - ${detail}` : ''}`)
    } else {
      state.failed += 1
      state.failures.push(`${id} ${title} ${detail}`)
      say(`[${TAG}] ${id} ${title} ${dots} FAIL${detail ? ` - ${detail}` : ''}`)
    }
  }
  const section = (title: string) => say(`\n[${TAG}] ${title}`)
  const progress = (text: string) => say(`[${TAG}]      ${text}`)
  return { state, say, check, section, progress }
}

// Every `npm run` prepends its node_modules/.bin directories to PATH again; a spawned command gets PATH without them.
const pathKey = Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH'
export const childEnv = (extra: Record<string, string> = {}) => ({
  ...process.env,
  [pathKey]: (process.env[pathKey] ?? '')
    .split(delimiter)
    .filter((entry) => !/[\\/]node_modules[\\/]\.bin[\\/]?$|[\\/]node-gyp-bin[\\/]?$/i.test(entry))
    .join(delimiter),
  ...extra,
})

export function run(command: string, extra: Record<string, string> = {}): { ok: boolean; status: number | null; output: string } {
  const out = spawnSync(command, { encoding: 'utf8', shell: true, cwd: process.cwd(), env: childEnv(extra), maxBuffer: 256 * 1024 * 1024 })
  return { ok: out.status === 0, status: out.status, output: `${out.stdout ?? ''}${out.stderr ?? ''}` }
}

export const gitArgs = (args: string[]) => (spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout ?? '').replace(/\s+$/, '')
export const git = (args: string) => gitArgs(args.split(' '))
export const gitOk = (args: string) => spawnSync('git', args.split(' '), { encoding: 'utf8' }).status === 0

// Scope guards judge behaviour on committed production code, never vocabulary in comments or tests.
export const committedFiles = (dir: string, ref = 'HEAD') => gitArgs(['ls-tree', '-r', '--name-only', '--full-tree', ref, dir]).split(/\r?\n/).filter(Boolean)
export const committedText = (path: string, ref = 'HEAD') => gitArgs(['show', `${ref}:${path}`])
export const committedBlob = (path: string, ref = 'HEAD') => spawnSync('git', ['show', `${ref}:${path}`], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }).stdout ?? Buffer.alloc(0)
export const stripComments = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|\s)\/\/.*$/, '$1'))
    .join('\n')
export const committedCode = (path: string, ref = 'HEAD') => stripComments(committedText(path, ref))
export const committedProductionCodeOf = (dirs: string[], ref = 'HEAD') => {
  const files = dirs.flatMap((dir) => committedFiles(dir, ref)).filter((file) => /\.(ts|tsx)$/.test(file) && !/\.test\.tsx?$/.test(file))
  return { files, code: files.map((file) => committedCode(file, ref)).join('\n') }
}
export const importsOf = (code: string) => [...code.matchAll(/from '([^']+)'/g)].map((m) => m[1])

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
export const sameSet = (a: readonly string[], b: readonly string[]) => same([...a].sort(), [...b].sort())
export const sha256Of = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
// A result without its snapshot instant: separate snapshots may carry different instants.
export const stable = (body: unknown) => JSON.stringify(body, (k, v) => (k === 'evaluatedAt' || k === 'requestId' ? undefined : v))
export const pgWarnings = (text: string) => (text.match(/Calling client\.query\(\) when the client is already executing a query/g) ?? []).length

export type SuiteLine = { id: string; verdict: 'PASS' | 'FAIL' | 'N/A'; line: string }
export function suiteLines(output: string, tag: string): SuiteLine[] {
  const prefix = `[${tag}] `
  const rows: SuiteLine[] = []
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith(prefix)) continue
    const rest = line.slice(prefix.length)
    const id = rest.split(' ')[0]
    if (!/^T\d+(\/T\d+)?$/.test(id)) continue
    const verdict = / \.{3,} PASS/.test(rest) ? 'PASS' : / \.{3,} FAIL/.test(rest) ? 'FAIL' : / \.{3,} N\/A /.test(rest) ? 'N/A' : null
    if (verdict) rows.push({ id, verdict, line })
  }
  return rows
}

// Every connection this process opens, by host: the in-process reconciliation path must open none beyond the local database
// and the local API (T088). Installed when this module is first imported, before any connection exists.
export const connectionHosts: string[] = []
const originalConnect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  const first = args[0]
  const host = typeof first === 'object' && first !== null ? (first.host ?? (first.path ? 'unix-socket' : 'localhost')) : typeof args[1] === 'string' ? args[1] : 'localhost'
  connectionHosts.push(String(host))
  return (originalConnect as any).apply(this, args)
} as any
export const isLoopback = (h: string) => /^(localhost|127\.\d+\.\d+\.\d+|::1|::ffff:127\.0\.0\.1|unix-socket)$/.test(h)

// Deterministic concurrency barriers (audit F08): a writer is paused, failed once or failed every time at a named probe.
export function holdAt(probe: string) {
  clearConcurrencyProbes()
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  let reached: () => void = () => {}
  const arrived = new Promise<void>((resolve) => (reached = resolve))
  setConcurrencyProbe(probe, async () => {
    reached()
    await held
  })
  return { arrived, release }
}

export function failEveryTime(probe: string, failure: string | (() => Error)) {
  clearConcurrencyProbes()
  const state = { reached: 0 }
  const handler = async () => {
    state.reached += 1
    setConcurrencyProbe(probe, handler)
    throw typeof failure === 'string' ? new Error(failure) : failure()
  }
  setConcurrencyProbe(probe, handler)
  return state
}

export function failOnce(probe: string, failure: string | Error) {
  clearConcurrencyProbes()
  const state = { reached: 0 }
  setConcurrencyProbe(probe, async () => {
    state.reached += 1
    throw typeof failure === 'string' ? new Error(failure) : failure
  })
  return state
}

export { clearConcurrencyProbes }

export const settledWithin = async (promise: Promise<unknown>, ms: number) => Promise.race([promise.then(() => true, () => true), pause(ms).then(() => false)])

// A direct statement that must be refused: the refusal text ('' when it was accepted).
export async function attempt(write: () => Promise<unknown>): Promise<string> {
  try {
    await write()
    return ''
  } catch (error) {
    return `${(error as { code?: string }).code ?? ''} ${String((error as Error).message ?? error)}`
  }
}

// The order in which named probes are reached (T084: the Claim, the facility, the case, the event, the journal, then the commit).
// Nothing is held or failed.
export function recordProbes(probes: readonly string[]) {
  clearConcurrencyProbes()
  const reached: string[] = []
  for (const probe of probes) {
    const handler = async () => {
      reached.push(probe)
      setConcurrencyProbe(probe, handler)
    }
    setConcurrencyProbe(probe, handler)
  }
  return reached
}

// Counts how often a probe is reached, beside whatever fault is already set (T086: a retry starts again from the locks).
export function countAt(probe: string) {
  const state = { reached: 0 }
  const handler = async () => {
    state.reached += 1
    setConcurrencyProbe(probe, handler)
  }
  setConcurrencyProbe(probe, handler)
  return state
}
