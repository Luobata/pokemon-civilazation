// What a battle looks like, derived in the browser from the presented BattleResolved event and the
// viewer's PlayerView only (no rule state, no damage recomputation): attack types, range, the type
// matchup for the "super effective" hint, and who goes down. The event itself is unchanged.
import { contentForView } from '../content/units.ts';
import { isV30 } from '../content/eras.ts';
import type { TypeId } from '../content/species.ts';
import { bestAttackType, effectiveness, speciesAttackTypes } from '../core/combat-math.ts';
import { teraTypes, viewCombatContext } from '../core/era-abilities.ts';
import { hexDistance, hexToIndex } from '../core/hex.ts';
import type { PlayerView, VisibleEvent } from '../core/model.ts';
import type { UnitMarkIdentity } from './render/scene.ts';

type BattlePayload = Extract<VisibleEvent['payload'], { type: 'BattleResolved' }>;
export type BattleVisibleMemory = {
  /** Terastallization types legally visible immediately before this battle (used if a unit is KO'd or leaves sight). */
  tera?: ReadonlyMap<number, TypeId>;
  /** `typeResearch` flags legally visible immediately before this battle (used if a unit is KO'd or leaves sight). */
  typeResearch?: ReadonlyMap<number, boolean>;
};
export type BattleLook = {
  /** Attacker identity when known (to draw its lunge / knockdown ghost). */
  attacker?: UnitMarkIdentity;
  /** Target unit identity when the target is a unit and known. */
  target?: UnitMarkIdentity;
  attackType: TypeId | null;
  /** Type of the counter-attack (the defending Pokémon's type); null for a city or none. */
  counterType: TypeId | null;
  /** Fought from two or more tiles away: the hit (and the counter) fly as projectiles. */
  ranged: boolean;
  /** Percent, 100 = neutral; null when not a Pokémon-vs-Pokémon matchup or unknown. */
  effectiveness: number | null;
  targetDown: boolean; attackerDown: boolean;
  /** Tag under a knocked-down civilization Pokémon (it recovers in a city) or a removed wild / logistics unit. */
  targetTag: '休养' | '击倒'; attackerTag: '休养' | '击倒';
  /** For a captured city: its owner before (undefined when unknown) and after. */
  city?: { id: number; tile: number; previousOwner: number | null | undefined; ownerId: number | null };
};

const tag = (ownerId: number | null | undefined, kind: string | undefined): '休养' | '击倒' => ownerId !== null && ownerId !== undefined && kind === 'pokemon' ? '休养' : '击倒';

