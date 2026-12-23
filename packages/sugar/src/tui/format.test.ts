import { expect, test } from 'bun:test'
import { formatUsd, pad } from './format'

test('columns stay aligned and cannot be spoofed by a token symbol', () => {
  for (const symbol of ['WETH', '日本円トークンの長い名前', '🚀🚀🚀🚀🚀🚀🚀', 'A\nB', 'USDC\u202eCDSU', '\u001b[31mRED']) {
    const cell = pad(symbol, 12)
    expect(Bun.stringWidth(cell)).toBe(12)
    for (const control of ['\n', '\u001b', '\u202e']) expect(cell).not.toContain(control)
    // Encoding replaces half of a split emoji, so a round trip proves none was split.
    expect(Buffer.from(cell).toString()).toBe(cell)
  }
  expect(formatUsd(-50)).toBe('-$50.00')
})
