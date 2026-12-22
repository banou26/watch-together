/**
 * What crosses the room, as data. Every frame is one text message `{ wt: 1, t, ... }`.
 *
 * `leader` hands the lead to `to`, and counts only from the owner or the current leader. `leader.sync`
 * tells a late or reloaded member who leads and since which room `seq` (`before`: in the count of the room before it
 * ended and began again), and whose party it is: `owner`, with `guess` when the sender was never told and only took
 * the room's owner for it. Versions before 0.0.4 leave the last three out. `ping` and `pong` time a round trip to
 * the leader (see clock.ts). `name` is what the sender wants to be called. `social` carries one opaque
 * `@banou/social` frame. `rpc` carries one osra message to `to` on channel `ch`, and `rpc.err` refuses one. `f` is a
 * broadcast of feature `f`.
 */
export type WireMessage =
  | { wt: 1, t: 'leader', to: string }
  | { wt: 1, t: 'leader.sync', leaderId: string, sinceSeq: number, before: number, owner?: string, guess: boolean }
  | { wt: 1, t: 'ping', n: number, at: number }
  | { wt: 1, t: 'pong', n: number, at: number, leader: number }
  | { wt: 1, t: 'name', name: string }
  | { wt: 1, t: 'social', p: string }
  | { wt: 1, t: 'rpc', to: string, ch: string, m: object }
  | { wt: 1, t: 'rpc.err', to: string, ch: string, code: 'no-channel' | 'reset', uuid?: string }
  | { wt: 1, t: 'f', f: string, d: unknown }

export const NAME_MAX_CHARS = 32
export const SOCIAL_MAX_CHARS = 3_500
export const ID_MAX_CHARS = 256
export const CHANNEL_MAX_CHARS = 128

/** A name as the wire carries it: one line, spaces collapsed, bounded, and nothing when empty. */
export const displayName = (raw: string | undefined | null): string | undefined => {
  const name = raw?.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX_CHARS).trim()
  return name ? name : undefined
}

export const encodeWireMessage = (message: WireMessage): string => JSON.stringify(message)

// finite is load bearing: a NaN anywhere in the clock arithmetic turns every target time into NaN
const isStamp = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const isSeq = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max
export const isId = (value: unknown): value is string => isText(value, ID_MAX_CHARS)
export const isChannelName = (value: unknown): value is string => isText(value, CHANNEL_MAX_CHARS)

/** A room message as a frame, or nothing for every way it can be wrong: not JSON, another version, a field short. */
export const decodeWireMessage = (text: string): WireMessage | undefined => {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return undefined }
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Record<string, unknown>
  if (value.wt !== 1) return undefined

  switch (value.t) {
    case 'leader':
      return isId(value.to) ? { wt: 1, t: 'leader', to: value.to } : undefined
    case 'leader.sync':
      return isId(value.leaderId) && isSeq(value.sinceSeq)
        ? {
          wt: 1, t: 'leader.sync', leaderId: value.leaderId, sinceSeq: value.sinceSeq, before: isSeq(value.before) ? value.before : 0,
          ...isId(value.owner) ? { owner: value.owner } : {}, guess: value.guess === true,
        }
        : undefined
    case 'ping':
      return isStamp(value.n) && isStamp(value.at) ? { wt: 1, t: 'ping', n: value.n, at: value.at } : undefined
    case 'pong':
      return isStamp(value.n) && isStamp(value.at) && isStamp(value.leader)
        ? { wt: 1, t: 'pong', n: value.n, at: value.at, leader: value.leader }
        : undefined
    case 'name': {
      const name = typeof value.name === 'string' ? displayName(value.name) : undefined
      return name ? { wt: 1, t: 'name', name } : undefined
    }
    case 'social':
      return isText(value.p, SOCIAL_MAX_CHARS) ? { wt: 1, t: 'social', p: value.p } : undefined
    case 'rpc':
      return isId(value.to) && isChannelName(value.ch) && typeof value.m === 'object' && value.m !== null
        ? { wt: 1, t: 'rpc', to: value.to, ch: value.ch, m: value.m }
        : undefined
    case 'rpc.err': {
      if (!isId(value.to) || !isChannelName(value.ch)) return undefined
      if (value.code !== 'no-channel' && value.code !== 'reset') return undefined
      if (value.uuid !== undefined && !isId(value.uuid)) return undefined
      return {
        wt: 1, t: 'rpc.err', to: value.to, ch: value.ch, code: value.code,
        ...value.uuid !== undefined ? { uuid: value.uuid } : {},
      }
    }
    case 'f':
      return isChannelName(value.f) ? { wt: 1, t: 'f', f: value.f, d: value.d } : undefined
    default:
      return undefined
  }
}
