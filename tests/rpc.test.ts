// Calls between members over the room: a connection made only when asked for, calls both ways, the leader as
// a target that moves, and every way a connection ends without leaving a call hanging: a peer that left, one
// that reloaded unnoticed, one that never answers, a channel nobody registered, a frame too large to send.
import type { Party, RpcPeerContext } from '../src'

import { expose } from 'osra'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test'

import { isWatchTogetherError } from '../src'
import { createFakeRoomHub, framesOf, member, partyOf, settle } from './helpers/fake-room'

type Api = {
  add: (a: number, b: number) => number
  fail: () => never
  hang: () => Promise<never>
  who: () => string
}

const api = (id: string): Api => ({
  add: (a, b) => a + b,
  fail: () => { throw new Error(`${id} refused`) },
  hang: () => new Promise<never>(() => {}),
  who: () => id,
})

const rpcFrames = (hub: ReturnType<typeof createFakeRoomHub>, from?: string) => framesOf(hub, 'rpc', from)
const errFrames = (hub: ReturnType<typeof createFakeRoomHub>, from?: string) => framesOf(hub, 'rpc.err', from)
const osraTypes = (hub: ReturnType<typeof createFakeRoomHub>, from: string) =>
  rpcFrames(hub, from).map(entry => (entry.frame as { m: { type: string, remoteUuid?: string } }).m).map(m => m.type === 'announce' && !m.remoteUuid ? 'announce*' : m.type)
const code = (error: unknown) => isWatchTogetherError(error) ? error.code : error
const settled = async <T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> => {
  const [result] = await Promise.allSettled([promise])
  return result!
}
// pending, as far as every queued delivery and callback can tell
const pending = async (promise: Promise<unknown>) => {
  let done = false
  promise.then(() => { done = true }, () => { done = true })
  await settle()
  return !done
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('a connection', () => {
  test('is made on the first call and not before', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const channelA = a.rpc.channel('math', api('a'))
    b.rpc.channel('math', api('b'))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(rpcFrames(hub)).toHaveLength(0)

    const remote = await channelA.peer('b')
    expect(await remote.add(2, 3)).toBe(5)
    expect(await remote.who()).toBe('b')
    // the caller opens with one announce, the called end only answers, and neither repeats itself
    expect(osraTypes(hub, 'a').slice(0, 3)).toEqual(['announce*', 'announce', 'init'])
    expect(osraTypes(hub, 'b').slice(0, 2)).toEqual(['announce', 'init'])
    expect(errFrames(hub)).toHaveLength(0)
  })

  test('carries a thrown error back to the caller', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const channel = a.rpc.channel('math', api('a'))
    b.rpc.channel('math', api('b'))
    const remote = await channel.peer('b')
    await expect(remote.fail()).rejects.toThrow('b refused')
    // the connection outlives a call that threw
    expect(await remote.add(1, 1)).toBe(2)
  })

  test('serves calls both ways over the one handshake', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const channelA = a.rpc.channel('math', api('a'))
    const channelB = b.rpc.channel('math', api('b'))
    expect(await (await channelA.peer('b')).who()).toBe('b')
    const handshakes = osraTypes(hub, 'a').concat(osraTypes(hub, 'b')).filter(type => type.startsWith('announce') || type === 'init').length

    expect(await (await channelB.peer('a')).who()).toBe('a')
    expect(await (await channelA.peer('b')).add(4, 4)).toBe(8)
    expect(osraTypes(hub, 'a').concat(osraTypes(hub, 'b')).filter(type => type.startsWith('announce') || type === 'init')).toHaveLength(handshakes)
  })

  test('both ends calling at once still end up with one working connection each', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const channelA = a.rpc.channel('math', api('a'))
    const channelB = b.rpc.channel('math', api('b'))
    const [toB, toA] = await Promise.all([channelA.peer('b'), channelB.peer('a')])
    expect([await toB.who(), await toA.who()]).toEqual(['b', 'a'])
  })

  test('refuses a target that cannot be called', async () => {
    const hub = createFakeRoomHub()
    const [a] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const channel = a.rpc.channel('math', api('a'))
    expect(code((await settled(channel.peer('a'))as PromiseRejectedResult).reason)).toBe('self-target')
    expect(code((await settled(channel.peer('')) as PromiseRejectedResult).reason)).toBe('invalid-target')
    expect(code((await settled(channel.peer('nobody')) as PromiseRejectedResult).reason)).toBe('peer-not-found')
    expect(() => a.rpc.channel('math', api('a'))).toThrow(expect.objectContaining({ code: 'duplicate-channel' }))
    expect(rpcFrames(hub)).toHaveLength(0)

    const idle = member(hub, 'z')
    const unused = idle.rpc.channel('math', api('z'))
    expect(code((await settled(unused.peer('a')) as PromiseRejectedResult).reason)).toBe('not-active')
    expect(code((await settled(unused.peers()) as PromiseRejectedResult).reason)).toBe('not-active')
    expect(code((await settled(unused.leader()) as PromiseRejectedResult).reason)).toBe('not-active')
  })

  test('ignores a frame the room replays, and one addressed to somebody else', async () => {
    const hub = createFakeRoomHub()
    const [a, b, c] = await partyOf(hub, ['a', 'b', 'c']) as [Party, Party, Party]
    const channel = a.rpc.channel('math', api('a'))
    b.rpc.channel('math', api('b'))
    c.rpc.channel('math', api('c'))
    await channel.peer('b')
    // c heard every frame of that handshake and none was for it
    expect(rpcFrames(hub, 'c')).toHaveLength(0)

    const announce = rpcFrames(hub, 'a')[0]!
    const before = hub.wire.length
    hub.replay('c', 'a', JSON.stringify({ ...announce.frame, to: 'c' }))
    await settle()
    expect(hub.wire).toHaveLength(before)

    // the same frame live is answered, so only the replay mark held it back
    const live = hub.simulateSilentReload('a')
    await live.send(JSON.stringify({ ...announce.frame, to: 'c' }))
    await settle()
    expect(rpcFrames(hub, 'c').length).toBeGreaterThan(0)
  })
})

