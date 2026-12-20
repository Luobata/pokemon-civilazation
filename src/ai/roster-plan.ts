// Gameplay v14 AI helpers for the roster pack: evolution branches and type-counter training (PlayerView only).
import { classStrikeMultiplier, hasAffinity, usesUnitClasses } from '../core/unit-classes.ts';
import { isV30 } from '../content/eras.ts';
import { stoneEvolutionsFor } from '../content/roster.ts';
import type { EvolutionOption, TypeId } from '../content/species.ts';
import type { Content, SpeciesId } from '../content/units.ts';
import { bestAttackType, speciesAttackTypes } from '../core/combat-math.ts';
import { evolutionBlocker, evolutionOptions, playerGeneration, tileBiome } from '../core/roster.ts';
import type { MapUnit, PlayerView } from '../core/model.ts';
import { leagueNemesis, leagueRoster } from '../core/league-roster.ts';
import type { ChampionshipSeason } from '../core/civilization-systems.ts';

/** First evolution option whose conditions hold now (data order decides between branches); stone-only paths excluded. */
export function rosterEvolution(view: PlayerView, unit: MapUnit & { kind: 'pokemon' }, content: Content): EvolutionOption | null {
  const stones = stoneEvolutionsFor(content);
  const context = { generation: playerGeneration(view.economy.player, view.eraProgression), round: view.round, biome: tileBiome(view, unit.position) };
  return evolutionOptions(content, unit.speciesId).find(option => !stones.some(path => path.fromSpeciesId === unit.speciesId && path.intoSpeciesId === option.speciesId)
    && evolutionBlocker(content, option, context) === null) ?? null;
}

const typesOf = (content: Content, speciesId: SpeciesId): TypeId[] => {
  const species = content.species[speciesId];
  return [species.typeId, ...(species.secondaryTypeId ? [species.secondaryTypeId] : [])];
};
/**
 * Training bonus for species that hit visible enemy Pokémon super-effectively (+5 each) minus those that would hit it
 * super-effectively (−5 each), capped at ±30. Only rivals at war and only units in the view count.
 */
export function typeCounterBonus(view: PlayerView, speciesId: SpeciesId, content: Content): number {
  if (!content.roster) return 0;
  const enemies = new Set(view.diplomacy.filter(pair => pair.status === 'war' && (pair.a === view.playerId || pair.b === view.playerId))
    .map(pair => pair.a === view.playerId ? pair.b : pair.a));
  const mine = content.species[speciesId];
  const v30 = isV30(view);
  let score = 0;
  for (const unit of view.units) {
    if (unit.kind !== 'pokemon' || unit.ownerId === null || !enemies.has(unit.ownerId)) continue;
    if (bestAttackType(speciesAttackTypes(mine, v30), typesOf(content, unit.speciesId)).effectiveness >= 200) score += 5;
    if (bestAttackType(speciesAttackTypes(content.species[unit.speciesId], v30), typesOf(content, speciesId)).effectiveness >= 200) score -= 5;
  }
  return Math.max(-30, Math.min(30, score));
}

/** v19: class counters against visible enemies at war (±4 each, capped at ±24) and +8 for type affinity. */
export function classTrainingBonus(view: PlayerView, speciesId: SpeciesId, content: Content): number {
  if (!usesUnitClasses(view)) return 0;
  const enemies = new Set(view.diplomacy.filter(pair => pair.status === 'war' && (pair.a === view.playerId || pair.b === view.playerId))
    .map(pair => pair.a === view.playerId ? pair.b : pair.a));
  const mine = { kind: 'pokemon' as const, speciesId };
  let score = 0;
  for (const unit of view.units) {
    if (unit.kind !== 'pokemon' || unit.ownerId === null || !enemies.has(unit.ownerId)) continue;
    if (classStrikeMultiplier(view, mine, unit, content) / (hasAffinity(mine, content) ? 1.15 : 1) > 1000) score += 4;
    if (classStrikeMultiplier(view, unit, mine, content) / (hasAffinity(unit, content) ? 1.15 : 1) > 1000) score -= 4;
  }
  return Math.max(-24, Math.min(24, score)) + (hasAffinity(mine, content) ? 8 : 0);
}

const nemesisTypes = new WeakMap<readonly ChampionshipSeason[], TypeId | null>();
/** v27 ⑥ (pace-v27 §7.3): +10 for a species that hits the own league nemesis's primary type super-effectively (0 without a nemesis). */
export function nemesisTrainingBonus(view: PlayerView, speciesId: SpeciesId, content: Content): number {
  const history = view.expansion?.civilization?.championship.history;
  if (!history?.length) return 0;
  let type = nemesisTypes.get(history);
  if (type === undefined) {
    const nemesis = leagueNemesis(history, view.playerId);
    type = nemesis ? leagueRoster(view.seed, content).find(trainer => trainer.entrantId === nemesis.entrantId)?.primaryType ?? null : null;
    nemesisTypes.set(history, type);
  }
  return type && bestAttackType(speciesAttackTypes(content.species[speciesId], isV30(view)), [type]).effectiveness > 100 ? 10 : 0;
}
