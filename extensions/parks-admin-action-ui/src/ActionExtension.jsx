import "@shopify/ui-extensions/preact";
import {render} from 'preact';
import {useEffect, useState} from 'preact/hooks';

export default async () => {
  render(<Extension />, document.body);
}

const NAMESPACE = "$app:gwp";
const KEY = "config";

// Copy of the same config for the THEME. The app's own `$app:gwp` metafield
// can only be read by this app's extensions (the embed); theme Liquid can't
// rely on it - Shopify recommends a merchant-owned namespace for that. The
// theme's cart progress bar (snippets/cart-progress-bar.liquid) reads this
// as `shop.metafields.parks_gwp.config`. Written in the same atomic
// metafieldsSet call as the app's copy, so the two can never disagree.
const THEME_NAMESPACE = "parks_gwp";

const PRODUCT_FIELDS = `
  id
  title
  handle
  variants(first: 100) {
    nodes {
      id
      title
    }
  }
`;

async function ensureStorefrontMetafieldAccess() {
  // Idempotent: lets the theme app extension read this config via Liquid
  // (`shop.metafields['$app:gwp']['config']`). Safe to call on every save -
  // if the definition already exists, we just ignore the resulting error.
  try {
    const result = await adminFetch(
      `mutation EnsureGwpDefinition($definition: MetafieldDefinitionInput!) {
        metafieldDefinitionCreate(definition: $definition) {
          createdDefinition { id }
          userErrors { field message code }
        }
      }`,
      {
        definition: {
          name: "Gift With Purchase configuration",
          namespace: NAMESPACE,
          key: KEY,
          type: "json",
          ownerType: "SHOP",
          access: {admin: "MERCHANT_READ", storefront: "PUBLIC_READ"},
        },
      },
    );

    const userErrors = result.metafieldDefinitionCreate.userErrors;
    const isAlreadyExists = userErrors.some((e) => e.code === "TAKEN");

    if (isAlreadyExists) {
      // A definition already exists, but not necessarily with storefront
      // access: if it was ever recreated without it (e.g. after the app's
      // data was wiped by "Clean dev preview" in the Shopify Dev Console),
      // creation keeps returning TAKEN while the theme app extension can no
      // longer read `shop.metafields['$app:gwp']['config']` in Liquid, so
      // the storefront silently renders nothing at all. Reasserting access
      // on every save makes this genuinely idempotent instead of
      // create-once-and-hope.
      await forceStorefrontAccess();
      return;
    }

    if (userErrors.length > 0) {
      console.error("GWP metafield definition userErrors", userErrors);
    }
  } catch (e) {
    console.error("GWP metafield definition creation failed", e);
  }
}

async function forceStorefrontAccess() {
  try {
    const result = await adminFetch(
      `mutation ForceGwpStorefrontAccess($definition: MetafieldDefinitionUpdateInput!) {
        metafieldDefinitionUpdate(definition: $definition) {
          updatedDefinition { id }
          userErrors { field message code }
        }
      }`,
      {
        definition: {
          namespace: NAMESPACE,
          key: KEY,
          ownerType: "SHOP",
          access: {admin: "MERCHANT_READ", storefront: "PUBLIC_READ"},
        },
      },
    );

    const userErrors = result.metafieldDefinitionUpdate.userErrors;
    if (userErrors.length > 0) {
      console.error("GWP metafield definition access update userErrors", userErrors);
    }
  } catch (e) {
    console.error("GWP metafield definition access update failed", e);
  }
}

async function ensureCartTransformActive() {
  // Idempotent: registers the parks-cart-transformer function as an active
  // CartTransform for this shop/app. Needed once per app installation -
  // if the app gets deleted and recreated (new client_id), this needs to
  // run again, since the old activation doesn't carry over.
  try {
    const result = await adminFetch(
      `mutation EnsureCartTransform($functionHandle: String!) {
        cartTransformCreate(functionHandle: $functionHandle) {
          cartTransform { id }
          userErrors { field message code }
        }
      }`,
      {functionHandle: "parks-cart-transformer"},
    );

    const userErrors = result.cartTransformCreate.userErrors;
    if (userErrors.length > 0) {
      console.error("GWP cartTransformCreate userErrors (ignored if already active)", userErrors);
    } else {
      console.log("GWP cartTransformCreate result", result.cartTransformCreate.cartTransform);
    }
  } catch (e) {
    console.error("GWP cartTransformCreate failed", e);
  }
}

// NOTE: there is intentionally no `ensureCartValidationActive()` here to
// mirror `ensureCartTransformActive()` above. `validationCreate` requires
// offline access - Admin UI extensions only ever get online access to the
// Admin API (scoped to the logged-in staff member, not the app's own
// offline grant), and offline-access calls can only be made from an app's
// own backend. This app has no backend by design, so this extension can
// never activate the Validation function itself; confirmed by testing
// (identical call succeeds via the CLI's GraphiQL, which uses a different,
// offline-capable token, but fails silently here). See GWP-PLAN.md ("one-
// time manual validation activation") for the one-time step required per
// shop install instead.

