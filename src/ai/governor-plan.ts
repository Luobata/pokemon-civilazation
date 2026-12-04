// docs/design/civ-mechanics-v28.md §1-D: the AI posts governors by city type and upgrades them with spare points (v28 only). Frontier
// cities (a civilization at war, or a foreign city, within 6) get 铁闪 (defence), the capital 灵雪 (research), the most productive city
// 磐叔, the city with the most trade routes 汐澄, any other 苔衣. With nobody left to post, the lowest-level arrived governor is upgraded.
import { GOVERNOR_IDS, GOVERNOR_RULES, promoteCost } from '../content/governors.ts';
import type { GovernorId } from '../content/governors.ts';
import type { GovernorAction } from '../core/governors.ts';
import { hexDistance } from '../core/hex.ts';
import type { PlayerView } from '../core/model.ts';

const FRONTIER = 6;

export function planGovernorAction(view: PlayerView): GovernorAction | null {
  const ledger = view.expansion?.governors;
  if (!ledger || ledger.points <= 0) return null;
  const cities = [...view.economy.cities].sort((a, b) => a.id - b.id);
  const governed = new Set(Object.values(ledger.governors).flatMap(item => item?.cityId === null || item?.cityId === undefined ? [] : [item.cityId]));
  const free = cities.filter(city => !governed.has(city.id));
  const unrecruited = GOVERNOR_IDS.filter(id => !ledger.governors[id]);
  if (free.length && unrecruited.length && ledger.points >= GOVERNOR_RULES.recruitCost) {
    const atWar = new Set(view.diplomacy.filter(pair => pair.status === 'war').map(pair => pair.a === view.playerId ? pair.b : pair.a));
    const foreign = [...view.cities, ...Object.values(view.knowledge.lastKnownCities)].filter(city => city.ownerId !== null && city.ownerId !== view.playerId);
    const frontier = (city: typeof cities[number]) => foreign.some(other => hexDistance(other.position, city.position, view.map) <= FRONTIER)
      || view.units.some(unit => unit.ownerId !== null && atWar.has(unit.ownerId) && hexDistance(unit.position, city.position, view.map) <= FRONTIER);
    const routes = (cityId: number) => (view.expansion?.cityNetwork?.routes ?? []).filter(route => route.fromCityId === cityId || route.toCityId === cityId).length;
    const wish = (city: typeof cities[number]): GovernorId[] => {
      const order: GovernorId[] = [];
      if (frontier(city)) order.push('spark');
      if (city.id === view.economy.player.headquartersCityId) order.push('mind');
      if (city.id === [...cities].sort((a, b) => b.yields.production - a.yields.production || a.id - b.id)[0]?.id) order.push('earth');
      if (routes(city.id) > 0 && routes(city.id) === Math.max(...cities.map(item => routes(item.id)))) order.push('tide');
      return [...order, 'sylvan', 'earth', 'mind', 'tide', 'spark'];
    };
    // The city whose first wish is still open, in city order (capital and frontier first).
    const ranked = [...free].sort((a, b) => Number(!frontier(a)) - Number(!frontier(b)) || Number(b.id === view.economy.player.headquartersCityId) - Number(a.id === view.economy.player.headquartersCityId) || a.id - b.id);
    for (const city of ranked) {
      const governorId = wish(city).find(id => unrecruited.includes(id));
      if (governorId) return { type: 'AppointGovernor', governorId, cityId: city.id };
    }
  }
  const upgradable = GOVERNOR_IDS.flatMap(id => { const item = ledger.governors[id]; return item && item.arrived && item.level < GOVERNOR_RULES.maxLevel ? [{ id, level: item.level }] : []; })
    .sort((a, b) => a.level - b.level || GOVERNOR_IDS.indexOf(a.id) - GOVERNOR_IDS.indexOf(b.id));
  return upgradable.length && ledger.points >= promoteCost(upgradable[0].level) ? { type: 'PromoteGovernor', governorId: upgradable[0].id } : null;
}
