/** What a player is doing, as a follower is told it. `at` is the clock of whoever said it. */
export type PlaybackState = {
  paused: boolean
  /** the media position in seconds */
  time: number
  rate: number
  /** when the player was there, in milliseconds */
  at: number
}

/** The local player, as much of it as a correction reads; `seeking` while a seek it was sent has not landed. */
export type LocalPlayback = { paused: boolean, time: number, rate: number, seeking?: boolean }

/** What to do to a local player so it matches the leader's. Each field is present only when it has to change. */
export type PlaybackCorrection = { seek?: number, play?: true, pause?: true, rate?: number }

/**
 * The gap past which a player is seeked to where it was asked to be, in seconds. Under it a seek would
 * buy nothing and cost a visible stall.
 */
export const SEEK_TOLERANCE_S = 0.5

/**
 * The drift past which a follower seeks even though the leader only played on, in seconds; under it, and
 * outside DEAD_BAND_S, it catches up by speed instead. A seek is a visible jump and a stall to re-buffer,
 * while a catch-up closes 3 s in a minute with nothing to see.
 */
export const CATCH_UP_LIMIT_S = 3

/**
 * The drift a follower leaves alone, in seconds: under it two viewers cannot tell they are apart. What a
 * follower measures is off by up to a quarter second on each side (a player says its time as of its last
 * `timeupdate`, 250 ms apart in Chrome), plus what the message's delay leaves. Measured in stub on
 * 2026-11-05: a band of 0.25 s once caught up on that alone in twelve ten-minute runs with no drift, 0.3 s
 * never did, and 0.4 s keeps a margin.
 */
export const DEAD_BAND_S = 0.4

/**
 * How many drifts a follower reads before it believes one: the median of the last FILTER_SIZE since its
 * player last changed, so one late report moves nothing.
 */
export const FILTER_SIZE = 5

/**
 * How long a catch-up runs, in seconds, and the most it moves off the leader's speed. The speed is the
 * drift over CATCH_UP_S, so a small drift is closed gently, and a large one at NUDGE_RATE for as long as
 * it takes: 5% is under what a viewer hears, with the browser keeping the pitch.
 */
export const CATCH_UP_S = 10
export const NUDGE_RATE = 1.05

/** How often a linked player reports while it plays, so a follower that drifts is corrected. */
export const HEARTBEAT_MS = 5_000

/**
 * How long a follower's player is still answering a correction that played, paused or seeked it, so a
 * report inside it is that correction and never read as a person.
 */
export const SETTLE_MS = 2_000

/** The numbers a correction runs on. Each one defaults to the constant of the same name. */
export type PlaybackTuning = {
  seekToleranceS: number
  catchUpLimitS: number
  deadBandS: number
  filterSize: number
  catchUpS: number
  nudgeRate: number
}

const tuned = (tuning: Partial<PlaybackTuning> | undefined): PlaybackTuning => ({
  seekToleranceS: tuning?.seekToleranceS ?? SEEK_TOLERANCE_S,
  catchUpLimitS: tuning?.catchUpLimitS ?? CATCH_UP_LIMIT_S,
  deadBandS: tuning?.deadBandS ?? DEAD_BAND_S,
  filterSize: tuning?.filterSize ?? FILTER_SIZE,
  catchUpS: tuning?.catchUpS ?? CATCH_UP_S,
  nudgeRate: tuning?.nudgeRate ?? NUDGE_RATE,
})

/** Whether a value is a playback state a follower could act on: finite, a position of 0 or more, a speed in (0, 16]. */
export const isPlaybackState = (value: unknown): value is PlaybackState => {
  if (!value || typeof value !== 'object') return false
  const state = value as Record<string, unknown>
  return typeof state.paused === 'boolean'
    && typeof state.time === 'number' && Number.isFinite(state.time) && state.time >= 0
    && typeof state.rate === 'number' && Number.isFinite(state.rate) && state.rate > 0 && state.rate <= 16
    && typeof state.at === 'number' && Number.isFinite(state.at)
}

export const sameRate = (a: number, b: number): boolean => Math.abs(a - b) <= 0.001

const MAX_TRANSIT_MS = 2_000

/**
 * Where a player is now, from where it said it was.
 *
 * `state.at` is the sender's clock and `now` is this one. When `measured` (the two were reconciled, see
 * `toLocalTime` in ./clock) their difference is transit alone and is applied in full. Unmeasured it is
 * skew plus transit with no way to tell them apart, so it is capped at 2 s. Paused players do not move.
 */
