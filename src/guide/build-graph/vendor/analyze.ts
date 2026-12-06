import type {
  AnalyzeBuildGraphOptions,
  BuildGraphDiagnostics,
  BuildGraphEdge,
  BuildGraphPieceNode,
  BuildGraphReactionNode,
  BuildGraphReport,
  BuildGraphResourceNode,
  BuildPack,
  BuildPackPieceEntry,
  BuildPool,
  BuildPoolPiece,
  BuildTokenDef,
  BuildTypeDiagnostic,
  CandidateSuggestion,
  ChainDiagnostic,
  CollisionDiagnostic,
  CoreDiagnostic,
  CycleDiagnostic,
  EffectVocabTokensLike,
  ExistingCoreEntry,
  InlineEffectSpecLike,
  IslandDiagnostic,
  MissingLinkDiagnostic,
  PieceRefSummary,
  ResolvedBuildPiece,
  UnconsumedProviderDiagnostic,
} from "./types.ts";

function uniq(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const trimmed = v.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function splitTokenAlternatives(token: string): string[] {
  return uniq(token.split("|"));
}

function expandTemplateTokens(
  templates: readonly string[] | undefined,
  params: Record<string, unknown>,
): string[] {
  if (!templates || templates.length === 0) return [];
  const out: string[] = [];
  for (const raw of templates) {
    const expanded = raw.replace(/\{([a-z0-9_]+)\}/g, (_, key: string) => {
      const val = params[key];
      return val !== undefined && val !== null ? String(val) : key;
    });
    out.push(expanded);
  }
  return out;
}

/**
 * Derive `provides` / `needs` resource tokens from an `effect-spec.v1` using
 * a game's `effect-vocab.v1` (pure, deterministic).
 */
export function deriveTokensFromEffectSpec(
  spec: InlineEffectSpecLike,
  vocab?: EffectVocabTokensLike,
): { provides: string[]; needs: string[] } {
  const provides: string[] = [];
  const needs: string[] = [];

  if (vocab) {
    const trig = spec.trigger;
    const tdef = vocab.triggers?.[trig.on];
    if (tdef) {
      provides.push(...expandTemplateTokens(tdef.provides, trig));
      needs.push(...expandTemplateTokens(tdef.needs, trig));
    }
    for (const cond of spec.conditions ?? []) {
      const cdef = vocab.conditions?.[cond.is];
      if (cdef) {
        needs.push(...expandTemplateTokens(cdef.needs, cond));
      }
    }
    for (const eff of spec.effects ?? []) {
      const edef = vocab.effects?.[eff.do];
      if (edef) {
        provides.push(...expandTemplateTokens(edef.provides, eff));
        needs.push(...expandTemplateTokens(edef.needs, eff));
      }
    }
  }

  for (const prop of spec.proposals ?? []) {
    if (prop.provides) provides.push(...prop.provides);
    if (prop.needs) needs.push(...prop.needs);
  }

  return { provides: uniq(provides), needs: uniq(needs) };
}

interface ImpliedMatch {
  target: string;
  via: string;
}

/**
 * Compute all tokens satisfied by providing `rawToken`, following `tokenDef.implies`
 * transitively without infinite loops.
 */
function expandProvidedToken(
  rawToken: string,
  tokenDefs: Record<string, BuildTokenDef>,
): ImpliedMatch[] {
  const result: ImpliedMatch[] = [];
  const visited = new Set<string>([rawToken]);
  const queue: string[] = [rawToken];
  result.push({ target: rawToken, via: rawToken });

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const def = tokenDefs[cur];
    if (!def?.implies) continue;
    for (const next of def.implies) {
      if (!next || visited.has(next)) continue;
      visited.add(next);
      result.push({ target: next, via: rawToken });
      queue.push(next);
    }
  }
  return result;
}

function getTokenDef(
  token: string,
  tokenDefs: Record<string, BuildTokenDef>,
): BuildTokenDef | undefined {
  if (tokenDefs[token]) return tokenDefs[token];
  const alts = splitTokenAlternatives(token);
  for (const alt of alts) {
    if (tokenDefs[alt]) return tokenDefs[alt];
  }
  return undefined;
}

function tokenLabel(token: string, tokenDefs: Record<string, BuildTokenDef>): string {
  const exact = tokenDefs[token];
  if (exact?.label) return exact.label;
  const alts = splitTokenAlternatives(token);
  if (alts.length > 1) {
    return alts.map((a) => tokenDefs[a]?.label ?? a).join(" / ");
  }
  return token;
}

function isTokenRare(token: string, tokenDefs: Record<string, BuildTokenDef>): boolean {
  const exact = tokenDefs[token];
  if (exact?.rare !== undefined) return exact.rare;
  const alts = splitTokenAlternatives(token);
  return alts.some((a) => Boolean(tokenDefs[a]?.rare));
}

function tokenEngine(token: string, tokenDefs: Record<string, BuildTokenDef>): string | undefined {
  const exact = tokenDefs[token];
  if (exact?.engine) return exact.engine;
  const alts = splitTokenAlternatives(token);
  for (const a of alts) {
    if (tokenDefs[a]?.engine) return tokenDefs[a]?.engine;
  }
  return undefined;
}

function normalizePieceEntry(entry: BuildPackPieceEntry): {
  ref: string;
  override?: Exclude<BuildPackPieceEntry, string>;
} {
  if (typeof entry === "string") {
    return { ref: entry };
  }
  return { ref: entry.ref, override: entry };
}

function pieceSummary(p: Pick<ResolvedBuildPiece, "ref" | "name" | "kind" | "draft">): PieceRefSummary {
  return {
    ref: p.ref,
    name: p.name,
    kind: p.kind,
    ...(p.draft ? { draft: true } : {}),
  };
}

function specMatchesPiece(spec: InlineEffectSpecLike, piece: ResolvedBuildPiece): boolean {
  if (piece.specId && piece.specId === spec.id) return true;
  if (piece.ref === spec.id) return true;
  if (spec.owner) {
    const ownerRef = `${spec.owner.kind}:${spec.owner.ref}`;
    if (piece.ref === ownerRef) return true;
  }
  return false;
}

function extractInlineOverrides(
  pack: BuildPack,
  draftSpecs?: Record<string, InlineEffectSpecLike>,
): InlineEffectSpecLike[] {
  const out: InlineEffectSpecLike[] = [];
  const seen = new Set<string>();
  const add = (spec: InlineEffectSpecLike) => {
    if (seen.has(spec.id)) return;
    seen.add(spec.id);
    out.push(spec);
  };
  if (pack.overrides) {
    for (const val of Object.values(pack.overrides)) {
      if (val && typeof val === "object" && val.kind === "effect_spec") {
        add(val);
      }
    }
  }
  if (draftSpecs) {
    for (const val of Object.values(draftSpecs)) {
      if (val && typeof val === "object" && val.kind === "effect_spec") {
        add(val);
      }
    }
  }
  return out;
}

