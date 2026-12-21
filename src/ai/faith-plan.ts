import { CIVILIZATION_CONTENT } from '../content/civilization-systems.ts';
import { FAITH_RULES, LEGEND_IDS } from '../content/faith-legends.ts';
import type { LegendId, TenetId } from '../content/faith-legends.ts';
import type { LeaderId } from '../content/leaders.ts';
import { isV30 } from '../content/pace-v30.ts';
import { viewCanOfferUnderCap } from '../core/faith-legends.ts';
import { hexDistance } from '../core/hex.ts';
import type { Command, PlayerView } from '../core/model.ts';
import { evaluateSpreadTargetV30 } from './faith-diplomacy-plan.ts';
import type { CitySpreadTrace } from './faith-diplomacy-plan.ts';

/** Leaders with a faith leaning seek their preferred legend first. */
const LEGEND_PREFERENCE: Partial<Record<LeaderId, LegendId>> = { lance: 'rayquaza', misty: 'kyogre', brock: 'groudon', oak: 'lugia', joy: 'hooh', giovanni: 'groudon', steven: 'rayquaza', jasmine: 'lugia', jenny: 'hooh' };
const TENET_PREFERENCE: Record<string, TenetId[]> = {
  aggressive: ['zealots', 'missionaries'], expansion: ['missionaries', 'pilgrims'], conservative: ['harmony', 'shrineFood'],
};

export type FaithPlanSource = 'faith-found' | 'faith-spread' | 'faith-offering';
export type FaithPlanOutcome = {
  action: Command['action'] | null;
  source: FaithPlanSource | null;
  spreads: Record<number, CitySpreadTrace>;
};

function runFaithPlan(view: PlayerView, collectTrace: boolean): FaithPlanOutcome {
  const spreads: Record<number, CitySpreadTrace> = {};
  const faith = view.expansion?.faith, civ = view.expansion?.civilization;
  if (!faith || !civ) return { action: null, source: null, spreads };
  const player = view.economy.player, mine = civ.player;
  const founded = faith.faiths.find(item => item.founderId === view.playerId);
  const v30 = isV30(view);
  // Offerings at shrine cities (gym or contest hall) once per city per round.
  const shrines = view.economy.cities.filter(city => view.expansion!.essences?.gyms.some(gym => gym.cityId === city.id) || view.expansion!.contests?.own.halls.includes(city.id));
  const offeringCity = (!v30 || viewCanOfferUnderCap(view))
    ? shrines.find(city => mine.offeredThisRoundByCity[city.id] === undefined && (city.food >= CIVILIZATION_CONTENT.offering.foodCost + 10 || player.gold >= CIVILIZATION_CONTENT.offering.goldCost + 60))
    : undefined;
  if (!founded) {
    const free = LEGEND_IDS.filter(id => !faith.faiths.some(item => item.legend === id));
    if (free.length && mine.lifetimeOfferings >= FAITH_RULES.foundLifetime && mine.offeringPoints >= FAITH_RULES.foundCost) {
      const preferred = player.leaderId ? LEGEND_PREFERENCE[player.leaderId] : undefined;
      const legend = preferred && free.includes(preferred) ? preferred : free[0];
      return { action: { type: 'FoundFaith', legend, tenets: TENET_PREFERENCE[player.personality] ?? ['missionaries', 'pilgrims'] }, source: 'faith-found', spreads };
    }
  } else if (v30) {
    // v30 legality + W5 A3 cap filter (C3-2): only visible cities (`view.cities`), checking view legality
    // first and then stopping on capped foreign cities or non-converting own cities without reading hidden data.
    const eligibleCities: typeof view.cities = [];
    const sortedVisible = [...view.cities].sort((a, b) => a.id - b.id);
    for (const city of sortedVisible) {
      const evaluation = evaluateSpreadTargetV30(view, city);
      if (collectTrace) spreads[city.id] = evaluation;
      if (evaluation.eligible) eligibleCities.push(city);
    }
    const target = eligibleCities.sort((a, b) => Number(b.ownerId === view.playerId) - Number(a.ownerId === view.playerId)
      || (faith.ownPressure[b.id] ?? 0) - (faith.ownPressure[a.id] ?? 0) || a.id - b.id)[0];
    if (target) {
      if (collectTrace && spreads[target.id]) spreads[target.id]!.selected = true;
      return { action: { type: 'SpreadFaith', cityId: target.id }, source: 'faith-spread', spreads };
    }
  } else if (mine.offeringPoints >= FAITH_RULES.spreadCost) {
    // Spread to the closest city not yet following us, preferring own cities, then rivals' capitals.
    const own = view.economy.cities.map(city => city.position);
    const target = view.cities.filter(city => city.ownerId !== null && faith.cityFaith[city.id] !== view.playerId
      && own.some(position => hexDistance(position, city.position, view.map) <= FAITH_RULES.spreadRange))
      .sort((a, b) => Number(b.ownerId === view.playerId) - Number(a.ownerId === view.playerId)
        || (faith.ownPressure[b.id] ?? 0) - (faith.ownPressure[a.id] ?? 0) || a.id - b.id)[0];
    if (target) return { action: { type: 'SpreadFaith', cityId: target.id }, source: 'faith-spread', spreads };
  }
  if (offeringCity) {
    return {
      action: { type: 'MakeOffering', cityId: offeringCity.id, resource: offeringCity.food >= CIVILIZATION_CONTENT.offering.foodCost + 10 ? 'food' : 'gold' },
      source: 'faith-offering',
      spreads,
    };
  }
  return { action: null, source: null, spreads };
}

export function planFaithActionWithTrace(view: PlayerView): FaithPlanOutcome {
  return runFaithPlan(view, true);
}

export function planFaithAction(view: PlayerView): Command['action'] | null {
  return runFaithPlan(view, false).action;
}
