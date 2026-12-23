import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unwatchFile, watchFile, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { getAddress, type Address } from 'viem'
import * as Schema from 'effect/Schema'
import { validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'
import { browserWalletRecordSchema, type BrowserWalletRecord } from './browser-wallet-protocol'

const walletEvents = new EventEmitter()
export function onWalletChange(listener: () => void): () => void {
  walletEvents.on('change', listener)
  const paths = ['browser-wallet.json', 'walletconnect-session.json'].map((name) => join(walletDir(), name))
  for (const path of paths) watchFile(path, { persistent: false, interval: 500 }, listener)
  return () => {
    walletEvents.off('change', listener)
    for (const path of paths) unwatchFile(path, listener)
  }
}

export function parseMnemonic(value: string): string {
  const mnemonic = value.normalize('NFKD').trim().toLowerCase().replace(/\s+/g, ' ')
  if (!validateMnemonic(mnemonic, wordlist)) throw new Error('Invalid BIP-39 mnemonic: check the words and checksum')
  return mnemonic
}

/**
 * Wallet storage for the sugar-ts / aero CLI.
 *
 * Local wallets keep the mnemonic sealed with scrypt + AES-256-GCM. The
 * sealed payload lives in the macOS login Keychain, which does not sync to
 * other devices, and falls back to a 0600 file on other platforms. The
 * plaintext mnemonic never touches disk and never leaves this process.
 */

const SCRYPT_N = 1 << 15
const SCRYPT_R = 8
const SCRYPT_P = 1
const KEYCHAIN_SERVICE = 'beegreat-sugar-cli'
const KEYCHAIN_ACCOUNT = 'local-wallet'

export type SealedSecret = {
  v: 1
  kdf: 'scrypt'
  n: number
  r: number
  p: number
  salt: string
  iv: string
  tag: string
  ciphertext: string
}

export function sealSecret(secret: string, passphrase: string): SealedSecret {
  if (!passphrase) throw new Error('a passphrase is required to encrypt the wallet')
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = scryptSync(passphrase, salt, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 128 * 1024 * 1024 })
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
  return {
    v: 1, kdf: 'scrypt', n: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P,
    salt: salt.toString('base64'), iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64'),
  }
}

export function openSecret(sealed: SealedSecret, passphrase: string): string {
  const key = scryptSync(passphrase, Buffer.from(sealed.salt, 'base64'), 32, { N: sealed.n, r: sealed.r, p: sealed.p, maxmem: 128 * 1024 * 1024 })
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'))
  try {
    return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, 'base64')), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('wrong passphrase (or the stored wallet is corrupted)')
  }
}

export type LocalWalletRecord = {
  version: 1
  kind: 'mnemonic'
  address: Address
  sealed: SealedSecret
}

type WalletConnectIdentity = {
  topic: string
  address: Address
  chains: number[]
  peer?: string
}

export type WalletConnectRecord = WalletConnectIdentity & (
  | { version: 1 }
  | { version: 2; accounts: { chainId: number; address: Address }[] }
)

const walletConnectIdentitySchema = Schema.Struct({
  topic: Schema.NonEmptyString,
  address: Schema.String,
  chains: Schema.Array(Schema.Int.check(Schema.isGreaterThan(0))),
  peer: Schema.optionalKey(Schema.String),
})
const walletConnectRecordSchema = Schema.Union([
  Schema.Struct({ ...walletConnectIdentitySchema.fields, version: Schema.Literal(1) }),
  Schema.Struct({ ...walletConnectIdentitySchema.fields, version: Schema.Literal(2), accounts: Schema.Array(Schema.Struct({
    chainId: Schema.Int.check(Schema.isGreaterThan(0)), address: Schema.String,
  })) }),
])

export type ActiveWallet =
  | { source: 'local'; address: Address }
  | { source: 'browser'; address: Address; peer: string }
  | { source: 'walletconnect'; address: Address; topic: string; chains: number[]; peer?: string }

export function walletDir(): string {
  return process.env.SUGAR_WALLET_DIR ?? join(homedir(), '.config', 'sugar-ts')
}

