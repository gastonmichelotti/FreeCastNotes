#!/usr/bin/env node
// fcn: FreeCast Notes CLI for people and agents. Zero dependencies (Node >= 18).
// Talks to the sync hub's /api/v1 with a per-agent token.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const HELP = `fcn — FreeCast Notes CLI

Setup:
  fcn login --url https://notes.example.com --token fcn_xxx [--workspace id]
  (or env FCN_URL, FCN_TOKEN, FCN_WORKSPACE; env wins over the config file)

Read:
  fcn status                          hub health, devices, last syncs, conflicts
  fcn ls [--tag t] [--pinned] [--since ISO] [--sort modified|created|title] [--limit n]
  fcn search <words...> [--limit n]
  fcn cat <id|path.md>                print the note body (Markdown)
  fcn show <id|path.md>               body + metadata as JSON
  fcn changes [--since cursor] [--wait secs] [--limit n]
  fcn watch [--since cursor]          stream changes live, one JSON per line

Write (token with write scope):
  fcn new [--title T] [--tag t]... [--pin] [text | -]     "-" reads stdin
  fcn edit <ref> --rev R (--content X | --section H --content X) [--force]
  fcn append <ref> <text | ->
  fcn prepend <ref> <text | ->
  fcn tag <ref> [--add t]... [--remove t]...
  fcn pin <ref> | fcn unpin <ref>

Other:
  fcn mcp-config                      print how to connect an MCP client to the hub
  --json on any command prints the raw API response.
  Exit codes: 0 ok, 1 error, 2 usage, 3 conflict (note changed: read it again).
`;

const CONFIG_FILE = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'freecast', 'cli.json');

function loadConfig() {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {}
  return {
    url: (process.env.FCN_URL || file.url || '').replace(/\/$/, ''),
    token: process.env.FCN_TOKEN || file.token || '',
    workspace: process.env.FCN_WORKSPACE || file.workspace || '',
  };
}

class CliError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.exitCode = code;
  }
}

function readStdin() {
  return fs.readFileSync(0, 'utf8');
}

function textArg(v) {
  return v === '-' ? readStdin() : v;
}

async function call(cfg, method, route, { query = {}, body } = {}) {
  if (!cfg.url || !cfg.token) throw new CliError('Not configured. Run: fcn login --url <hub> --token <token>', 2);
  const u = new URL(cfg.url + route);
  if (cfg.workspace && !('workspace' in query)) query.workspace = cfg.workspace;
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  let res;
  try {
    res = await fetch(u, {
      method,
      headers: { authorization: `Bearer ${cfg.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new CliError(`Cannot reach ${cfg.url}: ${err.cause?.message || err.message}`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = `${data.error || res.status}: ${data.message || res.statusText}`;
    const extra = data.current_rev ? ` (current rev ${data.current_rev})` : data.workspaces ? ` (workspaces: ${data.workspaces.join(', ')})` : '';
    throw new CliError(msg + extra, res.status === 409 ? 3 : 1);
  }
  return data;
}

const fmtDate = (iso) => (iso ? iso.replace('T', ' ').slice(0, 16) : '-');

function printNotes(notes) {
  for (const n of notes) {
    const tags = n.tags.length ? '  ' + n.tags.map((t) => '#' + t).join(' ') : '';
    console.log(`${n.pinned ? '📌 ' : ''}${n.title}${tags}\n   ${n.id}  ${fmtDate(n.modified_at)}  ${n.path}`);
    if (n.snippet) console.log(`   ${n.snippet.replace(/\s+/g, ' ')}`);
  }
}

function printChange(c) {
  console.log(`${c.cursor}  ${fmtDate(c.at)}  ${c.op.padEnd(6)} ${c.actor ?? '-'}  ${c.title ?? c.path}${c.id ? `  (${c.id})` : ''}`);
}

