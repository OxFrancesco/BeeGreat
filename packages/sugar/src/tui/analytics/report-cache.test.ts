import { expect, test } from 'bun:test'
import { createReportCache } from './report-cache'
import type { AnalyticsReport } from './load'

const report = (name: string): AnalyticsReport => ({ chain: 8453, chainName: name, loadedAt: 100, errors: [] })

test('invalidated loads cannot replace newer memory or disk data even with equal timestamps', async () => {
  const pending: Array<ReturnType<typeof Promise.withResolvers<AnalyticsReport>>> = []
  const updates: Array<(report: AnalyticsReport) => void> = []
  let disk: AnalyticsReport | undefined
  const cache = createReportCache({ read: () => disk, write: (_, value) => { disk = value }, load: (_, update) => {
    const task = Promise.withResolvers<AnalyticsReport>(); pending.push(task); updates.push(update); return task.promise
  } })
  const oldUpdates: AnalyticsReport[] = []
  const old = cache.load(8453, value => oldUpdates.push(value))
  cache.invalidate(8453)
  const current = cache.load(8453)
  pending[1]!.resolve(report('new'))
  await current
  updates[0]!(report('old partial'))
  pending[0]!.resolve(report('old'))
  expect(await old).toMatchObject(report('old'))
  expect(oldUpdates).toEqual([])
  expect(cache.peek(8453)).toMatchObject(report('new'))
  expect(disk).toMatchObject(report('new'))
})

test('a source that fails on refresh keeps its last data for a day, and every waiting screen gets updates', async () => {
  const llama = { protocol: 'Aerodrome', chain: 'base', tvlNow: 5, weeks: [] }
  const hour = 60 * 60 * 1000
  let disk: AnalyticsReport | undefined = { ...report('disk'), loadedAt: hour, llama }
  let loadedAt = 2 * hour
  let update: ((value: AnalyticsReport) => void) | undefined
  let task = Promise.withResolvers<AnalyticsReport>()
  const cache = createReportCache({ read: () => disk, write: (_, value) => { disk = value }, load: (_, listener) => { update = listener; return task.promise } })
  const seen: string[] = []
  const first = cache.load(8453, (value) => seen.push(`a:${value.chainName}`))
  void cache.load(8453, (value) => seen.push(`b:${value.chainName}`))
  update?.({ ...report('partial'), loadedAt })
  expect(seen).toEqual(['a:disk', 'b:disk', 'a:partial', 'b:partial'])
  task.resolve({ ...report('failed'), loadedAt, errors: ['DefiLlama: 500'] })
  expect(await first).toMatchObject({ llama, sourceTimes: { llama: hour }, errors: ['DefiLlama: 500'] })
  expect(disk?.llama).toEqual(llama)

  loadedAt = 26 * hour
  task = Promise.withResolvers<AnalyticsReport>()
  cache.invalidate(8453)
  task.resolve({ ...report('failed again'), loadedAt })
  expect((await cache.load(8453)).llama).toBeUndefined()
})
