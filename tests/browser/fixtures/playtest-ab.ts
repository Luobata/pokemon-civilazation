// Playtest 2026-11 batches A and B: saves of real AI games (every seat, seat 0 included, is played by the shipped AI;
// nothing is patched, so the saves replay exactly). Each fixture stops at the first seat-0 turn that shows the moment.
import { contentFor, contentForView } from '../../../src/content/units.ts';
import { stoneEvolutionsFor } from '../../../src/content/roster.ts';
import { RULE_QUERIES } from '../../../src/ai/query.ts';
import { planNext } from '../../../src/ai/plan.ts';
import { rememberCityRejection } from '../../../src/ai/memory.ts';
import type { RejectedCitySite } from '../../../src/ai/memory.ts';
import { createGame } from '../../../src/core/game.ts';
import { evolutionOptions } from '../../../src/core/roster.ts';
import { hexDistance, hexToIndex } from '../../../src/core/hex.ts';
import { observe } from '../../../src/core/vision.ts';
import { step } from '../../../src/core/step.ts';
import { gameVersions } from '../../../src/core/versions.ts';
import { serializeSave } from '../../../src/app/save.ts';
import type { CommandLog } from '../../../src/app/session.ts';
import type { AiPersonality, Command, GameSetup, GameState, PlayerView } from '../../../src/core/model.ts';

