import { relative, resolve } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { defineConfig, normalizePath } from 'vite';
import dts from 'vite-plugin-dts';

// Library build. ESM-only since 1.0: every consumer is a Vite ESM app and
// Node >=22 supports require(esm), so shipping CJS only doubled the payload
// and broke type resolution (publint/attw). The kit is 100% standard CSS —
// no Tailwind plugin in any build. Types are rolled up into one flat
// index.d.ts: per-file d.ts kept extensionless relative imports, which fail
// node16 type resolution (attw: internal resolution error).
// CSS is built separately by scripts/build-css.mjs (lightningcss, fails on
// any warning) because the JS entry deliberately imports no CSS.
export default defineConfig({
  plugins: [
    react(),
    dts({ bundleTypes: true, tsconfigPath: './tsconfig.build.json' }),
    {
      name: 'swimmer-client-chunks',
      renderChunk(code, chunk) {
        const client =
          ['index', 'tool-worlds', 'tool-hero-3d', 'liquid-presence', 'showcase'].includes(
            chunk.name,
          ) ||
          chunk.imports.some((id) => /^(?:react|react-dom)(?:\/|$)/.test(id)) ||
          Object.keys(chunk.modules).some((id) => /\.[jt]sx$/.test(id));
        if (!client || /^\s*['"]use client['"]\s*;/.test(code)) return null;
        // Run before final content hashes. Pure icon data stays server-importable.
        return { code: `'use client';\n${code}`, map: null };
      },
    },
    {
      name: 'swimmer-package-boundary-evidence',
      generateBundle(_options, bundle) {
        mkdirSync('.scratch/build', { recursive: true });
        const graph = Object.fromEntries(
          Object.values(bundle)
            .filter((item) => item.type === 'chunk')
            .map((chunk) => [
              chunk.fileName,
              {
                imports: chunk.imports,
                dynamicImports: chunk.dynamicImports,
                modules: Object.entries(chunk.modules)
                  .filter(([, info]) => info.renderedLength !== 0)
                  .map(([id]) => normalizePath(relative(process.cwd(), id))),
              },
            ]),
        );
        writeFileSync('.scratch/build/module-graph.json', JSON.stringify(graph, null, 2));
      },
    },
  ],
  server: {
    watch: { ignored: [`${resolve(import.meta.dirname, '.worktrees').replaceAll('\\', '/')}/**`] },
  },
  build: {
    cssCodeSplit: false,
    lib: {
      entry: {
        index: resolve(__dirname, 'src/index.ts'),
        'tool-worlds': resolve(__dirname, 'src/tool-worlds.ts'),
        'tool-hero-3d': resolve(__dirname, 'src/tool-hero-3d.ts'),
        'liquid-presence': resolve(__dirname, 'src/liquid-presence.ts'),
        showcase: resolve(__dirname, 'src/showcase.ts'),
      },
      name: 'SwimmerUiKit',
      formats: ['es'],
      fileName: (_format, entryName) => `${entryName}.js`,
      cssFileName: 'styles',
    },
    rollupOptions: {
      // Do not ship source-region debug comments. Keep normal minification,
      // license comments and PURE annotations; the module graph below still
      // records source ownership without adding bytes to every consumer.
      experimental: { attachDebugInfo: 'none' },
      external: (id) =>
        id === '@pieai/swimmer-ui-kit' ||
        [
          'react',
          'react-dom',
          'react-dom/client',
          'react/jsx-runtime',
          '@floating-ui/react',
          'three',
        ].includes(id) ||
        id.startsWith('three/'),
    },
  },
});
