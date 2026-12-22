// Who leads a party, and that every member agrees on it: the room's seq order decides a handoff, the owner
// can always take the lead back, a leader that leaves is replaced the same way everywhere, and a member that
// joined late or reloaded unnoticed is told.
import type * as fknRooms from '@fkn/lib/rooms'
import type { LeaderChange, Party, RoomLike, RoomsApi, RoomsLoader } from '../src'
import type { FakeRoomHub } from './helpers/fake-room'

import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from 'vite-plus/test'

import { defineFeature } from '../src'
import { createFakeRoomHub, framesOf, member, partyOf, settle } from './helpers/fake-room'

const changesOf = (party: Party) => {
  const changes: LeaderChange[] = []
  party.onLeaderChange(change => changes.push(change))
  return changes
}

const leaders = (parties: readonly Party[]) => parties.map(party => party.leaderId())
const leaderSeqs = (parties: readonly Party[]) => parties.map(party => {
  const state = party.getState()
  return state.status === 'active' ? state.leaderSeq : undefined
})
const frame = (value: object) => JSON.stringify({ wt: 1, ...value })

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('the first leader', () => {
  test('the owner starts as leader, for itself and for whoever joins', async () => {
    const hub = createFakeRoomHub()
    const a = member(hub, 'a')
    const changes = changesOf(a)
    await a.create()

    expect(a.getState()).toEqual({
      status: 'active', invite: hub.invite, roomId: 'https://app.example/room-1', self: 'a', owner: 'a',
      leader: 'a', leaderSeq: 0, isOwner: true, isLeader: true, members: ['a'],
    })
    expect(changes).toEqual([{ previousLeaderId: 'a', leaderId: 'a', reason: 'init', seq: 0 }])

    const b = member(hub, 'b')
    await b.join(hub.invite)
    await settle()
    expect([b.leaderId(), b.ownerId(), b.selfId(), b.isLeader(), b.isOwner()]).toEqual(['a', 'a', 'b', false, false])
    expect(a.getState()).toMatchObject({ members: ['a', 'b'] })
    expect(b.getState()).toMatchObject({ members: ['a', 'b'] })
  })

  test('outside a party nobody leads', async () => {
    const a = member(createFakeRoomHub(), 'a')
    expect([a.leaderId(), a.ownerId(), a.selfId(), a.isLeader(), a.isOwner()]).toEqual([undefined, undefined, undefined, false, false])
    await expect(a.transferLeader('b')).rejects.toMatchObject({ code: 'not-active' })
    await expect(a.reclaimLeader()).rejects.toMatchObject({ code: 'not-active' })
  })
})

describe('handing the lead over', () => {
  test('a to b to c, every member following in the same order', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b', 'c'])
    const [a, b, c] = parties as [Party, Party, Party]
    const seen = parties.map(changesOf)

    await a.transferLeader('b')
    await settle()
    expect(leaders(parties)).toEqual(['b', 'b', 'b'])
    expect([a.isLeader(), b.isLeader(), c.isLeader()]).toEqual([false, true, false])
    const first = framesOf(hub, 'leader').at(-1)!.seq
    expect(leaderSeqs(parties)).toEqual([first, first, first])

    await b.transferLeader('c')
    await settle()
    expect(leaders(parties)).toEqual(['c', 'c', 'c'])
    const second = framesOf(hub, 'leader').at(-1)!.seq
    for (const changes of seen) {
      expect(changes).toEqual([
        { previousLeaderId: 'a', leaderId: 'b', reason: 'handoff', seq: first },
        { previousLeaderId: 'b', leaderId: 'c', reason: 'handoff', seq: second },
      ])
    }
  })

  test('only the leader or the owner may, and only to another member', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b', 'c'])
    const [a, b, c] = parties as [Party, Party, Party]
    await a.transferLeader('b')
    await settle()
    const sent = framesOf(hub, 'leader').length

    await expect(c.transferLeader('a')).rejects.toMatchObject({ name: 'WatchTogetherError', code: 'not-authorized' })
    await expect(c.reclaimLeader()).rejects.toMatchObject({ code: 'not-authorized' })
    await expect(b.reclaimLeader()).rejects.toMatchObject({ code: 'not-authorized' })
    await expect(b.transferLeader('b')).rejects.toMatchObject({ code: 'invalid-target' })
    await expect(b.transferLeader('')).rejects.toMatchObject({ code: 'invalid-target' })
    await expect(b.transferLeader('nobody')).rejects.toMatchObject({ code: 'peer-not-found' })
    expect(framesOf(hub, 'leader')).toHaveLength(sent)
    expect(leaders(parties)).toEqual(['b', 'b', 'b'])
  })

  test('a leader frame from a member who is neither is ignored by everyone', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b', 'c'])
    const rogue = await hub.rooms('d').join(hub.invite)
    await settle()

    await rogue.send(frame({ t: 'leader', to: 'd' }))
    await rogue.send(frame({ t: 'leader', to: 'c' }))
    await settle()
    expect(leaders(parties)).toEqual(['a', 'a', 'a'])

    // the same frame from the owner is taken, so the frame itself was a good one
    const owner = hub.simulateSilentReload('a')
    await owner.send(frame({ t: 'leader', to: 'c' }))
    await settle()
    expect(leaders(parties.slice(1))).toEqual(['c', 'c'])
  })

  test('a handoff to someone who is not in the party changes nothing', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b'])
    const owner = hub.simulateSilentReload('a')
    await owner.send(frame({ t: 'leader', to: 'ghost' }))
    await settle()
    expect(parties[1]!.leaderId()).toBe('a')
  })

  test('the owner assigns a leader and takes the lead back while someone else leads', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b', 'c'])
    const [a] = parties as [Party, Party, Party]
    await a.transferLeader('b')
    await settle()
    const seen = changesOf(parties[2]!)

    await a.transferLeader('c')
    await settle()
    expect(leaders(parties)).toEqual(['c', 'c', 'c'])
    await a.reclaimLeader()
    await settle()
    expect(leaders(parties)).toEqual(['a', 'a', 'a'])
    expect(seen.map(change => change.reason)).toEqual(['owner-assign', 'reclaim'])
  })

  test('a replayed leader frame is history, not a handoff', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b'])
    hub.replay('b', 'a', frame({ t: 'leader', to: 'b' }))
    await settle()
    expect(parties[1]!.leaderId()).toBe('a')
  })
})

