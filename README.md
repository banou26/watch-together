# @banou/watch-together

Watch Together core for apps on [FKN rooms](https://docs.fkn.dev/guides/rooms/): a party over one room, a leader that can be handed over, a clock measured against that leader, playback sync helpers, typed calls between members over [osra](https://github.com/banou26/osra), and a small feature system to build the rest on.

```sh
npm install @banou/watch-together
```

`osra` is installed with it. `@fkn/lib` (0.9.82 or later, better 0.9.105) is an optional peer: this package only names its types, and you hand it the rooms namespace yourself. You hand it `@banou/social` (0.1.4 or later) the same way, and only for [names and pictures](#names-and-pictures).

## Quickstart

```ts
import { createParty, inviteFromHash, partyLink } from '@banou/watch-together'

const party = createParty({ rooms: () => import('@fkn/lib/rooms') })

party.subscribe((state) => {
  if (state.status === 'active') console.log(state.members, 'led by', state.leader)
  if (state.status === 'ended') console.log('the party ended:', state.reason)
  if (state.status === 'failed') console.log('could not join:', state.code)
})

// one tab starts a party and shares the link
await party.create()
const link = partyLink(location.origin, party.invite()!)

// another tab opens it
const invite = inviteFromHash(location.hash, location.origin)
if (invite) await party.join(invite)

// after a reload, the tab goes back to the party it was in
await party.resume()
```

`inviteFromHash` gives nothing for a broken link, also for one that lost its last characters on the way, which would open another, empty room. So it takes only names as `rooms.create()` makes them, 24 hexadecimal characters: an app that opens rooms under names of its own reads its links itself.

A party holds no room until `create`, `join` or `resume`. Everything registered on it (listeners, features, RPC channels) stays from one party to the next.

`resume` does nothing when this tab was in no party. A room whose members have all left opens again for whoever comes back, so a tab that resumes too late is alone in it. The party is still its owner's, and with `onOwnerLeave: 'end'` it ends after 30 seconds unless the owner is back too.

## The leader

The leader is the member the others follow. The room's owner starts as leader.

```ts
party.leaderId()                 // who leads
party.isLeader()                 // whether this member does
await party.transferLeader(id)   // as the leader or the owner: hand the lead to a member
await party.reclaimLeader()      // as the owner: take it back
party.onLeaderChange(({ previousLeaderId, leaderId, reason }) => {})
```

A handoff takes effect when the room delivers it, in the room's own order, so every member agrees on who leads even when a handoff and a reclaim cross. When the leader leaves, the lead falls back to the owner, or to the member with the smallest id when the owner is gone too. A member that joins late, or reloads, is told who leads by the owner (or by the leader when the owner is away).

A dropped connection does not end anything: the room holds a member's seat for 20 seconds, so a host that reloads is still the leader when it is back. `onLeaderChange` comes with the reason `init` again when this member's own connection is back. Nobody heard it meanwhile, and it heard nobody: a leader then tells again where it is, and everyone else asks.

`onOwnerLeave: 'end'` ends the party for everyone when the owner leaves. The default, `'fallback'`, keeps it going.

A room ends once everyone has been away for 20 seconds, as when two people lock their phones for a break. Whoever is back first opens it again, and the room calls that one its owner. The party stays its owner's all the same: `ownerId()`, `isOwner()` and `onOwnerLeave` go by the member whose party it was, who has 30 seconds to come back too. Newcomers are told so. Somebody who opens the link while nobody else is there takes the party for their own, until its owner or anybody else who knows is back.

The owner can still `kick` and `ban` after that, with `@fkn/lib` 0.9.105 or later, but not the one who opened the room again: a room never puts its own owner out. Whoever was banned before can come back, since a ban ends with the room.

## Names and pictures

`setName` is what a person calls themselves, and `nameOf` what to call a member. Pass `social` and [FKN Social](https://www.npmjs.com/package/@banou/social) proves who members are, for those who use it:

```ts
const party = createParty({
  rooms: () => import('@fkn/lib/rooms'),
  social: async () => (await import('@banou/social')).social,
})

party.nameOf(id)     // the name Social proved, else the one they gave
party.personOf(id)   // { name, displayName, friend, picture }, or undefined
party.onPresence(() => {})
```

## The leader's clock

Followers time a few round trips to the leader and keep the fastest one.

```ts
import { toLocalTime } from '@banou/watch-together/clock'

const clock = party.leaderClock()   // { rtt, offset }, or undefined until measured
const at = clock ? toLocalTime(leaderTimestamp, clock.offset) : Date.now()
```

It is undefined for the leader itself and right after the leader changes, since a new leader is another machine.

## Features

A feature is what an app builds on a party: broadcasts, calls and state under one name. `defineFeature` describes one and `party.use` adds it.

```ts
import type { PlaybackLink, PlaybackState } from '@banou/watch-together'
import { advance, defineFeature, isPlaybackState, linkMedia, toLocalTime } from '@banou/watch-together'

const playback = (link: PlaybackLink) =>
  defineFeature('playback', ({ party, send, onMessage, onLeaderChange, onEnd }) => {
    let own: PlaybackState | undefined     // this player's last report
    let heard: PlaybackState | undefined   // the leader's last state, on this clock

    const follow = (exact = false) => {
      if (heard && !party.isLeader()) link.follow(advance(heard, heard.at, Date.now()), exact)
    }

    link.onReport((state) => {
      own = state
      if (party.isLeader()) send(state)
      else follow()
    })
    onMessage((payload) => {
      if (!isPlaybackState(payload)) return
      const clock = party.leaderClock()
      heard = { ...payload, at: clock ? toLocalTime(payload.at, clock.offset) : Date.now() }
      follow()
    }, { leaderOnly: true, ignoreSelf: true })

    // whoever leads says where it is, when the lead moves and when a member asks; one answer reaches all who asked
    let asked: ReturnType<typeof setTimeout> | undefined
    const tell = () => {
      asked = undefined
      if (party.isLeader() && own) send(advance(own, own.at, Date.now()))
    }
    onMessage((payload) => { if (payload === null) asked ??= setTimeout(tell, 100) }, { ignoreSelf: true })
    onLeaderChange(() => {
      heard = undefined   // after a break it is long out of date
      if (party.isLeader()) tell()
      else send(null)   // this member joined, or was away for a moment: it asks
    })
    onEnd(() => { heard = undefined })

    return { catchUp: () => follow(true) }
  })

const link = linkMedia(document.querySelector('video')!, { holdMs: 1_000 })
const playing = party.use(playback(link))

// when the video goes away
playing.dispose()
link.dispose()
```

With `holdMs`, a leader's video that has stood still to load for that long, here a second, is reported as paused, so the others wait with it and go on when it does.

A link can be made before the video is loaded: it says and moves nothing until then. When the browser refuses to start a follower's video with sound, it starts muted.

What a feature gets:

| Member | What it does |
| --- | --- |
| `party` | the party itself |
| `send(payload)` | broadcasts any JSON value to every member, this one included; `false` when no party is active or it does not fit a room message |
| `onMessage(listener, options?)` | every broadcast of this feature, in room order, with `{ from, self, replayed, seq, at }`. Options: `leaderOnly`, `ignoreSelf`, `ignoreReplayed` |
| `rpc(handlers, options?)` | an RPC channel named `f:<feature>`, or `f:<feature>:<channel>` |
| `onActive`, `onEnd` | a party became active (also called once after setup when one already is), or ended |
| `onLeaderChange`, `onMemberJoin`, `onMemberLeave` | who leads changed, as on the party, or somebody came or went. After a break or a restart of the rooms service, `onMemberJoin` comes again for members who never left, so that a feature can tell them where it is: for a "joined" notice, compare the `members` of the party's state |

A broadcast is whatever a member sent, so check it before using it. `leaderOnly` is judged as each message is delivered, which makes it safe across a handoff.

### Chat

Chat ships as a feature, built the same way.

```ts
import { chatFeature } from '@banou/watch-together/chat'

const chat = party.use(chatFeature()).api
chat.subscribe(() => render(chat.lines()))
chat.send('hello')
```

## Calls between members

`party.rpc.channel` registers what this member exposes under a name and returns the channel to call the others on. Calls are osra calls, so functions, promises, `Date`, `Map`, `Set`, typed arrays, callbacks and async iterables all cross.

```ts
type Queue = {
  add: (videoId: string) => number
  list: () => string[]
}

const queue: string[] = []
const channel = party.rpc.channel<Queue>('queue', ({ peerId, isLeader }) => ({
  add: (videoId) => queue.push(videoId),
  list: () => queue,
}))

const leader = await channel.leader()           // what the current leader exposed
await leader.add('dQw4w9WgXcQ')

const peer = await channel.peer(memberId)       // one member
const everyone = await channel.peers()          // Map of member id to remote
const results = await channel.mapPeers((remote) => remote.list())
```

- A connection to a peer is made on the first call to it, or when it calls in. Registering a channel sends nothing.
- `handlers` is a value every peer gets, or a factory called once per connection with `{ peerId, isLeader, isOwner, signal }`. `isLeader` and `isOwner` read the party as it is now, so a handoff shows without reconnecting. A function is always read as a factory.
- A channel lives across parties until `dispose()`.
- When a connection ends (the peer left, reloaded, or the party ended) the calls in flight reject, `signal` aborts with the reason, and the next `peer()` call connects again.
- A frame over the room's size cap, or one the room refused, is never sent again: it ends that connection the same way.
- A handshake costs the caller three room messages and the called member two. A room takes ten messages a second from a member (burst twenty), so connect to more than about six peers in batches.

`party.rpc.createTransport(peerId, channel)` gives a raw osra JSON transport for apps that call `expose` themselves.

## Errors

Everything this library refuses carries a `code`. Errors from the room itself pass through unchanged.

```ts
import { isWatchTogetherError } from '@banou/watch-together'

try {
  await channel.peer(id)
} catch (error) {
  if (isWatchTogetherError(error) && error.code === 'channel-unavailable') {
    // that member has not registered the channel
  }
}
```

| Code | When |
| --- | --- |
| `not-active` | no party is active |
| `not-authorized` | only the leader, the owner or a member with the room's permission may do this |
| `invalid-target`, `self-target`, `peer-not-found` | the member id cannot be the target |
| `peer-left` | the peer left the party |
| `channel-unavailable` | the peer has no such channel, or the channel was disposed |
| `rpc-timeout` | the peer did not finish the handshake in time |
| `rpc-reset` | the connection was replaced or closed |
| `message-too-large` | a frame is over the room's size cap |
| `duplicate-feature`, `duplicate-channel` | the name is already in use |

## Options

| Option | Default | What it sets |
| --- | --- | --- |
| `rooms` | required | `@fkn/lib/rooms`, or a loader for it |
| `storage` | `sessionStorage` | where the invite to resume, whose party it is and the member's name are kept; `null` for nowhere |
| `sessionKey`, `nameKey` | `watch-together:invite`, `watch-together:name` | the storage keys |
| `social` | none | `social` of `@banou/social`, or a loader for it, for the names and pictures it proves |
| `onOwnerLeave` | `'fallback'` | `'end'` ends the party when the owner leaves |
| `leaderSyncIntervalMs` | 10,000 | how often the owner and the leader say who leads |
| `clock` | 5 samples, 400 ms apart, every 60,000 ms, none slower than 4,000 ms | how followers time the leader's clock |
| `rpc.handshakeTimeoutMs` | 10,000 | how long a handshake with one peer may take |

## Entry points

| Import | What is in it |
| --- | --- |
| `@banou/watch-together` | everything below, plus `createParty`, `defineFeature` and the error helpers |
| `@banou/watch-together/invite` | `partyLink`, `inviteFromHash` |
| `@banou/watch-together/clock` | `clockSample`, `bestSample`, `toLocalTime`, `toLeaderTime` |
| `@banou/watch-together/playback` | `linkMedia`, `followCorrection`, `playbackCorrection`, `expectedTime`, `advance` and their constants |
| `@banou/watch-together/chat` | `chatFeature`, `chatText` |

None of the four sub entries loads osra or the party itself, so a page that only reads an invite link stays small.

## Development

```sh
npm install
npm run typecheck
npm run lint
npm test
npm run build
```

## License

MIT
