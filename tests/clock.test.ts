// The leader's clock, measured rather than assumed: the arithmetic, then a party timing its leader over a
// room with latency, starting over when the lead moves, and believing only the leader's own answers.
import type { Party } from '../src'

import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test'

import { bestSample, clockSample, MAX_USABLE_RTT_MS, toLeaderTime, toLocalTime } from '../src/clock'
import { createFakeRoomHub, framesOf, member, partyOf, settle } from './helpers/fake-room'

describe('the arithmetic', () => {
  test('a sample puts the reply in the middle of the round trip', () => {
    expect(clockSample(1_000, 5_050, 1_100)).toEqual({ rtt: 100, offset: 4_000 })
    expect(clockSample(1_000, 1_050, 1_100)).toEqual({ rtt: 100, offset: 0 })
    expect(clockSample(2_000, 500, 2_010)).toEqual({ rtt: 10, offset: -1_505 })
  })

  test('the fastest usable round trip is believed, not the average', () => {
    const samples = [{ rtt: 300, offset: 90 }, { rtt: 40, offset: 100 }, { rtt: 120, offset: 70 }]
    expect(bestSample(samples)).toEqual({ rtt: 40, offset: 100 })
    expect(bestSample([])).toBeUndefined()
    expect(bestSample([{ rtt: -5, offset: 1 }, { rtt: MAX_USABLE_RTT_MS + 1, offset: 2 }])).toBeUndefined()
    expect(bestSample([{ rtt: -5, offset: 1 }, { rtt: MAX_USABLE_RTT_MS, offset: 2 }])).toEqual({ rtt: MAX_USABLE_RTT_MS, offset: 2 })
    expect(bestSample(samples, 30)).toBeUndefined()
    expect(bestSample(samples, 100)).toEqual({ rtt: 40, offset: 100 })
  })

  test('a timestamp converts to the other clock and back', () => {
    expect(toLocalTime(10_000, 4_000)).toBe(6_000)
    expect(toLeaderTime(6_000, 4_000)).toBe(10_000)
    expect(toLocalTime(toLeaderTime(123, -77), -77)).toBe(123)
    expect(toLocalTime(123, 0)).toBe(123)
  })
})

