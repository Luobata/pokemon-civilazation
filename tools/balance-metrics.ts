/**
 * Balance metrics (docs/design/review-2026-11/4-balance.md §3.1, §5): per-game rows derived from a `balance-run` game record,
 * aggregate estimates with intervals, the §5 acceptance lines and the November targets. Pure functions only.
 */
import type { AiPersonality, GameOutcome } from '../src/core/model.ts';
import type { LeaderId } from '../src/content/leaders.ts';
import { LEADER_IDS } from '../src/content/leaders.ts';
import { COMBAT_ROLES } from './telemetry.ts';
import type { CombatRole } from './telemetry.ts';
import { wilson95 } from './statistics.ts';
import type { BalanceGameRecord, BalanceManifest, CurveSeat, Diagnostics, OpeningSeat, Siege } from './balance-run.ts';

export type OutcomeKind = GameOutcome['kind'];
export const OUTCOME_KINDS: readonly OutcomeKind[] = ['conquest', 'score', 'pokedex', 'contest', 'faith', 'championship', 'origin', 'playerDefeat'];
export const SNOWBALL_ROUNDS = [30, 60, 100] as const;
export type SeatMetrics = {
  seat: number;
  leaderId: LeaderId;
  personality: AiPersonality;
  /** Win credit: 1 for a sole winner, 1/k for a k-way split, 0 otherwise. */
  credit: number;
  rank: number;
  score: number;
  cities: number;
  peakCities: number;
  eliminatedRound: number | null;
  /** First end of round at which the civ owned at least 2 / 3 / 4 cities (founded or captured); null = never. */
  secondCity: number | null;
  thirdCity: number | null;
  fourthCity: number | null;
  /** First end of round with at least one researched technology; null = never. */
  firstTech: number | null;
  /** Era index → first round in that era (index 0 = the starting era, round 1). */
  eras: Record<number, number>;
  firstWar: number | null;
  firstCityLost: number | null;
  peakRoles: Record<CombatRole, number>;
  /** v25 (roster-v25 §4.3): starter, peak own Pokémon per species, species registered and regional species documented at the end. */
  starter?: string;
  peakSpecies?: Record<string, number>;
  registered?: number;
  documented?: number;
  /** fullscreen-map.md phase 5 (records with `vision`): share of the map explored at rounds 20 / 40, first contact round, Pokémon lost. */
  explored20?: number | null;
  explored40?: number | null;
  firstContact?: number | null;
  unitLosses?: number;
  opening?: Omit<OpeningSeat, 'settlements'>;
  gold?: ReturnType<typeof goldMetrics>;
};
/** v25: the game's regional Pokédex and how much of it was used (any seat trained, captured or evolved into it = registered). */
export type RosterMetrics = { dex: string[]; pokedexTarget: number; emptySlots: number; fallbackSlots: number; unused: number; appealTotal: number; appealSpecies: number };
export type GameMetrics = {
  id: string;
  seed: number;
  group: string;
  rotation: number;
  roundLimit: number;
  status: 'completed' | 'defect' | 'aborted';
  exception: boolean;
  outcome: OutcomeKind | null;
  winners: number[];
  endRound: number;
  eliminated: number;
  /** Rounds of the first war declaration, first attack on a civilization's city, first civilization city captured. */
  firstWar: number | null;
  firstCityAttack: number | null;
  firstCityLost: number | null;
  /** Unique score leader (alive civs) at the end of rounds 30 / 60 / 100; null if tied or the game ended by then. */
  leaderAt: Record<string, number | null>;
  leaderChanges: number;
  /** Earliest round from which the sole winner led the score every remaining round; null if the winner did not lead at the end. */
  decidedRound: number | null;
  gini: number;
  seats: SeatMetrics[];
  /** v24+: each seat's rival visit outcomes ('defeated' / 'departed'). */
  rivals?: string[][];
  roster?: RosterMetrics;
  diagnostics?: ReturnType<typeof gameDiagnostics>;
};

