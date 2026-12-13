// Per-title TMDB facts for the filters TMDB's search can't apply, kept 30 days (detail_cache facts:<key>); non-TMDB titles pass
import { q } from './db';
import { inParallel } from './poller';
import { tmdb } from './sources';
import { HOUR } from './util';

export type Facts = { movie: boolean; lang: string; spoken: string[]; lands: string[]; genres: number[]; keywords: number[]; companies: number[]; networks: number[]; cast: number[]; crew: number[];
  votes: number; runtime: number; self: number; trailer: boolean;
  // films: the collection's id (0: none) and the film's place in it by release (1: first)
  collection: number; part: number;
  // films: TMDB's budget and box office (0: unknown) and status (Released, In Production, …)
  budget: number; revenue: number; status: string;
  // films: in cinemas anywhere (a theatrical release)
  cinema: boolean };
type Picked = { id: number; out?: boolean };
// older lists' networks: ids, included
const picks = (l?: (number | Picked)[]) => (l || []).map((x) => (typeof x === 'number' ? { id: x } : x));
export type Asks = {
  languages?: string[]; countries?: string[]; countriesOut?: string[]; keywords?: Picked[]; companies?: Picked[]; networks?: (number | Picked)[];
  cast?: Picked[]; castMatch?: 'any' | 'all'; crew?: Picked[]; votes?: number; votesTo?: number; genres?: string[]; without?: string[];
  kwMatch?: 'any' | 'all'; collection?: Collection; trailer?: boolean; collections?: Picked[];
  budgetFrom?: number; revenueFrom?: number; movieStatus?: string[];
};
// films: in a collection or not, its first film, or a later one
export type Collection = 'in' | 'out' | 'first' | 'later';
type Raw = {
  original_language?: string; spoken_languages?: { iso_639_1: string }[]; origin_country?: string[]; vote_count?: number; runtime?: number; genres?: { id: number }[]; production_companies?: { id: number }[];
  networks?: { id: number }[]; keywords?: { keywords?: { id: number }[]; results?: { id: number }[] }; credits?: { cast?: { id: number; character?: string }[]; crew?: { id: number }[] };
  videos?: { results?: { type?: string; site?: string }[] }; belongs_to_collection?: { id: number } | null; budget?: number; revenue?: number; status?: string;
  release_dates?: { results?: { release_dates?: { type: number }[] }[] };
};
const STALE = 30 * 24 * HOUR;
const ids = (l?: { id: number }[]) => (l || []).map((x) => x.id);
const SELF = /^((him|her|them)?sel(f|ves)|narrator|host)\b/i;
// extra genres: films' stand-up comedy, concerts (main cast as themselves) and shorts (under 40 minutes); films' and shows' sports events
// (wrestling, UFC, boxing), bare entries (films: no cinema release and no studio; shows: no genre and no network) and vertical dramas
export const STANDUP = 'Stand-up comedy', CONCERTS = 'Concerts', SHORTS = 'Shorts', SPORTS = 'Sports events', BARE = 'Bare entries', VERTICAL = 'Vertical dramas';
export const SHOW_KINDS = [SPORTS, BARE, VERTICAL], KIND_GENRES = [STANDUP, CONCERTS, SHORTS, ...SHOW_KINDS];
const short = (f: Facts) => f.runtime > 0 && f.runtime < 40, self = (f: Facts) => f.self >= 0.5 && !f.genres.includes(99);
// sports events: keywords sports entertainment, ufc; companies WWE, AEW, TNA, NJPW, UFC; network MyAEW; a live broadcast of boxing, combat sports or MMA;
// not documentaries
const EVENT_KW = [191498, 271585], EVENT_CO = [146598, 119828, 13927, 20586, 72685], FIGHT_KW = [209476, 192790, 9917], EVENT_NET = [9320];
const sportsEvent = (f: Facts) => !f.genres.includes(99) && (f.keywords.some((k) => EVENT_KW.includes(k)) || f.companies.some((c) => EVENT_CO.includes(c))
  || f.networks.some((n) => EVENT_NET.includes(n)) || (f.keywords.includes(11613) && f.keywords.some((k) => FIGHT_KW.includes(k))));
// vertical dramas: ReelShort and Playlet (networks); ReelShort, Playlet, DramaBox, GoodShort, FlexTV (studios)
const VERTICAL_NET = [8976, 9348], VERTICAL_CO = [301846, 305661, 298871, 306039, 252457];
const vertical = (f: Facts) => f.networks.some((n) => VERTICAL_NET.includes(n)) || f.companies.some((c) => VERTICAL_CO.includes(c));
// concerts: music, a concert film or live performance keyword, or no genre on TMDB yet
const CONCERT_KW = [156205, 11634];
const KINDS: [string, (f: Facts) => boolean][] = [[STANDUP, (f) => self(f) && f.genres.includes(35) && !f.genres.includes(10402) && !short(f)],
  [CONCERTS, (f) => self(f) && (f.genres.includes(10402) || f.keywords.some((k) => CONCERT_KW.includes(k)) || !f.genres.length)], [SHORTS, short], [SPORTS, sportsEvent],
  [BARE, (f) => (f.movie ? !f.cinema && !f.companies.length : !f.genres.length && !f.networks.length)], [VERTICAL, vertical]];
const asksKinds = (a: Asks) => [...a.genres || [], ...a.without || []].some((g) => KIND_GENRES.includes(g));

