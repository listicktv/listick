// Your lists (the Lists page, /api/lists): manual ones hold the titles you add; smart ones fill themselves from their filters
// with TMDB's discover (anime: Japanese animation shows), their titles kept in order and made again by the worker as often as
// their refresh says. Plan to watch, Watched and Rated are the built-in lists beside them. Every list is also offered to the
// Stremio addon (catalogs.ts reads it as list.<id>).
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { cardsOf } from './cards';
import { q } from './db';
import { CONCERTS, KIND_GENRES, SHORTS, SHOW_KINDS, STANDUP, asksFacts, factsOf, fits as factsFit, type Collection } from './facts';
import { options, prefsOf } from './region';
import { known, scored, verdict, warm, type ScoreRule } from './scores';
import { homeReleases, showReleases, type Airing, type Home } from './athome';
import { tvdbCategory, tvdbOn } from './tvdb';
import { SERVICES } from './rows';
import { tmdb } from './sources';
import { metaGet, metaSet, watchKeys } from './store';
import { fromTmdb, genresOf, saveTitles, titlesOf } from './titles';
import type { Title, TmdbPage } from './types';
import { HOUR, present } from './util';

// a smart list's kind: movies, shows, anime series, anime films, or movies and shows together
export type Media = 'movie' | 'tv' | 'anime' | 'animefilm' | 'both';
export const MEDIA: Media[] = ['movie', 'tv', 'anime', 'animefilm', 'both'];
type Release = 'cinema' | 'digital' | 'disc' | 'tv';
// a smart list's filters (every field optional; the builder's groups)
export type Filters = {
  sort?: 'popular' | 'rating' | 'newest' | 'oldest' | 'az' | 'box' | 'votes' | 'shuffle' | 'release' | 'releaseOld'; max?: number; refresh?: '6h' | '12h' | 'daily' | 'weekly' | 'never';
  // row: shown as a row on Home and its kind's page
  row?: boolean;
  // home (Latest releases): what came out at home in the last homeWithin days (90 unset) in any of these ways, instead of TMDB's
  // search; homeCinema: only films that were in cinemas; sort release / releaseOld: by the day it came out at home
  home?: Home[]; homeWithin?: number; homeCinema?: boolean;
  // shows: Latest shows, new and/or returning (athome.ts)
  airing?: Airing[];
  genres?: string[]; without?: string[]; match?: 'any' | 'all';
  // when: a window that moves with each refresh, or years (yearFrom, yearTo); decades: their first years, any number of them
  // season, lastSeason, nextSeason: anime's seasons (calendar quarters: winter January–March, …)
  when?: 'any' | '30d' | '6m' | 'year' | 'next3' | 'years' | 'season' | 'lastSeason' | 'nextSeason'; yearFrom?: number; yearTo?: number; decades?: number[];
  runtimeFrom?: number; runtimeTo?: number; released?: 'out' | 'coming' | 'both'; cert?: string;
  // the age ratings let in: films', shows'
  certs?: string[]; tvCerts?: string[];
  out?: Release[]; status?: number[]; type?: number[];
  scoreFrom?: number; scoreTo?: number; votes?: number; votesTo?: number;
  // region: the list's country (release dates, age ratings, services); reach: films released there (older lists' streaming:
  // on a subscription there, as watch flatrate); services: TMDB provider ids (older lists: Listick's service ids); my: the user's own services instead
  region?: string; reach?: 'released' | 'streaming' | 'anywhere'; services?: (number | string)[]; my?: boolean;
  // TMDB monetization types, any of them
  watch?: Watch[];
  servicesOut?: number[];   // services left out (TMDB provider ids)
  // languages, countries: original language and where it was made, any of them (language, country: older lists' single ones)
  language?: string; country?: string; languages?: string[]; countries?: string[];
  // languages and countries left out
  languagesOut?: string[]; countriesOut?: string[];
  // TMDB keywords, cast, crew (directors, writers), studios and networks; a keyword or studio with out is left out. Cast and crew
  // are films' only (TMDB's show search ignores them), networks shows' only (older lists: ids, included)
  mood?: string; keywords?: Picked[]; kwMatch?: 'any' | 'all'; cast?: Picked[]; castMatch?: 'any' | 'all'; crew?: Picked[]; companies?: Picked[]; networks?: (number | Picked)[];
  // films: in a collection, not, its first film, a later one; any kind: has a trailer (both checked per title, facts.ts)
  collection?: Collection; trailer?: boolean;
  // films: TMDB collections (a franchise) in or out (in: the list is made of their films), budget and box office floors (USD),
  // TMDB's status (Released, In Production, Post Production, Planned, Rumored, Canceled)
  collections?: Picked[]; budgetFrom?: number; revenueFrom?: number; movieStatus?: string[];
  hideWatched?: boolean; hidePlan?: boolean; onlyRated?: boolean;
  // your library (TMDB can't tell): titles you rated within myFrom–myTo, watched this year, over a year ago, or shows started and
  // not finished. Either makes the list from your library instead, with the filters titles carry here (kind, genres, years,
  // runtime, TMDB score)
  myFrom?: number; myTo?: number; watched?: 'year' | 'old' | 'started';
  // shows: a TheTVDB category (genre id) instead of TMDB's search
  tvdbGenre?: number;
} & ScoreRule;
type Picked = { id: number; name: string; out?: boolean };
const netsOf = (l: (number | Picked)[] | undefined): Picked[] => (l || []).map((x) => (typeof x === 'number' ? { id: x, name: '' } : x));
type Watch = 'flatrate' | 'free' | 'ads' | 'rent' | 'buy';
const WATCH: Watch[] = ['flatrate', 'free', 'ads', 'rent', 'buy'];
type Row = { id: string; user_id: string; name: string; description: string | null; kind: 'manual' | 'smart'; media: Media | null; filters: Filters | null;
  items: string[] | null; shared: boolean; position: number; created_at: number; refreshed_at: number | null };

// TMDB's genre ids by the app's names, per kind (a show's Action is TMDB's Action & Adventure)
const MOVIE_G: Record<string, number> = { Action: 28, Adventure: 12, Animation: 16, Comedy: 35, Crime: 80, Documentary: 99, Drama: 18, Family: 10751,
  Fantasy: 14, History: 36, Horror: 27, Music: 10402, Mystery: 9648, Romance: 10749, 'Sci-Fi': 878, Thriller: 53, 'TV Movie': 10770, War: 10752, Western: 37 };
