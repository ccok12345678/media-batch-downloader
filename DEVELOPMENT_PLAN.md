# 媒體批次下載 Chrome Extension 開發計畫

> **文件版本**：v1.2  
> **目標平台**：Google Chrome（Manifest V3，建議最低版本 Chrome 116+ 以完整支援 Side Panel 與現代 Web API）  
> **核心定位**：支援單分頁與多分頁的圖片／影片探測、多維度篩選、批次命名、自訂下載路徑與即時進度追蹤的瀏覽器擴充功能。

---

## 1. 專案概述與核心需求

本擴充功能旨在提供流暢且高可控性的網頁媒體下載體驗，讓使用者能一次整理並下載一個或多個分頁中的圖片與影片，無須逐一另存。

### 核心功能對照表

| 需求編號 | 功能需求 | 規劃解法摘要 |
| :--- | :--- | :--- |
| **F1** | 同時下載當前分頁或多個已開啟分頁的內容 | 透過 `chrome.tabs.query` 列出可掃描分頁，按需以 `chrome.scripting.executeScript` 並行擷取各分頁媒體並彙整去重 |
| **F2** | 依檔案格式、來源網址、檔案名稱等方式篩選 | 內建多維度即時篩選引擎，支援格式多選、分頁來源、網域/URL、檔名關鍵字／正規表達式（Regex）與尺寸過濾 |
| **F3** | 設定預設下載位置，並支援單次下載指定位置 | 主力採用 `chrome.downloads` 相對子資料夾路徑（支援變數與單次覆寫）；進階模式規劃整合 File System Access API 支援任意本機目錄 |
| **F4** | 顯示下載進度 | 建立並發下載佇列，結合 `chrome.downloads.onChanged` 與輪詢 `chrome.downloads.search` 顯示單檔與總體進度、速度及控制操作 |
| **F5** | 下載時批次設定下載檔名 | 支援命名模板（流水號、原檔名、分頁標題、日期等）、尋找取代、即時預覽與非法字元自動清理 |

---

## 2. 技術棧與 Manifest V3 架構設計

### 2.1 推薦技術棧

- **核心語言**：TypeScript（嚴格模式，確保訊息協定與狀態結構一致）
- **建置工具**：Vite + `@vitejs/plugin-vue` + `unocss`（UnoCSS Vite Plugin）+ `@crxjs/vite-plugin`（或自訂多入口 Vite Build；全面預編譯 `.vue` SFC 與靜態輸出 CSS 以符合 MV3 CSP 規範）
- **UI 框架**：Vue 3（Composition API + `<script setup lang="ts">`）+ UnoCSS（可搭配 `presetUno` / `presetIcons`）+ Pinia（狀態管理）+ 虛擬捲動列表（`@tanstack/vue-virtual`，流暢渲染數百張以上縮圖）
- **測試框架**：Vitest（核心純邏輯與 Vue Composables／元件單元測試）+ Playwright（擴充功能端對端載入驗證）
- **UI 呈現型態**：**Side Panel（側邊欄）為主 + Options Page（獨立設定頁）**
  - *選型理由*：Popup 點擊外部即關閉且寬度受限，不適合瀏覽大量縮圖、調整篩選條件、檢視批次命名預覽與持續監看下載進度；Side Panel 可常駐於視窗側邊並跨分頁保留狀態。

### 2.2 系統元件架構

```mermaid
flowchart TD
    UI["Side Panel UI / Options Page<br/>分頁選擇、篩選器、批次命名、進度面板"]
    SW["Background Service Worker<br/>媒體掃描調度、下載佇列管理、檔名攔截"]
    CS["On-Demand Content Script<br/>DOM 媒體探測（圖片/影片/背景圖）"]
    API["Chrome APIs<br/>tabs / scripting / downloads / storage"]
    STORE[("chrome.storage<br/>sync / local / session")]

    UI <-->|"chrome.runtime.sendMessage / Port"| SW
    UI <-->|"讀寫設定與進度狀態"| STORE
    SW <-->|"chrome.scripting.executeScript"| CS
    SW <-->|"查詢分頁與建立/監控下載"| API
    SW <-->|"持久化佇列與狀態"| STORE
```

### 2.3 建議目錄結構

