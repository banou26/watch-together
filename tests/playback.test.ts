// The numbers that decide between a follower that keeps changing speed and one that drifts are here, so they are
// pinned with the cases on both sides of them. Then a media as the link a party's playback sync reads: it
// reports on the events a person can cause and on a clock while playing, and applies or follows a state.
import type { Follow, LinkableMedia, PlaybackCorrection, PlaybackState } from '../src/playback'

import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vite-plus/test'

import {
  CATCH_UP_LIMIT_S, CATCH_UP_S, DEAD_BAND_S, FILTER_SIZE, HEARTBEAT_MS, NUDGE_RATE, SEEK_TOLERANCE_S, SETTLE_MS,
  advance, expectedTime, followCorrection, isPlaybackState, linkMedia, playbackCorrection, sameRate,
} from '../src/playback'

const NOW = 1_788_700_000_000


describe('expectedTime', () => {
  test('a playing report is moved forward by the time since it was made', () => {
    expect(expectedTime({ paused: false, time: 100, rate: 1, at: NOW - 500 }, NOW)).toBeCloseTo(100.5)
    expect(expectedTime({ paused: false, time: 100, rate: 2, at: NOW - 500 }, NOW)).toBeCloseTo(101)
  })

  test('a paused report does not move', () => {
    expect(expectedTime({ paused: true, time: 100, rate: 1, at: NOW - 30_000 }, NOW)).toBe(100)
  })

  // The leader's clock and the follower's are different clocks. A report that looks minutes old is a
  // clock that is minutes off, not a video that played for minutes, and moving it forward by that
  // much would seek every follower to the wrong place on every heartbeat.
  test('the move forward is capped, so clock skew reads as transit', () => {
    expect(expectedTime({ paused: false, time: 100, rate: 1, at: NOW - 600_000 }, NOW)).toBeCloseTo(102)
    expect(expectedTime({ paused: false, time: 100, rate: 1, at: NOW + 600_000 }, NOW)).toBe(100)
  })
})

describe('playbackCorrection', () => {
  const wanted = { paused: false, time: 100, rate: 1, at: NOW }

  // what the leader's player does with a follower's ask, and what a follower does when the leader moved
  test('seeks past the tolerance and leaves the player alone inside it, never off the leader\'s speed', () => {
    expect(playbackCorrection({ paused: false, time: 100 - SEEK_TOLERANCE_S + 0.1, rate: 1 }, wanted, NOW)).toEqual({})
    expect(playbackCorrection({ paused: false, time: 100 + SEEK_TOLERANCE_S - 0.1, rate: 1 }, wanted, NOW)).toEqual({})
    expect(playbackCorrection({ paused: false, time: 100 + SEEK_TOLERANCE_S + 0.1, rate: 1 }, wanted, NOW)).toEqual({ seek: 100 })
    expect(playbackCorrection({ paused: false, time: 0, rate: 1 }, wanted, NOW)).toEqual({ seek: 100 })
  })

  test('play, pause and rate follow the leader, each only when it differs', () => {
    expect(playbackCorrection({ paused: true, time: 100, rate: 1 }, wanted, NOW)).toEqual({ play: true })
    expect(playbackCorrection({ paused: false, time: 100, rate: 1 }, { ...wanted, paused: true }, NOW)).toEqual({ pause: true })
    expect(playbackCorrection({ paused: false, time: 100, rate: 1 }, { ...wanted, rate: 1.5 }, NOW)).toEqual({ rate: 1.5 })
    expect(playbackCorrection({ paused: true, time: 0, rate: 1 }, { ...wanted, rate: 1.5 }, NOW)).toEqual({ seek: 100, play: true, rate: 1.5 })
  })

  // The leader answers a follower's speed ask with this against its own last report, whose time is up
  // to a quarter second stale, and nothing corrects the leader afterwards: a speed off the asked one here
  // would leave the whole party at it.
  test('a new speed is set exactly', () => {
    expect(playbackCorrection({ paused: false, time: 100 - 0.2, rate: 1 }, { ...wanted, rate: 1.5 }, NOW)).toEqual({ rate: 1.5 })
    expect(playbackCorrection({ paused: false, time: 100 + 0.2, rate: 1.5 }, wanted, NOW)).toEqual({ rate: 1 })
  })
})

type Change = { at: number, leader?: Partial<PlaybackState>, seekBy?: number, stall?: number, jump?: number, misread?: number }

/**
 * A follower applying the leader every two seconds for `seconds`, as its heartbeats and the leader's messages have it
 * do, through `followCorrection`. The leader plays on from 100 s, the follower's player at whatever speed the rule
 * left it; each change happens at its second: the leader's state changes, the leader seeks, the player stalls (and
 * stands still that long), the player jumps, or the leader's report is off by that much for one apply. A seek the
 * player is sent stands still `seekS` seconds, seeking, before it plays, or each the next of `seekS`. Says what the
 * rule did and where the two ended.
 */
