# Media Batch Downloader

一款基於 **Chrome Manifest V3** 與 **Side Panel** 的網頁媒體批次下載擴充功能，支援從單一或多個已開啟分頁探測圖片與影片，提供多維度即時篩選、模板批次重新命名、自訂下載子資料夾與並發下載進度追蹤。

> **建議環境**：Google Chrome 116+（完整支援 Side Panel 與現代 Web API）

---

## 核心功能

### 1. 單分頁與多分頁媒體掃描
- **彈性分頁範圍**：支援僅掃描目前作用中分頁，或列出目前視窗／所有視窗的分頁進行多選、全選、反選與關鍵字篩選。
- **全面媒體探測**：按需透過 `chrome.scripting.executeScript`（含 `allFrames`）擷取 `<img>`（含 `srcset` 最高解析度與常見 Lazy-Load 屬性）、`<picture>`、CSS `background-image`、`<video>` / `<source>` / `poster`、指向媒體的 `<a href>` 及 Open Graph 圖片。
- **跨分頁去重與安全過濾**：自動標準化 URL 並合併重複資源，安全跳過 `chrome://`、`chrome-extension://`、`about:`、`edge://` 及 Chrome Web Store 等系統受保護頁面；自動偵測網頁播放的 HLS（`.m3u8`）與 MPEG-DASH（`.mpd`）串流並支援畫質選擇與本機無損合併為 MP4，並明確標示 DRM 加密或未偵測到清單的 `blob:` 受限串流。

### 2. 多維度即時篩選
- **條件組合**：支援媒體類型（圖片／影片）、動態副檔名標籤、來源分頁、來源網址／網域、檔案名稱（包含／排除／Regex／大小寫敏感）與最小寬高尺寸過濾。
- **篩選預設集（Filter Presets）**：可將常用篩選條件儲存為預設集並一鍵套用。
- **高效能預覽**：採用虛擬捲動（`@tanstack/vue-virtual`）流暢瀏覽數百張以上縮圖，支援格狀／列表檢視切換、全選與 `Shift` 範圍連選。

### 3. 批次重新命名與即時預覽
- **命名模板變數**：

| 變數 | 說明 | 範例 |
| :--- | :--- | :--- |
| `{name}` | 原始檔名（不含副檔名） | `photo` |
| `{ext}` | 小寫副檔名（不含點號） | `jpg` |
| `{index}` / `{index:03d}` | 批次流水號（支援起始值與補零） | `001` |
| `{tabTitle}` | 來源分頁標題 | `Gallery` |
| `{domain}` | 來源網域 | `example.com` |
| `{date}` | 當天日期（`YYYY-MM-DD`） | `2026-12-03` |
| `{time}` | 當前時間（`HHmmss`） | `153000` |
| `{width}` / `{height}` | 媒體解析度寬／高 | `1920` / `1080` |
| `{type}` | 媒體類型（`image` / `video`） | `image` |

- **進階轉換與安全處理**：支援尋找取代（含 Regex）、前綴／後綴、大小寫轉換、單筆手動覆寫，並自動清理跨平台非法字元與 Windows 保留字、防止批次內撞名，以及透過 `chrome.downloads.onDeterminingFilename` 依 MIME 補齊缺少的副檔名。

### 4. 彈性下載位置
- **標準模式（`chrome.downloads`）**：支援在設定頁配置全域預設相對子資料夾（可使用 `{date}`、`{domain}`、`{tabTitle}`、`{type}` 變數），亦可於單次批次下載前覆寫或從最近使用路徑快選，不影響全域預設；衝突處理提供 `uniquify`、`overwrite`、`prompt`。
- **進階本機資料夾模式（File System Access API）**：可指定電腦中任意本機目錄並直接寫入檔案。