describe('the leader as a target', () => {
  const who = (id: string) => (context: RpcPeerContext) => ({
    served: () => ({ by: id, to: context.peerId, leader: context.isLeader, owner: context.isOwner }),
  })

  test('leader() follows a handoff, and a context reads who leads now without reconnecting', async () => {
    const hub = createFakeRoomHub()
    const [a, b, c] = await partyOf(hub, ['a', 'b', 'c']) as [Party, Party, Party]
    const channelA = a.rpc.channel('who', who('a'))
    const channelB = b.rpc.channel('who', who('b'))
    const channelC = c.rpc.channel('who', who('c'))

    expect(await (await channelB.leader()).served()).toEqual({ by: 'a', to: 'b', leader: false, owner: false })
    expect(code((await settled(channelA.leader()) as PromiseRejectedResult).reason)).toBe('self-target')
    const toA = await channelB.peer('a')
    const toB = await channelA.peer('b')
    expect(await toB.served()).toEqual({ by: 'b', to: 'a', leader: true, owner: true })

    const handshakes = () => ['a', 'b', 'c'].flatMap(id => osraTypes(hub, id)).filter(type => type.startsWith('announce') || type === 'init').length
    const before = handshakes()
    await a.transferLeader('b')
    await settle()

    // the same two proxies, over the same connection, now say b leads
    expect(await toA.served()).toEqual({ by: 'a', to: 'b', leader: true, owner: false })
    expect(await toB.served()).toEqual({ by: 'b', to: 'a', leader: false, owner: true })
    expect(handshakes()).toBe(before)

    expect(await (await channelC.leader()).served()).toMatchObject({ by: 'b', to: 'c' })
    expect(await (await channelA.leader()).served()).toMatchObject({ by: 'b', to: 'a' })
    expect(code((await settled(channelB.leader()) as PromiseRejectedResult).reason)).toBe('self-target')
  })
})

