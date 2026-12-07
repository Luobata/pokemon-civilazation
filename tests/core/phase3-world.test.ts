// docs/design/art-gameplay-next.md phase 3 (G1, G3, G4): city names, v28 city renaming,
// leader agendas, diplomacy meeting dialogue/moods, and read-only illustrated chronicle.
import { describe, expect, test } from 'vitest';
import { planNext } from '../../src/ai/plan.ts';
import { RULE_QUERIES } from '../../src/ai/query.ts';
import { deserializeSave, serializeSave } from '../../src/app/save.ts';
import { replay } from '../../src/app/session.ts';
import type { CommandLog } from '../../src/app/session.ts';
import { ChronicleLog } from '../../src/browser/chronicle.ts';
import { cityBannerName, cityName } from '../../src/browser/city-names.ts';
import { DiplomacySceneController, detectDiplomacyMeetings, knownDiplomacyCivIds, visibleForeignCivIds } from '../../src/browser/diplomacy-scene.ts';
import { CITY_NAME_MAX_LENGTH, FALLBACK_CITY_NAMES, LEADER_CITY_NAMES, NEUTRAL_CITY_NAMES, defaultCityName, neutralCityName } from '../../src/content/city-names.ts';
import { DIPLOMACY_DIALOGUE, DIPLOMACY_OCCASIONS, diplomacyMood, pickDiplomacyLine } from '../../src/content/diplomacy-dialogue.ts';
import type { GameplayVersion } from '../../src/content/eras.ts';
import { AGENDA_RULES, LEADER_AGENDAS } from '../../src/content/leader-agendas.ts';
import { LEADER_IDS } from '../../src/content/leaders.ts';
import { GAME_CONTENT, contentFor } from '../../src/content/units.ts';
import { createGame } from '../../src/core/game.ts';
import { evaluateAgenda } from '../../src/core/leader-agendas.ts';
import type { Command, GameSetup, GameState, VisibleEvent } from '../../src/core/model.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { step } from '../../src/core/step.ts';
import { gameVersions } from '../../src/core/versions.ts';
import { observe, projectEvents } from '../../src/core/vision.ts';

const trioSetup = (gameplayVersion: GameplayVersion, ai = false): GameSetup => ({
  seed: 31415,
  width: 30,
  height: 20,
  expansionVersion: 1,
  ...(!ai ? { multiplayer: true as const } : {}),
  eraProgression: 'simple-v1',
  gameplayVersion,
  ...(gameplayVersion === 28 ? { disasters: 'off' as const } : {}),
  players: [
    { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
    { id: 1, controller: ai ? 'ai' : 'human', starterId: 'charmander', leaderId: 'lance' },
    { id: 2, controller: ai ? 'ai' : 'human', starterId: 'squirtle', leaderId: 'misty' },
  ],
});

const act = (state: GameState, action: Command['action']) =>
  step(state, { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action });
const ok = (state: GameState, action: Command['action']) => {
  const result = act(state, action);
  if (!result.ok) throw new Error(result.reason);
  return result;
};
const endRound = (state: GameState) => {
  let next = state;
  for (let k = 0; k < next.turnOrder.length; k++) next = ok(next, { type: 'EndTurn' }).state;
  return next;
};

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

  test('v27 has no cityNames state, rejects RenameCity, and client names capitals deterministically without mutating state', () => {
    const v27 = createGame(trioSetup(27), GAME_CONTENT);
    expect(v27.expansion?.cityNames).toBeUndefined();
    const hq = v27.players[0].headquartersCityId;
    expect(act(v27, { type: 'RenameCity', cityId: hq, name: '新星港' })).toEqual({ ok: false, reason: 'invalid-command' });
    const view0 = observe(v27, 0);
    expect(view0.expansion?.cityNames).toBeUndefined();
    expect(cityName(view0, hq)).toBe(LEADER_CITY_NAMES.oak[0]);
    expect(cityBannerName(view0, hq, 0)).toBe(LEADER_CITY_NAMES.oak[0]);
  });

  test('v28 RenameCity validates, is fog-safe, updates view/banner, and replays identically', () => {
    const setup = trioSetup(28);
    const start = createGame(setup);
    const hq0 = start.players[0].headquartersCityId;
    const hq1 = start.players[1].headquartersCityId;

    // Invalid inputs refused
    expect(act(start, { type: 'RenameCity', cityId: hq0, name: '   ' }).ok).toBe(false);
    expect(act(start, { type: 'RenameCity', cityId: hq0, name: '一二三四五六七八九十一二三四五六七' }).ok).toBe(false);
    expect(act(start, { type: 'RenameCity', cityId: hq1, name: '偷改敌城' }).ok).toBe(false);

    // Valid rename
    const renameAction: Command['action'] = { type: 'RenameCity', cityId: hq0, name: '  星林初城  ' };
    const cmd: Command = { actorId: 0, expectedSeq: start.commandSeq, action: renameAction };
    const result = step(start, cmd);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    const after = result.state;
    expect(after.expansion!.cityNames![hq0]).toBe('星林初城');
    expect(cityName(observe(after, 0), hq0)).toBe('星林初城');
    expect(cityBannerName(observe(after, 0), hq0, 0)).toBe('星林初城');
    expect('星林初城'.length).toBeLessThanOrEqual(CITY_NAME_MAX_LENGTH);

    // Fog safety: player 1 hasn't seen player 0's capital at round 1 → must NOT receive custom name
    const view1 = observe(after, 1);
    const p1SeesHq0 = view1.cities.some(c => c.id === hq0) || Object.hasOwn(view1.knowledge.lastKnownCities, hq0);
    if (!p1SeesHq0) expect(view1.expansion!.cityNames![hq0]).toBeUndefined();

    // Replay byte-identical
    const log: CommandLog = { version: 1, ...gameVersions(setup), contentVersion: start.contentVersion, setup: start.setup, commands: [cmd] };
    expect(canonicalSerialize(replay(log))).toBe(canonicalSerialize(after));
  });
});

