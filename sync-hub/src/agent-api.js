import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { AgentTokens } from './agent-tokens.js';
import { NotesService, ApiError } from './notes-service.js';
import { buildMcpServer } from './mcp-server.js';

/**
 * Agent interface: REST under /api/v1 and a remote MCP endpoint at /mcp.
 * Both authenticate with per-agent tokens (see scripts/agent-token.js) and
 * share NotesService, so the CLI and MCP tools behave identically.
 */
export async function registerAgentApi(app, { store, config }) {
  const tokens = new AgentTokens(store.db);
  const service = new NotesService({ store, config });
  app.decorate('agentTokens', tokens);
  app.decorate('notesService', service);

  const limit = { rateLimit: { max: 600, timeWindow: '1 minute', keyGenerator: (req) => `agent:${req.agent?.tokenId ?? req.ip}` } };

  function authenticate(request, reply, done) {
    const auth = request.headers.authorization;
    const token = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
    const agent = token ? tokens.verify(token) : null;
    if (!agent) {
      reply.code(401).header('WWW-Authenticate', 'Bearer').send({ error: 'unauthorized', message: 'missing or invalid agent token' });
      return;
    }
    request.agent = agent;
    done();
  }

  function sendError(reply, err) {
    if (err instanceof ApiError) {
      return reply.code(err.status).send({ error: err.code, message: err.message, ...err.extra });
    }
    reply.log.error({ err: err instanceof Error ? err.message : String(err) }, 'agent_api_error');
    return reply.code(500).send({ error: 'internal_error' });
  }

  const handle = (fn) => async (request, reply) => {
    try {
      return await fn(request, reply);
    } catch (err) {
      return sendError(reply, err);
    }
  };

  const opts = { onRequest: authenticate, config: limit };

  // Open SSE streams, ended when the server closes.
  const streams = new Set();
  app.addHook('onClose', async () => {
    for (const end of streams) end();
  });

  app.get('/api/v1/status', opts, handle((req) => service.status(req.agent, req.query.workspace)));

  app.get('/api/v1/notes', opts, handle((req) => {
    const q = req.query;
    return service.list(req.agent, {
      workspace: q.workspace,
      tag: q.tag,
      pinned: q.pinned,
      updatedSince: q.updated_since,
      sort: q.sort,
      limit: q.limit,
      offset: q.offset,
    });
  }));

  app.get('/api/v1/search', opts, handle((req) => service.search(req.agent, {
    workspace: req.query.workspace,
    q: req.query.q,
    limit: req.query.limit,
  })));

  app.get('/api/v1/notes/:ref', opts, handle((req) => service.read(req.agent, {
    workspace: req.query.workspace,
    ref: req.params.ref,
  })));

  app.post('/api/v1/notes', opts, handle(async (req, reply) => {
    const b = req.body ?? {};
    const note = await service.create(req.agent, { ...b, workspace: b.workspace ?? req.query.workspace });
    return reply.code(201).send(note);
  }));

  app.patch('/api/v1/notes/:ref', opts, handle((req) => {
    const b = req.body ?? {};
    return service.update(req.agent, { ...b, workspace: b.workspace ?? req.query.workspace, ref: req.params.ref });
  }));

  app.get('/api/v1/changes', opts, handle((req) => {
    const ac = new AbortController();
    req.raw.on('close', () => ac.abort());
    return service.changes(req.agent, {
      workspace: req.query.workspace,
      since: req.query.since,
      limit: req.query.limit,
      waitSeconds: req.query.wait,
      signal: ac.signal,
    });
  }));

  // Server-Sent Events: one `change` event per change_log entry, live.
  app.get('/api/v1/events', opts, async (req, reply) => {
    let workspaceId;
    let cursor;
    try {
      workspaceId = service.resolveWorkspace(req.agent, req.query.workspace);
      cursor = req.query.since ?? store.getNextCursor(workspaceId);
    } catch (err) {
      return sendError(reply, err);
    }
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ workspace: workspaceId, cursor })}\n\n`);

    let closed = false;
    let busy = false;
    let again = false;
    const flush = async () => {
      if (closed) return;
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        do {
          again = false;
          const out = await service.changes(req.agent, { workspace: workspaceId, since: cursor, limit: 500 });
          for (const c of out.changes) {
            if (closed) return;
            res.write(`id: ${c.cursor}\nevent: change\ndata: ${JSON.stringify(c)}\n\n`);
          }
          cursor = out.next_cursor;
          if (out.has_more) again = true;
        } while (again && !closed);
      } catch (err) {
        req.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'sse_flush_failed');
      } finally {
        busy = false;
      }
    };
    const onChange = (e) => {
      if (e.workspaceId === workspaceId) flush();
    };
    store.events.on('change', onChange);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000);
    const cleanup = () => {
      closed = true;
      clearInterval(heartbeat);
      store.events.off('change', onChange);
      streams.delete(end);
    };
    const end = () => {
      cleanup();
      res.end();
    };
    streams.add(end);
    req.raw.on('close', cleanup);
    flush();
  });

  // Remote MCP (Streamable HTTP, stateless: a fresh server per request).
  app.post('/mcp', opts, async (req, reply) => {
    const server = buildMcpServer({ service, agent: req.agent, version: config.version });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } catch (err) {
      req.log.error({ err: err instanceof Error ? err.message : String(err) }, 'mcp_failed');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'content-type': 'application/json' });
        reply.raw.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
      }
    }
  });
  const methodNotAllowed = (_req, reply) =>
    reply.code(405).header('allow', 'POST').send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  app.get('/mcp', methodNotAllowed);
  app.delete('/mcp', methodNotAllowed);
}