/** Create a directory only its owner can use. One that already exists is tightened to 0700. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
}

/** Create the directory of a file. The wallet directory is tightened to 0700, any other keeps the mode it has. */
export function prepareFileDir(path: string): void {
  const dir = dirname(path)
  if (resolve(dir) === resolve(walletDir())) ensurePrivateDir(dir)
  else mkdirSync(dir, { recursive: true, mode: 0o700 })
}

/** Replace a file with a new 0600 one, so wider permissions on the old file never apply to the new contents. */
export function replacePrivateFile(path: string, contents: string): void {
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, contents)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temporary, path)
  } catch (cause) {
    rmSync(temporary, { force: true })
    throw cause
  }
  // Without this a power cut can bring the old file back. Windows cannot open a directory.
  if (process.platform === 'win32') return
  const directory = openSync(dirname(path), 'r')
  try { fsyncSync(directory) } finally { closeSync(directory) }
}

function writePrivateFile(path: string, contents: string): void {
  ensurePrivateDir(dirname(path))
  replacePrivateFile(path, contents)
}

/** A wallet's own name, which anyone can choose, without characters a terminal would hide or act on. */
export function cleanPeerName(name: string): string {
  return Array.from(name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '')).slice(0, 120).join('').trim() || 'wallet'
}

function security(args: string[]): string {
  return execFileSync('security', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function keychainAvailable(): boolean {
  if (process.env.SUGAR_WALLET_NO_KEYCHAIN === '1') return false
  if (process.platform !== 'darwin') return false
  try {
    execFileSync('which', ['security'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function fallbackPath(): string {
  return join(walletDir(), 'wallet.enc')
}

export function saveLocalWallet(record: LocalWalletRecord): void {
  const payload = Buffer.from(JSON.stringify(record), 'utf8').toString('base64')
  if (keychainAvailable()) {
    security(['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w', payload])
    return
  }
  writePrivateFile(fallbackPath(), payload)
}

export function loadLocalWallet(): LocalWalletRecord | undefined {
  let payload: string | undefined
  if (keychainAvailable()) {
    try {
      payload = security(['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w']).trim()
    } catch {
      payload = undefined
    }
  }
  if (!payload && existsSync(fallbackPath())) payload = readFileSync(fallbackPath(), 'utf8').trim()
  if (!payload) return undefined
  try {
    // SAFETY: the payload is only ever written by saveLocalWallet, which
    // serializes a LocalWalletRecord; unreadable payloads throw below.
    return JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as LocalWalletRecord
  } catch {
    throw new Error('stored wallet payload is not readable; re-run wallet restore')
  }
}

export function deleteLocalWallet(): boolean {
  let removed = false
  if (keychainAvailable()) {
    try {
      security(['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT])
      removed = true
    } catch { /* nothing stored in the keychain */ }
  }
  if (existsSync(fallbackPath())) {
    rmSync(fallbackPath())
    removed = true
  }
  return removed
}

function wcPath(): string {
  return join(walletDir(), 'walletconnect-session.json')
}

export function saveWalletConnectRecord(record: WalletConnectRecord): void {
  writePrivateFile(wcPath(), JSON.stringify(record, null, 2))
}

export function loadWalletConnectRecord(): WalletConnectRecord | undefined {
  if (!existsSync(wcPath())) return undefined
  try {
    const record = Schema.decodeUnknownSync(walletConnectRecordSchema)(JSON.parse(readFileSync(wcPath(), 'utf8')))
    const identity = { ...record, address: getAddress(record.address), chains: [...record.chains] }
    if (record.peer !== undefined) identity.peer = cleanPeerName(record.peer)
    if (record.version === 1) return { ...identity, version: 1 }
    return { ...identity, version: 2, accounts: record.accounts.map((account) => ({ ...account, address: getAddress(account.address) })) }
  } catch {
    return undefined
  }
}

export function deleteWalletConnectRecord(): boolean {
  if (!existsSync(wcPath())) return false
  rmSync(wcPath())
  return true
}

export function saveBrowserWalletRecord(record: BrowserWalletRecord): void {
  writePrivateFile(join(walletDir(), 'browser-wallet.json'), JSON.stringify(Schema.decodeUnknownSync(browserWalletRecordSchema)(record)))
  walletEvents.emit('change')
}

export function loadBrowserWalletRecord(): BrowserWalletRecord | undefined {
  const path = join(walletDir(), 'browser-wallet.json')
  if (!existsSync(path)) return undefined
  try { return Schema.decodeUnknownSync(browserWalletRecordSchema)(JSON.parse(readFileSync(path, 'utf8'))) }
  catch { return undefined }
}

export function deleteBrowserWalletRecord(): boolean {
  const path = join(walletDir(), 'browser-wallet.json')
  if (!existsSync(path)) return false
  rmSync(path)
  walletEvents.emit('change')
  return true
}

/** An explicitly selected external wallet takes precedence over the stored local wallet. */
export function getActiveWallet(): ActiveWallet | undefined {
  const browser = loadBrowserWalletRecord()
  if (browser) return { source: 'browser', address: getAddress(browser.address), peer: browser.peer }
  const wc = loadWalletConnectRecord()
  if (wc) return { source: 'walletconnect', address: wc.address, topic: wc.topic, chains: wc.chains, peer: wc.peer }
  const local = loadLocalWallet()
  if (local) return { source: 'local', address: local.address }
  return undefined
}

export function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

let promptActive = false
let pendingPromptInput = ''

/** Read one line without transferring ownership of the process input stream. */
export async function promptLine(label: string, hidden = false): Promise<string> {
  const stdin = process.stdin
  const stdout = process.stdout
  if (!stdin.isTTY) throw new Error('this command needs an interactive terminal')
  if (promptActive) throw new Error('another terminal prompt is active')
  promptActive = true
  const wasRaw = stdin.isRaw
  // Raw mode first: until then the terminal echoes what is typed, hidden input included.
  stdin.setRawMode(true)
  stdout.write(label)
  try {
    return await new Promise<string>((resolve, reject) => {
      let value = ''
      const decoder = new TextDecoder()
      const cleanup = () => {
        stdin.off('data', onData)
        stdin.off('error', onError)
        stdin.off('end', onEnd)
      }
      const finish = (error?: Error) => {
        cleanup()
        if (error) reject(error)
        else { stdout.write('\n'); resolve(value) }
      }
      const consume = (text: string) => {
        const chars = Array.from(text)
        for (let i = 0; i < chars.length; i++) {
          const char = chars[i]!
          const byte = char.codePointAt(0)!
          if (byte === 0x03) { pendingPromptInput = ''; finish(new Error('cancelled')); return }
          if (byte === 0x0d || byte === 0x0a) {
            const start = byte === 0x0d && chars[i + 1] === '\n' ? i + 2 : i + 1
            pendingPromptInput = chars.slice(start).join('')
            finish()
            return
          }
          if (byte === 0x7f || byte === 0x08) {
            if (value.length > 0) {
              value = Array.from(value).slice(0, -1).join('')
              if (!hidden) stdout.write('\b \b')
            }
          } else if (byte >= 0x20) {
            value += char
            if (!hidden) stdout.write(char)
          }
        }
      }
      const onData = (chunk: Buffer) => consume(decoder.decode(chunk, { stream: true }))
      const onError = (error: Error) => finish(error)
      const onEnd = () => finish(new Error('terminal input ended'))
      stdin.on('data', onData)
      stdin.once('error', onError)
      stdin.once('end', onEnd)
      stdin.resume()
      if (pendingPromptInput) {
        const pending = pendingPromptInput
        pendingPromptInput = ''
        consume(pending)
      }
    })
  } finally {
    stdin.setRawMode(wasRaw)
    stdin.pause()
    promptActive = false
  }
}

export async function confirmPrompt(question: string): Promise<boolean> {
  const answer = (await promptLine(`${question} [y/N] `)).trim().toLowerCase()
  return answer === 'y' || answer === 'yes'
}
