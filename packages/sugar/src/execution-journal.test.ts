import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Address } from 'viem'
import { createFileJournalStore } from './execution-journal'
import { createExecutionPlan } from './send'

const sender: Address = '0x1111111111111111111111111111111111111111'
let root: string
const directory = () => join(root, 'executions')
const locks = () => readdirSync(directory()).filter((name) => name.endsWith('.lock'))

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'sugar-journal-')); process.env.SUGAR_WALLET_DIR = root })
afterEach(() => { delete process.env.SUGAR_WALLET_DIR; rmSync(root, { recursive: true, force: true }) })

test('journals and their directories become private even when the directories already exist', () => {
  mkdirSync(directory(), { mode: 0o755 })
  chmodSync(root, 0o755)
  const plan = createExecutionPlan({ chainId: 8453, sender, steps: [{ role: 'action', transaction: { from: sender, to: sender, data: '0x', value: 0n } }] })
  createFileJournalStore().save({ plan, status: 'active', steps: [{ kind: 'ready' }] })
  expect([root, directory(), join(directory(), `${plan.id}.json`)].map((path) => statSync(path).mode & 0o777)).toEqual([0o700, 0o700, 0o600])
})

test('a journal under the name of another execution is refused', () => {
  const store = createFileJournalStore()
  const plan = createExecutionPlan({ chainId: 8453, sender, steps: [] })
  store.save({ plan, status: 'active', steps: [] })
  const other = crypto.randomUUID()
  const path = join(directory(), `${other}.json`)
  renameSync(join(directory(), `${plan.id}.json`), path)
  const refusal = `Invalid execution id in ${path}; inspect it before sending anything`
  expect(() => store.load(other)).toThrow(refusal)
  expect(() => store.list()).toThrow(refusal)
})

test('a failed write leaves no temporary file', () => {
  const plan = createExecutionPlan({ chainId: 8453, sender, steps: [] })
  // A directory in the way makes the rename fail.
  mkdirSync(join(directory(), `${plan.id}.json`), { recursive: true })
  expect(() => createFileJournalStore().save({ plan, status: 'active', steps: [] })).toThrow()
  expect(readdirSync(directory())).toEqual([`${plan.id}.json`])
})

test('releasing a lock twice does not remove the lock of the next owner', () => {
  const store = createFileJournalStore()
  const listeners = process.listenerCount('SIGINT')
  const first = store.acquire(8453, sender)
  expect(() => store.acquire(8453, sender)).toThrow('locked')
  first()
  const second = store.acquire(8453, sender)
  first()
  expect(locks()).toHaveLength(1)
  second()
  expect(locks()).toHaveLength(0)
  expect(process.listenerCount('SIGINT')).toBe(listeners)
})

test.each(['SIGINT', 'SIGTERM', 'SIGHUP', 'exit'] as const)('a process that ends with %s releases its lock', async (how) => {
  const script = `
    const { createFileJournalStore } = await import(${JSON.stringify(join(import.meta.dir, 'execution-journal.ts'))})
    createFileJournalStore().acquire(8453, ${JSON.stringify(sender)})
    console.log('locked')
    ${how === 'exit' ? 'process.exit(3)' : 'setInterval(() => {}, 1000)'}`
  const child = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'inherit', env: { ...process.env, SUGAR_WALLET_DIR: root } })
  const reader = child.stdout.getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('locked')
  if (how !== 'exit') {
    expect(locks()).toHaveLength(1)
    child.kill(how)
  }
  await child.exited
  expect(how === 'exit' ? child.exitCode : child.signalCode).toBe(how === 'exit' ? 3 : how)
  expect(locks()).toHaveLength(0)
}, 20_000)
