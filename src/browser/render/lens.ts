// docs/design/art-gameplay-next.md phase 1: information lenses. A lens tints the whole map by one kind of information and the
// rest of the map fades under a paper veil (painted/backend.ts drawLens). Every lens reads the PlayerView only — tiles the viewer
// has never explored never get a wash, and nothing is taken from outside the view. Pure (no DOM), so it is unit-tested in Node.
import { GOVERNOR_IDS, GOVERNORS } from '../../content/governors.ts';
import { LEGENDS } from '../../content/faith-legends.ts';
import type { LegendId } from '../../content/faith-legends.ts';
import { hexDistance, hexToIndex, indexToHex, neighbors } from '../../core/hex.ts';
import type { PlayerView } from '../../core/model.ts';
import { isRiver } from '../../core/terrain.ts';
import { usesV28 } from '../../core/v28.ts';
import { citySiteSurvey } from '../city-sites.ts';
import { knownCities } from '../../ai/query.ts';

export type LensId = 'yields' | 'settle' | 'territory' | 'faith' | 'network' | 'disaster';
export const LENS_IDS: readonly LensId[] = ['yields', 'settle', 'territory', 'faith', 'network', 'disaster'];
export const LENS_NAMES: Record<LensId, string> = { yields: '产出', settle: '建城', territory: '领土与羁绊', faith: '信仰', network: '馆主与城市网络', disaster: '灾害风险' };
/** Short labels for the picker buttons. */
export const LENS_SHORT: Record<LensId, string> = { yields: '产出', settle: '建城', territory: '领土', faith: '信仰', network: '网络', disaster: '灾害' };

/** One legend row; `key` is what the washes refer to. */
export type LensTone = { key: string; color: string; label: string };
export type SceneLens = {
  id: LensId;
  /** Tinted tiles (`tone` is a key of `legend`). */
  washes: { index: number; tone: string }[];
  /** Numbered or lettered marks on top (e.g. the best city sites). */
  pins: { index: number; text: string; tone: string }[];
  legend: LensTone[];
  /** One line under the legend: what the lens shows, or why it is empty. */
  note: string;
};

/** Whether the lens has anything to show in this game (the picker hides the others). */
export function lensAvailable(view: PlayerView, id: LensId): boolean {
  const expansion = view.expansion;
  if (id === 'faith') return Boolean(expansion?.faith);
  if (id === 'network') return Boolean(expansion?.cityNetwork || expansion?.governors || expansion?.roads);
  if (id === 'disaster') return usesV28(view) && Boolean(expansion?.disasters) && expansion!.disasters!.frequency !== 'off';
  return true;
}

/**
 * Which known city (in sight or remembered) each claimed tile belongs to: the nearest known city of an owner the tile lists. Cities of an owner the tile
 * does not list never take it. Cached per view.
 */
const regionCache = new WeakMap<PlayerView, Map<number, number>>();
export function cityRegions(view: PlayerView): Map<number, number> {
  const cached = regionCache.get(view);
  if (cached) return cached;
  const out = new Map<number, number>();
  const byOwner = new Map<number, { id: number; position: { q: number; r: number } }[]>();
  const cities = knownCities(view);
  for (const city of cities) if (city.ownerId !== null) byOwner.set(city.ownerId, [...(byOwner.get(city.ownerId) ?? []), city]);
  for (const [index, owners] of view.territoryOwnerIds.entries()) {
    if (!owners?.length || view.map.tiles[index] === null) continue;
    const hex = indexToHex(index, view.map);
    let best: { id: number; distance: number } | null = null;
    for (const owner of owners) for (const city of byOwner.get(owner) ?? []) {
      const distance = hexDistance(city.position, hex, view.map);
      if (!best || distance < best.distance || (distance === best.distance && city.id < best.id)) best = { id: city.id, distance };
    }
    if (best) out.set(index, best.id);
  }
  for (const city of cities) { const index = hexToIndex(city.position, view.map); if (index !== null) out.set(index, city.id); }
  regionCache.set(view, out);
  return out;
}

// Watercolour pigments, light enough to wash over the painted ground and dark enough for the pooled edge.
const INK = {
  best: '#3E9B57', good: '#8DBA4E', fair: '#D6C35C', near: '#B39A8C', blocked: '#7E7466',
  bondHigh: '#4F9E6A', bondMid: '#D9A441', bondLow: '#C4493E',
  seated: '#D4A83A', travelling: '#EAD08A', road1: '#A8743E', road2: '#6F7C8C', route: '#3E8E9A',
  warned: '#C0362C', eruption: '#D0643A', flood: '#4A82C0', storm: '#9C8AC6', soil: '#5C8A3A',
} as const;
const FACTION_INK = ['#3BA68A', '#D3655C', '#9B83D0', '#D59A45'];
const factionInk = (ownerId: number | null) => ownerId === null ? '#A08C6A' : FACTION_INK[ownerId] ?? '#5F6E66';

