// The MCP server (POST /api/v1/mcp, docs/api.md): stateless Streamable HTTP, JSON answers
import { builtinOf, isBuiltin, listOf, listsOf, setItem } from './lists';
import { canonKey } from './mapping';
import { historyPage, upNextOf } from './page';
import { statsOf, type Period } from './stats';
import { KEY } from './titles';

export type Internal = (req: Request, url: URL, method: string, uid: string) => Promise<Response | null>;
type Args = Record<string, unknown>;
type Tool = { name: string; description: string; inputSchema: object; annotations: object; run: (a: Args, uid: string, page: Page) => Promise<unknown> };
type Page = (method: string, path: string, body?: unknown) => Promise<unknown>;

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const READ = { readOnlyHint: true, openWorldHint: false }, WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const ASKED = ' Only when the user asks for it.';
const key = { type: 'string', description: "a title's key from search, e.g. tmdb:movie:603" };
const obj = (properties: Record<string, object> = {}, required: string[] = []) => ({ type: 'object', properties, required });
const int = (v: unknown, d: number) => (Number.isInteger(v) ? v as number : d);
class Fail extends Error {}
const keyOf = (k: unknown) => { if (typeof k !== 'string' || !KEY.test(k)) throw new Fail('bad key: use one from search'); return k; };

const TOOLS: Tool[] = [
  { name: 'search', description: 'Find movies, shows and anime by name. Each result has its key (used by every other tool) and whether the user plans, watched or rated it.',
    inputSchema: obj({ query: { type: 'string' } }, ['query']), annotations: READ,
    run: (a, _, page) => page('GET', `/search?q=${encodeURIComponent(String(a.query ?? ''))}`) },
  { name: 'title', description: "A title's details, the user's plays and rating; with season, that season's episodes and which the user watched.",
    inputSchema: obj({ key, season: { type: 'integer', minimum: 0 } }, ['key']), annotations: READ,
    run: (a, _, page) => page('GET', `/title/${encodeURIComponent(keyOf(a.key))}${a.season == null ? '' : `/season/${int(a.season, 0)}`}`) },
  { name: 'up_next', description: "The next episode of each show the user is watching, and unwatched episodes of what they follow airing in the coming week.",
    inputSchema: obj(), annotations: READ, run: (_, uid) => upNextOf(uid) },
  { name: 'history', description: 'The user\'s plays, newest first (season and episode -1 for a movie; approx 1: date unknown). Pass next back as cursor for older ones.',
    inputSchema: obj({ period: { enum: ['month', 'year', 'all'] }, cursor: { type: 'string' } }), annotations: READ,
    run: async (a, uid) => {
      const [before, id] = /^\d+:\d+$/.test(String(a.cursor)) ? String(a.cursor).split(':').map(Number) : [Date.now() + 86400000, 0];
      const { plays, more } = await historyPage(uid, before, id, a.period === 'year' || a.period === 'all' ? a.period : 'month', 50), last = plays.at(-1);
      return { plays, next: more && last ? `${last.at}:${last.id}` : null };
    } },
  { name: 'lists', description: "The user's lists, lists they follow, and the built-in ones: plan (Plan to watch), watched and rated.",
    inputSchema: obj(), annotations: READ, run: async (_, uid) => { const { genres: _g, ...l } = await listsOf(uid); return l; } },
  { name: 'list', description: "A list's titles by its id from lists (plan, watched, rated or a list's id), 50 at a time from offset.",
    inputSchema: obj({ id: { type: 'string' }, offset: { type: 'integer', minimum: 0 } }, ['id']), annotations: READ,
    run: async (a, uid) => {
      const id = String(a.id ?? ''), l = isBuiltin(id) ? await builtinOf(uid, id) : await listOf(uid, id), from = Math.max(0, int(a.offset, 0));
      if (!l) throw new Fail('no such list');
      return { ...l, total: l.items.length, offset: from, items: l.items.slice(from, from + 50) };
    } },
  { name: 'stats', description: "The user's watching stats: time watched, plays, top genres.",
    inputSchema: obj({ period: { type: 'string', description: '12m (default), all, or a year such as 2026' } }), annotations: READ,
    run: (a, uid) => statsOf(uid, (/^(12m|all|\d{4})$/.test(String(a.period)) ? a.period : '12m') as Period) },
  { name: 'watchlist', description: `Add a title to Plan to watch, or with on false take it off.${ASKED}`,
    inputSchema: obj({ key, on: { type: 'boolean' } }, ['key']), annotations: WRITE,
    run: (a, _, page) => page(a.on === false ? 'DELETE' : 'PUT', `/watchlist/${encodeURIComponent(keyOf(a.key))}`) },
  { name: 'list_item', description: `Add a title to one of the user's manual lists (id from lists), or with on false take it out.${ASKED}`,
    inputSchema: obj({ list: { type: 'string' }, key, on: { type: 'boolean' } }, ['list', 'key']), annotations: WRITE,
    run: async (a, uid) => { const r = await setItem(uid, String(a.list ?? ''), await canonKey(keyOf(a.key)), a.on !== false); if (r.error) throw new Fail(r.error); return r; } },
  { name: 'mark', description: `Mark a movie, or episodes of a season, watched (a play each); with watched false take the latest play off.${ASKED}`,
    inputSchema: obj({ key, season: { type: 'integer', minimum: 0 }, episodes: { type: 'array', items: { type: 'integer', minimum: 0 }, description: 'with season; none for a movie' },
      watched: { type: 'boolean' }, date: { type: 'string', description: 'YYYY-MM-DD, or unknown; leave out for now' } }, ['key']), annotations: { ...WRITE, destructiveHint: true },
    run: (a, _, page) => {
      if ((a.season == null) !== (a.episodes == null)) throw new Fail('season and episodes go together (neither for a movie)');
      const day = typeof a.date === 'string' && /^\d{4}-\d\d-\d\d$/.test(a.date) ? Date.parse(`${a.date}T12:00:00Z`) : NaN;
      if (a.date != null && a.date !== 'unknown' && !(day > 0)) throw new Fail('date: YYYY-MM-DD or unknown');
      const at = a.date === 'unknown' ? 'unknown' : day > 0 ? Math.min(day, Date.now()) : undefined;
      return page('POST', `/mark/${encodeURIComponent(keyOf(a.key))}`, { season: a.season ?? -1, episodes: a.episodes ?? [-1], watched: a.watched !== false, at });
    } },
  { name: 'rate', description: `Rate a title, season or episode 1-10, or with rating null take the rating off. Rating an unwatched movie marks it watched, date unknown.${ASKED}`,
    inputSchema: obj({ key, rating: { type: ['number', 'null'], minimum: 1, maximum: 10 }, season: { type: 'integer', minimum: 0 }, episode: { type: 'integer', minimum: 0 } }, ['key', 'rating']),
    annotations: { ...WRITE, destructiveHint: true },
    run: (a, _, page) => page('POST', `/rate/${encodeURIComponent(keyOf(a.key))}`, { rating: a.rating, season: a.season ?? -1, episode: a.episode ?? -1 }) },
];

