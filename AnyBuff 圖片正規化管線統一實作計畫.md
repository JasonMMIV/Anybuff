# AnyBuff 圖片正規化管線統一實作計畫

> **版本**：v1.6（草案；2026-12-16——v1.1 依上游實測修訂（附錄 C）；v1.2 裁定「跨輪歷史治理」為必要項：本計畫與上游 tool-images.ts 治理**正交互補**，計畫實作後仍需移植，見 §4 P1 與 §7 第 6 點；v1.3 依首輪外部審查修訂 base64 單位、`convertToBlob` API、格式矩陣與常數來源；v1.4 依二輪簡化審查與原始碼核對修訂——砍 JPEG/WebP 手寫去段與 EXIF orientation 解析改一律重編；PNG 直通改 denylist 並順修 APNG；拆 `resolveNormalizationPlan` 為純分類 `classifyImage`＋async `normalizeImageBytes`；`Attachment` 存 `mediaType`/`base64Chars` 免送出重 sniff；預算集中 `App` `checkMessageBudget` 並刪 `normalize=true` 旗標；ADR-44-6 訊息升級移 P1；補路徑型 HEIC/TIFF 副檔名短路、AVIF 解碼後複檢、PNG-first 384 KiB 門檻與 PNG 專屬防反膨脹、以及 `@mention` 圖片／跨 Tab 競態／WebView 拖放退路；v1.5 依三輪原始碼核對修訂——修正 `@mention` 絕對路徑與 `buildFinalPrompt` 去重鍵衝突、預算只計圖片並改結構型別、`PNG_REENCODE_OUTPUT_MAX_BYTES` 正名為重編輸出面、`skipReason` 分支順序與附件條 UI、§5 單檔測試指令與實測數字、PNG `eXIf` 方向強制重編、GIF metadata 措辭、pass-through 驗證界線、HEIC/AVIF brands、瀏覽器預覽拖放 fallback、`classifyImage` candidate 語意、cwd 競態與送出瞬間提示、已知殘餘風險集中登錄；v1.6 依《OmniChat 圖片正規化管線優化計畫》（2026-12-16）交叉評估修訂——剪貼簿改唯一合成鍵、不以 name 去重（同名不同圖不再誤丟）、`computeScaledDimensions` 短邊夾限 1px 與極端長寬比幾何案例、最終 body bytes 邊界聲明與 P2 解碼時縮放觀察；OCR／上傳／MCP 磁碟 store／磁碟快取／32 MiB body cap 因架構不對應或已有更嚴預算，判定不納入）
> **日期**：2026-12-16
> **行號基準**：文件內 `App.tsx` 行號沿用 v1.5 基準；該檔在未提交的 reconnect-resync import 後，L94 以下實際 +2（例：`buildFinalPrompt` mention 去重現為 L2429、`buildImageContent` 現為 L2572），實作時以函式名為錨點，勿直接照行號跳轉
> **概念母本**：《OmniChat 圖片正規化管線統一實作計畫.md》v1.1（同維護者的 Flutter 專案；本文將其設計鐵律與智慧正規化語意移植到 AnyBuff 的 Electron 架構，取捨差異見附錄 A）
> **上游實測**：CodebuffAI/freebuff（dev 淺層 clone 逐檔查證）與 anomalyco/opencode v2.5.1（dev）——兩個上游的做法與對本計畫的輸入見附錄 C
> **目標版本**：desktop v1.18.0（可獨立落地；**不觸碰上游面（`agents/`、`packages/agent-runtime`、`sdk/`）與自有共享 host 層（`packages/host-core`，ADR-21）**——上游面零改動、免重建 SDK／host-core）
> **範圍**：為「送進 chat model 當 vision input」的圖片建立單一正規化管線——剪貼簿貼圖、拖放附檔、檔案選擇器附圖三路收件統一（並收編專案內 `@mention` 選單附圖）；PNG/GIF 條件式直通（PNG denylist 去 metadata；帶 `eXIf` 改重編）、JPEG/WebP 一律重編（天然清 EXIF/GPS 與方向）、解碼前／解碼後像素防炸、base64 膨脹與單則訊息總預算、結構化降級；並一併修復調查發現的缺口——**拖放／檔案選擇器／`@mention` 選單附圖目前根本不會送進模型**。`generate_image`／`view_image`（ADR-43 生圖 seam）、MCP／browser-use 截圖、`@conv:` 摘要、對話匯出嚴格隔離。
> **狀態**：只定計畫，尚未修改程式碼
> **落地登記**：入冊為 **ADR-44**（ADR-43 已被圖片生成 seam 佔用，見 `sdk/src/impl/image-generation.ts` 檔頭註記）；落地後同步指南 §5 維護帳本與 §1.3 文件地圖

---

## 0. 摘要、調查結論與設計鐵律

### 0.1 調查結論：AnyBuff 目前沒有任何壓縮／正規化機制

對「圖片 → 模型」的完整管線（renderer → host-core → SDK → provider）三層逐點查證，結論與證據如下：

| 層 | 位置 | 現況 |
|---|---|---|
| Renderer 收件 | `desktop/src/renderer/src/components/Composer.tsx` `onPaste`（L788–818，`readAsDataURL` 在 L802） | `FileReader.readAsDataURL(file)` 直接存全文 data URL——**零縮放、零重編、零 metadata 處理** |
| Renderer 送出 | `desktop/src/renderer/src/App.tsx` `buildImageContent()`（L2569–2596） | 把附件 `previewUrl` 切出 base64 **原樣**放進 `RunImagePart`（`packages/host-core/src/contracts/types.ts` L135）；僅在無 preview／非 data URL 時 `console.warn('[anybuff-image] …')` 靜默丟棄 |
| Host | `packages/host-core/src/run/start-run.ts`（L1095–1099 型別過濾、L1420–1422 傳入 SDK `content`） | 只做 filter 驗證後**直通**，`RunPromptPayload.content` 全程不解碼、不轉換 |
| SDK | `sdk/src/impl/image-generation.ts`：`materializeAttachments`／`viewImage`（`MAX_INPUT_BYTES = 20 MB`、`MAX_VIEW_BYTES = 8 MB`） | 皆為**硬拒絕閘**（`image-too-large`／`view-too-large`），沒有降階重編；位元組原樣存檔（content-addressed `img_<sha>` asset）與原樣回傳 |
| SDK 歷史 | `sdk/src/impl/image-media-sanitize.ts`（ADR-43） | 只在**離開 run 時**把 `view_image` 的 media part 換成 marker——是 checkpoint 磁碟衛生，**不是**模型輸入正規化 |

唯一存在過的壓縮實作在上游 CLI：`cli/src/utils/image-handler.ts`（jimp，品質階梯 `COMPRESSION_QUALITIES = [85, 70, 50, 30]` ＋ 迭代 resize，上限 `MAX_IMAGE_BASE64_SIZE = 1 MB`／`MAX_IMAGE_FILE_SIZE = 10 MB`，常數在 `common/src/constants/images.ts` L49–50）。但 **`cli/` 已移出建置圖**（ADR-2、指南 Known debts），desktop／host-core／sdk 完全沒有繼承。全 repo 無任何作用中的影像處理依賴：`sharp` 僅是 `bun.lock` 的孤兒條目（無任何作用中 package.json 宣告），根 `canvas` 依賴只被 `scripts/tmux/tmux-viewer` 的 GIF 匯出使用。

同時調查發現一個**缺口級事實**（本計畫將一併修復）：

> **拖放、檔案選擇器與 `@mention` 附圖不會送進模型。** 三條路徑型收件（`Composer.tsx` `onDrop` L749–760 經 `droppedPaths`、`App.tsx` `onAttachFiles` L4175–4180 經 `AnyBuff:selectFiles`、`Composer.tsx` `selectFile` L628–634 經 `onAttachFilesPath` 及手打 `@foo.png`）都只產生 `{path, name, isDir}` 附件——**沒有 `isImage`／`previewUrl`**。`buildImageContent`（L2574）直接 `continue`；`buildFinalPrompt`（L2440–2458）落入 `readFile`（`readProjectFile`）文字分支，對 PNG 回 `Binary file cannot be previewed as text`，模型只看到 `[unreadable: …]`。**目前唯一把像素送進模型的使用者路徑只有剪貼簿貼圖。**

### 0.2 五條設計鐵律（後續 PR 實作與 Code Review 的唯一準則）

1. **只正規化「送進 chat model 的 vision 圖片」，嚴格隔離非 vision 管線**
   生圖 API（`generate_image`／edit 來源圖）、UI 預覽（`readFileData`，Gap #14 上限）、對話匯出、`@conv:` 摘要（圖片以 `[image]` 代替）皆維持各自語意，絕不經過本管線。
2. **單一編碼時機：`App` 收件入口（attach-time）**
   Composer 只做事件接取（取 bytes 或 paths），正規化與總預算檢查全數集中在 `App` 寫入 `attachments` state 前完成一次，並把最終 `mediaType`／`base64Chars` 寫回 `Attachment`；之後 preview、送出（`buildImageContent`）、佇列重烘（`queueEdit`）、重送、fork 重播全部直接吃同一份 bytes 與 `mediaType`，不再重編也不再重 sniff。**預覽 == 送進模型的內容**（誠實 UX），且 bytes 穩定保護 prompt cache。
3. **PNG/GIF 條件式直通＋JPEG/WebP 一律重編（簡化隱私防線）**
   超過有效視覺解析度一定縮；緊湊 PNG（≤150 KiB、無 `eXIf`）做 denylist chunk 清理後直通、緊湊 GIF（≤1.2 MiB）原樣直通（保留動畫）；**JPEG/WebP 一律走重編**（由瀏覽器原生解碼自動 bake EXIF 方向並天然剝除全部 EXIF/GPS/XMP，拒絕維護高風險手寫 JPEG/WebP byte parser）。PNG 帶 `eXIf` 時一律重編（避免直通丟掉方向資訊）。防反膨脹**僅套用於已去段的 PNG**——JPEG/WebP 嚴禁退回原檔，守住隱私底線。
4. **上限一律以 base64 膨脹後計算**（`Math.ceil(bytes / 3) * 4`）＋單則訊息總預算
   對齊 Anthropic 單張 5 MB base64 硬限、Bedrock/Vertex 5 MB 門檻與各類 OpenAI-compatible 中轉的穩定度；超預算在**收件時**由 `App` 基於最新 `attachments` state 以可見提示拒收新附件，絕不在送出時靜默丟棄。張數上限只計圖片附件（`isImage` 且無 `skipReason`），不把文字附件算進 8 張。
5. **像素防炸＋結構化退化**
   PNG/JPEG/WebP/GIF 以 magic bytes 尺寸嗅探先於像素解碼（64 MP／16384px 預檢，防壓縮炸彈）；無免解碼尺寸的 AVIF 則以 raw 上限＋解碼後 `bitmap.width × bitmap.height` 複檢即時 `close()` 兜底。任何失敗降級為可見佔位文字（`[image skipped (code): <name>]`）＋`[anybuff-image]` log，絕不讓整輪對話崩潰。

---

## 1. 現況盤點與根因分析

### 1.1 全站圖片→模型路徑現況表（7 條）

