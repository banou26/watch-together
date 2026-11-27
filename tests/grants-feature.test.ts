// An app's own feature, built from nothing but defineFeature, party.use and the feature's RPC channel: the
// per-control grants, asks and follower readiness stub's party has. The leader hands controls out, a follower
// asks the leader to use one, every member judges by the same grants, and all of it moves with the lead.
import type { Party } from '../src'

import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test'

import { defineFeature } from '../src'
import { createFakeRoomHub, member, partyOf, settle } from './helpers/fake-room'

type Control = 'play' | 'seek' | 'rate'
const CONTROLS: readonly Control[] = ['play', 'seek', 'rate']
/** `all` is every follower; `by` is per member, where `true` gives a control and `false` takes it away. */
type Grants = { all: Control[], by: Record<string, Partial<Record<Control, boolean>>> }
type Readiness = 'ready' | 'loading' | 'away'
type Ask = { from: string, control: Control, value: number }

const NO_GRANTS: Grants = { all: [], by: {} }
const allowed = (grants: Grants, id: string, control: Control) => grants.by[id]?.[control] ?? grants.all.includes(control)
const isControl = (value: unknown): value is Control => CONTROLS.includes(value as Control)
const isGrants = (value: unknown): value is Grants => {
  if (!value || typeof value !== 'object') return false
  const { all, by } = value as Record<string, unknown>
  return Array.isArray(all) && all.every(isControl) && !!by && typeof by === 'object'
    && Object.values(by).every(entry => !!entry && typeof entry === 'object' && Object.entries(entry).every(([control, on]) => isControl(control) && typeof on === 'boolean'))
}

/** What the leader serves to each follower. */
type LeaderApi = {
  ask: (control: Control, value: number) => boolean
  report: (readiness: Readiness) => void
}

const controls = defineFeature('controls', ({ party, send, onMessage, rpc, onEnd, onLeaderChange, onMemberJoin, onMemberLeave }) => {
  // the grants in force are the leader's last word in room order, so every member judges an ask alike
  let grants = NO_GRANTS
  let readiness: Readiness = 'away'
  const statuses = new Map<string, Readiness>()
  const applied: Ask[] = []
  const publish = (next: Grants) => send(next)

  onMessage(payload => { if (isGrants(payload)) grants = payload }, { leaderOnly: true })

  const channel = rpc<LeaderApi>(({ peerId }) => ({
    ask: (control, value) => {
      if (!party.isLeader()) throw new Error('ask the leader')
      if (!isControl(control) || !allowed(grants, peerId, control)) throw new Error(`${peerId} may not ${String(control)}`)
      applied.push({ from: peerId, control, value })
      return true
    },
    report: next => { if (party.isLeader()) statuses.set(peerId, next) },
  }))

  const tellLeader = () => {
    if (party.isLeader() || party.getState().status !== 'active') return
    channel.leader().then(leader => leader.report(readiness)).catch(() => {})
  }

  onLeaderChange(({ leaderId }) => {
    statuses.clear()
    // the new leader speaks for the grants it inherited, so they hold under its name from here on
    if (leaderId === party.selfId()) publish(grants)
    else tellLeader()
  })
  onMemberJoin(() => { if (party.isLeader()) publish(grants) })
  onMemberLeave(id => {
    statuses.delete(id)
    const entry = grants.by[id]
    // A member who is gone needs no grants, but a denial stays: the same tab comes back with the same id, and
    // "everyone except Sam" must not lift because Sam's connection dropped.
    if (!party.isLeader() || !entry || Object.values(entry).includes(false)) return
    publish({ ...grants, by: Object.fromEntries(Object.entries(grants.by).filter(([member]) => member !== id)) })
  })
  onEnd(() => {
    grants = NO_GRANTS
    readiness = 'away'
    statuses.clear()
    applied.length = 0
  })

  return {
    grants: () => grants,
    /** Leader only: hand controls out. */
    setGrants: (next: Grants) => party.isLeader() && publish(next),
    may: (control: Control) => party.isLeader() || allowed(grants, party.selfId() ?? '', control),
    /** A follower uses a control: the leader applies it, or says no. */
    ask: async (control: Control, value: number) => {
      if (party.isLeader()) { applied.push({ from: party.selfId()!, control, value }); return true }
      if (!allowed(grants, party.selfId() ?? '', control)) return false
      return (await channel.leader()).ask(control, value)
    },
    /** What the leader's player was asked to do, by whom. */
    applied,
    setReadiness: (next: Readiness) => { readiness = next; tellLeader() },
    /** Leader only: where each follower stands. */
    statuses: () => Object.fromEntries(Array.from(statuses).sort(([one], [other]) => one.localeCompare(other))),
    everyoneReady: () => party.getState().status === 'active'
      && (party.getState() as { members: readonly string[] }).members.filter(id => id !== party.selfId()).every(id => statuses.get(id) === 'ready'),
    channel,
  }
})