describe('a reclaim racing a handoff', () => {
  const race = async (ownerFirst: boolean) => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b', 'c'])
    const [a, b] = parties as [Party, Party, Party]
    await a.transferLeader('b')
    await settle()
    const seen = parties.map(changesOf)
    // both go out before either is delivered, so each sender still believes what it believed
    const sends = ownerFirst ? [a.reclaimLeader(), b.transferLeader('c')] : [b.transferLeader('c'), a.reclaimLeader()]
    await Promise.all(sends)
    await settle()
    return { hub, parties, seen }
  }

  test('the handoff first: it happens, then the owner takes the lead', async () => {
    const { hub, parties, seen } = await race(false)
    expect(leaders(parties)).toEqual(['a', 'a', 'a'])
    for (const changes of seen) expect(changes.map(change => [change.leaderId, change.reason])).toEqual([['c', 'handoff'], ['a', 'reclaim']])
    const last = framesOf(hub, 'leader').at(-1)!.seq
    expect(leaderSeqs(parties)).toEqual([last, last, last])
  })

  test('the reclaim first: the handoff comes from someone who no longer leads, and is dropped', async () => {
    const { hub, parties, seen } = await race(true)
    expect(leaders(parties)).toEqual(['a', 'a', 'a'])
    for (const changes of seen) expect(changes.map(change => [change.leaderId, change.reason])).toEqual([['a', 'reclaim']])
    const reclaim = framesOf(hub, 'leader', 'a').at(-1)!.seq
    expect(leaderSeqs(parties)).toEqual([reclaim, reclaim, reclaim])
  })
})

describe('a leader that leaves', () => {
  test('the lead falls back to the owner, whatever its id, at the seq of the last thing said', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['owner', 'leader', 'a'])
    const [owner, , a] = parties as [Party, Party, Party]
    await owner.transferLeader('leader')
    await settle()
    const handoff = framesOf(hub, 'leader').at(-1)!.seq
    a.setName('said after the handoff')
    await settle()
    const seen = changesOf(a)
    const lastSeq = hub.wire.at(-1)!.seq
    expect(lastSeq).toBeGreaterThan(handoff)

    hub.disconnect('leader')
    await settle()
    expect([owner.leaderId(), a.leaderId()]).toEqual(['owner', 'owner'])
    expect(seen).toEqual([{ previousLeaderId: 'leader', leaderId: 'owner', reason: 'fallback', seq: lastSeq }])
    expect(owner.getState()).toMatchObject({ isLeader: true, leaderSeq: lastSeq, members: ['a', 'owner'] })
  })

  test('with the owner gone too, every member picks the same one, who then speaks for the party', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'c', 'b'])
    const [, c, b] = parties as [Party, Party, Party]

    hub.disconnect('a')
    await settle()
    expect([b.leaderId(), c.leaderId()]).toEqual(['b', 'b'])
    expect([b.getState(), c.getState()]).toMatchObject([{ status: 'active', owner: 'a' }, { status: 'active', owner: 'a' }])

    // a joiner assumes the owner, who is not listed but may only be reloading; the leader says otherwise
    const joiner = member(hub, 'aa')
    const seen = changesOf(joiner)
    await joiner.join(hub.invite)
    await settle()
    expect(joiner.leaderId()).toBe('b')
    expect(seen.map(change => [change.leaderId, change.reason])).toEqual([['a', 'init'], ['b', 'sync']])
    expect(framesOf(hub, 'leader.sync', 'c')).toHaveLength(0)

    await b.transferLeader('c')
    await settle()
    expect([b.leaderId(), c.leaderId(), joiner.leaderId()]).toEqual(['c', 'c', 'c'])
  })

  test("onOwnerLeave: 'end' ends the party for everyone when the owner goes", async () => {
    const hub = createFakeRoomHub()
    const [a, b, c] = await partyOf(hub, ['a', 'b', 'c'], { onOwnerLeave: 'end' }) as [Party, Party, Party]
    await a.leave()
    await settle()
    expect(a.getState()).toEqual({ status: 'ended', reason: 'left' })
    expect(b.getState()).toEqual({ status: 'ended', reason: 'owner-left' })
    expect(c.getState()).toEqual({ status: 'ended', reason: 'owner-left' })
    expect(hub.memberIds()).toEqual([])
  })

  test('an owner that comes back is told who leads now, and does not take the lead', async () => {
    const hub = createFakeRoomHub()
    const [a, b, c] = await partyOf(hub, ['a', 'b', 'c']) as [Party, Party, Party]
    await a.leave()
    await settle()
    expect([b.leaderId(), c.leaderId()]).toEqual(['b', 'b'])

    const back = member(hub, 'a')
    await back.join(hub.invite)
    await settle()
    expect([back.leaderId(), b.leaderId(), c.leaderId()]).toEqual(['b', 'b', 'b'])
    expect(back.getState()).toMatchObject({ isOwner: true, isLeader: false })

    await back.reclaimLeader()
    await settle()
    expect([back.leaderId(), b.leaderId(), c.leaderId()]).toEqual(['a', 'a', 'a'])
  })
})

