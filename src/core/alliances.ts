// Deep diplomacy: alliances, trade pacts, betrayal, trust, optional call-to-arms (v30), and round-end trade settlements.
import type { CivilizationContent } from '../content/civilization-systems.ts';
import { CIVILIZATION_CONTENT } from '../content/civilization-systems.ts';
import { DIPLOMACY_V30_TUNING, isV30 } from '../content/pace-v30.ts';
import { RELATION_ACTIONS, baseRelation, civilization, civilizationRelation, sortedPlayerIds } from './civilization-model.ts';
import type { CallToArmsRequest, CivilizationAction, CivilizationEvent, CivilizationHost, CivilizationPlanningPolicy, CivilizationRelationView, CivilizationView } from './civilization-model.ts';
import { clonePlain } from './clone.ts';
import type { EventPayload } from './model.ts';

type RelationAction = Extract<CivilizationAction, { type: (typeof RELATION_ACTIONS)[number] }>;
type CallToArmsAction = Extract<CivilizationAction, { type: 'RespondCallToArms' }>;

export type CallToArmsViewSlice = {
  playerId: number;
  civilizations: readonly { id: number; eliminated: boolean }[];
  diplomacy: readonly { a: number; b: number; status: string }[];
  expansion?: {
    civilization: {
      relations: readonly { targetPlayerId: number; allianceSinceRound: number | null; atPeace: boolean }[];
      callToArms?: readonly CallToArmsRequest[];
    };
  };
};

/** W6 (v30+): true iff a pending call-to-arms still refers to a live alliance, active war, and peaceful ally-aggressor pair. */
export function isCallToArmsActive(state: CivilizationHost, req: CallToArmsRequest): boolean {
  if (state.players[req.allyId]?.eliminated
    || state.players[req.defenderId]?.eliminated
    || state.players[req.aggressorId]?.eliminated) return false;
  const defenderRel = civilizationRelation(state, req.allyId, req.defenderId);
  const allyDefenderPair = baseRelation(state, req.allyId, req.defenderId);
  if (!defenderRel || defenderRel.allianceSinceRound === null || allyDefenderPair?.status !== 'peace') return false;
  const warPair = baseRelation(state, req.aggressorId, req.defenderId);
  const allyAggressor = baseRelation(state, req.allyId, req.aggressorId);
  return warPair?.status === 'war' && allyAggressor?.status === 'peace';
}

/** W6 (v30+): view-side counterpart to `isCallToArmsActive` (for AI and UI). */
export function isViewCallToArmsActive(view: CallToArmsViewSlice, req: CallToArmsRequest): boolean {
  if (req.allyId !== view.playerId) return false;
  if (view.civilizations.find(civ => civ.id === req.allyId)?.eliminated
    || view.civilizations.find(civ => civ.id === req.defenderId)?.eliminated
    || view.civilizations.find(civ => civ.id === req.aggressorId)?.eliminated) return false;
  const defenderRel = view.expansion?.civilization.relations.find(rel => rel.targetPlayerId === req.defenderId);
  if (!defenderRel || defenderRel.allianceSinceRound === null || !defenderRel.atPeace) return false;
  const warPair = view.diplomacy.find(pair => pair.a === Math.min(req.aggressorId, req.defenderId) && pair.b === Math.max(req.aggressorId, req.defenderId));
  const selfAggressor = view.diplomacy.find(pair => pair.a === Math.min(view.playerId, req.aggressorId) && pair.b === Math.max(view.playerId, req.aggressorId));
  return warPair?.status === 'war' && selfAggressor?.status === 'peace';
}

/** W6 (v30+): all active pending call-to-arms requests addressed to `view.playerId`. */
export function activeViewCallToArms(view: CallToArmsViewSlice): CallToArmsRequest[] {
  return (view.expansion?.civilization.callToArms ?? []).filter(req => isViewCallToArmsActive(view, req));
}

