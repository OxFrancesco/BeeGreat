import * as Effect from 'effect/Effect'
import { failureText } from '../alm/notify'
import { fromPromise } from './run-action'

/** `fromPromise` for the ALM commands: a failure keeps its cause but never shows an RPC address. */
export function withoutUrls<A>(evaluate: () => Promise<A>) {
  return fromPromise(evaluate).pipe(Effect.mapError((cause) => new Error(failureText(cause), { cause })))
}
