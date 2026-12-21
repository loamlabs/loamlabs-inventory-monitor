// The "It's Back" email body (sent when stock goes above 0 for someone on the Notify Me list). Plain paragraphs like the Notify Me reply: no style, card, picture or button.
// The subject, sender and recipients stay in api/handle-inventory-update.js. Same words as before, minus the "Stock is limited" line.
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function buildItsBack({ productTitle, variantTitle, productUrl }) {
  const html = `<!DOCTYPE html>
<html>
<body>
<p>Great News!</p>
<p>The item you requested a notification for is now back in stock.</p>
<p>${esc(productTitle)}<br>Variant: ${esc(variantTitle)}</p>
<p><a href="${esc(productUrl)}">View Product</a></p>
</body>
</html>`;
  const text = `Great news! The item you wanted, ${productTitle} (${variantTitle}), is back in stock. Shop now: ${productUrl}`;
  return { html, text };
}