export const expectedTime = (state: PlaybackState, now: number, measured = false): number => {
  if (state.paused) return state.time
  const raw = Math.max(now - state.at, 0)
  const elapsed = (measured ? raw : Math.min(raw, MAX_TRANSIT_MS)) / 1000
  return state.time + elapsed * state.rate
}

/**
 * A state heard a while ago, moved to where that player is now.
 *
 * `receivedAt` and `now` are the same clock, so the gap between them is playback time with no skew in
 * it. A follower re-applies a state whenever its own player reports, which can be many seconds after the
 * state arrived; re-applying it as received would seek back by that much every time.
 */
export const advance = (state: PlaybackState, receivedAt: number, now: number): PlaybackState => ({
  ...state,
  time: state.paused ? state.time : state.time + Math.max(0, now - receivedAt) / 1000 * state.rate,
  at: now,
})

/** What to do to `local` so it matches `wanted` at once: seek past the tolerance, play, pause and take its speed. */
export const playbackCorrection = (
  local: LocalPlayback,
  wanted: PlaybackState,
  now: number,
  measured = false,
  tuning?: Partial<PlaybackTuning>,
): PlaybackCorrection => {
  const correction: PlaybackCorrection = {}
  const target = expectedTime(wanted, now, measured)
  if (Math.abs(target - local.time) > tuned(tuning).seekToleranceS) correction.seek = target
  if (wanted.paused && !local.paused) correction.pause = true
  if (!wanted.paused && local.paused) correction.play = true
  if (!sameRate(local.rate, wanted.rate)) correction.rate = wanted.rate
  return correction
}

// a player's time never runs back by itself, so this is only slack
const RUNS_BACK_S = 0.05

