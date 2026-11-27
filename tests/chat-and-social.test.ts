// What sits on top of the room for the people in it: features (chat is one, built the way an app builds its
// own), names and verified identities, who may put whom out, and the party a tab comes back to after a reload.
import type { FeatureMessageMeta, Party, RoomsApi, SocialParticipant, SocialPresence, SocialRoomBinding } from '../src'

import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test'

import { CHAT_MAX_CHARS, chatFeature, chatText, createParty, defineFeature } from '../src'
import { createFakeRoomHub, framesOf, member, memoryStorage, partyOf, settle } from './helpers/fake-room'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('chat, a feature like any other', () => {
  test('every member sees a line once, its own included, in the room\'s order', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const chatA = a.use(chatFeature()).api
    const chatB = b.use(chatFeature()).api
    const heard = vi.fn()
    chatB.subscribe(heard)

    expect(chatA.send('  hello  ')).toBe(true)
    expect(chatB.send('hi')).toBe(true)
    await settle()
    const [first, second] = framesOf(hub, 'f').map(entry => entry.seq)
    expect(chatA.lines()).toEqual([
      { seq: first, from: 'a', text: 'hello', at: expect.any(Number), self: true },
      { seq: second, from: 'b', text: 'hi', at: expect.any(Number), self: false },
    ])
    expect(chatB.lines().map(line => [line.text, line.self])).toEqual([['hello', false], ['hi', true]])
    expect(heard).toHaveBeenCalledTimes(2)
    expect(framesOf(hub, 'f')[0]!.frame).toEqual({ wt: 1, t: 'f', f: 'chat', d: 'hello' })
  })

  test('a line is bounded, an empty one is not sent, and anything that is not text is dropped', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const chatA = a.use(chatFeature()).api
    const chatB = b.use(chatFeature({ maxChars: 5 })).api
    expect(chatText('   ')).toBeUndefined()
    expect(chatText(`  ${'x'.repeat(CHAT_MAX_CHARS + 50)}  `)).toHaveLength(CHAT_MAX_CHARS)
    expect(chatText('abcdef', 3)).toBe('abc')

    expect(chatA.send('   ')).toBe(false)
    expect(chatA.send('a long line')).toBe(true)
    const raw = hub.simulateSilentReload('a')
    await raw.send(JSON.stringify({ wt: 1, t: 'f', f: 'chat', d: { not: 'text' } }))
    await raw.send(JSON.stringify({ wt: 1, t: 'f', f: 'chat', d: '   ' }))
    await settle()
    // b cuts what it shows to its own bound, whatever the sender's was
    expect(chatB.lines().map(line => line.text)).toEqual(['a lon'])
  })

  test('keeps the newest lines only, and none once the party ends', async () => {
    const hub = createFakeRoomHub()
    const [a] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const chat = a.use(chatFeature({ keep: 3 })).api
    for (const text of ['1', '2', '3', '4', '5']) chat.send(text)
    await settle()
    expect(chat.lines().map(line => line.text)).toEqual(['3', '4', '5'])

    const heard = vi.fn()
    chat.subscribe(heard)
    await a.leave()
    expect(chat.lines()).toEqual([])
    expect(heard).toHaveBeenCalledTimes(1)
    expect(chat.send('into the void')).toBe(false)
  })

  test('a line shows what its sender is called now, and keeps the name once they are gone', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const chat = a.use(chatFeature()).api
    b.use(chatFeature()).api.send('before any name')
    await settle()
    expect(chat.lines()[0]).not.toHaveProperty('name')

    b.setName('  Sam   the  second ')
    await settle()
    expect(chat.lines()[0]!.name).toBe('Sam the second')
    b.setName('Samantha')
    await settle()
    expect(chat.lines()[0]!.name).toBe('Samantha')

    hub.disconnect('b')
    await settle()
    expect(a.nameOf('b')).toBeUndefined()
    // the line was taken when no name was known, so it has none to fall back on
    expect(chat.lines()[0]!.name).toBeUndefined()
  })

  test('a line taken under a name keeps it after the sender left', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const chat = a.use(chatFeature()).api
    b.setName('Sam')
    await settle()
    b.use(chatFeature()).api.send('hello')
    await settle()
    hub.disconnect('b')
    await settle()
    expect(chat.lines().map(line => [line.name, line.text])).toEqual([['Sam', 'hello']])
  })
})

