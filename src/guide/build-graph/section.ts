/**
 * Read-only Build Synergy Graph handbook section (`#build-graph`).
 *
 * Mounts the vendored `game-kit` 3-column layered SVG synergy graph + 8 diagnostics
 * over live Civ species, policies, and promotions (`provides` / `needs`).
 */

import type { GuideSection } from '../sections.ts';
import { CIV_BUILD_PRESETS, buildCivPool, civPoolCounts } from './civ-pool.ts';
import { analyzeBuildGraph, mountBuildGraphSvg } from './vendor/index.ts';
import type { BuildPack, BuildPoolPiece, EdgeSelectionInfo } from './vendor/index.ts';

function esc(v: unknown): string {
  return String(v ?? '').replace(/[&<>"']/g, ch => {
    const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return map[ch] ?? ch;
  });
}

export const BUILD_GRAPH_SECTION: GuideSection = {
  id: 'build-graph',
  group: '系统',
  title: '构筑联动图',
  badge: '只读预览',
  html: `
    <p class="lead">基于 <code>game-kit</code> <code>build-pack.v1</code> 与纯函数 <code>modules/build-graph</code>，只读读取当前版本的全部<strong>物种</strong>、<strong>政策卡</strong>与<strong>战功晋升</strong>（<code>provides / needs</code> 标签），展示三列分层联动图（制造者 → 资源/条件 → 兑现者）与八项构筑诊断。本面板仅用于构筑阅读与推演，不修改任何对局规则。</p>
    <div id="civ-build-graph-app" class="civ-bg-app">
      <p class="note">构筑联动图加载中…</p>
    </div>
  `,
};

