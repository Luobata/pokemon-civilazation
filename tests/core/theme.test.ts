import { expect, test } from 'vitest';
import { requestedTheme } from '../../src/browser/theme.ts';

// docs/design/fullscreen-map.md phase 1: the 绘卷 (painted) theme is the default; a saved or requested pixel theme still wins.
test('requestedTheme: painted unless pixel is saved or requested; ?theme= wins over the saved choice', () => {
  expect(requestedTheme('', null)).toBe('painted');
  expect(requestedTheme('?seed=3', 'something-else')).toBe('painted');
  expect(requestedTheme('', 'painted')).toBe('painted');
  expect(requestedTheme('', 'pixel')).toBe('pixel');
  expect(requestedTheme('?theme=pixel', null)).toBe('pixel');
  expect(requestedTheme('?theme=pixel', 'painted')).toBe('pixel');
  expect(requestedTheme('?theme=painted', 'pixel')).toBe('painted');
  expect(requestedTheme('?theme=atlas', 'pixel')).toBe('painted');
});
