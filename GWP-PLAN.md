# GWP Cart Transformer — plan and context

Shopify extension-only app: "Gift With Purchase" (free gift when crossing a
minimum subtotal). Based on the architecture of `free-gift-gwp-validation`
(sibling project, same parent repo), simplifying duplicate gift-line
consolidation with a Cart Transform Function (`linesMerge`) instead of
storefront JS logic.

Target store: **confirmed Shopify Plus** (see "Plus pivot" below).
`lineUpdate` / price override in `linesMerge` ARE used, so we don't depend
on the merchant manually setting the gift variant to $0 in the catalog.

## The 4 extensions

| Extension | Handle | Type | Role |
|---|---|---|---|
| Admin action | `parks-admin-action-ui` | `ui_extension` (admin.product-details.action.render) | UI to pick the gift product/variant, min_subtotal, status, test mode/tag. Saves everything to `shop.metafields['$app:gwp']['config']`. Registers the metafield definition (storefront PUBLIC_READ) and activates the Cart Transform (`cartTransformCreate`), both idempotently. |
| Theme extension | `parks-theme-extension` | `theme` (app embed block) | Reads the config via Liquid, injects it into `<script id="gwp-config">`, and the JS adds/removes the gift line as the subtotal qualifies or not. |
| Cart Transform Function | `parks-cart-transformer` | `function` (`cart.transform.run`) | 1 line of `gift_variant_id` → `lineUpdate` clamps it to $0. 2+ lines → `linesMerge` folds them into one AND clamps to $0 in the same operation. **The only new piece relative to the reference project.** |
| Cart & Checkout Validation Function | `parks-cart-checkout-validation` | `function` (`cart.validations.generate.run`) | Server-side enforcement: blocks checkout if the gift is in the cart and the subtotal doesn't reach the minimum, or if the total gift quantity exceeds 1. Doesn't trust the JS or the transform. |

Metafield shared by all of them: shop metafield `$app:gwp.config` (json):
`status` (active/draft), `min_subtotal`, `gift_variant_id`, `test_mode`,
`test_tag[]`.

Access scopes (`shopify.app.toml`): `read_products, write_products,
read_customers, write_cart_transforms, write_validations` (the last one
doesn't actually let the extension activate the validation function — see
point 6 — but it's declared anyway because `write_validations` is still
required for the mutation to work from any context with offline access).

## Decisions made explicitly with the user (not assumed)

### 1. `linesMerge` self-referencing — EXPERIMENTAL, unconfirmed in Shopify's docs

