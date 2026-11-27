/** A room member, as much of `@fkn/lib/rooms`'s `RoomMember` as a party reads. */
export type RoomMemberLike = {
  readonly id: string
  readonly maxMessageBytes: number
  readonly permissions: { readonly remove: boolean, readonly block: boolean }
}

/** A text message a room delivered. `seq` is the room's total order, the same for every member. */
export type RoomMessageLike = {
  readonly seq: number
  readonly from: string
  readonly at: number
  readonly text: string
}

/** The room events a party acts on. Every other event has only its `type` read. */
export type RoomKnownEventLike =
  | { readonly type: 'message', readonly message: RoomMessageLike, readonly replayed: boolean }
  | { readonly type: 'joined', readonly member: { readonly id: string } }
  | { readonly type: 'left', readonly id: string }

/** What a room hands its listener. The open member keeps a room that gains an event type assignable. */
export type RoomEventLike = RoomKnownEventLike | { readonly type: string }

/** How a room ended: `'left'`, `'removed'`, `'blocked'`, `'ended'` or `'unavailable'` in `@fkn/lib` today. */
export type RoomEndLike = { readonly reason: string }

/** A rooms rejection, as `@fkn/lib/rooms`'s `RoomsError`. */
export type RoomsErrorLike = Error & { readonly code: string }

/**
 * The slice of `@fkn/lib/rooms`'s `Room` a party calls. Structural, so this package never imports
 * `@fkn/lib` at runtime and a test hands it a fake.
 */
export type RoomLike = {
  readonly id: string
  readonly invite: string
  readonly self: RoomMemberLike
  /** the owner's member id, `''` while a claimed room's owner has never joined */
  readonly owner: string
  members: () => Promise<readonly RoomMemberLike[]>
  send: (text: string) => Promise<void>
  remove: (id: string) => Promise<void>
  block: (id: string) => Promise<void>
  on: (listener: (event: RoomEventLike) => void) => Promise<() => void>
  leave: () => Promise<void>
  readonly closed: Promise<RoomEndLike>
}

/** The slice of the `@fkn/lib/rooms` namespace a party calls. `available` is accepted and never called. */
export type RoomsApi = {
  create: () => Promise<RoomLike>
  join: (invite: string) => Promise<RoomLike>
  available?: () => Promise<boolean>
}

/** The rooms namespace, or a loader for it: `() => import('@fkn/lib/rooms')` keeps it out of the first chunk. */
export type RoomsLoader = RoomsApi | (() => Promise<RoomsApi>)

/** One room participant as `@banou/social` resolves it. `identity` is null while nothing is verified. */
export type SocialParticipant = {
  readonly memberId: string
  readonly status: 'silent' | 'unverified' | 'verified' | 'friend' | 'rekeyed'
  readonly identity: {
    readonly handle: string
    readonly name: string
    readonly displayName: string
    readonly avatar: string | null
    readonly identicon?: string
    readonly signKey?: string
    readonly nickname?: string | null
  } | null
  readonly self: boolean
}

/** The slice of `@banou/social`'s room presence a party drives. */
export type SocialPresence = {
  of: (memberId: string) => SocialParticipant
  on: (listener: () => void) => () => void
  ingest: (from: string, frame: string, at: number, seq: number) => unknown
  memberJoined: (memberId: string) => void
  memberLeft: (memberId: string) => void
  detach: () => Promise<void>
}

/** What a party hands `@banou/social`: the room's identity and a way to put one opaque frame on the wire. */
export type SocialRoomBinding = {
  roomId: string
  selfMemberId: string
  send: (frame: string) => void | Promise<void>
}

/** The slice of `@banou/social` a party calls. Presence is skipped while `available` answers `'unavailable'`, `'outdated'` or `'app-not-connected'`. */
export type SocialPresenceApi = {
  attach: (binding: SocialRoomBinding) => Promise<SocialPresence>
  available?: () => Promise<string>
}

/** Where a party keeps the invite to resume and the member's own name. `sessionStorage` fits. */
export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** Why a party stopped: the room's own reasons, plus `'owner-left'` under `onOwnerLeave: 'end'`. */
export type PartyEndReason = 'left' | 'owner-left' | 'removed' | 'blocked' | 'ended' | 'unavailable'

export type PartyState =
  | { readonly status: 'idle' }
  | { readonly status: 'joining', readonly invite: string }
  | {
    readonly status: 'active'
    readonly invite: string
    readonly roomId: string
    readonly self: string
    readonly owner: string
    readonly leader: string
    /** the room `seq` the leader was last set at */
    readonly leaderSeq: number
    readonly isOwner: boolean
    readonly isLeader: boolean
    /** every connected member id, this one included, sorted */
    readonly members: readonly string[]
  }
  | { readonly status: 'ended', readonly reason: PartyEndReason }
  | {
    readonly status: 'failed'
    /** the room's error code, or `'unknown'` */
    readonly code: string
  }

/**
 * Why the leader changed: `'init'` on becoming active, `'handoff'` from the leader itself, `'reclaim'` and
 * `'owner-assign'` from the owner, `'sync'` when a late or reloaded member is told, `'fallback'` when the
 * leader left.
 */
export type LeaderChangeReason = 'init' | 'handoff' | 'reclaim' | 'owner-assign' | 'sync' | 'fallback'

/** One change of leader. On `'init'` `previousLeaderId` equals `leaderId`. `seq` is the room `seq` it took effect at. */
export type LeaderChange = {
  readonly previousLeaderId: string
  readonly leaderId: string
  readonly reason: LeaderChangeReason
  readonly seq: number
}

/** Who is in the party. `name` is the resolved display name, `identity` the verified social participant. */
export type PartyMember = {
  readonly id: string
  readonly name?: string
  readonly identity?: SocialParticipant
  readonly owner: boolean
  readonly leader: boolean
  readonly self: boolean
}