const run = (seconds: number, changes: Change[] = [], leader: Partial<PlaybackState> = {}, seekS: number | number[] = 0) => {
  let wanted: PlaybackState = { paused: false, time: 100, rate: 1, at: NOW, ...leader }
  const local = { paused: wanted.paused, time: 100, rate: wanted.rate, seeking: false }
  let lands = 0
  let follow: Follow | undefined
  const done: PlaybackCorrection[] = []
  for (let second = 0; second <= seconds; second += 2) {
    const now = NOW + second * 1000
    let misread = 0
    for (const change of changes.filter(change => change.at === second)) {
      wanted = { ...wanted, ...change.leader, time: wanted.time + (change.seekBy ?? 0) }
      local.time -= change.stall ?? 0
      local.time += change.jump ?? 0
      misread += change.misread ?? 0
    }
    wanted = { ...wanted, at: now }
    const step = followCorrection(follow, local, { ...wanted, time: wanted.time + misread }, now)
    follow = step.follow
    const { correction } = step
    if (Object.keys(correction).length) done.push(correction)
    if (correction.seek !== undefined) {
      const takes = typeof seekS === 'number' ? seekS : seekS.shift() ?? 0
      local.time = correction.seek
      local.seeking = takes > 0
      lands = second + takes
    }
    if (correction.rate !== undefined) local.rate = correction.rate
    if (correction.play) local.paused = false
    if (correction.pause) local.paused = true
    if (!wanted.paused) wanted = { ...wanted, time: wanted.time + 2 * wanted.rate }
    const played = local.seeking ? Math.max(0, second + 2 - lands) : 2
    if (second + 2 >= lands) local.seeking = false
    if (!local.paused) local.time += played * local.rate
  }
  return { done, drift: wanted.time - local.time }
}

describe('followCorrection', () => {
  test('a follower inside the dead band is left alone', () => {
    expect(run(120, [{ at: 10, stall: DEAD_BAND_S - 0.05 }]).done).toEqual([])
    expect(run(120, [{ at: 10, stall: -(DEAD_BAND_S - 0.05) }]).done).toEqual([])
  })

  // a leader's player read up to a quarter second stale, and one report off by more than the band, are samples of five
  test('jitter alone, an outlier included, changes nothing', () => {
    const jitter = [0.2, -0.15, 0.1, -0.2, 0.45, 0.2, -0.1, 0.15, -0.2, 0.05].map((misread, index) => ({ at: 10 + index * 2, misread }))
    expect(run(120, [...jitter, ...jitter.map(change => ({ ...change, at: change.at + 40 }))]).done).toEqual([])
  })

  // a reading is off by time, so at 2x the same quarter second stale is half a second of media
  test('the same jitter at 2x changes nothing either', () => {
    const jitter = [0.4, -0.3, 0.2, -0.4, 0.9, 0.4, -0.2, 0.3, -0.4, 0.1].map((misread, index) => ({ at: 10 + index * 2, misread }))
    expect(run(120, [...jitter, ...jitter.map(change => ({ ...change, at: change.at + 40 }))], { rate: 2 }).done).toEqual([])
  })

  test('at 2x, a leader report 0.4 s off is no jump of the leader\'s, as at 1x', () => {
    expect(run(120, [{ at: 10, stall: 0.6 }, { at: 12, misread: 0.4 }]).done).toEqual([{ rate: NUDGE_RATE }, { rate: 1 }])
    expect(run(120, [{ at: 10, stall: 1.2 }, { at: 12, misread: 0.8 }], { rate: 2 }).done).toEqual([{ rate: 2 * NUDGE_RATE }, { rate: 2 }])
  })

  test('a steady 2 s drift is closed by one gentle catch-up, then the leader\'s speed', () => {
    const { done, drift } = run(180, [{ at: 10, stall: 2 }])
    expect(done).toEqual([{ rate: NUDGE_RATE }, { rate: 1 }])
    expect(Math.abs(drift)).toBeLessThan(0.15)
  })

  test('the catch-up speed is scaled to the drift, either side of the leader\'s speed', () => {
    const rates = (done: PlaybackCorrection[]) => done.map(correction => correction.rate?.toFixed(4))
    expect(rates(run(120, [{ at: 10, stall: 0.45 }]).done)).toEqual([(1 + 0.45 / CATCH_UP_S).toFixed(4), '1.0000'])
    expect(rates(run(120, [{ at: 10, stall: -0.45 }]).done)).toEqual([(1 / (1 + 0.45 / CATCH_UP_S)).toFixed(4), '1.0000'])
    const fast = run(120, [{ at: 10, stall: 2 }], { rate: 2 }).done
    expect(fast).toEqual([{ rate: 2 * NUDGE_RATE }, { rate: 2 }])
  })

  // most of the last FILTER_SIZE drifts out of the band, read again from nothing after the player changed
  test('a catch-up waits for the drift to stay out', () => {
    expect(run(12, [{ at: 10, stall: 2 }]).done).toEqual([])
    expect(run(14, [{ at: 10, stall: 2 }]).done).toEqual([{ rate: NUDGE_RATE }])
    const seeked = [{ at: 20, seekBy: 10 }, { at: 22, stall: 2 }]
    expect(run(20 + FILTER_SIZE * 2 - 2, seeked).done).toEqual([{ seek: 130 }])
    expect(run(20 + FILTER_SIZE * 2, seeked).done).toEqual([{ seek: 130 }, { rate: NUDGE_RATE }])
  })

  test('the leader\'s 10 s jump, or 2 s one, is one seek at once', () => {
    expect(run(120, [{ at: 20, seekBy: 10 }])).toEqual({ done: [{ seek: 130 }], drift: 0 })
    expect(run(120, [{ at: 20, seekBy: -2 }])).toEqual({ done: [{ seek: 118 }], drift: 0 })
  })

  // a person's seek the leader did not take, or the player rebuilding somewhere else: put back as the leader's own jump
  test('the player\'s own jump of under 3 s either way is undone with one seek at once', () => {
    expect(run(120, [{ at: 20, jump: 2 }])).toEqual({ done: [{ seek: 120 }], drift: 0 })
    // back, it shows only once it lands behind where the player was last read: closer, it is a stall standing still
    expect(run(120, [{ at: 20, jump: -2.5 }])).toEqual({ done: [{ seek: 120 }], drift: 0 })
  })

  test('a stall past the limit is a seek, since a catch-up would take minutes', () => {
    expect(run(120, [{ at: 20, stall: CATCH_UP_LIMIT_S + 1 }])).toEqual({ done: [{ seek: 120 }], drift: 0 })
  })

  test('a paused follower is never caught up, and the leader\'s pause is followed at once', () => {
    expect(run(120, [{ at: 10, stall: 0.45 }, { at: 12, leader: { paused: true } }]).done).toEqual([{ pause: true }])
  })

  // paused, the gap would stay for as long as the party is
  test('the leader\'s pause puts a follower a second off where the leader paused', () => {
    expect(run(120, [{ at: 10, stall: 1 }, { at: 12, leader: { paused: true } }])).toEqual({ done: [{ seek: 112, pause: true }], drift: 0 })
  })

  // following again or Catch up: the viewer asked to be with the leader now, not in a minute
  test('exact puts a follower 2 s behind where the leader is at once', () => {
    const { follow } = followCorrection(undefined, { paused: false, time: 100, rate: 1 }, { paused: false, time: 100, rate: 1, at: NOW }, NOW)
    const local = { paused: false, time: 100, rate: 1 }
    const wanted = { paused: false, time: 102, rate: 1, at: NOW + 2_000 }
    expect(followCorrection(follow, local, wanted, NOW + 2_000).correction).toEqual({})
    expect(followCorrection(follow, local, wanted, NOW + 2_000, true).correction).toEqual({ seek: 102 })
  })

  // a seek sent again before the last one landed starts the wait over, and a slow network never gets to play
  test('a player still seeking is not seeked again, and a seek that landed 7 s behind aims the next 7 s ahead', () => {
    expect(run(120, [{ at: 20, seekBy: 10 }], {}, 7)).toEqual({ done: [{ seek: 130 }, { seek: 145 }], drift: 0 })
  })

  // a seek further ahead fetches more, so it can be slower than the one it learnt from
  test('a seek aimed ahead that still lands behind aims the next by both', () => {
    expect(run(120, [{ at: 20, seekBy: 10 }], {}, [6, 10, 10])).toEqual({ done: [{ seek: 130 }, { seek: 142 }, { seek: 156 }], drift: 0 })
  })

  // a speed is no jump: the follower takes it without a seek, and closes what is left at the new speed
  test('the leader\'s new speed mid catch-up is taken exactly, and the rest is caught up at it', () => {
    const { done, drift } = run(180, [{ at: 10, stall: 2 }, { at: 30, leader: { rate: 1.5 } }])
    expect(done).toEqual([{ rate: NUDGE_RATE }, { rate: 1.5 }, { rate: 1.5 * NUDGE_RATE }, { rate: 1.5 }])
    expect(Math.abs(drift)).toBeLessThan(0.15)
  })
})

