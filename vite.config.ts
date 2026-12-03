import { resolve } from 'node:path';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import UnoCSS from 'unocss/vite';
import { build as esbuild } from 'esbuild';

const rootDir = import.meta.dirname;
const srcDir = resolve(rootDir, 'src');
const distDir = resolve(rootDir, 'dist');

function mv3ExtensionPlugin(): Plugin {
  return {
    name: 'mv3-extension-bundler',
    async writeBundle() {
      mkdirSync(resolve(distDir, 'background'), { recursive: true });
      mkdirSync(resolve(distDir, 'content'), { recursive: true });

      // Copy manifest.json
      const manifestSrc = resolve(srcDir, 'manifest.json');
      const manifestDst = resolve(distDir, 'manifest.json');
      copyFileSync(manifestSrc, manifestDst);

      // Verify icons exist
      for (const size of [16, 48, 128]) {
        const iconPath = resolve(distDir, `icons/icon-${size}.png`);
        if (!existsSync(iconPath)) {
          throw new Error(`Missing required icon file in build output: ${iconPath}`);
        }
      }

      // Bundle Service Worker as self-contained ES module
      await esbuild({
        entryPoints: [resolve(srcDir, 'background/service-worker.ts')],
        outfile: resolve(distDir, 'background/service-worker.js'),
        bundle: true,
        format: 'esm',
        platform: 'browser',
        target: 'chrome116',
        sourcemap: false,
        minify: true,
        alias: {
          '@': srcDir,
        },
      });

      // Bundle Content Script as classic IIFE, expose reusable global extractor, and return Promise
      await esbuild({
        entryPoints: [resolve(srcDir, 'content/media-extractor.ts')],
        outfile: resolve(distDir, 'content/media-extractor.js'),
        bundle: true,
        format: 'iife',
        globalName: '__mediaBatchExtractor',
        footer: {
          js: 'globalThis.__mediaBatchExtractor = __mediaBatchExtractor;\n__mediaBatchExtractor.runMediaExtraction();',
        },
        platform: 'browser',
        target: 'chrome116',
        sourcemap: false,
        minify: true,
        alias: {
          '@': srcDir,
        },
      });
    },
  };
}

export default defineConfig({
  root: srcDir,
  publicDir: resolve(rootDir, 'public'),
  base: './',
  resolve: {
    alias: {
      '@': srcDir,
    },
  },
  plugins: [vue(), UnoCSS(), mv3ExtensionPlugin()],
  build: {
    outDir: distDir,
    emptyOutDir: true,
    target: 'chrome116',
    rollupOptions: {
      input: {
        sidepanel: resolve(srcDir, 'sidepanel/index.html'),
        options: resolve(srcDir, 'options/index.html'),
      },
      output: {
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});