describe('every member at once', () => {
  test('peers() gives the ones that answer, and mapPeers() says what happened to each', async () => {
    const hub = createFakeRoomHub()
    const [a, b, c, d] = await partyOf(hub, ['a', 'b', 'c', 'd']) as [Party, Party, Party, Party]
    const channel = a.rpc.channel('math', api('a'))
    b.rpc.channel('math', api('b'))
    c.rpc.channel('math', { ...api('c'), who: () => { throw new Error('c is shy') } })
    d.rpc.channel('other', api('d'))

    const peers = await channel.peers()
    expect(Array.from(peers.keys()).sort()).toEqual(['b', 'c'])
    expect(await peers.get('b')!.add(1, 2)).toBe(3)

    const asked = await channel.mapPeers(async (remote, id) => `${id}:${await remote.who()}`)
    expect(Array.from(asked.keys())).toEqual(['b', 'c', 'd'])
    expect(asked.get('b')).toEqual({ status: 'fulfilled', value: 'b:b' })
    expect(asked.get('c')).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: 'c is shy' }) })
    expect(asked.get('d')).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ code: 'channel-unavailable' }) })
  })
})

describe('a channel nobody registered', () => {
  test('is refused at once, with no wait for the handshake deadline', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b'], { rpc: { handshakeTimeoutMs: 60_000 } }) as [Party, Party]
    const channel = a.rpc.channel('math', api('a'))

    // no timer advances here: the refusal is the peer's answer, not a deadline
    const result = await settled(channel.peer('b'))
    expect(code((result as PromiseRejectedResult).reason)).toBe('channel-unavailable')
    expect(errFrames(hub, 'b').map(entry => entry.frame)).toEqual([{ wt: 1, t: 'rpc.err', to: 'a', ch: 'math', code: 'no-channel' }])
    const announced = rpcFrames(hub, 'a').length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(rpcFrames(hub, 'a')).toHaveLength(announced)

    // once the peer registers it, the same channel connects
    b.rpc.channel('math', api('b'))
    expect(await (await channel.peer('b')).who()).toBe('b')
  })
})

describe('a peer that leaves', () => {
  test('rejects the calls in flight and the context says why', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const contexts: RpcPeerContext[] = []
    const channel = a.rpc.channel('math', (context: RpcPeerContext) => { contexts.push(context); return api('a') })
    b.rpc.channel('math', api('b'))
    const remote = await channel.peer('b')
    const call = remote.hang()
    expect(await pending(call)).toBe(true)
    const frames = rpcFrames(hub, 'a').length

    hub.disconnect('b')
    await settle()
    await expect(call).rejects.toThrow()
    expect(contexts).toHaveLength(1)
    expect(contexts[0]!.signal.aborted).toBe(true)
    expect(code(contexts[0]!.signal.reason)).toBe('peer-left')
    expect(code((await settled(channel.peer('b')) as PromiseRejectedResult).reason)).toBe('peer-not-found')
    await expect(remote.add(1, 1)).rejects.toThrow()
    // nothing is said to a peer that is gone, not even osra's close
    await vi.advanceTimersByTimeAsync(60_000)
    expect(rpcFrames(hub, 'a')).toHaveLength(frames)
  })

  test('rejects a handshake still open with peer-left', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const channel = a.rpc.channel('math', api('a'))
    b.rpc.channel('math', api('b'))
    hub.lose(entry => entry.frame?.t === 'rpc' && entry.from === 'b')
    const connecting = channel.peer('b')
    expect(await pending(connecting)).toBe(true)
    hub.disconnect('b')
    expect(code((await settled(connecting) as PromiseRejectedResult).reason)).toBe('peer-left')
  })

  test('the party ending rejects them too, and the channel works again in the next party', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const channel = a.rpc.channel('math', api('a'))
    b.rpc.channel('math', api('b'))
    const call = (await channel.peer('b')).hang()
    expect(await pending(call)).toBe(true)

    await a.leave()
    await expect(call).rejects.toThrow()
    expect(code((await settled(channel.peer('b')) as PromiseRejectedResult).reason)).toBe('not-active')

    // the same registrations, a new party, no channel() call in between
    await a.join(hub.invite)
    await settle()
    expect(await (await channel.peer('b')).who()).toBe('b')
  })
})

