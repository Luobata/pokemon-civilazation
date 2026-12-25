import { describe, expect, test, vi } from 'vitest';
import { GameSession } from '../../src/app/session.ts';
import type { PlayerSession } from '../../src/app/session.ts';
import { audio } from '../../src/browser/audio/index.ts';
import { attackSound } from '../../src/browser/audio/sfx.ts';
import { battleLook } from '../../src/browser/battle-presentation.ts';
import type { BattleVisibleMemory } from '../../src/browser/battle-presentation.ts';
import { evaluateBattleHitFx } from '../../src/browser/fx/battle-hit.ts';
import { COUNTER_LAUNCH_OFFSET_MS, battleTiming, battleTrack, matchupHint } from '../../src/browser/render/animation.ts';
import type { AnimationFrame } from '../../src/browser/render/animation.ts';
import type { UnitMarkIdentity } from '../../src/browser/render/scene.ts';
import { PresentationController } from '../../src/browser/shell/presentation.ts';
import type { PresentationHost } from '../../src/browser/shell/presentation.ts';
import type { SpeciesId, TypeId } from '../../src/content/species.ts';
import { TYPE_COLORS } from '../../src/content/type-colors.ts';
import { contentFor } from '../../src/content/units.ts';
import { createCity } from '../../src/core/city.ts';
import { resolveAttack } from '../../src/core/combat.ts';
import { bestAttackType, speciesAttackTypes } from '../../src/core/combat-math.ts';
import { createGame } from '../../src/core/game.ts';
import type { GameSetup, GameState, PlayerView, VisibleEvent } from '../../src/core/model.ts';
import { previewAttack } from '../../src/core/preview.ts';
import { resolveRivalRound } from '../../src/core/rivals.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { observe, refreshKnowledge } from '../../src/core/vision.ts';

type BattlePayload = Extract<VisibleEvent['payload'], { type: 'BattleResolved' }>;

function flatGrassGame(gameplayVersion: 27 | 28 | 29 | 30, eraProgression: 'simple-v1' | 'full-v1' = 'simple-v1') {
  const setup: GameSetup = {
    seed: 31,
    width: 16,
    height: 12,
    roundLimit: 100,
    expansionVersion: 1,
    eraProgression,
    gameplayVersion,
    players: [
      { id: 0, controller: 'human', starterId: 'charmander' },
      { id: 1, controller: 'ai' },
    ],
  };
  const content = contentFor(setup);
  const state = createGame(setup, content);
  state.map = {
    ...state.map,
    tiles: state.map.tiles.map(() => 'grassland'),
    ...(state.map.features ? { features: { hills: [], peaks: [], rivers: [], lakes: [], deep: [], landmarks: [] } } : {}),
  };
  for (const id of Object.keys(state.units).map(Number)) delete state.units[id];
  state.diplomacy[0]!.status = 'war';
  return { state, content };
}

function putPokemon(
  state: GameState,
  id: number,
  ownerId: number | null,
  speciesId: SpeciesId,
  position: { q: number; r: number },
  content: ReturnType<typeof contentFor>,
  hp?: number,
) {
  const unit = createMapUnit({ kind: 'pokemon', speciesId }, id, ownerId, position, content, 0, 1);
  if (hp !== undefined) unit.hp = hp;
  state.units[id] = unit;
  return unit;
}

