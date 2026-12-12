# Readit 隨手滑：Claude 工作筆記

本檔記錄 Claude 審閱 [`反重力.md`](./反重力.md)（Antigravity 的系統體檢建議）後的判斷、背後理由與建議的實作順序。之後改 `worker.js` 或 `index.html` 前先讀這裡。

- 審閱日期：2026-12-12
- 對照版本：`worker.js` v20（1,086 行）、`index.html`（6,206 行）
- 反重力.md 引用的行號已逐一對照，大致正確，對問題的觀察可信；以下只記錄**需要修正或補充**的判斷。

---

## 專案速覽

- 前端：單檔 `index.html`，狀態全存 `localStorage`，Tailwind Play CDN。
- 後端：Cloudflare Worker `reddit-bilingual-api.s111303042.workers.dev`，目前只靠 Dashboard 手動部署；本機 `worker.js` 是從線上拉回的備份。
- Bindings：`AI`（Workers AI）、`GEMINI_API_KEY`（secret）。沒有 KV / D1 / R2 / Cron。
- `D:\readit` 目前**不是** git 儲存庫。

---

## 判斷與理由

### 1. 快取類 P0 建在一個可能不成立的前提上（最重要）
- **判斷**：反重力.md 的 #2（`/feed` 快取）與 #3（`/tts` 快取）都依賴 `caches.default`。Cloudflare 文件寫明 `*.workers.dev` 上的 Cache API 操作不會產生快取效果，而本 Worker 正好部署在 workers.dev。
- **理由**：這件事在反重力.md 裡只是確認清單第 3 點的附註，但它其實是先決條件；不先處理，兩個 P0 部署上去等於沒做。`fetch` 的 `cf: { cacheTtl }` 在 workers.dev 上很可能同樣無效（**尚未實測**，部署後看回應標頭 `cf-cache-status` 確認）。
- **可選做法**：
  - 綁自訂網域：Cache API 就能正常運作，但需要先有網域。
  - KV：免費額度一天約 1,000 次寫入。`/feed` 每 5 分鐘寫一次，一天約 288 次，夠用；不適合逐句快取 TTS。
  - Worker 記憶體快取（模組層級變數）：零成本、改動最小，但 Worker 實例會被回收，命中率不穩定。

### 2. TTS 快取的效益被高估，降為 P2
- **判斷**：不急著做後端 TTS 快取。
- **理由**：`/tts` 只是「瀏覽器沒有內建英文語音」時的備援（`index.html:1728` 起的 `playServerTts`），大多數 Chrome / Safari 使用者根本不會呼叫它。
- **更便宜的做法**：前端用一個 `Map`（文字 → 音檔 blob）記住播過的內容，重聽就不必再打 API，完全不用改後端。

### 3. Gemini 模型名稱：先驗證，再修改
- **判斷**：不能照反重力.md 的斷言直接把 `gemini-3.5-flash-lite`、`gemini-3.8-flash` 換成 2.5 系列。
- **理由**：反重力.md 沒附上實測結果。如果 3.x 型號其實存在，換成 2.5 反而會降低品質。打到不存在的模型會很快回 404，每次只多幾百毫秒，問題沒那麼急。真正的風險在逾時：`callGemini` 每個模型等 7.5 秒、試三個，再退到 Workers AI，最壞情況超過 20 秒（`worker.js:248-287`）。
- **做法**：
  1. 用現有 key 打 `GET https://generativelanguage.googleapis.com/v1beta/models`，依實際可用清單決定模型順序。
  2. 考慮縮短單一模型的逾時，或減少嘗試的模型數，把最壞延遲壓下來。
  3. API key 從網址參數（`worker.js:256` 的 `?key=`）改用 `x-goog-api-key` 標頭傳，避免出現在錯誤紀錄中。

### 4. 「換一批」用文章池（B 方案），而且前端已完成一半
- **判斷**：確認清單第 1 點選 B（Worker 快取一個較大的文章池，前端從中挑未讀的），不選 A（`refresh=1` 強制重抓）。
- **理由**：
  - `fetchRedditPosts` 依分數排序後取前 14 篇（`worker.js:345`），幾分鐘內重抓幾乎是同一批，A 方案強制重抓並不會帶來新內容，只會多打上游、增加被 Arctic Shift 限流的風險。
  - 前端已經會過濾讀過的文章（`index.html:2669` 的 `state.readIds`），這本身就是 B 方案的一半。
