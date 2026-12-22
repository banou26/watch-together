import type { ClockSample } from './clock.js'
import type { WireMessage } from './protocol.js'
import type { Feature, FeatureContext, FeatureHandle, FeatureMessageMeta, FeatureMessageOptions } from './feature.js'
import type { PartyRpc, RpcChannel, RpcChannelOptions } from './rpc.js'
import type {
  LeaderChange, LeaderChangeReason, PartyEndReason, PartyMember, PartyState, RoomEventLike, RoomKnownEventLike,
  RoomLike, RoomMessageLike, RoomsApi, RoomsErrorLike, RoomsLoader, SocialLoader, SocialPerson, SocialPresence,
  StorageLike,
} from './types.js'

import { bestSample, clockSample, MAX_USABLE_RTT_MS } from './clock.js'
import { createWatchTogetherError } from './errors.js'
import { decodeWireMessage, displayName, encodeWireMessage, isChannelName, isId } from './protocol.js'
import { createRpc } from './rpc.js'

export type CreatePartyOptions = {
  /** `@fkn/lib/rooms`, or a loader for it */
  rooms: RoomsLoader
  /** where the invite to resume, whose party it is and the member's name are kept; `sessionStorage` when there is one, `null` for nowhere */
  storage?: StorageLike | null
  /** the storage key of the invite, `'watch-together:invite'` by default */
  sessionKey?: string
  /** the storage key of the member's name, `'watch-together:name'` by default */
  nameKey?: string
  /** `social` of `@banou/social`, or a loader for it, for the names and pictures it proves */
  social?: SocialLoader
  /** what the owner leaving does: `'fallback'`, the default, keeps the party under another leader; `'end'` ends it for everyone */
  onOwnerLeave?: 'fallback' | 'end'
  /**
   * How often the owner and the leader say who leads, for a member that reloaded unnoticed; 10,000 by default.
   * An owner that reloaded or lost its connection listens for one interval and a quarter (2,000 more at most) before it
   * speaks again, so every member of a party uses the same value.
   */
  leaderSyncIntervalMs?: number
  /**
   * How a follower times the leader's clock: `samples` round trips (5), `spacingMs` apart (400), redone every
   * `intervalMs` (60,000), keeping none slower than `maxUsableRttMs` (4,000). `now` is this member's clock,
   * `Date.now` by default.
   */
  clock?: { samples?: number, spacingMs?: number, intervalMs?: number, maxUsableRttMs?: number, now?: () => number }
  /** `handshakeTimeoutMs`: how long an RPC handshake with one peer may take, 10,000 by default */
  rpc?: { handshakeTimeoutMs?: number }
}

export type Party = {
  getState: () => PartyState
  subscribe: (listener: (state: PartyState) => void) => () => void
  /** Opens a new room and becomes its owner and leader. */
  create: () => Promise<void>
  join: (invite: string) => Promise<void>
  /**
   * Rejoins the party this tab was in before a reload. Silent when there was none, or when the room refuses. If everyone
   * left meanwhile the room opens again, with this member alone in it, and the party is still its owner's.
   */
  resume: () => Promise<void>
  leave: () => Promise<void>
  /** Clears an ended or failed party from view. */
  dismiss: () => void

  /** Who leads: the member whose player the others follow. Undefined outside an active party. */
  leaderId: () => string | undefined
  ownerId: () => string | undefined
  selfId: () => string | undefined
  isLeader: () => boolean
  isOwner: () => boolean
  onLeaderChange: (listener: (change: LeaderChange) => void) => () => void
  /**
   * Hands the lead to `peerId`, as the leader or the owner. It takes effect when the room delivers it, in the
   * same order for every member. Rejects `not-active`, `not-authorized`, `invalid-target` or `peer-not-found`.
   */
  transferLeader: (peerId: string) => Promise<void>
  /** Takes the lead back, as the owner. Rejects `not-active` or `not-authorized`. */
  reclaimLeader: () => Promise<void>
  /**
   * How the leader's clock compares to this one, once timed; undefined until then, for the leader itself, and
   * right after the leader changes. Turn a leader timestamp into a local one with `toLocalTime`.
   */
  leaderClock: () => ClockSample | undefined

  /** Everyone in the party, with their names and who Social proved them to be where known. */
  roster: () => PartyMember[]
  name: () => string | undefined
  /** Call yourself this, here and in every party this storage joins. */
  setName: (name: string | undefined) => void
  /** What a member is called: by Social where it proved who they are, else what they called themselves. */
  nameOf: (id: string) => string | undefined
  /** Who Social proved a member to be, or undefined while it has not. */
  personOf: (id: string) => SocialPerson | undefined
  /** A name or a person changed. */
  onPresence: (listener: () => void) => () => void
  /** The invite of the active party. Build a link with `partyLink`. */
  invite: () => string | undefined
  /** Puts a member out, as the owner or with the room's `remove` permission; they can come back through the invite. */
  kick: (id: string) => Promise<void>
  /** Puts a member out and keeps them out for the room's life, as the owner or with the room's `block` permission. */
  ban: (id: string) => Promise<void>

  rpc: PartyRpc
  /** Adds a feature. It stays across parties until its handle is disposed. Throws `duplicate-feature` on a name in use. */
  use: <TApi>(feature: Feature<TApi>) => FeatureHandle<TApi>
}

