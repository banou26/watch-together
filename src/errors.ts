/** Why a party or RPC call was refused. Branch on the code, never on the message. */
export type WatchTogetherErrorCode =
  | 'not-active'
  | 'not-authorized'
  | 'invalid-target'
  | 'self-target'
  | 'peer-not-found'
  | 'peer-left'
  | 'channel-unavailable'
  | 'duplicate-feature'
  | 'duplicate-channel'
  | 'rpc-timeout'
  | 'rpc-reset'
  | 'message-too-large'

/** An error this library raises itself. Errors from the room (`RoomsErrorLike`) pass through unchanged. */
export type WatchTogetherError = Error & { readonly code: WatchTogetherErrorCode }

const CODES: ReadonlySet<unknown> = new Set<WatchTogetherErrorCode>([
  'not-active',
  'not-authorized',
  'invalid-target',
  'self-target',
  'peer-not-found',
  'peer-left',
  'channel-unavailable',
  'duplicate-feature',
  'duplicate-channel',
  'rpc-timeout',
  'rpc-reset',
  'message-too-large',
])

/** Builds a `WatchTogetherError`, named `'WatchTogetherError'`. */
export const createWatchTogetherError = (code: WatchTogetherErrorCode, message: string): WatchTogetherError =>
  Object.assign(new Error(`watch-together: ${message}`), { name: 'WatchTogetherError', code })

/** Whether `error` came from this library, as opposed to the room or the app. */
export const isWatchTogetherError = (error: unknown): error is WatchTogetherError =>
  error instanceof Error && error.name === 'WatchTogetherError' && CODES.has((error as { code?: unknown }).code)
