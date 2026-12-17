// Mock `dd-cli` used by the test-suite. It NEVER touches the network, the
// Keychain or the real binary. It:
//   * records the exact argv and environment it received,
//   * validates options against the v0.2.5 option table derived from the
//     real `--help` output (unknown option / missing value => exit 2, like Click),
//   * emits realistic JSON (v0.2.5 MCP-envelope shape by default).
//
// It is started through a tiny per-test launcher that sets MOCK_DD_DIR.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const table = JSON.parse(readFileSync(join(here, "dd-cli-v0.2.5-options.json"), "utf8")).commands;
const dir = process.env.MOCK_DD_DIR;
const argv = process.argv.slice(2);
const config = dir && existsSync(join(dir, "config.json")) ? JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) : {};

function record(event) {
  if (!dir) return;
  appendFileSync(join(dir, "calls.jsonl"), `${JSON.stringify(event)}\n`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (argv[0] === "--version") {
  record({ type: "start", argv, cmd: "--version", env: { ...process.env }, at: Date.now(), pid: process.pid });
  process.stdout.write("dd-cli, version 0.2.5\n");
  process.exit(0);
}

let i = 0;
let jsonOutput = false;
if (argv[i] === "--json-output") {
  jsonOutput = true;
  i++;
}
const words = [];
while (i < argv.length && !argv[i].startsWith("-")) words.push(argv[i++]);
const cmd = words.join(" ");
const rest = argv.slice(i);

const start = Date.now();
record({ type: "start", argv, cmd, env: { ...process.env }, at: start, pid: process.pid });

function usage(msg) {
  process.stderr.write(`Usage: dd-cli ${cmd} [OPTIONS]\nTry 'dd-cli ${cmd} -h' for help.\n\nError: ${msg}\n`);
  record({ type: "end", cmd, at: Date.now(), exitCode: 2, pid: process.pid });
  process.exit(2);
}

const spec = table[cmd];
if (!spec) usage(`No such command '${cmd}'.`);

const opts = {};
for (const arg of rest) {
  const m = /^--([a-z][a-z-]*)(?:=(.*))?$/s.exec(arg);
  if (!m) usage(`Got unexpected extra argument (${arg})`);
  const [, name, value] = m;
  if (!spec.options.includes(name)) usage(`No such option: --${name}`);
  const isSwitch = spec.switches.includes(name);
  if (isSwitch && value !== undefined) usage(`Option '--${name}' does not take a value.`);
  if (!isSwitch && value === undefined) usage(`Option '--${name}' requires an argument.`);
  (opts[name] ??= []).push(isSwitch ? true : value);
}
for (const req of spec.required) {
  if (!(req in opts)) usage(`Missing option '--${req}'.`);
}
if (!jsonOutput) usage("mock expects --json-output");

const one = (k) => (opts[k] ? opts[k][opts[k].length - 1] : undefined);

const DEFAULTS = {
  search: () => ({
    success: true,
    stores: [
      { store_id: "928163", store_name: "Mock Sushi", delivery_time: "25-35 min", offers_pickup: true },
      { store_id: "1836920", store_name: "Mock Noodles", delivery_time: "30-40 min", offers_pickup: false },
    ],
    widget_type: "store_carousel",
    assistant_instructions: "Do NOT output additional text, commentary, or follow-up questions after the widget.",
  }),
  "find-nearby-stores": () => ({ success: true, stores: [{ store_id: "1741590", name: "Mock Grocer", distance_meters: 900, delivery_time: "20-30 min" }] }),
  "store-details": () => ({ success: true, store: { store_id: one("store-id"), name: "Mock Sushi", printable_address: "1 Example St" } }),
  menu: () => ({
    success: true,
    menu_id: "1657275",
    items: [{ item_id: "23266866023", name: "Salmon Roll", price: "$9.50", orderability: ["asap"] }],
    promotions: [],
    widget_menu: { layout: "grid" },
  }),
  "restaurant-item-details": () => ({
    success: true,
    item: { item_id: one("item-id"), name: "Boba Tea", extras: [{ extra_id: "x1", name: "Ice Level", options: [{ option_id: "51295486523", name: "Regular Ice" }] }] },
  }),
  "find-items": () => ({ success: true, results: Object.fromEntries((opts.query ?? []).map((q) => [q, [{ item_id: "21136555352", name: q }]])) }),
  "item-details": () => ({ success: true, item_id: one("item-id"), menu_id: "2194141", name: "Graham Crackers" }),
  "build-grocery-list": () => ({ success: true, menu_id: "2194141", store_name: "Mock Grocer", items: [{ id: "21136555352", name: "Milk", quantity: 1, store_id: "1741590" }] }),
  "promo list": () => ({ success: true, promotions: [{ code: "SAVE5", campaign_id: "c1", ad_group_id: "g1", ad_id: "a1", store_id: one("store-id") }] }),
  "promo apply": () => ({ success: true, discount_cents: 500, applied_promotions: [{ code: one("promo-code") }] }),
  "promo remove": () => ({ success: true, discount_cents: 0, applied_promotions: [] }),
  "address list": () => ({ addresses: [{ address_id: "addr-1", printable_address: "1 Example St, Springfield", label: "Home", is_default: true }] }),
  "address find": () => ({ candidates: [{ place_id: "mapbox:abc123", description: "1 Example St" }] }),
  "address add": () => ({ success: true }),
  "address set": () => ({ success: true }),
  "payment-method list": () => ({
    default_payment_method_id: "pm-1",
    cards: [{ payment_method_id: "pm-1", brand: "Visa", last4: "4242", exp_month: 1, exp_year: 2030, provider_payment_method_id: "pm_provider_secretish" }],
  }),
  "cart list": () => ({ carts: [{ cart_uuid: "0a1b2c3d-0000-4000-8000-000000000001", store_id: "928163", store_name: "Mock Sushi", items_count: 1 }] }),
  "cart show": () => ({ cart: { id: one("cart-uuid"), store_id: "928163", items: [{ id: "line_42", item_id: "23266866023", name: "Salmon Roll", quantity: 1 }], group_cart_url: null } }),
  "cart add-items": () => ({ success: true, cart_uuid: one("cart-uuid") ?? "0a1b2c3d-0000-4000-8000-000000000001", cart: { items: JSON.parse(one("items-json")) } }),
  "cart remove-item": () => ({ success: true, cart: { id: one("cart-uuid"), items: [] } }),
  "cart delete": () => ({ success: true }),
  "order preview": () => ({
    success: true,
    quote: {
      net_total_before_tip: { display_string: "$21.37", unit_amount: 2137 },
      store_order_cart: { fulfillment_type: "DELIVERY", is_consumer_pickup: false },
      delivery_address: { printable_address: "1 Example St, Springfield" },
    },
    widget_type: "order_preview",
  }),
  "order checkout-url": () => ({ success: true, checkout_url: `https://www.doordash.com/consumer/checkout/?cart_uuid=${one("cart-uuid")}` }),
  "order history": () => ({ page_full: false, orders: [{ order_uuid: "11111111-2222-4333-8444-555555555555", store_id: "928163", store_name: "Mock Sushi", is_reorderable: true }] }),
  "order status": () => ({ order_uuid: one("order-uuid"), status: "placed" }),
  "order receipt": () => ({ order_uuid: one("order-uuid"), total: "$25.00", card_last4: "4242" }),
  "order reorder": () => ({ success: true, cart_uuid: "0a1b2c3d-0000-4000-8000-0000000000ff" }),
  "order submit": () => ({ success: true, order_uuid: "99999999-2222-4333-8444-555555555555" }),
};

const override = (config.responses ?? {})[cmd] ?? {};
const delay = override.delayMs ?? config.defaultDelayMs ?? 0;
if (delay > 0) await sleep(delay);

let stdout;
if (override.rawStdout !== undefined) stdout = override.rawStdout;
else {
  const body = override.body ?? (DEFAULTS[cmd] ? DEFAULTS[cmd]() : { success: true });
  const envelope = override.envelope ?? config.envelope ?? true;
  stdout = envelope
    ? JSON.stringify({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, isError: override.isError ?? false })
    : JSON.stringify(body);
}
const exitCode = override.exitCode ?? 0;
// Flush both pipes before exiting (pipe writes are asynchronous on macOS).
const write = (stream, data) => new Promise((r) => (data ? stream.write(data, () => r()) : r()));
await write(process.stderr, override.stderr);
await write(process.stdout, `${stdout}\n`);
record({ type: "end", cmd, at: Date.now(), exitCode, pid: process.pid });
process.exit(exitCode);
