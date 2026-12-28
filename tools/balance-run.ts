/**
 * Balance gate runner (docs/design/review-2026-11/4-balance.md §3.2): AI-vs-AI games on the default setup with all nine
 * leaders rotating, run in child processes. Same flags → byte-identical `games/*.json`, `metrics.jsonl` and `curves.jsonl`
 * whatever `--workers` is; only `manifest.json` carries timing and the worker count.
 *
 *   node tools/balance-run.ts --preset gate --out /tmp/balance/gate-v23
 */
import { createHash } from 'node:crypto';
import { execFileSync, fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { contentFor } from '../src/content/units.ts';
import type { Content } from '../src/content/units.ts';
import { isCitySite } from '../src/ai/query.ts';
import { observe } from '../src/core/vision.ts';
import { hexDistance, hexToIndex, indexToHex, neighbors } from '../src/core/hex.ts';
import type { Hex } from '../src/core/hex.ts';
import { canEnterTile, waterAccess } from '../src/core/movement.ts';
import { atWar, validateCombatAction } from '../src/core/combat.ts';
import { relationFor } from '../src/core/diplomacy.ts';
import { previewAttack } from '../src/core/preview.ts';
import { gameVersions } from '../src/core/versions.ts';
import { leaderEffects } from '../src/content/leaders.ts';
import { cityYield, productionCost } from '../src/core/city.ts';
import { scorePlayer } from '../src/core/victory.ts';
import { canonicalSerialize } from '../src/core/snapshot.ts';
import type { JsonValue } from '../src/core/snapshot.ts';
import type { AiPersonality, GameEvent, GameState, PlayerView } from '../src/core/model.ts';
import { isMapUnit } from '../src/core/model.ts';
import { isEmbarked } from '../src/core/terrain.ts';
import { stableSeed } from '../src/core/civilization-systems.ts';
import { appealBreakdown } from '../src/core/contests.ts';
import { isGameplayVersion, LATEST_GAMEPLAY_VERSION } from '../src/content/eras.ts';
import type { GameplayVersion } from '../src/content/eras.ts';
import type { LeaderId } from '../src/content/leaders.ts';
import { leaderRoster, PERSONALITIES, simulateLeaderCase } from './leader-balance.ts';
import type { LeaderBalanceCase, LeaderCaseOverrides, LeaderGameResult, RoundLimit } from './leader-balance.ts';
import { parsePatch } from './patch.ts';
import { roundSnapshot } from './telemetry.ts';
import type { CombatRole } from './telemetry.ts';
import { diagnosticSummary, gameCurveRows, gameMetrics } from './balance-metrics.ts';

export type BalanceConfig = {
  gameplay: GameplayVersion;
  width: number;
  height: number;
  rounds: RoundLimit;
  eras: 'simple' | 'full';
  seeds: number[];
  players: 2 | 3 | 4;
  mix: 'same' | 'mixed';
  /** v25: `rotation` = a regional Pokédex per seed × leader rotation (`dexSeed`), `map`/absent = the map seed's. */
  dexMode?: 'map' | 'rotation';
  /** fullscreen-map.md phase 5: the per-game sight-blocking rule (GameSetup.visionOcclusion); absent = off. */
  visionOcclusion?: 'peaks' | 'forest';
};
export type BalanceFlags = { preset: string; config: BalanceConfig; workers: number; patch: string | null; out: string };
/** `gate` is the §5 balance gate: 8 seeds × 9 leader rotations × 3 personalities = 216 games on the default new-game setup. */
export const PRESETS: Record<string, BalanceConfig> = {
  gate: { gameplay: LATEST_GAMEPLAY_VERSION, width: 40, height: 26, rounds: 200, eras: 'simple', seeds: range(31, 38), players: 4, mix: 'same' },
  'full-spot': { gameplay: LATEST_GAMEPLAY_VERSION, width: 40, height: 26, rounds: 200, eras: 'full', seeds: range(31, 34), players: 4, mix: 'same' },
  mixed: { gameplay: LATEST_GAMEPLAY_VERSION, width: 40, height: 26, rounds: 200, eras: 'simple', seeds: range(31, 38), players: 4, mix: 'mixed' },
  sweep: { gameplay: LATEST_GAMEPLAY_VERSION, width: 40, height: 26, rounds: 200, eras: 'simple', seeds: range(31, 32), players: 4, mix: 'same' },
};
/** Shared with others: half the machine, never more than 32. */
export const defaultWorkers = (cores = availableParallelism()) => Math.max(1, Math.min(32, Math.floor(cores / 2)));
const RUN_FLAGS = ['--preset', '--gameplay', '--size', '--rounds', '--eras', '--seeds', '--players', '--mix', '--dex-mode', '--vision-occlusion', '--workers', '--patch', '--out'] as const;
export const RUN_USAGE = 'Usage: node tools/balance-run.ts [--preset gate|full-spot|mixed|sweep] [--gameplay 30] [--size 40x26] [--rounds 100|200|300] '
  + '[--eras simple|full] [--seeds 31-38|31,33] [--players 2|3|4] [--mix same|mixed] [--dex-mode map|rotation] [--vision-occlusion off|peaks|forest] [--workers N] [--patch p.json] --out <new-directory>';

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, index) => from + index);
}
export function parseSeeds(text: string): number[] {
  const seeds: number[] = [];
  for (const part of text.split(',')) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
    if (!match) throw new Error(`--seeds: expected 31-38 or 31,33, got "${text}"`);
    const from = Number(match[1]), to = Number(match[2] ?? match[1]);
    if (from < 1 || to < from || !Number.isSafeInteger(to)) throw new Error(`--seeds: bad range "${part}"`);
    seeds.push(...range(from, to));
  }
  if (new Set(seeds).size !== seeds.length) throw new Error('--seeds: duplicate seed');
  if (seeds.length > 200) throw new Error('--seeds: at most 200 seeds');
  return seeds;
}
export function formatSeeds(seeds: readonly number[]): string {
  const parts: string[] = [];
  for (let index = 0; index < seeds.length;) {
    let end = index;
    while (end + 1 < seeds.length && seeds[end + 1] === seeds[end] + 1) end++;
    parts.push(end === index ? String(seeds[index]) : `${seeds[index]}-${seeds[end]}`);
    index = end + 1;
  }
  return parts.join(',');
}
/** Splits `--flag value` pairs; unknown or repeated flags are errors. */
export function splitFlags(args: readonly string[], allowed: readonly string[], usage: string, repeatable: readonly string[] = []): { flags: Record<string, string>; repeated: Record<string, string[]> } {
  const flags: Record<string, string> = {}, repeated: Record<string, string[]> = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index], value = args[index + 1];
    if (!allowed.includes(key) || value === undefined || value.startsWith('--')) throw new Error(`${usage}\n(bad argument near "${key ?? ''}")`);
    if (repeatable.includes(key)) (repeated[key] ??= []).push(value);
    else if (Object.hasOwn(flags, key)) throw new Error(`${key} given twice`);
    else flags[key] = value;
  }
  return { flags, repeated };
}
/** Applies explicit flags on top of a preset (default `gate`). */
export function resolveConfig(flags: Record<string, string>): { preset: string; config: BalanceConfig } {
  const preset = flags['--preset'] ?? 'gate';
  if (!Object.hasOwn(PRESETS, preset)) throw new Error(`--preset: one of ${Object.keys(PRESETS).join(', ')}`);
  const config: BalanceConfig = { ...PRESETS[preset], seeds: [...PRESETS[preset].seeds] };
  if (flags['--gameplay'] !== undefined) {
    const gameplay = Number(flags['--gameplay']);
    if (!isGameplayVersion(gameplay)) throw new Error(`--gameplay: ${LATEST_GAMEPLAY_VERSION}`);
    config.gameplay = gameplay;
  }
  if (flags['--size'] !== undefined) {
    const match = /^(\d+)x(\d+)$/.exec(flags['--size']);
    if (!match || Number(match[1]) < 12 || Number(match[1]) > 80 || Number(match[2]) < 10 || Number(match[2]) > 60) throw new Error('--size: WIDTHxHEIGHT, 12..80 × 10..60');
    config.width = Number(match[1]); config.height = Number(match[2]);
  }
  if (flags['--rounds'] !== undefined) {
    if (!['100', '200', '300'].includes(flags['--rounds'])) throw new Error('--rounds: 100, 200 or 300');
    config.rounds = Number(flags['--rounds']) as RoundLimit;
  }
  if (flags['--eras'] !== undefined) {
    if (flags['--eras'] !== 'simple' && flags['--eras'] !== 'full') throw new Error('--eras: simple or full');
    config.eras = flags['--eras'];
  }
  if (flags['--seeds'] !== undefined) config.seeds = parseSeeds(flags['--seeds']);
  if (flags['--players'] !== undefined) {
    if (!['2', '3', '4'].includes(flags['--players'])) throw new Error('--players: 2, 3 or 4');
    config.players = Number(flags['--players']) as 2 | 3 | 4;
  }
  if (flags['--mix'] !== undefined) {
    if (flags['--mix'] !== 'same' && flags['--mix'] !== 'mixed') throw new Error('--mix: same or mixed');
    config.mix = flags['--mix'];
  }
  if (flags['--dex-mode'] !== undefined) {
    if (flags['--dex-mode'] !== 'map' && flags['--dex-mode'] !== 'rotation') throw new Error('--dex-mode: map or rotation');
    config.dexMode = flags['--dex-mode'];
  }
  if (flags['--vision-occlusion'] !== undefined) {
    const rule = flags['--vision-occlusion'];
    if (rule !== 'off' && rule !== 'peaks' && rule !== 'forest') throw new Error('--vision-occlusion: off, peaks or forest');
    if (rule === 'off') delete config.visionOcclusion; else config.visionOcclusion = rule;
  }
  return { preset, config };
}
export function parseWorkers(text: string | undefined, cores = availableParallelism()): number {
  if (text === undefined) return defaultWorkers(cores);
  const workers = Number(text);
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > cores) throw new Error(`--workers: 1..${cores}`);
  return workers;
}
export function parseBalanceArgs(args: readonly string[], cores = availableParallelism()): BalanceFlags {
  const { flags } = splitFlags(args, RUN_FLAGS, RUN_USAGE);
  if (!flags['--out']) throw new Error(`${RUN_USAGE}\n(--out is required)`);
  const { preset, config } = resolveConfig(flags);
  return { preset, config, workers: parseWorkers(flags['--workers'], cores), patch: flags['--patch'] ?? null, out: flags['--out'] };
}

