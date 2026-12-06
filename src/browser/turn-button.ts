// End-turn state machine (P0-5, Civilization-style): the button names the first thing still waiting for the
// player ("选择研究 ›", "城市 1 需要生产 ›", "单位需要命令（2）›") and a click goes there; only with nothing
// pending does it read "第 N 轮 · 下一回合 ›". v22: a pending era dedication comes first ("选择时代献礼 ›", opens the era screen). Shift+click or Ctrl/⌘+Enter ends the turn regardless.
// Units have no "skip" command, so a unit the button has already led the player to counts as reviewed for the
// rest of the round (it stays selectable with the ‹ › cycle buttons).
import type { TechId } from '../content/economy.ts';
import type { Content } from '../content/units.ts';
import { CHARTERS } from '../content/policies.ts';
import { canResearch } from '../core/economy-commands.ts';
import { hexDistance } from '../core/hex.ts';
import type { MapUnit, PlayerView } from '../core/model.ts';
import { ROLE_POKEMON } from '../content/roles.ts';
import { conferenceDue } from './client-plans.ts';
import { cityName } from './city-names.ts';

/** `tip`: the chip's hover card (title and accessible description). */
export type Reminder = { label: string; target: string; tip?: string };
export type TurnStep =
  | { kind: 'dedication' | 'research' | 'charter'; label: string; panel: string }
  | { kind: 'conference'; label: string }
  | { kind: 'city'; label: string; cityId: number }
  | { kind: 'unit'; label: string; unitId: number; remaining: number }
  | { kind: 'ready'; label: string };

/** Units waiting for orders this round that the end-turn button has already shown (cleared when the round changes). */
export class ReviewedUnits {
  private round = -1;
  private readonly ids = new Set<number>();
  of(round: number): ReadonlySet<number> { if (round !== this.round) { this.round = round; this.ids.clear(); } return this.ids; }
  add(round: number, unitId: number): void { this.of(round); this.ids.add(unitId); }
  clear(): void { this.round = -1; this.ids.clear(); }
}

/** Playtest 2026-11 B2: a civilian's role (units from before v20 roles are settlers, as in the unit bar). */
const civilianRole = (unit: MapUnit) => unit.kind !== 'logistics' ? null : unit.role === 'builder' || unit.role === 'trader' ? unit.role : 'settler';
export const idleCityIds = (view: PlayerView): number[] => view.economy.cities.filter(city => city.queue.length === 0).map(city => city.id).sort((a, b) => a - b);
/** Own units waiting for orders (v28: not those on a standing order — fortify, alert, sleep). */
export const idleUnitIds = (view: PlayerView): number[] => view.units.filter(unit => unit.ownerId === view.playerId && unit.actionLeft && !unit.stance).map(unit => unit.id).sort((a, b) => a - b);
/** The id after (step 1) or before (step −1) `current` in a sorted id list, wrapping around. */
export function cycleId(ids: readonly number[], current: number | null, step: 1 | -1 = 1): number | null {
  if (!ids.length) return null;
  if (step === 1) return ids.find(id => id > (current ?? -1)) ?? ids[0]!;
  return [...ids].reverse().find(id => id < (current ?? Infinity)) ?? ids.at(-1)!;
}