const TV_G: Record<string, number> = { Action: 10759, Adventure: 10759, Animation: 16, Comedy: 35, Crime: 80, Documentary: 99, Drama: 18, Family: 10751,
  Fantasy: 10765, Kids: 10762, Mystery: 9648, News: 10763, Reality: 10764, 'Sci-Fi': 10765, Soap: 10766, Talk: 10767, War: 10768, Western: 37, Romance: 10749 };
// anime's own genres that TMDB has no genre for: its keywords instead
const ANIME_KW: Record<string, number> = { Isekai: 237451, Mecha: 10046, Psychological: 272553, School: 10873, 'Slice of Life': 9914, Sports: 6075, Supernatural: 6152,
  Shounen: 207826, Seinen: 195668, Shoujo: 206437, Josei: 229074, Iyashikei: 291483, Idol: 287664, Harem: 9194, 'Magical girl': 292887, 'Martial arts': 779 };
const ANIME_G = ['Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Mystery', 'Romance', 'Sci-Fi', 'Family', ...Object.keys(ANIME_KW)];
const GENRES: Record<Media, string[]> = { movie: [...Object.keys(MOVIE_G), ...KIND_GENRES], tv: [...Object.keys(TV_G).filter((g) => g !== 'Animation'), ...SHOW_KINDS],
  anime: ANIME_G, animefilm: [...ANIME_G, SHORTS], both: [...Object.keys(MOVIE_G).filter((g) => g in TV_G), ...KIND_GENRES] };
// films' sort, shows' sort (shows have no box office: popular instead); shuffle reorders a popular pool at each refresh
const SORT: Record<Exclude<NonNullable<Filters['sort']>, 'release' | 'releaseOld'>, [string, string]> = { popular: ['popularity.desc', 'popularity.desc'], rating: ['vote_average.desc', 'vote_average.desc'],
  newest: ['primary_release_date.desc', 'first_air_date.desc'], oldest: ['primary_release_date.asc', 'first_air_date.asc'], az: ['title.asc', 'name.asc'],
  box: ['revenue.desc', 'popularity.desc'], votes: ['vote_count.desc', 'vote_count.desc'], shuffle: ['popularity.desc', 'popularity.desc'] };
// a film's release kinds (TMDB's with_release_type) and a show's status and type codes
const RELEASE: Record<Release, string> = { cinema: '2|3', digital: '4', disc: '5', tv: '6' };
const day = (d: Date) => d.toISOString().slice(0, 10);
const plus = (days: number) => day(new Date(Date.now() + days * 86400000));