type Options = { seed: number; personality: AiPersonality };
const setupFor = ({ seed, personality }: Options): GameSetup => ({ seed, width: 24, height: 16, roundLimit: 100, expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion: 30,
  players: [{ id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' }, ...[1, 2, 3].map(id => ({ id, controller: 'ai' as const, personality }))] });
export type PlaytestFixture = { state: GameState; save: string; id: number };

type SharedKey = 'builder' | 'stone' | 'league-eve' | 'capture';
type SharedCursor = { content: ReturnType<typeof contentFor>; state: GameState; commands: Command[]; memory: RejectedCitySite[]; round: number; done: boolean };
const SHARED_GAME: Options = { seed: 7, personality: 'aggressive' };
let sharedCursor: SharedCursor | null = null;
const cache: Record<string, PlaytestFixture> = {};

function play(options: Options, pick: (view: PlayerView) => number | undefined): PlaytestFixture | null {
  const setup = setupFor(options), content = contentFor(setup);
  let state = createGame(setup, content);
  const commands: Command[] = [], memory: RejectedCitySite[] = [];
  let round = 0;
  while (!state.outcome && state.round < 100) {
    const view = observe(state, state.activePlayerId, content);
    // Checked once per round, at the start of seat 0's turn (before its AI has moved).
    if (state.activePlayerId === 0 && state.round !== round) {
      round = state.round;
      const id = pick(view);
      if (id !== undefined) {
        const log: CommandLog = { version: 1, ...gameVersions(), contentVersion: state.contentVersion, setup: state.setup, commands };
        return { state, save: serializeSave(state, log), id };
      }
    }
    let command = planNext(view, { ...RULE_QUERIES, content }, memory);
    let result = step(state, command, content);
    if (!result.ok) {
      rememberCityRejection(memory, view, command, result.reason);
      command = { actorId: view.playerId, expectedSeq: view.commandSeq, action: { type: 'EndTurn' } };
      result = step(state, command, content);
    }
    if (!result.ok) throw new Error(`playtest fixture rejected ${command.action.type}: ${result.reason}`);
    state = result.state; commands.push(command);
  }
  return null;
}

const own = (view: PlayerView) => view.units.filter(unit => unit.ownerId === view.playerId);
const inCity = (view: PlayerView, position: { q: number; r: number }) => view.cities.some(city => hexDistance(city.position, position, view.map) === 0);

const SHARED_PICKERS: Record<SharedKey, (view: PlayerView) => number | undefined> = {
  builder: view => {
    const civilians = own(view).filter(unit => unit.kind === 'logistics');
    if (civilians.some(unit => unit.kind === 'logistics' && unit.role !== 'builder' && unit.role !== 'trader')) return undefined;
    return civilians.find(unit => unit.actionLeft)?.id;
  },
  stone: view => {
    const content = contentForView(view);
    const unit = own(view).find(item => item.kind === 'pokemon' && !inCity(view, item.position)
      && stoneEvolutionsFor(content).some(path => path.fromSpeciesId === item.speciesId)
      && !evolutionOptions(content, item.speciesId).some(option => !stoneEvolutionsFor(content).some(path => path.intoSpeciesId === option.speciesId)));
    return unit ? hexToIndex(unit.position, view.map)! : undefined;
  },
  'league-eve': view => {
    const league = view.expansion?.civilization?.championship;
    return league && league.nextRound - view.round === 1 ? league.nextRound : undefined;
  },
  capture: view => {
    const player = view.economy.player;
    if (!player.research.unlockedIds.includes('domestication') || player.ballInventory.pokeBall < 1) return undefined;
    const wild = view.units.filter(unit => unit.kind === 'pokemon' && unit.ownerId === null && !view.expansion?.rivals?.sightings.some(item => item.unitId === unit.id));
    return own(view).find(unit => unit.kind === 'pokemon' && unit.actionLeft && !inCity(view, unit.position)
      && !wild.some(other => hexDistance(unit.position, other.position, view.map) === 1)
      && wild.some(other => { const distance = hexDistance(unit.position, other.position, view.map); return distance >= 2 && distance <= 4; }))?.id;
  },
};

function advanceSharedUntil(target: SharedKey): PlaytestFixture | null {
  if (cache[target]) return cache[target];
  if (!sharedCursor) {
    const setup = setupFor(SHARED_GAME), content = contentFor(setup);
    sharedCursor = { content, state: createGame(setup, content), commands: [], memory: [], round: 0, done: false };
  }
  const { content, commands, memory } = sharedCursor;
  while (!cache[target] && !sharedCursor.done) {
    const state = sharedCursor.state;
    if (state.outcome || state.round >= 100) { sharedCursor.done = true; break; }
    const view = observe(state, state.activePlayerId, content);
    if (state.activePlayerId === 0 && state.round !== sharedCursor.round) {
      sharedCursor.round = state.round;
      for (const key of ['builder', 'stone', 'league-eve'] as const) {
        if (cache[key]) continue;
        const id = SHARED_PICKERS[key](view);
        if (id !== undefined) {
          const log: CommandLog = { version: 1, ...gameVersions(), contentVersion: state.contentVersion, setup: state.setup, commands: [...commands] };
          cache[key] = { state, save: serializeSave(state, log), id };
        }
      }
      if (cache[target]) return cache[target];
    }
    let command = planNext(view, { ...RULE_QUERIES, content }, memory);
    let result = step(state, command, content);
    if (!result.ok) {
      rememberCityRejection(memory, view, command, result.reason);
      command = { actorId: view.playerId, expectedSeq: view.commandSeq, action: { type: 'EndTurn' } };
      result = step(state, command, content);
    }
    if (!result.ok) throw new Error(`playtest fixture rejected ${command.action.type}: ${result.reason}`);
    sharedCursor.state = result.state;
    commands.push(command);
  }
  return cache[target] ?? null;
}

function first(key: string, games: Options[], pick: (view: PlayerView) => number | undefined): PlaytestFixture {
  if (cache[key]) return cache[key];
  for (const game of games) { const found = play(game, pick); if (found) return cache[key] = found; }
  throw new Error(`No game reached the ${key} moment`);
}

function firstShared(key: SharedKey, fallbacks: Options[]): PlaytestFixture {
  return advanceSharedUntil(key) ?? first(key, fallbacks, SHARED_PICKERS[key]);
}

/** B2: seat 0 has an idle builder or trader and no settler (id = that unit). */
export const builderFixture = () => firstShared('builder', [{ seed: 3, personality: 'aggressive' }]);
/** B3: seat 0 has a Pokémon outside a city whose only evolution is a stone path (id = its tile). */
export const stoneFixture = () => firstShared('stone', [{ seed: 3, personality: 'aggressive' }]);
/**
 * B1: six rounds before a league season, seat 0 is at peace with everyone, has six Pokémon on the map and has not
 * registered yet (id = the season's round). The test registers with the world page's button.
 */
export const leagueFixture = () => first('league', SEASON_GAMES, view => {
  const league = view.expansion?.civilization?.championship;
  if (!league || league.registration || league.nextRound - view.round !== 6) return undefined;
  const peaceful = !view.diplomacy.some(pair => pair.status === 'war' && (pair.a === view.playerId || pair.b === view.playerId));
  return peaceful && own(view).filter(unit => unit.kind === 'pokemon').length >= 6 ? league.nextRound : undefined;
});
const SEASON_GAMES: Options[] = [{ seed: 3, personality: 'expansion' }];

// ---------- batch B ----------
/** U8: the turn before the first league season (any registration; id = the season's round). */
export const leagueEveFixture = () => firstShared('league-eve', SEASON_GAMES);
/**
 * U5: seat 0 can capture (taming researched, Poké Balls in stock) but its ready Pokémon has no wild Pokémon next to it,
 * and one 2–4 tiles away (id = that Pokémon; the wild one is the nearest wild unit).
 */
// Seed 1 keeps both the selected unit and the wild target clear of the city drawer.
export const captureFixture = () => first('capture', [{ seed: 1, personality: 'aggressive' }], SHARED_PICKERS.capture);
/** U7: seat 0 held a contest and is waiting out the cooldown (id = the round the next show is ready; seed 10 reaches this on round 42 and survives the cooldown). */
export const contestFixture = () => first('contest', [{ seed: 10, personality: 'expansion' }], view => {
  const contests = view.expansion?.contests;
  return contests && contests.own.halls.length > 0 && contests.own.showReadyAtRound > view.round ? contests.own.showReadyAtRound : undefined;
});
