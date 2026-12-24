// Copy only the reachable server modules from an isolated pnpm deployment.
// Keep relative links and peer contexts intact. Never modify the build tree.
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const source = resolve(process.argv[2]);
const dest = resolve(process.argv[3]);
const store = join(source, 'node_modules/.pnpm');
const excluded = new Set(['expo-sqlite', 'drizzle-kit', 'vitest', 'react', 'react-dom']);
const blocked = new Set(['drizzle-kit', 'stackback', 'jimp-compact', '@napi-rs/lzma-linux-x64-gnu', 'expo', 'react-native', 'vitest']);
const visited = new Set();
const inventory = new Set();
const output = path => join(dest, relative(source, path));
const manifest = path => JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));

if (!existsSync(store) || existsSync(dest)) throw Error('Expected pnpm deployment and fresh destination');
mkdirSync(dest);
for (const name of ['package.json', 'dist', 'drizzle']) cpSync(join(source, name), join(dest, name), { recursive: true });

function visit(path) {
  if (visited.has(path)) return;
  visited.add(path);
  const pkg = manifest(path);
  if (blocked.has(pkg.name)) throw Error('Unexpected runtime dependency: ' + pkg.name);
  inventory.add(pkg.name + '@' + pkg.version);
  if (path !== source) {
    if (pkg.name === '@kaba/shared') {
      mkdirSync(output(path), { recursive: true });
      for (const f of ['dist', 'package.json']) cpSync(join(path, f), join(output(path), f), { recursive: true });
    } else {
      cpSync(path, output(path), { recursive: true, verbatimSymlinks: true });
    }
  }
  const modules = path === source ? join(source, 'node_modules') :
    pkg.name.startsWith('@') ? dirname(dirname(path)) : dirname(path);
  const deps = { ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies };
  for (const name of Object.keys(deps)) {
    const optionalPeer = pkg.peerDependenciesMeta?.[name]?.optional && !pkg.dependencies?.[name];
    if (optionalPeer && excluded.has(name)) continue;
    const link = join(modules, name);
    if (!existsSync(link)) {
      if (optionalPeer || pkg.optionalDependencies?.[name] || existsSync(join(path, 'node_modules', name))) continue;
      throw Error('Missing dependency ' + name + ' of ' + pkg.name);
    }
    const target = realpathSync(link);
    if (!target.startsWith(store + sep)) throw Error('Unexpected module outside pnpm store: ' + name);
    visit(target);
    if (link !== target) {
      mkdirSync(dirname(output(link)), { recursive: true });
      symlinkSync(relative(dirname(link), target), output(link));
    }
  }
}
visit(source);
writeFileSync(join(dest, 'runtime-packages.txt'), [...inventory].sort().join('\n') + '\n');
console.log('Runtime package versions including KaBa:', inventory.size);