| # | 路徑／情境 | 程式碼位置 | 現況與問題 |
|---|---|---|---|
| 1 | 剪貼簿貼圖 | `Composer.tsx` `onPaste` L788–818 → `App.tsx` `onPasteImages` L4193–4211 → `buildImageContent` L2569–2596 | 唯一送像素的使用者路徑。4K 截圖（3–8 MB）／12MP 照片 raw base64 直送；無縮圖、無重編、無 EXIF 清理；截圖多為不透明 PNG——同內容轉 JPEG 可省 70–90% 流量 |
| 2 | 拖放附檔 | `Composer.tsx` `onDrop` L749–760 → `droppedPaths` → `App.tsx` `onAttachFilesPaths` | 圖片**不送模型**（見 §0.1 缺口）：附件無 `isImage`/`previewUrl`，落入文字附件分支；且非 Electron 環境（`host-ws.ts` L773）`getPathForFile` 回傳 `''`，拖放無路可走 |
| 3 | 檔案選擇器附檔／`@mention` 附圖 | `App.tsx` `onAttachFiles` L4175–4180 → `onAttachFilesPaths`；`Composer.tsx` `selectFile` L628–634 → `App.tsx` `onAttachFilesPath`（單數，L4180–4186）；手打 `@foo.png` 則在 `buildFinalPrompt` L2417–2430 | 同上——選圖或 `@` 選專案內圖片都會被送進 `readProjectFile`，對 PNG 回 `Binary file cannot be previewed as text`，模型只看到 `[unreadable: …]` |
| 4 | `view_image` 工具（agent 主動看圖） | `sdk/src/impl/image-generation.ts` `viewImage`；`packages/agent-runtime/src/tools/handlers/tool/view-image.ts`（`mediaToolResult` 回傳原 bytes） | ≤8 MB 原樣 base64 回傳（base64 後 ~10.9 MB 進模型 context）；>8 MB 直接 `view-too-large` 死路（不降階）；ADR-43 持久化剝除（`image-media-sanitize.ts`）只救磁碟與下輪 context，當前 step 仍吃原圖 |
| 5 | `generate_image` / edit 來源圖 | `sdk/src/impl/image-generation.ts` `editImage`（`callOpenAIEdit` multipart／`callXaiEdit` data URL；`MAX_INPUT_BYTES = 20 MB`） | 生圖 API 語意，**刻意隔離**（同 OmniChat ADR-3：編輯需要品質，有損重編反而傷輸入）；最多 4 張 × 20 MB multipart 對中轉閘道偏重——列 P1 觀察項 |
| 6 | browser-use / MCP 工具圖 | `common/src/browser-actions.ts`（`screenshotCompression: 'jpeg'`, quality 25，由 chrome-devtools-mcp 端處理，Patch #9）；`common/src/mcp/client.ts` content mapping | browser-use 截圖已有壓縮；MCP 圖片結果直通（模型 context 由 `context-pruner` 與 ADR-43 sanitize 管理）——P2 觀察項，本計畫不動 |
| 7 | 歷史重播 | 附件的 image parts 隨 user 訊息進 SDK `messageHistory`／runstate（user 圖 parts 型別見 `packages/host-core/src/run/start-run.ts` L891–892） | UI 附件單輪生命週期（送出即清），但**已送出的 base64 在之後每一輪 LLM 請求重播**直到 compaction（`agents/context-pruner.ts` L965–1310 壓縮時保留最後一個有圖 user 訊息的圖 parts）。正規化後單張與總量有界，此成本直接下降 |

### 1.2 需求痛點（為什麼現在痛）

- **BYOK 中轉閘道穩定度**：AnyBuff 主力是 OpenAI-compatible 中轉（OpenRouter、Nvidia、各類聚合閘）。4–10 MB raw × 1.33 膨脹的 JSON body 是 413／逾時／卡死的第一因（上游 SDK 修過的 `data:image/png;base64,[object Object]` 編碼 bug——`sdk/src/__tests__/image-request-body.test.ts` L9——只證明「編碼正確」，從未證明「尺寸合理」）。
- **多輪 context 成本**：1 張 4K PNG 重播整個對話生命週期。
- **隱私**：JPEG EXIF（GPS 座標、拍攝裝置）與 PNG `eXIf`/`tEXt`/`iTXt` 原樣送出；JPEG/WebP 改為一律重編天然清除，PNG 直通走 denylist chunk 清理，補上隱私洞且不引入高風險手寫 JPEG parser。
- **Android（Phase B）與路徑 IPC 限制**：`host-ws.ts` L700（Gap #14）與 `packages/host-core/src/channels/handlers-files.ts` L51–53 的 8 MiB 圖檔上限作用於**原始檔**（`stat.size`；`readFileData` L95 回傳 base64 字串，8 MiB 檔約 10.7 MB base64，renderer 需 `atob` 解回 bytes——桌面可接受，Android WS 記憶體與傳輸列入 Phase B 驗收）。另外 `handlers-files.ts` L39–49 的 `IMAGE_EXTENSIONS` 不含 `heic`/`heif`/`tiff`，若直接呼叫 `readFileData` 會先落入 `binary`（或 >4 MiB `too-large`）拒收，因此路徑型 HEIC/TIFF 必須在 renderer 呼叫 IPC 前先依副檔名短路（§3.4）。**現存 UX 不一致**：同一張 7 MiB 截圖「貼上」可用（40 MiB 閘）、「拖放／選檔」會受 8 MiB 閘限制——本計畫不擴權（§2 ADR-44-2），PR2 補可見拒收提示並列為觀察項（§4 PR2）。

### 1.3 可重用的既有基建

- `sdk/src/impl/image-bytes.ts` `detectImage()`：PNG（IHDR）／JPEG（SOF）／WebP（VP8X/VP8L/VP8 ）／GIF 的 magic bytes 偵測＋**免解碼尺寸解析**——本計畫以 renderer 純函式移植（§3.1），規格與測試案例對照引用。
- `common/src/constants/images.ts` `IMAGE_EXTENSION_TO_MIME`（.jpg/.jpeg/.png/.webp/.gif/.bmp/.tiff/.tif）：**ext→mime** 對照，pick/drop 分類唯一來源（renderer 已有 import `@codebuff/common` 先例——`utils/image-models.ts`）。注意 `utils/image-name.ts` 是 **mime→extension**（Markdown 下載命名用），方向相反、不作分類用。三份既有清單已漂移：common 8 種（含 tiff）｜`handlers-files.ts` 9 種（含 ico/avif/svg、無 tiff）｜`image-name.ts` 13 種——分類統一走 common；分類後 tiff 走拒收、bmp/avif 走重編（§3.2 格式決策矩陣）。
- `buildImageContent` 的 data URL 切分與 `[anybuff-image]` log 前綴：介面形狀不變，只換上游來源。
- 上游 `cli/src/utils/image-handler.ts`：品質階梯與「壓到 base64 上限為止」的迭代式（upstream 語意參考，**不可 import**——`cli/` 不在建置圖）。

---

## 2. 關鍵架構決策（ADR）

### ADR-44-1：正規化點＝Renderer 收件（attach-time），不動 host／SDK／packages/*

1. **零新依賴**：Electron renderer（Chromium）內建 `createImageBitmap(blob, { imageOrientation: 'from-image' })`（解碼時自動 bake EXIF 方向，對應 OmniChat 的 `bakeOrientation`）、`OffscreenCanvas`＋**`convertToBlob({ type, quality })`**（`OffscreenCanvas` 沒有 `HTMLCanvasElement.toBlob(callback, type, quality)`——v1.3 勘誤）。不需要 sharp／jimp／canvas 任一原生或純 JS 解碼器。
2. **desktop + Android 一份程式碼**（ADR-21 共享 renderer）：Android Phase B 是 proot Node，**無法**載入原生模組；若正規化放 host/SDK 端，只能引入純 JS 解碼器（jimp 級）或再做一層 shell seam——成本、風險與雙重編碼浪費都高於 renderer。renderer 正規化後，Android 免費獲得同一管線。
3. **上游可合併性與零建置波及**：改動面限定 `desktop/src/renderer` 與 `desktop/test`，**不觸碰上游面（`packages/agent-runtime`、`sdk/`、`agents/`）也不觸碰自有共享 host 層（`packages/host-core`，ADR-21）**——不產生 ADR-22/24 式「上游 sync 必須手動重套」的分歧負擔，亦無需重編 `build:sdk`／`build:host-core`。
4. **對照 OmniChat 的 Transport 層收斂**（其設計鐵律 4）：OmniChat 有四條 provider 各異的 transport（Claude/Responses/Gemini/OpenAI Chat）所以必須在 transport 前規劃；AnyBuff 內部只有一種 wire 形狀（`RunImagePart` base64，provider 轉換在 `packages/llm-providers`），**單一保守規格即可，不需要 `VisionRequestImagePlanner`**。
5. **上游先例一致（attach-time 收件正規化）**：freebuff CLI 的 `pending-attachments.ts`（`processImageFile` 壓縮結果快取，「so we don't need to reprocess at send time」）與 opencode v2 的 `materializeAttachment` → `normalizeImageAttachment`（附件進 session 時正規化並 stage 儲存）都在**進入狀態／歷史之前**完成單次編碼；opencode 為無 WASM 環境設計的 host-supplied `Resizer` seam 亦與本計畫 ADR-44-6 的 shell seam 同構。

### ADR-44-2：單一保守規格（`VisionImageSpec`）

| 項目 | 值 | 理由 |
|---|---|---|
| 長邊上限 | `1568 px` | Claude 官方 tile 上限；OpenAI 高細節（2048 tile）與 Gemini（768 tile 自動切）皆由伺服器端縮／切、不拒收。單一規格換全閘道安全 |
| 最小縮邊 | `768 px` | 品質階梯見底後的最後防線（對齊 OmniChat `minDownscaleEdge`） |
| JPEG 品質階梯 | `85 → 78 → 70` | v1.4 微調（原 `90 → 82 → 72`）：JPEG 改為一律重編後，首階 q85 避免低品質小 JPEG 過度膨脹，且對 1568px 截圖文字依然清晰（對齊 freebuff 85／opencode 80） |
| 直通門檻（緊湊判定，raw 檔案） | **僅 PNG ≤ `150 KiB` 且無 `eXIf`；GIF ≤ `1.2 MiB`**（JPEG/WebP 一律重編） | 保留小型文字截圖（PNG）與動畫（GIF）直通；>150 KiB 不透明 PNG 進重編壓流量；PNG 帶 `eXIf` 一律重編（避免直通丟掉方向）；JPEG/WebP 改一律重編以砍掉高風險手寫去段（ADR-44-4） |
| PNG 重編留用上限（無 alpha） | `PNG_REENCODE_OUTPUT_MAX_BYTES = 384 KiB`（**重編輸出** raw，僅限 PNG 來源） | 不透明 PNG 截圖重編時先試 PNG，輸出 ≤384 KiB 保留無損銳利度（對齊 opencode 384 KB 量級）；>384 KiB 落 JPEG 階梯，保住 4K 截圖省 70–90% 流量目標 |
| 單張 base64 上限 | `4_500_000` base64 **chars**（十進位 4.5 MB；raw ~3_375_000 bytes） | Anthropic 單張 5 MB base64 硬限＋Bedrock/Vertex 5 MB 門檻的安全邊界；OpenAI（20 MB）／Gemini（20 MB inline 總量）不受影響；單位公約見 §3.3 |
| 單則訊息總 base64 | `16_000_000` chars（十進位 16 MB）、張數 `≤ 8` | 收件時由 `App` 扣減；對齊 Gemini inline 總量級距與中轉穩定度 |
| 原始檔 raw 上限 | `40 MiB`（貼圖／無路徑拖放）；路徑型附圖沿用 `readFileData` 的 `8 MiB`（Gap #14） | 40 MiB 是**解碼前 guard**（檔案已讀入後才檢查，非記憶體上限），攔截像素低於 64 MP 但檔案巨大的**多幀動畫 GIF** 及未壓縮／畸形巨檔；路徑型沿用既有 IPC 閘不擴權；raw 上限一律二進位 MiB（§3.3） |
| 像素炸彈防護 | `64 MP` 且長邊 `≤ 16384` | PNG/JPEG/WebP/GIF 解碼前預檢拒絕（`image-too-many-pixels`）；AVIF 無免解碼尺寸，改於解碼後立刻驗 `bitmap.width × bitmap.height` 並 `close()` |

