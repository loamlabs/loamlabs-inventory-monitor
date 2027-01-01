import test from 'node:test';
import assert from 'node:assert/strict';
import { sendItsBack } from '../lib/its-back-send.js';

const MSG = { from: 'x <notify@example.test>', subject: 's', html: '<p>h</p>', text: 't' };

function fakes({ batch = () => ({ data: {}, error: null }), one = () => ({ data: {}, error: null }), list }) {
  const queue = [...list], sends = [], logs = [];
  const redis = { lrem: async (key, count, v) => { for (let i = queue.length - 1; i >= 0; i--) if (queue[i] === v) queue.splice(i, 1); } };
  const resend = {
    batch: { send: async (m) => { sends.push(...m); return batch(m); } },
    emails: { send: async (m) => { sends.push(m); return one(m); } },
  };
  const run = () => sendItsBack({ redisKey: 'k', emails: list, message: MSG, redis, resend, log: (l) => logs.push(l), wait: async () => {} });
  return { queue, sends, logs, run };
}

test('each person gets a separate email with only their own address; duplicates get one', async () => {
  const f = fakes({ list: ['a@example.test', 'b@example.test', 'a@example.test'] });
  assert.deepEqual(await f.run(), { sent: 2, failed: 0 });
  assert.deepEqual(f.sends.map((m) => m.to), [['a@example.test'], ['b@example.test']]);
  assert.deepEqual(f.queue, []);
});

test('a refused send (returned error) keeps everyone on the list and logs no address', async () => {
  const f = fakes({ list: ['a@example.test', 'b@example.test'], batch: () => ({ data: null, error: { name: 'rate_limit_exceeded', message: 'slow down a@example.test' } }) });
  assert.deepEqual(await f.run(), { sent: 0, failed: 2 });
  assert.deepEqual(f.queue, ['a@example.test', 'b@example.test']);
  assert.equal(f.logs.join(' ').includes('@'), false);
});

test('a thrown send keeps everyone on the list', async () => {
  const f = fakes({ list: ['a@example.test'], batch: () => { throw new Error('network'); } });
  assert.deepEqual(await f.run(), { sent: 0, failed: 1 });
  assert.deepEqual(f.queue, ['a@example.test']);
});

test('one bad address does not block the others: they go one by one and only the bad one stays', async () => {
  const bad = { data: null, error: { name: 'validation_error', message: 'bad' } };
  const f = fakes({ list: ['a@example.test', 'nope', 'c@example.test'], batch: () => bad, one: (m) => (m.to[0] === 'nope' ? bad : { data: {}, error: null }) });
  assert.deepEqual(await f.run(), { sent: 2, failed: 1 });
  assert.deepEqual(f.queue, ['nope']);
});

test('more than 100 people go in chunks, and a failed chunk stays queued', async () => {
  const list = Array.from({ length: 150 }, (_, i) => `p${i}@example.test`);
  let n = 0;
  const f = fakes({ list, batch: () => (++n === 2 ? { error: { name: 'application_error' } } : { error: null }) });
  assert.deepEqual(await f.run(), { sent: 100, failed: 50 });
  assert.equal(n, 2);
  assert.equal(f.queue.length, 50);
});
