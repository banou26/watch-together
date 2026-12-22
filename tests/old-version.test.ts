// An installed app keeps the version it came with, so for a while a party holds members on 0.0.2 as well.
import type { Party } from '../src'
import type { FakeRoomHub } from './helpers/fake-room'

import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'
import { createParty } from 'watch-together-old'

import { createFakeRoomHub, member, settle } from './helpers/fake-room'

const options = { onOwnerLeave: 'end' } as const
const old = (hub: FakeRoomHub, id: string) => createParty({ rooms: hub.rooms(id) as never, storage: null, ...options })
const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1_000)

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

// it does not find the host in the list, so it makes itself the leader and says so every 10 s
test.for([[0.5], [5], [15], [5, 2]])('a host whose connection was down keeps the lead when an old guest came meanwhile, down for %j s', async ([first, again]) => {
  const hub = createFakeRoomHub()
  const host = member(hub, 'host', options)
  await host.create()
  await settle()
  const led: string[] = []
  host.onLeaderChange(({ leaderId }) => led.push(leaderId))
  hub.drop('host')
  await seconds(first! / 2)
  const guest = old(hub, 'guest')
  await guest.join(hub.invite)
  await seconds(first! / 2)
  hub.redial('host')
  if (again) {
    await seconds(1)
    hub.drop('host')
    await seconds(again)
    hub.redial('host')
  }
  await seconds(60)
  expect([host.leaderId(), guest.leaderId()]).toEqual(['host', 'host'])
  expect(new Set(led)).toEqual(new Set(['host']))
})

// it takes the party for its own then, and nothing in its words tells that this is a guess
test('a host whose line drops once more is not taken along by an old guest who opened the room again', async () => {
  const hub = createFakeRoomHub()
  const host = member(hub, 'host', options)
  await host.create()
  await seconds(5)
  hub.drop('host', { asleep: true })
  await seconds(37)
  await old(hub, 'guest').join(hub.invite)
  await seconds(3)
  hub.redial('host')
  await seconds(60)
  hub.drop('host')
  await seconds(2)
  hub.redial('host')
  await seconds(60)
  expect(host.leaderId()).toBe('host')
})

test('a newcomer whom nobody can tell whose party it is believes an old host', async () => {
  const hub = createFakeRoomHub()
  const host = old(hub, 'host')
  await host.create()
  hub.drop('host', { asleep: true })
  await seconds(40)
  const friend = member(hub, 'friend')
  await friend.join(hub.invite)
  await seconds(5)
  hub.redial('host')
  await seconds(5)
  await friend.leave()
  const late = member(hub, 'b')
  await late.join(hub.invite)
  await seconds(60)
  expect([host.leaderId(), late.leaderId()]).toEqual(['host', 'host'])
})

test('an old guest that passed the lead on meanwhile is still believed', async () => {
  const hub = createFakeRoomHub()
  const host = member(hub, 'host', options)
  await host.create()
  const guests = [old(hub, 'b'), old(hub, 'c')] as const
  for (const guest of guests) { await guest.join(hub.invite); await settle() }
  await host.transferLeader('b')
  await seconds(1)
  hub.drop('host')
  await guests[0].transferLeader('c')
  await seconds(2)
  hub.redial('host')
  await seconds(60)
  expect([host, ...guests].map(party => party.leaderId())).toEqual(['c', 'c', 'c'])
})

// an old member says nothing on coming back, and then only when it times the leader, once a minute
test('an old guest is not given up when it comes back after the host', async () => {
  const hub = createFakeRoomHub()
  const host = member(hub, 'host', options)
  await host.create()
  const guest = old(hub, 'guest')
  await guest.join(hub.invite)
  await seconds(10)
  const lists: string[] = []
  host.subscribe((state) => { if (state.status === 'active') lists.push(state.members.join()) })
  hub.drop('host')
  hub.drop('guest')
  await seconds(1)
  hub.redial('host')
  await seconds(2)
  hub.redial('guest')
  await seconds(120)
  expect(host.getState()).toMatchObject({ members: ['guest', 'host'] })
  expect(lists).not.toContain('host')
})

// a browser may run the timers of a hidden, silent tab once a minute, and what the tab hears is handled at once
test('an old host in a slowed down tab is not taken for gone', async () => {
  const hub = createFakeRoomHub()
  const host = old(hub, 'host')
  await host.create()
  const guest: Party = member(hub, 'guest', options)
  await guest.join(hub.invite)
  await seconds(10)
  hub.drop('host')
  hub.drop('guest')
  await seconds(1)
  hub.redial('guest')
  await seconds(2)
  hub.redial('host')
  hub.refuse((from, text) => from === 'host' && text.includes('leader.sync'))
  await seconds(120)
  expect(guest.getState()).toMatchObject({ status: 'active', leader: 'host' })
})
