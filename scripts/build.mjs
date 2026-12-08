import { build } from 'esbuild';
import { mkdir, cp } from 'node:fs/promises';
await mkdir('_site', { recursive: true });
await Promise.all(['index.html', 'manifest.webmanifest', 'sw.js', 'styles.css', 'theme.css'].map((f) => cp(f, `_site/${f}`)));
await cp('icons', '_site/icons', { recursive: true });
await build({
  entryPoints: ['src/app.js'],
  bundle: true,
  format: 'esm',
  target: ['es2020'],
  minify: true,
  outfile: '_site/app.js',
});
