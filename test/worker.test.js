import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.js';

function environment() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0001_initial.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0002_buffer_posts.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0003_remove_x_oauth.sql', import.meta.url), 'utf8'));
  function prepare(sql, args = []) {
    return {
      bind(...values) { return prepare(sql, values); },
      async run() {
        const result = sqlite.prepare(sql).run(...args);
        return { success: true, meta: { changes: Number(result.changes) } };
      },
      async first() { return sqlite.prepare(sql).get(...args) || null; },
      async all() { return { results: sqlite.prepare(sql).all(...args) }; },
    };
  }
  const env = {
    DB: { prepare, async batch(statements) { return Promise.all(statements.map(statement => statement.run())); } },
    MASTODON_ORIGIN: 'https://mastodon.example',
    MASTODON_ACCOUNT_ID: '42', MASTODON_WEBHOOK_SECRET: 'webhook-test-secret',
    ADMIN_TOKEN: 'admin-test-secret', LONG_POST_MODE: 'thread',
    BUFFER_API_KEY: 'test-buffer-key', BUFFER_CHANNEL_ID: 'test-channel',
    BUFFER_ORGANIZATION_ID: 'test-organization',
    pending: [],
  };
  env.SYNC_QUEUE = { async send(body) { env.pending.push({ body, attempts: 1, ack() {}, retry() { this.retried = true; } }); } };
  return { env, sqlite };
}

function payload(overrides = {}) {
  return {
    event: 'status.created',
    object: { id: '123', account: { id: '42' }, visibility: 'public', content: '<p>示例文本</p>', media_attachments: [], ...overrides },
  };
}

async function request(env, data = payload()) {
  const body = JSON.stringify(data);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.MASTODON_WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  return new Request('https://worker.example/webhook', {
    method: 'POST', headers: { 'x-hub-signature': `sha256=${Buffer.from(signature).toString('hex')}` }, body,
  });
}

const context = { waitUntil(task) { task.catch(() => {}); } };

async function consume(env) {
  const messages = env.pending.splice(0);
  await worker.queue({ messages }, env);
  return messages;
}

async function deliver(env, data = payload()) {
  const response = await worker.fetch(await request(env, data), env, context);
  await consume(env);
  return response;
}

test('forged signature is rejected before database access', async t => {
  const { env, sqlite } = environment();
  t.after(() => sqlite.close());
  const response = await worker.fetch(new Request('https://worker.example/webhook', { method: 'POST', body: '{}' }), env, context);
  assert.equal(response.status, 401);
  assert.equal(sqlite.prepare('SELECT count(*) AS total FROM sync_jobs').get().total, 0);
});

test('private posts, replies, boosts and other accounts are skipped', async t => {
  const { env, sqlite } = environment();
  t.after(() => sqlite.close());
  for (const changes of [{ visibility: 'private' }, { visibility: 'direct' }, { visibility: 'unlisted' }, { in_reply_to_id: '12' }, { reblog: { id: '12' } }, { account: { id: '43' } }]) {
    const response = await worker.fetch(await request(env, payload(changes)), env, context);
    assert.deepEqual(await response.json(), { skipped: true });
  }
  assert.equal(sqlite.prepare('SELECT count(*) AS total FROM sync_jobs').get().total, 0);
});

test('a failed queue send leaves a durable job that the next webhook can enqueue', async t => {
  const { env, sqlite } = environment();
  t.after(() => sqlite.close());
  const send = env.SYNC_QUEUE.send;
  env.SYNC_QUEUE.send = async () => { throw new Error('queue unavailable'); };
  assert.equal((await worker.fetch(await request(env), env, context)).status, 503);
  assert.equal(sqlite.prepare('SELECT state FROM sync_jobs').get().state, 'queued');
  env.SYNC_QUEUE.send = send;
  assert.equal((await worker.fetch(await request(env), env, context)).status, 202);
  assert.equal(env.pending.length, 1);
});

test('concurrent duplicate deliveries create exactly one outgoing request', async t => {
  const { env, sqlite } = environment();
  t.after(() => sqlite.close());
  let posts = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    posts++;
    await new Promise(resolve => setTimeout(resolve, 15));
    return Response.json({ data: { createPost: { post: { id: 'buffer-post', status: 'sent' } } } });
  });
  const requests = await Promise.all(Array.from({ length: 8 }, () => request(env)));
  const responses = await Promise.all(requests.map(req => worker.fetch(req, env, context)));
  const messages = env.pending.splice(0);
  await Promise.all(messages.map(message => worker.queue({ messages: [message] }, env)));
  assert.equal(posts, 1);
  assert.ok(responses.every(response => [200, 202].includes(response.status)));
  assert.equal(sqlite.prepare('SELECT state FROM sync_jobs').get().state, 'sent');
  await worker.fetch(await request(env), env, context);
  assert.equal(posts, 1);
});