export type BalanceCase = LeaderBalanceCase & {
  /** `same`: the personality name; `mixed`: `mix0`–`mix2` (seat s plays PERSONALITIES[(s + k) % 3]). */
  group: string;
  personalityBySeat: Record<number, AiPersonality>;
};
/**
 * Seats rotate cyclically through the roster: rotation r seats leaders r, r+1, … (mod 9), so with nine rotations every leader
 * plays `players` games per seed and group, once in every seat. `same` = one personality for the table (three groups);
 * `mixed` = personalities rotate across seats (three groups, each leader meets each personality once per rotation set).
 * For four players and `same` the setups equal `leaderBalanceCases` (the district smoke's rotations 0–3 are a subset).
 */
export function balanceCases(config: BalanceConfig): BalanceCase[] {
  const roster = leaderRoster(), seats = range(0, config.players - 1);
  const groups = config.mix === 'same'
    ? PERSONALITIES.map(personality => ({ group: personality, bySeat: seats.map(() => personality) }))
    : [0, 1, 2].map(k => ({ group: `mix${k}`, bySeat: seats.map(seat => PERSONALITIES[(seat + k) % PERSONALITIES.length]) }));
  const eraProgression = config.eras === 'simple' ? 'simple-v1' as const : 'full-v1' as const;
  const cases: BalanceCase[] = [];
  for (const seed of config.seeds) for (const { group, bySeat } of groups) for (let rotation = 0; rotation < roster.length; rotation++) {
    const leaderBySeat = Object.fromEntries(seats.map(seat => [seat, roster[(seat + rotation) % roster.length]])) as Record<number, LeaderId>;
    cases.push({
      id: `s${seed}-${group}-r${rotation}`, seed, personality: bySeat[0], rotation, leaderBySeat,
      setup: { seed, expansionVersion: 1, eraProgression, gameplayVersion: config.gameplay, width: config.width, height: config.height, roundLimit: config.rounds,
        players: seats.map(seat => ({ id: seat, controller: 'ai' as const, personality: bySeat[seat], leaderId: leaderBySeat[seat] })),
        // v25 `--dex-mode rotation` (roster-v25 §4.3): each leader rotation of a map gets its own regional Pokédex (8 seeds × 9 = 72).
        ...(config.dexMode === 'rotation' ? { dexSeed: stableSeed(seed, rotation, 'gate-dex') } : {}),
        ...(config.visionOcclusion ? { visionOcclusion: config.visionOcclusion } : {}) },
      group, personalityBySeat: Object.fromEntries(seats.map(seat => [seat, bySeat[seat]])) as Record<number, AiPersonality>,
    });
  }
  return cases;
}

/** End-of-round sample per seat (seat order): cities, score total, techs, eliminated (0/1). `final` marks the game's last state. */
export type RoundSample = { r: number; c: number[]; s: number[]; t: number[]; e: number[]; final?: true };
export type CurveSeat = { seat: number; alive: boolean; cities: number; population: number; food: number; production: number; gold: number; research: number;
  techs: number; score: number; treasury: number; era: number | null; army: number; roles: Record<CombatRole, number> };
export type CurvePoint = { round: number; seats: CurveSeat[] };
/**
 * Gameplay v24 only (absent before, so older records are unchanged): per seat the circuit badges, the round of the first badge, Elite Four
 * runs and wins, rival visit outcomes; per game the own Pokémon knocked out while embarked (on water, not a water species).
 */
export type World24Record = { badges: number[]; firstBadgeRound: (number | null)[]; eliteFourRuns: number[]; eliteFourWon: boolean[];
  rivalOutcomes: string[][]; seaKnockouts: number };
/**
 * Gameplay v25 only (roster-v25 §4.3): the regional Pokédex and recruit slots; per seat (seat order) the starter, the peak number of own
 * Pokémon of each species, the species registered and the regional species documented at the end, and the contest appeal summed over the
 * rounds with the part that came from species.
 */
export type Roster25Record = { dex: string[]; pokedexTarget: number; recruits: string[]; starters: string[]; peakSpecies: Record<string, number>[];
  registered: string[][]; documented: number[]; appealTotal: number[]; appealSpecies: number[] };
