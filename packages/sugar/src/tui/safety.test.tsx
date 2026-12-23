import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { act } from 'react'
import { testRender } from '@opentui/react/test-utils'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as journal from '../execution-journal'
import * as external from '../external-wallet-signer'
import * as send from '../send'
import * as wallet from '../wallet'
import type { SugarJson } from '../types'
import { App } from './app'
import { AppProvider } from './store'
import * as sugar from './sugar'

const sender = '0x1111111111111111111111111111111111111111'
const pool = '0x2222222222222222222222222222222222222222'
const planResult: SugarJson = { transaction_steps: [{ role: 'action', transaction: { from: sender, to: sender, data: '0x', value: '5000000000000000' } }] }

let directory: string
let restore: (() => void)[]
const saved = { dir: process.env.SUGAR_WALLET_DIR, keychain: process.env.SUGAR_WALLET_NO_KEYCHAIN }

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'aero-tui-safety-'))
  process.env.SUGAR_WALLET_DIR = directory
  process.env.SUGAR_WALLET_NO_KEYCHAIN = '1'
  const mocks = [
    spyOn(sugar, 'warmChain').mockImplementation(() => {}),
    spyOn(sugar, 'fetchTuiLlama').mockResolvedValue(undefined),
    spyOn(sugar, 'tuiTokenCatalog').mockResolvedValue([]),
    spyOn(sugar, 'clearTuiPrefetch').mockResolvedValue(undefined),
  ]
  restore = mocks.map((mock) => () => mock.mockRestore())
})

afterEach(() => {
  for (const undo of restore) undo()
  if (saved.dir === undefined) delete process.env.SUGAR_WALLET_DIR
  else process.env.SUGAR_WALLET_DIR = saved.dir
  if (saved.keychain === undefined) delete process.env.SUGAR_WALLET_NO_KEYCHAIN
  else process.env.SUGAR_WALLET_NO_KEYCHAIN = saved.keychain
  rmSync(directory, { recursive: true, force: true })
})

const enter = { key: 'RETURN' }
const down = { key: 'ARROW_DOWN' }
const escape = { key: 'ESCAPE' }

async function start() {
  let quits = 0
  const ui = await act(() => testRender(<AppProvider onQuit={() => { quits += 1 }}><App /></AppProvider>, { width: 80, height: 24, kittyKeyboard: true, exitOnCtrlC: false }))
  /** Everything passed in one call reaches the app before React renders again. */
  const chunk = async (...keys: ({ key: string } | { ctrl: string } | { text: string })[]) => {
    await act(async () => {
      for (const key of keys) {
        if ('key' in key) ui.mockInput.pressKey(key.key)
        else if ('ctrl' in key) ui.mockInput.pressKey(key.ctrl, { ctrl: true })
        else await ui.mockInput.typeText(key.text)
      }
    })
    await act(async () => { await ui.renderOnce() })
    await ui.renderOnce()
  }
  const open = async (screen: string) => {
    await chunk({ ctrl: 'k' })
    await chunk({ text: screen })
    await chunk(enter)
  }
  await act(async () => { await ui.renderOnce() })
  return { chunk, open, frame: () => ui.captureCharFrame(), quits: () => quits, close: () => act(async () => { ui.renderer.destroy() }) }
}

function mockPlan() {
  const broadcast = Promise.withResolvers<`0x${string}`[]>()
  const sendPlan = spyOn(send, 'sendPlan').mockImplementation(() => broadcast.promise)
  const request = spyOn(sugar, 'runTuiAction').mockResolvedValue(planResult)
  restore.push(() => sendPlan.mockRestore(), () => request.mockRestore())
  return { broadcast, sendPlan }
}

