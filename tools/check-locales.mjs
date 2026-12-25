import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';

const slots = text => (text.match(/\{\{[^{}]+\}\}|\{\d+\}/g) ?? []).sort();
for (const dir of ['apps/mobile','apps/server','apps/web','packages/shared']) {
  const file = new URL('../' + dir + '/src/english.ts', import.meta.url);
  const source = readFileSync(file, 'utf8');
  const catalog = JSON.parse(source.slice(source.indexOf(' = {') + 3, source.lastIndexOf('}') + 1));
  for (const [de, en] of Object.entries(catalog)) {
    assert.ok(en.trim(), dir + ' missing translation for ' + de);
    assert.deepEqual(slots(de), slots(en), dir + ' incorrect placeholders for ' + de);
  }
  console.log(dir, Object.keys(catalog).length);
}

// Verify literal lookup keys across all four source trees, including Expo routes.
const { readdirSync } = await import('node:fs');
const { createRequire } = await import('node:module');
const ts = createRequire(new URL('../apps/web/package.json', import.meta.url))('typescript');
function checkDir(dir, catalog) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
    if (entry.isDirectory()) { checkDir(file, catalog); continue; }
    if (!/\.tsx?$/.test(entry.name) || entry.name === 'english.ts' || entry.name.includes('.test.')) continue;
    const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
    function walk(node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'trK') {
        const key = node.arguments[0];
        if (key && ts.isStringLiteralLike(key)) {
          assert.ok(Object.hasOwn(catalog, key.text), file.pathname + ': ' + key.text);
          const numbers = slots(key.text).filter(s => /^\{\d+\}$/.test(s)).map(s => Number(s.slice(1,-1)));
          assert.equal(Math.max(-1, ...numbers) + 1, node.arguments.length - 1, file.pathname + ': ' + key.text);
        }
      }
      ts.forEachChild(node, walk);
    }
    walk(source);
  }
}
for (const dir of ['apps/mobile','apps/server','apps/web','packages/shared']) {
  const root = new URL('../' + dir + '/', import.meta.url);
  const source = readFileSync(new URL('src/english.ts', root), 'utf8');
  const catalog = JSON.parse(source.slice(source.indexOf(' = {') + 3, source.lastIndexOf('}') + 1));
  checkDir(new URL('src/', root), catalog);
  if (dir === 'apps/mobile') checkDir(new URL('app/', root), catalog);
}