describe('a peer that reloads inside the hold, with nobody told', () => {
  const reload = async (hub: ReturnType<typeof createFakeRoomHub>, id: string, tag: string, register = true) => {
    const party = member(hub, id)
    await party.join(hub.invite)
    await settle()
    const channel = register ? party.rpc.channel('math', api(tag)) : undefined
    return { party, channel }
  }

  test('a call into the old connection is refused, and the next peer() connects to the new one', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b'], { rpc: { handshakeTimeoutMs: 60_000 } }) as [Party, Party]
    const contexts: RpcPeerContext[] = []
    const channel = a.rpc.channel('math', (context: RpcPeerContext) => { contexts.push(context); return api('a') })
    b.rpc.channel('math', api('b'))
    const stale = await channel.peer('b')
    expect(await stale.who()).toBe('b')

    await reload(hub, 'b', 'b2')
    const call = stale.who()
    // no timer advances: the reloaded peer answers that it holds no such connection
    await expect(call).rejects.toThrow()
    expect(errFrames(hub, 'b').at(-1)!.frame).toMatchObject({ t: 'rpc.err', to: 'a', ch: 'math', code: 'reset' })
    expect(code(contexts[0]!.signal.reason)).toBe('rpc-reset')

    const fresh = await channel.peer('b')
    expect(await fresh.who()).toBe('b2')
    expect(contexts).toHaveLength(2)
    expect(contexts[1]!.signal.aborted).toBe(false)
  })

  test('the reloaded peer calling first replaces the stale connection on the other end', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b'], { rpc: { handshakeTimeoutMs: 60_000 } }) as [Party, Party]
    const contexts: RpcPeerContext[] = []
    const channel = a.rpc.channel('math', (context: RpcPeerContext) => { contexts.push(context); return api('a') })
    b.rpc.channel('math', api('b'))
    const stale = await channel.peer('b')
    const inFlight = stale.hang()
    expect(await pending(inFlight)).toBe(true)

    const { channel: reloaded } = await reload(hub, 'b', 'b2')
    expect(await (await reloaded!.peer('a')).who()).toBe('a')
    // a's end noticed the new osra uuid behind the same member id
    await expect(inFlight).rejects.toThrow()
    expect(code(contexts[0]!.signal.reason)).toBe('rpc-reset')
    expect(contexts).toHaveLength(2)

    expect(await (await channel.peer('b')).who()).toBe('b2')
    expect(errFrames(hub)).toHaveLength(0)
  })

  test('a reloaded peer that has not registered the channel yet refuses, then serves once it has', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b'], { rpc: { handshakeTimeoutMs: 60_000 } }) as [Party, Party]
    const channel = a.rpc.channel('math', api('a'))
    b.rpc.channel('math', api('b'))
    const stale = await channel.peer('b')

    const { party } = await reload(hub, 'b', 'b2', false)
    await expect(stale.who()).rejects.toThrow()
    expect(errFrames(hub, 'b').at(-1)!.frame).toMatchObject({ code: 'no-channel' })

    party.rpc.channel('math', api('b2'))
    expect(await (await channel.peer('b')).who()).toBe('b2')
  })
})