function hasActiveCallToArmsFor(state: CivilizationHost, allyId: number, defenderId: number): boolean {
  const civ = civilization(state);
  if (!isV30(state) || !civ?.callToArms?.length) return false;
  return civ.callToArms.some(
    req => req.allyId === allyId && req.defenderId === defenderId && isCallToArmsActive(state, req),
  );
}

export function validateRelationAction(state: CivilizationHost, actorId: number, action: RelationAction, content: CivilizationContent): string | null {
  const targetId = action.targetPlayerId;
  if (targetId === actorId || !state.players[targetId] || state.players[targetId].eliminated) return 'player-unavailable';
  const pair = baseRelation(state, actorId, targetId);
  const relation = civilizationRelation(state, actorId, targetId);
  if (!pair || !relation || pair.status !== 'peace') return 'peace-required';
  if (action.type === 'ProposeAlliance') {
    return !relation.allianceProposal && relation.allianceSinceRound === null
      && state.round >= relation.betrayalCooldownUntilRound
      && state.round > (relation.allianceLastProposalRound ?? -Infinity) + content.diplomacy.rejectionCooldownRounds
      && state.round > (relation.allianceLastRejectedRound ?? -Infinity) + content.diplomacy.rejectionCooldownRounds ? null : 'proposal-unavailable';
  }
  if (action.type === 'RespondAlliance') {
    return relation.allianceProposal?.proposerId === targetId && action.accept !== undefined && typeof action.accept === 'boolean' ? null : 'proposal-unavailable';
  }
  if (action.type === 'DissolveAlliance' || action.type === 'BetrayAlliance') {
    if (relation.allianceSinceRound === null) return 'alliance-inactive';
    if (action.type === 'DissolveAlliance' && isV30(state) && hasActiveCallToArmsFor(state, actorId, targetId)) return 'call-pending';
    if (action.type === 'BetrayAlliance' && state.players[actorId].gold < content.diplomacy.betrayalGoldCost) return 'insufficient-gold';
    return null;
  }
  if (action.type === 'ProposeTrade') {
    return !relation.tradeProposal && relation.tradeSinceRound === null
      && state.round > (relation.tradeLastProposalRound ?? -Infinity) + content.diplomacy.rejectionCooldownRounds
      && state.round > (relation.tradeLastRejectedRound ?? -Infinity) + content.diplomacy.rejectionCooldownRounds ? null : 'proposal-unavailable';
  }
  return relation.tradeProposal?.proposerId === targetId && action.accept !== undefined && typeof action.accept === 'boolean' ? null : 'proposal-unavailable';
}

export function applyRelationAction(state: CivilizationHost, actorId: number, action: RelationAction, content: CivilizationContent): CivilizationEvent[] {
  const targetId = action.targetPlayerId;
  const relation = civilizationRelation(state, actorId, targetId)!;
  const playerIds: [number, number] = [Math.min(actorId, targetId), Math.max(actorId, targetId)];
  if (action.type === 'ProposeAlliance') {
    relation.allianceProposal = { proposerId: actorId, proposedRound: state.round };
    relation.allianceLastProposalRound = state.round;
    return [{ type: 'AllianceChanged', public: false, playerIds, status: 'proposed', proposerId: actorId }];
  }
  if (action.type === 'RespondAlliance') {
    if (action.accept) {
      relation.allianceSinceRound = state.round;
      relation.allianceProposal = null;
      return [{ type: 'AllianceChanged', public: true, playerIds, status: 'active', proposerId: targetId }];
    }
    relation.allianceLastRejectedRound = state.round;
    relation.allianceProposal = null;
    return [{ type: 'AllianceChanged', public: false, playerIds, status: isV30(state) ? 'rejected' : 'dissolved', proposerId: targetId }];
  }
  if (action.type === 'DissolveAlliance') {
    relation.allianceSinceRound = null;
    if (isV30(state)) revokeCallToArmsBetween(state, actorId, targetId);
    return [{ type: 'AllianceChanged', public: true, playerIds, status: 'dissolved', proposerId: actorId }];
  }
  if (action.type === 'BetrayAlliance') {
    state.players[actorId].gold -= content.diplomacy.betrayalGoldCost;
    relation.allianceSinceRound = null;
    relation.tradeSinceRound = null;
    relation.allianceProposal = null;
    relation.tradeProposal = null;
    relation.trust = content.diplomacy.betrayalTrust;
    relation.betrayalCooldownUntilRound = state.round + content.diplomacy.betrayalCooldownRounds;
    if (!relation.betrayedBy.includes(actorId)) relation.betrayedBy.push(actorId);
    if (isV30(state)) revokeCallToArmsBetween(state, actorId, targetId);
    return [{ type: 'AllianceChanged', public: true, playerIds, status: 'betrayed', proposerId: actorId }];
  }
  if (action.type === 'ProposeTrade') {
    relation.tradeProposal = { proposerId: actorId, proposedRound: state.round };
    relation.tradeLastProposalRound = state.round;
    return [{ type: 'TradeChanged', public: false, playerIds, status: 'proposed', proposerId: actorId }];
  }
  if (action.type === 'RespondTrade') {
    if (action.accept) {
      relation.tradeSinceRound = state.round;
      relation.tradeProposal = null;
      return [{ type: 'TradeChanged', public: true, playerIds, status: 'active', proposerId: targetId }];
    }
    relation.tradeLastRejectedRound = state.round;
    relation.tradeProposal = null;
    return [{ type: 'TradeChanged', public: false, playerIds, status: 'ended', proposerId: targetId }];
  }
  return [];
}

