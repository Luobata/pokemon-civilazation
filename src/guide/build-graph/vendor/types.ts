/**
 * Types for GameKit Build Graph (`build-pack.v1`).
 *
 * Pure data structures — zero DOM, zero renderer, zero gameplay rules.
 */

export type BuildPieceKind =
  | "unit"
  | "technique"
  | "item"
  | "bond"
  | "upgrade"
  | "species"
  | "policy"
  | "promotion"
  | "leader"
  | "era"
  | "other";

export interface BuildTokenDef {
  label?: string;
  rare?: boolean;
  engine?: string;
  category?: string;
  color?: string;
  /** Tokens implied when this token is provided (e.g. `岩墙` implies `被挡住`). */
  implies?: string[];
  description?: string;
}

export interface BuildEngineDef {
  name: string;
  provide?: string;
  need?: string;
  provides?: string[];
  needs?: string[];
  color?: string;
  description?: string;
}

export interface BuildReactionDef {
  id: string;
  name: string;
  requires: string[];
  produces?: string[];
  color?: string;
  description?: string;
}

export interface ExistingCoreEntry {
  id: string;
  owner: string;
  name: string;
  core: [string, string];
  trigger?: string;
  conditions?: string[];
  effects?: string[];
}

export interface BuildPoolPiece {
  ref: string;
  kind: BuildPieceKind;
  name: string;
  subtitle?: string;
  cost?: number;
  color?: string;
  sprite?: string;
  tags?: string[];
  provides: string[];
  needs: string[];
  engines_provides?: string[];
  engines_needs?: string[];
  spec_id?: string;
  core?: [string, string];
  trigger?: string;
  conditions?: string[];
  effects?: string[];
  meta?: Record<string, unknown>;
}

export interface BuildPool {
  schema_version: 1;
  kind: "build_pool";
  game: string;
  version?: string;
  description?: string;
  tokens?: Record<string, BuildTokenDef>;
  engines?: Record<string, BuildEngineDef>;
  reactions?: BuildReactionDef[];
  pieces: BuildPoolPiece[];
  existing_cores?: ExistingCoreEntry[];
  meta?: Record<string, unknown>;
}

export interface InlineEffectSpecLike {
  schema_version: 1;
  kind: "effect_spec";
  id: string;
  name: string;
  owner?: { kind: string; ref: string; name?: string };
  keyword?: string;
  trigger: { on: string; [k: string]: unknown };
  conditions?: Array<{ is: string; [k: string]: unknown }>;
  effects: Array<{ do: string; to?: string | null; fx?: string | null; [k: string]: unknown }>;
  core?: [string, string];
  status?: "playable" | "proposal";
  proposals?: Array<{
    kind: string;
    key: string;
    label: string;
    provides?: string[];
    needs?: string[];
  }>;
}

export interface EffectVocabTokensLike {
  triggers?: Record<string, { provides?: string[]; needs?: string[] }>;
  conditions?: Record<string, { needs?: string[] }>;
  effects?: Record<string, { provides?: string[]; needs?: string[] }>;
  tokens?: Record<string, { label?: string; rare?: boolean; engine?: string }>;
}

export interface BuildPackPieceObj {
  ref: string;
  note?: string;
  kind?: BuildPieceKind;
  name?: string;
  provides?: string[];
  needs?: string[];
  engines_provides?: string[];
  engines_needs?: string[];
  core?: [string, string];
  draft?: boolean;
  meta?: Record<string, unknown>;
}

export type BuildPackPieceEntry = string | BuildPackPieceObj;

export interface BuildPack {
  schema_version: 1;
  kind: "build_pack";
  game?: string;
  id: string;
  name: string;
  pitch?: string;
  pieces: BuildPackPieceEntry[];
  overrides?: Record<string, string | InlineEffectSpecLike>;
  playtest?: {
    opponent?: string;
    seed?: number;
    seeds?: number[];
    terrain?: string;
    weather?: string | null;
  };
  meta?: Record<string, unknown>;
}

export interface ResolvedBuildPiece {
  ref: string;
  kind: BuildPieceKind;
  name: string;
  subtitle?: string;
  note?: string;
  cost?: number;
  color?: string;
  sprite?: string;
  tags: string[];
  provides: string[];
  needs: string[];
  enginesProvides: string[];
  enginesNeeds: string[];
  specId?: string;
  core?: [string, string];
  trigger?: string;
  conditions?: string[];
  effects?: string[];
  draft: boolean;
  inPool: boolean;
  meta?: Record<string, unknown>;
}

export interface PieceRefSummary {
  ref: string;
  name: string;
  kind: BuildPieceKind;
  draft?: boolean;
}

export type PieceColumnRole = "maker" | "relay" | "consumer" | "island";

