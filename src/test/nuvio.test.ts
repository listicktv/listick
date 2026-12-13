// Nuvio: account sign-in and sync, addon events.
import assert from 'node:assert/strict';
import { after, before, describe, mock, test } from 'node:test';
import { pool } from '@/db';
import { q } from '@/server/db';
import { nuvioManifest, refreshNuvio } from '@/server/nuvio';
import { resumeOf } from '@/server/resume';
import { watchingOf } from '@/server/watching';
import { setProfile } from '@/server/store';
import { addTitles, addUser, api, calls, fixtures, resetDb, signIn, title } from './helpers';

const now = Date.now();
let me: Awaited<ReturnType<typeof signIn>>, uid = '';
const marked = (from: number) => [
  { event_id: from, operation: 'upsert', content_id: 'tmdb:603', content_type: 'movie', title: 'The Matrix', season: null, episode: null, watched_at: now - 60000 },
  { event_id: from + 1, operation: 'upsert', content_id: 'tmdb:1396', content_type: 'series', title: 'Breaking Bad', season: 1, episode: 2, watched_at: now - 30000 },
  { event_id: from + 2, operation: 'upsert', content_id: 'tmdb:1396', content_type: 'series', title: 'Breaking Bad', season: 1, episode: 1, watched_at: now - 86400000 * 400 },
  { event_id: from + 3, operation: 'delete', content_id: 'tmdb:1396', content_type: 'series', title: 'Breaking Bad', season: 1, episode: 3, watched_at: now },
];
const nuvio = (events: unknown[]) => fixtures({
  '/.well-known/nuvio': { publishable_key: 'pk' },
  'start_tv_login_session': [{ code: 'c1', web_url: 'https://nuvio.tv/tv-login?code=c1', expires_at: new Date(now + 300000).toISOString() }],
  'poll_tv_login_session': [{ status: 'approved' }],
  'tv-logins-exchange': { access_token: 'a', refresh_token: 'r', expires_in: 3600 },
  'sync_pull_watched_items_delta': events,
  'sync_pull_watch_progress': [
    { progress_key: 'tmdb:1396:1:3', content_id: 'tmdb:1396', content_type: 'series', season: 1, episode: 3, position: 20 * 60000, duration: 47 * 60000, last_watched: now - 10000 },
  ],
  '/3/tv/1396': { id: 1396, seasons: [{ season_number: 1, episode_count: 7 }] },
});
const plays = () => q.all<{ key: string; season: number; episode: number; source: string }>('select key, season, episode, source from history where user_id = ? order by watched_at', uid);

before(async () => {
  await resetDb();
  nuvio(marked(1));
  uid = await addUser('nina');
  await setProfile(uid, { tracking_since: now - 86400000 });
  await addTitles(title('tmdb:movie:603', { title: 'The Matrix' }), title('tmdb:tv:1396', { title: 'Breaking Bad' }));
  me = await signIn('nina', 'password-123', '198.51.100.70');
  mock.timers.enable({ apis: ['Date'], now });
});
after(() => { mock.timers.reset(); return pool.end(); });

describe('Nuvio', () => {
  test('Connect gives the nuvio.tv link; once approved there, Listick keeps the session', async () => {
    assert.equal((await me.post('/api/account/nuvio', { start: true })).json.nuvio.url, 'https://nuvio.tv/tv-login?code=c1');
    assert.deepEqual((await me.post('/api/account/nuvio', { poll: true })).json.nuvio, { on: true, expired: false, last: null });
  });
  test('what Nuvio had marked before connecting is no play; stopped part-way, Continue watching', async () => {
    await refreshNuvio(uid);
    assert.deepEqual(await plays(), []);
    assert.deepEqual((await resumeOf(uid)).map((r) => [r.key, r.se, r.ep, r.pct, r.source]), [['tmdb:tv:1396', 1, 3, 43, 'nuvio']]);
  });
  test('marked watched since becomes a play (not before tracking started, not unmarking); read at most every 30 s', async () => {
    nuvio(marked(5));
    await refreshNuvio(uid);
    assert.equal(calls.length, 0, 'within 30 s of the last read');
    mock.timers.tick(31000);
    await refreshNuvio(uid);
    assert.deepEqual(await plays(), [{ key: 'tmdb:movie:603', season: -1, episode: -1, source: 'nuvio' }, { key: 'tmdb:tv:1396', season: 1, episode: 2, source: 'nuvio' }]);
    assert.equal((await me.get('/api/account')).json.nuvio.last.name, 'Breaking Bad · S1 E2');
  });
  test('Disconnect forgets it all', async () => {
    assert.equal((await me.post('/api/account/nuvio', { disconnect: true })).json.nuvio, null);
    assert.equal((await resumeOf(uid)).length, 0);
  });
});

