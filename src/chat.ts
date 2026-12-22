import type { Feature } from './feature.js'

import { defineFeature } from './feature.js'

/** The longest chat line a member sends or shows. */
export const CHAT_MAX_CHARS = 500
/** How many lines a member keeps by default. The room keeps none: a joiner sees what is said from then on. */
export const DEFAULT_CHAT_KEEP = 200

/** One line of the party's chat. `seq` grows from line to line, also once the room was opened again and counts from 1. */
export type ChatLine = {
  readonly seq: number
  readonly from: string
  /** what the sender is called now, or was when the line arrived */
  readonly name?: string
  readonly text: string
  readonly at: number
  readonly self: boolean
}

export type Chat = {
  /** Says a line to the party. False when it is empty, no party is active, or the room would not take it. */
  send: (text: string) => boolean
  /** The chat so far, newest last. */
  lines: () => ChatLine[]
  /** A line arrived or the chat was cleared. */
  subscribe: (listener: () => void) => () => void
  /** Forgets every line on this member. */
  clear: () => void
}

export type ChatOptions = {
  /** how many lines to keep, `DEFAULT_CHAT_KEEP` by default */
  keep?: number
  /** the longest line, `CHAT_MAX_CHARS` by default */
  maxChars?: number
  /** the feature name, `'chat'` by default; two chats on one party need two names */
  name?: string
}

/** A typed line as the wire carries it: trimmed, bounded, and nothing when empty. */
export const chatText = (raw: string, maxChars: number = CHAT_MAX_CHARS): string | undefined => {
  const text = raw.trim().slice(0, maxChars).trim()
  return text ? text : undefined
}

/**
 * The party's chat, as a feature: `party.use(chatFeature()).api`.
 *
 * Every member sees a line once, its own included, in the order the room gave it. The lines are kept in
 * memory, bounded, and dropped when the party ends.
 */
export const chatFeature = ({ keep = DEFAULT_CHAT_KEEP, maxChars = CHAT_MAX_CHARS, name = 'chat' }: ChatOptions = {}): Feature<Chat> =>
  defineFeature(name, ({ party, send, onMessage, onEnd }) => {
    const lines: ChatLine[] = []
    const listeners = new Set<() => void>()
    const changed = () => { for (const listener of Array.from(listeners)) listener() }
    let last = 0
    const clear = () => {
      lines.length = 0
      changed()
    }

    onMessage((payload, { from, self, seq, at }) => {
      const text = typeof payload === 'string' ? chatText(payload, maxChars) : undefined
      if (!text) return
      const said = party.nameOf(from)
      last = Math.max(seq, last + 1)
      lines.push({ seq: last, from, ...said !== undefined ? { name: said } : {}, text, at, self })
      if (lines.length > keep) lines.splice(0, lines.length - keep)
      changed()
    })
    onEnd(clear)

    return {
      send: raw => {
        const text = chatText(raw, maxChars)
        return text !== undefined && send(text)
      },
      lines: () => lines.map(line => {
        const said = party.nameOf(line.from) ?? line.name
        return said === line.name ? line : { ...line, name: said }
      }),
      subscribe: listener => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      clear,
    }
  })
