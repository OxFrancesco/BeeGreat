import { afterEach, beforeEach, expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
