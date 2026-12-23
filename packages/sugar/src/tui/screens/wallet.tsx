import { TextAttributes } from '@opentui/core'
import { useKeyboard } from '@opentui/react'
import { useEffect, useRef, useState } from 'react'
import { isAddress, type Address } from 'viem'
import { formatCliError } from '../../cli'
import { terminalScalar } from '../../send'
import { deleteLocalWallet, loadBrowserWalletRecord, loadLocalWallet, loadWalletConnectRecord, parseMnemonic, saveLocalWallet, sealSecret, walletDir, type LocalWalletRecord, type WalletConnectRecord } from '../../wallet'
import { ConfirmDialog, Dialog, PromptDialog } from '../dialogs'
import { theme } from '../theme'
import { useApp } from '../store'
import { ENTER, ScreenFrame, shortAddress, Spinner } from '../widgets'

function MnemonicDialog(props: { mnemonic: string; close: () => void; onConfirm: () => void }) {
  const words = props.mnemonic.split(' ')
  useKeyboard((key) => {
    if (key.name === 'escape') return props.close()
    if (ENTER.has(key.name)) {
      props.close()
      props.onConfirm()
    }
  })
  return (
    <Dialog title="Write down your recovery phrase" width={60} hints={[{ key: 'enter', label: 'I wrote it down' }, { key: 'esc', label: 'abort' }]}>
      <box paddingLeft={1} paddingTop={1}>
        <text fg={theme.warning}>Shown ONCE and never stored in plaintext.</text>
      </box>
      <box paddingLeft={1} paddingTop={1} paddingBottom={1} flexDirection="row" flexWrap="wrap">
        {words.map((word, index) => (
          <box key={`${index}-${word}`} width={18} height={1}>
            <text fg={theme.text}>
              <span fg={theme.textMuted}>{String(index + 1).padStart(2)} </span>
              {word}
            </text>
          </box>
        ))}
      </box>
    </Dialog>
  )
}

/**
 * WalletConnect has no cancel of its own. Leaving closes the relay client, so
 * the shown QR code stops working; an approval that still gets through is undone.
 */
async function pairWalletConnect(log: (line: string) => void, chain: number, signal: AbortSignal): Promise<WalletConnectRecord> {
  const { connectWalletConnect, disconnectWalletConnect, stopWalletConnect } = await import('../../walletconnect')
  const pairing = connectWalletConnect(log, chain)
  const cancelled = new Promise<never>((_, reject) => {
    const cancel = () => {
      void pairing.then(disconnectWalletConnect).catch(() => undefined)
      void stopWalletConnect().catch(() => undefined)
      reject(new Error('Pairing cancelled'))
    }
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
  })
  return Promise.race([pairing, cancelled])
}

type Mode = { kind: 'menu' } | { kind: 'connect'; lines: string[] }

type StoredWallets = { local?: LocalWalletRecord; unreadable: boolean; external?: string }

/** Everything on disk (or in the Keychain). A damaged local wallet is reported, so it can be restored or removed. */
function readStoredWallets(): StoredWallets {
  const browser = loadBrowserWalletRecord()
  const wc = loadWalletConnectRecord()
  const external = browser || wc ? terminalScalar(browser?.peer ?? wc?.peer ?? wc?.address) : undefined
  try {
    const local = loadLocalWallet() ?? undefined
    if (local && !isAddress(local.address, { strict: false })) return { unreadable: true, external }
    return { local, unreadable: false, external }
  } catch {
    return { unreadable: true, external }
  }
}

