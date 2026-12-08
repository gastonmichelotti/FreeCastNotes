# FreeCast Notes para agentes (CLI y MCP)

FreeCast Notes se puede usar desde agentes como Claude Code, Claude Desktop, Cursor o un bot propio. Todo pasa por el **sync hub**: un agente lee y escribe la copia del hub y la app de la Mac recibe los cambios en su próximo sync, como si vinieran de otro dispositivo.

Hay tres formas de entrar, y todas hacen lo mismo:

| Interfaz | Para qué | Dónde |
|---|---|---|
| API REST `/api/v1` | scripts, bots, integraciones | el hub |
| MCP remoto `/mcp` | Claude Code, Claude Desktop, Cursor y cualquier cliente MCP con HTTP | el hub |
| CLI `fcn` | terminal y agentes que usan bash | `cli/fcn.mjs` (Node 18+, sin dependencias) |

## 1. Crear un token por agente

En el servidor del hub, con el mismo entorno que usa el servicio (`SYNC_DATA_ROOT` o `SYNC_SQLITE_PATH`):

```bash
cd /home/freecast/app/sync-hub
npm run agent-token -- create --name claude-code --scope write
npm run agent-token -- create --name monitor --scope read --workspace gato-main
npm run agent-token -- list
npm run agent-token -- revoke --name monitor
```

- El token (`fcn_…`) se muestra **una sola vez**. En la base queda solo su hash.
- `read` permite listar, buscar, leer, ver cambios y estado. `write` además crea y edita.
- `--workspace` ata el token a un workspace. Sin eso, el agente usa `HUB_DEFAULT_WORKSPACE`, o el único workspace que exista, o el que pase en `?workspace=`.
- El `SYNC_TOKEN` de la app **no** sirve para la API de agentes, y un token de agente no sirve para `/sync/*`.
- Cada escritura queda auditada con el nombre del agente (tabla `agent_audit`, y las últimas aparecen en `status`).

## 2. Conectar un cliente MCP

Endpoint: `https://<tu-hub>/mcp` (Streamable HTTP), header `Authorization: Bearer <token>`.

Claude Code:

```bash
claude mcp add --transport http freecast https://notes.tudominio.com/mcp \
  --header "Authorization: Bearer fcn_xxx"
```

Configuración JSON genérica:

```json
{ "mcpServers": { "freecast": { "type": "http", "url": "https://notes.tudominio.com/mcp",
  "headers": { "Authorization": "Bearer fcn_xxx" } } } }
```

Herramientas: `status`, `list_notes`, `search_notes`, `read_note`, `get_changes` y, con token `write`, `create_note` y `update_note`.

> Los conectores personalizados de claude.ai (web/app) piden OAuth, que el hub todavía no implementa. Claude Code, Claude Desktop vía config y Cursor funcionan con el header.

## 3. Usar la CLI

```bash
# instalar (en cualquier máquina con Node 18+)
npm install -g ./cli          # desde un clon del repo; o: node cli/fcn.mjs ...
fcn login --url https://notes.tudominio.com --token fcn_xxx

fcn status                     # devices, último sync, errores, conflictos
fcn ls --tag trabajo
fcn search reunión planificación
fcn cat <id>                   # Markdown del cuerpo
fcn show <id>                  # JSON con metadatos y rev
fcn new --title "Idea" --tag bot "texto"     # o: echo texto | fcn new --title Idea -
fcn append <id> "una línea más"
fcn edit <id> --rev <rev> --section "Pendientes" --content "- uno"
fcn tag <id> --add urgente --remove viejo
fcn changes --since srv-000000120 --wait 30
fcn watch                      # una línea JSON por cambio, en vivo
```

`--json` en cualquier comando devuelve la respuesta cruda. Código de salida 3 = la nota cambió mientras tanto (conflicto).

## 4. Reglas que conviene que el agente conozca

- Una nota se identifica por `id` (UUID estable). `path` es el nombre del archivo en el vault.
- La primera línea de la nota es su título. Los tags y el pin viven en el frontmatter; la API los mantiene en el formato que lee la app.
- **Control de versiones optimista:** cada lectura devuelve `rev`. Reemplazar el cuerpo o una sección exige mandar ese `rev`; si la nota cambió, la respuesta es `409 rev_mismatch` con `current_rev`, y el agente tiene que volver a leer y rehacer su cambio. `append`, `prepend`, tags y pin no lo necesitan porque se aplican sobre la versión actual.
- **Cambios:** `GET /api/v1/changes?since=<cursor>` devuelve lo que cambió después del cursor (por cualquier dispositivo o agente, campo `actor`). Con `wait=N` (hasta 60 s) espera al próximo cambio. `GET /api/v1/events` es lo mismo como stream SSE.
- Borrar notas no está soportado todavía: el sync actual no propaga borrados del hub a los dispositivos.
- Si alguien edita la misma nota en la Mac mientras está offline, al sincronizar gana la versión con la fecha de modificación más nueva (regla actual del sync) y el hub registra el conflicto, visible en `status`.

## 5. Referencia de la API REST

Todas las rutas llevan `Authorization: Bearer <token>` y aceptan `?workspace=<id>`.

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/api/v1/status` | hub, cantidad de notas, cursor actual, devices, conflictos y escrituras recientes |
| GET | `/api/v1/notes` | `tag`, `pinned`, `updated_since`, `sort=modified\|created\|title`, `limit`, `offset` |
| GET | `/api/v1/search?q=` | búsqueda de texto (sin acentos, prefijo en la última palabra), con `snippet` |
| GET | `/api/v1/notes/:ref` | `ref` = id o path `.md` (URL-encoded). Devuelve `content`, `rev`, metadatos |
| POST | `/api/v1/notes` | `{ content, title?, tags?, pinned? }` → 201 |
| PATCH | `/api/v1/notes/:ref` | `{ rev?, force?, content \| append \| prepend \| section:{heading,content}, tags?, add_tags?, remove_tags?, pinned? }` |
| GET | `/api/v1/changes` | `since`, `limit`, `wait` |
| GET | `/api/v1/events` | SSE: eventos `ready` y `change` |

Errores: `{ "error": "<código>", "message": "…" }` con 400, 401, 403 (`read_only_token`, `workspace_forbidden`), 404, 409 (`rev_mismatch`), 413, 422 (`section_not_found`), 428 (`rev_required`).
