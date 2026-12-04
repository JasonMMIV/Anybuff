# Web Research 精簡化與搜尋內容密度優化計畫

> **狀態**：已實作（2026-12-04）  
> **目標**：簡化 `researcher-web` 的 prompt 約束（適配現代強主模型，避免對一般問題過度抓取頁面），並以較高但可控的單次搜尋 token 預算換取更高的 `web_search` 回傳內容密度，減少多餘 `read_url` 往返。

## 背景前提與邊界

- `agents/researcher/researcher-web.ts` 原生的 baked model 為 `Gemini 3.5 Flash Lite`。
- AnyBuff 桌面端採用 BYOK 模型路由（`modes → agents → defaultModel → explicit model`）；因 `researcher-web` 並非 mode root，未單獨覆寫時會落在使用者的 **`defaultModel`（多為現代強主模型）**，這也是安全移除「強制 3／5 頁配額」的前提。
- **邊界提醒**：若在未設定 `defaultModel` 的獨立 SDK 環境單獨執行，仍會落回 baked `Gemini 3.5 Flash Lite`。

---

## 1. 設計原則與明確排除項（Non-goals）

1. **不新增步數上限**：明確**不對 `researcher-web` 加入 `handleSteps` / `MAX_RESEARCH_STEPS`**（依使用者明確決策，避免過度約束；且上游 `upstream/main` 已加入 15 步 `handleSteps`，Patch #8 會主動刪除它以防未來 sync 夾帶進入 bundle）。
2. **免 Key 預設順位維持不變**：維持 `firecrawl → anysearch → exa-mcp`（依「免費 → 穩定度 → 額度 → 品質」評估最合理：Firecrawl 單次 REST 最穩、AnySearch 單次 REST 且免費 Key 每日 1,000 次、Exa MCP 需 3 段交握＋匿名限流較緊＋挑直連 IPv4 故維持第 3）。
3. **上游檔案零改動**：不動 `agents/researcher/researcher-web.ts`，改於 `scripts/generate-desktop-agents.ts` 縫合層做 bundle patch（遵循 ADR-1 / ADR-6）。
4. **AnySearch 維持現有請求體**：維持現有 `{ query, max_results, format }` body 不變（公開 REST 參數表未列 `include_content`，該欄位屬 SDK 包裝層；未來若要評估啟用須先確認 REST 端點規格）。
5. **範圍邊界**：不動 `web_search` 的 `url` 抓取分支、`read_url` 實作、Settings UI 或任何既有設定檔 schema。

---

## 2. 變更一：Prompt 層（`scripts/generate-desktop-agents.ts` — Patch #8：`researcher-web` 精簡化）

- **目標檔案**：`scripts/generate-desktop-agents.ts`
  - 更新檔案頂部註解，新增 Patch #8 說明。
  - 新增對應常數與 `applyResearcherWebPatch` helper，並置於 **`applyDesktopPatch` 最後（generic scrub 之後）**，確保最終輸出的 `researcher-web` prompt 不被後續流程改寫。
  - 執行生成器重新輸出 `packages/host-core/src/agents/bundled-agents.ts`。
- **上游 drift guard 與 `handleSteps` 剝除**：
  - 在 `applyResearcherWebPatch` 內明確執行 `delete patched.handleSteps`，並加註原因：「使用者決策：不加硬步數上限；上游 15 步 `handleSteps` 不得進入 bundle」。
  - 替換前先檢查上游 `researcher-web` 原文是否仍含 `HARD RULE` / `NOT evidence` 或已帶入 `handleSteps`；若上游文案已漂移，透過醒目 `console.warn` 提醒維護者檢視 Patch #8 是否仍需保留，但**不 `throw`、仍照常套用 Patch #8** 以免阻塞同步後建置。
- **移除項目**：
  - 移除原本 `instructionsPrompt` 中的 `HARD RULE`（至少成功 `read_url` 3 頁／比較題 5+ 頁）。
  - 移除原本 `systemPrompt` 中絕對化的 `Search snippets and answer boxes are NOT evidence and are often stale — you must read source pages with read_url before answering.`。
- **精確新文案**：
  - `systemPrompt`：
    ```text
    You are a web researcher. Use web_search to find relevant sources and read_url to inspect primary pages when needed. Prefer official or primary sources.
    ```
  - `instructionsPrompt`：
    ```text
    Answer the prompt concisely and cite the supporting source URLs.

    - For technical details (APIs, versions, configs, troubleshooting), time-sensitive facts, or exact claims, verify the key primary source with read_url whenever search excerpts are incomplete, ambiguous, or secondary.
    - If official or primary-source search excerpts already fully answer a straightforward question, cite their URLs and answer directly.
    - Parallelize independent calls when fetching multiple pages. If a page cannot be read, try another result or state what could not be verified.
    ```
- **保留原樣欄位**：
  - `id`、`publisher`、`model`、`displayName`、`spawnerPrompt`、`inputSchema`、`outputMode`、`includeMessageHistory`、`toolNames`、`spawnableAgents`、`stepPrompt`。
  - **必須保留 `stepPrompt`**，避免僅剩 raw tool result 時模型無後續提示而空回覆；**不得保留或新增 `handleSteps`**。

---

## 3. 變更二：工具層（`packages/agent-runtime/src/tools/handlers/tool/web-search-providers.ts`）

### 3.1 調高 `MAX_DESCRIPTION_CHARS`（第 51 行）

- 將 `MAX_DESCRIPTION_CHARS` 由 `1_200` 調高至 **`2_500`**。
- **Token 預算取捨**：
  - `standard`（5 筆）單次上限由 6K 字元提升至 12.5K 字元；`deep`（10 筆）由 12K 字元提升至 25K 字元。
  - 以英文約 4 字元/token 估算，`deep` 單次搜尋最多增加約 3K tokens（中文會更高），屬於**「以適量搜尋 token 換取更高資訊密度、減少額外 `read_url`（單頁 20K 字元）呼叫」**的明確取捨，總量仍屬可控有界。