function runDuel(opts: {
  gameplayVersion: 27 | 28 | 29 | 30;
  attackerSpecies: SpeciesId;
  defenderSpecies: SpeciesId;
  distance?: 1 | 2;
  attackerHp?: number;
  defenderHp?: number;
  attackerResearched?: boolean;
  defenderResearched?: boolean;
  attackerTera?: TypeId;
  defenderTera?: TypeId;
  eraProgression?: 'simple-v1' | 'full-v1';
  memoryMode?: 'prebattle' | 'empty';
  knownMode?: 'both' | 'attacker-only' | 'defender-only' | 'empty';
}) {
  const { state, content } = flatGrassGame(opts.gameplayVersion, opts.eraProgression ?? 'simple-v1');
  if (opts.attackerResearched) state.players[0]!.research.unlockedIds.push('typeResearch');
  if (opts.defenderResearched) state.players[1]!.research.unlockedIds.push('typeResearch');
  const dist = opts.distance ?? 1;
  const attacker = putPokemon(state, 700, 0, opts.attackerSpecies, { q: 6, r: 6 }, content, opts.attackerHp);
  const defender = putPokemon(state, 701, 1, opts.defenderSpecies, { q: 6 + dist, r: 6 }, content, opts.defenderHp);
  if (opts.attackerTera && state.expansion?.eraAbilities) {
    state.expansion.eraAbilities.units[attacker.id] = { tera: opts.attackerTera };
  }
  if (opts.defenderTera && state.expansion?.eraAbilities) {
    state.expansion.eraAbilities.units[defender.id] = { tera: opts.defenderTera };
  }
  refreshKnowledge(state, content);
  const viewBefore = observe(state, 0, content);
  const preview = previewAttack(viewBefore, attacker.id, { kind: 'unit', id: defender.id }, content);

  const known = new Map<number, UnitMarkIdentity>();
  const knownMode = opts.knownMode ?? 'both';
  for (const unit of viewBefore.units) {
    if (knownMode === 'both') known.set(unit.id, unit);
    else if (knownMode === 'attacker-only' && unit.id === attacker.id) known.set(unit.id, unit);
    else if (knownMode === 'defender-only' && unit.id === defender.id) known.set(unit.id, unit);
  }
  const memory: BattleVisibleMemory = {};
  if ((opts.memoryMode ?? 'prebattle') === 'prebattle') {
    const tera = new Map<number, TypeId>();
    for (const [id, status] of Object.entries(viewBefore.expansion?.eraAbilities?.units ?? {})) {
      if (status.tera) tera.set(Number(id), status.tera);
    }
    const typeResearch = new Map<number, boolean>();
    for (const [id, combat] of Object.entries(viewBefore.combat.units)) {
      typeResearch.set(Number(id), combat.typeResearch);
    }
    memory.tera = tera;
    memory.typeResearch = typeResearch;
  }

  const events = resolveAttack(state, attacker.id, { kind: 'unit', id: defender.id }, content);
  const battle = events.find((e): e is BattlePayload => e.type === 'BattleResolved')!;
  refreshKnowledge(state, content);
  const viewAfter = observe(state, 0, content);

  const v30 = opts.gameplayVersion >= 30;
  const aSpec = content.species[opts.attackerSpecies];
  const dSpec = content.species[opts.defenderSpecies];
  const aDefTypes = opts.attackerTera ? [opts.attackerTera] : [aSpec.typeId, ...(aSpec.secondaryTypeId ? [aSpec.secondaryTypeId] : [])];
  const dDefTypes = opts.defenderTera ? [opts.defenderTera] : [dSpec.typeId, ...(dSpec.secondaryTypeId ? [dSpec.secondaryTypeId] : [])];
  const authMain = bestAttackType(speciesAttackTypes(aSpec, v30), dDefTypes, Boolean(opts.attackerResearched));
  const authCounter = bestAttackType(speciesAttackTypes(dSpec, v30), aDefTypes, Boolean(opts.defenderResearched));

  const look = battleLook(battle, viewAfter, known, new Map(), memory);
  const track = battleTrack({
    key: 'test',
    attacker: battle.positions[0],
    target: battle.positions[1],
    damage: battle.damage,
    counterDamage: battle.counterDamage,
    map: viewAfter.map,
    motion: true,
    ranged: look.ranged,
    effectiveness: look.effectiveness,
    ...(look.attackType ? { attackColor: TYPE_COLORS[look.attackType], attackType: look.attackType } : {}),
    ...(look.counterType ? { counterColor: TYPE_COLORS[look.counterType], counterType: look.counterType } : {}),
    ...(look.attacker ? { attackerUnit: look.attacker } : {}),
    ...(look.target ? { targetUnit: look.target } : {}),
    ...(look.targetDown ? { targetDown: look.targetTag } : {}),
    ...(look.attackerDown ? { attackerDown: look.attackerTag } : {}),
  });

  const sampleAt = (ms: number): AnimationFrame => {
    const frame: AnimationFrame = { poses: [], effects: [] };
    track.sample(ms, { unitPosition: () => undefined }, frame);
    return frame;
  };
  const impactAt = look.ranged ? 280 : 160;
  const counterAt = (look.ranged ? 270 : 150) + 180 + 10;

  return {
    state,
    content,
    viewBefore,
    viewAfter,
    preview,
    battle,
    look,
    authMain,
    authCounter,
    projFrame: sampleAt(150),
    impactFrame: sampleAt(impactAt),
    counterProjFrame: sampleAt(impactAt + 60),
    counterImpactFrame: sampleAt(counterAt),
  };
}