/** Only samples where the civ is still alive count (an eliminated civ's score, cities and techs are frozen). */
function firstRoundWhere(record: BalanceGameRecord, seatIndex: number, test: (sample: BalanceGameRecord['samples'][number]) => boolean): number | null {
  return record.samples.find(sample => sample.e[seatIndex] === 0 && test(sample))?.r ?? null;
}
export function uniqueLeader(sample: { s: number[]; e: number[] }): number | null {
  let best = -Infinity, leader: number | null = null;
  sample.s.forEach((score, seat) => {
    if (sample.e[seat]) return;
    if (score > best) { best = score; leader = seat; } else if (score === best) leader = null;
  });
  return leader;
}
export function gini(values: readonly number[]): number {
  const total = values.reduce((sum, value) => sum + value, 0);
  if (values.length === 0 || total <= 0) return 0;
  let differences = 0;
  for (const a of values) for (const b of values) differences += Math.abs(a - b);
  return differences / (2 * values.length * total);
}
/** One `metrics.jsonl` row, derived only from the record (case, `simulateLeaderCase` result, round samples). */
export function gameMetrics(record: BalanceGameRecord): GameMetrics {
  const roster = record.roster25, data = record.diagnostics;
  // Historical metrics.jsonl is independently verified byte for byte by verifiedRows.
  // Preserve its shape, including when recomputed from old game files.
  const diagnostics = data?.version && data.seats?.length === record.case.setup.players.length && data.sieges && data.skippedKills
    && data.seats.every((row, index) => row.seat === index && Array.isArray(row.settlements) && row.cities
      && [row.bankruptcies, row.deficitRounds, row.disbands].every(Number.isFinite)) ? data : null;
  const { result, samples } = record, seats = Object.keys(record.case.leaderBySeat).map(Number).sort((a, b) => a - b);
  const civEvents = result.cityEvents.filter(event => event.defenderId >= 0 && event.attackerId >= 0);
  const minimum = (values: number[]) => values.length ? Math.min(...values) : null;
  const leaders = samples.map(uniqueLeader);
  let leaderChanges = 0, previous: number | null = null;
  for (const leader of leaders) {
    if (leader === null) continue;
    if (previous !== null && leader !== previous) leaderChanges++;
    previous = leader;
  }
  let decidedRound: number | null = null;
  if (result.winners.length === 1 && leaders.at(-1) === result.winners[0]) {
    let index = samples.length - 1;
    while (index > 0 && leaders[index - 1] === result.winners[0]) index--;
    decidedRound = samples[index].r;
  }
  const leaderAt = Object.fromEntries(SNOWBALL_ROUNDS.map(round => {
    const sample = samples.find(item => item.r === round);
    return [String(round), sample && !sample.final && result.round > round ? uniqueLeader(sample) : null];
  }));
  return {
    id: record.case.id, seed: record.case.seed, group: record.case.group, rotation: record.case.rotation, roundLimit: record.case.setup.roundLimit ?? 100,
    status: result.status, exception: result.exception !== null, outcome: result.outcomeKind, winners: result.winners, endRound: result.round,
    eliminated: result.eliminatedSeats.length,
    ...(diagnostics ? { diagnostics: gameDiagnostics(record, diagnostics) } : {}),
    firstWar: minimum(result.warEpisodes.map(episode => episode.startRound)),
    firstCityAttack: minimum(civEvents.map(event => event.round)),
    firstCityLost: minimum(civEvents.filter(event => event.captured).map(event => event.round)),
    leaderAt, leaderChanges, decidedRound, gini: gini(result.ranking.map(score => score.total)),
    seats: seats.map((seat, index) => {
      const leaderId = record.case.leaderBySeat[seat], activity = result.activityByLeader[leaderId], score = result.scoreByLeader[leaderId];
      const progression = result.progressionBySeat.find(row => row.seat === seat);
      const eliminatedRound = result.eliminations.find(item => item.playerId === seat)?.round ?? null;
      const row = diagnostics?.seats[index];
      const cityRound = (count: number) => firstRoundWhere(record, index, sample => sample.c[index] >= count);
      return {
        seat, leaderId, personality: record.case.personalityBySeat[seat], credit: score?.winCredit ?? 0, rank: score?.rank ?? seats.length,
        score: score?.total ?? 0, cities: score?.cities ?? 0, peakCities: activity?.peakCities ?? 0,
        eliminatedRound,
        ...(row ? { opening: openingMetrics(row), gold: goldMetrics(row, eliminatedRound) } : {}),
        secondCity: cityRound(2), thirdCity: cityRound(3), fourthCity: cityRound(4),
        firstTech: firstRoundWhere(record, index, sample => sample.t[index] >= 1),
        eras: { ...(progression?.eraArrivalRounds ?? {}) },
        firstWar: minimum(result.warEpisodes.filter(episode => episode.a === seat || episode.b === seat).map(episode => episode.startRound)),
        firstCityLost: minimum(civEvents.filter(event => event.captured && event.defenderId === seat).map(event => event.round)),
        peakRoles: { ...(activity?.peakCombatUnitsByRole ?? Object.fromEntries(COMBAT_ROLES.map(role => [role, 0])) as Record<CombatRole, number>) },
        ...(roster ? { starter: roster.starters[index], peakSpecies: { ...roster.peakSpecies[index] }, registered: roster.registered[index].length, documented: roster.documented[index] } : {}),
        ...(record.vision ? { explored20: record.vision.explored['20']?.[index] ?? null, explored40: record.vision.explored['40']?.[index] ?? null,
          firstContact: record.vision.firstContact[index], unitLosses: record.vision.unitLosses[index] } : {}),
      };
    }),
    ...(record.world24 ? { rivals: record.world24.rivalOutcomes.map(row => [...row]) } : {}),
    ...(roster ? { roster: rosterMetrics(roster) } : {}),
  };
}
function openingMetrics({ settlements, ...opening }: OpeningSeat) {
  void settlements;
  return opening;
}
function rosterMetrics(roster: NonNullable<BalanceGameRecord['roster25']>): RosterMetrics {
  const registered = new Set(roster.registered.flat()), levels = roster.recruits.map(item => Number(item.split(':')[2]));
  return { dex: [...roster.dex], pokedexTarget: roster.pokedexTarget, emptySlots: levels.filter(level => level === 6).length,
    fallbackSlots: levels.filter(level => level > 1 && level < 6).length, unused: roster.dex.filter(id => !registered.has(id)).length,
    appealTotal: roster.appealTotal.reduce((sum, value) => sum + value, 0), appealSpecies: roster.appealSpecies.reduce((sum, value) => sum + value, 0) };
}
export type CurveRow = Omit<CurveSeat, 'seat'> & { id: string; seed: number; group: string; round: number; seat: number; leaderId: LeaderId; personality: AiPersonality };
/** `curves.jsonl` rows: one per game × snapshot round (every 10) × seat. */
export function gameCurveRows(record: BalanceGameRecord): CurveRow[] {
  return record.curves.flatMap(point => point.seats.map(seat => ({ id: record.case.id, seed: record.case.seed, group: record.case.group, round: point.round,
    leaderId: record.case.leaderBySeat[seat.seat], personality: record.case.personalityBySeat[seat.seat], ...seat })));
}

// ---------------------------------------------------------------- statistics