async function adminFetch(query, variables) {
  const res = await fetch("shopify:admin/api/graphql.json", {
    method: "POST",
    body: JSON.stringify({query, variables}),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    console.error("GWP admin fetch failed", res.status, text);
    throw new Error(`Network error (${res.status})`);
  }

  const json = await res.json();
  if (json.errors) {
    console.error("GWP admin fetch GraphQL errors", json.errors);
    throw new Error(json.errors.map((error) => error.message).join(", "));
  }

  return json.data;
}

function Extension() {
  const {close, data, resourcePicker} = shopify;

  const [productTitle, setProductTitle] = useState('');
  const [productHandle, setProductHandle] = useState('');
  const [variants, setVariants] = useState([]);
  const [shopId, setShopId] = useState(null);
  const [giftVariantId, setGiftVariantId] = useState('');
  const [minSubtotal, setMinSubtotal] = useState('');
  const [status, setStatus] = useState('active');
  const [testMode, setTestMode] = useState(false);
  const [showInProgressBar, setShowInProgressBar] = useState(true);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  function applyProduct(product, presetVariantId) {
    const productVariants = product.variants.nodes;
    setProductTitle(product.title);
    setProductHandle(product.handle);
    setVariants(productVariants);

    const presetIsOnThisProduct = productVariants.some(
      (variant) => variant.id === presetVariantId,
    );

    if (presetIsOnThisProduct) {
      setGiftVariantId(presetVariantId);
    } else if (productVariants.length > 0) {
      setGiftVariantId(productVariants[0].id);
    } else {
      setGiftVariantId('');
    }
  }

  // Runs once on mount. Shows whichever product is already configured as the
  // gift (looked up by the saved variant, regardless of which product page
  // the action was launched from) so the settings always reflect the real
  // saved state rather than resetting to "the product you happen to be on".
  useEffect(() => {
    (async function load() {
      try {
        const configResult = await adminFetch(
          `query GwpShopConfig($namespace: String!, $key: String!) {
            shop {
              id
              metafield(namespace: $namespace, key: $key) {
                value
              }
            }
          }`,
          {namespace: NAMESPACE, key: KEY},
        );

        setShopId(configResult.shop.id);

        console.log("GWP loaded shop metafield", configResult.shop.metafield);

        const existing = configResult.shop.metafield?.value
          ? JSON.parse(configResult.shop.metafield.value)
          : null;

        if (existing?.min_subtotal != null) {
          setMinSubtotal(String(existing.min_subtotal));
        }

        // Missing/older configs default to "active" so existing setups keep
        // working exactly as before this setting existed.
        setStatus(existing?.status === 'draft' ? 'draft' : 'active');
        setTestMode(Boolean(existing?.test_mode));
        setShowInProgressBar(existing?.show_in_progress_bar !== false);

        let product = null;

        if (existing?.gift_variant_id) {
          const variantResult = await adminFetch(
            `query GwpVariantProduct($id: ID!) {
              node(id: $id) {
                ... on ProductVariant {
                  product {
                    ${PRODUCT_FIELDS}
                  }
                }
              }
            }`,
            {id: existing.gift_variant_id},
          );
          product = variantResult.node?.product ?? null;
        }

        if (!product) {
          const productResult = await adminFetch(
            `query GwpCurrentProduct($id: ID!) {
              product(id: $id) {
                ${PRODUCT_FIELDS}
              }
            }`,
            {id: data.selected[0].id},
          );
          product = productResult.product;
        }

        applyProduct(product, existing?.gift_variant_id ?? null);
      } catch (e) {
        setError(e.message);
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  async function handleChooseProduct() {
    const selection = await resourcePicker({
      type: "product",
      action: "select",
      multiple: false,
    });

    if (!selection || selection.length === 0) {
      return;
    }

    setLoading(true);
    setError(null);

    try {
      const productResult = await adminFetch(
        `query GwpPickedProduct($id: ID!) {
          product(id: $id) {
            ${PRODUCT_FIELDS}
          }
        }`,
        {id: selection[0].id},
      );

      applyProduct(productResult.product, null);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  async function handleSave() {
    setSaving(true);
    setError(null);

    try {
      const parsedMinSubtotal = parseFloat(minSubtotal);
      if (Number.isNaN(parsedMinSubtotal) || parsedMinSubtotal < 0) {
        throw new Error("Enter a valid minimum subtotal.");
      }
      if (!giftVariantId) {
        throw new Error("Select which variant is the free gift.");
      }

      const value = JSON.stringify({
        status: status,
        min_subtotal: parsedMinSubtotal,
        gift_variant_id: giftVariantId,
        // The theme app extension looks the gift product up by handle
        // (`all_products[handle]` - Liquid can't look a variant up by ID) to
        // check the gift is in stock before offering or adding it.
        gift_product_handle: productHandle,
        test_mode: testMode,
        // Read by the theme's cart progress bar (see THEME_NAMESPACE).
        show_in_progress_bar: showInProgressBar,
        // The test tag itself is NOT saved here anymore - both server-side
        // Functions have "gwp-test" hardcoded into their GraphQL queries
        // (see cart_transform_run.graphql / cart_validations_generate_run.graphql),
        // since a Function query can't use a metafield value it reads as an
        // argument to another field in that same query. Making this
        // "configurable" here would just let the admin UI, the theme JS, and
        // the two Functions silently disagree about which tag is required.
      });

      console.log("GWP saving config", {ownerId: shopId, namespace: NAMESPACE, key: KEY, value});

      await ensureStorefrontMetafieldAccess();
      await ensureCartTransformActive();

      const result = await adminFetch(
        `mutation SetGwpConfig($ownerId: ID!, $namespace: String!, $themeNamespace: String!, $key: String!, $value: String!) {
          metafieldsSet(metafields: [
            {ownerId: $ownerId, namespace: $namespace, key: $key, type: "json", value: $value},
            {ownerId: $ownerId, namespace: $themeNamespace, key: $key, type: "json", value: $value}
          ]) {
            metafields { id namespace key value }
            userErrors { field message code }
          }
        }`,
        {ownerId: shopId, namespace: NAMESPACE, themeNamespace: THEME_NAMESPACE, key: KEY, value},
      );

      console.log("GWP save result", result.metafieldsSet);

      const userErrors = result.metafieldsSet.userErrors;
      if (userErrors.length > 0) {
        console.error("GWP save userErrors", userErrors);
        throw new Error(userErrors.map((e) => `${e.field ?? ''} ${e.message}`.trim()).join(", "));
      }

      close();
    } catch (e) {
      console.error("GWP save failed", e);
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <s-admin-action>
      <s-stack direction="block" gap="base">
        <s-heading>Gift With Purchase settings</s-heading>
        {loading && <s-spinner accessibilityLabel="Loading" />}
        {error && <s-banner tone="critical">{error}</s-banner>}
        {!loading && (
          <>
            <s-select
              label="Status"
              details="Draft: the gift never appears anywhere, for anyone, regardless of other settings. Active: the gift works normally (subject to test mode below, if on)."
              value={status}
              onChange={(e) => setStatus(e.currentTarget.value)}
            >
              <s-option value="active">Active</s-option>
              <s-option value="draft">Draft</s-option>
            </s-select>
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-text>Gift product: {productTitle}</s-text>
              <s-button onClick={handleChooseProduct}>Choose a different product</s-button>
            </s-stack>
            {variants.length > 1 ? (
              <s-select
                label="Gift variant"
                value={giftVariantId}
                onChange={(e) => setGiftVariantId(e.currentTarget.value)}
              >
                {variants.map((variant) => (
                  <s-option key={variant.id} value={variant.id}>
                    {variant.title}
                  </s-option>
                ))}
              </s-select>
            ) : (
              <s-text>This product's variant will be used as the gift.</s-text>
            )}
            <s-number-field
              label="Minimum order subtotal to qualify ($)"
              value={minSubtotal}
              min={0}
              step={0.01}
              onChange={(e) => setMinSubtotal(e.currentTarget.value)}
            />
            <s-switch
              label="Test mode"
              details="While on, only logged-in customers tagged &quot;gwp-test&quot; get the gift. Everyone else sees no change."
              checked={testMode}
              onChange={(e) => setTestMode(e.currentTarget.checked)}
            />
            <s-switch
              label="Show the gift in the cart progress bar"
              details="The theme's cart progress bar fills up to the minimum subtotal and shows the gift - only while the offer applies and the gift is in stock and published."
              checked={showInProgressBar}
              onChange={(e) => setShowInProgressBar(e.currentTarget.checked)}
            />
            {testMode && (
              <s-banner tone="info">
                Add the tag <s-text fontWeight="bold">gwp-test</s-text> to any customer you want to test with. This
                tag is fixed - it can't be changed here.
              </s-banner>
            )}
          </>
        )}
      </s-stack>
      <s-button slot="primary-action" disabled={loading || saving} onClick={handleSave}>
        {saving ? "Saving..." : "Save"}
      </s-button>
      <s-button slot="secondary-actions" onClick={close}>
        Close
      </s-button>
    </s-admin-action>
  );
}
