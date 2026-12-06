/**
 * Shared 3-Column Layered Synergy Graph SVG component (`tools/studio/build-graph-svg.ts`).
 *
 * Consumes `BuildGraphReport` from `modules/build-graph` and renders:
 * - Desktop interactive 3-column SVG (`制造者 -> 资源 / 条件 + ✸ 反应 -> 兑现者`)
 * - Mobile compact 3-tier stacked view
 * - Missing-link one-click candidate completion buttons
 * - 8-point diagnostics summary strip
 *
 * Pure DOM + SVG, zero framework dependencies, zero game-specific hardcoding.
 */

import type {
  BuildGraphReport,
  BuildGraphResourceNode,
} from "./types.ts";

function esc(v: unknown): string {
  return String(v ?? "").replace(/[&<>"']/g, (c) => {
    const map: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return map[c] ?? c;
  });
}

export interface EdgeSelectionInfo {
  edgeId: string;
  token: string;
  label: string;
  from: string;
  to: string;
  pieceNames: string[];
}

export interface BuildGraphSvgCallbacks {
  selectedEdge?: EdgeSelectionInfo | null;
  onEdgeClick?: (selection: EdgeSelectionInfo) => void;
  onPieceClick?: (ref: string) => void;
  onAddCandidate?: (ref: string) => void;
}

export interface BuildGraphSvgRenderOptions {
  selectedEdge?: EdgeSelectionInfo | null;
  width?: number;
}

/**
 * Pure function returning the complete 3-column layered SVG markup string for a
 * `BuildGraphReport` (safe for SSR, snapshot tests, or DOM injection).
 */