/** Linear-interpolation quantile (type 7) of finite or infinite values; any +∞ at the upper neighbour gives +∞. */
export function quantile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b), h = (sorted.length - 1) * p, lo = Math.floor(h), hi = Math.ceil(h);
  if (!Number.isFinite(sorted[hi])) return Infinity;
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (h - lo);
}
export const median = (values: readonly number[]) => quantile(values, 0.5);
export const meanOf = (values: readonly number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
/** Never reached counts as +∞ (so the median says "half the civs got there by round X"). */
export const orNever = (value: number | null) => value ?? Infinity;
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const BOOTSTRAP_RESAMPLES = 2000;
const BOOTSTRAP_SEED = 20261109;
function bySeed(games: readonly GameMetrics[]): Map<number, GameMetrics[]> {
  const groups = new Map<number, GameMetrics[]>();
  for (const game of games) {
    if (!groups.has(game.seed)) groups.set(game.seed, []);
    groups.get(game.seed)!.push(game);
  }
  return groups;
}
function percentileInterval(draws: number[]): [number, number] | null {
  const finite = draws.filter(value => !Number.isNaN(value));
  if (finite.length < BOOTSTRAP_RESAMPLES / 2) return null;
  return [quantile(finite, 0.025)!, quantile(finite, 0.975)!];
}
/**
 * 95% percentile interval from a seed-cluster bootstrap: maps are shared by every game of a seed, so seeds (not games) are
 * resampled. With a second sample on the same seeds the resampled seeds are shared (paired); otherwise independent.
 */
export function bootstrapInterval(games: readonly GameMetrics[], statistic: (games: GameMetrics[]) => number | null,
  other?: readonly GameMetrics[]): [number, number] | null {
  const random = mulberry32(BOOTSTRAP_SEED), groups = bySeed(games), seeds = [...groups.keys()].sort((a, b) => a - b);
  const otherGroups = other ? bySeed(other) : null, otherSeeds = otherGroups ? [...otherGroups.keys()].sort((a, b) => a - b) : [];
  const paired = otherGroups !== null && seeds.length === otherSeeds.length && seeds.every((seed, index) => seed === otherSeeds[index]);
  if (seeds.length < 2 || (otherGroups && otherSeeds.length < 2)) return null;
  const draw = (keys: number[], source: Map<number, GameMetrics[]>, picks: number[]) => picks.flatMap(pick => source.get(keys[pick])!);
  const draws: number[] = [];
  for (let resample = 0; resample < BOOTSTRAP_RESAMPLES; resample++) {
    const picks = seeds.map(() => Math.floor(random() * seeds.length));
    const value = statistic(draw(seeds, groups, picks));
    if (!otherGroups) { draws.push(value ?? NaN); continue; }
    const otherPicks = paired ? picks : otherSeeds.map(() => Math.floor(random() * otherSeeds.length));
    const base = statistic(draw(otherSeeds, otherGroups, otherPicks));
    draws.push(value === null || base === null ? NaN : value - base);
  }
  return percentileInterval(draws);
}
/** Newcombe's hybrid score interval for p1 − p2 from the two Wilson intervals. */
export function newcombeInterval(s1: number, n1: number, s2: number, n2: number): [number, number] | null {
  const a = wilson95(s1, n1), b = wilson95(s2, n2);
  if (!a || !b) return null;
  const p1 = s1 / n1, p2 = s2 / n2, d = p1 - p2;
  return [d - Math.sqrt((p1 - a[0]) ** 2 + (b[1] - p2) ** 2), d + Math.sqrt((a[1] - p1) ** 2 + (p2 - b[0]) ** 2)];
}

// ---------------------------------------------------------------- measures

export type Measure = {
  id: string;
  label: string;
  unit: 'share' | 'round' | 'number';
  /** Shares: successes / n (Wilson interval). */
  share?: (games: GameMetrics[]) => { successes: number; n: number };
  /** Everything else: a statistic with a seed-cluster bootstrap interval. */
  value?: (games: GameMetrics[]) => number | null;
  sample?: (games: GameMetrics[]) => number[];
  note?: string;
};
export type Estimate = { id: string; value: number | null; interval: [number, number] | null; n: number; successes?: number; method: 'wilson' | 'bootstrap' };
const completed = (games: GameMetrics[]) => games.filter(game => game.status === 'completed');
const civs = (games: GameMetrics[]) => completed(games).flatMap(game => game.seats);
const shareOf = (games: GameMetrics[], test: (game: GameMetrics) => boolean) => ({ successes: completed(games).filter(test).length, n: completed(games).length });
function outcomeShares(games: GameMetrics[]): Map<OutcomeKind, number> {
  const valid = completed(games), shares = new Map<OutcomeKind, number>();
  for (const kind of OUTCOME_KINDS) shares.set(kind, valid.length ? valid.filter(game => game.outcome === kind).length / valid.length : 0);
  return shares;
}
export function roleShares(games: GameMetrics[]): Record<CombatRole, number> | null {
  const totals = Object.fromEntries(COMBAT_ROLES.map(role => [role, 0])) as Record<CombatRole, number>;
  for (const seat of civs(games)) for (const role of COMBAT_ROLES) totals[role] += seat.peakRoles[role] ?? 0;
  const sum = COMBAT_ROLES.reduce((total, role) => total + totals[role], 0);
  return sum ? Object.fromEntries(COMBAT_ROLES.map(role => [role, totals[role] / sum])) as Record<CombatRole, number> : null;
}
const leaderWon = (round: number) => (games: GameMetrics[]) => {
  const eligible = completed(games).filter(game => game.leaderAt[String(round)] !== null);
  return { successes: eligible.filter(game => game.winners.includes(game.leaderAt[String(round)]!)).length, n: eligible.length };
};
const civMedian = (pick: (seat: SeatMetrics) => number | null, filter: (seat: SeatMetrics) => boolean = () => true) =>
  (games: GameMetrics[]) => median(civs(games).filter(filter).map(seat => orNever(pick(seat))));
const reachedMedian = (pick: (seat: SeatMetrics) => number | null) =>
  (games: GameMetrics[]) => median(civs(games).map(pick).filter((value): value is number => value !== null));
const civNever = (pick: (seat: SeatMetrics) => number | null) => (games: GameMetrics[]) =>
  ({ successes: civs(games).filter(seat => pick(seat) === null).length, n: civs(games).length });
const gameMedian = (pick: (game: GameMetrics) => number | null) => (games: GameMetrics[]) => median(completed(games).map(game => orNever(pick(game))));
const eraArrival = (index: number) => (seat: SeatMetrics) => seat.eras[index] ?? null;
const rosterGames = (games: GameMetrics[]) => completed(games).filter(game => game.roster);
/** v25: each species' share of all peak own-Pokémon counts (seats' peaks summed), largest first. */
export function speciesPeakShares(games: GameMetrics[]): [string, number][] {
  const totals = new Map<string, number>();
  for (const seat of rosterGames(games).flatMap(game => game.seats)) for (const [id, count] of Object.entries(seat.peakSpecies ?? {})) totals.set(id, (totals.get(id) ?? 0) + count);
  const sum = [...totals.values()].reduce((total, value) => total + value, 0);
  return sum ? [...totals].map(([id, value]) => [id, value / sum] as [string, number]).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)) : [];
}
const rivalVisit = (visit: number) => (games: GameMetrics[]) => {
  const rows = completed(games).flatMap(game => (game.rivals ?? []).map(row => row[visit]).filter((outcome): outcome is string => outcome !== undefined));
  return { successes: rows.filter(outcome => outcome === 'defeated').length, n: rows.length };
};
/** v25: standard deviation, across regional Pokédexes (seed × rotation), of each starter's win rate; mean over the three starters. */
export function starterWinSpread(games: GameMetrics[]): number | null {
  const groups = new Map<string, SeatMetrics[]>();
  for (const game of rosterGames(games)) groups.set(game.roster!.dex.join(), [...(groups.get(game.roster!.dex.join()) ?? []), ...game.seats]);
  const spreads = ['bulbasaur', 'charmander', 'squirtle'].flatMap(starter => {
    const rates = [...groups.values()].map(seats => seats.filter(seat => seat.starter === starter)).filter(seats => seats.length >= 2)
      .map(seats => seats.reduce((sum, seat) => sum + seat.credit, 0) / seats.length);
    if (rates.length < 2) return [];
    const mean = rates.reduce((sum, rate) => sum + rate, 0) / rates.length;
    return [Math.sqrt(rates.reduce((sum, rate) => sum + (rate - mean) ** 2, 0) / (rates.length - 1))];
  });
  return spreads.length ? spreads.reduce((sum, value) => sum + value, 0) / spreads.length : null;
}

function scoreAt40(record: BalanceGameRecord) {
  const sample = record.samples.find(row => row.r === 40), n = record.case.setup.players.length;
  if (record.result.status !== 'completed') return { reason: 'failed', ratio: null };
  if (record.result.round < 40) return { reason: 'endedBefore40', ratio: null };
  if (record.result.round === 40 || sample?.final) return { reason: 'endedAt40', ratio: null };
  if (!sample || sample.e?.length !== n || sample.s?.length !== n || sample.e.some(e => e !== 0 && e !== 1)) return { reason: 'missing', ratio: null };
  const scores = sample.s.filter((_, i) => sample.e[i] === 0);
  if (scores.length < 2) return { reason: 'tooFewAlive', ratio: null };
  if (!scores.every(Number.isFinite)) return { reason: 'missing', ratio: null };
  const low = Math.min(...scores);
  if (low <= 0) return { reason: low === 0 ? 'zero' : 'negative', ratio: null };
  return { reason: 'valid', ratio: Math.max(...scores) / low };
}