/**
 * Gameplay v26 only (depth-v26 §9; absent before, so older records are unchanged), read from state changes: per seat the gym and guardian
 * challenges and wins, rival duels (friendly / serious, won), the rival beaten at the conference; per game the conference seasons won by a
 * civilization and the guardians beaten.
 */
export type World26Record = { gymChallenges: number[]; gymWins: number[]; guardianChallenges: number[]; guardianWins: number[];
  duels: { spar: number; serious: number; won: number }[]; conferenceRival: (string | null)[]; seasons: number; seasonsWonByCivs: number;
  /** v27 ⑥: every conference season — the champion's entrant id, the entrant ids and names (league trainers, rivals, civilizations). */
  league?: { season: number; round: number; champion: string; entrantIds: string[]; entrants: string[] }[] };
/**
 * Gameplay v27 only (pace-v27 §9 "另报告"; absent before, so older records are unchanged), read from accepted steps: per seat the city
 * projects completed by id; gold sinks by kind (and the rushes that bought a project); production at round ends by round band, with the
 * part in cities whose queue was empty (wasted); every raid (round, defeated, the civilizations with a contribution, catches, Dynamax);
 * every contest season (entrants, civilizations alive); the first war declaration round.
 */
export type Pace27Record = { projects: Record<string, number>[]; sinks: Record<string, { count: number; gold: number }>; projectRushes: { count: number; gold: number };
  production: { band: string; civRounds: number; total: number; wasted: number; idleCities: number; cities: number }[];
  raids: { round: number; defeated: boolean; civs: number[]; catches: number; catchRolls: number; dynamax: number }[];
  seasons: { season: number; round: number; entrants: number; alive: number }[]; firstWarRound: number | null };
/**
 * Exploration and contact (fullscreen-map.md phase 5), per seat in seat order: share of the map's tiles explored at the end of
 * rounds 20 / 40, the round the seat first knew of another civilization (a city or unit of it in its memory), and its Pokémon
 * knocked off the map (to recovery, removed or captured) over the game.
 */
export type VisionRecord = { explored: Record<string, number[]>; firstContact: (number | null)[]; unitLosses: number[] };
export type BalanceGameRecord = { schemaVersion: 1; case: BalanceCase; result: LeaderGameResult; samples: RoundSample[]; curves: CurvePoint[]; world24?: World24Record;
  roster25?: Roster25Record; world26?: World26Record; pace27?: Pace27Record; vision?: VisionRecord; diagnostics?: Diagnostics };
const PRODUCTION_BANDS: readonly [string, number, number][] = [['40-59', 40, 59], ['60-89', 60, 89], ['90-119', 90, 119], ['120-149', 120, 149], ['150+', 150, Infinity]];
/** The balance record's read-only step observer. */
export function createPace27Observer(content: Content) {
  const projects = new Map<number, Record<string, number>>(), sinks: Pace27Record['sinks'] = {}, projectRushes = { count: 0, gold: 0 };
  const production = PRODUCTION_BANDS.map(([band]) => ({ band, civRounds: 0, total: 0, wasted: 0, idleCities: 0, cities: 0 }));
  const raids: Pace27Record['raids'] = [], seasons: Pace27Record['seasons'] = [];
  let raid: Pace27Record['raids'][number] | null = null, firstWarRound: number | null = null;
  const contributors = (ledger: Record<number, number> | undefined) => Object.entries(ledger ?? {}).filter(([, value]) => value > 0).map(([id]) => Number(id)).sort((a, b) => a - b);
  return {
    onStep(before: GameState, after: GameState, events: readonly GameEvent[]) {
      for (const { payload } of events) {
        if (payload.type === 'RoundEnded') {
          const band = production[PRODUCTION_BANDS.findIndex(([, low, high]) => before.round >= low && before.round <= high)];
          if (band) for (const player of Object.values(before.players)) {
            if (player.eliminated) continue;
            band.civRounds++;
            for (const city of Object.values(before.cities)) if (city.ownerId === player.id) {
              const value = cityYield(before, city, content).production;
              band.total += value; band.cities++;
              if (!city.queue.length) { band.wasted += value; band.idleCities++; }
            }
          }
        } else if (payload.type === 'CityProjectCompleted') {
          const row = projects.get(payload.playerId) ?? {};
          row[payload.projectId] = (row[payload.projectId] ?? 0) + 1; projects.set(payload.playerId, row);
        } else if (payload.type === 'GoldSinkUsed') {
          const row = sinks[payload.kind] ??= { count: 0, gold: 0 };
          row.count++; row.gold += payload.gold;
          if (payload.cityId !== undefined && before.cities[payload.cityId]?.queue[0]?.item.kind === 'project') { projectRushes.count++; projectRushes.gold += payload.gold; }
        } else if (payload.type === 'RaidAppeared') {
          if (!raid) raid = { round: after.round, defeated: false, civs: [], catches: 0, catchRolls: 0, dynamax: 0 };
        } else if (payload.type === 'RaidDynamaxed') {
          if (raid) raid.dynamax++;
        } else if (payload.type === 'RaidCaptureRolled') {
          // The rolls follow RaidDefeated in the same step, so they belong to the raid just closed.
          const closed = raid ?? raids.at(-1);
          if (closed) { closed.catchRolls++; if (payload.success) closed.catches++; }
        } else if (payload.type === 'RaidDefeated' || payload.type === 'RaidEnded') {
          if (raid) { raid.defeated = payload.type === 'RaidDefeated'; raid.civs = contributors(payload.contribution ?? payload.damage); raids.push(raid); raid = null; }
        } else if (payload.type === 'ContestSeasonJudged') {
          seasons.push({ season: payload.season, round: before.round, entrants: payload.placings.length, alive: Object.values(after.players).filter(player => !player.eliminated).length });
        }
      }
      if (firstWarRound === null && after.diplomacy.some(pair => pair.status === 'war')) firstWarRound = after.round;
    },
    record(seats: readonly number[]): Pace27Record {
      return { projects: seats.map(seat => projects.get(seat) ?? {}), sinks, projectRushes, production, raids, seasons, firstWarRound };
    },
  };
}
export const OBSERVER_VERSION = 'step0-v1';
export type SiegeOutcome = 'stalled' | 'captured' | 'thirdParty' | 'peace' | 'disengaged' | 'relieved' | 'censored';
export type Siege = {
  cityId: number; originalOwner: number; attacker: number; warSegment: number;
  round: number; seq: number; hp: number; turns: number; outcome: SiegeOutcome; endRound: number | null;
};
export type SecondCityBucket = 'unseenSite' | 'waterBlocked' | 'settlerBlockedOrKilled' | 'resourceShortage';
type Settler = { id: number; round: number; fate: 'active' | 'founded' | 'killed' | 'disbanded' | 'eliminated' | 'lost'; endRound: number | null };
export type OpeningSeat = {
  seat: number; cities: Record<number, number | null>; firstSettler: Settler | null;
  firstSiteRound: number | null; diagnosisRound: number | null; knownSites: number; productionMissing: number;
  bucket: SecondCityBucket | null; secondCity: number | null;
  settlements: { round: number; income: number; upkeep: number }[];
  bankruptcies: number; deficitRounds: number; disbands: number;
};
export type Diagnostics = {
  version: string; seats: OpeningSeat[]; sieges: Siege[];
  skippedKills: { round: number; attacker: number; cityId: number; unitId: number; seq: number }[];
};

