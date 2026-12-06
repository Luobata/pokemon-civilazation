// docs/design/art-gameplay-next.md phase 4 (G5, v28): competitive Great People points & global named character pool.
// Replaces one-shot phantoms strictly in v28 (usesV28); v27 state, events and smoke remain completely untouched.
import { GREAT_PEOPLE_BY_CATEGORY, GREAT_PEOPLE_BY_ID, GREAT_PEOPLE_RULES, GREAT_PERSON_CATEGORIES } from '../content/great-people.ts';
import type { GreatPersonCategory, GreatPersonId } from '../content/great-people.ts';
import { contentFor, techOf } from '../content/units.ts';
import type { Content } from '../content/units.ts';
import { maxCityHp } from './city.ts';
import { isMapUnit } from './model.ts';
import type { Command, EventPayload, GameState, MapUnit } from './model.ts';
import { maxUnitHp } from './unit.ts';
import { usesV28 } from './v28.ts';

export type GreatPersonClaim = {
  personId: GreatPersonId;
  category: GreatPersonCategory;
  playerId: number;
  round: number;
  activatedRound: number | null;
};

export type GreatPeopleState = {
  points: Record<number, Record<GreatPersonCategory, number>>;
  current: Record<GreatPersonCategory, GreatPersonId | null>;
  passed: Record<number, Partial<Record<GreatPersonCategory, GreatPersonId>>>;
  owned: Record<number, GreatPersonId[]>;
  claimed: GreatPersonClaim[];
};

export type GreatPeopleView = {
  points: Record<GreatPersonCategory, number>;
  rates: Record<GreatPersonCategory, number>;
  current: Record<GreatPersonCategory, GreatPersonId | null>;
  passed: Partial<Record<GreatPersonCategory, GreatPersonId>>;
  owned: GreatPersonId[];
  standings: Record<GreatPersonCategory, { playerId: number; points: number }[]>;
  claimed: GreatPersonClaim[];
};

export type GreatPeopleAction =
  | { type: 'RecruitGreatPerson'; category: GreatPersonCategory }
  | { type: 'PassGreatPerson'; category: GreatPersonCategory }
  | { type: 'ActivateGreatPerson'; personId: string; cityId?: number };

export type GreatPeopleEvent =
  | { type: 'GreatPersonRecruited'; playerId: number; personId: string; category: GreatPersonCategory; public: true }
  | { type: 'GreatPersonPassed'; playerId: number; personId: string; category: GreatPersonCategory }
  | { type: 'GreatPersonActivated'; playerId: number; personId: string; category: GreatPersonCategory; cityId?: number; summary: string; public: true };

export const isGreatPeopleAction = (action: Command['action']): action is GreatPeopleAction =>
  action.type === 'RecruitGreatPerson' || action.type === 'PassGreatPerson' || action.type === 'ActivateGreatPerson';

const zeroPoints = (): Record<GreatPersonCategory, number> => ({
  scientist: 0, engineer: 0, merchant: 0, general: 0, artist: 0,
});

export function initializeGreatPeople(state: GameState): void {
  if (!usesV28(state) || !state.expansion) return;
  state.expansion.greatPeople = {
    points: Object.fromEntries(state.turnOrder.map(id => [id, zeroPoints()])),
    current: {
      scientist: GREAT_PEOPLE_BY_CATEGORY.scientist[0].id,
      engineer: GREAT_PEOPLE_BY_CATEGORY.engineer[0].id,
      merchant: GREAT_PEOPLE_BY_CATEGORY.merchant[0].id,
      general: GREAT_PEOPLE_BY_CATEGORY.general[0].id,
      artist: GREAT_PEOPLE_BY_CATEGORY.artist[0].id,
    },
    passed: Object.fromEntries(state.turnOrder.map(id => [id, {}])),
    owned: Object.fromEntries(state.turnOrder.map(id => [id, []])),
    claimed: [],
  };
}