Token 參考：1568×1176 圖在 Claude 約 (w×h)/750 ≈ 2.5k tokens、OpenAI 高細節約 2.8k tokens/張——正規化同時把「一張圖吃掉 20k+ tokens」的最壞情況封頂。

per-provider 動態規格（如 OmniChat 的 Claude 4.7+ 2576px 高解析紅利、OCR profile）**列 P2**：BYOK 環境下多閘道行為分裂的驗證成本高，先以單一規格落地，觀察實際使用再放寬。

### ADR-44-3：嚴格來源隔離矩陣

| 圖片來源 | 經正規化管線？ | 說明 |
|---|---|---|
| 剪貼簿貼圖（paste） | ✅ `user` 規格 | P0 主路徑；`Composer` 傳 bytes、`App` 統一 normalize |
| 拖放附檔（drop） | ✅ `user` 規格 | P0 修復缺口；Electron 走 `paths`、WebView／Android（`getPathForFile` 回 `''`）對圖片 `File` 退回 `File.arrayBuffer()` 走同一 bytes 入口 |
| 檔案選擇器附圖（pick） | ✅ `user` 規格 | 同上；bytes 經 `readFileData`（8 MiB Gap #14 上限沿用；HEIC/TIFF 先副檔名短路） |
| 專案內 `@mention` 附圖 | ✅ 選單收編／⚠️ 手打不解碼 | 選單點選（`onAttachFilesPath` 單數）命中圖片副檔名時轉交同一路徑收件；純手打 `@foo.png` 直到 `buildFinalPrompt` 才出現，不破「attach-time 單一編碼」鐵律——對圖片副檔名改輸出提示佔位（請透過選單／拖放附圖或由 agent `view_image`），不再送 `readProjectFile` 吐 `[unreadable]` |
| `view_image` 工具結果 | ❌（P0 不動） | 8 MB 閘語意保留；降階需 Node 端解碼 seam → ADR-44-6（P1） |
| `generate_image` edit 來源圖 | ❌（刻意隔離） | 生圖 API 需要品質；有損重編傷編輯輸入（同 OmniChat ADR-3） |
| browser-use 截圖 | ❌ | chrome-devtools-mcp 端已 JPEG 壓縮（Patch #9） |
| MCP 工具圖結果 | ❌（P2 觀察） | 來源不可控，正規化語意曖昧；先靠 context-pruner 管理 |
| UI 預覽／匯出／`@conv:` | ❌ | 各自專用規則（`readFileData` Gap #14、匯出原 bytes、`[image]` 佔位） |

### ADR-44-4：條件式智慧直通（PNG/GIF 專屬）與隱私清理（v1.5 簡化）

直通**僅開放給 PNG 與 GIF**，且必須同時滿足 **3 條件**（PNG 另需無 `eXIf`）：

1. magic bytes 真實格式 ∈ `{ 'image/png', 'image/gif' }`；
2. 長邊 ≤ `1568 px`（不需縮放）且 **去段後** `base64EncodedLength(bytes.length) ≤ 4_500_000` chars（§3.3 單位公約；`classifyImage` 先以原檔長度保守預篩，最終以 `stripPngMetadataChunks` 輸出長度為準）；
3. 體積緊湊（raw：PNG ≤ `150 KiB`；GIF ≤ `1.2 MiB`）。

**各格式隱私與直通處理**：

- **PNG（denylist chunk 過濾）**`stripPngMetadataChunks`：驗證 8-byte signature、逐 chunk 邊界、`IHDR` 存在與 `IEND` 結尾，**僅丟棄** `eXIf`/`tEXt`/`iTXt`/`zTXt`/`tIME`（PNG 的 XMP 亦儲存在 `iTXt` 內，一併清掉），其餘 chunk（包含 `IHDR`/`PLTE`/`tRNS`/`iCCP`/`sRGB`/`gAMA`/`pHYs`/`cICP` 及 APNG 的 `acTL`/`fcTL`/`fdAT`）原樣保留、免重算 CRC（約 25 行）。回傳 `{ bytes, hadExif } | null`：結構異常回 `null` 退回重編；`hadExif` 為 `true`（PNG 用 `eXIf` 存方向）時**不直通**，一律重編讓 Chromium bake 方向。**本函式只驗結構、不驗 chunk CRC**；CRC 與完整解碼由瀏覽器預覽與 provider 兜底（§7.8）。
- **GIF（原樣直通）**：GIF 標準格式無 EXIF/GPS；滿足門檻原樣直通（保留動畫）；超標走重編（`createImageBitmap` 解第 0 幀轉 JPEG 階梯）。GIF89a 的 Comment Extension（`0x21 0xFE`）與 Application Extension（XMP 可用 `0x21 0xFF 0x0B "XMP DataXMP"`）理論上可夾帶文字/XMP——本版接受此殘餘面（多為梗圖／貼圖，非相機 GPS 來源）；若要嚴格清理，列為後續 extension 剝除。
- **JPEG／WebP（一律重編，不設直通）**：放棄手寫 JPEG marker 白名單重組器、WebP RIFF chunk 掃描器與 TIFF IFD orientation 解析。理由：(1) JPEG multi-SOS progressive、`FF00` stuffing、fill bytes 等結構只要有任一寫錯，就會產出「magic bytes 仍在、不 throw、但畫面損壞」的靜默壞檔——是整份計畫唯一無法由 §7.8 失效半徑兜底的路徑；(2) 重編由 `createImageBitmap(blob, { imageOrientation: 'from-image' })` 原生 bake 方向，Canvas 重繪天然清除全部 EXIF/GPS/XMP/COM；(3) ≤1.2 MiB 小 JPEG 在 chat vision 場景下多一次 q85 重編幾乎無視覺差異（且不增加 vision token），換來刪減 ~200 行高風險位元組解析與零靜默損壞面。

### ADR-44-5：像素防炸與收件定型 `mediaType`

`sniffImageInfo(bytes)`（移植 `sdk/src/impl/image-bytes.ts` 偵測器語意為 renderer 純函式，無 EXIF orientation 解析）先於一切解碼：對 PNG/JPEG/WebP/GIF 執行 64 MP／16384px 預檢拒絕；AVIF 沒有免解碼寬高（不手寫 ISO BMFF `ispe` box 解析器），改由 raw 上限保護並在 `createImageBitmap` 完成後立刻複檢 `bitmap.width × bitmap.height`（超標即 `bitmap.close()` 拒絕）。格式偵測的 ISO BMFF 分支同時掃 **major 與 compatible brands**：HEIC/HEIF 認 `heic`/`heix`/`hevc`/`hevx`/`heim`/`heis`/`hevm`/`hevs`/`mif1`/`msf1`，AVIF 認 `avif`/`avis`（major `mif1` + compatible `avif` 也判 AVIF），避免誤判。宣告 mediaType 與 magic bytes 不符時**以 magic bytes 為準**修正，並於收件時直接寫入 `Attachment.mediaType` 與 `previewUrl` data URL 前綴——「不盲信宣告」在收件時一次性成立，`buildImageContent` 送出時直接消費，不再把 base64 解回 bytes 重 sniff。

### ADR-44-6（P1 預告）：`view_image` 降階需 shell-injected seam

`view_image` 的 bytes 在 host/SDK 進程（desktop=Electron main、Android=proot Node），renderer 夠不著；而 SDK 必須維持 Electron-free（ADR-21）。正解是沿 `installHostEnv()`（`packages/host-core/src/env.ts`）的 HostPaths/SecretStore/EventSink 先例，注入第三個 shell seam——image codec（desktop 注入 Electron `nativeImage.resize()+toJPEG()`，零新依賴；Android 未來注入純 JS 後端或 no-op），掛進 `createImageGeneration`。**此決策體量大，P1 另立 ADR**；連同 `sdk/src/impl/image-generation.ts`（L1142／L1171）的 `view-too-large` 錯誤訊息升級一併移至 P1，堅守 P0 零觸碰 `sdk/`（v1.4 修正與 ADR-44-1 衝突）。

---

## 3. 詳細設計

### 3.1 新檔案與模組界線

```
desktop/src/renderer/src/utils/image-normalize.ts   # 核心（本計畫唯一新模組）
desktop/test/image-normalize.test.ts                # 純函式層鎖定（desktop 測試慣例在 test/）
```

`image-normalize.ts` 兩層（預估總長 ~300 行，較 v1.3 刪減 ~200 行高風險位元組解析）：

- **純函式層**（`bun test` 直接覆蓋，無 DOM）：
  - `sniffImageInfo(bytes: Uint8Array): SniffedImageInfo | null` — 格式＋免解碼尺寸（PNG IHDR／JPEG SOF／WebP VP8X·VP8L·VP8／GIF header；BMP `BM`、TIFF `II*`/`MM*`、HEIC/HEIF 與 AVIF 的 ISO BMFF `ftyp` 則掃 major＋compatible brands，僅偵測格式、尺寸可為 `undefined`）。HEIC brands：`heic`/`heix`/`hevc`/`hevx`/`heim`/`heis`/`hevm`/`hevs`/`mif1`/`msf1`；AVIF brands：`avif`/`avis`（major `mif1` + compatible `avif` 亦判 AVIF）。**不解析 EXIF orientation**。
  - `base64EncodedLength(rawBytes: number): number` — `Math.ceil(bytes / 3) * 4`。
  - `classifyImage(info: SniffedImageInfo | null, rawBytes: number, spec?: VisionImageSpec): ImageClassification` — 三態純分類：`pass-through`（**candidate**；僅 PNG/GIF 符合 ADR-44-4 條件且 PNG 無 `eXIf`）／`re-encode`（其餘可解碼格式，含全部 JPEG/WebP/BMP/AVIF 及超標 PNG/GIF）／`reject(code)`（結構化錯碼：`image-invalid`、`image-too-large`、`image-too-many-pixels`、`image-unsupported-heic`、`image-unsupported-tiff`）。`pass-through` 允許在下一步 `stripPngMetadataChunks` 結構異常或 `hadExif` 時**單向降級**為 `re-encode`；不得反向升級。不再維護假裝知曉 alpha／編碼結果的 split-brain `Plan` 物件。
  - `computeScaledDimensions(width: number, height: number, maxEdge: number): { width: number; height: number; scaled: boolean }` — 等比例只縮不放大；回傳前寬高各自 `Math.max(1, Math.round(...))`——極端長寬比（如 `1×20000`）不得產生 0px 邊（0 尺寸 canvas 會讓 `drawImage`／`convertToBlob` 失敗）。
  - `stripPngMetadataChunks(bytes: Uint8Array): { bytes: Uint8Array; hadExif: boolean } | null` — PNG denylist 過濾（§2 ADR-44-4），回傳去段後 bytes 與是否曾含 `eXIf`；結構異常回 `null`。只驗結構、不驗 CRC。
  - `checkMessageBudget(existing: readonly BudgetAttachment[], next: { base64Chars: number; isImage: boolean }, spec?: VisionImageSpec): { ok: true } | { ok: false; code: 'image-budget-exceeded' }` — 單則訊息預算純檢；`BudgetAttachment` 是 `image-normalize.ts` 匯出的結構型別（`{ isImage?: boolean; base64Chars?: number; skipReason?: string }`），**不 import `components/Composer` 的 `Attachment`**，避免 util→component 反向依賴。張數只計 `isImage && !skipReason` 的既有附件加本次 `next.isImage`；base64 只累計 `base64Chars`（`skipReason` 視為 0）。由 `App` 於寫入 state 時呼叫。
  - `classifyImageExtension(pathOrName: string)` — 唯一副檔名分類函式（`@codebuff/common` `IMAGE_EXTENSION_TO_MIME` ＋ renderer 本地 overlay `.avif`/`.heic`/`.heif`），區分 `supported`／`unsupported-heic`／`unsupported-tiff`／`not-image`，供路徑型收件短路。