- **對 Tavily 的附帶效果**：Tavily 官方目前在 `basic`/`fast`/`advanced` 皆已預設 `chunks_per_source: 3`（`advanced` 每段約 800 字元、合計約 2,400 字元），因此**不需要修改 `searchTavily` 請求參數**，單靠調高至 `2_500` 即可完整保留預設的 3 段高密度摘錄。

### 3.2 新增非空字串選取 helper

- 新增 `firstNonEmptyText(...values: unknown[]): string`，**僅接受 `typeof value === 'string'`**（跳過 `null` / `undefined` / 非字串），避免 `String(null)` 變成 `"null"` 或空字串 `""` 覆蓋掉有效的 fallback 欄位：
  ```ts
  function firstNonEmptyText(...values: unknown[]): string {
    for (const value of values) {
      if (typeof value !== 'string') continue
      const text = value.trim()
      if (text) return text
    }
    return ''
  }
  ```

### 3.3 AnySearch 取值優先序（`searchAnySearch`，第 212–216 行）

- 請求 body 維持 `{ query, max_results: limit, format: 'json' }`。
- 描述取值由原本的 `m.snippet ?? m.content ?? m.description ?? ''` 改為：
  `firstNonEmptyText(m.content, m.snippet, m.description)`。

### 3.4 Brave Search 解析並合併既有的 `extra_snippets`（`searchBrave`，第 481–485 行）

- **請求 URL 保持原樣**（Brave 對支援 `extra_snippets` 的方案預設開啟、最多回傳 5 段額外摘錄，不支援方案則忽略該欄位，因此不加多餘的 `&extra_snippets=true` 參數）。
- **解析邏輯**：
  1. 先以 `stripHtml(firstNonEmptyText(m.description, m.snippet))` 取得主描述。
  2. 若 `Array.isArray(m.extra_snippets)`，逐條檢查 `typeof s === 'string'` 後執行 `stripHtml(s)`、去除前後空白，並過濾重複項（與主描述或已收錄片段相同，或已被主描述包含者）。
  3. 將主描述與有效 `extra_snippets` 以 `\n` 串接後傳入 `toResult`（由 `clipDescription` 統一封頂於 `2_500` 字元）。

---

## 4. 單元測試計畫

1. **`packages/agent-runtime/src/__tests__/web-search-local.test.ts`**
   - **`MAX_DESCRIPTION_CHARS` 邊界**：驗證 2,500 字元完整保留；2,501 字元截斷並附加 `…`。
   - **AnySearch**：驗證同時存在 `content` 與 `snippet` 時優先取 `content`；當 `content` 為 `""`、`   `、`null` 或 `undefined` 時正確回落 `snippet`（且絕不會輸出 `"null"`）。
   - **Tavily**：驗證 2,400 字元的 `content` 在 `2_500` 上限下完整保留不被腰斬。
   - **Brave**：涵蓋無 `extra_snippets`（不支援方案相容）與含 `extra_snippets`（`<strong>` 標籤剝除、重複片段過濾、換行合併）情境。
2. **新增 `packages/host-core/src/__tests__/bundled-agents.test.ts`**（與 `dispatcher.test.ts` 職責分離）
   - 斷言 `bundledAgents['researcher-web']`：
     - `instructionsPrompt` 不含 `HARD RULE`，`systemPrompt` 不含 `NOT evidence`；
     - `stepPrompt` 存在；
     - `handleSteps` 為 `undefined`；
     - `toolNames`（`['web_search', 'read_url']`）與 `spawnableAgents`（`[]`）未被意外改動。

---

## 5. 建置、驗證與文件同步步驟

實作完成後依序執行以下指令驗證：

1. `bun scripts/generate-desktop-agents.ts`
2. `bun run build:sdk`
3. `bun run build:host-core`
4. `bun run typecheck:host-core`
5. `cd desktop; bun run typecheck`（實測本機 Bun 1.3.14 對 `bun --cwd desktop run typecheck` 僅印出 help，需切目錄執行）
6. `cd packages/agent-runtime; bun test src/__tests__/web-search-local.test.ts`
7. `bun run test:host-core`（自動涵蓋新增的 `bundled-agents.test.ts`）
8. 檢查 `git diff agents/researcher/researcher-web.ts` 確認輸出為空（未改動上游檔案）。
9. 實作落地後同步更新 `AnyBuff 專案全貌與維護者指南.md`：
   - **ADR-17**：補充 `MAX_DESCRIPTION_CHARS = 2_500`、AnySearch 欄位優先序與 Brave `extra_snippets` 解析；
   - **ADR-19/20 縫合層家族**：正式登記 `generate-desktop-agents.ts` Patch #8（`researcher-web` 精簡化＋移除 `handleSteps`）；
   - **§5 維護帳本**：新增 `v3.40` 紀錄。

---

## 6. 風險與回退

- **Token 成本風險**：`deep` 搜尋單次結果上限翻倍（12K → 25K 字元），連續多輪搜尋會較快累積 context；若實測覺得偏高，可隨時微調 `MAX_DESCRIPTION_CHARS`（例如降至 `2_000`）或改為依 provider 分別設限。
- **外部 API 相容性風險極低**：不更動任何既有請求參數，僅調整本地解析欄位與截斷上限。
- **無設定遷移成本**：不涉及 `anybuff.json` 或 Settings schema 變更。
- **可獨立回退**：Prompt 層（`generate-desktop-agents.ts`）與工具層（`web-search-providers.ts`）彼此獨立，皆可單獨回退。
