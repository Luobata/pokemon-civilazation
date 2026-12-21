import { DIPLOMACY_V30_TUNING, isV30 } from '../content/pace-v30.ts';
import { clearWarRelationsV30, issueCallToArmsOnWar, revokeCallToArmsForPeace } from './alliances.ts';
import { clonePlain } from './clone.ts';
import type { Diplomacy, DiplomacyAction, DiplomacyEvent, EventPayload, GameState } from './model.ts';

export function relationFor(relations: readonly Diplomacy[], a: number, b: number): Diplomacy | undefined {
  return relations.find(pair => pair.a === Math.min(a, b) && pair.b === Math.max(a, b));
}
export function validateDiplomacyAction(state: GameState, actor: number, action: DiplomacyAction): 'diplomacy-unavailable' | 'reparations-unaffordable' | null {
  const pair = relationFor(state.diplomacy, actor, action.targetPlayerId);
  if (!pair || state.players[action.targetPlayerId]?.eliminated) return 'diplomacy-unavailable';
  if (action.type === 'DeclareWar') {
    return pair.status === 'peace' && state.round >= pair.cooldownUntilRound ? null : 'diplomacy-unavailable';
  }
  if (action.type === 'MakePeace') {
    if (pair.status !== 'war' || state.round - pair.changedAtRound < 5 || pair.proposal !== null
      || (pair.rejectedAtRound[actor] !== undefined && state.round - pair.rejectedAtRound[actor] < 5)) {
      return 'diplomacy-unavailable';
    }
    if (action.reparations !== undefined) {
      if (!isV30(state)) return 'diplomacy-unavailable';
      const { payerId, gold } = action.reparations;
      if ((payerId !== actor && payerId !== action.targetPlayerId)
        || !Number.isSafeInteger(gold)
        || gold < DIPLOMACY_V30_TUNING.reparationsMinGold
        || gold > DIPLOMACY_V30_TUNING.reparationsMaxGold) {
        return 'diplomacy-unavailable';
      }
      if (payerId === actor && state.players[actor].gold < gold) return 'reparations-unaffordable';
    }
    return null;
  }
  if (pair.proposal?.recipientId !== actor || pair.proposal.proposerId !== action.targetPlayerId || typeof action.accept !== 'boolean') {
    return 'diplomacy-unavailable';
  }
  if (action.accept && pair.proposal.reparations && !pair.proposal.reparations.escrowed
    && state.players[actor].gold < pair.proposal.reparations.gold) {
    return 'reparations-unaffordable';
  }
  return null;
}
const changed = (relation: Diplomacy): DiplomacyEvent => ({ type: 'DiplomacyChanged', relation: clonePlain(relation) });
function respond(state: GameState, pair: Diplomacy, accept: boolean): DiplomacyEvent[] {
  const extra: DiplomacyEvent[] = [];
  const rep = pair.proposal?.reparations;
  if (accept) {
    pair.status = 'peace'; pair.changedAtRound = state.round;
    pair.cooldownUntilRound = state.round + (rep
      ? DIPLOMACY_V30_TUNING.reparationsCooldownRounds
      : ([pair.a, pair.b].some(id => state.players[id].research.unlockedIds.includes('leagueRules')) ? 5 : 10));
    if (rep) {
      const payeeId = rep.payerId === pair.a ? pair.b : pair.a;
      if (!rep.escrowed) state.players[rep.payerId].gold -= rep.gold;
      state.players[payeeId].gold += rep.gold;
      extra.push({ type: 'ReparationsPaid', public: true, payerId: rep.payerId, payeeId, gold: rep.gold });
    }
    if (isV30(state)) revokeCallToArmsForPeace(state, pair.a, pair.b);
  } else {
    pair.rejectedAtRound[pair.proposal!.proposerId] = state.round;
    if (rep?.escrowed) {
      state.players[rep.payerId].gold += rep.gold;
      extra.push({ type: 'ReparationsRefunded', playerId: rep.payerId, gold: rep.gold });
    }
  }
  pair.proposal = null;
  return extra;
}
export function applyDiplomacyAction(state: GameState, actor: number, action: DiplomacyAction): EventPayload[] {
  const pair = relationFor(state.diplomacy, actor, action.targetPlayerId)!;
  if (action.type === 'DeclareWar') {
    pair.status = 'war'; pair.changedAtRound = state.round; pair.declaredBy = actor;
    pair.citiesLostSinceWar = {}; pair.rejectedAtRound = {}; pair.proposal = null;
    const events: EventPayload[] = [changed(pair)];
    if (isV30(state)) {
      events.push(...clearWarRelationsV30(state, actor, action.targetPlayerId, actor));
      events.push(...issueCallToArmsOnWar(state, actor, action.targetPlayerId));
    }
    return events;
  }
  if (action.type === 'MakePeace') {
    if (action.reparations) {
      const escrowed = action.reparations.payerId === actor;
      if (escrowed) state.players[actor].gold -= action.reparations.gold;
      pair.proposal = {
        proposerId: actor,
        recipientId: action.targetPlayerId,
        reparations: { payerId: action.reparations.payerId, gold: action.reparations.gold, escrowed },
      };
    } else {
      pair.proposal = { proposerId: actor, recipientId: action.targetPlayerId };
    }
    return [changed(pair)];
  }
  const extra = respond(state, pair, action.accept);
  return [changed(pair), ...extra];
}
export function expirePeaceProposals(state: GameState, actor: number): DiplomacyEvent[] {
  const events: DiplomacyEvent[] = [];
  for (const pair of state.diplomacy) {
    if (pair.proposal?.recipientId !== actor) continue;
    const extra = respond(state, pair, false);
    events.push(changed(pair), ...extra);
  }
  return events;
}