describe('a feature', () => {
  const recorder = (name = 'probe') => defineFeature(name, context => {
    const heard: [unknown, FeatureMessageMeta][] = []
    const log: string[] = []
    context.onMessage((payload, meta) => heard.push([payload, meta]))
    context.onActive(() => log.push('active'))
    context.onEnd(reason => log.push(`end:${reason}`))
    context.onLeaderChange(change => log.push(`leader:${change.leaderId}:${change.reason}`))
    context.onMemberJoin(id => log.push(`join:${id}`))
    context.onMemberLeave(id => log.push(`leave:${id}`))
    return { heard, log, context }
  })

  test('is told of the party it lives through, and stays for the next one', async () => {
    const hub = createFakeRoomHub()
    const a = member(hub, 'a')
    const { api: probe } = a.use(recorder())
    expect(probe.context.send('too early')).toBe(false)

    await a.create()
    const b = member(hub, 'b')
    await b.join(hub.invite)
    await settle()
    await a.transferLeader('b')
    await settle()
    hub.disconnect('b')
    await settle()
    await a.leave()
    expect(probe.log).toEqual(['active', 'leader:a:init', 'join:b', 'leader:b:handoff', 'leader:a:fallback', 'leave:b', 'end:left'])

    probe.log.length = 0
    await a.create()
    expect(probe.context.send({ again: true })).toBe(true)
    await settle()
    expect(probe.log).toEqual(['active', 'leader:a:init'])
    expect(probe.heard.at(-1)).toEqual([{ again: true }, { from: 'a', self: true, replayed: false, seq: expect.any(Number), at: expect.any(Number) }])
  })

  test('used while a party is active, is told so once setup is done', async () => {
    const hub = createFakeRoomHub()
    const [a] = await partyOf(hub, ['a']) as [Party]
    const order: string[] = []
    a.use(defineFeature('late', ({ onActive, party }) => {
      onActive(() => order.push(`active:${ready}:${party.getState().status}`))
      const ready = 'ready'
      order.push('setup')
      return ready
    }))
    expect(order).toEqual(['setup', 'active:ready:active'])
  })

  test('hears only what its listener asked for', async () => {
    const hub = createFakeRoomHub()
    const [a, b, c] = await partyOf(hub, ['a', 'b', 'c']) as [Party, Party, Party]
    const feature = defineFeature('probe', ({ send, onMessage }) => {
      const all: unknown[] = [], fromLeader: unknown[] = [], fromOthers: unknown[] = [], live: unknown[] = []
      onMessage(payload => all.push(payload))
      onMessage(payload => fromLeader.push(payload), { leaderOnly: true })
      onMessage(payload => fromOthers.push(payload), { ignoreSelf: true })
      onMessage(payload => live.push(payload), { ignoreReplayed: true })
      return { send, all, fromLeader, fromOthers, live }
    })
    const probeA = a.use(feature).api
    const probeB = b.use(feature).api
    const probeC = c.use(feature).api

    probeA.send('from a')
    probeB.send('from b')
    await settle()
    expect(probeC.all).toEqual(['from a', 'from b'])
    expect(probeC.fromLeader).toEqual(['from a'])
    expect(probeB.fromOthers).toEqual(['from a'])

    // the lead moves, and what counts as the leader's moves with it, in the room's order
    await a.transferLeader('b')
    probeA.send('a, after handing over')
    probeB.send('b, leading')
    await settle()
    expect(probeC.fromLeader).toEqual(['from a', 'b, leading'])

    hub.replay('c', 'b', JSON.stringify({ wt: 1, t: 'f', f: 'probe', d: 'history' }))
    await settle()
    expect(probeC.all.at(-1)).toBe('history')
    expect(probeC.live).not.toContain('history')
    expect(probeC.live).toHaveLength(4)
  })

  test('a broadcast that does not fit the room is refused without a word on the wire', async () => {
    const hub = createFakeRoomHub({ maxMessageBytes: 4_096 })
    const [a] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const { send } = a.use(defineFeature('probe', context => context)).api
    const before = hub.wire.length
    expect(send('x'.repeat(5_000))).toBe(false)
    expect(send('é'.repeat(1_600))).toBe(false)
    const cyclic: { self?: unknown } = {}
    cyclic.self = cyclic
    expect(send(cyclic)).toBe(false)
    expect(hub.wire).toHaveLength(before)
    expect(send('x'.repeat(2_000))).toBe(true)
  })

  test('a broadcast the room refuses is dropped quietly', async () => {
    const hub = createFakeRoomHub()
    const [a] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const { send } = a.use(defineFeature('probe', context => context)).api
    hub.refuse(from => from === 'a')
    expect(send('too fast')).toBe(true)
    await settle()
    expect(a.getState().status).toBe('active')
  })

  test('takes a name once, and gives it back with everything it registered when disposed', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const handle = a.use(recorder())
    expect(() => a.use(recorder())).toThrow(expect.objectContaining({ name: 'WatchTogetherError', code: 'duplicate-feature' }))
    expect(() => a.use(defineFeature('', () => 1))).toThrow(TypeError)
    const channel = handle.api.context.rpc({ ping: () => 'pong' })
    const side = handle.api.context.rpc({ ping: () => 'side' }, { channel: 'side' })
    expect([channel.name, side.name]).toEqual(['f:probe', 'f:probe:side'])
    b.rpc.channel('f:probe', { ping: () => 'b' })
    expect(await (await channel.peer('b')).ping()).toBe('b')

    handle.dispose()
    b.use(recorder()).api.context.send('after dispose')
    await settle()
    expect(handle.api.heard).toEqual([])
    await expect(channel.peer('b')).rejects.toMatchObject({ code: 'channel-unavailable' })
    // the name and both channel names are free again
    const again = a.use(recorder())
    expect(again.api.context.rpc({}, { channel: 'side' }).name).toBe('f:probe:side')
    expect(again.api.context.rpc({}).name).toBe('f:probe')
  })

  test('a setup that throws leaves nothing behind', async () => {
    const [a] = await partyOf(createFakeRoomHub(), ['a']) as [Party]
    expect(() => a.use(defineFeature('broken', ({ onMessage }) => { onMessage(() => {}); throw new Error('no') }))).toThrow('no')
    expect(() => a.use(defineFeature('broken', () => 'fine'))).not.toThrow()
  })
})

