import type { EraProgression, GameplayVersion } from '../../src/content/eras.ts';
import type { BallId, BuildingId, TechId, Yield } from '../../src/content/economy.ts';
import type { LeaderId } from '../../src/content/leaders.ts';
import type { BiomeId } from '../../src/content/rules.ts';
import type { SpeciesId } from '../../src/content/species.ts';
import type { StarterId } from '../../src/content/units.ts';
import type { Hex } from '../../src/core/hex.ts';
import type { AiPersonality, Command, DisasterFrequency, GameOutcome, ProductionItem, Score, VisionOcclusion } from '../../src/core/model.ts';
import type { VictoryRoute, VictoryWatchAlarm } from '../../src/core/victory-watch.ts';

export type ArenaStyleId = 'conquest' | 'science' | 'faith' | 'economy' | 'diplomacy';

export type ArenaStyleConfig = {
  id: ArenaStyleId;
  name: string;
  tagline: string;
  recommendedLeaders: LeaderId[];
  recommendedStarters: StarterId[];
  primaryVictoryRoutes: string[];
  secondaryVictoryRoutes: string[];
  goals: { early: string; mid: string; late: string };
  priorities: string[];
  techPath: TechId[];
  buildingsAndDistricts: { buildings: BuildingId[]; districts: string[]; projects: string[] };
  governance: { charterOrder: string[]; preferredGovernments: string[]; preferredPolicies: string[] };
  faithPreference?: { preferredLegends: string[]; preferredTenets: string[] };
  diplomacyStance: string;
  taboos: string[];
  decisionReasonStyle: string;
};

export type SeatSpec =
  | {
      seatId: number;
      controller: 'agent';
      name: string;
      style: ArenaStyleId | null;
      leaderId?: LeaderId;
      starterId: StarterId;
    }
  | {
      seatId: number;
      controller: 'ai';
      name: string;
      style: null;
      personality: AiPersonality;
      leaderId?: LeaderId;
    };

export type ArenaMatchMode = 'pvp' | 'pve' | 'mixed';
export type ArenaMatchStatus = 'running' | 'paused' | 'finished';

export type ArenaSettlement = {
  endedBy: 'round_cap' | 'manual_settle';
  settledAtRound: number;
  commandSeq: number;
  reason: string;
  winners: number[];
  ranking: Score[];
  settledAt: string;
};

export type MatchConfigInput = {
  matchId?: string;
  seed: number;
  width?: number;
  height?: number;
  roundLimit?: 100 | 200 | 300;
  roundCap?: number;
  gameplayVersion?: GameplayVersion;
  eraProgression?: EraProgression;
  visionOcclusion?: VisionOcclusion;
  disasters?: DisasterFrequency;
  seats: SeatSpec[];
};

export type MatchMeta = {
  schemaVersion: 1;
  matchId: string;
  mode: ArenaMatchMode;
  status: ArenaMatchStatus;
  createdAt: string;
  updatedAt: string;
  seed: number;
  width: number;
  height: number;
  roundLimit: 100 | 200 | 300;
  roundCap: number;
  gameplayVersion: GameplayVersion;
  eraProgression: EraProgression;
  visionOcclusion?: VisionOcclusion;
  disasters?: DisasterFrequency;
  seats: SeatSpec[];
  eliminatedSeatIds?: number[];
  saveSha256: string;
  commandSeq: number;
  round: number;
  activePlayerId: number;
  settlement: ArenaSettlement | null;
  pausedAt: string | null;
  pauseReason: string | null;
};

export type SeatTokensFile = {
  adminToken: string;
  seats: Record<number, string>;
};

export type DecisionLogEntry = {
  seq: number;
  round: number;
  seatId: number;
  controller: 'agent' | 'ai';
  style: ArenaStyleId | null;
  timestamp: string;
  action: unknown;
  reason: string;
  ok: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  events: string[];
  rejectedCitySite?: Hex;
};

export type TimelineSeatSnapshot = {
  seatId: number;
  eliminated: boolean;
  score: number;
  cities: number;
  population: number;
  gold: number;
  units: number;
  pokemonUnits: number;
  techs: number;
  eraIndex: number;
  species: number;
  knockdowns: number;
  faithFollowers: number;
  contestAppeal: number;
  tablets: number;
  championshipTitles: number;
  victoryProgress: Record<VictoryRoute, number>;
};

export type TimelineEntry = {
  round: number;
  commandSeq: number;
  timestamp: string;
  phase: 'start' | 'round_end' | 'final';
  seats: TimelineSeatSnapshot[];
};

export type MilestoneEntry = {
  round: number;
  seq: number;
  type: string;
  actorId: number | null;
  summary: string;
};