test('a double enter signs once, and the palette and quit wait for the broadcast', async () => {
  const active = spyOn(wallet, 'getActiveWallet').mockReturnValue({ source: 'browser', address: sender, peer: 'Rabby' })
  const signer = spyOn(external, 'externalWalletSigner').mockReturnValue({ address: sender, describe: 'test', send: async () => { throw new Error('must not send') } })
  restore.push(() => active.mockRestore(), () => signer.mockRestore())
  const { broadcast, sendPlan } = mockPlan()
  const ui = await start()
  try {
    await ui.open('Claim fees')
    await ui.chunk({ text: pool })
    await ui.chunk(down)
    await ui.chunk({ text: '1' })
    await ui.chunk({ ctrl: 'r' })
    expect(ui.frame()).toContain('Plan: claim-fees')
    expect(ui.frame()).toContain('sends 0.005 ETH')
    await ui.chunk(enter, enter, { ctrl: 'k' })
    expect(sendPlan).toHaveBeenCalledTimes(1)
    expect(ui.frame()).toContain('Signing and broadcasting')
    expect(ui.frame()).not.toContain('What do you want to do?')
    await ui.chunk({ ctrl: 'k' })
    expect(ui.frame()).not.toContain('What do you want to do?')
    await ui.chunk({ ctrl: 'c' })
    expect(ui.quits()).toBe(0)
    expect(ui.frame()).toContain('Press ctrl+c again')
    await ui.chunk({ ctrl: 'c' })
    expect(ui.quits()).toBe(1)
    broadcast.resolve(['0xabc'])
    await ui.chunk()
    expect(ui.frame()).toContain('Sent and confirmed')
    await ui.chunk({ ctrl: 'c' })
    expect(ui.quits()).toBe(2)
  } finally { await ui.close() }
})

