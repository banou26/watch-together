// One room as the rooms service runs it, for tests: a single seq order shared by every member, a sender that
// cannot be forged, a member's own messages handed back to it, joined and left events, removal, blocks, a
// size cap, and the hold: a member whose connection is down keeps its seat for 20 s, stays in the list meanwhile,
// and nobody is told that it is back. A room nobody is seated in ends: whoever comes next owns a new one, numbered
// from 1 again. A restart of the service cuts everyone at once and holds no seat, so each is announced as it returns.
import type { RoomEventLike, RoomLike, RoomsApi } from '../../src/types'

import { createParty } from '../../src'
import type { CreatePartyOptions, Party } from '../../src'

export type WireEntry = { seq: number, from: string, text: string, frame: Record<string, unknown> | undefined }

export type FakeRoomHubOptions = {
  maxMessageBytes?: number
  /** milliseconds between a send and its delivery; 0, the default, delivers in a microtask */
  latencyMs?: number
  /** whether a member that comes back reads who owns the room by then, as from `@fkn/lib` 0.9.105 on; true by default */
  tellsOwner?: boolean
  /** whether more than 20 messages at once from a member, or 200 from all, are refused; true by default */
  limited?: boolean
}

type Connection = {
  readonly id: string
  budget: Budget
  /** the owner as this member was last told: at its join, on coming back (`tellsOwner`), or by a claim */
  owner: string
  alive: boolean
  /** set while the connection is down, until its seat is released */
  hold?: ReturnType<typeof setTimeout>
  readonly listeners: Set<(event: RoomEventLike) => void>
  readonly self: { id: string, maxMessageBytes: number, permissions: { send: boolean, receive: boolean, remove: boolean, block: boolean } }
  close: (reason: string) => void
  readonly room: RoomLike
}

const HOLD_MS = 20_000

type Budget = { left: number, at: number }

/** Takes one message out of a budget of `atOnce` that refills at half of that a second, or says that there is none left. */
const take = (budget: Budget, atOnce: number): boolean => {
  budget.left = Math.min(atOnce, budget.left + (Date.now() - budget.at) / 1_000 * atOnce / 2)
  budget.at = Date.now()
  if (budget.left < 1) return false
  budget.left -= 1
  return true
}
// for one member, and for the whole room
const MEMBER_AT_ONCE = 20
const ROOM_AT_ONCE = 200

const roomsError = (code: string, message = code) => Object.assign(new Error(`rooms: ${message}`), { code })

export const INVITE = `${'k'.repeat(43)}.https://app.example/room-1`

