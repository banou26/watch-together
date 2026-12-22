import type { Message, Remote } from 'osra'
import type { WireMessage } from './protocol.js'

import { expose } from 'osra'

import { createWatchTogetherError } from './errors.js'
import { isChannelName, isId } from './protocol.js'

/** Who is on the other end of one RPC connection, handed to a handlers factory. */
export type RpcPeerContext = {
  readonly peerId: string
  /** whether that peer leads the party now; read live, so a handoff shows without reconnecting */
  readonly isLeader: boolean
  /** whether it is that peer's party now; read live */
  readonly isOwner: boolean
  /** aborts when this connection ends: the peer left or restarted, the channel was disposed, or the party ended */
  readonly signal: AbortSignal
}

export type RpcCallOptions = {
  /** how long this call waits for the connection before it rejects `rpc-timeout`; the connection keeps its own deadline */
  timeoutMs?: number
  signal?: AbortSignal
}

export type RpcChannelOptions = {
  /** how long a handshake with one peer may take; the party's `rpc.handshakeTimeoutMs` by default */
  handshakeTimeoutMs?: number
}

/**
 * One named RPC channel. It lives across parties until `dispose`, and connects to a peer only when asked
 * or when that peer calls in.
 */
export type RpcChannel<TRemote> = {
  readonly name: string
  /** What `peerId` exposed on this channel. Rejects with a `WatchTogetherError` when it cannot be reached. */
  peer: (peerId: string, options?: RpcCallOptions) => Promise<Remote<TRemote>>
  /** What the current leader exposed. Rejects `self-target` when this member leads. */
  leader: (options?: RpcCallOptions) => Promise<Remote<TRemote>>
  /** What every other member exposed, by member id. A member that cannot be reached is left out. */
  peers: (options?: RpcCallOptions) => Promise<ReadonlyMap<string, Remote<TRemote>>>
  /** Calls `fn` with what every other member exposed. A member that cannot be reached, or whose `fn` threw, reads `rejected`. */
  mapPeers: <R>(
    fn: (remote: Remote<TRemote>, peerId: string) => Promise<R> | R,
    options?: RpcCallOptions,
  ) => Promise<ReadonlyMap<string, PromiseSettledResult<R>>>
  /** Ends the connection to one peer. The next `peer` call connects again. */
  disconnect: (peerId: string) => void
  /** Ends every connection and frees the name. */
  dispose: () => void
}

/** An osra JSON transport to one peer on one channel, for `expose` called directly. */
export type RoomRpcTransport = {
  readonly isJson: true
  readonly emit: (message: Message) => void
  readonly receive: (listener: (message: Message, context: object) => void) => () => void
  /** aborts when the peer left or refused the channel, the party ended, a frame could not be sent, or on `dispose`; pass it as `unregisterSignal` */
  readonly signal: AbortSignal
  readonly dispose: () => void
}

export type PartyRpc = {
  /**
   * Registers what this member exposes on `name` and returns the channel to call the others on.
   *
   * `handlers` is the value every peer gets, or a factory called once per connection with that peer's
   * context. A function is always read as a factory, so a bare function endpoint goes inside an object.
   * Values cross as osra carries them over JSON: functions, promises, `Date`, `Map`, `Set`, typed
   * arrays and async iterables included. Throws `duplicate-channel` when the name is taken.
   *
   * A frame over the room's size cap, or one the room refused, is never retried: it ends that
   * connection, calls in flight reject, and `signal.reason` says why.
   */
  channel: {
    <TLocal, TRemote = TLocal>(name: string, factory: (context: RpcPeerContext) => TLocal, options?: RpcChannelOptions): RpcChannel<TRemote>
    <TLocal, TRemote = TLocal>(name: string, handlers: TLocal, options?: RpcChannelOptions): RpcChannel<TRemote>
  }
  /**
   * A raw transport to `peerId` on `channel`, for calling osra's `expose` directly. The peer has to create
   * its own for this member first, or the first frame is refused and `signal` aborts `channel-unavailable`.
   * It lasts until the peer leaves or the party ends.
   */
  createTransport: (peerId: string, channel: string) => RoomRpcTransport
}

