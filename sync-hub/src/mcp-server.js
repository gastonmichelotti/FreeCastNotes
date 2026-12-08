import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ApiError } from './notes-service.js';

const INSTRUCTIONS = `FreeCast Notes: a Markdown notes vault synced across the user's devices.
- Notes are identified by "id" (stable UUID). "path" is the file name in the vault.
- Read a note before editing it and pass its "rev" to update_note; if you get rev_mismatch, read it again and redo your change on the new text.
- append/prepend do not need rev. The first line of a note is its title.
- Use get_changes with the cursor from the previous call (or from status) to see what changed; wait_seconds makes it a long poll.
- Your edits reach the user's Mac on its next sync. Deleting notes is not supported.`;

function ok(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function fail(err) {
  const body = err instanceof ApiError
    ? { error: err.code, message: err.message, ...err.extra }
    : { error: 'internal_error', message: err instanceof Error ? err.message : String(err) };
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true };
}

function wrap(fn) {
  return async (args, extra) => {
    try {
      return ok(await fn(args ?? {}, extra));
    } catch (err) {
      return fail(err);
    }
  };
}

const workspace = z.string().optional().describe('Workspace id. Optional when the hub has a default or a single workspace.');
const ref = z.string().describe('Note id (UUID) or vault path ending in .md');

/** Build an MCP server bound to one authenticated agent. */
export function buildMcpServer({ service, agent, version }) {
  const server = new McpServer({ name: 'freecast-notes', version }, { instructions: INSTRUCTIONS });
  const ro = { readOnlyHint: true, openWorldHint: false };

  server.registerTool('status', {
    title: 'Hub status',
    description: 'Health of the notes system: note count, latest change cursor, each device with its last sync and last error, recent sync conflicts and recent agent writes.',
    inputSchema: { workspace },
    annotations: ro,
  }, wrap((a) => service.status(agent, a.workspace)));

  server.registerTool('list_notes', {
    title: 'List notes',
    description: 'List notes (metadata only: id, title, tags, pinned, dates, rev). Pinned first, then most recently modified.',
    inputSchema: {
      workspace,
      tag: z.string().optional().describe('Only notes with this tag'),
      pinned: z.boolean().optional(),
      updated_since: z.string().optional().describe('ISO date; only notes modified at or after it'),
      sort: z.enum(['modified', 'created', 'title']).optional(),
      limit: z.number().int().min(1).max(500).optional(),
      offset: z.number().int().min(0).optional(),
    },
    annotations: ro,
  }, wrap((a) => service.list(agent, { ...a, updatedSince: a.updated_since })));

  server.registerTool('search_notes', {
    title: 'Search notes',
    description: 'Full-text search over titles, bodies and tags (accent-insensitive, last word prefix-matched). Returns matching notes with a snippet.',
    inputSchema: { workspace, query: z.string().min(1), limit: z.number().int().min(1).max(100).optional() },
    annotations: ro,
  }, wrap((a) => service.search(agent, { workspace: a.workspace, q: a.query, limit: a.limit })));

  server.registerTool('read_note', {
    title: 'Read note',
    description: 'Read a note: Markdown body (without frontmatter), metadata and its current rev.',
    inputSchema: { workspace, ref },
    annotations: ro,
  }, wrap((a) => service.read(agent, a)));

  server.registerTool('get_changes', {
    title: 'Get changes',
    description: 'Changes (create/update/delete, by any device or agent) after a cursor, oldest first. Start with the cursor from status. Pass wait_seconds (max 60) to wait for the next change when there is none yet.',
    inputSchema: {
      workspace,
      since: z.string().optional().describe('Cursor from a previous call (srv-…); omit for the whole history'),
      limit: z.number().int().min(1).max(1000).optional(),
      wait_seconds: z.number().int().min(0).max(60).optional(),
    },
    annotations: ro,
  }, wrap((a, extra) => service.changes(agent, { ...a, waitSeconds: a.wait_seconds, signal: extra?.signal })));

  if (agent.scope !== 'write') return server;

  server.registerTool('create_note', {
    title: 'Create note',
    description: 'Create a new note. The first line is the title; pass title to add it as a "# heading" if content does not start with it.',
    inputSchema: {
      workspace,
      content: z.string().describe('Markdown body'),
      title: z.string().optional(),
      tags: z.array(z.string()).optional(),
      pinned: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, wrap((a) => service.create(agent, a)));

  server.registerTool('update_note', {
    title: 'Update note',
    description: 'Edit a note with ONE body operation (content = replace whole body, append, prepend, or section = replace the text under a heading) and/or tag/pin changes. Pass the rev from read_note (not needed for append/prepend alone).',
    inputSchema: {
      workspace,
      ref,
      rev: z.string().optional().describe('rev from read_note; required unless only appending/prepending'),
      content: z.string().optional(),
      append: z.string().optional(),
      prepend: z.string().optional(),
      section: z.object({ heading: z.string(), content: z.string() }).optional(),
      tags: z.array(z.string()).optional().describe('Replace all tags'),
      add_tags: z.array(z.string()).optional(),
      remove_tags: z.array(z.string()).optional(),
      pinned: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, wrap((a) => service.update(agent, a)));

  return server;
}