export function mountCivBuildGraph(root: HTMLElement): void {
  const pool = buildCivPool();
  const counts = civPoolCounts(pool);
  const byRef = new Map<string, BuildPoolPiece>(pool.pieces.map(p => [p.ref, p]));

  const pieceRefOf = (p: BuildPack['pieces'][number]): string => (typeof p === 'string' ? p : p.ref);
  let activePresetId = CIV_BUILD_PRESETS[0]!.id;
  let activeRefs: string[] = CIV_BUILD_PRESETS[0]!.pack.pieces.map(pieceRefOf);
  let selectedEdge: EdgeSelectionInfo | null = null;

  const speciesOptions = pool.pieces.filter(p => p.kind === 'species');
  const policyOptions = pool.pieces.filter(p => p.kind === 'policy');
  const promoOptions = pool.pieces.filter(p => p.kind === 'promotion');

  const render = () => {
    const preset = CIV_BUILD_PRESETS.find(p => p.id === activePresetId);
    const pack: BuildPack = {
      schema_version: 1,
      kind: 'build_pack',
      id: preset?.pack.id ?? 'civ_custom',
      name: preset?.label ?? '自定义构筑',
      game: pool.game,
      pieces: activeRefs
        .map(ref => byRef.get(ref))
        .filter((p): p is BuildPoolPiece => Boolean(p))
        .map(p => ({ kind: p.kind, ref: p.ref })),
    };

    const report = analyzeBuildGraph(pack, pool);

    const presetBtns = CIV_BUILD_PRESETS.map(
      p => `<button type="button" class="civ-bg-btn${p.id === activePresetId ? ' active' : ''}" data-bg-preset="${esc(p.id)}">${esc(p.label)}</button>`,
    ).join('');

    const activePills = activeRefs
      .map(ref => byRef.get(ref))
      .filter((p): p is BuildPoolPiece => Boolean(p))
      .map(p => {
        const tag = p.kind === 'species' ? '物种' : p.kind === 'policy' ? '政策' : '晋升';
        return `<span class="civ-bg-pill" data-kind="${esc(p.kind)}">
          <span class="civ-bg-dot" style="background:${esc(p.color ?? '#4FB998')}"></span>
          <span>[${tag}] ${esc(p.name)}</span>
          <button type="button" class="civ-bg-rm" data-bg-remove="${esc(p.ref)}" aria-label="移除 ${esc(p.name)}">×</button>
        </span>`;
      })
      .join('');

    const mkOptions = (items: BuildPoolPiece[], placeholder: string) =>
      `<option value="">${placeholder}</option>` +
      items
        .filter(it => !activeRefs.includes(it.ref))
        .map(it => `<option value="${esc(it.ref)}">${esc(it.name)}（${esc(it.subtitle ?? it.kind)}）</option>`)
        .join('');

    const edgeNote = selectedEdge
      ? `<div class="civ-bg-edge-note" data-testid="civ-bg-edge-note">
          <span>已聚焦联动资源：<strong>${esc(selectedEdge.label)}</strong>${selectedEdge.from || selectedEdge.to ? `（${esc(selectedEdge.from)} → ${esc(selectedEdge.to)}）` : ''}</span>
          <button type="button" class="civ-bg-btn sm" data-bg-clear-edge>清除聚焦</button>
        </div>`
      : '';

    root.innerHTML = `
      <div class="civ-bg-meta" data-testid="civ-bg-pool-stats">
        已导出只读全池：<strong>${counts.total}</strong> 项（物种 <strong>${counts.species}</strong> · 政策 <strong>${counts.policies}</strong> · 晋升 <strong>${counts.promotions}</strong>） · 仅只读展示，不改动规则
      </div>
      <div class="civ-bg-toolbar">
        <div class="civ-bg-presets" role="group" aria-label="预设构筑">${presetBtns}</div>
      </div>
      ${preset ? `<p class="civ-bg-summary">${esc(preset.summary)}</p>` : ''}
      <div class="civ-bg-addbar">
        <select class="civ-bg-select" data-bg-add aria-label="添加物种">${mkOptions(speciesOptions, '+ 添加物种…')}</select>
        <select class="civ-bg-select" data-bg-add aria-label="添加政策">${mkOptions(policyOptions, '+ 添加政策…')}</select>
        <select class="civ-bg-select" data-bg-add aria-label="添加晋升">${mkOptions(promoOptions, '+ 添加晋升…')}</select>
      </div>
      <div class="civ-bg-pieces" data-testid="civ-bg-pieces">${activePills || '<span class="note">当前构筑为空，请从上方添加物种、政策或晋升。</span>'}</div>
      ${edgeNote}
      <div class="civ-bg-canvas" id="civ-bg-svg-mount"></div>
    `;

    const mountHost = root.querySelector<HTMLElement>('#civ-bg-svg-mount');
    if (mountHost) {
      mountBuildGraphSvg(mountHost, report, {
        selectedEdge,
        onEdgeClick: sel => {
          selectedEdge = selectedEdge?.edgeId === sel.edgeId && selectedEdge?.token === sel.token ? null : sel;
          render();
        },
        onAddCandidate: ref => {
          if (!activeRefs.includes(ref) && byRef.has(ref)) {
            activeRefs = [...activeRefs, ref];
            render();
          }
        },
      });
    }

    root.querySelectorAll<HTMLButtonElement>('[data-bg-preset]').forEach(btn => {
      btn.addEventListener('click', () => {
        const pid = btn.dataset.bgPreset ?? '';
        const target = CIV_BUILD_PRESETS.find(p => p.id === pid);
        if (!target) return;
        activePresetId = target.id;
        activeRefs = target.pack.pieces.map(pieceRefOf);
        selectedEdge = null;
        render();
      });
    });

    root.querySelectorAll<HTMLButtonElement>('[data-bg-remove]').forEach(btn => {
      btn.addEventListener('click', () => {
        const ref = btn.dataset.bgRemove ?? '';
        activeRefs = activeRefs.filter(r => r !== ref);
        render();
      });
    });

    root.querySelectorAll<HTMLSelectElement>('[data-bg-add]').forEach(sel => {
      sel.addEventListener('change', () => {
        const ref = sel.value;
        if (ref && !activeRefs.includes(ref) && byRef.has(ref)) {
          activeRefs = [...activeRefs, ref];
          render();
        }
      });
    });

    root.querySelector<HTMLButtonElement>('[data-bg-clear-edge]')?.addEventListener('click', () => {
      selectedEdge = null;
      render();
    });
  };

  render();
}
