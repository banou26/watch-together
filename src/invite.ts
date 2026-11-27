/** The path a follower opens by default. The invite rides in the fragment, which a browser never sends to a server. */
export const DEFAULT_PARTY_PATH = '/party'

const KEY = '[A-Za-z0-9_-]{43}'
// lowercase, no slash: the room name grammar `@fkn/lib` enforces, mirrored so a bad link is caught here
const NAME = '[a-z0-9][a-z0-9._-]{0,63}'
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
 * The invite out of a location fragment, or nothing for a link that is broken.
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
