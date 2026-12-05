// docs/design/civ-mechanics-v28.md §1-E: grievances, casus belli and war weariness (v28 only). Declaring war, taking cities, betraying
// an alliance and denouncing make the victim (and, at half, every other living civilization) hold a grievance against the offender;
// grievances fade each round. A declaration after a denouncement of 3+ rounds is formal (less grievance); reclaiming a lost city or
// defending an ally is justified (least). War weariness grows with wars, losses and lost cities, fades in peace and costs satisfaction.
import { hexToIndex } from './hex.ts';
import type { Content } from '../content/units.ts';
import { observeAgendas, resolveAgendaRound } from './leader-agendas.ts';
import type { AgendaViewEntry } from './leader-agendas.ts';
import type { Command, Diplomacy, EventPayload, GameState, PlayerView } from './model.ts';
import { usesV28 } from './v28.ts';

export type GrievanceSource = { label: string; amount: number; round: number };
export type GrievanceEntry = { value: number; sources: GrievanceSource[] };
export type GrievancesState = {
  /** "holder:target" → the grievance the holder has against the target. */
  ledger: Record<string, GrievanceEntry>;
  /** "actor:target" → the round the actor denounced the target. */
  denounced: Record<string, number>;
  /** City id → the civilization it was captured from (for 夺回失城). */
  captures: Record<number, number>;
  weariness: Record<number, number>;
};
export type CasusBelli = 'reclaim' | 'ally' | 'formal' | 'surprise';
export type GrievanceView = {
  /** Grievances other civilizations hold against you, and yours against them (by civilization id). */
  againstYou: Record<number, GrievanceEntry>; yours: Record<number, GrievanceEntry>;
  /** Every denouncement still on record (public). */
  denounced: { actorId: number; targetId: number; round: number }[];
  /** Cities captured from you, by their current owner (for 夺回失城). */
  lostCities: Record<number, number>;
  weariness: number; wearinessPenalty: number;
  /** v28 phase 3: each living AI/other leader's public agenda standing toward you. */
  agendas?: Record<number, AgendaViewEntry>;
};
export type GrievanceAction = { type: 'Denounce'; targetPlayerId: number };
export type GrievanceEvent =
  | { type: 'Denounced'; playerId: number; targetPlayerId: number; public: true }
  | { type: 'WarDeclaredWithCause'; playerId: number; targetPlayerId: number; cause: CasusBelli; grievance: number; public: true }
  | { type: 'WarWearinessChanged'; playerId: number; weariness: number; penalty: number }
  | { type: 'WearyTruce'; playerIds: [number, number]; untilRound: number; public: true };

export const GRIEVANCE_RULES = {
  declare: { surprise: 40, formal: 15, reclaim: 5, ally: 5 } as Record<CasusBelli, number>,
  capture: 20, betrayal: 30, denounce: 5, decay: 2, sourcesKept: 6,
  /** Rounds after a denouncement before a declaration counts as formal; rounds before the same target can be denounced again. */
  denounceWait: 3, denounceCooldown: 10,
} as const;
export const WEARINESS_RULES = { max: 100, perWar: 2, knockdown: 3, cityLost: 10, peaceRecovery: 4, satisfactionStep: 20, satisfactionMax: 5, aiPeace: 60,
  /** A peace made while either side's weariness is at least `truceAt` blocks a new declaration between them for `truceRounds` rounds. */
  truceAt: 60, truceRounds: 20 } as const;
export const CASUS_BELLI_NAMES: Record<CasusBelli, string> = { reclaim: '夺回失城', ally: '保护盟友', formal: '正式宣战', surprise: '突袭' };

export const isGrievanceAction = (action: Command['action']): action is GrievanceAction => action.type === 'Denounce';
export function initializeGrievances(state: GameState): void {
  if (usesV28(state) && state.expansion) state.expansion.grievances = { ledger: {}, denounced: {}, captures: {}, weariness: Object.fromEntries(state.turnOrder.map(id => [id, 0])) };
}
const key = (a: number, b: number) => `${a}:${b}`;
const pairOf = (relations: readonly Diplomacy[], a: number, b: number) => relations.find(pair => pair.a === Math.min(a, b) && pair.b === Math.max(a, b));
const wearier = (ledger: GrievancesState, playerId: number, amount: number) => { ledger.weariness[playerId] = Math.min(WEARINESS_RULES.max, (ledger.weariness[playerId] ?? 0) + amount); };
export const wearinessPenalty = (weariness: number) => Math.min(WEARINESS_RULES.satisfactionMax, Math.floor(weariness / WEARINESS_RULES.satisfactionStep));

function add(ledger: GrievancesState, holder: number, target: number, amount: number, label: string, round: number): void {
  if (amount <= 0 || holder === target) return;
  const entry = ledger.ledger[key(holder, target)] ??= { value: 0, sources: [] };
  entry.value += amount;
  entry.sources = [...entry.sources, { label, amount, round }].slice(-GRIEVANCE_RULES.sourcesKept);
}
/** The victim's grievance in full, every other living civilization's at half (rounded down). */
function addAll(state: GameState, ledger: GrievancesState, victim: number, offender: number, amount: number, label: string): void {
  add(ledger, victim, offender, amount, label, state.round);
  for (const id of state.turnOrder) if (id !== victim && id !== offender && !state.players[id].eliminated) add(ledger, id, offender, Math.floor(amount / 2), `${label}（旁观）`, state.round);
}