I researched the official docs (`shopify.dev/docs/api/functions/latest/cart-transform`)
and several `Shopify/function-examples` / `Shopify/shopify-function-javascript`
issues. Every real-world `linesMerge` example uses a `parentVariantId`
**different** from the merged variants (bundle pattern: N components → 1
dedicated bundle variant). No source confirms or rules out `parentVariantId`
being the **same** variant as the merged lines (our case: 2+ lines of the
same gift variant → 1 line of that same variant), nor how the resulting
quantity is computed in that degenerate case (we assume: sum of the input
lines' quantities, since that's the only reasonable reading of the
`CartLineInput.quantity` field, but it isn't documented).

**User's decision:** proceed with self-referencing (`parentVariantId =
gift_variant_id`) anyway, accepting it's an undocumented use. Explicitly
flagged in the code as EXPERIMENTAL. **Before trusting this in production,
it must be verified live** with `shopify app dev` against a real cart: add
the gift variant twice (two separate calls to `/cart/add.js` or an external
app) and confirm it actually collapses into a single line, and what
quantity it shows. The local tests (vitest + shopify-function-test-helpers)
only validate the output's shape against the schema — they don't run the
real checkout engine, so they don't prove Shopify accepts/renders this
correctly.

If live verification shows this doesn't work (error, or no merge), this
function should be reverted to `NO_CHANGES` and duplicate consolidation
moved back to the storefront JS (see below, code removed but easy to
restore from `free-gift-gwp-validation`).

### 2. The atomic 422 retry patch STAYS (not removed)

The original plan assumed `linesMerge` would make both (a) consolidating
duplicates in JS and (b) the atomic retry patch on 422 unnecessary. I
verified these are two distinct problems:

- **(a) Consolidating duplicates** — yes, solved by `linesMerge`. Removed
  from the JS.
- **(b) The 422 deadlock** — the validation function can reject a quantity
  change on the **customer's own** line (not the gift's) if that change
  would drop the subtotal below the minimum while the gift is still
  present, **even with a single gift line, no duplicates at all**.
  `linesMerge` doesn't touch this scenario at all (no duplicate lines
  involved). Removing the patch would reintroduce this deadlock (customer
  stuck, unable to lower their quantity).

**User's decision:** keep the atomic retry patch intact. Only the
"consolidate duplicates" logic (keep 1, delete the rest) is removed.

### 3. Plus pivot: enabling the price clamp with `lineUpdate`/`linesMerge`

The project's entire initial premise (and the `GWP_LINE_UPDATE_TODO` comment
left as a flag) assumed the target store was **not** Plus. The user later
confirmed (with a screenshot of `Settings → Plan` showing "Plus") that it
**is**. This invalidates the original reason for avoiding `lineUpdate`, and
opens the door to the gift's $0 no longer depending on the merchant manually
setting the variant to $0 in the catalog.

Before enabling it I researched an important detail: an issue reported in
`Shopify/function-examples#470` documents that applying an `update`
operation AND a `merge` operation on the **same original cart line** within
the same function result makes Shopify **silently ignore the update's price
change** (contradicting the official docs, which say both should apply). To
avoid stepping on that bug, the final design NEVER combines `lineUpdate` +
`linesMerge` on the same line. Instead:

- **0 or 1 gift line** → `lineUpdate` with
  `price.adjustment.fixedPricePerUnit.amount = "0.00"` on that line.
- **2+ gift lines** → `linesMerge` with its own
  `price.percentageDecrease.value = "100.0"` (100% discount = $0) in the
  SAME merge operation, with no additional `lineUpdate`. This achieves
  "merge + zero out" without ever combining two different operations on the
  same original line, which is exactly the broken scenario from issue #470.

**Things still unconfirmed (pending live verification, in addition to point
1's `linesMerge` self-referencing):**
- The exact format/scale of `percentageDecrease.value` (assumed 0-100, like
  Shopify's Discount Functions; no official `linesMerge`/`merge` example
  with `price` confirms it with a concrete value).
- Whether `linesMerge` with `price` works just as well in the
  self-referencing case (parentVariantId = the merged variant) as in the
  normal, documented bundle case.

This means the merchant **no longer needs** to set the gift variant to $0
in the catalog — the function now forces the $0. It's still good practice
to have a variant dedicated exclusively to the gift (hidden, not sellable
any other way) so that a `lineUpdate`/`linesMerge` with a 100% discount
doesn't accidentally give away a variant that's also sold normally.

### 4. Marker pivot: transform and validation now filter by `_gwp_gift`

Direct consequence of point 3: since the catalog is no longer the source of
the $0, the same variant can have a real price (e.g. $25) and at the same
time have a line clamped to $0 by the function. This means it's no longer
safe to treat "any line matching the variant" as "the gift" — a customer
who genuinely adds a second unit of the same variant (not through the theme
JS, so without the `_gwp_gift: true` property) expects to pay full price
for it, and it should NOT:
- also get clamped to $0 (accidentally giving it away), nor
- count toward the "minimum subtotal" / "max 1 gift" rules and block their
  checkout with "Only one free gift is allowed" over something they're
  genuinely paying for.

**User's decision:** filter by the `_gwp_gift: true` marker in BOTH
functions (not just the transform):
- `parks-cart-transformer`: only marked lines get clamped to $0 / merged.
  Any line of the same variant without the marker stays completely
  untouched, at its real catalog price.
- `parks-cart-checkout-validation`: only marked lines count toward
  `giftQuantity` (minimum subtotal and "max 1 gift"). An unmarked line
  never blocks checkout.

This reverses an earlier design decision (matching by variant id, ignoring
the marker, inherited from when the catalog ALWAYS had the variant at $0
and there was no need to distinguish). Accepted risk: someone with
technical access (direct API, another app) could in theory try to spoof the
`_gwp_gift: true` property to give themselves the variant for free — but
that already requires stepping outside the normal storefront/checkout flow,
outside this app's scope.

The transform already adds `_gwp_gift`/`Gift` as attributes when merging
duplicate lines (`linesMerge.attributes`), so the resulting merged line
stays marked and the validation function keeps recognizing it correctly
after the merge.

### 5. REAL BUG found live: the validation function was never running

Testing live (`testing-david-plus.myshopify.com`), the user reported that
checkout let 4 gift units through without blocking. Diagnosed via
`.shopify/logs`: **53 recorded invocations of `parks-cart-transformer`, 0
of `parks-cart-checkout-validation`, ever** - the function wasn't even
running (not a logic bug in `cartValidationsGenerateRun`).

Root cause: unlike the reference project `free-gift-gwp-validation` (which
also didn't have this and was probably never tested live), this function
was missing an explicit activation via the `validationCreate` mutation -
exactly the same kind of step that `cartTransformCreate` does for the Cart
Transform, but for `cart.validations.generate.run`-type functions. Without
that call, the extension compiles and registers in the bundle (visible in
`.shopify/dev-bundle/manifest.json`), but Shopify never invokes it.

First attempt (fixed later, see point 6 below - **spoiler: this approach
doesn't work from a UI extension and was eventually reverted**):
- `write_validations` scope added to `shopify.app.toml` (required by
  `validationCreate`).
- `ensureCartValidationActive()` in `ActionExtension.jsx`: first queries
  `validations(first: 50) { nodes { shopifyFunction { handle } } }` to check
  whether a Validation with `handle: "parks-cart-checkout-validation"`
  already exists (there's no confirmed "already exists" error code for
  `validationCreate`, so this avoids duplicating validations - the store
  has a cap of 25). If none exists, calls `validationCreate` with
  `enable: true, blockOnFailure: true`. Runs on every save, alongside
  `ensureStorefrontMetafieldAccess` and `ensureCartTransformActive`.

After reinstalling the app with the new scope and saving again, the
validation STILL didn't activate - the real reason (it wasn't the scope) is
explained in point 6. `ensureCartValidationActive()` was removed from the
final code.

### 6. `validationCreate` CANNOT be called from a UI extension (platform limitation, not a bug)

After reinstalling the app with the `write_validations` scope and saving the
Admin Action several times, `.shopify/logs` kept showing **0 invocations**
of `parks-cart-checkout-validation` (against 53+ for the transform). And in
Shopify Admin → Settings → Apps → parks-gwp-cart-transformer it kept
showing **"Functions: 1 active"** (just the transform), even after
re-saving.

Diagnosis: I tested the SAME `validationCreate` mutation by hand in the
local GraphiQL exposed by `shopify app dev`
(`http://localhost:3457/graphiql`) against the same store/app, and there it
**did work** (`enabled: true, blockOnFailure: true`, no userErrors). This
rules out a syntax problem, a scope problem, or a problem with the mutation
itself - the same code, from a different context, works.

The real difference: Admin UI Extensions make "Direct API access" calls to
the Admin GraphQL API (`fetch("shopify:admin/api/graphql.json")`) in
**online** mode, with the logged-in staff member's permissions, not with
the app's **offline** install token. `validationCreate` requires offline
access (documented by Shopify: "*If your extension needs to use offline
access mode, you should make requests using your app's backend*"). The
CLI's GraphiQL does use a token with offline access, which is why it works
there. `cartTransformCreate`, on the other hand, IS reachable in online
mode (which is why `ensureCartTransformActive()` works fine from the
extension) - not every "activation" mutation has the same access
requirement.

**Architectural consequence:** a 100% extension-only app (no backend, which
is exactly this project's goal) **cannot programmatically activate** the
Cart & Checkout Validation function from any of its own extensions. There's
no way around it without adding a backend.

**User's decision:** remove `ensureCartValidationActive()` from the admin
action (code that can never succeed, don't leave it in as a false
best-effort) and document here the one-time manual step that has to be run
once per shop/install:

```graphql
mutation {
  validationCreate(validation: {
    functionHandle: "parks-cart-checkout-validation"
    enable: true
    blockOnFailure: true
    title: "Gift With Purchase enforcement"
  }) {
    validation { id enabled blockOnFailure }
    userErrors { field message code }
  }
}
```

How to run it: with `shopify app dev` running, open
`http://localhost:3457/graphiql` (local URL printed by the CLI itself) and
run the mutation above against the connected store. Needed once per store -
if the app gets uninstalled and reinstalled on that store, it has to be run
again (same rule as `cartTransformCreate`, except that one is automated and
this one isn't). Before running it, it's worth checking there isn't already
a validation for this handle:

```graphql
query {
  validations(first: 50) {
    nodes { id enabled shopifyFunction { handle } }
  }
}
```

### 7. REAL BUG found live: the theme's App Embed was OFF

After activating the validation function (point 6), the theme JS
(`gwp-add-to-cart.js`) still wasn't running on the real storefront: no
`[GWP]` logs in the console, no network request for the file. The block's
liquid (`shop.metafields['$app:gwp']['config']`) was fine.

Root cause: the "Gift With Purchase" toggle in Theme Editor → App embeds
was off for the theme actually serving the test storefront ("parks-project",
Draft, not the auto-generated "App Ext. Host" used by the isolated preview
at `127.0.0.1:9293`). App Embeds don't turn themselves on with
`shopify app dev`; they have to be turned on by hand, per theme, and the
toggle seems to reset to OFF when the app is uninstalled/reinstalled.

**Fix:** manually turn the toggle on in the correct theme's Theme Editor and
save. Confirmed afterward: `window.fetch` ends up patched (no longer
native) and `#gwp-config` shows up in the HTML with the correct values.

### 8. Test cart stuck with 2 gifts, no mutation fixes it — diagnosis

The user reported (once validation was already active and the App Embed
already on) a cart with the gift line at quantity 2, correctly blocked at
checkout ("Only one free gift is allowed per order.") — but **no** attempt
to fix it from the storefront worked: not lowering that line to 1, not to
0, not changing an unrelated line's quantity, not `/cart/clear.js`, not the
`/cart/clear` link. All of them returned the same 422, even mutations that
should have left the cart in a valid state.

**Verification on a 100% fresh cart** (cart cookie manually cleared, never
visited `/checkout`): tried to reproduce the same invalid state through
every possible route — a single `/cart/add.js` call with quantity 2, two
concurrent `/cart/add.js` calls (`Promise.all`), and `/cart/change.js`
bumping an existing line from 1 to 2 — and in all three cases Shopify
blocked the mutation **before** it applied (the line never actually reached
quantity 2; the cart stayed intact and valid the whole time). It wasn't
possible to reproduce the stuck state from scratch.

**Conclusion:** the user's stuck cart almost certainly entered that invalid
state **before** the validation function was actually active (recall point
6: `validationCreate` never ran until it was manually activated via
GraphiQL, mid-way through this testing session). Once activated, the
validation started evaluating a cart that already carried the violation
from before, and since Shopify's checkout appears to block **every**
mutation on a cart with an active failing validation (not just the one that
caused it), there's no mutation that can retroactively get it out of that
state from the storefront. No recovery path was found other than
abandoning that cart (new cookies / new window) — for a real customer's
cart this shouldn't happen again, since the validation is now active from
the very first mutation onward.

**Real bug found along the way (fixed):** `gwp-add-to-cart.js` had a
function `isAnyGiftVariantLine` that identified "the gift line" by
`variant_id` alone, without checking the `_gwp_gift` marker — it had stayed
that way since before the "marker pivot" (point 4) and was never updated to
reflect it. Consequence: if a customer had both the marked gift line AND a
second unit of the same variant genuinely purchased at normal price (the
exact scenario point 4 exists to support), and the offer stopped applying
(e.g. the subtotal dropped, or the market changed), the automatic cleanup
(`removeLines`) would wipe out **both** lines — including the one the
customer paid for. Renamed to `isMarkedGiftLine`, now also requires
`item.properties['_gwp_gift'] === 'true'`, consistent with the transform
and the validation function.

### 9. What exactly happens when GWP is "turned off"

There are TWO independent switches, and turning one off doesn't turn the
other off:

**A) `status: "draft"` in the Admin Action** (the switch meant for "turn the
offer off"). Effect on each of the 4 pieces:
- **Theme JS**: `offerApplies()` returns `false` → never adds the gift, and
  if a marked line already existed it actively removes it on the next sync
  (`removeLines`). This was already correct before today.
- **Cart Transform**: **bug found and fixed today** — the function never
  checked `status`, so if for any reason a marked line stayed alive (JS
  hadn't run its cleanup yet, or the App Embed is off), it kept clamping it
  to $0 **forever**, with the validation function protecting nothing (see
  next point). Now, with `status: "draft"`, the transform returns
  `NO_CHANGES` and that line goes back to its normal catalog price.
- **Validation function**: already returned `{ operations: [] }` in draft
  (no change today) — blocks nothing.
- **Net result with `status: "draft"`**: the gift variant behaves like a
  100% normal product in every sense — no auto-add, no $0, no checkout
  rules — regardless of what happens with the App Embed.

**B) The App Embed toggle in the Theme Editor** (only turns off the
storefront JS, nothing server-side). If this is turned off but `status`
stays `"active"`:
- No new gifts get added to anyone (the script that would do it doesn't
  run).
- A marked line a customer already had in their cart BEFORE the embed was
  turned off doesn't clean itself up (nobody runs `removeLines`) — it stays
  clamped to $0 by the transform and still counts toward the validation
  function's rules (because `status` is still active). This is expected:
  turning off just the embed means "stop offering the gift to new people,"
  not "revoke gifts already granted to existing carts."
- For a full, clean shutdown, `status: "draft"` has to be set (not just the
  embed turned off).

**Should the Validation function resource itself (the `validationCreate`
resource in Shopify) get disabled/deleted when GWP is turned off?** Not
feasible and not necessary. Not feasible: `validationUpdate`/deleting it
requires offline access, the same architectural limitation from point 6 —
this extension could never do it. Not necessary: with `status: "draft"` the
function stays technically "active" in Shopify but is a total no-op
(always returns `{ operations: [] }`, without logging any error) because
there are never any marked lines to evaluate — the effect for the merchant
and the customer is identical to it being disabled.

### 10. The offer requires a logged-in customer (all 3 enforcement layers)

**User's decision:** an anonymous (not logged in) visitor must never receive
the free gift, regardless of subtotal/country/status. Live-tested and found
this was NOT previously enforced anywhere — with `test_mode` off, any
visitor (logged in or not) that met the subtotal/US/USD conditions got the
gift. Fixed in all 3 layers, mirroring the existing `status: "draft"`
pattern:

- **Theme JS** (`gwp-add-to-cart.js`): `offerApplies()` now also requires
  `config.logged_in`, sourced from a new `"logged_in"` key in the
  `#gwp-config` script tag (`gwp-add-to-cart.liquid`), set from Liquid's
  `{% if customer %}`. If the customer logs out mid-session and a marked
  line already exists, the next sync removes it, same as any other
  "no longer qualifies" condition.
- **Cart Transform** (`cart_transform_run.ts`): queries
  `cart.buyerIdentity.isAuthenticated` and returns `NO_CHANGES` if false,
  right after the `status: "draft"` check - a marked line on an anonymous
  cart is not clamped to $0.
- **Validation function** (`cart_validations_generate_run.ts`): also queries
  `cart.buyerIdentity.isAuthenticated`; if a marked gift line is present
  (`giftQuantity > 0`) and the buyer isn't authenticated, checkout is
  blocked with "Please log in to your account to receive the free gift." -
  this is the layer that can't be bypassed by skipping the storefront.

Both function `.graphql` input queries were updated to request
`buyerIdentity { isAuthenticated }` and their `generated/api.ts` types were
regenerated (`shopify app function typegen`) accordingly. All pre-existing
test fixtures that expect the gift to actually apply were updated to
include `"buyerIdentity": {"isAuthenticated": true}`; two new fixtures
(`not-authenticated-leaves-marked-line-untouched.json` for the transform,
`not-authenticated-blocks-checkout.json` for validation) cover the blocked
case.

**Live-verified after deploy (`parks-gwp-cart-transformer-4`)** on
`testing-david-plus.myshopify.com`: logged-in + qualifying subtotal → gift
added at $0, a second add attempt correctly blocked ("Only one free gift is
allowed per order"); logged out (via `/account/logout`) + qualifying
subtotal → gift add correctly blocked with the new "Please log in..."
error, no line ever added.

**The deadlock this created, and how it was solved.** Emitting a validation
error for "marked gift line present + not authenticated" broke the theme
JS's automatic cleanup: an error returned by a cart-validation function
blocks EVERY cart mutation while the condition holds, *including* the
`/cart/change.js` (`quantity: 0`) that the script fires to remove that very
line. Confirmed live from the function-run logs: each removal attempt was
rejected 422 with our own "Please log in..." message, the failed request
re-triggered `liquid-ajax-cart:request-end` -> another sync -> another
rejected removal, at dozens of requests per second (which tripped Shopify's
rate limiting and a Cloudflare CAPTCHA on the test store). The gift line
could then only be removed by hand - the opposite of the point of the
feature.

The fix is to make the validation function ignore marked lines that aren't
actually free. The Cart Transform runs BEFORE validation (transform ->
discounts -> validation), and it only clamps a marked line to $0 when the
offer genuinely applies (active + authenticated). So the price validation
sees is already the verdict: a marked line still at its catalog price is
one the transform deliberately refused to make free - a leftover, not a
free gift - and validation now treats it as an ordinary purchase and
returns no errors. The removal is no longer blocked and the cleanup lands
on the first try. Requires `cost { amountPerQuantity { amount } }` in the
validation's input query.

This keeps the checkout guarantee intact: if a genuinely free ($0) marked
line ever reaches an unauthenticated cart (i.e. the transform was bypassed
or failed), `giftQuantity > 0` still holds and checkout is still blocked.
The two cases are covered by separate fixtures -
`not-authenticated-blocks-checkout.json` ($0 line -> blocked) and
`leftover-full-price-gift-line-does-not-block.json` (catalog-price line ->
no errors, so cleanup can proceed).

**Caveat:** this relies on the gift variant's catalog price NOT being $0
(consistent with the "Plus pivot" decision - the transform exists precisely
so the merchant doesn't have to zero it out). If a merchant does set the
gift variant to $0 in the catalog, a leftover marked line looks "free" to
validation and the deadlock returns.

**Two supporting guards in `gwp-add-to-cart.js`,** both worth keeping
independently of the above:
- `CLEANUP_RETRY_COOLDOWN_MS` (5s) in `syncGiftLine()` - caps automatic
  cleanup retries so that *any* future condition that blocks a removal
  degrades into one attempt per interval (the 10s poll still guarantees
  eventual cleanup) instead of a request storm.
- A no-op guard in `retryBlockedChangeAsCombinedUpdate()`: if the blocked
  request only touched a gift line, the "compensating" combined update
  would be byte-for-byte the request that was just rejected, so retrying it
  only loops. `isGiftThresholdError` therefore deliberately matches ONLY
  the subtotal-threshold message - an earlier attempt to also match the
  login message routed our own removal failures into this retry path and
  amplified the loop.

**Live-verified after deploy (`parks-gwp-cart-transformer-8`),** against
the real published theme with all dev previews cleared: anonymous cart
holding a leftover marked line at its catalog price ($4.00, i.e. the
transform correctly refused to clamp it) -> on page load the line was
removed automatically, no manual action, and zero cart requests in the
following 8 seconds (previously dozens per second).

**Debugging gotcha that cost hours - check this FIRST:** if the storefront
renders no `#gwp-config` and no `gwp-add-to-cart.js` at all, the app is
probably fine and the browser is simply being served a different theme.
Confirm with `Shopify.theme.id` / `Shopify.theme.name` in the console and
compare against the active theme. A `shopify app dev` session creates a
development theme and pins the browser to it with a preview cookie that
survives killing the process; that theme does not have the app embed
enabled, so the block renders nothing and it looks exactly like the config
metafield was deleted. It was not - verify with GraphiQL (the CLI exposes
it on port 3457 during `shopify app dev`):

    query { shop { metafield(namespace: "app--<app_id>--gwp", key: "config") { value } } }
    query { metafieldDefinitions(first: 25, ownerType: SHOP) { nodes { namespace key access { storefront } } } }

Recover by loading `?preview_theme_id=<active_theme_id>` (or "Exit preview"
in the storefront bar), then "Clean dev preview" in the Dev Console so the
released app version is served instead of the dev bundle.

**Test-session caveat:** the live debugging session that produced the
findings in this section got heavily contaminated - multiple stray `shopify app dev`
processes overriding the theme's extension preview at different times, a
leftover draft "Development" theme with its own stale dev-preview cookie
that silently redirected testing away from the real published theme for a
stretch, and eventually Shopify's own bot-protection (429s, then a
Cloudflare CAPTCHA) from the sheer request volume. Several early
conclusions in this session were revised after discovering the actual
theme/version being tested was wrong. Treat the "known issue" above as
worth re-verifying with a single clean tab against the real published
theme (no dev preview active) before treating it as fully characterized.

**QA gotcha, not a bug:** `#gwp-config` (including `logged_in` and
`customer_tags`) is rendered server-side by Liquid at page load, same as
`country`/`currency` - it does NOT update reactively if the customer logs
in/out without a full page reload. A stale/un-refreshed page can show
`logged_in: false` right after logging in. Always reload the page being
tested after any login/logout before checking `#gwp-config` or reporting a
mismatch.

### 11. The progress bar's threshold stays a theme setting, duplicated on purpose

The theme's drawer progress bar reads `settings.free_gift_threshold`, while
what actually grants the gift is the app's `min_subtotal` (in the shop
metafield). Two numbers, same meaning, kept in sync by hand.

The obvious de-duplication is to have the bar read `min_subtotal` out of the
`#gwp-config` JSON the app embed already renders, or straight from the
metafield in Liquid. **Proposed and rejected by the user.** They had already
tried reading the metafield from the theme and hit the app-reserved namespace
problem: `$app:gwp` is not the key you can look it up under. It resolves to
`app--<app_id>--gwp` (here `app--405905539073--gwp`), which is unstable across
environments and awkward to reference from theme code that has to keep working
independently of the app.

**Decision: leave the threshold in theme settings.** The duplication is
accepted and deliberate - do not "fix" it. What was removed instead was
`free_gift_variant_id`, which was a genuinely unnecessary second source of
truth (gift lines are now found by the `_gwp_gift` property). The threshold is
not: it is presentation, it must render even if the app embed is off, and a
theme setting is the only place the theme can read it from reliably.

The `settings_schema.json` help text states the sync requirement explicitly so
a merchant changing one knows to change the other.

## What's different from `free-gift-gwp-validation`

- **Admin action**: code reused almost verbatim + adds
  `ensureCartTransformActive()` (identical in spirit to commit `79ebec7` from
  the reference project, adapted to the `parks-cart-transformer` handle).
- **Theme extension JS**: `installGiftThresholdRetry` is NOT removed - it
  stays. Only the `giftLines.length > 1` branch (consolidate duplicates) is
  removed from `syncGiftLine`. The adjustment to quantity 1 when there's
  exactly one gift line with quantity ≠ 1 is kept (not the same as
  "consolidate duplicates": no other line is involved, so it doesn't
  reintroduce the atomic retry problem).
- **Cart Transform Function**: new, with the price clamp active (see "Plus
  pivot" above) — the target store confirmed as Plus, so `lineUpdate`/
  `linesMerge` with `price` are used to force the $0 server-side, avoiding
  reliance on the catalog having the variant at $0.
- **Cart & Checkout Validation Function**: sums the quantity of ONLY the
  lines marked with `_gwp_gift: true` (see point 4, "Marker pivot") — not
  every line matching `gift_variant_id`. Still the correct defense if the
  experimental merge were to fail (2 marked lines that never got merged
  still sum their total quantity).

## Implementation status

See the session's TaskList. Extensions already scaffolded by the CLI with
the correct handles (`parks-admin-action-ui`, `parks-theme-extension`,
`parks-cart-transformer`, `parks-cart-checkout-validation`) — placeholder
content still needed replacing with the real logic described above.

## Operator's guide: modes, shutdown, and failure modes

Which layer enforces what (verified by reading each source, not assumed):

| Rule | Theme JS | Cart Transform | Validation |
|---|---|---|---|
| `status: "draft"` | yes | yes | yes |
| US only | yes | yes (country only - see note) | yes (country + currency) |
| Minimum subtotal | yes | **NO** | yes |
| `test_mode` + tag | yes | login only - see decision 14 | login only - see decision 14 |
| Only one gift | no | merges duplicates | yes |

The transform checks country, not currency: its `Cart` type has no `cost`
field, so unlike the validation function it cannot read
`cart.cost.subtotalAmount.currencyCode`. Country is the dimension a customer
can actually change without reloading the storefront page (the delivery
country selector on the checkout page itself), which is what made this a live
bug rather than a theoretical gap - see failure mode 5 below. A US-country,
non-USD-presentment-currency cart is a narrower edge case still caught
independently by the validation, which checks both.

The remaining gap matters operationally and is described below.

### Use case 1: `status` active vs draft

`status` is the real master switch: it is the only setting all three layers
respect. See point 9 for the per-layer detail.

- **active** - offer runs normally, subject to the other conditions.
- **draft** - every layer turns itself off. The theme JS removes any marked
  line it finds, the transform stops clamping to $0, and the validation
  stops blocking. The gift variant behaves as a 100% ordinary product.

**To shut GWP down completely, set `status: "draft"`.** Nothing else is
required, and nothing else is sufficient.

### Use case 2: test mode

`test_mode` + `test_tag` restrict the offer to logged-in customers carrying
the configured tag, so the offer can be rehearsed on a live store without
exposing it to real shoppers.

**Test mode's tag check is enforced in the storefront JS only.** It controls
*who is offered the gift*; it is not a full security boundary. If a marked
gift line reaches the cart of a customer without the tag, the transform
still prices it at $0 and the validation still treats it as a real gift. In
practice the JS is the only thing that adds the line, so this is a small
hole - but do not treat test mode as "the offer cannot possibly apply to
anyone else".

Since decision 14, both functions DO now check one piece of this
server-side: while `test_mode` is on, an unauthenticated cart is refused
exactly like `status: "draft"`. Exact tag matching still can't be done
server-side (see decision 14 for why - a real GraphQL limitation, not an
oversight), so a logged-in customer without the tag can still reach the
functions with a marked line during test mode; that residual hole is
unchanged from before. What closed is the anonymous case: a crafted request
with no account at all can no longer get a free $0 line while test mode is
on.

### Use case 3: turning things off - what NOT to use

**The App embed toggle is not a kill switch.** Turning it off stops the JS
from loading, which stops new gifts being added - but the transform and the
validation keep running server-side. A cart that already holds a marked line
keeps getting it at $0 *and* keeps hitting validation errors that now have
nothing to recover them (see below). Use `status: "draft"` instead, and leave
the embed alone.

### Possible errors and how to diagnose them

**1. The offer does nothing at all; no `#gwp-config` in the page source.**
Almost always the browser is on a different theme, not a broken config.
Check `Shopify.theme.id` / `.name` in the console against the active theme.
See the debugging gotcha in point 10 for the full recovery.

**2. The storefront is running old code after a deploy.** A `shopify app dev`
session pins a dev bundle that overrides the released version, and it
survives killing the process. Confirm by looking for `/dev-` in the
`gwp-add-to-cart.js` URL; recover with "Clean dev preview" in the Dev
Console. Almost every confusing result during development traces back to
this.

**3. Customer cannot lower a quantity ("must be at least $X" error, and
nothing happens).** The validation rejects the cart mutation, and the
recovery - the compensating combined update - lives entirely in the
storefront JS. If that JS is not loaded (app embed off, ad blocker, script
error, theme pushed without the embed), the customer is simply stuck. This
is the most user-visible failure and the one worth designing away; see
"Known structural weakness - CLOSED" below.

**4. Pushing this repo's theme silently disables GWP.** App embed enablement
lives in `config/settings_data.json` under `current.blocks`. If the local
copy of that file predates the embed being enabled, pushing the theme
removes the block from the live theme and the whole feature stops - with no
error anywhere. Check that `settings_data.json` contains a
`shopify://apps/parks-gwp-cart-transformer/blocks/gwp-add-to-cart/...` entry
with `"disabled": false` before deploying a theme.

**5. Gift stays free outside the US - CLOSED.** The transform did not check
country at all, and the validation's response to a non-US/non-USD cart was to
return zero operations *before ever checking whether a free gift line
existed* - not "allow this specific thing", but "stop enforcing anything on
this cart". Together that meant a marked line already clamped to $0 sailed
through a non-US checkout with no error whatsoever.

**Confirmed live, and by a route that didn't need the JS to fail at all**: a
customer added the gift while eligible, then changed the delivery country on
the **checkout page itself**. Checkout is server-hosted, not the storefront
theme - the app embed script never runs there. The Cart Transform and
Validation functions both rerun on every checkout recalculation regardless,
and neither had ever been taught to notice the country had changed.

**Fixed in both functions, mirroring the existing status/login gates:**

- The transform now queries `localization.country.isoCode` and returns
  `NO_CHANGES` (refuses to clamp) when it isn't `"US"` - the same pattern as
  the draft-status and not-authenticated checks already there.
- The validation no longer bails out early for a non-US/USD cart. The country
  + currency check moved *inside* the `giftQuantity > 0` block, alongside the
  login check, so a free gift line found in a non-US/non-USD cart now blocks
  checkout with "This gift is only available for orders shipping to the US in
  USD." - kept as defense in depth even with the transform fixed, exactly like
  every other rule here has two independent layers.

**Verified live on v21**, `testing-david-plus`, reproducing the exact reported
flow: added the gift with a US shipping address (line showed FREE), then, on
the SAME checkout page without reloading, switched to a saved Guatemala
address. The gift line immediately reverted to its catalog price (Q24.95) -
no error banner, "Pay now" stayed enabled. That is the correct outcome, not a
missed block: once the transform refuses to clamp, the line is an ordinary
paid item, not a free one, so there is nothing left to enforce against. The
customer can still complete checkout - just paying for what they're getting,
which is the entire point.

### Known structural weakness - CLOSED

Errors 3 and 5 shared a root cause: **the server could create states that only
the client could get out of.** The validation rejected a cart mutation, and the
only thing that resolved it was storefront JS.

**Fixed:** the validation now returns no operations when
`buyerJourney.step === CART_INTERACTION`. Enforcement happens only at the
checkout steps, which is still unbypassable (checkout is the only way to turn
a cart into an order), but no cart edit is ever refused. Removing the gift,
lowering a quantity and emptying the cart always succeed now, with or without
the storefront script running.

What forced the change: the "only enforce on lines that are actually free"
gate (point 10) was the sole escape from the deadlock, and it depends on the
transform *refusing* to clamp so the line reverts to its catalog price. On a
store where the gift product's **catalog price is already $0**, that can never
happen - the line looks free no matter what, the validation keeps enforcing,
and every mutation including the cleanup is rejected forever. The caveat was
written into `cart_validations_generate_run.ts` when the gate was added; the
`feat/gwp-remove-free-prod` setup then hit it in practice.

The earlier recoveries are kept but are no longer load-bearing: the
storefront's combined-update retry (which only ever worked for fetch-based
requests that touched a non-gift line) and the "actually free" gate itself.

The second candidate fix - having the transform decide "qualifies" from
`cost.amountPerQuantity` + `localization` and simply not clamp - was NOT
implemented as originally scoped (a full subtotal-aware qualification). Its
narrower piece, a country check, was implemented separately - see failure
mode 5, "CLOSED".

Still unverified: the transform issues `lineUpdate` against the gift variant
even after the merchant deactivates that product. This file's own header warns
that a rejected `lineUpdate` produces a hard cart calculation error blocking
the entire cart, and the `buyerJourney` change does nothing about that path.
If a cart still locks up after deactivating the gift product, look there
first.

## Theme interference audit (Parks-Project-Theme)

Audit of every path in `Parks-Project-Theme` that mutates the cart, checked
against `extensions/parks-theme-extension/assets/gwp-add-to-cart.js` for
deadlocks and lost updates. Findings are ordered by severity.

### Clean

- **Nothing else patches `window.fetch` or `XMLHttpRequest`.** Our interceptor
  in `installGiftThresholdRetry()` is the only wrapper in the page, and no
  theme file caches a `window.fetch` reference before we install ours - every
  caller resolves `window.fetch` at call time, so they all go through it.
  (`assets/fetch-polyfill.js` exists but is not referenced by any layout.)
- **The theme no longer adds or removes the gift.** `handleCartChange()` in
  `assets/layout.theme.js` is read-only; the old auto-add was removed
  earlier. There is exactly one writer for the gift line.
- **The drawer cart's quantity and remove controls are safe.** They use
  `data-ajax-cart-request-button` -> `/cart/change?...`, which our interceptor
  matches (`url.indexOf('/cart/change')`) and which `parseRequestUrl()` reads
  out of the query string, so a blocked decrease is retried as a combined
  update. The drawer is a `data-ajax-cart-section`, so the retry re-renders it.

### 1. Every add-to-cart bypasses the Liquid Ajax Cart queue

`assets/pdp-featured.js`, `pdp-baseline.js`, `pdp-featured-bundle.js`,
`pdp-featured-vintage.js`, `pdp-featured-phone.js`, `featured-gift-card.js`,
`related-swaches.js` and `hoox-shop.js` all do a bare
`fetch('/cart/add.js', ...)` and only afterwards call `liquidAjaxCart.update()`.

`gwp-add-to-cart.js` deliberately routes its own mutations through
`liquidAjaxCart.add()/.change()` so it shares the library's queue and can never
run concurrently with the theme. That guarantee does not hold against a bare
fetch: the two requests genuinely can overlap. The window is small (the add
resolves, then `update()` fires `request-end`, which is when we normally sync),
but the 10s poll can land inside it. Our `syncing` flag only guards our own
re-entrancy, not the theme's.

Concrete failure: poll fires while an add is in flight -> `getCart()` returns
Liquid Ajax Cart's *cached* pre-add cart -> subtotal still below threshold ->
we remove the gift line that the customer just qualified for. Self-heals on the
next `request-end`, so it shows up as a flicker rather than a permanent state.

Fix (theme side): replace the bare fetches with `liquidAjaxCart.add(...)`.

**CONFIRMED LIVE on v13, and worse than described above.** `getCart()` in
`gwp-add-to-cart.js` preferred Liquid Ajax Cart's cached cart whenever it had
one, and that cache only tracks requests the library made itself. So a bare
`/cart/add.js` did not just risk a race - it left the cache permanently wrong,
and the 10s poll (the last-resort safety net) re-read that same stale object
forever. Observed: with GWP set to draft, a leftover marked line sat in the
cart at $4.00 while the script logged "offer does not apply, cleaning up" on
every tick and removed nothing; the cache showed 1 item, the server had 2. One
manual `liquidAjaxCart.update()` and the line was gone within one tick.

Fixed in v14: `getCart()` now always fetches `/cart.js`. The event path is
unaffected - it passes `event.detail.cart` in as `cartOverride` and never calls
`getCart()`. Re-verified live on v14: same setup, cleaned up on its own.

### 2. The cart page will not re-render after a compensating update

`templates/cart.liquid` is a Neptune client-side template
(`neptune-template="{topic:cart, source:cart}"`) with no
`data-ajax-cart-section` anywhere. Its +/- and remove controls call
`Neptune.cart.changeItem`, which is a bare `fetch('/cart/change.js')` with a
JSON body - our interceptor *does* see it and *does* fire
`retryBlockedChangeAsCombinedUpdate()`.

But the recovery lands through `liquidAjaxCart.update({updates})`, and Liquid
Ajax Cart only re-renders `[data-ajax-cart-section]` containers. On the cart
page there are none, so the cart is corrected server-side while the page keeps
showing the old quantity and the gift still listed. It looks like the click did
nothing until the customer reloads.

Worse, Neptune's own 422 branch writes the error into `[neptune-message="cart"]`,
which on `templates/cart.liquid` sits inside the hidden empty-cart block - so
the customer does not even see an error.

This is the same deadlock class as failure mode 3 in the operator's guide, and
it is closed by the `buyerJourney` gate described under "Known structural
weakness - CLOSED".
Until then the drawer cart is the only cart UI that recovers cleanly.

### 3. `Neptune.cart.changeItem` targets lines by variant id with empty properties

Its body is `{id: variantID, quantity, properties: {}}`. When a cart holds the
gift variant twice - once as our marked $0 line and once as a genuine
full-price purchase (a case the transform and validation explicitly support) -
which line Shopify resolves is not something the theme controls. A customer
removing their paid line can take out the gift line instead, or the reverse.

Only reachable from `templates/cart.liquid`, and only for that variant.

### 4. `templates/cart.contents.liquid` submits a native form

`<form action="/cart" method="post">` with positional `updates[]`. This is a
full page POST, not fetch: our interceptor cannot see it, so a validation
rejection surfaces as Shopify's raw error page with no recovery at all. This
template appears unused (the active cart template is `cart.liquid`), so it is
latent rather than live - but it must not be switched on as-is.

### 5. Progress bar and gift eligibility disagree about SavedBy

`updateProgressBar()` computes `cartTotal` as `cart.total_price` **minus** all
`vendor === "SavedBy"` lines (shipping protection). Both `gwp-add-to-cart.js`
(`cart.items_subtotal_price`) and the validation function
(`cart.cost.subtotalAmount`) **include** it.

So with shipping protection in the cart the bar can still say "Add $12.00 to
unlock Special Gift!" while the app has already granted the gift, or the
reverse. Not a deadlock - purely a wrong number shown to the customer. Deciding
which definition is correct is a merchandising call, so it is left as-is and
flagged here.

Related: the JS uses `items_subtotal_price` (before cart-level discounts) while
the validation uses `cost.subtotalAmount`. With an order-level discount code
these can differ too.

### 6. `liquid-ajax-cart:request-end` is a crowded, partly circular channel

Four listeners fire on every cart request:

| Source | Effect |
| --- | --- |
| `assets/layout.theme.js:32` | `updateProgressBar()` |
| `assets/layout.theme.js:620` | `updateTheCartSelections()` + donation block |
| `snippets/defer-scripts.liquid:291` | dispatches `ShopifyCartChanged` |
| `snippets/drawer-cart-header.liquid:181` | refocuses the edited quantity input |
| `gwp-add-to-cart.js` | `syncGiftLine()` - **the only one that can mutate** |

`defer-scripts.liquid` also listens for `PledgeDonationChanged` and answers it
with `liquidAjaxCart.update()`. If the Pledge widget ever emits
`PledgeDonationChanged` in response to `ShopifyCartChanged`, that closes a loop
that runs entirely inside the theme - and our sync sits in it, adding a cart
mutation to each turn. This is theme-side and pre-existing; the
`CLEANUP_RETRY_COOLDOWN_MS` guard in `gwp-add-to-cart.js` caps our contribution
but does not break the loop.

`checkIfGiftProductExists()` used to add a `/cart.js` request to every one of
these turns; it now reads Liquid Ajax Cart's cached cart instead.

### Theme is progress-bar-only

The theme's `free_gift_variant_id` setting was a second source of truth for
which product is the gift, and nothing consumed it except the progress bar's
own line detection. It has been removed: the theme's Free Gift panel is now
enable + threshold, both presentation-only, and gift lines are detected by the
`_gwp_gift` property the app sets. The threshold is still duplicated between
`settings.free_gift_threshold` (what the bar promises) and the app's
`min_subtotal` (what is actually granted) - the schema now says so explicitly,
and they must be kept in sync by hand. That duplication is deliberate and was
decided with the user; see decision 11 for why the metafield is not read
instead.

## Live verification log (2026-08-05, v13/v14, testing-david-plus)

Run against the **published** theme (`parks-project - plus`, role `main`) with
the released app version, not a dev preview. Two `shopify` dev sessions were
running and had the store pinned to a `dev-` extension bundle; `shopify app
dev clean --store ...` restored the released version. Killing the processes
alone did NOT unpin it - that command is the fix, and it is faster than the
Dev Console's "Clean dev preview" button.

| # | Case | Result |
|---|---|---|
| 1 | Logged in, US, $94 (below threshold) | No gift. Correct. |
| 2 | Cross to $188 | Gift auto-added at $0 with `_gwp_gift: true`. |
| 3 | Drop back to $94 | **2x `/cart/change.js` -> 200.** No 422, no compensating retry. Gift removed. This is the case the `buyerJourney` gate fixed. |
| 4 | Orphaned $0 marked line in a $94 cart | Auto-removed by the poll. All requests 200. The deadlock is gone. |
| 5 | Checkout with gift + $94 | **Blocked**, banner: "Your order must be at least $100.00 to qualify for the free gift." Enforcement intact. |
| 6 | Gift product set to Draft in Shopify admin, gift in cart | Removing the gift: 200. Lowering quantity: 200. **No cart lock.** The feared hard cart-calculation error from `lineUpdate` against a deactivated variant did not occur. |
| 7 | GWP `status: draft` | Propagated to `#gwp-config`. Gift not added even at $188. A forced marked line came in at **$4.00, not $0** - the transform correctly refused to clamp. |
| 8 | Leftover line cleanup under `status: draft` | **FAILED on v13** - see audit finding #1. Fixed and re-verified on v14. |

Logged-out cases, run separately once the store owner signed out (v14):

| # | Case | Result |
|---|---|---|
| 9 | Logged out, cart at $188 (qualifies on every other rule) | No gift added. `offerApplies()` login gate holds. |
| 10 | Logged out with a leftover marked line | Came in at **$4.00, not $0** - the transform's `isAuthenticated` guard refused to clamp - and the poll removed it on its own. No deadlock. This is the scenario that started this whole workstream. |
| 11 | Logged out, reaching checkout with that line | **Allowed, and correctly so.** The line is not free, so it is an ordinary $4.00 purchase with nothing to enforce. Total $192.00, no error banner. |

Case 11 has a consequence worth writing down: **the validation's "Please log in
to your account to receive the free gift" error is unreachable on this store.**
The transform refuses to clamp for an unauthenticated buyer, so the line is
never $0, so the `isFree` gate excludes it and the login branch never runs. It
is not dead code - it is the backstop for a shop whose gift variant has a $0
CATALOG price, where the line looks free no matter what the transform does.
Anywhere the transform owns the $0, the transform is the layer that enforces
login, not the validation.

Known cosmetic issue found in case 11, **accepted by the user**: the line keeps
its `Gift: Free Gift With Purchase` display property even when it is being
charged for, so checkout can show "Gift: Free Gift With Purchase" directly
above a $4.00 line price. The window is short - the poll clears the line within
10s - but it lands in checkout.

It was fixed (property dropped, label rendered by the theme from
`final_price == 0`) and then **reverted at the user's request**: they want the
"Free Gift With Purchase" message visible in cart AND checkout, and the theme
cannot put text into checkout - only a real line property can. Keeping the
property is the only way to have that message at checkout, and the stale-label
window is the accepted cost. Do not "fix" this again without asking.

For the record, what was investigated and ruled out as an alternative:

- **The cart transform cannot emit a message.** `UpdateOperation` accepts only
  `cartLineId`, `image`, `price`, `title` - there is no message/note/attributes
  field anywhere in the transform's operations. `MergeOperation` does take
  `attributes`, but that only ever runs in the duplicate-lines case.
- **`lineUpdate.title` is the only text a transform can write**, and it
  *replaces* the product title rather than adding a line under it - so it
  propagates into checkout, the order, packing slips and confirmation emails.
- **A discount function is what would do this properly**: it creates a discount
  allocation carrying its own title, which Shopify renders as its own line and
  which disappears by itself when it stops applying. That is the standard GWP
  presentation and it is self-correcting by construction. Adopting it means the
  discount, not the transform, becomes what makes the line $0 - an architecture
  change, with the transform kept only for `linesMerge`. Not done.

Not covered, and why:

- **Test mode.** Client-side only (confirmed by grep: zero references in either
  function). The signed-in test customer carries the `gwp-test` tag, so only
  the positive half was observable without editing customer tags.

Corrections to earlier claims in this document and in
`snippets/gwp-gift-product-redirect.liquid`:

- A product with Shopify **status Draft** was still added to the cart by
  `/cart/add.js` (observed in case 6, `addStatus: 200`). The blanket claim that
  deactivating the product breaks the app's own add is therefore too strong for
  the Draft case. Removing the product from the **Online Store sales channel**
  is a different setting and was not tested - the warning may still hold there.

## Installing this app on another store

Two things can block this before you start, so check them first.

**1. The target store must be Shopify Plus.** The transform uses `lineUpdate`
with a price adjustment, and `linesMerge` with a price. Both are Plus-only. On
a non-Plus store this is not a silent no-op - it is a hard cart calculation
error that blocks the entire cart (see the header comment in
`cart_transform_run.ts`). If the target is not Plus, the transform has to be
reworked to the pre-Plus design first: gift variant priced $0 in the catalog,
no price clamp.

**2. Check the app's Distribution setting** in the Dev/Partner dashboard, under
the app -> Distribution. This decides whether you can reuse this app at all:

- **Not selected yet** - you can still choose. Custom distribution is the right
  pick for a single merchant.
- **Custom distribution, already locked to a store** - it is locked to that one
  store permanently and cannot be repointed. Installing on a different merchant
  store means creating a NEW app and linking this codebase to it:
  `shopify app config link` (pick "Create a new app"), then `shopify app deploy`.
  The code is unchanged; only `client_id` in `shopify.app.toml` differs.
- **Public distribution** - App Store listing plus review. Not what this app is
  set up for.

A development store in the same organisation needs none of this: use
`shopify app dev --store <store>.myshopify.com`, or install the released
version from the dashboard's install link.

### Per-store steps, in order

Steps 2-4 are manual and have to be repeated on every fresh install - including
a reinstall on a store that had the app before.

1. **`shopify app deploy`** - releases a version. One release serves every store
   the app is installed on; it is not per-store.

2. **Install the app on the store** via the install link, then confirm the
   scopes prompt. Scopes are in `shopify.app.toml`
   (`read_products, write_products, read_customers, write_cart_transforms,
   write_validations`). Changing them later forces a reinstall.

3. **Activate the Cart & Checkout Validation function by hand.** This CANNOT be
   automated from an extension-only app - `validationCreate` needs offline
   access, and admin UI extensions call the Admin API in online mode. See
   decision 6 for the full diagnosis and the exact mutation. Run it once per
   store from `shopify app dev`'s GraphiQL at `http://localhost:3457/graphiql`.
   Skipping this is silent: the transform still makes the gift free, but nothing
   enforces the rules at checkout. Verify in Admin -> Settings -> Apps -> the app
   that it reads "Functions: 2 active", not 1.

4. **Open the admin action on the gift product** (product page -> More actions ->
   "Gift With Purchase settings"), set status / gift variant / minimum subtotal,
   and Save. That one save does three things: writes the
   `$app:gwp.config` shop metafield, registers its definition with
   `storefront: PUBLIC_READ` so Liquid can read it, and calls
   `cartTransformCreate` idempotently. Nothing works before this save.

5. **Turn on the theme app embed.** Online Store -> Themes -> Customize -> App
   embeds -> "Gift With Purchase". It defaults to OFF and does not enable itself
   on install (decision 7). Without it `#gwp-config` never renders and the
   storefront script never loads.

### What does NOT travel with the app

The app ships the four extensions and nothing else. Everything below lives in
`Parks-Project-Theme` and has to be ported by hand to whatever theme the target
store runs:

- the drawer-cart progress bar and its `free_gift_threshold` / `free_gift_enabled`
  settings (and keeping that threshold in sync with the app's `min_subtotal`);
- the disabled quantity control on the gift line in cart and drawer cart;
- hiding the gift product from collections, search, related products and its own
  PDP, plus the PDP redirect (only needed where the gift product is $0 in the
  catalog);
- the theme's own `_gwp_gift` property handling so the marker is not printed as
  a visible line property.

A store whose theme lacks these still gets a working gift - the app is
self-contained - but the cart UI will let customers edit the gift line's
quantity and the gift product will be browsable.

### 12. Discounts count toward the threshold (gross, not net)

Functions run **transform -> discounts -> validation**, so the validation sees
prices that are already net of every discount code. With `min_subtotal` at
$100, a customer who put $100 of merchandise in the cart and applied a $30 code
arrived at the validation measured at $70, stopped qualifying, and had checkout
blocked - holding a gift they had legitimately earned, on a page where they
cannot fix anything.

**User's decision:** the rule is "spend $100", and applying a discount does not
un-spend it. The threshold is now measured against the merchandise subtotal
**before** discounts.

Implementation, and both layers must stay identical or they will contradict
each other at the worst moment:

- Validation: `qualifyingSubtotal` = sum of `line.cost.subtotalAmount` over
  lines that are not marked gift lines. `CartLineCost.subtotalAmount` is the
  line cost before line-level discounts; `cart.cost.subtotalAmount` (used
  before) is net of them.
- Storefront JS: sum of `item.original_line_price` over non-gift lines.
  `items_subtotal_price` (used before) is already net.

Gift lines are excluded from the basis outright, marked-and-free or not: a gift
must never help earn itself.

Both layers log the gross and the net figure side by side, so a live test with
a real discount code shows immediately which one moved.

**Known consequence, not yet decided:** there is no floor. A 100%-off code
leaves the customer paying nothing and still qualifying, because the gross
merchandise total is unchanged. If that matters, the fix is a second condition
on what is actually paid (`cart.cost.subtotalAmount >= some floor`) - ask
before adding it, it is a merchandising call.

**Gap found during adversarial testing (2026-08-13) - FIXED.** The threshold
check was `qualifyingSubtotal < configuration.min_subtotal`. If `min_subtotal`
was ever missing from the shop's metafield (an incomplete/legacy config, or a
manual metafield edit via the Admin API/GraphiQL that skips the app's own
admin action UI), `configuration.min_subtotal` was `undefined` at runtime and
`x < undefined` is always `false` in JavaScript - so the threshold silently
stopped being enforced altogether, for any subtotal including $0. Confirmed
empirically: a $0 cart holding only the $0 gift line, with no `min_subtotal`
key in the config, produced zero validation errors. A related risk from the
same root cause: if `min_subtotal` were ever a non-number (e.g. a string) and
the old code's threshold condition was met, `.toFixed(2)` on a string would
have thrown.

**User's decision:** fix it - treat a missing or non-numeric `min_subtotal`
as "does not qualify" (fail closed on the offer), not "no threshold to
enforce."

**Implementation:** `Configuration.min_subtotal` changed from `number` to
`number | undefined`, honestly reflecting that it's an untyped metafield
read. A `minSubtotal` local is computed as
`typeof configuration.min_subtotal === "number" && Number.isFinite(...) ? configuration.min_subtotal : null`
right before the threshold comparison; `null` pushes a new error ("This gift
offer isn't configured correctly. Please contact support.") instead of
silently skipping the check, and also short-circuits before `.toFixed()` can
ever be called on a non-number. This only affects the failure path - a
well-formed numeric `min_subtotal` behaves exactly as before.

Two fixtures cover it: `missing-min-subtotal-blocks-checkout.json` (no
`min_subtotal` key at all) and `non-numeric-min-subtotal-blocks-checkout.json`
(`min_subtotal: "one hundred"`) - both now expect the new configuration-error
message instead of zero errors. 21/21 validation tests pass (12 transform
tests unaffected - the transform never read `min_subtotal`). Not yet
deployed - implemented and tested locally only.

**Verified live on v19**, `testing-david-plus`, two separate real discount
codes, both against merchandise gross $101.00 (min_subtotal $100):

- `code1` (23% off): net $77.77. Checkout showed the gift as FREE, no
  banner, order proceeded to payment.
- `GWPTEST30` (fixed amount, presentment currency GTQ -> ~$4.01 USD after
  conversion): net $96.99. Same result - gift FREE, checkout clean.

Both cases have gross >= $100 and net < $100; with the old net-based logic
either would have blocked checkout while the gift sat in the cart. Confirms
`CartLineCost.subtotalAmount` behaves as documented (cost before line-level
discounts) in a live discounted checkout, not just against the schema
description.

### 13. Login requirement removed (reversal of decision 10)

**User's decision:** the offer no longer requires a logged-in customer. An
anonymous visitor who meets every other condition (status active, US, USD,
minimum subtotal) now qualifies for the gift exactly like a logged-in one.
This reverses decision 10 above; that section is left as-is for history, not
as current behavior.

All three enforcement layers had the gate removed, mirroring how it was
originally added:

- **Theme JS** (`gwp-add-to-cart.js`): `offerApplies()` no longer checks
  `config.logged_in`. The `"logged_in"` key was also dropped from the
  `#gwp-config` script tag (`gwp-add-to-cart.liquid`) - nothing reads it
  anymore. `customer_tags` stays (still needed for `test_mode`).
- **Cart Transform** (`cart_transform_run.ts`): the
  `!input.cart.buyerIdentity?.isAuthenticated -> NO_CHANGES` gate was
  deleted. `buyerIdentity { isAuthenticated }` was also dropped from the
  function's `.graphql` input query - it was queried for nothing else - and
  `generated/api.ts` was regenerated (`shopify app function typegen`)
  accordingly.
- **Validation function** (`cart_validations_generate_run.ts`): the
  "Please log in to your account to receive the free gift." error and its
  `!input.cart.buyerIdentity?.isAuthenticated` check were deleted from the
  `giftQuantity > 0` block. `buyerIdentity { isAuthenticated }` was likewise
  dropped from that function's `.graphql` input query and types
  regenerated.

**Test fixtures.** `buyerIdentity` was stripped from every fixture's `cart`
input in both extensions (it's no longer part of either input query, so
leaving it in would fail schema validation in the test harness). The two
fixtures that specifically covered the old blocked-when-anonymous behavior
were repurposed rather than deleted, since "anonymous customer still
qualifies" is exactly the behavior worth guarding against regressing:

- `not-authenticated-leaves-marked-line-untouched.json` ->
  `logged-out-customer-still-gets-gift-clamped.json` (transform): a marked
  line with no `buyerIdentity` in the cart, active status, US - now expects
  a `lineUpdate` clamping it to $0.00, not `NO_CHANGES`.
- `not-authenticated-blocks-checkout.json` ->
  `logged-out-customer-still-qualifies.json` (validation): a $0 marked gift
  line with $150 qualifying merchandise, US/USD, no `buyerIdentity` in the
  cart - now expects zero errors, not the old login error.

21/21 tests pass across both extensions (8 transform, 13 validation) after
the change.

**Documentation-only note:** the "Caveat" under decision 10 about a $0
catalog-priced gift variant defeating the transform's own $0-clamp check no
longer applies to authentication (there's nothing left checking it), but the
underlying point about the transform being the only thing that can tell a
genuine $0 clamp apart from a $0 catalog price is unrelated to login and
still stands for the country/status gates that remain.

**Deployed as `parks-gwp-cart-transformer-22`** and **verified live** on
`testing-david-plus`, logged out (`/account/logout`, confirmed via
`#gwp-config` no longer containing a `logged_in` key and `customer_tags: []`):
added 2x "The Complete Snowboard" ($94 each) to cross the $100 threshold via
a bare `/cart/add.js` - the gift line ("Selling Plans Ski Wax") auto-added at
$0 with `_gwp_gift: true`, same as a logged-in cart. At `/checkout`, still
anonymous (no email entered), the gift line showed **FREE**, no error
banner, and the page reached the Payment section normally - checkout was not
blocked. Hit the same known gotcha documented under decision 10 mid-test: the
browser was initially pinned to a stale `dev-` extension preview bundle
(`#gwp-config` still showed the old `logged_in` key from before this
change); `shopify app dev clean --store testing-david-plus.myshopify.com`
restored the released v22 bundle before the test above was retried.

**Rolled back afterward:** David decided he did not want the login-removal
change live yet ("no lo quiero mandar") - `parks-gwp-cart-transformer-21`
was re-released as the active version, so `testing-david-plus` is currently
back on the pre-decision-13 behavior (login still required). The code above
stays committed on `main`, just not deployed. Decision 14 below was
implemented and tested locally on top of it, also not yet deployed.

### 14. Test mode requires login, enforced server-side within its own gate

**User's decision:** while `test_mode` is on, the offer should work "tipo
draft" (behave exactly like `status: "draft"`) for anyone who is not a
logged-in customer carrying the configured `test_tag`. Decision 13 removed
login as a global requirement; this reintroduces it, but scoped strictly to
`test_mode`, not as a return to decision 10's blanket rule.

**What was actually asked vs. what the platform allows.** The full ask was
"logged in AND has the specific tag," checked server-side in both functions.
That's not fully buildable: the Function schema's `Customer` type only
exposes `hasAnyTag(tags: [String!]!)` / `hasTags(tags: [String!]!)` - both
require the tag list as a literal argument written into the `.graphql` file
at build time. The tag(s) to check only exist at runtime, inside the same
`shop.metafield.jsonValue` this function is already reading - there is no
GraphQL mechanism (not a Shopify quirk, a fundamental one) for feeding one
field's resolved value back into another field's argument within a single
query. This was surfaced to the user before writing any code; the agreed
scope is: **server-side enforces login only; exact tag matching stays
JS-only**, same as it already was for the non-test-mode case.

**Implementation**, mirroring the `status: "draft"` gate immediately above
it in both functions:

- Both `.graphql` input queries have `buyerIdentity { isAuthenticated }`
  back (removed in decision 13, since nothing used it at the time).
- `Configuration` gained `test_mode?: boolean` in both functions.
- Cart Transform: `if (configuration.test_mode && !input.cart.buyerIdentity?.isAuthenticated) return NO_CHANGES` -
  placed right after the `status: "draft"` check, before the country check.
- Validation: same condition, `return { operations: [] }` - placed right
  after the `status: "draft"` check, before `giftQuantity` is computed. This
  means an anonymous cart under test mode gets zero enforcement at all
  (exactly like draft), not a login error - consistent with decision 13
  having removed the login-required error message for the normal case.

**Critical placement detail:** the new check is nested strictly inside
`if (configuration.test_mode && ...)`. When `test_mode` is false or unset
(the normal, non-test operating mode), this check has zero effect and an
anonymous customer still qualifies exactly as decision 13 established -
that regression is guarded by two dedicated fixtures
(`test-mode-off-anonymous-still-clamps-price.json` for the transform,
`test-mode-off-anonymous-still-qualifies.json` for validation) with
`test_mode` explicitly set to `false`.

**Fixtures added:**
- Transform: `test-mode-anonymous-leaves-marked-line-untouched.json`
  (test_mode true, no buyerIdentity → `NO_CHANGES`, acts like draft),
  `test-mode-authenticated-still-clamps-price.json` (test_mode true,
  authenticated → normal $0 clamp), and the regression guard above.
- Validation: `test-mode-anonymous-allows-checkout.json` (test_mode true, no
  buyerIdentity, deliberately built with a below-threshold subtotal AND a
  double gift-quantity line - both would normally produce errors - to prove
  the early return truly skips every other check, same pattern as
  `draft-status-allows-checkout.json`), `test-mode-authenticated-still-
  enforces-threshold.json` (test_mode true, authenticated, below threshold →
  still blocked, proving test mode + login doesn't waive the other rules),
  and the regression guard above.

27/27 tests pass across both extensions (11 transform, 16 validation) after
the change. Not yet deployed (see rollback note above) - implemented and
tested locally only, per standing instruction not to deploy/commit/push
without being asked each time.
