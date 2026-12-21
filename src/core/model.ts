import type { WildEncounterEvent } from './wild-encounters.ts';
import type { LegendWonderId } from '../content/legend-wonders.ts';
import type { DistrictId } from '../content/districts.ts';
import type { CityProjectId } from '../content/pace-v27.ts';
import type { ObservedDistrict } from './districts.ts';
import type { RoadTile } from './roads.ts';
import type { EraProgression, GameplayVersion } from '../content/eras.ts';
import type { ExpansionAction, ExpansionEvent, ExpansionState, ExpansionView } from './expansion-model.ts';
import type { TypeId } from '../content/species.ts';
import type { LeaderId } from '../content/leaders.ts';
import type { BallId, BuildingId, TechId, Yield } from '../content/economy.ts';
import type { StarterId, SpeciesId, UnitIdentity } from '../content/units.ts';
import type { StoneId } from '../content/world-systems.ts';
import type { BiomeId } from '../content/rules.ts';
import type { Hex, GridSize } from './hex.ts';
import type { RngState } from './rng.ts';
import type { MapTerrain } from './map.ts';
import type { TileImprovement } from './improvements.ts';
import type { MapFeatures } from './terrain.ts';

export type AiPersonality = 'expansion' | 'aggressive' | 'conservative';
export type Score = { playerId: number; total: number; cities: number; population: number; species: number; techs: number; knockdowns: number };
export type GameOutcome = { kind: 'conquest' | 'score' | 'playerDefeat' | 'pokedex' | 'origin' | 'championship' | 'contest' | 'faith'; winners: number[]; ranking: Score[]; round: number };
export type PeaceReparationsOffer = { payerId: number; gold: number };
export type PeaceReparationsProposal = PeaceReparationsOffer & { escrowed: boolean };
export type Diplomacy = { a: number; b: number; status: 'peace' | 'war'; changedAtRound: number; declaredBy: number | null;
  cooldownUntilRound: number; rejectedAtRound: Record<number, number>; citiesLostSinceWar: Record<number, number>;
  proposal: { proposerId: number; recipientId: number; reparations?: PeaceReparationsProposal } | null };
export type DiplomacyAction = { type: 'DeclareWar'; targetPlayerId: number }
  | { type: 'MakePeace'; targetPlayerId: number; reparations?: PeaceReparationsOffer }
  | { type: 'RespondPeace'; targetPlayerId: number; accept: boolean };
export type DiplomacyEvent =
  | { type: 'DiplomacyChanged'; relation: Diplomacy }
  | { type: 'ReparationsPaid'; public: true; payerId: number; payeeId: number; gold: number }
  | { type: 'ReparationsRefunded'; playerId: number; gold: number };
/** Per-game sight-blocking rule; `off` (or absent) is the plain-radius sight every older game used. */
export type VisionOcclusion = 'off' | 'peaks' | 'forest';
export const VISION_OCCLUSIONS: readonly VisionOcclusion[] = ['off', 'peaks', 'forest'];
/** v28 (docs/design/civ-mechanics-v28.md §1-C): how often natural disasters happen; a v28 setup without it plays `low`. */
export type DisasterFrequency = 'off' | 'low' | 'medium';
export const DISASTER_FREQUENCIES: readonly DisasterFrequency[] = ['off', 'low', 'medium'];
export type GameSetup = GridSize & {
  seed: number;
  expansionVersion?: 1;
  eraProgression?: EraProgression;
  gameplayVersion?: GameplayVersion;
  multiplayer?: true;
  roundLimit?: 100 | 200 | 300;
  /** Gameplay v25 only (docs/design/roster-v25.md §2.2): seed of the regional Pokédex draw; absent = the map `seed`. */
  dexSeed?: number;
  /**
   * Per-game vision rule (docs/design/fullscreen-map.md phase 5): `peaks` — peak features and volcano tiles block sight; `forest` —
   * also forests block sight past them (unless the viewer stands high: a mountain tile or a hill). Absent (= `off`): plain radius.
   */
  visionOcclusion?: VisionOcclusion;
  /** Gameplay v28 only: natural disaster frequency (createGame fills in `low` for v28; never present in a v27 setup). */
  disasters?: DisasterFrequency;
  /** W1 (v29+): newly created v29+ games clean up eliminated civ war/relations; absent in legacy pre-W1 saves so replay stays byte-identical. */
  eliminationCleanup?: true;
  players: (({ id: number; controller: 'human'; starterId: StarterId }
    | { id: number; controller: 'ai'; personality?: AiPersonality }) & { leaderId?: LeaderId })[];
};
type UnitBase = UnitIdentity & { id: number; ownerId: number | null; actionLeft: 0 | 1; xp: number; hp: number; enraged: boolean; wildHome: Hex | null;
  /** Gameplay v16 only: movement points spent this round (absent = none). */
  movesSpent?: number;
  /** Gameplay v18 builders only: improvements left. */
  charges?: number;
  /** Gameplay v27 wild Pokémon only (pace-v27 §3.1): exhausted through the end of this round; kept afterwards (a wild Pokémon is exhausted once). */
  exhaustedUntilRound?: number;
  /** Gameplay v28 only (civ-mechanics-v28 §1-A, core/stances.ts): the unit's standing order, and the rounds it has been dug in (1–2). */
  stance?: UnitStance; fortifiedRounds?: number };
