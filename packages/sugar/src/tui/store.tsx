import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { SugarAction, SugarParameters } from '../contracts'
import { isAddress } from 'viem'
import { terminalScalar } from '../send'
import { getActiveWallet, onWalletChange, type ActiveWallet } from '../wallet'
import { DEFAULT_CHAIN } from '../cli/flags'

export type Route =
  | { name: 'home' }
  | { name: 'stocks' }
  | { name: 'indices' }
  | { name: 'index_editor'; index?: import('../stocks/indices').StockIndex }
  | { name: 'pools' }
  | { name: 'positions' }
  | { name: 'epochs' }
  | { name: 'analytics' }
  | { name: 'wallet' }
  | { name: 'action'; action: SugarAction; preset?: SugarParameters }

export type ToastVariant = 'info' | 'success' | 'warning' | 'error'
export type ToastItem = { id: number; variant: ToastVariant; title: string; message?: string }

export type DialogEntry = { id: number; node: ReactNode }

type AppState = {
  routes: Route[]
  route: Route
  push: (route: Route) => void
  pop: () => void
  replace: (route: Route) => void
  dialogs: DialogEntry[]
  openDialog: (render: (close: () => void) => ReactNode) => void
  closeDialog: () => void
  dialogOpen: boolean
  toasts: ToastItem[]
  toast: (variant: ToastVariant, title: string, message?: string) => void
  chain: number
  setChain: (chain: number) => void
  wallet: ActiveWallet | undefined
  refreshWallet: () => void
  /** True while transactions are being signed and broadcast. Live, so batched keys never see an old value. */
  isBusy: () => boolean
  setBusy: (busy: boolean) => void
  /** Leave the TUI; during a broadcast this asks for a second press first. */
  quit: () => void
}

/** A second quit within this window leaves even while a broadcast is running. */
const FORCE_QUIT_WINDOW_MS = 3000

/** The active wallet, or none when the stored one cannot be read; WalletScreen explains and repairs that. */
function readActiveWallet(): ActiveWallet | undefined {
  try {
    const wallet = getActiveWallet()
    if (!wallet || !isAddress(wallet.address, { strict: false })) return undefined
    return wallet.source !== 'local' && wallet.peer !== undefined ? { ...wallet, peer: terminalScalar(wallet.peer) } : wallet
  } catch {
    return undefined
  }
}

const AppContext = createContext<AppState | undefined>(undefined)

export function useApp(): AppState {
  const state = useContext(AppContext)
  if (!state) throw new Error('useApp must be used inside AppProvider')
  return state
}

export function AppProvider(props: { onQuit: () => void; children: ReactNode }) {
  const [routes, setRoutes] = useState<Route[]>([{ name: 'home' }])
  const [dialogs, setDialogs] = useState<DialogEntry[]>([])
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const [chain, setChain] = useState(DEFAULT_CHAIN)
  const [wallet, setWallet] = useState<ActiveWallet | undefined>(readActiveWallet)
  const busy = useRef(false)
  const quitArmedAt = useRef(0)
  const toastTimers = useRef(new Set<ReturnType<typeof setTimeout>>())
  const nextId = useRef(1)

  const push = useCallback((route: Route) => setRoutes((stack) => [...stack, route]), [])
  const pop = useCallback(() => setRoutes((stack) => (stack.length > 1 ? stack.slice(0, -1) : stack)), [])
  const replace = useCallback((route: Route) => setRoutes((stack) => [...stack.slice(0, -1), route]), [])

  const closeDialog = useCallback(() => setDialogs((stack) => stack.slice(0, -1)), [])
  const openDialog = useCallback((render: (close: () => void) => ReactNode) => {
    const id = nextId.current++
    const close = () => setDialogs((stack) => stack.filter((entry) => entry.id !== id))
    setDialogs((stack) => [...stack, { id, node: render(close) }])
  }, [])

  const toast = useCallback((variant: ToastVariant, title: string, message?: string) => {
    const id = nextId.current++
    setToasts((items) => [...items, { id, variant, title, message }])
    const timer = setTimeout(() => {
      toastTimers.current.delete(timer)
      setToasts((items) => items.filter((item) => item.id !== id))
    }, 5000)
    toastTimers.current.add(timer)
  }, [])
  useEffect(() => () => {
    for (const timer of toastTimers.current) clearTimeout(timer)
  }, [])

  const isBusy = useCallback(() => busy.current, [])
  const setBusy = useCallback((next: boolean) => { busy.current = next }, [])
  const onQuit = props.onQuit
  const quit = useCallback(() => {
    const now = Date.now()
    if (busy.current && now - quitArmedAt.current > FORCE_QUIT_WINDOW_MS) {
      quitArmedAt.current = now
      return toast('warning', 'Broadcast in progress', 'Press ctrl+c again within 3s to quit anyway')
    }
    onQuit()
  }, [onQuit, toast])

  const refreshWallet = useCallback(() => setWallet(readActiveWallet()), [])

  useEffect(() => onWalletChange(refreshWallet), [refreshWallet])

  const value = useMemo<AppState>(() => ({
    routes,
    route: routes[routes.length - 1],
    push,
    pop,
    replace,
    dialogs,
    openDialog,
    closeDialog,
    dialogOpen: dialogs.length > 0,
    toasts,
    toast,
    chain,
    setChain,
    wallet,
    refreshWallet,
    isBusy,
    setBusy,
    quit,
  }), [routes, push, pop, replace, dialogs, openDialog, closeDialog, toasts, toast, chain, wallet, refreshWallet, isBusy, setBusy, quit])

  return <AppContext.Provider value={value}>{props.children}</AppContext.Provider>
}
