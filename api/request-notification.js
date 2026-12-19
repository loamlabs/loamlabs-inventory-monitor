import { maybeSendAutoReply } from '../lib/notify-autoreply.js';

// The handler is built from its parts (Redis, mail sender, Shopify read) so tests can hand it fakes. The code between "1." and "2." and the queue write are exactly what ran before.
export function createHandler(deps) {
  const { redis, resend } = deps;
  return async function handler(req, res) {
  // Allow CORS from your Shopify store
  res.setHeader('Access-Control-Allow-Origin', 'https://loamlabsusa.com');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  const { email, variantId, productTitle, variantTitle, productUrl } = req.body;

  if (!email || !variantId || !productTitle || !variantTitle || !productUrl) {
    return res.status(400).json({ success: false, error: 'Missing required fields.' });
  }

  try {
    // 1. Send immediate notification to the owner
    await resend.emails.send({
      from: 'LoamLabs Notifier <notify@loamlabsusa.com>',
      to: deps.ownerEmail(),
      subject: `📈 Stock Request: ${productTitle}`,
      html: `
        <p>A customer has requested to be notified about an out-of-stock item.</p>
        <ul>
          <li><strong>Customer Email:</strong> ${email}</li>
          <li><strong>Product:</strong> ${productTitle}</li>
          <li><strong>Variant:</strong> ${variantTitle}</li>
          <li><strong>Variant ID:</strong> ${variantId}</li>
          <li><strong>URL:</strong> <a href="${productUrl}">${productUrl}</a></li>
        </ul>
      `,
    });

    // 2. Store the customer's request in Redis
    const redisKey = `stock_notification_requests:${variantId}`;
    await redis.lpush(redisKey, email);

    // 3. NOTIFY-AUTOREPLY: the automatic reply to the customer (rims and hubs that can be ordered today). Its own try and catch: whatever happens here, the owner's email is sent,
    // the customer is queued and the answer below is the same. A failure is one log line.
    try {
      await maybeSendAutoReply({ email, variantId, productUrl }, { gql: deps.gql, redis, send: (m) => resend.emails.send(m), log: (t) => console.log(t) });
    } catch (autoReplyError) {
      console.error('NOTIFY-AUTOREPLY: skipped after an error:', autoReplyError && autoReplyError.message ? autoReplyError.message : autoReplyError);
    }

    return res.status(200).json({ success: true, message: 'Notification request saved.' });
  } catch (error) {
    console.error('Error in /api/request-notification:', error);
    return res.status(500).json({ success: false, error: 'Internal Server Error' });
  }
  };
}

// The real parts, built on the first request (the same Upstash Redis, Resend and Shopify Admin settings the other functions of this project already use).
async function buildRealDeps() {
  const { Redis } = await import('@upstash/redis');
  const { Resend } = await import('resend');
  const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
  const resend = new Resend(process.env.RESEND_API_KEY);
  const gql = async (query, variables) => {
    const domain = process.env.SHOPIFY_STORE_DOMAIN || 'loamlabs.myshopify.com';
    const response = await fetch(`https://${domain}/admin/api/2024-04/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': process.env.SHOPIFY_ADMIN_API_TOKEN },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(5000), // the reply is an extra: it never holds the customer's answer for long
    });
    const json = await response.json();
    if (json.errors) throw new Error('Shopify read failed');
    return json;
  };
  return { redis, resend, gql, ownerEmail: () => process.env.OWNER_NOTIFICATION_EMAIL };
}

let handlerPromise = null;
export default async function handler(req, res) {
  handlerPromise = handlerPromise || buildRealDeps().then(createHandler).catch((e) => { handlerPromise = null; throw e; });
  return (await handlerPromise)(req, res);
}
