import { build } from 'esbuild';
import { mkdir, cp, readdir, readFile } from 'node:fs/promises';
// A damaged upload once replaced Spanish accents with U+FFFD. Fail the build
// before that text can reach the published application again.
for (const file of await readdir('src')) {
  if (!file.endsWith('.js')) continue;
  const content = await readFile(`src/${file}`, 'utf8');
  if (content.includes('\uFFFD')) throw new Error(`Invalid UTF-8 replacement character in src/${file}`);
}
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