function goldMetrics(row: OpeningSeat, eliminated: number | null) {
  let zero = 0, negative = 0, streak = 0, longest = 0, previous = 0;
  for (const { round, income, upkeep } of row.settlements) {
    if (income === upkeep) zero++;
    if (income < upkeep) negative++;
    streak = income > upkeep ? 0 : round === previous + 1 ? streak + 1 : 1;
    previous = round;
    longest = Math.max(streak, longest);
  }
  const rounds = row.settlements.length, earlyDeath = eliminated !== null && eliminated <= 30;
  const complete = !earlyDeath && rounds === 30 && row.settlements.every((item, i) => item.round === i + 1);
  return { rounds, complete, earlyDeath, zero, negative, nonPositive: zero + negative, longest,
    bankruptcies: row.bankruptcies, deficitRounds: row.deficitRounds, disbands: row.disbands };
}

function gameDiagnostics(record: BalanceGameRecord, data: Diagnostics) {
  const { version, sieges, skippedKills } = data;
  return { version, score40: scoreAt40(record), sieges, skippedKills: skippedKills.length,
    guardrails: record.curves.filter(point => point.round === 60 || point.round === 100)
      .map(point => ({ round: point.round, alive: point.seats.filter(seat => seat.alive).map(({ treasury, army }) => ({ treasury, army })) })) };
}

const distribution = (values: number[]) => ({ n: values.length, median: median(values), p90: quantile(values, 0.9) });
const rate = (count: number, n: number) => ({ count, n, rate: n ? count / n : null });
function counts<T extends string>(keys: readonly T[], values: readonly T[]) {
  return Object.fromEntries(keys.map(key => [key, values.filter(value => value === key).length])) as Record<T, number>;
}
function seatDiagnostics(seats: SeatMetrics[]) {
  const rows = seats.flatMap(seat => seat.opening ? [seat.opening] : []);
  if (!rows.length) return null;
  const elimination = (round: number) => rate(seats.filter(seat => seat.opening && seat.eliminatedRound !== null && seat.eliminatedRound < round).length, rows.length);
  const buckets = (subset: typeof rows) => counts(['unseenSite', 'waterBlocked', 'settlerBlockedOrKilled', 'resourceShortage'] as const,
    subset.flatMap(row => row.bucket ? [row.bucket] : []));
  const never = rows.filter(row => row.secondCity === null), slow = rows.filter(row => row.secondCity !== null && row.secondCity > 15);
  return { n: rows.length, eliminatedBefore40: elimination(40), eliminatedBefore80: elimination(80),
    neverSecondCity: rate(never.length, rows.length), slowSecondCity: rate(slow.length, rows.length),
    never: buckets(never), slow: buckets(slow),
    cities: Object.fromEntries([10, 20, 40].map(round => [round, distribution(rows.flatMap(row => row.cities[round] == null ? [] : [row.cities[round]]))])),
    firstSettler: counts(['active', 'founded', 'killed', 'disbanded', 'eliminated', 'lost', 'absent'], rows.map(row => row.firstSettler?.fate ?? 'absent')) };
}
const observed = (games: GameMetrics[]) => completed(games).flatMap(game => game.diagnostics ? [game.diagnostics] : []);
const ratios = (games: GameMetrics[]) => observed(games).flatMap(row => row.score40.ratio === null ? [] : [row.score40.ratio]);
const goldRows = (games: GameMetrics[]) => civs(games).flatMap(seat => seat.gold ? [seat.gold] : []);
const fullGold = (games: GameMetrics[]) => goldRows(games).flatMap(row => row.complete ? [row.nonPositive] : []);
function siegeShare(games: GameMetrics[], perGame: boolean) {
  const rows = observed(games);
  if (perGame) return { successes: rows.filter(row => row.sieges.some(s => s.outcome === 'stalled')).length, n: rows.length };
  const segments = rows.flatMap(row => row.sieges).filter(s => s.outcome !== 'censored');
  return { successes: segments.filter(s => s.outcome === 'stalled').length, n: segments.length };
}
function siegeBreakdown(rows: Siege[]) {
  const outcomes = counts(['stalled', 'captured', 'thirdParty', 'peace', 'disengaged', 'relieved', 'censored'], rows.map(row => row.outcome));
  return { ...outcomes, total: rows.length, ...rate(outcomes.stalled, rows.length - outcomes.censored) };
}

/** Descriptive only. No new acceptance thresholds. A legacy row contributes to no new denominator. */
export function diagnosticSummary(games: GameMetrics[]) {
  const rows = observed(games);
  if (!rows.length) return null;
  const seats = civs(games), gold = goldRows(games), dead = gold.filter(row => row.earlyDeath);
  const sum = (key: 'zero' | 'negative' | 'rounds' | 'nonPositive' | 'bankruptcies' | 'deficitRounds' | 'disbands', subset = gold) =>
    subset.reduce((total, row) => total + row[key], 0);
  const sieges = rows.flatMap(row => row.sieges), perGame = siegeShare(games, true);
  const exposed = rows.filter(row => row.sieges.some(s => s.outcome !== 'censored')).length;
  const score40 = distribution(ratios(games)), earlyGold = distribution(fullGold(games)), siege = siegeBreakdown(sieges);
  return {
    observerVersions: [...new Set(rows.map(row => row.version))],
    round40TopToBottomScoreP90: score40.p90, siege1HpStallRate: siege.rate, earlyZeroGoldRoundsMedian: earlyGold.median,
    games: rows.length, missing: completed(games).length - rows.length, failed: games.filter(game => game.status !== 'completed').map(game => game.id),
    score40: { ...score40, ...counts(['endedBefore40', 'endedAt40', 'missing', 'tooFewAlive', 'zero', 'negative', 'valid'], rows.map(row => row.score40.reason)) },
    siege: { ...siege, hp1: siegeBreakdown(sieges.filter(row => row.hp === 1)), hp2to6: siegeBreakdown(sieges.filter(row => row.hp > 1)),
      perGame: rate(perGame.successes, perGame.n), perExposedGame: rate(perGame.successes, exposed),
      skippedKills: rows.reduce((total, row) => total + row.skippedKills, 0) },
    gold: { ...earlyGold, rounds: sum('rounds'), zero: sum('zero'), negative: sum('negative'),
      earlyDeath: { seats: dead.length, ...rate(sum('nonPositive', dead), sum('rounds', dead)), zero: sum('zero', dead), negative: sum('negative', dead) },
      incomplete: gold.filter(row => !row.complete && !row.earlyDeath).length, longest: gold.length ? Math.max(...gold.map(row => row.longest)) : null,
      bankruptcies: sum('bankruptcies'), deficitRounds: sum('deficitRounds'), disbands: sum('disbands') },
    guardrails: Object.fromEntries([60, 100].map(round => {
      const points = rows.flatMap(row => row.guardrails.filter(point => point.round === round)), alive = points.flatMap(point => point.alive);
      return [round, { games: points.length, seats: alive.length, treasuryMedian: median(alive.map(item => item.treasury)),
        totalArmy: alive.length ? alive.reduce((total, item) => total + item.army, 0) : null }];
    })),
    overall: seatDiagnostics(seats),
    bySeat: Object.fromEntries([...new Set(seats.map(row => row.seat))].map(id => [id, seatDiagnostics(seats.filter(row => row.seat === id))])),
    byLeader: Object.fromEntries(leaderTable(games).map(row => [row.key, row.diagnostics])),
  };
}

