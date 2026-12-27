import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Pin the two non-CC0 directories to the trees already served by main at ce35255.
// A change to either collection requires a new review, even if the counts stay the same.
const existing = {
  sprites: '4e35ec82e3f677ff1fbaa5811fd4d52d29a0c532',
  leaders: 'ea8b72842378446702a527546e03ed7dafd14adb',
};

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const manifestPath = 'map-art/blender/asset-manifest.json';

function dimensions(bytes, name) {
  if (name.endsWith('.svg')) {
    const box = /viewBox="([^"]+)"/.exec(bytes.toString())?.[1].split(/[ ,]+/).map(Number);
    if (box?.length === 4) return box.slice(2);
  }
  if (name.endsWith('.webp') && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    const kind = bytes.toString('ascii', 12, 16);
    if (kind === 'VP8X') return [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)];
    if (kind === 'VP8 ') return [bytes.readUInt16LE(26) & 16383, bytes.readUInt16LE(28) & 16383];
  }
  throw Error('Unknown art format: ' + name);
}

export function auditArt(manifest, files, read, registry) {
  const { assets, version } = manifest;
  const reviewed = new Map(), atlas = 'map-art/blender/atlas-manifest.json';
  if (hash(assets.map(a => a.sha256).join('')).slice(0, 8) !== version) throw Error('Art version mismatch');
  for (const entry of assets) {
    const name = entry.path;
    if (!/^(buildings|citadels|map-art|trainers)\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.(webp|svg|md|json)$/i.test(name)
        || reviewed.has(name) || name === manifestPath || !files.has(name)) throw Error('Invalid art entry: ' + name);
    const data = read(name);
    if (hash(data) !== entry.sha256) throw Error('Art digest mismatch: ' + name);
    if (/\.(svg|webp)$/.test(name)) {
      const [width, height] = dimensions(data, name);
      if (width !== entry.width || height !== entry.height || !Number.isInteger(width) || !Number.isInteger(height)
          || width <= 0 || height <= 0) throw Error('Art size mismatch: ' + name);
      if (registry.versions['/' + name] !== entry.sha256.slice(0, 8)) throw Error('Stale art URL: ' + name);
    }
    reviewed.set(name, entry);
  }
  for (const path of files) if (path !== manifestPath && !reviewed.has(path)) throw Error('Unreviewed file: ' + path);
  const cells = JSON.parse(read(atlas)), ids = new Set(), slots = new Set();
  if (JSON.stringify(cells) !== JSON.stringify(registry.cells)) throw Error('Stale runtime rectangles');
  // Each grid is row-major. Unused coast slots must stay outside the live range.
  const grids = new Map([
    ['flora-atlas', [6, 6, 340, 36]],
    ['relief-atlas', [6, 4, 340, 24]],
    ['shore-ground-atlas', [4, 4, 256, 9]],
    ['citadel-skirts', [4, 2, 256, 8]],
  ]);
  // Canonical mixed-size packing. Binding IDs to slots also catches a valid-looking swap.
  const layouts = new Map();
  const sites = 'elderCanopy stardustMere singingDunes thunderMesa mistlockGorge tidesongGrotto everfrostHollow emberCaldera'.split(' ');
  sites.forEach((id,i) => layouts.set(id, ['landmarks-atlas', 2048, (i%4)*512, Math.floor(i/4)*512, 512, 6]));
  const works = 'gymDistrict researchDistrict harborDistrict powerPlantDistrict gardenDistrict berryFarm mine observatoryCamp ranch stoneQuarry honeyHive plantation berryGrove fishery pearlBed'.split(' ');
  works.forEach((id,i) => layouts.set(id, ['works-districts-atlas', 1536,
    i < 5 ? i%4*384 : i < 9 ? 384+(i-5)*256 : (i-9)*256,
    i < 4 ? 0 : i < 9 ? 384 : 768, i < 5 ? 384 : 256, 4]));
  for (const { atlas, id, x, y, w, h, pad, ax, ay, unit } of cells) {
    const image = reviewed.get('map-art/blender/' + atlas + '.webp');
    const slot = [atlas, x, y].join('/');
    if (layouts.has(id)) {
      const [file, width, left, top, side, gutter] = layouts.get(id);
      if (ids.has(id) || atlas !== file || image?.width !== width || image.height !== 1024 ||
          x !== left || y !== top || w !== side || h !== side || pad !== gutter ||
          ax !== side/2 || ay !== Math.round(.6*side) || unit !== 8) throw Error('Invalid atlas slice: ' + id);
      ids.add(id);
      continue;
    }
    const grid = grids.get(atlas);
    if (!grid) throw Error('Unexpected atlas: ' + atlas);
    const [cols, rows, size, count] = grid;
    if (!image || image.width !== cols * size || image.height !== rows * size || (y * cols + x) / size >= count
        || unit !== (size === 340 ? 8 : 2) || ax !== size / 2 || ay !== (size === 340 ? 212 : 128)
        || !id || ids.has(id) || slots.has(slot) || ![x,y,w,h,pad,ax,ay,unit].every(Number.isInteger)
        || w !== size || h !== size || x % w || y % h || x < 0 || y < 0 || x + w > image.width || y + h > image.height
        || pad < 4 || ax < pad || ay < pad || ax >= w-pad || ay >= h-pad || unit < 1) throw Error('Invalid atlas slice: ' + id);
    slots.add(slot); ids.add(id);
  }
  if (ids.size !== 100 || [...layouts.keys()].some(id => !ids.has(id))) throw Error('Incomplete atlas layout');
  const badges = [...reviewed.values()].filter(it => it.path.startsWith('buildings/painted/'));
  if (badges.length !== 6 || badges.some(it => it.width !== 128 || it.height !== 128) ||
      badges.reduce((sum,it) => sum + read(it.path).length,0) > 42*1024) throw Error('Invalid building badges');
  return [...reviewed.keys(), manifestPath];
}

