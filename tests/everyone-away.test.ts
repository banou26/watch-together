// A room ends once everyone has been away for 20 s, as when a couple lock both phones for a break. Whoever is back first
// opens it again as its owner, and its messages count from 1 again. The party goes on as it was. A restart of the rooms
// service cuts everyone at once too, and then the room stays, but holds nobody's seat.
import type { Party } from '../src'
import type { Chat } from '../src/chat'
import type { FakeRoomHub } from './helpers/fake-room'

import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test'

import { defineFeature } from '../src'
import { chatFeature } from '../src/chat'
import { createFakeRoomHub, framesOf, member, memoryStorage, partyOf, settle } from './helpers/fake-room'

const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1_000)
const leaders = (parties: readonly Party[]) => parties.map(party => party.leaderId())
const owners = (parties: readonly Party[]) => parties.map(party => party.ownerId())
const ending = { onOwnerLeave: 'end' } as const

/** Everyone sleeps for a minute, or for `away` seconds, and comes back in this order, `gap` seconds apart. */
const sleep = async (hub: FakeRoomHub, order: readonly string[], gap: number, away = 60) => {
  for (const id of hub.memberIds()) hub.drop(id, { asleep: true })
  await seconds(away)
  expect(hub.memberIds()).toEqual([])
  for (const id of order) {
    hub.redial(id)
    await seconds(gap)
  }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('everyone was away, and a guest is back first', () => {
  // `tellsOwner`: an `@fkn/lib` from 0.9.105 on says that the guest owns the room now
  test.for([true, false])('the host still leads the party and owns it, told of the new owner: %s', async (tellsOwner) => {
    const hub = createFakeRoomHub({ tellsOwner })
    const parties = await partyOf(hub, ['host', 'a', 'b'], ending)
    await sleep(hub, ['a', 'host', 'b'], 5)
    expect(hub.owner()).toBe('a')
    await seconds(60)
    expect(leaders(parties)).toEqual(['host', 'host', 'host'])
    expect(owners(parties)).toEqual(['host', 'host', 'host'])
    expect(parties.map(party => party.isOwner())).toEqual([true, false, false])
    expect(parties.map(party => party.roster().find(({ owner }) => owner)?.id)).toEqual(['host', 'host', 'host'])
  })

  test('whoever was made the leader before still leads', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'a', 'b'], ending)
    await parties[0]!.transferLeader('b')
    await sleep(hub, ['a', 'b', 'host'], 3)
    await seconds(60)
    expect(leaders(parties)).toEqual(['b', 'b', 'b'])
    // numbered by the new room, where the old handoff would count as one that is still to come
    await parties[1]!.transferLeader('a').catch(() => {})
    await parties[0]!.transferLeader('a')
    await settle()
    expect(leaders(parties)).toEqual(['a', 'a', 'a'])
    await parties[0]!.reclaimLeader()
    await seconds(60)
    expect(leaders(parties)).toEqual(['host', 'host', 'host'])
  })

  // its phone was locked long before the break, so it knows no better than that it leads
  test.for([['host', 'b', 'c'], ['b', 'host', 'c']])('whoever led long before the break does not lead after it, back in the order %s, %s, %s', async (order) => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'b', 'c'], ending)
    await parties[0]!.transferLeader('b')
    await seconds(5)
    hub.drop('b', { asleep: true })
    await seconds(300)
    expect(parties[0]!.isLeader()).toBe(true)
    await sleep(hub, order, 4)
    await seconds(60)
    expect(leaders(parties)).toEqual(['host', 'host', 'host'])
  })

  // the room it comes back to has counted past all that it heard, so the numbers do not tell that it is another one
  test.for([60, 900])('a host who slept follows whoever leads by then, %s s after the room was opened again', async (after) => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'b'])
    await seconds(120)
    hub.drop('host')
    await seconds(3)
    hub.redial('host')
    await seconds(60)
    hub.drop('host', { asleep: true })
    await seconds(300)
    hub.drop('b', { asleep: true })
    await seconds(60)
    hub.redial('b')
    await seconds(after)
    hub.redial('host')
    await seconds(60)
    expect(leaders(parties)).toEqual(['b', 'b'])
  })

  // nobody ever took the lead, so there are no numbers to go by
  test('a host who was alone before the break leads again, also when others went on without it', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'a', 'b'])
    for (const id of ['a', 'b']) hub.drop(id, { asleep: true })
    await seconds(25)
    expect(parties[0]!.getState()).toMatchObject({ members: ['host'] })
    hub.drop('host', { asleep: true })
    await seconds(30)
    for (const id of ['a', 'b']) hub.redial(id)
    await seconds(60)
    expect(leaders(parties.slice(1))).toEqual(['a', 'a'])
    hub.redial('host')
    await seconds(1)
    expect(leaders(parties)).toEqual(['host', 'host', 'host'])
  })

  test('a newcomer is told whose party it is, and leaves with everyone else once the host does', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'a'], ending)
    await sleep(hub, ['a', 'host'], 2)
    await seconds(20)
    const late = member(hub, 'late', ending)
    await late.join(hub.invite)
    await settle()
    expect(late.getState()).toMatchObject({ leader: 'host', owner: 'host', isLeader: false })

    await parties[0]!.leave()
    await seconds(1)
    expect([parties[1]!, late].map(party => party.getState())).toEqual(Array(2).fill({ status: 'ended', reason: 'owner-left' }))
  })

  // what the old room counted is far ahead of the new one, which takes no word about a lead that is yet to come
  test.for([21, 60])('a newcomer learns who leads after a long evening and a break of %s s too, and once that one has left', async (away) => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'a', 'b'])
    await seconds(600)
    await parties[0]!.transferLeader('b')
    await sleep(hub, ['a', 'host', 'b'], 2, away)
    const late = member(hub, 'late')
    await late.join(hub.invite)
    await settle()
    expect(late.getState()).toMatchObject({ leader: 'b', owner: 'host' })

    await parties[2]!.leave()
    await settle()
    const later = member(hub, 'later')
    await later.join(hub.invite)
    await settle()
    expect(leaders([parties[0]!, parties[1]!, late, later])).toEqual(Array(4).fill('host'))
  })

  // apps count what is unread by the number of a line, and name its row by it
  test('the lines of the chat are numbered on', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'a'])
    const [ours, theirs] = parties.map(party => party.use(chatFeature()).api) as [Chat, Chat]
    await seconds(60)
    for (const text of ['one', 'two']) ours.send(text)
    await settle()
    await sleep(hub, ['a', 'host'], 2)
    for (const text of ['three', 'four']) theirs.send(text)
    await settle()
    for (const chat of [ours, theirs]) {
      const lines = chat.lines()
      expect(lines.map(({ text }) => text)).toEqual(['one', 'two', 'three', 'four'])
      expect(lines.map(({ seq }) => seq)).toEqual(Array.from(new Set(lines.map(({ seq }) => seq))).sort((a, b) => a - b))
    }
  })

  test('a newcomer who came before the host leaves with everyone else when the host never does', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'a'], ending)
    await sleep(hub, ['a'], 2)
    const late = member(hub, 'late', ending)
    await late.join(hub.invite)
    await seconds(35)
    expect([parties[1]!, late].map(party => party.getState())).toEqual(Array(2).fill({ status: 'ended', reason: 'owner-left' }))
  })

  test('a guest who is away again as the host comes back does not take the host for gone', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'a'], ending)
    await sleep(hub, ['a'], 5)
    hub.drop('a', { asleep: true })
    await seconds(5)
    hub.redial('host')
    await seconds(40)
    hub.redial('a')
    await seconds(15)
    expect(leaders(parties)).toEqual(['host', 'host'])
  })

  test('the guest who opened the room again leaves, and the party goes on', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'a', 'b'], ending)
    await sleep(hub, ['a', 'host', 'b'], 2)
    const late = member(hub, 'late', ending)
    await late.join(hub.invite)
    await settle()
    await parties[1]!.leave()
    await seconds(60)
    const left = [parties[0]!, parties[2]!, late]
    expect(left.map(party => party.getState().status)).toEqual(['active', 'active', 'active'])
    expect(leaders(left)).toEqual(['host', 'host', 'host'])
  })

  // phones drop a page that was in the background for long, and load it anew: it runs no more code, but its storage stays
  test.for([
    [['host', 'a'], ['a']],
    [['host', 'a', 'b'], ['a']],
    [['host', 'a', 'b'], ['host']],
    [['host', 'a', 'b'], ['a', 'host']],
  ])('it is still the party of the host of %s when the pages of %s were loaded anew', async ([ids, reloaded]) => {
    const hub = createFakeRoomHub()
    const storages = ids!.map(() => memoryStorage())
    const parties = ids!.map((id, index) => member(hub, id, { ...ending, storage: storages[index]! }))
    await parties[0]!.create()
    for (const guest of parties.slice(1)) await guest.join(hub.invite)
    await seconds(20)
    const kept = storages.map(({ values }) => memoryStorage(Object.fromEntries(values)))
    for (const id of ids!) hub.drop(id, { asleep: true })
    await seconds(60)
    // the host is the last one back
    for (const index of [...ids!.keys()].slice(1).concat(0)) {
      const id = ids![index]!
      if (reloaded!.includes(id)) {
        parties[index] = member(hub, id, { ...ending, storage: kept[index]! })
        await parties[index]!.resume()
      } else hub.redial(id)
      await seconds(3)
    }
    await seconds(20)
    expect(hub.owner()).toBe('a')
    expect(owners(parties)).toEqual(ids!.map(() => 'host'))
    expect(leaders(parties)).toEqual(ids!.map(() => 'host'))
  })

  // without a storage the new page takes the guest for the host, and the guest has asked it for the time since it was back
  test.for([true, false])('a host whose new page knows nothing gets its party and its lead back, told of the new owner: %s', async (tellsOwner) => {
    for (const delay of [0, 200, 1_000, 2_500, 5_000]) {
      const hub = createFakeRoomHub({ tellsOwner, latencyMs: 30 })
      const [first, guest] = [member(hub, 'host', ending), member(hub, 'guest', ending)]
      await first.create()
      await guest.join(hub.invite)
      await seconds(20)
      for (const id of ['host', 'guest']) hub.drop(id, { asleep: true })
      await seconds(60)
      hub.redial('guest')
      await vi.advanceTimersByTimeAsync(delay)
      const host = member(hub, 'host', ending)
      void host.join(hub.invite)
      await seconds(30)
      expect({ delay, owners: owners([host, guest]), leaders: leaders([host, guest]) }).toEqual({ delay, owners: ['host', 'host'], leaders: ['host', 'host'] })
    }
  })

  // the usual start on a phone: the host goes to a messenger to send the link, and its page sleeps until the friend is there
  test.for([true, false])('a host who was alone gets its party back from the friend who opened the link meanwhile, told of the new owner: %s', async (tellsOwner) => {
    for (const alone of [0, 1, 5, 11, 13, 30, 60]) {
      const hub = createFakeRoomHub({ tellsOwner })
      const [host, friend] = [member(hub, 'host', ending), member(hub, 'friend', ending)]
      await host.create()
      await seconds(5)
      hub.drop('host', { asleep: true })
      await seconds(40)
      await friend.join(hub.invite)
      await seconds(alone)
      hub.redial('host')
      await seconds(1)
      expect({ alone, owners: owners([host, friend]), leaders: leaders([host, friend]) }).toEqual({ alone, owners: ['host', 'host'], leaders: ['host', 'host'] })
      await seconds(60)
      expect({ alone, owners: owners([host, friend]), leaders: leaders([host, friend]) }).toEqual({ alone, owners: ['host', 'host'], leaders: ['host', 'host'] })
    }
  })

  test.for([true, false])('a party stays its host\'s when the first one back knows nothing of it, told of the new owner: %s', async (tellsOwner) => {
    // when the host spoke last decides who speaks first
    for (const phase of [0, 3, 6, 9]) {
      const hub = createFakeRoomHub({ tellsOwner })
      const [host, guest] = await partyOf(hub, ['host', 'guest'], ending) as [Party, Party]
      expect(guest.ownerId()).toBe('host')
      await seconds(20 + phase)
      for (const id of ['host', 'guest']) hub.drop(id, { asleep: true })
      await seconds(60)
      const anew = member(hub, 'guest', ending)
      await anew.join(hub.invite)
      await seconds(20)
      hub.redial('host')
      await seconds(1)
      expect({ phase, owners: owners([host, anew]), leaders: leaders([host, anew]) }).toEqual({ phase, owners: ['host', 'host'], leaders: ['host', 'host'] })
      await seconds(30)
      expect({ phase, owners: owners([host, anew]), leaders: leaders([host, anew]) }).toEqual({ phase, owners: ['host', 'host'], leaders: ['host', 'host'] })
    }
  })

  test.for([false, true])('whoever opened the room again and knows nothing hears whose party it is from any guest who does, on a new page: %s', async (anew) => {
    const hub = createFakeRoomHub()
    const storage = memoryStorage()
    let guest = member(hub, 'guest', { ...ending, storage })
    await member(hub, 'host', ending).create()
    await guest.join(hub.invite)
    await seconds(20)
    const kept = memoryStorage(Object.fromEntries(storage.values))
    for (const id of hub.memberIds()) hub.drop(id, { asleep: true })
    await seconds(60)
    const friend = member(hub, 'friend', ending)
    await friend.join(hub.invite)
    await seconds(15)
    expect(friend.isOwner()).toBe(true)
    if (anew) {
      guest = member(hub, 'guest', { ...ending, storage: kept })
      await guest.resume()
    } else hub.redial('guest')
    await seconds(anew ? 15 : 1)
    expect(owners([guest, friend])).toEqual(['host', 'host'])
    // and leaves with the guest when the host stays away
    await seconds(35)
    expect([guest, friend].map(party => party.getState())).toEqual(Array(2).fill({ status: 'ended', reason: 'owner-left' }))
  })

  test('friends who came while the host was away are not sure of the one who was there first', async () => {
    const hub = createFakeRoomHub()
    const [host, first, second] = [member(hub, 'host'), member(hub, 'first'), member(hub, 'second')]
    await host.create()
    hub.drop('host', { asleep: true })
    await seconds(40)
    await first.join(hub.invite)
    await seconds(15)
    await second.join(hub.invite)
    await seconds(15)
    await first.leave()
    await seconds(10)
    hub.redial('host')
    await seconds(1)
    expect(owners([host, second])).toEqual(['host', 'host'])
    expect(leaders([host, second])).toEqual(['host', 'host'])
  })

  // nobody ever tells its new page that the party is its own: it takes it for that, and is right
  test('the word of a host who reloaded without a storage still counts', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'a', 'b'], ending)
    await seconds(20)
    hub.drop('host')
    await seconds(2)
    const host = member(hub, 'host', ending)
    await host.join(hub.invite)
    await seconds(25)
    // it is no guess that anybody has to answer
    expect(framesOf(hub, 'leader.sync').at(-1)).toMatchObject({ from: 'host', frame: { owner: 'host', guess: true } })
    hub.drop('b')
    await host.transferLeader('a')
    await seconds(2)
    hub.redial('b')
    await seconds(12)
    expect(leaders([host, parties[1]!, parties[2]!])).toEqual(['a', 'a', 'a'])
  })

  test('a friend who reloads while the host is still away does not come back sure that the party is its own', async () => {
    const hub = createFakeRoomHub()
    const host = member(hub, 'host', ending)
    await host.create()
    hub.drop('host', { asleep: true })
    await seconds(40)
    const storage = memoryStorage()
    await member(hub, 'friend', { ...ending, storage }).join(hub.invite)
    await seconds(20)
    const kept = memoryStorage(Object.fromEntries(storage.values))
    hub.drop('friend')
    await seconds(2)
    const friend = member(hub, 'friend', { ...ending, storage: kept })
    await friend.resume()
    await seconds(20)
    hub.redial('host')
    await seconds(20)
    expect(owners([host, friend])).toEqual(['host', 'host'])
    expect(leaders([host, friend])).toEqual(['host', 'host'])
  })

  test('a page that is loaded anew remembers whose party it was told it is, not who owned the room', async () => {
    const hub = createFakeRoomHub()
    const [host] = await partyOf(hub, ['host', 'a'], ending) as [Party, Party]
    await sleep(hub, ['a', 'host'], 2)
    const storage = memoryStorage()
    await member(hub, 'late', { ...ending, storage }).join(hub.invite)
    await settle()
    const kept = memoryStorage(Object.fromEntries(storage.values))
    for (const id of hub.memberIds()) hub.drop(id, { asleep: true })
    await seconds(60)
    const late = member(hub, 'late', { ...ending, storage: kept })
    await late.resume()
    await seconds(3)
    hub.redial('host')
    await seconds(20)
    expect(hub.owner()).toBe('late')
    expect(owners([host, late])).toEqual(['host', 'host'])
  })

  // the room lets only its owner, here the guest, put anybody out
  test.for(['host', 'a'])('the host can still put somebody out, with %s back first', async (first) => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'a', 'b'], ending)
    await sleep(hub, first === 'host' ? ['host', 'a', 'b'] : ['a', 'b', 'host'], 2)
    await parties[0]!.kick('b')
    await settle()
    expect(parties[2]!.getState()).toEqual({ status: 'ended', reason: 'removed' })
    await expect(parties[1]!.ban('host')).rejects.toMatchObject({ code: first === 'host' ? 'not-authorized' : 'invalid-target' })
    // the room keeps whoever opened it again
    if (first === 'a') await expect(parties[0]!.kick('a')).rejects.toMatchObject({ code: 'invalid-target' })
  })

  test('the host can do so too when the guest who opened the room again was away as the host came back', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'a', 'b'], ending)
    await sleep(hub, ['a', 'b'], 2)
    hub.drop('a')
    await seconds(1)
    hub.redial('host')
    await seconds(1)
    hub.redial('a')
    await settle()
    await parties[0]!.kick('b')
    await settle()
    expect(parties[2]!.getState()).toEqual({ status: 'ended', reason: 'removed' })
  })

  // that one learns whose party it is only once the host is back
  test.for([true, false])('the host can do so too when a friend who knew nothing opened the room again, told of the new owner: %s', async (tellsOwner) => {
    const hub = createFakeRoomHub({ tellsOwner })
    const host = member(hub, 'host', ending)
    await host.create()
    hub.drop('host', { asleep: true })
    await seconds(40)
    await member(hub, 'friend', ending).join(hub.invite)
    await seconds(5)
    hub.redial('host')
    await seconds(5)
    const late = member(hub, 'late', ending)
    await late.join(hub.invite)
    await settle()
    await host.kick('late')
    await settle()
    expect(late.getState()).toEqual({ status: 'ended', reason: 'removed' })
  })

  test('the host reloads after that, and still is the host', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'a'], ending)
    await sleep(hub, ['a', 'host'], 2)
    await seconds(20)
    hub.drop('host')
    await seconds(3)
    const host = member(hub, 'host', ending)
    await host.join(hub.invite)
    await seconds(11)
    expect(host.getState()).toMatchObject({ isOwner: true, isLeader: true })
    expect(leaders([parties[1]!])).toEqual(['host'])
  })

  test.for([true, false])('a host who does not come back ends the party, or leaves it to one everybody follows, told: %s', async (tellsOwner) => {
    const hub = createFakeRoomHub({ tellsOwner })
    const parties = await partyOf(hub, ['host', 'a', 'b'], ending)
    await sleep(hub, ['b', 'a'], 1)
    expect(parties[1]!.getState().status).toBe('active')
    await seconds(32)
    expect(parties.slice(1).map(party => party.getState())).toEqual(Array(2).fill({ status: 'ended', reason: 'owner-left' }))

    const going = createFakeRoomHub({ tellsOwner })
    const [, a, b] = await partyOf(going, ['host', 'a', 'b']) as [Party, Party, Party]
    await sleep(going, ['b', 'a'], 1)
    const late = member(going, 'late')
    await late.join(going.invite)
    await seconds(60)
    const staying = [a, b, late]
    expect(new Set(leaders(staying)).size).toBe(1)
    expect(staying.filter(party => party.isLeader()).length).toBe(1)
  })
})