// the date windows a list asks for: when (moving, or its years), each of its decades within that (none: one open window)
type Window = { gte?: string; lte?: string };
// an anime season's dates: this quarter, the one before (-1) or after (1)
export function season(by: number, now = new Date()): Window {
  const q = Math.floor(now.getUTCMonth() / 3) + by, from = new Date(Date.UTC(now.getUTCFullYear(), q * 3, 1)), to = new Date(Date.UTC(now.getUTCFullYear(), q * 3 + 3, 0));
  return { gte: day(from), lte: day(to) };
}
function windows(f: Filters): Window[] {
  const y = new Date().getFullYear(), today = day(new Date());
  const when = f.when || (f.yearFrom || f.yearTo ? 'years' : 'any');
  const w: Window = when === '30d' ? { gte: plus(-30), lte: today } : when === '6m' ? { gte: plus(-182), lte: today } : when === 'year' ? { gte: `${y}-01-01`, lte: `${y}-12-31` }
    : when === 'next3' ? { gte: today, lte: plus(92) } : when === 'season' || when === 'lastSeason' || when === 'nextSeason' ? season(when === 'season' ? 0 : when === 'lastSeason' ? -1 : 1) : when === 'years' ? { gte: f.yearFrom ? `${f.yearFrom}-01-01` : undefined, lte: f.yearTo ? `${f.yearTo}-12-31` : undefined } : {};
  if (f.released === 'out' && (!w.lte || w.lte > today)) w.lte = today;
  if (f.released === 'coming' && (!w.gte || w.gte < today)) w.gte = today;
  if (!f.decades?.length) return [w];
  const max = (a?: string, b?: string) => (!a ? b : !b ? a : a > b ? a : b), min = (a?: string, b?: string) => (!a ? b : !b ? a : a < b ? a : b);
  return [...new Set(f.decades)].sort().map((d) => ({ gte: max(w.gte, `${d}-01-01`), lte: min(w.lte, `${d + 9}-12-31`) })).filter((x) => !x.gte || !x.lte || x.gte <= x.lte);
}
// the list's services as TMDB provider ids: the user's own (mine), or those picked (older lists: Listick's service ids)
const providersOf = (f: Filters, mine: number[]) => (f.my ? mine : (f.services || []).flatMap((id) => (typeof id === 'number' ? [id] : SERVICES.find((s) => s.id === id)?.ids || [])));
// one discover query: films or shows (anime: Japanese animation, films or shows) within one date window
function discoverPath(type: 'movie' | 'tv', anime: boolean, f: Filters, w: Window, mine: number[]) {
  const movie = type === 'movie', ids = movie ? MOVIE_G : TV_G, q = new URLSearchParams({ include_adult: 'false', sort_by: (SORT[(f.sort || 'popular') as keyof typeof SORT] || SORT.popular)[movie ? 0 : 1] });
  const join = f.match === 'all' ? ',' : '|';
  const inc = [...new Set((f.genres || []).map((g) => ids[g]).filter(present))], out = [...new Set((f.without || []).map((g) => ids[g]).filter(present))];
  // anime: Japanese animation; with "any" genres TMDB can't also require Animation, so runSmart keeps only animated results
  if (anime) { q.set('with_original_language', 'ja'); if (!inc.length || f.match === 'all') inc.unshift(16); }
  // stand-up: comedies; concerts: music films
  if (movie && !anime && f.match !== 'all') { if (f.genres?.includes(STANDUP)) inc.push(MOVIE_G.Comedy); if (f.genres?.includes(CONCERTS)) inc.push(MOVIE_G.Music); }
  if (inc.length) q.set('with_genres', [...new Set(inc)].join(join));
  if (out.length) q.set('without_genres', out.join(','));
  const region = /^[A-Z]{2}$/.test(f.region || '') ? f.region! : 'US', released = f.reach === 'released';
  // a film's release in that country (released there, or how it came out): its dates are the country's own
  const kinds = movie && f.out?.length ? f.out.map((k) => RELEASE[k]).filter(present).join('|') : movie && released ? '2|3|4|5|6' : '';
  if (kinds) { q.set('region', region); q.set('with_release_type', kinds); }
  const from = kinds ? 'release_date' : movie ? 'primary_release_date' : 'first_air_date';
  if (w.gte) q.set(`${from}.gte`, w.gte);
  if (w.lte) q.set(`${from}.lte`, w.lte);
  // TMDB applies a film's regional release only with a date bound, so a regional one always has one
  if (kinds && !w.gte && !w.lte) q.set('release_date.lte', `${new Date().getFullYear() + 5}-12-31`);
  if (!movie && f.status?.length) q.set('with_status', f.status.join('|'));
  if (!movie && f.type?.length) q.set('with_type', f.type.join('|'));
  if (f.runtimeFrom) q.set('with_runtime.gte', String(f.runtimeFrom));
  if (f.runtimeTo) q.set('with_runtime.lte', String(f.runtimeTo));
  if (movie && f.cert) { q.set('certification_country', region); q.set('certification.lte', f.cert); }
  if (movie && f.certs?.length) { q.set('certification_country', region); q.set('certification', f.certs.join('|')); }
  if (!movie && f.tvCerts?.length) { q.set('certification_country', region); q.set('certification', f.tvCerts.join('|')); }
  if (f.scoreFrom) q.set('vote_average.gte', String(f.scoreFrom));
  if (f.scoreTo) q.set('vote_average.lte', String(f.scoreTo));
  // A–Z, oldest and top rated would open on titles hardly anyone has seen without a few votes
  q.set('vote_count.gte', String(f.votes ?? (f.sort === 'rating' ? 200 : f.sort === 'az' || f.sort === 'oldest' ? 50 : 0)));
  if (f.votesTo) q.set('vote_count.lte', String(f.votesTo));
  const prov = providersOf(f, mine), provOut = (f.servicesOut || []).filter(Number.isInteger), watch = (f.watch || []).filter((w) => WATCH.includes(w));
  const types = watch.length ? watch : f.reach === 'streaming' ? ['flatrate'] : [];
  if (prov.length || provOut.length || types.length) {
    q.set('watch_region', region);
    if (types.length) q.set('with_watch_monetization_types', types.join('|'));
    if (prov.length) q.set('with_watch_providers', prov.join('|'));
    if (provOut.length) q.set('without_watch_providers', provOut.join(','));
  }
  const langs = f.languages?.length ? f.languages : f.language ? [f.language] : [], lands = f.countries?.length ? f.countries : f.country ? [f.country] : [];
  if (langs.length && !anime) q.set('with_original_language', langs.join('|'));
  if (lands.length) q.set('with_origin_country', lands.join('|'));
  const picked = (l: Picked[] | undefined, out: boolean) => (l || []).filter((x) => !!x.out === out && Number.isInteger(x.id)).map((x) => x.id);
  // an anime's own genres go in as keywords (with the genres' any or all), beside the keywords picked
  const kw = (names: string[] | undefined) => (anime ? (names || []).map((g) => ANIME_KW[g]).filter(present) : []);
  const withKw = [...kw(f.genres), ...picked(f.keywords, false)], withoutKw = [...kw(f.without), ...picked(f.keywords, true)];
  // anime genres any, keywords all: any here, keywords checked per title (runSmart)
  const all = kw(f.genres).length ? f.match === 'all' : f.kwMatch === 'all';
  if (withKw.length) q.set('with_keywords', withKw.join(all ? ',' : '|'));
  if (withoutKw.length) q.set('without_keywords', withoutKw.join(','));
  if (picked(f.companies, false).length) q.set('with_companies', picked(f.companies, false).join('|'));
  if (picked(f.companies, true).length) q.set('without_companies', picked(f.companies, true).join(','));
  if (movie && picked(f.cast, false).length) q.set('with_cast', picked(f.cast, false).join(f.castMatch === 'all' ? ',' : '|'));
  if (movie && picked(f.crew, false).length) q.set('with_crew', picked(f.crew, false).join('|'));
  if (!movie && picked(netsOf(f.networks), false).length) q.set('with_networks', picked(netsOf(f.networks), false).join('|'));
  return `/discover/${type}?${q}`;
}
// every query a list runs: its kind's (movies and shows: both) for each date window
function queries(media: Media, f: Filters, mine: number[]) {
  const kinds: ['movie' | 'tv', boolean][] = media === 'movie' ? [['movie', false]] : media === 'tv' ? [['tv', false]] : media === 'anime' ? [['tv', true]]
    : media === 'animefilm' ? [['movie', true]]
    // movies and shows, unless it asks for cast or crew: TMDB's show search would ignore them and bring every show
    : f.cast?.length || f.crew?.length ? [['movie', false]] : [['movie', false], ['tv', false]];
  return kinds.flatMap(([type, anime]) => windows(f).map((w) => ({ type, anime, path: discoverPath(type, anime, f, w, mine) })));
}
// languages and countries left out, as every other one
async function widen(f: Filters): Promise<Filters> {
  const langs = f.languages?.length ? f.languages : f.language ? [f.language] : [], lands = f.countries?.length ? f.countries : f.country ? [f.country] : [];
  const lo = !langs.length && f.languagesOut?.length ? f.languagesOut : null, co = !lands.length && f.countriesOut?.length ? f.countriesOut : null;
  if (!lo && !co) return f;
  const o = await options();
  return { ...f, ...(lo ? { language: undefined, languages: o.languages.map((l) => l.id).filter((l) => !lo.includes(l)) } : {}),
    ...(co ? { country: undefined, countries: o.countries.map((c) => c.id).filter((c) => !co.includes(c)) } : {}) };
}
// the list's filters as TMDB search terms, for Latest releases
function homeQuery(f: Filters, media: Media, mine: number[], type: 'movie' | 'tv' = 'movie') {
  const all = { ...f, sort: undefined, when: undefined, yearFrom: undefined, yearTo: undefined, decades: undefined, released: undefined, out: undefined, reach: type === 'tv' ? f.reach : undefined };
  const p = new URL(discoverPath(type, media === 'animefilm' || media === 'anime', all, {}, mine), 'https://x').searchParams;
  p.delete('include_adult'); p.delete('sort_by');
  if (p.get('vote_count.gte') === '0') p.delete('vote_count.gte');
  return p;
}
// a library list's candidates: your rated and/or watched titles that fit, in the list's order (popular: what you did last first)
const library = (f: Filters) => !!(f.myFrom || f.myTo || f.watched || f.home?.length || f.airing?.length || f.collections?.some((x) => !x.out));
// library switches
async function libraryRules(uid: string, f: Filters) {
  const hide = new Set<string>();
  if (f.hideWatched) for (const r of await q.all<{ key: string }>('select distinct key from history where user_id = ?', uid)) hide.add(r.key);
  if (f.hidePlan) for (const r of await q.all<{ key: string }>('select key from watchlist where user_id = ?', uid)) hide.add(r.key);
  const rated = f.onlyRated ? new Set((await q.all<{ key: string }>('select distinct key from ratings where user_id = ?', uid)).map((r) => r.key)) : null;
  return (k: string) => !hide.has(k) && (!rated || rated.has(k));
}
const WITHIN = [30, 90, 180, 365];
// New releases' digital kinds narrowed by Available as (watch): rent or buy, subscription (free and ads count as it)
const homeKinds = (f: Filters): Home[] => {
  const w = f.watch || [], rent = w.some((x) => x === 'rent' || x === 'buy'), sub = w.some((x) => x !== 'rent' && x !== 'buy');
  return (f.home || []).filter((k) => !w.length || (k === 'digital' ? rent : k === 'streaming' ? sub : true));
};
async function libraryPool(uid: string, media: Media, f: Filters) {
  const sets: Map<string, number>[] = [];   // key -> when you last rated or watched it
  const mine = new Map<string, number>();
  if (f.myFrom || f.myTo) {
    const m = new Map<string, number>();
    for (const r of await q.all<{ key: string; r: number; at: number }>('select key, max(rating) r, max(rated_at) at from ratings where user_id = ? and season < 0 group by key', uid))
      if (r.r >= (f.myFrom || 0) && r.r <= (f.myTo || 10)) { m.set(r.key, r.at); mine.set(r.key, r.r); }
    sets.push(m);
  }
  if (f.watched) {
    const y = new Date(new Date().getFullYear(), 0, 1).getTime(), ago = Date.now() - 365 * 24 * HOUR;
    const rows = f.watched === 'started'
      ? await q.all<{ key: string; at: number }>(`select h.key, max(h.watched_at) at from history h join titles t using (key) where h.user_id = ? and t.type != 'movie' and h.season > 0
          group by h.key, t.episodes having t.episodes > 0 and count(distinct h.season * 10000 + h.episode) < t.episodes`, uid)
      : await q.all<{ key: string; at: number }>(`select key, max(watched_at) at from history where user_id = ? group by key having max(watched_at) ${f.watched === 'year' ? '>=' : '<'} ?`, uid, f.watched === 'year' ? y : ago);
    sets.push(new Map(rows.map((r) => [r.key, r.at])));
  }
  if (f.home?.length) sets.push(await homeReleases(/^[A-Z]{2}$/.test(f.region || '') ? f.region! : 'US', homeKinds(f), WITHIN.includes(f.homeWithin!) ? f.homeWithin! : 90, !!f.homeCinema,
    homeQuery(f, media, f.my ? (await prefsOf(uid)).services : [])));
  if (f.airing?.length) sets.push(await showReleases(f.airing, WITHIN.includes(f.homeWithin!) ? f.homeWithin! : 90,
    homeQuery(f, media, f.my ? (await prefsOf(uid)).services : [], 'tv')));
  // shortcut: Where to watch isn't applied to franchise lists; add it if needed
  for (const c of (f.collections || []).filter((x) => !x.out && Number.isInteger(x.id))) {
    const parts = (await tmdb<{ parts?: TmdbPage['results'] }>(`/collection/${c.id}`).catch(() => null))?.parts || [];
    const day = new Map(parts.map((p) => [`tmdb:movie:${p.id}`, Date.parse(p.release_date || '') || 0]));
    sets.push(new Map((await saveTitles(parts.filter((p) => p.poster_path).map(fromTmdb('movie')))).map((t) => [t.key, day.get(t.key) || 0])));
  }
  const at = sets.reduce((a, b) => new Map([...a].filter(([k]) => b.has(k))));
  // extra genres: checked by facts
  const real = (g: string) => !KIND_GENRES.includes(g), inc = (f.genres || []).filter(real), out = (f.without || []).filter(real);
  const ts = await titlesOf([...at.keys()]), ws = windows(f), allowed = await libraryRules(uid, f);
  const fits = (t: Title) => {
    const kind = media === 'movie' ? t.type === 'movie' && !t.anime : media === 'tv' ? t.type === 'tv' && !t.anime : media === 'anime' ? (t.type === 'tv' && !!t.anime) || t.type === 'anime'
      : media === 'animefilm' ? t.type === 'movie' && !!t.anime : !t.anime;
    const g = genresOf(t), y = t.year;
    return kind && allowed(t.key) && (!inc.length || (f.match === 'all' ? inc.every((x) => g.includes(x)) : inc.some((x) => g.includes(x)))) && !out.some((x) => g.includes(x))
      && ws.some((w) => !y || ((!w.gte || y >= Number(w.gte.slice(0, 4))) && (!w.lte || y <= Number(w.lte.slice(0, 4)))))
      && (!f.runtimeFrom || !t.runtime || t.runtime >= f.runtimeFrom) && (!f.runtimeTo || !t.runtime || t.runtime <= f.runtimeTo)
      && (!f.scoreFrom || (t.rating ?? 0) >= f.scoreFrom) && (!f.scoreTo || (t.rating ?? 10) <= f.scoreTo);
  };
  let list = [...at.keys()].map((k) => ts.get(k)).filter((t): t is Title => !!t && fits(t));
  if (asksFacts(f)) { const facts = await factsOf(list.map((t) => t.key)); list = list.filter((t) => factsFit(f, facts.get(t.key))); }
  const by: Record<string, (a: Title, b: Title) => number> = {
    rating: (a, b) => (mine.get(b.key) ?? b.rating ?? 0) - (mine.get(a.key) ?? a.rating ?? 0), newest: (a, b) => (b.year || 0) - (a.year || 0),
    oldest: (a, b) => (a.year || 9999) - (b.year || 9999), az: (a, b) => a.title.localeCompare(b.title),
    // same day: by key
    releaseOld: (a, b) => at.get(a.key)! - at.get(b.key)! || a.key.localeCompare(b.key, 'en', { numeric: true }) };
  if (f.sort === 'shuffle') for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
  if (f.sort !== 'shuffle') list.sort(by[f.sort || ''] || ((a, b) => at.get(b.key)! - at.get(a.key)! || b.key.localeCompare(a.key, 'en', { numeric: true })));
  return { keys: list.map((t) => t.key), at };
}
// a smart list's candidates: each query's pages in turn, taken alternately (so movies and shows, or decades, mix), after leaving
// out what your library hides: as many as the list keeps, three times that for shuffle, five times (at most 600) when other
// sources' scores pick from them. Saved as titles
async function runSmart(uid: string, media: Media, asked: Filters) {
  const f = await widen(asked);
  // Latest: each title's day
  if (library(f)) { const { keys: pool, at } = await libraryPool(uid, media, f); return { ...await pick(pool, f), total: pool.length, pool, at: f.home?.length || f.airing?.length ? at : undefined }; }
  const max = Math.min(500, Math.max(10, f.max || 60)), checked = scored(f);
  const want = checked ? Math.min(600, Math.max(max, max * 5)) : f.sort === 'shuffle' ? Math.min(600, Math.max(max, max * 3)) : max;
  // checked per title: cast or crew left out, extra genres, countries left out, languages
  const kinds = { genres: f.genres, without: f.without };
  const mixedKw = f.kwMatch === 'all' && f.match !== 'all' && (media === 'anime' || media === 'animefilm') && !!f.genres?.length;
  const allowed = await libraryRules(uid, f), each = [...f.cast || [], ...f.crew || [], ...netsOf(f.networks)].some((x) => x.out) || !!f.countriesOut?.length || !!f.languages?.length
    || (media !== 'anime' && asksFacts(kinds)) || !!f.collection || !!f.trailer || mixedKw
    || (media !== 'tv' && media !== 'anime' && !!(f.collections?.length || f.budgetFrom || f.revenueFrom || f.movieStatus?.length));
  if (f.tvdbGenre && media === 'tv' && tvdbOn()) {
    const found = await tvdbCategory(f.tvdbGenre, { sort: f.sort, language: f.languages?.[0] || f.language, country: f.countries?.[0] || f.country, want: Math.min(600, want * 2) });
    const pool = found.filter(allowed).slice(0, want);
    return { ...await pick(pool, f), total: found.length, pool };
  }
  const qs = queries(media, f, f.my ? (await prefsOf(uid)).services : []).map((x) => ({ ...x, keys: [] as string[], done: false }));
  const merged = () => { const out: string[] = [], seen = new Set<string>();
    for (let i = 0; qs.some((x) => i < x.keys.length); i++) for (const x of qs) { const k = x.keys[i]; if (k && !seen.has(k)) { seen.add(k); out.push(k); } }
    return out; };
  let total = 0;
  for (let page = 1; page <= 30 && qs.some((x) => !x.done) && merged().length < want; page++) {
    for (const x of qs.filter((y) => !y.done)) {
      const d = await tmdb<TmdbPage & { total_results?: number; total_pages?: number }>(`${x.path}&page=${page}`);
      if (page === 1) total += d.total_results || 0;
      // anime keeps only animation; movies and shows leave anime (Japanese animation) out, as Home's rows do
      const ts = await saveTitles(d.results.filter((r) => r.poster_path && (x.anime ? r.genre_ids?.includes(16) : !(r.original_language === 'ja' && r.genre_ids?.includes(16))))
        .map(fromTmdb(x.type)));
      const facts = each ? await factsOf(ts.map((t) => t.key)) : null;
      for (const t of ts) if (allowed(t.key) && (!facts || factsFit({ cast: f.cast, crew: f.crew, countriesOut: f.countriesOut, languages: f.languages, collection: f.collection, trailer: f.trailer, networks: f.networks,
        collections: f.collections, budgetFrom: f.budgetFrom, revenueFrom: f.revenueFrom, movieStatus: f.movieStatus,
        ...(mixedKw ? { keywords: f.keywords, kwMatch: f.kwMatch } : {}), ...kinds }, facts.get(t.key)))) x.keys.push(t.key);
      if (page >= Math.min(d.total_pages || 1, 500)) x.done = true;
    }
  }
  const pool = merged().slice(0, want);
  return { ...await pick(pool, f), total, pool };
}
// a list's titles from its candidates: those whose known scores pass (pending: not checked yet), shuffled for shuffle
async function pick(pool: string[], f: Filters) {
  let keys = pool, pending = 0;
  if (scored(f)) {
    const have = await known(pool), ts = f.avg || f.avgTo ? await titlesOf(pool) : null;
    const v = pool.map((k) => verdict({ ...have.get(k), tmdb: ts?.get(k)?.rating ?? null }, f));
    keys = pool.filter((_, i) => v[i] === 'pass'); pending = v.filter((x) => x === 'pending').length;
  }
  if (f.sort === 'shuffle') { keys = [...keys]; for (let i = keys.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [keys[i], keys[j]] = [keys[j], keys[i]]; } }
  return { keys: keys.slice(0, Math.min(500, Math.max(10, f.max || 60))), pending };
}