test('a double enter on a local wallet opens one unlock prompt and broadcasts once', async () => {
  const sealed = wallet.sealSecret('test test test test test test test test test test test junk', 'passphrase')
  const active = spyOn(wallet, 'getActiveWallet').mockReturnValue({ source: 'local', address: sender })
  const local = spyOn(wallet, 'loadLocalWallet').mockReturnValue({ version: 1, kind: 'mnemonic', address: sender, sealed })
  restore.push(() => active.mockRestore(), () => local.mockRestore())
  const { broadcast, sendPlan } = mockPlan()
  const ui = await start()
  try {
    await ui.open('Swap')
    const [tokenIn, tokenOut] = ['0x4200000000000000000000000000000000000006', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913']
    await ui.chunk({ text: tokenIn })
    await ui.chunk(down)
    await ui.chunk({ text: tokenOut })
    await ui.chunk(down)
    // The last digit and ctrl+r arrive together; the plan must see the whole amount.
    await ui.chunk({ text: '100' }, { ctrl: 'r' })
    expect(sugar.runTuiAction).toHaveBeenLastCalledWith('swap', expect.objectContaining({ amount: '100' }), { fresh: false })
    await ui.chunk(enter, enter)
    expect(ui.frame()).toContain('Wallet passphrase')
    await ui.chunk(escape)
    expect(ui.frame()).not.toContain('Wallet passphrase')
    await ui.chunk(enter)
    await ui.chunk({ text: 'passphrase' }, enter, enter)
    expect(ui.frame()).not.toContain('Wallet passphrase')
    expect(sendPlan).toHaveBeenCalledTimes(1)
    broadcast.reject(new Error('rejected in wallet'))
    await ui.chunk()
    expect(ui.frame()).toContain('Broadcast failed')
    // The plan is back and can be signed again, because it is not cancelled.
    await ui.chunk(enter)
    expect(ui.frame()).toContain('Wallet passphrase')
    // Once sending cancelled it, signing could only be refused, so the form is back instead.
    const { plan } = sendPlan.mock.calls[0]![0]
    sendPlan.mockImplementation(async () => {
      journal.createFileJournalStore().save({ plan, status: 'cancelled', steps: plan.steps.map(() => ({ kind: 'ready' as const })) })
      throw new Error('rejected in wallet')
    })
    await ui.chunk({ text: 'passphrase' }, enter)
    await ui.chunk()
    expect(sendPlan).toHaveBeenCalledTimes(2)
    expect(ui.frame()).not.toContain('Plan: swap')
    expect(ui.frame()).toContain('Amount')
  } finally { await ui.close() }
})

test('escape leaves a slow request, and its late answer stays away', async () => {
  const slow = Promise.withResolvers<SugarJson>()
  const request = spyOn(sugar, 'runTuiAction').mockImplementation(() => slow.promise)
  restore.push(() => request.mockRestore())
  const ui = await start()
  try {
    await ui.open('Voting epochs')
    await ui.open('Tokens')
    await ui.chunk({ ctrl: 'r' })
    expect(ui.frame()).toContain('esc cancel')
    await ui.chunk(escape)
    expect(ui.frame()).not.toContain('Fetching')
    slow.resolve([{ late: 'answer' }])
    await ui.chunk()
    expect(ui.frame()).not.toContain('late')
  } finally { await ui.close() }
})

test('switching chain on Analytics drops the old numbers at once', async () => {
  const load = spyOn(sugar, 'loadTuiAnalytics').mockImplementation((chain, onUpdate) => {
    const report = { chain, chainName: String(chain), loadedAt: Date.now(), errors: [], llama: { protocol: 'Aerodrome', chain: 'base', tvlNow: 123_450_000, weeks: [] } }
    if (chain !== 8453) return { promise: new Promise(() => {}), cancel: () => {} }
    onUpdate(report)
    return { promise: Promise.resolve(report), cancel: () => {} }
  })
  restore.push(() => load.mockRestore())
  const ui = await start()
  try {
    await ui.open('Analytics')
    expect(ui.frame()).toContain('$123.45M')
    await ui.open('Switch chain')
    await ui.chunk({ text: '10' })
    await ui.chunk(enter)
    expect(load).toHaveBeenLastCalledWith(10, expect.any(Function), false)
    expect(ui.frame()).not.toContain('$123.45M')
    expect(ui.frame()).toContain('Loading Sugar')
  } finally { await ui.close() }
})

test.each([['garbage', '%%% not a wallet %%%'], ['a record without an address', Buffer.from('{}').toString('base64')]])('a stored wallet that is %s can be removed on the wallet screen', async (_, content) => {
  const file = join(directory, 'wallet.enc')
  writeFileSync(file, content)
  const ui = await start()
  try {
    await ui.open('Wallet')
    expect(ui.frame()).toContain('cannot be read')
    expect(ui.frame()).toContain('Restore local wallet')
    await ui.chunk({ key: 'ARROW_UP' })
    await ui.chunk(enter)
    expect(ui.frame()).toContain('Delete local wallet?')
    await ui.chunk({ key: 'y' })
    expect(existsSync(file)).toBe(false)
    expect(ui.frame()).not.toContain('cannot be read')
  } finally { await ui.close() }
})

test('positions without a wallet asks for one and sends no request', async () => {
  const browse = spyOn(sugar, 'subscribeTuiAction').mockImplementation(() => () => {})
  restore.push(() => browse.mockRestore())
  const ui = await start()
  try {
    await ui.open('Positions')
    expect(ui.frame()).toContain('Connect a wallet to see positions')
    expect(browse).not.toHaveBeenCalled()
  } finally { await ui.close() }
})

test('depositing from a concentrated pool shows its range fields', async () => {
  const browse = spyOn(sugar, 'subscribeTuiAction').mockImplementation((_action, _parameters, listener) => {
    listener({ data: [{ lp: pool, symbol: 'CL100-WETH/USDC', tvl: 1_000, is_cl: true, gauge_alive: true, type_label: 'CL' }], stale: false, refreshing: false })
    return () => {}
  })
  restore.push(() => browse.mockRestore())
  const ui = await start()
  try {
    await ui.open('Pools')
    await ui.chunk(enter)
    expect(ui.frame()).toContain('Deposit liquidity')
    await ui.chunk(enter)
    expect(ui.frame()).toContain('Price lower')
    expect(ui.frame()).toContain('Price upper')
  } finally { await ui.close() }
})
