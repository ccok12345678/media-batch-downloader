# Chrome Web Store Listing — Media Batch Downloader

> Last Updated: 2026-12-17

## Store Listing

**Extension Name** [REQUIRED]
Media Batch Downloader

**Short Description** [REQUIRED]
從單一或多個分頁篩選、批次重新命名並下載圖片與影片。

**Detailed Description** [REQUIRED]
Media Batch Downloader 讓你從目前分頁或多個已開啟的瀏覽器分頁中，一次整理、篩選、重新命名並批次下載所有圖片與影片，無須逐一右鍵另存。

主要功能：
單分頁與多分頁掃描 — 自由選擇僅掃描目前分頁，或同時勾選多個分頁並自動去除重複資源，跳過系統保護頁面；亦支援在多分頁模式中自動於背景喚醒休眠中的分頁進行掃描，完成後自動回復休眠以節省記憶體。
智慧媒體探測 — 自動找出高解析度圖片、延遲載入圖片、頁面背景圖、影片與影片封面，自動偵測網頁播放的 HLS 與 MPEG-DASH 串流影片並支援選擇畫質、本機無損合併為標準 MP4 下載。
多維度即時篩選 — 依媒體類型（圖片／影片）、檔案格式（JPG、PNG、WEBP、MP4 等）、來源分頁、網址／網域、檔名關鍵字或正規表達式與最小尺寸快速篩選，並可儲存常用篩選預設集。
批次重新命名與即時預覽 — 支援套用命名規則（原檔名、補零流水號、分頁標題、網域、日期、解析度）、尋找取代、前綴／後綴與大小寫轉換，下載前提供對照預覽與單筆手動微調，自動清理非法字元並防止撞名。
彈性下載位置 — 可設定全域預設子資料夾，每次下載前亦能單獨指定本次儲存子資料夾或從最近路徑快選而不影響預設值；進階模式更可指定電腦中的任意本機資料夾。
並發下載佇列與進度追蹤 — 自由調整同時下載數量（1–10），即時顯示總體與單檔進度、下載速度與預估剩餘時間，支援暫停、繼續、取消、失敗重試、防盜鏈分頁環境重試與開啟檔案位置。

使用方式：
1. 點擊瀏覽器工具列的 Media Batch Downloader 圖示開啟側邊欄。
2. 選擇「當前分頁」或切換至「多分頁」勾選要掃描的分頁，點擊「掃描」。
3. 透過格式標籤、關鍵字或尺寸條件篩選需要的媒體，支援全選與 Shift 範圍連選。
4. 在底部展開「路徑與命名」調整本次子資料夾與命名模板，確認預覽後點擊「開始下載」。
5. 切換至「進度」分頁隨時監看下載狀態、管理暫停／繼續或重試失敗項目。

隱私承諾：
所有媒體掃描、篩選與檔案下載皆在你的裝置本機完成。本擴充功能不含任何追蹤程式碼、廣告或外部伺服器資料回傳。

意見回饋與支援：
如有問題或功能建議，請透過專案支援管道回報。

**Category** [REQUIRED]
Productivity

**Single Purpose** [REQUIRED]
Discover, filter, batch rename, and download images and videos from one or more open browser tabs.

**Primary Language** [REQUIRED]
Chinese (Traditional)

---

## Graphics & Assets

| Asset | Dimensions | Status | Filename |
|-------|-----------|--------|----------|
| Store Icon [REQUIRED] | 128×128 PNG | ✅ Ready | `public/icons/icon-128.png` |
| Screenshot 1 [REQUIRED] | 1280×800 | ⬜ Not created | `store-assets/screenshot-1-scan-grid.png` |
| Screenshot 2 [RECOMMENDED] | 1280×800 | ⬜ Not created | `store-assets/screenshot-2-multitab-filter.png` |
| Screenshot 3 [RECOMMENDED] | 1280×800 | ⬜ Not created | `store-assets/screenshot-3-batch-rename-preview.png` |
| Screenshot 4 [RECOMMENDED] | 1280×800 | ⬜ Not created | `store-assets/screenshot-4-download-progress.png` |
| Screenshot 5 | 1280×800 | ⬜ Not created | `store-assets/screenshot-5-options.png` |
| Small Promo Tile [RECOMMENDED] | 440×280 | ⬜ Not created | `store-assets/promo-small-440x280.png` |
| Marquee Promo Tile | 1400×560 | ⬜ Not created | `store-assets/promo-marquee-1400x560.png` |