export function resolveRelationRound(state: CivilizationHost, content: CivilizationContent, events: EventPayload[]): void {
  const civilizationState = civilization(state)!;
  const ignoreEliminated = Boolean(state.setup.eliminationCleanup);
  for (const [key, relation] of Object.entries(civilizationState.relations)) {
    const [a, b] = key.split(':').map(Number);
    if (ignoreEliminated && (state.players[a]?.eliminated || state.players[b]?.eliminated)) continue;
    const publicIds: [number, number] = [a, b];
    if (baseRelation(state, a, b)?.status === 'war') {
      if (relation.allianceSinceRound !== null || relation.allianceProposal || relation.tradeSinceRound !== null || relation.tradeProposal) {
        const publicChange = relation.allianceSinceRound !== null || relation.tradeSinceRound !== null;
        relation.allianceSinceRound = null; relation.allianceProposal = null;
        relation.tradeSinceRound = null; relation.tradeProposal = null;
        events.push({ type: 'AllianceChanged', public: publicChange, playerIds: publicIds, status: 'dissolved' });
      }
      continue;
    }
    if (relation.allianceProposal && state.round - relation.allianceProposal.proposedRound >= content.diplomacy.proposalExpiryRounds) {
      relation.allianceLastProposalRound = relation.allianceProposal.proposedRound;
      relation.allianceProposal = null;
      events.push({ type: 'AllianceChanged', public: false, playerIds: publicIds, status: isV30(state) ? 'expired' : 'dissolved' });
    }
    if (relation.tradeProposal && state.round - relation.tradeProposal.proposedRound >= content.diplomacy.proposalExpiryRounds) {
      relation.tradeLastProposalRound = relation.tradeProposal.proposedRound;
      relation.tradeProposal = null;
      events.push({ type: 'TradeChanged', public: false, playerIds: publicIds, status: 'expired' });
    }
    if (relation.tradeSinceRound !== null && state.round - relation.tradeSinceRound >= content.diplomacy.tradeIntervalRounds
      && (state.round - relation.tradeSinceRound) % content.diplomacy.tradeIntervalRounds === 0) {
      const tradeA = content.diplomacy.tradeIncome * (state.players[a].leaderId === 'jasmine' ? 2 : 1);
      const tradeB = content.diplomacy.tradeIncome * (state.players[b].leaderId === 'jasmine' ? 2 : 1);
      state.players[a].gold += tradeA;
      state.players[b].gold += tradeB;
      relation.trust = Math.min(content.diplomacy.maximumTrust, relation.trust + content.diplomacy.trustStep);
      events.push({ type: 'TradeSettled', playerId: a, targetPlayerId: b, gold: tradeA, trust: relation.trust });
      events.push({ type: 'TradeSettled', playerId: b, targetPlayerId: a, gold: tradeB, trust: relation.trust });
    }
  }
}