export function renderBuildGraphSvgMarkup(
  report: BuildGraphReport,
  options: BuildGraphSvgRenderOptions = {},
): string {
  if (!report.pieces.length) {
    return `<svg class="gk-bg-svg" viewBox="0 0 820 120" role="img" aria-label="构筑联动图"><text x="410" y="64" text-anchor="middle" font-size="13" fill="#646854">添加零件以生成三列分层联动图</text></svg>`;
  }

  const makers = report.layout.makers;
  const resources = report.layout.resources;
  const consumers = report.layout.consumers;
  const activeReactions = report.layout.reactions.filter((r) => r.status === "active");

  const W = options.width ?? 820;
  const HEADER_Y = 24;
  const TOP_PAD = 42;
  const ROW_H = 54;
  const RES_H = 38;
  const BOX_W = 178;
  const RES_W = 172;
  const COL_X = { makers: 18, resources: Math.round((W - RES_W) / 2), consumers: W - BOX_W - 18 };

  const leftH = Math.max(1, makers.length) * ROW_H;
  const midH = Math.max(1, resources.length + activeReactions.length) * RES_H;
  const rightH = Math.max(1, consumers.length) * ROW_H;
  const H = Math.max(196, TOP_PAD + Math.max(leftH, midH, rightH) + 28);

  interface BoxPos {
    x: number;
    y: number;
    w: number;
    h: number;
    cx: number;
    cy: number;
  }
  const pos: Record<string, BoxPos> = {};
  const nameByRef = new Map(report.pieces.map((p) => [p.ref, p.name]));

  makers.forEach((n, idx) => {
    const y = TOP_PAD + idx * ROW_H + 6;
    pos[n.ref] = { x: COL_X.makers, y, w: BOX_W, h: 42, cx: COL_X.makers + BOX_W / 2, cy: y + 21 };
  });
  resources.forEach((r, idx) => {
    const y = TOP_PAD + idx * RES_H + 4;
    pos[`res:${r.token}`] = {
      x: COL_X.resources,
      y,
      w: RES_W,
      h: 28,
      cx: COL_X.resources + RES_W / 2,
      cy: y + 14,
    };
  });
  activeReactions.forEach((rx, idx) => {
    const y = TOP_PAD + (resources.length + idx) * RES_H + 6;
    pos[`reaction:${rx.id}`] = {
      x: COL_X.resources + 8,
      y,
      w: RES_W - 16,
      h: 28,
      cx: COL_X.resources + RES_W / 2,
      cy: y + 14,
    };
  });
  consumers.forEach((n, idx) => {
    const y = TOP_PAD + idx * ROW_H + 6;
    pos[n.ref] = {
      x: COL_X.consumers,
      y,
      w: BOX_W,
      h: 42,
      cx: COL_X.consumers + BOX_W / 2,
      cy: y + 21,
    };
  });

  const parts: string[] = [];
  parts.push(
    `<svg class="gk-bg-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="三列分层联动图：${esc(report.packName)}">`,
  );
  parts.push(`<defs>
    <marker id="gk-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#4f6d5c"/></marker>
    <marker id="gk-arrow-rare" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#b8923f"/></marker>
    <marker id="gk-arrow-cycle" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#7a3fa3"/></marker>
    <marker id="gk-arrow-miss" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#9e3d30"/></marker>
  </defs>`);

  parts.push(
    `<text x="${COL_X.makers + BOX_W / 2}" y="${HEADER_Y}" text-anchor="middle" font-size="12" font-weight="700" fill="#2d4a3d">制造者 (${makers.length})</text>`,
  );
  parts.push(
    `<text x="${COL_X.resources + RES_W / 2}" y="${HEADER_Y}" text-anchor="middle" font-size="12" font-weight="700" fill="#2d4a3d">资源 / 条件 (${resources.length})</text>`,
  );
  parts.push(
    `<text x="${COL_X.consumers + BOX_W / 2}" y="${HEADER_Y}" text-anchor="middle" font-size="12" font-weight="700" fill="#2d4a3d">兑现者 (${consumers.length})</text>`,
  );

  const resStatusByTok = new Map<string, BuildGraphResourceNode["status"]>(
    resources.map((r) => [r.token, r.status]),
  );
  const sel = options.selectedEdge ?? null;

  for (const edge of report.edges) {
    const a = pos[edge.from];
    const b = pos[edge.to];
    if (!a || !b) continue;
    const isMissing = resStatusByTok.get(edge.token) === "missing";
    const isSelected = Boolean(
      sel && (sel.edgeId === edge.id || (!sel.edgeId && sel.token === edge.token)),
    );

    let x1: number;
    let y1: number;
    let x2: number;
    let y2: number;
    let dPath: string;
    if (edge.kind === "feedback" || a.x > b.x) {
      x1 = a.x;
      y1 = a.cy + 8;
      x2 = b.x + b.w;
      y2 = b.cy + 6;
      const mx = (x1 + x2) / 2;
      dPath = `M ${x1} ${y1} C ${mx} ${y1 + 28}, ${mx} ${y2 + 28}, ${x2} ${y2}`;
    } else if (edge.kind === "reaction_in") {
      x1 = a.cx;
      y1 = a.y + a.h;
      x2 = b.cx;
      y2 = b.y;
      dPath = `M ${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}`;
    } else {
      x1 = a.x + a.w;
      y1 = a.cy;
      x2 = b.x;
      y2 = b.cy;
      const dx = Math.max(36, (x2 - x1) * 0.48);
      dPath = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
    }

    const stroke = edge.inCycle
      ? "#7a3fa3"
      : isMissing
        ? "#9e3d30"
        : edge.rare
          ? "#b8923f"
          : "#4f6d5c";
    const marker = edge.inCycle
      ? "url(#gk-arrow-cycle)"
      : isMissing
        ? "url(#gk-arrow-miss)"
        : edge.rare
          ? "url(#gk-arrow-rare)"
          : "url(#gk-arrow)";
    const dash = isMissing
      ? `stroke-dasharray="5 4"`
      : edge.kind === "feedback"
        ? `stroke-dasharray="6 3"`
        : "";
    const fromName = nameByRef.get(edge.from) ?? edge.from.replace(/^res:/, "");
    const toName = nameByRef.get(edge.to) ?? edge.to.replace(/^res:/, "");
    const midX = (x1 + x2) / 2;
    const midY = (y1 + y2) / 2 - 4;

    parts.push(
      `<g class="gk-bg-edge${isSelected ? " is-selected" : ""}" data-edge-id="${esc(edge.id)}" data-edge-token="${esc(edge.token)}" data-edge-label="${esc(edge.label)}" data-edge-from="${esc(fromName)}" data-edge-to="${esc(toName)}">
        <path d="${dPath}" fill="none" stroke="transparent" stroke-width="12"/>
        <path class="gk-bg-edge-path" d="${dPath}" fill="none" stroke="${stroke}" stroke-width="${edge.inCycle ? 2.6 : 2}" ${dash} marker-end="${marker}"/>
        ${edge.via ? `<text x="${midX}" y="${midY}" text-anchor="middle" font-size="10" font-weight="600" fill="${stroke}">${esc(edge.label)}${edge.rare ? "★" : ""}</text>` : ""}
      </g>`,
    );
  }

  const drawPiece = (n: (typeof makers)[number]) => {
    const p = pos[n.ref];
    if (!p) return;
    const stroke = n.isCore ? "#b8923f" : n.draft ? "#7a3fa3" : "#2d4a3d";
    const fill = n.isCore ? "#fbf0cf" : n.draft ? "#f4eafc" : "#fffaf0";
    const badge = n.isCore ? "◀核心" : n.draft ? "草稿" : n.role === "relay" ? "中继" : "";
    parts.push(`<g class="gk-bg-piece" data-piece-ref="${esc(n.ref)}">
      <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="5" fill="${fill}" stroke="${stroke}" stroke-width="${n.isCore ? 2.2 : 1.3}" ${n.draft ? 'stroke-dasharray="4 2"' : ""}/>
      <rect x="${p.x}" y="${p.y}" width="5" height="${p.h}" rx="2" fill="${esc(n.color ?? "#2d4a3d")}"/>
      <text x="${p.x + 12}" y="${p.y + 18}" font-size="12" font-weight="700" fill="#242830">${esc(n.name)}</text>
      <text x="${p.x + 12}" y="${p.y + 33}" font-size="10" fill="#646854">${esc((n.subtitle ?? n.kind).slice(0, 15))}</text>
      ${badge ? `<text x="${p.x + p.w - 7}" y="${p.y + 17}" text-anchor="end" font-size="10" font-weight="700" fill="${stroke}">${esc(badge)}</text>` : ""}
    </g>`);
  };
  makers.forEach(drawPiece);
  consumers.forEach(drawPiece);

  for (const r of resources) {
    const p = pos[`res:${r.token}`];
    if (!p) continue;
    const isMissing = r.status === "missing";
    const isSel = sel?.token === r.token;
    const fill = isMissing ? "#f9e7e0" : r.rare ? "#f6ebca" : "#e1efe5";
    const stroke = isMissing ? "#9e3d30" : r.rare ? "#b8923f" : "#26694a";
    const textCol = isMissing ? "#9e3d30" : r.rare ? "#5e440d" : "#1f533a";
    parts.push(`<g class="gk-bg-res${isSel ? " is-selected" : ""}" data-res-token="${esc(r.token)}" data-res-label="${esc(r.label)}">
      <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="14" fill="${fill}" stroke="${stroke}" stroke-width="1.4" ${isMissing ? 'stroke-dasharray="4 3"' : ""}/>
      <text x="${p.cx}" y="${p.y + 18}" text-anchor="middle" font-size="11" font-weight="700" fill="${textCol}">${esc(r.label)}${r.rare ? "★" : ""}${isMissing ? " (缺)" : ""}</text>
    </g>`);
  }

  for (const rx of activeReactions) {
    const p = pos[`reaction:${rx.id}`];
    if (!p) continue;
    parts.push(`<g class="gk-bg-res" data-res-token="${esc(rx.requires[0] ?? rx.name)}" data-res-label="${esc(rx.name)}">
      <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="6" fill="#f1e6fa" stroke="#7a3fa3" stroke-width="1.6"/>
      <text x="${p.cx}" y="${p.y + 18}" text-anchor="middle" font-size="11" font-weight="700" fill="#5e2a84">✸ ${esc(rx.name)}</text>
    </g>`);
  }

  parts.push("</svg>");
  return parts.join("");
}

