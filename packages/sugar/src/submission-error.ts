import * as Predicate from 'effect/Predicate'

export class TransactionNotSubmittedError extends Error {
  override readonly name = 'TransactionNotSubmittedError'
}

/** The wallet could not be reached, so nobody was asked about the transaction. */
export class WalletUnavailableError extends TransactionNotSubmittedError {}

export function isExplicitWalletRejection(cause: unknown): boolean {
  if (!Predicate.isObject(cause) || !('code' in cause)) return false
  return cause.code === 4001 || cause.code === 5000
}
