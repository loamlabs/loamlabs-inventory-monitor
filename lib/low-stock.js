// Low-stock selection and report text for the inventory monitor (CommonJS, pure: no Shopify, no Redis, no Resend, so it can be tested).
//
// SPOKES (unchanged behaviour): products tagged component:spoke whose product metafield custom.inventory_monitoring_enabled is "true"; every variant (except the flat "... / -" ones)
//   whose variant metafield custom.inventory_alert_threshold is above 0 and whose quantity is BELOW it ("under", not "at or below").
// NIPPLES (new, NIPPLE-PER-COUNT): products tagged component:nipple, same variant metafield and the same rule: alert when the quantity is UNDER the threshold. Jerry's intent: a threshold of 96
//   nipples = 4 wheels of 24 holes. A nipple variant with NO threshold (or 0) is never reported, so the monitor stays quiet until Agent C sets the 14 thresholds after the stock is counted.
//   No product-level switch is needed for nipples (the threshold on the variant is the switch); a product metafield custom.inventory_monitoring_enabled = "false" still turns a nipple product off.
// The quantities are real nipples once the nipple products are priced per nipple (the order's nipple lines carry the real count and the checkout deducts them).

const NIPPLE_UNIT = 'nipples';

/** Spoke items: exactly the selection the monitor always made. products = [{ title, inventoryMonitoringEnabled: {value}, variants: { edges: [{ node }] } }] */
function spokeLowStock(products) {
  const out = [];
  for (const product of products || []) {
    const isMonitoringEnabled = product.inventoryMonitoringEnabled?.value === 'true';
    if (!isMonitoringEnabled) continue;
    for (const { node: variant } of product.variants.edges) {
      if (variant.title.endsWith(' / -')) continue;
      const alertThreshold = parseInt(variant.inventoryAlertThreshold?.value || '0', 10);
      if (alertThreshold <= 0) continue;
      if (variant.inventoryQuantity < alertThreshold) {
        out.push({ kind: 'spoke', productTitle: product.title, alertThreshold, variantTitle: variant.title, sku: variant.sku, quantity: variant.inventoryQuantity, historicalCount: parseInt(variant.historicalOrderCount?.value, 10) || 0 });
      }
    }
  }
  return out;
}

/** Nipple items: variants with a threshold above 0 whose quantity is under it. A product explicitly switched off ("false") is skipped. */
function nippleLowStock(products) {
  const out = [];
  for (const product of products || []) {
    if (String(product.inventoryMonitoringEnabled?.value ?? '').trim().toLowerCase() === 'false') continue;
    for (const { node: variant } of (product.variants && product.variants.edges) || []) {
      const alertThreshold = parseInt(variant.inventoryAlertThreshold?.value || '0', 10);
      if (!(alertThreshold > 0)) continue;
      if (variant.inventoryQuantity < alertThreshold) {
        out.push({ kind: 'nipple', productTitle: product.title, alertThreshold, variantTitle: variant.title, sku: variant.sku, quantity: variant.inventoryQuantity, historicalCount: parseInt(variant.historicalOrderCount?.value, 10) || 0 });
      }
    }
  }
  return out;
}

/**
 * The HTML of the cumulative report. Spoke-only lists produce exactly the old report. Nipples add a second block, after the spokes, with their own sentence and units.
 * Nipple line: "<variant>  SKU  Current Quantity: 64 nipples (Alert Threshold: 96 nipples)  Historical Sales Count: 1088"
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
        html += `<li><strong>${item.variantTitle}</strong><br>SKU: ${item.sku || 'N/A'}<br>Current Quantity: ${unit(item.quantity, item)} (Alert Threshold: ${unit(item.alertThreshold, item)})<br>Historical Sales Count: ${item.historicalCount}</li>`;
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

/** The SKUs the monitor remembers between orders. If the nipple read failed, the SKUs remembered for nipples are kept so a failed read neither clears them nor re-sends them later. */
function skusForMemory(items, previousSkus, nippleReadFailed) {
  const current = items.map((i) => i.sku);
  if (nippleReadFailed) for (const s of previousSkus || []) if (/^NIP-/i.test(String(s)) && !current.includes(s)) current.push(s);
  return current.sort();
}

module.exports = { spokeLowStock, nippleLowStock, buildReportHtml, skusForMemory, NIPPLE_UNIT };
