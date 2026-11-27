// One room as the rooms service runs it, for tests: a single seq order shared by every member, a sender that
// cannot be forged, a member's own messages handed back to it, joined and left events, removal, blocks, a
// size cap, and a member that reloads inside the hold, which nobody is told about.
import type { RoomEventLike, RoomLike, RoomsApi } from '../../src/types'

import { createParty } from '../../src'
import type { CreatePartyOptions, Party } from '../../src'

export type WireEntry = { seq: number, from: string, text: string, frame: Record<string, unknown> | undefined }

export type FakeRoomHubOptions = {
  maxMessageBytes?: number
  /** milliseconds between a send and its delivery; 0, the default, delivers in a microtask */
  latencyMs?: number
}

type Connection = {
  readonly id: string
  alive: boolean
  readonly listeners: Set<(event: RoomEventLike) => void>
  readonly self: { id: string, maxMessageBytes: number, permissions: { send: boolean, receive: boolean, remove: boolean, block: boolean } }
  close: (reason: string) => void
  readonly room: RoomLike
}

const roomsError = (code: string, message = code) => Object.assign(new Error(`rooms: ${message}`), { code })

export const INVITE = `${'k'.repeat(43)}.https://app.example/room-1`

export const createFakeRoomHub = ({ maxMessageBytes = 262_144, latencyMs = 0 }: FakeRoomHubOptions = {}) => {
  const seats = new Map<string, Connection>()
  const blocked = new Set<string>()
  const wire: WireEntry[] = []
  const drops = new Set<(entry: WireEntry) => boolean>()
  const refusals = new Set<(from: string, text: string) => boolean>()
  let owner = ''
  let seq = 0

  // one event reaches every member before the next one starts, whoever sends while it is being delivered
  const dispatch = (deliver: () => void) => {
    if (latencyMs) setTimeout(deliver, latencyMs)
    else queueMicrotask(deliver)
  }
  const broadcast = (event: RoomEventLike, except?: string) => dispatch(() => {
    for (const connection of Array.from(seats.values())) {
      if (connection.id === except) continue
      for (const listener of Array.from(connection.listeners)) listener(event)
    }
  })

  const unseat = (connection: Connection, reason: 'left' | 'removed' | 'blocked', closed: string = reason) => {
    if (seats.get(connection.id) !== connection) return
    seats.delete(connection.id)
    connection.alive = false
    connection.listeners.clear()
    connection.close(closed)
    broadcast({ type: 'left', id: connection.id, reason } as RoomEventLike)
    if (!seats.size) owner = ''
  }

  const moderate = (by: Connection, id: string, permission: 'remove' | 'block') => {
    if (!by.alive) throw roomsError('closed', 'the room has ended')
    if (by.id !== owner && !by.self.permissions[permission]) throw roomsError('denied')
    if (id === owner) throw roomsError('denied', 'nobody removes the owner')
    const target = seats.get(id)
    if (permission === 'block') blocked.add(id)
    if (target) unseat(target, permission === 'block' ? 'blocked' : 'removed')
  }

  const connect = (id: string, silent: boolean): RoomLike => {
    if (blocked.has(id)) throw roomsError('blocked', 'you are blocked from this room')
    const previous = seats.get(id)
    if (previous) {
      previous.alive = false
      previous.listeners.clear()
    }
    const { promise: closed, resolve } = Promise.withResolvers<{ reason: string }>()
    const connection: Connection = {
      id,
      alive: true,
      listeners: new Set(),
      self: previous?.self ?? { id, maxMessageBytes, permissions: { send: true, receive: true, remove: false, block: false } },
      close: reason => resolve({ reason }),
      room: {
        id: 'https://app.example/room-1',
        invite: INVITE,
        get self() { return connection.self },
        get owner() { return owner },
        members: async () => Array.from(seats.values(), seat => ({ ...seat.self })),
        send: async text => {
          if (!connection.alive) throw roomsError('closed', 'the room has ended')
          const bytes = new TextEncoder().encode(text).length
          if (Math.ceil(bytes * 4 / 3) + 40 > connection.self.maxMessageBytes) throw roomsError('too-large', 'the message is too large')
          if (Array.from(refusals).some(refuse => refuse(id, text))) throw roomsError('rate-limited', 'sending too fast')
          let frame: WireEntry['frame']
          try { frame = JSON.parse(text) } catch {}
          const entry: WireEntry = { seq: ++seq, from: id, text, frame }
          wire.push(entry)
          if (Array.from(drops).some(drop => drop(entry))) return
          broadcast({ type: 'message', message: { seq: entry.seq, from: id, at: Date.now(), text, envelope: null }, replayed: false } as RoomEventLike)
        },
        remove: async target => moderate(connection, target, 'remove'),
        block: async target => moderate(connection, target, 'block'),
        on: async listener => {
          if (connection.alive) connection.listeners.add(listener)
          return () => { connection.listeners.delete(listener) }
        },
        leave: async () => unseat(connection, 'left'),
        closed,
      },
    }
    if (!seats.size) owner = id
    seats.set(id, connection)
    if (!previous && !silent) broadcast({ type: 'joined', member: { ...connection.self } } as RoomEventLike, id)
    return connection.room
  }

  return {
    invite: INVITE,
    /** every message the room took, in seq order, dropped ones included */
    wire,
    owner: () => owner,
    memberIds: () => Array.from(seats.keys()),
    /** the rooms api of one tab: `create` and `join` seat `id`, and a second join of a seated id is a reload inside the hold */
    rooms: (id: string): Required<RoomsApi> => ({
      create: async () => connect(id, false),
      join: async invite => {
        if (invite !== INVITE) throw roomsError('not-found', 'no such room')
        return connect(id, false)
      },
      available: async () => true,
    }),
    /** A reload inside the hold: the old handle goes dead with no word to anyone, and the new one has the same member id. */
    simulateSilentReload: (id: string): RoomLike => {
      if (!seats.has(id)) throw new Error(`${id} holds no seat`)
      return connect(id, true)
    },
    /** The seat is released as if the tab closed past the hold. */
    disconnect: (id: string) => {
      const connection = seats.get(id)
      if (connection) unseat(connection, 'left', 'unavailable')
    },
    /** The room is claimed by another member's account, which makes that member the owner. */
    setOwner: (id: string) => { owner = id },
    /** The room ends for one member with a reason of the room's own, and nobody else is told anything but that it left. */
    close: (id: string, reason: string) => {
      const connection = seats.get(id)
      if (connection) unseat(connection, 'left', reason)
    },
    grant: (id: string, permission: 'remove' | 'block') => {
      const connection = seats.get(id)
      if (connection) connection.self.permissions[permission] = true
    },
    limit: (id: string, bytes: number) => {
      const connection = seats.get(id)
      if (connection) connection.self.maxMessageBytes = bytes
    },
    /** Takes every later message that matches and delivers it to nobody. Returns the undo. */
    drop: (match: (entry: WireEntry) => boolean) => {
      drops.add(match)
      return () => { drops.delete(match) }
    },
    /** Refuses every later send that matches, as a member sending too fast is refused. Returns the undo. */
    refuse: (match: (from: string, text: string) => boolean) => {
      refusals.add(match)
      return () => { refusals.delete(match) }
    },
    /** Delivers one message to `to` marked replayed, as a mailbox page does. */
    replay: (to: string, from: string, text: string) => {
      const connection = seats.get(to)
      const event = { type: 'message', message: { seq: ++seq, from, at: Date.now(), text, envelope: null }, replayed: true } as RoomEventLike
      dispatch(() => { for (const listener of Array.from(connection?.listeners ?? [])) listener(event) })
    },
    /** Any event, to every member: `{ type: 'claim', ... }` and the like. */
    emit: (event: RoomEventLike) => broadcast(event),
  }
}