export function planRelationAction(view: CivilizationView, content: CivilizationContent, policy?: CivilizationPlanningPolicy): CivilizationAction | null {
  const relationEligible = (relation: CivilizationRelationView) => relation.atPeace && !relation.targetEliminated;
  const proposalRoundAvailable = (round: number | null) =>
    view.round > (round === null ? -Infinity : round + content.diplomacy.rejectionCooldownRounds);
  const activeAlliances = view.relations.filter(relation => !relation.targetEliminated && relation.allianceSinceRound !== null);
  if (policy && policy.maximumAllies === 0 && view.relations.filter(relation => !relation.targetEliminated).length === 1) {
    const lastAlliance = activeAlliances[0];
    const callPending = lastAlliance && view.callToArms?.some(req => req.allyId === view.playerId && req.defenderId === lastAlliance.targetPlayerId);
    if (lastAlliance && !callPending) return { type: 'DissolveAlliance', targetPlayerId: lastAlliance.targetPlayerId };
  }
  const allianceResponse = view.relations.find(relation => relationEligible(relation)
    && relation.allianceProposal?.proposerId === relation.targetPlayerId);
  if (allianceResponse) {
    const policyRejects = policy !== undefined
      && (activeAlliances.length >= policy.maximumAllies
        || policy.blockedAllianceTargetPlayerIds.includes(allianceResponse.targetPlayerId));
    return { type: 'RespondAlliance', targetPlayerId: allianceResponse.targetPlayerId, accept: !policyRejects };
  }
  const tradeResponse = view.relations.find(relation => relationEligible(relation)
    && relation.tradeProposal?.proposerId === relation.targetPlayerId);
  if (tradeResponse) return { type: 'RespondTrade', targetPlayerId: tradeResponse.targetPlayerId, accept: true };

  const preferred = policy?.preferredAllianceTargetPlayerIds ?? [];
  const allianceCandidates = preferred.length ? [...view.relations].sort((a, b) => Number(!preferred.includes(a.targetPlayerId)) - Number(!preferred.includes(b.targetPlayerId))) : view.relations;
  const allianceTarget = allianceCandidates.find(relation => relationEligible(relation)
    && relation.allianceSinceRound === null
    && relation.allianceProposal === null
    && proposalRoundAvailable(relation.allianceLastProposalRound)
    && proposalRoundAvailable(relation.allianceLastRejectedRound)
    && view.round >= relation.betrayalCooldownUntilRound
    && relation.trust >= 0
    && (policy === undefined
      || (activeAlliances.length < policy.maximumAllies
        && !policy.blockedAllianceTargetPlayerIds.includes(relation.targetPlayerId))));
  if (allianceTarget) return { type: 'ProposeAlliance', targetPlayerId: allianceTarget.targetPlayerId };
  const tradeTarget = view.relations.find(relation => relationEligible(relation)
    && relation.tradeSinceRound === null
    && relation.tradeProposal === null
    && proposalRoundAvailable(relation.tradeLastProposalRound)
    && proposalRoundAvailable(relation.tradeLastRejectedRound)
    && relation.trust >= -10);
  if (tradeTarget) return { type: 'ProposeTrade', targetPlayerId: tradeTarget.targetPlayerId };
  return null;
}

/** W6 (v30+): immediately clear trade agreements/proposals (and any pending alliance proposal) upon entering war. */
export function clearWarRelationsV30(state: CivilizationHost, a: number, b: number, actorId: number): EventPayload[] {
  if (!isV30(state)) return [];
  const relation = civilizationRelation(state, a, b);
  if (!relation) return [];
  const events: EventPayload[] = [];
  const playerIds: [number, number] = [Math.min(a, b), Math.max(a, b)];
  if (relation.tradeSinceRound !== null || relation.tradeProposal !== null) {
    const publicChange = relation.tradeSinceRound !== null;
    relation.tradeSinceRound = null;
    relation.tradeProposal = null;
    events.push({ type: 'TradeChanged', public: publicChange, playerIds, status: 'ended', proposerId: actorId });
  }
  if (relation.allianceProposal !== null) {
    relation.allianceProposal = null;
    events.push({ type: 'AllianceChanged', public: false, playerIds, status: 'dissolved', proposerId: actorId });
  }
  return events;
}