function buildEffectiveProvidedMap(
  piece: Pick<BuildPoolPiece, "provides">,
  tokenDefs: Record<string, BuildTokenDef>,
): Map<string, string[]> {
  // targetToken -> list of direct raw tokens that imply/provide it
  const map = new Map<string, string[]>();
  for (const raw of piece.provides) {
    for (const match of expandProvidedToken(raw, tokenDefs)) {
      const list = map.get(match.target) ?? [];
      if (!list.includes(match.via)) list.push(match.via);
      map.set(match.target, list);
    }
  }
  return map;
}

function rankCandidatesForTokens(
  missingTokens: readonly string[],
  poolPieces: readonly BuildPoolPiece[],
  inBuildRefs: ReadonlySet<string>,
  tokenDefs: Record<string, BuildTokenDef>,
  maxCandidates: number,
): CandidateSuggestion[] {
  const suggestions: CandidateSuggestion[] = [];
  for (const candidate of poolPieces) {
    if (inBuildRefs.has(candidate.ref)) continue;
    const providedMap = buildEffectiveProvidedMap(candidate, tokenDefs);
    const fills: string[] = [];
    const vias: string[] = [];

    for (const missing of missingTokens) {
      const alts = splitTokenAlternatives(missing);
      for (const alt of alts) {
        const directSources = providedMap.get(alt);
        if (directSources && directSources.length > 0) {
          if (!fills.includes(alt)) fills.push(alt);
          for (const v of directSources) {
            if (!vias.includes(v)) vias.push(v);
          }
        }
      }
    }

    if (fills.length === 0) continue;
    // Higher score = fills more missing tokens, favors rare/direct makers, lower cost tie-break
    const rareBonus = fills.reduce((acc, t) => acc + (isTokenRare(t, tokenDefs) ? 2 : 0), 0);
    const directBonus = fills.some((t) => candidate.provides.includes(t)) ? 1 : 0;
    const score = fills.length * 10 + rareBonus + directBonus;
    suggestions.push({
      ref: candidate.ref,
      name: candidate.name,
      kind: candidate.kind,
      ...(candidate.subtitle ? { subtitle: candidate.subtitle } : {}),
      ...(candidate.cost !== undefined ? { cost: candidate.cost } : {}),
      ...(candidate.color ? { color: candidate.color } : {}),
      ...(candidate.sprite ? { sprite: candidate.sprite } : {}),
      fillsTokens: fills,
      providedVia: vias,
      score,
    });
  }

  suggestions.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ca = a.cost ?? 99;
    const cb = b.cost ?? 99;
    if (ca !== cb) return ca - cb;
    return a.ref.localeCompare(b.ref);
  });

  return suggestions.slice(0, maxCandidates);
}

function detectCollisions(
  pieces: readonly ResolvedBuildPiece[],
  inlineSpecs: readonly InlineEffectSpecLike[],
  pool: BuildPool,
): CollisionDiagnostic[] {
  const existing: ExistingCoreEntry[] = [...(pool.existing_cores ?? [])];
  const existingIds = new Set(existing.map((e) => e.id));
  for (const p of pool.pieces) {
    if (!p.core && !p.trigger) continue;
    const id = p.spec_id ?? p.ref;
    if (existingIds.has(id)) continue;
    existingIds.add(id);
    existing.push({
      id,
      owner: p.name,
      name: p.subtitle ?? p.name,
      core: p.core ?? [p.trigger ?? "unknown", (p.effects ?? []).join("+") || "none"],
      ...(p.trigger ? { trigger: p.trigger } : {}),
      ...(p.conditions ? { conditions: p.conditions } : {}),
      ...(p.effects ? { effects: p.effects } : {}),
    });
  }

  interface CheckSubject {
    id: string;
    ownerRef?: string;
    name: string;
    core: [string, string];
    trigger?: string;
    conditions?: string[];
    effects?: string[];
  }

  const subjects: CheckSubject[] = [];
  const seenSubjectIds = new Set<string>();

  for (const spec of inlineSpecs) {
    const trig = spec.trigger.on;
    const conds = (spec.conditions ?? []).map((c) => c.is);
    const effs = spec.effects.map((e) => e.do);
    const core: [string, string] = spec.core ?? [trig, effs.join("+") || "none"];
    const ownerRef = spec.owner ? `${spec.owner.kind}:${spec.owner.ref}` : undefined;
    subjects.push({
      id: spec.id,
      ownerRef,
      name: spec.owner?.name ? `${spec.owner.name}·${spec.name}` : spec.name,
      core,
      trigger: trig,
      conditions: conds,
      effects: effs,
    });
    seenSubjectIds.add(spec.id);
  }

  for (const piece of pieces) {
    if (!piece.draft) continue;
    const id = piece.specId ?? piece.ref;
    if (seenSubjectIds.has(id)) continue;
    if (!piece.core && !piece.trigger) continue;
    subjects.push({
      id,
      ownerRef: piece.ref,
      name: piece.name,
      core: piece.core ?? [piece.trigger ?? "unknown", (piece.effects ?? []).join("+") || "none"],
      trigger: piece.trigger,
      conditions: piece.conditions,
      effects: piece.effects,
    });
    seenSubjectIds.add(id);
  }

  const collisions: CollisionDiagnostic[] = [];
  const seenPairs = new Set<string>();

  const checkAgainst = (subj: CheckSubject, other: ExistingCoreEntry) => {
    if (other.id === subj.id) return;
    if (subj.ownerRef && other.id === subj.ownerRef) return;
    if (subj.ownerRef && subj.ownerRef.startsWith("unit:") && other.id === `sig:${subj.ownerRef.slice(5)}`) {
      return;
    }

    const subjShape =
      subj.trigger && subj.effects
        ? `${subj.trigger}|${(subj.conditions ?? []).join("+")}|${subj.effects.join("+")}`
        : null;
    const otherShape =
      other.trigger && other.effects
        ? `${other.trigger}|${(other.conditions ?? []).join("+")}|${other.effects.join("+")}`
        : null;

    const exactMatch = Boolean(subjShape && otherShape && subjShape === otherShape);
    const coreMatch =
      subj.core[0] === other.core[0] &&
      subj.core[1] === other.core[1] &&
      subj.core[0] !== "unknown";

    if (!exactMatch && !coreMatch) return;
    const pairKey = `${subj.id}::${other.id}`;
    if (seenPairs.has(pairKey)) return;
    seenPairs.add(pairKey);

    const severity: "exact" | "core" = exactMatch ? "exact" : "core";
    const matchLabel =
      other.owner === other.name ? other.name : `${other.owner}·${other.name}`;
    collisions.push({
      sourceId: subj.id,
      sourceName: subj.name,
      matchId: other.id,
      matchOwner: other.owner,
      matchName: other.name,
      core: other.core,
      severity,
      summary:
        severity === "exact"
          ? `「${subj.name}」与「${matchLabel}」结构完全撞车（${other.core[0]} → ${other.core[1]}）`
          : `「${subj.name}」与「${matchLabel}」核心（${other.core[0]}, ${other.core[1]}）重复`,
    });
  };

  for (const subj of subjects) {
    for (const other of existing) {
      checkAgainst(subj, other);
    }
  }

  // Also check pairwise collisions among multiple draft specs in the same build
  for (let i = 0; i < subjects.length; i++) {
    for (let j = i + 1; j < subjects.length; j++) {
      const a = subjects[i]!;
      const b = subjects[j]!;
      checkAgainst(a, {
        id: b.id,
        owner: b.name,
        name: b.name,
        core: b.core,
        trigger: b.trigger,
        conditions: b.conditions,
        effects: b.effects,
      });
    }
  }

  return collisions;
}

