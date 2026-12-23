import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Address, Hex } from 'viem'
import { createFileJournalStore } from '../execution-journal'
import { createExecutionPlan, type ExecutionStepState } from '../send'
import { cancelExecution, reconcileExecution, type ReconcileInput } from './execution-commands'

const sender: Address = '0x1111111111111111111111111111111111111111'
const target: Address = '0x2222222222222222222222222222222222222222'
const hash: Hex = `0x${'ab'.repeat(32)}`, other: Hex = `0x${'cd'.repeat(32)}`
const onChain = { from: sender, to: target, input: '0x1234', value: 5n }

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'sugar-executions-')); process.env.SUGAR_WALLET_DIR = root })
afterEach(() => { delete process.env.SUGAR_WALLET_DIR; rmSync(root, { recursive: true, force: true }) })

function setup(steps: ExecutionStepState[]) {
  const store = createFileJournalStore()
  const plan = createExecutionPlan({ chainId: 8453, sender, steps: steps.map(() => ({ role: 'action', transaction: { from: sender, to: target, data: '0x1234', value: 5n } })) })
  store.save({ plan, status: 'active', steps })
  const lines: string[] = [], questions: string[] = []
  const locks = () => readdirSync(join(root, 'executions')).filter((name) => name.endsWith('.lock')).length
  const tools = (answer: boolean | Error, found?: typeof onChain) => ({
    store, log: (line: string) => { lines.push(line) },
    confirm: async (question: string) => {
      questions.push(question)
      // Ctrl+C here must find nothing to clean up.
      expect(locks()).toBe(0)
      if (answer instanceof Error) throw answer
      return answer
    },
    findTransaction: async () => found,
  })
  const reconcile = (input: Omit<ReconcileInput, 'id'>, answer: boolean | Error = true, found?: typeof onChain) => reconcileExecution({ id: plan.id, ...input }, tools(answer, found))
  return { store, id: plan.id, lines, questions, locks, tools, reconcile, steps: () => store.load(plan.id)?.steps }
}

describe('executions reconcile', () => {
  test('records the hash of an unknown submission after a confirmation', async () => {
    const run = setup([{ kind: 'confirmed', hash: other }, { kind: 'submitting' }])
    await run.reconcile({ step: 2, hash: hash.toUpperCase().replace('0X', '0x'), notSent: false }, true, onChain)
    expect(run.steps()).toEqual([{ kind: 'confirmed', hash: other }, { kind: 'submitted', hash }])
    expect(run.lines.some((line) => line.includes('Warning'))).toBe(false)
    expect(run.locks()).toBe(0)
  })

  test('warns about a transaction that differs or is unknown', async () => {
    for (const [found, warning] of [[{ ...onChain, value: 6n }, 'does not match'], [undefined, 'does not know']] as const) {
      const run = setup([{ kind: 'submitting' }])
      await run.reconcile({ step: 1, hash, notSent: false }, false, found)
      expect(run.lines.join('\n')).toContain(warning)
      expect(run.steps()).toEqual([{ kind: 'submitting' }])
    }
  })

  test('frees a step that was never sent, unless the network has it', async () => {
    const run = setup([{ kind: 'submitted', hash }])
    await expect(run.reconcile({ step: 1, notSent: true }, true, onChain)).rejects.toThrow('was sent')
    expect(run.questions).toEqual([])
    await run.reconcile({ step: 1, notSent: true })
    expect(run.steps()).toEqual([{ kind: 'ready' }])
    await cancelExecution(run.id, run.tools(true))
    expect(run.store.load(run.id)?.status).toBe('cancelled')
  })

  test('changes nothing without a clear answer or with bad input', async () => {
    const run = setup([{ kind: 'confirmed', hash: other }, { kind: 'submitting' }])
    const before = run.steps()
    await run.reconcile({ step: 2, notSent: true }, false)
    await expect(run.reconcile({ step: 2, notSent: true }, new Error('cancelled'))).rejects.toThrow('cancelled')
    for (const [input, message] of [
      [{ step: 2, notSent: false }, 'either'], [{ step: 2, hash, notSent: true }, 'either'], [{ step: 3, notSent: true }, 'steps 1 to 2'], [{ step: 0, notSent: true }, 'steps 1 to 2'],
      [{ step: 1, notSent: true }, 'Step 1 is confirmed'], [{ step: 2, hash: '0x12', notSent: false }, 'must be'], [{ step: 2, hash: other, notSent: false }, 'Step 1 already'],
    ] as const) await expect(run.reconcile(input)).rejects.toThrow(message)
    expect(run.steps()).toEqual(before)
    expect(run.locks()).toBe(0)
  })

  test('leaves an execution alone that changed during the question', async () => {
    const run = setup([{ kind: 'submitting' }])
    const tools = run.tools(true)
    const confirm = async () => {
      run.store.save({ ...run.store.load(run.id)!, steps: [{ kind: 'submitted', hash: other }] })
      return true
    }
    await expect(reconcileExecution({ id: run.id, step: 1, notSent: true }, { ...tools, confirm })).rejects.toThrow('changed while')
    expect(run.steps()).toEqual([{ kind: 'submitted', hash: other }])
    expect(run.locks()).toBe(0)
  })
})

describe('confirmations', () => {
  test('cancel refuses unknown submissions and points to reconcile', async () => {
    const run = setup([{ kind: 'submitting' }])
    await expect(cancelExecution(run.id, run.tools(true))).rejects.toThrow(`aero executions reconcile --id ${run.id} --step 1`)
  })

  test.each(['resume', 'cancel', 'reconcile'])('%s needs a terminal: a piped yes is refused', async (command) => {
    const run = setup([{ kind: command === 'reconcile' ? 'submitting' : 'ready' }])
    const before = JSON.stringify(run.store.load(run.id)?.steps)
    const child = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'cli.ts'), 'executions', command, '--id', run.id, ...command === 'reconcile' ? ['--step', '1', '--not-sent'] : []], {
      stdin: new TextEncoder().encode('y\n'), stdout: 'pipe', stderr: 'pipe', env: { ...process.env, SUGAR_WALLET_DIR: root },
    })
    const output = await new Response(child.stdout).text() + await new Response(child.stderr).text()
    expect(await child.exited).not.toBe(0)
    expect(output).toContain('interactive terminal')
    expect(JSON.stringify(run.store.load(run.id)?.steps)).toBe(before)
    expect(run.store.load(run.id)?.status).toBe('active')
    expect(run.locks()).toBe(0)
  }, 30_000)
})