- **瀏覽器層**（單一 async 管線，亦支援可選 `codec` DI 讓階梯迴路於 `bun test` 可測）：
  - `ImageCodecAdapter` 只留兩個方法：`decode(bytes): Promise<{ bitmap: ImageBitmap; width: number; height: number; hasAlpha: boolean }>` 與 `encode(bitmap, type, quality?): Promise<Blob>`（或等價 `Uint8Array`）。預設 codec **lazy**：`createImageBitmap`／`OffscreenCanvas` 只在函式內碰，模組頂層不得實例化，否則 `bun test` 一 import 就爆。
  - `normalizeImageBytes(bytes: Uint8Array, name: string, opts?: { maxRawBytes?: number; spec?: VisionImageSpec; codec?: ImageCodecAdapter }): Promise<NormalizedImage | StructuredSkip>` — 一條龍完成 raw 守門 → sniff → `classifyImage` → PNG/GIF 直通候選（PNG 經 `stripPngMetadataChunks`，`null` 或 `hadExif` 則降級重編）或 `createImageBitmap` 解碼 → AVIF 解碼後像素複檢 → 縮放與 alpha 抽樣 → 編碼階梯與降邊迴路 → PNG 專屬防反膨脹；回傳最終 `bytes`、`mediaType`、`base64`、`base64Chars`、`previewUrl`、`dims` 與 log 摘要欄位。不設 YAGNI `normalize: boolean = true` 旗標。

`Attachment` 介面擴充（`Composer.tsx` L7）：新增 `mediaType?: string`、`base64Chars?: number`、`skipReason?: ImageSkipCode`（`image-normalize.ts` 匯出的字串聯集：`'image-invalid' | 'image-too-large' | 'image-too-many-pixels' | 'image-unsupported-heic' | 'image-unsupported-tiff' | 'image-decode-failed' | 'image-unreachable-size'`）。`App.tsx` `buildImageContent` 遇 `skipReason` 跳過，其餘直接以 `att.mediaType`（僅以 data URL header 作防禦 fallback）產出 `RunImagePart`，**不在送出或 `queueEdit` 重烘時把 base64 解回 bytes 重 sniff**；沿用 `[anybuff-image]` log 前綴。`buildFinalPrompt` **必須先判 `att.skipReason`**（輸出 `[image skipped (code): <name>]`），再判 `att.isImage`（輸出 `<image name="…">` marker）；順序顛倒會讓 skip 圖被 image marker 吃掉。Composer 附件條對 `skipReason` 顯示警告 icon＋tooltip（不以破圖縮圖呈現），讓「可見提示」真的可見。

### 3.2 正規化演算法（9 步）

1. **bytes 守門**：raw ≤ `40 MiB`（貼圖／無路徑拖放）／`8 MiB`（路徑型，Gap #14）；超標 → `skip('image-too-large')`（解碼前；40 MiB 專門攔截低像素多幀大 GIF 與畸形巨檔）。**注意這是 decode guard，不是記憶體上限**——`File.arrayBuffer()`／IPC 已把 bytes 讀進記憶體，檢查發生在其後。
2. **magic bytes 嗅探**：`sniffImageInfo`；解析不出 → `skip('image-invalid')`（絕不 blind-send）。宣告 mime ≠ 真實格式 → 以 magic bytes 為準。
3. **格式路由（格式決策矩陣）**——判準＝「Chromium 可解碼嗎」×「主流 provider 接受嗎」（Anthropic/OpenAI vision 清單皆僅 jpeg/png/gif/webp）：

| 格式 | Chromium 解碼 | provider 接受 | 路由 |
|---|---|---|---|
| PNG | ✅ | ✅ | ≤150 KiB、≤1568px 且無 `eXIf` → denylist 去段直通（含 APNG）；否則重編（第 5–9 步） |
| GIF | ✅ | ✅ | ≤1.2 MiB 且 ≤1568px → 原樣直通（保留動畫）；否則重編第 0 幀 |
| JPEG／WebP | ✅ | ✅ | **一律重編**（天然清 EXIF/GPS 與方向；不維護手寫去段器） |
| BMP | ✅ | ❌ | **重編** → JPEG（freebuff「provider 400 且每輪重播」論證，本地可解碼就不拒收，§7.3） |
| AVIF | ✅ | ❌ | **重編** → JPEG/PNG（本地可解碼、provider 不收，§7.3） |
| TIFF | ❌ | ❌ | `skip('image-unsupported-tiff')`＋可見提示（路徑型先於呼叫 `readFileData` 前依副檔名短路） |
| HEIC/HEIF | ❌ | ❌ | `skip('image-unsupported-heic')`＋可見提示（同上，路徑型先依副檔名短路） |
| ICO／SVG | ICO ✅／SVG 受限 | ❌ | 不入分類來源（`IMAGE_EXTENSION_TO_MIME` 不含）→ 維持現狀文字附件路徑，本計畫不動 |

4. **像素炸彈預檢**：對 sniff 已得寬高的格式（PNG/JPEG/WebP/GIF），>64 MP 或長邊 >16384 → `skip('image-too-many-pixels')`（解碼前）。無免解碼尺寸的 AVIF 留至第 6 步解碼後立刻複檢。
5. **直通判定**（§2 ADR-44-4 三條件＋PNG 無 `eXIf`，僅 PNG/GIF）：`classifyImage` 的 `pass-through` 只是 candidate。PNG 執行 `stripPngMetadataChunks`：回 `null`（結構異常）或 `hadExif: true` → **單向降級**重編；GIF 原樣放行（只驗 header，不驗完整解碼／CRC，殘餘風險見 §7.8）。結果滿足 `base64EncodedLength(stripped.bytes.length) ≤ 4_500_000` chars → 完成（`wasPassThrough: true`）。
6. **解碼**：`createImageBitmap(blob, { imageOrientation: 'from-image' })`（EXIF 方向 baked），以 `try / finally { bitmap.close() }` 防記憶體洩漏。若 sniff 階段無尺寸（AVIF 等），此處立刻檢 `bitmap.width × bitmap.height > 64 MP || maxEdge > 16384` → `skip('image-too-many-pixels')`。解碼失敗 → `skip('image-decode-failed')`。
7. **縮放＋alpha 抽樣**：`OffscreenCanvas` 依 `computeScaledDimensions` 只縮不放大至長邊 ≤1568，短邊至少 `1px`（極端長寬比不得出現 0 尺寸 canvas）；`getImageData` 抽樣偵測是否真含透明像素（避免將 RGBA 截圖誤判為透明）。
8. **編碼階梯＋降邊迴路**：
   - **有真 alpha**：先 `convertToBlob({ type: 'image/png' })`，若 base64 ≤ `MAX_SINGLE_IMAGE_BASE64_CHARS`（4.5M chars）即採用；仍超標再白底合成（`#FFFFFF`）落 JPEG 階梯 `85 → 78 → 70`（`wasAlphaFlattened: true`）。
   - **無 alpha（不透明）**：若來源為 PNG，先試 `convertToBlob({ type: 'image/png' })`——**僅當重編輸出 raw ≤ `PNG_REENCODE_OUTPUT_MAX_BYTES`（`384 KiB`）**且 base64 ≤ 4.5M chars 才留 PNG（兼顧小字截圖銳利度與流量控制）；否則（含全部非 PNG 來源與 >384 KiB 的不透明 PNG 截圖）走 JPEG 階梯 `85 → 78 → 70`。
   - **降邊迴路**：q70 仍超 `MAX_SINGLE_IMAGE_BASE64_CHARS` → 長邊 ×0.8 逐級下修（下限 `768 px`）重跑階梯；降至下限仍超標 → `skip('image-unreachable-size')`。
9. **PNG 專屬防反膨脹＋結構化退化**：
   - **防反膨脹（約 3 行，僅限 PNG）**：若來源為 PNG、本輪未縮邊、最終仍輸出 PNG，且 `stripped = stripPngMetadataChunks(raw)` 非 `null`、`!stripped.hadExif`、base64 ≤ `MAX_SINGLE_IMAGE_BASE64_CHARS`、`encoded.length >= stripped.bytes.length` → 改取 `stripped.bytes`（救回已被 `oxipng`/`tinypng` 極致壓縮的 >150 KiB PNG）。`hadExif` 的原檔不得回退（方向 metadata 已被丟棄且未 bake）；**JPEG／WebP 嚴禁退回原檔**（避免把未去段的 EXIF/GPS 漏回送出面）。
   - **結構化退化**：任何失敗／不支援 → 附件保留在條上並帶 `skipReason`（`ImageSkipCode`）；`buildImageContent` 跳過、`buildFinalPrompt` **先判 `skipReason`** 輸出 `[image skipped (code): <name>]`、Composer 條上顯示警告 icon＋tooltip、`console.warn('[anybuff-image] skip code=… name=<basename> bytes=…')`。**絕不 throw、絕不讓整輪對話崩潰。**

### 3.3 規格常數

集中在 `image-normalize.ts` 頂部單一 `VISION_IMAGE_SPEC` 常數（值同 §2 ADR-44-2 表）；測試直接 import 常數斷言，避免 magic number 漂移。

**單位公約（兩類不得混算）**：

- **base64 類上限以 chars（十進位）定義與命名**：`MAX_SINGLE_IMAGE_BASE64_CHARS = 4_500_000`、`MAX_MESSAGE_BASE64_CHARS = 16_000_000`、`MAX_IMAGES_PER_MESSAGE = 8`——貼齊 Anthropic 5 MB base64 門檻，且讓 §6.1 #1 的測試樣本與常數**同源**（若誤用 `4.5 * 1024 * 1024 = 4_718_592`，3_400_000 raw 的樣本不會觸發降規）。
- **raw 檔案類上限以二進位 MiB／KiB 定義**（沿用 `MAX_IMAGE_BYTES = 8 * 1024 * 1024` 慣例）：`MAX_RAW_BYTES_PASTE = 40 * 1024 * 1024`（**解碼前 guard，非記憶體上限**）；路徑型沿用 `readFileData` 的 8 MiB、不新增常數；直通門檻屬**原始檔** raw——`PASS_THROUGH_MAX_BYTES_PNG = 150 * 1024`、`PASS_THROUGH_MAX_BYTES_GIF = 1.2 * 1024 * 1024`；`PNG_REENCODE_OUTPUT_MAX_BYTES = 384 * 1024` 屬**重編輸出** raw（不是原檔）；品質階梯 `JPEG_QUALITIES = [85, 78, 70]`。

