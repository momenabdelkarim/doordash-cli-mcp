/**
 * `--intent` sanitizer.
 *
 * Every dd-cli service command requires `--intent`. Its help text asks for
 * the *verbatim user prompt* and says "DoorDash may review this data for
 * research and product-improvement purposes". This wrapper never forwards
 * conversation text. It sends a short, neutral, fixed-prefix operational
 * label instead, e.g. `MCP tool: search restaurants - personal use`.
 *
 * - The action label is fixed per tool (never model-supplied).
 * - The optional reason is operator-configured (DOORDASH_MCP_INTENT_PURPOSE),
 *   never taken from a tool call, and is still scrubbed here.
 */

export const INTENT_PREFIX = "MCP tool: ";
export const INTENT_MAX_LENGTH = 100;
export const INTENT_REASON_MAX_LENGTH = 60;

// Raw input longer than this is treated as pasted content, not a brief reason.
const RAW_REASON_HARD_LIMIT = 300;

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const URL_LIKE = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.|javascript:|data:|mailto:|file:)\S*/gi;
const BARE_DOMAIN = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|dev|app|co|ai|sh|me|us|ca|uk|xyz)\b\S*/gi;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/g;
const PHONE = /\+?\d[\d\s().-]{6,}\d/g;
const LONG_DIGITS = /\d{4,}/g;
// Transcript / field-injection markers at a word start: "User:", "Assistant:", "Human:", "System:",
// "AI:", "Q:"/"A:", and dd-cli's own intent field names ("Summary:", "user prompt/purpose:").
const TRANSCRIPT_MARKER =
  /(?:^|[\s>/"'(])(?:user|assistant|human|system|ai|me|q|a|claude|chatgpt|gpt|summary|prompt|purpose|instructions?)\s*:/i;
const NOT_ALLOWED = /[^A-Za-z0-9 ,.;()&/+-]/g;

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function truncateAtWord(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > max / 2 ? cut.slice(0, lastSpace) : cut).replace(/[\s,.;/&+-]+$/, "");
}

function scrub(s: string): string {
  return collapse(
    s
      .replace(CONTROL_CHARS, " ")
      .replace(EMAIL, " ")
      .replace(URL_LIKE, " ")
      .replace(BARE_DOMAIN, " ")
      .replace(PHONE, " ")
      .replace(LONG_DIGITS, " ")
      .replace(NOT_ALLOWED, " "),
  );
}

/**
 * Decide whether a "reason" is really a chat log / transcript / pasted blob.
 * Such input is dropped entirely rather than partially forwarded.
 */
export function looksLikeTranscript(raw: string): boolean {
  if (raw.length > RAW_REASON_HARD_LIMIT) return true;
  const lineBreaks = (raw.match(/\r\n|\r|\n|\u2028|\u2029/g) ?? []).length;
  if (lineBreaks >= 2) return true;
  if (TRANSCRIPT_MARKER.test(raw)) return true;
  // Several quoted segments usually means quoted conversation.
  if ((raw.match(/["“”]/g) ?? []).length >= 4) return true;
  return false;
}

export function sanitizeIntent(actionLabel: string, optionalBriefReason?: string): string {
  const action = truncateAtWord(scrub(actionLabel).toLowerCase(), INTENT_MAX_LENGTH - INTENT_PREFIX.length) || "request";
  let intent = `${INTENT_PREFIX}${action}`;

  if (optionalBriefReason !== undefined && !looksLikeTranscript(optionalBriefReason)) {
    const reason = truncateAtWord(scrub(optionalBriefReason), INTENT_REASON_MAX_LENGTH);
    if (reason.length >= 3) {
      intent = `${intent} - ${reason}`;
    }
  }

  return truncateAtWord(intent, INTENT_MAX_LENGTH);
}
