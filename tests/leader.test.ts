// Who leads a party, and that every member agrees on it: the room's seq order decides a handoff, the owner
// can always take the lead back, a leader that leaves is replaced the same way everywhere, and a member that
// joined late or reloaded unnoticed is told.
import type * as fknRooms from '@fkn/lib/rooms'
import type { LeaderChange, Party, RoomLike, RoomsApi, RoomsLoader } from '../src'

import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from 'vite-plus/test'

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

    // a joiner assumes the smallest id, and here that is itself; the leader says otherwise
    const joiner = member(hub, 'aa')
    const seen = changesOf(joiner)
    await joiner.join(hub.invite)
    await settle()
    expect(joiner.leaderId()).toBe('b')
    expect(seen.map(change => [change.leaderId, change.reason])).toEqual([['aa', 'init'], ['b', 'sync']])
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
  test('a late joiner is told by the owner', async () => {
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
    // the owner speaks while it is here; the leader stays quiet
    expect(framesOf(hub, 'leader.sync', 'b')).toHaveLength(0)
    expect(b.leaderId()).toBe('b')
  })

  test('a sync from a member who does not speak for the party is ignored while the owner is here', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b', 'c'])
    const rogue = await hub.rooms('d').join(hub.invite)
    await settle()

    await rogue.send(frame({ t: 'leader.sync', leaderId: 'd', sinceSeq: 9_999 }))
    await rogue.send(frame({ t: 'leader.sync', leaderId: 'c', sinceSeq: 9_999 }))
    await settle()
    expect(leaders(parties)).toEqual(['a', 'a', 'a'])

    // the same words from the owner are believed
    const owner = hub.simulateSilentReload('a')
    await owner.send(frame({ t: 'leader.sync', leaderId: 'c', sinceSeq: 9_999 }))
    await settle()
    expect(leaders(parties.slice(1))).toEqual(['c', 'c'])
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

  test('an owner that reloads unnoticed says nothing for the party until the leader has told it', async () => {
    const hub = createFakeRoomHub()
    const [a, b, c] = await partyOf(hub, ['a', 'b', 'c'], { leaderSyncIntervalMs: 10_000 }) as [Party, Party, Party]
    await a.transferLeader('b')
    await settle()
    const before = framesOf(hub, 'leader.sync', 'a').length

    // its own beat comes round three times before the leader's first
    const reloaded = member(hub, 'a', { leaderSyncIntervalMs: 3_000 })
    await reloaded.join(hub.invite)
    await settle()
    expect(reloaded.getState()).toMatchObject({ isOwner: true, leader: 'a' })

    await vi.advanceTimersByTimeAsync(9_500)
    expect(reloaded.leaderId()).toBe('a')
    // it assumes it leads and says so to nobody: spoken, the assumption would reach a joiner as the owner's word
    expect(framesOf(hub, 'leader.sync', 'a')).toHaveLength(before)

    await vi.advanceTimersByTimeAsync(500)
    expect([reloaded.leaderId(), b.leaderId(), c.leaderId()]).toEqual(['b', 'b', 'b'])
    await vi.advanceTimersByTimeAsync(3_000)
    const said = framesOf(hub, 'leader.sync', 'a').slice(before).map(entry => entry.frame?.leaderId)
    expect(said.length).toBeGreaterThan(0)
    expect(said.every(leaderId => leaderId === 'b')).toBe(true)
    expect([reloaded.leaderId(), b.leaderId(), c.leaderId()]).toEqual(['b', 'b', 'b'])
  })

  test('an owner that knows who leads does not take a member\'s word for another', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b'])
    const rogue = await hub.rooms('d').join(hub.invite)
    await settle()
    await rogue.send(frame({ t: 'leader.sync', leaderId: 'd', sinceSeq: 9_999 }))
    await settle()
    expect(leaders(parties)).toEqual(['a', 'a'])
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
