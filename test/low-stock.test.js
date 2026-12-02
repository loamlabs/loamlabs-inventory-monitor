// Run with: npm test   (no network: lib/low-stock.js is pure)
// NIPPLE-PER-COUNT: low-stock alerts for the builder nipple products (tag component:nipple), same variant metafield inventory_alert_threshold as the spokes, alert when the quantity is UNDER it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spokeLowStock, nippleLowStock, buildReportHtml, skusForMemory } = require('../lib/low-stock');

const variant = (title, qty, threshold, sku, hist) => ({ node: { id: `gid://${sku}`, title, inventoryQuantity: qty, sku, inventoryAlertThreshold: threshold == null ? null : { value: String(threshold) }, historicalOrderCount: hist == null ? null : { value: String(hist) } } });
const product = (title, variants, enabled) => ({ title, inventoryMonitoringEnabled: enabled == null ? null : { value: enabled }, variants: { edges: variants } });

// The report the monitor wrote before this change, copied from origin/main (api/index.js 6bdedb7): spoke-only lists must produce exactly this.
function oldReport(items) {
  let reportHtml = `<h1>Cumulative Low Stock Report</h1><p>The following spoke products have variants below their defined stock thresholds.</p>`;
  const grouped = items.reduce((acc, item) => { (acc[item.productTitle] = acc[item.productTitle] || []).push(item); return acc; }, {});
  for (const g in grouped) {
    reportHtml += `<hr><h3>${g}</h3><ul>`;
    for (const item of grouped[g]) reportHtml += `<li><strong>${item.variantTitle}</strong><br>SKU: ${item.sku || 'N/A'}<br>Current Quantity: ${item.quantity} (Alert Threshold: ${item.alertThreshold})<br>Historical Sales Count: ${item.historicalCount}</li>`;
    reportHtml += `</ul>`;
  }
  return reportHtml + `<hr><p>Please consider reordering soon.</p>`;
}

const spokes = () => [
  product('Sapim Race Spokes', [variant('Black / 290mm', 5, 20, 'SP-290', 12), variant('Black / 292mm', 40, 20, 'SP-292', 3), variant('Black / -', 1, 20, 'SP-FLAT'), variant('Black / 294mm', 2, null, 'SP-294')], 'true'),
  product('Sapim D-Light', [variant('Silver / 280mm', 1, 10, 'SP-D280', 4)], 'false'),
];
const nipples = (qtyBlack = 64, threshold = 96) => [
  product('Sapim Aluminum Nipples', [variant('Black', qtyBlack, threshold, 'NIP-SAP-ALU-BLK', 1088), variant('Silver', 800, threshold, 'NIP-SAP-ALU-SIL', 128), variant('Blue', 40, null, 'NIP-SAP-ALU-BLU')]),
  product('Sapim Brass Nipples', [variant('Black', 2000, threshold, 'NIP-SAP-BRS-BLK', 1568)]),
];

test('SPOKES: unchanged selection (product switch, variant threshold, "under", flat variants skipped) and a spoke-only report byte-identical to the old report', () => {
  const items = spokeLowStock(spokes());
  assert.deepEqual(items.map((i) => i.sku), ['SP-290']);
  assert.equal(items[0].kind, 'spoke');
  assert.equal(buildReportHtml(items), oldReport(items));
  assert.equal(buildReportHtml([]), oldReport([]));
});

test('NIPPLES with NO threshold on any variant: nothing is reported (the monitor stays quiet until Agent C sets the 14 thresholds)', () => {
  assert.deepEqual(nippleLowStock(nipples(1, null)), []);
  assert.deepEqual(nippleLowStock(nipples(1, 0)), []);
  assert.deepEqual(nippleLowStock([]), []);
  assert.deepEqual(nippleLowStock(undefined), []);
});

test('NIPPLES with a threshold of 96: alert when the quantity is UNDER 96 (95 yes, 96 no), also at 0 and negative; variants without a threshold never; a product switched off "false" never', () => {
  assert.deepEqual(nippleLowStock(nipples(95)).map((i) => i.sku), ['NIP-SAP-ALU-BLK']);
  assert.deepEqual(nippleLowStock(nipples(96)), [], 'at the threshold is not under it');
  assert.deepEqual(nippleLowStock(nipples(0)).map((i) => i.sku), ['NIP-SAP-ALU-BLK']);
  assert.deepEqual(nippleLowStock(nipples(-12)).map((i) => i.sku), ['NIP-SAP-ALU-BLK']);
  assert.ok(!nippleLowStock(nipples(1)).some((i) => i.sku === 'NIP-SAP-ALU-BLU'), 'Blue has no threshold');
  const off = nipples(1); off[0].inventoryMonitoringEnabled = { value: 'false' };
  assert.deepEqual(nippleLowStock(off), []);
  const item = nippleLowStock(nipples(64))[0];
  assert.deepEqual({ kind: item.kind, productTitle: item.productTitle, alertThreshold: item.alertThreshold, quantity: item.quantity, historicalCount: item.historicalCount }, { kind: 'nipple', productTitle: 'Sapim Aluminum Nipples', alertThreshold: 96, quantity: 64, historicalCount: 1088 });
});

test('the report wording for nipples (exact) and a mixed spoke + nipple report: spokes block first and unchanged, nipples block after', () => {
  const nip = nippleLowStock(nipples(64));
  const only = buildReportHtml(nip);
  assert.equal(only, '<h1>Cumulative Low Stock Report</h1><p>The following nipple products have colors below their defined stock thresholds (counted in single nipples; 96 nipples is about 4 wheels of 24 holes).</p>'
    + '<hr><h3>Sapim Aluminum Nipples</h3><ul><li><strong>Black</strong><br>SKU: NIP-SAP-ALU-BLK<br>Current Quantity: 64 nipples (Alert Threshold: 96 nipples)<br>Historical Sales Count: 1088</li></ul><hr><p>Please consider reordering soon.</p>');
  const sp = spokeLowStock(spokes());
  const both = buildReportHtml([...sp, ...nip]);
  assert.ok(both.startsWith(oldReport(sp).replace('<hr><p>Please consider reordering soon.</p>', '')), 'the spoke part is exactly the old report');
  assert.ok(both.indexOf('following spoke products') < both.indexOf('following nipple products'));
  assert.ok(both.endsWith('<hr><p>Please consider reordering soon.</p>'));
  assert.equal((both.match(/Please consider reordering soon/g) || []).length, 1);
});

test('memory of reported SKUs: sorted; when the nipple read failed the remembered nipple SKUs are kept (no clearing, no duplicate report later); spoke SKUs are not kept', () => {
  const items = [{ sku: 'SP-290' }, { sku: 'NIP-SAP-ALU-BLK' }];
  assert.deepEqual(skusForMemory(items, [], false), ['NIP-SAP-ALU-BLK', 'SP-290']);
  assert.deepEqual(skusForMemory([{ sku: 'SP-290' }], ['SP-290', 'NIP-SAP-BRS-BLK', 'SP-OLD'], true), ['NIP-SAP-BRS-BLK', 'SP-290']);
  assert.deepEqual(skusForMemory([{ sku: 'SP-290' }], ['SP-290', 'NIP-SAP-BRS-BLK'], false), ['SP-290']);
});
