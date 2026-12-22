// Members join, leave, reload, lose their connection, sleep and hand the lead around, in random order. Once it is quiet,
// all of them list the same members and follow the same one, who leads, and nobody was told that a seated owner left.
import type { Party } from '../src'

import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'

import { createFakeRoomHub, member } from './helpers/fake-room'

// the named ones went wrong before 0.0.3
const SEEDS = [...Array(60).keys(), 109, 250, 272, 321, 332, 333, 340]

const randomFrom = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let bits = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  bits = (bits + Math.imul(bits ^ (bits >>> 7), 61 | bits)) ^ bits
  return ((bits ^ (bits >>> 14)) >>> 0) / 4294967296
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

const play = async (seed: number, onOwnerLeave: 'end' | 'fallback') => {
  // the party before this one still beats
  vi.clearAllTimers()
  const next = randomFrom(seed)
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!
  const hub = createFakeRoomHub()
  const parties = new Map<string, Party>()
  const down = new Set<string>()
  const steps: string[] = []
  const wrong: string[] = []

  const open = (id: string) => {
    const party = member(hub, id, { onOwnerLeave })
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

  const ids = ['c', 'a', 'e'].slice(0, 2 + Math.floor(next() * 2))
  for (const id of ids) {
    open(id)
    await vi.advanceTimersByTimeAsync(700)
  }
  for (let index = 0; index < 12; index++) {
    const id = pick(ids)
    const party = parties.get(id)
    const step = pick(['join', 'leave', 'reload', 'reload', 'blip', 'blip', 'sleep', 'give', 'take'] as const)
    const gap = pick([500, 2_000, 7_500, 15_000, 19_900])
    const to = pick(ids)
    const after = pick([0, 0, 200, 1_000, 3_000, 16_000])
    const active = party?.getState().status === 'active'
    if (down.has(id) || !active !== (step === 'join')) continue
    steps.push(`${id} ${step} ${step === 'give' ? to : gap}, then ${after} ms`)
    const redial = () => { if (party?.getState().status === 'active') hub.redial(id) }
    if (step === 'join') open(id)
    else if (step === 'leave') void party!.leave()
    else if (step === 'give') party!.transferLeader(to).catch(() => {})
    else if (step === 'take') party!.reclaimLeader().catch(() => {})
    else {
      hub.drop(id, { asleep: step === 'sleep' })
      if (step === 'reload') parties.delete(id)
      goDown(id, step === 'sleep' ? 60_000 : gap, step === 'reload' ? () => open(id) : redial)
    }
    await vi.advanceTimersByTimeAsync(after)
  }
  await vi.advanceTimersByTimeAsync(120_000)

  const seen = Array.from(parties).flatMap(([id, party]) => {
    const state = party.getState()
    return state.status === 'active' ? [{ id, members: state.members.join(), leader: state.leader, leads: state.isLeader }] : []
  })
  const leader = seen.find(({ leads }) => leads)?.id
  const seated = hub.memberIds().sort().join()
  if (seen.some(({ members, leader: followed }) => members !== seated || followed !== leader)) wrong.push('they disagree')
  return wrong.length ? [{ seed, steps, wrong, seen, seated }] : []
}

test.for(['end', 'fallback'] as const)('everyone agrees on who is here and who leads, whatever happened (%s)', { timeout: 60_000 }, async (onOwnerLeave) => {
  const wrong = []
  for (const seed of SEEDS) wrong.push(...await play(seed, onOwnerLeave))
  expect(wrong.slice(0, 2), `${wrong.length} of ${SEEDS.length} parties`).toEqual([])
})