const lensCache = new WeakMap<PlayerView, Map<LensId, SceneLens>>();
/** The lens as the viewer can know it (cached per view and lens). */
export function buildLens(view: PlayerView, id: LensId): SceneLens {
  let byId = lensCache.get(view);
  const cached = byId?.get(id);
  if (cached) return cached;
  const lens = compute(view, id);
  // Defence in depth: a wash or pin on a tile the viewer never explored would leak the map.
  lens.washes = lens.washes.filter(item => view.map.tiles[item.index] !== null && view.map.tiles[item.index] !== undefined);
  lens.pins = lens.pins.filter(item => view.map.tiles[item.index] !== null && view.map.tiles[item.index] !== undefined);
  if (!byId) { byId = new Map(); lensCache.set(view, byId); }
  byId.set(id, lens);
  return lens;
}

function compute(view: PlayerView, id: LensId): SceneLens {
  switch (id) {
    case 'yields': return { id, washes: [], pins: [], note: '每格的食物、生产、金币、科研（缩放够近时显示）。',
      legend: [{ key: 'food', color: '#7DBF5A', label: '食物' }, { key: 'production', color: '#C9773C', label: '生产' }, { key: 'gold', color: '#E2B83E', label: '金币' }, { key: 'research', color: '#4F8FD0', label: '科研' }] };
    case 'settle': return settleLens(view);
    case 'territory': return territoryLens(view);
    case 'faith': return faithLens(view);
    case 'network': return networkLens(view);
    case 'disaster': return disasterLens(view);
  }
}

function settleLens(view: PlayerView): SceneLens {
  const survey = citySiteSurvey(view);
  const top = Math.max(1, ...survey.tiles.map(tile => tile.score));
  const washes: SceneLens['washes'] = [];
  for (const tile of survey.tiles) washes.push({ index: tile.index, tone: tile.score >= top * .8 ? 'best' : tile.score >= top * .55 ? 'good' : 'fair' });
  for (const index of survey.near) washes.push({ index, tone: 'near' });
  for (const index of survey.blocked) washes.push({ index, tone: 'blocked' });
  return { id: 'settle', washes, pins: survey.best.map(site => ({ index: site.index, text: String(site.rank), tone: 'best' })),
    legend: [{ key: 'best', color: INK.best, label: '上佳城址' }, { key: 'good', color: INK.good, label: '不错' }, { key: 'fair', color: INK.fair, label: '一般' },
      { key: 'near', color: INK.near, label: '离已知城市不到 4 格' }, { key: 'blocked', color: INK.blocked, label: '不能建城（高山、地标、道馆）' }],
    note: '按已知地形估算，未计路程；①②③ 是全图最好的三处。' };
}

function territoryLens(view: PlayerView): SceneLens {
  const regions = cityRegions(view), bonds = view.expansion?.bonds, owners = new Map(knownCities(view).map(city => [city.id, city.ownerId]));
  const washes: SceneLens['washes'] = [], seen = new Set<number>();
  for (const [index, cityId] of regions) {
    const owner = owners.get(cityId);
    if (owner === undefined) continue;
    if (owner === view.playerId && bonds?.[cityId]) {
      const bond = bonds[cityId].bond;
      washes.push({ index, tone: bond >= 70 ? 'bondHigh' : bond >= 40 ? 'bondMid' : 'bondLow' });
    } else { washes.push({ index, tone: `owner${owner ?? 'N'}` }); seen.add(owner ?? -1); }
  }
  const legend: LensTone[] = bonds ? [{ key: 'bondHigh', color: INK.bondHigh, label: '你的城市 · 羁绊 70 以上' }, { key: 'bondMid', color: INK.bondMid, label: '羁绊 40–69' },
    { key: 'bondLow', color: INK.bondLow, label: '羁绊低于 40（有脱离风险）' }] : [{ key: `owner${view.playerId}`, color: factionInk(view.playerId), label: '你的领土' }];
  if (!bonds) seen.delete(view.playerId);
  for (const owner of [...seen].sort((a, b) => a - b)) legend.push({ key: `owner${owner === -1 ? 'N' : owner}`, color: factionInk(owner === -1 ? null : owner), label: owner === -1 ? '中立城市' : `文明 ${owner + 1} 的领土` });
  return { id: 'territory', washes, pins: [], legend, note: bonds ? '你的城市按羁绊着色，其他文明按文明颜色。' : '各文明的领土。' };
}

function faithLens(view: PlayerView): SceneLens {
  const faith = view.expansion?.faith, regions = cityRegions(view);
  if (!faith) return { id: 'faith', washes: [], pins: [], legend: [], note: '这一局没有传说信仰。' };
  const legendOf = new Map<number, LegendId>();
  for (const city of view.cities) {
    const founder = faith.cityFaith[city.id];
    const legend = founder === undefined ? undefined : faith.faiths.find(item => item.founderId === founder)?.legend;
    if (legend) legendOf.set(city.id, legend);
  }
  const washes: SceneLens['washes'] = [], used = new Set<LegendId>();
  for (const [index, cityId] of regions) { const legend = legendOf.get(cityId); if (legend) { washes.push({ index, tone: legend }); used.add(legend); } }
  const legend = [...used].sort().map(id => ({ key: id, color: LEGENDS[id].color, label: `${LEGENDS[id].name}的信仰` }));
  return { id: 'faith', washes, pins: [], legend, note: legend.length ? '各城信奉的传说。' : '还没有城市信奉传说。' };
}