export interface BuildGraphPieceNode {
  ref: string;
  name: string;
  kind: BuildPieceKind;
  subtitle?: string;
  cost?: number;
  color?: string;
  sprite?: string;
  draft: boolean;
  role: PieceColumnRole;
  column: "makers" | "consumers" | "islands";
  inDegree: number;
  outDegree: number;
  isCore: boolean;
  provides: string[];
  needs: string[];
}

export interface BuildGraphResourceNode {
  token: string;
  label: string;
  rare: boolean;
  engine?: string;
  color?: string;
  status: "active" | "missing" | "unconsumed";
  providers: PieceRefSummary[];
  consumers: PieceRefSummary[];
  viaTokens: string[];
}

export interface BuildGraphReactionNode {
  id: string;
  name: string;
  requires: string[];
  produces: string[];
  color?: string;
  description?: string;
  status: "active" | "partial";
  missingRequires: string[];
  providersByRequire: Record<string, PieceRefSummary[]>;
  candidates: CandidateSuggestion[];
}

export type BuildGraphEdgeKind = "provides" | "needs" | "reaction_in" | "reaction_out" | "feedback";

export interface BuildGraphEdge {
  id: string;
  kind: BuildGraphEdgeKind;
  from: string;
  to: string;
  token: string;
  via?: string;
  label: string;
  rare: boolean;
  inCycle: boolean;
}

export interface CoreDiagnostic {
  piece: PieceRefSummary;
  inDegree: number;
  outDegree: number;
  score: number;
  fedByTokens: string[];
  summary: string;
}

export interface CandidateSuggestion {
  ref: string;
  name: string;
  kind: BuildPieceKind;
  subtitle?: string;
  cost?: number;
  color?: string;
  sprite?: string;
  fillsTokens: string[];
  providedVia: string[];
  score: number;
}

export interface MissingLinkDiagnostic {
  token: string;
  alternatives: string[];
  label: string;
  rare: boolean;
  engine?: string;
  neededBy: PieceRefSummary[];
  poolSupplyCount: number;
  candidates: CandidateSuggestion[];
  summary: string;
}

export interface IslandDiagnostic {
  piece: PieceRefSummary;
  summary: string;
}

export interface UnconsumedProviderDiagnostic {
  token: string;
  label: string;
  rare: boolean;
  providedBy: PieceRefSummary[];
  severity: "hint";
  summary: string;
}

export interface CycleDiagnostic {
  id: string;
  pieces: PieceRefSummary[];
  tokens: string[];
  pathLabel: string;
  summary: string;
}

export interface BuildTypeDiagnostic {
  kind: "engine" | "natural";
  label: "引擎型" | "自然型";
  rareTokens: string[];
  activeEngines: string[];
  missingEngines: string[];
  summary: string;
}

export interface ChainDiagnostic {
  id: string;
  fromPiece: PieceRefSummary;
  relayPiece: PieceRefSummary;
  toPiece: PieceRefSummary;
  inputToken: string;
  outputToken: string;
  fromEngine?: string;
  toEngine?: string;
  engineChain: boolean;
  label: string;
  summary: string;
}

export interface CollisionDiagnostic {
  sourceId: string;
  sourceName: string;
  matchId: string;
  matchOwner: string;
  matchName: string;
  core: [string, string];
  severity: "exact" | "core";
  summary: string;
}

export interface BuildGraphDiagnostics {
  core: CoreDiagnostic | null;
  missingLinks: MissingLinkDiagnostic[];
  islands: IslandDiagnostic[];
  unconsumedProviders: UnconsumedProviderDiagnostic[];
  cycles: CycleDiagnostic[];
  buildType: BuildTypeDiagnostic;
  chains: ChainDiagnostic[];
  collisions: CollisionDiagnostic[];
}

export interface BuildGraphLayeredLayout {
  makers: BuildGraphPieceNode[];
  resources: BuildGraphResourceNode[];
  consumers: BuildGraphPieceNode[];
  islands: BuildGraphPieceNode[];
  reactions: BuildGraphReactionNode[];
}

export interface BuildGraphReport {
  schema_version: 1;
  kind: "build_graph_report";
  game: string;
  packId: string;
  packName: string;
  pitch?: string;
  pieces: ResolvedBuildPiece[];
  nodes: {
    pieces: BuildGraphPieceNode[];
    resources: BuildGraphResourceNode[];
    reactions: BuildGraphReactionNode[];
  };
  edges: BuildGraphEdge[];
  layout: BuildGraphLayeredLayout;
  diagnostics: BuildGraphDiagnostics;
  summaryLines: string[];
}

export interface AnalyzeBuildGraphOptions {
  /** Optional effect-vocab.v1 to derive provides/needs from inline effect_spec overrides. */
  vocab?: EffectVocabTokensLike;
  /** Maximum candidate suggestions per missing link (default 6). */
  maxCandidates?: number;
  /** Optional extra effect_spec drafts keyed by spec ID or piece ref. */
  draftSpecs?: Record<string, InlineEffectSpecLike>;
}