export type FakeRoomHub = ReturnType<typeof createFakeRoomHub>

/** Lets every queued delivery and promise callback run. With fake timers and latency, advance the timers instead. */
export const settle = async (turns = 200) => {
  for (let index = 0; index < turns; index++) await Promise.resolve()
}

/** A party seated as `id`, with no storage unless one is passed. */
export const member = (hub: FakeRoomHub, id: string, options: Partial<CreatePartyOptions> = {}): Party =>
  createParty({ rooms: hub.rooms(id), storage: null, ...options })

/** The frames of one kind the room took, optionally from one member. */
export const framesOf = (hub: FakeRoomHub, t: string, from?: string) =>
  hub.wire.filter(entry => entry.frame?.t === t && (from === undefined || entry.from === from))

/** A storage a test can read back. */
export const memoryStorage = (initial: Record<string, string> = {}) => {
  const values = new Map(Object.entries(initial))
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
}

/** A party of `ids`, the first one creating it and the rest joining in order, all active. */
export const partyOf = async (hub: FakeRoomHub, ids: readonly string[], options: Partial<CreatePartyOptions> = {}) => {
  const parties: Party[] = []
  for (const [index, id] of ids.entries()) {
    const party = member(hub, id, options)
    await (index ? party.join(hub.invite) : party.create())
    await settle()
    parties.push(party)
  }
  return parties
}