// answers: no images, links, duplicates, guest stars, day counts or empty fields; ms times as ISO 8601
const DROP = new Set(['poster', 'posters', 'backdrop', 'backdrops', 'photo', 'logo', 'still', 'watch', 'url', 'link', 'ratingSrc', 'similarKeys',
  'collectionKeys', 'guests', 'days']);
const lean = (v: unknown): unknown => Array.isArray(v) ? v.map(lean) : v && typeof v === 'object'
  ? Object.fromEntries(Object.entries(v).filter(([k, x]) => x != null && !DROP.has(k)).map(([k, x]) => [k, lean(x)]))
  : typeof v === 'number' && v > 1e12 && v < 1e13 ? new Date(v).toISOString() : v;

const rpc = (id: unknown, r: { result: unknown } | { error: { code: number; message: string } }, status = 200) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', id, ...r }), { status, headers: { 'content-type': 'application/json' } });

export async function mcp(req: Request, uid: string, internal: Internal): Promise<Response> {
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  const v = req.headers.get('mcp-protocol-version');
  if (v && !VERSIONS.includes(v)) return rpc(null, { error: { code: -32600, message: `unsupported protocol version ${v}` } }, 400);
  const m = await req.json().catch(() => null) as { id?: unknown; method?: unknown; params?: Args } | null;
  if (!m || typeof m !== 'object' || Array.isArray(m)) return rpc(null, { error: { code: -32700, message: 'parse error' } }, 400);
  if (m.id == null) return new Response(null, { status: 202 });   // notification
  const p = m.params || {};
  if (m.method === 'initialize') return rpc(m.id, { result: { protocolVersion: VERSIONS.includes(String(p.protocolVersion)) ? p.protocolVersion : VERSIONS[0],
    capabilities: { tools: {} }, serverInfo: { name: 'listick', version: '1' } } });
  if (m.method === 'ping') return rpc(m.id, { result: {} });
  if (m.method === 'tools/list') return rpc(m.id, { result: { tools: TOOLS.map(({ run: _, ...t }) => t) } });
  if (m.method !== 'tools/call') return rpc(m.id, { error: { code: -32601, message: 'method not found' } });
  const tool = TOOLS.find((t) => t.name === p.name);
  if (!tool) return rpc(m.id, { error: { code: -32602, message: `unknown tool: ${String(p.name)}` } });
  // a page route's JSON, or its error as the tool's
  const page: Page = async (method, path, body) => {
    const url = new URL(path, 'http://listick.internal');
    const res = await internal(new Request(url, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json' } }), url, method, uid);
    const data = await res?.json().catch(() => null);
    if (!res || res.status >= 400) throw new Fail(String(data?.error || `failed (${res?.status ?? 404})`));
    return data;
  };
  try {
    const out = await tool.run(p.arguments && typeof p.arguments === 'object' ? p.arguments as Args : {}, uid, page);
    return rpc(m.id, { result: { content: [{ type: 'text', text: JSON.stringify(lean(out)) }] } });
  } catch (e) {
    if (e instanceof Fail) return rpc(m.id, { result: { content: [{ type: 'text', text: e.message }], isError: true } });
    throw e;
  }
}