type Run = { manifest: BalanceManifest; games: GameMetrics[] };
/** Report every changed dimension. Sweep callers may explicitly name the intended treatment. */
export function comparable(a: Run, b: Run, treatments: ('patch' | 'visionOcclusion')[] = []) {
  const differences: string[] = [];
  const left = a.manifest, right = b.manifest;
  for (const key of ['width', 'height', 'players', 'rounds', 'eras', 'gameplay', 'mix', 'dexMode', 'visionOcclusion', 'seeds'] as const) {
    const fallback = key === 'dexMode' ? 'map' : key === 'visionOcclusion' ? 'off' : null;
    if (JSON.stringify(left.config[key] ?? fallback) !== JSON.stringify(right.config[key] ?? fallback)) differences.push(key);
  }
  for (const key of ['observerVersion', 'rulesVersion', 'contentVersion'] as const) if (!left[key] || left[key] !== right[key]) differences.push(key);
  if (left.patch?.sha256 !== right.patch?.sha256) differences.push('patch');
  // An occlusion sweep intentionally changes the setup hash. Check every other seat
  // and scenario field below even when that treatment was requested.
  if (left.scheduleSha256 !== right.scheduleSha256 && !differences.includes('visionOcclusion')) differences.push('schedule');
  if ([left, right].some(run => run.statuses && run.statuses.completed !== run.games)) differences.push('statuses');
  const identity = (game: GameMetrics) => JSON.stringify([game.id, game.seed, game.group, game.rotation, game.roundLimit,
    game.seats.map(row => [row.seat, row.leaderId, row.personality])]);
  const cases = (run: Run) => run.games.map(identity).sort();
  if (JSON.stringify(cases(a)) !== JSON.stringify(cases(b)) || [a, b].some(run =>
    run.games.length !== run.manifest.games || new Set(run.games.map(game => game.id)).size !== run.games.length)) differences.push('cases');
  const failed = (run: Run) => run.games.filter(game => game.status !== 'completed' || game.exception).map(game => game.id);
  if (failed(a).length || failed(b).length) differences.push('failed');
  if ([a, b].some(run => run.games.some(game => !game.diagnostics || game.diagnostics.version !== run.manifest.observerVersion))) differences.push('records');
  const compatible = differences.every(key => treatments.some(treatment => treatment === key));
  const other = new Map(b.games.map(game => [game.id, game]));
  const pairs = compatible ? a.games.flatMap(game => {
    const candidate = game.diagnostics?.score40.ratio, reference = other.get(game.id)?.diagnostics?.score40.ratio;
    return candidate == null || reference == null ? [] : [{ id: game.id, candidate, reference }];
  }) : [];
  return { compatible, differences, failed: { candidate: failed(a), reference: failed(b) },
    paired40: compatible ? { ids: pairs.map(pair => pair.id), candidate: distribution(pairs.map(pair => pair.candidate)),
      reference: distribution(pairs.map(pair => pair.reference)) } : null };
}