/**
 * Mount interactive 3-column synergy graph (desktop SVG + mobile 3-tier +
 * islands tray + missing-link one-click fixers + 8 diagnostics cards) into `container`.
 */
export function mountBuildGraphSvg(
  container: HTMLElement,
  report: BuildGraphReport,
  callbacks: BuildGraphSvgCallbacks = {},
): void {
  const { diagnostics: d, layout } = report;
  const activeRx = layout.reactions.filter((r) => r.status === "active");
  const svgHtml = renderBuildGraphSvgMarkup(report, { selectedEdge: callbacks.selectedEdge });

  const mobileHtml = `
    <div class="gk-mgraph-tier">
      <h4>1 · 制造者 (${layout.makers.length})</h4>
      <div class="gk-mgraph-pills">${
        layout.makers.length
          ? layout.makers.map((m) => `<button type="button" class="gk-mgraph-pill" data-piece-ref="${esc(m.ref)}">${esc(m.name)}${m.draft ? " (草稿)" : ""}</button>`).join("")
          : `<span class="gk-mgraph-pill">暂无制造者</span>`
      }</div>
    </div>
    <div class="gk-mgraph-arrow">↓</div>
    <div class="gk-mgraph-tier">
      <h4>2 · 资源 / 条件 (${layout.resources.length}${activeRx.length ? ` · ✸${activeRx.length}` : ""})</h4>
      <div class="gk-mgraph-pills">${
        layout.resources.length
          ? layout.resources
              .map((r) => {
                const cls = [
                  "gk-mgraph-pill res",
                  r.rare ? "rare" : "",
                  r.status === "missing" ? "missing" : "",
                  callbacks.selectedEdge?.token === r.token ? "active" : "",
                ]
                  .filter(Boolean)
                  .join(" ");
                return `<button type="button" class="${cls}" data-res-token="${esc(r.token)}" data-res-label="${esc(r.label)}">${esc(r.label)}${r.rare ? "★" : ""}${r.status === "missing" ? " (缺)" : ""}</button>`;
              })
              .join("")
          : `<span class="gk-mgraph-pill">暂无共享资源</span>`
      }</div>
    </div>
    <div class="gk-mgraph-arrow">↓</div>
    <div class="gk-mgraph-tier">
      <h4>3 · 兑现者 (${layout.consumers.length})</h4>
      <div class="gk-mgraph-pills">${
        layout.consumers.length
          ? layout.consumers.map((c) => `<button type="button" class="gk-mgraph-pill" data-piece-ref="${esc(c.ref)}">${esc(c.name)}${c.isCore ? " ◀核心" : ""}</button>`).join("")
          : `<span class="gk-mgraph-pill">暂无兑现者</span>`
      }</div>
    </div>`;

  const islandsHtml = d.islands.length
    ? `<div class="gk-bg-islands"><strong>⚠ 孤岛（无连线）：</strong>${d.islands
        .map((i) => `<span class="gk-badge warn">${esc(i.piece.name)}</span>`)
        .join("")}</div>`
    : "";

  const fixersHtml = d.missingLinks.length
    ? `<div class="gk-bg-missing">${d.missingLinks
        .map((m) => {
          const needed = m.neededBy.map((p) => p.name).join(" / ");
          const cands = m.candidates
            .map(
              (c) =>
                `<button type="button" class="gk-cand-btn" data-add-candidate="${esc(c.ref)}">+ ${esc(c.name)}${
                  c.providedVia.length ? ` (${esc(c.providedVia.join("/"))})` : ""
                }</button>`,
            )
            .join("");
          return `<div class="gk-missing-row">
            <div class="gk-missing-title">缺环：${esc(needed)} 需要〔${esc(m.label)}${m.rare ? "★" : ""}〕 · 池内 ${m.poolSupplyCount} 个可用制造者</div>
            <div class="gk-cand-list">${cands || `<span class="gk-muted">卡池暂无额外制造者</span>`}</div>
          </div>`;
        })
        .join("")}</div>`
    : "";

  const diagCards = [
    {
      title: "核心",
      text: d.core ? `${d.core.piece.name}（入${d.core.inDegree}/出${d.core.outDegree}）` : "无",
      cls: d.core ? "ok" : "",
    },
    {
      title: "构筑类型",
      text: d.buildType.summary,
      cls: d.buildType.kind === "engine" ? "warn" : "ok",
    },
    {
      title: "缺环",
      text: d.missingLinks.length ? `${d.missingLinks.length} 项：${d.missingLinks.map((m) => m.label).join("、")}` : "无缺环 ✓",
      cls: d.missingLinks.length ? "error" : "ok",
    },
    {
      title: "孤岛",
      text: d.islands.length ? d.islands.map((i) => i.piece.name).join("、") : "无孤岛 ✓",
      cls: d.islands.length ? "warn" : "ok",
    },
    {
      title: "铺了没人收",
      text: d.unconsumedProviders.length
        ? d.unconsumedProviders.slice(0, 3).map((u) => u.label).join("、")
        : "全部被消费 ✓",
      cls: "",
    },
    {
      title: "闭环",
      text: d.cycles.length ? d.cycles.map((c) => c.pathLabel).join("；") : "无",
      cls: d.cycles.length ? "reaction" : "",
    },
    {
      title: "串联",
      text: d.chains.length
        ? Array.from(new Set(d.chains.map((c) => c.label))).slice(0, 2).join("；")
        : "无",
      cls: d.chains.some((c) => c.engineChain) ? "warn" : "",
    },
    {
      title: "撞车",
      text: d.collisions.length ? d.collisions.map((c) => `${c.matchOwner}·${c.matchName}`).join("、") : "未撞车 ✓",
      cls: d.collisions.length ? "error" : "ok",
    },
  ];

  container.innerHTML = `
    <div class="gk-bg-root">
      <div class="gk-bg-desktop">${svgHtml}</div>
      <div class="gk-bg-mobile">${mobileHtml}</div>
      ${islandsHtml}
      ${fixersHtml}
      <div class="gk-diag-grid">${diagCards
        .map((c) => `<dl class="gk-diag-card ${c.cls}"><dt>${esc(c.title)}</dt><dd>${esc(c.text)}</dd></dl>`)
        .join("")}</div>
    </div>`;

  container.onclick = (ev: MouseEvent) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    const candBtn = target.closest<HTMLElement>("[data-add-candidate]");
    if (candBtn?.dataset.addCandidate) {
      callbacks.onAddCandidate?.(candBtn.dataset.addCandidate);
      return;
    }
    const edgeEl = target.closest<HTMLElement>("[data-edge-token]");
    if (edgeEl?.dataset.edgeToken) {
      const from = edgeEl.dataset.edgeFrom ?? "";
      const to = edgeEl.dataset.edgeTo ?? "";
      callbacks.onEdgeClick?.({
        edgeId: edgeEl.dataset.edgeId ?? "",
        token: edgeEl.dataset.edgeToken,
        label: edgeEl.dataset.edgeLabel ?? edgeEl.dataset.edgeToken,
        from,
        to,
        pieceNames: [from, to].filter(Boolean),
      });
      return;
    }
    const resEl = target.closest<HTMLElement>("[data-res-token]");
    if (resEl?.dataset.resToken) {
      const tok = resEl.dataset.resToken;
      const rnode = report.nodes.resources.find((r) => r.token === tok);
      callbacks.onEdgeClick?.({
        edgeId: "",
        token: tok,
        label: resEl.dataset.resLabel ?? tok,
        from: rnode?.providers.map((p) => p.name).join("/") ?? "",
        to: rnode?.consumers.map((c) => c.name).join("/") ?? "",
        pieceNames: [
          ...(rnode?.providers.map((p) => p.name) ?? []),
          ...(rnode?.consumers.map((c) => c.name) ?? []),
        ],
      });
      return;
    }
    const pieceEl = target.closest<HTMLElement>("[data-piece-ref]");
    if (pieceEl?.dataset.pieceRef) {
      callbacks.onPieceClick?.(pieceEl.dataset.pieceRef);
    }
  };
}
