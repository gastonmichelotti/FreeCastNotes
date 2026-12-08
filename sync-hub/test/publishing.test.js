import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildServer } from '../src/server.js';
import { parseNoteFrontmatter } from '../src/note-frontmatter.js';

const H = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function setup(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'freecast-publish-'));
  const app = await buildServer({
    config: {
      serviceName: 'freecast-sync-hub', version: '0.1.0', host: '127.0.0.1', port: 0,
      token: 'test-token', hmacSecret: '', dataRoot: temp,
      workspacesRoot: path.join(temp, 'workspaces'), sqlitePath: path.join(temp, 'state.sqlite'),
      bodyLimitBytes: 10 * 1024 * 1024,
    },
  });
  t.after(async () => { await app.close(); fs.rmSync(temp, { recursive: true, force: true }); });
  return app;
}

function noteBuf(meta, body) {
  return Buffer.from(['---', 'id: 22222222-2222-4222-8222-222222222222',
    'created_at: 2026-02-24T00:00:00.000Z', 'updated_at: 2026-02-24T00:00:00.000Z',
    ...meta, '---', '', body].join('\n'));
}

async function push(app, buf, mtimeMs = Date.now() - 10_000) {
  const res = await app.inject({
    method: 'POST', url: '/sync/push', headers: H,
    payload: { workspaceId: 'w', deviceId: 'mac', deletes: [], files: [{
      path: 'note.md', sha256: sha256Hex(buf), size: buf.length, mtimeMs,
      encoding: 'base64', contentBase64: buf.toString('base64'),
    }] },
  });
  assert.equal(res.statusCode, 200);
  return res.json();
}

async function pullNote(app) {
  const res = await app.inject({ method: 'POST', url: '/sync/pull', headers: H,
    payload: { workspaceId: 'w', deviceId: 'mac', paths: ['note.md'] } });
  return Buffer.from(res.json().files[0].contentBase64, 'base64').toString('utf8');
}

test('publishing writes published_slug on its own frontmatter line', async (t) => {
  const app = await setup(t);
  await push(app, noteBuf(['visibility: public', 'edit_permission: true'], '# Hola mundo\n'));
  const text = await pullNote(app);
  const parsed = parseNoteFrontmatter(text);
  assert.equal(parsed.parseError, null);
  assert.equal(parsed.meta.edit_permission, true);
  assert.equal(parsed.meta.published_slug, 'hola-mundo');
});

test('GET /api/notes lists public notes', async (t) => {
  const app = await setup(t);
  await push(app, noteBuf(['visibility: public'], '# Lista\n'));
  const res = await app.inject({ method: 'GET', url: '/api/notes' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().map((n) => n.slug), ['lista']);
});

test('public HTML page strips scripts, event handlers and javascript: links', async (t) => {
  const app = await setup(t);
  const body = [
    '# Xss', '', 'Texto **ok** y [link](https://example.com)', '',
    '- [x] tarea', '',
    '<img src=x onerror="alert(1)">', '', '<script>alert(2)</script>', '',
    '[mal](javascript:alert(3))', '', '<a href="javascript:alert(4)">x</a>', '',
    '<iframe src="https://evil.example"></iframe>', '',
  ].join('\n');
  await push(app, noteBuf(['visibility: public'], body));
  const res = await app.inject({ method: 'GET', url: '/xss' });
  assert.equal(res.statusCode, 200);
  const html = res.body;
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /onerror/i);
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /<iframe/i);
  assert.match(html, /<strong>ok<\/strong>/);
  assert.match(html, /href="https:\/\/example.com"/);
  assert.match(html, /<input[^>]*type="checkbox"/);
});

test('web edit is written back to the vault file and revoke returns 404', async (t) => {
  const app = await setup(t);
  await push(app, noteBuf(['visibility: unlisted', 'edit_permission: true'], '# Editable\n'));
  const put = await app.inject({ method: 'PUT', url: '/api/notes/editable',
    headers: { 'content-type': 'application/json' }, payload: { content: '# Editable\n\nDesde la **web**\n' } });
  assert.equal(put.statusCode, 200);
  const text = await pullNote(app);
  assert.match(text, /published_slug: editable/);
  assert.match(text, /Desde la \*\*web\*\*/);

  const revoked = noteBuf(['visibility: private', 'published_slug: editable'], '# Editable\n');
  await push(app, revoked, Date.now() + 5_000);
  for (const url of ['/editable', '/editable.md', '/api/notes/editable']) {
    assert.equal((await app.inject({ method: 'GET', url })).statusCode, 404, url);
  }
});
