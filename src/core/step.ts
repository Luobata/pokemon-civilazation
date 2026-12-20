import { cloneStateForStep } from './clone.ts';
import { applyExpansionAction, recordExpansion, resolveExpansionRound, validateExpansionAction } from './expansion.ts';
import { isExpansionAction } from './expansion-commands.ts';
import { expireCallToArms } from './alliances.ts';
import { applyDiplomacyAction, expirePeaceProposals, validateDiplomacyAction } from './diplomacy.ts';
import { finishGame } from './victory.ts';
import { applyCombatAction, validateCombatAction } from './combat.ts';
import { resolveRecovery } from './recovery.ts';
import { layTraderRoad, moveTerrain } from './roads.ts';
import type { MoveTerrain } from './roads.ts';
import { clearStanceAfter } from './stances.ts';
import { resolveWild } from './wild.ts';
import { isMapUnit } from './model.ts';
import { applyEconomyAction, validateEconomyAction } from './economy-commands.ts';
import { resolveEconomy } from './economy.ts';
import { contentFor } from '../content/units.ts';
import { isV30 } from '../content/eras.ts';
import type { Content } from '../content/units.ts';
import { hexToIndex } from './hex.ts';
import { canEnterTile, harborTiles, movementBudget, pathCost, reachablePaths, usesMovementPoints, waterAccess } from './movement.ts';
import { inZoc, usesTactics, zocTiles } from './tactics.ts';
import { observeForMove, refreshKnowledge, visibleTiles } from './vision.ts';
import { isEmbarked } from './terrain.ts';
import { tileShareAllowed, trimToStop } from './stacking.ts';
import type { Command, EventPayload, GameState, StepResult } from './model.ts';

const EMBARKED_BLOCKED = new Set(['ImproveTile', 'RepairImprovement', 'PillageImprovement', 'HarvestResource', 'ClearNest']);
/**
 * Actions guaranteed not to change vision sources, territory radii, unit positions/identities,
 * city ownership/positions, districts, improvements, or item balls.
 * When `state.knowledge` is already stamped for `state.round`, `step()` shares `state.knowledge`
 * and skips the redundant full-map `refreshKnowledge()` pass.
 */
const KNOWLEDGE_INVARIANT_ACTIONS = new Set<string>([
  'SetResearch', 'SetProductionQueue', 'AssignWork', 'BuyBall', 'SetCharter',
  'DeclareWar', 'MakePeace', 'RespondPeace',
  'ProposeAlliance', 'RespondAlliance', 'DissolveAlliance', 'BetrayAlliance', 'ProposeTrade', 'RespondTrade', 'RespondCallToArms',
  'MakeOffering', 'SummonPhantom', 'RegisterChampionshipTeam',
  'BuildContestHall', 'HoldContest', 'EnterContest', 'GiftBerry',
  'FoundFaith', 'SpreadFaith', 'PurifyCity', 'PromoteUnit',
  'RushProduction', 'SpecialTraining', 'TeachMove', 'RaidDynamax',
  'SetStance', 'AppointGovernor', 'PromoteGovernor', 'Denounce', 'RenameCity', 'RecruitGreatPerson', 'PassGreatPerson',
]);

function knowledgeCurrentForRound(state: GameState): boolean {
  let checked = false;
  for (const playerId of state.turnOrder) {
    const player = state.players[playerId];
    if (!player || player.eliminated) continue;
    const hq = state.cities[player.headquartersCityId];
    if (!hq || hq.ownerId !== playerId) return false;
    if (state.knowledge[playerId]?.lastKnownCities[hq.id]?.lastSeenRound !== state.round) return false;
    checked = true;
  }
  return checked;
}