describe('a handshake that stalls', () => {
  test('is given up at the deadline, and osra stops announcing', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b'], { rpc: { handshakeTimeoutMs: 3_000 } }) as [Party, Party]
    const channel = a.rpc.channel('math', api('a'))
    b.rpc.channel('math', api('b'))
    const undrop = hub.lose(entry => entry.frame?.t === 'rpc' && entry.from === 'b')

    const connecting = channel.peer('b')
    const result = settled(connecting)
    await vi.advanceTimersByTimeAsync(2_900)
    expect(await pending(connecting)).toBe(true)
    // one announce a second at most, whatever osra's own schedule is
    expect(osraTypes(hub, 'a')).toEqual(['announce*', 'announce*', 'announce*'])

    await vi.advanceTimersByTimeAsync(200)
    expect(code((await result as PromiseRejectedResult).reason)).toBe('rpc-timeout')
    const announced = rpcFrames(hub, 'a').length
    const answered = rpcFrames(hub, 'b').length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(rpcFrames(hub, 'a')).toHaveLength(announced)
    // the called end gave up on its half too
    expect(rpcFrames(hub, 'b')).toHaveLength(answered)

    undrop()
    expect(await (await channel.peer('b')).who()).toBe('b')
  })

  test("a call's own timeout and signal end the wait, not the connection", async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b'], { rpc: { handshakeTimeoutMs: 30_000 } }) as [Party, Party]
    const channel = a.rpc.channel('math', api('a'))
    b.rpc.channel('math', api('b'))
    const undrop = hub.lose(entry => entry.frame?.t === 'rpc' && entry.from === 'b')

    const impatient = settled(channel.peer('b', { timeoutMs: 500 }))
    const controller = new AbortController()
    const cancelled = settled(channel.peer('b', { signal: controller.signal }))
    const patient = channel.peer('b')
    await vi.advanceTimersByTimeAsync(500)
    expect(code((await impatient as PromiseRejectedResult).reason)).toBe('rpc-timeout')
    controller.abort(new Error('never mind'))
    expect(((await cancelled as PromiseRejectedResult).reason as Error).message).toBe('never mind')
    expect(await pending(patient)).toBe(true)

    // the connection was never given up: once the peer's frames get through, the same handshake completes
    undrop()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await (await patient).who()).toBe('b')
    const already = new AbortController()
    already.abort(new Error('too late'))
    expect(((await settled(channel.peer('b', { signal: already.signal })) as PromiseRejectedResult).reason as Error).message).toBe('too late')
  })
})

describe('what a call can carry', () => {
  test('dates, maps, bytes, callbacks and async iterables cross the JSON room', async () => {
    type Rich = {
      echo: <T>(value: T) => T
      nextDay: (date: Date) => Date
      invert: (map: Map<string, number>) => Map<number, string>
      reverse: (bytes: Uint8Array) => Uint8Array
      twice: (fn: (value: number) => number | Promise<number>) => Promise<number>
      count: (to: number) => AsyncIterable<number>
    }
    const rich: Rich = {
      echo: value => value,
      nextDay: date => new Date(date.getTime() + 86_400_000),
      invert: map => new Map(Array.from(map, ([key, value]) => [value, key])),
      reverse: bytes => bytes.slice().reverse(),
      twice: async fn => await fn(await fn(3)),
      count: async function* (to) { for (let index = 1; index <= to; index++) yield index },
    }
    // all at once, which is more than a room takes from one member
    const hub = createFakeRoomHub({ limited: false })
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const channel = a.rpc.channel<Rich>('rich', rich)
    b.rpc.channel<Rich>('rich', rich)
    const remote = await channel.peer('b')

    const day = await remote.nextDay(new Date('2026-11-28T00:00:00.000Z'))
    expect(day).toBeInstanceOf(Date)
    expect(day.toISOString()).toBe('2026-11-29T00:00:00.000Z')

    const inverted = await remote.invert(new Map([['one', 1], ['two', 2]]))
    expect(inverted).toBeInstanceOf(Map)
    expect(Array.from(inverted)).toEqual([[1, 'one'], [2, 'two']])

    const bytes = await remote.reverse(new Uint8Array([1, 2, 3, 250]))
    expect(bytes).toBeInstanceOf(Uint8Array)
    expect(Array.from(bytes)).toEqual([250, 3, 2, 1])

    // the callback runs here, called from there, twice
    const seen: number[] = []
    expect(await remote.twice(value => { seen.push(value); return value * 10 })).toBe(300)
    expect(seen).toEqual([3, 30])

    const counted: number[] = []
    for await (const value of await remote.count(4)) counted.push(value)
    expect(counted).toEqual([1, 2, 3, 4])

    expect(await remote.echo({ nested: [1, 'two', null, { three: true }] })).toEqual({ nested: [1, 'two', null, { three: true }] })
    // every one of those went over the room as JSON text
    expect(rpcFrames(hub).every(entry => typeof entry.text === 'string' && entry.frame !== undefined)).toBe(true)
  })
})

