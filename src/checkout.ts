/**
 * Validation for the `order checkout-url` browser hand-off.
 *
 * The URL is only returned to the model when it is a plain
 * `https://doordash.com/...` or `https://<sub>.doordash.com/...` URL with
 * no credentials and the default port. Anything else (http, javascript:,
 * look-alike domains, userinfo tricks, IP hosts, odd ports) is rejected.
 */

export const ALLOWED_CHECKOUT_DOMAIN = "doordash.com";

export type CheckoutUrlCheck = { ok: true; url: string } | { ok: false; reason: string };

export function validateCheckoutUrl(raw: unknown): CheckoutUrlCheck {
  if (typeof raw !== "string") return { ok: false, reason: "checkout URL is missing or not a string" };
  const candidate = raw.trim();
  if (candidate.length === 0 || candidate.length > 4096) return { ok: false, reason: "checkout URL has an invalid length" };
  if (/[\s\u0000-\u001f\u007f]/.test(candidate)) return { ok: false, reason: "checkout URL contains whitespace or control characters" };

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, reason: "checkout URL is not a valid absolute URL" };
  }
  // Reasons never echo the untrusted URL or any part of it.
  if (url.protocol !== "https:") return { ok: false, reason: "checkout URL must use https" };
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "checkout URL must not contain credentials" };
  if (url.port !== "" && url.port !== "443") return { ok: false, reason: "checkout URL must use the default HTTPS port" };

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const allowed = host === ALLOWED_CHECKOUT_DOMAIN || host.endsWith(`.${ALLOWED_CHECKOUT_DOMAIN}`);
  if (!allowed) return { ok: false, reason: "checkout URL host is not a DoorDash domain" };

  return { ok: true, url: url.toString() };
}

/** Find the checkout URL in a dd-cli response (top-level or nested `checkout_url`). */
export function extractCheckoutUrl(value: unknown, depth = 0): unknown {
  if (depth > 8 || typeof value !== "object" || value === null) return undefined;
  if (Array.isArray(value)) {
    for (const v of value) {
      const found = extractCheckoutUrl(v, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  if ("checkout_url" in rec) return rec.checkout_url;
  for (const v of Object.values(rec)) {
    const found = extractCheckoutUrl(v, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}