type Timer = ReturnType<typeof setTimeout>
type LeaderSync = Extract<WireMessage, { t: 'leader.sync' }>

type Session = {
  readonly room: RoomLike
  /**
   * Whose party it is. Once everyone has been away the room starts again and belongs to whoever is back first, but the
   * party stays its owner's.
   */
  owner: string
  /** whether it opened the party, was told whose it is or remembers it, and did not just take the room's owner for it */
  told: boolean
  members: Set<string>
  leaderId: string
  leaderSeq: number
  /** what `leaderSeq` was in the room as it was before it began again, for a lead as old as that; 0 for any other */
  before: number
  lastSeq: number
  /** whether this member's leader is known rather than assumed; an assumed one never speaks for the party */
  established: boolean
  /** when its leader last changed */
  changedAt: number
  /** when it last heard anything from the room, its own words included */
  heardAt: number
  /** whether an owner still finding out who leads has taken a leader's word for it yet */
  ownerSynced: boolean
  /** events held until the roster is in, then handled in order */
  queue?: RoomEventLike[]
  off?: () => void
  readonly names: Map<string, string>
  readonly timers: Set<Timer>
  /** members the room does not list, who may only be reloading: each is gone unless heard before its timer runs out */
  readonly missing: Map<string, Timer>
  /** the end of the window in which the owner listens for whoever leads */
  listening?: Timer
  clock?: ClockSample
  round?: ClockSample[]
  readonly pings: Map<number, number>
  /** how many pings it answered within the last second, as the leader */
  answered: number
  /** set for a moment after greeting a joiner of a large party; `again` when another came meanwhile */
  greeting?: { again: boolean }
  clockTimer?: Timer
  presence?: SocialPresence
}

type FeatureEntry = {
  readonly messages: Set<{ listener: (payload: unknown, meta: FeatureMessageMeta) => void, options: FeatureMessageOptions }>
  readonly active: Set<() => void>
  readonly end: Set<(reason: PartyEndReason) => void>
  readonly leader: Set<(change: LeaderChange) => void>
  readonly join: Set<(id: string) => void>
  readonly leave: Set<(id: string) => void>
}

// fkn.app dials for 20 s before it gives a room up, and the last dial may take a while to be answered
const MISSING_MS = 30_000
// how often a member says its name again: one that reloaded inside the room's hold heard no introductions
const NAME_BEAT_MS = 30_000
// how long a message may take to the owner, and the owner's next word back
const OWNER_HEARD_MS = 5_000
const ANSWERS_A_SECOND = 5
// a room message carries about four thirds of its text once sealed, so this keeps a frame under the room's own cap
const BYTE_CAP_RATIO = 0.72
const END_REASONS: ReadonlySet<string> = new Set<PartyEndReason>(['left', 'removed', 'blocked', 'ended', 'unavailable'])

const defaultStorage = (): StorageLike | undefined => {
  try { return globalThis.sessionStorage } catch { return undefined }
}

const isRoomsError = (error: unknown): error is RoomsErrorLike =>
  error instanceof Error && typeof (error as { code?: unknown }).code === 'string'

// a UTF-16 code unit is at most 3 bytes of UTF-8, so most frames are cleared without encoding them
const fits = (text: string, bytes: number): boolean => text.length * 3 <= bytes || new TextEncoder().encode(text).length <= bytes

const emit = <TArgs extends unknown[]>(listeners: Iterable<(...args: TArgs) => void>, ...args: TArgs) => {
  for (const listener of Array.from(listeners)) listener(...args)
}

const subscribeTo = <T>(listeners: Set<T>, listener: T) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * A party: one room, its members, who leads, the leader's clock, and RPC and features on top.
 *
 * It holds no room until `create`, `join` or `resume`, and everything registered on it (features, RPC
 * channels, listeners) stays from one party to the next.
 */