```text
downloader-extension/
├── public/
│   └── icons/
│       ├── icon-16.png            # 16×16 實體圖檔
│       ├── icon-48.png            # 48×48 實體圖檔
│       └── icon-128.png           # 128×128 實體圖檔
├── src/
│   ├── manifest.json              # Manifest V3 設定檔
│   ├── background/
│   │   ├── service-worker.ts      # 頂層事件監聽器註冊與路由
│   │   ├── tab-scanner.ts         # 多分頁腳本注入與結果彙整
│   │   ├── download-manager.ts    # 並發下載佇列與狀態機
│   │   └── filename-resolver.ts   # onDeterminingFilename 處理
│   ├── content/
│   │   └── media-extractor.ts     # 頁面圖片/影片 DOM 掃描腳本（按需注入）
│   ├── shared/
│   │   ├── types.ts               # 核心資料型別與訊息協定
│   │   ├── storage.ts             # chrome.storage 封裝層
│   │   ├── filter-engine.ts       # 多維度篩選純函式模組
│   │   ├── rename-engine.ts       # 模板解析、取代、路徑與檔名清理
│   │   └── url-utils.ts           # URL 標準化、副檔名與檔名推斷
│   ├── sidepanel/
│   │   ├── index.html
│   │   ├── main.ts
│   │   ├── App.vue
│   │   ├── stores/
│   │   │   ├── mediaStore.ts      # 掃描結果、篩選條件與選取狀態（Pinia）
│   │   │   └── downloadStore.ts   # 下載佇列與即時進度狀態（Pinia）
│   │   └── components/
│   │       ├── TabSelector.vue    # 當前分頁 / 多分頁選擇器
│   │       ├── FilterBar.vue      # 格式、網址、檔名篩選列
│   │       ├── MediaGrid.vue      # 虛擬捲動媒體預覽清單
│   │       ├── BatchConfigBar.vue # 單次下載路徑與批次命名設定
│   │       └── ProgressPanel.vue  # 總體與單檔下載進度面板
│   └── options/
│       ├── index.html
│       ├── main.ts
│       └── OptionsApp.vue         # 預設下載路徑、預設命名模板、並發數設定
├── tests/
│   ├── filter-engine.test.ts
│   ├── rename-engine.test.ts
│   └── download-manager.test.ts
├── DEVELOPMENT_PLAN.md
├── package.json
├── tsconfig.json
├── uno.config.ts
└── vite.config.ts
```

### 2.4 Manifest V3 權限規劃

```json
{
  "manifest_version": 3,
  "name": "Media Batch Downloader",
  "version": "0.1.0",
  "description": "從單一或多個分頁篩選、批次重新命名並下載圖片與影片。",
  "icons": {
    "16": "icons/icon-16.png",
    "48": "icons/icon-48.png",
    "128": "icons/icon-128.png"
  },
  "action": {
    "default_title": "開啟媒體批次下載器"
  },
  "side_panel": {
    "default_path": "sidepanel/index.html"
  },
  "options_page": "options/index.html",
  "background": {
    "service_worker": "background/service-worker.js",
    "type": "module"
  },
  "permissions": [
    "tabs",
    "scripting",
    "downloads",
    "storage",
    "sidePanel",
    "notifications"
  ],
  "host_permissions": [
    "<all_urls>"
  ]
}
```

#### 權限設計說明與注意事項

1. **為何需要 `tabs` 與 `host_permissions`（而非 `activeTab`）**：
   - `activeTab` 僅在使用者直接點擊工具列圖示時短暫授權單一分頁，**在 Side Panel 內點擊按鈕或同時掃描多個已開啟分頁時完全無效**。
   - 讀取 `tab.url` 與 `tab.title` 必須具備 `tabs` 權限，否則會靜默回傳 `undefined`。
   - 若未來考量減少 Chrome Web Store 審核阻力，亦可評估將 `<all_urls>` 改為 `optional_host_permissions`，於使用者觸發掃描時呼叫 `chrome.permissions.request()` 動態請求（注意須在使用者手勢的同步回合呼叫，前面不可有任何 `await`）。
2. **Side Panel 開啟觸發**：
   - 在 `service-worker.ts` 中設定 `chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })`（注意屬性名稱不可誤植為 `openPanelOnActionIconClick`）。
   - `action` 區塊不可同時設定 `default_popup`，否則會覆蓋側邊欄開啟行為；但必須保留 `"action": {}` 以正常使用 `chrome.action.setBadgeText`。

---

