// Import the necessary tools (libraries)
const shopifyApi = require('@shopify/shopify-api');
require('@shopify/shopify-api/adapters/node');
const { Redis } = require('@upstash/redis');
const { Resend } = require('resend');
const crypto = require('crypto');
const historicalCounts = require('../lib/historical-counts');
const lowStock = require('../lib/low-stock'); // NIPPLE-PER-COUNT

// --- CONFIGURATION ---
const {
  SHOPIFY_STORE_DOMAIN,
  SHOPIFY_ADMIN_API_TOKEN,
  SHOPIFY_WEBHOOK_SECRET,
  RESEND_API_KEY,
  UPSTASH_REDIS_REST_URL,
  UPSTASH_REDIS_REST_TOKEN,
} = process.env;

// Initialize clients
const shopify = shopifyApi.shopifyApi({
  apiSecretKey: 'not-used-for-admin-token',
  adminApiAccessToken: SHOPIFY_ADMIN_API_TOKEN,
  isCustomStoreApp: true,
  hostName: SHOPIFY_STORE_DOMAIN.replace('https://', ''),
  apiVersion: shopifyApi.LATEST_API_VERSION,
});
const resend = new Resend(RESEND_API_KEY);
const redis = new Redis({
  url: UPSTASH_REDIS_REST_URL,
  token: UPSTASH_REDIS_REST_TOKEN,
});

// --- HELPER FUNCTIONS ---
async function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => body += chunk.toString());
    req.on('end', () => resolve(body));
    req.on('error', err => reject(err));
  });
}

function getSession() {
    return {
        id: 'inventory-management-session',
        shop: SHOPIFY_STORE_DOMAIN,
        accessToken: SHOPIFY_ADMIN_API_TOKEN,
        state: 'not-used',
        isOnline: false,
    };
}

// Historical counts: batched, see lib/historical-counts.js.
// Never throws, so a failed lookup cannot stop the order webhook (or the low-stock check that follows).
async function updateHistoricalCounts(lineItems, direction) {
    const client = new shopify.clients.Graphql({ session: getSession() });
    const gql = async (query, variables) => (await client.query({ data: { query, variables } })).body;
    try {
        return await historicalCounts.updateHistoricalCounts(lineItems, direction, { gql });
    } catch (e) {
        console.error('Historical counts: unexpected error, continuing:', e.message);
    }
}

