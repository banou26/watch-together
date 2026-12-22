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
  | { readonly type: 'claim' }
  /** `seq` is the room's highest so far, lower than one heard before when the room ended meanwhile and began again */
  | { readonly type: 'rejoined', readonly seq?: number }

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
  /**
   * the owner's member id, `''` while a claimed room's owner has never joined. After a `rejoined` it may be another: a room
   * ends once everyone has been away for 20 s, and belongs to whoever opens it again. `@fkn/lib` before 0.9.105 kept the old one.
   */
  readonly owner: string
  /** who has a seat, which a member whose connection is down keeps for 20 s */
  members: () => Promise<readonly RoomMemberLike[]>
  send: (text: string) => Promise<unknown>
  remove: (id: string) => Promise<void>
  block: (id: string) => Promise<void>
  /** without it, `kick` and `ban` work for nobody but whoever opened the room again, once everyone had been away */
  grant?: (id: string, permission: 'remove' | 'block') => Promise<void>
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

/** Who `@banou/social` proved a member to be. */
export type SocialPerson = {
  /** their Social name */
  readonly name: string
  /** what to call them */
  readonly displayName: string
  readonly friend: boolean
  /** a `blob:` URL a later change may revoke, so read it at each draw */
  readonly picture: string
}

/** The slice of `@banou/social`'s room presence a party reads. */
export type SocialPresence = {
  of: (memberId: string) => { readonly person: SocialPerson | null }
  on: (listener: () => void) => () => void
  end: () => void
}

/** `social` of `@banou/social`, as much of it as a party calls. It is handed the app's own room. */
export type SocialApi = {
  presence: (
    // eslint-disable-next-line typescript/no-explicit-any -- Social names its own slice of a room, whose events this package leaves open
    room: any,
    wire: { wrap: (frame: string) => string, unwrap: (text: string) => string | null },
  ) => SocialPresence
}

/** `social`, or a loader for it: `async () => (await import('@banou/social')).social` keeps it out of the first chunk. */
export type SocialLoader = SocialApi | (() => Promise<SocialApi>)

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
    /** whose party it is, which a room that ended and was opened again by somebody else does not change */
    readonly owner: string
    readonly leader: string
    /** the room `seq` the leader was last set at */
    readonly leaderSeq: number
    readonly isOwner: boolean
    readonly isLeader: boolean
    /** every member id, this one and those whose connection just dropped included, sorted */
    readonly members: readonly string[]
  }
  | { readonly status: 'ended', readonly reason: PartyEndReason }
  | {
    readonly status: 'failed'
    /** the room's error code, or `'unknown'` */
    readonly code: string
  }

/**
 * Why the leader changed: `'init'` on becoming active, and again once a dropped connection is back, since what was said
 * meanwhile was missed; `'handoff'` from the leader itself, `'reclaim'` and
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

/** Who is in the party. `name` is the resolved display name, `person` who Social proved them to be. */
export type PartyMember = {
  readonly id: string
  readonly name?: string
  readonly person?: SocialPerson
  readonly owner: boolean
  readonly leader: boolean
  readonly self: boolean
}
