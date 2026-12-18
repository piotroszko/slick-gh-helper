import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(root, 'src/plugins/GhHelper/index.ts');
const outDir = path.join(root, 'dist');
const outFile = path.join(outDir, 'GhHelper.js');

const { outputFiles } = await build({
  absWorkingDir: root,
  entryPoints: [entry],
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  minify: false,
  sourcemap: false,
  define: { process: 'undefined' },
  plugins: [
    {
      name: 'slick-user-plugin',
      setup(builder) {
        builder.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path === '$slick') return { path: '$slick', external: true };
          return {
            errors: [
              {
                text: `${args.path} is not allowed in a Slick user plugin; import $slick or own files only.`,
              },
            ],
          };
        });
      },
    },
  ],
});

const code = `(globalThis.__slickPlugins ??= []).push((require) => {
var module = { exports: {} }, exports = module.exports;
${outputFiles[0].text}
return module.exports.default;
});
`;

function describe(source) {
  class SlickPlugin {
    start() {}
  }
  const queue = [];
  const text = (value, fallback) => (typeof value === 'string' && value ? value : fallback);
  try {
    new Function('globalThis', source)({ __slickPlugins: queue });
    const PluginClass = queue[0]?.(() => ({ __esModule: true, SlickPlugin }));
    const id = text(PluginClass?.id, 'GhHelper');
    return {
      id,
      name: text(PluginClass?.pluginName, id),
      description: text(PluginClass?.description, ''),
    };
  } catch {
    return { id: 'GhHelper', name: 'GhHelper', description: '' };
  }
}

const meta = describe(code);
await mkdir(outDir, { recursive: true });
await writeFile(
  outFile,
  `// slick-plugin ${JSON.stringify(meta)}\n${code}\n//# sourceURL=slick:///plugins/${meta.id}.js\n`,
);
console.log(`[build] ${path.relative(root, outFile)} (${(Buffer.byteLength(code) / 1024).toFixed(1)} KB)`);