// Compare the same explored terrain with and without the water restriction. Fog, peaks,
// temporary occupancy and escort policy are not evidence of a missing navigation tech.
function waterBlocked(view: PlayerView, origins: Hex[], sites: Set<number>, content: Content): boolean {
  const { map } = view, access = waterAccess(view.economy.player);
  const reaches = (level: 0 | 1 | 2) => {
    const queue = new Set(origins.map(position => hexToIndex(position, map)!));
    for (const tile of queue) {
      if (sites.has(tile)) return true;
      for (const hex of neighbors(indexToHex(tile, map), map)) {
        const index = hexToIndex(hex, map);
        if (index !== null && !queue.has(index) && canEnterTile({ kind: 'logistics', role: 'settler' }, map, index, content, level)) queue.add(index);
      }
    }
    return false;
  };
  return access < 2 && sites.size > 0 && !reaches(access) && reaches(2);
}

// Freeze the explanation at the existing T15 expansion target (or the last live observation).
// A later success must not erase the evidence for a slow start.
function diagnoseOpening(row: OpeningSeat, state: GameState, round: number, content: Content) {
  const player = state.players[row.seat], view = observe(state, row.seat, content);
  const sites = new Set(view.map.tiles.flatMap((tile, i) => tile && isCitySite(view, indexToHex(i, view.map), content) ? [i] : []));
  const settlers = view.units.filter(unit => unit.ownerId === row.seat && unit.kind === 'logistics' && unit.role === 'settler');
  const cities = Object.values(state.cities).filter(city => city.ownerId === row.seat);
  const origins = (settlers.length ? settlers : cities).map(item => item.position);
  const orders = cities.flatMap(city => city.queue.filter(order => order.item.kind === 'logistics' && order.item.defId === 'settler'));
  const waiting = cities.some(city => city.pendingDeployments.some(order => order.item.kind === 'logistics' && order.item.defId === 'settler'));
  const costs = orders.map(order => productionCost(order.item, content, 0, leaderEffects(player.leaderId).settlerDiscountPercent) - order.progress);
  row.productionMissing = costs.length ? Math.max(0, Math.min(...costs)) : 0;
  row.diagnosisRound = round;
  row.knownSites = sites.size;
  if (sites.size) row.firstSiteRound ??= round;
  // An unfinished replacement can be the binding constraint even after a loss.
  if (sites.size && !settlers.length && !waiting && row.productionMissing > 0) row.bucket = 'resourceShortage';
  else if (row.firstSettler?.fate === 'killed' || row.firstSettler?.fate === 'disbanded') row.bucket = 'settlerBlockedOrKilled';
  else if (row.firstSiteRound === null) row.bucket = 'unseenSite';
  else if (waterBlocked(view, origins, sites, content)) row.bucket = 'waterBlocked';
  else row.bucket = 'settlerBlockedOrKilled';
}

function createSiegeObserver(content: Content) {
  const sieges: Siege[] = [], skippedKills: Diagnostics['skippedKills'] = [];
  const seen = new Set<string>(), open = new Set<Siege>();
  const opportunities = new Map<number, Diagnostics['skippedKills'][number]>();
  // Record one guaranteed opportunity per city and attacking turn. Waiting to spend a
  // different action is not a skip if the city is actually taken before the turn ends.
  function checkKills(state: GameState) {
    const attacker = state.activePlayerId;
    if (!state.diplomacy.some(pair => pair.status === 'war' && (pair.a === attacker || pair.b === attacker))) return;
    let view: PlayerView | undefined;
    const ready = Object.values(state.units).filter(isMapUnit).filter(unit => unit.kind === 'pokemon' && unit.ownerId === attacker && unit.actionLeft);
    for (const city of Object.values(state.cities)) {
      if (city.ownerId === null || !atWar(state, attacker, city.ownerId) || opportunities.has(city.id)) continue;
      for (const unit of ready) {
        if (hexDistance(unit.position, city.position, state.map) !== 1) continue;
        const target = { kind: 'city', id: city.id } as const;
        if (validateCombatAction(state, attacker, { type: 'Attack', unitId: unit.id, target }, content)) continue;
        const preview = previewAttack(view ??= observe(state, attacker, content), unit.id, target, content);
        if (preview.ok && preview.knockdown === 'guaranteed') {
          opportunities.set(city.id, { round: state.round, attacker, cityId: city.id, unitId: unit.id, seq: state.commandSeq });
          break;
        }
      }
    }
  }
  // Keep range-three siege units in contact. A defender must actually remove
  // the last local attacker or fill the last usable adjacent tile to earn relief.
  function pressure(state: GameState, row: Siege) {
    const city = state.cities[row.cityId];
    return Object.values(state.units).filter(isMapUnit).filter(unit => unit.ownerId === row.attacker && unit.kind === 'pokemon'
      && hexDistance(unit.position, city.position, state.map) <= Math.max(2, content.species[unit.speciesId].range));
  }
  function sealed(state: GameState, row: Siege) {
    const attackers = pressure(state, row), access = waterAccess(state.players[row.attacker]);
    const defenders = new Set(Object.values(state.units).filter(isMapUnit)
      .filter(unit => unit.ownerId === row.originalOwner && unit.kind === 'pokemon').map(unit => hexToIndex(unit.position, state.map)));
    const approaches = neighbors(state.cities[row.cityId].position, state.map).map(hex => hexToIndex(hex, state.map))
      .filter(index => index !== null && attackers.some(unit => canEnterTile(unit, state.map, index, content, access)
        && !isEmbarked({ ...unit, position: indexToHex(index, state.map) }, state.map, content)));
    return approaches.length > 0 && approaches.every(index => defenders.has(index));
  }
  function close(row: Siege, outcome: SiegeOutcome, round: number) {
    row.outcome = outcome;
    row.endRound = round;
    open.delete(row);
  }
  function onStep(before: GameState, after: GameState, events: readonly GameEvent[], turnEnd: boolean) {
    checkKills(before);
    const round = before.round;
    for (const { payload } of events) {
      if (payload.type !== 'BattleResolved' || payload.target.kind !== 'city') continue;
      const cityId = payload.target.id, city = before.cities[cityId], originalOwner = city.ownerId;
      if (payload.capturedCity) { opportunities.delete(cityId); continue; }
      const attacker = before.units[payload.attackerId]?.ownerId;
      if (attacker == null || originalOwner === null || attacker === originalOwner || city.hp <= 6) continue;
      const war = relationFor(before.diplomacy, attacker, originalOwner);
      if (war?.status !== 'war') continue;
      // resolveAttack clamps ranged damage to a floor of 1. Never use a healed round-end state.
      const hp = Math.max(1, city.hp - payload.damage), warSegment = war.changedAtRound;
      const key = [cityId, originalOwner, attacker, warSegment].join('/');
      if (hp > 6 || seen.has(key)) continue;
      seen.add(key);
      const row: Siege = { cityId, originalOwner, attacker, warSegment, round, seq: after.commandSeq, hp, turns: 0, outcome: 'censored', endRound: null };
      sieges.push(row);
      open.add(row);
    }
    if (turnEnd) {
      for (const kill of opportunities.values()) {
        const owner = before.cities[kill.cityId]?.ownerId;
        if (owner != null && atWar(before, kill.attacker, owner)) skippedKills.push(kill);
      }
      opportunities.clear();
    }
    for (const row of open) {
      const { attacker, originalOwner, cityId } = row, city = after.cities[cityId];
      if (city?.ownerId !== originalOwner) {
        close(row, city?.ownerId === attacker ? 'captured' : city?.ownerId == null ? 'disengaged' : 'thirdParty', round);
      } else if (after.players[attacker].eliminated || after.players[originalOwner].eliminated) close(row, 'disengaged', round);
      else if (!atWar(after, attacker, originalOwner)) close(row, 'peace', round);
      else {
        const defense = before.activePlayerId === originalOwner && !turnEnd;
        if (defense && pressure(before, row).length && (!pressure(after, row).length || (sealed(after, row) && !sealed(before, row)))) {
          close(row, 'relieved', round);
        } else if (turnEnd && before.activePlayerId === attacker && round > row.round) {
          row.turns++;
          if (!pressure(before, row).length) close(row, 'disengaged', round);
          else if (row.turns === 3) close(row, 'stalled', round);
        }
      }
    }
  }
  return { onStep, sieges, skippedKills };
}

