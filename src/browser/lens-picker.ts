// docs/design/art-gameplay-next.md phase 1: the lens picker beside the minimap (bottom left of the map) and the active lens's
// legend. The lens itself is computed and drawn by render/lens.ts and the 绘卷 backend; this module is only the DOM.
import type { PlayerView } from '../core/model.ts';
import { LENS_IDS, LENS_NAMES, LENS_SHORT, buildLens, lensAvailable, lensToneColor } from './render/lens.ts';
import type { LensId } from './render/lens.ts';

export type LensPicker = {
  /** Shows the buttons this game has, the pressed one, and the active lens's legend (`view` null hides everything). */
  update(view: PlayerView | null, active: LensId | null): void;
};

const escape = (text: string) => text.replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]!);

export function createLensPicker(host: HTMLElement, onPick: (id: LensId | null) => void): LensPicker {
  const picker = document.createElement('div');
  picker.className = 'lens-picker';
  picker.setAttribute('role', 'toolbar');
  picker.setAttribute('aria-label', '地图透镜');
  picker.hidden = true;
  picker.innerHTML = `<span class="lens-title">透镜</span>`
    + `<button type="button" data-lens="" aria-pressed="true" title="关闭透镜">关</button>`
    + LENS_IDS.map(id => `<button type="button" data-lens="${id}" aria-pressed="false" title="透镜：${LENS_NAMES[id]}">${LENS_SHORT[id]}</button>`).join('');
  const legend = document.createElement('div');
  legend.className = 'lens-legend';
  legend.setAttribute('aria-live', 'polite');
  legend.hidden = true;
  host.append(picker, legend);
  picker.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-lens]');
    if (!button) return;
    const id = (button.dataset.lens || null) as LensId | null;
    onPick(button.getAttribute('aria-pressed') === 'true' && id !== null ? null : id);
  });
  let legendKey = '';
  return {
    update(view, active) {
      if (!view) { picker.hidden = true; legend.hidden = true; return; }
      picker.hidden = false;
      for (const button of picker.querySelectorAll<HTMLButtonElement>('button[data-lens]')) {
        const id = (button.dataset.lens || null) as LensId | null;
        button.hidden = id !== null && !lensAvailable(view, id);
        const pressed = String(id === active);
        if (button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);
      }
      if (!active) { legend.hidden = true; legendKey = ''; return; }
      const lens = buildLens(view, active);
      const key = `${active}|${lens.note}|${lens.legend.map(row => `${row.key}:${row.label}`).join(',')}`;
      if (key !== legendKey) {
        legendKey = key;
        legend.dataset.lens = active;
        legend.innerHTML = `<strong>${escape(LENS_NAMES[active])}</strong>`
          + (lens.legend.length ? `<ul>${lens.legend.map(row => `<li><i style="background:${lensToneColor(lens, row.key)}"></i>${escape(row.label)}</li>`).join('')}</ul>` : '')
          + `<p>${escape(lens.note)}</p>`;
      }
      legend.hidden = false;
    },
  };
}
