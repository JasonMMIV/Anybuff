# AnyBuff 內建生圖工具（`generate_image` / `view_image`）實作計畫

> **文件版本**：v0.7（2026-12-14 第六輪 review：編輯輸入擴充為生成圖 + 對話附件 + 專案內既有圖片；**本計畫一次做完，沒有後續階段承諾**）
> **日期**：2026-12-14
> **關聯決策**：ADR-43（草案；編號接續指南 v3.49 的 ADR-42，正式落地時需登記）
> **必讀前提**：`AnyBuff 專案全貌與維護者指南.md` §2（不可退讓原則）、§3.3（雙薄殼 + Channel）、§4（ADR）、§5（維護帳本）
> **上游調查對象**：[CodebuffAI/freebuff](https://github.com/CodebuffAI/freebuff)、[anomalyco/opencode](https://github.com/anomalyco/opencode)
> **參考實作**：[Chevey339/kelivo](https://github.com/chevey339/kelivo)（不是 AnyBuff 的上游；只借鏡設計）

> **範圍宣告**：本文件只描述「這次要做完」的範圍。所有不在 §1.2 的項目都是 **Out of scope**，不表示未來會做，也不以未來階段的形式留下承諾。圖片編輯是本計畫的一部分，不是延後項目。

---

## 0. 摘要（TL;DR）

- 新增內建工具 `generate_image` 與 `view_image`，讓 agent 用使用者**事先選定**的生圖模型產生、編輯、查看圖片。
- 沿用上游 freebuff 的 `generate_image` 名稱、`aspect_ratio` 表與 `endsAgentStep: true` 語意；**不沿用**它的 hosted `/api/v1/generate-image` 後端（BYOK 不可達）。
- 生圖走 OpenAI Images 協議（`POST {baseURL}/images/generations`）與經測試的 provider profile：預設 OpenAI、xAI；不做「所有 OpenAI-compatible gateway 都自動可用」的承諾。
- 編輯輸入有三種，同一個 `generate_image`：`image_ids`（本 task 生成 + 本對話使用者附加，1–4 張）、`image_path`（專案根目錄內的既有圖片）。**不支援 `image_url`/https、agent 不自行讀取專案外路徑、不寫專案**；但任何檔案都可先附加成 `image_id`（見下一條）。OpenAI 用 `/images/edits` multipart；xAI 用 JSON `/images/edits`。
- 使用者附加到對話的圖片在 run 開始時 materialize 到 task 圖片目錄（`source:'attachment'`、content-hash `image_id`）；模型會在 user message 看到 `[Attached image IDs: …]` 提示，可直接用 `image_ids` 編輯，不必重新上傳。
- **「任何圖片都能編輯」的操作邊界**：任何**檔案**（本機任何資料夾、截圖、剪貼簿、已下載的網頁圖片、其他對話先另存的圖）都可以先附加到對話，取得 `image_id` 後編輯；`image_path` 只是專案內的捷徑。**這不表示 agent 可以自行讀取任意路徑/URL**；主動權在使用者。
- 每張圖都有 conversation-scoped `image_id`（`img_[0-9a-f]{20}`）；圖片與 `manifest.json` 存在 app data（`<dataDir>/images/<taskId>/`）。工具結果只回 `image_id` + 路徑 + MIME + 尺寸，不回 base64。
- `view_image` 用既有 `mediaToolResult` / `convertToolResultMessage` 機制把圖片真正送給 vision-capable 聊天模型；沒有能力時明確拒絕，不讓模型假裝看過。
- 沒有選生圖模型時，`generate_image` / `view_image` 在 `start-run` **被剝除**（不是呼叫後才報錯）；選了才掛上。每次呼叫 1 張；每次 run 上限**預設 4 張、可在 Settings 自訂 1–10**。
- 內建子代理（`base-deep`、`editor` 等）**預設不給**生圖/看圖工具；`.agents/` 自訂代理可在 `toolNames` 明確 opt-in（精靈不預選）。Plan run 與 Chat 不可用自訂子代理；子代理與 root 共用同一個 per-run cap。
- Settings UI 放在 **General → Image Generation** 卡片，**不新增分頁**。
- task 刪除時清掉該 task 的圖片目錄；task fork 時複製圖片與 manifest，避免 fork 後圖片卡壞掉。
- 所有行為以 `[anybuff-image]` 記錄；尺寸/參數相容規則以 `[anybuff-compat]` 記錄，並附 `verifiedAt` 與到期複查。

---

## 1. 需求與範圍

### 1.1 本計畫必做（本計畫 = 全部）

| 編號 | 需求 | 驗收方式 |
| --- | --- | --- |
| R1 | 使用者在 Settings → General 選一個生圖模型（`providerId/model`）與每次 run 上限；選了才算啟用 | 未選時 agent 的工具清單沒有 `generate_image` / `view_image`；選了才出現 |
| R2 | agent 可自行呼叫 `generate_image` 生成圖片，不需要外掛 MCP server | Build/Chat root 的 toolNames 含 `generate_image`；實際呼叫成功 |
| R3 | agent 可用 `image_ids` 編輯本 task 已生成、或本對話附加的圖片 | Build/Chat root 的 toolNames 含編輯能力；`generate_image({ image_ids })` 成功（生成圖與附件各測一次） |
| R4 | agent 可用 `view_image` 真正看到圖片 | `view_image` 回 media part；vision-capable 模型能描述圖片；非 vision 模型收到明確錯誤 |
| R5 | 每張圖有 `image_id`，並有 per-task manifest | 重開對話、fork、刪除後行為正確；`image_id` 可被 `view_image` / 編輯解析 |
| R6 | 圖片在 Windows 桌面與 Android WebView 都能看到 | 同一 `readFileData` channel 回 base64；兩端都在主對話顯示同一張圖（工具卡不重複顯示） |
| R7 | 生成圖片的 base64 不進 transcript / 工具結果；`view_image` 是唯一例外 | 工具結果只有 metadata；`view_image` 的 media 只進當前 run 的模型 context，transcript 只存 metadata |
| R8 | 成本可控 | 每次呼叫 1 張；每次 run 預設 4 張、可設定 1–10；`attempts = max(8, maxPerRun + 4)`；Settings 明示「由你的 provider 計費」 |
| R9 | 完全 BYOK，不呼叫任何 AnyBuff/Codebuff hosted API | 網路請求只到使用者的 provider baseURL |
| R10 | 金鑰不進 `process.env`，不進日誌、不進工具結果 | 走 `apiKeyOverrides`；子程序環境照 ADR-12 清洗 |
| R11 | 資產生命週期正確 | `deleteTask` 清 `<dataDir>/images/<taskId>`；`forkSession` 複製圖片與 manifest；`moveTask` 不改圖片位置 |
| R12 | 不破壞上游可合併性 | 工具名稱/核心 schema 沿用上游；`image_ids` / `view_image` 的分歧登記 ADR-43；generator 重跑 |
| R13 | 子代理生圖預設關閉、可 opt-in | 內建子代理永遠沒有工具；`.agents/` 代理列 `generate_image` 後 Build mode 可用；未設定 `imageModel` 時自訂代理也被剝除；cap 與 root 共用 |
| R14 | agent 可用 `image_path` 編輯專案內既有圖片 | `generate_image({ image_path:'assets/logo.png' })` 成功；原檔不被覆寫；`../`、symlink 逃逸、專案外絕對路徑、非圖片檔都被拒 |
| R15 | agent 可用 `view_image({ image_path })` 查看專案圖片 | 回 media part；非 vision 模型收到 `view-unsupported`；>20 MB 讀取前擋 `image-path-too-large`，>8 MB 回 `view-too-large` |

### 1.2 本計畫明確不做（Out of scope；不是未來階段）

| 項目 | 為什麼不在本計畫 |
| --- | --- |
| `n > 1`、一次呼叫多張、批次生成 | 本計畫單張 atomic 設計；agent 看不到像素，多張只會增加選擇成本。要批次是獨立 UX。 |
| 背景 job、synthetic completion message | 需要 job registry、task 所有權、Stop/delete/fork、crash recovery、Android FGS；與目前 run/event 模型不同。 |
| 專案內直接寫檔（輸出 `path` 參數） | 路徑穿越、繞過 approval/diff、Plan mode 不寫檔、Windows/SAF 路徑問題。`image_path` 是**輸入**，不是輸出；編輯結果一律寫 task 圖片目錄、原檔不改。Build mode 可用 `run_terminal_command` 複製結果。 |
| Mask / inpainting / outpainting / mask UI | 需要額外的遮罩編輯器與 `/images/edits` mask 管線；本計畫只做 prompt-based edit。 |
| `image_url` / https URL、專案外路徑（**agent 自行讀取**） | agent 不自行抓 URL、不自行讀專案外路徑；`image_path` 只接受專案根目錄內的檔案（realpath 後仍須在專案內）。**但使用者仍可編輯任何圖片**：把本機檔案（不限資料夾）、截圖、剪貼簿、已下載的網頁圖、或其他對話先另存的圖**附加到對話**，就會成為 attachment `image_id`；這是「任何圖片都能編輯」的正式路徑。若 upstream 相容需求出現，另案評估 agent 直接抓 URL（https + 每一 hop 重跑 `assertUrlAllowed()`）。 |
| 專案圖片的資料夾/批次匯入 | 一次一個明確的 `image_path`；不做 glob、資料夾掃描、自動挑圖。 |
| Native Google Imagen | Gemini API 的 Imagen 已 shut down；Vertex Imagen 用 `:predict`，且 `imagen-4.0-generate-001` 已在 2026-06-30 退役。 |
| Native Bedrock Titan/Nova | `InvokeModel` + AWS SigV4/IAM，不是 OpenAI Images；是一個新的 auth + protocol adapter。 |
| Google Gemini image models 的 OpenAI-compat beta | Google 的 OpenAI-compat layer 只有 `images.generate`，沒有 `images.edits`；beta 且會靜默忽略未列參數。要另做 profile 與驗證。 |
| OpenRouter `/api/v1/images`、fal queue、Together/SiliconFlow 的參數/回應方言 | path、參數或回應形狀不同；本計畫只做 OpenAI 與 xAI 兩個 verified profile。 |
| Azure OpenAI | 同 OpenAI Images 形狀，但 deployment path + `api-key` header + `api-version`；本計畫不實作 azure profile。 |
| 內建子代理（`base-deep`、`editor`、`thinker`、`file-picker` 等）生圖/看圖 | **預設不給**，generator 不掛載。使用者的 `.agents/` 自訂代理可在 `toolNames` 明確 opt-in（精靈不預選）；Plan run 與 Chat 不可用。 |
| 每次生成前逐次核准 | 以「事先選模型 + 可設定上限 + 費用提示」控管；逐次核准是另一個 approval channel。 |
| 成本估算 / price table / 全域花費上限 | 只顯示「由 provider 計費」；價格變動太快，不做硬編碼估算。 |
| 自動挑模型 / fallback / 多個 image model | 使用者必須先選；生圖費用高，不能替使用者決定。 |
| Creation gallery、圖片歷史瀏覽、批次 queue | 這是 Kelivo 的 Creation 子系統，不是聊天工具的最小閉環。 |
| 匯出圖片 bytes / base64 / Android share | `export-conversation` 只匯出 `image_id`、prompt、比例、路徑；不把圖片塞進 Markdown。 |
| 自動 vision 驗證、內容審查、壓縮、縮圖 | 內容審查由 provider 負責；`view_image` 讓 agent 自己看，不做自動判定。 |
| 跨 task 的 `image_id` 引用 | manifest 是 per-task；fork 會複製，其他 task 不共享。 |
| Provider 自動加入缺少的 model | Settings 只列現有 provider.models；使用者要到 Providers & Models 加入。 |
| `quality` / `output_format` / `background` / `seed` / negative prompt 等生成參數 UI | 本計畫只暴露 `aspect_ratio`；其餘用 provider 預設或 `modelCapabilities.image.params`。 |
| 影片 / 音訊生成 | 生圖專用；media 子系統不擴張。 |
| `read_files` 讀圖片 | 使用 `view_image`；`read_files` 維持文字。 |
| `imageMaxPerRun > 10`、全域併發 queue | 本計畫上限 10；多分頁各自有 per-run cap，沒有全域 queue。 |

### 1.3 「完成」的定義

本計畫完成時，下列全部成立才算完成（不是「先做核心，編輯以後再說」）：

1. 未設定 `imageModel` → 兩個工具都不在 root 的工具面；設定後 Build 與 Chat 都有。
2. 生成一張圖 → `image_id` + 卡片 + 檔案 + manifest。
3. `view_image` 能讓 vision-capable 模型看到同一張圖；非 vision 模型得到明確錯誤。
4. 用 `image_ids` 編輯生成的圖 → 新 `image_id` + `editedFrom` + 新檔案；原圖不被覆寫。
5. 用 `image_ids` 編輯使用者附加的圖 → 附件已 materialize 且有 `image_id`；編輯成功；附件 materialize 不計 cap，但以附件為來源的編輯仍計 cap/attempts。
6. 用 `image_path` 編輯專案內既有圖片 → 新 `image_id` + 新檔；原專案檔不被覆寫；專案外/非圖片被拒。
7. 重開對話、fork、刪除 task 後，圖片卡與 manifest 行為正確。
8. Settings → General 可改 `imageModel` 與 `imageMaxPerRun`（預設 4）。
9. 所有 §7/§8 的測試與驗收通過。
10. 自訂子代理 opt-in：內建子代理永遠沒有工具；`.agents/` 代理明確列 `generate_image` 後 Build mode 可用；Plan/Chat 不可用；未設定 `imageModel` 時連自訂代理也剝除；cap 與 root 共用。

---

## 2. 上游與供應商調查

### 2.1 freebuff：工具 schema 可借，hosted 執行面不可用

**工具定義**（上游 `common/src/tools/params/tool/generate-image.ts`）：

- 名稱 `generate_image`，`endsAgentStep = true`。
- 輸入：`prompt`（trim、1–2000 字）、`aspect_ratio`（9 種比例，各約 1 百萬像素）、`image_url`（https、≤2048 字，用於編輯既有圖片）。
- 輸出：`[{ type:'json', value: { url, width, height } }]` 或 `{ errorMessage }`。
- 描述：回傳 JPEG 連結、使用者在聊天室看到圖、要放進專案就用 `run_terminal_command` 下載、不要把連結寫進程式碼、文字/logo/精確版面不可靠。

**執行面**：handler 呼叫 hosted `POST /api/v1/generate-image`，帶 Codebuff base URL 與 API key；route 等待 95 秒，回 202 + `jobId` 時以 job id 續等（最長 5 分鐘），**不重送**。圖片由 server 產生後回 URL。

**關於 BYOK 阻擋的更正**：上游 freebuff 的 `sdk/src/run.ts` 有 hosted-only 的 `generate_image` block list；**AnyBuff 的 `sdk/src/run.ts` 目前沒有這個 block**（`generate_image` / `unavailable in a direct BYOK run` grep 皆零命中）。本計畫不需要「移除阻擋」，只要新增工具；文件不再把上游行為寫成 AnyBuff 現況。

**可借鏡**：工具名稱、9 比例、prompt 上限、`endsAgentStep`、產品語言（只在使用者要新圖時用、不要做文字/logo、一次一張）、付費請求不重送。

**不可借鏡**：hosted API、job polling、Codebuff API key、URL-only 結果。

### 2.2 opencode：模型選擇、能力過濾、編輯輸入、檔案落地

**工具**（`packages/core/src/tool/plugin/image-generate.ts`）：

- 輸入：`prompt`、`images?`（最多 8 張，本地路徑或 http(s) URL）、`model?`、`path?`（輸出檔）。
- 模型解析：工具帶的 model → 設定偏好 → catalog 自動挑 → 沒有就報錯。
- 權限：每次生成要 `image_generate` 權限；有 `path` 要 `edit`；輸入 URL 走 `webfetch`，本地檔走 `read` + `external_directory`。
- 輸入圖：本地檔或 https URL；20 MiB；PNG/JPEG/WebP/GIF（magic byte）。**不吃對話附件**：`images` 是字串陣列，`data:` URI 會被當成檔案路徑而 `File not found`。
- 輸出：背景 job，立即回 `{ path, model }` + job id；完成後 synthetic message；agent 不得 sleep/poll。
- `read` 工具可回圖片 media（PNG/JPEG/GIF/WebP/PDF，20 MiB），agent 用「read 輸出的路徑」看圖，沒有獨立 `view_image`。
- provider 層：統一 `ai.image.generate`，OpenAI Images 走 `/images/generations`；另有 Google、xAI、Alibaba adapter。

**可借鏡**：以 image model 決定工具是否出現、catalog output modality 過濾、magic byte 決定 MIME、付費前先做能失敗的檢查、編輯輸入用**檔案路徑**（AnyBuff 另外支援 `image_ids` 與附件）。

**不借鏡**：自動挑模型、背景 job、多 provider image 協議、`path` 直接寫專案。

### 2.3 Kelivo：`image_id` + `view_image` 的正確方向

- 聊天工具 `generate_image` 只收 `prompt` 與 optional `image_ids`；`image_ids` 的 min/max 由 model capability 決定；不支援參考圖時 schema 不列該欄位。
- **`image_ids` 同時涵蓋「AI 生成圖」與「使用者附加/上傳的圖片」**（也包含訊息裡的 Markdown 圖片連結）。ID 不是 DB 欄位，而是 deterministic handle：`img_` + `sha256(identity).slice(0,20)`；identity 是 `messageId|part:<ordinal>`（附件）或 `creation:<itemId>`（生成圖），所以 fork/重開後仍可重算。
- 結果：`{ images:[{image_id}], location, view_image?, usage, revised_prompt?, model }`；`image_id` 格式 `img_[0-9a-f]{20}`。
- 另有 `view_image`：模型可用 `image_id` 看對話圖片（無 id 時列出 30 張），或用 `path` 看 workspace 檔案；`canView` false 時明確告訴模型「不要說你看過像素」。
- 附件編輯有 recall gate：預設只允許本輪使用者訊息的最新附件；要編輯歷史附件需開啟 history recall。單檔上限 30 MiB。
- 圖片存成 Creation item，assistant message 直接加 `ImagePart`；UI 不解析路徑。
- 生成走 queue（4 active、每 provider 2、單批 16）；選定 model 失效、conversation 被替換、使用者取消都會 abort；provider 已接受的付費請求不自動重送。

**可借鏡**：`image_ids` + `view_image`、capability 決定 schema/上限、「已顯示、不要讀檔、不要假裝看過」的語言、付費 accepted 不重試。

**不借鏡**：多 provider adapter、自動 fallback、背景 queue/16 張/Creation gallery。

### 2.4 供應商 API 現況（2026-12-14 查證）

#### OpenAI（本計畫預設 profile）

- 生成：`POST https://api.openai.com/v1/images/generations`，JSON；`model`、`prompt`、`n`、`size`、`quality`、`output_format` 等。GPT Image 模型預設回 `data[].b64_json`，不支援 `url`。
- 編輯：`POST https://api.openai.com/v1/images/edits`，multipart **或** JSON。
  - `image` / `image[]`（官方 cURL 用 `image[]`，可多張，最多 16）；`mask` 選用；`prompt` 必填；`model` 選用；`n` 1–10；`size` 可 `auto` 或標準尺寸/任意 `WIDTHxHEIGHT`；`quality`；`output_format`；`input_fidelity` 只在特定舊模型，**gpt-image-2 / 2.6 不要送**。
  - 本計畫只送：`model`、`prompt`、`image[]`（1–4）、`n:1`、可選 `size`；不送 mask、不送 input_fidelity、不送 response_format，quality/output_format 用預設。
- 現行模型：`gpt-image-2.6-sunburst`（預設）、`gpt-image-2.6-flare`。`gpt-image-1` 2026-10-23 shut down；`gpt-image-1.5` 2026-12-01 shut down；`gpt-image-2` 2027-02-10 退役。DALL·E 3 2026-05-12 退役。
- 來源：OpenAI Images 2.6 announcement（2026-11-04）、Images API reference（create/edit）、Image generation guide。

#### xAI（本計畫第二個 profile；generation + edit）

- 生成：`POST https://api.x.ai/v1/images/generations`，JSON；`model`（`grok-imagine-image-2.0`）、`prompt`、`n` 1–10、`aspect_ratio`、`resolution`（`1k`/`2k`）、`quality`（low/medium/auto）、`response_format`（url/b64_json）、`deferred`。
- 編輯：`POST https://api.x.ai/v1/images/edits`，**JSON（不是 multipart）**；`model`、`prompt`、`image`（單張 `{url,type:'image_url'}`）或 `images`（最多 5 張，可混 URL/data URI/file_id）、`aspect_ratio`、`deferred`。
- 回應：`data[].url` / `data[].b64_json`、`mime_type`、`usage.cost_in_usd_ticks`；編輯通常回 URL。
- xAI 的 `/images/generations` **不接受輸入圖**；編輯只能走 `/images/edits`。
- 來源：xAI REST reference（2026-10-02）、Image generation / editing / multi-image editing docs。

#### Google

- **Gemini API Imagen 已 shut down**；Vertex Imagen 用 `:predict`（`instances`/`parameters`，回應 `predictions[].bytesBase64Encoded`），`imagen-4.0-generate-001` 在 2026-06-30 退役。Out of scope。
- **Gemini image models（Nano Banana）** 有 OpenAI-compat layer：`https://generativelanguage.googleapis.com/v1beta/openai/`，`client.images.generate`，支援 `prompt/model/n/size/response_format`，其他參數走 `extra_body`。**沒有文件化的 `images.edit` / `/images/edits`**；beta 且未列參數會被靜默忽略。Out of scope，另做 profile 與驗證。

#### Bedrock

- Titan Image / Nova Canvas 用 `InvokeModel`：`POST /model/{modelId}/invoke`，body `taskType` / `textToImageParams` / `imageGenerationConfig`，回應 `images[]` base64。
- Bedrock 的 OpenAI-compatible 家族只有 Chat Completions + Responses；沒有 Images API。
- Auth 是 AWS SigV4/IAM，不是 Bearer。Out of scope；若另案評估，需新 ADR。

#### Anthropic

- 沒有 image generation API；`anthropic-compatible` provider 永遠不列入生圖模型選單。

### 2.5 四方對照

| 面向 | freebuff | opencode | Kelivo | AnyBuff（本計畫） |
| --- | --- | --- | --- | --- |
| 後端 | hosted `/api/v1/generate-image` | 多 provider image API | 多 provider adapter | 使用者 provider 的 OpenAI Images / xAI profile |
| BYOK | hosted 阻擋 | 支援 | 支援 | 唯一模式 |
| 模型選擇 | hosted 固定 | 明確指定 → 偏好 → 自動挑 | Settings image slot；聊天不 auto fallback | 使用者事先選定；不自動挑 |
| 工具何時出現 | agent 定義 | 有 image model 才註冊 | image slot + assistant toggle + capability | 有 `imageModel` 設定才掛上 |
| 一次幾張 | 1 | 1（可多次呼叫） | 1（聊天）；16（Creation） | 1；每次 run 預設 4（可調 1–10） |
| 結果 | URL | 本地檔案路徑 | `image_id` + Creation | `image_id` + 本地路徑 + MIME + 尺寸 |
| 編輯輸入 | 單一 https `image_url` | `images[]`：專案/絕對路徑或 https，最多 8 | `image_ids`：生成圖 + 對話附件 | `image_ids`（生成圖 + 對話附件）+ `image_path`（專案內既有圖片） |
| 看圖 | 無；`read_files` 可回 media | 無 `view_image`；`read` 可回 media | `view_image(image_id)` + `view_image(path)` | `view_image(image_id)` + `view_image(image_path)`；無參數列出 manifest |
| 背景 job | 有 | 有 | queue + 背景 | 無（同步，最長 5 分鐘） |
| 權限 gate | hosted 計費 | 每次生成 + edit + webfetch | 選模型 + toggle + temp chat | 事先選模型 + 可設定上限；無逐次核准 |
| Android | 不適用 | 不適用 | 原生 app | 同一 host-core + `readFileData` |

---

## 3. AnyBuff 現況盤點

### 3.1 可直接重用的既有接縫

| 接縫 | 位置 | 用途 |
| --- | --- | --- |
| Vendored image model | `packages/llm-providers/src/openai-compatible/image/openai-compatible-image-model.ts` | 已有 `POST /images/generations`、`model/prompt/n/size`、`providerOptions.openai`；目前硬編碼 `response_format: 'b64_json'`，且只解析 b64 |
| Provider 路由 | `sdk/src/impl/model-provider.ts` / `sdk/src/provider-config.ts` | `resolveConfiguredProviderModel` 可解析 `providerId/model`、取 baseURL/apiKey；`setProviderApiKeyOverrides` 是 ADR-12 注入通道 |
| Catalog | `sdk/src/impl/model-catalog.ts`（`modalitiesOutput`、`catalogSupportsImageInput`） | 新增 `catalogSupportsImageOutput`；catalog 唯讀（ADR-31） |
| Run option 注入 | `sdk/src/run.ts` 的 `webSearch`；`packages/host-core/src/run/start-run.ts` 的 `webSearch: getWebSearchConfig()` | 生圖設定沿用同一條「host 傳 data、SDK 解析」模式 |
| 使用者先選模型 | `titleModel`（`AppSettings.titleModel` + `setTitleSettings` + Settings General） | 「`providerId/model`、儲存時驗證、清除用 null」的既有範式 |
| Agent 定義注入 | `start-run.ts` 的 `buildAgentDefinitions()` 與 `agentDefinitions: Object.values(definitions)` | 可在 run 前剝除/掛上工具面 |
| 圖片讀取 | `packages/host-core/src/channels/handlers-files.ts` 的 `readFileData` | 任何路徑、圖片 ≤8 MB、回 base64；Desktop 與 Android 共用 |
| 圖片送回 LLM | `common/src/types/messages/content-part.ts` 的 `{ type:'media', data, mediaType }`；`common/src/util/messages.ts` 的 `mediaToolResult()` / `convertToolResultMessage()` | `view_image` 的正式機制：media 會變成 user file message，工具訊息仍保留 |
| 原子寫入 | `packages/host-core/src/files/atomic-write.ts`（host）；`sdk/src/provider-config.ts`（SDK 範式） | 資產/manifest 照 ADR-13 的 temp + fsync + rename |
| 工具面烘焙 | `scripts/generate-desktop-agents.ts`（`BASE_AGENT_IDS`、`CHAT_TOOLS`、Patch #1–#9） | 新增 Patch #10；重跑 generator |
| Task 生命週期 | `packages/host-core/src/settings/settings.ts` 的 `deleteTask`；`packages/host-core/src/sessions/session-store.ts` 的 `forkSession` / `applyEvent` | 清理/複製圖片目錄、保存 `tool.image` metadata |

### 3.2 缺口

| 缺口 | 影響 | 處置 |
| --- | --- | --- |
| `common/src/tools/constants.ts` 沒有 `generate_image` / `view_image` | 工具無法註冊/驗證 | 加入 `toolNames`、`toolParams`、handler 表 |
| 兩個工具型別副本（`agents/types/tools.ts`、`common/src/templates/initial-agents-dir/types/tools.ts`） | 自訂 agent 的型別面不一致 | 兩份都加 `GenerateImageParams` / `ViewImageParams` |
| `AgentRuntimeDeps` 沒有 image 通道 | handler 拿不到 provider/金鑰/資產 | 新增 `imageGeneration` 依賴（SDK 每 run 建 closure） |
| `OpenAICompatibleImageModel` 只吃 b64、硬編碼 `response_format` | 部分 gateway / 模型會 400 或回 url | 移除硬編碼；解析 b64/url；加測試 |
| 沒有 edit 管線 | 無法編輯 | 新增 OpenAI multipart / xAI JSON edit（見 §4.10） |
| 沒有尺寸/參數 profile | xAI 用 `aspect_ratio`/`resolution`，不是 `size` | `modelCapabilities.image` + `image-sizes.ts` 的 profile 表 |
| 沒有 `image_id` registry / manifest | 無法編輯/查看/重播 | 新增 per-task `manifest.json`（見 §4.9） |
| 使用者附件沒有 `image_id` | 剛貼上的圖無法用 `image_ids` 編輯 | run 開始時 materialize 成 attachment manifest entry + user message ID hint（§4.9） |
| 專案圖片不能當編輯輸入 | 只能編輯生成圖，無法改 repo 裡的 logo/hero | `image_path` + `resolveFilePath`/realpath/magic byte/20 MB（§4.10） |
| `view_image` 不存在 | agent 看不到像素 | 新增工具 + `mediaToolResult` + capability gate |
| `start-run` 不會因設定剝除工具 | 未選模型時工具仍可見 | `applyImageToolSurface()` 剝除兩個工具 |
| Settings 沒有 image 設定 | 使用者無處選模型/上限 | General 卡片 + `imageModel` / `imageMaxPerRun` |
| 聊天室沒有生圖/看圖卡片 | 使用者看不到圖 | `ChatMessage.tsx` 的 `ToolCard` 特例 + `readFileData` |
| context pruner 沒有摘要分支 | 壓縮後工具呼叫變成無意義文字 | 兩份 `summarizeToolCall` 加 `generate_image` / `view_image` + parity test |
| task 刪除/fork 不處理圖片 | 刪除後 fork 圖片壞、刪除後檔案殘留 | `deleteTask` rm 圖片目錄；`forkSession` 複製圖片+manifest |
| `provider.type === 'openai-compatible'` 不足以判斷生圖 | OpenRouter chat 相容、image 不相容 | image profile registry；unknown 標 unverified |

---

## 4. 設計

### 4.1 核心決策（ADR-43 草案）

| 編號 | 決策 | 理由 |
| --- | --- | --- |
| D1 | 工具名稱沿用 `generate_image`；新增 `view_image` | 上游同名、transcript/文件相容；`view_image` 是編輯與品質檢查的必要能力 |
| D2 | 生圖支援 **OpenAI Images 協議 + 經測試的 provider profile**（預設 OpenAI、xAI） | 「OpenAI-compatible」不是全有全無；path/參數/回應/auth 四層都可能不同 |
| D3 | 使用者必須在 Settings → General 選 `imageModel`；**不自動挑** | 生圖費用高，不能替使用者決定；與 opencode auto-pick 相反 |
| D4 | 未設定時在 run 前剝除 `generate_image` / `view_image`；不是執行後才報錯 | 避免模型看到不可用工具、浪費 token、產生錯誤呼叫 |
| D5 | 一次呼叫 1 張；每次 run 上限**預設 4**、可設定 1–10 | 對齊上游「一次一張」；成本/延遲護欄；使用者可自行放寬 |
| D6 | 圖片寫入 app data + per-task manifest；工具結果回 `image_id`/路徑；不塞 base64 | 避免 transcript/context 爆炸；Android 也能經 channel 讀取；編輯需要穩定 ID |
| D7 | 編輯接受 `image_ids`（本 task 生成 + 本對話附件，1–4）或 `image_path`（專案內既有圖片，一次一張）；**不支援 `image_url`/https、agent 不自行讀取專案外路徑、不寫專案**（任何檔案可先附加成 `image_id`） | 覆蓋使用者實際會編的三種來源；SSRF 完全避開；路徑穿越用 resolve + realpath 收緊；輸出永遠是新 asset |
| D8 | `view_image` 用 `mediaToolResult` 把圖片送給 vision-capable 聊天模型；非 vision 明確拒絕 | 沒有這個工具，模型只能盲改；有這個工具，模型才能真的檢查 |
| D9 | `generate_image` 與 `view_image` 都是 `endsAgentStep = true` | 生成/看圖各自一步；模型必須先看到圖，下一步再編輯 |
| D10 | OpenAI profile：生成 JSON、編輯 multipart；xAI profile：生成 JSON、編輯 JSON | 現有 vendored model 只有生成；編輯需要第二條 request builder |
| D11 | 比例/尺寸 capability-first；xAI 用 `aspect_ratio` + `resolution`，不送 `size` | 不靜默重映射；xAI 的 `size` 不是主要欄位 |
| D12 | 重用 provider 既有金鑰（`apiKeyOverrides`） | 不新增第二套 secret；ADR-11/12 不變 |
| D13 | 不加逐次核准；以「事先選模型 + 可設定上限 + UI 費用提示」控管 | 保持 agent 自主；逐次中斷是另一個 approval channel（Out of scope） |
| D14 | 資產用唯一檔名 + 同目錄 temp + fsync + rename；絕不覆寫 | ADR-13 紀律；原圖保留，編輯出新檔 |
| D15 | manifest 原子寫入；task 刪除清理、fork 複製 | 沒有 manifest，`image_id`/`view_image`/編輯都會壞 |
| D16 | Settings UI 放 General 卡片，不新增分頁 | 只有 2 個控制項，不值得在 10 個分頁裡再加一個 |
| D17 | 日誌 `[anybuff-image]`；尺寸/參數相容規則 `[anybuff-compat]` | 與 §2 non-negotiable #5、既有觀測慣例一致 |
| D18 | `image_url` 不進 schema；`image_path` 是輸入不是輸出；上游 schema 分歧登記 ADR-43 | 安全優先；若另案評估 upstream 相容，才處理 URL 輸入 |
| D19 | 使用者附件 materialize 成 `source:'attachment'` 的 manifest entry；不計入 cap | 附件與生成圖共用同一套 `image_id`/`view_image`/編輯/生命週期；content hash 去重 |

### 4.2 使用者流程

1. 使用者在 **Settings → General → Image Generation** 選 `providerId/model`（例如 `openai/gpt-image-2.6-sunburst` 或 `xai/grok-imagine-image-2.0`），設定每次 run 上限（預設 4），按 Save。
2. Host 驗證：provider 存在、`type === 'openai-compatible'`、model 在該 provider 的 `models` 清單內；catalog 明確 non-image 且使用者沒有宣告 `modelCapabilities.image` → 拒絕；unknown → 允許並標 unverified。
3. 下一次 run：`start-run` 讀 `imageModel`，把 `generate_image` / `view_image` 留在 root（base2/base-chat）與 opt-in 自訂代理的 toolNames；沒設定則從所有 agent 定義（含 `.agents/`）剝除。
4. 使用者說「幫我做一張 16:9 的山屋主視覺」。
5. Agent 呼叫 `generate_image({ prompt, aspect_ratio:'16:9' })`。
6. SDK 解析 provider/profile、呼叫 `/images/generations`、取得 bytes、寫入 `<dataDir>/images/<taskId>/img_<id>.<ext>`，更新 manifest。
7. 工具結果回 `{ image_id, path, mimeType, width, height, model }`；聊天室顯示圖片卡（prompt、尺寸、Open、Copy path、Copy image ID）。
8. Agent 可呼叫 `view_image({ image_id })` 真正看圖；模型收到 media part，使用者看到「Viewed image」卡。
9. 使用者說「背景改成黃昏，其他不變」。Agent 呼叫 `generate_image({ prompt:'...', image_ids:[image_id] })`；SDK 走 `/images/edits`（OpenAI multipart / xAI JSON），寫入新檔 + 新 `image_id`，結果帶 `editedFrom:[image_id]`。
10. 使用者把 `assets/logo.png` 拖進對話，或把 Downloads/截圖/已下載的圖附加進來（其他對話的圖先另存）。附件在下一輪 run 開始時 materialize 成 `image_id`，模型在 user message 看到 `[Attached image IDs: …]`；專案檔也可用 `generate_image({ image_path:'assets/logo.png', prompt })` 直接編輯。**「專案外路徑」不是不能編輯，而是要先附加成附件。**
11. Build 模式若專案需要檔案，agent 用 `run_terminal_command` 把圖複製到專案（例如 `cp "<path>" public/hero.png`；Windows PowerShell 用 `Copy-Item`）；Chat 模式只回報存放位置。
12. 刪除 task → 圖片目錄一起刪；fork task → 圖片與 manifest 一起複製。

### 4.3 資料流

```
Renderer (Settings → General)
  └─ AnyBuff:saveSettings { imageModel, imageMaxPerRun }
       └─ host-core settings.ts（驗證、持久化）
            └─ writeProviderConfigFile() 產生 anybuff.json（imageModel/imageMaxPerRun）
                 └─ 下一次 run：start-run.ts
                      ├─ getImageGenerationConfig() → { model, maxPerRun, outputDir }
                      ├─ applyImageToolSurface(definitions, { enabled, roots: ['base2','base-chat'], customIds, activeRootId })
                      │    └─ 剝除/保留 generate_image + view_image（root + 自訂 opt-in；Plan 剝除）
                      └─ client.run({ content, imageGeneration: config, agentDefinitions, apiKeyOverrides })

SDK run
  ├─ materializeAttachments({ content, outputDir }) → attachmentImageIds（與 content 同序）
  │    └─ 附件 → img_<sha256>.<ext> + manifest(source:'attachment')
  ├─ user message 追加 `[Attached image IDs: …]`（request-only；不寫 transcript）
  └─ getAgentRuntimeImpl()
       └─ createImageGeneration({ option, apiKeyOverrides, canViewImages, allowProjectPaths })
            └─ AgentRuntimeDeps.imageGeneration =
                 { model, maxPerRun, maxAttempts, createImage, editImage, viewImage, canViewImages }

Agent step
  ├─ generate_image
  │    ├─ 無 image_ids / image_path → createImage({ prompt, aspectRatio, signal })
  │    │    ├─ resolveConfiguredProviderModel()（只 openai-compatible）
  │    │    ├─ resolveImageProfile() / resolveImageSize()（openai / xai / generic）
  │    │    ├─ POST {baseURL}/images/generations（JSON）
  │    │    ├─ b64_json 或 url → bytes（url 下載：https/localhost、20 MB、60s）
  │    │    ├─ magic byte → MIME + 尺寸
  │    │    └─ 原子寫入 <outputDir>/img_<id>.<ext> + manifest（source:'generated'）
  │    ├─ 有 image_ids → editImage({ prompt, aspectRatio, sourceImageIds, signal })
  │    │    ├─ 從 manifest 解析 image_ids（生成圖 + 附件、只本 task、≤4、≤20 MB）
  │    │    ├─ OpenAI：POST /images/edits multipart（image[]）
  │    │    ├─ xAI：POST /images/edits JSON（image/images data URI）
  │    │    ├─ 下載/解碼 → magic byte → 新檔 + manifest（sourceImageIds）
  │    │    └─ 回 { image_id, path, mimeType, width, height, model, editedFrom }
  │    └─ 有 image_path → editImage({ prompt, aspectRatio, sourcePath, signal })
  │         ├─ resolveFilePath() → realpath → 必須在專案內
  │         ├─ stat ≤20 MB → 讀 bytes → magic byte PNG/JPEG/WebP → 尺寸
  │         ├─ 走同一條 OpenAI/xAI edit 管線（xAI data URI ≤8 MB）
  │         └─ manifest 記 sourcePath（lineage；原檔不複製、不改）
  └─ view_image
       ├─ canViewImages !== true → errorMessage（不讀檔）
       ├─ image_id → manifest（只本 task、≤8 MB）｜image_path → 專案內檔案（≤8 MB）
       ├─ 讀 bytes → magic byte → base64
       └─ output: [ ...jsonToolResult(metadata), ...mediaToolResult({ data, mediaType }) ]
            └─ convertToolResultMessage() 把 media 轉成 user file message 給模型

Renderer
  └─ tool_result → ChatMessage ToolCard('generate_image' / 'view_image')
       └─ window.AnyBuff.readFileData(path) → { kind:'image', mime, base64 }
            └─ <img src="data:...">（≤8 MB；超過顯示 fallback）
```

### 4.4 設定與 schema

#### `AppSettings`（`packages/host-core/src/settings/settings.ts`）

```ts
export interface AppSettings {
  // ...
  /** `${providerId}/${model}`；absent = 生圖工具停用。 */
  imageModel?: string
  /** 每次 run 最多生成/編輯幾張（1–10，預設 4）。 */
  imageMaxPerRun: number
}
```

`PersistedSettings` 同步新增 optional 欄位；缺欄位時 `imageMaxPerRun` 回 `4`，`imageModel` 回 `undefined`。

#### 儲存與驗證

- `setImageSettings(patch: { model?: string | null; maxPerRun?: number }): { error?: string }`
  - `model === null` 或空字串 → 清除（只有這個路徑會清除）。
  - 有值 → trim、必須含 `/`、provider 必須存在、model 必須在 `provider.models` 內；provider 必須是 `openai-compatible` **或** 該 model 有明確 `modelCapabilities.image` 宣告；任一失敗**保留舊值**並回可顯示的錯誤。
  - image capability：
    - catalog 明確 `modalitiesOutput` 不含 image，且使用者沒有明確宣告 `modelCapabilities.image` → 拒絕並回錯誤。
    - catalog 明確 false 但有 `modelCapabilities.image` 宣告 → **允許**，UI 顯示 warning（ADR-31：catalog 是預設資料層，使用者宣告是唯一宣告面）。
    - catalog 不認識（undefined）→ 允許，UI 標 `unverified`；handler 再驗。
  - `maxPerRun` → `Math.floor`、clamp 1–10；預設 4。
  - **不要因為 provider 被刪/改名而在其他 save 時自動清除 `imageModel`**；保留舊值 + warning，`getImageGenerationConfig()` 會 ignore 並回 undefined（工具剝除）。只有使用者選 `None` 才清除。
- `SaveSettingsPayload`（`packages/host-core/src/channels/handlers-app.ts`）新增：
  ```ts
  imageModel?: string | null
  imageMaxPerRun?: number
  ```
  `saveSettings()` 呼叫 `setImageSettings`，把 `error` 併入回傳（沿用 `keyErrors` 的模式，新增 `imageError`）。General 卡片內顯示 `imageError`；若使用者在其他分頁，頂部錯誤列可顯示。
- `buildProviderConfigObject()` 新增（僅在有值時）：
  ```ts
  if (s.imageModel) config.imageModel = s.imageModel
  if (s.imageMaxPerRun !== 4) config.imageMaxPerRun = s.imageMaxPerRun
  ```
  未設定時**不要**寫入舊值；host 每次重寫 anybuff.json，舊值自然消失。

#### `getImageGenerationConfig()`

```ts
export function getImageGenerationConfig():
  | { model: string; maxPerRun: number; outputDir: string }
  | undefined {
  const s = loadSettings()
  const model = s.imageModel?.trim()
  if (!model) return undefined
  const providerId = model.split('/')[0]
  const provider = s.providers.find((p) => p.id === providerId)
  const providerModel = model.slice(providerId.length + 1)
  const models = Array.isArray(provider?.models)
    ? provider.models
    : Object.keys(provider?.models ?? {})
  const hasImageDeclaration = Boolean(
    provider?.modelCapabilities?.[providerModel]?.image,
  )
  if (
    !provider ||
    (!hasImageDeclaration && provider.type !== 'openai-compatible') ||
    !models.includes(providerModel)
  ) {
    console.warn(`[anybuff-image] ignoring invalid imageModel=${model}`)
    return undefined
  }
  return {
    model,
    maxPerRun: Math.min(10, Math.max(1, s.imageMaxPerRun ?? 4)),
    outputDir: join(hostPaths().dataDir, 'images'), // 實際 run 時再加上 taskId
  }
}
```

`start-run` 把 `outputDir` 細化成 `join(dataDir, 'images', taskId)`。`getImageGenerationConfig()` 只做路由存在性與類型檢查；image capability 由 SDK `createImage`/`editImage` 再驗（catalog 明確 false 且無使用者宣告 → `model-not-capable`）。**`provider.type` 不是能力訊號**：有明確 `modelCapabilities.image` 的私有 gateway 也可通過；沒有 profile/宣告的 provider 由 Settings 標 unverified，handler 再驗。**不要在 host 端檢查 catalog 後改寫 settings。**

#### Settings UI（`SettingsModal.tsx`）

- **不新增分頁**；在 General 的「AI Conversation Titles」之後加一張 `Image Generation` 卡。
- **不要**改 `SettingsTab` union、`NAV_ITEMS`、header switch；只改 General 的 JSX、state、load/save payload。
- 卡片內容：
  - `Image Model`：`CustomSelect`，第一項 `None`，其餘 `${providerId}/${model}`；label 顯示 provider label + model。**用 image profile registry 篩選，不是只看 `provider.type`**：OpenAI/xAI profile 列為 verified；其他 `openai-compatible` provider 只在有明確 `modelCapabilities.image` 宣告或使用者展開 unverified 時列出並標「unverified」；`anthropic-compatible` 不列。catalog 明確 `modalitiesOutput` 不含 image 且沒有使用者 `modelCapabilities.image` 的模型不列；unknown 標 unverified；不要用名稱啟發式。
  - **判定優先序**：profile registry（verified）> catalog 明確 negative（不列）> unknown（unverified）。`projectModelsDevCatalog` 只收 models.dev 中 `type === 'chat'` 的條目，**image-only 模型通常不在 snapshot 裡——catalog 缺席不等於不支援**。因此 `openai/gpt-image-2.6-*` 與 `xai/grok-imagine-*` 即使 snapshot 查無條目，仍由 profile 標 verified；不要把「snapshot 查不到」實作成過濾或 warning。snapshot 是季更產物（ADR-31），必要時 `bun run sync:model-catalog`。
  - `Max images per run`：`CustomSelect`（1,2,3,4,5,6,7,8,9,10）或 number input；**預設 4**。與 Max Agent Steps 的 select 風格一致。
  - 提示：「This uses the provider's API key. Image generation is billed by your provider.」
  - 若 `providerHasKey[providerId] === false`，在選單下顯示 warning；keyless localhost 例外。
  - 若目前 `imageModel` 不在任何 provider 的 models 內（provider 被刪/改名）→ 顯示 warning；**保留值**，不自動清除；使用者選 `None` 才清除。
  - 沒有 image model 時顯示 hint：「Choose an image model to let agents generate and edit images.」
- `saveSettings` 只在 image 欄位有 dirty 變更時呼叫 `setImageSettings`；避免使用者在 Theme 等其他分頁按 Save 時重新驗證 stale `imageModel` 並跳出 `imageError`。
- 不在本計畫加入「每次生成前詢問」開關；那是 Out of scope。

### 4.5 anybuff.json schema 與 image profiles

`providerConfigFileSchema` 新增：

```ts
imageModel: routableModelValueSchema.optional(),
imageMaxPerRun: z.number().int().min(1).max(10).optional(),
```

`emptyProviderConfig()` 不預設 `imageModel`；`buildProviderConfigObject()` 只在設定時寫入。

`modelCapabilitiesSchema` 新增（使用者宣告面，ADR-31 不變）：

```ts
image: z
  .object({
    /** OpenAI-style `WIDTHxHEIGHT`；absent = 用 profile/preset。 */
    sizes: z.array(z.string().regex(/^\d+x\d+$/)).optional(),
    /** xAI/Gemini-style `16:9`；absent = 用 profile 的 9 比例。 */
    aspectRatios: z.array(z.string()).optional(),
    /** xAI `resolution`；`1k`/`2k`。 */
    resolution: z.enum(['1k', '2k']).optional(),
    /** 額外合併進 generate/edit body 的參數（gateway 專屬）。 */
    params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    /** 是否支援 /images/edits。 */
    supportsEdit: z.boolean().optional(),
    /** 編輯協議；absent = 由 profile 決定。 */
    editMode: z.enum(['openai-multipart', 'xai-json']).optional(),
  })
  .optional(),
```

Host 與 renderer 的型別也要同步加 `image`，並且把 **`input`** 一併補進 host/renderer 型別（`view_image` 的 `canViewImages` 會讀 `modelCapabilities.input.image`；少了它，私有 vision 模型宣告會被 Settings round-trip 丟掉）：

- `packages/host-core/src/settings/settings.ts` 的 `ProviderConfig.modelCapabilities` 加 `input?: { image?: boolean; file?: boolean }` 與同一 `image` 物件型別。
- `desktop/src/renderer/src/components/SettingsModal.tsx` 的 `ProviderModelCapabilities` 加 `input` 與 `image` 兩欄位（即使沒有編輯 UI）。
- `mergeModelCapabilities()` 加 `merged.image = mergeDefined(merged.image, capability.image)`；`resolveModelCapabilitiesWithSource()` 的 deep-copy 清單加 `image`（`sizes`/`aspectRatios` 陣列要複製）。`input` 已在 merge/deep-copy 清單中，但要確認 host/renderer 型別不再 strip。否則 Settings 一存就丟掉 `image`/`input`。

#### Profile 表（`sdk/src/impl/image-sizes.ts`）

| profile | 匹配 | 生成 body | 編輯 | 回應 | verifiedAt / 來源 |
| --- | --- | --- | --- | --- | --- |
| `openai` | host `api.openai.com` | JSON `size`；`n:1`；不送 `response_format` | `openai-multipart` `/images/edits`，`image[]` 1–4，`n:1`，`size` 用來源尺寸/比例（不用 auto）；不送 mask/input_fidelity/response_format | `data[].b64_json` | 2026-12-14；OpenAI Images reference / 2.6 announcement |
| `xai` | host `api.x.ai` | JSON `aspect_ratio` + `resolution:'1k'`；`n:1`；不送 `size`/`response_format` | `xai-json` `/images/edits`，`image`/`images` data URI 1–4，`aspect_ratio` 選用 | `data[].url` / `b64_json` + `mime_type` | 2026-12-14；xAI REST reference |
| `generic` | 其他 `openai-compatible`（unverified；需明確選擇，不保證） | JSON `size`；`n:1`；不送 `response_format` | **unsupported**，除非使用者宣告 `supportsEdit` + `editMode` | b64/url 都解析 | — |

- 匹配順序：使用者 `modelCapabilities.image` > provider id/host profile > `generic`。
- `generic` **不是自動支援**：Settings 標 unverified，需使用者明確選擇；未選 `imageModel` 仍然 strip；handler 再驗。這符合 D4（未選不掛），不是預設嘗試所有 gateway。
- **不要用 model 名稱啟發式**判斷能力；名稱只用於 preset 的 size/ratio 表，且每列带 `verifiedAt`。
- `resolveImageProfile()` 回傳 `{ profileId, generateMode, editMode, allowedRatios, allowedSizes, resolution, verifiedAt }`；`image-sizes.ts` 同時保留 9 比例表。
- `modelCapabilities.image.params` 只允許額外欄位；實作要先剔除 `model`/`prompt`/`n`/`size`/`response_format`/`image`/`images` 等保留鍵，避免使用者宣告覆寫核心 body。

### 4.6 Run option 與 SDK 路由

#### `RunOptions`（`sdk/src/run.ts`）

```ts
/** Host-injected image config. Absent = generate_image/view_image disabled for this run. */
imageGeneration?: {
  /** `${providerId}/${model}` */
  model: string
  /** 1–10；default 4. */
  maxPerRun?: number
  /** Host-owned asset dir (desktop: dataDir/images/<taskId>; Android: filesDir/...). */
  outputDir?: string
}
```

#### 型別（`common/src/types/contracts/agent-runtime.ts`）

```ts
export type GeneratedImage = {
  imageId: string
  path: string
  mimeType: string
  width: number
  height: number
  model: string
  /** 編輯來源（image_path 輸入時）；顯示/lineage 用，不是 asset。 */
  sourcePath?: string
  editedFrom?: string[]
}

export type ImageGenerationDeps = {
  /** 顯示/錯誤訊息用。 */
  model: string
  maxPerRun: number
  /** max(8, maxPerRun + 4)，含失敗；由 create/edit closure 執行。 */
  maxAttempts: number
  /** 聊天模型是否支援 image input；只有 true 才允許看圖（列表不受限）；false/unknown 一律拒絕。 */
  canViewImages: boolean
  /** Build/Plan 以外的 Chat 沒有檔案工具；false 時 image_path 一律拒絕。 */
  allowProjectPaths: boolean
  /** 解析 provider/profile、size、cap、HTTP、下載/解碼、原子存檔、manifest。 */
  createImage: (input: {
    prompt: string
    aspectRatio: string
    signal: AbortSignal
  }) => Promise<GeneratedImage>
  /** image_ids（生成圖 + 附件）或 image_path（專案內既有圖片）→ 編輯；不接受 URL。 */
  editImage: (input: {
    prompt: string
    aspectRatio?: string
    /** 與 sourcePath 互斥。 */
    sourceImageIds?: string[]
    /** 與 sourceImageIds 互斥；SDK 內用 resolveFilePath + realpath 驗證。 */
    sourcePath?: string
    signal: AbortSignal
  }) => Promise<GeneratedImage>
  /** image_id 或 image_path → bytes + MIME + 尺寸；給 view_image 用。 */
  viewImage: (input: {
    /** 與 imagePath 互斥。 */
    imageId?: string
    /** 與 imageId 互斥；專案內既有圖片。 */
    imagePath?: string
    signal: AbortSignal
  }) => Promise<{
    path: string
    data: string
    mimeType: string
    width: number
    height: number
  }>
  /** 無 id/path 時列出 manifest（metadata only、新到舊、每頁 50 筆）。 */
  listImages: (input: { offset?: number; signal: AbortSignal }) => Promise<{
    images: Array<{
      imageId: string
      mimeType: string
      width: number
      height: number
      source: 'generated' | 'edited' | 'attachment'
      createdAt: number
      sourcePath?: string
    }>
    total: number
    /** 還有下一頁時回傳；沒有就 undefined。 */
    nextOffset?: number
  }>
}

export type AgentRuntimeDeps = {
  // ...
  /** 生圖依賴；host 未設定 imageModel 時 absent。 */
  imageGeneration?: ImageGenerationDeps
}
```

- `getAgentRuntimeImpl()` 新增 `imageGeneration?: RunOptions['imageGeneration']`、`apiKeyOverrides`、`canViewImages`、`allowProjectPaths` 參數；`sdk/src/run.ts` 把這些傳進去，函式內呼叫 `createImageGeneration({ option, apiKeyOverrides, canViewImages, allowProjectPaths })` 後放進 deps。
- `canViewImages` 由目前聊天模型的能力計算（`catalogSupportsImageInput` + 使用者 `modelCapabilities.input`）；**只有 true 才允許 `view_image` 的看圖模式**；false/unknown 一律回 `view-unsupported`（列表模式只回 metadata，不受此限）。**不要用生圖模型的 capability 判斷聊天模型能不能看圖。**
- `allowProjectPaths` 由 `activeRootId !== 'base-chat'` 決定；Chat 沒有檔案工具，`image_path` 一律 `image-path-unavailable`，只能靠 `image_ids`（生成圖/附件）。
- 即使 `canViewImages === true`，provider 仍可能對 media 回 400；SDK 收到含 media 的 400 時要移除該 media message、記 `[anybuff-image] media-rejected`、重試一次；不要把 media 留在 history。**實作位置**：`sdk/src/impl/llm.ts` 的 retry/failover 分類之前（目前 plain 400 會直接 throw 的分支）；把 messages 中 `view_image` 來源的 media 換成 `[viewed image <id>]` marker 後同模型重試一次，第二次仍 400 才失敗。
- 不要讓 image 路徑間接依賴 `getModelForRequest` 的 module-level 金鑰；`run.ts` 已有 `apiKeyOverrides`，直接傳給 image closure。
- **為什麼用 closure 而不是把 baseURL/apiKey 放進 deps**：provider 解析、金鑰、HTTP、bytes 處理都留在 `sdk`；`agent-runtime` 只負責工具語意與結果格式（agent-runtime 不 import sdk）。金鑰不會出現在 agent-runtime 的參數或日誌。

#### 解析順序（`sdk/src/impl/image-generation.ts`）

1. `options.imageGeneration`（host 傳入）→ 用它。
2. 否則讀 `provider-config` 的 `config.imageModel`（standalone SDK / 手寫 anybuff.json）→ `outputDir` 預設 `join(os.tmpdir(), 'anybuff-images')`。
3. 都沒有 → 回 `undefined`（`AgentRuntimeDeps.imageGeneration` 不掛）。
4. 有 model → `resolveConfiguredProviderModel({ model, loadedConfig, apiKeyOverrides })`；`apiKeyOverrides` 由 `createImageGeneration({ apiKeyOverrides })` 明確傳入。
   - 失敗 → `createImage`/`editImage` 回可讀錯誤（不是 throw 到 run 層）。
   - `provider.type !== 'openai-compatible'` 且沒有明確 `modelCapabilities.image` 宣告 → `provider-unsupported`。
   - `apiKeyEnv` 有設定但解析不到 key → `no-api-key`；`apiKeyEnv` 未設定／空字串的 keyless gateway 允許空 key。
   - `resolveConfiguredProviderModel()` 目前會在缺 env 時 throw；closure 要 catch 並轉成可讀錯誤。
5. `outputDir`：`mkdir -p`（0700）；載入/建立 manifest；每次寫入唯一檔名。

#### 呼叫 provider（生成）

```
POST {provider.baseURL 去尾斜線}/images/generations
Authorization: Bearer <apiKey>（有 key 才加）
Content-Type: application/json

openai profile:
{ "model": "<providerModel>", "prompt": "<prompt>", "n": 1, "size": "1536x1024" }

xai profile:
{ "model": "<providerModel>", "prompt": "<prompt>", "n": 1,
  "aspect_ratio": "16:9", "resolution": "1k" }
```

- **不套用 chat 的 `customBody` / 相容 fetch**：那些是 chat body 的轉換（tool_choice、stop、reasoning）；生圖 body 不同，硬套會送錯參數。gateway 專屬參數用 `modelCapabilities.image.params`。
- Headers 與 chat 一致：`Authorization` + `user-agent: ai-sdk/openai-compatible/<VERSION>/anybuff`（或直接呼叫 vendored model）。
- 實作方式（依 profile 分開）：
  - **OpenAI profile**：直接用修改後的 vendored `OpenAICompatibleImageModel.doGenerate`（已移除硬編碼 `response_format`、解析 b64/url），或等價 `fetch`。
  - **xAI profile**：**不走 vendored class**——該 class 不轉發 `aspectRatio`（只發 `unsupported-setting` warning 後丟棄），body 只有 `model/prompt/n/size/providerOptions.openai`。xAI 生成用 profile-specific raw fetch body builder（與 edit 同一條路徑），直接送 `aspect_ratio` / `resolution`。
  - 兩者都不經過 `getModelForRequest`（那是 language model）。
- `response_format`：**不硬編碼**。gpt-image 預設回 `b64_json`；xAI 預設回 `url`。兩者都解析。
- `url` 下載：重用 `sdk/src/tools/ssrf.ts` 的 `assertUrlAllowed()`（含 DNS 解析與私有網段判斷）。只允許 `https://`；只有 provider baseURL 本身是 loopback 時，才額外允許同 host 的 `http://localhost|127.0.0.1`。**不要讓 fetch 自動跟 redirect**：`redirect:'manual'`，每一 hop 都重跑 `assertUrlAllowed()`，最多 3 次；第 4 次拒絕。不帶 provider 的 `Authorization`；上限 20 MB；60 秒 timeout；把 `read-url.ts` 的 streaming `readResponseBytes` 抽成 shared helper 或 export，邊讀邊計數；不要 `arrayBuffer()` 一次載入。
- 回應無圖 → `provider-empty`。
- 429/5xx → 不在 SDK 內自動重試（付費請求；避免重複計費）。錯誤訊息帶 status 與截斷後的 body（≤300 字，redact `Bearer`/`sk-`）。

#### 逾時與 abort

- 生成/編輯：`AbortSignal.any([runSignal, AbortSignal.timeout(300_000)])`。
- 下載：`AbortSignal.any([runSignal, AbortSignal.timeout(60_000)])`。
- 使用者按 Stop → `AbortError` → 工具回 `aborted`，不留下半寫入檔案（temp 清掉）。

### 4.7 工具定義

#### `generate_image`（新檔 `common/src/tools/params/tool/generate-image.ts`）

```ts
export const GENERATE_IMAGE_SIZES = {
  '1:1': { width: 1024, height: 1024 },
  '16:9': { width: 1392, height: 752 },
  '9:16': { width: 752, height: 1392 },
  '4:3': { width: 1184, height: 880 },
  '3:4': { width: 880, height: 1184 },
  '3:2': { width: 1248, height: 832 },
  '2:3': { width: 832, height: 1248 },
  '21:9': { width: 1568, height: 672 },
  '9:21': { width: 672, height: 1568 },
} as const
```

- `prompt`：trim、1–2000 字。
- `aspect_ratio`：上述 enum，optional；生成預設 `1:1`；編輯未帶時用第一張來源圖的比例。
- `image_ids`：optional array，1–4 個 `img_[0-9a-f]{20}`；接受本 task manifest 的**生成圖與對話附件**；有值 = 編輯，無值 = 生成。
- `image_path`：optional string（trim、1–2048）；專案相對或專案內絕對路徑；有值 = 編輯。只接受 PNG/JPEG/WebP（GIF 可 view、不可 edit）；realpath 後必須仍在專案內；≤20 MB。
- `image_ids` 與 `image_path` **互斥**；同時出現 → `image-source-conflict`。
- **不放 `image_url`、`n`、`mask`、輸出 `path`**。
- **本計畫固定 schema**：`image_ids` / `image_path` 永遠存在（baked tool definitions），不支援編輯的模型在 runtime 回 `edit-unsupported`；這是與 Kelivo 動態 schema 的刻意差異。若之後要隱藏，需改 generator/tool 定義產生路徑。
- `additionalProperties: false`。
- `endsAgentStep = true`；**不可**加入 `TOOLS_WHICH_WONT_FORCE_NEXT_STEP`。
- 輸出 schema：

```ts
jsonToolResultSchema(
  z.union([
    z.object({
      image_id: z.string(),
      path: z.string(),
      mimeType: z.string(),
      width: z.number(),
      height: z.number(),
      model: z.string(),
      editedFrom: z.array(z.string()).optional(),
      sourcePath: z.string().optional(),
    }),
    z.object({ errorMessage: z.string() }),
  ]),
)
```

工具描述（BYOK 版）：

```
Generate one image (about one megapixel) from a text prompt, for example a hero image, illustration, card, background, product shot or placeholder art. Use it only when the request calls for new images.

To edit an image, pass either image_ids (one or more, up to 4) for an image generated in this conversation or attached by the user, or image_path for an existing image inside the project (for example "assets/logo.png"). Describe what should change and what must stay the same. Do not pass both. image_url is not supported: do not pass https URLs, and do not pass paths outside the project.

The image is saved on this computer and shown to the user in the chat. It returns an image_id, file path, MIME type, width and height. Use view_image when you need to actually see the result. When the project needs the file, copy it into the project with run_terminal_command (for example `cp "<path>" public/images/hero.png`; on PowerShell use `Copy-Item`). Never put the app-data path in project code.

In Chat mode there are no project files: image_path is not available, so ask the user to attach the image instead.

Do not read the image file with read_files, add a Markdown image, or claim you inspected the pixels before calling view_image. If the selected model does not support the requested aspect_ratio, the tool returns an error listing the supported ratios; choose one of them and tell the user.

Write a specific prompt and choose the aspect_ratio that fits where the image goes. Generated text, logos and exact layouts are unreliable; build those in code instead. Generate only the images the work needs, not variations.
```

（Chat 模式沒有 `run_terminal_command`；描述用 "when available" 的語氣，並由 Chat instructions 補一句「你無法把檔案放進專案，生成後告訴使用者圖片已存好」。）

#### `view_image`（新檔 `common/src/tools/params/tool/view-image.ts`）

- 名稱 `view_image`；`endsAgentStep = true`；`additionalProperties: false`；**不可**加入 `TOOLS_WHICH_WONT_FORCE_NEXT_STEP`（否則單獨看圖會直接結束回合）。
- 輸入：`image_id`（`img_[0-9a-f]{20}`）、`image_path`（專案內既有圖片），或**都不給**（列出本 task 圖片）；同時給 → `image-source-conflict`。
- `offset`：optional integer ≥0；只有列出模式使用（與 id/path 同給時忽略）；預設 0；每頁最多 50 筆。
- 輸出：
  - 成功：`[ jsonToolResult({ image_id | image_path, path, mimeType, width, height, viewed: true }), ...mediaToolResult({ data: base64, mediaType }) ]`
  - 列表（無 id/path）：`jsonToolResult({ images: [{ image_id, mimeType, width, height, source, created_at, source_path? }], total, next_offset? })`；**不帶 media**。
  - 失敗：`jsonToolResult({ errorMessage })`
  - output schema 必須允許 media 與兩種 json 形狀：用 `z.array(toolResultOutputSchema)` 或等價 `z.union([json, media])`。只宣告單一 json schema 會讓 media part 或列表結果在驗證/型別面被 strip。
- 描述：

```
View an image so you can actually inspect it. Pass the image_id returned by generate_image (generated or attached), or image_path for an existing image inside the project. Call with no arguments to list the image ids in this conversation (metadata only; 50 per page, newest first) when you no longer know an id; pass offset from next_offset to see the next page. Use this before editing when the change depends on what the image currently looks like.

With an id or path, this returns the image to you as an image part, plus its id or path, MIME type and dimensions. Listing returns only metadata. It does not create a new image and does not count against the per-run image limit.

If the current chat model cannot view images, listing still works, but viewing returns an error. Do not claim you saw the image in that case; describe the edit from the user's words instead. Do not use read_files for images.
```

### 4.8 Handler

#### `handleGenerateImage`（新檔 `packages/agent-runtime/src/tools/handlers/tool/generate-image.ts`）

```ts
export const handleGenerateImage = (async (params) => {
  await params.previousToolCallFinished
  const deps = params.imageGeneration
  if (!deps) {
    return { output: jsonToolResult({ errorMessage:
      'Image generation is not configured. Ask the user to choose an image model in Settings → General.' }), creditsUsed: 0 }
  }
  const { prompt, aspect_ratio, image_ids, image_path } = params.toolCall.input
  if (image_ids?.length && image_path) {
    return { output: jsonToolResult({ errorMessage:
      'Pass either image_ids or image_path, not both.' }), creditsUsed: 0 }
  }
  if (image_path && !deps.allowProjectPaths) {
    return { output: jsonToolResult({ errorMessage:
      'image_path is not available in Chat mode. Attach the image to the chat instead.' }), creditsUsed: 0 }
  }
  try {
    const image = image_ids?.length
      ? await deps.editImage({ prompt, aspectRatio: aspect_ratio, sourceImageIds: image_ids, signal: params.signal })
      : image_path
        ? await deps.editImage({ prompt, aspectRatio: aspect_ratio, sourcePath: image_path, signal: params.signal })
        : await deps.createImage({ prompt, aspectRatio: aspect_ratio ?? '1:1', signal: params.signal })
    return {
      output: jsonToolResult({
        image_id: image.imageId,
        path: image.path,
        mimeType: image.mimeType,
        width: image.width,
        height: image.height,
        model: deps.model,
        ...(image.editedFrom ? { editedFrom: image.editedFrom } : {}),
        ...(image.sourcePath ? { sourcePath: image.sourcePath } : {}),
      }),
      creditsUsed: 0,
    }
  } catch (error) {
    return { output: jsonToolResult({ errorMessage: toImageErrorMessage(error) }), creditsUsed: 0 }
  }
}) satisfies CodebuffToolHandlerFunction<'generate_image'>
```

- handler 參數包含 `...params`，所以 `imageGeneration` 直接可用。
- `creditsUsed: 0`（BYOK）。
- **不 throw**：所有錯誤都轉 `errorMessage`。
- **size/profile/capability 的解析在 SDK closure**；agent-runtime 不 import provider config，也不假設自己知道 `modelCapabilities.image`。
- `image_ids` 的數量/格式與 `image_path` 的專案歸屬由 schema + SDK 再驗；handler 只傳。
- `image_ids` / `image_path` 互斥在 handler 先擋一次（schema 的 `refine` 也擋）；SDK 仍再驗。
- 生成時 `aspect_ratio` 未帶 → `1:1`；`image_ids` 編輯未帶 → `undefined`，由 SDK 用第一張來源圖比例；`image_path` 編輯未帶 → 用該檔尺寸的比例。
- handler 把內部的 `image.imageId` 映射成工具結果的 `image_id`（snake_case），不要直接把 camelCase 物件丟給 schema。

#### `handleViewImage`（新檔 `packages/agent-runtime/src/tools/handlers/tool/view-image.ts`）

```ts
export const handleViewImage = (async (params) => {
  await params.previousToolCallFinished
  const deps = params.imageGeneration
  if (!deps) {
    return { output: jsonToolResult({ errorMessage:
      'Image viewing is not configured. Ask the user to choose an image model in Settings → General.' }), creditsUsed: 0 }
  }
  try {
    const { image_id: imageId, image_path: imagePath } = params.toolCall.input
    if (imageId && imagePath) {
      return { output: jsonToolResult({ errorMessage:
        'Pass either image_id or image_path, not both.' }), creditsUsed: 0 }
    }
    if (imagePath && !deps.allowProjectPaths) {
      return { output: jsonToolResult({ errorMessage:
        'image_path is not available in Chat mode. Attach the image to the chat instead.' }), creditsUsed: 0 }
    }
    if (!imageId && !imagePath) {
      const list = await deps.listImages({ offset: params.toolCall.input.offset, signal: params.signal })
      return {
        output: jsonToolResult({
          images: list.images.map((item) => ({
            image_id: item.imageId,
            mimeType: item.mimeType,
            width: item.width,
            height: item.height,
            source: item.source,
            created_at: item.createdAt,
            ...(item.sourcePath ? { source_path: item.sourcePath } : {}),
          })),
          total: list.total,
          ...(list.nextOffset !== undefined ? { next_offset: list.nextOffset } : {}),
        }),
        creditsUsed: 0,
      }
    }
    if (!deps.canViewImages) {
      return { output: jsonToolResult({ errorMessage:
        'The current chat model cannot view images. Describe the change from the user\'s words instead; do not claim you saw the image.' }), creditsUsed: 0 }
    }
    const image = await deps.viewImage({ imageId, imagePath, signal: params.signal })
    return {
      output: [
        ...jsonToolResult({
          ...(imageId ? { image_id: imageId } : { image_path: imagePath }),
          path: image.path,
          mimeType: image.mimeType,
          width: image.width,
          height: image.height,
          viewed: true,
        }),
        ...mediaToolResult({ data: image.data, mediaType: image.mimeType }),
      ],
      creditsUsed: 0,
    }
  } catch (error) {
    return { output: jsonToolResult({ errorMessage: toImageErrorMessage(error) }), creditsUsed: 0 }
  }
}) satisfies CodebuffToolHandlerFunction<'view_image'>
```

- `mediaToolResult` 的 media 會由 `convertToolResultMessage()` 轉成 user file message；工具訊息先送出，media 隨後，避免 providers 拒絕「tool message 內有 image」。
- `viewImage` 回 `path` 供 UI 縮圖/Open；JSON metadata 不含 base64。
- `view_image` 不計入 `maxPerRun`；只計入媒體 context 成本。
- 若 `image_id` 不在 manifest、`image_path` 不在專案/不是圖片、檔案超過 8 MB、magic byte 不是圖片 → `image-not-found` / `image-path-invalid` / `view-too-large` / `image-invalid`。

### 4.9 圖片落地、manifest 與資產生命週期

#### 目錄與 manifest

```
<dataDir>/images/<taskId>/
  manifest.json
  img_ab12cd34ef5678901234.png
  img_...
```

```ts
type ImageManifest = {
  version: 1
  images: Record<string, {
    file: string          // basename only
    mimeType: string
    width: number
    height: number
    bytes: number
    /** generated = agent 生成；edited = 編輯產物；attachment = 使用者附加。 */
    source: 'generated' | 'edited' | 'attachment'
    /** 生成/編輯模型；附件沒有。 */
    model?: string
    createdAt: number
    sourceImageIds?: string[] // edit lineage（image_ids）
    sourcePath?: string       // edit lineage（image_path；專案相對顯示值）
  }>
}
```

- `image_id` 格式 `img_[0-9a-f]{20}`（`img_` + 20 hex）。
- 檔名 `image_id + ext`；不含 prompt 文字（隱私）。
- manifest **原子寫入**（temp + fsync + rename；ADR-13）；不覆寫舊檔。
- 先寫圖片 temp → fsync → rename 成最終檔 → 寫 manifest；manifest 寫失敗時刪掉新圖片，回 `save-failed`（舊 manifest/舊圖保留）。
- 檔案權限：一般使用者檔案即可；目錄 `0700`。

#### 對話附件 materialize（`sdk/src/run.ts`）

- SDK run 開始、建立 user message 之前：先解析 `imageGeneration` option（host option 或 provider-config）取得 `outputDir`，再用同一個 `outputDir` materialize；對 `content` 的每個 image part：
  - base64 解碼 → magic byte；只接受 PNG/JPEG/WebP/GIF；≤20 MB；失敗記 `[anybuff-image] attach-rejected` 並 skip（不擋 run）。
  - `imageId = 'img_' + sha256(bytes).slice(0,20)`；同一張圖重貼/重跑 → 同 ID；manifest 已有且檔案存在 → no-op。
  - 不存在 → 原子寫入 `<outputDir>/img_<id>.<ext>` → manifest `{ source:'attachment', file, mimeType, width, height, bytes, createdAt }`。
  - 回傳與 `content` 同序的 `attachmentImageIds`（invalid 位置為 `undefined`）；不需要改 `RunImagePart` 型別。
- SDK 在 user message 末尾追加 `[Attached image IDs: img_a, img_b]`（只影響送給模型的內容；task transcript / `displayText` 不變）。
- 附件**不計入** `maxPerRun` / `maxAttempts`；使用者自己上傳的圖不是 agent 的生成配額。
- 附件與生成圖共用 `view_image` / `editImage` / fork / delete 路徑。
- 同一 task 的附件只 materialize 一次；materialize 與生成/編輯共用 manifest 的 single-writer queue。
- GIF 附件可以 `view_image`，但拿來編輯會回 `edit-input-invalid`（edit API 只收 PNG/JPEG/WebP）。
- `deleteTask` / `forkSession` 既有清理/複製邏輯直接蓋到附件。
- **只在 `enabled`（有 `imageModel`）時 materialize**；沒選生圖模型時不寫任何附件檔。

#### `createImage` / `editImage`

```ts
async function createImage(input) {
  const provider = resolveProvider(...)
  const profile = resolveImageProfile({ provider, model, capabilities })
  const size = resolveImageSize({ profile, aspectRatio: input.aspectRatio })
  budget.reserveAttempt()
  try {
    const bytes = await callImagesEndpoint({ ...profile, size })
    const info = detectImage(bytes)
    if (!info) throw new ImageError('image-invalid', 'Provider returned data that is not a PNG/JPEG/WebP/GIF image.')
    const imageId = makeImageId()
    const target = join(outputDir, `${imageId}.${info.extension}`)
    await writeImageAtomic(target, bytes)
    await appendManifest({ imageId, file: basename(target), ...info, bytes: bytes.byteLength, source: 'generated', model, createdAt: Date.now() })
    budget.completeSuccess()
    return { imageId, path: target, mimeType: info.mimeType, width: info.width, height: info.height, model }
  } catch (error) {
    budget.completeFailure()
    throw error
  }
}
```

- MIME 判斷用 magic byte（PNG `89 50 4E 47`、JPEG `FF D8 FF`、WebP `RIFF....WEBP`、GIF `GIF8`），不信任 `content-type`。
- 尺寸用 header 解析（PNG IHDR、JPEG SOF、WebP VP8/VP8L/VP8X、GIF logical screen）；解析失敗時用請求的 `size`/`aspect_ratio` 作為 fallback，並記 `[anybuff-image] size-fallback`。
- 每次寫入唯一檔名；絕不覆寫既有檔。
- **計數語意**：`maxPerRun` 只計算**成功寫入**的圖片（生成 + 編輯）；失敗不扣。`maxAttempts = max(8, maxPerRun + 4)`（含失敗）。`reserveAttempt()` 在 HTTP 前同步扣；成功才 `completeSuccess()`，任何錯誤 `completeFailure()`。`maxPerRun=10` 時 attempts 為 14。
- 名額在 `await createImage/editImage` 之前同步保留；不要在 HTTP 回來後才加總。

#### `viewImage`

- `image_id`：從 manifest 找；只接受 `file` basename。`resolve(outputDir, file)` 後驗證 `dirname === outputDir`；拒絕 symlink/`..`。
- `image_path`：走 §4.10 的專案內解析（resolve → realpath → stat → magic byte）；不進 manifest。
- 讀檔前檢查 size ≤8 MB（base64 後會更大；這是傳給 LLM 的上限）。
- 讀 bytes → magic byte 驗證（view 允許 PNG/JPEG/WebP/GIF）→ base64 → 回 `{ path, data, mimeType, width, height }`。
- 不寫檔、不改 manifest、不計 cap。
- 不存在的 ID → `image-not-found`；跨 task ID → 同上（per-task manifest）；`image_path` 失敗 → `image-path-*`。

#### 資產生命週期

- **deleteTask**（`packages/host-core/src/settings/settings.ts`）：在現有 transcript/runState/checkpoint 清理後，`rmSync(join(dataDir,'images',taskId), { recursive:true, force:true })`；只對 `isValidTaskId` 執行；不影響其他 task。
- **forkSession**（`packages/host-core/src/sessions/session-store.ts`）：在寫新 transcript **之前**，若來源 `<dataDir>/images/<taskId>` 存在，`cpSync(src, dst, { recursive:true })` 到新 task id；失敗 → 回 `{ ok:false, error:'Could not copy image assets' }` 並清掉新目錄，不留下半個 fork。成功後 transcript 裡的 `image_id`/path 仍有效（path 要改寫成新 task 目錄；見下）。
- **fork path 改寫**：transcript 的 `tool.image.path` 內含舊 task 目錄；fork 後要遞迴把 `images/<oldTaskId>/` 換成 `images/<newTaskId>/`（`/` 與 `\` 都要處理），只改這個前綴，不動其他欄位。或讓 `readFileData` 以 `image_id` 解析（較好，但需要 host 端 manifest 查詢）；本計畫用「複製 + path 前綴改寫」較簡單。
- **fork run state**：`truncateRunStateAtFork` 前先把 `view_image` 的 media/file parts 換成 `[viewed image <id>]` marker；否則 base64 會複製到新 task。
- **transcript 寫入失敗**：如果圖片目錄已複製但 `saveTaskTranscript` 失敗，刪除剛複製的圖片目錄，避免 orphan。
- **moveTaskToProject**：不改圖片目錄（以 task id 為鍵）；續聊/顯示仍可讀。
- **exportConversation**：只匯出 `image_id`/path/metadata，不複製圖片、不嵌入 base64。
- **舊 task**：沒有 manifest/圖片目錄 → `view_image`/編輯回 `image-not-found`；不影響生成新圖。

### 4.10 編輯（`image_ids` / `image_path`）

#### 輸入與驗證

- 三種來源：
  1. `image_ids`：本 task **生成**的圖片（manifest `source:'generated'/'edited'`）。
  2. `image_ids`：本對話**使用者附加**的圖片（manifest `source:'attachment'`，見 §4.9）。
  3. `image_path`：專案根目錄內的既有圖片。
- `image_ids`：1–4 個；全部必須存在於**本 task** manifest；OpenAI multipart 每張 ≤20 MB；xAI JSON data URI 每張 ≤8 MB（base64 膨脹）；magic byte 必須是 PNG/JPEG/WebP（GIF 可 view、不作 edit 輸入）。
- `image_path`：一次一個；`resolveFilePath(projectRoot, image_path)` 後 `isWithinProject === true`；再對 `projectRoot` 與 target 做 `fs.realpath`，realpath 後仍須在專案內（擋 symlink 逃逸）；`stat` 必須是 regular file；≤20 MB；magic byte PNG/JPEG/WebP；尺寸由 header 解析。
- `image_ids` 與 `image_path` **互斥**；handler/schema 先擋，SDK `editImage` 再擋一次（both → `image-source-conflict`）。
- **不接受 `image_url`/https、專案外絕對路徑、其他 task 的 ID。**
- `allowProjectPaths === false`（Chat mode）→ `image_path` 回 `image-path-unavailable`；handler 先擋、SDK 再擋（defense in depth）。
- `image_ids` 的第一張來源圖決定預設 `aspect_ratio`；`image_path` 用該檔 header 的比例：OpenAI edit 的 `size` 直接用來源 `WxH`（reference 明列 edit 可任意 `WIDTHxHEIGHT`）；xAI 沒有 `size`，把比例映射到最接近的 9 比例（記 `[anybuff-image] ratio-mapped <src>→<dst>`）。若使用者帶 `aspect_ratio`，用它。
- 輸出永遠是**新** `image_id`、manifest `source:'edited'`；`sourceImageIds` 或 `sourcePath` 記錄來源；原圖/原專案檔不覆寫。
- 編輯計入 `maxPerRun` 與 `maxAttempts`；`image_path` 的來源讀取不計 cap。

#### `image_path`：專案內既有圖片

- 解析：`sdk/src/tools/path-utils.ts` 的 `resolveFilePath(projectRoot, image_path)`；`projectRoot` 是本 run 的 `cwd`。
- `isWithinProject` false → `image-path-outside-project`；不要嘗試讀取。（`read_files` 可讀專案外檔案；`image_path` 刻意更嚴，因為編輯 API 會把 bytes 送給 provider。）
- symlink：`fs.realpath(projectRoot)` 與 `fs.realpath(target)` 都算；target realpath 必須在 root realpath 之內。用 `path.relative(rootReal, targetReal)` 判斷，不要用字串 `startsWith`。
- 型別：magic byte 必須是 PNG/JPEG/WebP；SVG/PDF/GIF/BMP 一律 `image-path-invalid`（edit API 只收 raster）。
- 大小：≤20 MB；xAI profile 另外 ≤8 MB（data URI 膨脹）。超過 → `image-path-too-large` / `edit-input-too-large`。
- 讀取一次、立刻使用；不做 TOCTOU 二次讀取。原檔不複製進 app data（隱私/磁碟）；manifest 只記 `sourcePath` 顯示用。
- 錯誤訊息不要回絕對路徑（可能含使用者名稱）；回專案相對路徑。`image-path-unreadable` 的 `<reason>` 只放 `error.code`（ENOENT/EACCES/…），**不要放 `error.message`**（Node 的 message 含完整路徑）。
- 讀取面與 `read_files` 同級（Build 模式沒有逐次核准）；但 `image_path` 只接受 image MIME（magic byte），不能外傳文字檔。不套 gitignore（明確路徑優先）；`.git/`/`node_modules/` 由 magic byte 自然排除。
- 若使用者宣告了 `modelCapabilities.image.sizes`，來源 `WxH` 不在清單內 → `size-unsupported`（列出可用 sizes），不要偷偷改比例。

#### OpenAI profile

```
POST {baseURL}/images/edits
Content-Type: multipart/form-data

model=<providerModel>
prompt=<prompt>
image[]=<file 1> ...（1–4）
n=1
size=<來源 manifest 的 WxH；有 aspect_ratio 時依比例映射；不要用 auto>
```

- 不送 `mask`、`input_fidelity`、`response_format`；`quality`/`output_format` 用 provider 預設。
- 回應 `data[].b64_json`（GPT Image 模型）；解析第一張。
- 多張輸入：重複 `image[]`；第 1 張決定預設比例。
- `size`：用第一張來源圖的 manifest 尺寸（`image_path` 用 header 解析的尺寸）；有 `aspect_ratio` 時映射到對應 size；不要用 `auto`，避免靜默變成 1024×1024。缺尺寸才省略並記 log。
- `gpt-image-2.6` 不送 `input_fidelity`（reference 明說 gpt-image-2 omit）。

#### xAI profile

```
POST {baseURL}/images/edits
Content-Type: application/json

{
  "model": "<providerModel>",
  "prompt": "<prompt>",
  "image": { "url": "data:image/png;base64,...", "type": "image_url" },
  "aspect_ratio": "16:9" // optional
}
```

- 多張：`images: [{ url: dataUri, type:'image_url' }, ...]`（1–4；xAI 支援到 5）。
- 單張 `image_path` 也轉成同一種 data URI；若 bytes >8 MB 在建立 body 前就回 `edit-input-too-large`。
- xAI body 的 `image.url` 是 AnyBuff 自己從 manifest 或 `image_path` 產生的 data URI；不是工具輸入的 `image_url`，也不是使用者提供的 URL。
- 不送 `deferred`（本計畫同步等待）。
- 回應 `data[].url`（通常）或 `b64_json`；url 走 §4.6 的 SSRF 下載。
- 不要把 provider `Authorization` 帶到下載請求。

#### Generic / unknown provider

- 預設 `edit-unsupported`：訊息「<model> is configured for generation only. Set modelCapabilities.image.supportsEdit + editMode, or choose an OpenAI/xAI model.」
- 使用者可在 `modelCapabilities.image` 宣告 `supportsEdit: true` + `editMode: 'openai-multipart'` 或 `'xai-json'`；這是進階宣告，風險自負，仍走同樣的 SSRF/大小/路徑防護。

#### 編輯錯誤

| 代碼 | 訊息 |
| --- | --- |
| `edit-unsupported` | `<model> does not support image editing. Choose an edit-capable model.` |
| `image-not-found` | `Image <id> is not in this conversation's image manifest.` |
| `image-source-conflict` | `Pass either image_ids or image_path, not both.` |
| `image-path-outside-project` | `image_path must point to a file inside the project. Attach the file to the chat instead.` |
| `image-path-invalid` | `image_path is not a PNG, JPEG or WebP image inside the project.` |
| `image-path-too-large` | `image_path is larger than 20 MB.` |
| `image-path-unreadable` | `Could not read image_path (<code>).` |
| `image-path-unavailable` | `image_path is not available in Chat mode. Attach the image to the chat instead.` |
| `edit-input-too-many` | `You can edit at most 4 images at once.` |
| `edit-input-invalid` | `One of the source images is not a PNG, JPEG or WebP image.` |
| `edit-input-too-large` | `A source image is larger than the input limit (20 MB; 8 MB for xAI data URIs).` |
| `image-url-unsupported` | `image_url is not supported. Use image_ids or image_path.` |

### 4.11 `view_image` 的 context 政策

- `view_image` 是唯一會把圖片 bytes 放進 LLM context 的路徑；這是它存在的目的。
- 一次一張；輸入是 `image_id`（生成圖/附件）、`image_path`（專案內既有圖片），或都不給（列出 manifest，每頁 50 筆、`next_offset` 分頁、metadata only）；base64 上限 8 MB；超過回 `view-too-large`（不做縮圖/壓縮）。**列表模式不需要 `canViewImages`**（只回 metadata）；真正看圖才需要 true。
- 工具結果 JSON 只有 metadata；media part 由 `convertToolResultMessage()` 轉成 user file message。`image_path` 版本也回 `image_path`（專案相對）供 UI/標記使用。
- **transcript**：`TaskMessage.tool.image` 只存 `image_id`/MIME/尺寸/`viewed`，不存 base64。
- **run state**：`view_image` 的 media 只屬於當前 run；persist 前必須 sanitize 成 `[viewed image <id>]` 文字（或等價 marker），避免 8 MB base64 進 `runState`/下一次 context。實作位置在 SDK 的 message-history 持久化邊界。**這是本計畫的 blocker：sanitize 做不到就不要上線 `view_image`，不要用「每回合一次」妥協。**
- **context pruner / compact-history**：不得把 `view_image` media 當成一般 user attachment 永久保留；壓縮時用 `[viewed image <id>]` 或 `[viewed image <path>]` marker。`view_image` 的 tool result JSON 必須帶 `viewed:true` + `image_id`/`image_path`，讓 compact-history/pruner 能識別 `view_image` 之後的 image file part，不要只靠 `lastUserImageParts`。
- 下一個回合若還要看圖，agent 必須再呼叫 `view_image`（manifest 還在）。
- 列出模式（無 id/path）只讀 manifest、不讀 bytes、不計 cap；日誌記 `[anybuff-image] list count=<n>`。
- `view_image` 不計 `maxPerRun`；日誌記 `[anybuff-image] view id=<id>` 或 `[anybuff-image] view path=<rel>`（bytes 已在 §4.15 的日誌格式）。

### 4.12 聊天室顯示

`desktop/src/renderer/src/components/ChatMessage.tsx` 的 `ToolCard`：

- `toolIcon` / `toolLabel` 新增 `generate_image`（image icon、label「Generate image」）與 `view_image`（eye icon、label「View image」）。
- `toolSummaryChips`：
  - `generate_image`：`aspect_ratio`/尺寸、prompt 前 40 字、`image_id` 短碼；編輯顯示 `editedFrom` 來源，`image_path` 編輯顯示 `sourcePath`。
  - `view_image`：`image_id` 短碼或 `image_path`（專案相對）。
- 展開時：
  - **不要解析 `tool.detail`**：新增 `UiEvent.image`（`packages/host-core/src/contracts/types.ts`）；`start-run.ts` 只認 json part 內有 `path` 的結果（生成/編輯/看圖），列表結果（只有 `images[]`）不設 `UiEvent.image`：
    ```ts
    image?:
      | {
          /** generate_image 一定有；view_image(image_path) 沒有。 */
          image_id?: string
          /** 只有 view_image(image_path) 才有。 */
          image_path?: string
          path: string
          mimeType: string
          width: number
          height: number
          model?: string
          editedFrom?: string[]
          sourcePath?: string
          viewed?: boolean
        }
      | { errorMessage: string }
    ```
    在 `start-run.ts` 的 `tool_result` case 從 `e.output` 的第一個 `type:'json'` part 抽取；`App.tsx` 建立/更新 `ToolItem` 時帶上；`ToolItem` 加同名 optional 欄位。
  - `generate_image` 成功：工具卡只留 prompt/比例與 id 摘要、**不內嵌圖片**；由 `buildChatNodes` 依 `tool.image` 產生主對話的 image 節點（`ImageMessage`：呼叫 `window.AnyBuff.readFileData(image.path)` 取得 data URL、點擊開 lightbox、Copy image ID / Copy path / Open）。
  - `view_image` 成功：工具卡不內嵌圖片；結果同樣以主對話 image 節點顯示（`viewed: true` →「Viewed image」，含 id/尺寸/Open），同一 `image_id` 或路徑已在主對話顯示時不再新增（去重）。
  - `view_image` 列表（無 id/path）：不設 `UiEvent.image`，沿用一般 JSON tool card fallback，顯示 `Images: <total>` 與 id 文字；**不新增 gallery / 不做分頁 UI**。
  - 按鈕：Desktop「Open」用既有 shell-only `AnyBuff:openPathExternal`；「Copy path」；「Copy image ID」。Android 不顯示 Open（或顯示提示），但可 Copy ID。
  - `image` 是 `{ errorMessage }` → 紅字訊息，不顯示圖片框。
  - 檔案 >8 MB 或 `readFileData` 回 `too-large` → 「Image saved at <path> (too large to preview)」。
- 不要在 renderer 快取 base64 到 transcript；用 component state + `Map<path, dataUrl>`（上限 8 筆）避免重複讀取。
- **歷史重播**：`TaskMessage.tool` 加 `image`；`session-store.ts` 的 `tool_result` 寫入 `ev.image`；`getTaskView` 的 transcript 直接攤平到 `App.tsx`（`setChatItems(items)`）。少了這步，重開對話只看得到路徑文字。
- `export-conversation.ts`：`generate_image` 匯出 prompt、比例、`image_id`、路徑、`editedFrom`、`sourcePath`；`view_image` 匯出 `image_id`/`image_path`/`viewed`；不匯出 base64、不複製圖片。
- Android：`host-ws.ts` 已有 `readFileData`；WebView 的 `img` data URL 大小受 8 MB 限制。

### 4.13 Agent 工具面

#### Generator（`scripts/generate-desktop-agents.ts`）Patch #10

- 新增：
  ```ts
  const IMAGE_TOOLS = ['generate_image', 'view_image']
  ```
- **只把兩個工具加到兩個 root**：`base2`（Build）與 `base-chat`（Chat）。不要加進整個 `BASE_AGENT_IDS`：`base-deep`、`base2-lite`、`base2-plan` 等可能是子代理或非本計畫 root，掛了會拿到沒有 `imageGeneration` deps 的工具而報錯。Plan 模式維持「不產出/不編輯資產」。
- **自訂子代理 opt-in（預設不給）**：generator 不碰 `.agents/`；使用者可在自訂代理的 `toolNames` 列 `generate_image`（必要時 `view_image`）——列了才算 opt-in。精靈 `TOOL_OPTIONS` 新增兩個選項但不預選、範本不含；`applyImageToolSurface` 只在 `activeRootId === 'base2'` 時保留自訂代理的工具。
- `CHAT_TOOLS` 加入兩個工具（Chat 沒有檔案工具，但可以生成、看圖、編輯並顯示；使用者的 `imageModel` 未設時，run 前會被剝除）。
- `ANYBUFF_CHAT_INSTRUCTIONS` 補一句：
  > You can generate, edit and view images with `generate_image` / `view_image` when the user asks. The user must have chosen an image model in Settings → General first. You cannot copy files into a project in Chat mode; tell the user where the image was saved.
- 不要碰 `agents/` 上游檔案；只在 generator 的縫合層加。
- 重跑 `bun scripts/generate-desktop-agents.ts`，更新 `bundled-agents.test.ts` 的預期（base2/base-chat 含兩個工具、base2-plan 不含）。

#### Run 前剝除（`packages/host-core/src/run/start-run.ts`）

```ts
function applyImageToolSurface(
  defs: Record<string, any>,
  opts: {
    enabled: boolean
    roots: readonly string[]        // base2 / base-chat
    customIds: ReadonlySet<string>  // .agents/ ids from buildAgentDefinitions().local
    activeRootId: string            // base2 / base2-plan / base-chat
  },
): void {
  const roots = new Set(opts.roots)
  const tools = new Set(['generate_image', 'view_image'])
  for (const [id, def] of Object.entries(defs)) {
    if (!Array.isArray(def.toolNames)) continue
    const isRoot = roots.has(id)
    // 自訂代理：toolNames 明列 = opt-in；Plan run 不產出資產。
    const isCustomOptIn =
      opts.customIds.has(id) && opts.activeRootId === 'base2'
    if (!opts.enabled || (!isRoot && !isCustomOptIn)) {
      def.toolNames = def.toolNames.filter((t: string) => !tools.has(t))
    }
  }
}
```

- 在 run 路徑、`buildAgentDefinitions()` 回傳之後、`client.run()` 之前呼叫；`roots` 固定 `['base2', 'base-chat']`，**不要用 `[agentId]`**（`base2-plan` 也是 agentId）；`customIds` 取 `built.local.agents.map((a) => a.id)`；`activeRootId` 是本次 run 的 root。
- `enabled = Boolean(getImageGenerationConfig())`；**沒設定時連自訂代理也剝除**（R1：沒有模型就沒有工具面）。內建子代理（`base-deep`、`editor` 等）既不在 `roots` 也不在 `customIds`，一律剝除；即使未來上游替子代理加了工具，strip 仍會拿掉。
- **自訂子代理 opt-in**：`.agents/` 代理被合併進 `definitions`（`buildAgentDefinitions` 以 custom 覆蓋 bundled），其 `toolNames` 由使用者撰寫；列了 `generate_image` / `view_image` 才算 opt-in。generator 不碰自訂代理；精靈 `TOOL_OPTIONS` 提供選項但**不預選**。
- **Plan / Chat 邊界**：`activeRootId === 'base2-plan'` 時自訂代理也剝除（維持 Plan 不產出資產）；`base-chat` 不注入自訂代理（`buildAgentDefinitions` 只注入 `base2`/`base2-plan`，既有行為），所以 Chat 不會有自訂生圖子代理。
- **子代理 deps 與 cap**：`spawn-agent-utils.ts` 的 `extractSubagentContextParams` 加 `imageGeneration`——與 root 共用同一 closure，**cap/attempts 是整個 run 共享**（root 生 3 張後，子代理最多再生 1 張，`maxPerRun=4`）。工具面仍是唯一開關：bundled 子代理沒有工具。
- **manifest 併發**：closure 內用 single-writer queue 序列化 manifest 的 read-modify-write 與 `image_id` 配置（root 與並行子代理可能同時生成）。
- **`view_image` 在自訂子代理**：gate 仍用 run-level `canViewImages`（以 root 模型計算）；自訂代理宣告不同 `model` 屬進階用法，錯誤方向由 `media-rejected` retry 接住。
- **Chat 邊界**：`createImageGeneration` 收 `allowProjectPaths: activeRootId !== 'base-chat'`；Chat 只能用 `image_ids`（生成圖/附件），`image_path` 回 `image-path-unavailable`。Chat 本來就沒有檔案工具，不能靠生圖工具繞過。
- 不在 run 時動態「加入」工具：bundle 已有；避免與 generator 的單一事實來源打架。
- 傳給 `client.run`：
  ```ts
  ...(imageConfig ? { imageGeneration: imageConfig } : {}),
  ```
  `imageConfig.outputDir = join(dataDir, 'images', taskId)`。

### 4.14 安全與成本

| 項目 | 規則 |
| --- | --- |
| 金鑰 | 只走 `apiKeyOverrides` / `resolveApiKey`；不寫 `process.env`；不進工具結果、不進日誌；子程序照 `impl/env-sanitize.ts` |
| Provider URL | 只允許 `openai-compatible`；`baseURL` 由使用者設定，與 chat 同一信任邊界 |
| URL 回應下載 | 重用 `assertUrlAllowed()`；只 `https`，provider 本身是 loopback 時才允許同 host localhost；不帶 `Authorization`；20 MB / 60s；bounded read；redirect manual，每 hop 重驗 |
| 生成/編輯輸入 | `image_ids`（本 task 生成 + 對話附件）或 `image_path`（專案內既有圖片）；不接受 agent 發起的 URL、專案外路徑；≤4 張（`image_ids`）；OpenAI 每張 ≤20 MB、xAI data URI 每張 ≤8 MB；magic byte |
| `image_path` 讀取 | `resolveFilePath` + `isWithinProject` + 兩端 `realpath`；必須是 regular file；PNG/JPEG/WebP；≤20 MB；只讀不寫；錯誤訊息回專案相對路徑/代碼，不回絕對路徑；**只收 image MIME**，不能外傳文字檔 |
| 對話附件 | 只 materialize 本次 run `payload.content` 內的圖片；不抓 URL；magic byte + ≤20 MB；失敗 skip 並記 log；不計 cap |
| Prompt | ≤2000 字；不寫入檔名；日誌只記長度或前 80 字（可關） |
| 檔案路徑 | 只寫 `outputDir`；目錄 `0700`；manifest 的 `file` 只接受 basename；`view_image` 驗證 `dirname === outputDir` |
| 讀取 | 生圖/看圖卡只讀工具結果的 `path` 或 `image_id`；模型新增的讀取入口只有 `image_path`（專案內、image-only、≤20 MB） |
| 成本 | 1 張/呼叫；run 上限預設 4（1–10）；429/5xx 不自動重試；Settings 明示 provider 計費 |
| 終止 | Stop → abort 生成/編輯/下載；清 temp；不留半檔 |
| 內容 | 生成圖 base64 不回 transcript/工具結果；`view_image` 例外且 ≤8 MB、turn-scoped；不自動把圖放進專案；不做內容審查 |

### 4.15 錯誤碼與日誌

工具一律回 `{ errorMessage }`，訊息以使用者可採取的行動為主：

| 代碼（內部） | 訊息（範例） |
| --- | --- |
| `not-configured` | `Image generation is not configured. Ask the user to choose an image model in Settings → General.` |
| `provider-unsupported` | `Image generation needs an OpenAI-compatible provider or an explicit modelCapabilities.image declaration; 'anthropic' is anthropic-compatible.` |
| `model-unroutable` | `Cannot route image model 'x/y'. Check the provider mapping in anybuff.json.` |
| `model-not-capable` | `'openai/gpt-5.5' is not an image-output model. Choose an image model in Settings → General.` |
| `no-api-key` | `No API key for <provider>. Add it in Settings → Providers.` |
| `size-unsupported` | `Model <id> does not support aspect ratio 16:9. Supported: 1:1, 3:2, 2:3. Choose another ratio or model.` |
| `edit-unsupported` | `<model> does not support image editing. Choose an edit-capable model.` |
| `image-not-found` | `Image <id> is not in this conversation's image manifest.` |
| `image-url-unsupported` | `image_url is not supported. Use image_ids or image_path.` |
| `image-source-conflict` | `Pass either image_ids or image_path, not both.` |
| `image-path-outside-project` | `image_path must point to a file inside the project. Attach the file to the chat instead.` |
| `image-path-invalid` | `image_path is not a PNG, JPEG or WebP image inside the project.` |
| `image-path-too-large` | `image_path is larger than 20 MB.` |
| `image-path-unreadable` | `Could not read image_path (<code>).` |
| `image-path-unavailable` | `image_path is not available in Chat mode. Attach the image to the chat instead.` |
| `edit-input-too-many` | `You can edit at most 4 images at once.` |
| `edit-input-invalid` | `One of the source images is not a PNG, JPEG or WebP image.` |
| `edit-input-too-large` | `A source image is larger than the input limit (20 MB; 8 MB for xAI data URIs).` |
| `view-unsupported` | `The current chat model cannot view images. Describe the change from the user's words.` |
| `view-too-large` | `The image is larger than 8 MB and cannot be viewed.` |
| `provider-http` | `Image provider returned HTTP 400: <截斷 300 字>` |
| `provider-empty` | `The image provider returned no image.` |
| `image-invalid` | `The provider returned data that is not a PNG/JPEG/WebP/GIF image.` |
| `image-too-large` | `The generated image is larger than 20 MB.` |
| `download-failed` | `Could not download the generated image: <reason>` |
| `save-failed` | `Could not save the generated image: <reason>` |
| `limit-reached` | `This run reached the image limit (<maxPerRun>). Send another message to continue.` |
| `attempts-exhausted` | `Image generation failed <maxAttempts> times this run. Check the provider/model and try again.` |
| `aborted` | `Tool call cancelled: the run was aborted by the user.` |

日誌：

- `[anybuff-image] model=<id> size=<WxH> ms=<n> bytes=<n> ok`
- `[anybuff-image] model=<id> code=<code> ms=<n> error=<截斷>`
- `[anybuff-image] edit model=<id> inputs=<n> ms=<n> bytes=<n> ok`
- `[anybuff-image] view id=<id> bytes=<n> ok` / `[anybuff-image] view path=<rel> bytes=<n> ok`
- `[anybuff-image] attach id=<id> bytes=<n> ok` / `[anybuff-image] attach-rejected code=<code> bytes=<n>`
- `[anybuff-image] list offset=<n> count=<n> total=<n>`
- `[anybuff-image] path-read path=<rel> bytes=<n> ok` / `[anybuff-image] path-rejected path=<rel> code=<code>`
- `[anybuff-image] size-fallback requested=<WxH> actual=<WxH>`（header 解析失敗）
- `[anybuff-image] size-unsupported model=<id> requested=<ratio> allowed=<...>`
- `[anybuff-image] provider-accepted save-failed model=<id> size=<WxH>`（provider 可能已計費但本地存檔失敗）

### 4.16 相容規則（有保鮮期）

#### 尺寸/比例映射（capability-first）

1. 請求的 `aspect_ratio` 必須是 schema 的 9 個 key 之一（handler 已驗證）。
2. `modelCapabilities.image.sizes` / `aspectRatios` / `resolution` 有宣告 → 只在其中找相符的 size/ratio；找不到 → `size-unsupported`，列出可用值。不要靜默換形狀。
3. 沒有宣告 → profile preset（`sdk/src/impl/image-sizes.ts`，每列帶 `verifiedAt`）：
   - `openai`：`gpt-image-2.6-*` 的標準 sizes（1024×1024、1536×1024、1024×1536）與 `auto` 可用；**arbitrary `WxH` 沒有在 reference 明確列出**。本計畫送 9 比例表的 WxH 嘗試；若 400 就回 `size-unsupported`，使用者可用 `modelCapabilities.image.sizes` 宣告。`gpt-image-2` 仍可用但 deprecated；`gpt-image-1`/`1.5` 不再列入 preset。
   - `xai`：9 比例 → `aspect_ratio`（直接 key）；`resolution: '1k'`；不送 `size`。
   - `generic`：直接送 9 比例表的 WxH；若 400 且訊息含 size，回報 allowed sizes，提示使用者宣告 `modelCapabilities.image.sizes`。
4. **不靜默重映射**。`[anybuff-compat]` 只用於 preset 表的 `verifiedAt`/別名；比例不支援記 `[anybuff-image] size-unsupported`。
5. 每季或遇到 400 時複查（§2 non-negotiable #5）；preset 檔頭寫 `verifiedAt` 與來源 URL。
6. **edit 的 `size` 是例外**：OpenAI edit reference 明列 `size` 可任意 `WIDTHxHEIGHT`（§2.4），所以 `image_path` / 部分 `image_ids` 編輯用來源尺寸；xAI 沒有 `size`，用最接近的 9 比例 `aspect_ratio`，記 `ratio-mapped`。生成仍照 1–5 的規則。

#### 模型生命週期（2026-12-14 查證）

| 模型 | 狀態 | 處置 |
| --- | --- | --- |
| `gpt-image-2.6-sunburst` / `gpt-image-2.6-flare` | current | OpenAI profile 預設；`size`/edits 可用 |
| `gpt-image-2` | deprecated；2027-02-10 退役 | 仍可用；preset 保留但標日期 |
| `gpt-image-1` | 2026-10-23 shut down | 不再作為範例/preset |
| `gpt-image-1.5` | 2026-12-01 shut down | 不再作為範例/preset |
| `dall-e-3` | 2026-05-12 退役 | 不支援 |
| `grok-imagine-image-2.0` | current | xAI profile 預設 |
| Imagen 4 | Vertex `imagen-4.0-generate-001` 2026-06-30 退役；Gemini API Imagen shut down | Out of scope |

#### `response_format` / `input_fidelity`

- 生成不主動送 `response_format`；gpt-image 回 `b64_json`，xAI 回 `url`；兩者都解析。
- 編輯 OpenAI 不送 `response_format`（GPT Image 回 b64）；xAI 編輯回 URL。
- OpenAI `input_fidelity` 只在舊模型；`gpt-image-2`/`2.6` **不要送**。

#### 能力判斷

- 用 catalog 的 `modalitiesOutput.includes('image')`：
  - `true` → 允許。
  - `false`（catalog 明確不含 image）→ 若使用者**沒有** `modelCapabilities.image` 宣告 → 擋下；若有宣告 → 允許 + warning。
  - `undefined`（catalog 不認識）→ 允許（fail-loud 勝過猜測），UI 標 `unverified`。
- 新增 `catalogSupportsImageOutput(model)` 到 `sdk/src/impl/model-catalog.ts`（純函式，與 `catalogSupportsImageInput` 對稱）。
- catalog 唯讀：不把使用者選擇寫回 catalog，也不因 catalog 改寫 `imageModel`。
- 這個判斷必須在 SDK `createImage`/`editImage` 再跑一次；Settings UI 只做 best-effort 過濾。

---

## 5. 檔案變更清單

| 檔案 | 變更 | 備註 |
| --- | --- | --- |
| `common/src/tools/params/tool/generate-image.ts` | **新檔**：schema、9 比例、`image_ids` / `image_path`、互斥 refine、描述、output schema | 本計畫 |
| `common/src/tools/params/tool/view-image.ts` | **新檔**：`view_image` schema（`image_id` / `image_path` 可選；都不給=列出）/描述 | 本計畫 |
| `common/src/tools/constants.ts` | `toolNames` 加 `generate_image` / `view_image` | 本計畫 |
| `common/src/tools/list.ts` | `toolParams` 加兩個工具 | 本計畫 |
| `common/src/types/contracts/agent-runtime.ts` | `GeneratedImage`（`sourcePath`）、`ImageGenerationDeps`（`sourcePath` / `imagePath` / `allowProjectPaths` / `listImages`）、`AgentRuntimeDeps.imageGeneration` | 本計畫 |
| `agents/types/tools.ts` | `ToolName` / `ToolParamsMap` / `GenerateImageParams` / `ViewImageParams` | 本計畫 |
| `common/src/templates/initial-agents-dir/types/tools.ts` | 同上（第二份型別面） | 本計畫 |
| `packages/agent-runtime/src/tools/handlers/tool/generate-image.ts` | **新檔**：生成/編輯 handler | 本計畫 |
| `packages/agent-runtime/src/tools/handlers/tool/view-image.ts` | **新檔**：media + JSON handler | 本計畫 |
| `packages/agent-runtime/src/tools/handlers/list.ts` | 註冊兩個 handler | 本計畫 |
| `sdk/src/impl/image-sizes.ts` | **新檔**：9 比例、profile 表（openai/xai/generic）、`size-unsupported`、`verifiedAt` | 本計畫 |
| `sdk/src/impl/image-generation.ts` | **新檔**：provider 解析、生成/編輯 HTTP、`image_path` 讀取/驗證、下載、magic byte、尺寸、原子寫入、manifest、cap、view/list | 本計畫 |
| `sdk/src/impl/image-bytes.ts` | **新檔**：PNG/JPEG/WebP/GIF magic + 尺寸 | 本計畫 |
| `sdk/src/tools/path-utils.ts` | 新增 `isRealPathInsideProject()`（root/target 兩端 realpath；`path.relative` 判斷） | 本計畫 |
| `sdk/src/tools/read-url.ts` | 把 `readResponseBytes` 抽成 shared／export | 本計畫 |
| `packages/llm-providers/src/openai-compatible/image/openai-compatible-image-model.ts` | 移除硬編碼 `response_format`；解析 b64/url；保留 warnings | 本計畫（OpenAI profile 用；xAI 不經此 class） |
| `sdk/src/impl/llm.ts` | media-rejected 400：把 `view_image` 來源的 media 換成 `[viewed image <id>]` marker、記 `[anybuff-image] media-rejected`、同模型單次重試（retry/failover 分類之前） | 本計畫 |
| `sdk/src/impl/agent-runtime.ts` | `getAgentRuntimeImpl` 收 run option、`apiKeyOverrides`、`canViewImages`、`allowProjectPaths`，建 `imageGeneration` closure | 本計畫 |
| `sdk/src/run.ts` | `RunOptions.imageGeneration`；`materializeAttachments`（附件 → manifest）；user message 追加 `[Attached image IDs: …]`；傳給 `getAgentRuntimeImpl`；view media 的 run-state sanitize 邊界 | 本計畫 |
| `sdk/src/provider-config.ts` | `imageModel` / `imageMaxPerRun` schema；`modelCapabilities.image`；`mergeModelCapabilities` / `resolveModelCapabilitiesWithSource` 加 `image` | 本計畫 |
| `sdk/src/impl/model-catalog.ts` | `catalogSupportsImageOutput` | 本計畫 |
| `sdk/src/index.ts` | 匯出型別（必要時） | 本計畫 |
| `packages/host-core/src/settings/settings.ts` | `imageModel` / `imageMaxPerRun`；`ProviderConfig.modelCapabilities.input` + `.image`；`getImageGenerationConfig`；`setImageSettings`；builder；`deleteTask` 清圖片目錄 | 本計畫 |
| `packages/host-core/src/channels/handlers-app.ts` | save payload 欄位 + `imageError` | 本計畫 |
| `packages/host-core/src/contracts/types.ts` | `UiEvent.image`（含 `image_id?`/`image_path?`/`sourcePath`/`viewed`）；`TaskMessage.tool.image` 同步 optional 欄位 | 本計畫 |
| `packages/host-core/src/sessions/session-store.ts` | `tool_result` 寫 `ev.image`；`forkSession` 複製圖片+manifest、改 path 前綴 | 本計畫 |
| `packages/host-core/src/run/start-run.ts` | 傳 `imageGeneration`；`applyImageToolSurface`（root + `.agents/` opt-in 矩陣、Plan 剝除）；`normalizeToolInput`；`tool_result` 抽 `image` 結構 | 本計畫 |
| `packages/agent-runtime/src/tools/handlers/tool/spawn-agent-utils.ts` | `extractSubagentContextParams` 加 `imageGeneration`（與 root 共用 closure；cap 共享） | 本計畫 |
| `desktop/src/renderer/src/components/AgentWizardModal.tsx` | `TOOL_OPTIONS` 加 `generate_image` / `view_image`（不預選、範本不含） | 本計畫 |
| `packages/host-core/src/agents/bundled-agents.ts` | generator 產物（重跑） | 本計畫 |
| `scripts/generate-desktop-agents.ts` | Patch #10：只 `base2` + `base-chat`；兩個工具 | 本計畫 |
| `desktop/src/renderer/src/components/SettingsModal.tsx` | General 卡片（`imageModel` / `imageMaxPerRun`）；**不加 SettingsTab/NAV_ITEMS**；`ProviderModelCapabilities.input` + `.image` round-trip | 本計畫 |
| `desktop/src/renderer/src/App.tsx` | live `tool_result` 帶 `event.image`；歷史 transcript `ToolItem.image`；image 節點渲染 | 本計畫 |
| `desktop/src/renderer/src/components/ChatMessage.tsx` | `ToolItem.image`、`generate_image`/`view_image` icon/label/chips、主對話 `ImageMessage`（`readFileData`/lightbox/Copy/Open） | 本計畫 |
| `desktop/src/renderer/src/utils/chat-groups.ts` | `generate_image`/`view_image` → 主對話 image 節點；id/path 去重；trailing image 不影響 `Working…` | 本計畫 |
| `desktop/src/renderer/src/utils/export-conversation.ts` | `generate_image` / `view_image` metadata；不含 base64 | 本計畫 |
| `agents/context-pruner.ts` | `summarizeToolCall` 加兩個 case | 本計畫（與下一列同改） |
| `packages/agent-runtime/src/compact-history.ts` | 同 case（parity 鎖定） | 本計畫 |
| `packages/host-core/src/__tests__/bundled-agents.test.ts` | 更新工具面預期 | 本計畫 |
| `docs/agents-and-tools.md` | 工具清單 + Settings → General 說明 | 本計畫 |
| `AGENTS.md` | 架構地圖加 `image-generation`；維護提醒 | 實作後 |
| `AnyBuff 專案全貌與維護者指南.md` | ADR-43 草案、§5 帳本、§9.2 相容表 | 本計畫（實作後正式入冊） |
| `README.md` / `README.zh-TW.md` | 功能列表 | 實作後 |

**不需要**：`packages/host-core/src/channels/channels.ts` 新 channel（沿用 `readFileData`）；`SettingsTab` / `NAV_ITEMS` / header switch（General 卡片不需要）。

---

## 6. 實作順序（本計畫內）

### 6.1 工作流 A：生成核心（先能生成）

1. **工具定義與型別面**：`common` 兩個新檔、`toolNames`、`toolParams`、兩份 `agents/types/tools.ts` 副本；common 單元測試（schema/比例/prompt 上限/`image_ids`/`image_path`/互斥/無 `image_url`）。
2. **SDK 路由與執行**：`sdk/src/impl/image-generation.ts`；provider 解析（OpenAI-compatible 或明確 image 宣告）；profile（openai/xai/generic）；HTTP；b64/url；下載安全；magic byte/尺寸；原子寫入；manifest；每 run cap；abort/timeout。
3. **Vendored image model 修正**：移除硬編碼 `response_format`；解析兩種回應；加測試（mock fetch）。
4. **設定**：`AppSettings` / persisted / save payload / `getImageGenerationConfig` / `setImageSettings` / anybuff.json builder；host 測試。
5. **Run 接線**：`start-run` 傳 `imageGeneration`；`applyImageToolSurface`（root + `.agents/` opt-in、Plan 剝除）；`normalizeToolInput`；`UiEvent.image` 抽取；測試矩陣「未設定→全部沒有、設定→base2/base-chat + opt-in 自訂代理有、base2-plan/內建子代理沒有」。
6. **Agent 烘焙**：generator Patch #10（只 base2/base-chat）；重跑；`bundled-agents.test.ts`。
7. **Settings General**：卡片、模型選單、上限、儲存/錯誤、`ProviderModelCapabilities.input` + `.image`；**不改 SettingsTab/NAV_ITEMS**。
8. **聊天室生成卡**：`UiEvent.image` → `ToolItem.image`；`TaskMessage.tool.image` → 歷史重播；icon/label/chips；`readFileData` 預覽；Open/Copy path/Copy ID；>8MB/錯誤 fallback。

### 6.2 工作流 B：`image_id` + `view_image`

9. **Manifest/registry**：`image_id`、manifest schema、原子寫入、path confinement、`viewImage`。
10. **`view_image`**：tool 定義/handler；`mediaToolResult`；`canViewImages` 能力 gate；8 MB；turn-scoped media sanitize；`llm.ts` 的 media-rejected 單次重試。
11. **`view_image` UI**：compact 卡片、Copy ID；歷史重播不存 base64。
12. **Agent 工具面**：`view_image` 加入 base2/base-chat；strip logic 更新；Chat instructions。

### 6.3 工作流 C：編輯（必須完成）

13. **附件 materialize**：`sdk/src/run.ts` 的 `materializeAttachments`（content hash ID、attachment manifest）；user message ID hint；不計 cap；idempotent。
14. **`image_path` 輸入與列表**：`resolveFilePath` + realpath + regular file + magic byte + 20 MB；`view_image` 接 `image_path`、無參數列表（`offset`/`next_offset`）；錯誤碼/日誌。
15. **OpenAI edit**：multipart `/images/edits`；`image[]` 1–4；`n:1`；可選 `size`；b64 回應；`image_path` 單張輸入。
16. **xAI edit**：JSON `/images/edits`；`image`/`images` data URI；`aspect_ratio`；URL 下載；`image_path` >8 MB 預檢。
17. **自訂子代理 opt-in**：`extractSubagentContextParams` 加 `imageGeneration`；精靈 `TOOL_OPTIONS`；`custom-agent-image-optin` / `subagent-image-generation-deps` 測試；cap 共享與 manifest 序列化。
18. **Edit handler/UI**：`image_ids` / `image_path` → `editImage`；`editedFrom` / `sourcePath`；新卡；原圖/原檔保留；cap/attempts。
19. **Generic/unknown edit**：`edit-unsupported`；`supportsEdit` + `editMode` 使用者宣告。

### 6.4 工作流 D：資產生命週期與收尾

20. **deleteTask**：清圖片目錄（含附件）。
21. **forkSession**：複製圖片+manifest、改 path 前綴、失敗回滾。
22. **Context pruner**：兩份 `summarizeToolCall` 加 `generate_image`/`view_image`；parity test；重跑 generator。
23. **Export**：metadata only。
24. **文件**：ADR-43、AGENTS.md、docs/agents-and-tools.md、指南 §5/§9.2、本計畫狀態。
25. **驗證**：§7 指令全跑；Desktop 實際生成 + 看圖 + 編輯（生成圖/附件/專案檔）各一次；Android 至少一次顯示（若環境可用）。

---

## 7. 測試計畫

### 7.1 單元 / 整合（新增）

> 實作現況（2026-12-15）：params/handler 測試檔已合併為 `common/src/tools/__tests__/image-tools-params.test.ts` 與 `packages/agent-runtime/src/__tests__/image-tools-handlers.test.ts`。仍缺的檔案見 §12.7 #13。

| 測試檔 | 覆蓋 |
| --- | --- |
| `common/src/tools/__tests__/generate-image-params.test.ts` | schema 必填/上限、9 比例、`image_ids` 1–4、`image_path` 格式、兩者互斥、無 `image_url`/`n`、output 形狀、`endsAgentStep` |
| `common/src/tools/__tests__/view-image-params.test.ts` | `image_id` 格式、`image_path`、兩者可選但不可同時、無參數=列表、output schema、`endsAgentStep`、無額外參數 |
| `packages/agent-runtime/src/__tests__/generate-image-tool.test.ts` | 無 deps→錯誤、生成→`image_id`/path/MIME/尺寸、`image_ids`→`editedFrom`、`image_path`→`sourcePath`、互斥錯誤、`allowProjectPaths=false` + `image_path`→`image-path-unavailable`、abort、provider 錯誤、`previousToolCallFinished` 順序；size/cap 由 SDK 測試覆蓋 |
| `packages/agent-runtime/src/__tests__/view-image-tool.test.ts` | media + JSON output（id 與 path）、無參數→manifest 列表（50/頁、`next_offset`、無 base64、`canViewImages=false` 仍可用）、看圖時 `canViewImages=false/unknown`→錯誤、>8MB→錯誤、互斥錯誤、abort、不計 cap |
| `sdk/src/impl/__tests__/image-sizes.test.ts` | 9 比例、openai/xai/generic profile（含 OpenAI/xAI host 判斷、`supportsEdit`/`editMode` 覆寫、`verifiedAt`）、`size-unsupported`、宣告 sizes/aspectRatios 優先、`maxPerRun=10` 的 attempts=14 |
| `sdk/src/impl/__tests__/llm-media-retry.test.ts` | 含 media 的 400 → 換 marker + 同模型重試一次成功；第二次 400 → 失敗；無 media 的 400 不受影響 |
| `packages/llm-providers/src/openai-compatible/image/__tests__/image-model.test.ts` | b64/url 解析、無 `response_format`、size/headers、錯誤 body |
| `sdk/src/impl/__tests__/image-generation.test.ts` | run option vs anybuff.json、金鑰注入、只 OpenAI-compatible、b64/url 下載、SSRF 拒絕、20MB/逾時、原子寫入失敗保留舊檔、cap、magic byte/尺寸、manifest、並行 manifest 寫入序列化 |
| `sdk/src/impl/__tests__/image-edit.test.ts` | OpenAI multipart body（`image[]`、`n:1`、size）、xAI JSON body（image/images、aspect_ratio）、`edit-unsupported`、不存在/跨 task ID、>4 張、>20MB、無 `image_url`、原圖不覆寫、`editedFrom`、附件 ID、`image_path` 單張、`image_source_conflict` |
| `sdk/src/impl/__tests__/image-path-input.test.ts` | `resolveFilePath` 專案內/外、`..`、絕對路徑、symlink 逃逸、directory、非圖片（SVG/PDF/GIF edit）、>20MB、read 一次、`sourcePath`、錯誤不回絕對路徑 |
| `sdk/src/impl/__tests__/image-view.test.ts` | manifest 解析、path confinement、symlink/`..` 拒絕、`image_path` 專案內/外、8MB、magic byte、base64、列表（50/頁、排序、nextOffset） |
| `sdk/src/__tests__/image-attachments.test.ts` | `materializeAttachments`：content-hash ID、idempotent、manifest `source:'attachment'`、invalid skip、>20MB skip、不計 cap、delete/fork（host 測試另蓋） |
| `sdk/src/__tests__/run-image-hint.test.ts` | user message 有 `[Attached image IDs: …]`；transcript / `displayText` 不含 hint；無附件時不追加 |
| `sdk/src/__tests__/provider-config-image.test.ts` | `imageModel`/`imageMaxPerRun` schema、`modelCapabilities.image` 全欄位、舊 config 不相容時的降級 |
| `packages/host-core/src/__tests__/image-settings.test.ts` | 儲存驗證（provider 不存在/型別錯/model 不在清單）、清除、clamp、builder 只在有值時寫入、invalid model 不被自動清除 |
| `packages/host-core/src/__tests__/image-settings-roundtrip.test.ts` | `modelCapabilities.input`/`image` 經 renderer payload→host→anybuff.json 不掉（含 `sizes`/`aspectRatios`/`params`） |
| `packages/host-core/src/__tests__/image-tool-surface.test.ts` | 未設定→全部剝除（含 `.agents/`）；設定→`base2`/`base-chat` 保留、opt-in 自訂代理保留（僅 `base2` run）；`base2-plan`/內建子代理不含 |
| `packages/host-core/src/__tests__/custom-agent-image-optin.test.ts` | `.agents/` fixture：未設定→自訂代理也剝除；設定→保留；Plan run→剝除；bundled 子代理永遠剝除；spawn 後 cap 與 root 共享 |
| `packages/agent-runtime/src/__tests__/subagent-image-generation-deps.test.ts` | `extractSubagentContextParams` 帶 `imageGeneration`；bundled 子代理工具面無 `generate_image`/`view_image`；自訂代理手動列表→handler 可執行 |
| `packages/host-core/src/__tests__/start-run-image-event.test.ts` | `tool_result` 的 `e.output` 正確轉成 `UiEvent.image`（生成/編輯/view/error）；列表結果（只有 `images[]`）不設 `UiEvent.image` |
| `packages/host-core/src/__tests__/session-store-image.test.ts` | `tool_result` 的 `image` 寫入 transcript，重開 task 後仍存在；不存 base64 |
| `packages/host-core/src/__tests__/fork-task-image-assets.test.ts` | fork 複製圖片+manifest（含 attachment entries）、path 前綴改寫、copy 失敗回滾、run-state media scrub、transcript 寫入失敗回滾 |
| `packages/host-core/src/__tests__/delete-task-image-assets.test.ts` | deleteTask 清圖片目錄（含附件）、不影響其他 task |
| `sdk/src/impl/__tests__/provider-config-capabilities-image.test.ts` | `modelCapabilities.image` 經過 capability 合併後仍存在 |
| `packages/host-core/src/__tests__/bundled-agents.test.ts`（更新） | base2/base-chat 含兩個工具；base2-plan 不含 |
| `desktop/test/generated-image-card.test.ts` | 解析工具結果、`view_image` compact 卡、>8MB/錯誤 fallback、export 不含 base64、Copy ID |
| `desktop/test/agent-wizard-image-tools.test.ts` | `TOOL_OPTIONS` 含 `generate_image` / `view_image`；所有範本預設不含（不預選） |
| `sdk/src/__tests__/run-state-image-media.test.ts` | `view_image` media 經 run-state sanitize 後只剩 marker，不存 base64 |

### 7.2 既有測試要更新

- `packages/agent-runtime/src/__tests__/context-pruner-parity.test.ts`：新增 `generate_image` / `view_image` 的 summarize fixture（兩份實作必須同輸出）。
- `common/src/tools/__tests__/compile-tool-definitions.test.ts`：若工具清單快照包含所有 toolNames，更新。
- `packages/host-core/src/__tests__/dispatcher.test.ts`：save payload 新欄位不影響既有 channel 契約。
- `sdk/src/__tests__/provider-config-catalog.test.ts`：新 schema 欄位不改變既有 capability 解析。
- `packages/host-core/src/__tests__/fork-task.test.ts`：新增圖片目錄存在時的行為；沒有圖片時不應失敗。
- `packages/host-core/src/__tests__/move-task.test.ts`：moveTask 不搬圖片、不破壞 path。

### 7.3 手動驗收矩陣

| # | 情境 | 預期 |
| --- | --- | --- |
| 1 | 未選 imageModel，Build 模式請 agent 生圖 | 兩個工具都不在清單；agent 說明需先在 Settings → General 選模型 |
| 2 | 選 `openai/gpt-image-2.6-sunburst`，請 agent 生 1:1 圖 | 工具呼叫成功；主對話顯示圖（工具卡不重複）；`image_id`/manifest/檔案存在 |
| 3 | 選 `xai/grok-imagine-image-2.0`，請 agent 生 16:9 圖 | body 用 `aspect_ratio`/`resolution`，不是 `size`；圖正常顯示 |
| 4 | 選 `16:9`，模型只支援 `1:1`/`3:2`/`2:3` | 回 `size-unsupported`，列出可用比例；不悄悄改 |
| 5 | 生成後 `view_image` | vision 模型能描述圖；非 vision 模型得到 `view-unsupported`；主對話只顯示一張（同一 id 去重）；transcript 無 base64 |
| 6 | 用 `image_ids` 編輯同一張圖 | 新 `image_id` + `editedFrom`；原圖保留；xAI/OpenAI 各測一次 |
| 7 | 一次 run 連續生 5 張（cap=4） | 第 5 次回 `limit-reached`，訊息顯示 4；前 4 張正常 |
| 8 | 把 cap 改成 10，重生 | 第 5–10 張成功；attempts=14 |
| 9 | 生成中按 Stop | 工具回 cancelled；無半寫入檔案；無 temp 殘留 |
| 10 | provider 回 400（size 不支援） | 清楚錯誤；不自動重試；日誌有 `[anybuff-image] size-unsupported` |
| 11 | provider 回 `url` 而非 `b64_json` | 下載成功；卡片顯示；下載請求不帶 provider key |
| 12 | 選 `anthropic/...` | 儲存被擋（或選單不提供）；不會發出請求 |
| 13 | Chat 模式生成 + 看圖 + 用 `image_ids` 編輯 | 全部成功；沒有檔案工具；`image_path` 回 `image-path-unavailable`；agent 告知存放位置 |
| 14 | Android WebView | 同一張卡顯示；>8MB fallback；不崩 |
| 15 | 刪除 task | 圖片目錄一起消失；其他 task 不受影響 |
| 16 | fork 有圖片的 task | 新 task 圖片可顯示、可 view、可編輯；來源刪除後仍正常 |
| 17 | 檢查子程序環境 | 無 provider key（ADR-12） |
| 18 | `git status` | 生成/編輯圖片不進專案、不進 git（除非使用者手動複製） |
| 19 | 精靈建立自訂 image agent（勾 `generate_image`），Build mode spawn | 生成成功；cap 與 root 共用（root 3 張 + 子代理 1 張後第 5 次 `limit-reached`）；工具卡正常 |
| 20 | 未設定 `imageModel`，spawn 自訂 image agent；Plan mode spawn | 工具不在清單；不發出 provider 請求；Plan run 一律剝除 |
| 21 | 把 `logo.png` 拖進對話，再說「把這張 logo 改成藍色」 | 附件 materialize；模型看到 ID；`generate_image({ image_ids:[att] })` 成功；不計 cap |
| 22 | 說「改專案裡的 `assets/logo.png`，背景變白」 | `generate_image({ image_path:'assets/logo.png' })` 成功；新 `image_id` + `sourcePath`；原檔未變 |
| 23 | 要求編輯 `../secret.png`、`C:\Users\...\x.png`、專案外 symlink | 回 `image-path-outside-project`；不讀取、不送 provider |
| 24 | 要求編輯 `README.md`、`logo.svg`、>20 MB 的圖 | 回 `image-path-invalid` / `image-path-too-large`；不送 provider |
| 25 | `view_image({ image_path:'assets/logo.png' })` | vision 模型看到圖；非 vision 回 `view-unsupported`；transcript 無 base64 |
| 26 | 舊附件在新一輪已不在 context，呼叫 `view_image({})`；再帶 `offset` 取下一頁 | 回 manifest 列表（id/source/尺寸/時間、`next_offset`），可用列出的 id 再編輯或看圖 |

### 7.4 建置與測試指令（依 AGENTS.md）

```bash
bun run build:sdk
bun run build:host-core
bun run typecheck:host-core
bun --cwd desktop run typecheck
bun run test:host-core
bun --cwd desktop run test
cd sdk && bun test src/impl/__tests__/image-generation.test.ts src/impl/__tests__/image-edit.test.ts src/impl/__tests__/image-path-input.test.ts src/impl/__tests__/image-view.test.ts src/__tests__/provider-config-image.test.ts
cd packages/agent-runtime && bun test src/__tests__/generate-image-tool.test.ts src/__tests__/view-image-tool.test.ts src/__tests__/context-pruner-parity.test.ts
cd sdk && bun test src/impl/__tests__/image-sizes.test.ts src/impl/__tests__/llm-media-retry.test.ts
cd common && bun test src/tools/__tests__/generate-image-params.test.ts src/tools/__tests__/view-image-params.test.ts
bun scripts/generate-desktop-agents.ts   # 變更 agents/ 或 generator 後
```

（若新增 dependency 才需要 `bun install`；本計畫不需要新 dependency。）

---

## 8. 驗收標準

### 功能

- [ ] 未設定 `imageModel` 時，`base2` / `base-chat` 的 toolNames 不含 `generate_image` / `view_image`（測試鎖定）。
- [ ] 設定後，Build 與 Chat 都能成功生成一張圖，桌面聊天室顯示。
- [ ] 生成結果含 `image_id` + `path` + MIME + 尺寸 + model；transcript 不含 base64。
- [ ] `view_image` 能把同一張圖送給 vision-capable 模型；非 vision 模型回 `view-unsupported`，不假裝看過。
- [ ] `generate_image({ image_ids })` 能編輯本 task 生成圖與本對話附件；回新 `image_id` + `editedFrom`；原圖不被覆寫；`image_url` 不在 schema。
- [ ] `generate_image({ image_path })` 能編輯專案內既有 PNG/JPEG/WebP；回新 `image_id` + `sourcePath`；原專案檔不被覆寫；專案外/symlink 逃逸/非圖片被拒。
- [ ] 使用者附加的圖片在 run 開始時 materialize 成 `source:'attachment'`；模型看到 `[Attached image IDs: …]`；不計入 cap；同一張重貼不重複。
- [ ] `view_image({ image_path })` 能看專案內圖片；`image_ids` 與 `image_path` 同時給會被拒；都不給時列出 manifest（≤50、可分頁、無 base64）；>20 MB 讀取前擋（`image-path-too-large`），8 MB 是 context 上限（`view-too-large`）。
- [ ] Chat mode 使用 `image_path` 被拒（`image-path-unavailable`）；只能靠 `image_ids`（生成圖/附件）。
- [ ] 每次 run 上限預設 4、可在 Settings 改 1–10；`limit-reached` 訊息用實際值；Stop 可中止；失敗不留下半檔。
- [ ] 比例不受模型支援時回 `size-unsupported`，列出可用比例；不靜默改比例。
- [ ] 重開對話、fork、刪除 task 後圖片卡/檔案/manifest 行為正確。
- [ ] 內建子代理（`base-deep`/`editor` 等）在任何設定下都沒有兩個工具；`.agents/` 代理明列工具才在 Build mode 生效；Plan/Chat 不生效。
- [ ] 未設定 `imageModel` 時自訂代理也被剝除；root 與自訂子代理共用 per-run cap；並行生成不損壞 manifest。

### 安全

- [ ] 金鑰只從 `apiKeyOverrides` / provider config 取得；`process.env` 無金鑰；日誌無金鑰。
- [ ] URL 下載不帶 provider `Authorization`；只允許 https/localhost；20MB/60s；redirect 每 hop 重驗。
- [ ] 只寫 `outputDir`；不接受模型給的輸出 `path`/`image_url`；不覆寫既有檔；manifest `file` 只接受 basename。
- [ ] `image_path`：`resolveFilePath` + `isWithinProject` + 兩端 realpath；只接受 regular PNG/JPEG/WebP；≤20 MB；不寫原檔；錯誤不回絕對路徑。
- [ ] `view_image` 只接受本 task `image_id` 或專案內 `image_path`；8MB；path confinement；不寫檔。
- [ ] 附件只來自本次 run 的 `content`；不抓 URL；invalid/過大 skip；manifest 原子寫入。
- [ ] `view_image` run-state 不殘留 base64；transcript 只存 metadata。

### 相容 / 維護

- [ ] 內部套件仍為 `@codebuff/*`；沒有全域改名。
- [ ] `generate_image` 名稱/核心 schema 沿用上游；`image_ids` / `image_path` 取代 `image_url`、`view_image` 是新增工具，分歧登記 ADR-43。
- [ ] ADR-43 草案已寫入指南；實作完成後正式入冊；`[anybuff-image]` / `[anybuff-compat]` 前綴一致。
- [ ] `bun scripts/generate-desktop-agents.ts` 重跑後 `bundled-agents.ts` 穩定（idempotent）。
- [ ] context-pruner 兩份實作 parity 測試通過（含兩個新工具）。
- [ ] 指南 §5 維護帳本新增：上游 `generate-image.ts` / `openai-compatible-image-model.ts` merge 時需手工重套；`view_image` 是 AnyBuff 分歧。
- [ ] profile preset 每列有 `verifiedAt` 與來源；`gpt-image-1`/`1.5` 不再出現在範例/preset。

### 文件

- [ ] Settings → General → Image Generation 的操作說明（docs/agents-and-tools.md）。
- [ ] README 功能列表（實作後）。
- [ ] 本計畫標記完成項與實際差異。

---

## 9. 風險與決策

| 風險 / 問題 | 影響 | 緩解 |
| --- | --- | --- |
| Vendored `OpenAICompatibleImageModel` 是上游複製品，修改會增加 merge 衝突 | 中 | 改動保持 additive（移除硬編碼、增加解析）；ADR-43 登記；測試鎖定 |
| 各 gateway 的 `response_format` / `size` 行為不同 | 高 | 不主動送 `response_format`；解析 b64/url；profile + `modelCapabilities.image` + 大聲錯誤 |
| xAI 與 OpenAI 的參數方言不同 | 高 | xAI profile 用 `aspect_ratio`/`resolution`；不送 `size`；`verifiedAt` |
| OpenAI `/images/edits` multipart 與 generating JSON 是兩條管線 | 中 | 獨立 `editImage`/profile；mock fetch 測試；只送必要欄位 |
| `view_image` media 可能進 run state | 高 | turn-scoped sanitize；transcript 只存 metadata；8MB cap；測試鎖定 |
| 編輯輸入/所有權 | 高 | `image_ids` 只接受本 task manifest（生成 + 附件）；`image_path` 限專案內；≤4/≤20MB；不覆寫 |
| `image_path` symlink/realpath 逃逸 | 高 | root/target 兩端 `realpath` + `path.relative`；regular file；magic byte；不跟隨 symlink 到專案外；測試鎖定 |
| 附件 materialize 佔磁碟/重複 | 中 | content-hash ID 去重；同一張只寫一次；deleteTask/forkSession 既有生命週期；不計 cap |
| manifest 寫入失敗/中斷 | 中 | 先圖片 temp+fsync+rename，再 manifest；manifest 失敗刪新圖；舊圖保留 |
| fork 圖片複製失敗 | 中 | copy 先於 transcript；失敗回滾；測試 |
| `imageModel` 被 provider 刪除 | 中 | `getImageGenerationConfig()` 每次 run 再驗；無效→undefined（工具剝除）；不自動改 settings |
| catalog 與使用者宣告衝突 | 中 | 使用者 `modelCapabilities.image` 優先；catalog false 只 warning；測試 |
| 子代理誤用工具 | 中 | 內建子代理預設無工具；`.agents/` 須明確 opt-in；`enabled=false` 全剝除；測試鎖定 |
| 成本不可預期 | 中 | 1/呼叫；cap 預設 4（1–10）；attempts；UI 明示；429/5xx 不重試 |
| 模型生命週期變動 | 中 | `verifiedAt`；每季/400 複查；current model 範例 |
| `image_url` upstream schema 不相容 | 低 | 本計畫不做；改用 `image_path` + 附件；ADR-43 登記；若另案評估才加 https/SSRF 防護 |

**已決定的產品問題**：

1. **逐次核准**：不做；以「事先選模型 + 可設定上限 + 費用提示」控管。
2. **專案 `path`**：輸出不做（Build 用 `run_terminal_command` 複製結果）；輸入做 `image_path`（專案內既有圖片，只讀不寫）。
3. **子代理**：內建子代理不做；`.agents/` 自訂代理可明確 opt-in（預設不給）；Plan/Chat 不可用。
4. **模型探索**：Settings 用 catalog output modality + profile registry 過濾；unknown 標 unverified；使用者 `modelCapabilities.image` 可覆寫。
5. **非 OpenAI-compatible**：本計畫只做 OpenAI + xAI profile；其餘 Out of scope（見 §1.2）。
6. **圖片驗證**：用 `view_image` 讓 agent 自己看；不做自動 vision 檢查。
7. **刪除清理 / fork**：本計畫做（§4.9）。

---

## 10. 附錄

### A. 上游程式碼位置

freebuff：

- 工具 schema：`common/src/tools/params/tool/generate-image.ts`
- handler：`packages/agent-runtime/src/tools/handlers/tool/generate-image.ts`
- hosted transport：`packages/agent-runtime/src/llm-api/codebuff-web-api.ts`（`/api/v1/generate-image`、202 job、95s/5min）
- BYOK 阻擋：上游 `sdk/src/run.ts`（**不是 AnyBuff 現況**）
- 結果渲染：`common/src/tools/generated-image.ts`、`cli/src/components/tools/generate-image.tsx`
- 工具清單：`common/src/tools/list.ts`

opencode：

- 工具：`packages/core/src/tool/plugin/image-generate.ts`
- 影像 API：`packages/ai/src/image.ts`、`packages/ai/src/protocols/openai-images.ts`
- provider adapter：`packages/ai-rs/crates/opencode-ai/src/providers/images.rs`
- PR：`anomalyco/opencode#59939`
- CHANGELOG：v2.2.2「Image Generation by Default」

Kelivo（參考實作，不是上游）：

- 工具 schema：`lib/core/services/tools/generate_image_tool.dart`
- 聊天執行：`lib/core/services/media/chat_image_generation_service.dart`
- 模型解析：`lib/core/services/media/media_models.dart`
- adapter：`lib/core/services/media/adapters/openai_images.dart`、`media_adapter_resolver.dart`
- queue / 儲存：`lib/core/services/media/media_generation_runner.dart`、`media_file_store.dart`
- `view_image`：`chat_image_generation_service.dart`

外部 API（2026-12-14 查證）：

- OpenAI Images create/edit：`https://developers.openai.com/api/reference/resources/images/methods/create`、`.../edit`
- OpenAI Images 2.6：`https://openai.com/index/introducing-images-2-6/`
- OpenAI image guide：`https://developers.openai.com/api/docs/guides/image-generation`
- xAI Images REST：`https://docs.grok.com/developers/rest-api-reference/inference/images`
- xAI generation / editing：`https://docs.grok.com/developers/model-capabilities/images/generation`、`.../editing`、`.../multi-image-editing`
- Google Gemini OpenAI compat：`https://aistudio.google.com/docs/openai`
- Google Imagen shutdown / model lifecycle：`https://aistudio.google.com/docs/imagen`、`https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/model-versions`
- Bedrock InvokeModel：`https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_InvokeModel.html`
- models.dev：`https://models.dev`

### B. 請求 / 回應範例

#### 生成（OpenAI profile）

```http
POST https://api.openai.com/v1/images/generations
Authorization: Bearer sk-...
Content-Type: application/json

{
  "model": "gpt-image-2.6-sunburst",
  "prompt": "A cozy mountain cabin at dusk, warm light in the windows, snow-covered pines, soft watercolor style, muted blue and orange palette",
  "n": 1,
  "size": "1536x1024"
}
```

回應（b64）：

```json
{ "created": 1760000000, "data": [ { "b64_json": "iVBORw0KGgo..." } ], "model": "gpt-image-2.6-sunburst", "size": "1536x1024" }
```

#### 生成（xAI profile）

```http
POST https://api.x.ai/v1/images/generations
Authorization: Bearer xai-...
Content-Type: application/json

{
  "model": "grok-imagine-image-2.0",
  "prompt": "A cozy mountain cabin at dusk...",
  "n": 1,
  "aspect_ratio": "16:9",
  "resolution": "1k"
}
```

回應（url）：

```json
{ "data": [ { "url": "https://imgen.x.ai/...jpeg", "mime_type": "image/jpeg", "revised_prompt": "" } ], "usage": { "cost_in_usd_ticks": 200000000 } }
```

#### 編輯（OpenAI profile，multipart）

```http
POST https://api.openai.com/v1/images/edits
Authorization: Bearer sk-...
Content-Type: multipart/form-data; boundary=...

--boundary
Content-Disposition: form-data; name="model"

gpt-image-2.6-sunburst
--boundary
Content-Disposition: form-data; name="prompt"

Make the background dusk; keep the cabin and pines.
--boundary
Content-Disposition: form-data; name="image[]"; filename="img_ab12cd34ef5678901234.png"
Content-Type: image/png

<bytes>
--boundary
Content-Disposition: form-data; name="n"

1
--boundary
Content-Disposition: form-data; name="size"

1536x1024
--boundary--
```

回應：`{ "data": [ { "b64_json": "..." } ] }`。

#### 編輯（xAI profile，JSON）

```http
POST https://api.x.ai/v1/images/edits
Authorization: Bearer xai-...
Content-Type: application/json

{
  "model": "grok-imagine-image-2.0",
  "prompt": "Make the background dusk; keep the cabin and pines.",
  "image": { "url": "data:image/png;base64,iVBORw0KGgo...", "type": "image_url" },
  "aspect_ratio": "16:9"
}
```

回應：`{ "data": [ { "url": "https://...", "mime_type": "image/jpeg", "revised_prompt": "" } ] }`。

#### AnyBuff 工具結果

```json
[
  {
    "type": "json",
    "value": {
      "image_id": "img_ab12cd34ef5678901234",
      "path": "C:\\Users\\me\\AppData\\Roaming\\anybuff\\images\\<taskId>\\img_ab12cd34ef5678901234.png",
      "mimeType": "image/png",
      "width": 1536,
      "height": 1024,
      "model": "openai/gpt-image-2.6-sunburst",
      "editedFrom": ["img_0123456789abcdef0123"]
    }
  }
]
```

#### `view_image` 輸出

```ts
[
  { type: 'json', value: { image_id: 'img_ab12...', path: 'C:\\Users\\me\\AppData\\Roaming\\anybuff\\images\\<taskId>\\img_ab12....png', mimeType: 'image/png', width: 1536, height: 1024, viewed: true } },
  { type: 'media', data: '<base64>', mediaType: 'image/png' },
]
```

`convertToolResultMessage()` 會把 media 轉成 user file message；工具訊息先送出。

#### manifest

```json
{
  "version": 1,
  "images": {
    "img_ab12cd34ef5678901234": {
      "file": "img_ab12cd34ef5678901234.png",
      "mimeType": "image/png",
      "width": 1536,
      "height": 1024,
      "bytes": 1843200,
      "source": "generated",
      "model": "openai/gpt-image-2.6-sunburst",
      "createdAt": 1760000000000
    },
    "img_0123456789abcdef0123": {
      "file": "img_0123456789abcdef0123.png",
      "mimeType": "image/png",
      "width": 1024,
      "height": 1024,
      "bytes": 920400,
      "source": "edited",
      "model": "openai/gpt-image-2.6-sunburst",
      "createdAt": 1760000100000,
      "sourceImageIds": ["img_ab12cd34ef5678901234"]
    }
  }
}
```

### C. 比例與像素表（沿用上游）

| 比例 | 寬 × 高 |
| --- | --- |
| 1:1 | 1024 × 1024 |
| 16:9 | 1392 × 752 |
| 9:16 | 752 × 1392 |
| 4:3 | 1184 × 880 |
| 3:4 | 880 × 1184 |
| 3:2 | 1248 × 832 |
| 2:3 | 832 × 1248 |
| 21:9 | 1568 × 672 |
| 9:21 | 672 × 1568 |

- OpenAI profile 會把比例映射到模型接受的 `size`；不支援 → `size-unsupported`。
- xAI profile 直接把比例 key 當 `aspect_ratio`；`resolution` 預設 `1k`。

### D. 名詞

- **生圖模型（image model）**：輸出圖片而非文字的模型，例如 `gpt-image-2.6-sunburst`、`grok-imagine-image-2.0`。與「vision model（看圖）」不同。
- **`image_id`**：conversation-scoped 圖片 ID（`img_[0-9a-f]{20}`），由 manifest 解析；不是任意檔案路徑。
- **manifest**：per-task `<dataDir>/images/<taskId>/manifest.json`，記錄 `image_id` → 檔案/MIME/尺寸/lineage。
- **profile**：某個 provider 的生圖/編輯協議（path、參數、回應、auth），每列有 `verifiedAt`。
- **工具面（tool surface）**：某個 agent 的 `toolNames` 清單。
- **`endsAgentStep`**：工具參數 `cb_easp`；`true` 表示模型在這一步只能呼叫這個工具，必須等結果才能繼續。
- **`media` part**：`{ type:'media', data, mediaType }`；`convertToolResultMessage()` 會把它轉成 user file message，讓模型看到圖片。
- **BYOK**：Bring Your Own Key；使用者自己的 provider 金鑰，不經 AnyBuff 後端。

---

## 11. 最小風險路徑

以下順序是 §6 的摘要；若與 §6 衝突，以 §6 為準。

1. 先做 **SDK 執行層 + vendored image model 測試**（不碰 UI）：用假的 provider 回應證明 b64/url、尺寸、原子寫入、cap、manifest 可運作。
2. 再做 **工具定義 + handler + run option**：用 SDK 測試直接呼叫 handler，確認 `endsAgentStep`、生成/編輯分支、錯誤訊息。
3. 再做 **host 設定 + run 前剝除**：先確保「未設定＝沒有工具」，再做 UI。
4. 再做 **`image_id` + `view_image`**：manifest、media output、capability gate、run-state sanitize。
5. 再做 **編輯**：OpenAI multipart、xAI JSON、`editedFrom`、原圖保留。
6. 最後做 **generator + Settings General + ChatMessage 卡片 + 資產生命週期**：這是使用者可見的最後一哩。
7. 每一步都跑 §7.4 的最小指令；不要等全部做完才 build。

這份計畫刻意把「使用者先選模型」放在工具面之前：**沒有設定，就沒有工具**。這比「工具存在、呼叫才報錯」更符合需求，也避免模型浪費一步去呼叫不可用的工具。

---

## 12. 修訂紀錄

### 12.1 v0.4（2026-12-14 第三輪 review：使用者決策）

| # | 決策 | 變更 |
| --- | --- | --- |
| 1 | **圖片編輯納入本計畫，不延後** | 新增 `image_ids`、`editImage`、OpenAI multipart / xAI JSON edits、`editedFrom`、編輯測試/驗收；移除延後承諾 |
| 2 | **`image_id` + `view_image` 納入本計畫** | 新增 per-task manifest、`view_image`、`mediaToolResult`、vision capability gate、turn-scoped media sanitize |
| 3 | **`image_url` 明確不支援** | schema 不含 `image_url`；v0.4 只接受本 task `image_ids`（v0.7 起另加 `image_path`）；若另案評估 upstream 相容，才需要 https + `assertUrlAllowed()`、不能碰本機檔案 |
| 4 | **OpenAI Images 協議 + provider profile** | 不再把「OpenAI-compatible」當全有全無；新增 openai/xai/generic profile 表、`aspectRatios`/`resolution`/`params`/`supportsEdit`/`editMode` |
| 5 | **xAI 納入本計畫** | xAI generation（`aspect_ratio`/`resolution`）與 edit（JSON）列為 verified profile；不再放「非 OpenAI-compatible」 |
| 6 | **Google / Imagen / Bedrock 分類** | Imagen 已退役；Gemini image models 的 OpenAI-compat beta 與 Bedrock `InvokeModel`+SigV4 都列 Out of scope |
| 7 | **模型名稱更新** | `gpt-image-2.6-sunburst`/`flare` 為 current；`gpt-image-1`/`1.5` 退役；`gpt-image-2` 2027-02-10 退役；preset 加 `verifiedAt` |
| 8 | **Run 上限預設 4、可在 Settings 自訂 1–10** | General 卡片 `Max images per run`；`limit-reached` 用實際 `maxPerRun`；attempts = max(8, maxPerRun+4) |
| 9 | **Settings UI 放 General，不開分頁** | 移除 Image 分頁；不改 `SettingsTab`/`NAV_ITEMS`/header；所有字串改「Settings → General」 |
| 10 | **UI 修正** | invalid `imageModel` 保留 + warning，不自動清除；catalog false 但使用者宣告 `modelCapabilities.image` → 允許；provider filter 用 profile registry，不只看 `provider.type` |
| 11 | **事實/一致性修正** | 上游 BYOK block 不是 AnyBuff 現況；`image_url` vs `image_id` 矛盾統一為 `image_id`；§8 驗收同步 |
| 12 | **資產生命週期** | deleteTask 清圖片目錄；forkSession 複製圖片+manifest、改 path、失敗回滾 |
| 13 | **明示 Out of scope** | §1.2 列出所有不做項目；不再用未來階段暗示承諾 |

### 12.2 保留的 v0.3 review 修正

- `UiEvent.image` / `ToolItem.image` / `TaskMessage.tool.image`（不解析 `tool.detail`）。
- `modelCapabilities.image` 的 `mergeModelCapabilities` / `resolveModelCapabilitiesWithSource` deep-copy。
- SSRF 重用 `assertUrlAllowed()`；redirect manual + 每 hop 重驗。
- root-only 工具面（base2/base-chat）。（v0.6 起改為 root + `.agents/` opt-in，見 §12.5）
- cap 只計成功、attempts 在 HTTP 前 reserve。
- `getImageGenerationConfig()` 每次 run 再驗。
- 歷史重播與 Android `readFileData`。
- capability-first、不靜默重映射。
- 工具描述「不要讀圖、不要加 Markdown、不要假裝看過」。
- 編輯改用 `image_ids` 的決定，現在正式納入本計畫。

### 12.3 v0.4 完成條件

本文件不再有後續階段的承諾；所有未列入 §1.1 的項目都在 §1.2，且不表示未來會做。圖片編輯、`image_id`、`view_image`、資產生命週期是本次完成的必要條件。

### 12.4 v0.5（2026-12-14 第四輪 review：實作面修正）

| # | 修正 | 變更 |
| --- | --- | --- |
| 1 | media-rejected retry 的實作位置漏列 | §4 補明 `sdk/src/impl/llm.ts`（plain 400 throw 之前的 hook）；§5/§6/§7 同步補檔案、步驟與測試 |
| 2 | catalog 與 profile 的判定優先序不明 | §4 Settings 補「profile registry > catalog negative > unknown」與「catalog 缺席 ≠ 不支援」；註明 projection 只收 `type === 'chat'`、snapshot 是季更 |
| 3 | xAI 生成 transport 未講死 | §4 明確 xAI 走 raw fetch（vendored class 不轉發 `aspectRatio`）；class 只服務 OpenAI profile |
| 4 | §5/§7 檔案不一致 | `image-profiles.test.ts` 併入 `image-sizes.test.ts`；測試清單與指令同步 |
| 5 | §7.4 缺 desktop 測試 | 補 `bun --cwd desktop run test` |

### 12.5 v0.6（2026-12-14 第五輪 review：自訂子代理 opt-in）

| # | 決策 | 變更 |
| --- | --- | --- |
| 1 | **保留子代理生圖選項，預設不給** | 內建子代理永不掛載；`.agents/` 自訂代理可在 `toolNames` 明確 opt-in（精靈選項不預選） |
| 2 | deps 與 cap | `extractSubagentContextParams` 加 `imageGeneration`；與 root 共用同一 closure，per-run cap/attempts 共享；manifest 寫入序列化 |
| 3 | 邊界 | 未設定 `imageModel`→連自訂代理也剝除；Plan run 剝除；Chat 不注入自訂代理（既有行為） |

### 12.6 v0.7（2026-12-14 第六輪 review：編輯輸入擴充）

| # | 決策 | 變更 |
| --- | --- | --- |
| 1 | **編輯要涵蓋使用者看得到的圖**，不只 agent 剛生成的圖 | `image_ids` 擴及本對話使用者附加的圖片；新增 `image_path` 編輯專案內既有 PNG/JPEG/WebP |
| 2 | 附件要有穩定 ID | SDK run 開始時 `materializeAttachments`：content-hash `image_id`、manifest `source:'attachment'`、user message `[Attached image IDs: …]` hint；idempotent、不計 cap |
| 2b | 舊 ID 可重新發現 | `view_image({})` 列出 manifest（50/頁、`offset`/`next_offset`、metadata only、新到舊），避免 hint 不在 transcript 時丟失 ID |
| 3 | 安全邊界不變 | `image_url`/https、專案外路徑仍拒絕；`image_path` 用 `resolveFilePath` + `isWithinProject` + 兩端 `realpath` + magic byte + 20 MB；只讀不寫 |
| 4 | 三方對照更新 | Freebuff 只有單一 https `image_url`；OpenCode `images[]` 接受專案/絕對路徑或 URL（最多 8、20 MiB、不吃附件）；Kelivo `image_ids` 涵蓋生成圖 + 附件，`view_image` 有 `image_id` + `path` |
| 5 | 輸出仍是新 asset | `image_path` 是輸入不是輸出；原專案檔不覆寫；結果寫 task 圖片目錄，Build 用 `run_terminal_command` 複製 |

### 12.7 v0.7 實作驗證（2026-12-15 第七輪 review：ADR-43 實作）

> 本輪只修實作與測試；§1–§11 的設計不變。

| # | Review 項目 | 結果 | 變更 |
| --- | --- | --- | --- |
| 1 | `view_image` run-state sanitize blocker | 已實作 | `sdk/src/impl/image-media-sanitize.ts` 在 `run.ts` 的持久化邊界套用（root + 巢狀 subagent + `lastMessage`/`allMessages`） |
| 2 | 並行子代理突破 cap | 已實作 | `reservedSuccessCount` + 同步 `reserve()`；manifest 另有 single-writer queue |
| 3 | host/UI 生圖模型判定不一致 | 已實作 | `settings.ts` 改用 `@codebuff/common/util/image-models` 的 `isImageModelCandidate`；非生圖 route 回 undefined |
| 4 | fork manifest 未 prune | 已實作 | `pruneForkedImageManifest` 依 transcript 引用遞迴保留 lineage、attachment 全保留 |
| 5 | media-strip 灰地 | **修正** | 使用者訊息即使仍有文字也補 `[Image omitted…]` marker；context trim 後仍 commit「原 history 減圖片」，下一步不再重撞 400 |
| 6 | `callOpenAIEdit` 未 redact | **修正** | 共用 `redactProviderBody()`（Bearer / api-key / sk-）；生成與編輯錯誤 body 都套用 |
| 7 | `applyImageToolSurface` 硬編碼 root | **修正** | 改傳 explicit `customOptIn`（caller 用 `mode === 'default'`）；root 改名不會靜默關閉 opt-in |
| 8 | 三種 route 切分 | **修正** | host 與 renderer 統一 `parseImageModelRoute` |
| 9 | 設定選單排序 | **修正** | verified（OpenAI/xAI/宣告）先排，unverified 在後 |
| 10 | `resolveImageSize` 忽略宣告 sizes | **修正** | 有 `allowedSizes` 時永遠選最接近「請求比例」的宣告尺寸（不再與表內 1392x752 比 2% 誤差） |
| 11 | 測試缺口 | **部分補齊** | 新增 `llm-media-retry`、`image-path-input`、`image-attachments`、`image-edit`、`subagent-image-generation-deps`、`agent-wizard-image-tools`；`image-generation` 補 redaction；`image-sizes` 補宣告尺寸失敗路徑；`image-tool-surface` 改 opt-in 旗標。§7.1 的 params/handler 測試檔已合併為 `image-tools-params` / `image-tools-handlers` |
| 12 | 其餘 review 項目 | 已實作或拒絕 | `image_url` schema 保留以便大聲拒絕；`editImage` 的 manifest 先行讀取為良性 TOCTOU；DNS rebinding 是已知殘餘風險（下載前檢查 + 手動轉址 + byte cap）；fork 仍改寫 `tool.detail`（derived tool output），註解已改正不再宣稱只碰 image metadata |
| 13 | 仍未建立的測試（open） | — | `run-image-hint`、`session-store-image`、`start-run-image-event`、`fork-task-image-assets`、`delete-task-image-assets`、`image-settings-roundtrip`、`provider-config-capabilities-image`、`generated-image-card`；`image-edit` 已補 xAI body / `edit-unsupported` />4 / not-found / SSRF，仍缺 url 成功下載與 manifest 寫入失敗回滾的故障注入測試 |

驗證：`build:sdk`、`build:host-core`、`typecheck:host-core`、desktop typecheck、`test:host-core` 347 pass、desktop 412 pass、SDK image 47 pass（1 skip：Windows symlink）、agent-runtime 7 pass、common 5 pass。