describe('a raw transport', () => {
  test('carries an osra expose() made by the app itself', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const toB = a.rpc.createTransport('b', 'raw')
    const toA = b.rpc.createTransport('a', 'raw')
    const fromB = expose<{ hello: (name: string) => string }>({ hello: (name: string) => `a says hello ${name}` }, { transport: toB, unregisterSignal: toB.signal })
    const fromA = expose<{ hello: (name: string) => string }>({ hello: (name: string) => `b says hello ${name}` }, { transport: toA, unregisterSignal: toA.signal })

    expect(await (await fromB).hello('a')).toBe('b says hello a')
    expect(await (await fromA).hello('b')).toBe('a says hello b')
    expect(() => a.rpc.createTransport('b', 'raw')).toThrow(expect.objectContaining({ code: 'duplicate-channel' }))
    expect(() => a.rpc.channel('raw', {})).toThrow(expect.objectContaining({ code: 'duplicate-channel' }))
    expect(() => a.rpc.createTransport('a', 'raw')).toThrow(expect.objectContaining({ code: 'self-target' }))

    hub.disconnect('b')
    await settle()
    expect(toB.signal.aborted).toBe(true)
    expect(code(toB.signal.reason)).toBe('peer-left')
    // the name is free again once the transport ended
    expect(() => a.rpc.channel('raw', {})).not.toThrow()
  })

  test('toward a peer with nothing on that channel, aborts channel-unavailable', async () => {
    const hub = createFakeRoomHub()
    const [a] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const transport = a.rpc.createTransport('b', 'raw')
    const remote = expose({}, { transport, unregisterSignal: transport.signal })
    const result = await settled(remote)
    expect(code((result as PromiseRejectedResult).reason)).toBe('channel-unavailable')
    expect(transport.signal.aborted).toBe(true)
  })

  test('dispose and the party ending both abort it', async () => {
    const hub = createFakeRoomHub()
    const [a] = await partyOf(hub, ['a', 'b', 'c']) as [Party, Party, Party]
    const first = a.rpc.createTransport('b', 'raw')
    const second = a.rpc.createTransport('c', 'raw')
    first.dispose()
    expect(code(first.signal.reason)).toBe('rpc-reset')
    await a.leave()
    expect(code(second.signal.reason)).toBe('not-active')
  })
})

