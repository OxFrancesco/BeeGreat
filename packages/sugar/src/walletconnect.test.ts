import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { SignClient } from '@walletconnect/sign-client'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Hex } from 'viem'
import { WalletUnavailableError } from './submission-error'
import { deleteWalletConnectRecord, loadWalletConnectRecord, saveWalletConnectRecord } from './wallet'
import { stopWalletConnect, walletConnectSendTransaction } from './walletconnect'

const alice = '0x1111111111111111111111111111111111111111'
const bob = '0x2222222222222222222222222222222222222222'
const hash: Hex = `0x${'1'.repeat(64)}`
const namespaces = (account: string) => ({ eip155: { accounts: [`eip155:8453:${account}`], methods: ['eth_sendTransaction'], events: [] } })

let directory: string
let events: EventEmitter
let asked = Promise.withResolvers<void>()
let answer = Promise.withResolvers<string>()
const init = spyOn(SignClient, 'init')
const previous = process.env.SUGAR_WALLET_DIR

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'sugar-wc-'))
  process.env.SUGAR_WALLET_DIR = directory
  asked = Promise.withResolvers<void>()
  answer = Promise.withResolvers<string>()
  events = new EventEmitter()
  const client: unknown = Object.assign(events, {
    core: { storage: { setItem: async () => {} }, relayer: { transportClose: async () => {} } },
    session: { getAll: () => [{ topic: 't', expiry: Date.now(), namespaces: namespaces(alice), peer: { metadata: { name: 'Phone' } } }] },
    request: () => { asked.resolve(); return answer.promise },
  })
  // SAFETY: only the members above are used while sending.
  init.mockResolvedValue(client as Awaited<ReturnType<typeof SignClient.init>>)
  saveWalletConnectRecord({ version: 1, topic: 't', address: alice, chains: [8453] })
})
afterEach(async () => {
  await stopWalletConnect()
  if (previous === undefined) delete process.env.SUGAR_WALLET_DIR
  else process.env.SUGAR_WALLET_DIR = previous
  rmSync(directory, { recursive: true, force: true })
})
afterAll(() => { init.mockRestore() })

const send = () => walletConnectSendTransaction({ from: alice, to: bob, data: '0x', value: 0n }, 8453, () => {})
const accountsChanged = (data: string[]) => events.emit('session_event', { topic: 't', params: { event: { name: 'accountsChanged', data } } })

test('an account that goes away ends the wait for an answer', async () => {
  for (const [change, message] of [
    [() => { accountsChanged([bob]) }, 'the wallet switched to another account'],
    [() => { accountsChanged([]) }, 'the wallet switched to another account'],
    [() => { events.emit('session_update', { topic: 't', params: { namespaces: namespaces(bob) } }) }, 'the wallet no longer allows this account'],
  ] as const) {
    saveWalletConnectRecord({ version: 1, topic: 't', address: alice, chains: [8453] })
    asked = Promise.withResolvers<void>()
    const sent = send()
    await asked.promise
    change()
    await expect(sent).rejects.toThrow(message)
    expect(loadWalletConnectRecord()).toBeUndefined()
  }
})

test('an event for the account in use keeps the session and still notices a later switch', async () => {
  const sent = send()
  await asked.promise
  accountsChanged([`eip155:8453:${alice}`])
  answer.resolve(hash)
  expect(await sent).toBe(hash)
  expect(loadWalletConnectRecord()?.address).toBe(alice)
  asked = Promise.withResolvers<void>()
  answer = Promise.withResolvers<string>()
  const second = send()
  await asked.promise
  accountsChanged([alice])
  accountsChanged([bob])
  await expect(second).rejects.toThrow('the wallet switched to another account')
})

test('without a session the wallet counts as unavailable', async () => {
  deleteWalletConnectRecord()
  await expect(send()).rejects.toBeInstanceOf(WalletUnavailableError)
})