### 5. 並發下載佇列與即時進度
- **可控並發與完整操作**：支援調整同時下載數（`1–10`），即時計算總體與單檔進度、下載速度與預估剩餘時間（ETA）；支援全部／單檔暫停、繼續、取消、失敗重試、防盜鏈分頁環境重試以及在資料夾中顯示。
- **Service Worker 休眠恢復**：下載佇列狀態持久化於 `chrome.storage.session`，搭配工具列 Badge 剩餘數提示與批次完成桌面通知。

---

## 快速開始

### 環境需求
- Node.js 20+
- pnpm

### 安裝與建置

```bash
# 安裝相依套件
pnpm install

# 建置擴充功能至 dist/
pnpm build
```

開發期間可使用監看模式自動重新建置：

```bash
pnpm dev
```

### 載入至 Chrome
1. 開啟 Chrome 並前往 `chrome://extensions`。
2. 開啟右上角的「**開發人員模式**（Developer mode）」。
3. 點擊「**載入未封裝項目**（Load unpacked）」，選擇專案根目錄下的 `dist/` 資料夾。
4. 點擊瀏覽器工具列的 **Media Batch Downloader** 圖示即可開啟側邊欄開始使用。

---

## 使用流程

1. 點擊工具列圖示開啟 Side Panel。
2. 選擇「當前分頁」或切換至「多分頁」勾選目標分頁後點擊「掃描」。
3. 透過媒體類型、副檔名、關鍵字／Regex 或尺寸過濾並勾選欲下載的項目。
4. 在底部展開「路徑與命名」調整本次子資料夾與命名模板，檢視即時對照預覽後點擊「開始下載」。
5. 切換至「進度」分頁檢視即時速度與狀態，並可隨時暫停、繼續、重試或開啟檔案所在資料夾。
6. 點擊設定圖示可開啟 Options Page 管理全域預設值、並發數、篩選預設集與 JSON 設定匯入／匯出。

---

## 常用指令

| 指令 | 說明 |
| :--- | :--- |
| `pnpm dev` | 以監看模式建置至 `dist/` |
| `pnpm build` | 正式建置擴充功能至 `dist/` |
| `pnpm typecheck` | 執行 `vue-tsc` TypeScript 型別檢查 |
| `pnpm test` | 執行 Vitest 單元測試 |
| `pnpm test:watch` | 以監看模式執行 Vitest 單元測試 |
| `pnpm test:e2e` | 執行 Playwright E2E 測試 |
| `pnpm icons` | 重新產生 16×16 / 48×48 / 128×128 PNG 圖示 |
| `pnpm package` | 建置並打包 Chrome Web Store 上架用 ZIP 壓縮檔 |

---

## 技術棧

- **核心框架**：Vue 3（Composition API + `<script setup>`）、TypeScript、Pinia
- **樣式與 UI**：UnoCSS（`presetUno` + `presetIcons` + Lucide Icons）、`@tanstack/vue-virtual`
- **建置工具**：Vite
- **測試工具**：Vitest、Playwright
- **擴充架構**：Chrome Extension Manifest V3（Service Worker + Side Panel + Options Page + On-Demand Content Script）

---

## 專案結構