const newId = () => crypto.randomBytes(9).toString('base64url');
const listRow = (uid: string, id: string) => q.one<Row>('select * from lists where id = ? and user_id = ?', id, uid);
async function keysOf(l: Row) {
  if (l.kind === 'smart') return l.items || [];
  return (await q.all<{ key: string }>('select key from list_items where list_id = ? order by added_at desc', l.id)).map((r) => r.key);
}
// list card
async function cardOf(l: Row & { owner?: string }) {
  const keys = await keysOf(l);
  const [ts, changed] = await Promise.all([titlesOf(keys.slice(0, 8)),
    l.kind === 'smart' ? l.refreshed_at : q.one<{ at: number | null }>('select max(added_at) at from list_items where list_id = ?', l.id).then((r) => r?.at ?? null)]);
  return { id: l.id, name: l.name, description: l.description, kind: l.kind, media: l.media, filters: l.filters, shared: l.shared,
    owner: l.owner ?? null, count: keys.length, refreshedAt: l.refreshed_at, posters: keys.slice(0, 10).map((k) => ts.get(k)?.poster).filter(present),
    backdrop: keys.slice(0, 8).map((k) => ts.get(k)?.backdrop).find(present) ?? null, changedAt: changed || l.created_at, onHome: !!l.filters?.row };
}
// others' lists shared on this Listick: those you follow, and the rest; each with its owner's name
const OTHERS = `select l.*, coalesce(nullif(u.name, ''), u.username) owner from lists l join "user" u on u.id = l.user_id where l.shared and l.user_id != ?`;
const othersOf = async (uid: string) => {
  const rows = await q.all<Row & { owner: string }>(`${OTHERS} order by l.created_at desc`, uid);
  const follows = new Set((await q.all<{ list_id: string }>('select list_id from list_follows where user_id = ?', uid)).map((r) => r.list_id));
  return { following: await Promise.all(rows.filter((l) => follows.has(l.id)).map(cardOf)), shared: await Promise.all(rows.filter((l) => !follows.has(l.id)).map(cardOf)) };
};
// a list you can open: yours, or someone's shared one
const visibleRow = (uid: string, id: string) => q.one<Row & { owner: string }>(`select l.*, coalesce(nullif(u.name, ''), u.username) owner from lists l join "user" u on u.id = l.user_id
  where l.id = ? and (l.user_id = ? or l.shared)`, id, uid);