/** What the RPC layer reads from the party, so it holds no room of its own. */
export type RpcHost = {
  selfId: () => string | undefined
  ownerId: () => string | undefined
  leaderId: () => string | undefined
  memberIds: () => readonly string[]
  /** throws a `WatchTogetherError` when the frame cannot go out at all, rejects when the room refused it */
  post: (message: WireMessage) => Promise<unknown>
  handshakeTimeoutMs: number
}

type RpcFrame = Extract<WireMessage, { t: 'rpc' | 'rpc.err' }>
type OsraFrame = { readonly uuid: string, readonly type: string, readonly remoteUuid?: string }

const isOsraFrame = (value: object): value is OsraFrame =>
  isId((value as { uuid?: unknown }).uuid) && typeof (value as { type?: unknown }).type === 'string'

// osra announces at 50, 100, 200 ms and on, and answers every announce; over a room, which delivers in
// order, one of each a second is enough and the rest would spend the member's ten messages a second
const ANNOUNCE_GAP_MS = 1_000

type Endpoint = {
  readonly controller: AbortController
  readonly transport: Pick<RoomRpcTransport, 'isJson' | 'emit' | 'receive'>
  /** the osra uuid of this end, as of its last frame */
  uuid?: string
  deliver: (message: OsraFrame) => void
  /** ends it; `quiet` when the other end is gone and osra's close would reach nobody */
  fail: (error: unknown, quiet?: boolean) => void
}

type Link = Endpoint & { readonly uuid: string, remoteUuid?: string, readonly remote: Promise<unknown> }

const within = <T>(promise: Promise<T>, { timeoutMs, signal }: RpcCallOptions = {}): Promise<T> => {
  if (timeoutMs === undefined && !signal) return promise
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return }
    const settle = (finish: () => void) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      finish()
    }
    const onAbort = () => settle(() => reject(signal?.reason))
    const timer = timeoutMs === undefined
      ? undefined
      : setTimeout(() => settle(() => reject(createWatchTogetherError('rpc-timeout', 'the peer did not connect in time'))), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(value => settle(() => resolve(value)), error => settle(() => reject(error)))
  })
}

