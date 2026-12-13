import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

// Pin the two non-CC0 directories to the trees already served by main at ce35255.
// A change to either collection requires a new review, even if the counts stay the same.
const existing = {
  sprites: '4e35ec82e3f677ff1fbaa5811fd4d52d29a0c532',
  leaders: 'ea8b72842378446702a527546e03ed7dafd14adb',
};

export function fieldArt(root, dest, commit) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { maxBuffer: 64 * 1024 ** 2 });
  for (const [name, tree] of Object.entries(existing)) {
    if (git('rev-parse', commit + ':public/' + name).toString().trim() !== tree)
      throw Error('Review changed art before packaging: ' + name);
  }
  // Keep source manifests and use only tracked files from the exact server revision.
  const dirs = ['buildings', 'map-art', 'trainers', ...Object.keys(existing)];
  const input = git('archive', commit + ':public', '--', ...dirs);
  execFileSync('tar', ['-x', '-C', dest], { input });
  const sprites = readdirSync(join(dest, 'sprites'), { recursive: true }).filter(s => /\.(png|webp)$/.test(s)).length;
  const leaders = readdirSync(join(dest, 'leaders')).filter(s => s.endsWith('.svg')).length;
  if (sprites !== 276 || leaders !== 9) throw Error('Incomplete preview art');
  return { sprites, leaders, trees: existing };
}