export type SeatSummaryStats = {
  seatId: number;
  name: string;
  controller: 'agent' | 'ai';
  style: ArenaStyleId | null;
  personality: AiPersonality | null;
  leaderId: LeaderId | null;
  starterId: StarterId;
  totalDecisions: number;
  acceptedDecisions: number;
  rejectedDecisions: number;
  turnsEnded: number;
  topActionTypes: { type: string; count: number }[];
  finalScore: Score | null;
  eliminated: boolean;
};

export type MatchSummary = {
  matchId: string;
  mode: ArenaMatchMode;
  status: ArenaMatchStatus;
  generatedAt: string;
  setup: {
    seed: number;
    width: number;
    height: number;
    gameplayVersion: GameplayVersion;
    eraProgression: EraProgression;
    roundLimit: 100 | 200 | 300;
    roundCap: number;
  };
  result: {
    endedBy: 'core_outcome' | 'round_cap' | 'manual_settle' | null;
    outcomeKind: GameOutcome['kind'] | 'round_cap_score' | 'manual_score' | null;
    winners: number[];
    endedRound: number;
    totalCommands: number;
    ranking: Score[];
    reason: string | null;
  };
  seats: SeatSummaryStats[];
  milestones: MilestoneEntry[];
  curves: {
    rounds: number[];
    bySeat: Record<
      number,
      {
        score: number[];
        cities: number[];
        population: number[];
        techs: number[];
        gold: number[];
        units: number[];
        knockdowns: number[];
        maxVictoryPercent: number[];
      }
    >;
  };
};

export type LegalActionEntry = {
  label: string;
  action: Command['action'];
  meta?: Record<string, unknown>;
};

export type LegalMoveDestination = {
  to: Hex;
  biome: BiomeId;
  cost: number;
  flags?: string[];
};

export type LegalUnitActions = {
  unitId: number;
  name: string;
  kind: 'pokemon' | 'logistics';
  role: string;
  pos: Hex;
  actionLeft: 0 | 1;
  movesLeft: number;
  attacks: LegalActionEntry[];
  captures: LegalActionEntry[];
  foundCity: LegalActionEntry | null;
  evolutions: LegalActionEntry[];
  improvements: LegalActionEntry[];
  repairs: LegalActionEntry[];
  pillage: LegalActionEntry | null;
  tradeRoutes: LegalActionEntry[];
  nests: LegalActionEntry[];
  harvests: LegalActionEntry[];
  sanctuaryEstablish: LegalActionEntry | null;
  promotions: LegalActionEntry[];
  eraAbilities: LegalActionEntry[];
  goldSinks: LegalActionEntry[];
  stances: LegalActionEntry[];
  move: {
    totalReachable: number;
    template: { type: 'Move'; unitId: number; to: { q: number; r: number } };
    destinations: LegalMoveDestination[];
  } | null;
};

export type LegalCityActions = {
  cityId: number;
  name: string;
  queueLength: number;
  productionOptions: {
    label: string;
    item: ProductionItem;
    cost: number;
    turnsEst: number | null;
    effect?: string;
    sampleAction: Command['action'];
  }[];
  productionOptionsOmitted?: number;
  buyBalls: LegalActionEntry[];
  buildGyms: LegalActionEntry[];
  buildContestHall: LegalActionEntry | null;
  offerings: LegalActionEntry[];
  overlordOfferings: LegalActionEntry[];
  rushProduction: LegalActionEntry | null;
  weather: LegalActionEntry[];
  reclaim: LegalActionEntry | null;
  governors: LegalActionEntry[];
  leaderCityActions: LegalActionEntry[];
};

export type LegalActionCatalog = {
  urgent: LegalActionEntry[];
  research: LegalActionEntry[];
  governance: {
    charters: LegalActionEntry[];
    governments: LegalActionEntry[];
    policyPresets: LegalActionEntry[];
    policySlots: { military: number; economic: number; wild: number; unlocked: string[]; swapCost: number } | null;
  };
  units: LegalUnitActions[];
  cities: LegalCityActions[];
  diplomacy: LegalActionEntry[];
  global: LegalActionEntry[];
  endTurn: Command['action'];
};