/** v28 standing orders: fortify (dig in), alert (wait for a hostile unit in sight), sleep (wait until woken). */
export type UnitStance = 'fortify' | 'alert' | 'sleep';
export type MapUnit = UnitBase & { location: 'map'; position: Hex };
export type RecoveringUnit = UnitBase & { location: 'recovering'; cityId: number; roundsLeft: number; position: null;
  /** Gameplay v27 newbie protection (pace-v27 §3.1): returns at this percent of its max HP (absent = 25%). */
  recoverHpPercent?: number };
export type UnitState = MapUnit | RecoveringUnit;
export function isMapUnit(unit: UnitState): unit is MapUnit { return unit.location === 'map'; }
export type ProductionItem = { kind: 'building'; defId: BuildingId }
  | { kind: 'pokemon'; defId: SpeciesId } | { kind: 'logistics'; defId: 'settler' | 'trader' | 'builder'; escortId?: SpeciesId } | { kind: 'district'; defId: DistrictId; tileIndex: number }
  /** Gameplay v15: a legendary wonder. */
  | { kind: 'legend'; defId: LegendWonderId }
  /** Gameplay v27 ③ (pace-v27 §4): a repeatable city project. */
  | { kind: 'project'; defId: CityProjectId };
export type ProductionOrder = { id: number; progress: number; item: ProductionItem };
export type PendingDeployment = { enteredAtRound: number; sourceOrderId: number; item: Exclude<ProductionItem, { kind: 'building' | 'district' | 'legend' | 'project' }> };
export type CitySummary = { id: number; ownerId: number | null; position: Hex; headquartersOf?: number | null };
export type CityState = CitySummary & {
  hp: number; population: number; food: number; buildingIds: BuildingId[];
  queue: ProductionOrder[]; pendingDeployments: PendingDeployment[];
  workedTileIds: number[]; lockedTileIds: number[]; capturedAtRound: number | null;
};
export type PlayerState = {
  leaderId?: LeaderId;
  id: number; controller: 'human' | 'ai'; starterId: StarterId; gold: number; headquartersCityId: number; knockdownCount: number;
  personality: AiPersonality; lastSettlerProducedRound: number; eliminated: boolean; frozenScore: Score | null;
  ballInventory: Record<BallId, number>; registeredSpeciesIds: SpeciesId[];
  /** `progressByTech` has one key per technology of the game's content. `tree` (v22 only): research follows the branching tree. */
  research: { techId: TechId | null; progressByTech: Record<TechId, number>; unlockedIds: TechId[]; reserve: number; tree?: true };
  /** W3 (v30 §2.5 E1): consecutive round-end deficit count (absent when solvent or before v30). */
  deficitRounds?: number;
  /** W3 (v30 §2.5 E1): active bankruptcy status — −15% overworld attack, no map healing, no new Pokémon training (absent before v30). */
  bankrupt?: true;
};
export type EconomyAction =
  | { type: 'FoundCity'; unitId: number }
  | { type: 'SetProductionQueue'; cityId: number; orders: { orderId?: number; item: ProductionItem }[] }
  | { type: 'AssignWork'; cityId: number; workedTileIds: number[]; lockedTileIds: number[] }
  | { type: 'SetResearch'; techId: TechId }
  | { type: 'BuyBall'; cityId: number; ballId: BallId; quantity: number };