export function createDiagnosticObserver(content: Content) {
  const siege = createSiegeObserver(content), seats: OpeningSeat[] = [];
  function onState(state: GameState) {
    if (seats.length) return;
    for (const { id: seat } of Object.values(state.players)) {
      const first = Object.values(state.units).find(unit => unit.ownerId === seat && unit.kind === 'logistics' && unit.role === 'settler');
      const row: OpeningSeat = { seat, cities: { 10: null, 20: null, 40: null }, secondCity: null, bucket: null,
        firstSettler: first ? { id: first.id, round: state.round, fate: 'active', endRound: null } : null,
        firstSiteRound: null, diagnosisRound: null, knownSites: 0, productionMissing: 0,
        settlements: [], bankruptcies: 0, deficitRounds: 0, disbands: 0 };
      seats.push(row);
      diagnoseOpening(row, state, state.round, content);
    }
  }
  function onStep(before: GameState, after: GameState, events: readonly GameEvent[]) {
    const round = before.round, roundEnd = events.some(event => event.payload.type === 'RoundEnded');
    siege.onStep(before, after, events, roundEnd || events.some(event => event.payload.type === 'TurnChanged'));
    for (const { payload } of events) {
      if (payload.type === 'UnitTrained' && payload.unit.kind === 'logistics' && payload.unit.role === 'settler') {
        seats[payload.playerId].firstSettler ??= { id: payload.unit.id, round, fate: 'active', endRound: null };
      }
      if (round < 1 || round > 30 || (payload.type !== 'GoldSettled' && payload.type !== 'GoldDeficit' && payload.type !== 'UnitRemoved')) continue;
      if (before.players[payload.playerId].eliminated) continue;
      const row = seats[payload.playerId];
      if (payload.type === 'GoldSettled') row.settlements.push({ round, income: payload.income, upkeep: payload.upkeep });
      if (payload.type === 'GoldDeficit') {
        row.deficitRounds++;
        if (!before.players[payload.playerId].bankrupt) row.bankruptcies++;
      }
      if (payload.type === 'UnitRemoved' && payload.reason === 'deficitDisbanded') row.disbands++;
    }
    for (const row of seats) {
      const { seat, firstSettler: first } = row;
      if (first?.fate === 'active' && !after.units[first.id]) {
        first.endRound = round;
        first.fate = events.some(({ payload: p }) => p.type === 'CityFounded' && p.unitId === first.id) ? 'founded'
          : events.some(({ payload: p }) => p.type === 'UnitRemoved' && p.unitId === first.id) ? 'disbanded'
          : events.some(({ payload: p }) => p.type === 'BattleResolved' && p.knockedDownUnitIds.includes(first.id)) ? 'killed'
          : after.players[seat].eliminated ? 'eliminated' : 'lost';
      }
      if (before.players[seat].eliminated || (round > 40 && row.secondCity !== null)) continue;
      if (after.players[seat].eliminated && round <= 15 && row.secondCity === null) diagnoseOpening(row, before, round, content);
      if ((!roundEnd && !after.outcome) || after.players[seat].eliminated) continue;
      const count = Object.values(after.cities).filter(city => city.ownerId === seat).length;
      if (Object.hasOwn(row.cities, round)) row.cities[round] = count;
      if (row.secondCity !== null) continue;
      if (count >= 2) {
        row.secondCity = round;
        if (round <= 15) row.bucket = null;
      } else if (round <= 15) diagnoseOpening(row, after, round, content);
    }
  }
  return { onState, onStep, record: (): Diagnostics => ({ version: OBSERVER_VERSION, seats, sieges: siege.sieges, skippedKills: siege.skippedKills }) };
}

export const CURVE_INTERVAL = 10;

