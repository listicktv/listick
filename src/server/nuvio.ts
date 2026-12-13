// Nuvio: the account (its sync server: plays, Continue watching) and the addon (player and library events: also playing now)
import { randomBytes } from 'node:crypto';
import { q } from './db';
import { saveResume } from './resume';
import { fetchJSON } from './sources';
import { getState, setState } from './store';
import { jellyfinNow, type Now } from './jellyfin';
import { getTitle } from './titles';
import { addStremioPlay, epOf, placeStremio, seriesOf, trackingSince } from './tracking';
import type { Place } from './types';

// shortcut: Nuvio's own server, profile 1
const BASE = 'https://api.nuvio.tv', LOGIN = 'https://nuvio.tv/tv-login', PROFILE = 1;
// live: past the backlog at connect
type Auth = { base: string; key: string; access: string; refresh: string; exp: number; cursor: number; live?: boolean; expired?: boolean };
type Pending = { base: string; key: string; code: string; nonce: string; url: string; exp: number };
type Tokens = { access_token?: string; refresh_token?: string; expires_in?: number };
// playing now: position (ms) at `at`, length
type NowAt = Now & { pos?: number; len?: number };

const post = <T>(base: string, key: string, path: string, body: unknown, token?: string) => fetchJSON<T>(`${base}${path}`, { method: 'POST', timeout: 10000,
  headers: { apikey: key, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
// the server's public client key
const keys = new Map<string, string>();
async function publicKey(base: string) {
  if (!keys.has(base)) {
    const d = await fetchJSON<{ publishable_key?: string }>(`${base}/.well-known/nuvio`);
    if (!d.publishable_key) throw new Error('Nuvio has no public key');
    keys.set(base, d.publishable_key);
  }
  return keys.get(base)!;
}
const authOf = (base: string, key: string, t: Tokens, cursor: number, live = false): Auth => {
  if (!t.access_token || !t.refresh_token) throw new Error('Nuvio gave no session');
  return { base, key, access: t.access_token, refresh: t.refresh_token, exp: Date.now() + (t.expires_in || 3600) * 1000, cursor, live };
};
// update only: a disconnect stays
const saveAuth = (uid: string, a: Auth) => q.run(`update sync_state set state = ?::jsonb where user_id = ? and source = 'nuvio' and item = 'auth'`, JSON.stringify(a), uid);

// ---- connecting ----
export async function nuvioStart(uid: string) {
  if (((await getState<Pending>(uid, 'nuvio', 'pending'))?.exp ?? 0) - Date.now() > 60000) return;
  const key = await publicKey(BASE), nonce = randomBytes(24).toString('hex');
  const [s] = await post<{ code?: string; web_url?: string; expires_at?: string }[]>(BASE, key, '/rest/v1/rpc/start_tv_login_session',
    { p_device_nonce: nonce, p_redirect_base_url: LOGIN, p_device_name: 'Listick' });
  if (!s?.code || !s.web_url?.startsWith(`${LOGIN}?`)) throw new Error('Nuvio did not start a sign-in');
  await setState(uid, 'nuvio', 'pending', { base: BASE, key, code: s.code, nonce, url: s.web_url, exp: Date.parse(s.expires_at || '') || Date.now() + 5 * 60000 } satisfies Pending);
}
// sign-in approved on nuvio.tv: session kept
export async function nuvioPoll(uid: string) {
  const p = await getState<Pending>(uid, 'nuvio', 'pending');
  if (!p) return;
  const [r] = Date.now() < p.exp ? await post<{ status?: string }[]>(p.base, p.key, '/rest/v1/rpc/poll_tv_login_session', { p_code: p.code, p_device_nonce: p.nonce }) : [{ status: 'expired' }];
  if (r?.status === 'approved') {
    const t = await post<Tokens>(p.base, p.key, '/functions/v1/tv-logins-exchange', { code: p.code, device_nonce: p.nonce });
    await trackingSince(uid);
    const old = await getState<Auth>(uid, 'nuvio', 'auth');
    await setState(uid, 'nuvio', 'auth', authOf(p.base, p.key, t, old?.cursor ?? 0, old?.live));
  } else if (r?.status !== 'expired') return;
  await setState(uid, 'nuvio', 'pending', null);
}
export const nuvioDisconnect = (uid: string) => q.run(`delete from sync_state where user_id = ? and source = 'nuvio'`, uid);
export async function nuvioStatus(uid: string) {
  const [a, p] = await Promise.all([getState<Auth>(uid, 'nuvio', 'auth'), getState<Pending>(uid, 'nuvio', 'pending')]);
  if (a) return { on: true, expired: !!a.expired, last: await getState<{ at: number; name: string }>(uid, 'nuvio', 'last') };
  return p && Date.now() < p.exp ? { on: false, url: p.url } : null;
}

// ---- the worker: every 30 s per user ----
type Watched = { event_id: number; operation: string; content_id: string; content_type: string; title: string; season: number | null; episode: number | null; watched_at: number };
type Progress = { progress_key: string; content_id: string; content_type: string; season: number | null; episode: number | null; position: number; duration: number; last_watched: number };
const polled = new Map<string, number>(), seen = new Map<string, number>();
export async function refreshNuvio(uid: string) {
  if (Date.now() - (polled.get(uid) ?? 0) < 30000) return;
  polled.set(uid, Date.now());
  let a = await getState<Auth>(uid, 'nuvio', 'auth');
  if (!a || a.expired) return;
  if (a.exp - Date.now() < 120000) {
    try { a = authOf(a.base, a.key, await post<Tokens>(a.base, a.key, '/auth/v1/token?grant_type=refresh_token', { refresh_token: a.refresh }), a.cursor, a.live); }
    catch (e) { if (/-> 40[01]$/.test(String((e as Error).message))) await saveAuth(uid, { ...a, expired: true }); throw e; }
    await saveAuth(uid, a);
  }
  const rpc = <T>(name: string, body: object) => post<T>(a!.base, a!.key, `/rest/v1/rpc/${name}`, { p_profile_id: PROFILE, ...body }, a!.access);

  // marked watched: a play each; not the backlog, before tracking start, or unmarking
  const since = await trackingSince(uid), wasLive = a.live;
  for (let page = 0; page < 5; page++) {
    const rows = await rpc<Watched[]>('sync_pull_watched_items_delta', { p_since_event_id: a.cursor, p_limit: 1000 });
    for (const r of rows) {
      const p = a.live && r.operation === 'upsert' && r.watched_at >= since ? await placeStremio(r.content_id, r.content_type === 'movie' || r.episode == null, r.season, r.episode) : null;
      if (p) await played(uid, p, r.watched_at);
      a.cursor = r.event_id;
    }
    if (rows.length < 1000) a.live = true;
    if (rows.length || a.live !== wasLive) await saveAuth(uid, a);
    if (rows.length < 1000) break;
  }

  // stopped 2 min to 90 % in: Continue watching; a seek while playing: playing now's position
  const playing = await getState<NowAt>(uid, 'nuvio', 'now');
  for (const r of await rpc<Progress[]>('sync_pull_watch_progress', { p_limit: 20 })) {
    const k = `${uid}|${r.progress_key}`;
    if (seen.get(k) === r.last_watched) continue;
    const p = await placeStremio(r.content_id, r.content_type === 'movie' || r.episode == null, r.season, r.episode);
    seen.set(k, r.last_watched);
    if (!p) continue;
    const pct = r.duration > 0 ? Math.min(100, Math.round((r.position / r.duration) * 100)) : null;
    if (playing && playing.key === p.key && playing.se === p.se && playing.ep === p.ep && r.last_watched > playing.at)
      await setState(uid, 'nuvio', 'now', { ...playing, at: r.last_watched, pos: r.position, len: r.duration || playing.len,
        until: r.last_watched + Math.max(10 * 60000, (r.duration || playing.len || 0) - r.position) } satisfies NowAt);
    else if (r.position >= 120000 && pct != null && pct < 90) await saveResume(uid, 'nuvio', { ...p, pct, at: r.last_watched });
  }
}

// ---- the addon ----
const IDS = ['tt', 'tmdb:', 'kitsu:', 'mal:', 'anilist:'], TYPES = ['movie', 'series', 'anime'];
export const nuvioManifest = (origin: string) => ({
  id: 'tv.listick.nuvio', version: '1.0.0', name: 'Listick Tracking', description: 'What you play in Nuvio, tracked on Listick', logo: `${origin}/icons/listick-192.png`,
  resources: ['player', 'library'].map((name) => ({ name, types: TYPES, idPrefixes: IDS })), types: TYPES, catalogs: [],
});
// a video id (tt…, tt…:se:ep, kitsu:…:ep) on its title and episode; no episode: a film
const placeVideo = (type: string, video: string) => {
  const [se, ep] = epOf(video), series = seriesOf(video);
  if (type === 'movie' || ep < 0) return placeStremio(video, true, null, null);
  return series ? placeStremio(series, false, se, ep) : Promise.resolve(null);
};
async function played(uid: string, p: Place, at: number) {
  if (!await addStremioPlay(uid, p, at, 'nuvio')) return 0;
  const name = (await getTitle(p.key))?.title || 'A title';
  await setState(uid, 'nuvio', 'last', { at, name: p.se < 0 ? name : `${name} · S${p.se} E${p.ep}` });
  return 1;
}
// playing now: its position moves on with the clock
export async function nuvioNow(uid: string) {
  const n = await jellyfinNow(uid, 'nuvio') as NowAt | null;
  return n && n.len ? { ...n, pct: Math.min(100, Math.round((((n.pos ?? 0) + Date.now() - n.at) / n.len) * 100)) } : n;
}
// start: playing now (for what's left, 10 min at least); pause or stop: a play from 90 %, else Continue watching from 2 min;
// library: watched is a play
export async function nuvioEvent(uid: string, resource: string, type: string, id: string, extra: URLSearchParams) {
  const action = extra.get('action'), at = Date.now();
  if (resource === 'library') {
    if (action !== 'watched') return { ok: true, recorded: 0 };
    const vids = extra.get('videoId')?.split(',').filter(Boolean) || (type !== 'series' ? [id] : []);
    let recorded = 0;
    for (const v of vids.slice(0, 100)) { const p = await placeVideo(type, v); if (p) recorded += await played(uid, p, at); }
    return { ok: true, recorded };
  }
  if (resource !== 'player' || !action) return { ok: false, error: 'not an event' };
  if (action !== 'start') await setState(uid, 'nuvio', 'now', null);
  const p = await placeVideo(type, id);
  if (!p) return { ok: false, error: 'not found' };
  const pos = Number(extra.get('currentTime')) || 0, len = Number(extra.get('duration')) || 0, pct = len > 0 ? Math.min(100, Math.round((pos / len) * 100)) : null;
  if (action === 'start') {
    await setState(uid, 'nuvio', 'now', { ...p, pct, at, until: at + Math.max(10 * 60000, len - pos), pos, len } satisfies NowAt);
    return { ok: true, playing: true };
  }
  if (pct != null && pct >= 90) return { ok: true, recorded: await played(uid, p, at) };
  if (pos >= 120000 && pct != null) await saveResume(uid, 'nuvio', { ...p, pct, at });
  return { ok: true, recorded: 0 };
}