### 3.4 三路收件統一（＋`@mention` 選單收編、短路與競態防護）

**呼叫點歸屬明定**：`Composer` 無 `attachments` state，只做 DOM／檔案事件接取並向上回傳 raw bytes 或 paths；**全部正規化、去重、副檔名短路、預算扣減與 Tab 競態保護集中於 `App.tsx` 的單一收件入口**。

| 路 | 現況 | 改造 |
|---|---|---|
| paste | `Composer.onPaste` → `readAsDataURL` → `App.onPasteImages` | `Composer.onPaste` 取 `File.arrayBuffer()` → 傳 `{ bytes, name, declaredMime }[]` 給 `App` → `App` 統一 `normalizeImageBytes` ＋ `checkMessageBudget` 入 `attachments` |
| drop | `Composer.onDrop` → `droppedPaths` → `App.onAttachFilesPaths` | Electron 有路徑者傳 `paths` 給 `App`；`droppedPaths` 改成同時回傳 `{ paths, imageFiles }`（或 `onDrop` 直接判斷），把原始 `File` 一併帶上。**判斷「無真路徑」不可用 `!path`**：瀏覽器預覽沒有 preload bridge 時，L702 的 fallback 是 `file.name`（非空字串）；只有 Android `host-ws.ts` L773 的 `getPathForFile` 才回 `''`。正確條件是 `!window.AnyBuff?.getPathForFile || !path`。命中時圖片 `File` 取 `file.arrayBuffer()` 走同一 bytes 入口。`isPreview` 無 host 可送，維持 name-only、不讀 bytes |
| pick | `App.onAttachFiles` → `AnyBuff:selectFiles` → `App.onAttachFilesPaths` | 走同一路徑收件；對話框語意不動 |
| `@mention` 選單 | `Composer.selectFile` L628–634 → `App.onAttachFilesPath`（單數，L4180） | `classifyImageExtension(relPath)` 非 `not-image` 時轉交同一路徑收件：**保留 `path = relPath, isRelative = true`**，讀 bytes 時再 `resolveProjectPath(cwd, relPath)`。**不要改存絕對路徑**——否則與 `buildFinalPrompt` L2427 的 `a.path === rel` 去重鍵衝突，會多推一個相對路徑文字附件、重新吐出 `[unreadable]`。純手打 `@foo.png` 落入 `buildFinalPrompt`（L2417–2430）時對圖片副檔名改輸出引導佔位，不再餵給 `readProjectFile` |

關鍵實作紀律：

- **路徑型副檔名短路（在呼叫 `readFileData` 之前）**：先以 `classifyImageExtension(path)` 分類——
  - `unsupported-heic`（`.heic`/`.heif`）／`unsupported-tiff`（`.tiff`/`.tif`）→ 直接產生 `isImage: true`、無 `previewUrl`、帶 `skipReason` 的附件與可見提示，**不呼叫 `readFileData`**（避開 `handlers-files.ts` 回 `binary` 或 4 MiB `too-large` 導致走不到結構化提示的缺口）；
  - `supported`（`.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`/`.bmp`/`.avif`）→ 先依 **resolved absolute path** 去重（避免重複讀檔＋重編）→ `readFileData`（沿用 8 MiB 上限；`too-large`／`missing` 轉可見提示）→ `atob` 解回 `Uint8Array` → `normalizeImageBytes`（8 MiB 檔 base64 往返約 10.7 MB，桌面可接受，Android WS 列 Phase B 驗收）。
- **跨 Tab／跨專案非同步競態防護**：async 讀檔／解碼開始前捕捉 `const ingestDraftKey = draftKeyRef.current` 與 `const ingestCwd = cwdRef.current`；完成後若 `draftKeyRef.current !== ingestDraftKey`（使用者已切換 Tab／送出後 `bindTabToTask` 把 key 從 `tab:<id>` 改成 taskId）**或** `cwdRef.current !== ingestCwd`（desktop draft 在同一個 tab 內 retarget 專案，key 不變），放棄寫入當前 `attachments`，並以 `setNotice`／`[anybuff-image]` log 告知「圖片未附上」，不可靜默消失（比照 `App.tsx` `send()` L2698 的 guard）。
- **總預算扣減**：`App` 於寫入 state 時基於最新 `attachments` 呼叫 `checkMessageBudget(existing, { base64Chars, isImage })`（先收到的優先保留）；張數**只計** `isImage && !skipReason` 的既有附件＋本次 `isImage`，文字附件與 skip 附件不佔 8 張額度。超 `MAX_MESSAGE_BASE64_CHARS`（16_000_000 chars）或 `MAX_IMAGES_PER_MESSAGE`（8 張）→ 拒收新附件並以可見提示（`setNotice`／toast）告知。同 tick 連續完成的多個 async 請用**同步更新的 commit ref**（先 `pendingAttachmentsRef.current = next` 再 `setAttachments(next)`）做先到先贏，不要只依賴 render 才更新的 `attachmentsRef`。React StrictMode 下勿把 `setNotice` 等 side-effect 寫在 `setAttachments(prev => ...)` updater 內（改在 updater 外比對後觸發）。
- **附件去重鍵**：路徑型以 **resolved absolute path**（`a.isRelative ? absPath(cwd, a.path) : a.path`）去重；剪貼簿**不以 `name` 去重**——作業系統剪貼簿圖片常同叫 `image.png`，按 name 去重會把第二張不同截圖靜默丟棄（同 OmniChat D 的 `name|length` 誤刪教訓）。每張貼上各自建立附件，`path` 用單調計數器產生唯一合成鍵（`clipboard:<counter>`，只作 React key／移除鍵，不參與跨來源比對）；重複貼同一張圖由使用者自行移除，8 張／16M chars 預算仍兜底。`@mention` 附件保留相對 `path` 供文字 token 去重；`buildFinalPrompt` 的 mention 迴圈也要用同一套 resolved 比較，不可只比 `a.path === rel`。

### 3.5 觀測性（`[anybuff-image]` 前綴，沿用既有慣例）

```
[anybuff-image] normalize decision=pass-through|re-encode bytes=3123456→214877 dims=3840x2160→1568x882 wasPassThrough=true name=<basename>
[anybuff-image] skip code=image-unsupported-heic name=<basename>
```

嚴禁記完整路徑與 base64（隱私；對齊 `sdk/src/impl/image-generation.ts` 現行 log 紀律——只記 bytes 與 basename）。

### 3.6 與 ADR-43 的互動

`materializeAttachments` 收到的將是正規化後 bytes → task asset／manifest／`[Attached image IDs: …]` 機制全數不變、體積下降；runstate 內 user 圖 parts 變小 → 歷史重播與 checkpoint 磁碟成本直接下降（§1.1 #7）。

---

## 4. 分階段實作計畫（3 個獨立 PR）

### PR 1：核心模組＋純層與階梯測試（不含任何 UI 接線）

- **新增**：`desktop/src/renderer/src/utils/image-normalize.ts`（~300 行：純函式層＋支援可選 `codec` DI 的 `normalizeImageBytes`）、`desktop/test/image-normalize.test.ts`。
- **驗收**：§6.1 案例矩陣全綠；`classifyImage`（pass-through candidate＋單向降級）、`stripPngMetadataChunks`（denylist＋APNG＋異常退回＋`hadExif`）、`checkMessageBudget`（只計圖片、skip 不佔額度、結構型別不反向依賴 Composer）、`classifyImageExtension`、`computeScaledDimensions`（1px 夾限與極端長寬比幾何）與透過 DI 注入的編碼階梯／降邊迴路／PNG 專屬防反膨脹皆有自動化斷言。預設 codec 必須 lazy，`import` 本模組不得触碰 `createImageBitmap`／`OffscreenCanvas`。

### PR 2：收件統一接線＋缺口修復＋總預算＋競態防護＋log

- **修改**：`Composer.tsx`（`Attachment` 擴充 `mediaType`/`base64Chars`/`skipReason`；`onPaste` 改傳 raw bytes；`onDrop` 補無路徑圖片 `File` 退回 bytes 入口；附件條對 `skipReason` 顯示警告 icon＋tooltip）、`App.tsx`（統一收件入口覆蓋 `onPasteImages`／`onAttachFilesPaths`／`onAttachFilesPath`；剪貼簿附件以唯一合成鍵 `clipboard:<counter>` 建立、**不以 name 去重**；HEIC/TIFF 副檔名短路並標 `isImage: true`、無 `previewUrl`；`draftKeyRef`＋`cwdRef` 競態檢查與丟棄提示；`checkMessageBudget(existing, { base64Chars, isImage })`＋同步 commit ref；`buildImageContent` 直接消費 `att.mediaType` 與跳過 `skipReason`；`buildFinalPrompt` **先判 `skipReason` 再判 `isImage`**、mention 去重改用 resolved absolute path、手打 `@foo.png` 輸出引導佔位）、（可選）`main/index.ts` selectFiles filters。`onAttachFilesPaths` 等新 `useCallback` 的依賴要含 `cwd`（目前是 `[]`）。
- **驗收**：貼圖／拖放（含無路徑 fallback）／選圖／`@mention` 選單附圖皆為正規化 bytes；同名不同圖的連續貼上各自保留（不被去重誤丟、`path` 唯一）；選圖與 `@` 圖片實際送模型（缺口關閉）且 **prompt 不出現同一張圖的 `[unreadable]` 重複文字附件**；`Attachment.mediaType` 寫定且 `buildImageContent` 不再重 sniff；路徑型 `.heic`/`.tiff` 短路產生結構化提示而非 `binary` 錯碼；`skipReason` 在附件條可見、`buildFinalPrompt` 走 skip 分支；PNG `eXIf` 樣本走重編而非直通；超預算收件被可見拒收且只按圖片計數；快速切 Tab／送出瞬間不汙染、不靜默丟棄附件（有 notice／log）；`[anybuff-image]` log 齊備。「貼圖 40 MiB vs 路徑型 8 MiB 閘不一致」（§1.2）列為 PR2 觀察項，本計畫不擴權。`bun --cwd desktop run typecheck` 與 `desktop/test/` 全套通過（`composer-draft`、`chat-nav`、`export-conversation` 等既有測試零回歸；`composer-queue-first.test.tsx` 的 `base` props 記得補新 callback）。

### PR 3：文件同步＋手動 smoke

- **修改**：指南（§1.3 文件地圖登記本計畫、§5 維護帳本新增 ADR-44 列、§6 功能表「圖片附件」列更新）、`AGENTS.md` 不需動（無上游面改動）。
- **驗收**：§6.2 手動 smoke 表 10 項全過（desktop 實機；Android Phase B 同一份 renderer 含 `readFileData` WS 傳輸與 WebView 拖放列入 Phase B 驗收單）。

### P1／P2（本計畫不實作，僅登記）

