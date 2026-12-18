// NOTIFY-AUTOREPLY (Dec 18): an automatic reply to the customer when they click "Notify Me When Available" on a rim or a hub that can be ordered today.
// Almost all rims and hubs are special order (sold out on the shelf, continue selling at 0 stock, Special Order button on the page), so the "back in stock" day rarely comes and the customer
// would hear nothing. This module only DECIDES and SENDS the reply; api/request-notification.js still sends the owner's email and queues the customer first, exactly as before.
// The phrase "2-3 weeks" in the approved text follows the product's own lead time (custom.lead_time_days), the same way the product page words it; with no usable value it stays "2-3 weeks".
// Pure, no package imports: the Shopify read, the Redis guard and the mail sender are passed in (so tests use fakes).
//
// The reply goes out only when ALL of these are true:
//   1. the product is a rim or a hub: the store's own product tag `component:rim` or `component:hub` (the same tags the builder uses; `component:hub-kit` is not a hub);
//   2. the clicked variant can be ordered today: inventory policy CONTINUE (the page shows the Special Order button). Policy DENY (the Vendor Watcher sets it when a maker no longer
//      offers the item) gets no reply, because the text would be wrong;
//   3. the same customer email has not had this reply for the same product in the last 24 hours (one Redis key with an expiry, set when the reply is about to go out);
//   4. the email address looks valid.
// The product name and the product handle come from Shopify, not from the request, so this public endpoint cannot be used to send chosen text or a chosen link to an address.
import { createHash } from 'node:crypto';

export const AUTOREPLY_FROM = 'LoamLabs Support <notify@loamlabsusa.com>'; // the same sender name the "back in stock" email uses
export const AUTOREPLY_REPLY_TO = 'info@loamlabsusa.com';
export const BUILDER_URL = 'https://loamlabsusa.com/pages/custom-wheel-builder';
export const GUARD_SECONDS = 24 * 60 * 60;
export const SHOP_ORIGINS = ['https://loamlabsusa.com', 'https://www.loamlabsusa.com'];

const COMPONENT_TAGS = ['component:rim', 'component:hub'];