export const createParty = (options: CreatePartyOptions): Party => {
  const storage = options.storage === undefined ? defaultStorage() : options.storage ?? undefined
  const sessionKey = options.sessionKey ?? 'watch-together:invite'
  const nameKey = options.nameKey ?? 'watch-together:name'
  const leaderSyncIntervalMs = options.leaderSyncIntervalMs ?? 10_000
  const samples = options.clock?.samples ?? 5
  const spacingMs = options.clock?.spacingMs ?? 400
  const clockIntervalMs = options.clock?.intervalMs ?? 60_000
  const maxUsableRttMs = options.clock?.maxUsableRttMs ?? MAX_USABLE_RTT_MS
  const now = options.clock?.now ?? Date.now
  // the leader's own beat falls inside one interval, so past that and some slack nobody else leads
  const listenMs = leaderSyncIntervalMs + Math.min(2_000, Math.ceil(leaderSyncIntervalMs / 4))

  let state: PartyState = { status: 'idle' }
  let session: Session | undefined
  let openGeneration = 0
  let nonce = 1
  const stateListeners = new Set<(state: PartyState) => void>()
  const leaderListeners = new Set<(change: LeaderChange) => void>()
  const presenceListeners = new Set<() => void>()
  const features = new Map<string, FeatureEntry>()

  const read = (key: string): string | undefined => { try { return storage?.getItem(key) ?? undefined } catch { return undefined } }
  const write = (key: string, value: string | undefined) => {
    try {
      if (value === undefined) storage?.removeItem(key)
      else storage?.setItem(key, value)
    } catch {}
  }
  // What a page that is loaded anew has to know: the party this tab is in, and whose it is, unless that is only a guess. The
  // room forgets the second once everyone was away, as when two phones were locked for a while and dropped their pages.
  const ownerKey = `${sessionKey}:owner`
  const keep = (current?: Session) => {
    write(sessionKey, current?.room.invite)
    write(ownerKey, current?.told ? current.owner : undefined)
  }
  let ownName = displayName(read(nameKey))

  const setState = (next: PartyState) => {
    state = next
    emit(stateListeners, state)
  }

  const activeState = ({ room, owner, members, leaderId, leaderSeq }: Session): PartyState => ({
    status: 'active',
    invite: room.invite,
    roomId: room.id,
    self: room.self.id,
    owner,
    leader: leaderId,
    leaderSeq,
    isOwner: owner === room.self.id,
    isLeader: leaderId === room.self.id,
    members: Array.from(members).sort(),
  })

  const syncState = () => {
    if (!session || session.queue || state.status !== 'active') return
    const next = activeState(session)
    if (JSON.stringify(next) === JSON.stringify(state)) return
    keep(session)
    setState(next)
  }

  // throws when the frame cannot go out at all; the promise rejects when the room refused it
  const post = (message: WireMessage): Promise<unknown> => {
    if (!session) throw createWatchTogetherError('not-active', 'no party is active')
    const text = encodeWireMessage(message)
    const cap = Math.floor(session.room.self.maxMessageBytes * BYTE_CAP_RATIO)
    if (!fits(text, cap)) {
      throw createWatchTogetherError('message-too-large', `a frame of ${text.length} characters is over this room's ${cap} bytes`)
    }
    return session.room.send(text)
  }

  // fire and forget: a refusal of one frame is not the party's business, and the next beat says it again
  const say = (message: WireMessage): boolean => {
    try {
      post(message).catch(() => {})
      return true
    } catch { return false }
  }

  const rpc = createRpc({
    selfId: () => state.status === 'active' ? state.self : undefined,
    ownerId: () => state.status === 'active' ? state.owner : undefined,
    leaderId: () => state.status === 'active' ? session?.leaderId : undefined,
    memberIds: () => state.status === 'active' && session ? Array.from(session.members) : [],
    post,
    handshakeTimeoutMs: options.rpc?.handshakeTimeoutMs ?? 10_000,
  })

  const later = (current: Session, run: () => void, ms: number): Timer => {
    const timer = setTimeout(() => {
      current.timers.delete(timer)
      if (session === current) run()
    }, ms)
    current.timers.add(timer)
    return timer
  }
  const cancel = (current: Session, timer: Timer | undefined) => {
    clearTimeout(timer)
    if (timer) current.timers.delete(timer)
  }

  const personOf = (id: string): SocialPerson | undefined => session?.presence?.of(id).person ?? undefined
  const nameOf = (id: string): string | undefined => personOf(id)?.displayName ?? session?.names.get(id)

  // One round of round trips to the leader. The round's fastest sample replaces the standing one when it
  // closes, rather than the fastest ever seen, which years of drift could never dislodge.
  const measureClock = (current: Session) => {
    const round: ClockSample[] = []
    current.round = round
    current.clockTimer = later(current, () => measureClock(current), clockIntervalMs)
    for (let index = 0; index < samples; index++) {
      later(current, () => {
        if (current.round !== round) return
        const at = now()
        const n = nonce++
        current.pings.set(n, at)
        later(current, () => { current.pings.delete(n) }, maxUsableRttMs)
        say({ wt: 1, t: 'ping', n, at })
      }, index * spacingMs)
    }
    later(current, () => {
      if (current.round !== round) return
      current.round = undefined
      const best = bestSample(round, maxUsableRttMs)
      if (best) current.clock = best
      // none was answered: the leader was away, or had too many to answer
      else if (!current.clock) restartClock(current, turnMs(current))
    }, samples * spacingMs + maxUsableRttMs)
  }

  // the clock is the leader's: a new leader is another machine, so nothing measured against the last one holds
  const restartClock = (current: Session, delayMs = 0) => {
    cancel(current, current.clockTimer)
    current.clock = undefined
    current.round = undefined
    current.pings.clear()
    if (current.leaderId === current.room.self.id) return
    if (delayMs) current.clockTimer = later(current, () => measureClock(current), delayMs)
    else measureClock(current)
  }

  // The room takes 10 messages a second from a member and 100 from all together, 20 and 200 at once, and closes the
  // connection of a member that it keeps refusing. A party of five stays far from that, and each member past it adds.
  const extra = ({ members }: Session) => Math.max(0, members.size - 5)
  // for when the whole party times the leader at once
  const turnMs = (current: Session) => Math.random() * extra(current) * 1_000

  const tellLeader = (change: LeaderChange) => {
    emit(leaderListeners, change)
    for (const feature of Array.from(features.values())) emit(feature.leader, change)
  }

  const setLeader = (current: Session, leaderId: string, seq: number, reason: LeaderChangeReason, before = 0) => {
    const previousLeaderId = current.leaderId
    current.leaderSeq = seq
    current.before = before
    if (leaderId !== previousLeaderId) {
      current.leaderId = leaderId
      current.changedAt = Date.now()
      restartClock(current, turnMs(current))
    }
    syncState()
    if (leaderId !== previousLeaderId) tellLeader({ previousLeaderId, leaderId, reason, seq })
  }

  // the owner while it is here, else the smallest member id: every member works out the same one
  const fallbackLeader = ({ room, owner, members }: Session): string =>
    members.has(owner) ? owner : Array.from(members).sort()[0] ?? room.self.id

  const sayLeader = ({ owner, told, leaderId, leaderSeq, before }: Session) => {
    say({ wt: 1, t: 'leader.sync', leaderId, sinceSeq: leaderSeq, before, owner, guess: !told })
  }

  // Whoever reloaded or lost its connection may have missed a handoff, and only assumes who leads until somebody says. Nobody
  // corrects the owner, so that one stops saying it as well and listens for whoever does. The window has an end because an
  // owner that stayed unsure would take any member's claim, however late.
  const listen = (current: Session) => {
    const { id } = current.room.self
    current.established = false
    if (id !== current.owner) return
    current.ownerSynced = false
    cancel(current, current.listening)
    current.listening = later(current, () => {
      if (id !== current.owner || current.established) return
      current.established = true
      if (current.ownerSynced) sayLeader(current)
      // nobody leads, and a member that still believes in someone takes only a newer lead
      else say({ wt: 1, t: 'leader', to: id })
    }, listenMs)
  }

  /** Takes a member off the missing, and says whether it was one. */
  const found = (current: Session, id: string): boolean => {
    cancel(current, current.missing.get(id))
    return current.missing.delete(id)
  }
  // The room lists everyone it holds a seat for, but a restart of the service holds none: whoever is back first is alone in
  // the list, and hears each of the others join. So one that is not listed is still here for as long as coming back can
  // take. That starts over whenever this member comes back itself: what it could not hear was no silence.
  const miss = (current: Session, id: string) => {
    found(current, id)
    current.missing.set(id, later(current, () => {
      // Somebody speaks every `leaderSyncIntervalMs`. Nothing for longer, and it is this member that was away.
      if (Date.now() - current.heardAt > listenMs) miss(current, id)
      else onLeft(current, id)
    }, MISSING_MS))
  }
  const expect = (current: Session, id: string) => {
    if (current.members.has(id)) return
    current.members.add(id)
    miss(current, id)
  }
  // Who says who leads, and whose party it is: its leader, its owner once it knows, or a newcomer would take a guess for the
  // owner's word, and whoever opened the room again, since newcomers take that one for the owner.
  const speaks = ({ room, owner, leaderId, established }: Session) => {
    const { id } = room.self
    return id === owner ? established : id === leaderId || id === room.owner
  }
  const sayName = () => { if (ownName) say({ wt: 1, t: 'name', name: ownName }) }

  const detach = (reason: PartyEndReason) => {
    const current = session
    if (!current) return
    session = undefined
    current.off?.()
    for (const timer of current.timers) clearTimeout(timer)
    current.timers.clear()
    current.presence?.end()
    rpc.end()
    if (current.queue) return
    for (const feature of Array.from(features.values())) emit(feature.end, reason)
    emit(presenceListeners)
  }

  const end = async (reason: PartyEndReason) => {
    const leaving = session?.room
    detach(reason)
    keep()
    setState({ status: 'ended', reason })
    await leaving?.leave().catch(() => {})
  }

  const onLeaderFrame = (current: Session, from: string, to: string, seq: number) => {
    if (from !== current.owner && from !== current.leaderId) return
    if (to !== from && !current.members.has(to)) return
    if (from === current.owner) current.established = true
    const reason = from === current.leaderId ? 'handoff' : to === from ? 'reclaim' : 'owner-assign'
    setLeader(current, to, seq, reason)
  }

  const onLeaderSync = (current: Session, from: string, { leaderId, sinceSeq, before, owner, guess }: LeaderSync, seq: number) => {
    // a sync tells of a lead taken earlier in the room's order, never at or past its own seq
    if (sinceSeq >= seq) return
    const { room, members, established, owner: taken } = current
    // A friend who opened the link while the host was away takes the party for its own, until somebody who knows better says
    // so. The host does it even while it listens: who has only guessed so far knows of no handoff it missed.
    if (guess && current.told && owner !== taken) {
      sayLeader(current)
      return
    }
    // 0.0.2 does the same and cannot say that it guessed. Since the start only the owner leads, whom this member knows.
    if (current.told && owner === undefined && sinceSeq === 0) return
    // A newcomer took the room's owner for the party's, until it is told. The last word is with the room's owner, so that
    // all end up with the same one.
    if (owner !== undefined && (!current.told || from === room.owner)) {
      current.told ||= !guess
      if (owner !== current.owner) {
        current.owner = owner
        if (owner === room.self.id) listen(current)
        else expect(current, owner)
        entrust(current)
      }
      keep(current)
      syncState()
    }
    // who the owner is may come in the same word as who leads, from the one it took for the owner or from the owner itself
    const owns = room.self.id === current.owner
    const byOwner = from === taken || from === current.owner
    // The owner speaks for the party while it is here, any member once it is gone. Nobody corrects the owner but another of
    // its own devices, which are one member to the room.
    const settles = byOwner || !owns && (!members.has(current.owner) || current.missing.has(current.owner))
    // Whoever was told nothing yet takes the word of a member that says it leads, an owner that came back or reloaded too
    // until its window closes. The latest lead wins, as a leader that just handed over may still name itself.
    if (!settles && (established || from !== leaderId)) return
    const newer = sinceSeq - current.leaderSeq || before - current.before
    // The owner's word holds even when it names an older lead, but for a newer one this member heard of so lately that the
    // owner had not when it spoke.
    if (newer < 0 && !(byOwner && !owns && Date.now() - current.changedAt > OWNER_HEARD_MS)) return
    // A fallback counts from the last message heard, which may be the one that gave somebody else the lead. Nobody can tell
    // who is right then, so everyone takes the same one.
    const knows = established || current.ownerSynced
    if (newer === 0 && !(byOwner && !owns || !knows || leaderId < current.leaderId)) return
    if (!members.has(leaderId)) return
    if (owns) current.ownerSynced = true
    else if (settles) current.established = true
    setLeader(current, leaderId, sinceSeq, 'sync', before)
  }

  const onMessage = (current: Session, { seq, from, at, text }: RoomMessageLike, replayed: boolean) => {
    if (seq > current.lastSeq) current.lastSeq = seq
    current.heardAt = Date.now()
    const selfId = current.room.self.id
    const self = from === selfId
    if (!replayed && !self && !found(current, from) && !current.members.has(from)) onJoined(current, from)
    const message = decodeWireMessage(text)
    if (!message) return
    switch (message.t) {
      case 'leader':
        if (!replayed) onLeaderFrame(current, from, message.to, seq)
        return
      case 'leader.sync':
        if (!replayed) onLeaderSync(current, from, message, seq)
        return
      case 'ping':
        if (replayed || self) return
        if (current.leaderId === selfId) {
          // one that is not answered costs its sender a sample, one too many might cost everybody the leader's pause
          if (extra(current) && current.answered >= ANSWERS_A_SECOND) return
          current.answered += 1
          later(current, () => { current.answered -= 1 }, 1_000)
          say({ wt: 1, t: 'pong', n: message.n, at: message.at, leader: now() })
        }
        // a leader never asks: this one reloaded and does not know that it leads
        else if (from === current.leaderId) sayLeader(current)
        return
      case 'pong': {
        if (replayed || from !== current.leaderId) return
        const sent = current.pings.get(message.n)
        // the echoed stamp must be the one that went out under that nonce, or it is not this member's trip
        if (sent === undefined || sent !== message.at) return
        current.pings.delete(message.n)
        const sample = clockSample(sent, message.leader, now())
        if (sample.rtt < 0 || sample.rtt > maxUsableRttMs) return
        current.round?.push(sample)
        // the first answer beats no answer: a follower should not watch a whole round go by unmeasured
        current.clock ??= sample
        return
      }
      case 'name':
        if (current.names.get(from) === message.name) return
        current.names.set(from, message.name)
        emit(presenceListeners)
        return
      case 'rpc':
      case 'rpc.err':
        if (!replayed) rpc.receive(from, message)
        return
      case 'f': {
        const feature = features.get(message.f)
        if (!feature) return
        const meta: FeatureMessageMeta = { from, self, replayed, seq, at }
        for (const { listener, options } of Array.from(feature.messages)) {
          if (options.ignoreSelf && self || options.ignoreReplayed && replayed) continue
          if (options.leaderOnly && from !== current.leaderId) continue
          listener(message.d, meta)
        }
      }
    }
  }

  // For whoever just came: who leads, from those who speak for the party, and what this member is called. All of a large
  // party says so to each of them, so there one word goes to everyone who came meanwhile.
  const greet = (current: Session) => {
    if (current.greeting) {
      current.greeting.again = true
      return
    }
    if (speaks(current)) sayLeader(current)
    sayName()
    if (!extra(current)) return
    const greeting = current.greeting = { again: false }
    later(current, () => {
      current.greeting = undefined
      if (greeting.again) greet(current)
    }, Math.max(400, extra(current) * 40))
  }

  // Only the room's owner may put anybody out, so whoever opened it again lets the party's owner do so too.
  const entrust = ({ room, owner, members }: Session) => {
    if (room.self.id !== room.owner || room.self.id === owner || !members.has(owner)) return
    for (const permission of ['remove', 'block'] as const) room.grant?.(owner, permission).catch(() => {})
  }

  const onJoined = (current: Session, id: string) => {
    const { room, members } = current
    if (id === room.self.id) return
    // a missing one that joins may be back as another page, which knows nothing of this one
    const known = !found(current, id) && members.has(id)
    members.add(id)
    greet(current)
    if (id === current.owner) entrust(current)
    syncState()
    if (!known) for (const feature of Array.from(features.values())) emit(feature.join, id)
  }

  const onLeft = (current: Session, id: string) => {
    const { owner, members } = current
    found(current, id)
    if (!members.delete(id)) return
    current.names.delete(id)
    rpc.peerLeft(id)
    if (id === owner && options.onOwnerLeave === 'end') {
      void end('owner-left')
      return
    }
    if (id === current.leaderId) {
      // Everyone here works out the same one from what the room told them all. One that only assumed the last leader goes on
      // assuming, since the others may have known another.
      setLeader(current, fallbackLeader(current), current.established ? Math.max(current.leaderSeq, current.lastSeq) : 0, 'fallback')
    }
    syncState()
    for (const feature of Array.from(features.values())) emit(feature.leave, id)
  }

  // What was said while the connection was down is lost, both ways: who came is in the room's list, who leads comes with the
  // next beat, and the features ask for the rest, or tell it again where this member leads.
  const onRejoined = async (current: Session, seq: number) => {
    const { room, members } = current
    // The room may have ended meanwhile and begun again, and no lead told from now on is older than the one this member knows.
    // Its count shows that only until it passes the last one heard, and whoever heard nothing for so long had lost its seat.
    if (seq < current.lastSeq || Date.now() - current.heardAt > MISSING_MS) {
      current.before ||= current.leaderSeq
      current.leaderSeq = 0
    }
    current.lastSeq = seq
    // an owner that was alone has missed no handoff, and a friend who came meanwhile waits for it
    if (members.size > 1) listen(current)
    const before = Array.from(members)
    const roster = await room.members().catch(() => undefined)
    if (session !== current) return
    const listed = new Set(roster?.map(({ id }) => id) ?? before)
    greet(current)
    // an event that came with the list has the last word on a member known before
    for (const id of listed) if (!found(current, id) && !before.includes(id)) onJoined(current, id)
    for (const id of before) if (id !== room.self.id && !listed.has(id) && members.has(id)) miss(current, id)
    entrust(current)
    restartClock(current, turnMs(current))
    const { leaderId, leaderSeq } = current
    tellLeader({ previousLeaderId: leaderId, leaderId, reason: 'init', seq: leaderSeq })
  }

  const onEvent = (current: Session, raw: RoomEventLike) => {
    // a room's own events of these types have these shapes; the open member is every other type
    const event = raw as RoomKnownEventLike
    if (event.type === 'message') onMessage(current, event.message, event.replayed)
    else if (event.type === 'joined') onJoined(current, event.member.id)
    else if (event.type === 'left') onLeft(current, event.id)
    else if (event.type === 'rejoined') void onRejoined(current, event.seq ?? 0)
    else {
      if (event.type === 'claim') current.owner = current.room.owner
      syncState()
    }
  }

  const attachSocial = async (current: Session, social: SocialLoader) => {
    const api = typeof social === 'function' ? await social() : social
    if (session !== current) return
    current.presence = api.presence(current.room, {
      wrap: frame => encodeWireMessage({ wt: 1, t: 'social', p: frame }),
      unwrap: text => {
        const message = decodeWireMessage(text)
        return message?.t === 'social' ? message.p : null
      },
    })
    current.presence.on(() => emit(presenceListeners))
    emit(presenceListeners)
  }

  const attach = async (room: RoomLike, generation: number, created: boolean, owner?: string) => {
    if (generation !== openGeneration) {
      await room.leave().catch(() => {})
      return
    }
    const current: Session = {
      room,
      owner: owner ?? room.owner,
      told: created || owner !== undefined,
      members: new Set([room.self.id]),
      leaderId: room.owner,
      leaderSeq: 0,
      before: 0,
      lastSeq: 0,
      changedAt: 0,
      heardAt: Date.now(),
      established: false,
      ownerSynced: false,
      queue: [],
      names: new Map(),
      timers: new Set(),
      missing: new Map(),
      pings: new Map(),
      answered: 0,
    }
    session = current
    keep(current)
    void room.closed.then(({ reason }) => {
      if (session !== current) return
      const ended = END_REASONS.has(reason) ? reason as PartyEndReason : 'ended'
      detach(ended)
      keep()
      setState({ status: 'ended', reason: ended })
    })

    const off = await room.on(event => {
      if (session !== current) return
      if (current.queue) current.queue.push(event)
      else onEvent(current, event)
    })
    // whoever replaced or ended this session has left the room already
    if (session !== current) {
      off()
      return
    }
    current.off = off
    const roster = await room.members().catch(() => undefined)
    if (session !== current) return

    if (roster) current.members = new Set([room.self.id, ...roster.map(member => member.id)])
    if (current.owner) expect(current, current.owner)
    current.leaderId = fallbackLeader(current)
    // Known where there is nobody to learn it from, else assumed until somebody says. An owner that finds its room empty may
    // have handed the lead to a member whose connection is down.
    current.established = created || current.members.size === 1 && room.self.id !== room.owner
    const queued = current.queue ?? []
    current.queue = undefined
    if (ownName) current.names.set(room.self.id, ownName)

    setState(activeState(current))
    for (const feature of Array.from(features.values())) emit(feature.active)
    tellLeader({ previousLeaderId: current.leaderId, leaderId: current.leaderId, reason: 'init', seq: 0 })
    if (session !== current) return

    restartClock(current)
    if (!current.established) listen(current)
    const beat = (run: () => void, ms: number) => {
      const timer = setInterval(() => { if (session === current) run() }, ms)
      current.timers.add(timer)
    }
    // the leader says it beside the owner, since it is the only one an owner that reloaded will believe
    beat(() => {
      if (speaks(current)) sayLeader(current)
    }, leaderSyncIntervalMs)
    beat(sayName, NAME_BEAT_MS)
    sayName()
    // without it people keep the names they gave themselves, so a party goes on, but a wrong import must not pass unseen
    if (options.social) attachSocial(current, options.social).catch(error => console.error('watch-together: Social did not start', error))

    for (const event of queued) {
      if (session !== current) return
      onEvent(current, event)
    }
  }

  const open = async (invite: string | undefined, start: (api: RoomsApi) => Promise<RoomLike>, resuming = false) => {
    const generation = ++openGeneration
    const owner = invite && read(sessionKey) === invite && read(ownerKey) || undefined
    const previous = session?.room
    detach('left')
    // a tab that reloads again while it is coming back still has to find its party
    if (!resuming) keep()
    setState({ status: 'joining', invite: invite ?? '' })
    await previous?.leave().catch(() => {})
    if (generation !== openGeneration) return
    try {
      const api = typeof options.rooms === 'function' ? await options.rooms() : options.rooms
      if (generation !== openGeneration) return
      await attach(await start(api), generation, invite === undefined, owner)
    } catch (error) {
      if (generation !== openGeneration) return
      const failed = session?.room
      detach('left')
      keep()
      void failed?.leave().catch(() => {})
      // a resume that finds no room is a party that ended while the tab was closed, with nothing to announce
      setState(resuming ? { status: 'idle' } : { status: 'failed', code: isRoomsError(error) ? error.code : 'unknown' })
    }
  }

  const active = (): Session => {
    if (!session || state.status !== 'active') throw createWatchTogetherError('not-active', 'no party is active')
    return session
  }

  const moderate = async (id: string, permission: 'remove' | 'block') => {
    const { room, owner, members } = active()
    if (room.self.id !== room.owner && !room.self.permissions[permission]) {
      throw createWatchTogetherError('not-authorized', `only the owner or a member the room lets ${permission} can do this`)
    }
    if (!isId(id) || id === room.self.id || id === room.owner || id === owner) throw createWatchTogetherError('invalid-target', 'the owner and this member cannot be put out')
    if (!members.has(id)) throw createWatchTogetherError('peer-not-found', `${id} is not in the party`)
    await room[permission](id)
  }

  const party: Party = {
    getState: () => state,
    subscribe: listener => subscribeTo(stateListeners, listener),
    create: () => open(undefined, api => api.create()),
    join: invite => open(invite, api => api.join(invite)),
    resume: async () => {
      const invite = read(sessionKey)
      if (!invite || session || state.status === 'joining') return
      await open(invite, api => api.join(invite), true)
    },
    leave: async () => {
      openGeneration += 1
      if (session) await end('left')
      else if (state.status === 'joining') {
        keep()
        setState({ status: 'idle' })
      }
    },
    dismiss: () => { if (state.status === 'ended' || state.status === 'failed') setState({ status: 'idle' }) },

    leaderId: () => state.status === 'active' ? state.leader : undefined,
    ownerId: () => state.status === 'active' ? state.owner : undefined,
    selfId: () => state.status === 'active' ? state.self : undefined,
    isLeader: () => state.status === 'active' && state.isLeader,
    isOwner: () => state.status === 'active' && state.isOwner,
    onLeaderChange: listener => subscribeTo(leaderListeners, listener),
    transferLeader: async peerId => {
      const { room, owner, members, leaderId } = active()
      if (room.self.id !== owner && room.self.id !== leaderId) {
        throw createWatchTogetherError('not-authorized', 'only the leader or the owner hands the lead over')
      }
      if (!isId(peerId) || peerId === room.self.id) throw createWatchTogetherError('invalid-target', 'the lead goes to another member; the owner takes it back with reclaimLeader')
      if (!members.has(peerId)) throw createWatchTogetherError('peer-not-found', `${peerId} is not in the party`)
      await post({ wt: 1, t: 'leader', to: peerId })
    },
    reclaimLeader: async () => {
      const { room, owner } = active()
      if (room.self.id !== owner) throw createWatchTogetherError('not-authorized', 'only the owner takes the lead back')
      await post({ wt: 1, t: 'leader', to: room.self.id })
    },
    leaderClock: () => session?.clock,

    roster: () => {
      if (!session || state.status !== 'active') return []
      const { room, owner, leaderId } = session
      return state.members.map(id => {
        const name = nameOf(id)
        const person = personOf(id)
        return {
          id,
          ...name !== undefined ? { name } : {},
          ...person ? { person } : {},
          owner: id === owner,
          leader: id === leaderId,
          self: id === room.self.id,
        }
      })
    },
    name: () => ownName,
    setName: raw => {
      ownName = displayName(raw)
      write(nameKey, ownName)
      if (!session || state.status !== 'active') return
      if (ownName) {
        session.names.set(session.room.self.id, ownName)
        sayName()
      } else session.names.delete(session.room.self.id)
      emit(presenceListeners)
    },
    nameOf,
    personOf,
    onPresence: listener => subscribeTo(presenceListeners, listener),
    invite: () => state.status === 'active' ? state.invite : undefined,
    kick: id => moderate(id, 'remove'),
    ban: id => moderate(id, 'block'),

    rpc: rpc.api,
    use: <TApi>(feature: Feature<TApi>): FeatureHandle<TApi> => {
      const { name } = feature
      if (!isChannelName(name)) throw new TypeError('watch-together: a feature name is 1 to 128 characters')
      if (features.has(name)) throw createWatchTogetherError('duplicate-feature', `the feature ${name} is already in use`)
      const entry: FeatureEntry = { messages: new Set(), active: new Set(), end: new Set(), leader: new Set(), join: new Set(), leave: new Set() }
      const opened = new Set<RpcChannel<unknown>>()
      features.set(name, entry)
      const dispose = () => {
        if (features.get(name) === entry) features.delete(name)
        for (const channel of Array.from(opened)) channel.dispose()
      }
      const context: FeatureContext = {
        party,
        send: payload => say({ wt: 1, t: 'f', f: name, d: payload }),
        onMessage: (listener, listenerOptions = {}) => subscribeTo(entry.messages, { listener, options: listenerOptions }),
        rpc: ((handlers: unknown, channelOptions: RpcChannelOptions & { channel?: string } = {}) => {
          const channel = rpc.api.channel(channelOptions.channel ? `f:${name}:${channelOptions.channel}` : `f:${name}`, handlers, channelOptions)
          opened.add(channel)
          return { ...channel, dispose: () => { opened.delete(channel); channel.dispose() } }
        }) as FeatureContext['rpc'],
        onActive: listener => subscribeTo(entry.active, listener),
        onEnd: listener => subscribeTo(entry.end, listener),
        onLeaderChange: listener => subscribeTo(entry.leader, listener),
        onMemberJoin: listener => subscribeTo(entry.join, listener),
        onMemberLeave: listener => subscribeTo(entry.leave, listener),
      }
      try {
        const api = feature.setup(context)
        if (state.status === 'active') emit(entry.active)
        return { api, dispose }
      } catch (error) {
        dispose()
        throw error
      }
    },
  }
  return party
}