describe('a party timing its leader', () => {
  // each member's clock is the test clock plus its own skew, and every delivery takes 20 ms
  const skews: Record<string, number> = { a: 5_000, b: -3_000, c: 0 }
  const clock = (id: string) => ({ samples: 3, spacingMs: 100, intervalMs: 60_000, maxUsableRttMs: 1_000, now: () => Date.now() + skews[id]! })
  const frame = (value: object) => JSON.stringify({ wt: 1, ...value })

  const start = async () => {
    const hub = createFakeRoomHub({ latencyMs: 20 })
    const parties: Party[] = []
    for (const id of ['a', 'b', 'c']) {
      const party = member(hub, id, { clock: clock(id) })
      void (id === 'a' ? party.create() : party.join(hub.invite))
      await vi.advanceTimersByTimeAsync(100)
      parties.push(party)
    }
    return { hub, parties: parties as [Party, Party, Party] }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    Object.assign(skews, { a: 5_000, b: -3_000, c: 0 })
  })
  afterEach(() => { vi.useRealTimers() })

  test('a follower measures the offset to the leader, and the leader measures nothing', async () => {
    const { hub, parties: [a, b, c] } = await start()
    await vi.advanceTimersByTimeAsync(1_500)

    expect(a.leaderClock()).toBeUndefined()
    expect(b.leaderClock()).toEqual({ rtt: 40, offset: 8_000 })
    expect(c.leaderClock()).toEqual({ rtt: 40, offset: 5_000 })
    // three questions a round from each follower, none from the leader, and only the leader answers
    expect(framesOf(hub, 'ping', 'a')).toHaveLength(0)
    expect(framesOf(hub, 'ping', 'c')).toHaveLength(3)
    expect(framesOf(hub, 'pong').every(entry => entry.from === 'a')).toBe(true)
    expect(framesOf(hub, 'pong')).toHaveLength(6)
  })

  test('the first answer is used at once, before the round closes', async () => {
    const hub = createFakeRoomHub({ latencyMs: 20 })
    const a = member(hub, 'a', { clock: clock('a') })
    void a.create()
    await vi.advanceTimersByTimeAsync(100)
    const c = member(hub, 'c', { clock: clock('c') })
    void c.join(hub.invite)
    await vi.advanceTimersByTimeAsync(20)
    expect(c.getState().status).toBe('active')
    expect(c.leaderClock()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(45)
    expect(c.leaderClock()).toEqual({ rtt: 40, offset: 5_000 })
  })

  test('a later round replaces the standing sample with its own best', async () => {
    const { hub, parties: [, , c] } = await start()
    await vi.advanceTimersByTimeAsync(1_500)
    expect(c.leaderClock()?.offset).toBe(5_000)

    skews.a = 7_000
    await vi.advanceTimersByTimeAsync(59_000)
    // the next round is running, and until it closes the standing sample holds
    expect(framesOf(hub, 'ping', 'c').length).toBeGreaterThan(3)
    expect(c.leaderClock()?.offset).toBe(5_000)
    await vi.advanceTimersByTimeAsync(1_500)
    expect(c.leaderClock()).toEqual({ rtt: 40, offset: 7_000 })
  })

  test('a new leader is a new clock: the old offset is dropped at the handoff and measured again', async () => {
    const { hub, parties: [a, b, c] } = await start()
    await vi.advanceTimersByTimeAsync(1_500)
    const pongsFromA = framesOf(hub, 'pong', 'a').length

    void a.transferLeader('b')
    await vi.advanceTimersByTimeAsync(20)
    expect([a.leaderId(), b.leaderId(), c.leaderId()]).toEqual(['b', 'b', 'b'])
    // nothing measured against a holds for b
    expect([a.leaderClock(), b.leaderClock(), c.leaderClock()]).toEqual([undefined, undefined, undefined])

    await vi.advanceTimersByTimeAsync(1_500)
    expect(b.leaderClock()).toBeUndefined()
    expect(c.leaderClock()).toEqual({ rtt: 40, offset: -3_000 })
    expect(a.leaderClock()).toEqual({ rtt: 40, offset: -8_000 })
    // the old leader stopped answering, the new one stopped asking
    expect(framesOf(hub, 'pong', 'a')).toHaveLength(pongsFromA)
    expect(framesOf(hub, 'pong', 'b')).toHaveLength(6)
    const asked = framesOf(hub, 'ping', 'b').length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(framesOf(hub, 'ping', 'b')).toHaveLength(asked)
  })

  test('an answer from the old leader, or one that does not echo the question, is not believed', async () => {
    const { hub, parties: [a, , c] } = await start()
    await vi.advanceTimersByTimeAsync(1_500)
    void a.transferLeader('b')
    await vi.advanceTimersByTimeAsync(20)
    expect(c.leaderClock()).toBeUndefined()

    // b's answers are lost, so c's questions stay open
    const deliver = hub.lose(entry => entry.frame?.t === 'pong' && entry.from === 'b')
    await vi.advanceTimersByTimeAsync(40)
    const question = framesOf(hub, 'ping', 'c').at(-1)!.frame as { n: number, at: number }

    const oldLeader = hub.simulateSilentReload('a')
    await oldLeader.send(frame({ t: 'pong', n: question.n, at: question.at, leader: 99_999_999 }))
    await vi.advanceTimersByTimeAsync(20)
    expect(c.leaderClock()).toBeUndefined()

    const leader = hub.simulateSilentReload('b')
    deliver()
    await leader.send(frame({ t: 'pong', n: question.n, at: question.at + 1, leader: 99_999_999 }))
    await leader.send(frame({ t: 'pong', n: question.n + 1_000, at: question.at, leader: 99_999_999 }))
    await vi.advanceTimersByTimeAsync(20)
    expect(c.leaderClock()).toBeUndefined()

    // the same answer from the leader, echoing the question, is the one that counts
    await leader.send(frame({ t: 'pong', n: question.n, at: question.at, leader: question.at + 10 + 250 }))
    await vi.advanceTimersByTimeAsync(20)
    expect(c.leaderClock()?.offset).toBeCloseTo(250 - (Date.now() - question.at) / 2 + 10, 5)
  })

  test('a round trip slower than the limit is not kept', async () => {
    const hub = createFakeRoomHub({ latencyMs: 600 })
    const a = member(hub, 'a', { clock: clock('a') })
    void a.create()
    await vi.advanceTimersByTimeAsync(700)
    const c = member(hub, 'c', { clock: clock('c') })
    void c.join(hub.invite)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(c.getState().status).toBe('active')
    expect(framesOf(hub, 'pong', 'a').length).toBeGreaterThan(0)
    expect(c.leaderClock()).toBeUndefined()
  })

  // a timer held back in a background tab lets a question outlive its limit, and a clock set back makes a trip negative
  test.for([[5_000, 'longer than the limit'], [-5_000, 'negative']] as const)('a round trip that reads %d ms off, %s, is not kept', async ([jump]) => {
    const hub = createFakeRoomHub({ latencyMs: 20 })
    const a = member(hub, 'a', { clock: clock('a') })
    void a.create()
    await vi.advanceTimersByTimeAsync(100)
    const c = member(hub, 'c', { clock: clock('c') })
    void c.join(hub.invite)
    // the first question is out and its answer is not back yet
    await vi.advanceTimersByTimeAsync(30)
    expect(framesOf(hub, 'ping', 'c')).toHaveLength(1)
    skews.c = jump
    await vi.advanceTimersByTimeAsync(30)
    expect(framesOf(hub, 'pong', 'a')).toHaveLength(1)
    expect(c.leaderClock()).toBeUndefined()

    // the next one, timed on a clock that holds still, is kept
    await vi.advanceTimersByTimeAsync(100)
    expect(c.leaderClock()).toEqual({ rtt: 40, offset: 5_000 - jump })
  })

  test('leaving stops the questions', async () => {
    const { hub, parties: [, , c] } = await start()
    await vi.advanceTimersByTimeAsync(1_500)
    void c.leave()
    await settle()
    const asked = framesOf(hub, 'ping', 'c').length
    await vi.advanceTimersByTimeAsync(200_000)
    expect(framesOf(hub, 'ping', 'c')).toHaveLength(asked)
    expect(c.leaderClock()).toBeUndefined()
  })

  // the rooms service takes 10 messages a second from a member, 20 at once, and closes the connection of one it keeps refusing
  test('a new leader can answer everyone in a large party, now and at every later round', async () => {
    let turn = 0
    vi.spyOn(Math, 'random').mockImplementation(() => (turn++ % 14) / 14)
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, Array.from({ length: 15 }, (_, index) => `m${index}`))
    await parties[0]!.transferLeader('m1')
    let allowed = 20
    for (let second = 0; second < 80; second++) {
      const before = framesOf(hub, 'pong', 'm1').length
      await vi.advanceTimersByTimeAsync(1_000)
      allowed = Math.min(20, allowed + 10) - (framesOf(hub, 'pong', 'm1').length - before)
      expect(allowed, `second ${second}`).toBeGreaterThanOrEqual(0)
    }
    expect(parties.filter(party => party.leaderClock())).toHaveLength(14)
    vi.mocked(Math.random).mockRestore()
  })

  test('a large party that comes back together does not time its leader all at once', async () => {
    let turn = 0
    vi.spyOn(Math, 'random').mockImplementation(() => (turn++ % 14) / 14)
    const hub = createFakeRoomHub()
    const ids = Array.from({ length: 15 }, (_, index) => `m${index}`)
    await partyOf(hub, ids)
    await vi.advanceTimersByTimeAsync(30_000)
    for (const id of ids) hub.drop(id)
    await vi.advanceTimersByTimeAsync(2_000)
    for (const id of ids) hub.redial(id)
    const before = framesOf(hub, 'pong', 'm0').length
    await vi.advanceTimersByTimeAsync(1_000)
    expect(framesOf(hub, 'pong', 'm0').length - before).toBeLessThanOrEqual(20)
    vi.mocked(Math.random).mockRestore()
  })

  test('a small party times a new leader at once', async () => {
    const hub = createFakeRoomHub()
    const parties = await partyOf(hub, ['a', 'b', 'c', 'd', 'e'])
    await parties[0]!.transferLeader('b')
    await vi.advanceTimersByTimeAsync(10)
    expect(parties.filter(party => party.leaderClock())).toHaveLength(4)
  })
})
