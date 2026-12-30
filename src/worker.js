import { statusText, splitText } from './content.js';
import { bufferImages, createBufferPost, getBufferPost } from './buffer.js';

const encoder = new TextEncoder();

async function limitedBytes(stream, max) {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > max) {
        await reader.cancel();
        throw new Error('Request or image exceeds the size limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export async function verifyWebhook(bytes, header, secret) {
  if (!secret || !/^sha256=[a-f0-9]{64}$/i.test(header || '')) return false;
  const signature = Uint8Array.from(header.slice(7).match(/../g), hex => parseInt(hex, 16));
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify('HMAC', key, signature, bytes);
}

function eligible(payload, env) {
  const status = payload.object;
  return payload.event === 'status.created'
    && typeof status?.id === 'string'
    && /^\d+$/.test(status.id)
    && status.account?.id === env.MASTODON_ACCOUNT_ID
    && status.visibility === 'public'
    && !status.reblog
    && !status.in_reply_to_id;
}

async function enqueueJob(env, payload) {
  const instance = new URL(env.MASTODON_ORIGIN).origin;
  const statusId = payload.object.id;
  const owner = crypto.randomUUID();
  const inserted = await env.DB.prepare(`
    INSERT INTO sync_jobs (instance, status_id, state, owner, payload)
    VALUES (?, ?, 'queued', ?, ?) ON CONFLICT DO NOTHING
  `).bind(instance, statusId, owner, JSON.stringify(payload)).run();
  const job = inserted.meta.changes === 1 ? { state: 'queued' } : await env.DB.prepare(
    'SELECT state FROM sync_jobs WHERE instance = ? AND status_id = ?'
  ).bind(instance, statusId).first();
  if (job?.state !== 'queued') return false;
  await env.SYNC_QUEUE.send({ instance, status_id: statusId });
  return true;
}

async function saveBufferPost(env, job, post) {
  const sent = post.status === 'sent';
  const pending = ['scheduled', 'sending'].includes(post.status);
  const state = sent ? 'sent' : pending ? 'processing' : 'uncertain';
  const xId = /^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/[^?#]+\/status\/(\d+)(?:[/?#]|$)/.exec(post.externalLink)?.[1];
  const ids = xId ? [xId] : [];
  const error = state === 'uncertain' ? 'Check the publishing result in Buffer before retrying' : null;
  await env.DB.prepare(`
    UPDATE sync_jobs SET state = ?, x_ids = ?, error = ?, buffer_post_id = ?, buffer_status = ?, updated_at = unixepoch()
    WHERE instance = ? AND status_id = ? AND owner = ? AND state = 'processing'
  `).bind(state, JSON.stringify(ids), error, post.id, post.status ?? null, job.instance, job.status_id, job.owner).run();
  return { state, x_ids: ids, error };
}

export async function processJob(env, job) {
  const ids = JSON.parse(job.x_ids);
  let unconfirmedPost = false;
  try {
    const status = JSON.parse(job.payload).object;
    if ((status.media_attachments || []).some(media => media.type !== 'image')) {
      throw new Error('Videos and audio require manual handling; no new posts were published');
    }
    if (status.poll) throw new Error('Polls require manual handling; no new posts were published');
    const text = statusText(status);
    const parts = splitText(text);
    if (env.LONG_POST_MODE === 'hold' && parts.length > 1) throw new Error('Long post held for manual handling');
    if (!parts.length && status.media_attachments?.length) parts.push('');
    if (!parts.length) throw new Error('Post has no publishable content');
    if (ids.length) throw new Error('This thread already contains X posts and needs manual handling');
    if (!env.BUFFER_API_KEY || !env.BUFFER_CHANNEL_ID) throw new Error('Buffer key or X channel is not configured');
    if (status.sensitive) throw new Error('Buffer cannot preserve the sensitive media flag; publish this post manually');
    const assets = await bufferImages(env, status.media_attachments || []);
    unconfirmedPost = true;
    const { post, rejected } = await createBufferPost(env, parts, assets);
    if (rejected) {
      unconfirmedPost = false;
      throw new Error(rejected);
    }
    return await saveBufferPost(env, job, post);
  } catch (error) {
    const state = unconfirmedPost ? 'uncertain' : 'failed';
    const message = String(error.message || 'Synchronization failed').slice(0, 500);
    try {
      await env.DB.prepare(`
        UPDATE sync_jobs SET state = ?, error = ?, updated_at = unixepoch()
        WHERE instance = ? AND status_id = ? AND owner = ? AND state = 'processing'
      `).bind(state, message, job.instance, job.status_id, job.owner).run();
    } catch {
      console.error('Could not update sync_jobs; inspect processing records before retrying');
    }
    return { state, x_ids: ids, error: message };
  }
}

async function adminAuthorized(request, token) {
  if (!token) return false;
  const actual = await crypto.subtle.digest('SHA-256', encoder.encode(request.headers.get('authorization') || ''));
  const expected = await crypto.subtle.digest('SHA-256', encoder.encode(`Bearer ${token}`));
  return new Uint8Array(actual).every((byte, index) => byte === new Uint8Array(expected)[index]);
}

export default {
  async queue(batch, env) {
    for (const message of batch.messages) {
      try {
        const job = await env.DB.prepare(`
          UPDATE sync_jobs SET state = 'processing', owner = ?, error = NULL, updated_at = unixepoch()
          WHERE instance = ? AND status_id = ? AND state IN ('queued', 'failed') RETURNING *
        `).bind(crypto.randomUUID(), message.body.instance, message.body.status_id).first();
        const existing = job || await env.DB.prepare('SELECT * FROM sync_jobs WHERE instance = ? AND status_id = ?')
          .bind(message.body.instance, message.body.status_id).first();
        if (!existing) {
          message.retry({ delaySeconds: 60 });
          continue;
        }
        let result;
        if (job) result = await processJob(env, job);
        else if (existing.state === 'processing' && existing.buffer_post_id) {
          const post = await getBufferPost(env, existing.buffer_post_id);
          result = await saveBufferPost(env, existing, post);
        } else {
          message.ack();
          continue;
        }
        if (result.state === 'processing') message.retry({ delaySeconds: Math.min(10 * 2 ** (message.attempts - 1), 120) });
        else if (result.state === 'failed') message.retry({ delaySeconds: Math.min(60 * 2 ** (message.attempts - 1), 3600) });
        else message.ack();
      } catch {
        message.retry({ delaySeconds: 60 });
      }
    }
  },
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (url.pathname === '/health' && request.method === 'GET') return Response.json({ ok: true });

      if (url.pathname === '/webhook' && request.method === 'POST') {
        if (!env.MASTODON_WEBHOOK_SECRET || !env.MASTODON_ACCOUNT_ID || !env.MASTODON_ORIGIN) {
          return new Response('Webhook is not configured', { status: 503 });
        }
        if (Number(request.headers.get('content-length')) > 1024 * 1024) return new Response('Payload too large', { status: 413 });
        let bytes;
        try { bytes = await limitedBytes(request.body, 1024 * 1024); }
        catch { return new Response('Payload too large', { status: 413 }); }
        if (!await verifyWebhook(bytes, request.headers.get('x-hub-signature'), env.MASTODON_WEBHOOK_SECRET)) {
          return new Response('Invalid webhook signature', { status: 401 });
        }
        let payload;
        try { payload = JSON.parse(new TextDecoder().decode(bytes)); }
        catch { return new Response('Invalid JSON', { status: 400 }); }
        if (!payload || !eligible(payload, env)) return Response.json({ skipped: true });
        const queued = await enqueueJob(env, payload);
        return Response.json(queued ? { queued: true } : { duplicate: true }, { status: queued ? 202 : 200 });
      }

      if (url.pathname.startsWith('/admin/')) {
        if (!await adminAuthorized(request, env.ADMIN_TOKEN)) return new Response('Unauthorized', { status: 401 });
        if (url.pathname === '/admin/jobs' && request.method === 'GET') {
          const { results } = await env.DB.prepare(`
            SELECT instance, status_id, state, x_ids, buffer_post_id, buffer_status, error, created_at, updated_at
            FROM sync_jobs ORDER BY updated_at DESC LIMIT 50
          `).all();
          return Response.json(results);
        }
        const retry = /^\/admin\/retry\/(\d+)$/.exec(url.pathname);
        if (retry && request.method === 'POST') {
          const instance = new URL(env.MASTODON_ORIGIN).origin;
          const job = await env.DB.prepare(`
            UPDATE sync_jobs SET state = 'queued', owner = ?, error = NULL, updated_at = unixepoch()
            WHERE instance = ? AND status_id = ? AND state IN ('failed', 'queued') RETURNING *
          `).bind(crypto.randomUUID(), instance, retry[1]).first() || await env.DB.prepare(`
            SELECT status_id FROM sync_jobs WHERE instance = ? AND status_id = ? AND state = 'processing' AND buffer_post_id IS NOT NULL
          `).bind(instance, retry[1]).first();
          if (!job) return new Response('Only failed/queued jobs and pending Buffer status checks may be retried', { status: 409 });
          await env.SYNC_QUEUE.send({ instance, status_id: job.status_id });
          return Response.json({ queued: true }, { status: 202 });
        }
      }
      return new Response('Not found', { status: 404 });
    } catch {
      console.error('Worker request failed; check configuration and database availability');
      return new Response('Request failed; inspect configuration and synchronization records', { status: 503 });
    }
  },
};
