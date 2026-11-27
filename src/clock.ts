/** One round trip to the leader: what it cost, and what it says the leader's clock reads relative to this one. */
export type ClockSample = {
  /** the round trip in milliseconds; the lower it is, the tighter the bound on the offset */
  rtt: number
  /** add this to a local timestamp to get the leader's clock */
  offset: number
}

/** A round trip slower than this says more about the network than about the clock, so it is not kept. */
export const MAX_USABLE_RTT_MS = 4_000

/**
 * A sample from one exchange (Cristian's algorithm).
 *
 * `sent` and `received` are this clock's, `leaderAt` is the leader's at the moment it replied. The reply
 * happened somewhere inside the round trip, and the best estimate is the middle: the error is bounded by
 * half the round trip, whatever the asymmetry.
 */
export const clockSample = (sent: number, leaderAt: number, received: number): ClockSample => ({
  rtt: received - sent,
  offset: leaderAt - (sent + received) / 2,
})

/**
 * The sample to believe out of several: the fastest usable round trip, not the average.
 *
 * The error in a sample is bounded by half its round trip, so the quickest exchange is the most accurate
 * and averaging it with slower ones can only widen the bound. A negative round trip or one over
 * `maxRttMs` is never chosen.
 */
export const bestSample = (samples: readonly ClockSample[], maxRttMs: number = MAX_USABLE_RTT_MS): ClockSample | undefined =>
  samples.reduce<ClockSample | undefined>(
    (best, sample) => sample.rtt >= 0 && sample.rtt <= maxRttMs && (!best || sample.rtt < best.rtt) ? sample : best,
    undefined,
  )

/** A leader timestamp on this clock. With an offset of 0 it is the identity. */
export const toLocalTime = (leaderAt: number, offset: number): number => leaderAt - offset

/** A local timestamp on the leader's clock. */
export const toLeaderTime = (localAt: number, offset: number): number => localAt + offset
