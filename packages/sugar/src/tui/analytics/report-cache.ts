import type { AnalyticsReport, AnalyticsSourceField } from './load'

type UpdateListener = (report: AnalyticsReport) => void
type ReportEntry = { report?: AnalyticsReport; promise?: Promise<AnalyticsReport>; startedAt: number; listeners: Set<UpdateListener> }

type ReportStorage = {
  load: (chain: number, update: UpdateListener, fresh: boolean) => Promise<AnalyticsReport>
  read: (chain: number) => AnalyticsReport | undefined
  write: (chain: number, report: AnalyticsReport) => void
}

/** Data kept from an earlier report may not outlive the snapshot limit by being saved again and again. */
const MAX_KEPT_AGE_MS = 24 * 60 * 60 * 1000

/** Fill the sources that have not answered (yet) from the previous report. */
function keepPrevious(report: AnalyticsReport, previous: AnalyticsReport | undefined): AnalyticsReport {
  const sourceTimes: NonNullable<AnalyticsReport['sourceTimes']> = {}
  const pick = <Field extends AnalyticsSourceField>(field: Field): AnalyticsReport[Field] => {
    const time = previous?.sourceTimes?.[field] ?? previous?.loadedAt ?? 0
    if (report[field] !== undefined) sourceTimes[field] = report.loadedAt
    else if (previous?.[field] !== undefined && report.loadedAt - time < MAX_KEPT_AGE_MS) {
      sourceTimes[field] = time
      return previous[field]
    }
    return report[field]
  }
  return { ...report, onchain: pick('onchain'), dune: pick('dune'), llama: pick('llama'), ve: pick('ve'), sourceTimes }
}

export function createReportCache(storage: ReportStorage) {
  const entries = new Map<number, ReportEntry>()
  return {
    peek(chain: number) { return entries.get(chain)?.report ?? storage.read(chain) },
    invalidate(chain: number) { entries.delete(chain) },
    load(chain: number, onUpdate?: UpdateListener, fresh = false): Promise<AnalyticsReport> {
      const prior = entries.get(chain)
      if (prior?.promise && Date.now() - prior.startedAt < 60_000) {
        if (onUpdate) prior.listeners.add(onUpdate)
        if (prior.report) onUpdate?.(prior.report)
        return prior.promise
      }
      const previous = prior?.report ?? storage.read(chain)
      const entry: ReportEntry = { report: previous, startedAt: Date.now(), listeners: new Set(onUpdate ? [onUpdate] : []) }
      entries.set(chain, entry)
      if (previous) onUpdate?.(previous)
      entry.promise = storage.load(chain, snapshot => {
        if (entries.get(chain) !== entry) return
        entry.report = keepPrevious(snapshot, previous)
        for (const listener of entry.listeners) listener(entry.report)
      }, fresh).then(loaded => {
        const final = keepPrevious(loaded, previous)
        if (entries.get(chain) === entry) {
          entry.report = final
          storage.write(chain, final)
        }
        return final
      }).catch((cause: unknown) => {
        if (entries.get(chain) === entry) entry.promise = undefined
        throw cause
      }).finally(() => entry.listeners.clear())
      return entry.promise
    },
  }
}
