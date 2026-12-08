/**
 * Text from outside ethnym made safe to show in a terminal, a dialog or an
 * agent's output: a token's symbol or name, an RPC's error, a caller's hint.
 * Control characters (escape sequences that move the cursor or recolor the
 * terminal, line breaks that start a line looking like ethnym's own "To: …")
 * become spaces, and Unicode's direction controls, which reorder what
 * follows, are dropped. Cut to `max` characters.
 */
export function plainText(text: string, max = 200): string {
  const cleaned = text
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\p{Bidi_Control}/gu, '')
    .replace(/ {2,}/g, ' ')
    .trim()
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned
}