describe("the host's connection is down", () => {
  // the room lists the host, so nothing tells the newcomer that its word is not to be had
  test.for([0, 5])('a newcomer follows whoever leads meanwhile, %s s after the handoff', async (after) => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'a', 'b'])
    await parties[0]!.transferLeader('b')
    await seconds(after)
    hub.drop('host')
    const late = member(hub, 'late')
    await late.join(hub.invite)
    await settle()
    expect(late.leaderId()).toBe('b')
    // it never comes back
    await seconds(60)
    expect(leaders([parties[1]!, parties[2]!, late])).toEqual(['b', 'b', 'b'])
  })

  test('a newcomer whom nobody could tell who leads goes on assuming once the host is gone', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'a', 'z'])
    await parties[0]!.transferLeader('z')
    await settle()
    hub.drop('host')
    await seconds(5)
    hub.drop('a')
    hub.drop('z')
    const late = member(hub, 'late')
    await late.join(hub.invite)
    await seconds(16)
    expect(late.leaderId()).toBe('a')
    hub.redial('a')
    hub.redial('z')
    await seconds(12)
    expect(leaders([parties[1]!, parties[2]!, late])).toEqual(['z', 'z', 'z'])
  })

  // it asked in vain, and the room never says that a connection is back
  test('a guest who came meanwhile hears from the host as soon as it is back', async () => {
    const hub = createFakeRoomHub()
    const heard: unknown[] = []
    const video = defineFeature('video', ({ party, send, onMessage, onLeaderChange }) => {
      onMessage((payload) => { if (party.selfId() === 'guest') heard.push(payload) }, { leaderOnly: true })
      onLeaderChange(() => { send(party.isLeader() ? 'the video' : null) })
    })
    const host = member(hub, 'host')
    host.use(video)
    await host.create()
    hub.drop('host')
    const guest = member(hub, 'guest')
    guest.use(video)
    await guest.join(hub.invite)
    await seconds(5)
    expect(heard).toEqual([])
    hub.redial('host')
    await settle()
    expect(heard).toEqual(['the video'])
  })
})

