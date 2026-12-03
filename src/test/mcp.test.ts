// The MCP server (/api/v1/mcp): its key, the protocol, and that its writes land where the page's do
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { pool } from '@/db';
import { q } from '@/server/db';
import { addTitles, addUser, api, resetDb, signIn, title } from './helpers';

const MATRIX = 'tmdb:movie:603', SHOW = 'tmdb:tv:1399';
let key = '', uid = '';

before(async () => {
  await resetDb();
  uid = await addUser('alice');
  await addTitles(title(MATRIX, { title: 'The Matrix' }), title(SHOW, { title: 'Game of Thrones', episodes: 73 }));
  key = await keyFor('alice', 'mcp');
});
after(() => pool.end());

async function keyFor(user: string, app: string, ip?: string) {
  const me = await signIn(user, undefined, ip);
  return (await me.post(`/api/account/apikey/${app}`)).json.apiKeys.find((k: { id: string }) => k.id === app).key as string;
}
let id = 0;
const send = (method: string, params?: unknown, k = key, headers: Record<string, string> = {}) =>
  api('/api/v1/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: ++id, method, params }, headers: { authorization: `Bearer ${k}`, ...headers } });
// a tool's answer: its JSON, or its error text
async function call(name: string, args: Record<string, unknown> = {}, k = key) {
  const r = (await send('tools/call', { name, arguments: args }, k)).json.result;
  return r.isError ? { error: r.content[0].text as string } : { data: JSON.parse(r.content[0].text) };
}

describe('MCP server', () => {
  test('opens only with an MCP key, and not from another site', async () => {
    assert.equal((await send('ping', undefined, '')).status, 401);
    assert.equal((await send('ping', undefined, await keyFor('alice', 'calendar'))).status, 403);
    assert.equal((await send('ping', undefined, key, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await send('ping')).status, 200);
    assert.equal((await api('/api/v1/mcp', { headers: { authorization: `Bearer ${key}` } })).status, 405);
  });

  test('speaks the protocol', async () => {
    const init = (await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })).json.result;
    assert.equal(init.protocolVersion, '2025-06-18');
    assert.equal((await send('initialize', { protocolVersion: '1999-01-01' })).json.result.protocolVersion, '2025-11-25');
    assert.equal((await api('/api/v1/mcp', { method: 'POST', body: { jsonrpc: '2.0', method: 'notifications/initialized' }, headers: { authorization: `Bearer ${key}` } })).status, 202);
    assert.equal((await send('ping', undefined, key, { 'mcp-protocol-version': '1999-01-01' })).status, 400);
    const tools = (await send('tools/list')).json.result.tools as { name: string; annotations: { readOnlyHint: boolean } }[];
    assert.ok(tools.find((t) => t.name === 'search')!.annotations.readOnlyHint);
    assert.ok(!tools.find((t) => t.name === 'mark')!.annotations.readOnlyHint);
    assert.equal((await send('tools/call', { name: 'nope' })).json.error.code, -32602);
  });

  test('the watchlist, marks, ratings and lists change as on the page', async () => {
    assert.ok(!(await call('watchlist', { key: MATRIX })).error);
    assert.deepEqual((await call('list', { id: 'plan' })).data.items.map((t: { key: string }) => t.key), [MATRIX]);
    assert.ok(!(await call('watchlist', { key: MATRIX, on: false })).error);
    assert.equal((await call('list', { id: 'plan' })).data.total, 0);

    assert.ok(!(await call('mark', { key: SHOW, season: 1, episodes: [1, 2], date: '2026-01-02' })).error);
    const h = (await call('history', { period: 'all' })).data;
    assert.deepEqual(h.plays.map((p: { season: number; episode: number }) => [p.season, p.episode]), [[1, 2], [1, 1]]);
    assert.match(h.plays[0].at, /^2026-01-02T/, 'times as ISO 8601');
    assert.ok((await call('mark', { key: SHOW, season: 1 })).error);
    assert.ok((await call('mark', { key: MATRIX, date: 'last friday' })).error);

    assert.ok(!(await call('rate', { key: MATRIX, rating: 8.5 })).error);
    assert.equal((await q.one<{ rating: number }>("select rating from ratings where key = ?", MATRIX))!.rating, 8.5);
    assert.ok((await call('rate', { key: MATRIX, rating: 11 })).error, 'out of range');
    assert.ok((await call('title', { key: 'imdb:tt0133093' })).error, 'a bad key');

    assert.equal((await call('list_item', { list: 'nope-nope', key: MATRIX })).error, 'no such list');
    await q.run("insert into lists (id, user_id, name, kind, media, position, created_at) values ('smart-1', ?, 'New', 'smart', 'movies', 1, 0)", uid);
    assert.equal((await call('list_item', { list: 'smart-1', key: MATRIX })).error, 'only manual lists take titles');
    assert.ok(Array.isArray((await call('up_next')).data.upNext));
    assert.ok((await call('lists')).data.builtin.plan);
    assert.ok((await call('stats', { period: 'all' })).data);
  });

  test("another user's key sees only their own", async () => {
    await addUser('bob');
    const bob = await keyFor('bob', 'mcp', '198.51.100.2');
    assert.deepEqual((await call('history', { period: 'all' }, bob)).data.plays, []);
  });
});