/** Reminders shown as chips above the end-turn button (Civilization "needs orders"). */
export function turnReminders(view: PlayerView, content: Content, reviewed: ReadonlySet<number> = new Set()): Reminder[] {
  const items: Reminder[] = [];
  const player = view.economy.player;
  const dedication = view.expansion?.eraHonors?.dedication;
  if (dedication?.pending) items.push({ label: dedication.pending > 1 ? `选择 ${dedication.pending} 张时代献礼` : '选择时代献礼', target: '#era-panel' });
  if (player.research.techId === null && (Object.keys(content.techs) as TechId[]).some(id => canResearch(player, id, content))) items.push({ label: '选择研究', target: '#research-panel' });
  const policies = view.expansion?.policies;
  if (policies && policies.charterId === null && policies.adopted.length < Object.keys(CHARTERS).length) items.push({ label: '选择规章', target: '#policy-panel' });
  // Playtest 2026-11b O3: the league conference in the 5 rounds before a season, while eligible and not registered.
  const conference = conferenceDue(view);
  if (conference !== null) items.push({ label: `报名联盟大会（${conference ? `${conference} 轮后` : '本轮'}）`, target: 'conference',
    tip: `第 ${view.expansion!.civilization.championship.nextSeason} 届联盟大会${conference ? `还有 ${conference} 轮` : '本轮举办'}，你还没报名：和平时报名六只宝可梦。` });
  const shaky = Object.values(view.expansion?.bonds ?? {}).filter(info => info.bond < 30 && info.pressure.total < 0).length;
  if (shaky) items.push({ label: `${shaky} 城羁绊告急`, target: 'city' });
  const exposed = view.units.filter(unit => unit.ownerId === view.playerId && unit.kind === 'logistics'
    && !view.economy.cities.some(city => hexDistance(city.position, unit.position, view.map) === 0)
    && view.units.some(other => other.kind === 'pokemon' && other.ownerId !== view.playerId && (other.ownerId === null || view.diplomacy.some(pair => pair.status === 'war' && (pair.a === other.ownerId || pair.b === other.ownerId) && (pair.a === view.playerId || pair.b === view.playerId))) && hexDistance(other.position, unit.position, view.map) <= 2)
    && !view.units.some(guard => guard.ownerId === view.playerId && guard.kind === 'pokemon' && hexDistance(guard.position, unit.position, view.map) <= 1));
  if (exposed.length) items.push({ label: `${ROLE_POKEMON[civilianRole(exposed[0]!)!].unitName}有危险`, target: `danger:${exposed[0]!.id}` });
  const idleCities = idleCityIds(view).length;
  if (idleCities) items.push({ label: `${idleCities} 城空闲`, target: 'city', tip: `${idleCityIds(view).map(id => cityName(view, id)).join('、')} 的生产队列是空的：点击前往，城市面板里有一键「建议」。` });
  const settler = view.units.find(unit => unit.ownerId === view.playerId && civilianRole(unit) === 'settler' && unit.actionLeft);
  if (settler && !exposed.some(unit => unit.id === settler.id)) items.push({ label: '开拓队：去建新城', target: `unit:${settler.id}` });
  const idleUnits = idleUnitIds(view).filter(id => !reviewed.has(id)).length;
  if (idleUnits) items.push({ label: `${idleUnits} 单位待命`, target: 'unit' });
  return items;
}

/** What the end-turn button says and where a plain click goes: a dedication (v22), research, charter, an idle city, a unit waiting for orders, or the next turn. */
export function turnStep(view: PlayerView, reminders: readonly Reminder[], selection: { unitId: number | null; cityId: number | null }, reviewed: ReadonlySet<number>,
  seen: { conference?: boolean } = {}): TurnStep {
  if (reminders.some(item => item.target === '#era-panel')) return { kind: 'dedication', label: '选择时代献礼 ›', panel: '#era-panel' };
  if (reminders.some(item => item.target === '#research-panel')) return { kind: 'research', label: '选择研究 ›', panel: '#research-panel' };
  if (reminders.some(item => item.target === '#policy-panel')) return { kind: 'charter', label: '选择规章 ›', panel: '#policy-panel' };
  // O3: once a round (a second plain click goes on, Shift+click always ends the turn).
  if (reminders.some(item => item.target === 'conference') && !seen.conference) return { kind: 'conference', label: '报名联盟大会 ›' };
  const cities = idleCityIds(view);
  if (cities.length) {
    // Stay on the selected city while it still needs production; otherwise go to the next idle one.
    const cityId = selection.cityId !== null && cities.includes(selection.cityId) ? selection.cityId : cycleId(cities, selection.cityId)!;
    return { kind: 'city', label: `${cityName(view, cityId)} 需要生产 ›`, cityId };
  }
  const units = idleUnitIds(view).filter(id => !reviewed.has(id));
  if (units.length) return { kind: 'unit', label: `单位需要命令（${units.length}）›`, unitId: cycleId(units, selection.unitId)!, remaining: units.length };
  return { kind: 'ready', label: `第 ${view.round} 轮 · 下一回合 ›` };
}
