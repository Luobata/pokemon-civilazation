// docs/design/civ-mechanics-v28.md §1-A: unit stances (v28 only). Fortify — the unit digs in and, from the next round, takes less
// damage when attacked; alert — it waits until a hostile unit comes into its sight, then wakes; sleep — it waits until woken. Setting a
// stance ends the unit's turn; any later order to it clears the stance. v27 games never carry a stance and refuse the command.
import type { Content } from '../content/units.ts';
import { hexDistance, hexToIndex } from './hex.ts';
import { isMapUnit } from './model.ts';
import type { Command, EventPayload, GameState, MapUnit, PlayerView, UnitStance } from './model.ts';
import { strengthFromPermille } from './strength.ts';
import type { StrengthFactor } from './strength.ts';
import { usesV28 } from './v28.ts';
import { unitVisionRadius } from './vision-query.ts';

/** Damage the fortified unit takes, per mille: after one round dug in (+15% defense), from the second (+30%). */
export const STANCE_RULES = { fortifyFirstPermille: 870, fortifyFullPermille: 769 } as const;
export const UNIT_STANCES: readonly UnitStance[] = ['fortify', 'alert', 'sleep'];

export type StanceAction = { type: 'SetStance'; unitId: number; stance: UnitStance | 'none' };
export function isStanceAction(action: Command['action']): action is StanceAction { return action.type === 'SetStance'; }

export function validateStanceAction(state: GameState, actorId: number, action: StanceAction, _content: Content): string | null {
  void _content;
  if (!usesV28(state)) return 'unavailable';
  const unit = state.units[action.unitId];
  if (!unit || !isMapUnit(unit) || unit.ownerId !== actorId) return 'unit-unavailable';
  if (action.stance === 'none') return unit.stance ? null : 'no-stance';
  if (action.stance === 'fortify' && unit.kind !== 'pokemon') return 'not-a-pokemon';
  if (unit.stance === action.stance) return 'same-stance';
  // Digging in takes the unit's turn; alert and sleep may also be set on a unit that has already acted.
  if (action.stance === 'fortify' && !unit.actionLeft) return 'no-action';
  return null;
}
export function applyStanceAction(state: GameState, _actorId: number, action: StanceAction, _content: Content): EventPayload[] {
  void _actorId; void _content;
  const unit = state.units[action.unitId] as MapUnit;
  delete unit.fortifiedRounds;
  if (action.stance === 'none') { delete unit.stance; return []; }
  unit.stance = action.stance;
  unit.actionLeft = 0;
  delete unit.movesSpent;
  return [];
}

/** Any other order to a unit clears its stance (step.ts calls this after a successful v28 command naming a unit). */
export function clearStanceAfter(state: GameState, actorId: number, action: Command['action']): void {
  if (action.type === 'SetStance' || !('unitId' in action) || typeof action.unitId !== 'number' || !usesV28(state)) return;
  const unit = state.units[action.unitId];
  if (!unit || unit.ownerId !== actorId || (!unit.stance && unit.fortifiedRounds === undefined)) return;
  delete unit.stance; delete unit.fortifiedRounds;
}

/** Round end: fortified units dig in one round deeper; alert units with a hostile unit in sight wake up. */
export function resolveStanceRound(state: GameState, content: Content): EventPayload[] {
  if (!usesV28(state)) return [];
  const units = Object.values(state.units).filter(isMapUnit);
  const rampaging = new Set(state.expansion?.world.rampagingUnitIds ?? []);
  const atWar = (a: number, b: number) => state.diplomacy.some(pair => pair.status === 'war' && ((pair.a === a && pair.b === b) || (pair.a === b && pair.b === a)));
  for (const unit of units) {
    if (unit.stance === 'fortify') unit.fortifiedRounds = Math.min(2, (unit.fortifiedRounds ?? 0) + 1);
    else if (unit.stance === 'alert' && unit.ownerId !== null) {
      const radius = unitVisionRadius(state.map, unit, hexToIndex(unit.position, state.map)!, content), owner = unit.ownerId;
      const threat = units.some(other => other.id !== unit.id && (other.ownerId === null ? rampaging.has(other.id) : atWar(owner, other.ownerId))
        && hexDistance(other.position, unit.position, state.map) <= radius);
      if (threat) delete unit.stance;
    }
  }
  return [];
}

/** The fortified defender's strength term (authority and preview; never on counter strikes). Empty outside v28. */
export function fortifyFactors(source: GameState | PlayerView, defender: MapUnit, counter: boolean): StrengthFactor[] {
  if (counter || !usesV28(source) || defender.stance !== 'fortify' || !defender.fortifiedRounds) return [];
  const permille = defender.fortifiedRounds >= 2 ? STANCE_RULES.fortifyFullPermille : STANCE_RULES.fortifyFirstPermille;
  return [{ side: 'defense', label: '驻守', value: -strengthFromPermille(permille) }];
}
/** Defense bonus in percent shown in panels (0 while not yet dug in). */
export function fortifyPercent(unit: Pick<MapUnit, 'stance' | 'fortifiedRounds'>): number {
  if (unit.stance !== 'fortify' || !unit.fortifiedRounds) return 0;
  return unit.fortifiedRounds >= 2 ? 30 : 15;
}
/** The standing order in words (unit panel, tile inspector); '' without one. */
export function stanceText(unit: Pick<MapUnit, 'stance' | 'fortifiedRounds'>): string {
  if (unit.stance === 'fortify') { const bonus = fortifyPercent(unit); return bonus ? `驻守中 · 防御 +${bonus}%` : '驻守中 · 下回合起防御 +15%'; }
  return unit.stance === 'alert' ? '警戒中' : unit.stance === 'sleep' ? '休眠中' : '';
}