/** A deliberately plain check: one address, no spaces, commas, angle brackets or line breaks, something@something.something, at most 254 characters. */
export function looksLikeEmail(v) {
  if (typeof v !== 'string') return false;
  const e = v.trim();
  return e.length <= 254 && /^[^\s@,;<>"'()\\]+@[^\s@,;<>"'()\\]+\.[^\s@,;<>"'()\\]{2,}$/.test(e) && !/\.\./.test(e);
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * The lead time phrase, worked out exactly the way the product page does it (snippets/buy-buttons.liquid, the line "Special orders for this item typically ship within ..."):
 * the product metafield custom.lead_time_days (a whole number of BUSINESS days, set per product) is turned into weeks of 5 days, rounded up: one week or less is "5-7 business days",
 * otherwise "<weeks>-<weeks + 1> weeks". Missing, blank, zero, negative or not a number keeps the approved "2-3 weeks", which is also what the page shows then.
 * (If the page's rule changes, change it here too.)
 */
export const DEFAULT_LEAD_TIME = '2-3 weeks';
export function leadTimePhrase(value) {
  const text = String(value == null ? '' : value).trim();
  if (!/^\d+(\.\d+)?$/.test(text)) return DEFAULT_LEAD_TIME;
  const days = Number(text);
  if (!(days > 0)) return DEFAULT_LEAD_TIME;
  const weeks = Math.ceil(days / 5);
  return weeks <= 1 ? '5-7 business days' : `${weeks}-${weeks + 1} weeks`;
}

/** The reply, exactly as approved. `name` and `link` are filled in; nothing else is added. */
export function buildReply({ name, link, leadTime }) {
  const subject = `About your request for ${name}`;
  const p1 = `Thanks for your interest in ${name}. We don't keep most rims and hubs on the shelf. We order them from the maker when you place your order, so you don't need to wait for it to come back in stock. You can order it now with the Special Order button on the product page: `;
  const p2a = `Special orders typically ship within ${leadTimePhrase(leadTime)}, and we'll let you know if it needs longer. If it does show up in stock, we'll email you again. If you'd like it built into a wheel, our Custom Wheel Builder can do that too: `;
  const p3 = 'Reply to this email with any questions.';
  const text = `${p1}${link}\n${p2a}${BUILDER_URL}\n${p3}\nLoamLabs`;
  const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #333; }
          .container { max-width: 600px; margin: auto; padding: 20px; border: 1px solid #eee; border-radius: 8px; }
        </style>
      </head>
      <body>
        <div class="container">
          <p>${esc(p1)}<a href="${esc(link)}">${esc(link)}</a></p>
          <p>${esc(p2a)}<a href="${BUILDER_URL}">${BUILDER_URL}</a></p>
          <p>${p3}</p>
          <p>LoamLabs</p>
        </div>
      </body>
      </html>
    `;
  return { subject, text, html };
}

/**
 * The link in the reply: the same URL the owner's email carries (the one the page sent) when it is a product page of this shop for this product, otherwise the product page rebuilt
 * from the handle Shopify returned. Never an address from the request that points anywhere else.
 */
export function productLink({ requestedUrl, handle, variantId }) {
  const fallback = `${SHOP_ORIGINS[0]}/products/${handle}?variant=${variantId}`;
  try {
    const u = new URL(String(requestedUrl));
    if (!SHOP_ORIGINS.includes(u.origin)) return fallback;
    if (u.pathname.replace(/\/+$/, '') !== `/products/${handle}`) return fallback;
    return String(requestedUrl);
  } catch (e) { return fallback; }
}

/** Why a click gets no reply, or null when it gets one. `node` is the Shopify variant (inventoryPolicy, product { title, handle, tags }). */
export function skipReason(node) {
  if (!node || !node.product) return 'variant not found';
  const tags = Array.isArray(node.product.tags) ? node.product.tags.map((t) => String(t).toLowerCase()) : [];
  if (!COMPONENT_TAGS.some((t) => tags.includes(t))) return 'not a rim or a hub';
  if (String(node.inventoryPolicy || '').toUpperCase() !== 'CONTINUE') return 'variant cannot be ordered (policy is not continue)';
  if (!node.product.title || !node.product.handle) return 'product name or handle missing';
  return null;
}

export const VARIANT_QUERY = `query notifyVariant($id: ID!) { node(id: $id) { ... on ProductVariant { id inventoryPolicy product { title handle tags leadTime: metafield(namespace: "custom", key: "lead_time_days") { value } } } } }`; // the lead time rides on the same single read

/** The guard key: email and product, hashed so no address is stored in a key name. */
export const guardKey = (email, handle) => 'notify_autoreply:' + createHash('sha256').update(`${String(email).trim().toLowerCase()}|${handle}`).digest('hex').slice(0, 40);

/**
 * Sends the reply when every condition holds. Never throws: every problem is returned as { sent: false, reason } and logged by the caller.
 * deps: { gql(query, variables) -> { data }, redis: { set(key, value, opts), del(key) }, send(message) -> Promise, log(text) }
 * Database use per click: ONE Shopify read, at most ONE small Redis write (SET with NX and an expiry, which is also the check), no Redis read, no polling.
 */
export async function maybeSendAutoReply({ email, variantId, productUrl }, deps) {
  const log = deps.log || (() => {});
  try {
    if (!looksLikeEmail(email)) return done(log, variantId, false, 'invalid email');
    const idDigits = String(variantId == null ? '' : variantId).trim();
    if (!/^\d{1,20}$/.test(idDigits)) return done(log, variantId, false, 'variant id is not a number');
    const res = await deps.gql(VARIANT_QUERY, { id: `gid://shopify/ProductVariant/${idDigits}` });
    const node = res && res.data && res.data.node;
    const why = skipReason(node);
    if (why) return done(log, idDigits, false, why);
    const key = guardKey(email, node.product.handle);
    const first = await deps.redis.set(key, '1', { nx: true, ex: GUARD_SECONDS });
    if (!first) return done(log, idDigits, false, 'already replied in the last 24 hours');
    const { subject, html, text } = buildReply({ name: node.product.title, leadTime: node.product.leadTime && node.product.leadTime.value, link: productLink({ requestedUrl: productUrl, handle: node.product.handle, variantId: idDigits }) });
    try {
      await deps.send({ from: AUTOREPLY_FROM, to: email.trim(), reply_to: AUTOREPLY_REPLY_TO, subject, html, text });
    } catch (e) {
      try { await deps.redis.del(key); } catch (e2) { /* the guard simply expires */ }
      return done(log, idDigits, false, `mail sender failed: ${e && e.message ? e.message : e}`);
    }
    return done(log, idDigits, true, 'reply sent');
  } catch (e) {
    return done(log, variantId, false, `error: ${e && e.message ? e.message : e}`);
  }
}

function done(log, variantId, sent, reason) {
  log(`NOTIFY-AUTOREPLY: variant ${variantId}: ${sent ? 'sent' : 'no reply'} (${reason})`);
  return { sent, reason };
}