/** Per-round GP points earned by `playerId` across all 5 categories. Pure, deterministic, zero RNG. */
export function greatPersonRates(state: GameState, playerId: number): Record<GreatPersonCategory, number> {
  const player = state.players[playerId];
  if (!player || player.eliminated) return zeroPoints();
  const ownCities = Object.values(state.cities).filter(city => city.ownerId === playerId);
  const ownCityIds = new Set(ownCities.map(city => city.id));
  const districts = Object.values(state.expansion?.districts?.tiles ?? {}).filter(d => ownCityIds.has(d.cityId));
  const routes = (state.expansion?.cityNetwork?.routes ?? []).filter(r => r.ownerId === playerId).length;
  const halls = state.expansion?.contests?.[playerId]?.halls.length ?? 0;

  const hasBuilding = (id: string) => ownCities.filter(c => c.buildingIds.includes(id as never)).length;
  const hasDistrict = (kind: string) => districts.filter(d => d.kind === kind).length;

  return {
    scientist: GREAT_PEOPLE_RULES.basePerRound
      + hasBuilding('observatory') * GREAT_PEOPLE_RULES.buildingPerRound
      + hasDistrict('researchDistrict') * GREAT_PEOPLE_RULES.districtPerRound,
    engineer: GREAT_PEOPLE_RULES.basePerRound
      + hasBuilding('workshop') * GREAT_PEOPLE_RULES.buildingPerRound
      + hasDistrict('powerPlantDistrict') * GREAT_PEOPLE_RULES.districtPerRound,
    merchant: GREAT_PEOPLE_RULES.basePerRound
      + hasBuilding('meetingHall') * GREAT_PEOPLE_RULES.buildingPerRound
      + hasDistrict('harborDistrict') * GREAT_PEOPLE_RULES.districtPerRound
      + routes * GREAT_PEOPLE_RULES.tradeRouteMerchantPerRound,
    general: GREAT_PEOPLE_RULES.basePerRound
      + hasBuilding('trainingGround') * GREAT_PEOPLE_RULES.buildingPerRound
      + hasDistrict('gymDistrict') * GREAT_PEOPLE_RULES.districtPerRound,
    artist: GREAT_PEOPLE_RULES.basePerRound
      + hasBuilding('pasture') * GREAT_PEOPLE_RULES.buildingPerRound
      + hasDistrict('gardenDistrict') * GREAT_PEOPLE_RULES.districtPerRound
      + halls * GREAT_PEOPLE_RULES.contestHallArtistPerRound,
  };
}

/** Called from v28 MakeOffering so shrine offerings also accelerate Great People points. */
export function grantOfferingGreatPersonPoints(state: GameState, playerId: number): void {
  const gp = state.expansion?.greatPeople;
  if (!usesV28(state) || !gp) return;
  const bag = gp.points[playerId];
  if (!bag) return;
  for (const cat of GREAT_PERSON_CATEGORIES) bag[cat] += GREAT_PEOPLE_RULES.offeringBonusPoints;
}

function nextPersonAfter(category: GreatPersonCategory, personId: GreatPersonId): GreatPersonId | null {
  const list = GREAT_PEOPLE_BY_CATEGORY[category];
  const idx = list.findIndex(item => item.id === personId);
  return idx >= 0 && idx + 1 < list.length ? list[idx + 1].id : null;
}

