import { TECH_LINE_IDS, TECH_LINES } from '../content/tech-tree.ts';
import type { TechLine } from '../content/tech-tree.ts';
import { TYPE_NAMES } from '../content/type-names.ts';
import type { BiomeId } from '../content/rules.ts';
import type { SpeciesDefinition, TypeId } from '../content/species.ts';
import type { Content } from '../content/units.ts';
import { cloneContent, exportContent, importEditorContent, validateEditorContent } from '../editor/content.ts';
import { EditorSandbox } from '../editor/sandbox.ts';
import {
  BALANCE_GROUP_LABELS,
  BIOME_IDS,
  BIOME_LABELS,
  CATEGORY_LABELS,
  EDITOR_CATEGORIES,
  LOGISTICS_UNIT_SET,
  ROLE_IDS,
  ROLE_LABELS,
  categoryEntryCount,
  clearEditorDraft,
  computeContentDiff,
  fieldLabelOf,
  formatEditorError,
  listCategoryEntries,
  loadEditorDraft,
  resetEntryToBaseline,
  saveEditorDraft,
  speciesStatBudget,
  syncSpeciesToUnit,
  syncUnitToSpecies,
} from './editor-model.ts';
import type { ContentDiffEntry, EditorCategory, EditorMode, FormattedEditorError } from './editor-model.ts';

const baseline = cloneContent();
const ALL_TYPES = Object.keys(TYPE_NAMES) as TypeId[];
const ALL_SPECIES_IDS = Object.keys(baseline.species);
const ALL_TECH_IDS = Object.keys(baseline.techs);

const editorTextarea = document.querySelector<HTMLTextAreaElement>('#content-editor')!;
const notice = document.querySelector<HTMLElement>('#editor-notice')!;
const errorMeta = document.querySelector<HTMLElement>('#editor-error-meta')!;
const errorFieldTag = document.querySelector<HTMLElement>('#editor-error-field')!;
const errorJumpBtn = document.querySelector<HTMLButtonElement>('#editor-error-jump')!;
const draftStatus = document.querySelector<HTMLElement>('#draft-status')!;
const diffCountEl = document.querySelector<HTMLElement>('#diff-count')!;
const importFile = document.querySelector<HTMLInputElement>('#import-content')!;
const restoreDraftBtn = document.querySelector<HTMLButtonElement>('#restore-draft')!;
const validationEl = document.querySelector<HTMLElement>('#validation-result')!;
const simulationEl = document.querySelector<HTMLElement>('#simulation-result')!;
const actionEditor = document.querySelector<HTMLTextAreaElement>('#simulation-action')!;
const categoryTabsEl = document.querySelector<HTMLElement>('#category-tabs')!;
const entrySearchEl = document.querySelector<HTMLInputElement>('#entry-search')!;
const filterModifiedEl = document.querySelector<HTMLInputElement>('#filter-modified')!;
const entryListEl = document.querySelector<HTMLElement>('#entry-list')!;
const formRoot = document.querySelector<HTMLElement>('#form-root')!;
const diffRoot = document.querySelector<HTMLElement>('#diff-root')!;

let currentContent: Content = cloneContent();
let draftObj: Record<string, unknown> = structuredClone(currentContent) as unknown as Record<string, unknown>;
let sandbox = new EditorSandbox(currentContent);
let activeMode: EditorMode = 'form';
let activeCategory: EditorCategory = 'species';
const selectedIds: Record<EditorCategory, string> = {
  species: 'charmander',
  units: 'settler',
  buildings: Object.keys(baseline.buildings)[0] ?? 'headquarters',
  techs: ALL_TECH_IDS[0] ?? 'domestication',
  balls: Object.keys(baseline.balls)[0] ?? 'pokeBall',
  balance: 'city',
  terrain: 'grassland',
};
let activeError: FormattedEditorError | null = null;
let jsonDirtyInvalid = false;
let resetBackupJson: string | null = null;
let lastSavedAt: number | null = null;

