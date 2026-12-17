import { z } from "zod";

/**
 * Input validators. Every value that reaches dd-cli argv passes through one
 * of these. IDs are restricted to a conservative charset with no leading
 * dash; free text rejects control characters; JSON payloads are rebuilt
 * from validated fields (never forwarded raw).
 */

const CONTROL_RE = /[\u0000-\u001f\u007f\u2028\u2029]/;

/** Opaque DoorDash identifier (cart/order UUIDs, address ids, cart-line ids, budget ids, …). */
export const safeId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, "must be an identifier: letters, digits, '_' or '-', not starting with '-'");

/** Numeric DoorDash id (store id, menu id). Accepts a digit string or a non-negative integer. */
export const numericId = z.union([
  z.string().regex(/^\d{1,20}$/, "must be a numeric id"),
  z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
]);

/** Menu item id; `i_` prefix (as printed by `menu`) is accepted and stripped where dd-cli needs it. */
export const itemId = z.string().regex(/^(?:i_)?[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, "must be a menu item id");

export const placeId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/, "must be a place_id from dd_address_find");

export const promoCode = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, "must be a promo code (letters, digits, '_' or '-')");

export function freeText(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .refine((s) => !CONTROL_RE.test(s), "must not contain newlines or control characters")
    .refine((s) => s.trim().length > 0, "must not be blank");
}

export const latitude = z.number().min(-90).max(90);
export const longitude = z.number().min(-180).max(180);

/** ISO-8601 with an explicit timezone (naive times default to America/Los_Angeles in dd-cli). */
export const scheduledTime = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/,
    "must be ISO 8601 with a timezone, e.g. 2026-04-21T18:00:00Z",
  );

export const fulfillment = z.enum(["delivery", "pickup"]);

export interface NestedOption {
  id: string;
  name: string;
  quantity: number;
  options?: NestedOption[] | undefined;
}

export const MAX_OPTION_DEPTH = 4;

export const nestedOption: z.ZodType<NestedOption> = z.lazy(() =>
  z
    .object({
      id: safeId.describe("Option id from dd_restaurant_item_details extras[].options[].option_id (or dd_item_details)."),
      name: freeText(200),
      quantity: z.number().int().min(1).max(50),
      options: z.array(nestedOption).max(30).optional().describe("Sub-selections for combo choices."),
    })
    .strict(),
);

export const cartItem = z
  .object({
    item_id: itemId.describe("Menu item_id (from dd_get_menu / dd_find_items)."),
    item_name: freeText(200),
    quantity: z.number().positive().max(100).describe("Integer count, or a decimal weight for weight-priced items."),
    nested_options: z.array(nestedOption).max(30).optional(),
    default_handling: z
      .literal("exact")
      .optional()
      .describe("Set to 'exact' when nested_options is the complete modifier selection (including an empty list)."),
  })
  .strict();

export type CartItem = z.infer<typeof cartItem>;

export function optionDepth(options: readonly NestedOption[] | undefined, depth = 1): number {
  if (!options || options.length === 0) return depth - 1;
  return Math.max(...options.map((o) => optionDepth(o.options, depth + 1)));
}

/** Rebuild one cart item from validated fields only, in a fixed key order. */
export function serializeCartItem(item: CartItem): Record<string, unknown> {
  const out: Record<string, unknown> = {
    item_id: item.item_id.replace(/^i_/, ""),
    item_name: item.item_name.trim(),
    quantity: item.quantity,
  };
  if (item.nested_options !== undefined) out.nested_options = item.nested_options.map(serializeOption);
  if (item.default_handling !== undefined) out.default_handling = item.default_handling;
  return out;
}

function serializeOption(o: NestedOption): Record<string, unknown> {
  const out: Record<string, unknown> = { id: o.id, name: o.name.trim(), quantity: o.quantity };
  if (o.options !== undefined) out.options = o.options.map(serializeOption);
  return out;
}

export const groceryItem = z
  .object({
    name: freeText(120).describe("Plain ingredient / product name, e.g. 'milk'."),
    quantity: z.number().positive().max(100).optional().describe("Default 1. Decimals allowed for weight items (lb)."),
  })
  .strict();
