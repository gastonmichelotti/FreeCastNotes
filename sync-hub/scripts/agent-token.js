#!/usr/bin/env node
// Manage agent tokens for the /api/v1 REST API and the /mcp endpoint.
// Run on the hub server with the same environment as the hub (SYNC_DATA_ROOT / SYNC_SQLITE_PATH).
//
//   npm run agent-token -- create --name claude-code --scope write [--workspace gato-main]
//   npm run agent-token -- list
//   npm run agent-token -- revoke --name claude-code
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { getConfig } from '../src/config.js';
import { SyncStore } from '../src/db.js';
import { AgentTokens } from '../src/agent-tokens.js';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: 'string' },
    scope: { type: 'string', default: 'read' },
    workspace: { type: 'string' },
  },
});
const cmd = positionals[0];
const config = getConfig();
const store = new SyncStore({
  sqlitePath: config.sqlitePath,
  schemaSql: fs.readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8'),
  logger: console,
});
const tokens = new AgentTokens(store.db);
const iso = (ms) => (ms ? new Date(ms).toISOString() : '-');

try {
  if (cmd === 'create') {
    const t = tokens.create({ name: values.name, scope: values.scope, workspaceId: values.workspace ?? null });
    console.log(`Agent "${t.name}" (${t.scope}${t.workspaceId ? `, workspace ${t.workspaceId}` : ''})`);
    console.log('Token (shown only once, store it now):');
    console.log(t.token);
  } else if (cmd === 'list') {
    const rows = tokens.list();
    if (!rows.length) console.log('No agent tokens.');
    for (const r of rows) {
      const state = r.revoked_at_ms ? `revoked ${iso(r.revoked_at_ms)}` : 'active';
      console.log(`${r.name}\t${r.scope}\t${r.workspace_id ?? '*'}\t${state}\tcreated ${iso(r.created_at_ms)}\tlast used ${iso(r.last_used_at_ms)}`);
    }
  } else if (cmd === 'revoke') {
    if (!values.name) throw new Error('--name is required');
    const n = tokens.revoke(values.name);
    console.log(n ? `Revoked ${values.name}.` : `No active token named ${values.name}.`);
  } else {
    console.log('Usage: agent-token create --name <name> [--scope read|write] [--workspace <id>] | list | revoke --name <name>');
    process.exitCode = 1;
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  store.close();
}
