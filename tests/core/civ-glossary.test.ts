import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';
import { CIV_GLOSSARY, CIV_GLOSSARY_GROUPS, CIV_GLOSSARY_IDS } from '../../src/content/civ-glossary.ts';
import type { CivGlossaryEntry, CivGlossaryId } from '../../src/content/civ-glossary.ts';
import { SECTIONS } from '../../src/guide/sections.ts';
import { CIV6_SECTION_ID } from '../../src/guide/civ6.ts';

const text = (html: string) => html.replace(/<[^>]+>/g, '');
const entry = (id: CivGlossaryId): CivGlossaryEntry => CIV_GLOSSARY[id];

test('every glossary term appears in the handbook chapter it points to', () => {
  for (const id of CIV_GLOSSARY_IDS) {
    const section = SECTIONS.find(item => item.id === entry(id).section);
    expect(section, `${id} → section ${entry(id).section}`).toBeDefined();
    expect(section!.id, id).not.toBe(CIV6_SECTION_ID);
    expect(text(section!.title + section!.html), `${id}: “${entry(id).term}” in #${section!.id}`).toContain(entry(id).term);
    expect(CIV_GLOSSARY_GROUPS, id).toContain(entry(id).group);
    expect(entry(id).civ.length, id).toBeGreaterThan(0);
  }
  // Terms are unique, so the handbook table identifies each system unambiguously.
  expect(new Set(CIV_GLOSSARY_IDS.map(id => entry(id).term)).size).toBe(CIV_GLOSSARY_IDS.length);
});

test('the handbook glossary lists every term once and follows the systems overview', () => {
  const index = SECTIONS.findIndex(section => section.id === CIV6_SECTION_ID);
  expect(SECTIONS[index - 1].id).toBe('systems');
  const glossary = SECTIONS[index];
  expect(glossary.html.match(/<tr>/g)!.length - 1).toBe(CIV_GLOSSARY_IDS.length);
  for (const id of CIV_GLOSSARY_IDS) {
    expect(glossary.html, id).toContain(`<strong>${entry(id).term}</strong>`);
    expect(glossary.html, id).toContain(`href="#${entry(id).section}"`);
  }
  expect(SECTIONS[index - 1].html).not.toMatch(/data-civ-terms|文明\s*6/);
});

test('the comparison glossary stays out of gameplay headings and map tooltips', () => {
  const directory = resolve(import.meta.dirname, '../../src/browser');
  for (const file of readdirSync(directory).filter(name => name.endsWith('.ts'))) {
    expect(readFileSync(resolve(directory, file), 'utf8'), file).not.toMatch(/civ(?:Hint|Aside)\(|data-civ-hint=/);
  }
});