/** `known`: identities seen at earlier refreshes (units removed by the battle are no longer in the view). */
export function battleLook(
  payload: BattlePayload,
  view: PlayerView,
  known: ReadonlyMap<number, UnitMarkIdentity>,
  knownCityOwners: ReadonlyMap<number, number | null> = new Map(),
  memory: BattleVisibleMemory = {},
): BattleLook {
  const content = contentForView(view);
  const v30 = isV30(view);
  const liveUnit = (id: number) => view.units.find(unit => unit.id === id);
  const identity = (id: number): UnitMarkIdentity | undefined => liveUnit(id) ?? view.recoveringUnits.find(unit => unit.id === id) ?? known.get(id);
  const attacker = identity(payload.attackerId);
  const target = payload.target.kind === 'unit' ? identity(payload.target.id) : undefined;
  const records = payload.knockdowns ?? [];
  // Unknown identity: the knockdown records still carry each fallen or striking Pokémon's type.
  const recordType = (id: number): TypeId | null => {
    for (const record of records) for (const side of [record.source, record.target]) if (side.id === id && side.kind !== 'city') return side.typeId;
    return null;
  };
  const primaryTypeOf = (unit: UnitMarkIdentity | undefined, id: number): TypeId | null =>
    unit?.kind === 'pokemon' ? content.species[unit.speciesId]?.typeId ?? null : recordType(id);

  const era = viewCombatContext(view);
  const defenseTypesOf = (unit: UnitMarkIdentity): TypeId[] | null => {
    if (unit.kind !== 'pokemon') return null;
    const species = content.species[unit.speciesId];
    if (!species) return null;
    const liveTera = teraTypes(era, unit.id);
    if (liveTera) return liveTera;
    if (!liveUnit(unit.id) && era.enabled) {
      const preTera = memory.tera?.get(unit.id);
      if (preTera) return [preTera];
    }
    return [species.typeId, ...(species.secondaryTypeId ? [species.secondaryTypeId] : [])];
  };
  const researchedOf = (unit: UnitMarkIdentity | undefined, id: number): boolean => {
    const live = view.combat.units[id];
    if (live !== undefined) return live.typeResearch;
    if (unit?.ownerId === view.playerId) return view.economy.player.research.unlockedIds.includes('typeResearch');
    if (unit?.ownerId === null) return false;
    return memory.typeResearch?.get(id) ?? false;
  };
  const resolveV30Strike = (
    striker: UnitMarkIdentity | undefined,
    strikerId: number,
    defender: UnitMarkIdentity | undefined,
    recordedEffectiveness: number | null,
  ): { attackType: TypeId | null; effectiveness: number | null } => {
    const fallbackType = primaryTypeOf(striker, strikerId);
    if (striker?.kind !== 'pokemon' || defender?.kind !== 'pokemon') {
      return { attackType: fallbackType, effectiveness: null };
    }
    const aSpecies = content.species[striker.speciesId];
    const defenseTypes = defenseTypesOf(defender);
    if (!aSpecies || !defenseTypes) {
      return { attackType: fallbackType, effectiveness: null };
    }
    const best = bestAttackType(speciesAttackTypes(aSpecies, true), defenseTypes, researchedOf(striker, strikerId));
    // If a knockdown record's effectiveness disagrees with legally visible inputs (e.g. unseen Tera, tech, or evolution
    // in fog), never infer hidden state — keep the safe primary-type fallback.
    if (recordedEffectiveness !== null && best.effectiveness !== recordedEffectiveness) {
      return { attackType: fallbackType, effectiveness: recordedEffectiveness };
    }
    return { attackType: best.attackType, effectiveness: best.effectiveness };
  };

  const mainRecordMatchup: number | null = records.find(record => !record.counter && record.source.id === payload.attackerId && record.target.kind !== 'city')?.effectiveness ?? null;
  const counterRecordMatchup: number | null = payload.target.kind === 'unit'
    ? records.find(record => record.counter && record.source.id === payload.target.id && record.target.id === payload.attackerId && record.target.kind !== 'city')?.effectiveness ?? null
    : null;

  let attackType: TypeId | null;
  let counterType: TypeId | null;
  let matchup: number | null = mainRecordMatchup;
  if (v30) {
    const mainStrike = resolveV30Strike(attacker, payload.attackerId, target, mainRecordMatchup);
    attackType = mainStrike.attackType;
    if (matchup === null) matchup = mainStrike.effectiveness;
    counterType = payload.target.kind === 'unit' && payload.counterDamage
      ? resolveV30Strike(target, payload.target.id, attacker, counterRecordMatchup).attackType
      : null;
  } else {
    attackType = primaryTypeOf(attacker, payload.attackerId);
    counterType = payload.target.kind === 'unit' && payload.counterDamage ? primaryTypeOf(target, payload.target.id) : null;
    if (matchup === null && attackType && target?.kind === 'pokemon') {
      const species = content.species[target.speciesId];
      if (species) {
        const researched = view.combat.units[payload.attackerId]?.typeResearch ?? false;
        const aSpecies = attacker?.kind === 'pokemon' ? content.species[attacker.speciesId] : undefined;
        matchup = view.expansion
          ? bestAttackType(aSpecies ? speciesAttackTypes(aSpecies, false) : [attackType], teraTypes(era, target.id) ?? [species.typeId, ...(species.secondaryTypeId ? [species.secondaryTypeId] : [])], researched).effectiveness
          : effectiveness(attackType, species.typeId, species.immunities, researched);
      }
    }
  }
  const ranged = hexDistance(payload.positions[0], payload.positions[1], view.map) > 1;

  const down = (id: number) => payload.knockedDownUnitIds.includes(id);
  const recordOf = (id: number) => records.find(record => record.target.id === id && record.target.kind !== 'city')?.target;
  const look: BattleLook = { attackType, counterType, ranged, effectiveness: matchup,
    targetDown: payload.target.kind === 'unit' && down(payload.target.id), attackerDown: down(payload.attackerId),
    targetTag: payload.target.kind === 'unit' ? tag(target?.ownerId ?? recordOf(payload.target.id)?.ownerId, target?.kind ?? recordOf(payload.target.id)?.kind) : '击倒',
    attackerTag: tag(attacker?.ownerId ?? recordOf(payload.attackerId)?.ownerId, attacker?.kind ?? recordOf(payload.attackerId)?.kind),
    ...(attacker ? { attacker } : {}), ...(target ? { target } : {}) };
  if (payload.capturedCity && payload.target.kind === 'city') {
    const city = view.cities.find(item => item.id === payload.target.id);
    const tile = city ? hexToIndex(city.position, view.map) : hexToIndex(payload.positions[1], view.map);
    if (tile !== null) look.city = { id: payload.target.id, tile, previousOwner: knownCityOwners.get(payload.target.id), ownerId: city?.ownerId ?? attacker?.ownerId ?? null };
  }
  return look;
}