type Controls = ReturnType<typeof controls.setup>

const start = async (ids: readonly string[]) => {
  const hub = createFakeRoomHub()
  const parties = await partyOf(hub, ids)
  const features = parties.map(party => party.use(controls).api)
  const by = Object.fromEntries(ids.map((id, index) => [id, { party: parties[index]!, controls: features[index]! }])) as Record<string, { party: Party, controls: Controls }>
  return { hub, by, features }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('grants', () => {
  test('the leader hands controls out and every member holds the same grants', async () => {
    const { by, features } = await start(['a', 'b', 'c'])
    const grants: Grants = { all: ['play'], by: { b: { play: false }, c: { seek: true } } }
    expect(by.a!.controls.setGrants(grants)).toBe(true)
    await settle()
    expect(features.map(feature => feature.grants())).toEqual([grants, grants, grants])

    expect(CONTROLS.map(control => by.a!.controls.may(control))).toEqual([true, true, true])
    expect(CONTROLS.map(control => by.b!.controls.may(control))).toEqual([false, false, false])
    expect(CONTROLS.map(control => by.c!.controls.may(control))).toEqual([true, true, false])
  })

  test('a follower cannot hand anything out, by the api or on the wire', async () => {
    const { hub, by, features } = await start(['a', 'b', 'c'])
    by.a!.controls.setGrants({ all: [], by: {} })
    await settle()
    expect(by.b!.controls.setGrants({ all: ['play', 'seek', 'rate'], by: {} })).toBe(false)

    const raw = hub.simulateSilentReload('b')
    await raw.send(JSON.stringify({ wt: 1, t: 'f', f: 'controls', d: { all: ['play', 'seek', 'rate'], by: {} } }))
    await settle()
    expect(features.map(feature => feature.grants())).toEqual([NO_GRANTS, NO_GRANTS, NO_GRANTS])

    // the same words from the leader are law, and a shape that is not grants is not
    const leader = hub.simulateSilentReload('a')
    await leader.send(JSON.stringify({ wt: 1, t: 'f', f: 'controls', d: { all: ['fly'], by: {} } }))
    await leader.send(JSON.stringify({ wt: 1, t: 'f', f: 'controls', d: { all: ['rate'], by: {} } }))
    await settle()
    expect(by.c!.controls.grants()).toEqual({ all: ['rate'], by: {} })
  })

  test('a joiner is told the grants in force', async () => {
    const { hub, by } = await start(['a', 'b'])
    by.a!.controls.setGrants({ all: ['seek'], by: { b: { seek: false } } })
    await settle()
    const late = member(hub, 'c')
    const feature = late.use(controls).api
    await late.join(hub.invite)
    await settle()
    expect(feature.grants()).toEqual({ all: ['seek'], by: { b: { seek: false } } })
    expect(feature.may('seek')).toBe(true)
  })
})

describe('asks', () => {
  test('a granted follower asks the leader, which applies it; anyone else is refused by the leader itself', async () => {
    const { by } = await start(['a', 'b', 'c'])
    by.a!.controls.setGrants({ all: ['play'], by: { b: { play: false }, c: { seek: true } } })
    await settle()

    expect(await by.c!.controls.ask('seek', 42)).toBe(true)
    expect(await by.c!.controls.ask('play', 1)).toBe(true)
    // not granted: the follower does not even ask
    expect(await by.c!.controls.ask('rate', 2)).toBe(false)
    expect(await by.b!.controls.ask('play', 1)).toBe(false)
    expect(by.a!.controls.applied).toEqual([{ from: 'c', control: 'seek', value: 42 }, { from: 'c', control: 'play', value: 1 }])

    // a follower that skips its own check is still refused where it counts, with the leader's reason
    const leader = await by.b!.controls.channel.leader()
    await expect(leader.ask('play', 1)).rejects.toThrow('b may not play')
    await expect(leader.ask('fly' as Control, 1)).rejects.toThrow('b may not fly')
    expect(by.a!.controls.applied).toHaveLength(2)
    // and a member who is not the leader serves no asks at all
    await expect((await by.b!.controls.channel.peer('c')).ask('play', 1)).rejects.toThrow('ask the leader')
  })

  test('a grant taken away refuses the next ask', async () => {
    const { by } = await start(['a', 'b'])
    by.a!.controls.setGrants({ all: ['play'], by: {} })
    await settle()
    expect(await by.b!.controls.ask('play', 1)).toBe(true)
    by.a!.controls.setGrants({ all: [], by: {} })
    await settle()
    expect(by.b!.controls.may('play')).toBe(false)
    await expect((await by.b!.controls.channel.leader()).ask('play', 1)).rejects.toThrow('b may not play')
  })
})

describe('readiness', () => {
  test('followers tell the leader where they stand, and only the leader keeps it', async () => {
    const { by } = await start(['a', 'b', 'c'])
    expect(by.a!.controls.everyoneReady()).toBe(false)
    by.b!.controls.setReadiness('loading')
    by.c!.controls.setReadiness('ready')
    await settle()
    expect(by.a!.controls.statuses()).toEqual({ b: 'loading', c: 'ready' })
    expect(by.a!.controls.everyoneReady()).toBe(false)
    expect(by.c!.controls.statuses()).toEqual({})

    by.b!.controls.setReadiness('ready')
    await settle()
    expect(by.a!.controls.everyoneReady()).toBe(true)
  })

  test('a follower that leaves is no longer waited on', async () => {
    const { hub, by } = await start(['a', 'b', 'c'])
    by.b!.controls.setReadiness('ready')
    by.c!.controls.setReadiness('loading')
    await settle()
    expect(by.a!.controls.everyoneReady()).toBe(false)
    hub.disconnect('c')
    await settle()
    expect(by.a!.controls.statuses()).toEqual({ b: 'ready' })
    expect(by.a!.controls.everyoneReady()).toBe(true)
  })
})

describe('a member that leaves', () => {
  test('loses its grants, and keeps a denial for when it comes back', async () => {
    const { hub, by, features } = await start(['a', 'b', 'c', 'd'])
    const grants: Grants = { all: ['play'], by: { b: { play: false, seek: true }, c: { seek: true } } }
    by.a!.controls.setGrants(grants)
    await settle()

    hub.disconnect('c')
    await settle()
    const withoutC: Grants = { all: ['play'], by: { b: { play: false, seek: true } } }
    expect([features[0]!.grants(), features[1]!.grants(), features[3]!.grants()]).toEqual([withoutC, withoutC, withoutC])

    hub.disconnect('b')
    await settle()
    expect([features[0]!.grants(), features[3]!.grants()]).toEqual([withoutC, withoutC])

    const back = member(hub, 'b')
    const feature = back.use(controls).api
    await back.join(hub.invite)
    await settle()
    expect(feature.grants()).toEqual(withoutC)
    expect([feature.may('play'), feature.may('seek')]).toEqual([false, true])
    expect(await feature.ask('play', 1)).toBe(false)
  })
})

describe('a handoff', () => {
  test('moves the grants, the asks and the readiness to the new leader', async () => {
    const { hub, by, features } = await start(['a', 'b', 'c'])
    const grants: Grants = { all: ['play'], by: { b: { play: false }, c: { seek: true } } }
    by.a!.controls.setGrants(grants)
    by.b!.controls.setReadiness('ready')
    by.c!.controls.setReadiness('loading')
    await settle()
    expect(by.a!.controls.statuses()).toEqual({ b: 'ready', c: 'loading' })

    await by.a!.party.transferLeader('c')
    await settle()
    // the grants held through it, and the followers told the new leader where they stand without being asked
    expect(features.map(feature => feature.grants())).toEqual([grants, grants, grants])
    expect(by.c!.controls.statuses()).toEqual({ a: 'away', b: 'ready' })
    expect(by.a!.controls.statuses()).toEqual({})

    // the old leader is a follower now: it needs a grant, and its asks go to c
    expect(by.a!.controls.setGrants({ all: ['play', 'seek', 'rate'], by: {} })).toBe(false)
    expect(by.a!.controls.may('seek')).toBe(false)
    expect(await by.a!.controls.ask('play', 7)).toBe(true)
    expect(by.c!.controls.applied).toEqual([{ from: 'a', control: 'play', value: 7 }])
    expect(by.a!.controls.applied).toEqual([])
    await expect((await by.b!.controls.channel.peer('a')).ask('play', 1)).rejects.toThrow('ask the leader')

    // a broadcast the old leader still sends, by hand, is not the leader's any more
    const old = hub.simulateSilentReload('a')
    await old.send(JSON.stringify({ wt: 1, t: 'f', f: 'controls', d: { all: ['play', 'seek', 'rate'], by: {} } }))
    await settle()
    expect(by.b!.controls.grants()).toEqual(grants)

    // and the new leader hands out what it likes
    const next: Grants = { all: [], by: { b: { play: true } } }
    expect(by.c!.controls.setGrants(next)).toBe(true)
    await settle()
    expect([by.b!.controls.grants(), by.c!.controls.grants()]).toEqual([next, next])
    expect(await by.b!.controls.ask('play', 3)).toBe(true)
    expect(by.c!.controls.applied.at(-1)).toEqual({ from: 'b', control: 'play', value: 3 })
  })

  test('grants given out while the handoff was on its way are judged in the room\'s order', async () => {
    const { by, features } = await start(['a', 'b', 'c'])
    by.a!.controls.setGrants({ all: ['play'], by: {} })
    await settle()
    // both leave a before either comes back: the handoff first, then one more word from a, who no longer leads by then
    void by.a!.party.transferLeader('b')
    by.a!.controls.setGrants({ all: ['play', 'seek', 'rate'], by: {} })
    await settle()
    const inForce = { all: ['play'], by: {} }
    expect(features.map(feature => feature.grants())).toEqual([inForce, inForce, inForce])
  })

  test('the leader leaving moves it all to whoever leads next', async () => {
    const { hub, by } = await start(['a', 'b', 'c'])
    const grants: Grants = { all: ['seek'], by: { c: { seek: false } } }
    by.a!.controls.setGrants(grants)
    by.c!.controls.setReadiness('ready')
    await settle()
    await by.a!.party.transferLeader('b')
    await settle()

    hub.disconnect('b')
    await settle()
    // the lead fell back to the owner, which still holds the grants and hears from c again
    expect(by.a!.party.isLeader()).toBe(true)
    expect(by.a!.controls.grants()).toEqual(grants)
    expect(by.a!.controls.statuses()).toEqual({ c: 'ready' })
    expect(await by.c!.controls.ask('seek', 9)).toBe(false)
  })
})

describe('the end of the party', () => {
  test('clears what the feature held, and the next party starts clean with the same registration', async () => {
    const { hub, by } = await start(['a', 'b'])
    by.a!.controls.setGrants({ all: ['play'], by: {} })
    await settle()
    expect(await by.b!.controls.ask('play', 1)).toBe(true)

    await by.b!.party.leave()
    expect(by.b!.controls.grants()).toEqual(NO_GRANTS)
    expect(await by.b!.controls.ask('play', 1)).toBe(false)

    await by.b!.party.join(hub.invite)
    await settle()
    expect(by.b!.controls.grants()).toEqual({ all: ['play'], by: {} })
    expect(await by.b!.controls.ask('play', 2)).toBe(true)
    expect(by.a!.controls.applied.map(ask => ask.value)).toEqual([1, 2])
  })
})