describe('Nuvio addon', () => {
  let key = '';
  const event = (resource: string, type: string, id: string, extra: string, k = key) => api(`/api/v1/nuvio/${k}/${resource}/${type}/${encodeURIComponent(id)}/${extra}.json`);
  const MIN = 60000;
  test('its address opens the manifest, asking for player and library events; other keys get nothing', async () => {
    key = (await me.post('/api/account/apikey/nuvio')).json.apiKeys.find((k: { id: string }) => k.id === 'nuvio').key;
    const m = (await api(`/api/v1/nuvio/${key}/manifest.json`)).json;
    assert.deepEqual(m.resources.map((r: { name: string }) => r.name), ['player', 'library']);
    const lists = (await me.post('/api/account/apikey/catalogs')).json.apiKeys.find((k: { id: string }) => k.id === 'catalogs').key;
    assert.equal((await api(`/api/v1/nuvio/${lists}/manifest.json`)).status, 404, 'a key without plays');
    assert.equal((await event('player', 'series', 'tmdb:1396:1:4', 'action=start&currentTime=0&duration=0', 'not-a-real-key-123')).status, 404);
  });
  test('start: playing now, its place moving on; pause partway: no longer playing, Continue watching from 2 min in', async () => {
    await event('player', 'series', 'tmdb:1396:1:4', `action=start&currentTime=0&duration=${47 * MIN}`);
    assert.deepEqual((await watchingOf(uid)).map((w) => [w.source, w.key, w.se, w.ep, w.pct]), [['nuvio', 'tmdb:tv:1396', 1, 4, 0]]);
    mock.timers.tick(10 * MIN);
    assert.equal((await watchingOf(uid))[0].pct, 21, 'its place moves on while it plays');
    await event('player', 'series', 'tmdb:1396:1:4', `action=pause&currentTime=${20 * MIN}&duration=${47 * MIN}`);
    assert.deepEqual(await watchingOf(uid), []);
    assert.deepEqual((await resumeOf(uid)).map((r) => [r.key, r.se, r.ep, r.pct]), [['tmdb:tv:1396', 1, 4, 43]]);
  });
  test('stopped from 90 % in, or marked watched in Nuvio: a play', async () => {
    const before = (await plays()).length;
    mock.timers.tick(7 * 3600000);
    assert.equal((await event('player', 'series', 'tmdb:1396:1:4', `action=stop&currentTime=${45 * MIN}&duration=${47 * MIN}`)).json.recorded, 1);
    assert.equal((await event('library', 'series', 'tmdb:1396', `action=watched&videoId=${encodeURIComponent('tmdb:1396:1:5,tmdb:1396:1:6')}`)).json.recorded, 2);
    assert.equal((await event('library', 'movie', 'tmdb:603', 'action=watched')).json.recorded, 1);
    assert.equal((await event('library', 'movie', 'tmdb:603', 'action=unwatched')).json.recorded, 0);
    assert.equal((await plays()).length, before + 4);
    assert.equal((await me.get('/api/account')).json.nuvio, null, 'the addon alone: no account connected');
  });
  test('anime from the Kitsu addon (type anime), an episode and a film', async () => {
    assert.ok(nuvioManifest('x').types.includes('anime'));
    await event('player', 'anime', 'tmdb:1396:1:7', `action=start&currentTime=0&duration=${47 * MIN}`);
    assert.deepEqual((await watchingOf(uid)).map((w) => [w.key, w.se, w.ep]), [['tmdb:tv:1396', 1, 7]]);
    mock.timers.tick(7 * 3600000);
    assert.equal((await event('library', 'anime', 'tmdb:603', 'action=watched')).json.recorded, 1, 'a film without an episode');
    assert.equal((await event('library', 'series', 'tmdb:1396', 'action=watched')).json.recorded, 0, 'a show without its episodes is no film');
  });
});
