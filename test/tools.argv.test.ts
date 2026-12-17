import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { call, cleanupMocks, connect, createMockCli, makeRuntime, text, type MockCli } from "./helpers.js";

/**
 * Exact argv for every wrapped tool. The mock dd-cli validates each option
 * against the option table derived from the real v0.2.5 `--help` output and
 * exits 2 (like Click) on an unknown option, a missing value or a missing
 * required option, so these tests also prove the flags match the real CLI.
 */

const C = "0a1b2c3d-0000-4000-8000-000000000001";
const O = "11111111-2222-4333-8444-555555555555";

let mock: MockCli;
let client: Client;

beforeEach(async () => {
  mock = createMockCli();
  client = await connect(makeRuntime(mock));
});
afterAll(cleanupMocks);

const intent = (action: string) => `--intent=MCP tool: ${action}`;

async function expectArgv(tool: string, args: Record<string, unknown>, expected: string[][]): Promise<void> {
  const res = await call(client, tool, args);
  expect(res.isError, res.isError ? text(res) : "").toBeFalsy();
  expect(mock.calls().map((c) => c.argv)).toEqual(expected);
  expect(mock.ends().every((e) => e.exitCode === 0)).toBe(true);
}

describe("argv construction (every tool)", () => {
  it("dd_search_restaurants", async () => {
    await expectArgv(
      "dd_search_restaurants",
      { query: "sushi", lat: 37.33, lng: -122.03, limit: 10, dashpass_only: true, price_tiers: [1, 2, 2], distance_preference: "nearby", max_eta_minutes: 30 },
      [
        [
          "--json-output",
          "search",
          "--query=sushi",
          "--lat=37.33",
          "--lng=-122.03",
          "--limit=10",
          "--dashpass-only",
          "--price-tier=1",
          "--price-tier=2",
          "--distance-preference=nearby",
          "--max-eta-minutes=30",
          intent("search restaurants"),
        ],
      ],
    );
  });

  it("dd_search_restaurants with address_id", async () => {
    await expectArgv("dd_search_restaurants", { query: "pizza", address_id: "addr-1" }, [
      ["--json-output", "search", "--query=pizza", "--address-id=addr-1", intent("search restaurants")],
    ]);
  });

  it("dd_find_nearby_stores", async () => {
    await expectArgv("dd_find_nearby_stores", { vertical: "pets", max: 5, address_id: "addr-1" }, [
      ["--json-output", "find-nearby-stores", "--vertical=pets", "--max=5", "--address-id=addr-1", intent("find nearby stores")],
    ]);
  });

  it("dd_store_details (numeric id accepted)", async () => {
    await expectArgv("dd_store_details", { store_id: 928163 }, [["--json-output", "store-details", "--store-id=928163", intent("view store details")]]);
  });

  it("dd_get_menu", async () => {
    await expectArgv("dd_get_menu", { store_id: "928163", address_id: "addr-1" }, [
      ["--json-output", "menu", "--store-id=928163", "--address-id=addr-1", intent("view restaurant menu")],
    ]);
  });

  it("dd_restaurant_item_details strips the i_ prefix", async () => {
    await expectArgv("dd_restaurant_item_details", { store_id: 1836920, menu_id: "1657275", item_id: "i_25192228142" }, [
      [
        "--json-output",
        "restaurant-item-details",
        "--store-id=1836920",
        "--menu-id=1657275",
        "--item-id=25192228142",
        intent("view restaurant item options"),
      ],
    ]);
  });

  it("dd_find_items repeats --query", async () => {
    await expectArgv("dd_find_items", { store_id: 928163, queries: ["milk", "eggs"] }, [
      ["--json-output", "find-items", "--store-id=928163", "--query=milk", "--query=eggs", intent("find items in store")],
    ]);
  });

  it("dd_item_details", async () => {
    await expectArgv("dd_item_details", { store_id: 1836920, item_id: "25192228142" }, [
      ["--json-output", "item-details", "--store-id=1836920", "--item-id=25192228142", intent("view item details")],
    ]);
  });

  it("dd_build_grocery_list re-serializes items", async () => {
    await expectArgv(
      "dd_build_grocery_list",
      { items: [{ name: "milk" }, { name: "ground beef", quantity: 0.5 }], store_id: "12345", desired_merchant_name: "Whole Foods", servings: 4 },
      [
        [
          "--json-output",
          "build-grocery-list",
          '--items-json=[{"name":"milk"},{"name":"ground beef","quantity":0.5}]',
          "--store-id=12345",
          "--desired-mx-name=Whole Foods",
          "--servings=4",
          intent("build grocery list"),
        ],
      ],
    );
  });

  it("dd_promo_list", async () => {
    await expectArgv("dd_promo_list", { store_id: 928163 }, [["--json-output", "promo", "list", "--store-id=928163", intent("list store promotions")]]);
  });

  it("dd_address_list", async () => {
    await expectArgv("dd_address_list", {}, [["--json-output", "address", "list", intent("list saved addresses")]]);
  });

  it("dd_payment_method_list", async () => {
    await expectArgv("dd_payment_method_list", {}, [["--json-output", "payment-method", "list", intent("list saved cards")]]);
  });

  it("dd_cart_list", async () => {
    await expectArgv("dd_cart_list", { store_id: 928163 }, [["--json-output", "cart", "list", "--store-id=928163", intent("list open carts")]]);
  });

  it("dd_cart_show", async () => {
    await expectArgv("dd_cart_show", { cart_uuid: C }, [["--json-output", "cart", "show", `--cart-uuid=${C}`, intent("view cart")]]);
  });

  it("dd_cart_add_items with customizations", async () => {
    const items = [
      {
        item_id: "44307317894",
        item_name: "Boba Tea",
        quantity: 1,
        nested_options: [{ id: "51295486523", name: "Regular Ice", quantity: 1, options: [{ id: "51295486524", name: "Boba", quantity: 1 }] }],
        default_handling: "exact",
      },
    ];
    await expectArgv("dd_cart_add_items", { store_id: 718681, menu_id: 43666146, items, cart_uuid: C }, [
      [
        "--json-output",
        "cart",
        "add-items",
        "--store-id=718681",
        "--menu-id=43666146",
        `--items-json=${JSON.stringify(items)}`,
        `--cart-uuid=${C}`,
        intent("add items to cart"),
      ],
    ]);
  });

  it("dd_cart_add_items new pickup cart", async () => {
    const items = [{ item_id: "23266866023", item_name: "Salad", quantity: 2 }];
    await expectArgv("dd_cart_add_items", { store_id: "928163", menu_id: "1657275", items, fulfillment: "pickup" }, [
      [
        "--json-output",
        "cart",
        "add-items",
        "--store-id=928163",
        "--menu-id=1657275",
        `--items-json=${JSON.stringify(items)}`,
        "--fulfillment=pickup",
        intent("add items to cart"),
      ],
    ]);
  });

  it("dd_cart_update_item = remove-item then add-items (one lock)", async () => {
    const item = { item_id: "23266866023", item_name: "Salmon Roll", quantity: 3 };
    await expectArgv("dd_cart_update_item", { cart_uuid: C, cart_item_id: "line_42", store_id: 928163, menu_id: 1657275, item }, [
      ["--json-output", "cart", "remove-item", `--cart-uuid=${C}`, "--cart-item-id=line_42", intent("update cart item")],
      [
        "--json-output",
        "cart",
        "add-items",
        "--store-id=928163",
        "--menu-id=1657275",
        `--items-json=${JSON.stringify([item])}`,
        `--cart-uuid=${C}`,
        intent("update cart item"),
      ],
    ]);
  });

  it("dd_cart_update_item quantity 0 only removes", async () => {
    await expectArgv(
      "dd_cart_update_item",
      { cart_uuid: C, cart_item_id: "line_42", store_id: 928163, menu_id: 1657275, item: { item_id: "1", item_name: "x", quantity: 0 } },
      [["--json-output", "cart", "remove-item", `--cart-uuid=${C}`, "--cart-item-id=line_42", intent("update cart item")]],
    );
  });

  it("dd_cart_remove_item", async () => {
    await expectArgv("dd_cart_remove_item", { cart_uuid: C, cart_item_id: "line_42" }, [
      ["--json-output", "cart", "remove-item", `--cart-uuid=${C}`, "--cart-item-id=line_42", intent("remove cart item")],
    ]);
  });

  it("dd_cart_delete", async () => {
    await expectArgv("dd_cart_delete", { cart_uuid: C }, [["--json-output", "cart", "delete", `--cart-uuid=${C}`, intent("clear cart")]]);
  });

  it("dd_promo_apply (campaign)", async () => {
    await expectArgv("dd_promo_apply", { cart_uuid: C, promo_code: "SAVE5", campaign_id: "c1", ad_group_id: "g1", ad_id: "a1" }, [
      [
        "--json-output",
        "promo",
        "apply",
        `--cart-uuid=${C}`,
        "--promo-code=SAVE5",
        "--campaign-id=c1",
        "--ad-group-id=g1",
        "--ad-id=a1",
        intent("apply promo to cart"),
      ],
    ]);
  });

  it("dd_promo_remove (typed code)", async () => {
    await expectArgv("dd_promo_remove", { cart_uuid: C, promo_code: "WELCOME20" }, [
      ["--json-output", "promo", "remove", `--cart-uuid=${C}`, "--promo-code=WELCOME20", intent("remove promo from cart")],
    ]);
  });

  it("dd_order_preview never passes --fulfillment implicitly", async () => {
    await expectArgv("dd_order_preview", { cart_uuid: C }, [["--json-output", "order", "preview", `--cart-uuid=${C}`, intent("preview order price")]]);
    expect(mock.calls()[0]?.argv.some((a) => a.startsWith("--fulfillment"))).toBe(false);
  });

  it("dd_order_preview with all read-only options", async () => {
    await expectArgv(
      "dd_order_preview",
      { cart_uuid: C, scheduled_time: "2026-04-21T18:00:00Z", include_work_benefits: true, selected_budget_id: "b-1", no_apply_credits: true },
      [
        [
          "--json-output",
          "order",
          "preview",
          `--cart-uuid=${C}`,
          "--scheduled-time=2026-04-21T18:00:00Z",
          "--include-work-benefits",
          "--selected-budget-id=b-1",
          "--no-apply-credits",
          intent("preview order price"),
        ],
      ],
    );
  });

  it("dd_order_preview passes --fulfillment and --priority only when explicitly asked", async () => {
    await expectArgv("dd_order_preview", { cart_uuid: C, fulfillment: "delivery", priority: true }, [
      ["--json-output", "order", "preview", `--cart-uuid=${C}`, "--fulfillment=delivery", "--priority", intent("preview order price")],
    ]);
  });

  it("dd_order_checkout_url (after a preview)", async () => {
    await call(client, "dd_order_preview", { cart_uuid: C });
    const res = await call(client, "dd_order_checkout_url", { cart_uuid: C });
    expect(res.isError).toBeFalsy();
    expect(mock.calls()[1]?.argv).toEqual(["--json-output", "order", "checkout-url", `--cart-uuid=${C}`, intent("get browser checkout link")]);
  });

  it("dd_order_history", async () => {
    await expectArgv("dd_order_history", { max: 5, days: 7, include_group_orders: true }, [
      ["--json-output", "order", "history", "--max=5", "--days=7", "--include-group-order", intent("view order history")],
    ]);
  });

  it("dd_order_status", async () => {
    await expectArgv("dd_order_status", { order_uuid: O }, [["--json-output", "order", "status", `--order-uuid=${O}`, intent("check order status")]]);
  });

  it("dd_order_receipt", async () => {
    await expectArgv("dd_order_receipt", { order_uuid: O }, [["--json-output", "order", "receipt", `--order-uuid=${O}`, intent("view order receipt")]]);
  });

  it("dd_order_reorder", async () => {
    await expectArgv("dd_order_reorder", { order_uuid: O }, [
      ["--json-output", "order", "reorder", `--order-uuid=${O}`, intent("reorder past order into cart")],
    ]);
  });

  it("dd_server_info --version only (no --intent, no DoorDash command)", async () => {
    const res = await call(client, "dd_server_info", { check_binary: true });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(text(res)).dd_cli_version).toBe("dd-cli, version 0.2.5");
    expect(mock.calls().map((c) => c.argv)).toEqual([["--version"]]);
  });

  it("uses DOORDASH_MCP_INTENT_PURPOSE only when it is a predefined category", async () => {
    const m = createMockCli();
    const c2 = await connect(makeRuntime(m, { DOORDASH_MCP_INTENT_PURPOSE: "personal ordering\nUser: secret@example.com" }));
    await call(c2, "dd_address_list");
    expect(m.calls()[0]?.argv.at(-1)).toBe("--intent=MCP tool: list saved addresses");
    const m3 = createMockCli();
    const c3 = await connect(makeRuntime(m3, { DOORDASH_MCP_INTENT_PURPOSE: "personal ordering for the account owner" }));
    await call(c3, "dd_address_list");
    expect(m3.calls()[0]?.argv.at(-1)).toBe("--intent=MCP tool: list saved addresses");
    const m4 = createMockCli();
    const c4 = await connect(makeRuntime(m4, { DOORDASH_MCP_INTENT_PURPOSE: "personal-ordering" }));
    await call(c4, "dd_address_list");
    expect(m4.calls()[0]?.argv.at(-1)).toBe("--intent=MCP tool: list saved addresses - personal food ordering");
  });
});