### Screenshot Notes
1. **Screenshot 1 (1280×800)**：開啟圖片藝廊網頁搭配右側 Side Panel 網格檢視，展示格式標籤、解析度角標與多選框選效果。
2. **Screenshot 2 (1280×800)**：展開「多分頁」選擇清單與多維度篩選列（格式晶片 + Regex 檔名篩選 + 尺寸過濾）。
3. **Screenshot 3 (1280×800)**：展示底部「路徑與命名」抽屜與「批次輸出路徑與檔名預覽」視窗，凸顯模板變數、單次子資料夾覆寫與自動防撞名。
4. **Screenshot 4 (1280×800)**：切換至「進度」分頁，展示總體進度條、下載速度、ETA、單檔控制按鈕與失敗重試功能。
5. **Screenshot 5 (1280×800)**：展示獨立設定頁（全域預設路徑、並發上限滑桿、篩選預設集與 JSON 匯入匯出）。

---

## Permissions Justification

| Permission | Type | Justification |
|------------|------|---------------|
| `tabs` | permissions | Required to list open tabs (including titles, favicons, and URLs) so the user can choose one or multiple tabs to scan for media, exclude protected system pages, and use `{tabTitle}` / `{domain}` tokens when organizing downloaded files. |
| `scripting` | permissions | Required to inject the media extraction script on demand into user-selected tabs (including frames) to collect image and video URLs, and to run an optional user-triggered page-context retry when a hotlink-protected media file fails direct download. |
| `downloads` | permissions | Required to initiate batch and single file downloads, apply sanitized relative subfolders and batch-renamed filenames (including completing missing file extensions from response MIME types), monitor download progress, and support pause, resume, cancel, retry, and reveal-in-folder controls. |
| `storage` | permissions | Required to persist user preferences (default download subfolder, default rename template, concurrency limit, scan preferences) via browser sync storage, store filter presets and recent folder history locally, and maintain active download queue state across background restarts. |
| `sidePanel` | permissions | Required to open and display the persistent side panel workspace when clicking the toolbar icon so users can browse thumbnails, adjust filters, preview filenames, and monitor batch downloads alongside their web pages. |
| `notifications` | permissions | Required to display an optional desktop notification (controllable in settings) when a batch download finishes or encounters failed items while the side panel is closed. |
| `webRequest` | permissions | Used in read-only observation mode to detect HLS (`.m3u8`) and MPEG-DASH (`.mpd`) manifest requests initiated by video players on the page so users can download non-DRM streams as merged MP4 files. |
| `declarativeNetRequest` | permissions | Used to attach temporary session-scoped `Referer` and `Origin` headers strictly to extension-initiated HLS/DASH segment fetches (`tabIds: [-1]`) so anti-hotlink protected video segments download reliably without affecting normal web browsing. |
| `<all_urls>` | host_permissions | Users expect to scan and batch-download images and videos from any website they visit (such as photography portfolios, design references, documentation, or personal media galleries), including multiple open tabs initiated from the side panel where `activeTab` does not grant access. Scripts are injected strictly on demand when the user clicks Scan or Retry. |

---

## Privacy & Data Use

### Data Collection

