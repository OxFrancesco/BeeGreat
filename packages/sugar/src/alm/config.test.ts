import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ALM_DEFAULTS, loadAlmConfig, parseAlmConfig, saveAlmConfigFile, strategySettingsFor, type AlmPositionConfig } from './config'
import { checkRebalanceGate, loadAlmState, positionStateKey, recordCompound, recordRebalance } from './state'

const POOL = '0x1000000000000000000000000000000000000001'

describe('parseAlmConfig', () => {
  test('preserves exact NFT ids without numeric rounding', () => {
    const positionId = '9007199254740993123'
    expect(parseAlmConfig({ version: 1, positions: [{ pool: POOL, positionId }] }).positions[0].positionId).toBe(9007199254740993123n)
    for (const invalid of ['0', '-1', '1.5', 'not-an-id']) {
      expect(() => parseAlmConfig({ version: 1, positions: [{ pool: POOL, positionId: invalid }] })).toThrow()
    }
  })
  test('applies Mellow-equivalent defaults to a minimal config', () => {
    const config = parseAlmConfig({ version: 1, positions: [{ pool: POOL }] })
    expect(config.chain).toBe(8453)
    expect(config.pollSeconds).toBe(ALM_DEFAULTS.pollSeconds)
    expect(config.telegram).toBe(false)
    expect(config.positions[0]).toMatchObject({
      cooldownMinutes: ALM_DEFAULTS.cooldownMinutes,
      maxRebalancesPerDay: ALM_DEFAULTS.maxRebalancesPerDay,
      slippage: ALM_DEFAULTS.slippage,
      swapSlippage: ALM_DEFAULTS.swapSlippage,
      twapSeconds: ALM_DEFAULTS.twapSeconds,
      maxTwapDeviationTicks: ALM_DEFAULTS.maxTwapDeviationTicks,
      compound: true,
    })
  })

  test('normalizes pool addresses and rejects duplicates', () => {
    const config = parseAlmConfig({ version: 1, positions: [{ pool: POOL.toUpperCase().replace('0X', '0x') }] })
    expect(config.positions[0].pool).toBe(POOL)
    expect(() => parseAlmConfig({ version: 1, positions: [{ pool: POOL }, { pool: POOL.toUpperCase().replace('0X', '0x') }] }))
      .toThrow('duplicate pool')
  })

  test('rejects invalid values with readable messages', () => {
    expect(() => parseAlmConfig({ version: 1, positions: [] })).toThrow('no positions')
    expect(() => parseAlmConfig({ version: 2, positions: [{ pool: POOL }] })).toThrow()
    expect(() => parseAlmConfig({ version: 1, positions: [{ pool: POOL, slippage: 0.9 }] })).toThrow('slippage')
    expect(() => parseAlmConfig({ version: 1, positions: [{ pool: POOL, maxRebalancesPerDay: 0 }] })).toThrow('maxRebalancesPerDay')
    expect(parseAlmConfig({ version: 1, positions: [{ pool: POOL, twapSeconds: 4_294_967_295 }] }).positions).toHaveLength(1)
    expect(() => parseAlmConfig({ version: 1, positions: [{ pool: POOL, twapSeconds: 4_294_967_296 }] })).toThrow('must be <= 4294967295')
    expect(() => parseAlmConfig({ version: 1, positions: [{ pool: POOL, strategy: 'yolo' }] })).toThrow()
    expect(() => parseAlmConfig({ version: 1, positions: [{ pool: 'not-an-address' }] })).toThrow('Invalid address')
    expect(() => parseAlmConfig({ version: 1, chain: 1, positions: [{ pool: POOL }] })).toThrow('chain 1 is not supported')
    for (const pollSeconds of [0, 0.5, -30]) expect(() => parseAlmConfig({ version: 1, pollSeconds, positions: [{ pool: POOL }] })).toThrow('pollSeconds')
    expect(() => parseAlmConfig({ version: 1, positions: [{ pool: POOL, minCompoundEmissionsDecimal: -1 }] })).toThrow('minCompoundEmissionsDecimal')
  })

  test('saves the config privately, even over a file others could read', () => {
    const directory = mkdtempSync(join(tmpdir(), 'aero-alm-config-'))
    try {
      const path = join(directory, 'nested', 'alm.json')
      const file = { version: 1 as const, positions: [{ pool: POOL }] }
      saveAlmConfigFile(file, path)
      expect(statSync(join(directory, 'nested')).mode & 0o777).toBe(0o700)
      writeFileSync(path, '{}')
      chmodSync(path, 0o644)
      saveAlmConfigFile(file, path)
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(loadAlmConfig(path).positions).toHaveLength(1)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('strategySettingsFor', () => {
  const position = (overrides: Partial<AlmPositionConfig> = {}): AlmPositionConfig =>
    ({ ...parseAlmConfig({ version: 1, positions: [{ pool: POOL }] }).positions[0], ...overrides })

  test('prefers configured width, then the current position width, then Mellow defaults', () => {
    expect(strategySettingsFor(position({ widthTicks: 2_000 }), 100, 5_000).widthTicks).toBe(2_000)
    expect(strategySettingsFor(position(), 100, 5_000).widthTicks).toBe(5_000)
    expect(strategySettingsFor(position(), 100).widthTicks).toBe(4_000)
    expect(strategySettingsFor(position(), 200).widthTicks).toBe(6_000)
  })

  test('expand keeps its base width after it has widened the position', () => {
    const expand = position({ strategy: 'expand' })
    expect(strategySettingsFor(expand, 100, 7_200)).toEqual(strategySettingsFor(expand, 100, 4_000))
    expect(strategySettingsFor(expand, 100, 7_200)).toMatchObject({ widthTicks: 4_000, maxWidthTicks: 8_000 })
    expect(strategySettingsFor(position({ strategy: 'expand', widthTicks: 2_000 }), 100, 7_200).widthTicks).toBe(2_000)
  })

  test('defaults the strategy to original', () => {
    expect(strategySettingsFor(position(), 100).strategy).toBe('original')
    expect(strategySettingsFor(position({ strategy: 'expand' }), 100).strategy).toBe('expand')
  })
})

describe('rebalance gate', () => {
  const NOW = 1_700_000_000_000

  test('allows a first rebalance', () => {
    expect(checkRebalanceGate(undefined, NOW, 60, 4)).toEqual({ allowed: true })
  })

  test('enforces the cooldown', () => {
    const gate = checkRebalanceGate({ rebalances: [NOW - 30 * 60_000] }, NOW, 60, 4)
    expect(gate.allowed).toBe(false)
    if (!gate.allowed) expect(gate.reason).toContain('cooldown')
  })

  test('enforces the rolling daily cap', () => {
    const rebalances = [1, 2, 3, 4].map((hours) => NOW - hours * 3_600_000)
    const gate = checkRebalanceGate({ rebalances }, NOW, 0, 4)
    expect(gate.allowed).toBe(false)
    if (!gate.allowed) expect(gate.reason).toContain('daily cap')
  })

  test('rebalances older than 24h fall out of the cap window', () => {
    const rebalances = [30, 28, 26, 25].map((hours) => NOW - hours * 3_600_000)
    expect(checkRebalanceGate({ rebalances }, NOW, 0, 4)).toEqual({ allowed: true })
  })

  test('honours a cooldown longer than a day', () => {
    const key = positionStateKey(8453, POOL)
    const state = recordRebalance({}, key, NOW - 30 * 3_600_000)
    expect(checkRebalanceGate(state[key], NOW, 48 * 60, 4)).toEqual({ allowed: false, reason: 'cooldown active (1080 min remaining of 2880)' })
    expect(checkRebalanceGate(state[key], NOW, 24 * 60, 4)).toEqual({ allowed: true })
    expect(checkRebalanceGate({ rebalances: [], lastRebalanceAt: NOW - 30 * 3_600_000 }, NOW, 48 * 60, 4).allowed).toBe(false)
  })

  test('recordRebalance prunes old entries and recordCompound stamps the position', () => {
    const key = positionStateKey(8453, POOL)
    let state = recordRebalance({}, key, NOW - 25 * 3_600_000)
    state = recordRebalance(state, key, NOW)
    expect(state[key].rebalances).toEqual([NOW])
    state = recordCompound(state, key, NOW + 1)
    expect(state[key].lastCompoundAt).toBe(NOW + 1)
    expect(state[key].rebalances).toEqual([NOW])
  })
})

describe('loadAlmState', () => {
  test('returns an empty state for a missing file', () => {
    expect(loadAlmState('/nonexistent/alm-state.json')).toEqual({})
  })
})
