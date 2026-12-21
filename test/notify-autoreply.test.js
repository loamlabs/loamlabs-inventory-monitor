// NOTIFY-AUTOREPLY: the automatic reply when a customer clicks "Notify Me When Available" on a rim or a hub that can be ordered today.
// Run with: npm test   (no network, no installed packages needed: Shopify, Redis and Resend are fakes; no real email, no store write, no database write)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../api/request-notification.js';
import { looksLikeEmail, leadTimePhrase, DEFAULT_LEAD_TIME, VARIANT_QUERY, buildReply, productLink, skipReason, guardKey, BUILDER_URL, GUARD_SECONDS, AUTOREPLY_FROM, AUTOREPLY_REPLY_TO } from '../lib/notify-autoreply.js';

const gid = (n) => `gid://shopify/ProductVariant/${n}`;
// the store's variants as Shopify returns them
const STORE = {
  1001: { id: gid(1001), inventoryPolicy: 'CONTINUE', product: { title: 'DT Swiss XM 481 Alloy Rim (All Mountain)', handle: 'dt-swiss-xm-481', tags: ['component:rim', 'style:mtb'] } },
  1002: { id: gid(1002), inventoryPolicy: 'CONTINUE', product: { title: 'Hope Pro5 Rear Hub - 6-Bolt', handle: 'hope-pro5-rear-hub-6-bolt', tags: ['component:hub', 'rearhub'] } },
  1003: { id: gid(1003), inventoryPolicy: 'CONTINUE', product: { title: 'Sapim Race Spokes- J-Bend', handle: 'sapim-race-j-bend', tags: ['component:spoke'] } },
  1004: { id: gid(1004), inventoryPolicy: 'DENY', product: { title: 'Retired Rim', handle: 'retired-rim', tags: ['component:rim'] } },
  1005: { id: gid(1005), inventoryPolicy: 'CONTINUE', product: { title: 'Hope Hub Conversion Kit', handle: 'hope-kit', tags: ['component:hub-kit'] } },
  1006: { id: gid(1006), inventoryPolicy: 'CONTINUE', product: { title: 'Tire <b>One</b> & Co Rim', handle: 'tire-one', tags: ['Component:Rim'] } },
  // products with a lead time of their own (custom.lead_time_days, the product's metafield, a whole number of business days)
  1010: { id: gid(1010), inventoryPolicy: 'CONTINUE', product: { title: 'Short Lead Rim', handle: 'short-lead', tags: ['component:rim'], leadTime: { value: '5' } } },
  1011: { id: gid(1011), inventoryPolicy: 'CONTINUE', product: { title: 'Long Lead Hub', handle: 'long-lead', tags: ['component:hub'], leadTime: { value: '30' } } },
  1012: { id: gid(1012), inventoryPolicy: 'CONTINUE', product: { title: 'Zero Lead Rim', handle: 'zero-lead', tags: ['component:rim'], leadTime: { value: '0' } } },
  1013: { id: gid(1013), inventoryPolicy: 'CONTINUE', product: { title: 'Text Lead Rim', handle: 'text-lead', tags: ['component:rim'], leadTime: { value: 'soon' } } },
  1014: { id: gid(1014), inventoryPolicy: 'CONTINUE', product: { title: 'Ten Day Rim', handle: 'ten-day', tags: ['component:rim'], leadTime: { value: '10' } } },
  1015: { id: gid(1015), inventoryPolicy: 'CONTINUE', product: { title: 'Empty Lead Rim', handle: 'empty-lead', tags: ['component:rim'], leadTime: { value: '' } } },
  1016: { id: gid(1016), inventoryPolicy: 'CONTINUE', product: { title: 'Null Lead Rim', handle: 'null-lead', tags: ['component:rim'], leadTime: null } },
  1007: { id: gid(1007), inventoryPolicy: 'CONTINUE', product: { title: 'Plain Product', handle: 'plain', tags: [] } },
};
function world({ failCustomerSend = false, failGql = false, failRedisSet = false, failOwner = false } = {}) {
  const w = { sent: [], queue: [], guards: new Map(), setCalls: [], delCalls: [], gqlCalls: [], logs: [], redisReads: 0 };
  const redis = {
    lpush: async (k, v) => { w.queue.push([k, v]); },
    set: async (k, v, opts) => { w.setCalls.push([k, v, opts]); if (failRedisSet) throw new Error('redis down'); if (opts && opts.nx && w.guards.has(k)) return null; w.guards.set(k, v); return 'OK'; },
    del: async (k) => { w.delCalls.push(k); w.guards.delete(k); },
    lrange: async () => { w.redisReads++; return []; }, get: async () => { w.redisReads++; return null; },
  };
  const resend = { emails: { send: async (m) => { if (failOwner && /Stock Request/.test(m.subject)) throw new Error('owner mail down'); if (failCustomerSend && !/Stock Request/.test(m.subject)) throw new Error('mail path down'); w.sent.push(m); return { id: 'x' }; } } };
  const gql = async (q, vars) => { w.gqlCalls.push([q, vars]); if (failGql) throw new Error('shopify down'); const n = vars.id.split('/').pop(); return { data: { node: STORE[n] || null } }; };
  const origLog = console.log, origErr = console.error; console.log = (t) => w.logs.push(String(t)); console.error = (...a) => w.logs.push(a.map(String).join(' '));
  w.restore = () => { console.log = origLog; console.error = origErr; };
  w.handler = createHandler({ redis, resend, gql, ownerEmail: () => 'owner@example.invalid' });
  return w;
}
const res = () => { const r = { code: null, body: null, headers: {} }; r.setHeader = (k, v) => { r.headers[k] = v; }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.end = () => r; return r; };
async function click(w, { email = 'customer@example.com', variantId = '1001', productTitle, variantTitle = 'Black / 28h', productUrl } = {}) {
  const sample = STORE[variantId]; const r = res();
  await w.handler({ method: 'POST', body: { email, variantId, productTitle: productTitle ?? (sample && sample.product.title) ?? 'x', variantTitle, productUrl: productUrl ?? `https://loamlabsusa.com/products/${sample ? sample.product.handle : 'x'}?variant=${variantId}` } }, r);
  return r;
}
const owner = (w) => w.sent.filter((m) => /Stock Request/.test(m.subject));
const customer = (w) => w.sent.filter((m) => !/Stock Request/.test(m.subject));