export type AgentStatePacket = {
  match: {
    matchId: string;
    status: ArenaMatchStatus;
    mode: ArenaMatchMode;
    round: number;
    roundCap: number;
    roundLimit: 100 | 200 | 300;
    gameplayVersion: GameplayVersion;
    eraProgression: EraProgression;
    commandSeq: number;
    activePlayerId: number;
    yourSeatId: number;
    isYourTurn: boolean;
    outcome: GameOutcome | null;
    settlement: ArenaSettlement | null;
    compact?: true;
  };
  briefing: string[];
  self: {
    seatId: number;
    name: string;
    eliminated: boolean;
    style: ArenaStyleId | null;
    leaderId: LeaderId | null;
    leaderName: string | null;
    leaderAbility: string | null;
    starterId: StarterId;
    gold: number;
    goldBreakdown: { income: number; upkeep: number; netPerRound: number; completingUpkeep?: number };
    satisfaction: number | null;
    offeringPoints: number | null;
    lifetimeOfferings: number | null;
    era: { index: number; name: string; phase: string; completedTechs: number; nextEraTechsLeft: number | null };
    research: {
      currentTechId: TechId | null;
      currentTechName: string | null;
      progress: number;
      cost: number | null;
      reserve: number;
      unlockedCount: number;
      unlockedIds: TechId[];
      availableTechs: { id: TechId; name: string; tier: number; line: string; cost: number; progress: number; turnsEst: number | null; effect?: string }[];
    };
    policies: {
      currentCharterId: string | null;
      charterProgress: number;
      charterCost: number | null;
      perRound: number;
      adopted: string[];
      government: string | null;
      slotted: string[];
      slots: { military: number; economic: number; wild: number };
      freeSwap: boolean;
      swapCost: number;
      governmentFreeSwap: boolean;
      governmentSwapCost: number;
    } | null;
    balls: Record<BallId, number>;
    stones: Record<string, number> | null;
    essences: Record<string, number> | null;
    pokedex: { documented: number; target: number; observed: number; captured: number; registeredCount: number };
    victory: {
      selfScoreEstimate: number;
      routes: {
        conquest: { aliveRivals: number; totalRivals: number };
        pokedex: { documented: number; target: number };
        origin: { ownTablets: number; totalTablets: number };
        championship: { ownTitles: number; target: number; nextRound: number; registered: boolean; blockedByEliminatedWar?: boolean };
        contest: {
          appeal: number;
          target: number;
          halls: number;
          perRound: number;
          building: { cityId: number; progress: number; cost: number; turnsLeft: number }[];
        } | null;
        faith: {
          founded: boolean;
          legend: string | null;
          followers: number;
          target: number;
          minimumCities: number;
          totalCities: number;
          blocked: boolean;
          percent: number;
        } | null;
      };
      alarms: VictoryWatchAlarm[];
    };
    pendingDedication: { pending: number; heroic: boolean; age: string } | null;
    leaderActive: { ready: boolean; readyAtRound: number; activeUntilRound: number; goldCost: number } | null;
  };
  diplomacy: {
    targetPlayerId: number;
    leaderId: LeaderId | null;
    leaderName: string | null;
    eliminated: boolean;
    status: 'peace' | 'war';
    cooldownLeft: number;
    pendingPeaceFromThem: boolean;
    pendingPeaceFromYou: boolean;
    alliance: boolean;
    trade: boolean;
    trust: number | null;
    pendingAllianceFromThem: boolean;
    pendingTradeFromThem: boolean;
  }[];
  ownCities: {
    id: number;
    isHq: boolean;
    pos: Hex;
    hp: number;
    maxHp: number;
    pop: number;
    food: number;
    growthNeed: number;
    yields: Yield;
    buildings: BuildingId[];
    queue: { orderId: number; kind: string; defId: string; progress: number; cost: number; turnsEst: number | null }[];
    bond: number | null;
    bondTrend: number | null;
    faith: number | null;
    gymEssence: string | null;
    contestHall:
      | { status: 'built' }
      | { status: 'building'; progress: number; cost: number; prodDivertedPerRound: number; turnsLeft: number }
      | null;
    districts: { defId: string; tileIndex: number; pos: Hex }[];
  }[];
  ownUnits: {
    id: number;
    kind: 'pokemon' | 'logistics';
    speciesId?: SpeciesId;
    name: string;
    role: string;
    pos: Hex;
    biome: BiomeId | null;
    hp: number;
    maxHp: number;
    xp: number;
    attack?: number;
    defense?: number;
    range?: number;
    movesLeft: number;
    moveBudget: number;
    actionLeft: 0 | 1;
    charges?: number;
    embarked?: boolean;
    enraged?: boolean;
    stance?: string;
  }[];
  recoveringUnits: { id: number; speciesId: SpeciesId; name: string; cityId: number; roundsLeft: number }[];
  visibleEnemiesAndWild: {
    id: number;
    ownerId: number | null;
    tag: 'enemy' | 'neutral_civ' | 'wild' | 'rival' | 'raid_boss';
    kind: 'pokemon' | 'logistics';
    speciesId?: SpeciesId;
    name: string;
    pos: Hex;
    hp: number;
    maxHp: number;
    exhausted?: boolean;
    distToNearestOwnUnit: number | null;
  }[];
  knownForeignCities: {
    id: number;
    ownerId: number | null;
    isHqOf: number | null;
    pos: Hex;
    visibleNow: boolean;
    hp: number | null;
    lastSeenRound: number;
    faith: number | null;
    ownFaithPressure: number | null;
    distToNearestOwnUnit: number | null;
  }[];
  pointsOfInterest: {
    nests: { id: number; pos: Hex; hp: number; maxHp: number; tier?: number }[];
    overlords: { id: number; speciesId: SpeciesId; pos: Hex; bond: number; offeredThisRound: boolean }[];
    resources: { tileIndex: number; kind: string; defId: string; pos: Hex; remaining: number }[];
    sanctuaries: { id: string; name: string; pos: Hex; ownerId: number | null; guardianDefeated: boolean; challengePower: number }[];
    gyms: { id: number; leader: string; typeId: string; pos: Hex; cleared: boolean; requiredTeamSize: number; leaderPower: number; readyAtRound: number }[];
    activeRaid: { speciesId: SpeciesId; pos: Hex; hp: number; maxHp: number; max?: boolean } | null;
    exploredTilesCount: number;
    visibleTilesCount: number;
    totalTiles: number;
    mapSize: { width: number; height: number; wrap: boolean };
    frontierHints: { pos: Hex; tileIndex: number; biome: BiomeId; unexploredNeighbors: number }[];
    goodCitySites: { pos: Hex; tileIndex: number; biome: BiomeId; distToNearestSettler: number | null }[];
  };
  legalActions: LegalActionCatalog | null;
  recentEvents: string[];
};