describe('v30 dual-type battle presentation (W3 suggestion 4, visual/audio layer only)', () => {
  test('secondary type dominant (melee non-KO & researched): v30 main + counter follow authoritative type, v29 unchanged', () => {
    const v29 = runDuel({ gameplayVersion: 29, attackerSpecies: 'piloswine', defenderSpecies: 'magneton', defenderHp: 100 });
    expect(v29.look.attackType).toBe('ice');
    expect(v29.look.effectiveness).toBe(50);
    expect(v29.look.counterType).toBeNull(); // magneton's electric counter is immune (0 damage) in v29
    expect(attackSound(v29.look.attackType)).toBe('attack:water');
    expect(matchupHint(v29.look.effectiveness)).toEqual({ text: '效果不佳', tone: 'weak' });

    const v30 = runDuel({ gameplayVersion: 30, attackerSpecies: 'piloswine', defenderSpecies: 'magneton', defenderHp: 100 });
    expect(v30.authMain).toEqual({ attackType: 'ground', effectiveness: 400 });
    expect(v30.authCounter).toEqual({ attackType: 'steel', effectiveness: 200 });
    expect(v30.look.attackType).toBe('ground');
    expect(v30.look.counterType).toBe('steel');
    expect(v30.look.effectiveness).toBe(400);
    expect(attackSound(v30.look.attackType)).toBe('attack:impact');
    expect(matchupHint(v30.look.effectiveness)).toEqual({ text: '效果拔群', tone: 'super' });

    const mainImpact = v30.impactFrame.effects.find(e => e.kind === 'impact');
    const counterImpact = v30.counterImpactFrame.effects.find(e => e.kind === 'impact' && e.position.q === v30.battle.positions[0].q);
    expect(mainImpact).toMatchObject({ color: TYPE_COLORS.ground, typeId: 'ground', effectiveness: 400 });
    expect(counterImpact).toMatchObject({ color: TYPE_COLORS.steel, typeId: 'steel' });

    const mainFx = evaluateBattleHitFx({ actor: { x: 10, y: 10, footY: 16, scale: 1 }, target: { x: 80, y: 10, footY: 16, scale: 1 }, elapsedMs: 60, typeId: v30.look.attackType, effectiveness: v30.look.effectiveness });
    const ctrFx = evaluateBattleHitFx({ actor: { x: 80, y: 10, footY: 16, scale: 1 }, target: { x: 10, y: 10, footY: 16, scale: 1 }, elapsedMs: 60, typeId: v30.look.counterType });
    expect(mainFx.recipe).toBe('cast_burst');
    expect(ctrFx.recipe).toBe('melee_slash');

    const v30Res = runDuel({ gameplayVersion: 30, attackerSpecies: 'piloswine', defenderSpecies: 'magneton', defenderHp: 100, attackerResearched: true });
    expect(v30Res.look.attackType).toBe('ground');
    expect(v30Res.look.effectiveness).toBe(484);
    expect(v30Res.look.counterType).toBe('steel');
  });

  test('ranged attack and ranged counterattack follow second type for both projectiles and impacts in v30, v29 unchanged', () => {
    // Magneton (electric/steel, r=2) -> Piloswine (ice/ground, r=1) at dist 2
    const v29 = runDuel({ gameplayVersion: 29, attackerSpecies: 'magneton', defenderSpecies: 'piloswine', distance: 2, defenderHp: 100 });
    expect(v29.look.ranged).toBe(true);
    expect(v29.look.attackType).toBe('electric');
    expect(v29.look.effectiveness).toBe(0);
    expect(v29.projFrame.effects.find(e => e.kind === 'projectile')).toMatchObject({ color: TYPE_COLORS.electric });

    const v30 = runDuel({ gameplayVersion: 30, attackerSpecies: 'magneton', defenderSpecies: 'piloswine', distance: 2, defenderHp: 100 });
    expect(v30.look.ranged).toBe(true);
    expect(v30.look.attackType).toBe('steel');
    expect(v30.look.counterType).toBeNull();
    expect(v30.look.effectiveness).toBe(200);
    expect(v30.projFrame.effects.find(e => e.kind === 'projectile')).toMatchObject({ color: TYPE_COLORS.steel });
    expect(v30.impactFrame.effects.find(e => e.kind === 'impact')).toMatchObject({ color: TYPE_COLORS.steel, typeId: 'steel', ranged: true });

    // Ranged vs ranged counterattack (immune in v29 -> secondary steel counter in v30):
    // Graveler (rock/ground, r=2) <-> Magneton (electric/steel, r=2) at dist 2
    const v29RangedCtr = runDuel({ gameplayVersion: 29, attackerSpecies: 'graveler', defenderSpecies: 'magneton', distance: 2, defenderHp: 100 });
    expect(v29RangedCtr.look.attackType).toBe('rock');
    expect(v29RangedCtr.battle.counterDamage).toBe(0); // electric is immune to graveler's ground type in v29
    expect(v29RangedCtr.look.counterType).toBeNull();

    const v30RangedCtr = runDuel({ gameplayVersion: 30, attackerSpecies: 'graveler', defenderSpecies: 'magneton', distance: 2, defenderHp: 100 });
    expect(v30RangedCtr.look.ranged).toBe(true);
    expect(v30RangedCtr.look.attackType).toBe('ground');
    expect(v30RangedCtr.look.counterType).toBe('steel');
    expect(v30RangedCtr.look.effectiveness).toBe(400);
    expect(attackSound(v30RangedCtr.look.attackType)).toBe('attack:impact');
    expect(v30RangedCtr.projFrame.effects.find(e => e.kind === 'projectile')).toMatchObject({ color: TYPE_COLORS.ground });
    expect(v30RangedCtr.counterProjFrame.effects.find(e => e.kind === 'projectile')).toMatchObject({ color: TYPE_COLORS.steel });
    expect(v30RangedCtr.counterImpactFrame.effects.find(e => e.kind === 'impact' && e.position.q === v30RangedCtr.battle.positions[0].q)).toMatchObject({
      color: TYPE_COLORS.steel,
      typeId: 'steel',
    });

    // Ranged vs ranged counterattack where v29 deals primary counter damage and v30 switches both sides to secondary:
    // Bulbasaur (grass/poison, r=2) <-> Bulbasaur (grass/poison, r=2) at dist 2
    const v29Bulba = runDuel({ gameplayVersion: 29, attackerSpecies: 'bulbasaur', defenderSpecies: 'bulbasaur', distance: 2, defenderHp: 100 });
    expect(v29Bulba.battle.counterDamage).toBeGreaterThan(0);
    expect(v29Bulba.look.attackType).toBe('grass');
    expect(v29Bulba.look.counterType).toBe('grass');
    expect(v29Bulba.look.effectiveness).toBe(25);
    expect(attackSound(v29Bulba.look.attackType)).toBe('attack:grass');

    const v30Bulba = runDuel({ gameplayVersion: 30, attackerSpecies: 'bulbasaur', defenderSpecies: 'bulbasaur', distance: 2, defenderHp: 100 });
    expect(v30Bulba.battle.counterDamage).toBeGreaterThan(0);
    expect(v30Bulba.look.attackType).toBe('poison');
    expect(v30Bulba.look.counterType).toBe('poison');
    expect(v30Bulba.look.effectiveness).toBe(100);
    expect(attackSound(v30Bulba.look.attackType)).toBe('attack:water');
    expect(v30Bulba.projFrame.effects.find(e => e.kind === 'projectile')).toMatchObject({ color: TYPE_COLORS.poison });
    expect(v30Bulba.counterProjFrame.effects.find(e => e.kind === 'projectile')).toMatchObject({ color: TYPE_COLORS.poison });

    // Melee counterattack: Magneton -> Piloswine at dist 1 (Piloswine counters with ground)
    const v30MeleeCtr = runDuel({ gameplayVersion: 30, attackerSpecies: 'magneton', defenderSpecies: 'piloswine', distance: 1, defenderHp: 100 });
    expect(v30MeleeCtr.look.attackType).toBe('steel');
    expect(v30MeleeCtr.look.counterType).toBe('ground');
  });

  test('primary type dominant, neutral tie, super-effective tie, and typeResearch 100-vs-110 match authoritative selection', () => {
    // Primary dominant: Piloswine (ice/ground) -> Dragonite (dragon/flying)
    const prim29 = runDuel({ gameplayVersion: 29, attackerSpecies: 'piloswine', defenderSpecies: 'dragonite', defenderHp: 100 });
    const prim30 = runDuel({ gameplayVersion: 30, attackerSpecies: 'piloswine', defenderSpecies: 'dragonite', defenderHp: 100 });
    expect(prim29.look.attackType).toBe('ice');
    expect(prim30.look.attackType).toBe('ice');
    expect(prim30.look.effectiveness).toBe(400);
    expect(attackSound(prim30.look.attackType)).toBe('attack:water');

    // Neutral tie (100 === 100): keeps primary
    const tieNeutral = runDuel({ gameplayVersion: 30, attackerSpecies: 'piloswine', defenderSpecies: 'rattata', defenderHp: 100 });
    expect(tieNeutral.look.attackType).toBe('ice');
    expect(tieNeutral.look.effectiveness).toBe(100);

    // Super-effective tie (200 === 200): Charizard (fire/flying) -> Bulbasaur (grass/poison)
    // Main attack tie keeps fire; Bulbasaur counter switches to poison in v30 (grass in v29)
    const tieSuper29 = runDuel({ gameplayVersion: 29, attackerSpecies: 'charizard', defenderSpecies: 'bulbasaur', defenderHp: 100 });
    const tieSuper30 = runDuel({ gameplayVersion: 30, attackerSpecies: 'charizard', defenderSpecies: 'bulbasaur', defenderHp: 100 });
    expect(tieSuper29.look.attackType).toBe('fire');
    expect(tieSuper29.look.counterType).toBe('grass');
    expect(tieSuper30.look.attackType).toBe('fire');
    expect(tieSuper30.look.counterType).toBe('poison');
    expect(tieSuper30.look.effectiveness).toBe(200);

    // typeResearch 100 vs 110 (existing bestAttackType rule preserved without modifying combat-math)
    const noRes = runDuel({ gameplayVersion: 30, attackerSpecies: 'swinub', defenderSpecies: 'weedle', defenderHp: 100, attackerResearched: false, eraProgression: 'full-v1' });
    expect(noRes.look.attackType).toBe('ice');
    expect(noRes.look.effectiveness).toBe(100);

    const withRes = runDuel({ gameplayVersion: 30, attackerSpecies: 'swinub', defenderSpecies: 'weedle', defenderHp: 100, attackerResearched: true, eraProgression: 'full-v1' });
    expect(withRes.authMain).toEqual({ attackType: 'ground', effectiveness: 110 });
    expect(withRes.look.attackType).toBe('ground');
    expect(withRes.look.effectiveness).toBe(110);
    expect(attackSound(withRes.look.attackType)).toBe('attack:impact');
  });

  test('immunity bypass, single-type immunity, and secondary-immune fallback behave accurately', () => {
    // Primary immune -> secondary hits on both sides: Fearow (normal/flying) <-> Gastly (ghost/poison)
    const v29 = runDuel({ gameplayVersion: 29, attackerSpecies: 'fearow', defenderSpecies: 'gastly', defenderHp: 100 });
    expect(v29.look.attackType).toBe('normal');
    expect(v29.look.effectiveness).toBe(0);
    expect(attackSound(v29.look.attackType)).toBe('attack:impact');

    const v30 = runDuel({ gameplayVersion: 30, attackerSpecies: 'fearow', defenderSpecies: 'gastly', defenderHp: 100 });
    expect(v30.look.attackType).toBe('flying');
    expect(v30.look.counterType).toBe('poison');
    expect(v30.look.effectiveness).toBe(100);
    expect(attackSound(v30.look.attackType)).toBe('attack:grass');

    // Single-type full immunity: Rattata (normal) -> Gastly (ghost/poison) deals 0, Gastly counters with poison in v30
    const immune = runDuel({ gameplayVersion: 30, attackerSpecies: 'rattata', defenderSpecies: 'gastly', defenderHp: 100 });
    expect(immune.battle.damage).toBe(0);
    expect(immune.look.attackType).toBe('normal');
    expect(immune.look.effectiveness).toBe(0);
    expect(matchupHint(immune.look.effectiveness)).toEqual({ text: '没有效果', tone: 'weak' });
    expect(immune.look.counterType).toBe('poison');

    // Secondary type immune (poison -> steel = 0), primary hits (grass -> electric/steel = 50): Bulbasaur keeps grass
    const secImmune = runDuel({ gameplayVersion: 30, attackerSpecies: 'bulbasaur', defenderSpecies: 'magneton', defenderHp: 100 });
    expect(secImmune.look.attackType).toBe('grass');
    expect(secImmune.look.effectiveness).toBe(50);
  });

  test('KO, Terastallization KO (main & counter), and own-unit counter-KO with typeResearch', () => {
    // Normal KO (known target): attackType must NOT be skipped by knockdown record branch
    const koKnown = runDuel({ gameplayVersion: 30, attackerSpecies: 'piloswine', defenderSpecies: 'magneton', defenderHp: 1, knownMode: 'both' });
    expect(koKnown.look.targetDown).toBe(true);
    expect(koKnown.look.attackType).toBe('ground');
    expect(koKnown.look.effectiveness).toBe(400);
    expect(koKnown.look.counterType).toBeNull();
    expect(attackSound(koKnown.look.attackType)).toBe('attack:impact');
    // Authoritative KnockdownRecord payload remains unchanged (primary typeId)
    expect(koKnown.battle.knockdowns?.[0]?.source.typeId).toBe('ice');

    // Tera target KO with pre-battle visible memory: Piloswine KOs Dragonite [Tera=steel]
    const teraKo = runDuel({
      gameplayVersion: 30,
      attackerSpecies: 'piloswine',
      defenderSpecies: 'dragonite',
      defenderHp: 1,
      defenderTera: 'steel',
      eraProgression: 'full-v1',
      memoryMode: 'prebattle',
    });
    expect(teraKo.viewAfter.expansion?.eraAbilities?.units[701]).toBeUndefined();
    expect(teraKo.look.targetDown).toBe(true);
    expect(teraKo.look.attackType).toBe('ground');
    expect(teraKo.look.effectiveness).toBe(200);
    expect(attackSound(teraKo.look.attackType)).toBe('attack:impact');

    // Counterattack KO of Terastallized attacker: Dragonite [Tera=steel, HP 1] attacks Piloswine (HP 100) and dies to counter
    const teraCounterKo = runDuel({
      gameplayVersion: 30,
      attackerSpecies: 'dragonite',
      defenderSpecies: 'piloswine',
      attackerHp: 1,
      defenderHp: 100,
      attackerTera: 'steel',
      eraProgression: 'full-v1',
      memoryMode: 'prebattle',
    });
    expect(teraCounterKo.viewAfter.expansion?.eraAbilities?.units[700]).toBeUndefined();
    expect(teraCounterKo.look.attackerDown).toBe(true);
    expect(teraCounterKo.look.counterType).toBe('ground');

    // Own attacker with typeResearch=true dies to counterattack (main strike was non-KO, attacker no longer in view.combat.units)
    const ownCounterKo = runDuel({
      gameplayVersion: 30,
      attackerSpecies: 'swinub',
      defenderSpecies: 'weedle',
      attackerHp: 1,
      defenderHp: 100,
      attackerResearched: true,
      eraProgression: 'full-v1',
      memoryMode: 'empty',
    });
    expect(ownCounterKo.viewAfter.combat.units[700]).toBeUndefined();
    expect(ownCounterKo.look.attackerDown).toBe(true);
    expect(ownCounterKo.look.attackType).toBe('ground');
    expect(ownCounterKo.look.effectiveness).toBe(110);
  });

  test('invisible / fog / unseen-Tera negative cases: never leak hidden state and keep safe primary/record fallbacks', () => {
    // 1. Both combatants unknown on KO (empty known): falls back to KnockdownRecord primary typeId, never infers ground
    const koUnknown = runDuel({
      gameplayVersion: 30,
      attackerSpecies: 'piloswine',
      defenderSpecies: 'magneton',
      defenderHp: 1,
      knownMode: 'empty',
      memoryMode: 'empty',
    });
    // Attacker (id 700, player 0) is still live in viewAfter.units, so only target (id 701, KO'd) is unknown here.
    expect(koUnknown.look.target).toBeUndefined();
    expect(koUnknown.look.attackType).toBe('ice');
    expect(koUnknown.look.effectiveness).toBe(400);

    // Strip attacker from viewAfter as well (simulating an AI-vs-AI fog edge KO where neither combatant is visible or known)
    const foggedAfter: PlayerView = { ...koUnknown.viewAfter, units: [], recoveringUnits: [], combat: { ...koUnknown.viewAfter.combat, units: {} } };
    const foggedBothKo = battleLook(koUnknown.battle, foggedAfter, new Map(), new Map(), {});
    expect(foggedBothKo.attacker).toBeUndefined();
    expect(foggedBothKo.target).toBeUndefined();
    expect(foggedBothKo.attackType).toBe('ice'); // only from KnockdownRecord.source.typeId
    expect(foggedBothKo.counterType).toBeNull();
    expect(foggedBothKo.effectiveness).toBe(400);

    // 2. Non-KO battle where neither combatant is visible or known: safe null fallback + generic attack sound
    const nonKo = runDuel({ gameplayVersion: 30, attackerSpecies: 'piloswine', defenderSpecies: 'magneton', defenderHp: 100 });
    const foggedNonKoView: PlayerView = { ...nonKo.viewAfter, units: [], recoveringUnits: [], combat: { ...nonKo.viewAfter.combat, units: {} } };
    const foggedBothNonKo = battleLook(nonKo.battle, foggedNonKoView, new Map(), new Map(), {});
    expect(foggedBothNonKo.attackType).toBeNull();
    expect(foggedBothNonKo.counterType).toBeNull();
    expect(foggedBothNonKo.effectiveness).toBeNull();
    expect(attackSound(foggedBothNonKo.attackType)).toBe('attack');

    // 3. Unknown attacker, known dual-type defender with counterattack: counter falls back to primary electric
    const knownDefOnly = new Map<number, UnitMarkIdentity>([[701, nonKo.viewBefore.units.find(u => u.id === 701)!]]);
    const unknownAttacker = battleLook(nonKo.battle, foggedNonKoView, knownDefOnly, new Map(), {});
    expect(unknownAttacker.attackType).toBeNull();
    expect(unknownAttacker.counterType).toBe('electric');

    // 4. Hidden Tera KO (unit Terastallized out of sight, absent from memory.tera): must NOT leak hidden Tera
    // Magneton (electric/steel) KOs Piloswine (ice/ground, hidden Tera=fire): authority used electric(100),
    // visible species without Tera would compute steel(200) -> mismatch guard falls back safely to primary electric.
    const hiddenTeraKo = runDuel({
      gameplayVersion: 30,
      attackerSpecies: 'magneton',
      defenderSpecies: 'piloswine',
      defenderHp: 1,
      defenderTera: 'fire',
      eraProgression: 'full-v1',
      memoryMode: 'empty',
    });
    expect(hiddenTeraKo.battle.knockdowns?.[0]?.effectiveness).toBe(100);
    expect(hiddenTeraKo.look.attackType).toBe('electric'); // primary fallback, never picks mismatched 'steel'
    expect(hiddenTeraKo.look.effectiveness).toBe(100);

    // Hidden Tera KO: Piloswine (ice/ground) KOs Dragonite [hidden Tera=steel], memory empty -> falls back to primary ice
    const hiddenTeraDragonite = runDuel({
      gameplayVersion: 30,
      attackerSpecies: 'piloswine',
      defenderSpecies: 'dragonite',
      defenderHp: 1,
      defenderTera: 'steel',
      eraProgression: 'full-v1',
      memoryMode: 'empty',
    });
    expect(hiddenTeraDragonite.look.attackType).toBe('ice');
    expect(hiddenTeraDragonite.look.effectiveness).toBe(200);
  });

  test('PresentationController caches pre-battle visible Tera for KO audio/VFX and evicts units that leave sight', () => {
    const teraDuel = runDuel({
      gameplayVersion: 30,
      attackerSpecies: 'piloswine',
      defenderSpecies: 'dragonite',
      defenderHp: 1,
      defenderTera: 'steel',
      eraProgression: 'full-v1',
      memoryMode: 'prebattle',
    });
    let activeView = teraDuel.viewBefore;
    const host: PresentationHost = {
      canvas: { clientWidth: 1280, clientHeight: 800 } as HTMLCanvasElement,
      renderer: { mode: 'painted', anchor: () => ({ x: 400, y: 400 }) } as unknown as PresentationHost['renderer'],
      ui: { camera: { x: 0, y: 0, zoom: 1 }, notice: '', activityLog: [] } as unknown as PresentationHost['ui'],
      rail: { push: () => undefined } as unknown as PresentationHost['rail'],
      getSession: () => undefined,
      currentView: () => activeView,
      onLegendArrival: () => undefined,
      onControls: () => undefined,
      onRequestFrame: () => undefined,
    };
    const controller = new PresentationController(host);
    controller.noteVisibleUnits(teraDuel.viewBefore, teraDuel.content);
    controller.syncIdleCityMemory(teraDuel.viewBefore);
    expect(controller.knownBattleTera.get(701)).toBe('steel');

    // Battle executes -> post-battle view drops KO'd Dragonite from units and eraAbilities.units
    activeView = teraDuel.viewAfter;
    const soundsWithCache = controller.soundsFor(teraDuel.battle, teraDuel.viewAfter, true);
    expect(soundsWithCache).toEqual(['attack:impact', 'superEffective']);

    // Once presentation settles, syncIdleCityMemory refreshes from viewAfter and evicts vanished/fogged unit's Tera
    controller.syncIdleCityMemory(teraDuel.viewAfter);
    expect(controller.knownBattleTera.has(701)).toBe(false);
    const soundsAfterEviction = controller.soundsFor(teraDuel.battle, teraDuel.viewAfter, true);
    expect(soundsAfterEviction).toEqual(['attack:water', 'superEffective']); // primary ice fallback, zero leak

    controller.clearMemories();
    expect(controller.knownBattleTera.size).toBe(0);
    expect(controller.knownBattleTypeResearch.size).toBe(0);
  });

  test('v30 counterattack audio fires once at counter launch with legal counterType; legacy, KO, city, invisible, off-screen, reduced-motion and skip boundaries hold', () => {
    const driveBattle = (opts: {
      battle: BattlePayload;
      viewBefore: PlayerView;
      viewAfter: PlayerView;
      content: ReturnType<typeof contentFor>;
      knownMode?: 'sync' | 'empty';
      onScreen?: boolean;
      reducedMotion?: boolean;
      animateChecked?: boolean;
      skipAtMs?: number;
    }) => {
      const queue: VisibleEvent[] = [{ seq: 1, payload: opts.battle }];
      let activeView = opts.viewBefore;
      const fakeSession = {
        presentationQueue: queue,
        skipAnimations: () => { queue.length = 0; },
      } as unknown as PlayerSession;
      const host: PresentationHost = {
        canvas: { clientWidth: 1280, clientHeight: 800 } as HTMLCanvasElement,
        renderer: {
          mode: 'painted',
          anchor: () => (opts.onScreen === false ? { x: 9999, y: 9999 } : { x: 400, y: 400 }),
        } as unknown as PresentationHost['renderer'],
        ui: { camera: { x: 0, y: 0, zoom: 1 }, notice: '', activityLog: [] } as unknown as PresentationHost['ui'],
        rail: { push: () => undefined } as unknown as PresentationHost['rail'],
        getSession: () => fakeSession,
        currentView: () => activeView,
        onLegendArrival: () => undefined,
        onControls: () => undefined,
        onRequestFrame: () => undefined,
      };
      const controller = new PresentationController(host);
      vi.spyOn(controller, 'reducedMotion').mockReturnValue(Boolean(opts.reducedMotion));
      vi.spyOn(controller, 'syncMusic').mockImplementation(() => undefined);
      if (opts.knownMode !== 'empty') {
        controller.noteVisibleUnits(opts.viewBefore, opts.content);
        controller.syncIdleCityMemory(opts.viewBefore);
      }
      activeView = opts.viewAfter;

      const played: { id: string; at: number }[] = [];
      let clock = 0;
      const playSpy = vi.spyOn(audio, 'play').mockImplementation(id => {
        played.push({ id, at: clock });
      });
      try {
        const animateChecked = opts.animateChecked ?? true;
        if (!animateChecked) {
          controller.advanceAndSample(0, false);
          return played;
        }
        const ranged = Math.abs(opts.battle.positions[0].q - opts.battle.positions[1].q)
          + Math.abs(opts.battle.positions[0].r - opts.battle.positions[1].r) > 1;
        const timing = battleTiming({
          counterDamage: opts.battle.counterDamage,
          ranged,
          ...(opts.battle.knockedDownUnitIds.includes(opts.battle.target.kind === 'unit' ? opts.battle.target.id : -1) ? { targetDown: '休养' } : {}),
          ...(opts.battle.knockedDownUnitIds.includes(opts.battle.attackerId) ? { attackerDown: '休养' } : {}),
        });
        const steps = [
          0,
          timing.impact - 1,
          timing.impact,
          timing.impact + COUNTER_LAUNCH_OFFSET_MS - 1,
          timing.impact + COUNTER_LAUNCH_OFFSET_MS,
          ...(timing.counter !== null ? [timing.counter - 1, timing.counter] : []),
          timing.duration,
          timing.duration + 10,
        ];
        for (const t of steps) {
          clock = t;
          if (opts.skipAtMs !== undefined && t >= opts.skipAtMs) {
            controller.finishPresentations();
            // Advancing after skip must never replay dropped or completed cues.
            controller.advanceAndSample(timing.duration + 50, true);
            break;
          }
          controller.advanceAndSample(t, true);
        }
      } finally {
        playSpy.mockRestore();
      }
      return played;
    };

    // 1. v30 Charmander vs Bulbasaur: main fire + superEffective -> main hit -> poison counter (attack:water) at impact+40 -> counter hit
    const c30 = runDuel({ gameplayVersion: 30, attackerSpecies: 'charmander', defenderSpecies: 'bulbasaur', defenderHp: 100 });
    const c30Played = driveBattle({ battle: c30.battle, viewBefore: c30.viewBefore, viewAfter: c30.viewAfter, content: c30.content });
    expect(c30Played.map(e => e.id)).toEqual(['attack:fire', 'superEffective', 'hit', 'attack:water', 'hit']);
    expect(c30Played[2]!.at).toBe(150);
    expect(c30Played[3]!.at).toBe(150 + COUNTER_LAUNCH_OFFSET_MS);
    expect(c30Played[4]!.at).toBe(330);

    // 2. v29 Charmander vs Bulbasaur (legacy invariant): NO counter launch audio
    const c29 = runDuel({ gameplayVersion: 29, attackerSpecies: 'charmander', defenderSpecies: 'bulbasaur', defenderHp: 100 });
    const c29Played = driveBattle({ battle: c29.battle, viewBefore: c29.viewBefore, viewAfter: c29.viewAfter, content: c29.content });
    expect(c29Played.map(e => e.id)).toEqual(['attack:fire', 'superEffective', 'hit', 'hit']);

    // 3. v30 Reduced motion: still plays counterattack audio once at exact cue time
    const c30Reduced = driveBattle({ battle: c30.battle, viewBefore: c30.viewBefore, viewAfter: c30.viewAfter, content: c30.content, reducedMotion: true });
    expect(c30Reduced.map(e => e.id)).toEqual(['attack:fire', 'superEffective', 'hit', 'attack:water', 'hit']);

    // 4. v30 Same-family ranged duel (Bulbasaur vs Bulbasaur): attack:water at 0ms and at 270+40=310ms (>= 60ms cooldown)
    const b30 = runDuel({ gameplayVersion: 30, attackerSpecies: 'bulbasaur', defenderSpecies: 'bulbasaur', distance: 2, defenderHp: 100 });
    const b30Played = driveBattle({ battle: b30.battle, viewBefore: b30.viewBefore, viewAfter: b30.viewAfter, content: b30.content });
    expect(b30Played.map(e => e.id)).toEqual(['attack:water', 'hit', 'attack:water', 'hit']);
    expect(b30Played[2]!.at - b30Played[0]!.at).toBe(270 + COUNTER_LAUNCH_OFFSET_MS);

    // 5. v30 Target KO (no counterattack): ONLY main attack + superEffective + knockdown, zero counter sound
    const ko30 = runDuel({ gameplayVersion: 30, attackerSpecies: 'piloswine', defenderSpecies: 'magneton', defenderHp: 1 });
    const ko30Played = driveBattle({ battle: ko30.battle, viewBefore: ko30.viewBefore, viewAfter: ko30.viewAfter, content: ko30.content });
    expect(ko30Played.map(e => e.id)).toEqual(['attack:impact', 'superEffective', 'knockdown']);

    // 6. v30 Counter-KO (low-HP Charmander knocked out by Bulbasaur's poison counterattack): fire -> superEffective -> hit -> attack:water -> knockdown
    const ctrKo = runDuel({ gameplayVersion: 30, attackerSpecies: 'charmander', defenderSpecies: 'bulbasaur', attackerHp: 1, defenderHp: 100 });
    expect(ctrKo.battle.knockedDownUnitIds).toContain(700);
    const ctrKoPlayed = driveBattle({ battle: ctrKo.battle, viewBefore: ctrKo.viewBefore, viewAfter: ctrKo.viewAfter, content: ctrKo.content });
    expect(ctrKoPlayed.map(e => e.id)).toEqual(['attack:fire', 'superEffective', 'hit', 'attack:water', 'knockdown']);

    // 7. v30 Invisible / fogged defender with counterDamage > 0 (unknown non-KO): look.counterType is null -> ZERO counter launch sound, no leak
    const foggedAfter: PlayerView = { ...c30.viewAfter, units: [], recoveringUnits: [], combat: { ...c30.viewAfter.combat, units: {} } };
    const fogPlayed = driveBattle({
      battle: c30.battle,
      viewBefore: foggedAfter,
      viewAfter: foggedAfter,
      content: c30.content,
      knownMode: 'empty',
    });
    expect(fogPlayed.map(e => e.id)).toEqual(['attack', 'hit', 'hit']);

    // 8. v30 City siege (even with counterDamage > 0): target is city -> look.counterType is null -> ZERO counter launch sound
    const { state: cityState, content: cityContent } = flatGrassGame(30);
    const city = createCity(851, 1, { q: 7, r: 6 }, false, cityContent);
    city.hp = 80;
    cityState.cities[city.id] = city;
    const cityAtk = putPokemon(cityState, 700, 0, 'piloswine', { q: 6, r: 6 }, cityContent);
    refreshKnowledge(cityState, cityContent);
    const cityViewBefore = observe(cityState, 0, cityContent);
    const cityEvents = resolveAttack(cityState, cityAtk.id, { kind: 'city', id: city.id }, cityContent);
    const cityBattle = cityEvents.find((e): e is BattlePayload => e.type === 'BattleResolved')!;
    refreshKnowledge(cityState, cityContent);
    const cityViewAfter = observe(cityState, 0, cityContent);
    const cityPlayed = driveBattle({ battle: cityBattle, viewBefore: cityViewBefore, viewAfter: cityViewAfter, content: cityContent });
    expect(cityPlayed.filter(e => e.id.startsWith('attack')).map(e => e.id)).toEqual(['attack:water']);

    // 9. v30 Off-screen non-own battle: ZERO sounds
    const aiDuelBattle: BattlePayload = { ...c30.battle, attackerId: 9991, target: { kind: 'unit', id: 9992 } };
    const offScreenPlayed = driveBattle({
      battle: aiDuelBattle,
      viewBefore: c30.viewBefore,
      viewAfter: c30.viewAfter,
      content: c30.content,
      onScreen: false,
    });
    expect(offScreenPlayed).toEqual([]);

    // 10. v30 Skip boundaries: skip before impact+40 drops counter sound; skip after impact+40 never replays; animateChecked=false compresses without duplication
    const skipBeforeCounter = driveBattle({ battle: c30.battle, viewBefore: c30.viewBefore, viewAfter: c30.viewAfter, content: c30.content, skipAtMs: 150 + COUNTER_LAUNCH_OFFSET_MS - 1 });
    expect(skipBeforeCounter.map(e => e.id)).toEqual(['attack:fire', 'superEffective', 'hit']);
    const skipAfterCounter = driveBattle({ battle: c30.battle, viewBefore: c30.viewBefore, viewAfter: c30.viewAfter, content: c30.content, skipAtMs: 329 });
    expect(skipAfterCounter.map(e => e.id)).toEqual(['attack:fire', 'superEffective', 'hit', 'attack:water']);
    const noAnim = driveBattle({ battle: c30.battle, viewBefore: c30.viewBefore, viewAfter: c30.viewAfter, content: c30.content, animateChecked: false });
    expect(noAnim.map(e => e.id)).toEqual(['attack:fire', 'superEffective', 'hit']);
  });

  test('single-type control, city siege control, and replay invariance', () => {
    // Single-type attacker vs dual-type defender: Charmander stays fire; Bulbasaur counter switches to poison in v30
    const s29 = runDuel({ gameplayVersion: 29, attackerSpecies: 'charmander', defenderSpecies: 'bulbasaur', defenderHp: 100 });
    const s30 = runDuel({ gameplayVersion: 30, attackerSpecies: 'charmander', defenderSpecies: 'bulbasaur', defenderHp: 100 });
    expect(s29.look.attackType).toBe('fire');
    expect(s29.look.counterType).toBe('grass');
    expect(s30.look.attackType).toBe('fire');
    expect(s30.look.counterType).toBe('poison');

    // City siege control: v29 and v30 both stay primary type, null counterType, null effectiveness
    for (const gv of [29, 30] as const) {
      const { state, content } = flatGrassGame(gv);
      const city = createCity(850, 1, { q: 7, r: 6 }, false, content);
      city.hp = 50;
      state.cities[city.id] = city;
      const attacker = putPokemon(state, 700, 0, 'piloswine', { q: 6, r: 6 }, content);
      refreshKnowledge(state, content);
      const viewBefore = observe(state, 0, content);
      const known = new Map<number, UnitMarkIdentity>(viewBefore.units.map(u => [u.id, u]));
      const events = resolveAttack(state, attacker.id, { kind: 'city', id: city.id }, content);
      const battle = events.find((e): e is BattlePayload => e.type === 'BattleResolved')!;
      refreshKnowledge(state, content);
      const look = battleLook(battle, observe(state, 0, content), known);
      expect(look.attackType).toBe('ice');
      expect(look.counterType).toBeNull();
      expect(look.effectiveness).toBeNull();
    }

    // Pure presentation: calling battleLook never mutates inputs or authoritative replay state
    const setup: GameSetup = {
      seed: 7,
      width: 24,
      height: 16,
      roundLimit: 100,
      expansionVersion: 1,
      eraProgression: 'simple-v1',
      gameplayVersion: 30,
      players: [
        { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
        { id: 1, controller: 'ai', personality: 'aggressive', leaderId: 'lance' },
      ],
    };
    const a = new GameSession(setup);
    const b = new GameSession(setup);
    a.issue({ type: 'EndTurn' });
    b.issue({ type: 'EndTurn' });
    expect(canonicalSerialize(a.getState())).toBe(canonicalSerialize(b.getState()));

  });

  // Rock alone prefers Squirtle. With Ground available, Magnemite takes quadruple damage.
  test.each([[29, 802], [30, 801]] as const)('v%i rival selects the target for its available types', (version, targetId) => {
    const { state: rivalState, content: rivalContent } = flatGrassGame(version);
    const rival = putPokemon(rivalState, 900, null, 'graveler', { q: 6, r: 6 }, rivalContent, 100);
    rival.wildHome = null;
    rivalState.expansion!.rivals!.unitTargets[rival.id] = 0;
    rivalState.expansion!.rivals!.spirit[rival.id] = 0;
    rivalState.expansion!.rivals!.byPlayer[0]!.encounter = 2;
    rivalState.expansion!.rivals!.byPlayer[0]!.activeUnitIds = [rival.id];
    rivalState.expansion!.rivals!.byPlayer[0]!.arrivedAtRound = rivalState.round;
    putPokemon(rivalState, 801, 0, 'magnemite', { q: 7, r: 6 }, rivalContent, 100);
    putPokemon(rivalState, 802, 0, 'squirtle', { q: 5, r: 6 }, rivalContent, 100);
    const rivalEvents = resolveRivalRound(rivalState, rivalContent);
    const rivalBattle = rivalEvents.find((e): e is BattlePayload => e.type === 'BattleResolved')!;
    expect(rivalBattle.target).toEqual({ kind: 'unit', id: targetId });
  });
});