test('rim that can be ordered: the owner is emailed, the customer is queued, and the customer gets the reply (exact text, links, sender, Reply-To)', async () => {
  const w = world();
  try {
    const r = await click(w);
    assert.equal(r.code, 200); assert.deepEqual(r.body, { success: true, message: 'Notification request saved.' });
    assert.equal(owner(w).length, 1); assert.deepEqual(w.queue, [['stock_notification_requests:1001', 'customer@example.com']]);
    const [m] = customer(w); assert.equal(customer(w).length, 1);
    assert.equal(m.from, 'LoamLabs Support <notify@loamlabsusa.com>'); assert.equal(m.to, 'customer@example.com'); assert.equal(m.reply_to, 'info@loamlabsusa.com');
    assert.equal(m.subject, 'About your request for DT Swiss XM 481 Alloy Rim (All Mountain)');
    const link = 'https://loamlabsusa.com/products/dt-swiss-xm-481?variant=1001';
    assert.equal(m.text, `Thanks for your interest in DT Swiss XM 481 Alloy Rim (All Mountain). We don't keep most rims and hubs on the shelf. We order them from the maker when you place your order, so you don't need to wait for it to come back in stock. You can order it now with the Special Order button on the product page: ${link}\nSpecial orders typically ship within 2-3 weeks, and we'll let you know if it needs longer. If it does show up in stock, we'll email you again. If you'd like it built into a wheel, our Custom Wheel Builder can do that too: https://loamlabsusa.com/pages/custom-wheel-builder\nReply to this email with any questions.\nLoamLabs`);
    assert.ok(m.html.includes(`<a href="${link}">${link}</a>`)); assert.ok(m.html.includes('<a href="https://loamlabsusa.com/pages/custom-wheel-builder">https://loamlabsusa.com/pages/custom-wheel-builder</a>'));
    assert.ok(m.html.includes('Reply to this email with any questions.') && m.html.includes('<p>LoamLabs</p>'));
  } finally { w.restore(); }
});

test('hub that can be ordered gets the reply too', async () => {
  const w = world();
  try { await click(w, { variantId: '1002' }); assert.equal(customer(w).length, 1); assert.equal(customer(w)[0].subject, 'About your request for Hope Pro5 Rear Hub - 6-Bolt'); } finally { w.restore(); }
});

