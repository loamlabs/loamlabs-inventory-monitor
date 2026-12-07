// Run with: npm test   (no network: Shopify is a fake gql)
// MONITOR-FIX (Dec 6): every variant of a product is read (pages of 100, one product at a time); a failing product keeps its previous memory.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readProducts } = require('../lib/low-stock-read');
const { spokeLowStock, memoryFor } = require('../lib/low-stock');

// A fake store: stores = [{ id, title, flag, count, thresholds: { [variantNumber]: value }, failAfterPage?: n, missing?: bool }]
function fakeStore(stores, opts = {}) {
  const calls = { products: 0, variants: [], sizes: [] };
  const variantsOf = (s) => Array.from({ length: s.count }, (_, i) => ({ node: { id: `gid://shopify/ProductVariant/${s.id}${String(i + 1).padStart(4, '0')}`, title: `V${i + 1}`, inventoryQuantity: 0, sku: null, inventoryAlertThreshold: s.thresholds && s.thresholds[i + 1] != null ? { value: String(s.thresholds[i + 1]) } : null, inventoryMonitoringEnabled: null, historicalOrderCount: null } }));
  const gql = async (query, vars) => {
    if (opts.throwAll) throw new Error('simulated outage');
    if (query.includes('lowStockProducts')) {
      calls.products++;
      if (opts.failProducts) return { errors: [{ message: 'Throttled' }] };
      const start = Number(vars.after || 0), end = Math.min(start + vars.first, stores.length);
      return { data: { products: { pageInfo: { hasNextPage: end < stores.length, endCursor: String(end) }, nodes: stores.slice(start, end).map((s) => ({ id: `gid://shopify/Product/${s.id}`, title: s.title, inventoryMonitoringEnabled: s.flag == null ? null : { value: s.flag } })) } } };
    }
    if (query.includes('lowStockVariants')) {
      const s = stores.find((x) => `gid://shopify/Product/${x.id}` === vars.id);
      calls.variants.push(`${s ? s.id : '?'}:${vars.after || 0}`); calls.sizes.push(vars.first);
      if (!s || s.missing) return { data: { product: null } };
      const page = calls.variants.filter((c) => c.startsWith(s.id + ':')).length;
      if (s.failOnPage && page === s.failOnPage) return { errors: [{ message: 'Throttled' }] };
      const all = variantsOf(s), start = Number(vars.after || 0), end = Math.min(start + vars.first, all.length);
      return { data: { product: { variants: { pageInfo: { hasNextPage: end < all.length, endCursor: String(end) }, edges: all.slice(start, end) } } } };
    }
    throw new Error('unexpected query');
  };
  return { gql, calls };
}
const noSleep = async () => {};
const read = (store, extra = {}) => readProducts(store.gql, { tag: 'component:spoke', kind: 's', sleep: noSleep, ...extra });

test('a product with 267 variants (3 pages of 100) is read completely; the threshold on variant 150 is seen (the old query stopped at 100)', async () => {
  const store = fakeStore([{ id: 1, title: 'Berd-like', flag: 'true', count: 267, thresholds: { 150: 10, 267: 10 } }]);
  const { products, failed } = await read(store);
  assert.equal(products[0].variants.edges.length, 267); assert.deepEqual(failed, []);
  assert.equal(store.calls.variants.length, 3); assert.ok(store.calls.sizes.every((n) => n === 100));
  const items = spokeLowStock(products);
  assert.deepEqual(items.map((i) => i.variantTitle), ['V150', 'V267']);
});

test('exactly 100 variants needs one page, exactly 200 needs two, 101 needs two, an empty product needs one', async () => {
  for (const [count, pages] of [[100, 1], [200, 2], [101, 2], [0, 1], [1, 1]]) {
    const store = fakeStore([{ id: 1, title: 'P', flag: 'true', count }]);
    const { products } = await read(store);
    assert.equal(products[0].variants.edges.length, count, String(count)); assert.equal(store.calls.variants.length, pages, `${count} variants`);
  }
});

test('products are read one at a time and several products page too (60 products with a page size of 50)', async () => {
  const stores = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, title: `P${i + 1}`, flag: 'true', count: 2 }));
  const store = fakeStore(stores);
  const { products } = await read(store);
  assert.equal(products.length, 60); assert.equal(store.calls.products, 2); assert.equal(store.calls.variants.length, 60);
});

test('Silver-style case: 44 thresholds past position 100 on two products all alert when low', async () => {
  const thr = {}; for (let i = 101; i <= 148; i++) thr[i] = 40;
  const store = fakeStore([{ id: 1, title: 'Race', flag: 'true', count: 148, thresholds: thr }]);
  const { products } = await read(store);
  assert.equal(spokeLowStock(products).length, 48);
});

test('a throttled page is retried and then works; the retry is logged', async () => {
  let n = 0; const logs = [];
  const store = fakeStore([{ id: 1, title: 'P', flag: 'true', count: 5 }]);
  const gql = async (q, v) => { if (q.includes('lowStockVariants') && n++ === 0) return { errors: [{ message: 'Throttled' }] }; return store.gql(q, v); };
  const { products, failed } = await readProducts(gql, { tag: 'component:spoke', kind: 's', sleep: noSleep, log: (m) => logs.push(m) });
  assert.equal(products[0].variants.edges.length, 5); assert.deepEqual(failed, []); assert.ok(logs.some((l) => /retry 1/.test(l)));
});

test('a product whose page keeps failing is dropped (no half product) and reported as failed; the other products are read; its previous memory is kept', async () => {
  const store = fakeStore([{ id: 1, title: 'Good', flag: 'true', count: 3, thresholds: { 1: 10 } }, { id: 2, title: 'Bad', flag: 'true', count: 250, thresholds: { 1: 10 }, failOnPage: 2 }, { id: 3, title: 'Gone', flag: 'true', count: 1, missing: true }]);
  const { products, failed } = await read(store, { retries: 1 });
  assert.deepEqual(products.map((p) => p.title), ['Good']); assert.deepEqual(failed, ['s:2:', 's:3:']);
  const items = spokeLowStock(products);
  const mem = memoryFor(items, ['s:1:10001', 's:2:20007', 's:3:30001', 's:9:90001'], failed);
  assert.deepEqual(mem, ['s:1:10001', 's:2:20007', 's:3:30001'], 'Good is recomputed; Bad and Gone keep what they had; a product that is no longer listed is dropped');
});

test('the products cannot be listed: it throws (the spoke webhook fails and Shopify retries, as before; the nipple call catches it)', async () => {
  await assert.rejects(() => read(fakeStore([{ id: 1, title: 'P', count: 1 }], { failProducts: true }), { retries: 2 }), /Throttled/);
  await assert.rejects(() => read(fakeStore([], { throwAll: true }), { retries: 1 }), /simulated outage/);
});

test('a product with more variants than the page stop allows is reported failed, not silently cut', async () => {
  const store = fakeStore([{ id: 1, title: 'Huge', flag: 'true', count: 350 }]);
  const { products, failed } = await read(store, { maxPages: 3 });
  assert.deepEqual(products, []); assert.deepEqual(failed, ['s:1:']);
});