/** The cause a declaration by `actorId` on `targetId` would have, from facts both sides can know. */
export function casusBelliFrom(input: { round: number; denouncedAt: number | undefined; reclaim: boolean; ally: boolean }): CasusBelli {
  if (input.reclaim) return 'reclaim';
  if (input.ally) return 'ally';
  return input.denouncedAt !== undefined && input.round - input.denouncedAt >= GRIEVANCE_RULES.denounceWait ? 'formal' : 'surprise';
}
const alliesOf = (state: Pick<GameState, 'expansion'>, playerId: number) => Object.entries(state.expansion?.civilization.relations ?? {})
  .filter(([, relation]) => relation.allianceSinceRound !== null && relation.allianceSinceRound !== undefined).flatMap(([pair]) => {
    const [a, b] = pair.split(':').map(Number);
    return a === playerId ? [b] : b === playerId ? [a] : [];
  });
/** Authority: the cause of a declaration about to be made in `state`. */
export function casusBelli(state: GameState, actorId: number, targetId: number): CasusBelli {
  const ledger = state.expansion?.grievances;
  const reclaim = Object.entries(ledger?.captures ?? {}).some(([cityId, from]) => from === actorId && state.cities[Number(cityId)]?.ownerId === targetId);
  const ally = alliesOf(state, actorId).some(id => pairOf(state.diplomacy, id, targetId)?.status === 'war');
  return casusBelliFrom({ round: state.round, denouncedAt: ledger?.denounced[key(actorId, targetId)], reclaim, ally });
}
/** The same from the player's view (the war button and the AI). Null outside v28. */
export function viewCasusBelli(view: PlayerView, targetId: number): CasusBelli | null {
  const ledger = view.expansion?.grievances;
  if (!ledger) return null;
  const allies = (view.expansion?.civilization.relations ?? []).filter(relation => relation.allianceSinceRound !== null && !relation.targetEliminated).map(relation => relation.targetPlayerId);
  return casusBelliFrom({ round: view.round, denouncedAt: ledger.denounced.find(item => item.actorId === view.playerId && item.targetId === targetId)?.round,
    reclaim: Object.values(ledger.lostCities).includes(targetId), ally: allies.some(id => pairOf(view.diplomacy, id, targetId)?.status === 'war') });
}

export function validateGrievanceAction(state: GameState, actorId: number, action: GrievanceAction): string | null {
  const ledger = state.expansion?.grievances, target = state.players[action.targetPlayerId];
  if (!usesV28(state) || !ledger || !target || target.eliminated || action.targetPlayerId === actorId) return 'denounce-unavailable';
  if (pairOf(state.diplomacy, actorId, action.targetPlayerId)?.status !== 'peace') return 'denounce-unavailable';
  const last = ledger.denounced[key(actorId, action.targetPlayerId)];
  return last !== undefined && state.round - last < GRIEVANCE_RULES.denounceCooldown ? 'denounce-cooldown' : null;
}
export function applyGrievanceAction(state: GameState, actorId: number, action: GrievanceAction): EventPayload[] {
  const ledger = state.expansion!.grievances!;
  ledger.denounced[key(actorId, action.targetPlayerId)] = state.round;
  add(ledger, action.targetPlayerId, actorId, GRIEVANCE_RULES.denounce, '谴责', state.round);
  return [{ type: 'Denounced', playerId: actorId, targetPlayerId: action.targetPlayerId, public: true }];
}

