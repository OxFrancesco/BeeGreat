import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Command from 'effect/unstable/cli/Command'
import * as Flag from 'effect/unstable/cli/Flag'
import { createPublicClient, http, type Hex } from 'viem'
import { createFileJournalStore } from '../execution-journal'
import { chainForSettings, reconcileHint, sendPlan, type ExecutionJournal, type ExecutionStepState, type PlanJournalStore } from '../send'
import { loadAlmState } from '../alm/state'
import { confirmPrompt } from '../wallet'
import { optionalValue } from './flags'
import { fromPromise, resolveSigner } from './run-action'

type ExecutionTools = {
  store: PlanJournalStore
  /** Ask a person at a terminal. Fails when there is none. */
  confirm: (question: string) => Promise<boolean>
  log: (line: string) => void
}

function activeExecution(store: PlanJournalStore, id: string): ExecutionJournal {
  const entry = store.load(id)
  if (!entry) throw new Error('Execution not found')
  if (entry.status !== 'active') throw new Error('Execution is not active')
  return entry
}

/**
 * Change an execution a person reviewed. The lock is taken only after their answer, so Ctrl+C at
 * the question cannot leave it behind, and nothing is saved if the execution changed meanwhile.
 */
function changeExecution(store: PlanJournalStore, reviewed: ExecutionJournal, change: (current: ExecutionJournal) => ExecutionJournal): void {
  const release = store.acquire(reviewed.plan.chainId, reviewed.plan.sender)
  try {
    const current = activeExecution(store, reviewed.plan.id)
    if (JSON.stringify(current.steps) !== JSON.stringify(reviewed.steps)) throw new Error('The execution changed while you were deciding; review it again')
    store.save(change(current))
  } finally {
    release()
  }
}

export async function cancelExecution(id: string, { store, confirm, log }: ExecutionTools): Promise<void> {
  const reviewed = structuredClone(activeExecution(store, id))
  const unknown = reviewed.steps.findIndex((step) => step.kind === 'submitted' || step.kind === 'submitting')
  if (unknown !== -1) throw new Error(`Cannot cancel an unknown or pending submission; ${reconcileHint(id, unknown)}`)
  if (!(await confirm('Cancel the remaining unsubmitted steps? Confirmed transactions cannot be undone.'))) return
  changeExecution(store, reviewed, (current) => ({ ...current, status: 'cancelled' }))
  log('Unsubmitted steps cancelled.')
}

export type ReconcileInput = {
  id: string
  /** Step number, starting at 1. */
  step: number
  hash?: string
  notSent: boolean
}

type ChainTransaction = { from: string; to: string | null; input: string; value: bigint }

/**
 * Record what really happened to a step whose outcome is unknown, as the person found it in their
 * wallet: the hash it was sent with, or that it was never sent.
 */
export async function reconcileExecution(
  input: ReconcileInput,
  tools: ExecutionTools & { findTransaction: (chainId: number, hash: Hex) => Promise<ChainTransaction | undefined> },
): Promise<void> {
  const { store, confirm, log } = tools
  if ((input.hash !== undefined) === input.notSent) throw new Error('pass either --hash <0x...> or --not-sent')
  const reviewed = structuredClone(activeExecution(store, input.id))
  const { plan, steps } = reviewed
  if (!Number.isInteger(input.step) || input.step < 1 || input.step > steps.length) throw new Error(`this execution has steps 1 to ${steps.length}`)
  const index = input.step - 1
  const state = steps[index]
  const { transaction } = plan.steps[index]
  if (state.kind !== 'submitting' && state.kind !== 'submitted') throw new Error(`Step ${input.step} is ${state.kind}; only an unknown or pending submission can be reconciled`)
  log(`Chain ${plan.chainId}, sender ${plan.sender}\nStep ${input.step} of ${steps.length}: ${JSON.stringify({ ...transaction, value: transaction.value.toString() })}`)
  const record = (next: ExecutionStepState) => changeExecution(store, reviewed, (current) => ({ ...current, steps: current.steps.map((step, position) => position === index ? next : step) }))

  if (input.hash !== undefined) {
    if (!/^0x[0-9a-f]{64}$/i.test(input.hash)) throw new Error('--hash must be a 0x transaction hash')
    const hash: Hex = `0x${input.hash.slice(2).toLowerCase()}`
    const owner = steps.findIndex((step, position) => position !== index && 'hash' in step && step.hash.toLowerCase() === hash)
    if (owner !== -1) throw new Error(`Step ${owner + 1} already has this hash`)
    const found = await tools.findTransaction(plan.chainId, hash)
    if (!found) log('Warning: the RPC does not know this transaction.')
    else if (found.from.toLowerCase() !== transaction.from.toLowerCase() || found.to?.toLowerCase() !== transaction.to.toLowerCase()
      || found.input.toLowerCase() !== transaction.data.toLowerCase() || found.value !== transaction.value) {
      log('Warning: this transaction does not match the step. Its sender, target, amount or data differs.')
    }
    if (!(await confirm(`Record ${hash} as step ${input.step}?`))) return
    record({ kind: 'submitted', hash })
    log(`Recorded. Run aero executions resume --id ${input.id} to check its receipt.`)
    return
  }

  if (state.kind === 'submitted' && await tools.findTransaction(plan.chainId, state.hash)) {
    throw new Error(`The network has ${state.hash}, so this step was sent. Run aero executions resume --id ${input.id}`)
  }
  if (!(await confirm(`Are you sure step ${input.step} was never sent? If it was, resuming this plan can send it twice.`))) return
  record({ kind: 'ready' })
  log(`Step ${input.step} is unsent again. Run aero executions resume --id ${input.id}, or aero executions cancel --id ${input.id}.`)
}

