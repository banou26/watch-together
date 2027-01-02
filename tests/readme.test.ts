// Apps copy the guide's playback feature as it stands, so the tests run it out of the guide.
import type { Feature, LinkableMedia, LinkMediaOptions, PlaybackLink } from '../src'

import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test'

import * as library from '../src'
import { createFakeRoomHub, member, settle } from './helpers/fake-room'

const guide = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
const sample = guide.match(/```ts\n(import type \{ PlaybackLink[^]*?)\nconst link = /)![1]!
// oxlint-disable-next-line typescript/no-implied-eval -- our own guide
const playback = new Function(
  ...Object.keys(library),
  `${stripTypeScriptTypes(sample.replace(/^import .*$/gm, ''))}\nreturn playback`,
)(...Object.values(library)) as (link: PlaybackLink) => Feature<unknown>

const player = () => {
  const media = Object.assign(new EventTarget(), {
    paused: true, readyState: 4, duration: 1_000, currentTime: 100, playbackRate: 1,
    /** a locked phone plays nothing */
    locked: false,
    play: async () => {
      if (media.locked) throw new DOMException('the page is hidden', 'NotAllowedError')
      if (media.paused) { media.paused = false; media.dispatchEvent(new Event('play')) }
    },
    pause: () => { if (!media.paused) { media.paused = true; media.dispatchEvent(new Event('pause')) } },
  })
  return media satisfies LinkableMedia
}

const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1_000)

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('the playback feature in the guide', () => {
  const start = async (options?: LinkMediaOptions) => {
    const hub = createFakeRoomHub()
    const tab = (id: string) => {
      const media = player()
      const party = member(hub, id)
      party.use(playback(library.linkMedia(media, options)))
      return { media, party }
    }
    const [host, guest] = [tab('host'), tab('guest')]
    await host.party.create()
    await guest.party.join(hub.invite)
    await settle()
    await seconds(1)
    return { hub, tab, host, guest }
  }

  test('a guest whose connection dropped still follows a paused host', async () => {
    const { hub, guest } = await start()
    hub.drop('guest')
    await seconds(2)
    hub.redial('guest')
    await seconds(20)
    await guest.media.play()
    await seconds(1)
    expect(guest.media.paused).toBe(true)
  })

  test('a pause that a guest missed is made up for once it is back', async () => {
    const { hub, host, guest } = await start()
    await host.media.play()
    await seconds(1)
    expect(guest.media.paused).toBe(false)
    hub.drop('guest')
    host.media.pause()
    await seconds(2)
    hub.redial('guest')
    await seconds(1)
    expect(guest.media.paused).toBe(true)
  })

  test('a guest who is back first from a long break goes on from where it was', async () => {
    const { hub, host, guest } = await start()
    await host.media.play()
    await seconds(1)
    for (const { media, party } of [host, guest]) {
      hub.drop(party.selfId()!, { asleep: true })
      media.locked = true
      media.pause()
    }
    await seconds(600)
    guest.media.locked = false
    hub.redial('guest')
    await seconds(1)
    await guest.media.play()
    await seconds(1)
    expect(guest.media.paused).toBe(false)
    expect(guest.media.currentTime).toBeLessThan(110)
  })

  test('a guest that reloads finds a paused host where it is', async () => {
    const { hub, tab, host } = await start()
    host.media.currentTime = 300
    host.media.dispatchEvent(new Event('seeked'))
    hub.drop('guest')
    await seconds(2)
    const back = tab('guest')
    await back.party.join(hub.invite)
    await seconds(1)
    expect(back.media).toMatchObject({ currentTime: 300, paused: true })
  })

  test('a guest waits with a host whose video loads, and they go on together', async () => {
    const { host, guest } = await start({ holdMs: 1_000 })
    const plays = async (count: number) => {
      for (let tick = 0; tick < count * 20; tick++) {
        for (const { media } of [host, guest]) if (!media.paused && media.readyState > 2) media.currentTime += media.playbackRate / 20
        await vi.advanceTimersByTimeAsync(50)
      }
    }
    await host.media.play()
    await plays(5)
    expect(guest.media.paused).toBe(false)
    host.media.readyState = 2
    await plays(10)
    expect(guest.media).toMatchObject({ paused: true, currentTime: host.media.currentTime })
    host.media.readyState = 4
    await plays(5)
    expect(guest.media.paused).toBe(false)
    expect(Math.abs(guest.media.currentTime - host.media.currentTime)).toBeLessThan(0.5)
  })
})