describe('phase 3 leader agendas & diplomacy scenes (G3)', () => {
  test('all 9 leaders have public agendas that evaluate deterministically and nudge AI grievances at round 10 without touching RNG', () => {
    for (const leaderId of LEADER_IDS) {
      expect(LEADER_AGENDAS[leaderId].name.length).toBeGreaterThan(0);
      expect(LEADER_AGENDAS[leaderId].likes.length).toBeGreaterThan(0);
      expect(LEADER_AGENDAS[leaderId].dislikes.length).toBeGreaterThan(0);
    }

    let state = createGame(trioSetup(28, true), GAME_CONTENT);
    // Advance to round 10 without wars so we test periodic agenda resolution cleanly
    const rngBefore = state.rng;
    for (const leaderId of LEADER_IDS) {
      const res = evaluateAgenda(state, leaderId, 0, GAME_CONTENT);
      expect(['satisfied', 'neutral', 'violated']).toContain(res.standing);
      expect(res.reason.length).toBeGreaterThan(0);
    }
    expect(state.rng).toEqual(rngBefore);

    // Fog-safe view exposes agendas for living other leaders
    const view0 = observe(state, 0);
    expect(Object.keys(view0.expansion!.grievances!.agendas!).map(Number).sort()).toEqual([1, 2]);
    expect(view0.expansion!.grievances!.agendas![1].agendaId).toBe('lance');

    // Force player 1 to jenny (violated when player 0 is at war) and test round 10 grievance nudge
    state.players[1].leaderId = 'jenny';
    state.diplomacy.find(p => p.a === 0 && p.b === 1)!.status = 'war';
    state.round = AGENDA_RULES.startRound;
    state = endRound(state);
    const entry = state.expansion!.grievances!.ledger['1:0'];
    expect(entry?.sources.some(source => source.label.includes('议程'))).toBe(true);
  });

  test('all 9 leaders have at least 2 distinct original lines for every diplomacy occasion and 3 visual moods', () => {
    for (const leaderId of LEADER_IDS) {
      for (const occasion of DIPLOMACY_OCCASIONS) {
        const lines = DIPLOMACY_DIALOGUE[leaderId][occasion];
        expect(lines.length).toBeGreaterThanOrEqual(2);
        expect(new Set(lines).size).toBe(lines.length);
        for (const line of lines) expect(line.trim().length).toBeGreaterThan(8);
        expect(pickDiplomacyLine(leaderId, occasion, 42)).toBeTruthy();
      }
    }
    expect(diplomacyMood({ occasion: 'alliance', grievanceAgainstYou: 0, agendaStanding: 'satisfied' })).toBe('friendly');
    expect(diplomacyMood({ occasion: 'denounce', grievanceAgainstYou: 5, agendaStanding: 'neutral' })).toBe('cold');
    expect(diplomacyMood({ occasion: 'declareWar', grievanceAgainstYou: 0 })).toBe('angry');
    expect(diplomacyMood({ occasion: 'firstMeet', grievanceAgainstYou: 35 })).toBe('angry');
  });

  test('detectDiplomacyMeetings fires on v28 Denounced and stays silent on v27', () => {
    const v28 = createGame(trioSetup(28), GAME_CONTENT);
    const before28 = observe(v28, 0);
    const res = ok(v28, { type: 'Denounce', targetPlayerId: 1 });
    const after28 = observe(res.state, 0);
    const events: VisibleEvent[] = res.events.map(e => ({ seq: e.seq, payload: e.payload as VisibleEvent['payload'] }));
    const { meetings } = detectDiplomacyMeetings(before28, after28, events, new Set([1, 2]));
    expect(meetings).toHaveLength(1);
    expect(meetings[0].occasion).toBe('denounce');
    expect(meetings[0].otherId).toBe(1);

    const v27 = createGame(trioSetup(27), GAME_CONTENT);
    const view27 = observe(v27, 0);
    expect(detectDiplomacyMeetings(view27, view27, [], new Set()).meetings).toEqual([]);
  });
});