async function main(argv) {
  const { values: o, positionals: p } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      url: { type: 'string' },
      token: { type: 'string' },
      workspace: { type: 'string', short: 'w' },
      tag: { type: 'string', multiple: true },
      pinned: { type: 'boolean' },
      pin: { type: 'boolean' },
      since: { type: 'string' },
      sort: { type: 'string' },
      limit: { type: 'string' },
      wait: { type: 'string' },
      title: { type: 'string' },
      rev: { type: 'string' },
      content: { type: 'string' },
      section: { type: 'string' },
      force: { type: 'boolean' },
      add: { type: 'string', multiple: true },
      remove: { type: 'string', multiple: true },
    },
  });
  const cmd = p.shift();
  if (!cmd || o.help || cmd === 'help') {
    console.log(HELP);
    return;
  }
  const cfg = loadConfig();
  if (o.workspace) cfg.workspace = o.workspace;
  const out = (data, human) => (o.json || !human ? console.log(JSON.stringify(data, null, 2)) : human(data));
  const need = (v, what) => {
    if (!v) throw new CliError(`Missing ${what}. See: fcn help`, 2);
    return v;
  };
  const enc = encodeURIComponent;

  switch (cmd) {
    case 'login': {
      const next = { url: need(o.url, '--url').replace(/\/$/, ''), token: need(o.token, '--token'), workspace: o.workspace || '' };
      const st = await call(next, 'GET', '/api/v1/status');
      fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
      console.log(`Logged in as agent "${st.agent.name}" (${st.agent.scope}) on workspace ${st.workspace}. Saved ${CONFIG_FILE}`);
      return;
    }
    case 'status':
      return out(await call(cfg, 'GET', '/api/v1/status'), (s) => {
        console.log(`${s.hub.service} ${s.hub.version}  workspace ${s.workspace}  ${s.notes} notes  cursor ${s.cursor}`);
        console.log(`agent: ${s.agent.name} (${s.agent.scope})`);
        for (const d of s.devices) {
          console.log(`device ${d.name || d.id}: last sync ${fmtDate(d.last_sync_at)} (${d.minutes_since_sync ?? '?'} min ago)${d.last_error ? `  ERROR: ${d.last_error}` : ''}`);
        }
        if (s.recent_conflicts.length) console.log(`recent conflicts: ${s.recent_conflicts.length} (last ${s.recent_conflicts[0].path}, ${fmtDate(s.recent_conflicts[0].at)})`);
      });
    case 'ls':
      return out(await call(cfg, 'GET', '/api/v1/notes', {
        query: { tag: o.tag?.[0], pinned: o.pinned ? 'true' : undefined, updated_since: o.since, sort: o.sort, limit: o.limit },
      }), (r) => {
        printNotes(r.notes);
        if (r.total > r.notes.length) console.log(`… ${r.notes.length} of ${r.total} (use --limit)`);
      });
    case 'search':
      return out(await call(cfg, 'GET', '/api/v1/search', { query: { q: need(p.join(' '), 'search words'), limit: o.limit } }), (r) =>
        r.results.length ? printNotes(r.results) : console.log('No results.'));
    case 'cat': {
      const n = await call(cfg, 'GET', `/api/v1/notes/${enc(need(p[0], 'note id'))}`);
      return o.json ? out(n) : process.stdout.write(n.content.endsWith('\n') ? n.content : n.content + '\n');
    }
    case 'show':
      return out(await call(cfg, 'GET', `/api/v1/notes/${enc(need(p[0], 'note id'))}`));
    case 'changes':
      return out(await call(cfg, 'GET', '/api/v1/changes', { query: { since: o.since, wait: o.wait, limit: o.limit } }), (r) => {
        r.changes.forEach(printChange);
        console.log(`next cursor: ${r.next_cursor}`);
      });
    case 'watch':
      return watch(cfg, o.since);
    case 'new': {
      const content = p.length ? textArg(p.join(' ')) : (o.title ? '' : readStdin());
      return out(await call(cfg, 'POST', '/api/v1/notes', { body: { content, title: o.title, tags: o.tag, pinned: o.pin || undefined } }), (n) =>
        console.log(`Created ${n.id}  ${n.path}  rev ${n.rev}`));
    }
    case 'edit': {
      const ref = need(p[0], 'note id');
      const body = { rev: o.rev, force: o.force || undefined };
      const content = textArg(need(o.content, '--content (use - for stdin)'));
      if (o.section) body.section = { heading: o.section, content };
      else body.content = content;
      return out(await call(cfg, 'PATCH', `/api/v1/notes/${enc(ref)}`, { body }), (n) => console.log(`Updated ${n.id}  rev ${n.rev}`));
    }
    case 'append':
    case 'prepend': {
      const ref = need(p[0], 'note id');
      const text = textArg(need(p.slice(1).join(' '), 'text (or -)'));
      return out(await call(cfg, 'PATCH', `/api/v1/notes/${enc(ref)}`, { body: { [cmd]: text } }), (n) => console.log(`Updated ${n.id}  rev ${n.rev}`));
    }
    case 'tag': {
      const ref = need(p[0], 'note id');
      const add = [...(o.add ?? []), ...p.slice(1)];
      const remove = o.remove ?? [];
      need(add.length || remove.length, '--add or --remove');
      return out(await call(cfg, 'PATCH', `/api/v1/notes/${enc(ref)}`, { body: { add_tags: add, remove_tags: remove, rev: o.rev, force: !o.rev } }), (n) =>
        console.log(`Tags: ${n.tags.map((t) => '#' + t).join(' ') || '(none)'}`));
    }
    case 'pin':
    case 'unpin': {
      const ref = need(p[0], 'note id');
      return out(await call(cfg, 'PATCH', `/api/v1/notes/${enc(ref)}`, { body: { pinned: cmd === 'pin', rev: o.rev, force: !o.rev } }), (n) =>
        console.log(`${n.pinned ? 'Pinned' : 'Unpinned'} ${n.title}`));
    }
    case 'mcp-config': {
      const url = cfg.url ? `${cfg.url}/mcp` : 'https://<your-hub>/mcp';
      console.log(`MCP endpoint (Streamable HTTP): ${url}
Auth header: Authorization: Bearer <agent token>

Claude Code:
  claude mcp add --transport http freecast ${url} --header "Authorization: Bearer $FCN_TOKEN"

Generic JSON config (Claude Desktop, Cursor and others that accept remote servers):
  { "mcpServers": { "freecast": { "type": "http", "url": "${url}", "headers": { "Authorization": "Bearer <token>" } } } }`);
      return;
    }
    default:
      throw new CliError(`Unknown command: ${cmd}. See: fcn help`, 2);
  }
}

