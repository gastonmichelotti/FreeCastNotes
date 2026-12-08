import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildServer } from '../src/server.js';

const WS = 'gato-main';

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function setup(t, extraConfig = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'freecast-agent-'));
  const app = await buildServer({
    config: {
      serviceName: 'freecast-sync-hub',
      version: '0.1.0',
      host: '127.0.0.1',
      port: 0,
      token: 'sync-token',
      hmacSecret: '',
      dataRoot: temp,
      workspacesRoot: path.join(temp, 'workspaces'),
      sqlitePath: path.join(temp, 'state.sqlite'),
      bodyLimitBytes: 10 * 1024 * 1024,
      ...extraConfig,
    },
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const writer = app.agentTokens.create({ name: 'claude', scope: 'write' }).token;
  const reader = app.agentTokens.create({ name: 'monitor', scope: 'read' }).token;
  return { app, temp, writer, reader };
}

async function pushNote(app, relPath, text, mtimeMs = Date.now(), deviceId = 'mac-1') {
  const buf = Buffer.from(text);
  const res = await app.inject({
    method: 'POST',
    url: '/sync/push',
    headers: { authorization: 'Bearer sync-token', 'content-type': 'application/json' },
    payload: {
      workspaceId: WS,
      deviceId,
      files: [{ path: relPath, sha256: sha256Hex(buf), size: buf.length, mtimeMs, encoding: 'base64', contentBase64: buf.toString('base64') }],
      deletes: [],
    },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().applied, [relPath]);
}

const NOTE_ID = '11111111-1111-4111-8111-111111111111';
const NOTE = [
  '---',
  `id: ${NOTE_ID}`,
  'created_at: 2026-02-24T00:00:00.000Z',
  'updated_at: 2026-02-24T00:00:00.000Z',
  'tags: [trabajo, ideas]',
  'pinned: true',
  'pin_order: 0',
  '---',
  '',
  '# Reunión de planificación',
  '',
  'Texto inicial con café.',
  '',
  '## Pendientes',
  '',
  '- uno',
  '',
  '## Notas',
  '',
  'algo',
  '',
].join('\n');

function api(app, token) {
  return async (method, url, payload) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}`, ...(payload ? { 'content-type': 'application/json' } : {}) },
      payload,
    });
    return { status: res.statusCode, body: res.json() };
  };
}

test('agent REST API: auth, list, search, read', async (t) => {
  const { app, writer, reader } = await setup(t);
  await pushNote(app, 'reunion-1111.md', NOTE);

  const none = await app.inject({ method: 'GET', url: '/api/v1/notes' });
  assert.equal(none.statusCode, 401);
  const syncTok = await app.inject({ method: 'GET', url: '/api/v1/notes', headers: { authorization: 'Bearer sync-token' } });
  assert.equal(syncTok.statusCode, 401, 'the sync token is not an agent token');

  const r = api(app, reader);
  const list = await r('GET', '/api/v1/notes');
  assert.equal(list.status, 200);
  assert.equal(list.body.workspace, WS, 'single workspace is picked automatically');
  assert.equal(list.body.total, 1);
  const n = list.body.notes[0];
  assert.equal(n.id, NOTE_ID);
  assert.equal(n.title, 'Reunión de planificación');
  assert.deepEqual(n.tags, ['trabajo', 'ideas']);
  assert.equal(n.pinned, true);

  assert.equal((await r('GET', '/api/v1/notes?tag=ideas')).body.total, 1);
  assert.equal((await r('GET', '/api/v1/notes?tag=otro')).body.total, 0);

  const search = await r('GET', '/api/v1/search?q=cafe');
  assert.equal(search.status, 200);
  assert.equal(search.body.results.length, 1, 'search is accent-insensitive');
  assert.match(search.body.results[0].snippet, /«café»/);
  assert.equal((await r('GET', `/api/v1/search?q=${encodeURIComponent('") OR *')}`)).status, 200, 'FTS syntax is escaped');

  const read = await r('GET', `/api/v1/notes/${NOTE_ID}`);
  assert.equal(read.status, 200);
  assert.ok(read.body.content.startsWith('# Reunión de planificación'));
  assert.equal(read.body.rev, sha256Hex(Buffer.from(NOTE)));
  const byPath = await r('GET', '/api/v1/notes/reunion-1111.md');
  assert.equal(byPath.body.id, NOTE_ID);
  assert.equal((await r('GET', '/api/v1/notes/nope')).status, 404);

  const status = await r('GET', '/api/v1/status');
  assert.equal(status.status, 200);
  assert.equal(status.body.notes, 1);
  assert.equal(status.body.devices[0].id, 'mac-1');
  assert.equal(status.body.agent.scope, 'read');

  // Read-only token cannot write.
  const denied = await r('POST', '/api/v1/notes', { content: '# x' });
  assert.equal(denied.status, 403);

  // Revoked token stops working.
  app.agentTokens.revoke('monitor');
  assert.equal((await r('GET', '/api/v1/notes')).status, 401);
  void writer;
});

test('agent REST API: create and edit with rev checks, visible to sync', async (t) => {
  const { app, temp, writer } = await setup(t);
  await pushNote(app, 'reunion-1111.md', NOTE);
  const w = api(app, writer);

  const created = await w('POST', '/api/v1/notes', { title: 'Idea del agente', content: 'Cuerpo.', tags: ['#bot', 'ideas'] });
  assert.equal(created.status, 201);
  assert.equal(created.body.title, 'Idea del agente');
  assert.deepEqual(created.body.tags, ['bot', 'ideas']);
  assert.match(created.body.path, /^idea-del-agente-[0-9a-f]{8}\.md$/);
  const file = fs.readFileSync(path.join(temp, 'workspaces', WS, created.body.path), 'utf8');
  assert.match(file, /^---\nid: [0-9a-f-]{36}\ncreated_at: .+\nupdated_at: .+\ntags: \[bot, ideas\]\n---\n\n# Idea del agente\n\nCuerpo\.$/);

  // Another device sees it in its manifest as something to pull.
  const manifest = await app.inject({
    method: 'POST',
    url: '/sync/manifest',
    headers: { authorization: 'Bearer sync-token', 'content-type': 'application/json' },
    payload: {
      workspaceId: WS,
      device: { deviceId: 'mac-2' },
      sync: { direction: 'bidirectional', conflictPolicy: 'latest_modified_wins' },
      files: [],
      deletes: [],
    },
  });
  assert.ok(manifest.json().decision.pull.includes(created.body.path));

  const read = await w('GET', `/api/v1/notes/${NOTE_ID}`);

  // Replace without rev -> 428; with stale rev -> 409.
  assert.equal((await w('PATCH', `/api/v1/notes/${NOTE_ID}`, { content: 'x' })).status, 428);
  const stale = await w('PATCH', `/api/v1/notes/${NOTE_ID}`, { content: 'x', rev: 'deadbeef' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.current_rev, read.body.rev);

  // Section replace with the right rev.
  const sec = await w('PATCH', `/api/v1/notes/${NOTE_ID}`, {
    rev: read.body.rev,
    section: { heading: 'Pendientes', content: '- uno\n- dos' },
    add_tags: ['agente'],
  });
  assert.equal(sec.status, 200);
  assert.match(sec.body.content, /## Pendientes\n\n- uno\n- dos\n\n## Notas/);
  assert.deepEqual(sec.body.tags, ['trabajo', 'ideas', 'agente']);
  assert.notEqual(sec.body.rev, read.body.rev);
  assert.notEqual(sec.body.updated_at, '2026-02-24T00:00:00.000Z');

  // Frontmatter keeps the app's keys and format.
  const raw = fs.readFileSync(path.join(temp, 'workspaces', WS, 'reunion-1111.md'), 'utf8');
  assert.match(raw, /^---\nid: 11111111-1111-4111-8111-111111111111\ncreated_at: 2026-02-24T00:00:00.000Z\nupdated_at: \S+\ntags: \[trabajo, ideas, agente\]\npinned: true\npin_order: 0\n---\n\n# Reunión/);

  // Append needs no rev; unknown section is a 422.
  const app1 = await w('PATCH', `/api/v1/notes/${NOTE_ID}`, { append: 'Agregado al final.' });
  assert.equal(app1.status, 200);
  assert.ok(app1.body.content.endsWith('algo\n\nAgregado al final.'));
  assert.equal((await w('PATCH', `/api/v1/notes/${NOTE_ID}`, { rev: app1.body.rev, section: { heading: 'No existe', content: 'x' } })).status, 422);

  // Unpin removes pinned and pin_order.
  const unpin = await w('PATCH', `/api/v1/notes/${NOTE_ID}`, { rev: app1.body.rev, pinned: false });
  assert.equal(unpin.body.pinned, false);
  assert.doesNotMatch(fs.readFileSync(path.join(temp, 'workspaces', WS, 'reunion-1111.md'), 'utf8'), /pin_order/);

  // A newer edit from a device is picked up by the index (search sees it).
  await pushNote(app, 'reunion-1111.md', NOTE.replace('algo', 'zanahoria'), Date.now() + 10_000);
  const s = await w('GET', '/api/v1/search?q=zanahoria');
  assert.equal(s.body.results.length, 1);

  const status = await w('GET', '/api/v1/status');
  assert.equal(status.body.recent_agent_writes[0].agent, 'claude');
});

test('agent REST API: change feed with cursor and long poll', async (t) => {
  const { app, writer } = await setup(t);
  await pushNote(app, 'reunion-1111.md', NOTE);
  const w = api(app, writer);

  const all = await w('GET', '/api/v1/changes');
  assert.equal(all.status, 200);
  assert.equal(all.body.changes.length, 1);
  assert.equal(all.body.changes[0].id, NOTE_ID);
  assert.equal(all.body.changes[0].actor, 'mac-1');
  const cursor = all.body.next_cursor;

  const empty = await w('GET', `/api/v1/changes?since=${cursor}`);
  assert.equal(empty.body.changes.length, 0);
  assert.equal(empty.body.next_cursor, cursor);

  const started = Date.now();
  const waiting = w('GET', `/api/v1/changes?since=${cursor}&wait=10`);
  setTimeout(() => {
    w('POST', '/api/v1/notes', { content: '# Nueva' });
  }, 200);
  const got = await waiting;
  assert.ok(Date.now() - started < 5000, 'long poll returns as soon as something changes');
  assert.equal(got.body.changes.length, 1);
  assert.equal(got.body.changes[0].title, 'Nueva');
  assert.equal(got.body.changes[0].actor, 'agent:claude');
});

test('workspace must be chosen when there are several', async (t) => {
  const { app, writer } = await setup(t);
  await pushNote(app, 'reunion-1111.md', NOTE);
  app.syncStore.ensureWorkspace('otro', Date.now());
  const w = api(app, writer);
  const res = await w('GET', '/api/v1/notes');
  assert.equal(res.status, 400);
  assert.deepEqual(res.body.workspaces.sort(), [WS, 'otro']);
  assert.equal((await w('GET', `/api/v1/notes?workspace=${WS}`)).body.total, 1);

  const bound = app.agentTokens.create({ name: 'bound', scope: 'read', workspaceId: WS }).token;
  const b = api(app, bound);
  assert.equal((await b('GET', '/api/v1/notes')).body.total, 1);
  assert.equal((await b('GET', '/api/v1/notes?workspace=otro')).status, 403);
});

test('remote MCP endpoint exposes the same operations', async (t) => {
  const { app, writer, reader } = await setup(t);
  await pushNote(app, 'reunion-1111.md', NOTE);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });

  async function connect(token) {
    const client = new Client({ name: 'test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${address}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    t.after(() => client.close());
    return client;
  }
  const parse = (r) => JSON.parse(r.content[0].text);

  const ro = await connect(reader);
  const roTools = (await ro.listTools()).tools.map((x) => x.name).sort();
  assert.deepEqual(roTools, ['get_changes', 'list_notes', 'read_note', 'search_notes', 'status']);

  const rw = await connect(writer);
  const tools = (await rw.listTools()).tools.map((x) => x.name).sort();
  assert.deepEqual(tools, ['create_note', 'get_changes', 'list_notes', 'read_note', 'search_notes', 'status', 'update_note']);

  const found = parse(await rw.callTool({ name: 'search_notes', arguments: { query: 'planificacion' } }));
  assert.equal(found.results[0].id, NOTE_ID);

  const note = parse(await rw.callTool({ name: 'read_note', arguments: { ref: NOTE_ID } }));
  const upd = parse(await rw.callTool({ name: 'update_note', arguments: { ref: NOTE_ID, rev: note.rev, prepend: 'Resumen: ok' } }));
  assert.match(upd.content, /^# Reunión de planificación\n\nResumen: ok\n/);

  const conflict = await rw.callTool({ name: 'update_note', arguments: { ref: NOTE_ID, rev: note.rev, content: 'pisado' } });
  assert.equal(conflict.isError, true);
  assert.equal(parse(conflict).error, 'rev_mismatch');

  const unauth = await fetch(`${address}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(unauth.status, 401);
});
