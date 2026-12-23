import { afterEach, beforeEach, expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveAlmConfigFile } from '../alm/config'
import { acquireAlmStateLock, saveAlmState } from '../alm/state'
import { withAlmStateLock } from './alm-recovery-commands'

let directory = ''
const previous = process.env.SUGAR_WALLET_DIR
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'aero-alm-lock-'))
  process.env.SUGAR_WALLET_DIR = directory
})
afterEach(() => {
  if (previous === undefined) delete process.env.SUGAR_WALLET_DIR
  else process.env.SUGAR_WALLET_DIR = previous
  rmSync(directory, { recursive: true, force: true })
})

test('the state lock is held during recovery and released however it ends', async () => {
  const lock = join(directory, 'alm-state.json.lock')
  const endings = [
    () => Effect.fail(new Error('rejected')),
    () => Effect.sync(() => { throw new Error('thrown') }),
    () => Effect.interrupt,
    () => Effect.succeed('done'),
  ]
  for (const ending of endings) {
    let held = false
    const exit = await Effect.runPromiseExit(withAlmStateLock(() => Effect.gen(function* () {
      held = existsSync(lock)
      return yield* ending()
    })))
    expect(held).toBe(true)
    expect(existsSync(lock)).toBe(false)
    expect(Exit.isSuccess(exit)).toBe(ending === endings[3])
  }
})

test.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)('a process that ends with %s releases the state lock', async (signal) => {
  const script = `
    const { acquireAlmStateLock } = await import(${JSON.stringify(join(import.meta.dir, '../alm/state.ts'))})
    acquireAlmStateLock()
    console.log('locked')
    setInterval(() => {}, 1000)`
  const child = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'inherit', env: { ...process.env, SUGAR_WALLET_DIR: directory } })
  expect(new TextDecoder().decode((await child.stdout.getReader().read()).value)).toContain('locked')
  expect(existsSync(join(directory, 'alm-state.json.lock'))).toBe(true)
  child.kill(signal)
  await child.exited
  expect(child.signalCode).toBe(signal)
  expect(existsSync(join(directory, 'alm-state.json.lock'))).toBe(false)
}, 20_000)

test('every ALM write makes the wallet directory private, and leaves another directory as it is', () => {
  const mode = (path: string) => statSync(path).mode & 0o777
  for (const write of [() => saveAlmState({}), () => acquireAlmStateLock()(), () => saveAlmConfigFile({ version: 1, positions: [] })]) {
    chmodSync(directory, 0o755)
    write()
    expect(mode(directory)).toBe(0o700)
  }
  const other = mkdtempSync(join(tmpdir(), 'aero-alm-other-'))
  try {
    chmodSync(other, 0o755)
    saveAlmConfigFile({ version: 1, positions: [] }, join(other, 'alm.json'))
    expect(mode(other)).toBe(0o755)
  } finally { rmSync(other, { recursive: true, force: true }) }
})
