import type { DistrictState, DistrictView } from './districts.ts';
import type { WorldAction, WorldEvent, WorldState, WorldView } from './world-systems.ts';
import type { CivilizationAction, CivilizationEvent, CivilizationState, CivilizationView } from './civilization-systems.ts';
import type { LeaderAction, LeaderEvent, LeaderSystemsState, LeaderSystemsView } from './leader-systems.ts';
import type { ImprovementAction, ImprovementEvent, ImprovementState, ImprovementView } from './improvements.ts';
import type { DiscoveryEvent, DiscoveryState } from './discoveries.ts';
import type { PolicyAction, PolicyEvent, PolicyState, PolicyView } from './policies.ts';
import type { EssenceAction, EssenceEvent, EssenceState, EssenceView } from './essences.ts';
import type { EraAbilityAction, EraAbilityEvent, EraAbilityState, EraAbilityView } from './era-abilities.ts';
import type { BondAction, BondBreakdown, BondEvent, BondState } from './bonds.ts';
import type { RareBerryAction, RareBerryEvent, RareBerryState, RareBerryView } from './rare-berries.ts';
import type { ContestAction, ContestEvent, ContestState, ContestView } from './contests.ts';
import type { FaithAction, FaithEvent, FaithState, FaithView } from './faith-legends.ts';
import type { TechId } from '../content/economy.ts';
import type { EraHonorEvent, EraHonorState, EraHonorView } from './era-honors.ts';
import type { PromotionAction, PromotionEvent, PromotionState, PromotionView } from './promotions.ts';
import type { LegendEvent, LegendState, LegendView } from './legends.ts';
import type { CityNetworkAction, CityNetworkEvent, CityNetworkState, CityNetworkView } from './city-network.ts';
import type { OpeningEvent, OpeningState, OpeningView } from './opening.ts';
import type { DedicationAction, DedicationEvent } from './dedications.ts';
import type { PillageAction, PillageEvent } from './pillage.ts';
import type { LandmarkEvent, LandmarkState, LandmarkView } from './landmarks.ts';
import type { GymCircuitAction, GymCircuitEvent, GymCircuitState, GymCircuitView } from './gym-circuit.ts';
import type { RivalEvent, RivalState, RivalView } from './rivals.ts';
import type { ResearchTaskEvent, ResearchTaskState, ResearchTaskView } from './research-tasks.ts';
import type { GoldSinkAction, GoldSinkEvent, GoldSinkState, GoldSinkView } from './gold-sinks.ts';
import type { ContestSeasonAction, ContestSeasonEvent, ContestSeasonState, ContestSeasonView } from './contest-seasons.ts';
import type { RaidEvent, RaidState, RaidView } from './raids.ts';
import type { RivalDuelAction, RivalDuelEvent } from './rival-duels.ts';
import type { MaxRaidAction } from './max-raids.ts';
import type { WildEncounterState, WildEncounterView } from './wild-encounters.ts';
import type { OpeningSafetyEvent } from './opening-safety.ts';
import type { CityProjectEvent, CityProjectState, CityProjectView } from './city-projects.ts';
import type { LegendRaceEvent } from './legend-race.ts';
import type { OpeningGiftEvent } from './opening-gift.ts';
import type { VictoryWatchEvent, VictoryWatchState, VictoryWatchView } from './victory-watch.ts';

/** State of the expansion systems. */
export type ExpansionState = {
  version: 1;
  world: WorldState;
  civilization: CivilizationState;
  leaders: LeaderSystemsState;
  improvements?: ImprovementState;
  discoveries?: DiscoveryState;
  policies?: PolicyState;
  essences?: EssenceState;
  eraAbilities?: EraAbilityState;
  bonds?: BondState;
  rareBerries?: RareBerryState;
  contests?: ContestState;
  faith?: FaithState;
  districts?: DistrictState;
  eraHonors?: EraHonorState;
  promotions?: PromotionState;
  legends?: LegendState;
  cityNetwork?: CityNetworkState;
  opening?: OpeningState;
  landmarks?: LandmarkState;
  gymCircuit?: GymCircuitState;
  rivals?: RivalState;
  researchTasks?: ResearchTaskState;
  goldSinks?: GoldSinkState;
  contestSeasons?: ContestSeasonState;
  raids?: RaidState;
  victoryWatch?: VictoryWatchState;
  wildEncounters?: WildEncounterState;
  cityProjects?: CityProjectState;
};
export type ExpansionView = { version: 1; world: WorldView; civilization: CivilizationView; leaders: LeaderSystemsView; improvements?: ImprovementView; discoveries?: TechId[]; policies?: PolicyView; essences?: EssenceView; eraAbilities?: EraAbilityView; bonds?: Record<number, { bond: number; pressure: BondBreakdown }>; rareBerries?: RareBerryView; contests?: ContestView; faith?: FaithView; districts?: DistrictView; eraHonors?: EraHonorView; promotions?: PromotionView; legends?: LegendView; cityNetwork?: CityNetworkView; opening?: OpeningView;
  landmarks?: LandmarkView; gymCircuit?: GymCircuitView; rivals?: RivalView; researchTasks?: ResearchTaskView;
  goldSinks?: GoldSinkView; contestSeasons?: ContestSeasonView; raids?: RaidView; victoryWatch?: VictoryWatchView;
  wildEncounters?: WildEncounterView; cityProjects?: CityProjectView };
export type ExpansionAction = WorldAction | CivilizationAction | LeaderAction | ImprovementAction | PolicyAction | EssenceAction | EraAbilityAction | BondAction | RareBerryAction | ContestAction | FaithAction | PromotionAction | CityNetworkAction | DedicationAction | PillageAction | GymCircuitAction
  | GoldSinkAction | ContestSeasonAction | RivalDuelAction | MaxRaidAction;
export type ExpansionEvent = WorldEvent | CivilizationEvent | LeaderEvent | ImprovementEvent | DiscoveryEvent | PolicyEvent | EssenceEvent | EraAbilityEvent | BondEvent | RareBerryEvent | ContestEvent | FaithEvent | EraHonorEvent | PromotionEvent | LegendEvent | CityNetworkEvent | OpeningEvent | DedicationEvent | PillageEvent
  | LandmarkEvent | GymCircuitEvent | RivalEvent | ResearchTaskEvent
  | GoldSinkEvent | ContestSeasonEvent | RaidEvent | RivalDuelEvent | LegendRaceEvent | OpeningGiftEvent | VictoryWatchEvent
  | OpeningSafetyEvent | CityProjectEvent;