export async function follow(uid: string, id: string, on: boolean) {
  const l = await visibleRow(uid, id);
  if (!l || l.user_id === uid) return { error: 'no such list' };
  if (on) await q.run('insert into list_follows (user_id, list_id, at) values (?, ?, ?) on conflict do nothing', uid, id, Date.now());
  else await q.run('delete from list_follows where user_id = ? and list_id = ?', uid, id);
  return { ok: true };
}
// a copy of a list you can open, yours to change: a smart one's settings (made again for you), a manual one's titles
export async function copyList(uid: string, id: string) {
  const l = await visibleRow(uid, id);
  if (!l) return { error: 'no such list' };
  const r = await createList(uid, { name: l.name, description: l.description, kind: l.kind, media: l.media, filters: l.filters });
  if ('error' in r || l.kind !== 'manual') return r;
  await q.run('insert into list_items (list_id, key, added_at) select ?, key, added_at from list_items where list_id = ? on conflict do nothing', r.id, id);
  return r;
}
// the page: your lists and the built-in ones
export async function listsOf(uid: string) {
  const rows = await q.all<Row>('select * from lists where user_id = ? order by position, created_at', uid);
  const posters = async (sql: string) => (await q.all<{ poster: string }>(sql, uid)).map((r) => r.poster);
  const backdrop = async (sql: string) => (await q.one<{ backdrop: string }>(sql, uid))?.backdrop ?? null;
  const [plan, watched, rated, plays, lists, others, planP, planB, watchedB, watchedP, ratedB, ratedP] = await Promise.all([
    // split as Home's rows: anime films with movies, the rest with shows
    q.one<{ n: number; movie: number; tv: number }>(`select count(*)::int n, count(*) filter (where t.type = 'movie')::int movie,
      count(*) filter (where t.type != 'movie')::int tv from watchlist w join titles t using (key) where w.user_id = ?`, uid),
    q.one<{ n: number }>('select count(distinct key)::int n from history where user_id = ?', uid),
    q.one<{ n: number; avg: number | null; movie: number; tv: number }>(`select count(distinct r.key)::int n, round(avg(r.rating)::numeric, 1)::float avg,
      count(distinct r.key) filter (where t.type = 'movie')::int movie, count(distinct r.key) filter (where t.type != 'movie')::int tv
      from ratings r left join titles t using (key) where r.user_id = ? and r.season < 0`, uid),
    q.one<{ n: number; movies: number; eps: number }>(`select count(*)::int n, count(*) filter (where season < 0)::int movies, count(*) filter (where season >= 0)::int eps
      from history where user_id = ? and watched_at >= ?`, uid, Date.now() - 30 * 24 * 3600000),
    Promise.all(rows.map((l) => cardOf(l))), othersOf(uid),
    posters('select t.poster from watchlist w join titles t using (key) where w.user_id = ? and t.poster is not null order by w.added_at desc limit 8'),
    backdrop('select t.backdrop from watchlist w join titles t using (key) where w.user_id = ? and t.backdrop is not null order by w.added_at desc limit 1'),
    backdrop(`select t.backdrop from (select key, max(watched_at) at from history where user_id = ? group by key) h join titles t using (key)
      where t.backdrop is not null order by h.at desc limit 1`),
    posters(`select t.poster from (select key, max(watched_at) at from history where user_id = ? group by key) h join titles t using (key)
      where t.poster is not null order by h.at desc limit 8`),
    backdrop(`select t.backdrop from (select key, max(rating) r, max(rated_at) at from ratings where user_id = ? and season < 0 group by key) r join titles t using (key)
      where t.backdrop is not null order by r.r desc, r.at desc limit 1`),
    posters(`select t.poster from (select key, max(rated_at) at from ratings where user_id = ? and season < 0 group by key) r join titles t using (key)
      where t.poster is not null order by r.at desc limit 8`),
  ]);
  return {
    lists, ...others,
    builtin: {
      plan: { ...plan!, posters: planP, backdrop: planB },
      watched: { n: watched!.n, plays: plays!.n, movies: plays!.movies, eps: plays!.eps, backdrop: watchedB, posters: watchedP },
      rated: { ...rated!, backdrop: ratedB, posters: ratedP },
    },
    genres: GENRES,
  };
}
// one list with its titles as cards (a smart one never fetched yet is made now)
export async function listOf(uid: string, id: string) {
  const l = await visibleRow(uid, id);
  if (!l) return null;
  const mine = l.user_id === uid, made = l.kind === 'smart' && !l.refreshed_at ? await refreshList(l.user_id, id) : null;
  const row = made ? { ...made, owner: l.owner } : l, keys = await keysOf(row), wl = await watchKeys(uid);
  const following = !mine && !!(await q.one('select 1 from list_follows where user_id = ? and list_id = ?', uid, id));
  return { ...(await cardOf(row)), mine, following, items: await cardsOf(uid, keys, wl) };
}
// a built-in list as a page: Plan to watch (newest added first), Watched (last watched first), Rated (your highest first)
const BUILTIN = {
  plan: ['Plan to watch', 'select key from watchlist where user_id = ? order by added_at desc'],
  watched: ['Watched', 'select key from history where user_id = ? group by key order by max(watched_at) desc'],
  rated: ['Rated', 'select key from ratings where user_id = ? and season < 0 group by key order by max(rating) desc, max(rated_at) desc'],
} as const;
export const isBuiltin = (id: string): id is keyof typeof BUILTIN => id in BUILTIN;
export async function builtinOf(uid: string, id: keyof typeof BUILTIN) {
  const [name, sql] = BUILTIN[id], keys = (await q.all<{ key: string }>(sql, uid)).map((r) => r.key);
  return { id, name, kind: 'builtin', count: keys.length, items: await cardsOf(uid, keys, await watchKeys(uid)) };
}
const cleanName = (n: unknown) => (typeof n === 'string' ? n.trim().slice(0, 60) : '');
const cleanDesc = (d: unknown) => (typeof d === 'string' && d.trim() ? d.trim().slice(0, 200) : null);
const mediaOk = (m: unknown): m is Media => MEDIA.includes(m as Media);
export async function createList(uid: string, b: { name?: unknown; description?: unknown; kind?: unknown; media?: unknown; filters?: unknown; shared?: unknown; add?: unknown; row?: unknown }): Promise<{ id: string } | { error: string }> {
  const name = cleanName(b.name);
  if (!name) return { error: 'a name' };
  const smart = b.kind === 'smart';
  if (smart && !mediaOk(b.media)) return { error: 'a kind: movies, shows, anime or both' };
  const id = newId(), pos = (await q.one<{ n: number }>('select coalesce(max(position), 0) + 1 n from lists where user_id = ?', uid))!.n;
  await q.run(`insert into lists (id, user_id, name, description, kind, media, filters, shared, position, created_at) values (?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?)`,
    id, uid, name, cleanDesc(b.description), smart ? 'smart' : 'manual', smart ? b.media : null, smart ? JSON.stringify(b.filters || {}) : b.row ? JSON.stringify({ row: true }) : null, !!b.shared, pos, Date.now());
  if (smart) await refreshList(uid, id);
  if (!smart && typeof b.add === 'string') await setItem(uid, id, b.add, true);
  return { id };
}
export async function updateList(uid: string, id: string, b: { name?: unknown; description?: unknown; media?: unknown; filters?: unknown; shared?: unknown; row?: unknown }) {
  const l = await listRow(uid, id);
  if (!l) return { error: 'no such list' };
  const name = b.name !== undefined ? cleanName(b.name) : l.name;
  if (!name) return { error: 'a name' };
  const media = l.kind === 'smart' && mediaOk(b.media) ? b.media : l.media;
  let filters = (l.kind === 'smart' && b.filters ? b.filters : l.filters) as Filters | null;
  // row alone: on Home or not, for any list (a manual one's filters hold only that)
  if (b.row !== undefined) {
    const rest: Filters = { ...(filters || {}) }; delete rest.row;
    filters = b.row ? { ...rest, row: true } : Object.keys(rest).length || l.kind === 'smart' ? rest : null;
  }
  await q.run('update lists set name = ?, description = ?, media = ?, filters = ?::jsonb, shared = ? where id = ?', name, b.description !== undefined ? cleanDesc(b.description) : l.description,
    media, filters ? JSON.stringify(filters) : null, b.shared !== undefined ? !!b.shared : l.shared, id);
  // changed filters start the list over (otherwise a refresh keeps what it found)
  if (l.kind === 'smart' && (b.filters || b.media)) await refreshList(uid, id, true);
  return { ok: true };
}
export const deleteList = (uid: string, id: string) => q.run('delete from lists where id = ? and user_id = ?', id, uid);
// a refresh keeps what the list found: what it finds now first, then what it had, cut to its size (How many), so the oldest
// finds leave as new ones come; changed filters start it over
const sizeOf = (f: Filters) => Math.min(500, Math.max(10, f.max || 60));
// moving windows: When (30 days, 6 months, this year, next 3 months), Latest releases or Latest shows
const moving = (f: Filters) => !!f.home?.length || !!f.airing?.length || ['30d', '6m', 'year', 'next3', 'season', 'lastSeason', 'nextSeason'].includes(f.when || '');
const merged = (found: string[], had: string[] | null, f: Filters) => [...new Set([...found, ...(moving(f) ? [] : had || [])])].slice(0, sizeOf(f));
export async function refreshList(uid: string, id: string, over = false) {
  const l = await listRow(uid, id);
  if (!l || l.kind !== 'smart' || !l.media) return l;
  const f = l.filters || {}, r = await runSmart(uid, l.media, f), pool = r.pool;
  let found = r.keys;
  // Latest releases: newest found first
  if ('at' in r && r.at && (f.home?.length || f.airing?.length) && (!f.sort || f.sort === 'release')) {
    // list-added: day each title was found (0: first run)
    const at = r.at, had = over ? null : await metaGet<Record<string, number>>(`list-added:${id}`), now = Date.now(), seen = { ...had };
    for (const k of pool) seen[k] ??= had ? now : 0;
    await metaSet(`list-added:${id}`, seen);
    found = (await pick([...pool].sort((a, b) => Math.max(at.get(b) ?? 0, seen[b]) - Math.max(at.get(a) ?? 0, seen[a])), f)).keys;
  }
  if (scored(f)) await metaSet(`list-pool:${id}`, { at: Date.now(), keys: pool });
  const keys = over ? found : merged(found, l.items, l.filters || {});
  await q.run('update lists set items = ?::jsonb, refreshed_at = ? where id = ?', JSON.stringify(keys), Date.now(), id);
  return listRow(uid, id);
}
// the scores job: a list picked again from its candidates as their scores come in
export async function reselect(id: string) {
  const l = await q.one<Row>('select * from lists where id = ?', id), pool = (await metaGet<{ keys: string[] }>(`list-pool:${id}`))?.keys;
  if (!l || !pool) return;
  const { keys: found } = await pick(pool, l.filters || {});
  const keys = merged(found, l.items, l.filters || {});
  await q.run('update lists set items = ?::jsonb where id = ?', JSON.stringify(keys), id);
}
// a title in or out of a manual list
export async function setItem(uid: string, id: string, key: string, on: boolean) {
  const l = await listRow(uid, id);
  if (!l) return { error: 'no such list' };
  if (l.kind !== 'manual') return { error: 'only manual lists take titles' };
  if (!(await titlesOf([key])).has(key)) return { error: 'unknown title' };
  if (on) await q.run('insert into list_items (list_id, key, added_at) values (?, ?, ?) on conflict do nothing', id, key, Date.now());
  else await q.run('delete from list_items where list_id = ? and key = ?', id, key);
  return { ok: true };
}
// Add to list: your manual lists, and whether each holds the title
export async function membership(uid: string, key: string) {
  const rows = await q.all<Row>("select * from lists where user_id = ? and kind = 'manual' order by position, created_at", uid);
  const has = new Set((await q.all<{ list_id: string }>('select list_id from list_items where key = ? and list_id = any(?)', key, rows.map((r) => r.id))).map((r) => r.list_id));
  return { lists: await Promise.all(rows.map(async (l) => ({ id: l.id, name: l.name, count: (await keysOf(l)).length, on: has.has(l.id) }))) };
}
// the builder's preview: how many match and all the titles the list keeps, to scroll through
export async function preview(uid: string, media: Media, f: Filters) {
  const r = await runSmart(uid, media, f), { keys, total, pending, pool } = r, at = 'at' in r ? r.at : undefined;
  if (pending) warm(pool, f);
  const ts = await titlesOf(keys);
  return { total, count: keys.length, pending, pool: pool.length,
    posters: keys.map((k) => ts.get(k)).filter(present).map((t) => ({ key: t.key, title: t.title, poster: t.poster, day: at?.get(t.key) ?? null })) };
}
// the worker: smart lists due by their refresh (every 6 or 12 hours, daily, weekly), a few at a time
export async function refreshDue() {
  const rows = await q.all<Row>(`select * from lists where kind = 'smart' and coalesce(filters->>'refresh', 'daily') != 'never'
    and (refreshed_at is null or refreshed_at < ?::bigint - (case filters->>'refresh' when 'weekly' then 168 when '12h' then 12 when '6h' then 6 else 24 end) * ?::bigint)
    order by refreshed_at nulls first limit 20`, Date.now(), HOUR);
  for (const l of rows) await refreshList(l.user_id, l.id).catch((e) => console.error(`list ${l.id}: ${e}`));
  if (rows.length) console.log(`lists: ${rows.length} smart lists refreshed`);
}
// the builder's searches: TMDB keywords, people (cast, crew) and studios by name
// every TV network, from TMDB's daily export, kept a week; each one found looked up once for its country and logo
let networks: { at: number; v: [number, string][] } | null = null;
const networkInfo = new Map<number, { origin_country?: string; logo_path?: string | null }>();
async function networkList() {
  if (networks && Date.now() - networks.at < HOUR) return networks.v;
  const kept = await metaGet<{ at: number; v: [number, string][] }>('tmdb-networks');
  if (kept && Date.now() - kept.at < 7 * 24 * HOUR) return (networks = { at: Date.now(), v: kept.v }).v;
  for (const back of [1, 2, 3]) {
    const d = new Date(Date.now() - back * 24 * HOUR), day = `${String(d.getUTCMonth() + 1).padStart(2, '0')}_${String(d.getUTCDate()).padStart(2, '0')}_${d.getUTCFullYear()}`;
    const res = await fetch(`https://files.tmdb.org/p/exports/tv_network_ids_${day}.json.gz`, { signal: AbortSignal.timeout(30000) }).catch(() => null);
    if (!res?.ok) continue;
    const v = zlib.gunzipSync(Buffer.from(await res.arrayBuffer())).toString().split('\n').filter(Boolean)
      .map((l) => JSON.parse(l) as { id: number; name: string }).map((x): [number, string] => [x.id, x.name]);
    await metaSet('tmdb-networks', { at: Date.now(), v });
    return (networks = { at: Date.now(), v }).v;
  }
  return kept?.v || [];
}
async function networkSearch(text: string) {
  const t = text.toLowerCase(), rank = (n: string) => (n.toLowerCase() === t ? 0 : n.toLowerCase().startsWith(t) ? 1 : 2);
  const hits = (await networkList()).filter(([, n]) => n.toLowerCase().includes(t)).sort((a, b) => rank(a[1]) - rank(b[1]) || a[0] - b[0]).slice(0, 10);
  return Promise.all(hits.map(async ([id, name]) => {
    if (!networkInfo.has(id)) networkInfo.set(id, await tmdb<{ origin_country?: string; logo_path?: string | null }>(`/network/${id}`).catch(() => ({})));
    const i = networkInfo.get(id)!;
    return { id, name, sub: i.origin_country || null, image: i.logo_path ? `https://image.tmdb.org/t/p/w92${i.logo_path}` : null };
  }));
}