test('Buffer acceptance is persisted and the queue checks the same post until it is sent', async t => {
  const { env, sqlite } = environment();
  t.after(() => sqlite.close());
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer test-buffer-key');
    const body = JSON.parse(options.body);
    calls.push(body);
    if (url === 'https://uploads.buffer.com/uploads/url') {
      assert.equal(body.metadata.organizationId, 'test-organization');
      return Response.json({ id: 'buffer-image', status: 'ready' });
    }
    assert.equal(url, 'https://api.buffer.com');
    if (body.query.includes('createPost')) {
      assert.deepEqual(body.variables.input, {
        channelId: 'test-channel', schedulingType: 'automatic', mode: 'shareNow', text: '示例文本',
        assets: [{ image: { id: 'buffer-image', metadata: { altText: '骑车' } } }],
      });
      return Response.json({ data: { createPost: { post: { id: 'buffer-post', status: 'scheduled' } } } });
    }
    assert.deepEqual(body.variables.input, { id: 'buffer-post' });
    return Response.json({ data: { post: { id: 'buffer-post', status: 'sent', externalLink: 'https://x.com/owner/status/98765' } } });
  });
  const data = payload({ media_attachments: [{ type: 'image', url: 'https://example.org/image.png', description: '骑车' }] });
  assert.equal((await worker.fetch(await request(env, data), env, context)).status, 202);
  const messages = await consume(env);
  assert.equal(messages[0].retried, true);
  const lookup = sqlite.prepare('SELECT state, buffer_post_id, buffer_status, x_ids FROM sync_jobs');
  assert.deepEqual({ ...lookup.get() }, { state: 'processing', buffer_post_id: 'buffer-post', buffer_status: 'scheduled', x_ids: '[]' });
  assert.equal((await worker.fetch(await request(env, data), env, context)).status, 200);
  await worker.queue({ messages }, env);
  assert.deepEqual({ ...lookup.get() }, { state: 'sent', buffer_post_id: 'buffer-post', buffer_status: 'sent', x_ids: '["98765"]' });
  await worker.queue({ messages }, env);
  assert.equal(calls.length, 3);
});

test('a timeout is recorded as uncertain and duplicate deliveries cannot republish', async t => {
  const { env, sqlite } = environment();
  t.after(() => sqlite.close());
  let posts = 0;
  t.mock.method(globalThis, 'fetch', async () => { posts++; throw new DOMException('timed out', 'TimeoutError'); });
  assert.equal((await deliver(env)).status, 202);
  assert.equal(sqlite.prepare('SELECT state FROM sync_jobs').get().state, 'uncertain');
  assert.equal((await worker.fetch(await request(env), env, context)).status, 200);
  assert.equal(posts, 1);
});

test('5xx is uncertain while a definite rejection can be retried', async t => {
  const { env, sqlite } = environment();
  t.after(() => sqlite.close());
  let code = 503;
  let posts = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    posts++;
    return code === 200 ? Response.json({ data: { createPost: { post: { id: 'buffer-post', status: 'sent' } } } }) : new Response('', { status: code });
  });
  await deliver(env);
  assert.equal(sqlite.prepare('SELECT state FROM sync_jobs WHERE status_id = ?').get('123').state, 'uncertain');
  code = 429;
  const rejected = await worker.fetch(await request(env, payload({ id: '124' })), env, context);
  assert.equal(rejected.status, 202);
  const messages = await consume(env);
  assert.equal(messages[0].retried, true);
  assert.equal(sqlite.prepare('SELECT state FROM sync_jobs WHERE status_id = ?').get('124').state, 'failed');
  code = 200;
  await worker.queue({ messages }, env);
  assert.equal(sqlite.prepare('SELECT state FROM sync_jobs WHERE status_id = ?').get('124').state, 'sent');
  assert.equal(posts, 3);
});

test('D1 failure after Buffer accepted a post never causes an automatic repost', async t => {
  const { env, sqlite } = environment();
  t.after(() => sqlite.close());
  let posts = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    posts++;
    sqlite.exec("CREATE TRIGGER broken_save BEFORE UPDATE ON sync_jobs BEGIN SELECT RAISE(FAIL, 'simulated database failure'); END");
    return Response.json({ data: { createPost: { post: { id: 'buffer-post', status: 'sent' } } } });
  });
  await deliver(env);
  assert.equal(sqlite.prepare('SELECT state FROM sync_jobs').get().state, 'processing');
  sqlite.exec('DROP TRIGGER broken_save');
  await worker.fetch(await request(env), env, context);
  assert.equal(posts, 1);
});

test('a previously published partial thread keeps its X IDs and requires manual handling', async t => {
  const { env, sqlite } = environment();
  t.after(() => sqlite.close());
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected publish'); });
  await worker.fetch(await request(env), env, context);
  sqlite.prepare('UPDATE sync_jobs SET x_ids = ?').run('["old-x-id"]');
  await consume(env);
  const row = sqlite.prepare('SELECT state, x_ids, error FROM sync_jobs').get();
  assert.equal(outbound.mock.callCount(), 0);
  assert.equal(row.state, 'failed');
  assert.deepEqual(JSON.parse(row.x_ids), ['old-x-id']);
  assert.match(row.error, /manual handling/);
});

test('manual retries cannot release an uncertain job and admin responses never include credentials', async t => {
  const { env, sqlite } = environment();
  t.after(() => sqlite.close());
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('timeout'); });
  await deliver(env);
  const headers = { Authorization: `Bearer ${env.ADMIN_TOKEN}` };
  const retry = await worker.fetch(new Request('https://worker.example/admin/retry/123', { method: 'POST', headers }), env, context);
  assert.equal(retry.status, 409);
  const unauthorized = await worker.fetch(new Request('https://worker.example/admin/jobs'), env, context);
  assert.equal(unauthorized.status, 401);
  const response = await worker.fetch(new Request('https://worker.example/admin/jobs', { headers }), env, context);
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.ok(text.includes('uncertain'));
  assert.ok(!text.includes(env.ADMIN_TOKEN));
  assert.ok(!text.includes(env.BUFFER_API_KEY));
});