## 3. 核心功能詳細規格與技術實作方案

### 3.1 單分頁與多分頁媒體掃描（F1）

#### 分頁範圍模式
- **僅當前分頁（預設）**：自動偵測目前視窗的 active tab。
- **多選已開啟分頁**：列出目前視窗（可切換「所有視窗」）的已開啟分頁，顯示 Favicon、標題與網域，支援全選／反選／關鍵字過濾分頁。
- **自動排除不可注入頁面**：濾除 `chrome://`、`chrome-extension://`、`about:`、`edge://` 及 Chrome Web Store 網域，並在 UI 標示不可掃描原因。

#### 媒體探測範圍（`media-extractor.ts`）
採用 `chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: [...] })` 按需執行，並依以下來源擷取：
- **圖片來源**：
  - `<img>`：`currentSrc`、`src`、`srcset`（解析並優先選取最高解析度版本）、常見 Lazy-Load 屬性（`data-src`、`data-original`、`data-lazy-src`）
  - `<picture><source srcset>`
  - CSS `background-image: url(...)`（針對可見元素做批次掃描）
  - 指向圖片副檔名的超連結 `<a href>`
  - `<meta property="og:image">` / `twitter:image`
  - （選配）內嵌 `<svg>` 與 `<canvas>` 匯出開關
- **影片來源**：
  - `<video>` 的 `currentSrc`、`src`、`poster`（歸類為圖片）
  - `<video><source src type>`
  - 指向影片副檔名的超連結 `<a href>`（`.mp4`, `.webm`, `.mov`, `.m4v`, `.ogv`）

#### 去重與效能策略
- **效能保護**：在頁面 DOM 節點龐大時，以固定批次大小配合 `requestAnimationFrame`（與可用時的 `scheduler.yield()`）分批讀取樣式與屬性，避免阻塞網頁主執行緒。
- **跨分頁去重**：以標準化後的絕對 URL 作為去重鍵；若同一資源出現在多個分頁，保留一筆媒體項目並記錄所有關聯 `tabIds`，避免重複下載。
- **可選中繼資料補齊**：對缺少尺寸或檔案大小的項目，支援按需發起輕量 `HEAD` 請求補齊 `Content-Length` 與 `Content-Type`（受並發與逾時控制）。

#### 技術邊界與防盜鏈處理
- **MVP 範圍**：完整支援直連 HTTP(S) 圖片與影片 URL、`data:` URL（圖片）。
- **受限情境透明提示**：對於 `blob:`（MediaSource / MSE 串流）、HLS（`.m3u8`）、DASH（`.mpd`）或 DRM 加密串流，於介面標示為「串流／受保護媒體，暫不支援直接下載」（保留 Phase 5 評估無 DRM 之 HLS 支援，並嚴格遵守 Chrome Web Store 政策）。
- **防盜鏈（Referer / Cookie）Fallback**：`chrome.downloads.download()` 預設會攜帶 Cookie；若目標主機嚴格校驗 `Referer` 導致下載失敗，可於進階重試機制中透過原分頁 Content Script 使用 `fetch(url, { credentials: 'include' })` 取得 Blob 後轉交下載。

---

### 3.2 多維度篩選引擎（F2）

所有篩選條件採 **AND 交集**（同一維度內多選採 **OR 聯集**），並以純函式實作於 `filter-engine.ts`，支援即時響應（輸入防抖 150ms）：

| 篩選維度 | 支援條件與互動方式 |
| :--- | :--- |
| **媒體類型** | 全部 / 僅圖片 / 僅影片 |
| **檔案格式** | 動態統計已掃描結果的副檔名並生成可複選標籤（如 `jpg`, `png`, `webp`, `gif`, `avif`, `svg`, `mp4`, `webm`, `mov`, `unknown`） |
| **來源分頁** | 依分頁清單勾選要納入顯示的分頁 |
| **來源網址（URL）** | 包含關鍵字、排除關鍵字、網域快速篩選、切換「正規表達式（Regex）」模式（非法 Regex 顯示即時錯誤提示而不崩潰） |
| **檔案名稱** | 包含關鍵字、排除關鍵字、切換「正規表達式（Regex）」模式、大小寫敏感開關 |
| **尺寸／大小（加值）** | 最小寬度／高度門檻（例如預設可一鍵勾選「過濾小於 100×100px 的圖示與追蹤像素」）、檔案大小區間（若已取得） |

