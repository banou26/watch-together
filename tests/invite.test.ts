// The invite as a link and back: the key stays in the fragment, the link says the origin once, and a link
// that was mangled on the way reads as broken on the page rather than as a refusal from the broker.
import { describe, expect, test } from 'vite-plus/test'

import { DEFAULT_PARTY_PATH, inviteFromHash, partyLink } from '../src/invite'

const ORIGIN = 'https://anime.fkn.app'
const KEY = 'Qm9yZWQtYnV0LWhhcHB5LWV2ZXJ5LWRheS1vay1va2F'
const NAME = '1b4e28ba2fa111d2883f0016d3cc'
// what `@fkn/lib` mints: the key, then the room id, which is `<scope>/<name>` with this app's origin as the scope
const INVITE = `${KEY}.${ORIGIN}/${NAME}`

describe('partyLink and inviteFromHash', () => {
  test('the link says the origin once, not twice', () => {
    // the page already names the origin, so repeating it inside the fragment is a longer link saying nothing new
    expect(partyLink(ORIGIN, INVITE)).toBe(`${ORIGIN}${DEFAULT_PARTY_PATH}#${KEY}.${NAME}`)
  })

  test('and the invite that comes back out is the one the broker was given', () => {
    const link = partyLink(ORIGIN, INVITE)
    expect(inviteFromHash(new URL(link).hash, ORIGIN)).toBe(INVITE)
  })

  test('an invite for ANOTHER origin keeps its scope, in the link and out of it', () => {
    const elsewhere = `${KEY}.https://stub.plugins.banou.dev/${NAME}`
    const link = partyLink(ORIGIN, elsewhere)
    expect(link).toBe(`${ORIGIN}${DEFAULT_PARTY_PATH}#${elsewhere}`)
    // and it is NOT re-scoped to the origin reading it, which would silently open a different room
    expect(inviteFromHash(new URL(link).hash, ORIGIN)).toBe(elsewhere)
  })

  // an app adds its own query to the link it shares, and the invite is only ever the fragment
  test('a query on the link leaves the invite as it was', () => {
    for (const invite of [INVITE, `${KEY}.https://stub.plugins.banou.dev/${NAME}`]) {
      const link = new URL(partyLink(ORIGIN, invite))
      link.searchParams.set('plugins', 'https:stub.plugins.banou.dev')
      expect(link.search).toBe('?plugins=https%3Astub.plugins.banou.dev')
      expect(inviteFromHash(link.hash, ORIGIN)).toBe(invite)
    }
  })

  test('the path is the app\'s to choose, and /party when it does not', () => {
    expect(DEFAULT_PARTY_PATH).toBe('/party')
    expect(partyLink(ORIGIN, INVITE, '/watch/together')).toBe(`${ORIGIN}/watch/together#${KEY}.${NAME}`)
    expect(inviteFromHash(new URL(partyLink(ORIGIN, INVITE, '/watch/together')).hash, ORIGIN)).toBe(INVITE)
  })

  test('a full invite still opens, since links already shared carry one', () => {
    expect(inviteFromHash(`#${INVITE}`, ORIGIN)).toBe(INVITE)
    expect(inviteFromHash(INVITE, ORIGIN)).toBe(INVITE)
    expect(inviteFromHash(`#${encodeURIComponent(INVITE)}`, ORIGIN)).toBe(INVITE)
  })

  test('with or without the hash mark, and url-encoded', () => {
    expect(inviteFromHash(`${KEY}.${NAME}`, ORIGIN)).toBe(INVITE)
    expect(inviteFromHash(`#${encodeURIComponent(`${KEY}.${NAME}`)}`, ORIGIN)).toBe(INVITE)
  })

  // The failures a shared link actually suffers: a chat client that dropped the fragment, a copy that
  // cut the key, a key that is not the shape the broker mints, a name the grammar refuses. Each has to
  // read as a broken link on the page rather than an opaque refusal from the broker.
  test('a mangled link is nothing', () => {
    for (const hash of [
      '',
      '#',
      `#${KEY}`,
      `#short.${ORIGIN}/lobby`,
      `#short.${NAME}`,
      `#${KEY}.Upper`,
      `#${KEY}.${ORIGIN}/Upper`,
      '#../../etc',
      // a stray percent used to throw out of decodeURIComponent and take the page with it
      '#%',
      `#${KEY}.%zz`,
    ]) {
      expect(inviteFromHash(hash, ORIGIN), hash).toBeUndefined()
    }
  })

  test('a short link cannot smuggle a scope in through the origin it is read with', () => {
    // the rebuilt id is checked like any other, so an origin that is not one produces nothing
    expect(inviteFromHash(`${KEY}.${NAME}`, '')).toBeUndefined()
    expect(inviteFromHash(`${KEY}.${NAME}`, 'a'.repeat(300))).toBeUndefined()
  })
})
