// Run with: npm test   (no network: lib/low-stock.js is pure)
// MONITOR-FIX (Dec 6): explicit thresholds only (no default), the variant-level monitoring flag, memory by variant id. NIPPLE-PER-COUNT rules are kept.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spokeLowStock, nippleLowStock, buildReportHtml, memoryFor, explicitThreshold } = require('../lib/low-stock');

// variant(title, qty, threshold, id, historical, sku, variantFlag)
const variant = (title, qty, threshold, id, hist, sku, vflag) => ({ node: { id: `gid://shopify/ProductVariant/${id}`, title, inventoryQuantity: qty, sku: sku === undefined ? null : sku, inventoryAlertThreshold: threshold == null ? null : { value: String(threshold) }, inventoryMonitoringEnabled: vflag == null ? null : { value: vflag }, historicalOrderCount: hist == null ? null : { value: String(hist) } } });
const product = (id, title, variants, enabled) => ({ id: `gid://shopify/Product/${id}`, title, handle: BUILDER_HANDLES[title], inventoryMonitoringEnabled: enabled == null ? null : { value: enabled }, variants: { edges: variants } });
const BUILDER_HANDLES = { 'Sapim Aluminum Nipples': 'sapim-aluminum-nipples', 'Sapim Brass Nipples': 'sapim-brass-nipples' };
const keys = (items) => items.map((i) => i.key);

const spokes = () => [
  product(100, 'Sapim Race Spokes', [variant('Black / 290mm', 5, 20, 1, 12), variant('Black / 292mm', 40, 20, 2, 3), variant('Black / -', 1, 20, 3), variant('Black / 294mm', 2, null, 4)], 'true'),
  product(200, 'Sapim D-Light', [variant('Silver / 280mm', 1, 10, 5, 4)], 'false'),
];
const nipples = (qtyBlack = 64, threshold = 96) => [
  product(300, 'Sapim Aluminum Nipples', [variant('Black', qtyBlack, threshold, 11, 1088, 'NIP-SAP-ALU-BLK'), variant('Silver', 800, threshold, 12, 128, 'NIP-SAP-ALU-SIL'), variant('Blue', 40, null, 13, null, 'NIP-SAP-ALU-BLU')]),
  product(400, 'Sapim Brass Nipples', [variant('Black', 2000, threshold, 14, 1568, 'NIP-SAP-BRS-BLK')]),
];

test('THRESHOLD: explicit whole numbers above 0 only; blank, 0, text, decimals and the old list value are no threshold', () => {
  const t = (v) => explicitThreshold(v == null ? null : { value: v });
  assert.equal(t('12'), 12); assert.equal(t(' 7 '), 7); assert.equal(t('1'), 1);
  for (const bad of [null, '', '0', '00', 'abc', '12.5', '[40]', '12abc', '-3', ' ']) assert.equal(t(bad), null, JSON.stringify(bad));
  assert.equal(explicitThreshold(undefined), null);
});

test('NO DEFAULT: a variant with no threshold is never listed, however low it is (stock 0 or negative included)', () => {
  const p = [product(1, 'Sapim Race', [variant('Black / 280mm', 0, null, 1), variant('Black / 282mm', -9, null, 2), variant('Black / 284mm', 3, 0, 3), variant('Black / 286mm', 3, '[40]', 4)], 'true')];
  assert.deepEqual(spokeLowStock(p), []);
  assert.deepEqual(nippleLowStock([product(2, 'N', [variant('Black', 0, null, 5)])]), []);
});

test('"UNDER": 11 under 12 yes, 12 no, 0 and negative yes; a variant with a threshold alerts even when its product has no flag only if its own flag says true', () => {
  const at = (q, vflag, pflag) => spokeLowStock([product(1, 'P', [variant('Black / 280mm', q, 12, 9, 1, null, vflag)], pflag)]).length;
  assert.equal(at(11, null, 'true'), 1); assert.equal(at(12, null, 'true'), 0); assert.equal(at(0, null, 'true'), 1); assert.equal(at(-4, null, 'true'), 1);
  assert.equal(at(5, null, null), 0, 'product with no flag and no variant flag: off, as before');
  assert.equal(at(5, 'true', null), 1, 'the variant flag "true" switches it on');
});