/** W6 (v30+): revoke pending call-to-arms where two sides broke their alliance. */
export function revokeCallToArmsBetween(state: CivilizationHost, a: number, b: number): void {
  const civ = civilization(state);
  if (!isV30(state) || !civ?.callToArms?.length) return;
  civ.callToArms = civ.callToArms.filter(
    req => !((req.allyId === a && req.defenderId === b) || (req.allyId === b && req.defenderId === a)),
  );
}

/** W6 (v30+): revoke pending call-to-arms for a war that has already ended in peace. */
export function revokeCallToArmsForPeace(state: CivilizationHost, a: number, b: number): void {
  const civ = civilization(state);
  if (!isV30(state) || !civ?.callToArms?.length) return;
  civ.callToArms = civ.callToArms.filter(
    req => !((req.aggressorId === a && req.defenderId === b) || (req.aggressorId === b && req.defenderId === a)),
  );
}

function revokeCallToArmsForDirectWar(state: CivilizationHost, a: number, b: number): void {
  const civ = civilization(state);
  if (!civ?.callToArms?.length) return;
  civ.callToArms = civ.callToArms.filter(
    req => !((req.allyId === a && req.aggressorId === b) || (req.allyId === b && req.aggressorId === a)),
  );
}

/** W6 (v30+): when `aggressorId` declares war on `defenderId`, invite each eligible living ally of the defender. */
export function issueCallToArmsOnWar(state: CivilizationHost, aggressorId: number, defenderId: number): EventPayload[] {
  const civ = civilization(state);
  if (!isV30(state) || !civ) return [];
  if (state.players[aggressorId]?.eliminated || state.players[defenderId]?.eliminated) return [];
  revokeCallToArmsForDirectWar(state, aggressorId, defenderId);
  const list = (civ.callToArms ??= []);
  const events: EventPayload[] = [];
  for (const allyId of sortedPlayerIds(state)) {
    if (allyId === aggressorId || allyId === defenderId) continue;
    if (state.players[allyId]?.eliminated) continue;
    const allyDefender = civilizationRelation(state, allyId, defenderId);
    const allyDefenderPair = baseRelation(state, allyId, defenderId);
    if (!allyDefender || allyDefender.allianceSinceRound === null || allyDefenderPair?.status !== 'peace') continue;
    const allyAggressorPair = baseRelation(state, allyId, aggressorId);
    if (!allyAggressorPair || allyAggressorPair.status !== 'peace' || state.round < allyAggressorPair.cooldownUntilRound) continue;
    if (list.some(req => req.allyId === allyId && req.aggressorId === aggressorId && req.defenderId === defenderId)) continue;
    list.push({ allyId, aggressorId, defenderId, round: state.round });
    events.push({ type: 'CallToArmsIssued', playerId: allyId, defenderId, aggressorId });
  }
  return events;
}

/** W6 (v30+): validate a `RespondCallToArms` command against active pending requests. */
export function validateCallToArmsAction(state: CivilizationHost, actorId: number, action: CallToArmsAction): string | null {
  const civ = civilization(state);
  if (!isV30(state) || !civ?.callToArms) return 'call-unavailable';
  const req = civ.callToArms.find(
    item => item.allyId === actorId && item.defenderId === action.defenderId && item.aggressorId === action.aggressorId,
  );
  if (!req || !isCallToArmsActive(state, req)) return 'call-unavailable';
  return null;
}

