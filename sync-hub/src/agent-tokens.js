import crypto from 'node:crypto';

// Agent tokens are shown once at creation and stored only as a SHA-256 hash.
const TOKEN_PREFIX = 'fcn_';
const NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export class AgentTokens {
  constructor(db) {
    this.db = db;
    this.stmts = {
      insert: db.prepare(`
        INSERT INTO agent_tokens (id, name, token_hash, scope, workspace_id, created_at_ms)
        VALUES (@id, @name, @token_hash, @scope, @workspace_id, @created_at_ms)
      `),
      byHash: db.prepare(`
        SELECT id, name, scope, workspace_id, revoked_at_ms FROM agent_tokens WHERE token_hash = ?
      `),
      touch: db.prepare(`UPDATE agent_tokens SET last_used_at_ms = ? WHERE id = ?`),
      list: db.prepare(`
        SELECT id, name, scope, workspace_id, created_at_ms, last_used_at_ms, revoked_at_ms
        FROM agent_tokens ORDER BY created_at_ms
      `),
      revoke: db.prepare(`
        UPDATE agent_tokens SET revoked_at_ms = ? WHERE (name = ? OR id = ?) AND revoked_at_ms IS NULL
      `),
    };
  }

  create({ name, scope = 'read', workspaceId = null, nowMs = Date.now() }) {
    if (!NAME_RE.test(name ?? '')) throw new Error('Invalid agent name (use letters, digits, . _ -)');
    if (!['read', 'write'].includes(scope)) throw new Error('scope must be read or write');
    const token = TOKEN_PREFIX + crypto.randomBytes(24).toString('base64url');
    const id = crypto.randomUUID();
    this.stmts.insert.run({
      id,
      name,
      token_hash: hashToken(token),
      scope,
      workspace_id: workspaceId,
      created_at_ms: nowMs,
    });
    return { id, name, scope, workspaceId, token };
  }

  /** Returns the agent identity for a bearer token, or null. */
  verify(token, nowMs = Date.now()) {
    if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX)) return null;
    const row = this.stmts.byHash.get(hashToken(token));
    if (!row || row.revoked_at_ms) return null;
    // Throttle last-used writes to once a minute per token.
    if (!this._lastTouch) this._lastTouch = new Map();
    const prev = this._lastTouch.get(row.id) ?? 0;
    if (nowMs - prev > 60_000) {
      this._lastTouch.set(row.id, nowMs);
      this.stmts.touch.run(nowMs, row.id);
    }
    return { tokenId: row.id, name: row.name, scope: row.scope, workspaceId: row.workspace_id ?? null };
  }

  list() {
    return this.stmts.list.all();
  }

  revoke(nameOrId, nowMs = Date.now()) {
    return this.stmts.revoke.run(nowMs, nameOrId, nameOrId).changes;
  }
}
