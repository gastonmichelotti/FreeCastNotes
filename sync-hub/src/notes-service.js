import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { normalizeRelativePath, normalizeWorkspaceId, resolveWorkspaceFilePath } from './path-utils.js';
import { cursorFromId, parseCursor } from './db.js';

/**
 * NotesService: the single implementation behind the agent REST API (/api/v1)
 * and the MCP server (/mcp). It works on the hub's copy of each workspace, so
 * every write goes through the change log and reaches devices on their next
 * sync pull, exactly like an edit from another device.
 *
 * Frontmatter is read and written in the same line-based format the macOS app
 * uses (src/lib/vaultDb.ts), so the app parses agent-written notes unchanged.
 */

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// --- Frontmatter helpers (compatible with the app's parser) -----------------

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---[^\n]*(?:\r?\n|$)/;

export function splitNote(text) {
  const m = FM_RE.exec(text);
  if (!m) return { fmLines: null, body: text };
  return { fmLines: m[1].split(/\r?\n/), body: text.slice(m[0].length).replace(/^(\r?\n)+/, '') };
}

export function parseMeta(fmLines) {
  const meta = { tags: [], pinned: false };
  for (const line of fmLines ?? []) {
    const i = line.indexOf(':');
    if (i === -1) continue;
    const key = line.slice(0, i).trim();
    const value = line.slice(i + 1).trim();
    if (key === 'tags') {
      meta.tags = value.startsWith('[') && value.endsWith(']')
        ? value.slice(1, -1).split(',').map((t) => t.trim()).filter(Boolean)
        : [];
    } else if (key === 'pinned') meta.pinned = value === 'true';
    else if (key === 'edit_permission') meta.edit_permission = value === 'true';
    else if (key) meta[key] = value;
  }
  return meta;
}

function setFmKey(lines, key, value) {
  const idx = lines.findIndex((l) => l.includes(':') && l.slice(0, l.indexOf(':')).trim() === key);
  if (value === null || value === undefined) {
    if (idx !== -1) lines.splice(idx, 1);
    return;
  }
  const line = `${key}: ${value}`;
  if (idx === -1) lines.push(line);
  else lines[idx] = line;
}

function serialize(fmLines, body) {
  return `---\n${fmLines.join('\n')}\n---\n\n${body.replace(/^\n+/, '')}`;
}