- **P1**：`view_image` 降階 shell seam（ADR-44-6，另立 ADR）**＋`sdk/src/impl/image-generation.ts`（L1142／L1171）`view-too-large` 錯誤訊息升級**（v1.4 從 P0 移入，守住 P0 零觸碰 `sdk/`）；`generate_image` edit 來源 4×20 MB multipart 對中轉的實測與上限收緊評估；**歷史媒體治理（v1.2 裁定為必要項，詳見 §7 第 6 點）**：原樣移植上游 `packages/agent-runtime/src/util/tool-images.ts`（`capToolResultImages`——零依賴純函式、只吃 `Message[]`，掛 `run-agent-step.ts` 每步 history；AnyBuff agent-runtime 同構，近乎原樣可移植）為**獨立小 PR**（不綁本計畫 PR1–3，或與 ADR-44-6 shell seam 同批落地）；觸及 `packages/agent-runtime` 上游檔案，需新 ADR 登記（此檔移植後與上游同源，是唯一「越移植越省 sync 成本」的檔案）。opencode `boundMedia` 位元組滯回與 `MediaLimit` 學習層列為 `[anybuff-image]` 觀測後的後續擴充，首版不做。
- **P2**：per-provider 動態規格（Claude 高解析 2576、Gemini HEIC 直通、OCR profile）；MCP 工具圖預算；provider 錯誤學習式上限（opencode `MediaLimit` 層的繁重度較高，先觀察）。

---

## 5. CI 驗證指令

```bash
bun --cwd desktop run typecheck                  # tsconfig.web.json 覆蓋 renderer（不含 desktop/test）
bun test desktop/test/image-normalize.test.ts    # 單檔（從 repo root；實測有效）
# 或：cd desktop && bun test test/image-normalize.test.ts
bun --cwd desktop test                           # desktop 全套回歸（2026-12-16 實測：416 pass／0 fail／41 files；新增本檔後 42 files）
```

**不要用** `bun --cwd desktop test test/image-normalize.test.ts`：desktop 的 `test` script 是 `bun test test/`，額外參數會被附加成 `bun test test/ test/image-normalize.test.ts`，`test/` 這個 filter 已匹配全部，結果仍是整套（實測 416 tests）。

`desktop/demo-project/src/calculator.test.js` 使用 `node:test` 的 `expect().toBe`，只有直接從 desktop 根目錄跑 `bun test` 才會被發現；上面的 CI 指令不含它，勿把該 fail 計入本計畫回歸。

無需 `build:sdk`／`build:host-core`（本計畫不觸碰 `sdk/`／`packages/`）。

---

## 6. 測試與驗收矩陣

### 6.1 自動化案例（`desktop/test/image-normalize.test.ts`）

| # | 案例 | 斷言 |
|---|---|---|
| 1 | base64 膨脹邊界 | raw 樣本 `3_400_000` bytes → `base64EncodedLength = 4_533_336` chars > `MAX_SINGLE_IMAGE_BASE64_CHARS`（4_500_000）→ 觸發降規（斷言值直接 import 自 `VISION_IMAGE_SPEC`，與常數同源）；公式對 `bytes % 3 ∈ {0,1,2}` 三態正確 |
| 2 | JPEG 一律重編 | 80 KiB ≤1568px JPEG → `classifyImage` 回 `re-encode`（不走直通，天然清除 EXIF/GPS 與 orientation） |
| 3 | 小 PNG denylist 直通＋APNG 保留 | ≤150 KiB 且無 `eXIf` 的 PNG 經 `stripPngMetadataChunks` 回 `{ bytes, hadExif: false }`，剝除 `eXIf`/`tEXt`/`iTXt`/`zTXt`/`tIME` 後直通；`IHDR`/`IDAT`/`tRNS`/`cICP` 及 APNG 的 `acTL`/`fcTL`/`fdAT` 原樣保留、長度只減不增。另以帶 `eXIf` 的 PNG 斷言 `hadExif: true`、不直通、降級 `re-encode`（方向由 Chromium bake） |
| 4 | WebP 一律重編 | 任意大小（含 ≤1.2 MiB 小檔）的靜態與動畫 WebP 皆走 `re-encode`（不維護 RIFF chunk scanner） |
| 5 | 大 PNG 轉向與 384 KiB 門檻 | >150 KiB PNG 進 `re-encode`；以 DI codec 驗證不透明 PNG **重編輸出** ≤`PNG_REENCODE_OUTPUT_MAX_BYTES`（384 KiB）保留 PNG、>384 KiB 改落 JPEG 階梯 `85→78→70`（斷言比較的是輸出 bytes，不是原檔） |
| 6 | 真透明 PNG 與降邊迴路 | 以 DI codec 驗證 `hasAlpha` → 先 PNG，超 4.5M chars 改白底 JPEG 階梯並標記 `wasAlphaFlattened: true`；q70 仍超標則 ×0.8 降至 768px，仍超標回 `skip('image-unreachable-size')` |
| 7 | PNG 專屬防反膨脹（隱私防線） | 未縮邊 PNG 重編結果 ≥ `stripPngMetadataChunks(raw).bytes`、`hadExif: false` 且在上限內 → 取 stripped bytes；`hadExif: true` 時**不得**回退原檔。並斷言 **JPEG／WebP 即使重編變大也絕不退回原 bytes** |
| 8 | 像素炸彈（預檢＋AVIF 複檢） | PNG/JPEG/WebP/GIF 的 16385×100、8500×8500（>64 MP）→ 解碼前 `reject('image-too-many-pixels')`；AVIF 樣本無免解碼尺寸，以 DI codec 驗證解碼後 >64 MP 立即 `close()` 並回 `skip('image-too-many-pixels')` |
| 9 | HEIC／TIFF（bytes＋副檔名短路） | `ftyp` `heic`/`heix`/`hevm`/`hevs` 與純 `mif1`（無 compatible `avif`）樣本 → `reject('image-unsupported-heic')`、`II*` 樣本 → `reject('image-unsupported-tiff')`；`classifyImageExtension` 對 `.heic`/`.heif`/`.tiff`/`.tif` 回對應短路類別 |
| 10 | GIF 門檻分支 | ≤1.2 MiB 且 ≤1568px 動畫 GIF → `pass-through`（原樣保留動畫）；>1.2 MiB 或 >1568px → `re-encode`（解第 0 幀） |
| 11 | 宣告 mime 與 magic 不符 | declared `image/png` 實為 JPEG → `sniffImageInfo` 判為 `image/jpeg`，輸出 `mediaType` 寫定為最終格式（收件定型，送出不重 sniff） |
| 12 | 尺寸解析正確性 | 樣本 bytes 的 `sniffImageInfo().width/height` 與已知值一致（PNG IHDR／JPEG SOF／WebP VP8X·VP8L·VP8 三變體／GIF header）——對照 `sdk/src/impl/__tests__/image-bytes.test.ts` 既有案例移植 |
| 13 | 總預算 | `checkMessageBudget` 只累計 `isImage && !skipReason` 的附件張數與 `base64Chars`；文字附件與 skip 附件不佔 8 張。既有圖片 `base64Chars` ＋本次 `next.base64Chars` 超 `MAX_MESSAGE_BASE64_CHARS`（16_000_000 chars），或既有圖片數＋本次 `next.isImage` **超過** `MAX_IMAGES_PER_MESSAGE`（8 張）→ `{ ok: false, code: 'image-budget-exceeded' }`（剛好 8 張仍放行） |
| 14 | 結構異常與 eXIf 退回 | 截斷 PNG chunk／越界長度／缺 `IEND` → `stripPngMetadataChunks` 回 `null` → 退回 `re-encode`／`skip`；帶 `eXIf` 的合法 PNG 回 `hadExif: true` → 退回 `re-encode`。兩者都絕不產出半截或未 bake 方向的 bytes |
| 15 | 規格常數快照 | `VISION_IMAGE_SPEC` 對 §2 表逐項斷言（含 `JPEG_QUALITIES`、`PASS_THROUGH_MAX_BYTES_PNG`、`PASS_THROUGH_MAX_BYTES_GIF`、`PNG_REENCODE_OUTPUT_MAX_BYTES`） |
| 16 | 格式決策矩陣＋副檔名分類 | BMP（`BM`）／AVIF（`ftyp` major `avif` 與 major `mif1` + compatible `avif` 兩種樣本）→ `re-encode`；TIFF（`II*`）→ `reject('image-unsupported-tiff')`；HEIC brands（`heic`/`hevm`/`mif1` 等）→ `reject('image-unsupported-heic')`；`classifyImageExtension` 涵蓋 `@codebuff/common` 全部圖片副檔名＋overlay `.avif`/`.heic`/`.heif` 並正確排除 `.svg`/`.ico`/`.ts` |
| 17 | 剪貼簿同名不同圖 | 兩張都叫 `image.png`、bytes 不同的貼圖 → 建立兩個附件且 `path` 唯一（`clipboard:<counter>`）；移除其一後另一張保留；不以 name 去重 |
| 18 | 縮放幾何與 1px 夾限 | `computeScaledDimensions`：`4000×3000→1568×1176`、`1272×2800→712×1568`、`400×9000→70×1568`、`100×20000→8×1568`、`1×20000→1×1568`、`20000×1→1568×1`；任何輸入的輸出寬高皆 ≥1、只縮不放大 |

### 6.2 手動 Smoke 驗收表（desktop 實機，PR3）

| # | 驗收項目 | 預期結果 |
|---|---|---|
| 1 | 貼上 4K 不透明 PNG 截圖問輕量中轉模型 | `[anybuff-image]` 顯示 re-encode；請求 body 顯著縮小（JPEG 數百 KB）；不再 413／逾時 |
| 2 | 貼上小 PNG 文字截圖（≤150 KiB）與小 JPEG（約 80 KiB） | 小 PNG 走 denylist 直通、無 `tEXt`/`eXIf` 殘留；小 JPEG 一律走 q85 重編（非直通）、EXIF 零殘留、文字清晰 |
| 3 | 貼上帶 GPS 與旋轉方向（Orientation=6）的手機 JPEG 照片 | 預覽與送出方向正確、送出 bytes 無 EXIF/GPS（用檢視器驗 metadata） |
| 4 | 拖放／檔案選擇器／`@mention` 選單附圖後發問 | 模型實際「看到」圖並正確描述（缺口關閉的端到端證明）；prompt 不出現同一張圖的 `[unreadable]` 重複文字附件；快速貼圖並切 Tab 不汙染目標 Tab |
| 5 | 一次貼 10 張大圖（每張接近單張上限）與 10 張小圖 | 大圖依 16M chars 總預算在第 4 張左右即可見拒收；小圖依 8 張上限在第 9 張起拒收。兩者都不可靜默丟棄，已收的完整送出 |
| 6 | 貼透明 PNG（小／大各一）與小 APNG | 小透明 PNG 保透明直通；大透明 PNG 先試 PNG、超限白底 JPEG；小 APNG 直通不降級 |
| 7 | 貼上與拖放／選檔 HEIC、TIFF 檔 | 兩路皆直接顯示結構化提示（路徑型走副檔名短路、非 `binary` 錯碼），附件條有警告 icon＋tooltip，不 crash、不送出、不 400 |
| 8 | 佇列編輯＋重送含圖訊息 | 佇列重烘不重複壓縮也不重 sniff（log 只有一次 normalize）、模型兩次看到同一圖（bytes 穩定） |
| 9 | 貼上小動畫 GIF（≤1.2 MiB）與大 GIF 各一 | 小者原樣直通、動畫保留（log pass-through）；大者只送第 0 幀 JPEG（log re-encode） |
| 10 | 貼上帶 `eXIf` 方向的 PNG（≤150 KiB） | 不走直通（log re-encode）；預覽與送出方向正確、`eXIf` 零殘留 |

---

## 7. 風險、取捨與後續擴充