export const createRpc = (host: RpcHost) => {
  const channels = new Map<string, { receive: (from: string, message: OsraFrame) => void, links: Map<string, Link> }>()
  const transports = new Map<string, Map<string, Endpoint>>()

  const reply = (to: string, ch: string, code: 'no-channel' | 'reset', uuid?: string) => {
    try { host.post({ wt: 1, t: 'rpc.err', to, ch, code, ...uuid ? { uuid } : {} }).catch(() => {}) } catch {}
  }

  const createEndpoint = (peerId: string, ch: string, initiator: boolean, onFail: () => void): Endpoint => {
    const controller = new AbortController()
    const listeners = new Set<(message: Message, context: object) => void>()
    const announced = new Map<string, number>()
    let quiet = false
    const fail = (error: unknown, silently = false) => {
      if (controller.signal.aborted) return
      quiet = silently
      onFail()
      controller.abort(error)
    }
    const endpoint: Endpoint = {
      controller,
      transport: {
        isJson: true,
        emit: message => {
          if (quiet) return
          const frame = message as OsraFrame
          endpoint.uuid = frame.uuid
          if (frame.type === 'announce') {
            // the end that was called answers announces and never needs to open with one
            if (!frame.remoteUuid && !initiator) return
            const target = frame.remoteUuid ?? ''
            const now = Date.now()
            if (now - (announced.get(target) ?? -Infinity) < ANNOUNCE_GAP_MS) return
            announced.set(target, now)
          }
          // never a throw: osra sends results and stream chunks from detached tasks, where one is an unhandled rejection
          try { host.post({ wt: 1, t: 'rpc', to: peerId, ch, m: message }).catch(error => fail(error)) } catch (error) { fail(error) }
        },
        receive: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      },
      deliver: message => { for (const listener of Array.from(listeners)) listener(message as unknown as Message, {}) },
      fail,
    }
    return endpoint
  }

  const target = (peerId: string) => {
    const self = host.selfId()
    if (self === undefined) throw createWatchTogetherError('not-active', 'no party is active')
    if (!isId(peerId)) throw createWatchTogetherError('invalid-target', 'a peer id is a non-empty string')
    if (peerId === self) throw createWatchTogetherError('self-target', 'a member cannot call itself')
    if (!host.memberIds().includes(peerId)) throw createWatchTogetherError('peer-not-found', `${peerId} is not in the party`)
  }

  const channel = (name: string, handlers: unknown, options: RpcChannelOptions = {}): RpcChannel<unknown> => {
    if (!isChannelName(name)) throw new TypeError('watch-together: a channel name is 1 to 128 characters')
    if (channels.has(name) || transports.has(name)) throw createWatchTogetherError('duplicate-channel', `the channel ${name} is already registered`)
    const links = new Map<string, Link>()
    let disposed = false

    const open = (peerId: string, initiator: boolean): Link => {
      const uuid = crypto.randomUUID()
      const endpoint = createEndpoint(peerId, name, initiator, () => {
        clearTimeout(deadline)
        if (links.get(peerId)?.uuid === uuid) links.delete(peerId)
      })
      const context: RpcPeerContext = {
        peerId,
        get isLeader() { return host.leaderId() === peerId },
        get isOwner() { return host.ownerId() === peerId },
        signal: endpoint.controller.signal,
      }
      const local = typeof handlers === 'function' ? (handlers as (context: RpcPeerContext) => unknown)(context) : handlers
      // on every link, called or calling, so a handshake that stalls cannot leave osra announcing for the party's life
      const deadline = setTimeout(
        () => endpoint.fail(createWatchTogetherError('rpc-timeout', `${peerId} did not finish the ${name} handshake in time`)),
        options.handshakeTimeoutMs ?? host.handshakeTimeoutMs,
      )
      const remote: Promise<unknown> = expose(local as never, { transport: endpoint.transport, uuid, unregisterSignal: endpoint.controller.signal })
      const link: Link = Object.assign(endpoint, { uuid, remote })
      // the first announce may already have failed it
      if (endpoint.controller.signal.aborted) return link
      links.set(peerId, link)
      remote.then(() => clearTimeout(deadline), () => {})
      return link
    }

    const peer = async (peerId: string, callOptions?: RpcCallOptions) => {
      if (disposed) throw createWatchTogetherError('channel-unavailable', `the channel ${name} was disposed`)
      target(peerId)
      return within((links.get(peerId) ?? open(peerId, true)).remote, callOptions)
    }

    const others = () => {
      const self = host.selfId()
      if (self === undefined) throw createWatchTogetherError('not-active', 'no party is active')
      return host.memberIds().filter(id => id !== self)
    }

    const dispose = () => {
      if (disposed) return
      disposed = true
      channels.delete(name)
      for (const link of Array.from(links.values())) link.fail(createWatchTogetherError('channel-unavailable', `the channel ${name} was disposed`))
    }

    channels.set(name, {
      links,
      receive: (from, message) => {
        let link = links.get(from)
        if (message.type === 'announce') {
          // the same member under another osra uuid restarted inside the room's hold, where nobody is told it left
          if (link?.remoteUuid !== undefined && link.remoteUuid !== message.uuid) {
            link.fail(createWatchTogetherError('rpc-reset', `${from} restarted`), true)
            link = undefined
          }
          link ??= open(from, false)
          // only an announce that names this end: one in flight from the peer's last connection would pin the wrong uuid
          if (message.remoteUuid === link.uuid) link.remoteUuid = message.uuid
          link.deliver(message)
          return
        }
        if (!link || link.remoteUuid !== message.uuid || message.remoteUuid !== link.uuid) {
          // tells a peer still calling into a connection this end no longer has, which would otherwise wait forever
          if (message.type !== 'close') reply(from, name, 'reset', message.uuid)
          return
        }
        link.deliver(message)
        if (message.type === 'close') link.fail(createWatchTogetherError('rpc-reset', `${from} closed the connection`), true)
      },
    })

    return {
      name,
      peer,
      leader: async callOptions => {
        const leaderId = host.leaderId()
        if (leaderId === undefined) throw createWatchTogetherError('not-active', 'no party is active')
        return peer(leaderId, callOptions)
      },
      peers: async callOptions => {
        const ids = others()
        const settled = await Promise.allSettled(ids.map(id => peer(id, callOptions)))
        return new Map(ids.flatMap((id, index) => {
          const result = settled[index]!
          return result.status === 'fulfilled' ? [[id, result.value] as const] : []
        }))
      },
      mapPeers: async (fn, callOptions) => {
        const ids = others()
        const settled = await Promise.allSettled(ids.map(async id => fn(await peer(id, callOptions), id)))
        return new Map(ids.map((id, index) => [id, settled[index]!] as const))
      },
      disconnect: peerId => { links.get(peerId)?.fail(createWatchTogetherError('rpc-reset', `the connection to ${peerId} was closed`)) },
      dispose,
    }
  }

  const createTransport = (peerId: string, ch: string): RoomRpcTransport => {
    target(peerId)
    if (!isChannelName(ch)) throw new TypeError('watch-together: a channel name is 1 to 128 characters')
    if (channels.has(ch) || transports.get(ch)?.has(peerId)) throw createWatchTogetherError('duplicate-channel', `the channel ${ch} is already registered`)
    const endpoint = createEndpoint(peerId, ch, true, () => {
      const byPeer = transports.get(ch)
      if (byPeer?.get(peerId) !== endpoint) return
      byPeer.delete(peerId)
      if (!byPeer.size) transports.delete(ch)
    })
    transports.set(ch, (transports.get(ch) ?? new Map<string, Endpoint>()).set(peerId, endpoint))
    return {
      ...endpoint.transport,
      signal: endpoint.controller.signal,
      dispose: () => endpoint.fail(createWatchTogetherError('rpc-reset', 'the transport was disposed'), true),
    }
  }

  const endpoints = (): Endpoint[] => [
    ...Array.from(channels.values()).flatMap(entry => Array.from(entry.links.values())),
    ...Array.from(transports.values()).flatMap(byPeer => Array.from(byPeer.values())),
  ]

  return {
    api: { channel, createTransport } as PartyRpc,
    /** One `rpc` or `rpc.err` frame the room delivered live. The caller drops replayed ones. */
    receive: (from: string, frame: RpcFrame) => {
      const self = host.selfId()
      if (self === undefined || frame.to !== self || from === self) return
      const raw = transports.get(frame.ch)?.get(from)
      if (frame.t === 'rpc.err') {
        const end = raw ?? channels.get(frame.ch)?.links.get(from)
        if (!end) return
        if (frame.code === 'no-channel') end.fail(createWatchTogetherError('channel-unavailable', `${from} has no channel ${frame.ch}`), true)
        else if (frame.uuid === end.uuid) end.fail(createWatchTogetherError('rpc-reset', `${from} no longer holds this connection`), true)
        return
      }
      if (!isOsraFrame(frame.m)) return
      if (raw) raw.deliver(frame.m)
      else if (channels.has(frame.ch)) channels.get(frame.ch)!.receive(from, frame.m)
      else reply(from, frame.ch, 'no-channel')
    },
    peerLeft: (peerId: string) => {
      for (const entry of channels.values()) entry.links.get(peerId)?.fail(createWatchTogetherError('peer-left', `${peerId} left the party`), true)
      for (const byPeer of Array.from(transports.values())) byPeer.get(peerId)?.fail(createWatchTogetherError('peer-left', `${peerId} left the party`), true)
    },
    /** The party ended: every connection ends, every channel stays registered for the next one. */
    end: () => {
      for (const end of endpoints()) end.fail(createWatchTogetherError('not-active', 'the party ended'), true)
    },
  }
}