describe('a member that was not there for a handoff', () => {
  test('a late joiner is told by the owner, and by the leader too', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    await a.transferLeader('b')
    await settle()
    const handoff = framesOf(hub, 'leader').at(-1)!.seq

    const c = member(hub, 'c')
    const seen = changesOf(c)
    await c.join(hub.invite)
    await settle()
    expect(c.leaderId()).toBe('b')
    expect(seen).toEqual([
      { previousLeaderId: 'a', leaderId: 'a', reason: 'init', seq: 0 },
      { previousLeaderId: 'a', leaderId: 'b', reason: 'sync', seq: handoff },
    ])
    // the leader cannot tell whether the owner's connection is up, so it speaks as well
    expect(framesOf(hub, 'leader.sync').map(entry => [entry.from, entry.frame!.leaderId])).toEqual([['a', 'a'], ['a', 'b'], ['b', 'b']])
    expect(b.leaderId()).toBe('b')
  })

  test('a sync from a member who does not speak for the party is ignored while the owner is here', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b', 'c'])
    const rogue = await hub.rooms('d').join(hub.invite)
    await settle()

    const sinceSeq = hub.wire.at(-1)!.seq
    await rogue.send(frame({ t: 'leader.sync', leaderId: 'd', sinceSeq }))
    await rogue.send(frame({ t: 'leader.sync', leaderId: 'c', sinceSeq }))
    await settle()
    expect(leaders(parties)).toEqual(['a', 'a', 'a'])

    // the same words from the owner are believed, the last ones where the numbers do not tell
    const owner = hub.simulateSilentReload('a')
    for (const leaderId of ['c', 'd']) {
      await owner.send(frame({ t: 'leader.sync', leaderId, sinceSeq }))
      await settle()
      expect(leaders(parties.slice(1))).toEqual([leaderId, leaderId])
    }
  })

  test('a sync older than what a member knows changes nothing', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b', 'c'])
    const [a] = parties as [Party, Party, Party]
    await a.transferLeader('b')
    await settle()
    const owner = hub.simulateSilentReload('a')
    await owner.send(frame({ t: 'leader.sync', leaderId: 'c', sinceSeq: 1 }))
    await settle()
    expect(leaders(parties.slice(1))).toEqual(['b', 'b'])
  })

  test('a follower that reloads unnoticed assumes the owner, until the owner says who leads', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b', 'c'], { leaderSyncIntervalMs: 10_000 }) as [Party, Party, Party]
    await a.transferLeader('b')
    await settle()

    const reloaded = member(hub, 'c', { leaderSyncIntervalMs: 10_000 })
    await reloaded.join(hub.invite)
    await settle()
    expect(reloaded.leaderId()).toBe('a')

    await vi.advanceTimersByTimeAsync(10_000)
    expect([reloaded.leaderId(), a.leaderId(), b.leaderId()]).toEqual(['b', 'b', 'b'])
  })

  test('an owner that knows who leads does not take a member\'s word for another', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b'])
    const rogue = await hub.rooms('d').join(hub.invite)
    await settle()
    await rogue.send(frame({ t: 'leader.sync', leaderId: 'd', sinceSeq: hub.wire.at(-1)!.seq }))
    await settle()
    expect(leaders(parties)).toEqual(['a', 'a'])
  })
})