// A follower re-applies what the leader last said whenever its own player reports, which can be many
// seconds later. Re-applied as received, a playing state seeks the player BACK by that much; found
// in review, 2026-09-07.
describe('advance', () => {
  const heard = { paused: false, time: 100, rate: 1, at: NOW - 3_000 }

  test('a playing state moves forward by the time since it was heard, on the follower’s own clock', () => {
    expect(advance(heard, NOW - 5_000, NOW)).toEqual({ paused: false, time: 105, rate: 1, at: NOW })
    expect(advance({ ...heard, rate: 2 }, NOW - 5_000, NOW)).toEqual({ paused: false, time: 110, rate: 2, at: NOW })
  })

  test('a paused state does not move, and a clock that went backwards moves nothing', () => {
    expect(advance({ ...heard, paused: true }, NOW - 60_000, NOW).time).toBe(100)
    expect(advance(heard, NOW + 1_000, NOW).time).toBe(100)
  })
})

describe('isPlaybackState', () => {
  const state = { paused: false, time: 12.5, rate: 1, at: NOW }

  test('a state a follower could act on', () => {
    expect(isPlaybackState(state)).toBe(true)
    expect(isPlaybackState({ ...state, paused: true, time: 0, rate: 16 })).toBe(true)
  })

  // a NaN position is a seek to nowhere, and a speed of 0 divides the drift by it
  test.for([
    null, undefined, 'playing', 12, [],
    { ...state, paused: 'no' },
    { ...state, time: -1 }, { ...state, time: Number.NaN }, { ...state, time: Number.POSITIVE_INFINITY }, { ...state, time: '12' },
    { ...state, rate: 0 }, { ...state, rate: -1 }, { ...state, rate: 16.5 }, { ...state, rate: Number.NaN },
    { ...state, at: Number.NaN }, { ...state, at: Number.POSITIVE_INFINITY },
    { paused: false, time: 1, rate: 1 },
  ])('refuses %j', (value) => {
    expect(isPlaybackState(value)).toBe(false)
  })

  test('two speeds a thousandth apart are the same speed', () => {
    expect(sameRate(1, 1.001)).toBe(true)
    expect(sameRate(1, 1.01)).toBe(false)
  })

  test('the settle window is as long as a correction takes to land', () => {
    expect(SETTLE_MS).toBe(2_000)
  })
})