/** Read-only observer for `simulateLeaderCase`: samples every end of round, snapshots every 10 rounds (on a copy of the state). */
export function createObserver(content: Content) {
  const samples: RoundSample[] = [], curves: CurvePoint[] = [];
  let lastRound = 0;
  // v24 bookkeeping (read-only): embarked own Pokémon of the previous call, Elite Four runs seen, first badge rounds.
  const v24 = true;
  let embarked = new Set<number>(), seaKnockouts = 0, latest: GameState | null = null;
  const eliteRuns = new Map<number, number>(), eliteSeen = new Map<number, number>(), firstBadge = new Map<number, number>();
  // v26 bookkeeping (read-only): challenge rounds seen per seat and site, badge counts, duel rounds and the duel outcome counts.
  const v26 = true, gymSeen = new Map<string, number>(), guardSeen = new Map<string, number>();
  const counts = new Map<number, { gym: number; gymWins: number; guard: number; guardWins: number; spar: number; serious: number; won: number }>();
  const tally = (seat: number) => { let row = counts.get(seat); if (!row) counts.set(seat, row = { gym: 0, gymWins: 0, guard: 0, guardWins: 0, spar: 0, serious: 0, won: 0 }); return row; };
  const track26 = (state: GameState) => {
    const circuit = state.expansion?.gymCircuit, civ = state.expansion?.civilization, rivals = state.expansion?.rivals;
    for (const [seat, gyms] of Object.entries(circuit?.challengedAt ?? {})) for (const [gym, round] of Object.entries(gyms)) {
      if (gymSeen.get(`${seat}:${gym}`) !== round) { gymSeen.set(`${seat}:${gym}`, round); tally(Number(seat)).gym++; }
    }
    for (const [seat, list] of Object.entries(circuit?.badges ?? {})) tally(Number(seat)).gymWins = list.length;
    for (const site of civ?.sanctuaries ?? []) for (const [seat, round] of Object.entries(site.challengeRoundByPlayer)) {
      if (guardSeen.get(`${seat}:${site.id}`) !== round) {
        guardSeen.set(`${seat}:${site.id}`, round); tally(Number(seat)).guard++;
        if (site.guardianDefeated && civ?.tabletOwners[site.tabletId] === Number(seat)) tally(Number(seat)).guardWins++;
      }
    }
    for (const [seat, ledger] of Object.entries(rivals?.byPlayer ?? {})) {
      const row = tally(Number(seat)), log = ledger.duels ?? { spar: 0, serious: 0, won: 0 };
      row.spar = log.spar; row.serious = log.serious; row.won = log.won;
    }
  };
  // v25 bookkeeping (read-only): peak own Pokémon per species and contest appeal per seat, sampled at the end of every round.
  const dex = content.regionalDex, peakSpecies = new Map<number, Record<string, number>>(), appeal = new Map<number, { total: number; species: number }>();
  const trackRoster = (state: GameState) => {
    for (const player of Object.values(state.players)) {
      const counts: Record<string, number> = {}, peak = peakSpecies.get(player.id) ?? {};
      for (const unit of Object.values(state.units)) if (unit.ownerId === player.id && unit.kind === 'pokemon') counts[unit.speciesId] = (counts[unit.speciesId] ?? 0) + 1;
      for (const [id, count] of Object.entries(counts)) peak[id] = Math.max(peak[id] ?? 0, count);
      peakSpecies.set(player.id, peak);
      if (!player.eliminated && state.expansion?.contests) {
        const part = appealBreakdown(state, player.id, content), sum = appeal.get(player.id) ?? { total: 0, species: 0 };
        appeal.set(player.id, { total: sum.total + part.total, species: sum.species + part.species });
      }
    }
  };
  const track = (state: GameState) => {
    latest = state;
    for (const id of embarked) { const unit = state.units[id]; if (!unit || !isMapUnit(unit)) seaKnockouts++; }
    embarked = new Set(Object.values(state.units).filter(isMapUnit).filter(unit => unit.ownerId !== null && unit.kind === 'pokemon' && isEmbarked(unit, state.map, content))
      .map(unit => unit.id));
    const circuit = state.expansion?.gymCircuit;
    if (!circuit) return;
    for (const [id, run] of Object.entries(circuit.eliteFour)) if (eliteSeen.get(Number(id)) !== run.lastRound) {
      eliteSeen.set(Number(id), run.lastRound); eliteRuns.set(Number(id), (eliteRuns.get(Number(id)) ?? 0) + 1);
    }
    for (const [id, list] of Object.entries(circuit.badges)) if (list.length && !firstBadge.has(Number(id))) firstBadge.set(Number(id), state.round);
  };
  // Exploration and contact bookkeeping (read-only): civ Pokémon on the map after the previous state, losses and first contact per seat.
  const onMap = new Map<number, number>(), losses = new Map<number, number>(), contact = new Map<number, number>(), explored: Record<string, number[]> = {};
  let visionState: GameState | null = null;
  const trackVision = (state: GameState) => {
    visionState = state;
    for (const [id, owner] of onMap) { const unit = state.units[id]; if (!unit || !isMapUnit(unit) || unit.ownerId !== owner) losses.set(owner, (losses.get(owner) ?? 0) + 1); }
    onMap.clear();
    for (const unit of Object.values(state.units)) if (isMapUnit(unit) && unit.ownerId !== null && unit.kind === 'pokemon') onMap.set(unit.id, unit.ownerId);
    for (const id of state.turnOrder) {
      if (contact.has(id)) continue;
      const known = state.knowledge[id];
      if (Object.values(known.lastKnownCities).some(city => city.ownerId !== null && city.ownerId !== id)
        || Object.values(known.lastKnownUnits).some(unit => unit.ownerId !== null && unit.ownerId !== id)) contact.set(id, state.round);
    }
  };
  const sample = (round: number, state: GameState, final: boolean) => {
    if ((round === 20 || round === 40) && !explored[round]) {
      explored[round] = Object.values(state.players).map(player => Math.round(10000 * state.knowledge[player.id].exploredTileIds.length / state.map.tiles.length) / 10000);
    }
    if (dex && samples.at(-1)?.r !== round) trackRoster(state);
    if (samples.at(-1)?.r === round) samples.pop();
    const players = Object.values(state.players), scores = players.map(player => scorePlayer(state, player.id, content));
    samples.push({ r: round, c: scores.map(score => score.cities), s: scores.map(score => score.total), t: scores.map(score => score.techs),
      e: players.map(player => player.eliminated ? 1 : 0), ...(final ? { final: true as const } : {}) });
    if (round % CURVE_INTERVAL !== 0 || curves.at(-1)?.round === round) return;
    const copy = structuredClone(state), snapshot = roundSnapshot(copy, round, content);
    curves.push({ round, seats: snapshot.players.map(row => {
      const yields = { food: 0, production: 0, gold: 0, research: 0 };
      for (const city of Object.values(copy.cities)) if (city.ownerId === row.id) {
        const value = cityYield(copy, city, content);
        for (const key of ['food', 'production', 'gold', 'research'] as const) yields[key] += value[key];
      }
      return { seat: row.id, alive: !row.eliminated, cities: row.cities, population: row.population, ...yields, techs: row.techs, score: row.score.total,
        treasury: row.gold, era: row.eraIndex, army: row.combatUnits, roles: row.combatUnitsByRole };
    }) });
  };
  return {
    samples, curves,
    world24(): World24Record | undefined {
      if (!v24 || !latest) return undefined;
      const state: GameState = latest, seats = Object.keys(state.players).map(Number).sort((a, b) => a - b);
      const circuit = state.expansion?.gymCircuit, rivals = state.expansion?.rivals;
      return { badges: seats.map(seat => circuit?.badges[seat]?.length ?? 0), firstBadgeRound: seats.map(seat => firstBadge.get(seat) ?? null),
        eliteFourRuns: seats.map(seat => eliteRuns.get(seat) ?? 0), eliteFourWon: seats.map(seat => circuit?.eliteFour[seat]?.won ?? false),
        rivalOutcomes: seats.map(seat => [...(rivals?.byPlayer[seat]?.outcomes ?? [])]), seaKnockouts };
    },
    roster25(): Roster25Record | undefined {
      if (!dex || !latest) return undefined;
      const state: GameState = latest, seats = Object.keys(state.players).map(Number).sort((a, b) => a - b), regional = new Set(dex.speciesIds);
      const pokedex = (seat: number) => Object.values(state.expansion?.world.players[seat]?.pokedex ?? {});
      return { dex: [...dex.speciesIds], pokedexTarget: state.expansion?.world.victory.targetDocumentedSpecies ?? 0,
        recruits: (content.roster?.recruitSlots ?? []).map(item => `${item.slot}:${item.speciesId ?? '-'}:${item.level}`),
        starters: seats.map(seat => state.players[seat].starterId), peakSpecies: seats.map(seat => peakSpecies.get(seat) ?? {}),
        registered: seats.map(seat => [...state.players[seat].registeredSpeciesIds].sort()),
        documented: seats.map(seat => pokedex(seat).filter(record => record.observed && (record.battled || record.captured) && regional.has(record.speciesId)).length),
        appealTotal: seats.map(seat => Math.round(appeal.get(seat)?.total ?? 0)), appealSpecies: seats.map(seat => Math.round(appeal.get(seat)?.species ?? 0)) };
    },
    world26(): World26Record | undefined {
      if (!v26 || !latest) return undefined;
      const state: GameState = latest, seats = Object.keys(state.players).map(Number).sort((a, b) => a - b), history = state.expansion?.civilization.championship.history ?? [];
      const row = (seat: number) => counts.get(seat) ?? { gym: 0, gymWins: 0, guard: 0, guardWins: 0, spar: 0, serious: 0, won: 0 };
      return { gymChallenges: seats.map(seat => row(seat).gym), gymWins: seats.map(seat => row(seat).gymWins), guardianChallenges: seats.map(seat => row(seat).guard),
        guardianWins: seats.map(seat => row(seat).guardWins), duels: seats.map(seat => ({ spar: row(seat).spar, serious: row(seat).serious, won: row(seat).won })),
        conferenceRival: seats.map(seat => state.expansion?.rivals?.byPlayer[seat]?.conference ?? null),
        seasons: history.length, seasonsWonByCivs: history.filter(season => season.championPlayerId !== null).length,
        league: history.map(season => ({ season: season.season, round: season.round, champion: season.championEntrantId,
          entrantIds: season.entrants.map(entrant => entrant.entrantId), entrants: season.entrants.map(entrant => entrant.name ?? entrant.entrantId) })) };
    },
    vision(): VisionRecord | undefined {
      if (!visionState) return undefined;
      const seats = Object.keys((visionState as GameState).players).map(Number).sort((a, b) => a - b);
      return { explored, firstContact: seats.map(seat => contact.get(seat) ?? null), unitLosses: seats.map(seat => losses.get(seat) ?? 0) };
    },
    onState(state: GameState) {
      trackVision(state);
      if (dex) latest = state;
      if (v26) track26(state);
      if (v24) track(state);
      if (lastRound > 0 && state.round !== lastRound) sample(lastRound, state, false);
      lastRound = state.round;
      if (state.outcome) sample(state.round, state, true);
    },
  };
}