export const MEASURES: Measure[] = [
  { id: 'round40TopToBottomScoreMedian', label: 'T40 存活席分比中位', unit: 'number', value: games => median(ratios(games)), sample: ratios },
  { id: 'round40TopToBottomScoreP90', label: 'T40 存活席分比 P90', unit: 'number', value: games => quantile(ratios(games), 0.9), sample: ratios },
  { id: 'siege1HpStallRate', label: '残血围城滞留率（有效段）', unit: 'share', share: games => siegeShare(games, false) },
  { id: 'siege1HpStallGameRate', label: '残血围城滞留率（每局）', unit: 'share', share: games => siegeShare(games, true) },
  { id: 'earlyZeroGoldRoundsMedian', label: '前30轮非正收入轮数中位', unit: 'round', value: games => median(fullGold(games)), sample: fullGold },
  { id: 'earlyZeroGoldRoundsP90', label: '前30轮非正收入轮数 P90', unit: 'round', value: games => quantile(fullGold(games), 0.9), sample: fullGold },
  { id: 'firstTechMedian', label: '第一项科技（每个文明，中位）', unit: 'round', value: civMedian(seat => seat.firstTech), note: '全部文明；从未研究出科技记为 ∞' },
  { id: 'secondCityMedian', label: '第二座城（每个文明，中位）', unit: 'round', value: civMedian(seat => seat.secondCity), note: '全部文明；从未达到记为 ∞' },
  { id: 'explored20Median', label: '第 20 轮探索覆盖率（每个文明，中位）', unit: 'number', value: reachedMedian(seat => seat.explored20 ?? null), note: '已探索格 / 全图格' },
  { id: 'explored40Median', label: '第 40 轮探索覆盖率（每个文明，中位）', unit: 'number', value: reachedMedian(seat => seat.explored40 ?? null), note: '已探索格 / 全图格' },
  { id: 'firstContactMedian', label: '首次接触（每个文明，中位）', unit: 'round', value: civMedian(seat => seat.firstContact ?? null), note: '记忆里第一次有其他文明的城市或单位；从未记为 ∞' },
  { id: 'unitLossesMedian', label: '宝可梦损失（每个文明，中位）', unit: 'number', value: reachedMedian(seat => seat.unitLosses ?? null), note: '被击倒进入休养、移除或被俘的次数' },
  { id: 'thirdCityMedian', label: '第三座城（每个文明，中位）', unit: 'round', value: civMedian(seat => seat.thirdCity), note: '全部文明；从未达到（含被消灭）记为 ∞' },
  { id: 'thirdCityReachedMedian', label: '第三座城（只算达到的文明，中位）', unit: 'round', value: reachedMedian(seat => seat.thirdCity), note: '旧口径，仅供对照' },
  { id: 'fourthCityMedian', label: '第四座城（每个文明，中位）', unit: 'round', value: civMedian(seat => seat.fourthCity) },
  { id: 'neverSecondCity', label: '从未有第二座城的文明', unit: 'share', share: civNever(seat => seat.secondCity) },
  { id: 'neverThirdCity', label: '从未有第三座城的文明', unit: 'share', share: civNever(seat => seat.thirdCity) },
  { id: 'era1Median', label: '第二世代到达（每个文明，中位）', unit: 'round', value: civMedian(eraArrival(1)) },
  { id: 'era2Median', label: '第三世代到达（每个文明，中位）', unit: 'round', value: civMedian(eraArrival(2)) },
  { id: 'era2Reached', label: '到达第三世代的文明', unit: 'share', share: games => ({ successes: civs(games).filter(seat => seat.eras[2] !== undefined).length, n: civs(games).length }) },
  { id: 'firstWarMedian', label: '首次宣战（每局，中位）', unit: 'round', value: gameMedian(game => game.firstWar) },
  { id: 'firstCityAttackMedian', label: '首次攻打文明城市（每局，中位）', unit: 'round', value: gameMedian(game => game.firstCityAttack) },
  { id: 'firstCityLostMedian', label: '首次有文明失城（每局，中位）', unit: 'round', value: gameMedian(game => game.firstCityLost) },
  { id: 'endP10', label: '结束轮 P10', unit: 'round', value: games => quantile(completed(games).map(game => game.endRound), 0.1) },
  { id: 'endMedian', label: '结束轮 中位', unit: 'round', value: games => median(completed(games).map(game => game.endRound)) },
  { id: 'endP90', label: '结束轮 P90', unit: 'round', value: games => quantile(completed(games).map(game => game.endRound), 0.9) },
  { id: 'endMean', label: '结束轮 平均', unit: 'round', value: games => meanOf(completed(games).map(game => game.endRound)) },
  { id: 'fullLength', label: '打满轮数（积分胜利）', unit: 'share', share: games => shareOf(games, game => game.outcome === 'score') },
  { id: 'endedBefore80', label: '第 80 轮前结束（结束轮 < 80）', unit: 'share', share: games => shareOf(games, game => game.endRound < 80) },
  { id: 'endedBy100', label: '第 100 轮内结束', unit: 'share', share: games => shareOf(games, game => game.endRound <= 100) },
  { id: 'conquest', label: '征服份额', unit: 'share', share: games => shareOf(games, game => game.outcome === 'conquest') },
  { id: 'maxVictoryShare', label: '最大单一胜利方式份额', unit: 'share', value: games => completed(games).length ? Math.max(...outcomeShares(games).values()) : null },
  { id: 'victoryKinds5', label: '份额 ≥ 5% 的胜利方式数', unit: 'number', value: games => completed(games).length ? [...outcomeShares(games).values()].filter(share => share >= 0.05).length : null },
  { id: 'leader30Won', label: '第 30 轮领先者最终获胜', unit: 'share', share: leaderWon(30) },
  { id: 'leader60Won', label: '第 60 轮领先者最终获胜', unit: 'share', share: leaderWon(60) },
  { id: 'leader100Won', label: '第 100 轮领先者最终获胜', unit: 'share', share: leaderWon(100) },
  { id: 'leaderChanges', label: '每局领先者更替（平均）', unit: 'number', value: games => meanOf(completed(games).map(game => game.leaderChanges)) },
  { id: 'decidedBy60', label: '第 60 轮已决出（胜者此后一直领先）', unit: 'share', share: games => shareOf(games, game => game.decidedRound !== null && game.decidedRound <= 60) },
  { id: 'decidedBy100', label: '第 100 轮已决出', unit: 'share', share: games => shareOf(games, game => game.decidedRound !== null && game.decidedRound <= 100) },
  { id: 'gini', label: '终局分数基尼系数（平均）', unit: 'number', value: games => meanOf(completed(games).map(game => game.gini)) },
  { id: 'eliminatedPerGame', label: '每局被消灭的文明（平均）', unit: 'number', value: games => meanOf(completed(games).map(game => game.eliminated)) },
  { id: 'peakCities', label: '每文明峰值城数（平均）', unit: 'number', value: games => meanOf(civs(games).map(seat => seat.peakCities)) },
  { id: 'peakCitiesExpansion', label: '扩张型文明峰值城数（平均）', unit: 'number', value: games => meanOf(civs(games).filter(seat => seat.personality === 'expansion').map(seat => seat.peakCities)) },
  { id: 'maxRoleShare', label: '兵种峰值最高单项占比', unit: 'share', value: games => { const shares = roleShares(games); return shares ? Math.max(...Object.values(shares)) : null; } },
  { id: 'navalShare', label: '水面单位峰值占比', unit: 'share', value: games => roleShares(games)?.naval ?? null },
  { id: 'rivalBeaten1', label: '劲敌被击退（第 1 次登场）', unit: 'share', share: rivalVisit(0) },
  { id: 'rivalBeaten2', label: '劲敌被击退（第 2 次登场）', unit: 'share', share: rivalVisit(1) },
  { id: 'rivalBeaten3', label: '劲敌被击退（第 3 次登场）', unit: 'share', share: rivalVisit(2) },
  // v25 regional Pokédex (roster-v25 §4.3); null for older data.
  { id: 'topSpeciesShare', label: '单一物种峰值最高占比', unit: 'share', value: games => speciesPeakShares(games)[0]?.[1] ?? null, note: 'v14 多样性线；只算 v25' },
  { id: 'dexSize', label: '地区图鉴大小（平均）', unit: 'number', value: games => meanOf(rosterGames(games).map(game => game.roster!.dex.length)) },
  { id: 'dexUnusedShare', label: '图鉴里从未被训练 / 捕捉 / 进化得到的物种比例（平均）', unit: 'share',
    value: games => meanOf(rosterGames(games).map(game => game.roster!.unused / game.roster!.dex.length)) },
  { id: 'recruitEmptySlots', label: '每局空招募槽（平均）', unit: 'number', value: games => meanOf(rosterGames(games).map(game => game.roster!.emptySlots)) },
  { id: 'recruitFallbackSlots', label: '每局补位招募槽（平均）', unit: 'number', value: games => meanOf(rosterGames(games).map(game => game.roster!.fallbackSlots)) },
  { id: 'appealFromSpecies', label: '华丽大赛魅力里物种项的份额', unit: 'share', value: games => {
    const rows = rosterGames(games), total = rows.reduce((sum, game) => sum + game.roster!.appealTotal, 0);
    return total ? rows.reduce((sum, game) => sum + game.roster!.appealSpecies, 0) / total : null;
  } },
  { id: 'documentedAtEnd', label: '终局图鉴记录（本地区，每文明中位）', unit: 'number', value: games => median(rosterGames(games).flatMap(game => game.seats.map(seat => seat.documented ?? 0))) },
  { id: 'registeredAtEnd', label: '终局登记物种（每文明中位）', unit: 'number', value: games => median(rosterGames(games).flatMap(game => game.seats.map(seat => seat.registered ?? 0))) },
  { id: 'pokedexTarget', label: '图鉴胜利目标（平均）', unit: 'number', value: games => meanOf(rosterGames(games).map(game => game.roster!.pokedexTarget)) },
  { id: 'starterWinSpread', label: '御三家胜率在不同图鉴之间的标准差（三种平均）', unit: 'share', value: starterWinSpread, note: '> 8 个百分点要查' },
];
const MEASURE_BY_ID = new Map(MEASURES.map(measure => [measure.id, measure]));
export function measure(id: string): Measure {
  const found = MEASURE_BY_ID.get(id);
  if (!found) throw new Error(`Unknown measure ${id}`);
  return found;
}
export function estimate(games: GameMetrics[], id: string): Estimate {
  const item = measure(id);
  if (item.share) {
    const { successes, n } = item.share(games);
    return { id, value: n ? successes / n : null, interval: wilson95(successes, n), n, successes, method: 'wilson' };
  }
  return { id, value: item.value!(games), interval: bootstrapInterval(games, item.value!), n: item.sample ? item.sample(games).length : completed(games).length, method: 'bootstrap' };
}
export type Delta = { value: number | null; interval: [number, number] | null };
/** Candidate − reference with a 95% interval (Newcombe for shares, seed-cluster bootstrap otherwise; paired when the seeds match). */
export function delta(candidate: GameMetrics[], reference: GameMetrics[], id: string): Delta {
  const item = measure(id);
  if (item.share) {
    const a = item.share(candidate), b = item.share(reference);
    return { value: a.n && b.n ? a.successes / a.n - b.successes / b.n : null, interval: newcombeInterval(a.successes, a.n, b.successes, b.n) };
  }
  const a = item.value!(candidate), b = item.value!(reference);
  const value = a === null || b === null ? null : a - b;
  return { value: value === null || Number.isNaN(value) ? null : value, interval: bootstrapInterval(candidate, item.value!, reference) };
}