1. **attach-time 後沒有「送原圖」選項**：刻意取捨（亦不加 YAGNI `normalize=true` 旗標）。attach-time 換來的是預覽誠實、bytes 穩定、收件一次定型 `mediaType` 與單次編碼。
2. **OpenAI/Gemini 高解析場景被壓到 1568；小 JPEG 多一次 q85 重編**：單一規格＋放棄手寫 JPEG 去段的刻意取捨。OpenAI 高細節在 2048 內有細節優勢（P2 以 provider-aware spec 放寬）；小 JPEG q85 重編在 chat vision 場景下畫質差異可忽略且不增加 vision token，換來刪除 ~200 行高風險位元組解析與零靜默損壞面。
3. **HEIC 結構化拒絕**：比現況（原樣送→provider 400）是淨改善；上游 freebuff 對同類問題（BMP/TIFF）的註解明說：「no provider decodes them — the request 400s … and because clients replay their history, so does every later turn of that thread」——freebuff 以 CLI 端 jimp 轉碼 PNG 解決，AnyBuff renderer 對無法解碼的 HEIC 選擇結構化拒絕（與 opencode 對不可解碼格式的 `DecodeError` 語意相同；opencode 對 HEIC 則刻意原樣放行，Gemini 直通紅利列 P2）。對「Chromium 可解碼但 provider 不收」的 BMP/AVIF，本計畫選擇**重編**轉出 provider 可收的 JPEG/PNG（freebuff「轉碼解決」論證的延伸）；「本地不可解碼」的 TIFF/HEIC 才結構化拒收（路徑型由 renderer 副檔名短路處理，不落入 `handlers-files.ts` 的 `binary` 拒收）——完整格式×路由見 §3.2 格式決策矩陣。
4. **動圖 GIF／WebP／AVIF 超標只送第 0 幀**：與 OmniChat `decodeFrame(0)` 同理；GIF 在門檻內直通保留動畫，超標或動畫 WebP/AVIF 則解碼第 0 幀重編。GIF 在現行管線本就只是碰運氣直通。
5. **隱私是淨賺，且不引入手寫 parser 的靜默壞檔面**：JPEG/WebP 一律走重編天然剝除全量 EXIF/GPS/XMP（且嚴禁防反膨脹退回原檔）；PNG 直通僅允許經 denylist 剝除 `eXIf`/`tEXt`/`iTXt`/`zTXt`/`tIME` 且 `hadExif: false` 的 bytes（帶 `eXIf` 一律重編 bake 方向）；GIF 標準格式無 EXIF/GPS，Comment/XMP 應用擴充的殘餘面本版接受（§ADR-44-4）——完整補上現況「直送 EXIF」的隱私洞，同時不引入任何可能靜默損壞位元組的手寫 JPEG parser。
6. **跨輪歷史治理（v1.2 裁定為必要項——與本計畫正交，不被取代；藍圖見附錄 C）**：兩個上游都已在 engine 端做歷史圖片治理——freebuff `capToolResultImages`（16 張/16M chars 觸發 → trim 回 8 張/8M chars；detach 時改寫舊 tool result 文字告知模型「重讀才能再看」；批次 trim 讓 prompt cache 每 8 張圖只失效一次；user 附件不受治理）、opencode `boundMedia`（圖片 25MB 觸發 → 15MB 目標的滯回窗口；從最舊開始丟到目標線，取代點只在跨越 (trigger−target) 時移動，保 prompt cache）＋ `MediaLimit` 學習層（解析 provider 拒絕訊息學習 per-route/per-session 上限）。AnyBuff 兩者皆無，`view_image`／MCP 工具圖正走同一條 OOM 路徑（freebuff 2026-11-11 事故：127–216 張圖把 Cloud runner 從 1.2 GB 推到 8 GiB、OOM ×9、每次連累 ~35 turn）。**為何本計畫不能取代它（正交性）**：(1) 對象不同——本計畫的正規化只覆蓋 renderer 收件的使用者附件；工具結果圖在 run 內由 agent-runtime 產生並直接寫入 transcript，**完全不經過收件路徑**，正規化碰不到；(2) 問題不同——正規化壓低單張常數，治理設定歷史成長上界；上游事故根因不是單張大，而是「永不驅逐」（token-counter 對圖平坦估算，compaction 永不因圖觸發、每請求全量重播）；(3) 正規化反而會掩蓋治理的必要性——每張壓到 ~200–300 KB 後更容易無感累積幾十張而「看起來不大」。opencode 也是兩層都做（admission 正規化＋per-request `boundMedia`）。**移植裁定（v1.2）**：原樣移植 `tool-images.ts` 為獨立小 PR（或與 ADR-44-6 shell seam 同批），門檻數字先原值（16/8 張、16M/8M chars 為上游 12 MB 級 Cloud read 設計），依 `[anybuff-image]` 觀測再調；保留「批次 trim 16→8」哲學（detach 改寫會 invalidate 其後的 prompt cache），落實時跑 ADR-22 parity 測試驗證與壓縮路徑（ADR-37）無交互污染；detach 文字屬普通 tool result 內容，不涉 ADR-24 `<system>` 剝除。`MediaLimit` 學習層不做於首版。
7. **效能**：1568px 級 `createImageBitmap`+`convertToBlob` 在 Chromium 為 <100ms 量級、每附件一次性；對比 OmniChat 純 Dart Isolate 的 1–2s（§8.1），這是 AnyBuff 架構的紅利。
8. **失效半徑**：砍掉手寫 JPEG 去段後，正規化失敗的所有路徑（解碼失敗、PNG chunk 結構損壞、超像素、超預算、不支援格式）都**可偵測且收斂到「附件保留、像素不送、可見佔位」**——不新增任何能炸掉 run 的新代碼路徑。**唯一例外是 pass-through 的完整性驗證**：`stripPngMetadataChunks` 只驗 signature／chunk 邊界／IHDR／IEND，不驗 chunk CRC；GIF 只驗 header。已損壞或截斷的檔案可能直通（瀏覽器預覽通常同時失敗，provider 端兜底）；本版接受此殘餘風險，若要收緊可對 ≤150 KiB PNG 加 CRC32（約 20 行）或直通前做一次 `createImageBitmap` 驗證。
9. **已知殘餘風險（集中登錄，供後續收緊）**：
   - PNG 直通只驗結構、不驗 CRC；GIF 直通只驗 header（§7.8）。
   - GIF89a 的 Comment／XMP Application Extension 可夾帶文字，本版不剝除（ADR-44-4）。
   - PNG denylist 保留 `iCCP`／`cICP` 等色彩 chunk（非識別資訊）；若要更嚴格可改白名單。
   - 瀏覽器預覽的拖放 fallback 是 `file.name`，實作必須以 `!window.AnyBuff?.getPathForFile` 判斷（§3.4），否則會把檔名當路徑送 IPC。
   - 手打 `@foo.png` 的 mention 解析沿用 `text.split(/\s+/)`，檔名含空白會被切斷——既有行為，本計畫不改。
   - Android WebView（Phase B）的 `createImageBitmap`／`OffscreenCanvas`／`convertToBlob` 支援度尚未實測，桌面 PR 不因此阻塞。
10. **最終 body bytes 上限不在 renderer**：本計畫只保證圖片預算（單張 4.5M chars／訊息 16M chars）；文字、工具 schema、system prompt 與最終 JSON body bytes 由 SDK／transport 負責。OmniChat B 的 32 MiB body cap 對圖片而言是 dead code（16M chars 會先觸發），若日後要做屬 SDK 層獨立計畫，不在 renderer 重複。
11. **P2 觀察：解碼時縮放**（`createImageBitmap` 的 `resizeWidth`／`resizeHeight`）：64MP RGBA 峰值約 256 MB，桌面短暫可接受；解碼時直接縮理論上可降峰值，但與 `imageOrientation: 'from-image'` 的交互在 Chromium 版本間有風險（OmniChat G 要求 8 種 orientation × 非正方形驗證），列 P2 記憶體量測後再議，不進 P0。

---

## 附錄 A：OmniChat 概念 → AnyBuff 對照表

| OmniChat 概念 | AnyBuff 對應／取捨 |
|---|---|
| `VisionImageCodec`（codec 核心） | `desktop/src/renderer/src/utils/image-normalize.ts`（Chromium canvas 取代 `package:image`） |
| `VisionImageTarget`×`VisionImageProfile` 三維矩陣 | **單一保守 spec**（ADR-44-2）——AnyBuff 內部單一 wire 形狀，不需要 4 transport × 3 profile |
| `VisionRequestImagePlanner`（整請求規劃） | 不需要；`App` 收件時逐附件 `normalizeImageBytes`＋`checkMessageBudget`（§3.4） |
| `ToolImagePlan`（工具結果圖預算） | P1 `view_image` seam（ADR-44-6）；P0 隔離 |
| OCR `ocr` profile | N/A（AnyBuff 無 OCR 服務） |
| Assistant 本地圖四協議契約（ADR-7） | N/A（AnyBuff 不 inline 本地 Markdown 圖進訊息） |
| 移除 `inlineLocalImages` 前置編碼 | AnyBuff 本就無此前置；單一編碼時機直接設在 `App` 收件 |
| `[image:path]` marker 與 Claude 歷史缺口修補 | N/A（AnyBuff 附件走 multimodal parts，無 marker 解析面） |
| Newest-First 整請求預算＋`[earlier image omitted]` | 單則收件預算（`App` 拒收）；跨輪歷史策略 P1/P2 另議（§7.6） |
| `data:` URI 驗證／magic 校驗 | 收件時一次 magic 校驗並寫入 `Attachment.mediaType`；`buildImageContent` 直接消費、不再重 sniff（§3.1） |
| 64MP 防炸／防反膨脹／EXIF 清理 | 64MP 預檢（AVIF 解碼後複檢）；PNG denylist 去段＋PNG 專屬防反膨脹；JPEG/WebP 一律重編天然清 EXIF（放棄手寫 JPEG 白名單去段） |
| HEIC：Gemini 直通／其他協議降級 | P0 一律結構化拒絕（路徑型副檔名短路）；Gemini 直通列 P2（renderer 無 target 資訊） |

## 附錄 B：證據索引（file:line）

| 主張 | 證據 |
|---|---|
| 貼圖零處理 | `Composer.tsx` L788–818（`readAsDataURL` L802） |
| base64 原樣送出 | `App.tsx` L2569–2596（L2583 `previewUrl.slice(commaIdx + 1)`） |
| 選圖／拖放／`@mention` 圖片不送模型 | `App.tsx` `onAttachFilesPaths`／`onAttachFiles` L4141–4178、`onAttachFilesPath`（單數）L4180–4186、`buildFinalPrompt` L2417–2458、`buildImageContent` L2574 `continue`；`Composer.tsx` `selectFile` L628–634、`onDrop` L749–760；`fs-utils.ts` `readProjectFile` L60–78 |
| 非 Electron 拖放無路徑 | `desktop/src/renderer/src/host/host-ws.ts` L773（`getPathForFile: (_file: File) => ''`） |
| `readFileData` 不含 heic/tiff 且回傳 base64 | `packages/host-core/src/channels/handlers-files.ts` L39–49（`IMAGE_EXTENSIONS`）、L51–53（`MAX_IMAGE_BYTES = 8 MiB`）、L95（`buffer.toString('base64')`） |
| host 直通 | `packages/host-core/src/run/start-run.ts` L1095–1099、L1420–1422 |
| SDK 硬閘無降階 | `sdk/src/impl/image-generation.ts`（`MAX_INPUT_BYTES = 20 MB`／`MAX_VIEW_BYTES = 8 MB`；`view-too-large` L1142／L1171） |
| 持久化衛生≠輸入正規化 | `sdk/src/impl/image-media-sanitize.ts` 檔頭註釋 |
| 唯一壓縮碼在 cli/ | `cli/src/utils/image-handler.ts` L45–46（`COMPRESSION_QUALITIES`）、L112–164（`compressImageToFitSize`）；`common/src/constants/images.ts` L49–50 |
| 預覽 8MB 閘 | `desktop/src/renderer/src/host/host-ws.ts` L700–701；`packages/host-core/src/channels/handlers-files.ts` L51–53（`MAX_IMAGE_BYTES` 作用於 `stat.size` 原檔，base64 在其後） |
| 免解碼尺寸嗅探既有實作 | `sdk/src/impl/image-bytes.ts` `detectImage`；`sdk/src/impl/__tests__/image-bytes.test.ts` |
| 圖 parts 在歷史中重播 | user 圖 parts 型別 `packages/host-core/src/run/start-run.ts` L891–892（`content?: Array<{ type: 'image'; … }>`）；`agents/context-pruner.ts` L965–975（壓縮時保留最後有圖 user 訊息的圖 parts） |
| SDK 只修過編碼 bug | `sdk/src/__tests__/image-request-body.test.ts` L9；`packages/llm-providers/src/openai-compatible/chat/convert-to-openai-compatible-chat-messages.ts` L39 |
| ADR-43 seam 佔號 | `sdk/src/impl/image-generation.ts` 檔頭（「ADR-43 draft」）；`desktop/src/preload/index.ts` L49（`image?` 註記 ADR-43） |