test('a spoke, a hub kit, an untagged product and an unknown variant get no reply; the owner email and the queue still happen', async () => {
  for (const variantId of ['1003', '1005', '1007', '9999']) {
    const w = world();
    try { const r = await click(w, { variantId, productTitle: 'Some item', productUrl: 'https://loamlabsusa.com/products/x' }); assert.equal(r.code, 200); assert.equal(customer(w).length, 0, variantId); assert.equal(owner(w).length, 1); assert.equal(w.queue.length, 1); assert.equal(w.setCalls.length, 0, 'no guard written when no reply is due'); } finally { w.restore(); }
  }
});

test('inventory policy deny (the Vendor Watcher sets it when a maker no longer offers an item): no reply, owner email and queue as today', async () => {
  const w = world();
  try { const r = await click(w, { variantId: '1004' }); assert.equal(r.code, 200); assert.equal(customer(w).length, 0); assert.equal(owner(w).length, 1); assert.equal(w.queue.length, 1); assert.ok(w.logs.some((l) => /no reply \(variant cannot be ordered/.test(l))); } finally { w.restore(); }
});

test('the 24-hour guard: a second click for the same product by the same address gets no second reply; another product, another address, or another case of the same address get one', async () => {
  const w = world();
  try {
    await click(w); await click(w); assert.equal(customer(w).length, 1, 'second click, same product');
    assert.equal(owner(w).length, 2, 'the owner still gets both requests'); assert.equal(w.queue.length, 2, 'both requests are queued');
    await click(w, { email: 'Customer@Example.com' }); assert.equal(customer(w).length, 1, 'same address in another case counts as the same');
    await click(w, { variantId: '1002' }); assert.equal(customer(w).length, 2, 'another product');
    await click(w, { email: 'other@example.com' }); assert.equal(customer(w).length, 3, 'another address');
    await click(w, { variantId: '1001', variantTitle: 'Silver / 32h' }); assert.equal(customer(w).length, 3, 'another variant of the same product, same address: still the same product');
    for (const [, v, opts] of w.setCalls) { assert.equal(v, '1'); assert.deepEqual(opts, { nx: true, ex: 86400 }); }
    assert.equal(GUARD_SECONDS, 86400);
    for (const k of w.guards.keys()) assert.equal(k.includes('example.com'), false, 'no address in a key name');
  } finally { w.restore(); }
});

test('invalid addresses get no reply (owner email and queue still as today)', async () => {
  for (const email of ['nope', 'a@b', 'two@example.com,three@example.com', 'bad space@example.com', 'x@y..com', 'a@b.c', '<x@example.com>', 'x@example.com\r\nBcc: z@example.com']) {
    const w = world();
    try { await click(w, { email }); assert.equal(customer(w).length, 0, email); assert.equal(owner(w).length, 1); assert.equal(w.queue.length, 1); } finally { w.restore(); }
  }
  assert.equal(looksLikeEmail('a.b+c@sub.example.co'), true); assert.equal(looksLikeEmail('  a@example.com '), true); assert.equal(looksLikeEmail(null), false);
});

test('the sender failing: the owner still has his email, the customer is still queued, the answer is the same success, the guard is released, one log line', async () => {
  const w = world({ failCustomerSend: true });
  try {
    const r = await click(w);
    assert.equal(r.code, 200); assert.deepEqual(r.body, { success: true, message: 'Notification request saved.' });
    assert.equal(owner(w).length, 1); assert.equal(w.queue.length, 1); assert.equal(customer(w).length, 0);
    assert.equal(w.delCalls.length, 1, 'the guard is removed so a later click can still get the reply'); assert.equal(w.guards.size, 0);
    assert.equal(w.logs.filter((l) => /NOTIFY-AUTOREPLY/.test(l)).length, 1); assert.ok(w.logs.some((l) => /mail sender failed/.test(l)));
  } finally { w.restore(); }
});

test('Shopify or Redis failing inside the reply step: the click still succeeds, the owner is emailed and the customer is queued', async () => {
  for (const opts of [{ failGql: true }, { failRedisSet: true }]) {
    const w = world(opts);
    try { const r = await click(w); assert.equal(r.code, 200); assert.equal(r.body.success, true); assert.equal(owner(w).length, 1); assert.equal(w.queue.length, 1); assert.equal(customer(w).length, 0); } finally { w.restore(); }
  }
});

test('the owner email failing is still a 500 and nothing else happens, exactly as before', async () => {
  const w = world({ failOwner: true });
  try { const r = await click(w); assert.equal(r.code, 500); assert.deepEqual(r.body, { success: false, error: 'Internal Server Error' }); assert.equal(w.queue.length, 0); assert.equal(customer(w).length, 0); assert.equal(w.gqlCalls.length, 0); } finally { w.restore(); }
});

test('the owner email and the queue are unchanged: subject, recipient, every field, the queue key', async () => {
  const w = world();
  try {
    await click(w, { productTitle: 'DT Swiss XM 481 Alloy Rim (All Mountain)', variantTitle: 'Black / 28h', productUrl: 'https://loamlabsusa.com/products/dt-swiss-xm-481?variant=1001' });
    const [o] = owner(w);
    assert.equal(o.from, 'LoamLabs Notifier <notify@loamlabsusa.com>'); assert.equal(o.to, 'owner@example.invalid'); assert.equal(o.subject, '📈 Stock Request: DT Swiss XM 481 Alloy Rim (All Mountain)');
    for (const piece of ['<strong>Customer Email:</strong> customer@example.com', '<strong>Product:</strong> DT Swiss XM 481 Alloy Rim (All Mountain)', '<strong>Variant:</strong> Black / 28h', '<strong>Variant ID:</strong> 1001', '<a href="https://loamlabsusa.com/products/dt-swiss-xm-481?variant=1001">']) assert.ok(o.html.includes(piece), piece);
    assert.equal(w.sent[0], o, 'the owner email goes first');
  } finally { w.restore(); }
});

test('validation and CORS as before: missing fields 400, GET 405, OPTIONS 200', async () => {
  const w = world();
  try {
    const r = res(); await w.handler({ method: 'POST', body: { email: 'a@example.com' } }, r); assert.equal(r.code, 400); assert.equal(w.sent.length, 0);
    const g = res(); await w.handler({ method: 'GET' }, g); assert.equal(g.code, 405);
    const o = res(); await w.handler({ method: 'OPTIONS' }, o); assert.equal(o.code, 200); assert.equal(o.headers['Access-Control-Allow-Origin'], 'https://loamlabsusa.com');
  } finally { w.restore(); }
});

test('the product name and the link come from Shopify, not from the request: a chosen name or a foreign link is not sent to the customer', async () => {
  const w = world();
  try {
    await click(w, { productTitle: 'CLICK HERE TO WIN', productUrl: 'https://evil.example.com/products/dt-swiss-xm-481' });
    const [m] = customer(w); assert.equal(m.subject, 'About your request for DT Swiss XM 481 Alloy Rim (All Mountain)');
    assert.equal(m.text.includes('evil'), false); assert.equal(m.text.includes('WIN'), false); assert.ok(m.text.includes('https://loamlabsusa.com/products/dt-swiss-xm-481?variant=1001'));
    assert.equal(productLink({ requestedUrl: 'https://loamlabsusa.com/products/other-product?variant=1', handle: 'dt-swiss-xm-481', variantId: '1001' }), 'https://loamlabsusa.com/products/dt-swiss-xm-481?variant=1001', 'a different product page of the shop is not used');
    assert.equal(productLink({ requestedUrl: 'https://loamlabsusa.com/products/dt-swiss-xm-481', handle: 'dt-swiss-xm-481', variantId: '1001' }), 'https://loamlabsusa.com/products/dt-swiss-xm-481', 'the page URL without a variant is kept as sent');
    assert.equal(productLink({ requestedUrl: 'https://www.loamlabsusa.com/products/dt-swiss-xm-481?variant=5', handle: 'dt-swiss-xm-481', variantId: '1001' }), 'https://www.loamlabsusa.com/products/dt-swiss-xm-481?variant=5');
    assert.equal(productLink({ requestedUrl: 'javascript:alert(1)', handle: 'h', variantId: '1' }), 'https://loamlabsusa.com/products/h?variant=1'); assert.equal(productLink({ requestedUrl: undefined, handle: 'h', variantId: '1' }), 'https://loamlabsusa.com/products/h?variant=1');
  } finally { w.restore(); }
});

test('the rim or hub signal is the store\'s own component tag (any case); the html version escapes the product name', async () => {
  const w = world();
  try {
    await click(w, { variantId: '1006' });
    const [m] = customer(w); assert.equal(customer(w).length, 1, 'tag Component:Rim counts');
    assert.equal(m.subject, 'About your request for Tire <b>One</b> & Co Rim', 'the subject is plain text'); assert.ok(m.html.includes('Tire &lt;b&gt;One&lt;/b&gt; &amp; Co Rim') && !m.html.includes('<b>One</b>'));
    assert.equal(skipReason({ inventoryPolicy: 'CONTINUE', product: { title: 't', handle: 'h', tags: ['component:rim'] } }), null);
    assert.equal(skipReason({ inventoryPolicy: 'continue', product: { title: 't', handle: 'h', tags: ['component:hub'] } }), null);
    assert.equal(skipReason({ inventoryPolicy: 'DENY', product: { title: 't', handle: 'h', tags: ['component:hub'] } }) !== null, true);
    assert.equal(skipReason({ inventoryPolicy: 'CONTINUE', product: { title: 't', handle: 'h', tags: ['component:wheel'] } }), 'not a rim or a hub');
  } finally { w.restore(); }
});

test('database use per click: one Shopify read, at most one Redis write (the guard), no Redis read, no extra call when no reply is due', async () => {
  const w = world();
  try {
    await click(w); assert.equal(w.gqlCalls.length, 1); assert.equal(w.setCalls.length, 1); assert.equal(w.redisReads, 0); assert.equal(w.delCalls.length, 0);
    await click(w); assert.equal(w.gqlCalls.length, 2, 'second click: one read'); assert.equal(w.setCalls.length, 2); assert.equal(w.redisReads, 0);
    const d = world(); try { await click(d, { variantId: '1004' }); assert.equal(d.gqlCalls.length, 1); assert.equal(d.setCalls.length, 0); } finally { d.restore(); }
    const bad = world(); try { await click(bad, { email: 'nope' }); assert.equal(bad.gqlCalls.length, 0, 'an invalid address is rejected before any read'); assert.equal(bad.setCalls.length, 0); } finally { bad.restore(); }
  } finally { w.restore(); }
});

test('buildReply and the constants: nothing added to the approved text (no prices, discount words or promises)', () => {
  const r = buildReply({ name: 'N', link: 'https://loamlabsusa.com/products/n' });
  assert.equal(r.subject, 'About your request for N');
  assert.equal(r.text.split('\n').length, 4);
  assert.equal(/[$%]|discount|free|best|guarantee|save|sale/i.test(r.text), false);
  assert.equal(BUILDER_URL, 'https://loamlabsusa.com/pages/custom-wheel-builder'); assert.equal(AUTOREPLY_REPLY_TO, 'info@loamlabsusa.com'); assert.ok(AUTOREPLY_FROM.endsWith('<notify@loamlabsusa.com>'));
  assert.equal(guardKey('A@B.com', 'h'), guardKey(' a@b.com ', 'h')); assert.notEqual(guardKey('a@b.com', 'h'), guardKey('a@b.com', 'g'));
});

// ---- NOTIFY-AUTOREPLY lead time: the phrase follows the product's own lead_time_days, worded the way the product page words it (snippets/buy-buttons.liquid) ----------------------------------
test('leadTimePhrase: the page\'s own rule (business days, weeks of 5 rounded up): 1 to 5 days is 5-7 business days, then N-(N+1) weeks', () => {
  const rows = [['1', '5-7 business days'], ['5', '5-7 business days'], ['6', '2-3 weeks'], ['10', '2-3 weeks'], ['11', '3-4 weeks'], ['15', '3-4 weeks'], ['20', '4-5 weeks'], ['30', '6-7 weeks'], ['31', '7-8 weeks'], ['60', '12-13 weeks'], [' 10 ', '2-3 weeks'], [10, '2-3 weeks'], [30, '6-7 weeks']];
  for (const [v, want] of rows) assert.equal(leadTimePhrase(v), want, String(v));
});

test('leadTimePhrase: missing, empty, zero, negative or not a number keeps the approved "2-3 weeks"', () => {
  for (const v of [undefined, null, '', '   ', '0', 0, '0.0', '-5', -5, 'soon', 'abc', '5 days', '5-10', '1e3', NaN, {}, [], true]) assert.equal(leadTimePhrase(v), DEFAULT_LEAD_TIME, JSON.stringify(v));
  assert.equal(DEFAULT_LEAD_TIME, '2-3 weeks');
});

test('a product with a short lead time: the sentence says 5-7 business days in the plain text AND the html, and nothing else of the approved text changes', async () => {
  const w = world();
  try {
    await click(w, { variantId: '1010' }); const [m] = customer(w); assert.equal(customer(w).length, 1);
    assert.ok(m.text.includes("Special orders typically ship within 5-7 business days, and we'll let you know if it needs longer."));
    assert.ok(m.html.includes("Special orders typically ship within 5-7 business days, and we'll let you know if it needs longer."));
    assert.equal(m.text.includes('2-3 weeks'), false); assert.equal(m.html.includes('2-3 weeks'), false);
    const base = buildReply({ name: 'Short Lead Rim', link: 'https://loamlabsusa.com/products/short-lead?variant=1010' });
    assert.equal(m.text, base.text.replace('2-3 weeks', '5-7 business days'), 'only the phrase differs');
    assert.equal(m.html, base.html.replace('2-3 weeks', '5-7 business days'));
    assert.equal(m.subject, 'About your request for Short Lead Rim');
  } finally { w.restore(); }
});

test('a long lead time (30 business days) says 6-7 weeks; 10 days says 2-3 weeks like the page', async () => {
  const w = world();
  try {
    await click(w, { variantId: '1011' }); assert.ok(customer(w)[0].text.includes('ship within 6-7 weeks, and')); assert.ok(customer(w)[0].html.includes('ship within 6-7 weeks, and'));
    await click(w, { variantId: '1014' }); assert.ok(customer(w)[1].text.includes('ship within 2-3 weeks, and'));
  } finally { w.restore(); }
});

test('missing, empty, zero, text and null lead times keep "2-3 weeks" exactly as approved (plain and html)', async () => {
  for (const variantId of ['1001', '1012', '1013', '1015', '1016']) {
    const w = world();
    try { await click(w, { variantId }); const [m] = customer(w); assert.equal(customer(w).length, 1, variantId); assert.ok(m.text.includes("Special orders typically ship within 2-3 weeks, and we'll let you know if it needs longer."), variantId); assert.ok(m.html.includes('ship within 2-3 weeks, and'), variantId); } finally { w.restore(); }
  }
});

test('the lead time rides on the same single Shopify read (no extra call), and the query asks for custom.lead_time_days on the product', async () => {
  const w = world();
  try { await click(w, { variantId: '1010' }); assert.equal(w.gqlCalls.length, 1); assert.equal(w.setCalls.length, 1); assert.equal(w.redisReads, 0); } finally { w.restore(); }
  assert.ok(/product \{[^}]*leadTime: metafield\(namespace: "custom", key: "lead_time_days"\) \{ value \}/.test(VARIANT_QUERY));
  assert.equal((VARIANT_QUERY.match(/node\(id/g) || []).length, 1);
});

test('the lead time wording adds nothing: no prices, discount words or promises (every phrase the rule can produce)', () => {
  for (const d of [1, 5, 6, 10, 30, 100]) { const t = buildReply({ name: 'N', link: 'https://loamlabsusa.com/products/n', leadTime: String(d) }).text; assert.equal(/[$%]|discount|free|best|guarantee|save|sale/i.test(t), false, String(d)); assert.equal(t.split('\n').length, 4); }
});

test('the html reads like a plain personal email: no container, max-width, background, border or style at all; still escapes the name, keeps both links and the closing LoamLabs', () => {
  const { html, text } = buildReply({ name: 'A <b>&"Hub"', link: 'https://loamlabsusa.com/products/x?variant=1', leadTime: '5' });
  assert.equal(/<style|style=|container|max-width|background|border|<table|<img|box-shadow|margin: ?auto/i.test(html), false);
  assert.equal(html.includes('<b>'), false); assert.ok(html.includes('A &lt;b&gt;&amp;'));
  assert.ok(html.includes('<a href="https://loamlabsusa.com/products/x?variant=1">')); assert.ok(html.includes('<a href="' + BUILDER_URL + '">'));
  assert.ok(html.includes('<p>LoamLabs</p>')); assert.ok(html.includes('5-7 business days'));
  assert.equal(text.endsWith('\nLoamLabs'), true);
});