- **做法**：Worker 多抓一些（調大 Arctic Shift 的 `limit` 與最後的 `slice`），快取這個較大的文章池；前端邏輯基本不用改。之後可以拿掉前端網址上的 `&_=${Date.now()}`（`index.html:2656`），但要等 Worker 端快取確定生效再拿。

### 5. CORS 白名單擋不住盜刷
- **判斷**：反重力.md #5 的 `ALLOWED_ORIGINS` 白名單不是安全措施，不能當成防盜刷的主要手段。
- **理由**：`Origin` 標頭只有瀏覽器會照規矩送，curl 或腳本可以隨便偽造，甚至不送。白名單只能擋住「別的網站在瀏覽器裡呼叫你的 API」，擋不住「拿到網址的人直接打」。
- **真正有用的做法**：
  1. 替所有 POST 端點限制請求大小與輸入字串長度（便宜，該做）。
  2. 用 Cloudflare 的 Rate Limiting 依 IP 限流。
  3. 在 Google AI Studio 確認這把 key 的額度上限。
- **急迫性**：中等。如果 key 是免費方案，被盜刷的後果主要是額度用完、服務停擺，不會產生帳單。

### 6. 版本控制與部署設定應該是第 0 步
- **判斷**：反重力.md 把它放在 P1 #7，應提前為所有 Worker 改動的前提。
- **理由**：後面每一項都要改 `worker.js`，而目前全靠 Dashboard 手動改，改壞了很難回溯。
- **陷阱（反重力.md 沒提到）**：改用 wrangler 部署時，設定檔沒宣告的 binding 會在部署時被移除。所以 `ai` binding 一定要寫進設定檔；secret（`GEMINI_API_KEY`）不受影響。
- **工具**：沿用文件齊全、穩定的 `wrangler.jsonc`。反重力.md 提到的 `cf` CLI 和 `cloudflare.config.ts`，其成熟度無法確認。

### 7. 其他修正
- **#4 在 Worker 端修 `/reply`**：同意。前端註解自己就寫了「真正的修法在 Worker」（`index.html:5417` 附近）。不合格時只重試一次，否則延遲會變成兩倍。
- **#6 統一清洗疊字**：同意方向，但「啊啊啊」在 Mochi 損友的語氣裡可能是故意的，`啊啊+` 這條規則要小心誤殺。前端的 `cleanAiZh` 先保留，因為 `localStorage` 裡已存的舊資料仍需要它。
- **Tailwind Play CDN**：從 P2 提前到 P1。Tailwind 官方說明 Play CDN 不適合正式環境，手機每次開頁都要現場編譯 CSS。這件事不需要拆檔就能解決：用 Tailwind CLI 產出一個靜態 CSS 檔即可。

---

## 建議實作順序

0. `git init`，建立 `wrangler.jsonc` 並寫入 `ai` binding（之後所有改動的前提）
1. 用 ListModels 查清楚可用的 Gemini 模型，再修正 `callGemini` 的模型清單與逾時；key 改用標頭傳
2. 在 Worker 端修 `/reply`，並替所有 POST 端點加上輸入長度上限
3. 先決定快取放哪裡（自訂網域、KV 或記憶體），再做 `/feed` 文章池快取（B 方案）
4. 把 Tailwind 改成預先建置的靜態 CSS
5. 之後再做：前端 TTS 音檔快取（`Map`）、依 IP 限流、跨裝置同步（KV / D1）、自訂看板

## 尚待實測確認
- workers.dev 上 `caches.default` 與 `fetch` 的 `cf.cacheTtl` 是否真的不生效（看 `cf-cache-status`）
- Gemini 的實際可用模型清單
- 前端是用哪種方式開啟（GitHub Pages、Cloudflare Pages，或本機雙擊造成的 `Origin: null`），影響要不要收緊 CORS