export const asksFacts = (a: Asks) => !!(a.languages?.length || a.countries?.length || a.countriesOut?.length || a.keywords?.length || a.companies?.length || a.networks?.length
  || a.cast?.length || a.crew?.length || a.votes || a.votesTo || asksKinds(a) || a.collection || a.trailer
  || a.collections?.length || a.budgetFrom || a.revenueFrom || a.movieStatus?.length);

export async function factsOf(keys: string[]) {
  const out = new Map<string, Facts>(), tmdbKeys = keys.filter((k) => /^tmdb:(movie|tv):\d+$/.test(k));
  for (const r of await q.all<{ key: string; value: Facts }>('select key, value from detail_cache where key = any(?) and at > ?', tmdbKeys.map((k) => `facts:${k}`), Date.now() - STALE))
    if ('cinema' in r.value) out.set(r.key.slice(6), r.value);   // older entries: asked again
  await inParallel(tmdbKeys.filter((k) => !out.has(k)), 8, async (key) => {
    const [, type, id] = key.split(':');
    const d = await tmdb<Raw>(`/${type}/${id}?append_to_response=keywords,credits,videos${type === 'movie' ? ',release_dates' : ''}`).catch(() => null);
    if (!d) return;
    const coll = d.belongs_to_collection?.id || 0;
    const parts = coll ? (await tmdb<{ parts?: { id: number; release_date?: string }[] }>(`/collection/${coll}`).catch(() => null))?.parts || [] : [];
    // unreleased parts (no date) count last
    const order = parts.map((p) => [p.id, p.release_date || '9999'] as const).sort((x, y) => x[1].localeCompare(y[1])).map(([p]) => p);
    const top = (d.credits?.cast || []).slice(0, 10);
    const f: Facts = { movie: type === 'movie', lang: d.original_language || '', spoken: (d.spoken_languages || []).map((l) => l.iso_639_1), lands: d.origin_country || [],
      genres: ids(d.genres), keywords: ids(d.keywords?.keywords || d.keywords?.results), companies: ids(d.production_companies), networks: ids(d.networks),
      cast: ids(d.credits?.cast), crew: ids(d.credits?.crew), votes: d.vote_count || 0,
      runtime: d.runtime || 0, self: top.length ? top.filter((c) => SELF.test((c.character || '').trim())).length / top.length : 0,
      trailer: (d.videos?.results || []).some((v) => v.type === 'Trailer' && (v.site === 'YouTube' || v.site === 'Vimeo')), collection: coll, part: order.indexOf(Number(id)) + 1,
      budget: d.budget || 0, revenue: d.revenue || 0, status: d.status || '',
      cinema: (d.release_dates?.results || []).some((g) => (g.release_dates || []).some((x) => x.type === 2 || x.type === 3)) };
    out.set(key, f);
    await q.run(`insert into detail_cache (key, at, value) values (?, ?, ?::jsonb) on conflict (key) do update set at = excluded.at, value = excluded.value`,
      `facts:${key}`, Date.now(), JSON.stringify(f));
  });
  return out;
}

// languages: the original one, and a spoken one when TMDB has any; English with none only from these countries
const ENGLISH_LANDS = ['US', 'GB', 'CA', 'AU', 'IE', 'NZ'];
const speaks = (l: string[], f: Facts) => l.includes(f.lang) && (f.spoken.length ? f.spoken.some((s) => l.includes(s)) : f.lang !== 'en' || !f.lands.length || f.lands.some((c) => ENGLISH_LANDS.includes(c)));

// whether a title's facts fit the list
export function fits(a: Asks, f: Facts | undefined) {
  if (!f) return true;
  const any = (l: number[], p?: Picked[]) => { const inc = (p || []).filter((x) => !x.out); return !inc.length || inc.some((x) => l.includes(x.id)); };
  const none = (l: number[], p?: Picked[]) => !(p || []).some((x) => x.out && l.includes(x.id));
  const cast = (a.cast || []).filter((x) => !x.out), kw = (a.keywords || []).filter((x) => !x.out);
  return (!a.languages?.length || speaks(a.languages, f)) && (!a.countries?.length || f.lands.some((c) => a.countries!.includes(c)))
    && !a.countriesOut?.some((c) => f.lands.includes(c))
    && (a.kwMatch === 'all' ? kw.every((x) => f.keywords.includes(x.id)) : any(f.keywords, a.keywords)) && none(f.keywords, a.keywords) && any(f.companies, a.companies) && none(f.companies, a.companies)
    && (f.movie || (any(f.networks, picks(a.networks)) && none(f.networks, picks(a.networks))))
    && (!cast.length || (a.castMatch === 'all' ? cast.every((x) => f.cast.includes(x.id)) : cast.some((x) => f.cast.includes(x.id)))) && none(f.cast, a.cast)
    && any(f.crew, a.crew) && none(f.crew, a.crew)
    && (!a.votes || f.votes >= a.votes) && (!a.votesTo || f.votes <= a.votesTo) && (!a.trailer || f.trailer)
    && (!f.movie || (any(f.collection ? [f.collection] : [], a.collections) && none(f.collection ? [f.collection] : [], a.collections)
      && (!a.budgetFrom || f.budget >= a.budgetFrom) && (!a.revenueFrom || f.revenue >= a.revenueFrom) && (!a.movieStatus?.length || a.movieStatus.includes(f.status))))
    && (!a.collection || !f.movie || (a.collection === 'out' ? !f.collection : !!f.collection && (a.collection === 'in' || (a.collection === 'first' ? f.part === 1 : f.part > 1))))
    && KINDS.every(([g, is]) => (!f.movie && !SHOW_KINDS.includes(g)) || ((!a.genres?.includes(g) || is(f)) && (!a.without?.includes(g) || !is(f))));
}
