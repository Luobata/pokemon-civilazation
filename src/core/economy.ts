import { clonePlain } from './clone.ts';
import { BUILDER_RULES } from '../content/roles.ts';
import { completeLegendWonder } from './legends.ts';
import { cityDistrictEffects } from './districts.ts';
import { productionAfterHall } from './contests.ts';
import { essenceTrainingBonus, gymTrainedXp } from './essences.ts';
import { leaderEffects } from '../content/leaders.ts';
import { doctrineEffects } from './leader-doctrines.ts';
import { consumeCivilizationProduction } from './civilization-systems.ts';
import { createMapUnit, registerSpecies } from './unit.ts';
import { isMapUnit } from './model.ts';
import { unitDefinition, contentFor, contentForView, techOf } from '../content/units.ts';
import { isV30, pace30Tuning } from '../content/pace-v30.ts';
import { TREE_RULES } from '../content/tech-tree.ts';
import { onTechTree, treeGateOpen } from './tech-tree.ts';
import type { Content, UnitIdentity } from '../content/units.ts';
import { hexToIndex, neighbors } from './hex.ts';
import { besideStrikingWild, canDeployUnitOnTile, usesDeploymentRulesV25 } from './movement.ts';
import { wanderersFor } from '../content/roster.ts';
import { placementBlocked } from './stacking.ts';
import { completeCityProject, stateProjectsDone } from './city-projects.ts';
import { legendFavorCost } from './legend-favor.ts';
import { playerPolicyEffects, viewPolicyEffects } from './policies.ts';
import { assignNewWorkers, cityYield, cleanWork, growthThreshold, productionCost, releaseWorker } from './city.ts';
import type { CityState, EconomyEvent, GameState, PendingDeployment, PlayerView, UnitState } from './model.ts';

/** Shared income/upkeep/net gold computation (matches `resolveEconomy` stage 3 and E2 `projectedNextGold`). */
export function projectedGoldChange(
  cities: readonly { capturedAtRound: number | null; yields: { gold: number } }[],
  units: readonly UnitIdentity[],
  round: number,
  upkeepReductionPerCity: number,
  content: Content,
): { income: number; upkeep: number; net: number } {
  const activeCities = cities.filter(city => city.capturedAtRound !== round);
  const income = activeCities.reduce((sum, city) => sum + city.yields.gold, 0);
  const reduction = upkeepReductionPerCity * activeCities.length;
  const rawUpkeep = units.reduce((sum, unit) => sum + unitDefinition(unit, content).upkeep, 0);
  const upkeep = Math.max(0, rawUpkeep - reduction);
  return { income, upkeep, net: income - upkeep };
}

/** W3 (§2.5 E2): viewer's projected gold after round-end settlement (reuses `view.economy.projectedNextGold` when present). */
export function viewProjectedNextGold(view: PlayerView, content: Content = contentForView(view)): number {
  if (view.economy.projectedNextGold !== undefined) return view.economy.projectedNextGold;
  const ownUnits = [...view.units.filter(unit => unit.ownerId === view.playerId), ...view.recoveringUnits];
  const { net } = projectedGoldChange(view.economy.cities, ownUnits, view.round, viewPolicyEffects(view).upkeepReduction, content);
  return view.economy.player.gold + net;
}

/**
 * W3 (v30 §2.5 E1): deficit disband priority — Pokémon first (evolution stage asc, upkeep asc, id desc),
 * then logistics units with positive upkeep (upkeep asc, id desc; settlers have 0 upkeep and are never disbanded).
 */
export function compareDeficitDisband(a: UnitState, b: UnitState, content: Content): number {
  const kindDiff = (a.kind === 'pokemon' ? 0 : 1) - (b.kind === 'pokemon' ? 0 : 1);
  if (kindDiff) return kindDiff;
  if (a.kind === 'pokemon' && b.kind === 'pokemon') {
    const stageDiff = content.species[a.speciesId].stage - content.species[b.speciesId].stage;
    if (stageDiff) return stageDiff;
  }
  return unitDefinition(a, content).upkeep - unitDefinition(b, content).upkeep || b.id - a.id;
}