export type BalanceJob = { case: BalanceCase; patch: Record<string, JsonValue> | null; file: string };
const overridesCache = new Map<string, LeaderCaseOverrides>();
function overridesFor(job: BalanceJob): LeaderCaseOverrides {
  if (!job.patch) return {};
  const base = contentFor(job.case.setup), key = `${base.version}:${canonicalSerialize(job.patch)}`;
  if (!overridesCache.has(key)) {
    const { content, ai } = parsePatch(job.patch, base);
    overridesCache.set(key, { content, ai });
  }
  return overridesCache.get(key)!;
}
/** Plays one game and writes its record (no timing inside, so the file only depends on the case and the patch). */
export function playJob(job: BalanceJob): { status: LeaderGameResult['status'] } {
  const overrides = overridesFor(job), content = overrides.content ?? contentFor(job.case.setup);
  const observer = createObserver(content);
  const pace = createPace27Observer(content), diagnostics = createDiagnosticObserver(content);
  const result = simulateLeaderCase(job.case, state => {
    observer.onState(state);
    diagnostics.onState(state);
  }, overrides, (before, after, events) => {
    pace.onStep(before, after, events);
    diagnostics.onStep(before, after, events);
  });
  const world24 = observer.world24(), roster25 = observer.roster25(), world26 = observer.world26(), vision = observer.vision();
  const pace27 = pace.record(Array.from({ length: job.case.setup.players.length }, (_, seat) => seat));
  const record: BalanceGameRecord = { schemaVersion: 1, case: job.case, result, diagnostics: diagnostics.record(), samples: observer.samples, curves: observer.curves, ...(world24 ? { world24 } : {}),
    ...(roster25 ? { roster25 } : {}), ...(world26 ? { world26 } : {}), pace27, ...(vision ? { vision } : {}) };
  writeFileSync(job.file, JSON.stringify(record) + '\n');
  return { status: result.status };
}

