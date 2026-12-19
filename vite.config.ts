import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { build, defineConfig, type Plugin } from 'vite';

function mv3PostBuildPlugin(): Plugin {
  let isSubBuild = false;

  return {
    name: 'mv3-post-build',
    async closeBundle() {
      if (isSubBuild) {
        return;
      }
      isSubBuild = true;

      try {
        const distDir = resolve(__dirname, 'dist');
        mkdirSync(distDir, { recursive: true });

        // Copy manifest.json to dist/
        copyFileSync(
          resolve(__dirname, 'manifest.json'),
          resolve(distDir, 'manifest.json'),
        );

        // Build content script as a standalone IIFE classic script (MV3 requirement)
        const contentEntry = resolve(__dirname, 'src/content/index.ts');
        if (existsSync(contentEntry)) {
          await build({
            configFile: false,
            logLevel: 'warn',
            build: {
              outDir: distDir,
              emptyOutDir: false,
              target: 'es2022',
              lib: {
                entry: contentEntry,
                name: 'LiveSubContent',
                formats: ['iife'],
                fileName: () => 'content.js',
              },
              rollupOptions: {
                output: {
                  extend: true,
                },
              },
            },
          });
        }

        // Build AudioWorklet processor as a standalone script if present (CSP 'self')
        const workletEntry = resolve(__dirname, 'src/audio/pcm-processor.ts');
        if (existsSync(workletEntry)) {
          await build({
            configFile: false,
            logLevel: 'warn',
            build: {
              outDir: distDir,
              emptyOutDir: false,
              target: 'es2022',
              lib: {
                entry: workletEntry,
                name: 'LiveSubPcmProcessor',
                formats: ['iife'],
                fileName: () => 'pcm-processor.js',
              },
            },
          });
        }
      } finally {
        isSubBuild = false;
      }
    },
  };
}

export default defineConfig({
  plugins: [mv3PostBuildPlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: {
        background: resolve(__dirname, 'src/background/index.ts'),
        offscreen: resolve(__dirname, 'src/offscreen/offscreen.html'),
        popup: resolve(__dirname, 'src/popup/popup.html'),
        options: resolve(__dirname, 'src/options/options.html'),
      },
      output: {
        entryFileNames: (chunkInfo) => {
          if (chunkInfo.name === 'background') {
            return 'background.js';
          }
          return 'assets/[name]-[hash].js';
        },
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash].[ext]',
      },
    },
  },
});