test('FLAGS: variant "false" is off on a monitored product (any case, spaces); variant "true" wins over a product "false"; product "false" (Berd) stays off with no variant flag', () => {
  const run = (vflag, pflag) => spokeLowStock([product(1, 'P', [variant('Black / 280mm', 1, 10, 9, 1, null, vflag)], pflag)]).length;
  assert.equal(run('false', 'true'), 0); assert.equal(run(' FALSE ', 'true'), 0);
  assert.equal(run('true', 'false'), 1);
  assert.equal(run(null, 'false'), 0);
  assert.equal(run('true', 'true'), 1); assert.equal(run('yes', 'true'), 1, 'other words count as not false');
  const n = (vflag, pflag) => nippleLowStock([product(1, 'Sapim Brass Nipples', [variant('Black', 1, 96, 9, 1, null, vflag)], pflag)]).length;
  assert.equal(n(null, null), 1, 'nipples need no product switch'); assert.equal(n(null, 'false'), 0); assert.equal(n('false', null), 0); assert.equal(n('true', 'false'), 1);
});

test('SPOKES: selection with the example data (product switch, variant threshold, "under", flat variants skipped); ids are the memory keys', () => {
  const items = spokeLowStock(spokes());
  assert.deepEqual(items.map((i) => i.variantTitle), ['Black / 290mm']);
  assert.deepEqual(keys(items), ['s:100:1']);
  assert.equal(items[0].kind, 'spoke'); assert.equal(items[0].historicalCount, 12);
});

test('NIPPLES with NO threshold on any variant: nothing is reported (the monitor stays quiet until the thresholds are set)', () => {
  assert.deepEqual(nippleLowStock(nipples(1, null)), []);
  assert.deepEqual(nippleLowStock(nipples(1, 0)), []);
  assert.deepEqual(nippleLowStock([]), []);
  assert.deepEqual(nippleLowStock(undefined), []);
});

test('NIPPLES with a threshold of 96: alert when UNDER 96 (95 yes, 96 no), also at 0 and negative; no threshold never; a product switched off "false" never', () => {
  assert.deepEqual(keys(nippleLowStock(nipples(95))), ['n:300:11']);
  assert.deepEqual(nippleLowStock(nipples(96)), [], 'at the threshold is not under it');
  assert.deepEqual(keys(nippleLowStock(nipples(0))), ['n:300:11']);
  assert.deepEqual(keys(nippleLowStock(nipples(-12))), ['n:300:11']);
  assert.ok(!nippleLowStock(nipples(1)).some((i) => i.variantTitle === 'Blue'), 'Blue has no threshold');
  const off = nipples(1); off[0].inventoryMonitoringEnabled = { value: 'false' };
  assert.deepEqual(nippleLowStock(off), []);
  const item = nippleLowStock(nipples(64))[0];
  assert.deepEqual({ kind: item.kind, productTitle: item.productTitle, alertThreshold: item.alertThreshold, quantity: item.quantity, historicalCount: item.historicalCount }, { kind: 'nipple', productTitle: 'Sapim Aluminum Nipples', alertThreshold: 96, quantity: 64, historicalCount: 1088 });
});

test('REPORT: spoke wording is unchanged; an item with a SKU keeps its "SKU:" line, one without has none (all spoke length variants); nipples get their own block after the spokes', () => {
  const withSku = [{ kind: 'spoke', productTitle: 'Sapim Race Spokes', variantTitle: 'Black / 290mm', sku: 'SP-290', quantity: 5, alertThreshold: 20, historicalCount: 12 }];
  assert.equal(buildReportHtml(withSku), '<h1>Cumulative Low Stock Report</h1><p>The following spoke products have variants below their defined stock thresholds.</p><hr><h3>Sapim Race Spokes</h3><ul><li><strong>Black / 290mm</strong><br>SKU: SP-290<br>Current Quantity: 5 (Alert Threshold: 20)<br>Historical Sales Count: 12</li></ul><hr><p>Please consider reordering soon.</p>');
  const noSku = spokeLowStock(spokes());
  assert.ok(!buildReportHtml(noSku).includes('SKU:')); assert.ok(buildReportHtml(noSku).includes('<strong>Black / 290mm</strong><br>Current Quantity: 5 (Alert Threshold: 20)'));
  assert.equal(buildReportHtml([]), '<h1>Cumulative Low Stock Report</h1><p>The following spoke products have variants below their defined stock thresholds.</p><hr><p>Please consider reordering soon.</p>');
  const nip = nippleLowStock(nipples(64));
  assert.equal(buildReportHtml(nip), '<h1>Cumulative Low Stock Report</h1><p>The following nipple products have colors below their defined stock thresholds (counted in single nipples; 96 nipples is about 4 wheels of 24 holes).</p>'
    + '<hr><h3>Sapim Aluminum Nipples</h3><ul><li><strong>Black</strong><br>SKU: NIP-SAP-ALU-BLK<br>Current Quantity: 64 nipples (Alert Threshold: 96 nipples)<br>Historical Sales Count: 1088</li></ul><hr><p>Please consider reordering soon.</p>');
  const both = buildReportHtml([...noSku, ...nip]);
  assert.ok(both.indexOf('following spoke products') < both.indexOf('following nipple products'));
  assert.equal((both.match(/Please consider reordering soon/g) || []).length, 1);
});

