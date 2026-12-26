// Reads the products of one tag and ALL their variants (CommonJS; Shopify is injected as gql(query, variables) -> the GraphQL body { data, errors }, so this can be tested).
//
// Why (Jerry, Dec 6, MONITOR-FIX): the monitor used to ask for variants(first: 100), so every variant after the 100th of a product was invisible (44 of the 111 thresholds
// Agent C wrote). Now the products come first (id, title, product flag), then each product's variants are read ONE PRODUCT AT A TIME in pages of 100 with a cursor, which also keeps
// each query's cost small. A page that still fails after its retries marks that product as failed: its partial variants are thrown away (never report from half a product) and
// the caller keeps that product's previous memory. A failure to list the products at all throws.
const PRODUCTS_QUERY = `query lowStockProducts($q: String!, $first: Int!, $after: String) {
  products(first: $first, query: $q, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id title handle
      inventoryMonitoringEnabled: metafield(namespace: "custom", key: "inventory_monitoring_enabled") { value }
    }
  }
}`;

const VARIANTS_QUERY = `query lowStockVariants($id: ID!, $first: Int!, $after: String) {
  product(id: $id) {
    variants(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id title inventoryQuantity sku
        inventoryAlertThreshold: metafield(namespace: "custom", key: "inventory_alert_threshold") { value }
        inventoryMonitoringEnabled: metafield(namespace: "custom", key: "inventory_monitoring_enabled") { value }
        historicalOrderCount: metafield(namespace: "custom", key: "historical_order_count") { value }
      } }
    }
  }
}`;

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const numId = (gid) => String(gid == null ? '' : gid).split('/').pop();

async function call(gql, query, variables, { retries, sleep, onRetry }) {
  let last;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const body = await gql(query, variables);
      if (body && Array.isArray(body.errors) && body.errors.length) throw new Error(body.errors.map((e) => e.message).join('; '));
      if (!body || !body.data) throw new Error('Shopify answered without data');
      return body.data;
    } catch (e) {
      last = e;
      if (attempt < retries) { if (onRetry) onRetry(attempt, e); await sleep(300 * attempt); }
    }
  }
  throw last;
}

/**
 * @param {Function} gql
 * @param {{ tag: string, kind: 's'|'n', productPageSize?: number, variantPageSize?: number, maxPages?: number, retries?: number, sleep?: Function, log?: Function }} o
 * @returns {{ products: object[], failed: string[] }}  products: [{ id, title, inventoryMonitoringEnabled, variants: { edges } }] (read in full);
 *   failed: memory prefixes of the products that could not be read in full, e.g. "s:9737461760307:"
 */
async function readProducts(gql, { tag, kind, productPageSize = 50, variantPageSize = 100, maxPages = 20, retries = 3, sleep = defaultSleep, log = () => {} }) {
  const opts = { retries, sleep, onRetry: (n, e) => log(`low-stock read: retry ${n} (${e.message})`) };
  const listed = [];
  let after = null;
  for (let page = 0; page < maxPages; page++) {
    const data = await call(gql, PRODUCTS_QUERY, { q: `tag:'${tag}'`, first: productPageSize, after }, opts);
    const conn = data.products || { nodes: [], pageInfo: {} };
    listed.push(...(conn.nodes || []));
    if (!conn.pageInfo || !conn.pageInfo.hasNextPage || !conn.pageInfo.endCursor) break;
    after = conn.pageInfo.endCursor;
  }
  const products = [], failed = [];
  for (const p of listed) {
    try {
      const edges = [];
      let cursor = null, complete = false;
      for (let page = 0; page < maxPages; page++) { // 20 pages of 100 = 2,000 variants, a stop against a loop that never ends
        const data = await call(gql, VARIANTS_QUERY, { id: p.id, first: variantPageSize, after: cursor }, opts);
        const conn = data.product && data.product.variants;
        if (!conn) throw new Error('product not found');
        edges.push(...(conn.edges || []));
        if (!conn.pageInfo || !conn.pageInfo.hasNextPage || !conn.pageInfo.endCursor) { complete = true; break; }
        cursor = conn.pageInfo.endCursor;
      }
      if (!complete) throw new Error(`more than ${maxPages * variantPageSize} variants`);
      products.push({ id: p.id, title: p.title, handle: p.handle, inventoryMonitoringEnabled: p.inventoryMonitoringEnabled, variants: { edges } });
    } catch (e) {
      failed.push(`${kind}:${numId(p.id)}:`);
      log(`low-stock read: "${p.title}" could not be read in full (${e.message}); its previous memory is kept`);
    }
  }
  return { products, failed };
}

module.exports = { readProducts, PRODUCTS_QUERY, VARIANTS_QUERY };
