// Run with: npm test   (no network, no installed packages needed: Shopify, Redis and Resend are stubs)
// MONITOR-FIX (Dec 6): the real api/index.js handler end to end through the manual test trigger: paging, explicit thresholds, memory by variant id under the NEW key, the old key untouched.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const state = { spokeProducts: [], nippleProducts: [], redis: new Map(), redisCalls: [], emails: [], failVariantsFor: new Set(), redisAsArray: true };
const edge = (id, title, qty, thr, vflag) => ({ node: { id: `gid://shopify/ProductVariant/${id}`, title, inventoryQuantity: qty, sku: null, inventoryAlertThreshold: thr == null ? null : { value: String(thr) }, inventoryMonitoringEnabled: vflag ? { value: vflag } : null, historicalOrderCount: null } });
const prod = (id, title, flag, edges, handle) => ({ id: `gid://shopify/Product/${id}`, title, flag, edges, handle });

class FakeGraphql {
  async query({ data }) {
    const { query, variables } = data;
    if (query.includes('lowStockProducts')) {
      const list = variables.q.includes('component:nipple') ? state.nippleProducts : state.spokeProducts;
      return { body: { data: { products: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: list.map((p) => ({ id: p.id, title: p.title, handle: p.handle, inventoryMonitoringEnabled: p.flag ? { value: p.flag } : null })) } } } };
    }
    if (query.includes('lowStockVariants')) {
      if (state.failVariantsFor.has(variables.id)) return { body: { errors: [{ message: 'Throttled' }] } };
      const p = [...state.spokeProducts, ...state.nippleProducts].find((x) => x.id === variables.id);
      const start = Number(variables.after || 0), end = Math.min(start + variables.first, p.edges.length);
      return { body: { data: { product: { variants: { pageInfo: { hasNextPage: end < p.edges.length, endCursor: String(end) }, edges: p.edges.slice(start, end) } } } } };
    }
    return { body: { data: {} } }; // historical counts etc.: nothing to do
  }
}
const stubs = {
  '@shopify/shopify-api': { shopifyApi: () => ({ clients: { Graphql: FakeGraphql } }), LATEST_API_VERSION: 'test' },
  '@shopify/shopify-api/adapters/node': {},
  '@upstash/redis': { Redis: class { async get(k) { state.redisCalls.push(['get', k]); const v = state.redis.get(k); return v === undefined ? null : (state.redisAsArray ? JSON.parse(v) : v); } async set(k, v) { state.redisCalls.push(['set', k]); state.redis.set(k, v); } } },
  'resend': { Resend: class { constructor() { this.emails = { send: async (m) => { state.emails.push(m); return { id: 'x' }; } }; } } }
};
const realLoad = Module._load;
Module._load = function (request, parent, isMain) { return Object.prototype.hasOwnProperty.call(stubs, request) ? stubs[request] : realLoad.call(this, request, parent, isMain); };
Object.assign(process.env, { SHOPIFY_STORE_DOMAIN: 'test.myshopify.com', SHOPIFY_ADMIN_API_TOKEN: 't', SHOPIFY_WEBHOOK_SECRET: 's', RESEND_API_KEY: 'r', UPSTASH_REDIS_REST_URL: 'u', UPSTASH_REDIS_REST_TOKEN: 't', MANUAL_TEST_SECRET: 'sec' });
const handler = require(path.join(__dirname, '..', 'api', 'index.js'));
Module._load = realLoad;

const run = async () => {
  const res = { code: null, status(c) { this.code = c; return this; }, send() { return this; } };
  const logs = []; const l = console.log, w = console.warn, e = console.error;
  console.log = (...a) => logs.push(a.join(' ')); console.warn = (...a) => logs.push(a.join(' ')); console.error = (...a) => logs.push(a.join(' '));
  try { await handler({ url: '/api/index?test_mode=true&secret=sec', headers: { host: 'x' }, method: 'POST' }, res); } finally { console.log = l; console.warn = w; console.error = e; }
  return { res, logs };
};
const reset = () => { state.spokeProducts = []; state.nippleProducts = []; state.redis = new Map(); state.redisCalls = []; state.emails = []; state.failVariantsFor = new Set(); state.redisAsArray = true; };

test('first run: a low spoke variant past position 100 with no SKU is reported once; the memory is saved under the NEW key by variant id; the old key is never touched', async () => {
  reset();
  const edges = Array.from({ length: 130 }, (_, i) => edge(i + 1, `Silver / ${160 + i * 2}mm`, 50, 40, null)); edges[119] = edge(120, 'Silver / 398mm', 3, 40, null);
  state.spokeProducts = [prod(100, 'Sapim Race Spokes', 'true', edges)];
  const { res } = await run();
  assert.equal(res.code, 200); assert.equal(state.emails.length, 1);
  assert.ok(state.emails[0].html.includes('Silver / 398mm') && !state.emails[0].html.includes('SKU:'));
  assert.equal(state.emails[0].subject, 'CUMULATIVE Low Stock Report (1 variants)');
  assert.deepEqual(JSON.parse(state.redis.get('last_report_ids_json')), ['s:100:120']);
  assert.ok(state.redisCalls.every(([, k]) => k === 'last_report_ids_json'), 'last_report_list_json is neither read nor written');
});

