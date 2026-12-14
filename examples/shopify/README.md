# Private Shopify store example

This example uses a theme app block and a signed paid-order webhook. It requires a private integration for one store, a consent-aware storefront and an HTTPS collector. Keep each store's credentials separate.

1. Add [switchman.liquid](switchman.liquid) to a theme app extension's blocks directory. Install the runtime in the theme head with consent configured. Use a hero slot with default and challenger keys on the target route.
2. Include [cart.liquid](cart.liquid) inside the standard cart form. It copies the random visitor ID to a [cart attribute](https://shopify.dev/docs/api/liquid/objects/cart#cart-attributes) when submitted. Accelerated checkout and custom cart flows can bypass this form.
3. Configure SWITCHMAN_SHOPIFY_SECRET__demo, SWITCHMAN_SHOPIFY_SHOP__demo and SWITCHMAN_SHOPIFY_CURRENCY__demo on the collector. Replace demo with the exact site ID. Use the app's client secret, the store's myshopify.com domain and the uppercase order currency.
4. Subscribe orders/paid to `/v1/sites/demo/connectors/shopify` using your private app. The collector [checks the raw body signature](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries) before accepting a paid order. Use a purchase value objective. The receipt uses total_price and the order processing time. Retries deduplicate by order ID. Missing visitor IDs count as unmatched. Test orders and other currencies are ignored.

The local tests use signed fixtures. Check real event delivery, theme rendering and consent handling on a development store before using it. The example does not provide App Store installation, billing, refund tracking or customer data request handling.