type WorkerReply = { type: 'done'; index: number; status: LeaderGameResult['status']; ms: number } | { type: 'error'; index: number; error: string };
const SCRIPT = fileURLToPath(import.meta.url);
/** The caller may release its output lock only after every started child has closed. */
export function runJobs(jobs: readonly BalanceJob[], workers: number, onDone?: (done: number, total: number, job: BalanceJob, status: string, ms: number) => void,
  signal?: AbortSignal): Promise<{ status: LeaderGameResult['status']; ms: number }[]> {
  const results: { status: LeaderGameResult['status']; ms: number }[] = new Array(jobs.length);
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (jobs.length === 0) return Promise.resolve(results);
  return new Promise((resolvePromise, reject) => {
    let next = 0, done = 0, stopping = false;
    let failure: Error | undefined, timer: NodeJS.Timeout | undefined;
    const live = new Set<ChildProcess>();
    const finish = () => {
      if (live.size) return;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else resolvePromise(results);
    };
    const fail = (error: Error) => {
      if (failure) return;
      failure = error;
      stopping = true;
      clearTimeout(timer);
      // A successful kill() only means the signal was sent. Keep waiting for close after escalation.
      for (const child of live) child.kill('SIGTERM');
      timer = setTimeout(() => {
        for (const child of live) child.kill('SIGKILL');
      }, 250);
      finish();
    };
    const abort = () => fail(signal!.reason);
    const send = (child: ChildProcess, message: object) => {
      try { child.send(message, error => { if (error) fail(error); }); }
      catch (error) { fail(error as Error); }
    };
    const dispatch = (child: ChildProcess) => {
      if (stopping || next >= jobs.length) return;
      const index = next++;
      send(child, { type: 'job', index, job: jobs[index] });
    };
    signal?.addEventListener('abort', abort);
    const receive = (child: ChildProcess, message: WorkerReply) => {
      if (stopping) return;
      if (message.type === 'error') { fail(new Error(`${jobs[message.index].case.id}: ${message.error}`)); return; }
      results[message.index] = { status: message.status, ms: message.ms };
      done++;
      try { onDone?.(done, jobs.length, jobs[message.index], message.status, message.ms); }
      catch (error) { fail(error as Error); return; }
      if (stopping) return;
      if (done < jobs.length) { dispatch(child); return; }
      stopping = true;
      if (signal) timer = setTimeout(() => fail(new Error('worker shutdown timed out')), 1000);
      for (const worker of live) if (worker.connected && !failure) send(worker, { type: 'exit' });
    };
    try {
      for (let count = 0; !stopping && count < Math.min(workers, jobs.length); count++) {
        const child = fork(SCRIPT, ['--worker'], { execArgv: ['--disable-warning=ExperimentalWarning'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
        live.add(child);
        child.on('error', fail);
        child.once('close', (code, cause) => {
          live.delete(child);
          // close follows exit, or a failed spawn (which may never emit exit).
          if (!failure && (!stopping || code !== 0)) fail(new Error(`worker exited ${stopping ? 'during shutdown' : 'early'} (code ${code}, signal ${cause})`));
          else finish();
        });
        child.on('message', (message: WorkerReply) => receive(child, message));
        dispatch(child);
      }
    } catch (error) { fail(error as Error); }
  });
}
function workerMain(): void {
  process.on('message', (message: { type: 'job'; index: number; job: BalanceJob } | { type: 'exit' }) => {
    if (message.type === 'exit') { process.disconnect?.(); return; }
    const started = process.hrtime.bigint();
    try {
      const { status } = playJob(message.job);
      process.send!({ type: 'done', index: message.index, status, ms: Number((process.hrtime.bigint() - started) / 1_000_000n) } satisfies WorkerReply);
    } catch (error) {
      process.send!({ type: 'error', index: message.index, error: String((error as Error)?.stack ?? error) } satisfies WorkerReply);
    }
  });
}

export type BalanceManifest = {
  schemaVersion: 1;
  checkpoint?: { fingerprint: string; selection: string[] | null };
  tool: 'tools/balance-run.ts';
  command: string[];
  gitHead: string | null;
  gitDirty: boolean | null;
  node: string;
  preset: string;
  config: BalanceConfig;
  seedsText: string;
  patch: { file: string | null; sha256: string; value: Record<string, JsonValue> } | null;
  observerVersion?: string;
  rulesVersion?: string;
  contentVersion: string;
  games: number;
  scheduleSha256: string;
  workers: number;
  started: string;
  finished: string | null;
  wallSeconds: number | null;
  cpuSeconds: number | null;
  statuses: Record<string, number> | null;
  gameMs: Record<string, number> | null;
};
function git(args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd: dirname(SCRIPT), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}
export type RunInput = { preset: string; config: BalanceConfig; workers: number; command: string[];
  patch?: { file: string | null; value: Record<string, JsonValue> } | null };

/** Resolve the same schedule and patch without touching an existing run. */
export function describeRun(out: string, input: RunInput, selection?: string[]): { manifest: BalanceManifest; jobs: BalanceJob[] } {
  const directory = resolve(out);
  const all = balanceCases(input.config);
  const cases = selection ? all.filter(item => selection.includes(item.id)) : all;
  if (!cases.length || (selection && cases.length !== selection.length)) throw new Error('empty, duplicate or unknown case selection');
  const stock = contentFor(cases[0].setup);
  // Validate before creating anything.
  const parsed = input.patch ? parsePatch(input.patch.value, stock) : null;
  const head = git(['rev-parse', 'HEAD']), status = git(['status', '--porcelain', '--untracked-files=no']);
  const manifest: BalanceManifest = {
    schemaVersion: 1, tool: 'tools/balance-run.ts', command: input.command, gitHead: head, gitDirty: status === null ? null : status.length > 0,
    node: process.version, preset: input.preset, config: input.config, seedsText: formatSeeds(input.config.seeds),
    patch: input.patch && parsed ? { file: input.patch.file, sha256: parsed.sha256, value: parsed.patch } : null,
    observerVersion: OBSERVER_VERSION, rulesVersion: gameVersions().rulesVersion, contentVersion: stock.version, games: cases.length,
    scheduleSha256: createHash('sha256').update(canonicalSerialize(JSON.parse(JSON.stringify(cases)) as JsonValue)).digest('hex'),
    workers: input.workers, started: new Date().toISOString(), finished: null, wallSeconds: null, cpuSeconds: null, statuses: null, gameMs: null,
  };
  const patch = parsed ? parsed.patch : null;
  return { manifest, jobs: cases.map(item => ({ case: item, patch, file: resolve(directory, 'games', `${item.id}.json`) })) };
}
/** Creates `out` only after validation, refusing an existing path. */
export function prepareRun(out: string, input: RunInput): ReturnType<typeof describeRun> {
  const directory = resolve(out);
  if (existsSync(directory)) throw new Error(`${directory} already exists; use a new --out directory`);
  const run = describeRun(out, input);
  mkdirSync(dirname(directory), { recursive: true });
  mkdirSync(directory);
  mkdirSync(resolve(directory, 'games'));
  writeFileSync(resolve(directory, 'manifest.json'), JSON.stringify(run.manifest, null, 2) + '\n');
  return run;
}
export function readGameRecord(file: string): BalanceGameRecord {
  return JSON.parse(readFileSync(file, 'utf8')) as BalanceGameRecord;
}
/** Derives `metrics.jsonl` and `curves.jsonl` from the game files (case order) and completes the manifest. */
export function finalizeRun(out: string, manifest: BalanceManifest, jobs: readonly BalanceJob[], timings: readonly { status: string; ms: number }[], wallMs: number): BalanceManifest {
  const directory = resolve(out), metrics: ReturnType<typeof gameMetrics>[] = [], curves: string[] = [];
  for (const job of jobs) {
    const record = readGameRecord(job.file);
    metrics.push(gameMetrics(record));
    for (const row of gameCurveRows(record)) curves.push(JSON.stringify(row));
  }
  if (!manifest.checkpoint) writeFileSync(resolve(directory, 'diagnostics.json'), JSON.stringify(diagnosticSummary(metrics), null, 2) + '\n');
  writeFileSync(resolve(directory, 'metrics.jsonl'), metrics.map(row => JSON.stringify(row) + '\n').join(''));
  writeFileSync(resolve(directory, 'curves.jsonl'), curves.map(line => line + '\n').join(''));
  const statuses: Record<string, number> = {};
  for (const timing of timings) statuses[timing.status] = (statuses[timing.status] ?? 0) + 1;
  const finished: BalanceManifest = { ...manifest, finished: new Date().toISOString(), wallSeconds: Math.round(wallMs / 100) / 10,
    cpuSeconds: Math.round(timings.reduce((sum, timing) => sum + timing.ms, 0) / 100) / 10, statuses,
    gameMs: Object.fromEntries(jobs.map((job, index) => [job.case.id, timings[index].ms])) };
  writeFileSync(resolve(directory, 'manifest.json'), JSON.stringify(finished, null, 2) + '\n');
  return finished;
}
/** Only the CLI owns process signals. Keep the outer lock until runJobs has reaped every worker. */
export async function runWorkerCli(main: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const controller = new AbortController();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  let interrupted: NodeJS.Signals | undefined;
  const interrupt = (signal: NodeJS.Signals) => {
    if (interrupted) return;
    interrupted = signal;
    controller.abort(new Error(`balance interrupted by ${signal}`));
  };
  for (const name of signals) process.on(name, interrupt);
  try {
    await main(controller.signal);
  } catch (error) {
    // A later signal during failure cleanup must not hide the original worker error.
    if (!interrupted || error !== controller.signal.reason) throw error;
  } finally {
    for (const name of signals) process.off(name, interrupt);
  }
  if (interrupted) process.kill(process.pid, interrupted);
}

export async function runBalance(input: { out: string; preset: string; config: BalanceConfig; workers: number; command?: string[];
  patch?: { file: string | null; value: Record<string, JsonValue> } | null; log?: (line: string) => void }, signal?: AbortSignal): Promise<BalanceManifest> {
  const started = Date.now();
  const { manifest, jobs } = prepareRun(input.out, { ...input, command: input.command ?? [] });
  const timings = await runJobs(jobs, input.workers, (done, total, job, status) => input.log?.(`${done}/${total} ${job.case.id} ${status}`), signal);
  return finalizeRun(input.out, manifest, jobs, timings, Date.now() - started);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--worker') workerMain();
  else await runWorkerCli(async signal => {
    const flags = parseBalanceArgs(process.argv.slice(2));
    const patch = flags.patch ? { file: resolve(flags.patch), value: JSON.parse(readFileSync(flags.patch, 'utf8')) as Record<string, JsonValue> } : null;
    const manifest = await runBalance({ out: flags.out, preset: flags.preset, config: flags.config, workers: flags.workers, patch,
      command: ['node', 'tools/balance-run.ts', ...process.argv.slice(2)], log: line => console.log(line) }, signal);
    console.log(JSON.stringify({ out: resolve(flags.out), games: manifest.games, statuses: manifest.statuses, wallSeconds: manifest.wallSeconds, cpuSeconds: manifest.cpuSeconds }));
    if (Object.keys(manifest.statuses ?? {}).some(status => status !== 'completed')) process.exitCode = 1;
  });
}
