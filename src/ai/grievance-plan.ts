// docs/design/civ-mechanics-v28.md §1-E: the AI side of grievances and war weariness (v28 only). A war without a cause is preceded by a
// denouncement and declared formally once it has stood for 3 rounds; a weary AI takes or offers peace without having lost a city; a
// grievance of 30+ against a civilization makes its enemies the preferred allies.
import { GRIEVANCE_RULES, WEARINESS_RULES, viewCasusBelli } from '../core/grievances.ts';
import type { Command, PlayerView } from '../core/model.ts';

export const GRIEVANCE_AI = { allyAgainst: 30 } as const;

/** The step towards war on `enemy`: declare (v27, or with a cause / a ripe denouncement), denounce first, or wait (null). */
export function warStep(view: PlayerView, enemy: number): Command['action'] | null {
  const cause = viewCasusBelli(view, enemy);
  if (cause === null || cause !== 'surprise') return { type: 'DeclareWar', targetPlayerId: enemy };
  const denounced = view.expansion!.grievances!.denounced.find(item => item.actorId === view.playerId && item.targetId === enemy);
  if (!denounced) return { type: 'Denounce', targetPlayerId: enemy };
  return view.round - denounced.round >= GRIEVANCE_RULES.denounceWait ? { type: 'DeclareWar', targetPlayerId: enemy } : null;
}
/** Weary enough to make peace regardless of cities lost (false outside v28). */
export const wearyOfWar = (view: PlayerView) => (view.expansion?.grievances?.weariness ?? 0) >= WEARINESS_RULES.aiPeace;
/** Civilizations at peace with us and at war with someone we hold a strong grievance against. */
export function preferredAllies(view: PlayerView): number[] {
  const ledger = view.expansion?.grievances;
  if (!ledger) return [];
  const hated = Object.entries(ledger.yours).filter(([, entry]) => entry.value >= GRIEVANCE_AI.allyAgainst).map(([id]) => Number(id));
  const atWar = (a: number, b: number) => view.diplomacy.some(pair => pair.status === 'war' && ((pair.a === a && pair.b === b) || (pair.a === b && pair.b === a)));
  return view.civilizations.filter(civ => civ.id !== view.playerId && !civ.eliminated && !atWar(view.playerId, civ.id) && hated.some(id => id !== civ.id && atWar(civ.id, id)))
    .map(civ => civ.id).sort((a, b) => a - b);
}
