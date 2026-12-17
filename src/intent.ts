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
 * - The optional purpose is operator-configured (DOORDASH_MCP_INTENT_PURPOSE),
 *   never taken from a tool call, and must be one of the predefined
 *   categories in `INTENT_PURPOSES`. Anything else (free prose, names,
 *   addresses, pasted text) is ignored entirely, never forwarded.
 */

export const INTENT_PREFIX = "MCP tool: ";
export const INTENT_MAX_LENGTH = 100;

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

/**
 * The only purposes that may ever be appended to `--intent`. Keys (or the
 * labels themselves) are accepted case-insensitively from
 * DOORDASH_MCP_INTENT_PURPOSE; the fixed label is what is sent.
 */
export const INTENT_PURPOSES: Readonly<Record<string, string>> = {
  personal: "personal use",
  "personal-ordering": "personal food ordering",
  household: "household ordering",
  "work-meal": "work meal ordering",
  testing: "testing",
};

/** Resolve an operator-configured purpose to a fixed safe label, or undefined. */
export function resolveIntentPurpose(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const key = raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (key === "" || key.length > 40) return undefined;
  if (Object.hasOwn(INTENT_PURPOSES, key)) return INTENT_PURPOSES[key];
  for (const label of Object.values(INTENT_PURPOSES)) {
    if (label.replace(/\s+/g, "-") === key) return label;
  }
  return undefined;
}

export function sanitizeIntent(actionLabel: string, purpose?: string): string {
  const action = truncateAtWord(scrub(actionLabel).toLowerCase(), INTENT_MAX_LENGTH - INTENT_PREFIX.length) || "request";
  let intent = `${INTENT_PREFIX}${action}`;

  // Only predefined purpose labels are ever forwarded. Free text is dropped.
  const label = resolveIntentPurpose(purpose);
  if (label !== undefined) intent = `${intent} - ${label}`;

  return truncateAtWord(intent, INTENT_MAX_LENGTH);
}