/** What a follower's correction keeps from one apply to the next. */
export type Follow = {
  /** where the leader's player was at the last apply, on this clock */
  heard: PlaybackState
  /** where this player was left at the last apply */
  played: PlaybackState
  /** the drifts measured since the player last changed, newest last, in seconds */
  drifts: number[]
  /** the catch-up running: its speed, held until `until` on this clock */
  catchUp?: { rate: number, until: number }
  /** a seek this player was sent, until it is read once it landed: how far past the leader it aimed, in seconds */
  seek?: { aim: number }
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/**
 * What to do to a follower's `local` player to keep it with the leader's, and what to remember for the
 * next apply. `wanted.at` is on this clock.
 *
 * When `exact`, when the leader seeked, paused or resumed since the last apply, when this player jumped
 * by itself, or on the first apply, it is `playbackCorrection`: the follower goes where the leader is at
 * once. Otherwise the follower is the one that drifted, and it is left alone inside the dead band. A
 * drift that stays outside it (the median of the last `filterSize` readings) is closed by a catch-up: a
 * speed scaled to the drift, held until dead reckoning says the gap is closed, then the leader's speed
 * again. Only past the catch-up limit does it seek. A paused player is never caught up, and one still
 * seeking is neither read nor sent again. A seek that landed far behind tells what the next costs, so
 * that one aims as far past the leader.
 *
 * Drifts and limits are in seconds of the leader playing, not of media: at 2x a reading is off by twice
 * the media.
 */
export const followCorrection = (
  follow: Follow | undefined,
  local: LocalPlayback,
  wanted: PlaybackState,
  now: number,
  exact = false,
  tuning?: Partial<PlaybackTuning>,
): { correction: PlaybackCorrection, follow: Follow } => {
  const { seekToleranceS, catchUpLimitS, deadBandS, filterSize, catchUpS, nudgeRate } = tuned(tuning)
  const target = expectedTime(wanted, now, true)
  const drift = (target - local.time) / wanted.rate
  const slack = seekToleranceS * wanted.rate
  const heard = { ...wanted, time: target, at: now }
  // a stall stands still, so it never reads as this player jumping
  const moved = exact || !follow || follow.heard.paused !== wanted.paused || Math.abs(expectedTime(follow.heard, now, true) - target) > slack ||
    local.time < follow.played.time - RUNS_BACK_S || local.time > expectedTime(follow.played, now, true) + slack
  const correction = playbackCorrection(local, wanted, now, true, tuning)
  if (Math.abs(drift) <= (moved ? seekToleranceS : local.seeking ? Infinity : catchUpLimitS)) delete correction.seek
  // read once a seek landed, the drift is what that seek cost beyond what it aimed, so the next aims that far ahead
  const aim = !moved && correction.seek !== undefined && follow?.seek ? Math.max(0, drift + follow.seek.aim) : 0
  if (correction.seek !== undefined) correction.seek += aim * wanted.rate

  let next: Omit<Follow, 'played'>
  if (!follow || moved || !sameRate(follow.heard.rate, wanted.rate) || local.paused || local.seeking || correction.seek !== undefined) next = { heard, drifts: [] }
  else if (follow.catchUp && now < follow.catchUp.until) next = { ...follow, heard }
  else {
    const drifts = [...follow.drifts, drift].slice(-filterSize)
    const filtered = drifts.length === filterSize ? median(drifts) : 0
    if (Math.abs(filtered) > deadBandS) {
      // behind the leader runs fast, ahead of it runs slow, either side of the leader's own speed
      const speed = Math.min(Math.abs(filtered) / catchUpS, nudgeRate - 1)
      const rate = wanted.rate * (filtered > 0 ? 1 + speed : 1 / (1 + speed))
      next = { heard, drifts: [], catchUp: { rate, until: now + Math.abs(filtered * wanted.rate / (rate - wanted.rate)) * 1000 } }
    } else next = { heard, drifts }
  }

  const rate = next.catchUp?.rate ?? wanted.rate
  if (sameRate(local.rate, rate)) delete correction.rate
  else correction.rate = rate
  const played = { paused: correction.pause ?? (local.paused && !correction.play), time: correction.seek ?? local.time, rate, at: now }
  const seek = correction.seek !== undefined ? { aim } : local.seeking ? follow?.seek : undefined
  return { correction, follow: { ...next, played, seek } }
}

/** The media surface a link reads and drives: an `HTMLMediaElement`, or anything shaped like one. */
export type LinkableMedia = EventTarget & {
  paused: boolean
  ended?: boolean
  seeking?: boolean
  muted?: boolean
  /** 0 until the media is loaded; a player without it counts as loaded */
  readyState?: number
  duration?: number
  currentTime: number
  playbackRate?: number
  play: () => Promise<void>
  /**
   * As a method (a remote player's), `play` that mutes when the document will not start sound without a
   * gesture, and it is used instead of `play`. A media element's boolean attribute is left alone.
   */
  autoplay?: boolean | (() => Promise<unknown>)
  pause: () => void
}

/** A player a party can hear and move. Until its media is loaded it says nothing, and `apply` and `follow` do nothing. */
export type PlaybackLink = {
  /** Make the player match `state` at once. `measured` says `state.at` is on this clock rather than the sender's. */
  apply: (state: PlaybackState, measured?: boolean) => void
  /** Put the player at `time` and change nothing else. */
  seek: (time: number) => void
  /** Start playback if paused; without sound where the browser refuses to start it with sound. */
  play: () => void
  /**
   * Keep the player with a leader whose player is at `state`, `state.at` on this clock, as a follower does
   * on every state it hears and every report of its own (see `followCorrection`), and say what it did.
   * `exact` puts it where the leader is at once.
   */
  follow: (state: PlaybackState, exact?: boolean) => PlaybackCorrection
  /** Every report the player makes, and one right away, or as soon as its media is loaded; returns the unsubscribe. */
  onReport: (listener: (state: PlaybackState) => void) => () => void
  /** Whether the player reached the end, where the browser pauses it on its own: that pause is nobody's. */
  ended: () => boolean
  /** The media's length in seconds, 0 before it is known. */
  duration: () => number
  dispose: () => void
}

export type LinkMediaOptions = {
  /** called once, on `dispose` */
  onClose?: () => void
  /** how often the player reports while it plays, `HEARTBEAT_MS` by default */
  heartbeatMs?: number
  /**
   * For the leader: a player that should play and has stood still for this long, as it loads, is reported as paused, so that
   * the others wait with it. While it loads and the time is not up yet it reports nothing. The time of a player that plays has to
   * move more often than this. 0, the default, is off.
   */
  holdMs?: number
  tuning?: Partial<PlaybackTuning>
}

// the player events a change of state rides on; the heartbeat covers drift between them
const EVENTS = ['loadedmetadata', 'play', 'pause', 'seeked', 'ratechange', 'ended'] as const

/** How often a player with `holdMs` is looked at. */
const LOOK_MS = 250

/**
 * A media as a link: it reports on every event a person can cause and every `heartbeatMs` while playing,
 * and applies or follows a state by the rules above.
 */
export const linkMedia = (media: LinkableMedia, options: LinkMediaOptions = {}): PlaybackLink => {
  const listeners = new Set<(state: PlaybackState) => void>()
  // An engine may hold the speed at 0 while it buffers, and put it back at 0 when anything else is written. So a 0 is
  // never told, which leaves the speed the player had, and never overwritten.
  let rate = 1
  const read = (): PlaybackState => {
    rate = media.playbackRate || rate
    return { paused: media.paused, time: media.currentTime, rate, at: Date.now() }
  }
  const { holdMs = 0 } = options
  const loaded = () => !media.seeking && (media.readyState ?? 4) > (media.paused ? 1 : 2)
  // Whether it has stood still for `holdMs`. Only its time tells: on January 2, 2027 Firefox 153 in the middle of a plain file, and WebKit
  // 26.5 at the start of one and in a seek with shaka, stood for seconds with a `readyState` of 3 or 4 and without `waiting`.
  let place = media.currentTime
  let since = Date.now()
  const stands = () => {
    if (media.readyState === 0 || media.currentTime !== place || (media.paused && loaded())) since = Date.now()
    place = media.currentTime
    return holdMs > 0 && Date.now() - since >= holdMs
  }
  // whether it was last told as standing, and whether a report waits until it is loaded
  let stood = false
  let due = false
  const report = () => {
    const held = stands()
    if (media.readyState === 0) return
    due = holdMs > 0 && !held && !loaded()
    if (due) return
    stood = held
    const state = read()
    if (held) state.paused = true
    for (const listener of Array.from(listeners)) listener(state)
  }
  for (const event of EVENTS) media.addEventListener(event, report)
  const heartbeat = setInterval(() => { if (!media.paused && media.playbackRate !== 0) report() }, options.heartbeatMs ?? HEARTBEAT_MS)
  const looking = holdMs > 0 ? setInterval(() => { if (due || stands() !== stood) report() }, LOOK_MS) : undefined
  const start = () => {
    if (typeof media.autoplay === 'function') return void media.autoplay().catch(() => {})
    media.play().catch((error: unknown) => {
      // The browser wants a click before sound. Any other refusal, like a pause that came first, is not about sound.
      if ((error as Error | undefined)?.name !== 'NotAllowedError' || media.muted !== false) return
      media.muted = true
      media.play().catch(() => { media.muted = false })
    })
  }
  const move = (correction: PlaybackCorrection) => {
    if (media.playbackRate === 0) delete correction.rate
    if (correction.seek !== undefined) media.currentTime = correction.seek
    if (correction.rate !== undefined) media.playbackRate = correction.rate
    if (correction.pause) media.pause()
    if (correction.play) start()
  }
  let following: Follow | undefined
  // a catch-up ends on time whether or not anything is applied by then, and with the link
  let caughtUp: ReturnType<typeof setTimeout> | undefined
  let endCatchUp = () => {}
  return {
    apply: (wanted, measured) => {
      if (media.readyState !== 0) move(playbackCorrection(read(), wanted, Date.now(), measured, options.tuning))
    },
    seek: time => { media.currentTime = time },
    play: () => { if (media.paused) start() },
    follow: (wanted, exact) => {
      if (media.readyState === 0) return {}
      const now = Date.now()
      const { correction, follow } = followCorrection(following, { ...read(), seeking: media.seeking }, wanted, now, exact, options.tuning)
      following = follow
      clearTimeout(caughtUp)
      const { catchUp } = follow
      // an engine that holds the speed at 0 to buffer goes back to the last one it was given
      endCatchUp = () => { if (catchUp && (media.playbackRate === 0 || sameRate(media.playbackRate ?? 1, catchUp.rate))) media.playbackRate = wanted.rate }
      if (catchUp) caughtUp = setTimeout(endCatchUp, catchUp.until - now)
      // play() on an ended player starts it over from 0: it follows the leader only somewhere else
      if (media.ended && correction.seek === undefined) return {}
      move(correction)
      return correction
    },
    // a new ear is answered with where the player is now, not at its next event
    onReport: listener => { listeners.add(listener); queueMicrotask(report); return () => { listeners.delete(listener) } },
    ended: () => media.ended ?? false,
    duration: () => media.duration ?? 0,
    dispose: () => {
      for (const event of EVENTS) media.removeEventListener(event, report)
      clearInterval(heartbeat)
      clearInterval(looking)
      clearTimeout(caughtUp)
      endCatchUp()
      listeners.clear()
      options.onClose?.()
    },
  }
}