describe('names', () => {
  test('a name is said on joining, to a joiner, on a beat, and kept in storage', async () => {
    const hub = createFakeRoomHub()
    const storage = memoryStorage()
    const a = member(hub, 'a', { storage, nameKey: 'my-app:name' })
    a.setName('  Ana  ')
    expect(a.name()).toBe('Ana')
    expect(storage.values.get('my-app:name')).toBe('Ana')

    await a.create()
    const b = member(hub, 'b')
    const changed = vi.fn()
    b.onPresence(changed)
    await b.join(hub.invite)
    await settle()
    expect(b.nameOf('a')).toBe('Ana')
    expect(changed).toHaveBeenCalled()
    expect(b.roster()).toEqual([
      { id: 'a', name: 'Ana', owner: true, leader: true, self: false },
      { id: 'b', owner: false, leader: false, self: true },
    ])

    // a member that reloaded unnoticed heard no introductions, so each is said again in time
    const said = framesOf(hub, 'name', 'a').length
    await vi.advanceTimersByTimeAsync(30_000)
    expect(framesOf(hub, 'name', 'a')).toHaveLength(said + 1)

    a.setName(undefined)
    expect(storage.values.has('my-app:name')).toBe(false)
    expect(a.nameOf('a')).toBeUndefined()
    // the next tab of this storage starts with the name it was left with
    storage.values.set('my-app:name', 'Ana Maria')
    expect(member(hub, 'a2', { storage, nameKey: 'my-app:name' }).name()).toBe('Ana Maria')
  })

  test('a name on the wire is one bounded line', async () => {
    const hub = createFakeRoomHub()
    const [a] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const raw = hub.simulateSilentReload('b')
    await raw.send(JSON.stringify({ wt: 1, t: 'name', name: `  Sam\n\n the   ${'x'.repeat(60)}` }))
    await settle()
    expect(a.nameOf('b')).toBe(`Sam the ${'x'.repeat(24)}`)
    await raw.send(JSON.stringify({ wt: 1, t: 'name', name: '   ' }))
    await raw.send(JSON.stringify({ wt: 1, t: 'name', name: 7 }))
    await settle()
    expect(a.nameOf('b')).toBe(`Sam the ${'x'.repeat(24)}`)
  })
})

