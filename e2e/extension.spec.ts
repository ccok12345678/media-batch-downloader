import http from 'node:http';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect, test } from '@playwright/test';

const DIST_DIR = resolve(import.meta.dirname, '../dist');

function resolveChromiumExecutable(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE && existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE)) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  }
  const defaultPath = chromium.executablePath();
  if (defaultPath && existsSync(defaultPath)) {
    return defaultPath;
  }
  const cacheDir = join(homedir(), 'Library', 'Caches', 'ms-playwright');
  if (existsSync(cacheDir)) {
    const dirs = readdirSync(cacheDir)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort()
      .reverse();
    for (const dir of dirs) {
      const candidates = [
        join(cacheDir, dir, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        join(cacheDir, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

// Minimal valid 1x1 PNG buffer
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000000020101e221bc330000000049454e44ae426082',
  'hex'
);

function startFixtureServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolveServer) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/' || req.url === '/gallery') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html>
          <html>
            <head>
              <title>E2E Media Gallery</title>
              <meta property="og:image" content="/assets/og-banner.jpg" />
            </head>
            <body>
              <h1>Test Gallery</h1>
              <img src="/assets/photo-small.png" srcset="/assets/photo-hd.jpg 1920w, /assets/photo-md.jpg 800w" width="400" height="300" />
              <img data-src="/assets/lazy-shot.webp" width="600" height="400" />
              <div style="width:200px;height:200px;background-image:url('/assets/bg-texture.png')"></div>
              <video poster="/assets/video-poster.jpg" src="/assets/sample-clip.mp4"></video>
            </body>
          </html>`);
        return;
      }

      if (req.url?.endsWith('.m3u8')) {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        res.end(req.url === '/master.m3u8'
          ? `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
index-f1.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080
index-f2.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720
index-f3.m3u8`
          : '#EXTM3U\n#EXTINF:4,\nclip.ts\n#EXT-X-ENDLIST');
        return;
      }

      if (req.url?.startsWith('/assets/')) {
        const isVideo = req.url.endsWith('.mp4');
        res.writeHead(200, { 'Content-Type': isVideo ? 'video/mp4' : 'image/png' });
        res.end(TINY_PNG);
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolveServer({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

test.describe('Media Batch Downloader MV3 Extension E2E', () => {
  let server: http.Server;
  let baseUrl: string;
  let userDataDir: string;

  test.beforeAll(async () => {
    const started = await startFixtureServer();
    server = started.server;
    baseUrl = started.baseUrl;
    userDataDir = mkdtempSync(join(tmpdir(), 'mbd-e2e-'));
  });

  test.afterAll(async () => {
    server.close();
    rmSync(userDataDir, { recursive: true, force: true });
  });

  test('loads MV3 extension, saves options, scans fixture tab, filters, and previews batch rename', async () => {
    const executablePath = resolveChromiumExecutable();
    const context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      executablePath,
      args: [
        '--headless=new',
        `--disable-extensions-except=${DIST_DIR}`,
        `--load-extension=${DIST_DIR}`,
      ],
    });

    try {
      let [serviceWorker] = context.serviceWorkers();
      if (!serviceWorker) {
        serviceWorker = await context.waitForEvent('serviceworker', { timeout: 10_000 });
      }
      const extensionId = serviceWorker.url().split('/')[2];
      expect(extensionId).toBeTruthy();

      // 1. Verify Options Page loads without errors and persists settings
      const optionsPage = await context.newPage();
      const optionsErrors: string[] = [];
      optionsPage.on('pageerror', (err) => optionsErrors.push(err.message));

      await optionsPage.goto(`chrome-extension://${extensionId}/options/index.html`);
      await expect(optionsPage.getByText('Media Batch Downloader 設定')).toBeVisible();

      const subdirInput = optionsPage.locator('input[placeholder*="MediaBatch"]').first();
      await subdirInput.fill('E2E_Saved/{date}');
      await optionsPage.getByRole('button', { name: '儲存設定' }).click();
      await expect(optionsPage.getByText('設定已儲存並同步至瀏覽器')).toBeVisible();
      expect(optionsErrors).toEqual([]);
      await optionsPage.close();

      // 2. Open the local HTTP fixture gallery tab
      const galleryPage = await context.newPage();
      await galleryPage.goto(`${baseUrl}/gallery`, { waitUntil: 'networkidle' });

      // 3. Open the Side Panel extension page directly to verify scanning & UI workflows
      const panelPage = await context.newPage();
      const panelErrors: string[] = [];
      panelPage.on('pageerror', (err) => panelErrors.push(err.message));

      await panelPage.setViewportSize({ width: 320, height: 600 });
      await panelPage.goto(`chrome-extension://${extensionId}/sidepanel/index.html`);
      await expect(panelPage.getByRole('heading', { name: 'MEDIA BATCH', exact: true })).toBeVisible();

      // Switch to Multi-Tab mode, select the E2E Media Gallery tab, and scan
      await panelPage.getByRole('button', { name: /多分頁/ }).click();
      const galleryCheckbox = panelPage
        .locator('li', { hasText: 'E2E Media Gallery' })
        .locator('input[type="checkbox"]');
      await expect(galleryCheckbox).toBeVisible();
      if (!(await galleryCheckbox.isChecked())) {
        await galleryCheckbox.check();
      }
      await panelPage.getByRole('button', { name: /掃描 \(/ }).click();

      // Verify media items from srcset, lazy data-src, CSS bg, og:image, poster, and video were detected
      await expect(panelPage.getByText('photo-hd', { exact: true })).toBeVisible({ timeout: 10_000 });
      await expect(panelPage.getByText('lazy-shot', { exact: true })).toBeVisible();
      await expect(panelPage.getByText('bg-texture', { exact: true })).toBeVisible();
      await expect(panelPage.getByText('sample-clip', { exact: true })).toBeVisible();

      // Keyboard selection persists across grid and list layouts.
      const photo = panelPage.getByRole('checkbox', { name: '選取 photo-hd' });
      await photo.press('Space');
      await expect(photo).toBeChecked();
      await panelPage.getByRole('button', { name: '列表檢視' }).click();
      await expect(photo).toBeChecked();
      await photo.uncheck();
      await panelPage.getByRole('button', { name: '格狀檢視' }).click();
      await expect(photo).not.toBeChecked();

      // Filter to videos only
      await panelPage.getByRole('button', { name: /影片 \(1\)/ }).click();
      await expect(panelPage.getByText('sample-clip', { exact: true })).toBeVisible();
      await expect(panelPage.getByText('photo-hd', { exact: true })).toHaveCount(0);

      // The player requests three renditions and their master after the scan.
      await galleryPage.evaluate(async () => {
        for (const name of ['index-f1', 'index-f2', 'index-f3', 'master']) {
          await fetch('/' + name + '.m3u8');
        }
      });
      await expect(panelPage.getByText(/HLS→MP4 · 1080p/i)).toBeVisible();
      await expect(panelPage.getByRole('button', { name: /影片 \(2\)/ })).toBeVisible();
      await panelPage.getByRole('button', { name: '選擇 HLS 畫質' }).click();
      const qualities = panelPage.getByRole('radio');
      await expect(qualities).toHaveCount(3);
      await expect(qualities.first()).toBeChecked();
      await qualities.nth(1).check();
      await panelPage.keyboard.press('Escape');
      await expect(panelPage.getByText(/HLS→MP4 · 720p/i)).toBeVisible();

      // Reset filter and select all
      await panelPage.getByRole('button', { name: '重置' }).click();
      await panelPage.getByRole('button', { name: '全選' }).click();

      // Open Batch Path & Rename Config drawer, verify global default subdir loaded
      await panelPage.getByRole('button', { name: '路徑與命名' }).click();
      const batchSubdirInput = panelPage.locator('input[placeholder*="留空存入預設下載目錄"]');
      await expect(batchSubdirInput).toHaveValue('E2E_Saved/{date}');

      // Enable batch rename & open preview modal
      await panelPage.getByLabel('啟用批次命名規則').check();
      await expect(panelPage.getByRole('button', { name: /開始下載/ })).toBeInViewport({ ratio: 1 });
      await panelPage.getByRole('button', { name: /預覽檔名/ }).click();
      await expect(panelPage.getByText('批次輸出路徑與檔名預覽')).toBeVisible();
      await panelPage.getByRole('button', { name: '關閉', exact: true }).click();

      // Switch to Progress tab
      await panelPage.getByRole('button', { name: /進度/ }).click();
      await expect(panelPage.getByText('批次下載進度')).toBeVisible();

      expect(panelErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
