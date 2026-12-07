// Builds the static site into web/dist: index.html + app.js (template and pipeline bundled in).
import { build } from 'esbuild';
import fs from 'node:fs';

fs.rmSync('dist', { recursive: true, force: true });
fs.mkdirSync('dist');
await build({
  entryPoints: ['src/main.js'], bundle: true, minify: true, format: 'iife', target: 'es2020',
  loader: { '.html': 'text' }, outfile: 'dist/app.js', legalComments: 'none',
});
fs.copyFileSync('src/index.html', 'dist/index.html');
for (const f of fs.readdirSync('public')) fs.copyFileSync('public/' + f, 'dist/' + f);
console.log('built', fs.readdirSync('dist'), (fs.statSync('dist/app.js').size / 1024).toFixed(0) + ' KB');