// ---------------------------------------------------------------- v25 species and regional Pokédex tables (roster-v25 §4.3)

export type SpeciesRow = { id: string; peakShare: number; inDexSeats: number; fieldedRate: number | null; creditSeats: number; winCredit: number | null };
/** Per species: peak share, fielded rate (seats whose dex has it and whose peak army had it), win credit of seats that peaked with ≥ 2. */
export function speciesTable(games: GameMetrics[]): SpeciesRow[] {
  const rows = rosterGames(games), shares = new Map(speciesPeakShares(games));
  const ids = [...new Set(rows.flatMap(game => game.roster!.dex))].sort();
  return ids.map(id => {
    const inDex = rows.filter(game => game.roster!.dex.includes(id)).flatMap(game => game.seats);
    const heavy = inDex.filter(seat => (seat.peakSpecies?.[id] ?? 0) >= 2);
    return { id, peakShare: shares.get(id) ?? 0, inDexSeats: inDex.length, fieldedRate: inDex.length ? inDex.filter(seat => (seat.peakSpecies?.[id] ?? 0) > 0).length / inDex.length : null,
      creditSeats: heavy.length, winCredit: heavy.length ? heavy.reduce((sum, seat) => sum + seat.credit, 0) / heavy.length : null };
  });
}
export type LineDeltaRow = { id: string; inSeats: number; outSeats: number; inRate: number | null; outRate: number | null; delta: number | null; interval: [number, number] | null };
/** Per evolution line: seat win share when the line is in the regional Pokédex minus when it is not (Newcombe interval). */
export function lineWinDeltas(games: GameMetrics[], lines: readonly { id: string; speciesIds: readonly string[] }[]): LineDeltaRow[] {
  const seats = rosterGames(games).flatMap(game => game.seats.map(seat => ({ seat, dex: new Set(game.roster!.dex) })));
  return lines.map(line => {
    const inside = seats.filter(item => line.speciesIds.some(id => item.dex.has(id))), outside = seats.filter(item => !line.speciesIds.some(id => item.dex.has(id)));
    const sum = (rows: typeof seats) => rows.reduce((total, item) => total + item.seat.credit, 0);
    const inRate = inside.length ? sum(inside) / inside.length : null, outRate = outside.length ? sum(outside) / outside.length : null;
    return { id: line.id, inSeats: inside.length, outSeats: outside.length, inRate, outRate, delta: inRate === null || outRate === null ? null : inRate - outRate,
      interval: inside.length && outside.length ? newcombeInterval(sum(inside), inside.length, sum(outside), outside.length) : null };
  });
}

// ---------------------------------------------------------------- outcomes, leaders, personalities

export function outcomeTable(games: GameMetrics[]) {
  const valid = completed(games);
  return OUTCOME_KINDS.map(kind => {
    const count = valid.filter(game => game.outcome === kind).length;
    return { kind, count, n: valid.length, share: valid.length ? count / valid.length : null, interval: wilson95(count, valid.length) };
  }).filter(row => row.count > 0 || !['origin', 'playerDefeat'].includes(row.kind));
}
export type GroupRow = { key: string; appearances: number; credit: number; rate: number | null; interval: [number, number] | null; meanScore: number | null; meanRank: number | null;
  peakCities: number | null; thirdCity: number | null; firstTech: number | null; eliminated: number };
function groupRow(key: string, seats: SeatMetrics[]): GroupRow {
  const credit = seats.reduce((sum, seat) => sum + seat.credit, 0);
  return { key, appearances: seats.length, credit, rate: seats.length ? credit / seats.length : null, interval: wilson95(credit, seats.length),
    meanScore: meanOf(seats.map(seat => seat.score)), meanRank: meanOf(seats.map(seat => seat.rank)), peakCities: meanOf(seats.map(seat => seat.peakCities)),
    thirdCity: median(seats.map(seat => orNever(seat.thirdCity))), firstTech: median(seats.map(seat => orNever(seat.firstTech))),
    eliminated: seats.filter(seat => seat.eliminatedRound !== null).length };
}
export function leaderTable(games: GameMetrics[]): (GroupRow & { diagnostics: ReturnType<typeof seatDiagnostics>; byPersonality: Record<string, { appearances: number; rate: number | null }> })[] {
  const seats = civs(games);
  return LEADER_IDS.map(leaderId => {
    const rows = seats.filter(seat => seat.leaderId === leaderId);
    return { ...groupRow(leaderId, rows), diagnostics: seatDiagnostics(rows), byPersonality: Object.fromEntries((['expansion', 'aggressive', 'conservative'] as const).map(personality => {
      const subset = rows.filter(seat => seat.personality === personality);
      return [personality, { appearances: subset.length, rate: subset.length ? subset.reduce((sum, seat) => sum + seat.credit, 0) / subset.length : null }];
    })) };
  });
}
export function personalityTable(games: GameMetrics[]) {
  const seats = civs(games);
  return (['expansion', 'aggressive', 'conservative'] as const).map(personality => {
    const groupGames = completed(games).filter(game => game.group === personality);
    return { ...groupRow(personality, seats.filter(seat => seat.personality === personality)), games: groupGames.length,
      endMedian: median(groupGames.map(game => game.endRound)), outcomes: Object.fromEntries(OUTCOME_KINDS.map(kind => [kind, groupGames.filter(game => game.outcome === kind).length]).filter(([, count]) => count)) };
  });
}

// ---------------------------------------------------------------- acceptance (§5) and November targets

export type CheckStatus = 'pass' | 'fail' | 'n/a';
export type Check = { id: string; label: string; line: string; measure: string | null; value: number | null; interval: [number, number] | null;
  status: CheckStatus; confidence: 'clear' | 'marginal' | null; detail: string; target?: true };
/** Pass iff the point estimate is inside [min, max]; `marginal` when the 95% interval crosses a bound, `clear` otherwise. */
export function judge(value: number | null, interval: [number, number] | null, min: number | null, max: number | null): { status: CheckStatus; confidence: 'clear' | 'marginal' | null } {
  if (value === null || Number.isNaN(value)) return { status: 'n/a', confidence: null };
  const inside = (x: number) => (min === null || x >= min) && (max === null || x <= max);
  const status: CheckStatus = inside(value) ? 'pass' : 'fail';
  if (!interval) return { status, confidence: null };
  const crosses = (min !== null && interval[0] < min && interval[1] >= min) || (max !== null && interval[0] <= max && interval[1] > max);
  return { status, confidence: crosses ? 'marginal' : 'clear' };
}
type LineDef = { id: string; measure: string; min: number | null; max: number | null; label?: string; target?: true };
/**
 * November targets (README step 1), defined precisely:
 * - first tech ≤ 8: median over every civ in every completed game of the first end of round with ≥ 1 technology (never → ∞);
 * - third city ≤ 22: median over every civ of the first end of round owning ≥ 3 cities, founded or captured (never, including
 *   civs eliminated first or games that ended first → ∞), so a civ that never gets there pushes the median up instead of dropping out;
 * - median end 130–160: median of the final round over completed games.
 */