/**
 * Pure deterministic synergy graph builder and 8-point diagnostics engine.
 *
 * Input: `(pack, pool, options?)` -> Output: `BuildGraphReport`
 */
export function analyzeBuildGraph(
  pack: BuildPack,
  pool: BuildPool,
  options: AnalyzeBuildGraphOptions = {},
): BuildGraphReport {
  const maxCandidates = options.maxCandidates ?? 6;
  const tokenDefs: Record<string, BuildTokenDef> = { ...(pool.tokens ?? {}) };
  // Merge token metadata from vocab if supplied
  if (options.vocab?.tokens) {
    for (const [tok, meta] of Object.entries(options.vocab.tokens)) {
      if (!tokenDefs[tok]) {
        tokenDefs[tok] = {
          ...(meta.label ? { label: meta.label } : {}),
          ...(meta.rare !== undefined ? { rare: meta.rare } : {}),
          ...(meta.engine ? { engine: meta.engine } : {}),
        };
      }
    }
  }

  const poolByRef = new Map<string, BuildPoolPiece>();
  for (const p of pool.pieces) {
    poolByRef.set(p.ref, p);
  }

  const inlineSpecs = extractInlineOverrides(pack, options.draftSpecs);

  // 1. Resolve all pieces in the build pack (deduplicating repeated refs cleanly)
  const pieces: ResolvedBuildPiece[] = [];
  const seenRefs = new Set<string>();
  for (const entry of pack.pieces) {
    const { ref, override } = normalizePieceEntry(entry);
    if (seenRefs.has(ref)) continue;
    seenRefs.add(ref);
    const base = poolByRef.get(ref);
    const resolved: ResolvedBuildPiece = {
      ref,
      kind: override?.kind ?? base?.kind ?? "other",
      name: override?.name ?? base?.name ?? override?.note ?? ref,
      subtitle: base?.subtitle,
      note: override?.note,
      cost: base?.cost,
      color: base?.color,
      sprite: base?.sprite,
      tags: [...(base?.tags ?? [])],
      provides: uniq(override?.provides ?? base?.provides ?? []),
      needs: uniq(override?.needs ?? base?.needs ?? []),
      enginesProvides: uniq(override?.engines_provides ?? base?.engines_provides ?? []),
      enginesNeeds: uniq(override?.engines_needs ?? base?.engines_needs ?? []),
      specId: base?.spec_id,
      core: override?.core ?? base?.core,
      trigger: base?.trigger,
      conditions: base?.conditions ? [...base.conditions] : undefined,
      effects: base?.effects ? [...base.effects] : undefined,
      draft: Boolean(override?.draft),
      inPool: Boolean(base),
      meta: { ...(base?.meta ?? {}), ...(override?.meta ?? {}) },
    };

    // Apply matching inline effect_spec override if present
    const matchedSpec = inlineSpecs.find((sp) => specMatchesPiece(sp, resolved));
    if (matchedSpec) {
      resolved.draft = true;
      resolved.specId = matchedSpec.id;
      resolved.subtitle = matchedSpec.name;
      resolved.trigger = matchedSpec.trigger.on;
      resolved.conditions = (matchedSpec.conditions ?? []).map((c) => c.is);
      resolved.effects = matchedSpec.effects.map((e) => e.do);
      resolved.core = matchedSpec.core ?? [
        matchedSpec.trigger.on,
        resolved.effects.join("+") || "none",
      ];
      if (options.vocab || (matchedSpec.proposals && matchedSpec.proposals.length > 0)) {
        const derived = deriveTokensFromEffectSpec(matchedSpec, options.vocab);
        // Preserve non-signature engine tags (e.g. wall/rain/sun) while replacing mechanic tokens
        const engineProvides = resolved.provides.filter((t) => Boolean(tokenEngine(t, tokenDefs)));
        const engineNeeds = resolved.needs.filter((t) => Boolean(tokenEngine(t, tokenDefs)));
        resolved.provides = uniq([...engineProvides, ...derived.provides]);
        resolved.needs = uniq([...engineNeeds, ...derived.needs]);
      }
    }

    pieces.push(resolved);
  }

  const pieceByRef = new Map<string, ResolvedBuildPiece>(pieces.map((p) => [p.ref, p]));
  const inBuildRefs = new Set<string>(pieces.map((p) => p.ref));

  // Precompute expanded provided tokens for every piece in the build
  // pieceRef -> Map<targetToken, directViaTokens[]>
  const pieceProvidedMaps = new Map<string, Map<string, string[]>>();
  for (const p of pieces) {
    pieceProvidedMaps.set(p.ref, buildEffectiveProvidedMap(p, tokenDefs));
  }

  // 2. Match providers -> resource tokens -> consumers (only cross-piece edges count for synergy)
  interface ResourceAcc {
    token: string;
    providers: Map<string, PieceRefSummary>;
    consumers: Map<string, PieceRefSummary>;
    viaByProvider: Map<string, string[]>;
    viaTokens: Set<string>;
    missing: boolean;
  }
  const resourcesMap = new Map<string, ResourceAcc>();
  const ensureResource = (token: string): ResourceAcc => {
    let acc = resourcesMap.get(token);
    if (!acc) {
      acc = {
        token,
        providers: new Map(),
        consumers: new Map(),
        viaByProvider: new Map(),
        viaTokens: new Set(),
        missing: false,
      };
      resourcesMap.set(token, acc);
    }
    return acc;
  };

  // Track which raw provided tokens on each piece got consumed by another piece or reaction
  const consumedRawProvides = new Set<string>(); // `${pieceRef}::${rawToken}`

  // Directed piece-to-piece edges for cycles, chains, degree
  interface PieceLink {
    from: string;
    to: string;
    token: string;
    via?: string;
    viaReaction?: string;
  }
  const pieceLinks: PieceLink[] = [];
  const pieceLinkSet = new Set<string>();
  const addPieceLink = (link: PieceLink) => {
    if (link.from === link.to) return;
    const key = `${link.from}->${link.to}::${link.token}`;
    if (pieceLinkSet.has(key)) return;
    pieceLinkSet.add(key);
    pieceLinks.push(link);
  };

  // Missing link records
  const missingByNeed = new Map<
    string,
    {
      token: string;
      alternatives: string[];
      neededBy: Map<string, PieceRefSummary>;
    }
  >();

  for (const consumer of pieces) {
    for (const needRaw of consumer.needs) {
      const alts = splitTokenAlternatives(needRaw);
      let matchedAny = false;

      for (const alt of alts) {
        const matchedProviders: Array<{ provider: ResolvedBuildPiece; vias: string[] }> = [];
        for (const provider of pieces) {
          if (provider.ref === consumer.ref) continue;
          const pMap = pieceProvidedMaps.get(provider.ref)!;
          const vias = pMap.get(alt);
          if (vias && vias.length > 0) {
            matchedProviders.push({ provider, vias });
          }
        }

        if (matchedProviders.length > 0) {
          matchedAny = true;
          const acc = ensureResource(alt);
          acc.consumers.set(consumer.ref, pieceSummary(consumer));
          for (const { provider, vias } of matchedProviders) {
            acc.providers.set(provider.ref, pieceSummary(provider));
            const existingVias = acc.viaByProvider.get(provider.ref) ?? [];
            for (const v of vias) {
              if (!existingVias.includes(v)) existingVias.push(v);
              acc.viaTokens.add(v);
              consumedRawProvides.add(`${provider.ref}::${v}`);
            }
            acc.viaByProvider.set(provider.ref, existingVias);
            addPieceLink({
              from: provider.ref,
              to: consumer.ref,
              token: alt,
              via: vias[0] !== alt ? vias[0] : undefined,
            });
          }
        }
      }

      if (!matchedAny) {
        let entry = missingByNeed.get(needRaw);
        if (!entry) {
          entry = { token: needRaw, alternatives: alts, neededBy: new Map() };
          missingByNeed.set(needRaw, entry);
        }
        entry.neededBy.set(consumer.ref, pieceSummary(consumer));
        const acc = ensureResource(needRaw);
        acc.consumers.set(consumer.ref, pieceSummary(consumer));
        acc.missing = true;
      }
    }
  }

  // 3. Evaluate reactions (two or more required tokens converging into a reaction node ✸)
  const reactionNodes: BuildGraphReactionNode[] = [];
  const edges: BuildGraphEdge[] = [];
  const edgeSet = new Set<string>();
  const addEdge = (edge: BuildGraphEdge) => {
    if (edgeSet.has(edge.id)) return;
    edgeSet.add(edge.id);
    edges.push(edge);
  };

  for (const reaction of pool.reactions ?? []) {
    const providersByRequire: Record<string, PieceRefSummary[]> = {};
    const missingRequires: string[] = [];

    for (const reqToken of reaction.requires) {
      const alts = splitTokenAlternatives(reqToken);
      const found: PieceRefSummary[] = [];
      const foundRefs = new Set<string>();

      for (const provider of pieces) {
        const pMap = pieceProvidedMaps.get(provider.ref)!;
        for (const alt of alts) {
          const vias = pMap.get(alt);
          if (vias && vias.length > 0 && !foundRefs.has(provider.ref)) {
            foundRefs.add(provider.ref);
            found.push(pieceSummary(provider));
          }
        }
      }
      providersByRequire[reqToken] = found;
      if (found.length === 0) {
        missingRequires.push(reqToken);
      }
    }

    if (missingRequires.length === 0) {
      // Active reaction! Mark all required tokens' providers as consumed and add graph nodes/edges.
      for (const reqToken of reaction.requires) {
        const alts = splitTokenAlternatives(reqToken);
        for (const provider of pieces) {
          const pMap = pieceProvidedMaps.get(provider.ref)!;
          for (const alt of alts) {
            const vias = pMap.get(alt);
            if (vias && vias.length > 0) {
              const acc = ensureResource(alt);
              acc.providers.set(provider.ref, pieceSummary(provider));
              const existingVias = acc.viaByProvider.get(provider.ref) ?? [];
              for (const v of vias) {
                if (!existingVias.includes(v)) existingVias.push(v);
                acc.viaTokens.add(v);
                consumedRawProvides.add(`${provider.ref}::${v}`);
              }
              acc.viaByProvider.set(provider.ref, existingVias);
              addEdge({
                id: `reaction_in:${alt}->reaction:${reaction.id}`,
                kind: "reaction_in",
                from: `res:${alt}`,
                to: `reaction:${reaction.id}`,
                token: alt,
                label: tokenLabel(alt, tokenDefs),
                rare: isTokenRare(alt, tokenDefs),
                inCycle: false,
              });
            }
          }
        }
      }

      // Connect reaction outputs to any piece needing those produced tokens
      for (const prod of reaction.produces ?? []) {
        for (const match of expandProvidedToken(prod, tokenDefs)) {
          for (const consumer of pieces) {
            for (const needRaw of consumer.needs) {
              if (splitTokenAlternatives(needRaw).includes(match.target)) {
                const acc = ensureResource(match.target);
                acc.consumers.set(consumer.ref, pieceSummary(consumer));
                acc.missing = false;
                missingByNeed.delete(needRaw);
                addEdge({
                  id: `reaction_out:reaction:${reaction.id}->res:${match.target}`,
                  kind: "reaction_out",
                  from: `reaction:${reaction.id}`,
                  to: `res:${match.target}`,
                  token: match.target,
                  via: match.via !== match.target ? match.via : undefined,
                  label: tokenLabel(match.via, tokenDefs),
                  rare: isTokenRare(match.target, tokenDefs),
                  inCycle: false,
                });
                // Link reaction's providers -> consumer
                for (const provList of Object.values(providersByRequire)) {
                  for (const prov of provList) {
                    addPieceLink({
                      from: prov.ref,
                      to: consumer.ref,
                      token: match.target,
                      viaReaction: reaction.id,
                    });
                  }
                }
              }
            }
          }
        }
      }

      reactionNodes.push({
        id: reaction.id,
        name: reaction.name,
        requires: [...reaction.requires],
        produces: [...(reaction.produces ?? [])],
        ...(reaction.color ? { color: reaction.color } : {}),
        ...(reaction.description ? { description: reaction.description } : {}),
        status: "active",
        missingRequires: [],
        providersByRequire,
        candidates: [],
      });
    } else if (missingRequires.length === 1 && reaction.requires.length - missingRequires.length >= 1) {
      const candidates = rankCandidatesForTokens(
        missingRequires,
        pool.pieces,
        inBuildRefs,
        tokenDefs,
        Math.min(4, maxCandidates),
      );
      reactionNodes.push({
        id: reaction.id,
        name: reaction.name,
        requires: [...reaction.requires],
        produces: [...(reaction.produces ?? [])],
        ...(reaction.color ? { color: reaction.color } : {}),
        ...(reaction.description ? { description: reaction.description } : {}),
        status: "partial",
        missingRequires,
        providersByRequire,
        candidates,
      });
    }
  }

  // 4. Identify unconsumed providers (铺了没人收)
  const unconsumedByToken = new Map<string, Map<string, PieceRefSummary>>();
  for (const provider of pieces) {
    for (const raw of provider.provides) {
      if (consumedRawProvides.has(`${provider.ref}::${raw}`)) continue;
      let provMap = unconsumedByToken.get(raw);
      if (!provMap) {
        provMap = new Map();
        unconsumedByToken.set(raw, provMap);
      }
      provMap.set(provider.ref, pieceSummary(provider));
    }
  }

  const unconsumedProviders: UnconsumedProviderDiagnostic[] = [];
  for (const [tok, provMap] of [...unconsumedByToken.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const provs = [...provMap.values()];
    const lbl = tokenLabel(tok, tokenDefs);
    unconsumedProviders.push({
      token: tok,
      label: lbl,
      rare: isTokenRare(tok, tokenDefs),
      providedBy: provs,
      severity: "hint",
      summary: `〔${lbl}〕已由 ${provs.map((p) => p.name).join(" / ")} 铺出，但当前阵容没人兑现`,
    });
  }

  // 5. Detect directed cycles (闭环) over piece -> token -> piece links
  const adj = new Map<string, PieceLink[]>();
  for (const link of pieceLinks) {
    const list = adj.get(link.from) ?? [];
    list.push(link);
    adj.set(link.from, list);
  }
  for (const list of adj.values()) {
    list.sort((a, b) => `${a.to}:${a.token}`.localeCompare(`${b.to}:${b.token}`));
  }

  const cycles: CycleDiagnostic[] = [];
  const seenCycleKeys = new Set<string>();
  const cyclePiecePairs = new Set<string>();
  const MAX_CYCLE_LEN = 6;

  const sortedPieceRefs = pieces.map((p) => p.ref).sort();
  for (const startRef of sortedPieceRefs) {
    const stackRefs: string[] = [startRef];
    const stackTokens: string[] = [];
    const visitedInPath = new Set<string>([startRef]);

    const dfs = (cur: string) => {
      if (stackRefs.length > MAX_CYCLE_LEN) return;
      for (const link of adj.get(cur) ?? []) {
        if (link.to === startRef && stackRefs.length >= 2) {
          const cyclePieces = [...stackRefs];
          const cycleTokens = [...stackTokens, link.token];
          const canonicalKey = `${cyclePieces.join("->")}|${cycleTokens.join("->")}`;
          if (!seenCycleKeys.has(canonicalKey)) {
            seenCycleKeys.add(canonicalKey);
            for (let i = 0; i < cyclePieces.length; i++) {
              const u = cyclePieces[i]!;
              const v = cyclePieces[(i + 1) % cyclePieces.length]!;
              const t = cycleTokens[i]!;
              cyclePiecePairs.add(`${u}->${v}::${t}`);
            }
            const summaries = cyclePieces.map((r) => pieceSummary(pieceByRef.get(r)!));
            const tokenLabels = cycleTokens.map((t) => tokenLabel(t, tokenDefs));
            const pathLabel = [...tokenLabels, tokenLabels[0]!].join(" → ");
            const piecePath = [...summaries.map((s) => s.name), summaries[0]!.name].join(" → ");
            cycles.push({
              id: `cycle:${cycles.length + 1}`,
              pieces: summaries,
              tokens: cycleTokens,
              pathLabel,
              summary: `循环引擎（${pathLabel}）：${piecePath}`,
            });
          }
          continue;
        }
        // Only explore nodes lexicographically >= startRef so each simple cycle is canonical
        if (link.to < startRef) continue;
        if (visitedInPath.has(link.to)) continue;
        visitedInPath.add(link.to);
        stackRefs.push(link.to);
        stackTokens.push(link.token);
        dfs(link.to);
        stackTokens.pop();
        stackRefs.pop();
        visitedInPath.delete(link.to);
      }
    };

    dfs(startRef);
  }

  // Helper to check if a piece->token or token->piece edge participates in a cycle
  const isProviderEdgeInCycle = (providerRef: string, token: string): boolean =>
    [...cyclePiecePairs].some((k) => k.startsWith(`${providerRef}->`) && k.endsWith(`::${token}`));
  const isConsumerEdgeInCycle = (consumerRef: string, token: string): boolean =>
    [...cyclePiecePairs].some((k) => k.includes(`->${consumerRef}::${token}`));

  // 6. Emit resource nodes & piece<->resource edges
  const resourceNodes: BuildGraphResourceNode[] = [];
  for (const [token, acc] of [...resourcesMap.entries()].sort((a, b) => {
    const aActive = a[1].missing ? 1 : 0;
    const bActive = b[1].missing ? 1 : 0;
    if (aActive !== bActive) return aActive - bActive;
    const aRare = isTokenRare(a[0], tokenDefs) ? 0 : 1;
    const bRare = isTokenRare(b[0], tokenDefs) ? 0 : 1;
    if (aRare !== bRare) return aRare - bRare;
    return a[0].localeCompare(b[0]);
  })) {
    const providers = [...acc.providers.values()];
    const consumers = [...acc.consumers.values()];
    const status: BuildGraphResourceNode["status"] = acc.missing
      ? "missing"
      : consumers.length === 0 &&
          !reactionNodes.some((r) => r.status === "active" && r.requires.some((req) => splitTokenAlternatives(req).includes(token)))
        ? "unconsumed"
        : "active";
    const def = getTokenDef(token, tokenDefs);
    resourceNodes.push({
      token,
      label: tokenLabel(token, tokenDefs),
      rare: isTokenRare(token, tokenDefs),
      ...(tokenEngine(token, tokenDefs) ? { engine: tokenEngine(token, tokenDefs) } : {}),
      ...(def?.color ? { color: def.color } : {}),
      status,
      providers,
      consumers,
      viaTokens: [...acc.viaTokens],
    });

    for (const prov of providers) {
      const vias = acc.viaByProvider.get(prov.ref) ?? [token];
      const via = vias[0] && vias[0] !== token ? vias[0] : undefined;
      const inCycle = isProviderEdgeInCycle(prov.ref, token);
      addEdge({
        id: `provides:${prov.ref}->res:${token}`,
        kind: "provides",
        from: prov.ref,
        to: `res:${token}`,
        token,
        ...(via ? { via } : {}),
        label: via ? tokenLabel(via, tokenDefs) : tokenLabel(token, tokenDefs),
        rare: isTokenRare(via ?? token, tokenDefs),
        inCycle,
      });
    }

    for (const cons of consumers) {
      const inCycle = isConsumerEdgeInCycle(cons.ref, token);
      addEdge({
        id: `needs:res:${token}->${cons.ref}`,
        kind: "needs",
        from: `res:${token}`,
        to: cons.ref,
        token,
        label: tokenLabel(token, tokenDefs),
        rare: isTokenRare(token, tokenDefs),
        inCycle,
      });
    }
  }

  // 7. Compute degrees per piece (counting active piece<->resource edges & reaction participation)
  const inDegreeMap = new Map<string, number>();
  const outDegreeMap = new Map<string, number>();
  const fedByTokensMap = new Map<string, Set<string>>();
  for (const p of pieces) {
    inDegreeMap.set(p.ref, 0);
    outDegreeMap.set(p.ref, 0);
    fedByTokensMap.set(p.ref, new Set());
  }

  // Count satisfied edges (ignore missing-link edges for connected/island status!)
  const activeResources = new Set(
    resourceNodes.filter((r) => r.status === "active").map((r) => r.token),
  );
  for (const edge of edges) {
    if (edge.kind === "provides" && activeResources.has(edge.token)) {
      outDegreeMap.set(edge.from, (outDegreeMap.get(edge.from) ?? 0) + 1);
    } else if (edge.kind === "needs" && activeResources.has(edge.token)) {
      inDegreeMap.set(edge.to, (inDegreeMap.get(edge.to) ?? 0) + 1);
      fedByTokensMap.get(edge.to)?.add(edge.token);
    }
  }

  // 8. Core diagnostic (核心): highest inDegree + outDegree payoff/consumer piece
  const connectedPayoffs = pieces.filter((p) => (inDegreeMap.get(p.ref) ?? 0) > 0);
  const corePool =
    connectedPayoffs.length > 0
      ? connectedPayoffs
      : pieces.filter((p) => (outDegreeMap.get(p.ref) ?? 0) > 0);

  let core: CoreDiagnostic | null = null;
  if (corePool.length > 0) {
    const scored = corePool
      .map((p) => {
        const ind = inDegreeMap.get(p.ref) ?? 0;
        const outd = outDegreeMap.get(p.ref) ?? 0;
        const fedTokens = [...(fedByTokensMap.get(p.ref) ?? [])];
        const rareFeedBonus = fedTokens.filter((t) => isTokenRare(t, tokenDefs)).length;
        const score = ind + outd;
        return { p, ind, outd, score, rareFeedBonus, fedTokens };
      })
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (b.ind !== a.ind) return b.ind - a.ind;
        if (b.rareFeedBonus !== a.rareFeedBonus) return b.rareFeedBonus - a.rareFeedBonus;
        return a.p.ref.localeCompare(b.p.ref);
      });

    const best = scored[0]!;
    const fedLabels = best.fedTokens.map((t) => `〔${tokenLabel(t, tokenDefs)}〕`).join("、");
    core = {
      piece: pieceSummary(best.p),
      inDegree: best.ind,
      outDegree: best.outd,
      score: best.score,
      fedByTokens: best.fedTokens,
      summary:
        fedLabels.length > 0
          ? `核心兑现：${best.p.name}（吃 ${fedLabels}，入边 ${best.ind} / 出边 ${best.outd}）`
          : `核心枢纽：${best.p.name}（出边 ${best.outd}）`,
    };
  }

  // 9. Missing links diagnostic (缺环 + 候选)
  const missingLinks: MissingLinkDiagnostic[] = [];
  for (const [, entry] of [...missingByNeed.entries()].sort((a, b) => {
    const ar = isTokenRare(a[0], tokenDefs) ? 0 : 1;
    const br = isTokenRare(b[0], tokenDefs) ? 0 : 1;
    if (ar !== br) return ar - br;
    return a[0].localeCompare(b[0]);
  })) {
    const neededBy = [...entry.neededBy.values()];
    const allMatchingPool = rankCandidatesForTokens(
      [entry.token],
      pool.pieces,
      inBuildRefs,
      tokenDefs,
      pool.pieces.length,
    );
    const candidates = allMatchingPool.slice(0, maxCandidates);
    const lbl = tokenLabel(entry.token, tokenDefs);
    const eng = tokenEngine(entry.token, tokenDefs);
    const candText =
      candidates.length > 0
        ? ` → 候选：${candidates.slice(0, 4).map((c) => c.name).join(" / ")}`
        : "（卡池暂无可用制造者）";
    missingLinks.push({
      token: entry.token,
      alternatives: entry.alternatives,
      label: lbl,
      rare: isTokenRare(entry.token, tokenDefs),
      ...(eng ? { engine: eng } : {}),
      neededBy,
      poolSupplyCount: allMatchingPool.length,
      candidates,
      summary: `${neededBy.map((p) => p.name).join(" / ")} 需要〔${lbl}〕，缺制造者${candText}`,
    });
  }

  // 10. Islands diagnostic (孤岛)
  const islands: IslandDiagnostic[] = [];
  for (const p of pieces) {
    const ind = inDegreeMap.get(p.ref) ?? 0;
    const outd = outDegreeMap.get(p.ref) ?? 0;
    if (ind === 0 && outd === 0) {
      islands.push({
        piece: pieceSummary(p),
        summary: `「${p.name}」和当前阵容没有任何联动边`,
      });
    }
  }

  // 11. Build type diagnostic (引擎型 / 自然型)
  const rareTokensInBuild = new Set<string>();
  const activeEnginesSet = new Set<string>();
  const missingEnginesSet = new Set<string>();

  for (const r of resourceNodes) {
    if (r.rare && r.status !== "unconsumed") {
      rareTokensInBuild.add(r.token);
    }
    if (r.engine) {
      if (r.status === "active") activeEnginesSet.add(r.engine);
      else if (r.status === "missing") missingEnginesSet.add(r.engine);
    }
  }
  for (const p of pieces) {
    for (const e of p.enginesProvides) {
      if (pieces.some((q) => q.ref !== p.ref && q.enginesNeeds.includes(e))) {
        activeEnginesSet.add(e);
      }
    }
    for (const e of p.enginesNeeds) {
      if (!pieces.some((q) => q.ref !== p.ref && q.enginesProvides.includes(e))) {
        missingEnginesSet.add(e);
      }
    }
  }
  // Remove active engines from missing set
  for (const e of activeEnginesSet) missingEnginesSet.delete(e);

  const isEngineBuild =
    rareTokensInBuild.size > 0 || activeEnginesSet.size > 0 || missingEnginesSet.size > 0;
  const activeEngines = [...activeEnginesSet].sort();
  const missingEngines = [...missingEnginesSet].sort();
  const engineNameOf = (id: string) => pool.engines?.[id]?.name ?? id;

  const buildType: BuildTypeDiagnostic = {
    kind: isEngineBuild ? "engine" : "natural",
    label: isEngineBuild ? "引擎型" : "自然型",
    rareTokens: [...rareTokensInBuild].sort(),
    activeEngines,
    missingEngines,
    summary: isEngineBuild
      ? activeEngines.length > 0
        ? `引擎型（已启动：${activeEngines.map(engineNameOf).join(" / ")}${
            missingEngines.length > 0 ? `；缺引擎：${missingEngines.map(engineNameOf).join(" / ")}` : ""
          }）`
        : `引擎型（依赖稀有条件：${[...rareTokensInBuild]
            .map((t) => `〔${tokenLabel(t, tokenDefs)}〕`)
            .join("、")}）`
      : "自然型（不依赖稀有引擎条件，靠通用资源联动）",
  };

  // 12. Chains diagnostic (串联: A --tok1--> B --tok2--> C, prioritizing distinct engine chains)
  const chains: ChainDiagnostic[] = [];
  const seenChains = new Set<string>();
  const incomingLinks = new Map<string, PieceLink[]>();
  const outgoingLinks = new Map<string, PieceLink[]>();
  for (const link of pieceLinks) {
    const inc = incomingLinks.get(link.to) ?? [];
    inc.push(link);
    incomingLinks.set(link.to, inc);
    const out = outgoingLinks.get(link.from) ?? [];
    out.push(link);
    outgoingLinks.set(link.from, out);
  }

  for (const relay of pieces) {
    const inList = incomingLinks.get(relay.ref) ?? [];
    const outList = outgoingLinks.get(relay.ref) ?? [];
    for (const inc of inList) {
      for (const out of outList) {
        if (inc.from === out.to) continue; // 2-cycle, already reported under cycles
        if (inc.token === out.token) continue;
        const key = `${inc.from}->${relay.ref}->${out.to}|${inc.token}|${out.token}`;
        if (seenChains.has(key)) continue;
        seenChains.add(key);

        const fromP = pieceByRef.get(inc.from)!;
        const toP = pieceByRef.get(out.to)!;
        const fromEng = tokenEngine(inc.token, tokenDefs) ?? fromP.enginesProvides[0];
        const toEng = tokenEngine(out.token, tokenDefs) ?? toP.enginesNeeds[0];
        const engineChain = Boolean(
          (fromEng && toEng && fromEng !== toEng) ||
            (isTokenRare(inc.token, tokenDefs) && isTokenRare(out.token, tokenDefs)),
        );
        const inLbl = tokenLabel(inc.token, tokenDefs);
        const outLbl = tokenLabel(out.token, tokenDefs);
        const label = `${inLbl} → ${outLbl}`;
        chains.push({
          id: `chain:${chains.length + 1}`,
          fromPiece: pieceSummary(fromP),
          relayPiece: pieceSummary(relay),
          toPiece: pieceSummary(toP),
          inputToken: inc.token,
          outputToken: out.token,
          ...(fromEng ? { fromEngine: fromEng } : {}),
          ...(toEng ? { toEngine: toEng } : {}),
          engineChain,
          label,
          summary: engineChain
            ? `引擎串联（${label}）：${fromP.name} → ${relay.name} → ${toP.name}`
            : `资源串联（${label}）：${fromP.name} → ${relay.name} → ${toP.name}`,
        });
      }
    }
  }
  chains.sort((a, b) => {
    if (a.engineChain !== b.engineChain) return a.engineChain ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  // 13. Collisions diagnostic (撞车)
  const collisions = detectCollisions(pieces, inlineSpecs, pool);

  // 14. Build 3-column layered layout (makers -> resources -> consumers, plus islands)
  const pieceNodes: BuildGraphPieceNode[] = [];
  const connectedPieces = pieces.filter(
    (p) => (inDegreeMap.get(p.ref) ?? 0) > 0 || (outDegreeMap.get(p.ref) ?? 0) > 0,
  );
  const pureMakersCount = connectedPieces.filter(
    (p) => (inDegreeMap.get(p.ref) ?? 0) === 0 && (outDegreeMap.get(p.ref) ?? 0) > 0,
  ).length;
  const pureConsumersCount = connectedPieces.filter(
    (p) => (inDegreeMap.get(p.ref) ?? 0) > 0 && (outDegreeMap.get(p.ref) ?? 0) === 0,
  ).length;

  let balancedRelayIdx = 0;
  for (const p of pieces) {
    const ind = inDegreeMap.get(p.ref) ?? 0;
    const outd = outDegreeMap.get(p.ref) ?? 0;
    let role: BuildGraphPieceNode["role"];
    let column: BuildGraphPieceNode["column"];

    if (ind === 0 && outd === 0) {
      role = "island";
      column = "islands";
    } else if (ind === 0 && outd > 0) {
      role = "maker";
      column = "makers";
    } else if (ind > 0 && outd === 0) {
      role = "consumer";
      column = "consumers";
    } else {
      role = "relay";
      if (outd > ind) {
        column = "makers";
      } else if (ind > outd) {
        column = "consumers";
      } else if (pureMakersCount === 0 && pureConsumersCount === 0) {
        // Pure cycle: split evenly between makers and consumers for crisp visual loop
        column = balancedRelayIdx % 2 === 0 ? "makers" : "consumers";
        balancedRelayIdx += 1;
      } else if (pureMakersCount === 0) {
        column = "makers";
      } else {
        column = "consumers";
      }
    }

    pieceNodes.push({
      ref: p.ref,
      name: p.name,
      kind: p.kind,
      ...(p.subtitle ? { subtitle: p.subtitle } : {}),
      ...(p.cost !== undefined ? { cost: p.cost } : {}),
      ...(p.color ? { color: p.color } : {}),
      ...(p.sprite ? { sprite: p.sprite } : {}),
      draft: p.draft,
      role,
      column,
      inDegree: ind,
      outDegree: outd,
      isCore: core?.piece.ref === p.ref,
      provides: p.provides,
      needs: p.needs,
    });
  }

  // Mark feedback edges where a consumer-column piece provides back to a resource
  const colByRef = new Map(pieceNodes.map((n) => [n.ref, n.column]));
  for (const edge of edges) {
    if (edge.kind === "provides" && colByRef.get(edge.from) === "consumers") {
      edge.kind = "feedback";
    }
  }

  const diagnostics: BuildGraphDiagnostics = {
    core,
    missingLinks,
    islands,
    unconsumedProviders,
    cycles,
    buildType,
    chains,
    collisions,
  };

  const summaryLines: string[] = [];
  if (core) summaryLines.push(`核心：${core.summary}`);
  summaryLines.push(`类型：${buildType.summary}`);
  if (missingLinks.length > 0) {
    summaryLines.push(`缺环（${missingLinks.length}）：${missingLinks.map((m) => m.summary).join("；")}`);
  } else {
    summaryLines.push("缺环：无");
  }
  if (cycles.length > 0) {
    summaryLines.push(`闭环（${cycles.length}）：${cycles.map((c) => c.summary).join("；")}`);
  }
  if (chains.length > 0) {
    summaryLines.push(`串联（${chains.length}）：${chains.slice(0, 3).map((c) => c.summary).join("；")}`);
  }
  if (islands.length > 0) {
    summaryLines.push(`孤岛（${islands.length}）：${islands.map((i) => i.piece.name).join("、")}`);
  }
  if (unconsumedProviders.length > 0) {
    summaryLines.push(
      `铺了没人收（${unconsumedProviders.length}）：${unconsumedProviders
        .slice(0, 5)
        .map((u) => `〔${u.label}〕`)
        .join("、")}`,
    );
  }
  if (collisions.length > 0) {
    summaryLines.push(`撞车（${collisions.length}）：${collisions.map((c) => c.summary).join("；")}`);
  }

  return {
    schema_version: 1,
    kind: "build_graph_report",
    game: pack.game ?? pool.game,
    packId: pack.id,
    packName: pack.name,
    ...(pack.pitch ? { pitch: pack.pitch } : {}),
    pieces,
    nodes: {
      pieces: pieceNodes,
      resources: resourceNodes,
      reactions: reactionNodes,
    },
    edges,
    layout: {
      makers: pieceNodes.filter((n) => n.column === "makers"),
      resources: resourceNodes,
      consumers: pieceNodes.filter((n) => n.column === "consumers"),
      islands: pieceNodes.filter((n) => n.column === "islands"),
      reactions: reactionNodes,
    },
    diagnostics,
    summaryLines,
  };
}

/**
 * Render a deterministic Markdown report of a `BuildGraphReport` (for CLI `--format md`).
 */
export function formatBuildGraphMarkdown(report: BuildGraphReport): string {
  const { diagnostics, layout } = report;
  const lines: string[] = [];
  lines.push(`# 构筑联动图：${report.packName} (\`${report.packId}\`)`);
  if (report.pitch) {
    lines.push("", `> ${report.pitch}`);
  }
  lines.push(
    "",
    `- **游戏**：\`${report.game}\``,
    `- **零件数**：${report.pieces.length}（制造者 ${layout.makers.length} · 兑现者 ${layout.consumers.length} · 孤岛 ${layout.islands.length}）`,
    `- **类型**：${diagnostics.buildType.summary}`,
    `- **核心**：${diagnostics.core ? diagnostics.core.summary : "无（尚无有效联动）"}`,
  );

  lines.push("", "## 三列分层联动");
  lines.push("", "| 列 | 节点 |");
  lines.push("|---|---|");
  lines.push(
    `| 制造者 | ${
      layout.makers.length > 0
        ? layout.makers.map((m) => `${m.name}${m.draft ? "(草稿)" : ""}${m.role === "relay" ? "[中继]" : ""}`).join("、")
        : "—"
    } |`,
  );
  lines.push(
    `| 资源 / 条件 | ${
      layout.resources.length > 0
        ? layout.resources
            .map(
              (r) =>
                `${r.label}${r.rare ? "★" : ""}${r.status === "missing" ? "(缺)" : ""}`,
            )
            .join("、")
        : "—"
    } |`,
  );
  lines.push(
    `| 兑现者 | ${
      layout.consumers.length > 0
        ? layout.consumers
            .map(
              (c) =>
                `${c.name}${c.isCore ? "◀核心" : ""}${c.draft ? "(草稿)" : ""}${c.role === "relay" ? "[中继]" : ""}`,
            )
            .join("、")
        : "—"
    } |`,
  );

  const activeReactions = layout.reactions.filter((r) => r.status === "active");
  if (activeReactions.length > 0) {
    lines.push("", "## 已激活反应 ✸");
    for (const r of activeReactions) {
      lines.push(`- **✸ ${r.name}**（${r.requires.join(" + ")}）${r.description ? `：${r.description}` : ""}`);
    }
  }

  lines.push("", "## 八项结构诊断");
  lines.push(`1. **核心**：${diagnostics.core ? diagnostics.core.summary : "无"}`);
  lines.push(
    `2. **缺环**：${
      diagnostics.missingLinks.length > 0
        ? diagnostics.missingLinks.map((m) => m.summary).join("；")
        : "无"
    }`,
  );
  lines.push(
    `3. **孤岛**：${
      diagnostics.islands.length > 0
        ? diagnostics.islands.map((i) => i.summary).join("；")
        : "无"
    }`,
  );
  lines.push(
    `4. **铺了没人收**：${
      diagnostics.unconsumedProviders.length > 0
        ? diagnostics.unconsumedProviders.map((u) => u.summary).join("；")
        : "无"
    }`,
  );
  lines.push(
    `5. **闭环**：${
      diagnostics.cycles.length > 0
        ? diagnostics.cycles.map((c) => c.summary).join("；")
        : "无"
    }`,
  );
  lines.push(`6. **引擎型 / 自然型**：${diagnostics.buildType.summary}`);
  lines.push(
    `7. **串联**：${
      diagnostics.chains.length > 0
        ? diagnostics.chains.map((c) => c.summary).join("；")
        : "无"
    }`,
  );
  lines.push(
    `8. **撞车**：${
      diagnostics.collisions.length > 0
        ? diagnostics.collisions.map((c) => c.summary).join("；")
        : "无"
    }`,
  );

  return lines.join("\n") + "\n";
}
