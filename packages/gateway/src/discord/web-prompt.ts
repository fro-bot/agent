/**
 * The message a web launch posts in its thread, and how to read it back: the bot sends it, and the words are the
 * operator's. The header alone proves nothing, since an answer can say the same; the message's flag does.
 */

import type {Message} from 'discord.js'

import {MessageFlags} from 'discord.js'

/**
 * Marks a web prompt. Discord stores it on the message and takes it only when the message is sent, and nothing else
 * the gateway sends sets it, so nothing the model writes can carry it. It also keeps the prompt from pinging.
 */
export const WEB_PROMPT_FLAG = MessageFlags.SuppressNotifications

const DISCORD_MESSAGE_LIMIT = 2_000

const header = (login: string): string => `**${login}** (web):\n`
const HEADER_PATTERN = /^\*\*([\w-]{1,39})\*\* \(web\):\n/

/** `prompt` under the operator's login, in as many messages as it needs. Each one carries the login. */
export function formatWebPrompt(login: string, prompt: string): readonly string[] {
  const head = header(login)
  return splitMessage(prompt, DISCORD_MESSAGE_LIMIT - head.length).map(part => head + part)
}

/** `text` in parts of at most `limit`, cut at a line break or a space where there is a useful one. */
export function splitMessage(text: string, limit: number): readonly string[] {
  const parts: string[] = []
  let rest = text
  while (rest.length > limit) {
    // At the last line break that leaves a useful part, else the last space, else mid-word. A line break first, so
    // that no line's indentation is split off. Only the break itself is dropped.
    const useful = (at: number): boolean => at > limit / 2
    const newline = rest.lastIndexOf('\n', limit)
    const breakAt = useful(newline) ? newline : rest.lastIndexOf(' ', limit)
    // Mid-word, but never between the halves of a surrogate pair.
    const hardEnd = /[\uD800-\uDBFF]/.test(rest.charAt(limit - 1)) ? limit - 1 : limit
    const end = useful(breakAt) ? breakAt : hardEnd
    parts.push(rest.slice(0, end))
    rest = rest.slice(useful(breakAt) ? end + 1 : end)
  }
  parts.push(rest)
  return parts
}

/**
 * The operator and their words, when `message`, read as `content`, is a web prompt. Only the bot's own messages are
 * read this way.
 */
export function parseWebPrompt(
  message: Pick<Message, 'flags'>,
  content: string,
): {readonly login: string; readonly text: string} | null {
  if (!message.flags.has(WEB_PROMPT_FLAG)) return null
  const match = HEADER_PATTERN.exec(content)
  const login = match?.[1]
  return match === null || login === undefined ? null : {login, text: content.slice(match[0].length)}
}
