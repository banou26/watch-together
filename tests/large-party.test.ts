// The room takes 20 messages at once from a member and 10 more a second, 200 and 100 from all together, and closes the
// connection of a member that it keeps refusing. What the library says by itself stays within that in any party.
import type { Party } from '../src'

import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'

import { createFakeRoomHub, framesOf, member } from './helpers/fake-room'

const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1_000)

const named = (id: string) => ({ storage: { getItem: (key: string) => key.endsWith('name') ? id : null, setItem: () => {}, removeItem: () => {} } })

/** `count` people with names come, one every `gap` seconds. */
const wave = async (count: number, gap: number) => {
  const hub = createFakeRoomHub()
  const parties: Party[] = []
  for (let index = 0; index < count; index++) {
    const party = member(hub, `m${index}`, named(`m${index}`))
    await (index ? party.join(hub.invite) : party.create())
    parties.push(party)
    await seconds(gap)
  }
  return { hub, parties }
}

const strangers = (parties: readonly Party[]) => parties.flatMap(party => party.roster().filter(({ id, name }) => name !== id))

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

test('sixty people follow a link within 18 s', { timeout: 60_000 }, async () => {
  const { hub, parties } = await wave(60, 0.3)
  await seconds(60)
  expect(Array.from(hub.tooFast)).toEqual([])
  expect(strangers(parties)).toEqual([])
  expect(new Set(parties.map(party => party.leaderId()))).toEqual(new Set(['m0']))
  expect(parties.slice(1).filter(party => !party.leaderClock())).toEqual([])
})

test('the rooms service restarts under forty people, who all come back at the same moment', { timeout: 60_000 }, async () => {
  const { hub, parties } = await wave(40, 2)
  hub.restart()
  await seconds(0.5)
  for (const id of parties.keys()) {
    hub.redial(`m${id}`)
    await seconds(0.005)
  }
  await seconds(30)
  expect(Array.from(hub.tooFast)).toEqual([])
  expect(strangers(parties)).toEqual([])
  expect(new Set(parties.map(party => party.leaderId()))).toEqual(new Set(['m0']))
})

// the second one comes while the others hold their tongue after greeting the first
test('two who come at the same moment both hear from everyone, before anybody says it again', async () => {
  const { hub, parties } = await wave(8, 31)
  const names = Array.from(parties.keys(), index => `m${index}`)
  const both = ['x', 'y'].map(id => member(hub, id, named(id)))
  await both[0]!.join(hub.invite)
  await seconds(0.1)
  await both[1]!.join(hub.invite)
  await seconds(2)
  for (const party of both) expect(names.filter(id => party.nameOf(id) !== id)).toEqual([])
})

// five round trips each, once a minute, would be eight answers a second from the leader
test('a hundred people time the leader, who answers five a second at most', { timeout: 60_000 }, async () => {
  const { hub, parties } = await wave(100, 1)
  const answered = framesOf(hub, 'pong').length
  await seconds(60)
  expect(framesOf(hub, 'pong').length - answered).toBeLessThanOrEqual(5 * 60 + 5)
  expect(Array.from(hub.tooFast)).toEqual([])
  expect(parties.slice(1).filter(party => !party.leaderClock())).toEqual([])

  // all of them have to time a new one, and would ask it 500 times in two seconds
  await parties[0]!.transferLeader('m1')
  await seconds(5)
  expect(Array.from(hub.tooFast)).toEqual([])
})