test('same list again (Redis hands back the stored array, or the text): no email; a DIFFERENT low variant with the same count: a new email; a restock: no email and the memory is cleared', async () => {
  reset();
  state.spokeProducts = [prod(100, 'Sapim Race Spokes', 'true', [edge(1, 'Black / 280mm', 1, 10, null), edge(2, 'Black / 282mm', 99, 10, null)])];
  await run(); assert.equal(state.emails.length, 1);
  for (const asArray of [true, false]) { state.redisAsArray = asArray; await run(); assert.equal(state.emails.length, 1, `unchanged (${asArray ? 'array' : 'text'})`); }
  state.spokeProducts = [prod(100, 'Sapim Race Spokes', 'true', [edge(1, 'Black / 280mm', 99, 10, null), edge(2, 'Black / 282mm', 1, 10, null)])];
  await run(); assert.equal(state.emails.length, 2, 'another variant became low: the old SKU-based memory could not see this');
  state.spokeProducts = [prod(100, 'Sapim Race Spokes', 'true', [edge(1, 'Black / 280mm', 99, 10, null), edge(2, 'Black / 282mm', 99, 10, null)])];
  await run(); assert.equal(state.emails.length, 2); assert.deepEqual(JSON.parse(state.redis.get('last_report_ids_json')), []);
});

test('no default of 5: a variant with no threshold at stock 0 sends nothing; the variant flag "false" silences a variant that has a threshold', async () => {
  reset();
  state.spokeProducts = [prod(100, 'Alpina', 'true', [edge(1, 'Black / 280mm', 0, null, null), edge(2, 'Black / 282mm', 0, 20, 'false')])];
  const { res } = await run(); assert.equal(res.code, 200); assert.equal(state.emails.length, 0);
});

test('a product that cannot be read keeps its remembered entries and is not reported; the other product still is', async () => {
  reset();
  state.spokeProducts = [prod(100, 'Good', 'true', [edge(1, 'Black / 280mm', 1, 10, null)]), prod(200, 'Bad', 'true', [edge(7, 'Black / 290mm', 1, 10, null)])];
  await run(); assert.deepEqual(JSON.parse(state.redis.get('last_report_ids_json')), ['s:100:1', 's:200:7']);
  state.failVariantsFor.add('gid://shopify/Product/200');
  state.spokeProducts[0] = prod(100, 'Good', 'true', [edge(1, 'Black / 280mm', 99, 10, null), edge(3, 'Black / 284mm', 2, 10, null)]);
  await run();
  assert.deepEqual(JSON.parse(state.redis.get('last_report_ids_json')), ['s:100:3', 's:200:7'], 'Good recomputed, Bad kept');
  assert.equal(state.emails.length, 2); assert.ok(!state.emails[1].html.includes('Black / 290mm'), 'nothing is reported about the product that could not be read');
});

test('nipples: a nipple product with a threshold is reported in its own block; an unreadable nipple list keeps the nipple memory and still sends the spoke report', async () => {
  reset();
  state.spokeProducts = [prod(100, 'Sapim', 'true', [edge(1, 'Black / 280mm', 1, 10, null)])];
  state.nippleProducts = [prod(300, 'Sapim Aluminum Nipples', null, [edge(11, 'Black', 64, 96, null)], 'sapim-aluminum-nipples')];
  await run(); assert.ok(state.emails[0].html.includes('following nipple products')); assert.deepEqual(JSON.parse(state.redis.get('last_report_ids_json')), ['n:300:11', 's:100:1']);
  state.failVariantsFor.add('gid://shopify/Product/300');
  await run(); assert.equal(state.emails.length, 1, 'nothing changed for the products that were read; the failed nipple product keeps its entry');
  assert.deepEqual(JSON.parse(state.redis.get('last_report_ids_json')), ['n:300:11', 's:100:1']);
});

test('nipples: only Double Square 16mm products are listed, and the subject counts only what is listed', async () => {
  reset();
  state.spokeProducts = [prod(100, 'Sapim', 'true', [edge(1, 'Black / 280mm', 1, 10, null)])];
  state.nippleProducts = [
    prod(300, 'Sapim Aluminum Nipples - SL (Secure Lock)', null, [edge(11, 'Black', 64, 96, null)], 'sapim-aluminum-nipples'),
    prod(301, 'Sapim Aluminum Nipples - Polyax Standard', null, [edge(12, 'Polyax Standard, 16 mm / Black', 0, 96, null)], 'sapim-aluminum-nipples-polyax-standard'),
  ];
  await run();
  assert.equal(state.emails[0].subject, 'CUMULATIVE Low Stock Report (2 variants)');
  assert.ok(state.emails[0].html.includes('SL (Secure Lock)') && !state.emails[0].html.includes('Polyax'));
});