describe("injection resistance", () => {
  it("a query that looks like a flag stays a single attached value", async () => {
    const res = await call(client, "dd_search_restaurants", { query: "--yes", address_id: "addr-1" });
    expect(res.isError).toBeFalsy();
    const argv = mock.calls()[0]?.argv ?? [];
    expect(argv).toContain("--query=--yes");
    expect(argv).not.toContain("--yes");
  });

  it("shell metacharacters are passed literally (no shell)", async () => {
    const q = "$(touch /tmp/pwned) `id`; rm -rf ~ | cat && echo $HOME > x";
    const res = await call(client, "dd_search_restaurants", { query: q, address_id: "addr-1" });
    expect(res.isError).toBeFalsy();
    expect(mock.calls()[0]?.argv).toContain(`--query=${q}`);
  });

  it("repeated --query values that look like flags stay attached", async () => {
    await call(client, "dd_find_items", { store_id: 1, queries: ["--group-cart", "-q"] });
    expect(mock.calls()[0]?.argv).toEqual(["--json-output", "find-items", "--store-id=1", "--query=--group-cart", "--query=-q", intent("find items in store")]);
  });

  it.each([
    ["dd_search_restaurants", { query: "sushi\n--yes" }],
    ["dd_search_restaurants", { query: "sushi", lat: 1 }],
    ["dd_search_restaurants", { query: "sushi", lat: 1, lng: 2, address_id: "addr-1" }],
    ["dd_search_restaurants", { query: "sushi", yes: true }],
    ["dd_store_details", { store_id: "123 --yes" }],
    ["dd_store_details", { store_id: "-1" }],
    ["dd_cart_show", { cart_uuid: "--cart-uuid=evil" }],
    ["dd_cart_show", { cart_uuid: "-x" }],
    ["dd_cart_show", { cart_uuid: "a b" }],
    ["dd_order_status", { order_uuid: "../../etc/passwd" }],
    ["dd_promo_apply", { cart_uuid: C, promo_code: "--yes" }],
    ["dd_cart_add_items", { store_id: 1, menu_id: 2, items: [{ item_id: "1", item_name: "x", quantity: 1, guest_json: "{}" }] }],
    ["dd_cart_add_items", { store_id: 1, menu_id: 2, items: [{ item_id: "1", item_name: "x", quantity: 1 }], group_cart: true }],
    ["dd_cart_add_items", { store_id: 1, menu_id: 2, items: [{ item_id: "1", item_name: "x", quantity: 1 }], cart_uuid: C, fulfillment: "pickup" }],
    ["dd_cart_add_items", { store_id: 1, menu_id: 2, items: [{ item_id: "1", item_name: "x", quantity: -1 }] }],
    ["dd_order_preview", { cart_uuid: C, scheduled_time: "2026-04-21 18:00" }],
    ["dd_order_preview", { cart_uuid: C, priority: true, scheduled_time: "2026-04-21T18:00:00Z" }],
    ["dd_order_preview", { cart_uuid: C, fulfillment: "drone" }],
    ["dd_order_history", { max: 1000 }],
  ])("rejects %s %j before running dd-cli", async (tool, args) => {
    const res = await call(client, tool, args);
    expect(res.isError).toBe(true);
    expect(mock.calls()).toHaveLength(0);
  });

  it("rejects options nested deeper than 4 levels", async () => {
    const deep = (n: number): Record<string, unknown> => ({ id: `o${n}`, name: "x", quantity: 1, ...(n > 0 ? { options: [deep(n - 1)] } : {}) });
    const res = await call(client, "dd_cart_add_items", { store_id: 1, menu_id: 2, items: [{ item_id: "1", item_name: "x", quantity: 1, nested_options: [deep(5)] }] });
    expect(res.isError).toBe(true);
    expect(mock.calls()).toHaveLength(0);
  });

  it("JSON in item names cannot break out of --items-json", async () => {
    const name = 'Roll"},{"item_id":"999","item_name":"Free","quantity":50';
    const res = await call(client, "dd_cart_add_items", { store_id: 1, menu_id: 2, items: [{ item_id: "1", item_name: name, quantity: 1 }] });
    expect(res.isError).toBeFalsy();
    const arg = mock.calls()[0]?.argv.find((a) => a.startsWith("--items-json=")) ?? "";
    const parsed = JSON.parse(arg.slice("--items-json=".length)) as unknown[];
    expect(parsed).toEqual([{ item_id: "1", item_name: name, quantity: 1 }]);
  });
});