export type ActResult =
  | {
      ok: true;
      seq: number;
      round: number;
      activePlayerId: number;
      status: ArenaMatchStatus;
      events: string[];
      aiStepsRun: number;
      warnings?: string[];
      state?: AgentStatePacket;
    }
  | {
      ok: false;
      code: string;
      reason: string;
      hint: string;
      expectedSeq: number;
      round: number;
      activePlayerId: number;
      status: ArenaMatchStatus;
    };

export type BatchActItemInput = {
  action: unknown;
  reason?: string;
  expectedSeq?: number;
};

export type BatchActItemResult = {
  index: number;
  ok: boolean;
  seq: number;
  expectedSeq: number;
  actionType: string | null;
  code?: string;
  reason?: string;
  hint?: string;
  events: string[];
};

export type BatchActResult = {
  ok: boolean;
  partial: boolean;
  submitted: number;
  accepted: number;
  failedIndex: number | null;
  skipped: number;
  seq: number;
  round: number;
  activePlayerId: number;
  status: ArenaMatchStatus;
  aiStepsRun: number;
  warnings?: string[];
  results: BatchActItemResult[];
  state?: AgentStatePacket;
};

export type PublicSeatInfo = {
  seatId: number;
  name: string;
  controller: 'agent' | 'ai';
  leaderId: LeaderId | null;
  eliminated: boolean;
  style?: ArenaStyleId | null;
  starterId?: StarterId;
};

export type ProjectedMatchMeta = {
  schemaVersion: 1;
  matchId: string;
  mode: ArenaMatchMode;
  status: ArenaMatchStatus;
  createdAt: string;
  updatedAt: string;
  seed: number;
  width: number;
  height: number;
  roundLimit: 100 | 200 | 300;
  roundCap: number;
  gameplayVersion: GameplayVersion;
  eraProgression: EraProgression;
  visionOcclusion?: VisionOcclusion;
  disasters?: DisasterFrequency;
  seats: PublicSeatInfo[];
  commandSeq: number;
  round: number;
  activePlayerId: number;
  settlement: ArenaSettlement | null;
  pausedAt: string | null;
  pauseReason: string | null;
};

export type ProjectedMatchSummary = Omit<MatchSummary, 'seats'> & {
  scope: 'seat';
  viewerSeatId: number;
  seats: (SeatSummaryStats | PublicSeatInfo)[];
};

export type MatchStatusResult =
  | { scope: 'full'; meta: MatchMeta; summary: MatchSummary }
  | { scope: 'seat'; viewerSeatId: number; meta: ProjectedMatchMeta; summary: ProjectedMatchSummary };

export type MatchSummaryResult =
  | (MatchSummary & { scope?: 'full' })
  | ProjectedMatchSummary;

export type WaitResult = {
  ok: true;
  event: 'your_turn' | 'finished' | 'paused' | 'eliminated' | 'timeout';
  seatId: number;
  round: number;
  commandSeq: number;
  activePlayerId: number;
  status: ArenaMatchStatus;
  waitedMs: number;
  state?: AgentStatePacket;
};