export const createFakeRoomHub = ({ maxMessageBytes = 262_144, latencyMs = 0, tellsOwner = true, limited = true }: FakeRoomHubOptions = {}) => {
  const seats = new Map<string, Connection>()
  const dropped = new Map<string, Connection>()
  const blocked = new Set<string>()
  const wire: WireEntry[] = []
  const drops = new Set<(entry: WireEntry) => boolean>()
  const refusals = new Set<(from: string, text: string) => boolean>()
  const tooFast = new Map<string, number>()
  const roomBudget: Budget = { left: ROOM_AT_ONCE, at: Date.now() }
  let open = false
  let owner = ''
  let seq = 0

  const openFor = (id: string) => {
    if (open) return
    open = true
    owner = id
    seq = 0
  }

  // one event reaches every member before the next one starts, whoever sends while it is being delivered
  const dispatch = (deliver: () => void) => {
    if (latencyMs) setTimeout(deliver, latencyMs)
    else queueMicrotask(deliver)
  }
  const broadcast = (event: RoomEventLike, except?: string) => dispatch(() => {
    for (const connection of Array.from(seats.values())) {
      if (connection.id === except || connection.hold) continue
      for (const listener of Array.from(connection.listeners)) listener(event)
    }
  })

  const release = (connection: Connection, reason: 'left' | 'removed' | 'blocked') => {
    if (seats.get(connection.id) !== connection) return false
    clearTimeout(connection.hold)
    connection.hold = undefined
    seats.delete(connection.id)
    broadcast({ type: 'left', id: connection.id, reason } as RoomEventLike)
    // what it was granted goes with the seat
    Object.assign(connection.self.permissions, { remove: false, block: false })
    if (!seats.size) {
      open = false
      owner = ''
      blocked.clear()
    }
    return true
  }

  const unseat = (connection: Connection, reason: 'left' | 'removed' | 'blocked', closed: string = reason) => {
    if (!release(connection, reason)) return
    connection.alive = false
    connection.listeners.clear()
    connection.close(closed)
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
      clearTimeout(previous.hold)
      previous.hold = undefined
      previous.alive = false
      previous.listeners.clear()
    }
    const { promise: closed, resolve } = Promise.withResolvers<{ reason: string }>()
    openFor(id)
    const connection: Connection = {
      id,
      budget: previous?.budget ?? { left: MEMBER_AT_ONCE, at: Date.now() },
      owner,
      alive: true,
      listeners: new Set(),
      self: previous?.self ?? { id, maxMessageBytes, permissions: { send: true, receive: true, remove: false, block: false } },
      close: reason => resolve({ reason }),
      room: {
        id: 'https://app.example/room-1',
        invite: INVITE,
        get self() { return connection.self },
        get owner() { return connection.owner },
        members: async () => Array.from(seats.values()).map(seat => ({ ...seat.self })),
        send: async text => {
          if (!connection.alive) throw roomsError('closed', 'the room has ended')
          if (connection.hold || seats.get(id) !== connection) throw roomsError('unavailable', 'rooms are unavailable')
          const bytes = new TextEncoder().encode(text).length
          if (Math.ceil(bytes * 4 / 3) + 40 > connection.self.maxMessageBytes) throw roomsError('too-large', 'the message is too large')
          const refused = limited && !(take(connection.budget, MEMBER_AT_ONCE) && take(roomBudget, ROOM_AT_ONCE))
          if (refused) tooFast.set(id, (tooFast.get(id) ?? 0) + 1)
          if (refused || Array.from(refusals).some(refuse => refuse(id, text))) throw roomsError('rate-limited', 'sending too fast')
          let frame: WireEntry['frame']
          try { frame = JSON.parse(text) } catch {}
          const entry: WireEntry = { seq: ++seq, from: id, text, frame }
          wire.push(entry)
          if (Array.from(drops).some(drop => drop(entry))) return
          broadcast({ type: 'message', message: { seq: entry.seq, from: id, at: Date.now(), text, envelope: null }, replayed: false } as RoomEventLike)
        },
        remove: async target => moderate(connection, target, 'remove'),
        block: async target => moderate(connection, target, 'block'),
        grant: async (target, permission) => {
          if (id !== owner) throw roomsError('denied')
          const granted = seats.get(target)
          if (!granted) throw roomsError('not-found')
          granted.self.permissions[permission] = true
          broadcast({ type: 'permissions', id: target, permissions: { ...granted.self.permissions } } as RoomEventLike)
        },
        on: async listener => {
          if (connection.alive) connection.listeners.add(listener)
          return () => { connection.listeners.delete(listener) }
        },
        leave: async () => unseat(connection, 'left'),
        closed,
      },
    }
    seats.set(id, connection)
    if (!previous && !silent) broadcast({ type: 'joined', member: { ...connection.self } } as RoomEventLike, id)
    return connection.room
  }

  return {
    invite: INVITE,
    /** every message the room took, in seq order, dropped ones included */
    wire,
    /** the members the room refused because they, or all together, sent too fast, and how often */
    tooFast,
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
    /**
     * The connection drops, as when a page reloads or a network goes: the seat is held for 20 s, then released. The
     * member's own client gives up as long after, unless it is `asleep`, as on a closed laptop.
     */
    drop: (id: string, { asleep = false } = {}) => {
      const connection = seats.get(id)
      if (!connection) return
      dropped.set(id, connection)
      connection.hold = setTimeout(() => asleep ? release(connection, 'left') : unseat(connection, 'left', 'unavailable'), HOLD_MS)
    },
    /** The dropped connection is back. Inside the hold only its own member is told, past it everyone hears it join. */
    redial: (id: string) => {
      const connection = dropped.get(id)
      if (!connection?.alive) throw new Error(`${id} has no dropped connection`)
      dropped.delete(id)
      clearTimeout(connection.hold)
      connection.hold = undefined
      if (!seats.has(id)) {
        openFor(id)
        connection.budget = { left: MEMBER_AT_ONCE, at: Date.now() }
        seats.set(id, connection)
        broadcast({ type: 'joined', member: { ...connection.self } } as RoomEventLike, id)
      }
      if (tellsOwner) connection.owner = owner
      for (const listener of Array.from(connection.listeners)) listener({ type: 'rejoined', seq } as RoomEventLike)
    },
    /** The service restarts: every connection is cut at once, no seat is held, and the room itself lives on. */
    restart: () => {
      for (const connection of Array.from(seats.values())) {
        if (connection.hold) continue
        seats.delete(connection.id)
        dropped.set(connection.id, connection)
      }
    },
    /** The seat is released as if the tab closed past the hold. */
    disconnect: (id: string) => {
      const connection = seats.get(id)
      if (connection) unseat(connection, 'left', 'unavailable')
    },
    /** The room is claimed by another member's account, which makes that member the owner. */
    setOwner: (id: string) => {
      owner = id
      for (const seat of seats.values()) seat.owner = id
    },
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
    lose: (match: (entry: WireEntry) => boolean) => {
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
    /** A message that a member sends from another of its devices, which are one member to the room. */
    elsewhere: (id: string, frame: Record<string, unknown>) => {
      const entry: WireEntry = { seq: ++seq, from: id, text: JSON.stringify(frame), frame }
      wire.push(entry)
      broadcast({ type: 'message', message: { seq: entry.seq, from: id, at: Date.now(), text: entry.text, envelope: null }, replayed: false } as RoomEventLike)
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