export function validateGreatPeopleAction(state: GameState, actorId: number, action: GreatPeopleAction): string | null {
  const gp = state.expansion?.greatPeople;
  if (!usesV28(state) || !gp || state.players[actorId]?.eliminated) return 'great-people-unavailable';
  if (action.type === 'RecruitGreatPerson') {
    const currentId = gp.current[action.category];
    if (!currentId) return 'great-person-exhausted';
    if (gp.passed[actorId]?.[action.category] === currentId) return 'great-person-passed';
    const def = GREAT_PEOPLE_BY_ID[currentId];
    if (!def) return 'great-person-unavailable';
    return (gp.points[actorId]?.[action.category] ?? 0) >= def.cost ? null : 'insufficient-great-person-points';
  }
  if (action.type === 'PassGreatPerson') {
    const currentId = gp.current[action.category];
    if (!currentId) return 'great-person-exhausted';
    if (gp.passed[actorId]?.[action.category] === currentId) return 'great-person-already-passed';
    if (nextPersonAfter(action.category, currentId) === null) return 'great-person-last';
    const def = GREAT_PEOPLE_BY_ID[currentId];
    if (!def) return 'great-person-unavailable';
    return (gp.points[actorId]?.[action.category] ?? 0) >= def.cost ? null : 'insufficient-great-person-points';
  }
  const owned = gp.owned[actorId] ?? [];
  if (!owned.includes(action.personId as GreatPersonId)) return 'great-person-not-owned';
  const def = GREAT_PEOPLE_BY_ID[action.personId];
  if (!def) return 'great-person-unavailable';
  if (def.needsCity) {
    if (action.cityId === undefined) return 'city-required';
    const city = state.cities[action.cityId];
    if (!city || city.ownerId !== actorId) return 'city-unavailable';
  }
  return null;
}

export function applyGreatPeopleAction(state: GameState, actorId: number, action: GreatPeopleAction, content: Content = contentFor(state.setup)): EventPayload[] {
  const gp = state.expansion!.greatPeople!;
  if (action.type === 'RecruitGreatPerson') {
    const currentId = gp.current[action.category]!;
    const def = GREAT_PEOPLE_BY_ID[currentId]!;
    gp.points[actorId][action.category] -= def.cost;
    gp.owned[actorId].push(currentId);
    gp.claimed.push({ personId: currentId, category: action.category, playerId: actorId, round: state.round, activatedRound: null });
    gp.current[action.category] = nextPersonAfter(action.category, currentId);
    for (const id of state.turnOrder) {
      if (gp.passed[id]?.[action.category] === currentId) delete gp.passed[id][action.category];
    }
    return [{ type: 'GreatPersonRecruited', playerId: actorId, personId: currentId, category: action.category, public: true }];
  }
  if (action.type === 'PassGreatPerson') {
    const currentId = gp.current[action.category]!;
    gp.passed[actorId][action.category] = currentId;
    return [{ type: 'GreatPersonPassed', playerId: actorId, personId: currentId, category: action.category }];
  }

  // ActivateGreatPerson
  const def = GREAT_PEOPLE_BY_ID[action.personId]!;
  const fx = def.effect;
  const player = state.players[actorId];
  const worldPlayer = state.expansion?.world.players[actorId];
  const ownCities = Object.values(state.cities).filter(c => c.ownerId === actorId).sort((a, b) => a.id - b.id);
  const targetCity = action.cityId !== undefined ? state.cities[action.cityId] : ownCities[0];
  const ownPokemon = Object.values(state.units)
    .filter(isMapUnit)
    .filter((u): u is Extract<MapUnit, { kind: 'pokemon' }> => u.ownerId === actorId && u.kind === 'pokemon')
    .sort((a, b) => b.xp - a.xp || a.id - b.id);

  if (fx.research) {
    const techId = player.research.techId;
    if (techId) {
      const progress = (player.research.progressByTech[techId] ?? 0) + player.research.reserve + fx.research;
      const cost = techOf(content, techId).cost;
      player.research.progressByTech[techId] = Math.min(progress, cost);
      if (progress >= cost) {
        if (!player.research.unlockedIds.includes(techId)) {
          player.research.unlockedIds.push(techId);
          player.research.unlockedIds.sort();
        }
        player.research.reserve = progress - cost;
        player.research.techId = null;
      } else {
        player.research.reserve = 0;
      }
    } else {
      player.research.reserve += fx.research;
    }
  }
  if (fx.reserveResearch) player.research.reserve += fx.reserveResearch;
  if (fx.production && targetCity) {
    const civ = state.expansion!.civilization;
    const prev = civ.pendingProductionByCity[targetCity.id];
    civ.pendingProductionByCity[targetCity.id] = {
      playerId: actorId,
      amount: (prev?.playerId === actorId ? prev.amount : 0) + fx.production,
    };
  }
  if (fx.gold) player.gold += fx.gold;
  if (fx.food && targetCity) targetCity.food += fx.food;
  if (fx.population && targetCity) targetCity.population += fx.population;
  if (fx.cityHeal && targetCity) targetCity.hp = Math.min(maxCityHp(targetCity, content), targetCity.hp + fx.cityHeal);
  if (fx.allCitiesHeal) {
    for (const city of ownCities) city.hp = Math.min(maxCityHp(city, content), city.hp + fx.allCitiesHeal);
  }
  if (fx.satisfaction && worldPlayer) worldPlayer.satisfaction = Math.min(100, worldPlayer.satisfaction + fx.satisfaction);
  if (fx.pokeBalls) player.ballInventory.pokeBall += fx.pokeBalls;
  if (fx.greatBalls) player.ballInventory.greatBall += fx.greatBalls;
  if (fx.allUnitsXp) {
    for (const unit of ownPokemon) unit.xp += fx.allUnitsXp;
  }
  if (fx.unitXp || fx.unitHeal || fx.unitFullHeal) {
    for (const unit of ownPokemon.slice(0, GREAT_PEOPLE_RULES.maxGeneralUnits)) {
      if (fx.unitXp) unit.xp += fx.unitXp;
      if (fx.unitFullHeal) unit.hp = maxUnitHp(unit, content);
      else if (fx.unitHeal) unit.hp = Math.min(maxUnitHp(unit, content), unit.hp + fx.unitHeal);
    }
  }
  if (fx.allCitiesBond && state.expansion?.bonds) {
    for (const city of ownCities) {
      if (state.expansion.bonds[city.id] !== undefined) {
        state.expansion.bonds[city.id] = Math.min(100, state.expansion.bonds[city.id] + fx.allCitiesBond);
      }
    }
  }
  if (fx.contestAppeal && state.expansion?.contests?.[actorId]) {
    state.expansion.contests[actorId].appeal += fx.contestAppeal;
  }

  gp.owned[actorId] = gp.owned[actorId].filter(id => id !== action.personId);
  const claim = gp.claimed.find(entry => entry.personId === action.personId && entry.playerId === actorId && entry.activatedRound === null);
  if (claim) claim.activatedRound = state.round;
  return [{
    type: 'GreatPersonActivated',
    playerId: actorId,
    personId: def.id,
    category: def.category,
    ...(action.cityId !== undefined ? { cityId: action.cityId } : {}),
    summary: def.effectText,
    public: true,
  }];
}