// --- CORE LOGIC FUNCTIONS ---
async function handleOrderCreate(orderPayload) {
    console.log("Handling Order Create event...");
    await updateHistoricalCounts(orderPayload.line_items, 'increment');
    
    // 1. UPDATED GRAPHQL QUERY:
    // The query now fetches 'inventory_alert_threshold' from each VARIANT, not the product.
    const allSpokesResponse = await new shopify.clients.Graphql({ session: getSession() }).query({
        data: {
            query: `query { products(first: 250, query: "tag:'component:spoke'") {
                edges { node {
                    title
                    inventoryMonitoringEnabled: metafield(namespace: "custom", key: "inventory_monitoring_enabled") { value }
                    variants(first: 100) { edges { node {
                        id title inventoryQuantity sku
                        inventoryAlertThreshold: metafield(namespace: "custom", key: "inventory_alert_threshold") { value }
                        historicalOrderCount: metafield(namespace: "custom", key: "historical_order_count") { value }
                    }}}
                }}
            }}`
        }
    });

    // 2. THRESHOLD LOGIC (lib/low-stock.js): spokes exactly as before (product switch + variant threshold, alert when UNDER the threshold).
    const allSpokeProducts = allSpokesResponse.body.data.products.edges.map((e) => e.node);
    const currentLowStockItems = lowStock.spokeLowStock(allSpokeProducts);

    // NIPPLE-PER-COUNT: the builder nipple products (tag component:nipple) use the same variant threshold; a variant without a threshold is never reported. A failed read never stops the spoke report.
    let nippleReadFailed = false;
    try {
        const nippleResponse = await new shopify.clients.Graphql({ session: getSession() }).query({
            data: {
                query: `query { products(first: 20, query: "tag:'component:nipple'") {
                    edges { node {
                        title
                        inventoryMonitoringEnabled: metafield(namespace: "custom", key: "inventory_monitoring_enabled") { value }
                        variants(first: 100) { edges { node {
                            id title inventoryQuantity sku
                            inventoryAlertThreshold: metafield(namespace: "custom", key: "inventory_alert_threshold") { value }
                            historicalOrderCount: metafield(namespace: "custom", key: "historical_order_count") { value }
                        }}}
                    }}
                }}`
            }
        });
        currentLowStockItems.push(...lowStock.nippleLowStock(nippleResponse.body.data.products.edges.map((e) => e.node)));
    } catch (e) {
        nippleReadFailed = true;
        console.error('Nipple stock: could not read the nipple products, spokes only this time:', e.message);
    }

    const previousReportJSON = await redis.get('last_report_list_json');
    let previousLowStockSKUs = [];
    try {
        if (previousReportJSON) {
            previousLowStockSKUs = JSON.parse(previousReportJSON);
        }
    } catch (e) {
        console.warn("Could not parse previous report from Redis, it might be malformed. Starting fresh.");
        previousLowStockSKUs = [];
    }
    
    const currentLowStockSKUs = lowStock.skusForMemory(currentLowStockItems, previousLowStockSKUs, nippleReadFailed);

    if (JSON.stringify(previousLowStockSKUs.sort()) === JSON.stringify(currentLowStockSKUs)) {
      console.log('Low-stock list unchanged. No new report needed.');
      return;
    }
    
    if (currentLowStockItems.length > 0) {
        // 3. UPDATED REPORTING LOGIC:
        // The report grouping is simplified, and the specific threshold is shown for each variant.
        const reportHtml = lowStock.buildReportHtml(currentLowStockItems);   // lib/low-stock.js: spokes exactly as before, nipples in a second block
        
        await resend.emails.send({
            from: 'LoamLabs Alerts <info@loamlabsusa.com>',
            to: 'info@loamlabsusa.com',
            subject: `CUMULATIVE Low Stock Report (${currentLowStockItems.length} variants)`,
            html: reportHtml,
        });
        console.log(`Cumulative report sent successfully.`);
    } else {
        console.log('All previously low-stock items have been restocked. Clearing memory and not sending an email.');
    }

    await redis.set('last_report_list_json', JSON.stringify(currentLowStockSKUs));
    console.log('Updated low-stock list in database memory.');
}

async function handleOrderCancelled(orderPayload) {
    console.log("Handling Order Cancelled event...");
    await updateHistoricalCounts(orderPayload.line_items, 'decrement');
}

// The main function, which now acts as a router
module.exports = async (req, res) => {
  // --- MANUAL TEST TRIGGER ---
  // This allows you to test by visiting the URL with a secret key.
  // Example: https://your-vercel-url.vercel.app/api/index?test_mode=true&secret=YOUR_SECRET_KEY
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.searchParams.get('test_mode') === 'true') {
      if (url.searchParams.get('secret') === process.env.MANUAL_TEST_SECRET) {
        console.log('MANUAL TEST TRIGGERED. Running inventory check...');
        // We pass an empty payload because the function fetches fresh data from Shopify anyway.
        await handleOrderCreate({ line_items: [] }); 
        console.log('Manual test completed successfully.');
        return res.status(200).send('Manual test triggered and completed successfully. Check logs and email for report.');
      } else {
        console.warn('Manual test trigger attempted with invalid secret.');
        return res.status(401).send('Invalid secret for test mode.');
      }
    }
  } catch (e) {
      // This will ignore errors if the URL is not what we expect, and proceed to webhook logic
  }
  // --- END MANUAL TEST TRIGGER ---


  console.log('Webhook received. Starting process...');
  try {
    const rawBody = await readRawBody(req);
    const hmac = req.headers['x-shopify-hmac-sha256'];
    const topic = req.headers['x-shopify-topic'];
    const generatedHash = crypto.createHmac('sha256', SHOPIFY_WEBHOOK_SECRET).update(rawBody, 'utf-8').digest('base64');
    
    if (generatedHash !== hmac) {
      console.error('Webhook verification failed.');
      return res.status(401).send('Unauthorized');
    }
    console.log(`Webhook verified successfully for topic: ${topic}`);

    const payload = JSON.parse(rawBody);

    if (topic === 'orders/create') {
      await handleOrderCreate(payload);
    } else if (topic === 'orders/cancelled') {
      await handleOrderCancelled(payload);
    } else {
      console.log(`Received unhandled topic: ${topic}. Exiting.`);
    }

    res.status(200).send('OK');

  } catch (error) {
    console.error('An error occurred:', error.message, error.stack);
    res.status(500).send('An internal error occurred.');
  }
};