export async function pickSearch(kind: string, text: string) {
  if (!['keyword', 'person', 'company', 'network', 'collection'].includes(kind) || text.trim().length < 2) return [];
  if (kind === 'network') return networkSearch(text.trim());
  type R = { id: number; name: string; known_for_department?: string; profile_path?: string | null; logo_path?: string | null; poster_path?: string | null; origin_country?: string };
  const r = await tmdb<{ results: R[] }>(`/search/${kind}?query=${encodeURIComponent(text.trim())}&include_adult=false`);
  return r.results.slice(0, 10).map((x) => ({ id: x.id, name: x.name, sub: x.known_for_department || x.origin_country || null,
    image: x.profile_path || x.logo_path || x.poster_path ? `https://image.tmdb.org/t/p/w92${x.profile_path || x.logo_path || x.poster_path}` : null }));
}
// your lists shown as rows (Home, and a smart one's kind's page too): each one's first 20 titles as cards
export async function rowLists(uid: string) {
  const rows = await q.all<Row>("select * from lists where user_id = ? and (filters->>'row')::boolean order by position, created_at", uid);
  const wl = await watchKeys(uid);
  return Promise.all(rows.map(async (l) => { const keys = await keysOf(l); return { id: l.id, name: l.name, media: l.media, total: keys.length, items: await cardsOf(uid, keys.slice(0, 20), wl) }; }));
}
// the catalogs addon: every list of yours (which ones show in Stremio is chosen on the addon's page), and one's titles
export const stremioLists = (uid: string) => q.all<{ id: string; name: string }>('select id, name from lists where user_id = ? order by position, created_at', uid);
export async function listKeys(uid: string, id: string) { const l = await listRow(uid, id); return l ? keysOf(l) : null; }
// apps (Seanime): your lists, then the ones you follow, with their titles
export async function appLists(uid: string) {
  const own = await q.all<Row & { owner?: string }>('select * from lists where user_id = ? order by position, created_at', uid);
  const followed = await q.all<Row & { owner: string }>(`${OTHERS} and l.id in (select list_id from list_follows where user_id = ?) order by l.created_at desc`, uid, uid);
  return Promise.all([...own, ...followed].map(async (l) => ({ id: l.id, name: l.name, owner: l.owner ?? null, keys: await keysOf(l) })));
}
export const builtinKeys = async (uid: string, id: 'watched' | 'rated') =>
  ({ name: BUILTIN[id][0], keys: (await q.all<{ key: string }>(BUILTIN[id][1], uid)).map((r) => r.key) });