describe('@banou/social presence', () => {
  const participant = (memberId: string, status: SocialParticipant['status'], identity: Partial<NonNullable<SocialParticipant['identity']>> | null): SocialParticipant => ({
    memberId, status, self: false,
    identity: identity && { handle: 'h', name: '', displayName: '', avatar: null, ...identity },
  })

  const fakeSocial = (availability?: string) => {
    const people = new Map<string, SocialParticipant>()
    const listeners = new Set<() => void>()
    const calls: string[] = []
    let binding: SocialRoomBinding | undefined
    const { promise: gate, resolve: open } = Promise.withResolvers<void>()
    const presence: SocialPresence = {
      of: id => people.get(id) ?? participant(id, 'silent', null),
      on: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      ingest: (from, frame, _at, seq) => { calls.push(`ingest:${from}:${frame}:${typeof seq}`); return true },
      memberJoined: id => { calls.push(`joined:${id}`) },
      memberLeft: id => { calls.push(`left:${id}`) },
      detach: async () => { calls.push('detach') },
    }
    return {
      api: {
        attach: async (given: SocialRoomBinding) => { binding = given; await gate; calls.push('attach'); return presence },
        ...availability ? { available: async () => availability } : {},
      },
      open,
      calls,
      binding: () => binding!,
      set: (id: string, value: SocialParticipant) => { people.set(id, value); for (const listener of Array.from(listeners)) listener() },
    }
  }

  test('frames and members seen before presence attached are handed over when it does', async () => {
    const hub = createFakeRoomHub()
    const social = fakeSocial()
    const [, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    const c = member(hub, 'c', { social: social.api })
    await c.join(hub.invite)
    await settle()
    expect(social.binding()).toMatchObject({ roomId: 'https://app.example/room-1', selfMemberId: 'c' })

    // attach is still pending: a frame arrives, d joins and b leaves
    const raw = hub.simulateSilentReload('a')
    await raw.send(JSON.stringify({ wt: 1, t: 'social', p: 'hello-from-a' }))
    await (await hub.rooms('d').join(hub.invite)).send(JSON.stringify({ wt: 1, t: 'social', p: 'hello-from-d' }))
    await b.leave()
    await settle()
    expect(social.calls).toEqual([])

    social.open()
    await settle()
    expect(social.calls).toEqual(['attach', 'joined:a', 'joined:d', 'ingest:a:hello-from-a:number', 'ingest:d:hello-from-d:number'])
    // there are peers, so they are asked who they are once, rather than waited on
    expect(framesOf(hub, 'social', 'c').map(entry => entry.frame?.p)).toEqual(['{"t":"social.whois","v":1}'])

    await raw.send(JSON.stringify({ wt: 1, t: 'social', p: 'live' }))
    hub.disconnect('d')
    await settle()
    expect(social.calls.slice(5)).toEqual(['ingest:a:live:number', 'left:d'])
  })

  test('its own whois is not fed back to it, its other frames are, and what social sends goes out as social frames', async () => {
    const hub = createFakeRoomHub()
    const social = fakeSocial()
    social.open()
    await partyOf(hub, ['a'])
    const b = member(hub, 'b', { social: social.api })
    await b.join(hub.invite)
    await settle()
    expect(framesOf(hub, 'social', 'b')).toHaveLength(1)
    expect(social.calls.filter(call => call.startsWith('ingest'))).toEqual([])

    await social.binding().send('announce-b')
    await settle()
    expect(framesOf(hub, 'social', 'b').at(-1)!.frame).toEqual({ wt: 1, t: 'social', p: 'announce-b' })
    expect(social.calls.filter(call => call.startsWith('ingest'))).toEqual(['ingest:b:announce-b:number'])
  })

  test('alone, nobody is asked; a replayed frame is not presence; leaving detaches', async () => {
    const hub = createFakeRoomHub()
    const social = fakeSocial('ready')
    social.open()
    const a = member(hub, 'a', { social: social.api })
    await a.create()
    await settle()
    expect(social.calls).toEqual(['attach'])
    expect(framesOf(hub, 'social')).toHaveLength(0)

    hub.replay('a', 'a', JSON.stringify({ wt: 1, t: 'social', p: 'old' }))
    await settle()
    expect(social.calls).toEqual(['attach'])

    await a.leave()
    expect(social.calls).toEqual(['attach', 'detach'])
    // what social still tries to send after the party is over goes nowhere
    await social.binding().send('late')
    expect(framesOf(hub, 'social')).toHaveLength(0)
  })

  test.for(['unavailable', 'outdated', 'app-not-connected'])('is skipped while social answers %s', async (availability) => {
    const hub = createFakeRoomHub()
    const social = fakeSocial(availability)
    social.open()
    const a = member(hub, 'a', { social: social.api })
    await a.create()
    await settle()
    expect(social.calls).toEqual([])
    expect(a.identityOf('a')).toBeUndefined()
  })

  test('a party left before presence attached detaches it at once', async () => {
    const hub = createFakeRoomHub()
    const social = fakeSocial()
    const a = member(hub, 'a', { social: social.api })
    await a.create()
    await a.leave()
    social.open()
    await settle()
    expect(social.calls).toEqual(['attach', 'detach'])
  })

  test('a name resolves friend nickname, then verified display name, then verified name, then what they said', async () => {
    const hub = createFakeRoomHub()
    const social = fakeSocial()
    social.open()
    const [a] = await partyOf(hub, ['a']) as [Party]
    a.setName('Self-declared')
    const b = member(hub, 'b', { social: social.api })
    const changed = vi.fn()
    b.onPresence(changed)
    await b.join(hub.invite)
    await settle()
    expect(b.nameOf('a')).toBe('Self-declared')
    expect(b.identityOf('a')).toBeUndefined()

    // unverified, nothing it claims is shown
    social.set('a', participant('a', 'unverified', null))
    expect(b.nameOf('a')).toBe('Self-declared')

    changed.mockClear()
    social.set('a', participant('a', 'verified', { name: 'ana', displayName: '  ' }))
    expect(changed).toHaveBeenCalledTimes(1)
    expect(b.nameOf('a')).toBe('ana')
    social.set('a', participant('a', 'verified', { name: 'ana', displayName: ' Ana B. ', nickname: 'Annie' }))
    // a nickname is the viewer's own for a friend, and this is not one yet
    expect(b.nameOf('a')).toBe('Ana B.')
    social.set('a', participant('a', 'friend', { name: 'ana', displayName: 'Ana B.', nickname: ' Annie ' }))
    expect(b.nameOf('a')).toBe('Annie')
    social.set('a', participant('a', 'friend', { name: 'ana', displayName: 'Ana B.', nickname: '  ' }))
    expect(b.nameOf('a')).toBe('Ana B.')

    expect(b.identityOf('a')).toMatchObject({ memberId: 'a', status: 'friend' })
    expect(b.roster()[0]).toMatchObject({ id: 'a', name: 'Ana B.', identity: { status: 'friend' } })
  })
})

describe('putting a member out', () => {
  test('the owner kicks and bans, and nobody else does without the room\'s permission', async () => {
    const hub = createFakeRoomHub()
    const [a, b, c, d] = await partyOf(hub, ['a', 'b', 'c', 'd']) as [Party, Party, Party, Party]
    await expect(b.kick('c')).rejects.toMatchObject({ code: 'not-authorized' })
    await expect(b.ban('c')).rejects.toMatchObject({ code: 'not-authorized' })
    await expect(a.kick('a')).rejects.toMatchObject({ code: 'invalid-target' })
    await expect(a.kick('nobody')).rejects.toMatchObject({ code: 'peer-not-found' })
    await expect(member(hub, 'z').kick('a')).rejects.toMatchObject({ code: 'not-active' })
    expect(hub.memberIds()).toEqual(['a', 'b', 'c', 'd'])

    await a.kick('c')
    await settle()
    expect(c.getState()).toEqual({ status: 'ended', reason: 'removed' })
    expect(a.getState()).toMatchObject({ members: ['a', 'b', 'd'] })

    hub.grant('b', 'block')
    await expect(b.kick('d')).rejects.toMatchObject({ code: 'not-authorized' })
    await expect(b.ban('a')).rejects.toMatchObject({ code: 'invalid-target' })
    await b.ban('d')
    await settle()
    expect(d.getState()).toEqual({ status: 'ended', reason: 'blocked' })
    await d.join(hub.invite)
    expect(d.getState()).toEqual({ status: 'failed', code: 'blocked' })
    d.dismiss()
    expect(d.getState()).toEqual({ status: 'idle' })
  })
})

describe('the party a tab comes back to', () => {
  test('the invite is kept while the party lasts, and resume() rejoins it after a reload', async () => {
    const hub = createFakeRoomHub()
    const storage = memoryStorage()
    await partyOf(hub, ['a'])
    const b = member(hub, 'b', { storage })
    await b.resume()
    expect(b.getState()).toEqual({ status: 'idle' })

    await b.join(hub.invite)
    expect(storage.values.get('watch-together:invite')).toBe(hub.invite)
    expect(b.invite()).toBe(hub.invite)

    // the reload: a new party over the same storage, and the room still holds the seat
    const reloaded = member(hub, 'b', { storage })
    const states: string[] = []
    reloaded.subscribe(state => states.push(state.status))
    await reloaded.resume()
    expect(states).toEqual(['joining', 'active'])
    expect(reloaded.getState()).toMatchObject({ status: 'active', self: 'b', members: ['a', 'b'] })

    await reloaded.leave()
    expect(storage.values.has('watch-together:invite')).toBe(false)
    expect(reloaded.invite()).toBeUndefined()
    const after = member(hub, 'b', { storage })
    await after.resume()
    expect(after.getState()).toEqual({ status: 'idle' })
  })

  test('a party that ended while the tab was closed resumes to nothing, quietly', async () => {
    const hub = createFakeRoomHub()
    const storage = memoryStorage({ 'my-app:invite': 'not-an-invite-any-more' })
    const a = member(hub, 'a', { storage, sessionKey: 'my-app:invite' })
    const states: string[] = []
    a.subscribe(state => states.push(state.status))
    await a.resume()
    expect(states).toEqual(['joining', 'idle'])
    expect(storage.values.has('my-app:invite')).toBe(false)
  })

  test('the room closing forgets the invite and says why', async () => {
    const hub = createFakeRoomHub()
    const storage = memoryStorage()
    const [, b] = await partyOf(hub, ['a', 'b'], { storage }) as [Party, Party]
    hub.close('b', 'unavailable')
    await settle()
    expect(b.getState()).toEqual({ status: 'ended', reason: 'unavailable' })
    expect(storage.values.has('watch-together:invite')).toBe(false)

    await b.join(hub.invite)
    hub.close('b', 'a-reason-from-a-newer-room')
    await settle()
    expect(b.getState()).toEqual({ status: 'ended', reason: 'ended' })
  })

  test('sessionStorage is used when there is one, and storage: null uses none', async () => {
    const session = memoryStorage()
    vi.stubGlobal('sessionStorage', session)
    const hub = createFakeRoomHub()
    const a = createParty({ rooms: hub.rooms('a') })
    await a.create()
    expect(session.values.get('watch-together:invite')).toBe(hub.invite)

    const b = createParty({ rooms: hub.rooms('b'), storage: null })
    b.setName('Bo')
    await b.join(hub.invite)
    expect(Array.from(session.values.keys())).toEqual(['watch-together:invite'])
  })

  test('a storage that throws costs the memory and nothing else', async () => {
    const hub = createFakeRoomHub()
    const refuse = () => { throw new Error('denied') }
    const a = member(hub, 'a', { storage: { getItem: refuse, setItem: refuse, removeItem: refuse } })
    a.setName('Ana')
    await a.create()
    expect(a.getState().status).toBe('active')
    await a.resume()
    await a.leave()
    expect(a.getState()).toEqual({ status: 'ended', reason: 'left' })
  })
})

describe('opening a party', () => {
  const gated = (api: RoomsApi) => {
    const gates: (() => void)[] = []
    const wait = () => new Promise<void>(resolve => { gates.push(resolve) })
    return {
      api: { create: async () => { await wait(); return api.create() }, join: async (invite: string) => { await wait(); return api.join(invite) } },
      release: () => gates.shift()!(),
    }
  }

  test('rooms may be a loader, called when a party is opened', async () => {
    const hub = createFakeRoomHub()
    const load = vi.fn(async () => hub.rooms('a'))
    const a = createParty({ rooms: load, storage: null })
    expect(load).not.toHaveBeenCalled()
    await a.create()
    expect(a.getState().status).toBe('active')
    expect(load).toHaveBeenCalledTimes(1)
  })

  test('a join that fails says the room\'s code, and anything else is unknown', async () => {
    const hub = createFakeRoomHub()
    const a = member(hub, 'a')
    await a.join('wrong')
    expect(a.getState()).toEqual({ status: 'failed', code: 'not-found' })

    const broken = createParty({ rooms: async () => { throw new Error('no network') }, storage: null })
    await broken.create()
    expect(broken.getState()).toEqual({ status: 'failed', code: 'unknown' })
  })

  test('opening another party leaves the one before it', async () => {
    const first = createFakeRoomHub()
    const second = createFakeRoomHub()
    const rooms = { create: () => second.rooms('a').create(), join: (invite: string) => first.rooms('a').join(invite) }
    await partyOf(first, ['x'])
    const a = createParty({ rooms, storage: null })
    const ends: string[] = []
    a.use(defineFeature('probe', ({ onEnd }) => onEnd(reason => ends.push(reason))))
    await a.join(first.invite)
    await settle()
    expect(first.memberIds()).toEqual(['x', 'a'])

    await a.create()
    await settle()
    expect(first.memberIds()).toEqual(['x'])
    expect(second.memberIds()).toEqual(['a'])
    expect(ends).toEqual(['left'])
    expect(a.getState()).toMatchObject({ status: 'active', isOwner: true })
  })

  test('the last of two opens wins, and the room the first one got is left', async () => {
    const slow = createFakeRoomHub()
    const fast = createFakeRoomHub()
    const gate = gated(slow.rooms('a'))
    const a = createParty({ rooms: { create: () => fast.rooms('a').create(), join: gate.api.join }, storage: null })
    const states: string[] = []
    a.subscribe(state => states.push(state.status))

    const joining = a.join(slow.invite)
    await settle()
    const creating = a.create()
    await creating
    gate.release()
    await joining
    await settle()

    expect(a.getState()).toMatchObject({ status: 'active', roomId: 'https://app.example/room-1', isOwner: true })
    expect(fast.memberIds()).toEqual(['a'])
    // the slow room was joined after all, and left again, with the party never showing it
    expect(slow.memberIds()).toEqual([])
    expect(states).toEqual(['joining', 'joining', 'active'])
  })

  test('leaving while still joining ends there, and the room is left once it arrives', async () => {
    const hub = createFakeRoomHub()
    const gate = gated(hub.rooms('a'))
    const storage = memoryStorage()
    const a = createParty({ rooms: gate.api, storage })
    const joining = a.create()
    await settle()
    expect(a.getState()).toEqual({ status: 'joining', invite: '' })

    await a.leave()
    expect(a.getState()).toEqual({ status: 'idle' })
    gate.release()
    await joining
    await settle()
    expect(a.getState()).toEqual({ status: 'idle' })
    expect(hub.memberIds()).toEqual([])
    expect(storage.values.size).toBe(0)
  })

  test('a claim that moves the owner shows in the state', async () => {
    const hub = createFakeRoomHub()
    const [a, b] = await partyOf(hub, ['a', 'b']) as [Party, Party]
    hub.setOwner('b')
    hub.emit({ type: 'claim' })
    await settle()
    expect([a.isOwner(), b.isOwner(), a.ownerId()]).toEqual([false, true, 'b'])
    // the lead did not move with it, and the new owner can take it
    expect(a.leaderId()).toBe('a')
    await b.reclaimLeader()
    await settle()
    expect([a.leaderId(), b.leaderId()]).toEqual(['b', 'b'])
  })
})