## 附錄 C：上游做法實測（2026-12-16，淺層 clone 逐檔查證）

> 調查方法：`git clone --depth 1` 兩個上游 repo 至 temp 目錄（唯讀調查，未動 AnyBuff 工作樹），ripgrep 定位圖片相關檔案後逐檔閱讀。行號以 clone 當下 HEAD 為準。

### C.1 CodebuffAI/freebuff（上游引擎；AnyBuff `cli/` 快照的同源但更新）

| 機制 | 位置 | 做法 |
|---|---|---|
| 使用者附件壓縮 | `cli/src/utils/pending-attachments.ts` → `image-handler.ts` | **attach-time** `processImageFile`：jimp 品質階梯 `[85, 70, 50, 30]` ＋迭代 resize，壓到 `MAX_IMAGE_BASE64_SIZE = 1 MB`（raw ~768 KB，激進）為止；單檔上限 `MAX_IMAGE_FILE_SIZE = 10 MB`、多圖總量 `MAX_TOTAL_IMAGE_SIZE = 5 MB`；結果**快取**（attachment note: `'compressed'`），送出時不再處理 |
| Provider 不支援格式 | `common/src/constants/images.ts` `PROVIDER_IMAGE_MEDIA_TYPES`（png/jpeg/gif/webp） | BMP/TIFF 會被偵測為圖但 **provider 不解碼 → 400，且客戶端重播歷史讓每一輪都 400** → CLI 端以 jimp **轉碼成 PNG**；jimp 讀不了 → 結構化錯誤「Convert it to PNG or JPEG and try again.」；常數註解另指 chat completions 路由有最後防線（「the chat completions route strips whatever slips through」） |
| 工具結果圖治理 | `packages/agent-runtime/src/util/tool-images.ts`；掛載點 `run-agent-step.ts` L443（每步對 history 跑） | `capToolResultImages`：`MAX_ATTACHED_TOOL_IMAGES = 16`／`MAX_ATTACHED_TOOL_IMAGE_CHARS = 16M` 觸發 → 保留最新 `8` 張／`8M` chars；較舊 tool result 的 media part 移除、文字改寫「No longer attached: only the most recent images stay in the conversation. Read the file again to look at it.」；**批次 trim**（窗口長到 16 再掉回 8）讓 prompt cache 每 8 張圖只失效一次；**user 附件不受此治理** |
| `read_files` 附圖 | `tools/handlers/tool/read-files.ts` | 每次 call 最多 4 張（`MAX_IMAGES_PER_READ_FILES_CALL = 4`）；以 `[IMAGE] <mime>, <KB> KB. The image is attached after this result.` 文字條目＋media part 附上；超出者回 `FILE_READ_STATUS.ERROR`「attaches at most 4 images per call. Read this image in a later call.」；`[IMAGE]` 前綴被 compaction 計為「模型看過的圖」（讀狀態條刻意不用該前綴） |
| 事故教訓 | `tool-images.ts` 檔頭註解 | 2026-11-11：轉錄掃描出席表的 chat 一次讀 4 頁圖，歷史累積 127–216 張；token-counter 對圖**平坦估算**（compaction 永遠不因圖片體積觸發）、每請求全量重播 → Cloud runner 1.2 GB→8 GiB OOM ×9，每次連累 ~35 turn |
| 傳輸層 | `sdk/src/impl/__tests__/gzip-request-body.test.ts` 等 | request body HTTP gzip（傳輸壓縮，非圖片重編） |

**freebuff 沒有的**：直通判定（除 fits 小圖外一律重編/轉碼）、EXIF 隱私論述、per-provider 規格、請求級預算（僅多圖總量 5 MB 常數）、resize 之外的品質控制。

### C.2 anomalyco/opencode（v2.5.1 dev；`packages/core`）

| 機制 | 位置 | 做法 |
|---|---|---|
| 正規化 service | `src/image.ts` ＋ `src/image/photon-normalize.ts`（photon-rs WASM resizer） | 可配置 `Limits`（預設 `autoResize: true`、`maxWidth/maxHeight: 2000`、`maxBase64Bytes: 5 MB`）；photon 解碼 → fits 判定 → **直通（Unchanged）**：fits 的非 PNG 圖直接放行（**不做 metadata 清理**）；PNG 直通門檻＝base64 ≤ `384 KB` 或 ≤256×256；fits 的不透明大 PNG → 嘗試 JPEG q80，**只有更小才換**（防反膨脹）；不 fits → ×0.75 階梯（Lanczos3）× JPEG 品質 `[80, 70, 55, 40]`，透明/小圖 PNG 優先、非透明 JPEG 優先；`hasTransparency` 為 64×64 網格採樣（alpha<250 比例 >5%）；全滅 → `SizeError`（攜帶尺寸與上限，模型可讀） |
| 收件時機 | `src/session/prompt.ts` `materializeAttachment` → `normalizeImageAttachment`（L164–177） | **attach-time**：附件進 session 時正規化並 stage 儲存（「Stored blob bytes were normalized when first admitted, so a `media:` ref re-admits them unchanged」）；`ResizerUnavailableError`（無 WASM）→ catch 後**原樣放行**（降級不拒絕） |
| Resizer seam | `src/image.ts` `Resizer` 型別 | workerd 等無 WASM 的 runtime 由 **host 注入** resizer callback；回 `undefined`＝原樣（仍受 `maxBase64Bytes` 管制）；輸出 mime 限 png/jpeg/gif/webp——**與本計畫 ADR-44-6 的 shell seam 同構的先例** |
| 可正規化格式 | `prompt.ts` L22–23 `RESIZABLE_IMAGE_MIMES` | png/jpeg/gif/webp/bmp；**HEIC/AVIF 刻意不在清單 → 原樣送 provider**（與本計畫的結構化拒絕相反，取捨討論見 §7.3） |
| 請求級媒體預算 | `src/session/model-request.ts` `boundMedia`（L364 起） | 圖片 `25 MB 觸發 → 15 MB 目標`（滯回）、音視訊 `60 MB/4 張 → 30 MB/2 張`；**從最舊開始丟到目標線**，取代點只在累積跨越 (trigger−target) 時移動——「replaced prefix, and with it the provider's prompt cache, stays the same between cuts」（與 freebuff 批次 trim 同一哲學） |
| 移除佔位 | 同檔 `IMAGE_REMOVED`（L60） | 「[This image was removed to reduce the request size and is no longer visible. **Do not make claims about its contents from memory.** If needed, retrieve it again with an available tool or ask the user to attach it again.]」——防幻覺指令比 freebuff 的 detach 文字完整 |
| 學習式上限 | `src/session/media-limit.ts` `MediaLimit` | 解析 provider 拒絕訊息（`too many images`／`maximum N images` 等 regex 族）**學習** per-route（provider/model/baseURL）與 per-session 張數上限；target＝75% 觸發值（保快取 headroom）；413 後 `recordPayloadFailure` 收緊 bytes；compaction 後 `clearSession` 重置 |
| 工具讀圖 | `src/tool/read-filesystem.ts` | `MEDIA_MIMES`（png/jpeg/gif/webp/pdf）→ media part 直送（與 freebuff `read_files` 同位；**無壓縮**，靠收件端正規化＋請求級預算兜底） |
| xAI 特例 | `model-request.ts` L154–155 | xAI 只收 png/jpeg/webp（GIF → `invalid_image` 且 stored image 每輪失敗）→ 特別清單剛性管制 |
| 魔術嗅探 | `src/mime.ts` | PNG/JPEG/GIF/BMP magic bytes → 修正宣告 mime（與本計畫 §3.2 第 2 步同語意） |

**opencode 沒有的**：直通前的無損 metadata 清理（fits 直通保留 EXIF）、provider 專屬 tile 規格（2000×2000 一刀切）、Claude 1568 語意。

### C.3 對本計畫的輸入（已回寫正文）

1. **attach-time 正規化獲雙重上游先例**（freebuff CLI 快取、opencode session 收件）→ ADR-44-1 新增第 5 點。
2. **歷史媒體治理從「另議」升級為 P1 候選，再於 v1.2 裁定為必要項**：兩上游的 cap/trim 機制＋freebuff OOM 事故→ §7.6 改寫、§4 P1/P2 同步；2026-12-16 維護者確認本計畫實作後**仍需移植** `tool-images.ts`（兩者正交——正規化管第一哩、治理管歷史成長上界），移植形態與調整點見 §7 第 6 點。
3. **HEIC 論據補強**：freebuff 對 BMP/TIFF 的「400 且每輪重播」註解→ §7.3 改寫。
4. **規格數字對照**：freebuff 1 MB base64/張（激進）｜opencode 2000×2000/5 MB base64（寬鬆）｜本計畫 1568 長邊/4.5 MB base64（居中、貼 Claude tile）——**維持不變**。
5. **差異化保留**：本計畫的隱私清理（PNG denylist chunk 去段＋JPEG/WebP 一律重編天然清 EXIF/GPS）在兩個上游間取得更佳平衡——opencode 的 fits 直通會保留 EXIF，freebuff 則全量無差別重編連小型 PNG 截圖與動畫 GIF 也不保留；本計畫保留 PNG/GIF 緊湊直通的同時徹底消除 EXIF/GPS 外洩且免維護手寫 JPEG parser。
6. **《OmniChat 圖片正規化管線優化計畫》（2026-12-16）交叉評估**：只有 2 項納入——(a) 其 D 的「`name|length` 誤刪同檔名不同內容」教訓，對照出本計畫 `clipboard:${name}` 的同類風險 → 改唯一合成鍵、不以 name 去重（§3.4、§6.1 #17）；(b) 其 G 的極端長寬比幾何案例 → `computeScaledDimensions` 短邊 1px 夾限（§3.1、§6.1 #18）。OCR 快取／上傳去重／MCP 磁碟 store／磁碟快取／32 MiB body cap 因其 Flutter 架構不對應，或本計畫已有更嚴預算，判定不納入；`heim`/`heis`/`hevm`/`hevs` brands 兩份計畫獨立得出同一結論（§3.1）。