/** After every command: declarations (with their cause), captured cities, knocked-down units and betrayals. */
export function recordGrievances(before: GameState, after: GameState, command: Command, events: readonly EventPayload[]): EventPayload[] {
  const ledger = after.expansion?.grievances;
  if (!ledger) return [];
  const output: EventPayload[] = [];
  for (const event of events) {
    if (event.type === 'DiplomacyChanged' && event.relation.status === 'war' && pairOf(before.diplomacy, event.relation.a, event.relation.b)?.status === 'peace') {
      const actor = event.relation.declaredBy!, target = event.relation.a === actor ? event.relation.b : event.relation.a;
      const cause = casusBelli(before, actor, target), amount = GRIEVANCE_RULES.declare[cause];
      addAll(after, ledger, target, actor, amount, `${CASUS_BELLI_NAMES[cause]}宣战`);
      delete ledger.denounced[key(actor, target)];
      output.push({ type: 'WarDeclaredWithCause', playerId: actor, targetPlayerId: target, cause, grievance: amount, public: true });
    } else if (event.type === 'DiplomacyChanged' && event.relation.status === 'peace' && pairOf(before.diplomacy, event.relation.a, event.relation.b)?.status === 'war') {
      // A peace made out of weariness holds longer: no new declaration between the two for `truceRounds` rounds.
      const { a, b } = event.relation, pair = pairOf(after.diplomacy, a, b);
      if (pair && Math.max(ledger.weariness[a] ?? 0, ledger.weariness[b] ?? 0) >= WEARINESS_RULES.truceAt) {
        pair.cooldownUntilRound = Math.max(pair.cooldownUntilRound, after.round + WEARINESS_RULES.truceRounds);
        output.push({ type: 'WearyTruce', playerIds: [a, b], untilRound: pair.cooldownUntilRound, public: true });
      }
    } else if (event.type === 'BattleResolved') {
      if (event.capturedCity && event.target.kind === 'city') {
        const from = before.cities[event.target.id]?.ownerId, by = after.cities[event.target.id]?.ownerId;
        if (from !== null && from !== undefined && by !== null && by !== undefined && from !== by) {
          ledger.captures[event.target.id] = from;
          addAll(after, ledger, from, by, GRIEVANCE_RULES.capture, '占城');
          wearier(ledger, from, WEARINESS_RULES.cityLost);
        }
      }
      const attacker = before.units[event.attackerId]?.ownerId;
      if (attacker !== null && attacker !== undefined) for (const id of event.knockedDownUnitIds) {
        const owner = before.units[id]?.ownerId;
        if (owner !== null && owner !== undefined && owner !== attacker) wearier(ledger, owner, WEARINESS_RULES.knockdown);
      }
    } else if (event.type === 'AllianceChanged' && event.status === 'betrayed') {
      const victim = event.playerIds[0] === command.actorId ? event.playerIds[1] : event.playerIds[0];
      addAll(after, ledger, victim, command.actorId, GRIEVANCE_RULES.betrayal, '背盟');
    }
  }
  return output;
}

/** Round end: grievances fade; weariness grows per war or fades in peace; its satisfaction cost; periodic agenda nudges. */
export function resolveGrievanceRound(state: GameState, content?: Content): EventPayload[] {
  const ledger = state.expansion?.grievances;
  if (!ledger) return [];
  for (const [pair, entry] of Object.entries(ledger.ledger)) {
    entry.value -= GRIEVANCE_RULES.decay;
    if (entry.value <= 0) delete ledger.ledger[pair];
  }
  for (const [pair, round] of Object.entries(ledger.denounced)) if (state.round - round >= GRIEVANCE_RULES.denounceCooldown) delete ledger.denounced[pair];
  const events: EventPayload[] = [];
  for (const playerId of [...state.turnOrder].sort((a, b) => a - b)) {
    if (state.players[playerId].eliminated) continue;
    const wars = state.diplomacy.filter(pair => pair.status === 'war' && (pair.a === playerId || pair.b === playerId) && !state.players[pair.a === playerId ? pair.b : pair.a].eliminated).length;
    const before = ledger.weariness[playerId] ?? 0;
    const weariness = wars ? Math.min(WEARINESS_RULES.max, before + WEARINESS_RULES.perWar * wars) : Math.max(0, before - WEARINESS_RULES.peaceRecovery);
    ledger.weariness[playerId] = weariness;
    const penalty = wearinessPenalty(weariness), world = state.expansion!.world.players[playerId];
    if (penalty && world) world.satisfaction = Math.max(0, world.satisfaction - penalty);
    if (penalty !== wearinessPenalty(before)) events.push({ type: 'WarWearinessChanged', playerId, weariness, penalty });
  }
  resolveAgendaRound(state, content);
  return events;
}

/** The player's side of the ledger: what others hold against it and what it holds, public denouncements, its lost cities, weariness and leader agendas. */
export function observeGrievances(state: GameState, playerId: number, content?: Content): GrievanceView | undefined {
  const ledger = state.expansion?.grievances;
  if (!ledger) return undefined;
  const againstYou: Record<number, GrievanceEntry> = {}, yours: Record<number, GrievanceEntry> = {};
  for (const [pair, entry] of Object.entries(ledger.ledger)) {
    const [holder, target] = pair.split(':').map(Number);
    const copy = { value: entry.value, sources: entry.sources.map(source => ({ ...source })) };
    if (target === playerId) againstYou[holder] = copy;
    else if (holder === playerId) yours[target] = copy;
  }
  const lostCities: Record<number, number> = {};
  for (const [cityId, from] of Object.entries(ledger.captures)) {
    const city = state.cities[Number(cityId)];
    if (from === playerId && city && city.ownerId !== null && city.ownerId !== playerId && hexToIndex(city.position, state.map) !== null) lostCities[Number(cityId)] = city.ownerId;
  }
  const weariness = ledger.weariness[playerId] ?? 0;
  return { againstYou, yours, lostCities, weariness, wearinessPenalty: wearinessPenalty(weariness),
    agendas: observeAgendas(state, playerId, content),
    denounced: Object.entries(ledger.denounced).map(([pair, round]) => { const [actorId, targetId] = pair.split(':').map(Number); return { actorId, targetId, round }; })
      .sort((a, b) => a.actorId - b.actorId || a.targetId - b.targetId) };
}