export function resolveGreatPeopleRound(state: GameState): EventPayload[] {
  const gp = state.expansion?.greatPeople;
  if (!usesV28(state) || !gp) return [];
  for (const playerId of [...state.turnOrder].sort((a, b) => a - b)) {
    if (state.players[playerId].eliminated) continue;
    const rates = greatPersonRates(state, playerId);
    const bag = gp.points[playerId] ??= zeroPoints();
    for (const cat of GREAT_PERSON_CATEGORIES) bag[cat] += rates[cat];
  }
  return [];
}

export function observeGreatPeople(state: GameState, playerId: number): GreatPeopleView | undefined {
  const gp = state.expansion?.greatPeople;
  if (!gp) return undefined;
  const alive = [...state.turnOrder].sort((a, b) => a - b).filter(id => !state.players[id].eliminated);
  const standings = Object.fromEntries(GREAT_PERSON_CATEGORIES.map(cat => [
    cat,
    alive.map(id => ({ playerId: id, points: gp.points[id]?.[cat] ?? 0 }))
      .sort((a, b) => b.points - a.points || a.playerId - b.playerId),
  ])) as Record<GreatPersonCategory, { playerId: number; points: number }[]>;
  return {
    points: { ...(gp.points[playerId] ?? zeroPoints()) },
    rates: greatPersonRates(state, playerId),
    current: { ...gp.current },
    passed: { ...(gp.passed[playerId] ?? {}) },
    owned: [...(gp.owned[playerId] ?? [])],
    standings,
    claimed: gp.claimed.map(item => ({ ...item })),
  };
}