**Does the extension collect user data?** No (No personal data, browsing history, or media content is collected, logged, or transmitted to any developer or third-party server. User configuration preferences are stored locally in the browser and synced solely through Google Chrome's built-in Sync storage if Chrome Sync is enabled by the user.)

| Data Type | Collected? | Transmitted Off-Device? | Purpose | Shared with Third Parties? |
|-----------|-----------|------------------------|---------|---------------------------|
| Personally identifiable info | No | No | N/A | No |
| Health info | No | No | N/A | No |
| Financial info | No | No | N/A | No |
| Authentication info | No | No | N/A | No |
| Personal communications | No | No | N/A | No |
| Location | No | No | N/A | No |
| Web history | No | No | Tab URLs and media URLs are processed strictly in memory and local session storage when the user initiates a scan | No |
| User activity | No | No | No analytics or telemetry | No |
| Website content | No | No | Page media URLs are inspected locally on demand solely to display thumbnails and initiate downloads requested by the user | No |

> **Sync Disclosure Note**: User preferences (default subfolder template, rename template, concurrency setting, scan toggles) are saved using Chrome's sync storage so settings follow the user's signed-in Chrome profile via Google Chrome Sync. No data is ever sent to any external server operated by the developer or third parties.

### Data Use Certification
- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes

---

## Privacy Policy

**Privacy Policy URL** [REQUIRED]
`https://example.com/media-batch-downloader/privacy` *(上線前請替換為正式公開可存取的 GitHub Pages 或官網隱私權政策網址)*

### Privacy Policy Draft (Ready to Host)

```markdown
# Privacy Policy for Media Batch Downloader

Last updated: 2026-12-03

## Overview
Media Batch Downloader is designed to run entirely on your device. We do not operate any backend servers, and we do not collect, store, sell, or transmit your personal information, browsing history, or downloaded media to any external server.

## Data Processed Locally
- **Web Page Media Inspection (On Demand)**: When you click "Scan", the extension inspects the selected browser tab(s) locally to locate image and video URLs and display them in the side panel. This scan result is held temporarily in browser session storage and cleared when the browser closes.
- **Preferences & Settings**: Your default download subfolder, naming rules, concurrency limit, and scan preferences are stored in Chrome's browser storage (and synced across your signed-in Chrome browsers via Google Chrome Sync if you have Chrome Sync enabled).
- **Filter Presets & Recent Paths**: Saved filter presets and recent download folder paths are stored strictly in local browser storage on your device.
- **Local Folder Access (Optional)**: If you choose the advanced Local Folder mode, folder permission handles are stored locally in your browser's IndexedDB and are only used to write files you explicitly choose to download.

## Third-Party Services & Analytics
This extension does not include analytics, advertising SDKs, telemetry, or third-party tracking services. Network requests occur only when downloading the media files you explicitly select from their original hosting websites.

## Data Retention and Deletion
You can clear recent paths, delete saved presets, or reset all settings at any time from the extension's Options page, or remove all stored data completely by uninstalling the extension.

## Changes to This Policy
If our data practices change in future versions, this policy will be updated with a revised effective date.

## Contact
For privacy questions or support, please contact: support@example.com
```

---

## Distribution & Packaging

**Visibility**: Public  
**Regions**: All regions  

### Packaging Command & Exclusion Rules
執行以下指令可由乾淨的 `dist/` 產出 Chrome Web Store 上架用 ZIP 壓縮檔（自動排除 `.git/`、`node_modules/`、`.env`、`*.map`、`tests/`、`e2e/`、`CHROMEWEBSTORE.md`、`DEVELOPMENT_PLAN.md`、`*.crx`、`*.pem` 與 `.DS_Store`）：

```bash
pnpm package
```

打包產物僅包含 Chrome 執行擴充功能所需的檔案：`manifest.json`、`icons/icon-{16,48,128}.png`、`background/service-worker.js`、`content/media-extractor.js`、`sidepanel/index.html`、`options/index.html` 與編譯後的 `assets/*.js` / `assets/*.css`。

---

## Developer Info

**Publisher Name** [REQUIRED]
*(請於上架前填入開發者／團隊名稱)*

**Contact Email** [REQUIRED]
*(請於上架前填入實際監控中的聯絡信箱)*

**Support URL / Email** [RECOMMENDED]
*(請填入 GitHub Issues 或支援信箱)*

**Homepage URL** [RECOMMENDED]
*(請填入專案首頁或文件網址)*

---

## Version History

| Version | Date | Changes | Status |
|---------|------|---------|--------|
| 0.1.0 | 2026-12-17 | Added optional multi-tab background waking for sleeping tabs with automatic re-sleep after scanning to preserve memory. | Draft |
| 0.1.0 | 2026-12-06 | Added MPEG-DASH (`.mpd`) streaming video detection, quality selection, and local MP4 remuxing alongside HLS (`.m3u8`) support. | Draft |
| 0.1.0 | 2026-12-03 | Initial release: single/multi-tab media scanner, multi-dimensional filter engine with presets, batch rename engine with live preview & manual override, per-batch subfolder override & local folder mode, concurrent download queue with progress/speed/ETA tracking, anti-hotlink tab-context retry fallback, and JSON settings import/export. | Draft |

---

## Review Notes

### Known Issues / Limitations
- System pages (`chrome://`, `chrome-extension://`, `about:`, `edge://`) and Chrome Web Store pages cannot be scanned due to browser security restrictions; the UI skips them safely with a clear notice.
- Non-DRM HLS (`.m3u8`) and MPEG-DASH (`.mpd`) VOD streams (MPEG-TS, fMP4, AES-128 encrypted HLS, and separate video/audio tracks) are detected automatically and remuxed locally in the browser into standard `.mp4` files. DRM-protected streams (`SAMPLE-AES` / `ContentProtection` / FairPlay / Widevine), live DASH streams, WebM-only DASH streams, and raw `blob:` sources without a detected manifest remain clearly flagged rather than failing silently.
- Standard download mode saves files relative to Chrome's configured Downloads folder per Chrome's download API sandbox rules; users needing arbitrary local folders can opt into the Local Folder mode.

### Pre-Submission Checklist
- [x] `manifest_version: 3` with zero MV2 APIs and zero remote code
- [x] Real PNG icons generated at exact 16×16, 48×48, and 128×128 dimensions
- [x] All unit tests (Vitest) and E2E tests (Playwright) passing
- [ ] Replace placeholder Publisher Name, Contact Email, and live Privacy Policy URL before submission
- [ ] Capture and upload 1280×800 store screenshots listed in Graphics & Assets