- **篩選預設集（Filter Presets）**：使用者可將常用篩選條件儲存為命名預設（例如「高解析度圖片」、「僅 MP4 影片」），存於 `chrome.storage.local` 供一鍵套用。

---

### 3.3 下載位置管理（F3）

#### Chrome 瀏覽器沙箱限制說明
Chrome Extension 的 `chrome.downloads.download({ url, filename })` 出於安全規範：
- `filename` **必須是相對於 Chrome 預設下載資料夾的相對路徑**（例如 `MediaBatch/2026-12-03/photo_001.jpg`）。
- 不允許絕對路徑（如 `/Users/...` 或 `C:\...`），亦不允許包含 `..` 進行路徑穿越。

#### 雙階段路徑方案設計

1. **主力方案（Phase 1~4，穩定無打擾）：`chrome.downloads` 相對子資料夾路徑**
   - **全域預設下載位置**：於 Options Page / 設定區設定預設相對子資料夾（例如 `MediaDownloader/{date}`，留空則直接存入瀏覽器預設下載資料夾）。
   - **單次下載指定位置**：在批次下載前的確認列提供「本次下載子資料夾」輸入框，預設帶入全域設定，使用者可於該次下載直接修改或從「最近使用路徑」下拉快選，**不影響全域預設值**。
   - **路徑變數支援**：子資料夾路徑亦支援動態變數，如 `{date}`、`{domain}`、`{tabTitle}`、`{type}`（自動依圖片/影片分資料夾）。
   - **單檔另存開關**：針對單一檔案快速下載提供「詢問儲存位置（`saveAs: true`）」選項（批次下載時預設關閉，避免連續彈出系統存檔視窗）。

2. **進階方案（Phase 5 選配）：File System Access API 任意本機資料夾**
   - 透過 Side Panel 呼叫 `window.showDirectoryPicker({ mode: 'readwrite' })` 讓使用者挑選電腦中**任意絕對位置**的資料夾。
   - 將 `FileSystemDirectoryHandle` 儲存於擴充功能的 IndexedDB 中，作為進階模式的預設或單次下載目錄（使用前透過 `queryPermission` / `requestPermission` 確認授權）。
   - *取捨說明*：此模式需由擴充功能透過 `fetch()` 串流寫入檔案，無法顯示於 Chrome 原生下載管理員，且進度需自行以 `ReadableStream` 計算；因此定位為進階切換選項，與標準 `chrome.downloads` 模式並存。

---

### 3.4 批次檔名設定（F5）

#### 命名規則引擎（`rename-engine.ts`）
提供「保持原檔名」與「批次規則命名」兩種模式，並於下載前顯示 **即時對照預覽表（原檔名 → 目標路徑與新檔名）**：

- **模板變數（Tokens）**：
  - `{name}`：原始檔名（不含副檔名；若無法從 URL 解析則回退為 `media`）
  - `{ext}`：副檔名（小寫，不含點號）
  - `{index}` / `{index:03d}`：批次流水號（可設定起始值如 `1`、步進值、補零位數如 `3` → `001`）
  - `{tabTitle}`：來源分頁標題
  - `{domain}`：來源網域（如 `example.com`）
  - `{date}`：`YYYY-MM-DD`
  - `{time}`：`HHmmss`
  - `{width}` / `{height}`：解析度（未知時回退為 `0` 或自動省略）
  - `{type}`：`image` 或 `video`
- **批次加工操作**：
  - 尋找與取代（支援一般文字與 Regex）
  - 統一加上前綴／後綴
  - 大小寫轉換（不變 / 全小寫 / 全大寫）
- **單項手動微調**：允許使用者在預覽列表中直接編輯特定一筆檔案的輸出檔名。

#### 檔名清理、副檔名推斷與衝突策略
- **跨平台非法字元清理**：自動替換 Windows / macOS / Linux 禁用字元（`[<>:"/\\|?*\x00-\x1F]` → `_`）、去除頭尾空白與尾端句點、避開 Windows 保留字（`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`）、截斷過長檔名（單段上限建議 120 字元以保留路徑餘裕）。
- **動態副檔名補齊**：若來源 URL 缺少副檔名（例如動態圖片 API `/image?id=123`），在 Service Worker 監聽 `chrome.downloads.onDeterminingFilename`，利用回應的 `downloadItem.mime` 反查正確副檔名並呼叫 `suggest({ filename, conflictAction })`。
- **批次內防撞名**：先在預覽階段檢查同一批次內是否產生相同目標路徑，若有重複自動追加 `_1`, `_2` 提示。
- **本機檔案衝突策略**：於設定與本次下載提供選擇：`uniquify`（自動編號，預設）、`overwrite`（覆蓋）、`prompt`（詢問）。