describe('tuning', () => {
  const wanted = { paused: false, time: 100, rate: 1, at: NOW }

  test('a wider seek tolerance leaves alone what the default seeks', () => {
    const local = { paused: false, time: 99, rate: 1 }
    expect(playbackCorrection(local, wanted, NOW)).toEqual({ seek: 100 })
    expect(playbackCorrection(local, wanted, NOW, false, { seekToleranceS: 2 })).toEqual({})
  })

  // five readings 1 s behind: outside the default band, inside a band of 1.5 s
  const drifted = (tuning?: Parameters<typeof followCorrection>[5]) => {
    let follow: Follow | undefined
    const done: PlaybackCorrection[] = []
    const local = { paused: false, time: 99, rate: 1 }
    for (let second = 0; second <= 12; second += 2) {
      const now = NOW + second * 1000
      const step = followCorrection(follow, local, { ...wanted, time: 100 + second, at: now }, now, false, tuning)
      follow = step.follow
      if (Object.keys(step.correction).length) done.push(step.correction)
      if (step.correction.seek !== undefined) local.time = step.correction.seek
      if (step.correction.rate !== undefined) local.rate = step.correction.rate
      local.time += 2
    }
    return done
  }

  test('the dead band, the filter and the nudge can each be set', () => {
    expect(drifted()).toEqual([{ seek: 100 }])
    expect(drifted({ seekToleranceS: 1.2 })).toEqual([{ rate: NUDGE_RATE }])
    expect(drifted({ seekToleranceS: 1.2, deadBandS: 1.5 })).toEqual([])
    expect(drifted({ seekToleranceS: 1.2, nudgeRate: 1.02 })).toEqual([{ rate: 1.02 }])
    expect(drifted({ seekToleranceS: 1.2, catchUpS: 100 })).toEqual([{ rate: 1.01 }])
    // a filter of seven has not seen enough by the sixth apply after the first
    expect(drifted({ seekToleranceS: 1.2, filterSize: 7 })).toEqual([])
    expect(drifted({ seekToleranceS: 0.5, catchUpLimitS: 0.8 })).toEqual([{ seek: 100 }])
  })
})

const fakeMedia = () => {
  const target = new EventTarget()
  return Object.assign(target, {
    paused: true,
    ended: false,
    seeking: false,
    currentTime: 0,
    playbackRate: 1,
    play: vi.fn(async () => { media.paused = false }),
    pause: vi.fn(() => { media.paused = true }),
  })
}
let media = fakeMedia()
afterEach(() => { vi.useRealTimers(); media = fakeMedia() })

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

