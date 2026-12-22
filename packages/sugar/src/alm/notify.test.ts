import { expect, test } from 'bun:test'
import { errorNotification, failureText, rebalanceNotification, runNotification } from './notify'

test('messages hide RPC addresses and neutralize text from token contracts', () => {
  const failure = new Error('HTTP request failed.\n\nURL: https://rpc.example/v2/SECRET\nRequest body: {}')
  expect(failureText(failure)).toBe('HTTP request failed. URL: [rpc] Request body: {}')
  const html = errorNotification({ poolSymbol: 'A\u001b[2J</code>', phase: 'pass', message: 'at https://rpc.example/v2/SECRET' })
  expect(html).not.toContain('SECRET')
  expect(html).toContain('<code>A\\u001b[2J&lt;/code&gt;</code>')
  expect(rebalanceNotification({ dryRun: true, poolSymbol: 'https://scam.example', chainName: 'Base', strategy: 'original', reason: 'r', oldRange: 'a', newRange: 'b' })).toContain('<code>[rpc]</code>')
})

test('notification drains pipe-sized stderr and retains a bounded diagnostic', async () => {
  const result = await runNotification([process.execPath, '-e', "process.stderr.write('x'.repeat(1024*1024));process.exitCode=1"])
  expect(result.code).toBe(1)
  expect(result.stderr.length).toBeLessThanOrEqual(4096)
  expect(result.timedOut).toBe(false)
})

test('notification kills and reaps a hung subprocess', async () => {
  const start = Date.now()
  const result = await runNotification([process.execPath, '-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], 100)
  expect(result.timedOut).toBe(true)
  expect(result.code).not.toBe(0)
  expect(Date.now() - start).toBeLessThan(3000)
})