---

### 3.5 下載佇列與即時進度顯示（F4）

#### 下載佇列管理（`download-manager.ts`）
- **並發控制（Concurrency Control）**：可設定同時下載上限（預設 `3`，範圍 `1~10`），避免一次建立數十個連線造成瀏覽器卡頓或觸發網站限流（HTTP 429）。
- **任務狀態機**：`queued` → `downloading` → `paused` / `completed` / `failed` / `cancelled`
- **操作控制**：
  - 整體控制：全部暫停、全部繼續、全部取消、一鍵重試所有失敗項目、清除已完成紀錄
  - 單檔控制：暫停（`chrome.downloads.pause`）、繼續（`chrome.downloads.resume`）、取消（`chrome.downloads.cancel`）、重試（重新排入佇列）、於檔案總管顯示（`chrome.downloads.show`）

#### 進度追蹤與 Service Worker 休眠應對
- **即時進度來源**：
  1. Service Worker 頂層監聽 `chrome.downloads.onChanged`，即時捕捉 `state`、`paused`、`error`、`filename` 變更並同步至 `chrome.storage.session`。
  2. 當 Side Panel 開啟且有進行中任務時，每 `500ms` 透過 `chrome.downloads.search({ state: 'in_progress' })` 讀取 `bytesReceived` 與 `totalBytes`，計算：
     - 單檔進度百分比（若 `totalBytes <= 0` 則顯示不確定進度條與已下載位元組）
     - 瞬時／平滑下載速度（KB/s 或 MB/s）與預估剩餘時間（ETA）
     - 批次總體進度（已完成件數 / 總件數、失敗件數、總進度條）
- **背景續行與回饋**：
  - 所有下載佇列與 `downloadId -> taskId` 對照表皆寫入 `chrome.storage.session`（重要歷史紀錄寫入 `chrome.storage.local`），**絕不依賴 Service Worker 全域變數**，確保 SW 閒置 30 秒休眠後重啟仍能正確推進佇列。
  - 利用 `chrome.action.setBadgeText` 在擴充功能圖示上顯示剩餘下載數；全批次完成或有失敗時發送 `chrome.notifications.create` 桌面通知（使用真實 `icons/icon-128.png` 檔案）。

---

## 4. 資料結構與儲存層設計

### 4.1 儲存層分工

| 儲存區域 | 存放資料 | 生命週期與理由 |
| :--- | :--- | :--- |
| `chrome.storage.sync` | 輕量使用者偏好：預設子資料夾、預設命名模板、並發上限、衝突策略 | 跨裝置同步，體積遠低於 100KB 上限 |
| `chrome.storage.local` | 篩選預設集（Filter Presets）、最近使用路徑歷史、近期下載歷史紀錄 | 本機持久保存，容量 10MB 充裕 |
| `chrome.storage.session` | 目前掃描結果快取、進行中的下載佇列、`downloadId` 對應表與批次任務狀態 | 跨越 Service Worker 重啟不遺失，瀏覽器關閉自動清理 |

### 4.2 核心 TypeScript 型別定義