// The beat is 10 s and every timer here starts at 0, so the owner reloads 4 s in: the leader's next beat is 6 s
// after the reload, and the owner's window closes 12 s after it.
describe('an owner that reloads unnoticed', () => {
  const reloadOwner = async (hub: FakeRoomHub) => {
    await vi.advanceTimersByTimeAsync(4_000)
    const reloaded = member(hub, 'a')
    await reloaded.join(hub.invite)
    await settle()
    return reloaded
  }

  test('says nothing for the party until its window closes, then what the leader told it', async () => {
    const hub = createFakeRoomHub()
    const [a, b, c] = await partyOf(hub, ['a', 'b', 'c']) as [Party, Party, Party]
    await a.transferLeader('b')
    await settle()
    const handoff = framesOf(hub, 'leader').at(-1)!.seq
    const reloaded = await reloadOwner(hub)
    const before = framesOf(hub, 'leader.sync', 'a').length
    expect(reloaded.getState()).toMatchObject({ isOwner: true, leader: 'a' })

    await vi.advanceTimersByTimeAsync(5_900)
    expect(reloaded.leaderId()).toBe('a')
    await vi.advanceTimersByTimeAsync(100)
    expect([reloaded.leaderId(), b.leaderId(), c.leaderId()]).toEqual(['b', 'b', 'b'])

    // its own beat comes round inside the window: spoken early, an assumption would reach a joiner as the owner's word
    await vi.advanceTimersByTimeAsync(5_900)
    expect(framesOf(hub, 'leader.sync', 'a')).toHaveLength(before)
    await vi.advanceTimersByTimeAsync(100)
    expect(framesOf(hub, 'leader.sync', 'a').slice(before).map(entry => entry.frame)).toEqual([
      { wt: 1, t: 'leader.sync', leaderId: 'b', sinceSeq: handoff, before: 0, owner: 'a', guess: false },
    ])
    expect(leaderSeqs([reloaded, b, c])).toEqual([handoff, handoff, handoff])
  })

  test('a sync dated at or past its own seq is made up, and nobody takes it', async () => {
    const hub = createFakeRoomHub()
    const [a, b, c] = await partyOf(hub, ['a', 'b', 'c']) as [Party, Party, Party]
    await a.transferLeader('b')
    await settle()
    const handoff = framesOf(hub, 'leader').at(-1)!.seq
    const rogue = await hub.rooms('d').join(hub.invite)
    await settle()
    const reloaded = await reloadOwner(hub)

    // the first is dated at the very seq the room gives it
    await rogue.send(frame({ t: 'leader.sync', leaderId: 'd', sinceSeq: hub.wire.at(-1)!.seq + 1 }))
    await rogue.send(frame({ t: 'leader.sync', leaderId: 'd', sinceSeq: 9_999 }))
    await settle()
    expect(reloaded.leaderId()).toBe('a')

    await vi.advanceTimersByTimeAsync(13_000)
    expect(leaders([reloaded, b, c])).toEqual(['b', 'b', 'b'])
    expect(leaderSeqs([reloaded, b, c])).toEqual([handoff, handoff, handoff])
  })

  test('with no leader heard through its window it leads, and takes no later claim', async () => {
    const hub = createFakeRoomHub()
    const [, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const reloaded = await reloadOwner(hub)
    const before = framesOf(hub, 'leader.sync', 'a').length

    await vi.advanceTimersByTimeAsync(600_000)
    expect(framesOf(hub, 'leader.sync', 'a').length).toBeGreaterThan(before)
    const seqs = leaderSeqs([reloaded, b])

    const claimant = hub.simulateSilentReload('b')
    await claimant.send(frame({ t: 'leader.sync', leaderId: 'b', sinceSeq: 1 }))
    await claimant.send(frame({ t: 'leader.sync', leaderId: 'b', sinceSeq: hub.wire.at(-1)!.seq }))
    await settle()
    expect(reloaded.getState()).toMatchObject({ leader: 'a', isLeader: true })
    expect(leaderSeqs([reloaded, b])).toEqual(seqs)
  })

  test('a leader that handed over and still names itself does not hold it: the newer lead wins', async () => {
    const hub = createFakeRoomHub()
    const a = member(hub, 'a')
    await a.create()
    const b = await hub.rooms('b').join(hub.invite)
    const c = member(hub, 'c')
    await c.join(hub.invite)
    await settle()
    await a.transferLeader('b')
    await settle()
    const first = framesOf(hub, 'leader').at(-1)!.seq
    const reloaded = await reloadOwner(hub)

    // the owner assumes itself, so the handoff comes from nobody it knows and it drops it
    await b.send(frame({ t: 'leader', to: 'c' }))
    await b.send(frame({ t: 'leader.sync', leaderId: 'b', sinceSeq: first }))
    await settle()
    const second = framesOf(hub, 'leader').at(-1)!.seq
    expect(leaders([reloaded, c])).toEqual(['b', 'c'])

    await vi.advanceTimersByTimeAsync(13_000)
    expect(leaders([reloaded, c])).toEqual(['c', 'c'])
    expect(leaderSeqs([reloaded, c])).toEqual([second, second])
    expect(framesOf(hub, 'leader.sync', 'a').at(-1)!.frame).toMatchObject({ leaderId: 'c', sinceSeq: second })
  })

  test('a lead as old as the room is taken once, from the first to claim it', async () => {
    const hub = createFakeRoomHub()
    const [a] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const claimant = await hub.rooms('c').join(hub.invite)
    hub.setOwner('b')
    hub.emit({ type: 'claim' })
    await settle()
    expect(a.getState()).toMatchObject({ owner: 'b', leader: 'a', leaderSeq: 0 })
    await vi.advanceTimersByTimeAsync(4_000)
    const reloaded = member(hub, 'b')
    await reloaded.join(hub.invite)
    await settle()
    expect(reloaded.getState()).toMatchObject({ isOwner: true, leader: 'b' })

    await vi.advanceTimersByTimeAsync(6_000)
    expect(reloaded.getState()).toMatchObject({ leader: 'a', leaderSeq: 0 })
    await claimant.send(frame({ t: 'leader.sync', leaderId: 'c', sinceSeq: 0 }))
    await settle()
    expect(reloaded.leaderId()).toBe('a')
  })

  test('taking the lead itself closes its window', async () => {
    const hub = createFakeRoomHub()
    const a = member(hub, 'a')
    await a.create()
    const b = await hub.rooms('b').join(hub.invite)
    await settle()
    await a.transferLeader('b')
    await settle()
    const reloaded = await reloadOwner(hub)

    await reloaded.reclaimLeader()
    await settle()
    await b.send(frame({ t: 'leader.sync', leaderId: 'b', sinceSeq: hub.wire.at(-1)!.seq }))
    await settle()
    expect(reloaded.getState()).toMatchObject({ leader: 'a', isLeader: true })
  })
})

// The room holds the seat of a member whose connection is down for 20 s. It leaves that member out of its list meanwhile,
// and tells nobody when it is back.
describe('a connection that drops', () => {
  const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000)

  test('a guest who opens the link while the host reloads follows the host, who goes on leading', async () => {
    const hub = createFakeRoomHub()
    await partyOf(hub, ['host'])
    hub.drop('host')
    const [guest, other] = [member(hub, 'guest'), member(hub, 'a')]
    const seen = changesOf(guest)
    await guest.join(hub.invite)
    await other.join(hub.invite)
    await settle()
    expect(guest.getState()).toMatchObject({ leader: 'host', isLeader: false, members: ['a', 'guest', 'host'] })

    await vi.advanceTimersByTimeAsync(3_000)
    const host = member(hub, 'host')
    await host.join(hub.invite)
    await minutes(2)
    expect(leaders([host, guest, other])).toEqual(['host', 'host', 'host'])
    expect(host.isLeader()).toBe(true)
    expect(seen.map(change => [change.reason, change.leaderId])).toEqual([['init', 'host']])
    expect(new Set(framesOf(hub, 'leader.sync').map(entry => entry.from))).toEqual(new Set(['host']))
  })

  // back after 19.9 s it listens for 12.5 s more before it says a word
  test('a host who is back at the last moment, and has no name to say, is still here', async () => {
    const hub = createFakeRoomHub()
    await partyOf(hub, ['host'], { onOwnerLeave: 'end' })
    hub.drop('host')
    const guest = member(hub, 'guest', { onOwnerLeave: 'end' })
    await guest.join(hub.invite)
    await vi.advanceTimersByTimeAsync(19_900)
    const host = member(hub, 'host', { onOwnerLeave: 'end' })
    await host.join(hub.invite)
    await minutes(2)
    expect(guest.getState()).toMatchObject({ status: 'active', leader: 'host', members: ['guest', 'host'] })
  })

  test('a host who never comes back ends the party for that guest too, or leaves it a leader that speaks', async () => {
    const ending = createFakeRoomHub()
    await partyOf(ending, ['host'])
    ending.drop('host')
    const left = member(ending, 'guest', { onOwnerLeave: 'end' })
    await left.join(ending.invite)
    await vi.advanceTimersByTimeAsync(19_000)
    expect(left.getState().status).toBe('active')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(left.getState()).toEqual({ status: 'ended', reason: 'owner-left' })

    const going = createFakeRoomHub()
    await partyOf(going, ['host'])
    going.drop('host')
    const [guest, late] = [member(going, 'guest'), member(going, 'late')]
    await guest.join(going.invite)
    await vi.advanceTimersByTimeAsync(21_000)
    expect(guest.getState()).toMatchObject({ isLeader: true, members: ['guest'] })
    await late.join(going.invite)
    await settle()
    expect(late.leaderId()).toBe('guest')
  })

  test('an owner who left before a guest came is taken off that guest\'s list', async () => {
    const hub = createFakeRoomHub()
    const [a] = await partyOf(hub, ['a', 'b', 'c']) as [Party, Party, Party]
    await a.leave()
    const joiner = member(hub, 'd')
    const gone = vi.fn()
    joiner.use(defineFeature('watch', ({ onMemberLeave }) => { onMemberLeave(gone) }))
    await joiner.join(hub.invite)
    await settle()
    expect(joiner.getState()).toMatchObject({ leader: 'b', members: ['a', 'b', 'c', 'd'] })
    await minutes(1)
    expect(joiner.getState()).toMatchObject({ leader: 'b', members: ['b', 'c', 'd'] })
    expect(gone.mock.calls).toEqual([['a']])
  })

  test.for([undefined, 'b'])('the service restarts and everyone redials: nobody is lost, led by %s', async (leader) => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b', 'c'], { onOwnerLeave: 'end' })
    if (leader) await parties[0]!.transferLeader(leader)
    await settle()
    for (const id of ['a', 'b', 'c']) hub.drop(id)
    // the first one back sees nobody else in the list
    for (const id of ['b', 'a', 'c']) {
      await vi.advanceTimersByTimeAsync(4_000)
      hub.redial(id)
    }
    await minutes(3)
    expect(parties.map(party => party.getState().status)).toEqual(['active', 'active', 'active'])
    expect(leaders(parties)).toEqual(Array(3).fill(leader ?? 'a'))
    expect(parties.map(party => party.roster().length)).toEqual([3, 3, 3])
  })

  test('a party that ended while a guest was offline, or asleep, ends for the guest as well', async () => {
    for (const asleep of [false, true]) {
      const hub = createFakeRoomHub()
      const [host, guest] = await partyOf(hub, ['host', 'guest'], { onOwnerLeave: 'end' }) as [Party, Party]
      hub.drop('guest', { asleep })
      if (asleep) await minutes(10)
      await host.leave()
      await vi.advanceTimersByTimeAsync(5_000)
      hub.redial('guest')
      await settle()
      expect(guest.getState()).toMatchObject({ status: 'active', leader: 'host' })
      await minutes(1)
      expect(guest.getState()).toEqual({ status: 'ended', reason: 'owner-left' })
    }
  })

  test('an owner that missed a handoff learns of it instead of undoing it, and so does a guest', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b', 'c', 'd'])
    const [a, b] = parties as [Party, Party, Party, Party]
    await a.transferLeader('b')
    await settle()
    hub.drop('a')
    hub.drop('d')
    await b.transferLeader('c')
    await vi.advanceTimersByTimeAsync(5_000)
    hub.redial('a')
    hub.redial('d')
    await minutes(1)
    expect(leaders(parties)).toEqual(['c', 'c', 'c', 'c'])
    expect(new Set(leaderSeqs(parties)).size).toBe(1)
  })

  test('an owner whose seat ran out while it slept follows the leader the others fell back to', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b', 'c'])
    const [a] = parties as [Party, Party, Party]
    hub.drop('a', { asleep: true })
    await minutes(5)
    expect(leaders(parties)).toEqual(['a', 'b', 'b'])
    hub.redial('a')
    await minutes(1)
    expect(leaders(parties)).toEqual(['b', 'b', 'b'])
    await a.reclaimLeader()
    await settle()
    expect(leaders(parties)).toEqual(['a', 'a', 'a'])
  })

  // the one who stayed heard of the handoff, and neither of the two who came back did
  test('an owner and a leader that reload together leave nobody following someone who does not lead', async () => {
    const hub = createFakeRoomHub()
    const [a, , c] = await partyOf(hub, ['a', 'b', 'c']) as [Party, Party, Party]
    await a.transferLeader('b')
    await settle()
    hub.drop('a')
    hub.drop('b')
    await vi.advanceTimersByTimeAsync(2_000)
    const back = [member(hub, 'a'), member(hub, 'b')]
    for (const party of back) await party.join(hub.invite)
    await minutes(1)
    expect(leaders([...back, c])).toEqual(['a', 'a', 'a'])
    expect(new Set(leaderSeqs([...back, c])).size).toBe(1)
  })

  test('a leader that leaves while a guest still waits for the owner: all agree on the next one', async () => {
    const hub = createFakeRoomHub()
    const [a, b, c] = await partyOf(hub, ['a', 'b', 'c']) as [Party, Party, Party]
    await a.leave()
    const joiner = member(hub, 'd')
    await joiner.join(hub.invite)
    await settle()
    await b.leave()
    await minutes(1)
    expect(leaders([c, joiner])).toEqual(['c', 'c'])
    expect(joiner.getState()).toMatchObject({ members: ['c', 'd'] })
  })

  // each return starts a new window in which a host only listens
  test.for(['drops', 'reloads'])('a host who %s twice in half a minute is still here for a guest who dropped as well', async (how) => {
    const hub = createFakeRoomHub()
    const options = { onOwnerLeave: 'end' } as const
    const [first, guest] = await partyOf(hub, ['host', 'guest'], options) as [Party, Party]
    let host = first
    const back = async () => {
      if (how === 'drops') return hub.redial('host')
      host = member(hub, 'host', options)
      await host.join(hub.invite)
    }
    hub.drop('host')
    hub.drop('guest')
    await vi.advanceTimersByTimeAsync(2_000)
    hub.redial('guest')
    await vi.advanceTimersByTimeAsync(2_000)
    await back()
    await vi.advanceTimersByTimeAsync(8_000)
    hub.drop('host')
    await vi.advanceTimersByTimeAsync(15_000)
    await back()
    await minutes(2)
    expect([host, guest].map(party => party.getState().status)).toEqual(['active', 'active'])
    expect(leaders([host, guest])).toEqual(['host', 'host'])
  })

  // `quiet` is seated and never says a word, so only the room's list and events tell of it
  // the host is back from 15 to 21 s, just when the guest is away
  test('what a guest missed while it was offline itself is not taken for silence of the host', async () => {
    const hub = createFakeRoomHub()
    const [host, guest] = await partyOf(hub, ['host', 'guest'], { onOwnerLeave: 'end' }) as [Party, Party]
    const outages = [[0, 'host', 15], [1, 'guest', 2], [14, 'guest', 22], [21, 'host', 38]] as const
    for (const [from, id, to] of outages) {
      setTimeout(() => hub.drop(id), from * 1_000)
      setTimeout(() => hub.redial(id), to * 1_000)
    }
    await minutes(2)
    expect([host, guest].map(party => party.getState().status)).toEqual(['active', 'active'])
    expect(leaders([host, guest])).toEqual(['host', 'host'])
  })

  test('coming back takes over who came meanwhile, and whoever joins again is not doubted any more', async () => {
    const hub = createFakeRoomHub()
    const [, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const quiet = await hub.rooms('quiet').join(hub.invite)
    hub.drop('b')
    await hub.rooms('d').join(hub.invite)
    await quiet.leave()
    hub.redial('b')
    await settle()
    expect(b.getState()).toMatchObject({ members: ['a', 'b', 'd', 'quiet'] })
    await hub.rooms('quiet').join(hub.invite)
    await minutes(1)
    expect(b.getState()).toMatchObject({ members: ['a', 'b', 'd', 'quiet'] })
  })

  test('nobody is doubted when the room does not answer with its list', async () => {
    const hub = createFakeRoomHub()
    const rooms = hub.rooms('b')
    let lists = 0
    const b = member(hub, 'b', {
      rooms: {
        ...rooms,
        join: async invite => {
          const room = await rooms.join(invite)
          return { ...room, self: room.self, owner: room.owner, members: () => lists++ ? Promise.reject(new Error('no')) : room.members() }
        },
      },
    })
    await partyOf(hub, ['a'])
    await hub.rooms('quiet').join(hub.invite)
    await b.join(hub.invite)
    await settle()
    hub.drop('b')
    hub.redial('b')
    await minutes(1)
    expect(b.getState()).toMatchObject({ members: ['a', 'b', 'quiet'] })
  })

  test('an owner that drops again while it listens starts over', async () => {
    const hub = createFakeRoomHub()
    await partyOf(hub, ['a'])
    await hub.rooms('quiet').join(hub.invite)
    for (const wait of [8_000, 11_000]) {
      hub.drop('a')
      hub.redial('a')
      await vi.advanceTimersByTimeAsync(wait)
    }
    expect(framesOf(hub, 'leader', 'a')).toEqual([])
    await vi.advanceTimersByTimeAsync(2_000)
    expect(framesOf(hub, 'leader', 'a')).toHaveLength(1)
  })

  test('a host who comes back to an empty room asks before it leads: the guest it made leader was only offline', async () => {
    const hub = createFakeRoomHub()
    const [host, guest] = await partyOf(hub, ['host', 'guest'], { onOwnerLeave: 'end' }) as [Party, Party]
    await host.transferLeader('guest')
    await settle()
    hub.drop('guest')
    hub.drop('host')
    await vi.advanceTimersByTimeAsync(1_000)
    const back = member(hub, 'host', { onOwnerLeave: 'end' })
    await back.join(hub.invite)
    await vi.advanceTimersByTimeAsync(3_000)
    hub.redial('guest')
    await minutes(1)
    expect(leaders([back, guest])).toEqual(['guest', 'guest'])
    expect([back.isLeader(), guest.isLeader()]).toEqual([false, true])
  })

  test.for(['b', 'z'])('without the owner, a leader that reloads is told that it leads: %s', async (leader) => {
    const hub = createFakeRoomHub()
    const [a, b, z] = await partyOf(hub, ['a', 'b', 'z']) as [Party, Party, Party]
    await a.transferLeader(leader)
    await settle()
    await a.leave()
    await settle()
    hub.drop(leader)
    await vi.advanceTimersByTimeAsync(2_000)
    const back = member(hub, leader)
    await back.join(hub.invite)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(back.isLeader()).toBe(true)
    expect(leaders([leader === 'b' ? z : b])).toEqual([leader])
  })

  // the owner would have said so within ten seconds
  test.for([1, 9])('a guest that missed a handoff follows the right one, though the owner leaves %s s after it is back', async (after) => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'a', 'd', 'e'])
    await vi.advanceTimersByTimeAsync(21_000)
    hub.drop('e')
    await parties[0]!.transferLeader('d')
    await vi.advanceTimersByTimeAsync(9_000)
    hub.redial('e')
    await vi.advanceTimersByTimeAsync(after * 1_000)
    await parties[0]!.leave()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(leaders(parties.slice(1))).toEqual(['d', 'd', 'd'])
  })

  test('the only member of a room that names no owner leads it', async () => {
    const hub = createFakeRoomHub()
    const rooms = hub.rooms('a')
    const a = member(hub, 'a', { rooms: { ...rooms, join: async invite => ({ ...await rooms.join(invite), owner: '' }) } })
    await a.join(hub.invite)
    await settle()
    expect(a.getState()).toMatchObject({ leader: 'a', isLeader: true, members: ['a'] })
  })

  test('a newcomer to a room that names no owner is told who leads', async () => {
    const hub = createFakeRoomHub()
    const parties = ['a', 'c', 'd'].map((id) => {
      const rooms = hub.rooms(id)
      return member(hub, id, { rooms: { ...rooms, join: async invite => ({ ...await rooms.join(invite), owner: '' }) } })
    })
    for (const party of parties.slice(0, 2)) {
      await party.join(hub.invite)
      await settle()
    }
    await parties[0]!.transferLeader('c')
    await settle()
    await parties[2]!.join(hub.invite)
    await vi.advanceTimersByTimeAsync(11_000)
    expect(leaders(parties)).toEqual(['c', 'c', 'c'])
  })

  test('features know of a member who was reloading as this one joined, and are asked again once a connection is back', async () => {
    const hub = createFakeRoomHub()
    await partyOf(hub, ['a', 'b'])
    hub.drop('b')
    const guest = member(hub, 'c')
    const joined = vi.fn()
    const led = vi.fn()
    guest.use(defineFeature('watch', ({ onMemberJoin, onLeaderChange }) => { onMemberJoin(joined); onLeaderChange(led) }))
    await guest.join(hub.invite)
    await settle()
    expect(guest.getState()).toMatchObject({ members: ['a', 'b', 'c'] })
    await (await hub.rooms('b').join(hub.invite)).send('anything it says')
    await settle()
    expect(guest.getState()).toMatchObject({ members: ['a', 'b', 'c'] })

    hub.drop('c')
    await vi.advanceTimersByTimeAsync(3_000)
    hub.redial('c')
    await settle()
    expect(led.mock.calls.map(([change]) => change)).toEqual([
      { previousLeaderId: 'a', leaderId: 'a', reason: 'init', seq: 0 },
      { previousLeaderId: 'a', leaderId: 'a', reason: 'init', seq: 0 },
    ])
    expect(joined).not.toHaveBeenCalled()
  })

  test('who joins or leaves while the list is being read again is not undone by that list', async () => {
    const hub = createFakeRoomHub()
    const rooms = hub.rooms('c')
    let slow = Promise.resolve()
    const c = member(hub, 'c', {
      rooms: {
        ...rooms,
        join: async invite => {
          const room = await rooms.join(invite)
          return { ...room, self: room.self, owner: room.owner, members: async () => { const list = await room.members(); await slow; return list } }
        },
      },
    })
    const [, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    await c.join(hub.invite)
    await settle()

    const { promise, resolve } = Promise.withResolvers<void>()
    slow = promise
    hub.drop('c')
    hub.redial('c')
    await settle()
    await b.leave()
    // one that never says a word, so only the event tells of it
    await hub.rooms('d').join(hub.invite)
    await settle()
    resolve()
    await settle()
    expect(c.getState()).toMatchObject({ members: ['a', 'c', 'd'] })
    await minutes(1)
    expect(c.getState()).toMatchObject({ members: ['a', 'c', 'd'] })
  })
})

