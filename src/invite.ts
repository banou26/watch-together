/** The path a follower opens by default. The invite rides in the fragment, which a browser never sends to a server. */
export const DEFAULT_PARTY_PATH = '/party'

const KEY = '[A-Za-z0-9_-]{43}'
// `rooms.create()` names a room with 24 hexadecimal characters. Fewer are what is left of a link that lost its end, and
// would open another, empty room. More are taken, since FKN goes on under the version that an app was built with.
const NAME = '[0-9a-f]{24,64}'
// the 43-character key leads and the room id, `<scope>/<name>`, runs to the end
const INVITE = new RegExp(`^${KEY}\\.[\\x21-\\x7e]{1,256}\\/${NAME}$`)
// the same invite with this origin's scope left out
const SHORT = new RegExp(`^${KEY}\\.${NAME}$`)

// the key never carries a dot and a name never carries a slash, so both splits are unambiguous
const withoutScope = (origin: string, invite: string): string => {
  const dot = invite.indexOf('.')
  const room = invite.slice(dot + 1)
  const slash = room.lastIndexOf('/')
  return slash > 0 && room.slice(0, slash) === origin ? `${invite.slice(0, dot)}.${room.slice(slash + 1)}` : invite
}

/**
 * The link to share: `<origin><path>#<invite>`.
 *
 * The invite is the room key and the room id, and the key is what lets anyone in, so it goes in the
 * fragment and reaches only the page that opens it. A room id is `<scope>/<name>`, and when the scope is
 * `origin` the link leaves it out, since the link already says it; an invite of another scope keeps it.
 */
export const partyLink = (origin: string, invite: string, path: string = DEFAULT_PARTY_PATH): string =>
  `${origin}${path}#${withoutScope(origin, invite)}`

/**
 * The invite out of a location fragment, or nothing for a link that is broken, also for one that lost its end. It takes
 * the rooms that `rooms.create()` opens, and none under a name that an app chose.
 *
 * Takes both shapes: `<key>.<scope>/<name>` as `@fkn/lib` mints it, and the `<key>.<name>` that
 * `partyLink` writes, which is scoped to the `origin` reading it.
 */
export const inviteFromHash = (hash: string, origin: string): string | undefined => {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash
  // decodeURIComponent throws on a stray percent, and that is a broken link, not a crash
  let invite: string
  try { invite = decodeURIComponent(raw).trim() } catch { return undefined }
  if (INVITE.test(invite)) return invite
  if (!SHORT.test(invite)) return undefined
  const dot = invite.indexOf('.')
  const full = `${invite.slice(0, dot)}.${origin}/${invite.slice(dot + 1)}`
  return INVITE.test(full) ? full : undefined
}