```ts
export type MediaType = 'image' | 'video';

export interface MediaItem {
  id: string;                  // URL hash 或唯一識別碼
  url: string;                 // 標準化後的下載來源 URL
  type: MediaType;
  ext: string;                 // 小寫副檔名，如 'jpg' | 'mp4' | ''
  mimeType?: string;
  originalFilename: string;    // 不含副檔名的原始檔名
  width?: number;
  height?: number;
  fileSize?: number;           // bytes（若已取得）
  sourceTabIds: number[];      // 出現此資源的分頁 ID 清單
  primaryTabTitle: string;
  primaryTabUrl: string;
  domain: string;
  previewUrl?: string;         // 縮圖預覽來源（影片可優先用 poster）
}

export interface FilterConfig {
  mediaTypes: MediaType[];     // ['image', 'video']
  extensions: string[];        // 空陣列代表不限
  tabIds: number[];            // 空陣列代表已掃描之全部分頁
  urlInclude: string;
  urlExclude: string;
  urlUseRegex: boolean;
  filenameInclude: string;
  filenameExclude: string;
  filenameUseRegex: boolean;
  minWidth?: number;
  minHeight?: number;
}

export interface RenameConfig {
  enabled: boolean;
  template: string;            // 例如 "{tabTitle}_{index:03d}"
  startIndex: number;          // 預設 1
  padLength: number;           // 預設 3
  findText: string;
  replaceText: string;
  useRegex: boolean;
  caseTransform: 'none' | 'lower' | 'upper';
}

export interface DownloadLocationConfig {
  subdir: string;              // 相對子資料夾路徑，支援變數
  conflictAction: 'uniquify' | 'overwrite' | 'prompt';
}

export type TaskStatus =
  | 'queued'
  | 'downloading'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface DownloadTask {
  taskId: string;
  batchId: string;
  mediaId: string;
  url: string;
  targetRelativePath: string;  // 經清理後的完整相對路徑，如 "sub/img_001.jpg"
  conflictAction: 'uniquify' | 'overwrite' | 'prompt';
  chromeDownloadId?: number;
  status: TaskStatus;
  bytesReceived: number;
  totalBytes: number;
  error?: string;
  createdAt: number;
  completedAt?: number;
}
```

### 4.3 訊息通訊協定（Message Protocol）

統一採用 `type` + `payload` 結構並以 `async/await` 搭配 IIFE + `return true` 處理非同步回應：

| Message Type | 方向 | 說明 |
| :--- | :--- | :--- |
| `LIST_SCANNABLE_TABS` | Side Panel → SW | 取得目前視窗／全部視窗可掃描分頁清單 |
| `SCAN_TABS` | Side Panel → SW | 指定 `tabIds` 執行媒體掃描並回傳去重後 `MediaItem[]` |
| `START_BATCH_DOWNLOAD` | Side Panel → SW | 送出選取項目、本次目標路徑與計算完成之檔名清單建立批次佇列 |
| `CONTROL_DOWNLOAD` | Side Panel → SW | 針對單筆或整批執行 `pause` / `resume` / `cancel` / `retry` |
| `GET_QUEUE_STATE` | Side Panel → SW | 初始化或重開面板時拉取最新下載佇列狀態 |
| `DOWNLOAD_STATE_UPDATED` | SW → Side Panel | （或透過 `chrome.storage.onChanged` 訂閱）即時更新 UI 進度與狀態 |

---

## 5. UI / UX 畫面規劃

### Side Panel 雙主分頁佈局

1. **分頁一：探索與篩選（Scan & Select）**
   - **頂部掃描列**：快速切換「當前分頁」／「自訂多分頁（彈出多選清單）」與「重新掃描」按鈕。
   - **可收合篩選面板**：
     - 媒體類型切換（全部 / 圖片 / 影片）
     - 格式多選晶片（Chips，附帶各格式數量統計）
     - 檔名與來源網址搜尋框（附 Regex 切換按鈕與排除條件展開）
     - 尺寸過濾快捷鍵（如「隱藏小圖 < 100px」）與預設集選單
   - **媒體預覽區**：
     - 支援格狀檢視（縮圖 + 格式標籤 + 解析度角標）與列表檢視（完整檔名、來源網域、尺寸）切換
     - 支援全選篩選結果、取消全選、Shift 範圍連選
   - **底部批次下載操作列（固定置底）**：
     - 顯示「已選取 N 個項目」
     - 快速設定折疊區：**本次下載子資料夾**（預設帶入全域設定 + 最近路徑下拉）與**批次命名設定**（模板輸入、快捷變數按鈕、展開即時對照預覽視窗）
     - 主動作按鈕：「開始下載（N）」

2. **分頁二：下載進度（Downloads）**
   - **總體進度卡片**：進度條、已完成 / 進行中 / 失敗統計、總速度，以及「全部暫停」「全部繼續」「重試失敗」按鈕。
   - **任務清單**：依狀態篩選（全部 / 進行中 / 失敗 / 已完成），每筆顯示目標檔名、相對路徑、單檔進度條、已下載大小與單檔控制按鈕（暫停／繼續／重試／在資料夾中顯示）。