export function fieldArt(root, dest, commit) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { maxBuffer: 64 * 1024 ** 2 });
  for (const [name, tree] of Object.entries(existing)) {
    if (git('rev-parse', commit + ':public/' + name).toString().trim() !== tree)
      throw Error('Review changed art before packaging: ' + name);
  }
  const revision = commit + ':public';
  const entries = git('ls-tree', '-r', '-z', revision).toString().split('\0').filter(Boolean);
  const files = new Set();
  for (const entry of entries) {
    const [mode, name] = entry.split('\t');
    if (Object.hasOwn(existing, name.split('/')[0])) continue;
    if (!mode.startsWith('100644 blob ')) throw Error('Unexpected art mode: ' + name);
    files.add(name);
  }
  const read = path => git('show', revision + '/' + path);
  const manifest = JSON.parse(read(manifestPath));
  const registry = git('show', commit + ':src/browser/render/painted/registry.ts').toString();
  const versions = JSON.parse(/versions: Record<string, string> = ([^;]+)/.exec(registry)[1]);
  const cells = JSON.parse(/cells = ([^;]+)/.exec(registry)[1]);
  const names = auditArt(manifest, files, read, { versions, cells });
  const input = git('archive', revision, '--', ...Object.keys(existing), ...names);
  execFileSync('tar', ['-x', '-C', dest], { input });
  const sprites = readdirSync(join(dest, 'sprites'), { recursive: true }).filter(s => /\.(png|webp)$/.test(s)).length;
  const leaders = readdirSync(join(dest, 'leaders')).filter(s => s.endsWith('.svg')).length;
  if (sprites !== 276 || leaders !== 9) throw Error('Incomplete preview art');
  for (const { path, sha256 } of manifest.assets) {
    if (hash(readFileSync(join(dest, path))) !== sha256) throw Error('Archive mismatch: ' + path);
  }
  return { sprites, leaders, trees: existing, version: manifest.version, manifest: hash(read(manifestPath)) };
}