export type EconomyEvent = { playerId: number } & (
  | { type: 'CityFounded'; cityId: number; unitId: number; position: Hex }
  | { type: 'ProductionQueueChanged'; cityId: number; orders: ProductionOrder[] }
  | { type: 'WorkAssigned'; cityId: number; workedTileIds: number[]; lockedTileIds: number[] }
  | { type: 'ResearchSelected'; techId: TechId }
  | { type: 'BallsPurchased'; cityId: number; ballId: BallId; quantity: number; goldBefore: number; goldAfter: number; inventoryBefore: number; inventoryAfter: number }
  | { type: 'CityFoodSettled'; cityId: number; foodBefore: number; foodAfter: number; populationBefore: number; populationAfter: number }
  | { type: 'DistrictCompleted'; cityId: number; orderId: number; tileIndex: number; kind: DistrictId; cost: number; overflow: number }
  | { type: 'BuildingCompleted'; cityId: number; orderId: number; definitionId: BuildingId; cost: number; overflow: number }
  | { type: 'ProductionWaiting'; cityId: number; enteredAtRound: number; sourceOrderId: number; definitionId: string }
  | { type: 'UnitTrained'; cityId: number; orderId: number; unit: UnitState }
  | { type: 'UnitRemoved'; unitId: number; reason: 'deficitDisbanded' }
  | { type: 'GoldDeficit'; gold: number; deficitRounds: number }
  | { type: 'GoldSettled'; income: number; upkeep: number; refundedUpkeep: number; goldBefore: number; goldAfter: number }
  | { type: 'ResearchProgressed'; techId: TechId | null; progress: number; reserve: number }
  | { type: 'TechCompleted'; techId: TechId }
);
export type LastKnownUnit = UnitIdentity & { ownerId: number | null; position: Hex; lastSeenRound: number };
export type KnowledgeState = {
  rememberedDistricts?: Record<number, ObservedDistrict>;
  exploredTileIds: number[];
  /** `improvement`: gameplay v23 only, the improvement as last seen (so changes in the fog stay hidden). */
  rememberedTiles: Record<number, { biomeId: BiomeId; territoryOwnerIds?: number[]; improvement?: TileImprovement; road?: RoadTile }>;
  lastKnownUnits: Record<number, LastKnownUnit>;
  lastKnownCities: Record<number, { ownerId: number | null; position: Hex; lastSeenRound: number; headquartersOf?: number | null }>;
};
export type GameState = {
  schemaVersion: 22; rulesVersion: 'pace-v27'; contentVersion: string;
  expansion?: ExpansionState;
  setup: GameSetup; rng: RngState; nextEntityId: number; commandSeq: number;
  round: number; activePlayerId: number; turnOrder: number[];
  map: MapTerrain;
  players: Record<number, PlayerState>;
  units: Record<number, UnitState>; cities: Record<number, CityState>;
  diplomacy: Diplomacy[];
  outcome: GameOutcome | null;
  knowledge: Record<number, KnowledgeState>;
};
export type PlayerView = {
  eraProgression?: EraProgression;
  gameplayVersion?: GameplayVersion;
  /** The game's sight-blocking rule when it is not `off` (GameSetup.visionOcclusion): clients and AI predict sight with it. */
  visionOcclusion?: Exclude<VisionOcclusion, 'off'>;
  /** W1 (v29+): mirrors GameSetup.eliminationCleanup so view-side quotes stay consistent with authority on both new and legacy saves. */
  eliminationCleanup?: true;
  expansion?: ExpansionView;
  playerId: number; seed: number; round: number; activePlayerId: number; commandSeq: number;
  /** `features` (v24): terrain features of explored tiles only. */
  map: GridSize & { tiles: (BiomeId | null)[]; features?: MapFeatures };
  /** v25 (roster-v25 §2.9): the regional Pokédex, public setup information (no positions), sorted by species id. */
  regionalDex?: SpeciesId[];
  /** Per tile: sorted civilization IDs, [] observed unclaimed, null ownership never observed. */
  territoryOwnerIds: (number[] | null)[];
  visibleTileIds: number[]; knowledge: KnowledgeState;
  units: MapUnit[]; recoveringUnits: RecoveringUnit[]; cities: CitySummary[];
  combat: { units: Record<number, { typeResearch: boolean }>; cities: Record<number, { hp: number; counterAttack: number }> };
  diplomacy: GameState['diplomacy'];
  outcome: GameOutcome | null; roundLimit: 100 | 200 | 300;
  civilizations: { id: number; eliminated: boolean; leaderId?: LeaderId }[];
  economy: { player: PlayerState; cities: (CityState & { yields: Yield; availableTileIds: number[] })[];
    /** W3 (v30 §2.5 E2): projected gold after round-end income and upkeep (absent before v30). */
    projectedNextGold?: number };
};
export type CombatTarget = { kind: 'unit' | 'city'; id: number };
export type CombatAction = { type: 'Attack'; unitId: number; target: CombatTarget }
  | { type: 'Capture'; unitId: number; targetUnitId: number; ballId: BallId }
  | { type: 'Evolve'; unitId: number; intoSpeciesId: SpeciesId; stoneId?: StoneId };