export function titleOf(body) {
  for (const line of body.split('\n')) {
    const t = line.trim();
    if (t) return t.replace(/^#+\s+/, '');
  }
  return 'Untitled';
}

function filenameSlug(body) {
  for (const line of body.split('\n')) {
    const cleaned = line.replace(/^#+\s+/, '').trim();
    if (cleaned) {
      return cleaned.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'untitled';
    }
  }
  return 'untitled';
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) throw new ApiError(400, 'invalid_tags', 'tags must be an array of strings');
  const out = [];
  for (const t of tags) {
    if (typeof t !== 'string') throw new ApiError(400, 'invalid_tags', 'tags must be strings');
    const clean = t.trim().replace(/^#/, '');
    if (!clean) continue;
    if (/[,\[\]\n]/.test(clean)) throw new ApiError(400, 'invalid_tags', `invalid tag: ${t}`);
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

/** Replace the content under a heading (until the next heading of same or higher level). */
export function replaceSection(body, heading, content) {
  const lines = body.split('\n');
  const wanted = heading.replace(/^#+\s*/, '').trim().toLowerCase();
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(.*)$/.exec(lines[i]);
    if (m && m[2].trim().toLowerCase() === wanted) {
      start = i;
      level = m[1].length;
      break;
    }
  }
  if (start === -1) throw new ApiError(422, 'section_not_found', `heading not found: ${heading}`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^(#{1,6})\s+/.exec(lines[i]);
    if (m && m[1].length <= level) {
      end = i;
      break;
    }
  }
  const replacement = content.replace(/\n+$/, '').split('\n');
  const tail = lines.slice(end);
  return [...lines.slice(0, start + 1), '', ...replacement, ...(tail.length ? [''] : []), ...tail].join('\n');
}

function snippetOf(body, max = 200) {
  const flat = body.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max) + '…' : flat;
}

// --- Service ------------------------------------------------------------------

export class NotesService {
  constructor({ store, config }) {
    this.store = store;
    this.config = config;
    this.db = store.db;
    this.writeChain = Promise.resolve();
    const db = this.db;
    this.stmts = {
      workspaces: db.prepare(`SELECT id FROM workspaces ORDER BY id`),
      staleFiles: db.prepare(`
        SELECT f.path, f.sha256, f.size, f.mtime_ms FROM files f
        LEFT JOIN notes_index n ON n.workspace_id = f.workspace_id AND n.path = f.path
        WHERE f.workspace_id = ? AND f.deleted = 0 AND f.path LIKE '%.md'
          AND (n.sha256 IS NULL OR n.sha256 != f.sha256)
      `),
      goneIndexed: db.prepare(`
        SELECT n.path FROM notes_index n
        LEFT JOIN files f ON f.workspace_id = n.workspace_id AND f.path = n.path
        WHERE n.workspace_id = ? AND (f.path IS NULL OR f.deleted = 1)
      `),
      upsertIndex: db.prepare(`
        INSERT INTO notes_index (workspace_id, path, note_id, title, tags_json, pinned, created_at, updated_at, size, sha256, mtime_ms)
        VALUES (@workspace_id, @path, @note_id, @title, @tags_json, @pinned, @created_at, @updated_at, @size, @sha256, @mtime_ms)
        ON CONFLICT(workspace_id, path) DO UPDATE SET
          note_id = excluded.note_id, title = excluded.title, tags_json = excluded.tags_json,
          pinned = excluded.pinned, created_at = excluded.created_at, updated_at = excluded.updated_at,
          size = excluded.size, sha256 = excluded.sha256, mtime_ms = excluded.mtime_ms
      `),
      deleteIndex: db.prepare(`DELETE FROM notes_index WHERE workspace_id = ? AND path = ?`),
      deleteFts: db.prepare(`DELETE FROM notes_fts WHERE workspace_id = ? AND path = ?`),
      insertFts: db.prepare(`INSERT INTO notes_fts (title, body, tags, workspace_id, path) VALUES (?, ?, ?, ?, ?)`),
      byId: db.prepare(`SELECT * FROM notes_index WHERE workspace_id = ? AND note_id = ?`),
      byPath: db.prepare(`SELECT * FROM notes_index WHERE workspace_id = ? AND path = ?`),
      search: db.prepare(`
        SELECT n.*, snippet(notes_fts, 1, '«', '»', '…', 16) AS snippet, bm25(notes_fts, 5.0, 1.0, 3.0) AS score
        FROM notes_fts JOIN notes_index n ON n.workspace_id = notes_fts.workspace_id AND n.path = notes_fts.path
        WHERE notes_fts MATCH ? AND notes_fts.workspace_id = ?
        ORDER BY score LIMIT ?
      `),
      changes: db.prepare(`
        SELECT c.id, c.path, c.op, c.sha256, c.actor_device_id, c.created_at_ms, n.note_id, n.title
        FROM change_log c
        LEFT JOIN notes_index n ON n.workspace_id = c.workspace_id AND n.path = c.path
        WHERE c.workspace_id = ? AND c.id > ? ORDER BY c.id LIMIT ?
      `),
      devices: db.prepare(`
        SELECT id, name, platform, app_version, last_seen_at_ms, last_sync_at_ms, last_cursor, last_error
        FROM devices WHERE workspace_id = ? ORDER BY last_seen_at_ms DESC
      `),
      conflicts: db.prepare(`
        SELECT path, resolution, client_mtime_ms, server_mtime_ms, actor_device_id, created_at_ms
        FROM conflicts WHERE workspace_id = ? ORDER BY id DESC LIMIT 10
      `),
      noteCount: db.prepare(`SELECT COUNT(*) AS c FROM notes_index WHERE workspace_id = ?`),
      audit: db.prepare(`
        INSERT INTO agent_audit (token_id, agent_name, workspace_id, op, path, note_id, sha256, created_at_ms)
        VALUES (@token_id, @agent_name, @workspace_id, @op, @path, @note_id, @sha256, @created_at_ms)
      `),
      recentAudit: db.prepare(`
        SELECT agent_name, op, path, note_id, created_at_ms FROM agent_audit
        WHERE workspace_id = ? ORDER BY id DESC LIMIT 10
      `),
    };
  }

  // --- workspace + index ---

  resolveWorkspace(agent, requested) {
    if (agent?.workspaceId) {
      if (requested && requested !== agent.workspaceId) {
        throw new ApiError(403, 'workspace_forbidden', 'this token is bound to another workspace');
      }
      return agent.workspaceId;
    }
    if (requested) {
      try {
        return normalizeWorkspaceId(requested);
      } catch (err) {
        throw new ApiError(400, 'invalid_workspace', err.message);
      }
    }
    if (this.config.defaultWorkspace) return this.config.defaultWorkspace;
    const all = this.stmts.workspaces.all().map((r) => r.id);
    if (all.length === 1) return all[0];
    throw new ApiError(400, 'workspace_required', 'pass ?workspace=<id>', { workspaces: all });
  }

  /** Bring notes_index/notes_fts up to date with `files` for a workspace. */
  async refreshIndex(workspaceId) {
    const stale = this.stmts.staleFiles.all(workspaceId);
    const gone = this.stmts.goneIndexed.all(workspaceId);
    if (!stale.length && !gone.length) return;
    const loaded = [];
    for (const f of stale) {
      let text;
      try {
        const full = resolveWorkspaceFilePath(this.config.workspacesRoot, workspaceId, f.path);
        text = await fsp.readFile(full, 'utf8');
      } catch {
        continue;
      }
      loaded.push({ ...f, text });
    }
    const tx = this.db.transaction(() => {
      for (const g of gone) {
        this.stmts.deleteIndex.run(workspaceId, g.path);
        this.stmts.deleteFts.run(workspaceId, g.path);
      }
      for (const f of loaded) this.#indexOne(workspaceId, f.path, f.text, f);
    });
    tx();
  }

  #indexOne(workspaceId, relPath, text, file) {
    const { fmLines, body } = splitNote(text);
    const meta = parseMeta(fmLines);
    const title = titleOf(body);
    this.stmts.upsertIndex.run({
      workspace_id: workspaceId,
      path: relPath,
      note_id: meta.id || null,
      title,
      tags_json: JSON.stringify(meta.tags),
      pinned: meta.pinned ? 1 : 0,
      created_at: meta.created_at ?? null,
      updated_at: meta.updated_at ?? null,
      size: file.size,
      sha256: file.sha256,
      mtime_ms: file.mtime_ms,
    });
    this.stmts.deleteFts.run(workspaceId, relPath);
    this.stmts.insertFts.run(title, body, meta.tags.join(' '), workspaceId, relPath);
  }

  #row(r) {
    return {
      id: r.note_id,
      path: r.path,
      title: r.title,
      tags: JSON.parse(r.tags_json || '[]'),
      pinned: !!r.pinned,
      created_at: r.created_at,
      updated_at: r.updated_at,
      size: r.size,
      rev: r.sha256,
      modified_at: new Date(r.mtime_ms).toISOString(),
    };
  }

  #find(workspaceId, ref) {
    if (typeof ref !== 'string' || !ref.trim()) throw new ApiError(400, 'invalid_ref', 'note id or path required');
    const r = ref.trim();
    let row = this.stmts.byId.get(workspaceId, r);
    if (!row && r.endsWith('.md')) {
      let p;
      try {
        p = normalizeRelativePath(r);
      } catch (err) {
        throw new ApiError(400, 'invalid_path', err.message);
      }
      row = this.stmts.byPath.get(workspaceId, p);
    }
    if (!row) throw new ApiError(404, 'note_not_found', `note not found: ${ref}`);
    return row;
  }

  // --- reads ---

  async status(agent, workspaceReq) {
    const workspaceId = this.resolveWorkspace(agent, workspaceReq);
    await this.refreshIndex(workspaceId);
    const now = Date.now();
    return {
      hub: { service: this.config.serviceName, version: this.config.version, time: new Date(now).toISOString() },
      agent: agent ? { name: agent.name, scope: agent.scope } : null,
      workspace: workspaceId,
      notes: this.stmts.noteCount.get(workspaceId).c,
      cursor: this.store.getNextCursor(workspaceId),
      devices: this.stmts.devices.all(workspaceId).map((d) => ({
        id: d.id,
        name: d.name,
        platform: d.platform,
        app_version: d.app_version,
        last_seen_at: d.last_seen_at_ms ? new Date(d.last_seen_at_ms).toISOString() : null,
        last_sync_at: d.last_sync_at_ms ? new Date(d.last_sync_at_ms).toISOString() : null,
        minutes_since_sync: d.last_sync_at_ms ? Math.round((now - d.last_sync_at_ms) / 60000) : null,
        last_error: d.last_error,
      })),
      recent_conflicts: this.stmts.conflicts.all(workspaceId).map((c) => ({
        path: c.path,
        winner: c.resolution,
        device: c.actor_device_id,
        at: new Date(c.created_at_ms).toISOString(),
      })),
      recent_agent_writes: this.stmts.recentAudit.all(workspaceId).map((a) => ({
        agent: a.agent_name,
        op: a.op,
        id: a.note_id,
        path: a.path,
        at: new Date(a.created_at_ms).toISOString(),
      })),
    };
  }

  async list(agent, { workspace, tag, pinned, updatedSince, sort = 'modified', limit = 50, offset = 0 } = {}) {
    const workspaceId = this.resolveWorkspace(agent, workspace);
    await this.refreshIndex(workspaceId);
    const where = ['workspace_id = ?'];
    const args = [workspaceId];
    if (tag) {
      where.push(`EXISTS (SELECT 1 FROM json_each(tags_json) WHERE lower(value) = lower(?))`);
      args.push(String(tag).replace(/^#/, ''));
    }
    if (pinned !== undefined && pinned !== null && pinned !== '') {
      where.push('pinned = ?');
      args.push(pinned === true || pinned === 'true' ? 1 : 0);
    }
    if (updatedSince) {
      const ms = Date.parse(updatedSince);
      if (Number.isNaN(ms)) throw new ApiError(400, 'invalid_updated_since', 'updated_since must be an ISO date');
      where.push('mtime_ms >= ?');
      args.push(ms);
    }
    const order = sort === 'title' ? 'title COLLATE NOCASE ASC' : sort === 'created' ? 'created_at DESC' : 'mtime_ms DESC';
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 500);
    const off = Math.max(Number(offset) || 0, 0);
    const total = this.db.prepare(`SELECT COUNT(*) AS c FROM notes_index WHERE ${where.join(' AND ')}`).get(...args).c;
    const rows = this.db
      .prepare(`SELECT * FROM notes_index WHERE ${where.join(' AND ')} ORDER BY pinned DESC, ${order} LIMIT ? OFFSET ?`)
      .all(...args, lim, off);
    return { workspace: workspaceId, total, limit: lim, offset: off, notes: rows.map((r) => this.#row(r)) };
  }

  async search(agent, { workspace, q, limit = 20 } = {}) {
    const workspaceId = this.resolveWorkspace(agent, workspace);
    if (typeof q !== 'string' || !q.trim()) throw new ApiError(400, 'query_required', 'q is required');
    await this.refreshIndex(workspaceId);
    // Quote each term so user input never becomes FTS syntax; prefix-match the last one.
    const terms = q.trim().split(/\s+/).filter(Boolean).slice(0, 12).map((t) => `"${t.replace(/"/g, '""')}"`);
    terms[terms.length - 1] += '*';
    const lim = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const rows = this.stmts.search.all(terms.join(' '), workspaceId, lim);
    return {
      workspace: workspaceId,
      query: q,
      results: rows.map((r) => ({ ...this.#row(r), snippet: r.snippet })),
    };
  }

  async read(agent, { workspace, ref }) {
    const workspaceId = this.resolveWorkspace(agent, workspace);
    await this.refreshIndex(workspaceId);
    const row = this.#find(workspaceId, ref);
    const { text } = await this.#readFile(workspaceId, row.path);
    const { fmLines, body } = splitNote(text);
    return { workspace: workspaceId, ...this.#row(row), frontmatter: parseMeta(fmLines), content: body };
  }

  async changes(agent, { workspace, since, limit = 100, waitSeconds = 0, signal } = {}) {
    const workspaceId = this.resolveWorkspace(agent, workspace);
    const sinceId = /^\d+$/.test(String(since ?? '')) ? Number(since) : parseCursor(since);
    const lim = Math.min(Math.max(Number(limit) || 100, 1), 1000);
    let rows = this.stmts.changes.all(workspaceId, sinceId, lim);
    const wait = Math.min(Math.max(Number(waitSeconds) || 0, 0), 60);
    if (!rows.length && wait > 0) {
      await this.waitForChange(workspaceId, wait * 1000, signal);
      rows = this.stmts.changes.all(workspaceId, sinceId, lim);
    }
    if (rows.length) await this.refreshIndex(workspaceId);
    // Re-read note ids/titles after the index refresh.
    rows = rows.length ? this.stmts.changes.all(workspaceId, sinceId, lim) : rows;
    const last = rows.length ? rows[rows.length - 1].id : null;
    return {
      workspace: workspaceId,
      changes: rows.map((r) => ({
        cursor: cursorFromId(r.id),
        path: r.path,
        kind: r.path.endsWith('.md') ? 'note' : 'attachment',
        op: r.op,
        id: r.note_id ?? null,
        title: r.title ?? null,
        rev: r.sha256 ?? null,
        actor: r.actor_device_id,
        at: new Date(r.created_at_ms).toISOString(),
      })),
      next_cursor: last !== null ? cursorFromId(last) : cursorFromId(sinceId),
      latest_cursor: this.store.getNextCursor(workspaceId),
      has_more: rows.length === lim,
    };
  }

  waitForChange(workspaceId, ms, signal) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.store.events.off('change', onChange);
        signal?.removeEventListener?.('abort', done);
        resolve();
      };
      const onChange = (e) => {
        if (e.workspaceId === workspaceId) done();
      };
      const timer = setTimeout(done, ms);
      this.store.events.on('change', onChange);
      signal?.addEventListener?.('abort', done);
    });
  }

  // --- writes ---

  #requireWrite(agent) {
    if (agent?.scope !== 'write') throw new ApiError(403, 'read_only_token', 'this token has read-only scope');
  }

  #serialized(fn) {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.catch(() => {});
    return run;
  }

  async #readFile(workspaceId, relPath) {
    const full = resolveWorkspaceFilePath(this.config.workspacesRoot, workspaceId, relPath);
    try {
      const buf = await fsp.readFile(full);
      return { full, buf, text: buf.toString('utf8'), rev: sha256Hex(buf) };
    } catch {
      throw new ApiError(404, 'note_not_found', `note file missing: ${relPath}`);
    }
  }

  async #commit(agent, workspaceId, relPath, text, op, noteId) {
    const buf = Buffer.from(text, 'utf8');
    if (buf.length > this.config.bodyLimitBytes) throw new ApiError(413, 'content_too_large', 'note too large');
    const full = resolveWorkspaceFilePath(this.config.workspacesRoot, workspaceId, relPath);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    const tmp = `${full}.tmp-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tmp, buf);
    await fsp.rename(tmp, full);
    const now = Date.now();
    const rev = sha256Hex(buf);
    this.store.ensureWorkspace(workspaceId, now);
    this.store.applyUpsert({
      workspaceId,
      path: relPath,
      sha256: rev,
      size: buf.length,
      mtimeMs: now,
      actorDeviceId: `agent:${agent.name}`,
      nowMs: now,
    });
    this.stmts.audit.run({
      token_id: agent.tokenId ?? null,
      agent_name: agent.name,
      workspace_id: workspaceId,
      op,
      path: relPath,
      note_id: noteId,
      sha256: rev,
      created_at_ms: now,
    });
    await this.refreshIndex(workspaceId);
    return rev;
  }

  async create(agent, { workspace, content = '', title, tags, pinned } = {}) {
    this.#requireWrite(agent);
    const workspaceId = this.resolveWorkspace(agent, workspace);
    if (typeof content !== 'string') throw new ApiError(400, 'invalid_content', 'content must be a string');
    let body = content.replace(/\r\n/g, '\n');
    if (title && typeof title === 'string') {
      const t = title.trim();
      if (t && titleOf(body) !== t) body = `# ${t}\n\n${body}`;
    }
    if (!body.trim()) throw new ApiError(400, 'empty_note', 'content or title is required');
    const tagList = tags === undefined ? [] : normalizeTags(tags);
    return this.#serialized(async () => {
      const id = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      const fm = [`id: ${id}`, `created_at: ${nowIso}`, `updated_at: ${nowIso}`];
      if (tagList.length) fm.push(`tags: [${tagList.join(', ')}]`);
      if (pinned) fm.push('pinned: true');
      const relPath = `${filenameSlug(body)}-${id.slice(0, 8)}.md`;
      await this.#commit(agent, workspaceId, relPath, serialize(fm, body), 'create', id);
      return this.read(agent, { workspace: workspaceId, ref: id });
    });
  }

  /**
   * Edit a note. Exactly one body operation (content | append | prepend | section)
   * and/or metadata changes (tags | add_tags | remove_tags | pinned).
   * `rev` must match the current revision unless the change is append/prepend-only
   * or `force` is true; on mismatch a 409 with the current rev is returned.
   */
  async update(agent, { workspace, ref, rev, force = false, content, append, prepend, section, tags, add_tags, remove_tags, pinned } = {}) {
    this.#requireWrite(agent);
    const workspaceId = this.resolveWorkspace(agent, workspace);
    const bodyOps = [content, append, prepend, section].filter((v) => v !== undefined && v !== null);
    if (bodyOps.length > 1) throw new ApiError(400, 'one_body_op', 'use only one of content, append, prepend, section');
    const metaChange = [tags, add_tags, remove_tags, pinned].some((v) => v !== undefined && v !== null);
    if (!bodyOps.length && !metaChange) throw new ApiError(400, 'nothing_to_change', 'no changes given');
    const additive = (append !== undefined || prepend !== undefined) && !metaChange;
    if (!force && !additive && !rev) {
      throw new ApiError(428, 'rev_required', 'pass the rev you read (or force: true) to avoid overwriting newer changes');
    }

    return this.#serialized(async () => {
      await this.refreshIndex(workspaceId);
      const row = this.#find(workspaceId, ref);
      const current = await this.#readFile(workspaceId, row.path);
      if (!force && rev && rev !== current.rev) {
        throw new ApiError(409, 'rev_mismatch', 'the note changed since you read it; read it again and retry', {
          current_rev: current.rev,
        });
      }
      const { fmLines, body } = splitNote(current.text);
      const lines = fmLines ? [...fmLines] : [];
      const meta = parseMeta(fmLines);
      if (!meta.id) {
        meta.id = row.note_id || crypto.randomUUID();
        setFmKey(lines, 'id', meta.id);
        if (!meta.created_at) setFmKey(lines, 'created_at', new Date().toISOString());
      }

      let newBody = body;
      const str = (v, name) => {
        if (typeof v !== 'string') throw new ApiError(400, 'invalid_' + name, `${name} must be a string`);
        return v.replace(/\r\n/g, '\n');
      };
      if (content !== undefined && content !== null) newBody = str(content, 'content');
      else if (append !== undefined && append !== null) {
        newBody = `${body.replace(/\n+$/, '')}\n\n${str(append, 'append').replace(/^\n+/, '')}`;
      } else if (prepend !== undefined && prepend !== null) {
        // Keep the title line first when the note starts with a heading.
        const p = str(prepend, 'prepend').replace(/\n+$/, '');
        const bl = body.split('\n');
        if (/^#\s+/.test(bl[0] ?? '')) newBody = [bl[0], '', p, ...bl.slice(1)].join('\n');
        else newBody = `${p}\n\n${body}`;
      } else if (section !== undefined && section !== null) {
        if (typeof section !== 'object' || typeof section.heading !== 'string') {
          throw new ApiError(400, 'invalid_section', 'section must be { heading, content }');
        }
        newBody = replaceSection(body, section.heading, str(section.content ?? '', 'section.content'));
      }
      if (!newBody.trim()) throw new ApiError(400, 'empty_note', 'a note cannot be emptied; there is no delete yet');

      let tagList = meta.tags;
      if (tags !== undefined && tags !== null) tagList = normalizeTags(tags);
      if (add_tags) tagList = normalizeTags([...tagList, ...normalizeTags(add_tags)]);
      if (remove_tags) {
        const rm = normalizeTags(remove_tags).map((t) => t.toLowerCase());
        tagList = tagList.filter((t) => !rm.includes(t.toLowerCase()));
      }
      setFmKey(lines, 'tags', tagList.length ? `[${tagList.join(', ')}]` : null);
      if (pinned !== undefined && pinned !== null) {
        setFmKey(lines, 'pinned', pinned ? 'true' : null);
        if (!pinned) setFmKey(lines, 'pin_order', null);
      }
      setFmKey(lines, 'updated_at', new Date().toISOString());

      const text = serialize(lines, newBody);
      if (text === current.text) return this.read(agent, { workspace: workspaceId, ref: meta.id });
      await this.#commit(agent, workspaceId, row.path, text, 'update', meta.id);
      return this.read(agent, { workspace: workspaceId, ref: meta.id });
    });
  }
}