describe('a frame too large for the room', () => {
  type Big = { echo: (text: string) => string, big: (size: number) => string, small: () => string }
  const big: Big = { echo: text => text, big: size => 'x'.repeat(size), small: () => 'ok' }
  // a room message of 4,096 leaves 2,949 bytes of frame under the library's 0.72 cap
  const CAP = Math.floor(4_096 * 0.72)
  const largest = (hub: ReturnType<typeof createFakeRoomHub>) => Math.max(...hub.wire.map(entry => new TextEncoder().encode(entry.text).length))

  const start = async () => {
    const hub = createFakeRoomHub({ maxMessageBytes: 4_096 })
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const contexts: Record<string, RpcPeerContext[]> = { a: [], b: [] }
    const channel = a.rpc.channel<Big>('big', (context: RpcPeerContext) => { contexts.a!.push(context); return big })
    b.rpc.channel<Big>('big', (context: RpcPeerContext) => { contexts.b!.push(context); return big })
    return { hub, channel, contexts }
  }

  test('an argument over the cap is never sent: the call rejects and the connection says why', async () => {
    const { hub, channel, contexts } = await start()
    const remote = await channel.peer('b')
    expect(await remote.echo('x'.repeat(1_000))).toHaveLength(1_000)

    await expect(remote.echo('x'.repeat(5_000))).rejects.toThrow()
    await settle()
    expect(largest(hub)).toBeLessThanOrEqual(CAP)
    expect(code(contexts.a![0]!.signal.reason)).toBe('message-too-large')
    // the other end was told the connection is over, and a new one works
    expect(contexts.b![0]!.signal.aborted).toBe(true)
    expect(await (await channel.peer('b')).small()).toBe('ok')
  })

  test('the cap counts bytes, not characters', async () => {
    const { hub, channel, contexts } = await start()
    const remote = await channel.peer('b')
    // 1,600 characters of 2 bytes each: under the cap by length, over it once encoded
    await expect(remote.echo('é'.repeat(1_600))).rejects.toThrow()
    expect(code(contexts.a![0]!.signal.reason)).toBe('message-too-large')
    expect(largest(hub)).toBeLessThanOrEqual(CAP)
  })

  test('a result over the cap rejects the caller instead of leaving it waiting', async () => {
    const { hub, channel, contexts } = await start()
    const remote = await channel.peer('b')
    await expect(remote.big(5_000)).rejects.toThrow()
    await settle()
    expect(largest(hub)).toBeLessThanOrEqual(CAP)
    expect(code(contexts.b![0]!.signal.reason)).toBe('message-too-large')
    expect(contexts.a![0]!.signal.aborted).toBe(true)
    expect(await (await channel.peer('b')).small()).toBe('ok')
  })

  test('a frame the room itself refuses ends the connection the same way, with the room\'s own error', async () => {
    const { hub, channel, contexts } = await start()
    const remote = await channel.peer('b')
    hub.refuse(from => from === 'a')
    await expect(remote.echo('fine')).rejects.toThrow()
    expect(contexts.a![0]!.signal.reason).toMatchObject({ code: 'rate-limited' })
    expect(contexts.a![0]!.signal.aborted).toBe(true)
  })
})

describe('ending a connection by hand', () => {
  test('disconnect() ends one peer, dispose() ends them all and frees the name', async () => {
    const hub = createFakeRoomHub()
    const [a, b, c] = await partyOf(hub, ['a', 'b', 'c']) as [Party, Party, Party]
    const contexts: RpcPeerContext[] = []
    const channel = a.rpc.channel('math', api('a'))
    b.rpc.channel('math', (context: RpcPeerContext) => { contexts.push(context); return api('b') })
    c.rpc.channel('math', api('c'))
    const toB = await channel.peer('b')
    const toC = await channel.peer('c')
    const call = toB.hang()

    channel.disconnect('b')
    await expect(call).rejects.toThrow()
    await settle()
    // b was told, so its end is over as well
    expect(code(contexts[0]!.signal.reason)).toBe('rpc-reset')
    expect(await toC.who()).toBe('c')
    expect(await (await channel.peer('b')).who()).toBe('b')

    channel.dispose()
    await expect(toC.who()).rejects.toThrow()
    expect(code((await settled(channel.peer('c')) as PromiseRejectedResult).reason)).toBe('channel-unavailable')
    expect(() => a.rpc.channel('math', api('a'))).not.toThrow()
  })
})