function esc(text: string): string {
  return text.replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function setNotice(message: string, kind: 'ok' | 'error' = 'ok', error: FormattedEditorError | null = null): void {
  notice.textContent = message;
  notice.dataset.state = kind;
  activeError = kind === 'error' ? error : null;
  if (activeError) {
    errorFieldTag.textContent = `出错位置：${activeError.fieldLabel}`;
    errorMeta.hidden = false;
    errorJumpBtn.hidden = false;
  } else {
    errorMeta.hidden = true;
    errorFieldTag.textContent = '';
  }
}

function showError(error: unknown, rawObjForHint?: unknown): FormattedEditorError {
  const formatted = formatEditorError(error, baseline, rawObjForHint ?? draftObj);
  setNotice(formatted.message, 'error', formatted);
  applyFieldErrorHighlights();
  return formatted;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function currentDiffs(): ContentDiffEntry[] {
  return computeContentDiff(baseline, draftObj);
}

function updateDraftBadges(diffs: ContentDiffEntry[] = currentDiffs()): void {
  const count = diffs.length;
  diffCountEl.textContent = String(count);
  diffCountEl.classList.toggle('has-diff', count > 0);
  if (jsonDirtyInvalid) {
    draftStatus.textContent = lastSavedAt ? `草稿已自动保存（JSON 语法待修复）· ${formatTime(lastSavedAt)}` : 'JSON 语法待修复';
    draftStatus.classList.add('is-dirty');
  } else if (count > 0) {
    draftStatus.textContent = lastSavedAt ? `草稿已自动保存 · ${count} 处修改 · ${formatTime(lastSavedAt)}` : `已修改 ${count} 处`;
    draftStatus.classList.add('is-dirty');
  } else {
    draftStatus.textContent = '与基线一致';
    draftStatus.classList.remove('is-dirty');
  }
  const hasStored = loadEditorDraft() !== null;
  restoreDraftBtn.disabled = !(resetBackupJson !== null || (hasStored && count === 0 && !jsonDirtyInvalid));
}

function persistDraft(rawJson: string): void {
  const now = Date.now();
  lastSavedAt = now;
  saveEditorDraft({
    version: 1,
    contentVersion: baseline.version,
    savedAt: now,
    rawJson,
    mode: activeMode,
    category: activeCategory,
    selectedId: selectedIds[activeCategory],
  });
}

function syncJsonFromDraft(forceTextarea = activeMode === 'json'): string {
  const compact = JSON.stringify(draftObj);
  if (forceTextarea) editorTextarea.value = JSON.stringify(draftObj, null, 2);
  jsonDirtyInvalid = false;
  return compact;
}

function refreshSandbox(): void {
  const view = sandbox.getView();
  validationEl.textContent = `种子 ${view.seed} · 第 ${view.round} 轮 · 序列 ${sandbox.seq} · 城市 ${view.economy.cities.length} · 可见单位 ${view.units.length}`;
  simulationEl.textContent = `当前行动：文明 ${(view.activePlayerId + 1).toString()}；你的序列 ${view.commandSeq}；金币 ${view.economy.player.gold}`;
  if (!actionEditor.value.trim()) actionEditor.value = JSON.stringify({ type: 'EndTurn' }, null, 2);
}

function renderCategoryTabs(diffs: ContentDiffEntry[] = currentDiffs()): void {
  const byCategory = new Map<EditorCategory, number>();
  for (const d of diffs) byCategory.set(d.category, (byCategory.get(d.category) ?? 0) + 1);
  categoryTabsEl.innerHTML = EDITOR_CATEGORIES.map(category => {
    const modCount = byCategory.get(category) ?? 0;
    const isActive = category === activeCategory;
    return `<button type="button" data-category="${category}" class="${isActive ? 'is-active' : ''}${modCount ? ' has-diff' : ''}" aria-pressed="${isActive}">
      <span>${CATEGORY_LABELS[category]}</span>
      <span class="category-count">${modCount ? `+${modCount}` : categoryEntryCount(draftObj, baseline, category)}</span>
    </button>`;
  }).join('');
}

function renderEntryList(diffs: ContentDiffEntry[] = currentDiffs()): void {
  const query = entrySearchEl.value.trim().toLowerCase();
  const onlyMod = filterModifiedEl.checked;
  const entries = listCategoryEntries(draftObj, baseline, activeCategory, diffs).filter(entry => {
    if (onlyMod && !entry.modified) return false;
    if (!query) return true;
    return entry.label.toLowerCase().includes(query) || entry.id.toLowerCase().includes(query);
  });
  const selected = selectedIds[activeCategory];
  if (!entries.length) {
    entryListEl.innerHTML = '<li class="entry-empty">没有符合条件的条目。</li>';
    return;
  }
  entryListEl.innerHTML = entries.map(entry => `<li>
    <button type="button" class="entry-item-btn${entry.id === selected ? ' is-selected' : ''}" data-entry-id="${esc(entry.id)}">
      <span class="entry-item-top">
        <span class="entry-item-name">${esc(entry.label)}</span>
        <span>${entry.modified ? '<i class="entry-dot" title="已修改"></i>' : ''}</span>
      </span>
      <span class="entry-item-id">${esc(entry.id)}${entry.extra ? ' · 未注册 ID' : ''}</span>
      <span class="entry-item-meta">${esc(entry.meta)}</span>
    </button>
  </li>`).join('');
}

function numberFieldHtml(
  fieldKey: string,
  value: unknown,
  baseValue: unknown,
  hint: string,
): string {
  const modified = JSON.stringify(value) !== JSON.stringify(baseValue);
  return `<div class="form-field${modified ? ' is-modified' : ''}" data-field-wrap="${esc(fieldKey)}">
    <div class="form-field-head"><label for="f-${esc(fieldKey)}">${esc(fieldLabelOf(fieldKey))}</label><span class="field-base">基线 ${esc(String(baseValue ?? '—'))}</span></div>
    <input id="f-${esc(fieldKey)}" type="number" step="1" data-field="${esc(fieldKey)}" data-kind="number" value="${esc(value === null || value === undefined ? '' : String(value))}">
    <span class="editor-hint">${esc(hint)}</span>
    <span class="field-inline-error" data-field-error="${esc(fieldKey)}" hidden></span>
  </div>`;
}

function textFieldHtml(fieldKey: string, value: unknown, baseValue: unknown): string {
  const modified = value !== baseValue;
  return `<div class="form-field${modified ? ' is-modified' : ''}" data-field-wrap="${esc(fieldKey)}">
    <div class="form-field-head"><label for="f-${esc(fieldKey)}">${esc(fieldLabelOf(fieldKey))}</label><span class="field-base">基线 ${esc(String(baseValue ?? '—'))}</span></div>
    <input id="f-${esc(fieldKey)}" type="text" data-field="${esc(fieldKey)}" data-kind="string" value="${esc(String(value ?? ''))}">
    <span class="field-inline-error" data-field-error="${esc(fieldKey)}" hidden></span>
  </div>`;
}

function selectFieldHtml(
  fieldKey: string,
  value: unknown,
  baseValue: unknown,
  options: readonly { value: string; label: string }[],
  optionalLabel?: string,
): string {
  const modified = value !== baseValue;
  const baseText = options.find(o => o.value === baseValue)?.label ?? (optionalLabel ?? '无');
  return `<div class="form-field${modified ? ' is-modified' : ''}" data-field-wrap="${esc(fieldKey)}">
    <div class="form-field-head"><label for="f-${esc(fieldKey)}">${esc(fieldLabelOf(fieldKey))}</label><span class="field-base">基线 ${esc(baseText)}</span></div>
    <select id="f-${esc(fieldKey)}" data-field="${esc(fieldKey)}" data-kind="${optionalLabel ? 'optional-string' : 'string'}">
      ${optionalLabel ? `<option value=""${value === undefined || value === null || value === '' ? ' selected' : ''}>${esc(optionalLabel)}</option>` : ''}
      ${options.map(opt => `<option value="${esc(opt.value)}"${value === opt.value ? ' selected' : ''}>${esc(opt.label)}</option>`).join('')}
    </select>
    <span class="field-inline-error" data-field-error="${esc(fieldKey)}" hidden></span>
  </div>`;
}

function multiCheckHtml(
  fieldKey: string,
  values: unknown,
  baseValues: readonly string[],
  options: readonly { value: string; label: string }[],
): string {
  const current = Array.isArray(values) ? values.map(String) : [];
  const modified = JSON.stringify(current) !== JSON.stringify(baseValues);
  return `<div class="form-field${modified ? ' is-modified' : ''}" data-field-wrap="${esc(fieldKey)}">
    <div class="form-field-head"><label>${esc(fieldLabelOf(fieldKey))}</label><span class="field-base">已选 ${current.length} 项</span></div>
    <div class="chip-group" data-field-group="${esc(fieldKey)}">
      ${options.map(opt => `<label class="chip-check"><input type="checkbox" data-field="${esc(fieldKey)}" data-kind="array" value="${esc(opt.value)}"${current.includes(opt.value) ? ' checked' : ''}>${esc(opt.label)}</label>`).join('')}
    </div>
    <span class="field-inline-error" data-field-error="${esc(fieldKey)}" hidden></span>
  </div>`;
}

function formHeaderHtml(title: string, id: string, modified: boolean, extraNote?: string): string {
  return `<div class="form-head">
    <div class="form-head-title">
      <h2>${esc(title)}</h2>
      <code>${esc(CATEGORY_LABELS[activeCategory])} · ${esc(id)}${extraNote ? ` · ${esc(extraNote)}` : ''}</code>
    </div>
    <div class="form-head-actions">
      <button type="button" id="reset-current-entry"${modified ? '' : ' disabled'}>还原此项到基线</button>
    </div>
  </div>`;
}

function updateLiveBudgetBanner(): void {
  const banner = formRoot.querySelector<HTMLElement>('#species-budget-banner');
  if (!banner || activeCategory !== 'species') return;
  const id = selectedIds.species;
  const sp = (draftObj.species as Record<string, SpeciesDefinition>)[id];
  if (!sp) return;
  const budget = speciesStatBudget(sp);
  banner.classList.toggle('is-over', !budget.ok);
  banner.innerHTML = `<span>第 ${sp.stage} 阶段三围预算（生命 + 攻击 + 防御）</span><strong>${budget.sum} / ${budget.min}–${budget.max}${budget.ok ? ' · 符合规则' : ' · 超出预算范围'}</strong>`;
}

function applyFieldErrorHighlights(): void {
  for (const wrap of formRoot.querySelectorAll<HTMLElement>('[data-field-wrap]')) {
    wrap.classList.remove('has-error');
  }
  for (const errEl of formRoot.querySelectorAll<HTMLElement>('[data-field-error]')) {
    errEl.hidden = true;
    errEl.textContent = '';
  }
  if (!activeError || activeError.category !== activeCategory) return;
  if (activeError.entryId && activeError.entryId !== selectedIds[activeCategory]) return;

  const keys: string[] = [];
  if (activeError.fieldKey === 'statBudget') keys.push('maxHp', 'attack', 'defense');
  else if (activeError.fieldKey) keys.push(activeError.fieldKey);

  for (const key of keys) {
    const wrap = formRoot.querySelector<HTMLElement>(`[data-field-wrap="${CSS.escape(key)}"]`);
    if (wrap) wrap.classList.add('has-error');
    const errEl = formRoot.querySelector<HTMLElement>(`[data-field-error="${CSS.escape(key)}"]`);
    if (errEl) {
      errEl.textContent = activeError.message;
      errEl.hidden = false;
    }
  }
}

function renderForm(): void {
  const category = activeCategory;
  const id = selectedIds[category];
  const diffs = currentDiffs();
  const entryModified = diffs.some(d => d.category === category && d.entryId === id);

  if (category === 'species') {
    const spMap = draftObj.species as Record<string, SpeciesDefinition>;
    const sp = spMap?.[id];
    const base = (baseline.species as Record<string, SpeciesDefinition>)[id];
    if (!sp) { formRoot.innerHTML = '<p class="diff-empty">未找到该物种条目。</p>'; return; }
    const budget = speciesStatBudget(sp);
    const typeOptions = ALL_TYPES.map(t => ({ value: t, label: `${TYPE_NAMES[t]} (${t})` }));
    const roleOptions = ROLE_IDS.map(r => ({ value: r, label: `${ROLE_LABELS[r]} (${r})` }));
    const biomeOptions = BIOME_IDS.map(b => ({ value: b, label: BIOME_LABELS[b] }));
    const speciesOptions = ALL_SPECIES_IDS.map(sid => ({ value: sid, label: `${(baseline.species as Record<string, SpeciesDefinition>)[sid].name} (${sid})` }));
    const evo = sp.evolution;
    const baseEvo = base?.evolution ?? null;

    formRoot.innerHTML = `${formHeaderHtml(sp.name || id, id, entryModified, '修改后自动同步对应战斗单位')}
      <div id="species-budget-banner" class="budget-banner${budget.ok ? '' : ' is-over'}">
        <span>第 ${sp.stage} 阶段三围预算（生命 + 攻击 + 防御）</span>
        <strong>${budget.sum} / ${budget.min}–${budget.max}${budget.ok ? ' · 符合规则' : ' · 超出预算范围'}</strong>
      </div>
      <section class="form-section">
        <div class="form-section-title">基础与定位</div>
        <div class="form-grid">
          ${textFieldHtml('name', sp.name, base?.name)}
          ${selectFieldHtml('typeId', sp.typeId, base?.typeId, typeOptions)}
          ${selectFieldHtml('secondaryTypeId', sp.secondaryTypeId, base?.secondaryTypeId, typeOptions, '无副属性')}
          ${selectFieldHtml('stage', String(sp.stage), base ? String(base.stage) : '1', [
            { value: '1', label: '第 1 阶段（预算 160–180）' },
            { value: '2', label: '第 2 阶段（预算 180–205）' },
            { value: '3', label: '第 3 阶段（预算 195–225）' },
          ])}
          ${selectFieldHtml('role', sp.role, base?.role, roleOptions)}
          <div class="form-field${sp.rare !== base?.rare ? ' is-modified' : ''}" data-field-wrap="rare">
            <div class="form-field-head"><label>稀有物种</label><span class="field-base">基线 ${base?.rare ? '是' : '否'}</span></div>
            <label class="form-check-row"><input type="checkbox" data-field="rare" data-kind="boolean"${sp.rare ? ' checked' : ''}>设为稀有物种</label>
          </div>
        </div>
      </section>
      <section class="form-section">
        <div class="form-section-title">战斗与经济数值</div>
        <div class="form-grid">
          ${numberFieldHtml('maxHp', sp.maxHp, base?.maxHp, '整数 1–500，计入三围预算')}
          ${numberFieldHtml('attack', sp.attack, base?.attack, '整数 1–500，计入三围预算')}
          ${numberFieldHtml('defense', sp.defense, base?.defense, '整数 1–500，计入三围预算')}
          ${numberFieldHtml('power', sp.power, base?.power, '规则固定为 10')}
          ${numberFieldHtml('move', sp.move, base?.move, '整数 1–10')}
          ${numberFieldHtml('range', sp.range, base?.range, '整数 1–5')}
          ${numberFieldHtml('vision', sp.vision, base?.vision, '整数 1–8')}
          ${numberFieldHtml('trainCost', sp.trainCost, base?.trainCost, '整数 1–200')}
          ${numberFieldHtml('upkeep', sp.upkeep, base?.upkeep, '整数 0–100')}
        </div>
      </section>
      <section class="form-section">
        <div class="form-section-title">地形与免疫</div>
        ${multiCheckHtml('terrain', sp.terrain, base?.terrain ?? [], biomeOptions)}
        ${multiCheckHtml('spawnBiomes', sp.spawnBiomes, base?.spawnBiomes ?? [], biomeOptions)}
        ${multiCheckHtml('immunities', sp.immunities, base?.immunities ?? [], ALL_TYPES.map(t => ({ value: t, label: TYPE_NAMES[t] })))}
      </section>
      <section class="form-section">
        <div class="form-section-title">进化配置</div>
        <label class="form-check-row"><input id="toggle-evolution" type="checkbox"${evo ? ' checked' : ''}>启用进化链</label>
        ${evo ? `<div class="form-grid">
          ${selectFieldHtml('evolution.speciesId', evo.speciesId, baseEvo?.speciesId, speciesOptions)}
          ${numberFieldHtml('evolution.xp', evo.xp, baseEvo?.xp, '整数 1–1000')}
          ${numberFieldHtml('evolution.gold', evo.gold, baseEvo?.gold, '整数 0–1000')}
          <div class="form-field${evo.requiresTraining !== baseEvo?.requiresTraining ? ' is-modified' : ''}" data-field-wrap="evolution.requiresTraining">
            <div class="form-field-head"><label>需要训练场</label><span class="field-base">基线 ${baseEvo?.requiresTraining ? '是' : '否'}</span></div>
            <label class="form-check-row"><input type="checkbox" data-field="evolution.requiresTraining" data-kind="boolean"${evo.requiresTraining ? ' checked' : ''}>需在训练场进化</label>
          </div>
        </div>` : '<p class="editor-hint">当前物种无后续进化。</p>'}
      </section>`;
  } else if (category === 'units') {
    const unitMap = draftObj.units as Record<string, Record<string, unknown>>;
    const unit = unitMap?.[id];
    const base = (baseline.units as Record<string, Record<string, unknown>>)[id];
    if (!unit) { formRoot.innerHTML = '<p class="diff-empty">未找到该单位条目。</p>'; return; }
    const isLogistics = LOGISTICS_UNIT_SET.has(id);
    const biomeOptions = BIOME_IDS.map(b => ({ value: b, label: BIOME_LABELS[b] }));
    formRoot.innerHTML = `${formHeaderHtml(String(unit.name ?? id), id, entryModified, isLogistics ? '后勤单位' : '宝可梦战斗单位（与物种双向同步）')}
      ${isLogistics ? '' : `<div class="budget-banner"><span>此战斗单位与「物种 / ${esc(String(unit.name ?? id))}」保持完全一致；修改下方字段将自动同步物种。</span><button type="button" id="jump-to-species" data-species-id="${esc(id)}">打开完整物种表单 →</button></div>`}
      <section class="form-section">
        <div class="form-section-title">基础行动与成本</div>
        <div class="form-grid">
          ${textFieldHtml('name', unit.name, base?.name)}
          ${numberFieldHtml('move', unit.move, base?.move, '整数 1–10')}
          ${numberFieldHtml('vision', unit.vision, base?.vision, '整数 1–8')}
          ${numberFieldHtml('trainCost', unit.trainCost, base?.trainCost, '整数 1–200')}
          ${numberFieldHtml('upkeep', unit.upkeep, base?.upkeep, '整数 0–100')}
        </div>
      </section>
      <section class="form-section">
        <div class="form-section-title">可通行地形</div>
        ${multiCheckHtml('terrain', unit.terrain, (base?.terrain as string[]) ?? [], biomeOptions)}
      </section>`;
  } else if (category === 'buildings') {
    const map = draftObj.buildings as Record<string, Record<string, unknown>>;
    const b = map?.[id];
    const base = (baseline.buildings as Record<string, Record<string, unknown>>)[id];
    if (!b) { formRoot.innerHTML = '<p class="diff-empty">未找到该建筑条目。</p>'; return; }
    const yields = (b.yields as Record<string, number>) ?? {};
    const baseYields = (base?.yields as Record<string, number>) ?? {};
    const techOptions = ALL_TECH_IDS.map(tid => ({ value: tid, label: `${(baseline.techs as Record<string, { name: string }>)[tid].name} (${tid})` }));
    formRoot.innerHTML = `${formHeaderHtml(String(b.name ?? id), id, entryModified)}
      <section class="form-section">
        <div class="form-section-title">建筑基础属性</div>
        <div class="form-grid">
          ${textFieldHtml('name', b.name, base?.name)}
          ${b.cost === null ? '<div class="form-field"><div class="form-field-head"><label>造价</label><span class="field-base">基线 null</span></div><p class="editor-hint">总部建筑为首都自带，造价固定为空。</p></div>' : numberFieldHtml('cost', b.cost, base?.cost, '整数 1–1000')}
          ${numberFieldHtml('trainedXp', b.trainedXp, base?.trainedXp, '整数 0–1000')}
          ${base && 'requiredTech' in base ? selectFieldHtml('requiredTech', b.requiredTech, base.requiredTech, techOptions) : ''}
        </div>
      </section>
      <section class="form-section">
        <div class="form-section-title">每回合产出</div>
        <div class="form-grid">
          ${numberFieldHtml('yields.food', yields.food, baseYields.food, '整数 0–1000')}
          ${numberFieldHtml('yields.production', yields.production, baseYields.production, '整数 0–1000')}
          ${numberFieldHtml('yields.gold', yields.gold, baseYields.gold, '整数 0–1000')}
          ${numberFieldHtml('yields.research', yields.research, baseYields.research, '整数 0–1000')}
        </div>
      </section>`;
  } else if (category === 'techs') {
    const map = draftObj.techs as Record<string, Record<string, unknown>>;
    const t = map?.[id];
    const base = (baseline.techs as Record<string, Record<string, unknown>>)[id];
    if (!t) { formRoot.innerHTML = '<p class="diff-empty">未找到该科技条目。</p>'; return; }
    const lineOptions = TECH_LINE_IDS.map(lid => ({ value: lid, label: `${TECH_LINES[lid as TechLine].name} (${lid})` }));
    const techOptions = ALL_TECH_IDS.filter(tid => tid !== id).map(tid => ({ value: tid, label: (baseline.techs as Record<string, { name: string }>)[tid].name }));
    formRoot.innerHTML = `${formHeaderHtml(String(t.name ?? id), id, entryModified)}
      <section class="form-section">
        <div class="form-section-title">科技参数</div>
        <div class="form-grid">
          ${textFieldHtml('name', t.name, base?.name)}
          ${numberFieldHtml('tier', t.tier, base?.tier, '整数 1–6')}
          ${numberFieldHtml('cost', t.cost, base?.cost, '整数 1–1000')}
          ${selectFieldHtml('line', t.line, base?.line, lineOptions, '未指定分支')}
        </div>
      </section>
      <section class="form-section">
        <div class="form-section-title">前置科技依赖</div>
        ${multiCheckHtml('requires', t.requires, (base?.requires as string[]) ?? [], techOptions)}
      </section>`;
  } else if (category === 'balls') {
    const map = draftObj.balls as Record<string, Record<string, unknown>>;
    const ball = map?.[id];
    const base = (baseline.balls as Record<string, Record<string, unknown>>)[id];
    if (!ball) { formRoot.innerHTML = '<p class="diff-empty">未找到该精灵球条目。</p>'; return; }
    const techOptions = ALL_TECH_IDS.map(tid => ({ value: tid, label: `${(baseline.techs as Record<string, { name: string }>)[tid].name} (${tid})` }));
    formRoot.innerHTML = `${formHeaderHtml(String(ball.name ?? id), id, entryModified)}
      <section class="form-section">
        <div class="form-section-title">精灵球参数</div>
        <div class="form-grid">
          ${textFieldHtml('name', ball.name, base?.name)}
          ${numberFieldHtml('goldCost', ball.goldCost, base?.goldCost, '整数 1–1000')}
          ${selectFieldHtml('requiredTech', ball.requiredTech, base?.requiredTech, techOptions)}
        </div>
      </section>`;
  } else if (category === 'balance') {
    const groupKey = id as keyof Content['balance'];
    const group = (draftObj.balance as Record<string, Record<string, number>>)?.[groupKey];
    const baseGroup = baseline.balance[groupKey] as Record<string, number>;
    if (!group || !baseGroup) { formRoot.innerHTML = '<p class="diff-empty">未找到该平衡参数组。</p>'; return; }
    formRoot.innerHTML = `${formHeaderHtml(BALANCE_GROUP_LABELS[groupKey] ?? id, id, entryModified)}
      <section class="form-section">
        <div class="form-section-title">${esc(BALANCE_GROUP_LABELS[groupKey] ?? id)}参数</div>
        <div class="form-grid">
          ${Object.keys(baseGroup).map(k => numberFieldHtml(k, group[k], baseGroup[k], '整数 0–100000')).join('')}
        </div>
      </section>`;
  } else {
    // terrain (biomes + moveCosts)
    const biomeId = id as BiomeId;
    const yields = (draftObj.biomes as Record<string, Record<string, number>>)?.[biomeId];
    const baseYields = baseline.biomes[biomeId] as Record<string, number>;
    const moveCost = (draftObj.moveCosts as Record<string, number>)?.[biomeId];
    const baseMove = baseline.moveCosts[biomeId];
    if (!yields || !baseYields) { formRoot.innerHTML = '<p class="diff-empty">未找到该地形条目。</p>'; return; }
    formRoot.innerHTML = `${formHeaderHtml(BIOME_LABELS[biomeId] ?? biomeId, biomeId, entryModified, '地块产出与移动消耗')}
      <section class="form-section">
        <div class="form-section-title">地形产出与移动消耗</div>
        <div class="form-grid">
          ${numberFieldHtml('food', yields.food, baseYields.food, '整数 0–1000')}
          ${numberFieldHtml('production', yields.production, baseYields.production, '整数 0–1000')}
          ${numberFieldHtml('gold', yields.gold, baseYields.gold, '整数 0–1000')}
          ${numberFieldHtml('research', yields.research, baseYields.research, '整数 0–1000')}
          ${numberFieldHtml('moveCost', moveCost, baseMove, '整数 1–10')}
        </div>
      </section>`;
  }

  applyFieldErrorHighlights();
}

function renderDiff(): void {
  const diffs = currentDiffs();
  if (!diffs.length) {
    diffRoot.innerHTML = `<div class="diff-header"><h2>与基线的差异视图</h2><span>共 0 处修改</span></div>
      <p class="diff-empty">当前草稿与生产内容基线完全一致。在左侧任意分类中修改字段后，这里会实时列出所有差异。</p>`;
    return;
  }
  diffRoot.innerHTML = `<div class="diff-header">
      <h2>与基线的差异视图</h2>
      <span>共 <strong>${diffs.length}</strong> 处字段修改</span>
    </div>
    <table class="diff-table">
      <thead><tr><th>分类 / 条目</th><th>字段</th><th>基线 → 当前</th><th>操作</th></tr></thead>
      <tbody>${diffs.map(item => `<tr data-diff-category="${item.category}" data-diff-entry="${esc(item.entryId)}" data-diff-field="${esc(item.fieldKey)}">
        <td><strong>${esc(item.categoryLabel)}</strong> · ${esc(item.entryLabel)}<br><small class="entry-item-id">${esc(item.entryId)}</small></td>
        <td>${esc(item.fieldLabel)}</td>
        <td><span class="diff-before">${esc(item.before)}</span><span class="diff-after">${esc(item.after)}</span></td>
        <td class="diff-row-actions">
          <button type="button" data-diff-jump="${item.category}:${esc(item.entryId)}:${esc(item.fieldKey)}">定位编辑</button>
          <button type="button" data-diff-reset="${item.category}:${esc(item.entryId)}">还原条目</button>
        </td>
      </tr>`).join('')}</tbody>
    </table>`;
}

function setMode(next: EditorMode): void {
  if (activeMode === 'json' && next !== 'json') {
    // Attempt to parse JSON edits before returning to Form / Diff
    try {
      const parsed = JSON.parse(editorTextarea.value) as unknown;
      if (!isRecord(parsed)) throw new Error('Invalid content at content: expected an object');
      draftObj = parsed;
      jsonDirtyInvalid = false;
    } catch (error) {
      showError(new Error(`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
  }
  activeMode = next;
  for (const tab of document.querySelectorAll<HTMLButtonElement>('[data-editor-mode]')) {
    const isCurrent = tab.dataset.editorMode === next;
    tab.classList.toggle('is-active', isCurrent);
    tab.setAttribute('aria-selected', String(isCurrent));
  }
  document.querySelector<HTMLElement>('#panel-form')!.hidden = next !== 'form';
  document.querySelector<HTMLElement>('#panel-diff')!.hidden = next !== 'diff';
  document.querySelector<HTMLElement>('#panel-json')!.hidden = next !== 'json';
  if (next === 'form') renderForm();
  else if (next === 'diff') renderDiff();
  else if (!jsonDirtyInvalid) syncJsonFromDraft(true);
}

function refreshAllViews(): void {
  const diffs = currentDiffs();
  updateDraftBadges(diffs);
  renderCategoryTabs(diffs);
  renderEntryList(diffs);
  if (activeMode === 'form') renderForm();
  else if (activeMode === 'diff') renderDiff();
  refreshSandbox();
}

function setFieldValue(fieldKey: string, value: unknown): void {
  const category = activeCategory;
  const id = selectedIds[category];

  if (category === 'terrain') {
    if (fieldKey === 'moveCost') {
      (draftObj.moveCosts as Record<string, unknown>)[id] = value;
    } else {
      ((draftObj.biomes as Record<string, Record<string, unknown>>)[id])[fieldKey] = value;
    }
    return;
  }
  if (category === 'balance') {
    ((draftObj.balance as Record<string, Record<string, unknown>>)[id])[fieldKey] = value;
    return;
  }

  const section = draftObj[category] as Record<string, Record<string, unknown>>;
  const entry = section[id];
  if (!entry) return;

  if (fieldKey.includes('.')) {
    const [parentKey, childKey] = fieldKey.split('.');
    const parent = entry[parentKey!] as Record<string, unknown> | undefined;
    if (parent && isRecord(parent)) parent[childKey!] = value;
  } else if (value === undefined) {
    delete entry[fieldKey];
  } else {
    entry[fieldKey] = value;
  }

  if (category === 'species') syncSpeciesToUnit(draftObj, id);
  else if (category === 'units') syncUnitToSpecies(draftObj, id);
}

function validateLiveAfterFormEdit(): void {
  const raw = syncJsonFromDraft();
  persistDraft(raw);
  resetBackupJson = null;
  const diffs = currentDiffs();
  updateDraftBadges(diffs);
  renderCategoryTabs(diffs);
  renderEntryList(diffs);
  updateLiveBudgetBanner();

  const resetBtn = formRoot.querySelector<HTMLButtonElement>('#reset-current-entry');
  if (resetBtn) {
    const id = selectedIds[activeCategory];
    resetBtn.disabled = !diffs.some(d => d.category === activeCategory && d.entryId === id);
  }

  try {
    validateEditorContent(structuredClone(draftObj));
    setNotice(diffs.length ? `草稿已自动保存（共 ${diffs.length} 处修改，点「校验并应用」同步到沙箱）。` : '草稿与生产内容基线一致。', 'ok');
    applyFieldErrorHighlights();
  } catch (error) {
    showError(error, draftObj);
  }
}

function updateModifiedClassOnWrap(fieldKey: string): void {
  const wrap = formRoot.querySelector<HTMLElement>(`[data-field-wrap="${CSS.escape(fieldKey)}"]`);
  if (!wrap) return;
  const id = selectedIds[activeCategory];
  const diffs = currentDiffs();
  wrap.classList.toggle('is-modified', diffs.some(d => d.category === activeCategory && d.entryId === id && d.fieldKey === fieldKey));
}

function navigateToTarget(category: EditorCategory | 'json', entryId?: string, fieldKey?: string): void {
  if (category === 'json') {
    setMode('json');
    editorTextarea.focus();
    return;
  }
  activeCategory = category;
  if (entryId) selectedIds[category] = entryId;
  setMode('form');
  renderCategoryTabs();
  renderEntryList();
  renderForm();
  const focusKey = fieldKey === 'statBudget' ? 'maxHp' : fieldKey;
  if (focusKey) {
    const input = formRoot.querySelector<HTMLElement>(`[data-field="${CSS.escape(focusKey)}"]`);
    input?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    input?.focus();
  }
}

function applyAndValidate(): void {
  try {
    const sourceText = activeMode === 'json' || jsonDirtyInvalid ? editorTextarea.value : JSON.stringify(draftObj, null, 2);
    let parsedForHint: unknown = draftObj;
    try { parsedForHint = JSON.parse(sourceText); } catch { /* syntax error handled below */ }
    try {
      currentContent = importEditorContent(sourceText);
    } catch (error) {
      showError(error, parsedForHint);
      return;
    }
    draftObj = structuredClone(currentContent) as unknown as Record<string, unknown>;
    jsonDirtyInvalid = false;
    sandbox = new EditorSandbox(currentContent);
    const exported = exportContent(currentContent);
    editorTextarea.value = exported;
    const diffs = currentDiffs();
    if (diffs.length) persistDraft(exported);
    else clearEditorDraft();
    setNotice('校验通过；模拟沙箱已切换到这份内容。', 'ok');
    refreshAllViews();
  } catch (error) {
    showError(error, draftObj);
  }
}

// ---------- Event wiring ----------

for (const tab of document.querySelectorAll<HTMLButtonElement>('[data-editor-mode]')) {
  tab.addEventListener('click', () => setMode(tab.dataset.editorMode as EditorMode));
}

categoryTabsEl.addEventListener('click', event => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-category]');
  if (!btn) return;
  activeCategory = btn.dataset.category as EditorCategory;
  renderCategoryTabs();
  renderEntryList();
  if (activeMode === 'form') renderForm();
});

entrySearchEl.addEventListener('input', () => renderEntryList());
filterModifiedEl.addEventListener('change', () => renderEntryList());

entryListEl.addEventListener('click', event => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-entry-id]');
  if (!btn) return;
  selectedIds[activeCategory] = btn.dataset.entryId!;
  renderEntryList();
  if (activeMode !== 'form') setMode('form');
  else renderForm();
});

formRoot.addEventListener('input', event => {
  const target = event.target as HTMLInputElement | HTMLSelectElement;
  const fieldKey = target.dataset.field;
  if (!fieldKey) return;
  const kind = target.dataset.kind;
  if (kind === 'number') {
    const raw = target.value.trim();
    const num = raw === '' ? Number.NaN : Number(raw);
    setFieldValue(fieldKey, num);
    updateModifiedClassOnWrap(fieldKey);
    validateLiveAfterFormEdit();
  } else if (kind === 'string') {
    const val = fieldKey === 'stage' ? Number(target.value) : target.value;
    setFieldValue(fieldKey, val);
    updateModifiedClassOnWrap(fieldKey);
    validateLiveAfterFormEdit();
  }
});

formRoot.addEventListener('change', event => {
  const target = event.target as HTMLInputElement | HTMLSelectElement;
  if (target.id === 'toggle-evolution' && activeCategory === 'species') {
    const id = selectedIds.species;
    const sp = (draftObj.species as Record<string, SpeciesDefinition>)[id];
    const base = (baseline.species as Record<string, SpeciesDefinition>)[id];
    if (!sp) return;
    if ((target as HTMLInputElement).checked) {
      const nextStageSpecies = ALL_SPECIES_IDS.find(sid => (baseline.species as Record<string, SpeciesDefinition>)[sid].stage > sp.stage) ?? ALL_SPECIES_IDS[0]!;
      sp.evolution = base?.evolution ? structuredClone(base.evolution) : { speciesId: nextStageSpecies as SpeciesDefinition['evolution'] extends { speciesId: infer S } | null ? S : never, xp: 100, gold: 30, requiresTraining: false };
    } else {
      sp.evolution = null;
    }
    syncSpeciesToUnit(draftObj, id);
    renderForm();
    validateLiveAfterFormEdit();
    return;
  }
  const fieldKey = target.dataset.field;
  if (!fieldKey) return;
  const kind = target.dataset.kind;
  if (kind === 'boolean') {
    setFieldValue(fieldKey, (target as HTMLInputElement).checked);
    updateModifiedClassOnWrap(fieldKey);
    validateLiveAfterFormEdit();
  } else if (kind === 'optional-string') {
    setFieldValue(fieldKey, target.value === '' ? undefined : target.value);
    updateModifiedClassOnWrap(fieldKey);
    validateLiveAfterFormEdit();
  } else if (kind === 'string') {
    const val = fieldKey === 'stage' ? Number(target.value) : target.value;
    setFieldValue(fieldKey, val);
    updateModifiedClassOnWrap(fieldKey);
    validateLiveAfterFormEdit();
  } else if (kind === 'array') {
    const group = formRoot.querySelector<HTMLElement>(`[data-field-group="${CSS.escape(fieldKey)}"]`);
    if (!group) return;
    const checked = [...group.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')].map(el => el.value);
    setFieldValue(fieldKey, checked);
    updateModifiedClassOnWrap(fieldKey);
    validateLiveAfterFormEdit();
  }
});

formRoot.addEventListener('click', event => {
  const target = event.target as HTMLElement;
  if (target.closest('#reset-current-entry')) {
    resetEntryToBaseline(draftObj, baseline, activeCategory, selectedIds[activeCategory]);
    const raw = syncJsonFromDraft();
    if (currentDiffs().length) persistDraft(raw);
    else clearEditorDraft();
    setNotice('已将该条目还原为生产内容基线。', 'ok');
    refreshAllViews();
    return;
  }
  const jumpSp = target.closest<HTMLElement>('#jump-to-species');
  if (jumpSp?.dataset.speciesId) {
    navigateToTarget('species', jumpSp.dataset.speciesId);
  }
});

diffRoot.addEventListener('click', event => {
  const target = event.target as HTMLElement;
  const jump = target.closest<HTMLElement>('[data-diff-jump]');
  if (jump?.dataset.diffJump) {
    const [cat, entryId, fieldKey] = jump.dataset.diffJump.split(':');
    navigateToTarget(cat as EditorCategory, entryId, fieldKey);
    return;
  }
  const reset = target.closest<HTMLElement>('[data-diff-reset]');
  if (reset?.dataset.diffReset) {
    const [cat, entryId] = reset.dataset.diffReset.split(':');
    resetEntryToBaseline(draftObj, baseline, cat as EditorCategory, entryId!);
    const raw = syncJsonFromDraft();
    if (currentDiffs().length) persistDraft(raw);
    else clearEditorDraft();
    setNotice('已还原该条目到基线。', 'ok');
    refreshAllViews();
  }
});

errorJumpBtn.addEventListener('click', () => {
  if (!activeError) return;
  navigateToTarget(activeError.category, activeError.entryId, activeError.fieldKey);
});

editorTextarea.addEventListener('input', () => {
  const raw = editorTextarea.value;
  persistDraft(raw);
  resetBackupJson = null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) throw new Error('expected an object');
    draftObj = parsed;
    jsonDirtyInvalid = false;
    const diffs = currentDiffs();
    updateDraftBadges(diffs);
    renderCategoryTabs(diffs);
    renderEntryList(diffs);
    setNotice('高级 JSON 已修改并自动保存草稿；点击「校验并应用」生效。', 'ok');
  } catch (error) {
    jsonDirtyInvalid = true;
    updateDraftBadges();
    showError(new Error(`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`));
  }
});

document.querySelector<HTMLButtonElement>('#load-baseline')!.addEventListener('click', () => {
  try {
    const existingRaw = activeMode === 'json' || jsonDirtyInvalid ? editorTextarea.value : JSON.stringify(draftObj);
    if (currentDiffs().length > 0 || jsonDirtyInvalid) resetBackupJson = existingRaw;
    currentContent = cloneContent();
    draftObj = structuredClone(currentContent) as unknown as Record<string, unknown>;
    jsonDirtyInvalid = false;
    sandbox = new EditorSandbox(currentContent);
    clearEditorDraft();
    lastSavedAt = null;
    syncJsonFromDraft(activeMode === 'json');
    setNotice('已载入生产内容基线。', 'ok');
    refreshAllViews();
  } catch (error) {
    showError(error);
  }
});

restoreDraftBtn.addEventListener('click', () => {
  const raw = resetBackupJson ?? loadEditorDraft()?.rawJson ?? null;
  if (!raw) return;
  resetBackupJson = null;
  editorTextarea.value = raw;
  persistDraft(raw);
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) throw new Error('expected an object');
    draftObj = parsed;
    jsonDirtyInvalid = false;
    try {
      currentContent = validateEditorContent(structuredClone(draftObj));
      sandbox = new EditorSandbox(currentContent);
      setNotice(`已恢复草稿（共 ${currentDiffs().length} 处修改，并已同步到沙箱）。`, 'ok');
    } catch (validationErr) {
      showError(validationErr, draftObj);
    }
    refreshAllViews();
  } catch (parseErr) {
    jsonDirtyInvalid = true;
    setMode('json');
    showError(new Error(`Invalid JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`));
    updateDraftBadges();
  }
});

document.querySelector<HTMLButtonElement>('#validate-content')!.addEventListener('click', () => applyAndValidate());

importFile.addEventListener('change', async () => {
  const file = importFile.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    let parsedForHint: unknown;
    try { parsedForHint = JSON.parse(text); } catch { /* handled by importEditorContent */ }
    try {
      currentContent = importEditorContent(text);
    } catch (error) {
      showError(error, parsedForHint);
      importFile.value = '';
      return;
    }
    draftObj = structuredClone(currentContent) as unknown as Record<string, unknown>;
    jsonDirtyInvalid = false;
    sandbox = new EditorSandbox(currentContent);
    const exported = exportContent(currentContent);
    editorTextarea.value = exported;
    persistDraft(exported);
    setNotice(`已导入并校验 ${file.name}。`, 'ok');
    refreshAllViews();
  } catch (error) {
    showError(error);
  }
  importFile.value = '';
});

document.querySelector<HTMLButtonElement>('#export-content')!.addEventListener('click', () => {
  try {
    const sourceText = activeMode === 'json' || jsonDirtyInvalid ? editorTextarea.value : JSON.stringify(draftObj, null, 2);
    let parsedForHint: unknown = draftObj;
    try { parsedForHint = JSON.parse(sourceText); } catch { /* handled below */ }
    let validated: Content;
    try {
      validated = importEditorContent(sourceText);
    } catch (error) {
      showError(error, parsedForHint);
      return;
    }
    const text = exportContent(validated);
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'pokemon-content.json';
    link.click();
    URL.revokeObjectURL(url);
    setNotice('已导出校验通过的内容 JSON。', 'ok');
  } catch (error) {
    showError(error);
  }
});

document.querySelector<HTMLButtonElement>('#reset-simulation')!.addEventListener('click', () => {
  try {
    sandbox.reset();
    setNotice('已重置为同内容新模拟。', 'ok');
    refreshSandbox();
  } catch (error) {
    showError(error);
  }
});

document.querySelector<HTMLButtonElement>('#run-turn')!.addEventListener('click', () => {
  try {
    const result = sandbox.issue({ type: 'EndTurn' });
    setNotice(result.ok ? '回合命令已被真实引擎接受。' : `引擎拒绝：${result.reason}`, result.ok ? 'ok' : 'error');
    refreshSandbox();
  } catch (error) {
    showError(error);
  }
});

document.querySelector<HTMLButtonElement>('#run-action')!.addEventListener('click', () => {
  try {
    const action = JSON.parse(actionEditor.value) as unknown;
    const result = sandbox.issue(action as never);
    setNotice(result.ok ? `命令已执行，序列 ${result.seq}。` : `引擎拒绝：${result.reason}`, result.ok ? 'ok' : 'error');
    refreshSandbox();
  } catch (error) {
    showError(new Error(`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`));
  }
});

// ---------- Startup: restore draft from localStorage if present ----------

function init(): void {
  const saved = loadEditorDraft();
  if (saved) {
    lastSavedAt = saved.savedAt;
    if (saved.category && EDITOR_CATEGORIES.includes(saved.category)) activeCategory = saved.category;
    if (saved.selectedId) selectedIds[activeCategory] = saved.selectedId;
    editorTextarea.value = saved.rawJson;
    try {
      const parsed = JSON.parse(saved.rawJson) as unknown;
      if (!isRecord(parsed)) throw new Error('expected an object');
      draftObj = parsed;
      jsonDirtyInvalid = false;
      const diffs = currentDiffs();
      try {
        currentContent = validateEditorContent(structuredClone(draftObj));
        sandbox = new EditorSandbox(currentContent);
        setNotice(diffs.length ? `已自动恢复上次草稿（共 ${diffs.length} 处修改，保存于 ${formatTime(saved.savedAt)}）。` : '已载入生产内容基线。', 'ok');
      } catch (validationErr) {
        showError(validationErr, draftObj);
      }
    } catch (parseErr) {
      jsonDirtyInvalid = true;
      activeMode = 'json';
      showError(new Error(`Invalid JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`));
    }
  } else {
    syncJsonFromDraft();
    setNotice('已载入生产内容基线。', 'ok');
  }

  setMode(activeMode);
  refreshAllViews();
  // Clear the fallback only after synchronous page initialization succeeds.
  document.querySelector<HTMLElement>('#startup-notice')!.hidden = true;
}

init();