3. **獨立設定頁（Options Page）**
   - 預設下載子資料夾設定與預設衝突處理策略
   - 預設批次命名模板與起始編號設定
   - 同時下載並發上限（Concurrency）
   - 掃描偏好（是否掃描 CSS 背景圖、SVG、預設最小尺寸過濾）
   - 篩選預設集管理與設定匯入／匯出（JSON）

---

## 6. Manifest V3 關鍵開發規範與避坑清單

- [ ] **全專案採用 Manifest V3**：使用 `background.service_worker`、`chrome.action`、`chrome.scripting.executeScript`，絕不使用任何 MV2 API。
- [ ] **Service Worker 零記憶體依賴**：佇列、計數、`downloadId` 映射全數持久化至 `chrome.storage.session` / `chrome.storage.local`；計時任務改用 `chrome.alarms`。
- [ ] **事件監聽器同步頂層註冊**：`onInstalled`、`onMessage`、`downloads.onChanged`、`downloads.onDeterminingFilename` 必須在 `service-worker.ts` 頂層同步註冊，確保 SW 喚醒時不錯過事件。
- [ ] **統一使用 `async/await`**：全面避免 `.then()` 鏈式呼叫；所有非同步操作皆包含完整 `try/catch` 錯誤處理與使用者友善提示。
- [ ] **`onMessage` 非同步通道保護**：使用 async IIFE 處理回應時必定於同步階段 `return true`。
- [ ] **嚴格遵守 Extension CSP（Vue 3 預編譯模式）**：使用 Vite 預編譯 SFC（runtime-only build），切勿引入含 `new Function()` 的 runtime template compiler；HTML 中亦不可有任何 inline `<script>` 與 inline 事件屬性（如 `onclick`）。
- [ ] **實體圖檔驗證**：`manifest.json` 與 `chrome.notifications` 所引用的 `16/48/128px` PNG 圖示必須為真實存在且尺寸相符的檔案。
- [ ] **不阻塞頁面主執行緒**：Content Script 掃描大型 DOM 時使用批次與 `requestAnimationFrame` 讓出主執行緒；Side Panel 呈現大量媒體項目時啟用虛擬捲動與 `loading="lazy"`。

---

## 7. 分階段開發里程碑（Roadmap）

### Phase 1：專案骨架與單分頁最小可行版本（MVP）
- 初始化 Vue 3 + TypeScript + Vite（`@vitejs/plugin-vue`、UnoCSS、Pinia）MV3 建置環境與實體圖檔（16/48/128px）
- 完成 `manifest.json`、Side Panel 開啟設定（`setPanelBehavior`）與基本 UI 殼層
- 實作 `media-extractor.ts`（擷取 `<img>` 與 `<video>` 基本來源）
- 打通 Side Panel → Service Worker → `chrome.downloads.download` 單檔下載流程
- **階段驗收**：點擊工具列開啟側邊欄，可掃描當前分頁圖片與影片並成功下載。

### Phase 2：多分頁擷取與多維度篩選引擎
- 實作分頁清單查詢、不可注入頁面過濾與多選分頁並行掃描、跨分頁去重
- 強化 `media-extractor.ts`（支援 `srcset` 最高畫質、lazy-load 屬性、CSS `background-image`、跨框架 `allFrames`）
- 實作 `filter-engine.ts`（格式、分頁來源、URL、檔名關鍵字／Regex、尺寸過濾）與單元測試
- 導入虛擬捲動媒體預覽網格與列表檢視切換
- **階段驗收**：同時勾選 5 個分頁掃描不卡頓，可透過格式 + 網域 + 檔名 Regex 精準篩選並多選。

### Phase 3：批次檔名設定與下載位置管理
- 實作 `rename-engine.ts`（模板變數解析、流水號補零、尋找取代、非法字元清理、批次內防撞名）與完整單元測試
- 實作即時對照預覽 UI 與單筆檔名微調功能
- 完成 Options Page 全域預設子資料夾設定，以及 Side Panel 單次下載覆寫子資料夾與歷史紀錄功能
- 實作 `chrome.downloads.onDeterminingFilename` 動態副檔名補齊與衝突策略套用
- **階段驗收**：可設定全域預設位置、單次覆寫不同子資料夾，並批次套用模板命名且正確處理非法字元與無副檔名 URL。

