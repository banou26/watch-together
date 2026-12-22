import type { Party } from './party.js'
import type { RpcChannel, RpcChannelOptions, RpcPeerContext } from './rpc.js'
import type { LeaderChange, PartyEndReason } from './types.js'

/** What a feature's message listener is told beside the payload. */
export type FeatureMessageMeta = {
  readonly from: string
  readonly self: boolean
  /** the room said it again from its mailbox */
  readonly replayed: boolean
  /** the room's total order: every member hears the same messages in the same order. It starts at 1 again with a room opened again */
  readonly seq: number
  readonly at: number
}

export type FeatureMessageOptions = {
  /** only messages whose sender leads the party as the message is delivered */
  leaderOnly?: boolean
  /** drop this member's own messages, which the room hands back like any other */
  ignoreSelf?: boolean
  ignoreReplayed?: boolean
}

/** What a feature is built from. Everything registered through it is removed when the feature is disposed. */
export type FeatureContext = {
  readonly party: Party
  /** Broadcasts `payload`, any JSON value, to every member, this one included. False when no party is active or it does not fit a room message. */
  send: (payload: unknown) => boolean
  /** Every broadcast of this feature, in room order. The payload is whatever a member sent, so check it. */
  onMessage: (listener: (payload: unknown, meta: FeatureMessageMeta) => void, options?: FeatureMessageOptions) => () => void
  /** An RPC channel named for this feature, `f:<feature>`, or `f:<feature>:<channel>` with `channel`. See `PartyRpc.channel`. */
  rpc: {
    <TLocal, TRemote = TLocal>(factory: (context: RpcPeerContext) => TLocal, options?: RpcChannelOptions & { channel?: string }): RpcChannel<TRemote>
    <TLocal, TRemote = TLocal>(handlers: TLocal, options?: RpcChannelOptions & { channel?: string }): RpcChannel<TRemote>
  }
  /** A party became active. Also called once right after setup when one already is. */
  onActive: (listener: () => void) => () => void
  /** The active party ended, or was left for another. */
  onEnd: (listener: (reason: PartyEndReason) => void) => () => void
  onLeaderChange: (listener: (change: LeaderChange) => void) => () => void
  /** A member joined after this one. The members already there are in `party.getState()`. */
  onMemberJoin: (listener: (id: string) => void) => () => void
  onMemberLeave: (listener: (id: string) => void) => () => void
}

/** A feature: a name every member registers it under, and what builds it. Made with `defineFeature`. */
export type Feature<TApi> = { readonly name: string, readonly setup: (context: FeatureContext) => TApi }

/** A feature in use: what its setup returned, until `dispose`. */
export type FeatureHandle<TApi> = { readonly api: TApi, readonly dispose: () => void }

/**
 * Describes a feature: broadcasts, RPC and state built on a party, added with `party.use`.
 *
 * ```ts
 * const reactions = defineFeature('reactions', ({ send, onMessage }) => ({
 *   react: (emoji: string) => send(emoji),
 *   onReaction: (listener: (emoji: string, from: string) => void) =>
 *     onMessage((payload, { from }) => { if (typeof payload === 'string') listener(payload, from) }),
 * }))
 * const { api } = party.use(reactions)
 * ```
 */
export const defineFeature = <TApi>(name: string, setup: (context: FeatureContext) => TApi): Feature<TApi> => ({ name, setup })