function deploy(state: GameState, city: CityState, pending: PendingDeployment, content: Content, events: EconomyEvent[]): boolean {
  if (city.ownerId === null) return false;
  const identity: UnitIdentity = pending.item.kind === 'pokemon'
    ? { kind: 'pokemon', speciesId: pending.item.defId }
    : { kind: 'logistics', role: pending.item.defId, ...(pending.item.escortId ? { escortId: pending.item.escortId } : {}), ...(pending.item.defId === 'trader' ? { homeCityId: city.id } : {}) };
  // v26 C2: a new unit may share a tile with an own unit of the other layer (every unit blocks before v26).
  const occupied = new Set([...placementBlocked(state, identity, city.ownerId, content), ...Object.values(state.cities).map(entity => hexToIndex(entity.position, state.map))]);
  const free = neighbors(city.position, state.map).filter(hex => {
    const index = hexToIndex(hex, state.map);
    return index !== null && !occupied.has(index) && canDeployUnitOnTile(identity, state.map, index, content, isV30(state));
  }).sort((a, b) => hexToIndex(a, state.map)! - hexToIndex(b, state.map)!);
  // v25 fix 2: prefer a tile that no striking wild Pokémon stands beside (the lowest such tile), else the lowest free tile as before.
  const units = usesDeploymentRulesV25(state) ? Object.values(state.units).filter(isMapUnit) : [];
  const position = (units.length ? free.find(hex => !besideStrikingWild(units, hex, state.map, wanderersFor(content))) : undefined) ?? free[0];
  if (!position) return false;
  const id = state.nextEntityId++;
  const xp = city.buildingIds.reduce((total, building) => total + content.buildings[building].trainedXp, 0)
    + doctrineEffects(state.players[city.ownerId], state.setup.eraProgression, identity, content).trainedXpBonus
    + (identity.kind === 'pokemon' ? playerPolicyEffects(state, city.ownerId).trainedXp + gymTrainedXp(state, city.id, identity, content) + cityDistrictEffects(state, city.id).trainedXp : 0);
  state.units[id] = createMapUnit(identity, id, city.ownerId, position, content, xp);
  if (identity.kind === 'logistics' && identity.role === 'builder') state.units[id].charges = BUILDER_RULES.charges
    + (onTechTree(state.players[city.ownerId]) && treeGateOpen(state.players[city.ownerId], 'builderCharge') ? TREE_RULES.builderExtraCharges : 0);
  registerSpecies(state.players[city.ownerId], state.units[id]);
  events.push({ type: 'UnitTrained', playerId: city.ownerId, cityId: city.id, orderId: pending.sourceOrderId,
    unit: clonePlain(state.units[id]) });
  return true;
}
// Only the implemented M2 stages. The snapshot fixes their shared input (D30).
export function resolveEconomy(state: GameState, content: Content = contentFor(state.setup)): EconomyEvent[] {
  const events: EconomyEvent[] = [];
  const allCities = Object.values(state.cities).filter((city): city is CityState & { ownerId: number } => city.ownerId !== null).sort((a, b) => a.id - b.id);
  for (const city of allCities) cleanWork(state, city, content);
  const cities = allCities.filter(city => city.capturedAtRound !== state.round);
  const output = new Map(cities.map(city => [city.id, cityYield(state, city, content)]));
  // 1: food, with at most one population change per city.
  for (const city of cities) {
    const foodBefore = city.food, populationBefore = city.population;
    city.food += output.get(city.id)!.food - 2 * city.population;
    if (city.food < 0) {
      city.food = 0;
      if (city.population > 1) { city.population--; releaseWorker(state, city, content); cleanWork(state, city, content); }
    } else if (city.food >= growthThreshold(city)) {
      city.food -= growthThreshold(city); city.population++;
      assignNewWorkers(state, city, 1, content);
    }
    events.push({ type: 'CityFoodSettled', playerId: city.ownerId, cityId: city.id, foodBefore, foodAfter: city.food,
      populationBefore, populationAfter: city.population });
  }
  // 2: retry old waiting records before producing at most one new order per city.
  for (const city of cities) {
    city.pendingDeployments.sort((a, b) => a.enteredAtRound - b.enteredAtRound || a.sourceOrderId - b.sourceOrderId);
    city.pendingDeployments = city.pendingDeployments.filter(pending => !deploy(state, city, pending, content, events));
    const order = city.queue[0];
    if (!order) continue;
    consumeCivilizationProduction(state, city.id);
    order.progress += productionAfterHall(state, city, output.get(city.id)!.production) + essenceTrainingBonus(state, city, content, events as never);
    // v27 ④ (pace-v27 §5): legend favour (the stock cost before v27).
    const cost = legendFavorCost(state, city.ownerId, order.item, productionCost(order.item, content, playerPolicyEffects(state, city.ownerId).trainingDiscountPercent, leaderEffects(state.players[city.ownerId].leaderId).settlerDiscountPercent, stateProjectsDone(state, city.ownerId)), content);
    if (order.progress < cost) continue;
    if (order.item.kind === 'logistics') state.players[city.ownerId].lastSettlerProducedRound = state.round;
    const overflow = order.progress - cost;
    city.queue.shift();
    if (city.queue[0]) city.queue[0].progress += overflow;
    // v27 ③ (pace-v27 §4): a finished city project (null for every other order, and before v27).
    const project = completeCityProject(state, city, order, content);
    if (project) events.push(...project);
    else if (order.item.kind === 'district') {
      state.expansion!.districts!.tiles[order.item.tileIndex] = { cityId: city.id, kind: order.item.defId, tileIndex: order.item.tileIndex, builtAtRound: state.round };
      events.push({ type: 'DistrictCompleted', playerId: city.ownerId, cityId: city.id, orderId: order.id,
        tileIndex: order.item.tileIndex, kind: order.item.defId, cost, overflow });
    } else if (order.item.kind === 'legend') {
      events.push(...completeLegendWonder(state, city, order.item.defId, content) as never[]);
    } else if (order.item.kind === 'building') {
      city.buildingIds.push(order.item.defId); city.buildingIds.sort(); city.hp += content.balance.city.buildingHp;
      events.push({ type: 'BuildingCompleted', playerId: city.ownerId, cityId: city.id, orderId: order.id,
        definitionId: order.item.defId, cost, overflow });
    } else if (order.item.kind !== 'project') {
      const pending = { enteredAtRound: state.round, sourceOrderId: order.id, item: { ...order.item } };
      if (!deploy(state, city, pending, content, events)) {
        city.pendingDeployments.push(pending);
        events.push({ type: 'ProductionWaiting', playerId: city.ownerId, cityId: city.id,
          enteredAtRound: pending.enteredAtRound, sourceOrderId: order.id, definitionId: order.item.defId });
      }
    }
  }
  // 3: newly deployed units already pay upkeep; waiting orders are not units.
  const v30 = isV30(state);
  const { deficitGraceRounds, deficitMaxDisbandPerRound } = pace30Tuning(content).world;
  for (const player of Object.values(state.players).filter(player => !player.eliminated).sort((a, b) => a.id - b.id)) {
    const goldBefore = player.gold;
    const playerCities = cities.filter(city => city.ownerId === player.id);
    const income = playerCities.reduce((sum, city) => sum + output.get(city.id)!.gold, 0);
    const ownedUnits = Object.values(state.units).filter(unit => unit.ownerId === player.id);
    const reduction = playerPolicyEffects(state, player.id).upkeepReduction * playerCities.length;
    const upkeep = Math.max(0, ownedUnits.reduce((sum, unit) => sum + unitDefinition(unit, content).upkeep, 0) - reduction);
    let refundedUpkeep = 0;
    player.gold += income - upkeep;
    if (!v30) {
      const units = [...ownedUnits].sort((a, b) => unitDefinition(b, content).upkeep - unitDefinition(a, content).upkeep || b.id - a.id);
      for (const unit of units) {
        if (player.gold >= 0) break;
        const cost = unitDefinition(unit, content).upkeep;
        if (!cost) continue;
        delete state.units[unit.id]; player.gold += cost; refundedUpkeep += cost;
        events.push({ type: 'UnitRemoved', playerId: player.id, unitId: unit.id, reason: 'deficitDisbanded' });
      }
    } else if (player.gold < 0) {
      const consecutive = (player.deficitRounds ?? 0) + 1;
      if (consecutive > deficitGraceRounds) {
        const candidates = ownedUnits
          .filter(unit => unitDefinition(unit, content).upkeep > 0)
          .sort((a, b) => compareDeficitDisband(a, b, content));
        let disbanded = 0;
        for (const unit of candidates) {
          if (player.gold >= 0 || disbanded >= deficitMaxDisbandPerRound) break;
          const cost = unitDefinition(unit, content).upkeep;
          delete state.units[unit.id]; player.gold += cost; refundedUpkeep += cost; disbanded++;
          events.push({ type: 'UnitRemoved', playerId: player.id, unitId: unit.id, reason: 'deficitDisbanded' });
        }
      }
      if (player.gold < 0) {
        player.deficitRounds = consecutive;
        player.bankrupt = true;
        events.push({ type: 'GoldDeficit', playerId: player.id, gold: player.gold, deficitRounds: consecutive });
      } else {
        delete player.deficitRounds;
        delete player.bankrupt;
      }
    } else {
      delete player.deficitRounds;
      delete player.bankrupt;
    }
    events.push({ type: 'GoldSettled', playerId: player.id, income, upkeep, refundedUpkeep, goldBefore, goldAfter: player.gold });
  }
  // 4: research reserve carries forward; one selected topic can complete per round.
  for (const player of Object.values(state.players).filter(player => !player.eliminated).sort((a, b) => a.id - b.id)) {
    const science = cities.filter(city => city.ownerId === player.id).reduce((sum, city) => sum + output.get(city.id)!.research, 0);
    const research = player.research, techId = research.techId;
    if (techId === null) research.reserve += science;
    else {
      const progress = research.progressByTech[techId] + research.reserve + science;
      const cost = techOf(content, techId).cost;
      research.progressByTech[techId] = Math.min(progress, cost); research.reserve = Math.max(0, progress - cost);
      if (progress >= cost) {
        research.unlockedIds.push(techId); research.unlockedIds.sort(); research.techId = null;
        events.push({ type: 'TechCompleted', playerId: player.id, techId });
      }
    }
    events.push({ type: 'ResearchProgressed', playerId: player.id, techId,
      progress: techId === null ? 0 : research.progressByTech[techId], reserve: research.reserve });
  }
  return events;
}
