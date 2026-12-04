(function () {
  var configEl = document.getElementById('gwp-config');
  if (!configEl) {
    console.log('[GWP] no #gwp-config script tag found on page');
    return;
  }

  var config;
  try {
    config = JSON.parse(configEl.textContent);
  } catch (e) {
    console.error('[GWP] failed to parse #gwp-config JSON', e, configEl.textContent);
    return;
  }

  console.log('[GWP] loaded config', config);

  // Only truly bail (never track the cart at all) if we can't even identify
  // which variant is "the gift" - without that we have nothing to clean up
  // either. Every other condition below (status, country/currency, test
  // mode) must NOT just stop and do nothing: if the customer already has
  // the gift line and a condition stops applying (e.g. they switch their
  // market from US to another country mid-session), we still need to
  // actively remove it - not just leave it sitting in the cart forever.
  if (!config.gift_variant_id) {
    console.log('[GWP] no gift_variant_id in config, stopping');
    return;
  }

  var giftVariantId = Number(String(config.gift_variant_id).split('/').pop());
  var minSubtotal = Number(config.min_subtotal);
  // Hardcoded, not read from config: the two server-side Functions can only
  // check a customer's tags against a literal argument written into their
  // .graphql query at build time (GraphQL can't feed a metafield value back
  // into another field's argument within the same query), so the tag can no
  // longer be merchant-configurable without the three layers silently
  // disagreeing. If this ever changes, it must change here AND in
  // cart_transform_run.ts AND cart_validations_generate_run.ts - none of
  // them can discover the others' value.
  var TEST_TAG = 'gwp-test';
  var GIFT_MARKER_KEY = '_gwp_gift';
  var GIFT_MESSAGE_KEY = 'Gift';
  var GIFT_MESSAGE_VALUE = 'Free Gift With Purchase';
  var syncing = false;
  var syncQueued = false;

  // Tags every request this script sends through Liquid Ajax Cart, so the
  // request-end listener can tell our own requests from the customer's and
  // never react to them.
  var GWP_INITIATOR = 'gwp-add-to-cart';

  // Circuit breaker for every cart mutation this script makes (add, remove,
  // quantity reset, combined threshold update).
  //
  // Why it exists: Liquid Ajax Cart dispatches 'liquid-ajax-cart:request-end'
  // even when the request FAILED. A failed gift add leaves the cart exactly as
  // it was ("qualifies, no gift"), so reacting to that event re-added the gift,
  // failed again, and so on as fast as the network allowed. Confirmed live
  // (Dec 2026): a gift variant Shopify could not add produced hundreds of
  // /cart/add.js requests per second, Shopify answered with its HTML 429
  // "Verifying your connection" page, and every cart request from that
  // customer - their own +/-, remove and add-to-cart included - failed with
  // "Unexpected token '<'". The customer could not buy anything.
  //
  // Three independent limits, so no single bug can reproduce that:
  //   1. Back-off after each failure: 5s, 10s, 20s ... capped at 5 min.
  //   2. Give up for this page view after MAX_CONSECUTIVE_FAILURES failures
  //      in a row. Checkout's validation function still enforces the rules,
  //      so stopping here never lets an invalid gift through.
  //   3. Give up for this page view once MAX_MUTATIONS_PER_WINDOW mutations
  //      have run within WINDOW_MS, even if they all succeeded - guards
  //      against success loops, e.g. a gift line that gets added fine but
  //      comes back unrecognised (property stripped or variant swapped by
  //      another app), where every retry adds ANOTHER gift line. A real
  //      customer crossing the threshold back and forth that often in one
  //      minute isn't plausible; checkout's validation covers the rest.
  var BASE_BACKOFF_MS = 5000;
  var MAX_BACKOFF_MS = 5 * 60 * 1000;
  var MAX_CONSECUTIVE_FAILURES = 3;
  var MAX_MUTATIONS_PER_WINDOW = 6;
  var WINDOW_MS = 60 * 1000;
  var mutationTimestamps = [];
  var consecutiveFailures = 0;
  var blockedUntil = 0;
  var gaveUp = false;

  function hasLiquidAjaxCart() {
    return typeof window.liquidAjaxCart !== 'undefined' && window.liquidAjaxCart !== null;
  }

  // Only lines WE marked are "the gift" - a customer can add the same
  // variant a second time as a genuine, normal-priced purchase (the Cart
  // Transform and Validation functions already treat unmarked lines that
  // way, see GWP-PLAN.md "marker pivot"). If we matched on variant id alone,
  // a market/subtotal change that makes the offer stop applying would wipe
  // out that paid line too, not just the free one.
  //
  // Duplicate-line consolidation ("keep 1, delete the rest") used to live
  // here in JS. That's now handled server-side by the parks-cart-transformer
  // Cart Transform Function (`linesMerge`), which folds any duplicate gift
  // lines into one before the cart is ever displayed - see GWP-PLAN.md for
  // why that's currently marked experimental/unverified in production.
  function isMarkedGiftLine(item) {
    return item.variant_id === giftVariantId && item.properties && item.properties[GIFT_MARKER_KEY] === 'true';
  }

  // Re-checked on every sync (not just once at page load) so a customer
  // switching country/market, or a merchant flipping status/test mode,
  // takes effect on the very next sync - not just on their next page load.
  function offerApplies() {
    if (config.status !== 'active') {
      return false;
    }
    if (config.country !== 'US' || config.currency !== 'USD') {
      return false;
    }
    if (config.test_mode) {
      var customerTags = Array.isArray(config.customer_tags) ? config.customer_tags : [];
      if (customerTags.indexOf(TEST_TAG) === -1) {
        return false;
      }
    }
    return true;
  }

  // Always ask the server. This used to return Liquid Ajax Cart's cached
  // cart when it had one, which quietly broke the 10s poll - the one thing
  // that is supposed to be the last-resort safety net.
  //
  // Liquid Ajax Cart only updates that cache for requests IT performed. Every
  // add-to-cart in the Parks theme is a bare `fetch('/cart/add.js')` outside
  // its queue (8 files - see GWP-PLAN.md, theme interference audit #1), and so
  // is anything a third-party cart app does. The moment one of those lands,
  // the cache is stale. The poll then re-read that same stale object every 10
  // seconds forever and could never discover the line it was meant to clean
  // up: confirmed live, a leftover $4.00 gift line survived indefinitely while
  // the script logged "cleaning up" on every tick, and vanished the instant
  // the cache was refreshed by hand.
  //
  // The event-driven path skips this when the request's response body is
  // already a cart (change/update); see cartFromResponse.
  function getCart() {
    return fetch('/cart.js', {headers: {Accept: 'application/json'}}).then(function (res) {
      if (!res.ok) {
        throw new Error('Failed to load cart (' + res.status + ')');
      }
      return res.json();
    });
  }

  // Returns false (and logs why) when the circuit breaker says no mutation
  // may be sent right now.
  function mutationAllowed(label) {
    if (gaveUp) {
      return false;
    }
    var now = Date.now();
    if (now < blockedUntil) {
      console.log('[GWP] ' + label + ' skipped, backing off for another ' + Math.ceil((blockedUntil - now) / 1000) + 's');
      return false;
    }
    mutationTimestamps = mutationTimestamps.filter(function (t) { return now - t < WINDOW_MS; });
    if (mutationTimestamps.length >= MAX_MUTATIONS_PER_WINDOW) {
      gaveUp = true;
      console.error('[GWP] ' + mutationTimestamps.length + ' cart changes in the last ' + (WINDOW_MS / 1000) + 's, giving up on this page to avoid a loop');
      return false;
    }
    mutationTimestamps.push(now);
    return true;
  }

  function recordMutationResult(label, ok, detail) {
    if (ok) {
      consecutiveFailures = 0;
      return;
    }
    consecutiveFailures += 1;
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      gaveUp = true;
      console.error('[GWP] ' + label + ' failed ' + consecutiveFailures + ' times in a row, giving up on this page. Check the gift variant configured in the app (exists, in stock, published to Online Store).', detail);
      return;
    }
    var backoff = Math.min(BASE_BACKOFF_MS * Math.pow(2, consecutiveFailures - 1), MAX_BACKOFF_MS);
    blockedUntil = Date.now() + backoff;
    console.warn('[GWP] ' + label + ' failed, retrying in ' + backoff / 1000 + 's at the earliest', detail);
  }

  // Runs one cart mutation through the circuit breaker and resolves to
  // whether it succeeded. Liquid Ajax Cart's add/change/update don't return
  // promises; the result arrives in `lastCallback`, so it is wrapped here.
  //
  // Liquid Ajax Cart (https://liquid-ajax-cart.js.org) queues its requests -
  // using its own methods means our mutation runs in the SAME queue as the
  // theme's own actions (never concurrently), which is what avoids the cart
  // getting stuck when we and the customer act at once.
  function mutate(label, method, path, body) {
    if (!mutationAllowed(label)) {
      return Promise.resolve(false);
    }

    if (hasLiquidAjaxCart()) {
      return new Promise(function (resolve) {
        window.liquidAjaxCart[method](body, {
          info: {initiator: GWP_INITIATOR},
          lastCallback: function (requestState) {
            var response = requestState && requestState.responseData;
            var ok = !!(response && response.ok);
            recordMutationResult(label, ok, response ? {status: response.status, body: response.body} : requestState && requestState.fetchError);
            resolve(ok);
          },
        });
      });
    }

    return fetch(path, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Accept: 'application/json'},
      body: JSON.stringify(body),
    })
      .then(function (res) {
        recordMutationResult(label, res.ok, {status: res.status});
        return res.ok;
      })
      .catch(function (e) {
        recordMutationResult(label, false, e);
        return false;
      });
  }

  function addGift() {
    var properties = {};
    properties[GIFT_MARKER_KEY] = 'true';
    properties[GIFT_MESSAGE_KEY] = GIFT_MESSAGE_VALUE;
    var items = [{id: giftVariantId, quantity: 1, properties: properties}];
    return mutate('adding gift', 'add', '/cart/add.js', {items: items});
  }

  function setLineQuantity(lineKey, quantity) {
    return mutate('setting gift quantity to ' + quantity, 'change', '/cart/change.js', {id: lineKey, quantity: quantity});
  }

  // Zeroes out a set of gift lines one at a time (not concurrently) so we
  // never fire overlapping /cart/change.js calls against the same cart.
  // Stops at the first failure instead of pushing on.
  function removeLines(lines) {
    return lines.reduce(function (promise, line) {
      return promise.then(function (ok) {
        return ok ? setLineQuantity(line.key, 0) : false;
      });
    }, Promise.resolve(true));
  }

  // The cart & checkout validation function runs on every cart mutation,
  // not just at checkout. That means a single-line /cart/change.js call
  // that would drop the subtotal below min_subtotal while the gift is
  // still in the cart gets rejected outright - it never reaches our own
  // reactive cleanup in syncGiftLine, because the mutation that would have
  // caused it never applies. A naive "remove the gift once we see this
  // error" fix doesn't work either: as soon as the gift is gone, the cart
  // still qualifies (the customer's own line never actually changed), so
  // our own sync immediately re-adds it - a permanent loop. The only way
  // out is one atomic mutation that changes the customer's line AND
  // removes the gift together, so the cart is self-consistent the moment
  // it lands (doesn't qualify, no gift - nothing left to react to).
  //
  // NOTE: this is a different problem from duplicate gift lines (that's
  // handled by the Cart Transform now) - it can happen with a single,
  // perfectly normal gift line, so it stays here regardless.
  //
  // Deliberately matches ONLY the subtotal-threshold message. A blocked
  // request whose fix is just "drop the gift line" must NOT come through
  // here: the compensating update below would rebuild the exact same
  // request that was just rejected, whose rejection would trigger another
  // retry, forever. The validation function is instead responsible for not
  // blocking removals in the first place (it ignores marked lines that
  // aren't actually free - see cart_validations_generate_run.ts).
  function isGiftThresholdError(status, body) {
    if (status !== 422) return false;
    var message = body && (body.message || body.description);
    return typeof message === 'string' && message.indexOf('qualify for the free gift') !== -1;
  }

  // Three shapes have to be handled, all confirmed live:
  //   1. JSON string body - when we call Liquid Ajax Cart's API directly
  //      (.change()/.update()).
  //   2. FormData keyed by "line" (1-based position in cart.items) and
  //      "quantity" - theme quantity controls that submit a cart form.
  //   3. NO body at all, with the change encoded in the URL query string -
  //      Liquid Ajax Cart's `data-ajax-cart-request-button` attribute, e.g.
  //      `/cart/change.js?line=2&quantity=1`. This is what the Parks theme's
  //      drawer cart uses. Missing this case meant a blocked decrease was
  //      never retried and the customer simply could not lower a quantity
  //      that would drop the subtotal below the threshold.
  // Identifiers also vary: "id" (a line key) or "line" (1-based index).
  function parseChangeRequest(url, init) {
    var fromBody = parseRequestBody(init);
    if (fromBody) return fromBody;
    return parseRequestUrl(url);
  }

  function parseRequestUrl(url) {
    var queryIndex = typeof url === 'string' ? url.indexOf('?') : -1;
    if (queryIndex === -1) return null;

    var params = new URLSearchParams(url.slice(queryIndex + 1));
    var quantity = params.get('quantity');
    if (quantity == null) return null;

    var id = params.get('id');
    if (id) return {id: id, quantity: Number(quantity)};

    var line = params.get('line');
    if (line) return {line: Number(line), quantity: Number(quantity)};

    return null;
  }

  function parseRequestBody(init) {
    if (!init || init.body == null) return null;

    if (typeof init.body.entries === 'function') {
      var map = {};
      Array.from(init.body.entries()).forEach(function (pair) {
        map[pair[0]] = pair[1];
      });
      if (map.quantity == null) return null;
      if (map.id != null) return {id: map.id, quantity: Number(map.quantity)};
      if (map.line != null) return {line: Number(map.line), quantity: Number(map.quantity)};
      return null;
    }

    if (typeof init.body === 'string') {
      try {
        return JSON.parse(init.body);
      } catch (e) {
        return null;
      }
    }

    return null;
  }

  function retryBlockedChangeAsCombinedUpdate(url, init) {
    var originalBody = parseChangeRequest(url, init);
    if (!originalBody || originalBody.quantity == null || (originalBody.id == null && originalBody.line == null)) {
      return;
    }

    getCart().then(function (cart) {
      var targetKey = originalBody.id != null ? originalBody.id : (cart.items[originalBody.line - 1] || {}).key;
      if (!targetKey) return;

      var giftLines = cart.items.filter(isMarkedGiftLine);

      // Nothing to combine: the blocked request was itself only touching a
      // gift line, so the "compensating" update would be byte-for-byte the
      // request that just got rejected - retrying it only loops.
      if (giftLines.some(function (line) { return line.key === targetKey; })) {
        console.log('[GWP] blocked request only touched a gift line, not retrying (would be identical)');
        return;
      }

      var updates = {};
      giftLines.forEach(function (line) {
        updates[line.key] = 0;
      });
      updates[targetKey] = originalBody.quantity;

      console.log('[GWP] cart change blocked by gift threshold validation - retrying as a combined update', updates);

      // Through Liquid Ajax Cart's own public API (inside mutate), not a
      // bare fetch - a bare fetch would change the cart server-side but the
      // library would never learn about it, so its cached cart state and the
      // DOM it's bound to would never update.
      return mutate('combined threshold update', 'update', '/cart/update.js', {updates: updates});
    }).catch(function (e) {
      console.error('[GWP] combined threshold update failed', e);
    });
  }

  // Installed first, before any other cart activity: wraps fetch only to
  // read the body of a blocked /cart/change.js call (Liquid Ajax Cart's
  // own request-end event doesn't expose it) and trigger the compensating
  // update above. It never swaps the response - the original 422 still
  // reaches Liquid Ajax Cart's normal error handling; our corrected
  // /cart/update.js is a separate, immediately-following request that
  // leaves the cart and the UI right where the customer expected them.
  function installGiftThresholdRetry() {
    var originalFetch = window.fetch.bind(window);

    window.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      // Matches `/cart/change` as well as `/cart/change.js`: theme markup
      // built with `{{ routes.cart_change_url }}` produces the extension-less
      // form. Matching only the `.js` form silently skipped every request the
      // theme's own quantity buttons make.
      var isCartChange = url.indexOf('/cart/change') !== -1;

      var responsePromise = originalFetch(input, init);
      if (!isCartChange) return responsePromise;

      responsePromise
        .then(function (response) {
          if (response.status !== 422) return;
          return response
            .clone()
            .json()
            .then(function (body) {
              if (isGiftThresholdError(response.status, body)) {
                retryBlockedChangeAsCombinedUpdate(url, init);
              }
            });
        })
        .catch(function () {});

      return responsePromise;
    };
  }

  function syncGiftLine(cartOverride) {
    // Circuit breaker tripped: stop touching the cart at all on this page,
    // the poll included. Checkout's validation still enforces the offer.
    if (gaveUp) {
      return;
    }
    if (syncing) {
      syncQueued = true;
      return;
    }
    syncing = true;

    Promise.resolve(cartOverride || getCart())
      .then(function (cart) {
        var giftLines = cart.items.filter(isMarkedGiftLine);
        var applies = offerApplies();

        if (!applies) {
          console.log('[GWP] offer does not apply right now (status/country/currency/test mode), cleaning up', {
            status: config.status, country: config.country, currency: config.currency, giftLineCount: giftLines.length,
          });
          if (giftLines.length > 0) {
            return removeLines(giftLines);
          }
          return;
        }

        // Measured BEFORE discounts, and this has to stay identical to the
        // validation function's `qualifyingSubtotal` - if the two disagree,
        // this script hands the customer a gift that checkout then refuses,
        // or withholds one that checkout would have allowed.
        //
        // `original_line_price` is the line's price before any discount;
        // `items_subtotal_price` (used before) is already net of them, which
        // is what made a $100 cart with a $30 code stop qualifying at $70.
        // Gift lines are skipped outright: a gift never helps earn itself.
        var qualifyingSubtotal = cart.items.reduce(function (total, item) {
          if (isMarkedGiftLine(item)) return total;
          return total + (item.original_line_price != null ? item.original_line_price : item.line_price);
        }, 0);
        var qualifies = qualifyingSubtotal / 100 >= minSubtotal;

        console.log('[GWP] sync', {
          qualifyingSubtotal: qualifyingSubtotal / 100,
          cartSubtotalAfterDiscounts: (cart.items_subtotal_price != null ? cart.items_subtotal_price : cart.total_price) / 100,
          minSubtotal: minSubtotal,
          qualifies: qualifies,
          giftLineCount: giftLines.length,
          cartItems: cart.items.map(function (i) { return {variant_id: i.variant_id, quantity: i.quantity, properties: i.properties}; }),
        });

        if (!qualifies) {
          if (giftLines.length > 0) {
            console.log('[GWP] removing gift, no longer qualifies');
            return removeLines(giftLines);
          }
          return;
        }

        // Qualifies: add the gift if it's missing. If it's already there as
        // a single line, keep its own quantity at 1 (a customer bumping the
        // quantity control on that line shouldn't give them extra gifts).
        // Multiple SEPARATE gift lines are no longer consolidated here -
        // that's the Cart Transform Function's job now (see
        // parks-cart-transformer). If it hasn't run/failed, duplicates can
        // still reach checkout, where the validation function blocks it.
        if (giftLines.length === 0) {
          console.log('[GWP] adding gift');
          return addGift();
        }
        if (giftLines.length === 1 && giftLines[0].quantity !== 1) {
          return setLineQuantity(giftLines[0].key, 1);
        }
      })
      .catch(function (e) {
        console.error('GWP add-to-cart sync failed', e);
      })
      .finally(function () {
        syncing = false;
        if (syncQueued) {
          syncQueued = false;
          syncGiftLine();
        }
      });
  }

  // A change/update/cart.js response body IS the cart; an add.js response is
  // only the added items. Use the cart when we have it, else fetch it.
  function cartFromResponse(response) {
    var body = response && response.body;
    return body && Array.isArray(body.items) && body.token ? body : undefined;
  }

  // Preferred path: Liquid Ajax Cart dispatches this after every cart
  // request it performs (its own queue AND ours, since we use its API too).
  // The event carries only `requestState`, not the cart itself.
  //
  // Two kinds of request are deliberately ignored - reacting to either is
  // what used to loop:
  //   - our own (tagged GWP_INITIATOR): the cart is already the way we
  //     just made it, and if our change didn't stick, retrying it here is
  //     exactly the loop. The next customer action or the poll re-checks.
  //   - failed ones: a failed request changed nothing, so there is nothing
  //     new to react to. While Shopify is rate-limiting the customer, every
  //     request fails - reacting would only make it worse.
  function watchLiquidAjaxCart() {
    document.addEventListener('liquid-ajax-cart:request-end', function (event) {
      var state = event.detail && event.detail.requestState;
      if (!state) return;
      if (state.info && state.info.initiator === GWP_INITIATOR) return;
      var response = state.responseData;
      if (!response || !response.ok) return;
      syncGiftLine(cartFromResponse(response));
    });
    document.addEventListener('liquid-ajax-cart:init', function () {
      syncGiftLine();
    });
  }

  // Fallback for themes that don't use Liquid Ajax Cart: listen for the
  // handful of custom cart-update events most themes dispatch, and poll as
  // the last-resort safety net. The poll interval is deliberately long (10s):
  // without a queueing mechanism, a short interval risks colliding with the
  // theme's own in-flight cart request and leaving its cart UI stuck.
  var COMMON_CART_EVENTS = ['cart:updated', 'cart:refresh', 'cart:build', 'cart:change', 'cart:update'];

  function watchCommonCartEvents() {
    COMMON_CART_EVENTS.forEach(function (eventName) {
      document.addEventListener(eventName, function () {
        setTimeout(function () { syncGiftLine(); }, 250);
      });
    });
  }

  function pollCart() {
    setInterval(function () { syncGiftLine(); }, 10000);
  }

  // Installed first, and unconditionally - any cart mutation on the page,
  // by any theme control or app, can hit the threshold deadlock above.
  installGiftThresholdRetry();

  // Registered unconditionally (harmless if unused): Liquid Ajax Cart might
  // not be initialized yet at this exact point even if the theme uses it.
  watchLiquidAjaxCart();
  watchCommonCartEvents();
  pollCart();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { syncGiftLine(); });
  } else {
    syncGiftLine();
  }
})();