describe('linkMedia', () => {
  // the browser pauses a player at its end, and the party must not read that as anyone's pause
  test('says when the player has ended', () => {
    const link = linkMedia(media)
    expect(link.ended()).toBe(false)
    media.ended = true
    expect(link.ended()).toBe(true)
    link.dispose()
  })

  test('says how long the media is', () => {
    const link = linkMedia(Object.assign(media, { duration: 1440 }))
    expect(link.duration()).toBe(1440)
    link.dispose()
  })

  test('reports at the end, as ended', async () => {
    const link = linkMedia(media)
    const heard = vi.fn()
    link.onReport(heard)
    await flush()
    heard.mockClear()
    media.ended = true
    media.dispatchEvent(new Event('ended'))
    expect(heard).toHaveBeenCalledTimes(1)
    expect(link.ended()).toBe(true)
    link.dispose()
  })

  // a resume moves the time alone
  test('a seek puts the player at a time and leaves it paused or playing', () => {
    const link = linkMedia(media)
    link.seek(600)
    expect(media).toMatchObject({ currentTime: 600, paused: true })
    media.paused = false
    link.seek(30)
    expect(media).toMatchObject({ currentTime: 30, paused: false })
    expect(media.play).not.toHaveBeenCalled()
    expect(media.pause).not.toHaveBeenCalled()
    link.dispose()
  })

  test('play starts a paused player (preferring autoplay when provided) and leaves a playing one alone', () => {
    const link = linkMedia(media)
    link.play()
    expect(media.play).toHaveBeenCalledTimes(1)
    media.paused = false
    link.play()
    expect(media.play).toHaveBeenCalledTimes(1)
    link.dispose()

    const autoplay = vi.fn(async () => ({ muted: true }))
    const wrapped = linkMedia(Object.assign(fakeMedia(), { autoplay }))
    wrapped.play()
    expect(autoplay).toHaveBeenCalledTimes(1)
    wrapped.dispose()

    // a media element's own `autoplay` is a boolean attribute, not something to call, and an element is a media
    expectTypeOf<HTMLVideoElement>().toExtend<LinkableMedia>()
    expectTypeOf<HTMLAudioElement>().toExtend<LinkableMedia>()
    const element = Object.assign(fakeMedia(), { autoplay: true })
    const plain = linkMedia(element)
    plain.play()
    plain.apply({ paused: false, time: 0, rate: 1, at: Date.now() })
    expect(element.play).toHaveBeenCalledTimes(2)
    plain.dispose()
  })

  test('a new ear is told where the player is, then every event', async () => {
    const link = linkMedia(media)
    const heard = vi.fn()
    link.onReport(heard)
    await flush()
    expect(heard).toHaveBeenCalledTimes(1)
    expect(heard).toHaveBeenLastCalledWith(expect.objectContaining({ paused: true, time: 0, rate: 1 }))
    media.currentTime = 30
    media.dispatchEvent(new Event('seeked'))
    expect(heard).toHaveBeenLastCalledWith(expect.objectContaining({ time: 30 }))
    link.dispose()
  })

  test('a heartbeat while playing, none while paused, none after dispose', async () => {
    vi.useFakeTimers()
    const link = linkMedia(media)
    const heard = vi.fn()
    link.onReport(heard)
    await vi.advanceTimersByTimeAsync(0)
    heard.mockClear()
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 2)
    expect(heard).not.toHaveBeenCalled()
    media.paused = false
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 2)
    expect(heard).toHaveBeenCalledTimes(2)
    link.dispose()
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 2)
    expect(heard).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('apply seeks only past the tolerance, and plays, pauses and sets the rate only when they differ', () => {
    const link = linkMedia(media)
    const now = Date.now()
    link.apply({ paused: false, time: 100, rate: 1, at: now })
    expect(media.play).toHaveBeenCalledTimes(1)
    expect(Math.abs(media.currentTime - 100)).toBeLessThan(0.5)

    media.paused = false
    media.currentTime = 100.3
    link.apply({ paused: false, time: 100, rate: 1, at: now })
    // inside the tolerance nothing moves: the leader's own player answers an ask with this, and is never corrected after
    expect(media.currentTime, 'inside the tolerance').toBe(100.3)
    expect(media.playbackRate, 'at the asked speed').toBe(1)
    expect(media.play).toHaveBeenCalledTimes(1)

    link.apply({ paused: true, time: 100.3, rate: 1.5, at: now })
    expect(media.pause).toHaveBeenCalledTimes(1)
    expect(media.playbackRate).toBe(1.5)
    link.dispose()
  })

  // the catch-up is planned to end, and nothing has to be applied then for it to: a follower that stopped following
  // would otherwise be left fast for good
  test('follow catches up and goes back to the leader\'s speed on time, with nothing applied meanwhile', async () => {
    vi.useFakeTimers()
    const link = linkMedia(Object.assign(media, { paused: false, currentTime: 100 }))
    // the leader plays on from 100 s and is followed every two seconds, as heartbeats have it; the player stalls 2 s at 10 s
    let leader = 100
    const play = async (seconds: number, follow: boolean) => {
      for (let step = 0; step < seconds * 2; step++) {
        if (follow && step % 4 === 0) link.follow({ paused: false, time: leader, rate: 1, at: Date.now() })
        await vi.advanceTimersByTimeAsync(500)
        leader += 0.5
        media.currentTime += 0.5 * media.playbackRate
      }
    }
    await play(10, true)
    media.currentTime -= 2
    await play(10, true)
    expect(media.playbackRate, 'catching up').toBe(NUDGE_RATE)
    await play(60, false)
    expect(media.playbackRate, 'back at the leader\'s speed').toBe(1)
    expect(Math.abs(leader - media.currentTime)).toBeLessThan(0.1)
    link.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  // a viewer who stopped following and set a speed of their own keeps it
  test('a speed set while a catch-up runs is not undone when the catch-up ends', async () => {
    vi.useFakeTimers()
    const link = linkMedia(Object.assign(media, { paused: false, currentTime: 100 }))
    let leader = 100
    for (let step = 0; step < 40; step++) {
      if (step === 20) media.currentTime -= 2
      if (step % 4 === 0) link.follow({ paused: false, time: leader, rate: 1, at: Date.now() })
      await vi.advanceTimersByTimeAsync(500)
      leader += 0.5
      media.currentTime += 0.5 * media.playbackRate
    }
    expect(media.playbackRate, 'catching up').toBe(NUDGE_RATE)
    media.playbackRate = 1.5
    await vi.advanceTimersByTimeAsync(60_000)
    expect(media.playbackRate).toBe(1.5)
    link.dispose()
  })

  // the mirror says a seek in flight is where it was sent, and sending it again starts the wait over
  test('follow leaves a player whose seek has not landed where it was sent', () => {
    vi.useFakeTimers()
    const link = linkMedia(Object.assign(media, { paused: false, currentTime: 90 }))
    expect(link.follow({ paused: false, time: 100, rate: 1, at: Date.now() })).toEqual({ seek: 100 })
    media.seeking = true
    vi.advanceTimersByTime(5_000)
    expect(link.follow({ paused: false, time: 105, rate: 1, at: Date.now() })).toEqual({})
    expect(media.currentTime).toBe(100)
    link.dispose()
  })

  test('follow leaves an ended player alone unless the leader is somewhere else', () => {
    vi.useFakeTimers()
    const link = linkMedia(Object.assign(media, { paused: true, ended: true, currentTime: 1440 }))
    const now = Date.now()
    link.follow({ paused: false, time: 1440, rate: 1, at: now })
    expect(link.follow({ paused: false, time: 1440.2, rate: 1, at: now })).toEqual({})
    expect(media.play).not.toHaveBeenCalled()
    expect(link.follow({ paused: false, time: 600, rate: 1, at: now })).toEqual({ seek: 600, play: true })
    expect(media.currentTime).toBe(600)
    link.dispose()
  })

  test('says and moves nothing until the media is loaded, then says where it is', async () => {
    vi.useFakeTimers()
    const loading = Object.assign(media, { readyState: 0, paused: false })
    const link = linkMedia(loading)
    const heard = vi.fn()
    link.onReport(heard)
    link.apply({ paused: true, time: 100, rate: 1.5, at: Date.now() })
    expect(link.follow({ paused: true, time: 100, rate: 1.5, at: Date.now() })).toEqual({})
    loading.dispatchEvent(new Event('ratechange'))
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 2)
    expect(heard).not.toHaveBeenCalled()
    expect(loading).toMatchObject({ currentTime: 0, playbackRate: 1, paused: false })

    Object.assign(loading, { readyState: 1, currentTime: 30 })
    loading.dispatchEvent(new Event('loadedmetadata'))
    expect(heard).toHaveBeenCalledTimes(1)
    expect(heard).toHaveBeenCalledWith(expect.objectContaining({ paused: false, time: 30, rate: 1 }))
    expect(link.follow({ paused: false, time: 100, rate: 1, at: Date.now() })).toEqual({ seek: 100 })
    link.dispose()
  })

  // shaka does this, and an app that follows on every report of its own player wrote the speed 131,072 times in 200 ms
  test('leaves the speed alone while an engine holds it at 0 to buffer, and never tells that 0', async () => {
    vi.useFakeTimers()
    let buffering = false
    let speed = 1
    const writes = vi.fn()
    Object.defineProperty(media, 'playbackRate', {
      get: () => buffering ? 0 : speed,
      set: (value: number) => {
        writes(value)
        if (!buffering) speed = value
        media.dispatchEvent(new Event('ratechange'))
      },
    })
    const buffer = (on: boolean) => { buffering = on; media.dispatchEvent(new Event('ratechange')) }
    Object.assign(media, { paused: false, currentTime: 100 })
    const link = linkMedia(media)
    const heard = vi.fn()
    const leader = { paused: false, time: 100, rate: 1.5, at: Date.now() }
    link.onReport(state => { heard(state); link.follow(leader) })
    await vi.advanceTimersByTimeAsync(0)
    expect(speed).toBe(1.5)
    writes.mockClear()
    heard.mockClear()

    buffer(true)
    link.apply({ ...leader, rate: 1.25 })
    expect(link.follow({ ...leader, rate: 1.25 })).toEqual({})
    media.dispatchEvent(new Event('seeked'))
    // where it is, twice, and at the speed it will go on with; the heartbeat would only say that it stands still
    expect(heard.mock.calls.map(([state]) => state.rate)).toEqual([1.5, 1.5])
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 2)
    expect(heard).toHaveBeenCalledTimes(2)
    expect(writes).not.toHaveBeenCalled()

    speed = 1
    buffer(false)
    expect(speed).toBe(1.5)
    link.dispose()
  })

  test('a start refused for its sound is tried again without, and any other refusal is left alone', async () => {
    const refusing = (name: string, muted?: boolean) => {
      const refused = Object.assign(fakeMedia(), muted === undefined ? {} : { muted })
      refused.play.mockImplementation(async () => { refused.paused = false })
      refused.play.mockImplementationOnce(async () => { throw Object.assign(new Error('no'), { name }) })
      return refused
    }
    const play = async (refused: ReturnType<typeof refusing>) => {
      const link = linkMedia(refused)
      link.follow({ paused: false, time: 0, rate: 1, at: Date.now() })
      await flush()
      link.dispose()
      return { plays: refused.play.mock.calls.length, muted: (refused as LinkableMedia).muted, paused: refused.paused }
    }
    expect(await play(refusing('NotAllowedError', false))).toEqual({ plays: 2, muted: true, paused: false })
    // the leader paused before this one had started
    expect(await play(refusing('AbortError', false))).toEqual({ plays: 1, muted: false, paused: true })
    expect(await play(refusing('NotAllowedError', true))).toEqual({ plays: 1, muted: true, paused: true })
    expect(await play(refusing('NotAllowedError'))).toEqual({ plays: 1, muted: undefined, paused: true })
    // refused without sound as well: whoever presses play then has to hear it
    const never = refusing('NotAllowedError', false)
    never.play.mockImplementation(async () => { throw Object.assign(new Error('no'), { name: 'NotAllowedError' }) })
    expect(await play(never)).toEqual({ plays: 2, muted: false, paused: true })
  })

  test('disposed in the middle of a catch-up it leaves the leader\'s speed, and a person\'s own', async () => {
    vi.useFakeTimers()
    for (const own of [undefined, 1.75]) {
      Object.assign(media, { paused: false, currentTime: 100, playbackRate: 1.25 })
      const link = linkMedia(media)
      let leader = 100
      for (let beat = 0; beat < 9; beat++) {
        if (beat === 2) media.currentTime -= 2
        link.follow({ paused: false, time: leader, rate: 1.25, at: Date.now() })
        await vi.advanceTimersByTimeAsync(2_000)
        leader += 2.5
        media.currentTime += 2 * media.playbackRate
      }
      expect(media.playbackRate, 'catching up').toBeGreaterThan(1.25)
      if (own) media.playbackRate = own
      link.dispose()
      expect(media.playbackRate).toBe(own ?? 1.25)
      expect(vi.getTimerCount()).toBe(0)
    }
  })

  // as shaka does it: 0 to buffer, a speed set meanwhile is kept, and the last one given is back afterwards
  test('disposed while the engine holds the speed at 0, a catch-up still leaves the leader\'s speed', async () => {
    vi.useFakeTimers()
    let holding = false
    let given = 1.25
    const engine = Object.defineProperty(Object.assign(fakeMedia(), { paused: false, currentTime: 100 }), 'playbackRate', {
      get: () => holding ? 0 : given,
      set: (rate: number) => { given = rate },
    })
    const link = linkMedia(engine)
    let leader = 100
    for (let beat = 0; beat < 9; beat++) {
      if (beat === 2) engine.currentTime -= 2
      link.follow({ paused: false, time: leader, rate: 1.25, at: Date.now() })
      await vi.advanceTimersByTimeAsync(2_000)
      leader += 2.5
      engine.currentTime += 2 * engine.playbackRate
    }
    expect(engine.playbackRate, 'catching up').toBeGreaterThan(1.25)
    holding = true
    link.dispose()
    holding = false
    expect(engine.playbackRate).toBe(1.25)
  })

  test('dispose stops the ears and runs the close it was given', () => {
    const onClose = vi.fn()
    const link = linkMedia(media, { onClose })
    const heard = vi.fn()
    link.onReport(heard)
    link.dispose()
    media.dispatchEvent(new Event('play'))
    expect(heard).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  test('heartbeatMs sets how often a playing player reports', async () => {
    vi.useFakeTimers()
    const link = linkMedia(Object.assign(media, { paused: false }), { heartbeatMs: 1_000 })
    const heard = vi.fn()
    link.onReport(heard)
    await vi.advanceTimersByTimeAsync(0)
    heard.mockClear()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(heard).toHaveBeenCalledTimes(3)
    link.dispose()
  })

  describe('holdMs', () => {
    /** A video that leads, and what it told since the last look: where it was, and whether as paused. */
    const leading = async (state: Partial<typeof media> & { readyState?: number }, holdMs = 1_000) => {
      vi.useFakeTimers()
      const video = Object.assign(media, { readyState: 4, paused: false }, state)
      const link = linkMedia(video, { holdMs })
      const heard = vi.fn()
      link.onReport(heard)
      await vi.advanceTimersByTimeAsync(0)
      return {
        video,
        link,
        told: () => heard.mock.calls.splice(0).map(([{ time, paused }]) => [Math.round(time), paused ? 'paused' : 'playing']),
        speeds: () => heard.mock.calls.map(([{ rate }]) => rate),
        now: (changes: Partial<typeof video>, ...events: string[]) => {
          Object.assign(video, changes)
          for (const event of events) video.dispatchEvent(new Event(event))
        },
        /** the video goes on for so many seconds */
        plays: async (seconds: number) => {
          for (let tick = 0; tick < seconds * 20; tick++) {
            video.currentTime += video.playbackRate / 20
            await vi.advanceTimersByTimeAsync(50)
          }
        },
        stands: (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1_000),
      }
    }

    // each as measured with a real video whose data stopped for 4 s
    const ways = {
      'every engine with shaka, and Chromium with a plain file': [{ readyState: 2 }, { readyState: 3 }, 4],
      'Firefox with a plain file, which does not say `waiting`': [{}, {}, 4],
      'a player that has no readyState': [{ readyState: undefined }, {}, 4],
      // it says by itself that it stands, and its heartbeat is silent
      'an engine that holds the speed at 0': [{ playbackRate: 0 }, { playbackRate: 1.5 }, 0],
    } as const
    test.for(Object.entries(ways))('a video that runs dry is told as paused after a while, and again once it goes on: %s', async ([, [dry, on, beats]]) => {
      const { told, speeds, now, plays, stands } = await leading({ currentTime: 27, playbackRate: 1.5 })
      await plays(2)
      expect(told()).toEqual([[27, 'playing']])
      now(dry, 'waiting')
      await stands(0.9)
      expect(told()).toEqual([])
      await stands(0.4)
      expect(speeds()).toEqual([1.5])
      expect(told()).toEqual([[30, 'paused']])
      await stands(20)
      // the heartbeat, for whoever missed it
      expect(told()).toEqual(Array.from({ length: beats }, () => [30, 'paused']))
      now(on, 'playing')
      await plays(0.3)
      expect(told()).toEqual([[30, 'playing']])
      await plays(6)
      expect(told().map(([, as]) => as)).toEqual(['playing'])
    })

    test('waits as long as it was told to, and with 0 not at all', async () => {
      const patient = await leading({ currentTime: 30 }, 3_000)
      patient.told()
      await patient.stands(2.9)
      expect(patient.told()).toEqual([])
      await patient.stands(0.4)
      expect(patient.told()).toEqual([[30, 'paused']])
      patient.link.dispose()
      media = fakeMedia()
      const { told, now, stands } = await leading({ currentTime: 30 }, 0)
      now({ readyState: 2 }, 'waiting')
      await stands(12)
      expect(told()).toEqual([[30, 'playing'], [30, 'playing'], [30, 'playing']])
    })

    // a tab in the background looks once a second, so a hiccup of 0.1 s can fall on a look
    test('a video whose time moves plays, whatever its readyState says', async () => {
      const { told, now, plays } = await leading({ currentTime: 30 })
      told()
      now({ readyState: 2 })
      await plays(4)
      expect(told()).toEqual([])
      now({ readyState: 4 })
      await plays(4)
      expect(told().map(([, as]) => as)).toEqual(['playing'])
    })

    test('says nothing of a short stall', async () => {
      const { told, now, plays, stands } = await leading({ currentTime: 30 })
      await plays(0.5)
      told()
      now({ readyState: 2 }, 'waiting')
      await stands(0.9)
      now({ readyState: 4 }, 'playing')
      await plays(1)
      expect(told()).toEqual([])
    })

    test('a jump to where nothing is loaded takes the others along after a while, and they go on together', async () => {
      // WebKit keeps a readyState of 4 meanwhile
      for (const readyState of [1, 4]) {
        media = fakeMedia()
        const { told, now, plays, stands, link } = await leading({ currentTime: 30 })
        await plays(0.5)
        told()
        now({ currentTime: 90, readyState, seeking: true }, 'seeking')
        await stands(0.9)
        expect(told()).toEqual([])
        await stands(0.6)
        expect(told()).toEqual([[90, 'paused']])
        // and from there to another place, which is no going on
        now({ currentTime: 200 }, 'seeking')
        await stands(1.4)
        expect(told()).toEqual([[200, 'paused']])
        now({ readyState: 4, seeking: false }, 'seeked')
        told()
        await plays(0.3)
        expect(told()).toEqual([[200, 'playing']])
        link.dispose()
      }
    })

    test('a video that is loaded anew is told where it ends up, never the 0 it begins at', async () => {
      // the last one stood already, and its length is known at once
      for (const [paused, stood, gone] of [[false, 0, 3], [true, 0, 3], [false, 2, 0.01]] as const) {
        media = fakeMedia()
        const { told, now, stands, plays, link } = await leading({ currentTime: 44, paused })
        expect(told()).toEqual([[44, paused ? 'paused' : 'playing']])
        await stands(stood)
        told()
        now({ readyState: 0, currentTime: 0 }, 'emptied')
        await stands(gone)
        now({ readyState: 1 }, 'loadedmetadata')
        await stands(0.5)
        now({ currentTime: 44 }, 'seeking')
        expect(told()).toEqual([])
        now({ readyState: 4 }, 'seeked')
        await (paused ? stands(0.3) : plays(0.3))
        expect(told()).toEqual([[44, paused ? 'paused' : 'playing']])
        link.dispose()
      }
    })

    // `preload="metadata"`, and every phone until its person presses play
    test('a paused video of which only the length is known is told after a while, and play once it plays', async () => {
      const { told, now, stands, plays } = await leading({ paused: true, readyState: 1, currentTime: 12 })
      expect(told()).toEqual([])
      await stands(1.3)
      expect(told()).toEqual([[12, 'paused']])
      now({ paused: false }, 'play')
      await stands(0.5)
      now({ readyState: 4 }, 'playing')
      await plays(0.3)
      expect(told().at(-1)).toEqual([12, 'playing'])
    })

    test('a video that is there before the time is up is told as soon as it is', async () => {
      for (const paused of [false, true]) {
        media = fakeMedia()
        const { told, now, stands, link } = await leading({ paused, readyState: 0 })
        await stands(3)
        now({ readyState: 1, currentTime: 44 }, 'loadedmetadata')
        await stands(0.5)
        expect(told()).toEqual([])
        now({ readyState: 4 }, 'canplay')
        await stands(0.25)
        expect(told()).toEqual([[44, paused ? 'paused' : 'playing']])
        link.dispose()
      }
    })

    test('a pause and the end are told at once, and after dispose nothing', async () => {
      const { told, now, stands, plays, link } = await leading({ currentTime: 12 })
      await plays(1)
      told()
      // at the end there is nothing ahead
      now({ paused: true, ended: true, readyState: 2 }, 'pause')
      expect(told()).toEqual([[13, 'paused']])
      await stands(20)
      expect(told()).toEqual([])
      now({ paused: false, readyState: 2 }, 'play')
      link.dispose()
      await stands(20)
      expect(told()).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  test('tuning reaches apply and follow', () => {
    const link = linkMedia(Object.assign(media, { paused: false, currentTime: 99 }), { tuning: { seekToleranceS: 2 } })
    link.apply({ paused: false, time: 100, rate: 1, at: Date.now() })
    expect(media.currentTime).toBe(99)
    expect(link.follow({ paused: false, time: 100, rate: 1, at: Date.now() })).toEqual({})
    link.dispose()
  })
})