describe('the room types this library names', () => {
  test("@fkn/lib's Room and rooms namespace fit RoomLike and RoomsApi", () => {
    expectTypeOf<fknRooms.Room>().toExtend<RoomLike>()
    expectTypeOf<Pick<typeof fknRooms, 'create' | 'join' | 'available'>>().toExtend<RoomsApi>()
    expectTypeOf<typeof fknRooms>().toExtend<RoomsLoader>()
    expectTypeOf<() => Promise<typeof fknRooms>>().toExtend<RoomsLoader>()
    expectTypeOf<fknRooms.RoomsError>().toExtend<Error & { code: string }>()

    const fits = (room: fknRooms.Room, api: Pick<typeof fknRooms, 'create' | 'join' | 'available'>): [RoomLike, RoomsApi] => [room, api]
    // @ts-expect-error a room that cannot send is not a RoomLike, so the lines above are real checks
    const short = (room: Omit<fknRooms.Room, 'send'>): RoomLike => room
    expect([fits, short]).toHaveLength(2)
  })
})

// an account is one member on all of its devices, and one of them may have missed who leads
describe('the owner on two devices', () => {
  const saysElsewhere = (leaderId: string, sinceSeq: number) => ({ wt: 1, t: 'leader.sync', leaderId, sinceSeq, before: 0, owner: 'host', guess: false })

  test('takes the newer lead that its other device knows of, and not an older one', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'b', 'c'])
    await parties[0]!.transferLeader('b')
    await parties[0]!.transferLeader('c')
    await vi.advanceTimersByTimeAsync(20_000)
    const [handoff] = leaderSeqs(parties)
    hub.elsewhere('host', saysElsewhere('b', handoff! - 1))
    await settle()
    expect(parties[0]!.leaderId()).toBe('c')
    // the guests go by whatever the owner says, so its devices have to end up with the same
    await vi.advanceTimersByTimeAsync(20_000)
    expect(leaders(parties)).toEqual(['c', 'c', 'c'])

    hub.elsewhere('host', saysElsewhere('b', handoff! + 1))
    await settle()
    expect(leaders(parties)).toEqual(['b', 'b', 'b'])
  })

  test('takes the same one on both when nobody can tell which lead is newer', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['host', 'b', 'x'])
    await parties[0]!.transferLeader('x')
    await vi.advanceTimersByTimeAsync(20_000)
    const [handoff] = leaderSeqs(parties)
    hub.elsewhere('host', saysElsewhere('b', handoff!))
    await settle()
    expect(leaders(parties)).toEqual(['b', 'b', 'b'])
    hub.elsewhere('host', saysElsewhere('x', handoff!))
    await settle()
    expect(parties[0]!.leaderId()).toBe('b')
  })
})