```text
downloader-extension/
├── public/
│   └── icons/                     # 16 / 48 / 128px 實體圖檔
├── scripts/
│   ├── generate-icons.mjs         # 圖示產生腳本
│   └── package-extension.mjs      # Chrome Web Store ZIP 打包腳本
├── src/
│   ├── manifest.json              # Manifest V3 設定檔
│   ├── background/
│   │   ├── service-worker.ts      # 頂層事件監聽與訊息路由
│   │   ├── hls-sniffer.ts         # HLS (.m3u8) / DASH (.mpd) 網路嗅探與 Referer 規則
│   │   ├── tab-scanner.ts         # 多分頁腳本注入、結果彙整與防盜鏈重試
│   │   ├── download-manager.ts    # 並發下載佇列與狀態管理
│   │   └── filename-resolver.ts   # onDeterminingFilename 副檔名補齊與衝突策略
│   ├── content/
│   │   └── media-extractor.ts     # 按需注入的頁面圖片／影片 DOM 掃描腳本
│   ├── shared/
│   │   ├── types.ts               # 核心資料型別與訊息協定
│   │   ├── storage.ts             # chrome.storage (sync / local / session) 封裝
│   │   ├── filter-engine.ts       # 多維度篩選純函式引擎
│   │   ├── rename-engine.ts       # 模板解析、取代、檔名清理與防撞名引擎
│   │   ├── url-utils.ts           # URL 標準化、srcset 解析與副檔名推斷
│   │   ├── fs-access.ts           # File System Access API 與 OPFS 暫存封裝
│   │   ├── settings-io.ts         # 設定檔 JSON 匯入／匯出驗證
│   │   ├── hls/                   # HLS 解析、TS/fMP4 解封裝與串流式 MP4 封裝引擎
│   │   └── dash/                  # MPEG-DASH (.mpd) 解析、sidx 讀取與下載整合
│   ├── sidepanel/
│   │   ├── App.vue                # 側邊欄主介面
│   │   ├── stores/                # Pinia 狀態管理（mediaStore / downloadStore）
│   │   └── components/            # TabSelector / FilterBar / MediaGrid / BatchConfigBar / ProgressPanel
│   └── options/
│       └── OptionsApp.vue         # 獨立設定頁
├── tests/                         # Vitest 單元測試
├── e2e/                           # Playwright 端對端測試
└── CHROMEWEBSTORE.md              # Chrome Web Store 上架清單與隱私權政策草稿
```

---

## 權限說明與隱私

本擴充功能所有掃描、篩選與下載邏輯均於使用者本機執行，**不收集、不記錄，亦不回傳任何個人資料或瀏覽紀錄至外部伺服器**。

| 權限 | 用途說明 |
| :--- | :--- |
| `tabs` | 列出可掃描的已開啟分頁資訊，並提供 `{tabTitle}` 與 `{domain}` 命名變數 |
| `scripting` | 在使用者點擊掃描或重試時，按需注入媒體擷取腳本至指定分頁 |
| `downloads` | 建立批次下載、套用子資料夾與檔名規則、追蹤進度並支援暫停／繼續／取消 |
| `storage` | 透過 `sync` / `local` / `session` 保存偏好設定、篩選預設集與下載佇列狀態 |
| `sidePanel` | 點擊工具列圖示時開啟常駐側邊欄操作介面 |
| `notifications` | 於批次下載完成或失敗時顯示可選的桌面通知 |
| `webRequest` | 以唯讀觀察模式嗅探分頁播放的 HLS（`.m3u8`）與 MPEG-DASH（`.mpd`）串流清單 |
| `declarativeNetRequest` | 僅針對擴充功能自身發起的串流分片下載請求附加來源頁 `Referer` / `Origin`，避免防盜鏈導致下載失敗 |
| `<all_urls>` | 支援於任意使用者造訪的網站與多個已開啟分頁中按需掃描媒體資源 |

---

## 已知限制

- 受瀏覽器安全政策限制，無法掃描 `chrome://`、`chrome-extension://`、`about:`、`edge://` 及 Chrome Web Store 頁面。
- 支援無 DRM 保護之 HLS（`.m3u8`，含 MPEG-TS / fMP4 / AES-128）與 MPEG-DASH（`.mpd`，含 fMP4 `SegmentTemplate` / `SegmentList` / `SegmentBase + sidx` 輸出 MP4，以及 WebM `VP8` / `VP9` / `AV1` + `Opus` / `Vorbis` 含 `SegmentBase + Cues` 輸出 WebM，均支援音視訊分離合併）；DRM 加密串流、即時直播串流以及未偵測到清單的 `blob:` 來源無法下載，介面會明確提示。
- 標準下載模式受 Chrome `downloads` API 沙箱規範，僅支援寫入瀏覽器預設下載目錄下的相對子資料夾；如需儲存至電腦任意位置，請切換至進階本機資料夾模式。