export type KnockdownCombatant = { id: number; ownerId: number | null; kind: 'pokemon' | 'logistics' | 'city'; typeId: TypeId | null };
export type KnockdownRecord = { source: KnockdownCombatant; target: KnockdownCombatant; effectiveness: number; counter: boolean };
export type CombatEvent =
  | { type: 'CivilizationEliminated'; eliminatedPlayerId: number }
  | { type: 'GameEnded'; outcome: GameOutcome }
  | { type: 'BattleResolved'; attackerId: number; target: CombatTarget; positions: Hex[]; damage: number; counterDamage: number; capturedCity: boolean; knockedDownUnitIds: number[]; knockdowns?: KnockdownRecord[] }
  | { type: 'Captured'; playerId: number; unitId: number; targetUnitId: number; success: boolean; probability: number }
  | WildEncounterEvent
  | { type: 'Evolved'; playerId: number; unitId: number; speciesId: SpeciesId }
  | { type: 'UnitRecovering'; playerId: number; unitId: number; cityId: number; roundsLeft: number }
  | { type: 'UnitRecovered'; playerId: number; unitId: number; position: Hex }
  | { type: 'WildSpawned'; unitId: number; position: Hex };
export type Command = { actorId: number; expectedSeq: number; action:
  | { type: 'Move'; unitId: number; to: Hex }
  | { type: 'EndTurn' }
  | EconomyAction | CombatAction | DiplomacyAction | ExpansionAction
};
export type EventPayload = EconomyEvent | CombatEvent | DiplomacyEvent | ExpansionEvent
  | { type: 'Moved'; unitId: number; path: Hex[] }
  | { type: 'RoundEnded'; round: number }
  | { type: 'TurnChanged'; activePlayerId: number; round: number };
export type GameEvent = { seq: number; index: number; payload: EventPayload };
export type VisibleEvent = { seq: number; payload:
  | { type: 'Moved'; unit: UnitIdentity & { id: number; ownerId: number | null }; path: Hex[] }
  | Exclude<EventPayload, { type: 'Moved' }>
};
export type StepResult = { ok: true; state: GameState; events: GameEvent[] }
  | { ok: false; reason: 'game-ended' | 'diplomacy-unavailable' | 'reparations-unaffordable' | 'not-your-turn' | 'stale-command' | 'invalid-command' | 'unit-unavailable' | 'no-action' | 'unreachable' | 'city-unavailable' | 'invalid-production' | 'contested-territory' | 'invalid-work' | 'research-unavailable' | 'purchase-unavailable' | 'invalid-city-site' | 'attack-unavailable' | 'capture-unavailable' | 'evolution-unavailable'
    /** v24 C: a rival trainer's Pokémon cannot be caught. */
    | 'capture-rival' };
