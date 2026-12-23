import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Command from 'effect/unstable/cli/Command'
import * as Flag from 'effect/unstable/cli/Flag'
import * as Prompt from 'effect/unstable/cli/Prompt'
import { createPublicClient, http } from 'viem'
import { reconcileAlmCycle, recoveredPositionState, resolveAlmCycle } from '../alm/recovery'
import { acquireAlmStateLock, loadAlmState, saveAlmState } from '../alm/state'
import { SugarClient } from '../client'
import { normalizeAddress } from '../helpers'
import { optionalValue } from './flags'
import { createFileJournalStore } from '../execution-journal'
import { chainForSettings } from '../send'
import { withoutUrls } from './alm-errors'

function recoveryContext(id: string) {
  const state = loadAlmState()
  const match = Object.entries(state).find(([, entry]) => entry.cycle?.id === id)
  if (!match || !match[1].cycle) throw new Error('ALM cycle not found; run aero alm status')
  const [key, entry] = match
  const cycle = match[1].cycle
  const store = createFileJournalStore()
  const client = createPublicClient({ chain: chainForSettings(cycle.chain), transport: http() })
  return { state, key, entry, cycle, store, client }
}

/**
 * Run `body` while holding the ALM state lock. A failed Effect abandons its generator without
 * running `finally`, so the lock is released by the runtime on success, failure and interruption.
 */
export function withAlmStateLock<A, E, R>(body: () => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => acquireAlmStateLock()),
    body,
    (release) => Effect.sync(release),
  )
}

const recover = Effect.fn('AeroCli.almRecover')(function* (id: string) {
  const { cycle, store, client } = recoveryContext(id)
  const journals = yield* withoutUrls(() => reconcileAlmCycle(cycle, store, client))
  yield* Console.log(JSON.stringify({ cycle, executions: journals.map(({ plan, status, steps }) => ({ id: plan.id, status, steps })) }, null, 2))
  yield* Console.error('Receipts checked without signing. Repair any partial position manually, then use aero alm resolve --id <id> --note <verified outcome>. Unknown submissions must be reconciled first.')
})

export const almRecoverCommand = Command.make('recover', { id: Flag.String('id') }, ({ id }) => withAlmStateLock(() => recover(id)))
  .pipe(Command.withDescription('Reconcile ALM receipts without submitting or restarting any phase'))

const resolve = Effect.fn('AeroCli.almResolve')(function* (id: string, note: string, positionId: string | undefined) {
  const { state, key, entry, cycle, store, client } = recoveryContext(id)
  const journals = yield* withoutUrls(() => reconcileAlmCycle(cycle, store, client))
  yield* Console.log(JSON.stringify({ cycle, steps: journals.map((journal) => journal.steps) }, null, 2))
  const selectedId = positionId ?? cycle.resultPositionId ?? cycle.positionId
  if (!/^[1-9]\d*$/.test(selectedId)) throw new Error('position-id must be a positive NFT id')
  const sugar = new SugarClient(cycle.chain, { account: normalizeAddress(cycle.wallet) })
  const position = yield* withoutUrls(() => sugar.getPositionById(BigInt(selectedId), normalizeAddress(cycle.wallet), normalizeAddress(cycle.pool)))
  if (!position || !position.pool.isCl || position.isAlm || (position.liquidity === 0n && position.staked === 0n)) {
    throw new Error('Recovery needs an owned, funded CL NFT; rebuild the position and pass --position-id')
  }
  yield* Console.log(`Future ALM cycles will track NFT ${selectedId} in pool ${cycle.pool}`)
  if (!process.stdin.isTTY) throw new Error('this command needs an interactive terminal')
  if (!(yield* Prompt.Confirm({ message: 'Have you verified the receipts, balances, NFT ownership and staking, and manually repaired this cycle? Resolving permits future ALM cycles.' }))) return
  const resolved = resolveAlmCycle(cycle, journals, store, note)
  saveAlmState({ ...state, [key]: recoveredPositionState(entry, resolved, position.id) })
  yield* Console.log('Cycle resolved. Unsubmitted steps were cancelled. Attempt cooldowns and caps remain in effect; run aero serve --once in dry-run mode before restarting execution.')
})

export const almResolveCommand = Command.make('resolve', {
  id: Flag.String('id'),
  note: Flag.String('note'),
  positionId: Flag.String('position-id').pipe(Flag.optional, Flag.withDescription('NFT to track after manual repair, defaults to the recorded replacement or original NFT')),
}, ({ id, note, positionId }) => withAlmStateLock(() => resolve(id, note, optionalValue(positionId))))
  .pipe(Command.withDescription('Acknowledge manual ALM recovery without replaying any transactions'))
