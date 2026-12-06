/**
 * Route B Step 3 — Monotonic ("only decrease, never increase") ratchet guard for hardcoded content-ID
 * and rules-version branches in `pokemon-civilazation`.
 *
 * New leader abilities, species quirks, tech/building behaviors, and v28 mechanics belong in data tables
 * (`src/content/`) driven by generic rule primitives, not scattered `leaderId === '…'` / `*Id === '…'`
 * checks in `src/core/` or `src/ai/`.
 *
 * When a refactor removes existing branches, lower the corresponding ceiling in `ID_BRANCH_CEILINGS`
 * in the same commit so the ratchet tightens permanently.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';

const SRC_DIR = path.resolve(process.cwd(), 'src');

const EQ_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

export interface BranchHit {
  file: string;
  line: number;
  prop: string;
  snippet: string;
}

export interface IdBranchCounts {
  leaderIdComparisons: BranchHit[];
  leaderIdSwitchCases: BranchHit[];
  ruleContentIdComparisons: BranchHit[];
  ruleContentIdSwitchCases: BranchHit[];
  usesV28Calls: BranchHit[];
}

/**
 * Current ratchet ceilings (established on main 870f564; only lower these numbers, never raise them).
 */
export const ID_BRANCH_CEILINGS = {
  /** `leaderId === '...'` / `leaderId !== '...'` across `src/` (excluding vendored modules). */
  leaderIdComparisons: 18,
  /** `switch (...leaderId) { case '...': }` string cases across `src/` (excluding vendored modules). */
  leaderIdSwitchCases: 18,
  /** `id` / `*Id` string-literal equality/inequality in `src/core/` and `src/ai/`. */
  ruleContentIdComparisons: 94,
  /** `switch (id | *Id) { case '...': }` string cases in `src/core/` and `src/ai/`. */
  ruleContentIdSwitchCases: 26,
  /** `usesV28(...)` call sites across `src/` (excluding vendored modules). */
  usesV28Calls: 28,
} as const;

function collectTsFiles(dir: string, prefix = ''): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === 'vendor') continue;
      files.push(...collectTsFiles(path.join(dir, entry.name), rel));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(rel);
    }
  }
  return files.sort();
}

function identifierName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function isContentIdProperty(name: string): boolean {
  return name === 'id' || /^[a-z][A-Za-z0-9]*Id$/.test(name);
}