export function step(state: GameState, command: Command, content: Content = contentFor(state.setup)): StepResult {
  if (state.outcome) return { ok: false, reason: 'game-ended' };
  if (command.actorId !== state.activePlayerId) return { ok: false, reason: 'not-your-turn' };
  if (command.expectedSeq !== state.commandSeq) return { ok: false, reason: 'stale-command' };
  const action = command.action;
  const events: EventPayload[] = [];
  let path: { q: number; r: number }[] | undefined;
  let moveRoads: MoveTerrain | undefined;
  if (action.type === 'Move') {
    const unit = state.units[action.unitId];
    // Same response for absent units and other owners: no existence oracle.
    if (!unit || unit.ownerId !== command.actorId || !isMapUnit(unit)) return { ok: false, reason: 'unit-unavailable' };
    if (!unit.actionLeft) return { ok: false, reason: 'no-action' };
    const target = hexToIndex(action.to, state.map);
    const moveView = observeForMove(state, command.actorId, content);
    moveRoads = moveTerrain(moveView);
    const planned = target === null ? undefined : reachablePaths(moveView, unit.id, content)[target];
    if (!planned) return { ok: false, reason: 'unreachable' };
    path = [planned[0]];
    const access = waterAccess(state.players[command.actorId], content), harbors = harborTiles(state.map, Object.values(state.cities), command.actorId, content);
    for (const position of planned.slice(1)) {
      const index = hexToIndex(position, state.map)!;
      if (!canEnterTile(unit, state.map, index, content, access, harbors.has(index))
        || Object.values(state.units).filter(isMapUnit).some(other => other.id !== unit.id && hexToIndex(other.position, state.map) === index && !tileShareAllowed(unit, other, content))
        || Object.values(state.cities).some(city => city.ownerId !== unit.ownerId && hexToIndex(city.position, state.map) === index)) break;
      path.push(position);
    }
    // v26 C2: stop on the last tile the unit may share (unchanged before v26).
    path = trimToStop(path, unit, state, content);
    if (path.length === 1) return { ok: false, reason: 'unreachable' };
  } else if (action.type === 'Attack' || action.type === 'Capture' || action.type === 'Evolve') {
    const reason = validateCombatAction(state, command.actorId, action, content);
    if (reason) return { ok: false, reason };
  } else if (action.type === 'DeclareWar' || action.type === 'MakePeace' || action.type === 'RespondPeace') {
    if (action.type === 'DeclareWar' && state.expansion) {
      const key = [command.actorId, action.targetPlayerId].sort((a, b) => a - b).join(':');
      if (state.expansion.civilization.relations[key]?.allianceSinceRound !== null && state.expansion.civilization.relations[key]?.allianceSinceRound !== undefined) return { ok: false, reason: 'diplomacy-unavailable' };
    }
    const reason = validateDiplomacyAction(state, command.actorId, action);
    if (reason) return { ok: false, reason };
  } else if (isExpansionAction(action)) {
    // v24 A2: a land unit carried on water cannot build, repair, pillage, harvest or clear a nest.
    if (EMBARKED_BLOCKED.has(action.type) && 'unitId' in action) {
      const unit = state.units[action.unitId];
      if (unit && isMapUnit(unit) && isEmbarked(unit, state.map, content)) return { ok: false, reason: 'invalid-command' };
    }
    if (!validateExpansionAction(state, command.actorId, action, content)) return { ok: false, reason: 'invalid-command' };
  } else if (action.type !== 'EndTurn') {
    if (!['FoundCity', 'SetProductionQueue', 'AssignWork', 'SetResearch', 'BuyBall'].includes(action.type)) return { ok: false, reason: 'invalid-command' };
    const reason = validateEconomyAction(state, command.actorId, action, content);
    if (reason) return { ok: false, reason };
  }

  // Validate first, execute on a copy, publish only the complete transaction.
  const isIntermediateEndTurn = action.type === 'EndTurn' && (state.turnOrder.indexOf(state.activePlayerId) + 1) % state.turnOrder.length !== 0;
  const skipKnowledge = (isIntermediateEndTurn || KNOWLEDGE_INVARIANT_ACTIONS.has(action.type)) && knowledgeCurrentForRound(state);
  const next = cloneStateForStep(state, { shareKnowledge: skipKnowledge });
  let knowledgeRefreshed = skipKnowledge;
  let expansionRecorded = false;
  if (action.type === 'Move' && path) {
    const moving = next.units[action.unitId];
    if (!isMapUnit(moving)) throw new Error('Expected deployed unit');
    moving.position = { ...path[path.length - 1] };
    if (usesMovementPoints(state)) {
      // v16: pay the entered tiles; the unit keeps acting while points remain, unless it stopped in a hostile zone of control.
      // The zone of control is judged from the new position, so an enemy revealed on arrival still stops the unit.
      const view = observeForMove(next, command.actorId, content);
      const budget = movementBudget(view, moving, content);
      const spent = (moving.movesSpent ?? 0) + pathCost(moving, state.map, path, content,
        { budget, spent: moving.movesSpent ?? 0, harbors: harborTiles(state.map, Object.values(state.cities), command.actorId, content) }, moveRoads);
      const stopped = usesTactics(view) && inZoc(moving.position, zocTiles(moving, view.units, view.diplomacy, content), view.map);
      moving.movesSpent = spent;
      if (stopped || spent >= budget) moving.actionLeft = 0;
    } else next.units[action.unitId].actionLeft = 0;
    events.push({ type: 'Moved', unitId: action.unitId, path });
    // v28 §1-B: a trader leaves its road behind (no-op without roads).
    layTraderRoad(next, moving, path);
  } else if (action.type === 'EndTurn') {
    events.push(...expirePeaceProposals(next, command.actorId));
    events.push(...expireCallToArms(next, command.actorId));
    const nextIndex = (state.turnOrder.indexOf(state.activePlayerId) + 1) % state.turnOrder.length;
    next.activePlayerId = state.turnOrder[nextIndex];
    if (nextIndex === 0) {
      events.push(...resolveEconomy(next, content));
      events.push(...resolveRecovery(next, content));
      events.push(...resolveWild(next, content));
      events.push(...resolveExpansionRound(next, content));
      events.push({ type: 'RoundEnded', round: state.round });
      refreshKnowledge(next, content); // Stage 7 precedes the round-limit score.
      knowledgeRefreshed = true;
      events.push(...recordExpansion(state, next, command, events, content));
      expansionRecorded = true;
      // W3 (v30 §2.5 E1): at the full round-end settlement boundary, any civilization ending at
      // gold >= 0 (including via round-end expansion income) clears both bankrupt and deficitRounds.
      if (isV30(next)) for (const player of Object.values(next.players)) if (player.gold >= 0) {
        delete player.deficitRounds;
        delete player.bankrupt;
      }
      if (!next.outcome && next.round >= (next.setup.roundLimit ?? 100)) events.push(...finishGame(next, 'score', undefined, content));
      else if (!next.outcome) next.round++;
      for (const unit of Object.values(next.units)) { unit.actionLeft = !next.outcome && isMapUnit(unit) ? 1 : 0; delete unit.movesSpent; }
    }
    if (!next.outcome) events.push({ type: 'TurnChanged', activePlayerId: next.activePlayerId, round: next.round });
  }
  if (action.type === 'Attack' || action.type === 'Capture' || action.type === 'Evolve') events.push(...applyCombatAction(next, command.actorId, action, content));
  else if (action.type === 'DeclareWar' || action.type === 'MakePeace' || action.type === 'RespondPeace') events.push(...applyDiplomacyAction(next, command.actorId, action));
  else if (isExpansionAction(action)) events.push(...applyExpansionAction(next, command.actorId, action, content));
  else if (action.type !== 'Move' && action.type !== 'EndTurn') events.push(...applyEconomyAction(next, command.actorId, action, content));
  // v28 §1-A: any other order to a unit ends its standing order (no-op before v28).
  clearStanceAfter(next, command.actorId, action);
  next.commandSeq++;
  // Removal observed before the transaction must clear memory even when losing
  // that unit also removes the observer's last vision source (D19).
  const removed = Object.values(state.units).filter(isMapUnit).filter(unit => !next.units[unit.id] || !isMapUnit(next.units[unit.id]));
  if (removed.length) for (const playerId of state.turnOrder) {
    const visibleBefore = visibleTiles(state, playerId, content);
    for (const unit of removed) if (unit.ownerId === playerId || visibleBefore.has(hexToIndex(unit.position, state.map)!)) {
      delete next.knowledge[playerId].lastKnownUnits[unit.id];
    }
  }
  if (!knowledgeRefreshed) refreshKnowledge(next, content);
  if (!expansionRecorded) events.push(...recordExpansion(state, next, command, events, content));
  // W3 (v30 §2.5 E1): once gold recovers to ≥ 0 mid-turn, lift bankruptcy status immediately
  // without resetting deficitRounds (only the round-end boundary clears consecutive deficit count).
  if (isV30(next)) for (const player of Object.values(next.players)) if (player.bankrupt && player.gold >= 0) delete player.bankrupt;
  return { ok: true, state: next, events: events.map((payload, index) => ({ seq: next.commandSeq, index, payload })) };
}