### Phase 4：並發下載佇列、進度監控與狀態持久化
- 實作 `download-manager.ts` 並發佇列排程，所有狀態持久化於 `chrome.storage.session`
- 整合 `chrome.downloads.onChanged` 與輪詢 `chrome.downloads.search` 計算單檔／總體進度、速度與 ETA
- 完成 `ProgressPanel.vue` UI（總體進度、單檔進度條、暫停／繼續／取消／重試／開啟資料夾）
- 實作工具列 Badge 剩餘數提示與完成桌面通知
- **階段驗收**：批次下載 50+ 檔案時依並發上限依序執行，中途關閉側邊欄或 SW 休眠後重啟仍能完整追蹤進度並支援失敗重試。

### Phase 5：進階能力、品質強化與上架準備
- 評估並實作進階功能（依需求優先順序）：
  - File System Access API「指定任意本機資料夾」進階下載模式
  - 篩選預設集（Filter Presets）儲存與設定匯入／匯出
  - 防盜鏈失敗時改由頁面環境 `fetch` 轉 Blob 的重試 Fallback
  - （選配）非 DRM 串流媒體探測研究
- 完成跨網站相容性測試、Playwright 整合測試與效能調校
- 撰寫 `CHROMEWEBSTORE.md`（商店簡介、逐項權限合理性說明、隱私權政策、1280×800 截圖與打包排除設定）

---

## 8. 測試與驗收計畫

### 8.1 單元測試重點（Vitest）
- `rename-engine.test.ts`：各類模板變數展開、流水號補零、Regex 取代、跨平台非法字元與 Windows 保留字處理、過長檔名截斷、批次重複名稱去重。
- `filter-engine.test.ts`：多條件交集與同條件聯集、非法 Regex 防護、大小寫開關、尺寸過濾邊界值。
- `url-utils.test.ts`：相對路徑轉絕對路徑、`srcset` 最大寬度挑選、附帶 query string 的副檔名提取、重複 URL 正規化。

### 8.2 手動與 E2E 整合測試矩陣

| 測試情境 | 驗證重點 |
| :--- | :--- |
| **多分頁混合掃描** | 同時開啟一般網頁、圖片牆、含 `chrome://` 系統頁，確認系統頁安全跳過且其餘分頁正確去重 |
| **大量資源壓力測試** | 單頁 500+ 張圖片時，頁面捲動與 Side Panel 篩選、勾選、命名預覽均保持流暢 |
| **特殊檔名與無副檔名** | 分頁標題含 `/:*?"<>|` 等字元，以及無副檔名圖片 API，確認下載不報錯且正確補齊副檔名 |
| **預設路徑 vs 單次覆寫** | 修改單次子資料夾後執行下載，驗證檔案落在指定子資料夾，且下次開啟仍維持全域預設值 |
| **Service Worker 休眠恢復** | 於 `chrome://extensions` 手動停止 Service Worker 後，確認下載佇列與進度追蹤無縫恢復 |
| **網路中斷與重試** | 模擬離線導致下載失敗，恢復連線後點擊重試可成功續傳或重新下載 |

---

## 9. 風險評估與應對策略

| 風險項目 | 影響說明 | 應對策略 |
| :--- | :--- | :--- |
| **Chrome 下載路徑沙箱限制** | `chrome.downloads` 無法直接寫入下載目錄以外的絕對路徑 | MVP 清楚說明「相對於 Chrome 下載目錄的子資料夾」體驗，並於 Phase 5 提供 File System Access API 進階模式作為補充 |
| **動態載入 / 串流影片（MSE/HLS/DRM）** | 部分影音網站無直連 `.mp4` URL，直接下載會失敗 | 掃描階段主動辨識 `blob:` 與串流清單並於 UI 明確標註限制，不對使用者造成無聲失敗 |
| **圖片／影片防盜鏈（403 Forbidden）** | 部分 CDN 檢查 `Referer` 導致直接下載失敗 | 偵測下載失敗狀態並提供「透過分頁環境重試」Fallback 機制 |
| **大批量下載遭伺服器限流（429）** | 同時送出過多請求導致部分檔案失敗 | 預設並發上限為 3，並提供並發數調整與批次失敗重試 |
| **Chrome Web Store 寬鬆權限審核** | `<all_urls>` 容易觸發人工審核與延長上架時間 | 於 `CHROMEWEBSTORE.md` 撰寫具體明確的權限用途說明，並嚴格確保零資料回傳外部伺服器；必要時改為 `optional_host_permissions` |