function isStringLiteral(node: ts.Expression): boolean {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

export function scanSourceForIdBranches(file: string, sourceText: string): IdBranchCounts {
  const sf = ts.createSourceFile(file, sourceText, ts.ScriptTarget.ES2022, true);
  const inRuleLayer = file.startsWith('src/core/') || file.startsWith('src/ai/');
  const out: IdBranchCounts = {
    leaderIdComparisons: [],
    leaderIdSwitchCases: [],
    ruleContentIdComparisons: [],
    ruleContentIdSwitchCases: [],
    usesV28Calls: [],
  };

  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && EQ_OPERATORS.has(node.operatorToken.kind)) {
      const leftName = identifierName(node.left);
      const rightName = identifierName(node.right);
      const prop =
        leftName && isStringLiteral(node.right)
          ? leftName
          : rightName && isStringLiteral(node.left)
            ? rightName
            : null;
      if (prop && isContentIdProperty(prop)) {
        const hit: BranchHit = {
          file,
          line: lineOf(node),
          prop,
          snippet: node.getText(sf).replace(/\s+/g, ' ').trim(),
        };
        if (prop === 'leaderId') out.leaderIdComparisons.push(hit);
        if (inRuleLayer) out.ruleContentIdComparisons.push(hit);
      }
    } else if (ts.isSwitchStatement(node)) {
      const prop = identifierName(node.expression);
      if (prop && isContentIdProperty(prop)) {
        for (const clause of node.caseBlock.clauses) {
          if (ts.isCaseClause(clause) && isStringLiteral(clause.expression)) {
            const hit: BranchHit = {
              file,
              line: lineOf(clause),
              prop,
              snippet: `switch (${prop}) case ${clause.expression.getText(sf)}`,
            };
            if (prop === 'leaderId') out.leaderIdSwitchCases.push(hit);
            if (inRuleLayer) out.ruleContentIdSwitchCases.push(hit);
          }
        }
      }
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'usesV28'
    ) {
      out.usesV28Calls.push({
        file,
        line: lineOf(node),
        prop: 'usesV28',
        snippet: node.getText(sf).replace(/\s+/g, ' ').trim(),
      });
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return out;
}

function scanRepoIdBranches(): IdBranchCounts {
  const total: IdBranchCounts = {
    leaderIdComparisons: [],
    leaderIdSwitchCases: [],
    ruleContentIdComparisons: [],
    ruleContentIdSwitchCases: [],
    usesV28Calls: [],
  };
  for (const rel of collectTsFiles(SRC_DIR)) {
    const file = `src/${rel}`;
    const found = scanSourceForIdBranches(file, readFileSync(path.join(SRC_DIR, rel), 'utf8'));
    total.leaderIdComparisons.push(...found.leaderIdComparisons);
    total.leaderIdSwitchCases.push(...found.leaderIdSwitchCases);
    total.ruleContentIdComparisons.push(...found.ruleContentIdComparisons);
    total.ruleContentIdSwitchCases.push(...found.ruleContentIdSwitchCases);
    total.usesV28Calls.push(...found.usesV28Calls);
  }
  return total;
}

function formatHits(label: string, hits: readonly BranchHit[], ceiling: number): string {
  const list = hits.map(hit => `  ${hit.file}:${hit.line}  ${hit.snippet}`).join('\n');
  return `${label}: found ${hits.length}, ratchet ceiling is ${ceiling} (only decrease, never increase):\n${list}`;
}

describe('ID-branch ratchet guard (only decrease, never increase)', () => {
  test('AST scanner detects direct, Yoda, and switch ID branches while ignoring comments, strings, and undefined checks', () => {
    const sample = `
      // leaderId === 'commented'
      const label = "leaderId === 'stringified'";
      if (player.leaderId === undefined) return;
      if (player.leaderId === 'jasmine') score += 2;
      if ('steven' !== leaderId) score += 1;
      switch (player.leaderId) {
        case 'oak': break;
        case 'misty': break;
        default: break;
      }
      if (techId === 'seafaring' || order.defId !== 'settler') {}
      if (usesV28(state)) {}
    `;
    const result = scanSourceForIdBranches('src/core/synthetic.ts', sample);
    expect(result.leaderIdComparisons).toHaveLength(2);
    expect(result.leaderIdSwitchCases).toHaveLength(2);
    expect(result.ruleContentIdComparisons).toHaveLength(4);
    expect(result.ruleContentIdSwitchCases).toHaveLength(2);
    expect(result.usesV28Calls).toHaveLength(1);
  });

  test('repo counts stay at or below every ratchet ceiling', () => {
    const counts = scanRepoIdBranches();

    expect(
      counts.leaderIdComparisons.length,
      formatHits('leaderIdComparisons', counts.leaderIdComparisons, ID_BRANCH_CEILINGS.leaderIdComparisons),
    ).toBeLessThanOrEqual(ID_BRANCH_CEILINGS.leaderIdComparisons);

    expect(
      counts.leaderIdSwitchCases.length,
      formatHits('leaderIdSwitchCases', counts.leaderIdSwitchCases, ID_BRANCH_CEILINGS.leaderIdSwitchCases),
    ).toBeLessThanOrEqual(ID_BRANCH_CEILINGS.leaderIdSwitchCases);

    expect(
      counts.ruleContentIdComparisons.length,
      formatHits('ruleContentIdComparisons', counts.ruleContentIdComparisons, ID_BRANCH_CEILINGS.ruleContentIdComparisons),
    ).toBeLessThanOrEqual(ID_BRANCH_CEILINGS.ruleContentIdComparisons);

    expect(
      counts.ruleContentIdSwitchCases.length,
      formatHits('ruleContentIdSwitchCases', counts.ruleContentIdSwitchCases, ID_BRANCH_CEILINGS.ruleContentIdSwitchCases),
    ).toBeLessThanOrEqual(ID_BRANCH_CEILINGS.ruleContentIdSwitchCases);

    expect(
      counts.usesV28Calls.length,
      formatHits('usesV28Calls', counts.usesV28Calls, ID_BRANCH_CEILINGS.usesV28Calls),
    ).toBeLessThanOrEqual(ID_BRANCH_CEILINGS.usesV28Calls);
  });
});
