// Low-stock selection and report text for the inventory monitor (CommonJS, pure: no Shopify, no Redis, no Resend, so it can be tested).
//
// Who is listed (Jerry, Dec 6, MONITOR-FIX): EXPLICIT thresholds only. The order-time "Order these spokes" section of the spoke automation app uses a default of 5;
// this monitor never does: a variant without its own threshold is never reported, however low it is.
//   A variant is listed when ALL of these hold:
//     1. its custom.inventory_alert_threshold is a whole number above 0 (blank, 0, text, "12.5" or the old list value "[40]" are no threshold)
//     2. its own custom.inventory_monitoring_enabled is not "false"
//     3. SPOKES: the PRODUCT custom.inventory_monitoring_enabled is "true" (as always; Berd is "false"), unless the variant's own flag is "true", which then wins.
//        NIPPLES: the product flag is not "false" (no product switch needed), unless the variant's own flag is "true".
//     4. its quantity is UNDER the threshold ("under", not "at or below"). Flat "... / -" spoke variants are never listed.
// NIPPLES (NIPPLE-PER-COUNT): products tagged component:nipple, counted in single nipples; Jerry's intent: a threshold of 96 nipples = 4 wheels of 24 holes.
//
// MEMORY: what was reported last time is remembered by VARIANT ID, not SKU (the spoke length variants have no SKU). An entry is "<s|n>:<productId>:<variantId>"
// (s = spoke, n = nipple). A product (or the whole nipple read) that could not be read keeps its previous entries, so a failed read neither clears them nor re-sends them later.

const NIPPLE_UNIT = 'nipples';

const flag = (m) => String(m && m.value != null ? m.value : '').trim().toLowerCase();
const numId = (gid) => String(gid == null ? '' : gid).split('/').pop();

/** The threshold as a whole number above 0, or null when the variant has no usable threshold. Strict: "12" yes; "", "0", "abc", "12.5", "[40]", "12abc" no. */
function explicitThreshold(metafield) {
  const t = String(metafield && metafield.value != null ? metafield.value : '').trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n > 0 ? n : null;
}

/** Is this variant monitored at all (rules 2 and 3 above)? kind: 'spoke' | 'nipple'. */
function isMonitored(kind, product, variant) {
  const v = flag(variant.inventoryMonitoringEnabled);
  if (v === 'false') return false;
  if (v === 'true') return true;
  const p = flag(product.inventoryMonitoringEnabled);
  return kind === 'spoke' ? p === 'true' : p !== 'false';
}

function itemFor(kind, product, variant, alertThreshold) {
  return {
    kind, productTitle: product.title, alertThreshold, variantTitle: variant.title, sku: variant.sku, quantity: variant.inventoryQuantity,
    historicalCount: parseInt(variant.historicalOrderCount?.value, 10) || 0,
    key: `${kind === 'spoke' ? 's' : 'n'}:${numId(product.id)}:${numId(variant.id)}`
  };
}

function lowStock(kind, products) {
  const out = [];
  for (const product of products || []) {
    for (const { node: variant } of (product.variants && product.variants.edges) || []) {
      if (kind === 'spoke' && String(variant.title).endsWith(' / -')) continue;
      if (kind === 'nipple' && !isReportedNipple(product, variant)) continue;
      const alertThreshold = explicitThreshold(variant.inventoryAlertThreshold);
      if (alertThreshold == null) continue;
      if (!isMonitored(kind, product, variant)) continue;
      if (variant.inventoryQuantity < alertThreshold) out.push(itemFor(kind, product, variant, alertThreshold));
    }
  }
  return out;
}

// Which nipples the report lists (Jerry, Dec 26): Double Square 16mm, brass or aluminum, only. Every other nipple type is left out of the REPORT; nothing about it changes in the store.
// The two builder products are Double Square 16mm but their titles only say "SL (Secure Lock)", so they are named by handle (the handle stayed through the Dec 24 rename).
// Anything else needs "Double Square" in the product title and 16mm in the product or variant title.
const DS16_HANDLES = ['sapim-aluminum-nipples', 'sapim-brass-nipples'];

function isReportedNipple(product, variant) {
  if (DS16_HANDLES.includes(product.handle)) return true;
  const title = String(product.title);
  return /brass|alumin/i.test(title) && /double\s*square/i.test(title) && /\b16\s*mm\b/i.test(`${title} ${variant.title}`);
}

/** Spoke items. products = [{ id, title, inventoryMonitoringEnabled: {value}, variants: { edges: [{ node }] } }] */
const spokeLowStock = (products) => lowStock('spoke', products);
/** Nipple items: same variant metafields and the same "under" rule. */
const nippleLowStock = (products) => lowStock('nipple', products);

/**
 * The HTML of the cumulative report. Spoke-only lists produce the old report. Nipples add a second block, after the spokes, with their own sentence and units.
 * A variant without a SKU (all spoke length variants) has no "SKU:" line: its title is already the bold first line.
 */
function buildReportHtml(items) {
  const spokes = items.filter((i) => i.kind !== 'nipple'), nipples = items.filter((i) => i.kind === 'nipple');
  const group = (list) => list.reduce((acc, item) => { (acc[item.productTitle] = acc[item.productTitle] || []).push(item); return acc; }, {});
  const unit = (n, item) => (item.kind === 'nipple' ? `${n} ${NIPPLE_UNIT}` : `${n}`);
  const block = (list) => {
    let html = '';
    const grouped = group(list);
    for (const name in grouped) {
      html += `<hr><h3>${name}</h3><ul>`;
      for (const item of grouped[name]) {
        html += `<li><strong>${item.variantTitle}</strong>${item.sku ? `<br>SKU: ${item.sku}` : ''}<br>Current Quantity: ${unit(item.quantity, item)} (Alert Threshold: ${unit(item.alertThreshold, item)})<br>Historical Sales Count: ${item.historicalCount}</li>`;
      }
      html += `</ul>`;
    }
    return html;
  };
  let html = `<h1>Cumulative Low Stock Report</h1>`;
  if (spokes.length || !nipples.length) html += `<p>The following spoke products have variants below their defined stock thresholds.</p>` + block(spokes);
  if (nipples.length) {
    html += `<p>The following nipple products have colors below their defined stock thresholds (counted in single nipples; 96 nipples is about 4 wheels of 24 holes).</p>` + block(nipples);
  }
  html += `<hr><p>Please consider reordering soon.</p>`;
  return html;
}

/**
 * The list remembered between orders: the keys of the current low variants, sorted, plus the previous keys of anything that could not be read.
 * failedPrefixes: e.g. ['n:', 's:9737461760307:'] (a whole kind, or one product). previousKeys that do not look like our keys are ignored.
 */
function memoryFor(items, previousKeys, failedPrefixes) {
  const current = items.map((i) => i.key);
  const prefixes = Array.isArray(failedPrefixes) ? failedPrefixes : [];
  for (const k of Array.isArray(previousKeys) ? previousKeys : []) {
    if (typeof k === 'string' && prefixes.some((p) => k.startsWith(p)) && !current.includes(k)) current.push(k);
  }
  return current.sort();
}

module.exports = { spokeLowStock, nippleLowStock, buildReportHtml, memoryFor, explicitThreshold, isMonitored, isReportedNipple, NIPPLE_UNIT };