describe('phase 3 illustrated chronicle (G4)', () => {
  test('tracks founding, first contact, first battle, wonder, disaster, era advance, city lost and recaptured read-only', () => {
    const state = createGame(trioSetup(28), GAME_CONTENT);
    const view0 = observe(state, 0);
    const log = new ChronicleLog();
    log.reset(view0);
    // Initial capital entry seeded
    expect(log.entries().map(e => e.kind)).toEqual(['cityFounded']);

    const hq = view0.economy.player.headquartersCityId;
    const ownUnit = view0.units.find(u => u.ownerId === 0)!;
    // Simulate a transition with first contact, first battle, wonder, disaster, era advance
    const afterView = structuredClone(view0);
    afterView.round = 35;
    afterView.cities.push({ id: 99, ownerId: 1, position: { q: 1, r: 1 }, headquartersOf: 1 });
    const syntheticEvents: VisibleEvent[] = [
      { seq: 1, payload: { type: 'CityFounded', playerId: 0, cityId: 50, unitId: ownUnit.id, position: { q: 2, r: 2 } } },
      { seq: 2, payload: { type: 'BattleResolved', attackerId: ownUnit.id, target: { kind: 'unit', id: 999 }, positions: [], damage: 22, counterDamage: 5, capturedCity: false, knockedDownUnitIds: [] } },
      { seq: 3, payload: { type: 'LegendWonderCompleted', playerId: 0, legendId: 'hooh', public: true } },
      { seq: 4, payload: { type: 'DisasterStruck', id: 1, kind: 'eruption', center: { q: 3, r: 3 }, tiles: [10], damagedImprovements: 1, hurtUnitIds: [] } },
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
      'cityFounded', 'firstContact', 'firstBattle', 'wonder', 'disaster', 'eraAdvance', 'cityLost', 'cityRecaptured',
    ]));
    expect(log.timelineMarkup()).toContain('data:image/');
  });

  test('C1: rebuildFromLog restores exact chronicle entries and metCivs after save/load of a mid-game save', () => {
    const setup: GameSetup = {
      seed: 7, width: 24, height: 16, roundLimit: 100, expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion: 28, disasters: 'low',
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
      version: 1, ...gameVersions(setup), contentVersion: state.contentVersion, setup, commands,
    };
    const saveText = serializeSave(state, commandLog);
    const loaded = deserializeSave(saveText, content);
    const rebuilt = new ChronicleLog();
    const { metCivs } = rebuilt.rebuildFromLog(loaded.log, loaded.state.commandSeq, content);

    expect(rebuilt.entries()).toEqual(liveChronicle.entries());
    expect([...metCivs].sort()).toEqual([...liveChronicle.metCivIds()].sort());
    expect(rebuilt.hasEraReview()).toBe(false);
  }, 60_000);

  test('C1: DiplomacySceneController treats diplomacy-listed civs as known on loaded/mid-game saves without firing firstMeet', () => {
    const v28 = createGame(trioSetup(28), GAME_CONTENT);
    const round1View = observe(v28, 0);
    // On a fresh round-1 game, unseen neighbors are NOT pre-marked met so firstMeet can trigger normally.
    const unseenAtStart = knownDiplomacyCivIds(round1View).filter(id => !visibleForeignCivIds(round1View).includes(id));
    expect(unseenAtStart.length).toBeGreaterThan(0);
    const targetId = unseenAtStart[0]!;

    const freshCtrl = new DiplomacySceneController();
    freshCtrl.reset(round1View);
    expect(freshCtrl.metCivIds().has(targetId)).toBe(false);
    const afterSpot = structuredClone(round1View);
    afterSpot.cities.push({ id: 900, ownerId: targetId, position: { q: 1, r: 1 }, headquartersOf: targetId });
    const freshDetected = detectDiplomacyMeetings(round1View, afterSpot, [], freshCtrl.metCivIds());
    expect(freshDetected.meetings.some(m => m.otherId === targetId && m.occasion === 'firstMeet')).toBe(true);

    // On a loaded mid-game save (or explicit includeDiplomacyKnown), neighbors listed in diplomacy do NOT re-trigger firstMeet.
    const midGameView = structuredClone(round1View);
    midGameView.round = 60;
    midGameView.commandSeq = 500;
    const loadedCtrl = new DiplomacySceneController();
    loadedCtrl.reset(midGameView);
    expect(loadedCtrl.metCivIds().has(targetId)).toBe(true);
    const nextTurnView = structuredClone(midGameView);
    nextTurnView.round = 61;
    nextTurnView.cities.push({ id: 901, ownerId: targetId, position: { q: 1, r: 1 }, headquartersOf: targetId });
    const loadedDetected = detectDiplomacyMeetings(midGameView, nextTurnView, [], loadedCtrl.metCivIds());
    expect(loadedDetected.meetings.filter(m => m.occasion === 'firstMeet')).toEqual([]);
  });
});
