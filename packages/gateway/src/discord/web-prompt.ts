/**
 * The message a web launch posts in its thread, and how to read it back: the bot sends it, and the words are the
 * operator's.
 */

const DISCORD_MESSAGE_LIMIT = 2_000

const header = (login: string): string => `**${login}** (web):\n`
const HEADER_PATTERN = /^\*\*([\w-]{1,39})\*\* \(web\):\n/

/** `prompt` under the operator's login, in as many messages as it needs. Each one carries the login. */
export function formatWebPrompt(login: string, prompt: string): readonly string[] {
  const head = header(login)
  const limit = DISCORD_MESSAGE_LIMIT - head.length
  const parts: string[] = []
  let rest = prompt
  while (rest.length > limit) {
    // At the last line break that leaves a useful part, else the last space, else mid-word. A line break first, so
    // that no line's indentation is split off. Only the break itself is dropped.
    const useful = (at: number): boolean => at > limit / 2
    const newline = rest.lastIndexOf('\n', limit)
    const breakAt = useful(newline) ? newline : rest.lastIndexOf(' ', limit)
    const end = useful(breakAt) ? breakAt : limit
    parts.push(rest.slice(0, end))
    rest = rest.slice(useful(breakAt) ? end + 1 : end)
  }
  parts.push(rest)
  return parts.map(part => head + part)
}

/** The operator and their words, when `content` is a web prompt. Only the bot's own messages are read this way. */
export function parseWebPrompt(content: string): {readonly login: string; readonly text: string} | null {
  const match = HEADER_PATTERN.exec(content)
  const login = match?.[1]
  return match === null || login === undefined ? null : {login, text: content.slice(match[0].length)}
}
