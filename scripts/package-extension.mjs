import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const rootDir = import.meta.dirname ? resolve(import.meta.dirname, '..') : process.cwd();
const distDir = resolve(rootDir, 'dist');
const manifestPath = resolve(distDir, 'manifest.json');

if (!existsSync(manifestPath)) {
  console.error('dist/manifest.json not found. Run `pnpm build` first.');
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const version = manifest.version || '0.0.0';
const outputZip = resolve(rootDir, `media-batch-downloader-v${version}.zip`);

if (existsSync(outputZip)) {
  rmSync(outputZip);
}

execFileSync(
  'zip',
  ['-r', outputZip, '.', '-x', '*.DS_Store', '-x', '*.map', '-x', 'Thumbs.db'],
  { cwd: distDir, stdio: 'inherit' }
);

console.log(`Created Chrome Web Store submission archive: ${outputZip}`);
