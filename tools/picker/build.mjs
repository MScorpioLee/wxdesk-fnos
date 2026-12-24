import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const here = new URL('./', import.meta.url);
const notice = await readFile(new URL('THIRD-PARTY-NOTICES.txt', here), 'utf8');
const { outputFiles, metafile } = await build({
  absWorkingDir: fileURLToPath(here),
  entryPoints: ['picker.js'],
  format: 'iife',
  platform: 'browser',
  bundle: true,
  minify: true,
  target: 'es2020',
  charset: 'utf8',
  legalComments: 'inline',
  banner: { js: '/*!\n' + notice.trim() + '\n*/' },
  metafile: true,
  write: false
});
if (outputFiles.length !== 1 || Object.values(metafile.outputs).some(file => file.imports.length)) {
  throw new Error('目录选择器必须构建为单个独立脚本。');
}
await writeFile(new URL('../../fpk/app/gateway/site/picker.js', here), outputFiles[0].contents);
