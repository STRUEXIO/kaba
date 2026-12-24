import {readFileSync, lstatSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
const names = readFileSync('SOURCE.txt', 'utf8').trim().split('\n');
if (!names.length || new Set(names).size !== names.length) throw Error('Invalid source manifest');
for (const name of names) {
  if (!/^[a-zA-Z0-9._+@/()\[\]-]+$/.test(name) || name.startsWith('-') || name.startsWith('/') ||
      name.split('/').some(s => !s || ['.','..','.git','.forgejo','node_modules','secrets','dist'].includes(s) || (s.startsWith('.env') && name !== '.env.example')) ||
      /\.(pem|key|p8|p12|keystore|jks|log|mobileprovision)$/i.test(name)) throw Error('Unexpected source path: '+name);
  let current = '.';
  for (const part of name.split('/')) {
    current += '/'+part;
    if (lstatSync(current).isSymbolicLink()) throw Error('Unexpected symlink');
  }
  if (!lstatSync(name).isFile()) throw Error('Expected file: '+name);
}
execFileSync('tar',['-czf','kaba-source.tar.gz','-T','SOURCE.txt'],{env:{...process.env,COPYFILE_DISABLE:'1'}});
