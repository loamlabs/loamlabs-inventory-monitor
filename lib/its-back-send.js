// ITS-BACK-SEND: sends the "It's Back" email to a waiting list, one email per person, so no one sees anyone else's address.
// An address leaves the list only after its own send was accepted; a refused or failed send stays queued and goes with the next stock update.
// Pure, no package imports: Redis and Resend are passed in (tests use fakes). No address is ever logged.
//   - Sends go through resend.batch.send (up to 100 separate emails per request), so a long list does not run into the per-second request limit.
//   - One bad address makes Resend refuse a whole batch (validation_error): that chunk is then sent one by one, so the others still get theirs.
//   - The Resend SDK does not throw when a send is refused: it returns { error }.
export const CHUNK = 100;
export const GAP_MS = 600;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function sendItsBack({ redisKey, emails, message, redis, resend, log = console.log, wait = sleep }) {
  const list = [...new Set(emails)];
  const out = { sent: 0, failed: 0 };
  const done = async (to) => { await redis.lrem(redisKey, 0, to); out.sent++; };

  const attempt = async (call) => {
    try { const r = await call(); return (r && r.error) || null; }
    catch (e) { return e || new Error('send failed'); }
  };
  const why = (e) => String((e && (e.name || e.message)) || 'unknown').replace(/[^\s@<>]+@[^\s@<>]+/g, '[email]').slice(0, 120);

  for (let i = 0; i < list.length; i += CHUNK) {
    if (i) await wait(GAP_MS);
    const chunk = list.slice(i, i + CHUNK);
    const error = await attempt(() => resend.batch.send(chunk.map((to) => ({ ...message, to: [to] }))));
    if (!error) {
      for (const to of chunk) await done(to);
      continue;
    }
    if (error.name !== 'validation_error') { // rate limit, outage, key problem: nothing was accepted, keep them all
      out.failed += chunk.length;
      log(`ITS-BACK: ${chunk.length} not sent, kept on the list (${why(error)})`);
      continue;
    }
    for (const to of chunk) {
      await wait(GAP_MS);
      const one = await attempt(() => resend.emails.send({ ...message, to: [to] }));
      if (one) { out.failed++; log(`ITS-BACK: 1 not sent, kept on the list (${why(one)})`); }
      else await done(to);
    }
  }
  return out;
}
