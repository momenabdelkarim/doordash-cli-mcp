# doordash-cli-mcp

A local, single-user [Model Context Protocol](https://modelcontextprotocol.io) server that wraps DoorDash's official [`dd-cli`](https://github.com/doordash-oss/doordash-cli) binary. It lets your own agent search restaurants and stores, read menus, build and edit carts, preview prices and read order history. It then hands checkout to **DoorDash's own browser UI**, where you place the order yourself.

> **Unofficial.** This project is not affiliated with or endorsed by DoorDash. It shells out to the `dd-cli` binary you installed and signed in to. Use it only for your own personal account, as the dd-cli terms require. You are responsible for every order placed on your account.

- **Transport:** stdio by default. An optional Streamable HTTP mode binds to `127.0.0.1` only and requires a bearer token.
- **Default tools:** 26 (listed below). None of them can charge money.
- **`order submit` is not registered** unless you explicitly opt in. Even then, it has hard guards (see [Opt-in: placing orders from the agent](#opt-in-placing-orders-from-the-agent)).
- Built against **dd-cli v0.2.5**. Every subcommand and flag was checked against the real v0.2.5 `--help` output. v0.2.6 is supported for the same commands (see [Upgrading dd-cli](#upgrading-dd-cli-v025--v026)).

## Safety model

| Risk | What this server does |
|---|---|
| Shell or flag injection | Runs `spawn(dd-cli, argv, { shell: false })` with no shell anywhere. Every value goes into one argv element as `--flag=value`, so a query such as `--yes` stays a value. IDs must match strict patterns. Unknown tool arguments are rejected because every schema is a strict object. `--items-json` is rebuilt from validated fields and never forwarded raw. |
| Real-money actions | There is no `order submit` tool by default. Checkout goes through `dd_order_checkout_url`, which returns only an `https://` URL on `doordash.com` or a `*.doordash.com` subdomain, with no credentials and the default port. If dd-cli fails, the tool returns a fixed error category only: never dd-cli's own message, payload or any URL from it. |
| Duplicate or racing cart edits | Cart, promo, reorder, grocery-list and address mutations, **and** every `dd_order_preview` and `dd_order_checkout_url`, run one at a time under an in-process mutex. A preview is also stamped with a monotonic revision and is only recorded if no invalidation happened while it ran, so a concurrent cart change always invalidates an in-flight preview. **Mutations are never retried.** A timeout, cancellation, transport error, or an exit-0 mutation whose result is unparseable, empty or ambiguous (`null`, `{}`, `[]`, empty text) or reports a transport-level failure (timeout, network, connection reset, 5xx, …) returns `UNKNOWN_OUTCOME` and tells the agent to inspect state first. |
| Failed operations reported as success | An exit-0 result that says `success: false`, `isError: true`, or carries a non-empty `error` or `errors` field (array, object such as `{"errors": {"item": "unavailable"}}`, or string) is treated as a failure. These indicators are checked on the outer MCP envelope **and** on the unwrapped `structuredContent`, so an outer error is never discarded. Only own properties are read. `cart add-items` results with `item_errors` are errors. `dd_cart_update_item` only re-adds after a removal that positively reports success (`success: true`, or a returned non-empty `cart`, with no `error`/`errors`/`item_errors`); `null`, `{}` or any other result stops it with `UNKNOWN_OUTCOME` before the re-add, and partial updates are reported explicitly. |
| Silent fulfillment flips | `dd_order_preview` never passes `--fulfillment` unless the caller explicitly asks for it. Passing it mutates the cart permanently. |
| Mutable cart at hand-off | `dd_order_checkout_url` refuses to run unless a successful `dd_order_preview` of that cart ran in this session within the last 15 minutes, with no cart change since. A preview only counts if its payload is a positively validated quote (`success` not false, no error, a `quote` with an integer `net_total_before_tip`, a `store_order_cart` and an unambiguous delivery/pickup mode), read from own properties only (a quote inherited through `__proto__` never counts). If the quote names a cart (`cart_uuid`, `cart_id`, `cart.id`, `cart.uuid`, `store_order_cart.cart_uuid`, …), every such id must match the requested cart (case-insensitively), so a quote for one cart can never authorize another. Empty output, `{}`, `{"error": …}`, text and any unknown shape fail closed. |
| Group carts | Group carts are not supported. Detection is limited to what this process has **observed**: any cart that a `cart list`, `cart show`, `cart add-items`, `cart remove-item`, `order preview`, `order reorder` or `order checkout-url` response marks as a group cart (`group_cart_url`, `is_group_cart`, `group_cart_id`, …) is remembered and refused for every later mutation, preview, checkout link and submit. The store such a cart belongs to (`store_id`, or the targeted store of an add) is remembered too, and a `dd_cart_add_items` **without** `cart_uuid` for that store is refused (pass a personal cart's `cart_uuid` instead); a remembered store is never cleared automatically. Group carts that dd-cli never reported to this process cannot be detected. |
| Prompt injection from vendor data | Removes `assistant_instructions` and every `widget_*` key, recursively, from all dd-cli output. Each text block of a multi-block result is parsed and sanitized on its own, JSON serialized inside string fields is sanitized structurally, and free-text lines that mention `assistant_instructions` / `widget_*` (any letters, digits, `_` or `-`, e.g. `widget_v2`, case-insensitive) are removed. Merchant text is labelled as untrusted data. |
| Secret leakage | Redacts JWTs (`eyJ…`), `Bearer …` (a quoted `"Bearer …"` value in full), `Cookie` / `Authorization` header values and any assignment whose name **contains** `token`, `secret`, `password`, `passwd` or `api_key` (`client_secret_value=…`, `db_password_hash=…`, `"token_value": "…"`) from output and errors; a quoted value is redacted up to its closing quote, so multi-word values such as `"Bearer abc def"` or `'secret value'` cannot leak a word. Replaces the value of every such JSON key (`session_token`, `client_secret`, `access_token`, `token_value`, `cookie`, `authorization`, …) recursively. Redaction always runs on the full text **before** truncation. Error codes, from stderr **and** from parsed stdout (`error.code`, `errors[].code`, `error_code`), are kept only if they are plain identifiers after redaction. Untrusted JSON keys `__proto__`, `constructor` and `prototype` are dropped and output objects are built from own data properties only, so a payload cannot pollute or shadow a prototype. Never returns raw stderr; at most the last 500 redacted characters appear in an error. Drops `provider_payment_method_id` from card listings. |
| Environment leakage | The child process gets only `PATH`, `HOME`, `USER`, `LOGNAME`, `TMPDIR`, `LANG`, `LC_*` and `BROWSER=/bin/false`. Proxies, `DD_CLI_CA_BUNDLE`, `DD_CLI_ACCESS_TOKEN`, `NODE_OPTIONS` and anything else are dropped. stdin is closed, so a stray `Proceed?` prompt cannot hang the call. |
| Privacy of `--intent` | dd-cli requires `--intent` and asks for your verbatim prompt, which "DoorDash may review". This server **never forwards conversation text**. See [What is sent as `--intent`](#what-is-sent-as---intent). |
| Runaway calls | Each call has a timeout (30 s default, 120 s maximum). stdout and stderr are each capped at 8 MiB by default. At most 4 read-only dd-cli processes run at once (configurable). The read pool and the mutation lock each accept a bounded number of waiters (16 by default) for a bounded time (120 s by default); beyond that a call is refused with `BUSY` before anything is started. HTTP mode processes at most 16 authenticated requests at once (503 beyond that). On SIGINT/SIGTERM/SIGHUP, when the stdio transport closes, or on stdin EOF/close (listened for directly, even if the transport never reports closing), running dd-cli children get a short grace period and are then terminated (SIGTERM, then SIGKILL) and the server exits. |
| Credential commands | `login`, `export-token`, `auth`, `payment-method set`, `ddfb`, `courier`, `doubledash`, group carts and guest carts are **never wrapped**. |

## Tools

### Default (26)

| Tool | dd-cli command | Kind |
|---|---|---|
| `dd_search_restaurants` | `search` | read |
| `dd_find_nearby_stores` | `find-nearby-stores` | read |
| `dd_store_details` | `store-details` | read |
| `dd_get_menu` | `menu` | read |
| `dd_restaurant_item_details` | `restaurant-item-details` (customizations) | read |
| `dd_find_items` | `find-items` (grocery/retail) | read |
| `dd_item_details` | `item-details` (grocery/retail) | read |
| `dd_build_grocery_list` | `build-grocery-list` | server-side list (replaced on every call) |
| `dd_promo_list` | `promo list` | read |
| `dd_address_list` | `address list` | read |
| `dd_payment_method_list` | `payment-method list` (cards only) | read |
| `dd_cart_list` | `cart list` | read |
| `dd_cart_show` | `cart show` | read |
| `dd_cart_add_items` | `cart add-items` (personal carts only) | cart write |
| `dd_cart_update_item` | `cart remove-item`, then `cart add-items` | cart write |
| `dd_cart_remove_item` | `cart remove-item` | cart write |
| `dd_cart_delete` | `cart delete` (clear or abandon the cart) | cart write |
| `dd_promo_apply` | `promo apply` | cart write |
| `dd_promo_remove` | `promo remove` | cart write |
| `dd_order_preview` | `order preview` (no charge) | read; cart write only with explicit `fulfillment` |
| `dd_order_checkout_url` | `order checkout-url` (browser hand-off) | read |
| `dd_order_history` | `order history` | read |
| `dd_order_status` | `order status` | read |
| `dd_order_receipt` | `order receipt` | read |
| `dd_order_reorder` | `order reorder` (creates a new cart; no charge) | cart write |
| `dd_server_info` | `--version` only (optional) | local |

### Opt-in

| Tool | Enable with | Notes |
|---|---|---|
| `dd_address_find`, `dd_address_add`, `dd_address_set` | `DOORDASH_MCP_ALLOW_ADDRESS_CHANGES=true` | `add` and `set` change the **account-wide** default address for the app, web and CLI. Both require `confirm_account_wide_change: true`. |
| `dd_order_submit` | `DOORDASH_MCP_ALLOW_ORDER_SUBMIT=true` | **Charges real money.** See below. |

Only the exact string `true` enables an opt-in. Values such as `1`, `TRUE` or `yes` leave it off.

## Recommended ordering flow

1. `dd_address_list`, then `dd_search_restaurants` (with `address_id`) or `dd_find_nearby_stores`.
2. `dd_get_menu`, then `dd_restaurant_item_details` to see required customizations.
3. `dd_cart_list` with `store_id`. You can have only **one open cart per store**: extend it or clear it.
4. `dd_cart_add_items`, adjusting with `dd_cart_update_item` or `dd_cart_remove_item` as needed.
5. `dd_order_preview`. Show the user the items, total, delivery address and whether it is delivery or pickup.
6. `dd_order_checkout_url`. Open the link and **check the cart, address, tip and payment method in DoorDash's checkout page** before you tap **Place Order**.

## Agent skill

[`skills/doordash/SKILL.md`](skills/doordash/SKILL.md) is a portable [Agent Skill](https://agentskills.io) for this server. It tells an agent what each `dd_*` tool does, the ordering flow above, the preview-freshness and no-retry rules, the error codes and how to troubleshoot sign-in. Copy or symlink the `skills/doordash` folder into your agent's skills directory (for Claude Code, `.claude/skills/` in a project or in your home directory).

## Install

Requires Node.js 22.12 or later and a signed-in `dd-cli` (run `dd-cli login` once in a terminal; this server never runs it).

```sh
git clone https://github.com/momenabdelkarim/doordash-cli-mcp.git
cd doordash-cli-mcp
npm ci
npm run build
node dist/index.js --list-tools   # sanity check; does not call DoorDash
```

GUI clients often start with a minimal `PATH`. Use the absolute path to `node` (from `which node`) and to `dist/index.js` in client configs.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `DOORDASH_CLI_PATH` | `~/.local/bin/dd-cli` | Absolute path to dd-cli (`~/` is expanded). Use `/opt/dd-cli/v0.2.6/dd-cli` after the hardened upgrade. |
| `DOORDASH_MCP_TIMEOUT_MS` | `30000` | Per-call timeout, clamped to 1,000–120,000. |
| `DOORDASH_MCP_MAX_BUFFER_BYTES` | `8388608` | stdout/stderr cap per call, clamped to 64 KiB–32 MiB. |
| `DOORDASH_MCP_REQUIRE_PREVIEW_BEFORE_CHECKOUT` | `true` | Set to `false` to allow `dd_order_checkout_url` without a fresh preview. |
| `DOORDASH_MCP_PREVIEW_TTL_MS` | `900000` | How long a preview stays fresh (1–60 min). |
| `DOORDASH_MCP_INTENT_PURPOSE` | unset | Optional purpose **category** appended to `--intent`: one of `personal`, `personal-ordering`, `household`, `work-meal`, `testing`. Any other value is ignored (see below). |
| `DOORDASH_MCP_KEEP_VENDOR_DIRECTIVES` | `false` | `true` keeps `assistant_instructions` and `widget_*` in results. Not recommended. |
| `DOORDASH_MCP_ALLOW_ADDRESS_CHANGES` | `false` | Registers the address find/add/set tools. |
| `DOORDASH_MCP_ALLOW_ORDER_SUBMIT` | `false` | Registers `dd_order_submit`. |
| `DOORDASH_MCP_MAX_TIP_CENTS` | `2000` | Tip cap for `dd_order_submit`, clamped to 0–10,000. |
| `DOORDASH_MCP_SUBMIT_TIMEOUT_MS` | `45000` | Submit timeout, clamped to 35,000–120,000. It is longer than dd-cli's own 30-second submit timeout. |
| `DOORDASH_MCP_FORWARD_ACCESS_TOKEN` | `false` | Headless hosts only. `true` forwards `DD_CLI_ACCESS_TOKEN` to dd-cli. On a Mac, leave it unset: the variable silently overrides the Keychain login. |
| `DOORDASH_MCP_HTTP_PORT` | unset | Setting this enables HTTP mode on the given port. |
| `DOORDASH_MCP_HTTP_TOKEN` | unset | **Required** for HTTP mode: at least 32 characters, no whitespace. |
| `DOORDASH_MCP_ALLOWED_HOSTS` | unset | Comma-separated extra exact `Host` values for HTTP mode, such as a tunnel hostname. |
| `DOORDASH_MCP_MAX_CONCURRENT_READS` | `4` | Max read-only dd-cli processes at once, clamped to 1–16. |
| `DOORDASH_MCP_MAX_QUEUE` | `16` | Max callers waiting for the mutation lock (and, separately, the read pool), clamped to 1–128. |
| `DOORDASH_MCP_QUEUE_TIMEOUT_MS` | `120000` | How long a caller may wait for the lock / read pool before `BUSY`, clamped to 1,000–600,000. |

### What is sent as `--intent`

Every dd-cli service command requires `--intent`. Its help asks for "the verbatim prompt" and says "DoorDash may review this data for research and product-improvement purposes."

This server sends only a fixed, neutral label per tool, built by `sanitizeIntent()` in `src/intent.ts`, for example:

```
MCP tool: search restaurants
MCP tool: preview order price - personal food ordering   # with DOORDASH_MCP_INTENT_PURPOSE=personal-ordering
```

- The label is fixed per tool. Tool callers cannot set it.
- The optional purpose comes only from `DOORDASH_MCP_INTENT_PURPOSE`, and only a **predefined category** is ever sent:

  | Value | Sent as |
  |---|---|
  | `personal` | `personal use` |
  | `personal-ordering` | `personal food ordering` |
  | `household` | `household ordering` |
  | `work-meal` | `work meal ordering` |
  | `testing` | `testing` |

  Matching is case-insensitive and also accepts the label itself. Any other value (free prose, names, addresses, pasted text) is ignored completely, so nothing personal can reach `--intent` through this variable. `dd_server_info` shows the purpose that is actually in effect.
- The whole intent never exceeds 100 characters.

### Stripping vendor directives

DoorDash responses can include `assistant_instructions` (for example, "Do NOT output additional text…") and `widget_*` UI hints. dd-cli's own help tells terminal agents to ignore them. This server removes them recursively before results reach the model. Set `DOORDASH_MCP_KEEP_VENDOR_DIRECTIVES=true` only for debugging.

## Client configuration

Replace `/ABS/PATH/TO` with your checkout path and `/ABS/PATH/TO/node` with the output of `which node`.

### Claude Desktop (`claude_desktop_config.json`)

On macOS, the file is `~/Library/Application Support/Claude/claude_desktop_config.json`.

```json
{
  "mcpServers": {
    "doordash": {
      "command": "/ABS/PATH/TO/node",
      "args": ["/ABS/PATH/TO/doordash-cli-mcp/dist/index.js"],
      "env": {
        "DOORDASH_CLI_PATH": "/Users/YOU/.local/bin/dd-cli"
      }
    }
  }
}
```

### Hermes (`~/.hermes/config.yaml`)

Hermes passes `PATH`, `HOME`, `USER`, `LANG` and `TMPDIR` to stdio servers. That is all dd-cli needs to reach the macOS Keychain login.

```yaml
mcp_servers:
  doordash:
    command: /ABS/PATH/TO/node
    args:
      - /ABS/PATH/TO/doordash-cli-mcp/dist/index.js
    env:
      DOORDASH_CLI_PATH: /Users/YOU/.local/bin/dd-cli
    trust: untrusted
```

`trust: untrusted` tells Hermes to treat this server's tool output (which contains DoorDash- and merchant-controlled text) as untrusted. For a named profile, add the same block to that profile's `config.yaml` (`hermes -p <profile> …`). Keep Hermes's `approvals.mode` on a confirming setting so cart writes stay visible.

### Moonstone

Moonstone is a client for your Hermes agent: its chats run on Hermes, so they use Hermes's MCP servers. Add the [Hermes block](#hermes-hermesconfigyaml) above to **every Hermes profile Moonstone uses**, then reload MCP servers in Hermes (or restart the gateway). New Moonstone chats on those profiles can then call the `dd_*` tools. Checkout links open in the phone's browser, where you complete the order in DoorDash's UI.

If you run Hermes on another machine and want it to reach this server over the network, use the [HTTP mode](#optional-loopback-http-mode) behind an authenticated tunnel rather than exposing the port. Hermes takes `url` and `headers`:

```yaml
mcp_servers:
  doordash:
    url: https://dd-mcp.your-tunnel.example/mcp
    headers:
      Authorization: "Bearer ${DOORDASH_MCP_HTTP_TOKEN}"
    trust: untrusted
```

### T3 Code (stdio)

T3 Code manages the MCP servers it gives its agents. Ask the T3 agent to add one, or add it in T3 Code's MCP settings, with server name `doordash` and this stdio definition (`command` + `args` + `env`):

```json
{
  "name": "doordash",
  "server": {
    "command": "/ABS/PATH/TO/node",
    "args": ["/ABS/PATH/TO/doordash-cli-mcp/dist/index.js"],
    "env": {
      "DOORDASH_CLI_PATH": "/Users/YOU/.local/bin/dd-cli"
    }
  }
}
```

Add it per project (with a project id) if you only want it available in one project.

### Any other MCP client

Use `command` set to `node` and `args` set to `["/ABS/PATH/TO/doordash-cli-mcp/dist/index.js"]`. After `npm link`, `doordash-cli-mcp` is also on your `PATH`.

## Optional: loopback HTTP mode

```sh
export DOORDASH_MCP_HTTP_TOKEN="$(openssl rand -hex 32)"
node dist/index.js --http --port 8848
# → http://127.0.0.1:8848/mcp  (POST only, stateless)
```

- It binds to `127.0.0.1`. This is hard-coded and cannot be configured.
- It **fails closed**: the server will not start without `DOORDASH_MCP_HTTP_TOKEN` of at least 32 characters.
- Every request goes through these checks, in order:
  1. The peer must be loopback.
  2. The `Host` must exactly match `127.0.0.1:<port>` or `localhost:<port>` (plus any `DOORDASH_MCP_ALLOWED_HOSTS`).
  3. `Origin`, if present, must be `http://127.0.0.1:<port>` or `http://localhost:<port>` (plus `https://<allowed host>`).
  4. The `Authorization: Bearer <token>` header must match, compared in constant time.
- Failures return 403 for Host or Origin and 401 for the token. More than 16 concurrent authenticated requests get 503.
- If you front it with a tunnel such as Cloudflare Tunnel, also protect the tunnel hostname with Cloudflare Access. Keep the bearer token too.

## Opt-in: placing orders from the agent

The default and recommended finish is `dd_order_checkout_url`, where you place the order in DoorDash's UI. If you set `DOORDASH_MCP_ALLOW_ORDER_SUBMIT=true`, the server also registers `dd_order_submit`, which **charges your default payment method immediately**. It enforces all of the following:

- `confirm_live_charge` must be the literal `true`.
- `tip_cents` must be an integer from 0 to `DOORDASH_MCP_MAX_TIP_CENTS` (default 2000, which is $20). It must be exactly 0 when the previewed quote is **pickup**, judged from the fulfillment mode in the quote payload, not from the request parameters.
- A fresh, positively validated `dd_order_preview` of the same cart must exist in this session. Its `scheduled_time`, `fulfillment`, `priority` and `no_apply_credits` must match the submit request, and an explicit `fulfillment` must match the mode the quote actually returned.
- `approved_total_cents` must equal the previewed `net_total_before_tip` (in cents) that the user approved.
- A preview that requested work benefits or a budget (`include_work_benefits`, `selected_budget_id`), or whose payload shows a budget/expense program (a budget-like key such as `budget_id`, or a payment-related value such as `payment_method_type: "WORK_BUDGET"` / `funding_source: "company_budget"`, matched case-insensitively), is **refused** for submit: `order submit` cannot select a budget and would charge the consumer default payment method instead. Use `dd_order_checkout_url` for those orders.
- Group carts are refused.
- A write-ahead ledger marks the cart as spent *before* dd-cli starts. A second submit of the same cart (compared case-insensitively) is refused, even after a timeout or a cancelled call.
- It runs under the mutation lock and is **never retried**. On a timeout it returns `UNKNOWN_OUTCOME`. Check `dd_order_status` or `dd_order_history`, and never resubmit.

These checks reduce the chance that the charged amount differs from what the user approved, but they **cannot guarantee it**: prices, fees, promos and availability can change between the preview and the submit, and `order submit` charges whatever DoorDash computes at that moment. The captured dd-cli v0.2.5 `--help` documents no tip cap, and DoorDash offers no idempotency key, so the tip cap and the duplicate-submit guard live in this wrapper. Consider a low-limit virtual card as your DoorDash default.

> **The duplicate-submit ledger, preview freshness and group-cart memory are per process.** They live in memory in one server process and are not shared with any other process. Two independent stdio servers (two MCP clients, two Hermes profiles, a restart) each start with an empty ledger and could each submit the same cart. Keep `DOORDASH_MCP_ALLOW_ORDER_SUBMIT` **off** for every server except, at most, a single long-lived process; if you run more than one server against the same account, leave submit disabled everywhere and use `dd_order_checkout_url`.

## Upgrading dd-cli v0.2.5 → v0.2.6

The installed v0.2.5 macOS binary is **ad-hoc signed** (`TeamIdentifier=not set`), and Gatekeeper rejects it. The v0.2.6 binary is Developer ID–signed by **DoorDash, Inc. (W44ZWC57TC)** with the hardened runtime. It also carries the `com.apple.security.cs.disable-library-validation` entitlement, so it will load *any* dylib placed in its `_internal/` folder. For that reason, install it into a **root-owned** directory instead of the user-writable `~/.local/bin`, and **do not run the bundled `install.sh`**. That script strips quarantine, deletes and recopies a shared `~/.local/bin/_internal`, and offers to install agent skills.

The steps below only download, verify and copy files. They stage the new version into its **own versioned directory** and verify it there *before* anything points at it, and they never touch your existing v0.2.5 install, so rollback is just pointing back at the old path. Nothing contacts your DoorDash account until you run `login` at the end.

```sh
set -euo pipefail
WORK="$(mktemp -d)"; cd "$WORK"
V=v0.2.6; A=dd-cli-$V-darwin-arm64
DEST=/opt/dd-cli/$V                     # versioned, root-owned install path

# 1. Download the release archive (GitHub CLI or curl)
gh release download "$V" -R doordash-oss/doordash-cli -p "$A.tar.gz"
#   curl -fL -o "$A.tar.gz" "https://github.com/doordash-oss/doordash-cli/releases/download/$V/$A.tar.gz"

# 2. Verify the SHA-256 of the archive (published digest for darwin-arm64) BEFORE extracting
echo "6f9bad1c93812c181fc65a6449c8d61d59ab872bbf3e60a6a6f061725396d5af  $A.tar.gz" | shasum -a 256 -c -

# 3. Extract and verify the code signature + Team ID of the extracted binary
tar -xzf "$A.tar.gz"
codesign --verify --strict --verbose=2 "$A/$A"
codesign -dv --verbose=4 "$A/$A" 2>&1 | grep -E '^(Identifier|Authority|TeamIdentifier|CDHash)='
#   Expect:
#     Identifier=com.doordash.dd-cli
#     Authority=Developer ID Application: DoorDash, Inc. (W44ZWC57TC)
#     TeamIdentifier=W44ZWC57TC
#     CDHash=ac5f3376b32d90fe4379c8c529c0bd19cc32a09f
codesign -dv --verbose=4 "$A/$A" 2>&1 | grep -q '^TeamIdentifier=W44ZWC57TC$' || { echo "WRONG SIGNER - STOP"; exit 1; }

# 4. Stage into a NEW versioned directory (refuses to overwrite an existing one)
[ ! -e "$DEST" ] || { echo "$DEST already exists - STOP (inspect or remove it yourself)"; exit 1; }
sudo mkdir -p "$DEST"
sudo cp "$A/$A" "$DEST/dd-cli"
sudo cp -R "$A/_internal" "$DEST/_internal"
sudo chown -R root:wheel /opt/dd-cli
sudo chmod -R u=rwX,go=rX /opt/dd-cli

# 5. Verify the STAGED copy before using it: same bytes, valid signature, right signer, runs
cmp "$A/$A" "$DEST/dd-cli"
shasum -a 256 "$A/$A" "$DEST/dd-cli"    # the two digests must be identical
codesign --verify --strict --verbose=2 "$DEST/dd-cli"
codesign -dv --verbose=4 "$DEST/dd-cli" 2>&1 | grep -q '^TeamIdentifier=W44ZWC57TC$' || { echo "WRONG SIGNER - STOP"; exit 1; }
"$DEST/dd-cli" --version                # dd-cli, version 0.2.6

# 6. Sign in once with the new binary (its signing identity changed, so
#    macOS may show a Keychain prompt; allow it only for this binary)
"$DEST/dd-cli" login
```

**Switch over** only after step 5 passed: set `DOORDASH_CLI_PATH=/opt/dd-cli/v0.2.6/dd-cli` in your client config and restart the client. For terminal use, add `/opt/dd-cli/v0.2.6` to your `PATH`. Don't symlink the binary elsewhere: it finds `_internal/` relative to its own location.

**Rollback:** point `DOORDASH_CLI_PATH` back at `~/.local/bin/dd-cli` (left untouched above) and restart the client. Future upgrades go into their own `/opt/dd-cli/<version>` directory the same way, so the previous version stays available until you remove it.

**Optional cleanup, once you are happy with v0.2.6** (separate from the upgrade; nothing above depends on it):

```sh
# Retire the old v0.2.5 executable (keep a backup)
mkdir -p ~/dd-cli-v0.2.5-backup
mv ~/.local/bin/dd-cli ~/dd-cli-v0.2.5-backup/
```

`~/.local/bin/_internal` is a *shared* folder name used by PyInstaller-built tools. Only move it after checking that no other tool in `~/.local/bin` uses it (for example, look for other PyInstaller binaries next to it). If in doubt, leave it:

```sh
# Only if dd-cli was the sole PyInstaller tool in ~/.local/bin:
mv ~/.local/bin/_internal ~/dd-cli-v0.2.5-backup/
```

- **Never** set `DD_CLI_ACCESS_TOKEN` on the Mac. It silently overrides the Keychain login.
- v0.2.6 changes the `--json-output` envelope (a plain object instead of an MCP envelope) and adds stable exit codes. This server handles both shapes.
- After any upgrade, re-capture `--help` offline and compare the command tree before trusting new flags:

  ```sh
  DD_CLI_ACCESS_TOKEN=dummy HTTPS_PROXY=http://127.0.0.1:1 HTTP_PROXY=http://127.0.0.1:1 NO_PROXY="" BROWSER=/bin/false \
    /opt/dd-cli/v0.2.6/dd-cli order preview --help
  ```

- **Linux (amd64):** use `dd-cli-v0.2.6-linux-amd64.tar.gz` with SHA-256 `b6abad40c4881589611d3b87e8f5e68fa5473f12469bd2a9d71db7064c5ff051`. The same root-owned layout applies. It has no codesign step. It requires glibc 2.30 or later and bundles OpenSSL 1.1.1w.

## Development

```sh
npm run build       # tsc → dist/
npm run typecheck   # strict TypeScript over src + tests
npm test            # builds, then runs the Vitest suite
```

The tests never touch the real `dd-cli`, the network or the Keychain. `test/fixtures/mock-dd-cli.mjs` is a stand-in executable that:

- records the exact argv and environment it receives;
- validates every option against `test/fixtures/dd-cli-v0.2.5-options.json`, a table derived from the real v0.2.5 `--help` output, and exits 2 like Click on an unknown option or missing value;
- returns realistic JSON in both the v0.2.5 and v0.2.6 shapes.

The suite covers:

- exact argv for every tool;
- flag and shell injection attempts;
- intent sanitization;
- submit registration and guards;
- checkout-URL validation, including the error paths;
- preview fail-closed validation and submit/quote binding (budgets, pickup tips, totals);
- stale-preview races, group-cart refusal and the case-insensitive submit ledger;
- operation-level failures (`success: false`, `error`, array- and object-valued `errors`, outer-envelope errors, `item_errors`), positive removal checks and `UNKNOWN_OUTCOME`;
- prototype-safe parsing, quote cart identity, work-budget value detection and group-cart store tracking;
- directive stripping (including multi-block output and `widget_v2`-style keys) and secret redaction before truncation (compound names, quoted multi-word values, parsed error codes);
- mutex serialization, the no-retry rule, queue/concurrency bounds and child shutdown;
- stdio end-to-end (built `dist/index.js`), including child cleanup on stdin EOF;
- HTTP transport security: loopback bind, fail-closed token, Host and Origin checks, and bearer auth.

## Terms and data

dd-cli's bundled terms limit use to your own account for personal, non-commercial purposes. They forbid reverse engineering and limit retaining CLI-accessed data beyond the transaction. This server:

- keeps only in-memory, per-process state: preview freshness (with the quoted total and mode), submitted cart IDs and known group-cart IDs and stores;
- writes no logs of payloads;
- never decompiles or probes dd-cli.

Use LLM settings with no training on, and minimal retention of, your conversations where you can.

## License

MIT. See [LICENSE](LICENSE).