export function WalletScreen() {
  const app = useApp()
  const [mode, setMode] = useState<Mode>({ kind: 'menu' })
  const [selected, setSelected] = useState(0)
  // Live cursor for batched key events; see BrowseList.
  const selectedRef = useRef(0)
  const [stored, setStored] = useState(readStoredWallets)
  const connecting = useRef(false)
  const connectionAbort = useRef<AbortController | undefined>(undefined)
  const refreshWallet = app.refreshWallet
  useEffect(() => {
    refreshWallet()
    return () => connectionAbort.current?.abort()
  }, [refreshWallet])

  // Reading the macOS Keychain starts a process, so it happens on changes and never per render.
  useEffect(() => setStored(readStoredWallets()), [app.wallet])
  const reload = () => {
    app.refreshWallet()
    setStored(readStoredWallets())
  }
  const { local, unreadable, external } = stored

  const finishSave = (address: Address, mnemonic: string, restored: boolean) => {
    const save = (passphrase: string) => {
      try {
        saveLocalWallet({ version: 1, kind: 'mnemonic', address, sealed: sealSecret(mnemonic, passphrase) })
      } catch (cause) {
        return app.toast('error', 'Wallet not saved', formatCliError(cause))
      }
      reload()
      const backend = process.platform === 'darwin' && process.env.SUGAR_WALLET_NO_KEYCHAIN !== '1'
        ? 'macOS Keychain'
        : `encrypted file in ${walletDir()}`
      app.toast('success', `Wallet ${restored ? 'restored' : 'created'}`, `${shortAddress(address)} sealed in the ${backend}`)
    }
    const env = process.env.SUGAR_WALLET_PASSPHRASE
    if (env) return save(env)
    app.openDialog((close) => (
      <PromptDialog
        title="Encryption passphrase"
        label="Choose a passphrase (min 8 chars)"
        mask
        close={close}
        onSubmit={(passphrase) => {
          if (passphrase.length < 8) return app.toast('error', 'Too short', 'The passphrase needs at least 8 characters')
          app.openDialog((closeRepeat) => (
            <PromptDialog
              title="Repeat passphrase"
              mask
              close={closeRepeat}
              onSubmit={(repeat) => {
                if (repeat !== passphrase) return app.toast('error', 'Mismatch', 'The passphrases do not match')
                save(passphrase)
              }}
            />
          ))
        }}
      />
    ))
  }

  const createWallet = async (restore: boolean) => {
    const { english, generateMnemonic, mnemonicToAccount } = await import('viem/accounts')
    const begin = () => {
      if (restore) {
        app.openDialog((close) => (
          <PromptDialog
            title="Restore wallet"
            label="Recovery phrase (input hidden)"
            mask
            close={close}
            onSubmit={(raw) => {
              try {
                const mnemonic = parseMnemonic(raw)
                const address = mnemonicToAccount(mnemonic).address
                app.openDialog((closeConfirm) => (
                  <ConfirmDialog title="Confirm restored address" message={`${address}. Default Ethereum account, no BIP-39 passphrase. Is this the wallet you expect?`} close={closeConfirm} onConfirm={() => finishSave(address, mnemonic, true)} />
                ))
              } catch {
                app.toast('error', 'Invalid recovery phrase', 'That is not a valid 12 or 24 word phrase')
              }
            }}
          />
        ))
        return
      }
      const mnemonic = generateMnemonic(english)
      const address = mnemonicToAccount(mnemonic).address
      app.openDialog((close) => (
        <MnemonicDialog mnemonic={mnemonic} close={close} onConfirm={() => finishSave(address, mnemonic, false)} />
      ))
    }
    if (local || unreadable) {
      app.openDialog((close) => (
        <ConfirmDialog
          title="Overwrite wallet?"
          message={unreadable ? 'The stored local wallet cannot be read. Overwrite it?' : 'A local wallet already exists. Overwrite it?'}
          confirmLabel="Overwrite"
          danger
          close={close}
          onConfirm={begin}
        />
      ))
      return
    }
    begin()
  }

  const connect = async (inBrowser = false) => {
    if (connecting.current) return
    connecting.current = true
    const controller = new AbortController()
    connectionAbort.current = controller
    setMode({ kind: 'connect', lines: [] })
    const append = (line: string) => setMode((current) => (
      current.kind === 'connect' && !controller.signal.aborted ? { kind: 'connect', lines: [...current.lines, ...line.split('\n')] } : current
    ))
    try {
      const record = inBrowser
        ? await (await import('../../browser-wallet')).connectBrowserWallet(append, app.chain, controller.signal)
        : await pairWalletConnect(append, app.chain, controller.signal)
      reload()
      app.toast('success', 'Wallet connected', `${record.peer ?? 'wallet'}: ${shortAddress(record.address)}`)
    } catch (cause) {
      if (!controller.signal.aborted) app.toast('error', 'Connect failed', formatCliError(cause))
    } finally {
      connecting.current = false
      connectionAbort.current = undefined
      setMode({ kind: 'menu' })
    }
  }

  const disconnect = () => {
    app.openDialog((close) => (
      <ConfirmDialog
        title="Disconnect wallet?"
        message="Disconnect the external wallet. A stored local wallet stays untouched."
        confirmLabel="Disconnect"
        close={close}
        onConfirm={() => {
          void (async () => {
            const { disconnectWalletConnect } = await import('../../walletconnect')
            const { disconnectBrowserWallet } = await import('../../browser-wallet')
            disconnectBrowserWallet()
            await disconnectWalletConnect()
            reload()
            app.toast('info', 'Disconnected', 'External wallet disconnected')
          })().catch((cause: unknown) => app.toast('error', 'Disconnect failed', formatCliError(cause)))
        }}
      />
    ))
  }

  const remove = () => {
    app.openDialog((close) => (
      <ConfirmDialog
        title="Delete local wallet?"
        message={`Delete the ${local ? `encrypted wallet for ${shortAddress(local.address)}` : 'unreadable stored wallet'}? Without the recovery phrase the funds are unrecoverable.`}
        confirmLabel="Delete"
        danger
        close={close}
        onConfirm={() => {
          try {
            deleteLocalWallet()
          } catch (cause) {
            return app.toast('error', 'Wallet not deleted', formatCliError(cause))
          }
          reload()
          app.toast('info', 'Wallet deleted', 'The local encrypted wallet is gone')
        }}
      />
    ))
  }

  const items = [
    { title: 'Connect browser wallet', description: 'Rabby or another browser extension', run: () => void connect(true) },
    { title: 'Connect WalletConnect', description: 'pair a compatible wallet by QR', run: () => void connect() },
    { title: 'Create local wallet', description: 'new recovery phrase, encrypted with a passphrase', run: () => void createWallet(false) },
    { title: 'Restore local wallet', description: 'import an existing recovery phrase', run: () => void createWallet(true) },
    ...(external !== undefined ? [{ title: 'Disconnect wallet', description: external, run: disconnect }] : []),
    ...(local || unreadable ? [{ title: 'Remove local wallet', description: local ? shortAddress(local.address) : 'cannot be read', run: remove }] : []),
  ]
  const move = (step: number) => {
    const at = Math.min(selectedRef.current, items.length - 1)
    selectedRef.current = (at + step + items.length) % items.length
    setSelected(selectedRef.current)
  }

  useKeyboard((key) => {
    if (app.dialogOpen) return
    if (key.name === 'escape') {
      if (mode.kind === 'connect') return connectionAbort.current?.abort()
      return app.pop()
    }
    if (mode.kind !== 'menu') return
    if (key.name === 'up' || key.name === 'k') return move(-1)
    if (key.name === 'down' || key.name === 'j') return move(1)
    if (ENTER.has(key.name)) return items[Math.min(selectedRef.current, items.length - 1)]?.run()
  })

  if (mode.kind === 'connect') {
    return (
      <ScreenFrame title="Connect a wallet" hints={[{ key: '↑↓', label: 'scroll' }, { key: 'esc', label: 'cancel' }]}>
        <box flexGrow={1} minHeight={0} gap={1}>
          <Spinner label="Waiting for wallet approval..." />
          <scrollbox focused={!app.dialogOpen} flexGrow={1} minHeight={0}>
            {mode.lines.map((line, index) => (
              <text key={index} fg={theme.text} selectable>{line === '' ? ' ' : line}</text>
            ))}
          </scrollbox>
        </box>
      </ScreenFrame>
    )
  }

  return (
    <ScreenFrame title="Wallet" hints={[{ key: '↑↓', label: 'move' }, { key: 'enter', label: 'select' }, { key: 'esc', label: 'back' }]}>
      <box flexGrow={1} minHeight={0} gap={1}>
        <box border borderStyle="rounded" borderColor={theme.border} paddingLeft={1} paddingRight={1}>
          {app.wallet ? (
            <>
              <text fg={theme.text} attributes={TextAttributes.BOLD}>
                <span fg={theme.success}>● </span>
                {app.wallet.address}
              </text>
              <text fg={theme.textMuted}>
                {app.wallet.source === 'walletconnect'
                  ? `WalletConnect · ${app.wallet.peer ?? 'unknown wallet'} · chains ${app.wallet.chains.join(', ')}`
                  : app.wallet.source === 'browser' ? `${app.wallet.peer} · approve transactions in the browser`
                  : 'Local encrypted wallet (signs after you enter the passphrase)'}
              </text>
              {app.wallet.source !== 'local' && local ? (
                <text fg={theme.textMuted}>Also stored: local wallet {shortAddress(local.address)} (used when the external wallet is disconnected)</text>
              ) : null}
            </>
          ) : (
            <text fg={theme.textMuted}>No wallet configured. Connect one to sign and broadcast plans.</text>
          )}
          {unreadable ? <text fg={theme.error}>The stored local wallet cannot be read. Restore it from its recovery phrase, or remove it.</text> : null}
        </box>
        <box>
          {items.map((item, index) => {
            const active = index === Math.min(selected, items.length - 1)
            return (
              <box key={item.title} height={1} paddingLeft={1} paddingRight={1} backgroundColor={active ? theme.primary : undefined}>
                <text fg={active ? theme.selectedText : theme.text}>
                  {item.title}
                  <span fg={active ? theme.selectedText : theme.textMuted}>  {item.description}</span>
                </text>
              </box>
            )
          })}
        </box>
      </box>
    </ScreenFrame>
  )
}