async function findTransaction(chainId: number, hash: Hex): Promise<ChainTransaction | undefined> {
  const client = createPublicClient({ chain: chainForSettings(chainId), transport: http() })
  try {
    return await client.getTransaction({ hash })
  } catch (cause) {
    if (cause instanceof Error && cause.name === 'TransactionNotFoundError') return undefined
    throw new Error(`the RPC could not look up ${hash}; try again when it answers`, { cause })
  }
}

const fileTools = (): ExecutionTools => ({ store: createFileJournalStore(), confirm: confirmPrompt, log: console.error })

const list = Command.make('list', {}, Effect.fn(function* () {
  const entries = createFileJournalStore().list().map(({ plan, status, steps }) => ({
    id: plan.id, chain: plan.chainId, sender: plan.sender, status, steps,
  }))
  yield* Console.log(JSON.stringify(entries, null, 2))
})).pipe(Command.withDescription('List persisted executions and known transaction hashes'))

const resume = Command.make('resume', { id: Flag.String('id') }, Effect.fn(function* ({ id }) {
  const store = createFileJournalStore()
  const entry = store.load(id)
  if (!entry) throw new Error('Execution not found')
  if (Object.values(loadAlmState()).some((state) => state.cycle?.phases.some((phase) => phase.executionId === id))) {
    throw new Error('ALM phases cannot be resumed independently; use aero alm recover and manually repair the cycle')
  }
  yield* Console.error(`Chain ${entry.plan.chainId}, sender ${entry.plan.sender}\n${JSON.stringify(entry.steps, null, 2)}`)
  if (!(yield* fromPromise(() => confirmPrompt('Reconcile receipts and continue unsubmitted steps of this reviewed plan?')))) return
  const signer = yield* resolveSigner()
  const hashes = yield* fromPromise(() => sendPlan({ plan: entry.plan, signer, store, log: console.error }))
  yield* Console.log(JSON.stringify({ status: 'complete', hashes }))
})).pipe(Command.withDescription('Resume a saved plan without resending submitted transactions'))

const cancel = Command.make('cancel', { id: Flag.String('id') }, Effect.fn(function* ({ id }) {
  yield* fromPromise(() => cancelExecution(id, fileTools()))
})).pipe(Command.withDescription('Cancel only steps that have not been submitted'))

const reconcile = Command.make('reconcile', {
  id: Flag.String('id'),
  step: Flag.Int('step').pipe(Flag.withDescription('Step number, starting at 1')),
  hash: Flag.String('hash').pipe(Flag.withMetavar('<0x hash>'), Flag.optional, Flag.withDescription('The transaction hash your wallet shows for this step')),
  notSent: Flag.Boolean('not-sent').pipe(Flag.withDefault(false), Flag.withDescription('The wallet never sent this step')),
}, Effect.fn(function* ({ id, step, hash, notSent }) {
  yield* fromPromise(() => reconcileExecution({ id, step, hash: optionalValue(hash), notSent }, { ...fileTools(), findTransaction }))
})).pipe(Command.withDescription('Record what happened to a step whose outcome is unknown'))

export const executionCommand = Command.make('executions').pipe(
  Command.withDescription('Inspect, reconcile, and cancel persisted transaction plans'),
  Command.withSubcommands([list, resume, cancel, reconcile]),
)