test('CHANGE DETECTION with no SKUs: two different low variants of the same count give a different memory; the same list gives the same memory (so no new email)', () => {
  const mk = (id, vtitle) => spokeLowStock([product(100, 'Sapim Race', [variant(vtitle, 1, 10, id, 1, null)], 'true')]);
  const a = memoryFor(mk(1, 'Black / 280mm'), [], []), b = memoryFor(mk(2, 'Black / 282mm'), [], []);
  assert.notDeepEqual(a, b); assert.deepEqual(a, ['s:100:1']);
  assert.deepEqual(memoryFor(mk(1, 'Black / 280mm'), a, []), a);
  assert.deepEqual(memoryFor([], a, []), [], 'all restocked: empty memory (the caller sends no email and clears it)');
});

test('MEMORY: sorted; a failed nipple read keeps the remembered nipple entries only; a failed product keeps that product only; entries of other formats are ignored', () => {
  const items = [{ key: 's:100:2' }, { key: 'n:300:11' }, { key: 's:100:1' }];
  assert.deepEqual(memoryFor(items, [], []), ['n:300:11', 's:100:1', 's:100:2']);
  assert.deepEqual(memoryFor([{ key: 's:100:1' }], ['s:100:1', 'n:400:14', 's:100:9'], ['n:']), ['n:400:14', 's:100:1']);
  assert.deepEqual(memoryFor([{ key: 's:100:1' }], ['s:100:1', 's:200:7', 's:100:9', 'n:400:14'], ['s:200:']), ['s:100:1', 's:200:7']);
  assert.deepEqual(memoryFor([{ key: 's:100:1' }], ['s:200:7', 'NIP-OLD-SKU', null, 5], ['s:200:', 'n:']), ['s:100:1', 's:200:7']);
  assert.deepEqual(memoryFor([], undefined, undefined), []);
});

test('NIPPLES listed: Double Square 16mm brass and aluminum only; every other type is left out of the report', () => {
  const p = (id, title, vtitle, handle) => ({ ...product(id, title, [variant(vtitle, 0, 96, id)]), handle });
  const items = nippleLowStock([
    p(1, 'Sapim Brass Nipples - SL (Secure Lock)', 'Black', 'sapim-brass-nipples'),
    p(2, 'Sapim Aluminum Nipples - SL (Secure Lock)', 'Black', 'sapim-aluminum-nipples'),
    p(3, 'Sapim Brass Spoke Nipples - 14G - 16mm - Double Square', 'Silver', 'x3'),
    p(4, 'Sapim Brass Nipples - Double Square Polyax Standard', 'Double Square Polyax Standard, 16 mm / Black', 'x4'),
    p(5, 'Sapim Brass Nipples - Hex Polyax HBT Coated Standard', 'Hex Polyax HBT Coated Standard, 12 mm / Black', 'x5'),
    p(6, 'Sapim Aluminum Nipples - Polyax Standard', 'Polyax Standard, 16 mm / Black', 'x6'),
    p(7, 'Sapim Brass Nipples - Polyax Secure Lock', 'Polyax Secure Lock, 16 mm / Black', 'x7'),
    p(8, 'Sapim Aluminum Nipples - Hex Polyax Secure Lock', 'Hex Polyax Secure Lock, 14 mm / Black', 'x8'),
    p(9, 'Sapim Brass Nipples - Double Square Polyax Standard', 'Double Square Polyax Standard, 14 mm / Black', 'x9'),
  ]);
  assert.deepEqual(items.map((i) => i.key), ['n:1:1', 'n:2:2', 'n:3:3', 'n:4:4']);
  assert.ok(!buildReportHtml(nippleLowStock([p(6, 'Sapim Aluminum Nipples - Polyax Standard', 'Polyax Standard, 16 mm / Black', 'x6')])).includes('nipple products'), 'an empty nipple section is dropped with its sentence');
});
