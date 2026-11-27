import { rmSync } from 'node:fs';
import { chmod } from 'node:fs/promises';
import { defineConfig } from 'tsup';

rmSync('dist', { recursive: true, force: true });

export default defineConfig([
  {
    entry: { cli: 'src/cli.ts' },
    format: ['esm'],
    target: 'node20',
    platform: 'node',
    outDir: 'dist',
    clean: false,
    sourcemap: true,
    dts: false,
    splitting: false,
    banner: {
      js: '#!/usr/bin/env node',
    },
    onSuccess: async () => {
      await chmod('dist/cli.js', 0o755);
    },
  },
  {
    entry: { sdk: 'src/sdk.ts' },
    format: ['esm'],
    target: 'node20',
    platform: 'node',
    outDir: 'dist',
    clean: false,
    sourcemap: true,
    dts: true,
    splitting: false,
  },
]);
