// Members join, leave, reload, lose their connection, sleep and hand the lead around, in random order. Now and then all are
// away at once, or the rooms service restarts. Once it is quiet, all of them list the same members and follow the same one,
// who leads, and nobody was told that a seated owner left.
import type { Party } from '../src'

import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'

import { createFakeRoomHub, member, memoryStorage } from './helpers/fake-room'

// the named ones need rules that the first sixty do not: each goes wrong without one of them
const SEEDS = [...Array(60).keys(), 117, 299, 381, 520, 1418, 1764, 1801]

const randomFrom = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let bits = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  bits = (bits + Math.imul(bits ^ (bits >>> 7), 61 | bits)) ^ bits
  return ((bits ^ (bits >>> 14)) >>> 0) / 4294967296
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

const play = async (seed: number, onOwnerLeave: 'end' | 'fallback', tellsOwner: boolean) => {
  // the party before this one still beats
  vi.clearAllTimers()
  const next = randomFrom(seed)
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!
  const hub = createFakeRoomHub({ tellsOwner })
  const parties = new Map<string, Party>()
  const down = new Set<string>()
  const storages = new Map<string, ReturnType<typeof memoryStorage>>()
  const steps: string[] = []
  const wrong: string[] = []

  const open = (id: string, storage = memoryStorage()) => {
    const party = member(hub, id, { onOwnerLeave, storage })
    storages.set(id, storage)
    parties.set(id, party)
    let owner = ''
    party.subscribe((state) => {
      if (state.status === 'active') owner = state.owner
      const heard = state.status === 'ended' && state.reason === 'owner-left' && parties.get(id) === party && !down.has(id)
      if (heard && hub.memberIds().includes(owner)) wrong.push(`${id} was told that ${owner} left`)
    })
    void party.join(hub.invite)
  }
  const goDown = (id: string, ms: number, back: () => void) => {
    down.add(id)
    setTimeout(() => { down.delete(id); back() }, ms)
  }

  const ids = ['c', 'a', 'e', 'b', 'd'].slice(0, 2 + Math.floor(next() * 4))
  for (const id of ids) {
    open(id)
    await vi.advanceTimersByTimeAsync(700)
  }
  for (let index = 0; index < 12; index++) {
    const id = pick(ids)
    const party = parties.get(id)
    const step = pick(['join', 'leave', 'reload', 'reload', 'blip', 'blip', 'sleep', 'give', 'take', 'restart', 'away'] as const)
    const gap = pick([500, 2_000, 7_500, 15_000, 19_900])
    const to = pick(ids)
    const after = pick([0, 200, 1_000, 3_000, 5_000, 10_000, 16_000, 20_100, 30_000, 45_000])
    const active = party?.getState().status === 'active'
    if (step === 'restart' || step === 'away') {
      steps.push(step === 'away' ? `everyone is away, then ${after} ms` : `the service restarts, then ${after} ms`)
      // a restart holds nobody's seat, or everybody's, by the version of the service
      const held = step === 'away' || seed % 2 === 0
      const cut = ids.filter(each => !down.has(each) && parties.get(each)?.getState().status === 'active')
      if (held) for (const each of cut) hub.drop(each, { asleep: step === 'away' })
      else hub.restart()
      for (const each of cut) {
        const own = parties.get(each)!
        const back = pick(step === 'away' ? [25_000, 26_000, 35_000, 45_000, 54_000] : [500, 700, 1_500, 4_000, 0])
        // a tab closed meanwhile never comes back, and nobody is told
        if (!back) parties.delete(each)
        else goDown(each, back, () => { if (own.getState().status === 'active') hub.redial(each) })
      }
      await vi.advanceTimersByTimeAsync(after)
      continue
    }
    if (down.has(id) || !active !== (step === 'join')) continue
    steps.push(`${id} ${step} ${step === 'give' ? to : gap}, then ${after} ms`)
    const redial = () => { if (party?.getState().status === 'active') hub.redial(id) }
    if (step === 'join') open(id)
    else if (step === 'leave') void party!.leave()
    else if (step === 'give') party!.transferLeader(to).catch(() => {})
    else if (step === 'take') party!.reclaimLeader().catch(() => {})
    else {
      hub.drop(id, { asleep: step === 'sleep' })
      const kept = memoryStorage(Object.fromEntries(storages.get(id)!.values))
      if (step === 'reload') parties.delete(id)
      goDown(id, step === 'sleep' ? 60_000 : gap, step === 'reload' ? () => open(id, kept) : redial)
    }
    await vi.advanceTimersByTimeAsync(after)
  }
  await vi.advanceTimersByTimeAsync(120_000)

  const seen = Array.from(parties).flatMap(([id, party]) => {
    const state = party.getState()
    return state.status === 'active' ? [{ id, members: state.members.join(), leader: state.leader, leads: state.isLeader, owner: state.owner }] : []
  })
  const leader = seen.find(({ leads }) => leads)?.id
  const seated = hub.memberIds().sort().join()
  if (seen.some(({ members, leader: followed }) => members !== seated || followed !== leader)) wrong.push('they disagree')
  // an older @fkn/lib never tells who opened the room again, so a newcomer takes that one for the owner
  if (tellsOwner && new Set(seen.map(({ owner }) => owner)).size > 1) wrong.push('they disagree on whose party it is')
  return wrong.length ? [{ seed, steps, wrong, seen, seated }] : []
}

test.for(['end', 'fallback'] as const)('everyone agrees on who is here and who leads, whatever happened (%s)', { timeout: 60_000 }, async (onOwnerLeave) => {
  const wrong = []
  for (const seed of SEEDS) wrong.push(...await play(seed, onOwnerLeave, seed % 3 !== 0))
  expect(wrong.slice(0, 2), `${wrong.length} of ${SEEDS.length} parties`).toEqual([])
})