export const NOVEMBER_TARGETS: LineDef[] = [
  { id: 'target-first-tech', measure: 'firstTechMedian', min: null, max: 8, target: true },
  { id: 'target-third-city', measure: 'thirdCityMedian', min: null, max: 22, target: true },
  { id: 'target-median-end', measure: 'endMedian', min: 130, max: 160, target: true },
];
/** §5 balance-gate lines (4-balance.md); the per-leader / per-personality bands are 0.6–1.4 / 0.8–1.8 of the fair share 1/players. */
export const GATE_LINES: LineDef[] = [
  { id: 'max-victory-share', measure: 'maxVictoryShare', min: null, max: 0.35 },
  { id: 'victory-diversity', measure: 'victoryKinds5', min: 5, max: null },
  { id: 'conquest-share', measure: 'conquest', min: 0.10, max: 0.30 },
  { id: 'full-length-share', measure: 'fullLength', min: 0.10, max: 0.25 },
  { id: 'median-end', measure: 'endMedian', min: 130, max: 160 },
  { id: 'ended-before-80', measure: 'endedBefore80', min: null, max: 0.15 },
  { id: 'round60-leader-wins', measure: 'leader60Won', min: null, max: 0.55 },
  { id: 'leader-changes', measure: 'leaderChanges', min: 3, max: null },
  { id: 'peak-cities', measure: 'peakCities', min: 5, max: null },
  { id: 'peak-cities-expansion', measure: 'peakCitiesExpansion', min: 7, max: null },
  { id: 'second-city-median', measure: 'secondCityMedian', min: null, max: 15 },
  { id: 'never-second-city', measure: 'neverSecondCity', min: null, max: 0.05 },
  { id: 'max-role-share', measure: 'maxRoleShare', min: null, max: 0.35 },
  { id: 'naval-share', measure: 'navalShare', min: 0.04, max: null },
  // v25 (roster-v25 §4.3): no species may hold more than a fifth of the peak armies (n/a for data without species records).
  { id: 'top-species-share', measure: 'topSpeciesShare', min: null, max: 0.20 },
];
function lineText(line: { min: number | null; max: number | null }, unit: Measure['unit']): string {
  const format = (value: number) => unit === 'share' ? `${Math.round(value * 100)}%` : String(value);
  if (line.min !== null && line.max !== null) return `${format(line.min)}–${format(line.max)}`;
  return line.min !== null ? `≥ ${format(line.min)}` : `≤ ${format(line.max!)}`;
}
function lineCheck(games: GameMetrics[], line: LineDef): Check {
  const item = measure(line.measure), result = estimate(games, line.measure);
  return { id: line.id, label: line.label ?? item.label, line: lineText(line, item.unit), measure: line.measure, value: result.value, interval: result.interval,
    ...judge(result.value, result.interval, line.min, line.max), detail: item.note ?? '', ...(line.target ? { target: true as const } : {}) };
}
function bandCheck(id: string, label: string, rows: { key: string; appearances: number; rate: number | null }[], min: number, max: number, expected: readonly string[], applicable: boolean): Check {
  if (!applicable) return { id, label, line: `${Math.round(min * 100)}%–${Math.round(max * 100)}%`, measure: null, value: null, interval: null, status: 'n/a', confidence: null, detail: '只在混合性格局（--mix mixed）里有意义' };
  const missing = expected.filter(key => !rows.some(row => row.key === key && row.appearances > 0));
  const rates = rows.filter(row => row.rate !== null).map(row => row.rate!);
  const failing = rows.filter(row => row.rate === null || row.rate < min || row.rate > max);
  const low = rates.length ? Math.min(...rates) : null, high = rates.length ? Math.max(...rates) : null;
  return { id, label, line: `${Math.round(min * 100)}%–${Math.round(max * 100)}%${expected.length > 3 ? `，${expected.length} 位全部上场` : ''}`, measure: null, value: null,
    interval: low === null || high === null ? null : [low, high], status: missing.length || failing.length ? 'fail' : 'pass', confidence: null,
    detail: [missing.length ? `未上场：${missing.join('、')}` : '', failing.map(row => `${row.key} ${row.rate === null ? '—' : (row.rate * 100).toFixed(1) + '%'}`).join('、')].filter(Boolean).join('；') || '全部在线内' };
}
export function acceptance(games: GameMetrics[], context: { players: number; mix: 'same' | 'mixed' }): { checks: Check[]; targets: Check[] } {
  const fair = 1 / context.players;
  const leaders = leaderTable(games), personalities = personalityTable(games);
  const unhealthy = games.filter(game => game.status !== 'completed' || game.exception).length;
  const checks: Check[] = [
    ...GATE_LINES.map(line => lineCheck(games, line)),
    bandCheck('leader-win-band', '每位领袖胜率（按出场折算）', leaders.map(row => ({ key: row.key, appearances: row.appearances, rate: row.rate })), 0.6 * fair, 1.4 * fair, LEADER_IDS, true),
    bandCheck('personality-win-band', '每种性格在混合局里的胜率', personalities.map(row => ({ key: row.key, appearances: row.appearances, rate: row.rate })), 0.8 * fair, 1.8 * fair, ['expansion', 'aggressive', 'conservative'], context.mix === 'mixed'),
    { id: 'health', label: '0 异常 / 0 中止 / 0 缺陷', line: '= 0', measure: null, value: unhealthy, interval: null, status: unhealthy ? 'fail' : 'pass', confidence: null,
      detail: `${games.length} 局：${games.filter(game => game.status === 'completed').length} 完成，${games.filter(game => game.status === 'defect').length} 缺陷，${games.filter(game => game.status === 'aborted').length} 中止` },
  ];
  return { checks, targets: NOVEMBER_TARGETS.map(line => lineCheck(games, line)) };
}

// ---------------------------------------------------------------- curves

export const CURVE_FIELDS = ['cities', 'population', 'food', 'production', 'gold', 'research', 'techs', 'army', 'score'] as const;
export type CurveField = (typeof CURVE_FIELDS)[number];
/** Per snapshot round: civs alive in games still running at that round; mean and P10 / P90 per field. */
export function curveTable(rows: CurveRow[]) {
  const rounds = [...new Set(rows.map(row => row.round))].sort((a, b) => a - b);
  return rounds.map(round => {
    const alive = rows.filter(row => row.round === round && row.alive);
    return { round, civs: alive.length, games: new Set(alive.map(row => row.id)).size, fields: Object.fromEntries(CURVE_FIELDS.map(field => {
      const values = alive.map(row => row[field]);
      return [field, { mean: meanOf(values), p10: quantile(values, 0.1), p90: quantile(values, 0.9) }];
    })) as Record<CurveField, { mean: number | null; p10: number | null; p90: number | null }> };
  });
}