async function watch(cfg, since) {
  if (!cfg.url || !cfg.token) throw new CliError('Not configured. Run: fcn login --url <hub> --token <token>', 2);
  let cursor = since;
  let delay = 1000;
  for (;;) {
    const u = new URL(cfg.url + '/api/v1/events');
    if (cursor) u.searchParams.set('since', cursor);
    if (cfg.workspace) u.searchParams.set('workspace', cfg.workspace);
    try {
      const res = await fetch(u, { headers: { authorization: `Bearer ${cfg.token}`, accept: 'text/event-stream' } });
      if (res.status === 401 || res.status === 403) throw new CliError(`${res.status}: token rejected`);
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      delay = 1000;
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(block)?.[1];
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (!data) continue;
          const obj = JSON.parse(data);
          if (ev === 'ready') {
            cursor = cursor || obj.cursor;
            console.error(`watching ${obj.workspace} from ${obj.cursor}`);
          } else if (ev === 'change') {
            cursor = obj.cursor;
            console.log(JSON.stringify(obj));
          }
        }
      }
    } catch (err) {
      if (err instanceof CliError) throw err;
      console.error(`connection lost (${err.message}); retrying in ${delay / 1000}s`);
    }
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 30_000);
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(`fcn: ${err.message}`);
  process.exit(err.exitCode ?? 1);
});