function networkLens(view: PlayerView): SceneLens {
  const expansion = view.expansion, regions = cityRegions(view), washes: SceneLens['washes'] = [], pins: SceneLens['pins'] = [];
  const ledger = expansion?.governors, tone = new Map<number, string>();
  if (ledger) {
    for (const [cityId] of Object.entries(ledger.cities)) tone.set(Number(cityId), 'seated');
    for (const id of GOVERNOR_IDS) { const cityId = ledger.governors[id]?.cityId; if (cityId !== undefined && cityId !== null && !tone.has(cityId)) tone.set(cityId, 'travelling'); }
  }
  for (const [index, cityId] of regions) { const t = tone.get(cityId); if (t) washes.push({ index, tone: t }); }
  for (const city of view.cities) {
    const seated = ledger?.cities[city.id], index = hexToIndex(city.position, view.map);
    if (seated && index !== null) pins.push({ index, text: GOVERNORS[seated.governorId].name.slice(0, 1), tone: 'seated' });
  }
  const roadTone = new Map<number, string>();
  for (const tile of expansion?.roads?.tiles ?? []) roadTone.set(tile.tileIndex, tile.tier >= 2 ? 'road2' : 'road1');
  const routeCities = new Set((expansion?.cityNetwork?.routes ?? []).flatMap(route => [route.fromCityId, route.toCityId]));
  for (const city of view.cities) if (routeCities.has(city.id)) { const index = hexToIndex(city.position, view.map); if (index !== null) roadTone.set(index, 'route'); }
  const overridden = new Set(roadTone.keys());
  const merged = [...washes.filter(item => !overridden.has(item.index)), ...[...roadTone].map(([index, t]) => ({ index, tone: t }))];
  const legend: LensTone[] = [];
  if (ledger) legend.push({ key: 'seated', color: INK.seated, label: '馆主已到任' }, { key: 'travelling', color: INK.travelling, label: '馆主在路上' });
  if (expansion?.roads) legend.push({ key: 'road1', color: INK.road1, label: '1 级道路' }, { key: 'road2', color: INK.road2, label: '2 级道路' });
  if (expansion?.cityNetwork) legend.push({ key: 'route', color: INK.route, label: '有商路的城市' });
  return { id: 'network', washes: merged, pins, legend, note: '馆主派驻的城市、道路等级和商路。' };
}

function disasterLens(view: PlayerView): SceneLens {
  const ledger = view.expansion?.disasters, map = view.map, washes = new Map<number, string>();
  const rank: Record<string, number> = { warned: 5, eruption: 4, soil: 3, flood: 2, storm: 1 };
  const put = (index: number, tone: string) => { if (map.tiles[index] === null || map.tiles[index] === undefined) return; const old = washes.get(index); if (!old || rank[tone] > rank[old]) washes.set(index, tone); };
  for (const [index, biome] of map.tiles.entries()) {
    if (biome === null) continue;
    if (biome === 'volcano') { put(index, 'eruption'); for (const hex of neighbors(indexToHex(index, map), map)) { const n = hexToIndex(hex, map); if (n !== null && map.tiles[n] !== 'ocean') put(n, 'eruption'); } }
    else if (biome !== 'ocean' && map.features && isRiver(map, index)) put(index, 'flood');
    else if (biome === 'snow' || biome === 'desert') put(index, 'storm');
  }
  for (const [index, soil] of Object.entries(ledger?.soil ?? {})) if (soil) put(Number(index), 'soil');
  for (const item of ledger?.pending ?? []) for (const index of item.tiles) put(index, 'warned');
  for (const storm of ledger?.storms ?? []) for (const index of storm.tiles) put(index, 'warned');
  return { id: 'disaster', washes: [...washes].map(([index, tone]) => ({ index, tone })), pins: [],
    legend: [{ key: 'warned', color: INK.warned, label: '已预警 / 正在发生' }, { key: 'eruption', color: INK.eruption, label: '火山喷发（火山和周围一圈）' },
      { key: 'flood', color: INK.flood, label: '河流泛滥（河边）' }, { key: 'storm', color: INK.storm, label: '暴风雪 / 沙暴（雪地、沙漠）' }, { key: 'soil', color: INK.soil, label: '灾后沃土（食物 +1～2）' }],
    note: '按已知地形标出可能受灾的地方；灾害会提前一轮预警。' };
}

/** The colour of a tone in this lens (owner tones are resolved from the faction palette). */
export function lensToneColor(lens: SceneLens, tone: string): string {
  const row = lens.legend.find(item => item.key === tone);
  if (row) return row.color;
  if (tone.startsWith('owner')) { const owner = tone.slice(5); return factionInk(owner === 'N' ? null : Number(owner)); }
  return (INK as Record<string, string>)[tone] ?? '#8C7A5A';
}
