import { clonePlain } from './clone.ts';
import { contentFor } from '../content/units.ts';
import type { Content } from '../content/units.ts';
import type { CombatEvent, DiplomacyEvent, EventPayload, GameState, Score, GameOutcome } from './model.ts';
import { TREE_RULES } from '../content/tech-tree.ts';
import { isV30, pace30Tuning } from '../content/pace-v30.ts';
import { onTechTree, treeGateOpen } from './tech-tree.ts';

export function scorePlayer(state: GameState, playerId: number, content: Content = contentFor(state.setup)): Score {
  const player = state.players[playerId];
  if (player.frozenScore) return { ...player.frozenScore };
  const cities = Object.values(state.cities).filter(city => city.ownerId === playerId);
  const score = { playerId, cities: cities.length, population: cities.reduce((sum, city) => sum + city.population, 0),
    species: player.registeredSpeciesIds.length, techs: player.research.unlockedIds.length, knockdowns: player.knockdownCount, total: 0 };
  const weights = content.balance.score;
  const base = score.cities * weights.cities + score.population * weights.population + score.species * weights.species + score.techs * weights.techs + score.knockdowns * weights.knockdowns;
  const leagueMultiplier = isV30(state) ? pace30Tuning(content).world.leagueScoreMultiplier : content.balance.effects.leagueScoreMultiplier;
  score.total = Math.floor(base * (player.research.unlockedIds.includes('leagueRules') ? leagueMultiplier : 1000) / 1000);
  // v22 冠军联盟: a further multiplier on top.
  if (onTechTree(player) && treeGateOpen(player, 'championScore')) score.total = Math.floor(score.total * TREE_RULES.championScorePermille / 1000);
  return score;
}
export function compareScores(a: Score, b: Score): number {
  return b.total - a.total || b.cities - a.cities || b.population - a.population || b.techs - a.techs || b.knockdowns - a.knockdowns;
}
export function finishGame(state: GameState, kind: GameOutcome['kind'], winners?: number[], content: Content = contentFor(state.setup)): CombatEvent[] {
  const ranking = Object.keys(state.players).map(Number).map(id => scorePlayer(state, id, content)).sort((a, b) => compareScores(a, b) || a.playerId - b.playerId);
  const alive = ranking.filter(score => !state.players[score.playerId].eliminated);
  state.outcome = { kind, winners: winners ?? alive.filter(score => compareScores(score, alive[0]) === 0).map(score => score.playerId), ranking, round: state.round };
  return [{ type: 'GameEnded', outcome: clonePlain(state.outcome) }];
}
/**
 * W1 (v29+ new games, gated by `setup.eliminationCleanup`): end residual wars, alliances, trades and pending proposals
 * involving an eliminated civilization. Legacy pre-W1 saves lack the flag so replay remains byte-identical.
 * Hook point (module-plan §3.5): W6 extends this cleanup (for v30+) to revoke pending call-to-arms requests
 * and refund escrowed peace reparations.
 */
export function cleanupEliminatedDiplomacy(state: GameState, playerId: number): DiplomacyEvent[] {
  const events: DiplomacyEvent[] = [];
  if (!state.setup.eliminationCleanup) {
    for (const pair of state.diplomacy) if (pair.a === playerId || pair.b === playerId) pair.proposal = null;
    return events;
  }
  const v30 = isV30(state);
  for (const pair of state.diplomacy) {
    if (pair.a !== playerId && pair.b !== playerId) continue;
    if (v30 && pair.proposal?.reparations?.escrowed) {
      const payerId = pair.proposal.reparations.payerId;
      if (payerId !== playerId && !state.players[payerId]?.eliminated) {
        state.players[payerId].gold += pair.proposal.reparations.gold;
        events.push({ type: 'ReparationsRefunded', playerId: payerId, gold: pair.proposal.reparations.gold });
      }
    }
    pair.proposal = null;
    if (pair.status !== 'peace') {
      pair.status = 'peace';
      pair.changedAtRound = state.round;
    }
  }
  const civ = state.expansion?.civilization;
  if (!civ) return events;
  for (const [key, relation] of Object.entries(civ.relations)) {
    const [a, b] = key.split(':').map(Number);
    if (a !== playerId && b !== playerId) continue;
    relation.allianceSinceRound = null;
    relation.allianceProposal = null;
    relation.tradeSinceRound = null;
    relation.tradeProposal = null;
  }
  if (v30 && civ.callToArms) {
    civ.callToArms = civ.callToArms.filter(
      req => req.allyId !== playerId && req.aggressorId !== playerId && req.defenderId !== playerId,
    );
  }
  return events;
}
// Called only after HQ ownership transfer, inside step's unpublished transaction.
export function eliminateCivilization(state: GameState, playerId: number, content: Content = contentFor(state.setup)): EventPayload[] {
  const player = state.players[playerId];
  for (const city of Object.values(state.cities)) if (city.ownerId === playerId) {
    if (state.expansion?.districts) city.queue = city.queue.filter(order => order.item.kind !== 'district');
    city.ownerId = null; city.hp = 50; city.workedTileIds = []; city.lockedTileIds = [];
  }
  for (const unit of Object.values(state.units)) if (unit.ownerId === playerId) delete state.units[unit.id];
  player.frozenScore = scorePlayer(state, playerId, content); player.eliminated = true;
  state.turnOrder = state.turnOrder.filter(id => id !== playerId);
  const cleanupEvents = cleanupEliminatedDiplomacy(state, playerId);
  const events: EventPayload[] = [{ type: 'CivilizationEliminated', eliminatedPlayerId: playerId }, ...cleanupEvents];
  if (player.controller === 'human' && !state.setup.multiplayer) events.push(...finishGame(state, 'playerDefeat', [], content));
  else if (state.turnOrder.length === 1) events.push(...finishGame(state, 'conquest', [...state.turnOrder], content));
  return events;
}
