import { describe, expect, test } from 'vitest';
import { planNext } from '../../src/ai/plan.ts';
import { RULE_QUERIES } from '../../src/ai/query.ts';
import { deserializeSave, serializeSave } from '../../src/app/save.ts';
import type { CommandLog } from '../../src/app/session.ts';
import { ChronicleLog } from '../../src/browser/chronicle.ts';
import { cityBannerName, cityName } from '../../src/browser/city-names.ts';
import { FALLBACK_CITY_NAMES, LEADER_CITY_NAMES, NEUTRAL_CITY_NAMES, defaultCityName, neutralCityName } from '../../src/content/city-names.ts';
import { LEADER_IDS } from '../../src/content/leaders.ts';
import { GAME_CONTENT, contentFor } from '../../src/content/units.ts';
import { createGame } from '../../src/core/game.ts';
import type { Command, GameSetup, VisibleEvent } from '../../src/core/model.ts';
import { step } from '../../src/core/step.ts';
import { gameVersions } from '../../src/core/versions.ts';
import { observe, projectEvents } from '../../src/core/vision.ts';

const trioSetup = (ai = false): GameSetup => ({
  seed: 31415,
  width: 30,
  height: 20,
  expansionVersion: 1,
  ...(!ai ? { multiplayer: true as const } : {}),
  eraProgression: 'simple-v1',
  gameplayVersion: 30 as const,
  players: [
    { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
    { id: 1, controller: ai ? 'ai' : 'human', starterId: 'charmander', leaderId: 'lance' },
    { id: 2, controller: ai ? 'ai' : 'human', starterId: 'squirtle', leaderId: 'misty' },
  ],
});

describe('phase 3 city names (G1)', () => {
  test('all 9 leaders have at least 20 unique original city names, and overflow adds clean directional/new prefixes', () => {
    for (const leaderId of LEADER_IDS) {
      const names = LEADER_CITY_NAMES[leaderId];
      expect(names.length).toBeGreaterThanOrEqual(20);
      expect(new Set(names).size).toBe(names.length);
      for (const name of names) {
        expect(name.trim().length).toBeGreaterThanOrEqual(2);
        expect(name).not.toMatch(/城市 \d+/);
      }
      expect(defaultCityName(leaderId, 0)).toBe(names[0]);
      expect(defaultCityName(leaderId, 19)).toBe(names[19]);
      const overflow0 = defaultCityName(leaderId, names.length);
      const overflow1 = defaultCityName(leaderId, names.length * 2);
      expect(overflow0).toContain(names[0]);
      expect(overflow0).not.toBe(names[0]);
      expect(overflow1).not.toBe(overflow0);
    }
    expect(FALLBACK_CITY_NAMES.length).toBeGreaterThanOrEqual(20);
    expect(NEUTRAL_CITY_NAMES.length).toBeGreaterThanOrEqual(10);
    expect(neutralCityName(7)).toBeTruthy();
  });

  test('client names capitals deterministically without mutating state', () => {
    const game = createGame(trioSetup(), GAME_CONTENT);
    const hq = game.players[0].headquartersCityId;
    const view0 = observe(game, 0);
    expect(cityName(view0, hq)).toBe(LEADER_CITY_NAMES.oak[0]);
    expect(cityBannerName(view0, hq, 0)).toBe(LEADER_CITY_NAMES.oak[0]);
  });

});

describe('phase 3 illustrated chronicle (G4)', () => {
  test('tracks founding, first contact, first battle, wonder, era advance, city lost and recaptured read-only', () => {
    const state = createGame(trioSetup(), GAME_CONTENT);
    const view0 = observe(state, 0);
    const log = new ChronicleLog();
    log.reset(view0);
    // Initial capital entry seeded
    expect(log.entries().map(e => e.kind)).toEqual(['cityFounded']);

    const hq = view0.economy.player.headquartersCityId;
    const ownUnit = view0.units.find(u => u.ownerId === 0)!;
    // Simulate a transition with first contact, first battle, wonder, era advance
    const afterView = structuredClone(view0);
    afterView.round = 35;
    afterView.cities.push({ id: 99, ownerId: 1, position: { q: 1, r: 1 }, headquartersOf: 1 });
    const syntheticEvents: VisibleEvent[] = [
      { seq: 1, payload: { type: 'CityFounded', playerId: 0, cityId: 50, unitId: ownUnit.id, position: { q: 2, r: 2 } } },
      { seq: 2, payload: { type: 'BattleResolved', attackerId: ownUnit.id, target: { kind: 'unit', id: 999 }, positions: [], damage: 22, counterDamage: 5, capturedCity: false, knockedDownUnitIds: [] } },
      { seq: 3, payload: { type: 'LegendWonderCompleted', playerId: 0, legendId: 'hooh', public: true } },
      { seq: 5, payload: { type: 'EraAgeBegan', playerId: 0, eraIndex: 1, age: 'golden', previousScore: 20, previousRounds: 34, dedicationPicks: 1 } },
    ];
    log.observe(view0, afterView, syntheticEvents, { live: true });
    expect(log.hasEraReview()).toBe(true);

    // City lost then recaptured
    const lostView = structuredClone(afterView);
    lostView.economy.cities = [];
    log.observe(afterView, lostView, [
      { seq: 6, payload: { type: 'BattleResolved', attackerId: 888, target: { kind: 'city', id: hq }, positions: [], damage: 50, counterDamage: 0, capturedCity: true, knockedDownUnitIds: [] } },
    ]);
    const recapturedView = structuredClone(afterView);
    log.observe(lostView, recapturedView, [
      { seq: 7, payload: { type: 'BattleResolved', attackerId: ownUnit.id, target: { kind: 'city', id: hq }, positions: [], damage: 50, counterDamage: 0, capturedCity: true, knockedDownUnitIds: [] } },
    ]);

    const kinds = new Set(log.entries().map(e => e.kind));
    expect(kinds).toEqual(new Set([
      'cityFounded', 'firstContact', 'firstBattle', 'wonder', 'eraAdvance', 'cityLost', 'cityRecaptured',
    ]));
    expect(log.timelineMarkup()).toContain('data:image/');
  });

  test('C1: rebuildFromLog restores exact chronicle entries and metCivs after save/load of a mid-game save', () => {
    const setup: GameSetup = {
      seed: 7, width: 24, height: 16, roundLimit: 100, expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion: 30,
      players: [
        { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
        { id: 1, controller: 'ai', personality: 'expansion', leaderId: 'lance' },
        { id: 2, controller: 'ai', personality: 'aggressive', leaderId: 'steven' },
        { id: 3, controller: 'ai', personality: 'conservative', leaderId: 'misty' },
      ],
    };
    const content = contentFor(setup);
    let state = createGame(setup, content);
    const commands: Command[] = [];
    const liveChronicle = new ChronicleLog();
    let batchStart = observe(state, 0, content);
    liveChronicle.reset(batchStart);
    let batchEvents: VisibleEvent[] = [];

    while (!state.outcome && !(state.round >= 35 && state.activePlayerId === 0)) {
      const actor = state.activePlayerId;
      const actorView = observe(state, actor, content);
      let command = planNext(actorView, { ...RULE_QUERIES, content }, []);
      let result = step(state, command, content);
      if (!result.ok) {
        command = { actorId: actor, expectedSeq: state.commandSeq, action: { type: 'EndTurn' } };
        result = step(state, command, content);
      }
      if (!result.ok) throw new Error(result.reason);
      const prev = state;
      state = result.state;
      commands.push(command);
      const projected = projectEvents(prev, state, result.events, 0, content);
      if (projected.length) batchEvents.push(...projected);
      const isHumanAction = command.actorId === 0 && command.action.type !== 'EndTurn';
      const returnedToHuman = state.activePlayerId === 0 && prev.activePlayerId !== 0;
      if (isHumanAction || returnedToHuman) {
        const afterView = observe(state, 0, content);
        liveChronicle.observe(batchStart, afterView, batchEvents, { live: false });
        batchStart = afterView;
        batchEvents = [];
      }
    }

    expect(liveChronicle.entries().length).toBeGreaterThanOrEqual(2);
    const commandLog: CommandLog = {
      version: 1, ...gameVersions(), contentVersion: state.contentVersion, setup: state.setup, commands,
    };
    const saveText = serializeSave(state, commandLog);
    const loaded = deserializeSave(saveText, content);
    const rebuilt = new ChronicleLog();
    const { metCivs } = rebuilt.rebuildFromLog(loaded.log, loaded.state.commandSeq, content);

    expect(rebuilt.entries()).toEqual(liveChronicle.entries());
    expect([...metCivs].sort()).toEqual([...liveChronicle.metCivIds()].sort());
    expect(rebuilt.hasEraReview()).toBe(false);
  }, 60_000);

});