/** W6 (v30+): apply a `RespondCallToArms` response (or timeout refusal). */
export function applyCallToArmsAction(state: CivilizationHost, actorId: number, action: CallToArmsAction, content: CivilizationContent = CIVILIZATION_CONTENT): EventPayload[] {
  const civ = civilization(state)!;
  const list = civ.callToArms ?? [];
  const index = list.findIndex(
    item => item.allyId === actorId && item.defenderId === action.defenderId && item.aggressorId === action.aggressorId,
  );
  if (index < 0) throw new Error('call-unavailable');
  list.splice(index, 1);

  const events: EventPayload[] = [];
  const { defenderId, aggressorId, join } = action;
  const defenderRel = civilizationRelation(state, actorId, defenderId)!;
  const defenderIds: [number, number] = [Math.min(actorId, defenderId), Math.max(actorId, defenderId)];

  if (join) {
    const aggressorRel = civilizationRelation(state, actorId, aggressorId);
    const aggressorIds: [number, number] = [Math.min(actorId, aggressorId), Math.max(actorId, aggressorId)];
    // Triangular alliance: dissolve alliance with aggressor without betrayal gold/trust/cooldown penalty.
    if (aggressorRel && aggressorRel.allianceSinceRound !== null) {
      aggressorRel.allianceSinceRound = null;
      aggressorRel.allianceProposal = null;
      revokeCallToArmsBetween(state, actorId, aggressorId);
      events.push({ type: 'AllianceChanged', public: true, playerIds: aggressorIds, status: 'dissolved', proposerId: actorId });
    }
    events.push(...clearWarRelationsV30(state, actorId, aggressorId, actorId));
    revokeCallToArmsForDirectWar(state, actorId, aggressorId);

    const pair = baseRelation(state, actorId, aggressorId)!;
    pair.status = 'war';
    pair.changedAtRound = state.round;
    pair.declaredBy = actorId;
    pair.citiesLostSinceWar = {};
    pair.rejectedAtRound = {};
    pair.proposal = null;
    events.push({ type: 'DiplomacyChanged', relation: clonePlain(pair) });

    defenderRel.trust = Math.min(content.diplomacy.maximumTrust, defenderRel.trust + DIPLOMACY_V30_TUNING.callToArmsJoinTrust);
    events.push({ type: 'CallToArmsResponded', public: true, playerId: actorId, defenderId, aggressorId, join: true });
    return events;
  }

  defenderRel.allianceSinceRound = null;
  defenderRel.allianceProposal = null;
  defenderRel.trust += DIPLOMACY_V30_TUNING.callToArmsRefuseTrust;
  defenderRel.allianceLastRejectedRound = state.round
    + DIPLOMACY_V30_TUNING.callToArmsRefuseCooldownRounds
    - content.diplomacy.rejectionCooldownRounds;
  revokeCallToArmsBetween(state, actorId, defenderId);
  events.push({ type: 'AllianceChanged', public: true, playerIds: defenderIds, status: 'dissolved', proposerId: actorId });
  events.push({ type: 'CallToArmsResponded', public: true, playerId: actorId, defenderId, aggressorId, join: false });
  return events;
}

/** W6 (v30+): any valid pending call-to-arms unanswered when the invited ally ends its turn counts as a refusal; stale entries are silently pruned. */
export function expireCallToArms(state: CivilizationHost, actorId: number, content: CivilizationContent = CIVILIZATION_CONTENT): EventPayload[] {
  const civ = civilization(state);
  if (!isV30(state) || !civ?.callToArms?.length) return [];
  const pending = civ.callToArms.filter(req => req.allyId === actorId).map(req => ({ ...req }));
  const events: EventPayload[] = [];
  for (const req of pending) {
    const currentIndex = civ.callToArms.findIndex(
      item => item.allyId === actorId && item.defenderId === req.defenderId && item.aggressorId === req.aggressorId,
    );
    if (currentIndex < 0) continue;
    if (!isCallToArmsActive(state, req)) {
      civ.callToArms.splice(currentIndex, 1);
      continue;
    }
    events.push(...applyCallToArmsAction(state, actorId, { type: 'RespondCallToArms', defenderId: req.defenderId, aggressorId: req.aggressorId, join: false }, content));
  }
  return events;
}