describe('who the owner is, and what it says', () => {
  // whoever led is back from an outage in which the host took the lead, and passes on what it no longer has
  test("the host's word holds against a handoff nobody else believed", async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'a', 'b'])
    await parties[0]!.transferLeader('a')
    await settle()
    hub.drop('a')
    await parties[0]!.reclaimLeader()
    await seconds(3)
    hub.redial('a')
    await parties[1]!.transferLeader('b')
    await settle()
    expect(leaders(parties)).toEqual(['host', 'b', 'host'])
    await seconds(20)
    expect(leaders(parties)).toEqual(['host', 'host', 'host'])
  })

  test('a claim makes its member the owner, also for whoever was away', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b', 'c'])
    // it leads, so it speaks as soon as it is back, of the owner it knew
    await parties[0]!.transferLeader('c')
    await settle()
    hub.drop('c')
    hub.setOwner('b')
    hub.emit({ type: 'claim' })
    await seconds(3)
    hub.redial('c')
    await seconds(20)
    expect(owners(parties)).toEqual(['b', 'b', 'b'])
    expect(new Set(leaders(parties)).size).toBe(1)
  })
})

describe('the rooms service restarts', () => {
  test('a member that comes back as another page joins anew for the features', async () => {
    const hub = createFakeRoomHub()
    const joined: string[] = []
    const video = defineFeature('video', ({ onMemberJoin }) => { onMemberJoin((id) => { joined.push(id) }) })
    const parties = await partyOf(hub, ['a', 'b'])
    parties[0]!.use(video)
    hub.restart()
    hub.redial('a')
    await seconds(1)
    await member(hub, 'b').join(hub.invite)
    await settle()
    expect(joined).toEqual(['b'])
  })

  test('who does not come back after it is taken off the list, though nobody says so', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b', 'c'])
    hub.restart()
    await seconds(1)
    hub.redial('a')
    hub.redial('b')
    await seconds(15)
    expect(parties[0]!.getState()).toMatchObject({ members: ['a', 'b', 'c'] })
    await seconds(20)
    expect(parties.slice(0, 2).map(party => party.getState())).toMatchObject(Array(2).fill({ leader: 'a', members: ['a', 'b'] }))
  })
})
