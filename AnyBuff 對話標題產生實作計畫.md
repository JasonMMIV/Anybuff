# AnyBuff 對話標題產生實作計畫

> **狀態**：已實作（2026-12-11，ADR-42 已入冊）
> **日期**：2026-12-11
> **對應版本**：AnyBuff 1.16.1
> **提案 ADR**：ADR-42
> **決策摘要**：
> 1. 採 **完整 LLM 制**：每個新對話在第一個成功回合結束後產生 LLM 標題。
> 2. **不顯示**標題來源／模型。
> 3. 標題花費**不計入**統計帳本。
> 4. 標題設定放在 **Settings → General**，不新增分頁。
> 5. **一次性補齊**：Settings → General 提供「Generate missing titles」，只在有候選時顯示；不提供單筆 Regenerate，也不做側欄批次選取。
>
> 本文件為獨立實作規格，不依賴任何外部討論紀錄。

---

## 1. 目標與非目標

### 1.1 目標

- 新對話的顯示標題由 LLM 產生：短、單行、與使用者語言一致、描述任務而非工具。
- 建立對話時仍**立即**有可用標題（首則訊息推導），LLM 完成後非阻塞升級。
- 使用者 Rename 永遠優先，任何自動生成都不得覆蓋。
- 顯示面（側欄、分頁、`@conv:`、Move、匯出、刪除確認）共用同一份標題。
- 成本可控：每個對話最多一次自動呼叫，且可在 Settings 關閉。
- 既有、被中斷或生成失敗而沒有 `title` 的對話，可由 Settings 的一次性動作補齊；不自動掃描，也不覆蓋舊版 Rename。

### 1.2 非目標（本版不做）

- 手動「Regenerate title」的選單／確認框（Rename 已可取代；內部 primitive 只用於 §5.3 的補齊）。
- 可編輯的 title prompt。
- 標題來源／模型顯示、成本統計。
- 自動掃描／背景批次重命名既有對話（改為 Settings 明確觸發的一次性動作，見 §5.3）。
- 側欄批次選取與批次 Move／Export／Delete（未來功能，與本版無關）。
- 附件感知的標題策略（純圖片訊息的進階處理）。

---

## 2. 現況（實作前基線）

| 行為 | 位置 |
|---|---|
| 對話建立時，標題＝使用者原始輸入前 300 字 | `packages/host-core/src/channels/handlers-runs.ts`（`title = (payload.displayText ?? payload.prompt).trim().slice(0, 300)`） |
| `TaskRecord.prompt` 同時是「原始首則訊息」與「Rename 的寫入目標」 | `packages/host-core/src/settings/settings.ts`（`ensureProjectTask`、`renameTask`） |
| Rename 直接覆寫 `prompt`，無長度上限 | 同上（`renameTask`） |
| Fork 標題＝`prompt + " (fork)"` | `packages/host-core/src/sessions/session-store.ts`（`forkTaskTitle`） |
| `@conv:` 標籤＝`prompt` 首行、≤120 字 | `packages/host-core/src/conversations/refs.ts`（`conversationTitleFromPrompt`） |
| 側欄顯示完整 `prompt`（CSS ellipsis） | `desktop/src/renderer/src/components/Sidebar.tsx` |
| 分頁標題＝`prompt` 72 字元 | `desktop/src/renderer/src/utils/workspace-tabs.ts`（`tabTitleFromPrompt`） |
| Move 對話框＝`prompt` 90 字元 | `desktop/src/renderer/src/components/MoveConversationModal.tsx` |

**問題**：

1. 長輸入會被截成無意義片段；同一對話在各顯示面名字不一致。
2. Rename 會破壞原始首則訊息，且無法區分「使用者命名」與「原始 prompt」。
3. 沒有儲存 LLM 標題的位置，也沒有生成管線。

---

## 3. 資料模型

### 3.1 唯一的 schema 變更

```ts
export interface TaskRecord {
  id: string
  /** 原始首則訊息（immutable，≤300 字元）。 */
  prompt: string
  /** 顯示標題；缺省時由 prompt 推導。使用者 Rename 與 LLM 都寫這裡。 */
  title?: string
  createdAt: number
  updatedAt?: number
  selection?: TaskSelection
}
```

- **只新增 `title?: string`**，不新增 `titleSource`、`titleAttempts` 等 per-task 欄位（`titleModel` 屬於 `AppSettings`，不在此處）。
- `title` 的存在本身就是鎖：**沒有 `title` 才會自動生成**。
- `title` 上限 120 字元（`setTaskTitle` 統一裁切）。
- `renameTask` 改寫 `title`，**保留 `prompt`**。
- `updatedAt` 不因標題變更而更新（避免背景工作擾動側欄排序）。

### 3.2 顯示單一事實來源

新增純函式模組 `packages/host-core/src/sessions/task-title.ts`（不 import 任何 host 模組，避免循環依賴）：

```ts
export function conversationTitleFromPrompt(prompt: string | undefined): string {
  const first = (prompt ?? '').split('\n')[0].trim()
  if (!first) return 'Conversation'
  return first.length > 120 ? `${first.slice(0, 117)}…` : first
}

export function taskDisplayTitle(
  task: { title?: string; prompt: string }
): string {
  return task.title?.trim() || conversationTitleFromPrompt(task.prompt)
}
```

`conversationTitleFromPrompt` 從 `conversations/refs.ts` 移到這裡；`refs.ts` 以 re-export 保持既有 import 不變。

**Host 端**（`refs.ts`、`session-store.ts` 的 fork、`@conv:` 參照索引）一律走 `taskDisplayTitle`。
**Renderer** 不能 import host-core 執行期程式，新增一個等價的小 helper `desktop/src/renderer/src/utils/task-title.ts`：

```ts
export function taskTitle(task: { title?: string; prompt: string }): string {
  return task.title?.trim() || task.prompt
}
```

各顯示面再用既有的截斷函式（分頁 72、Move 90、tooltip 全文）。所有顯示面改走這組 helper：

| 顯示面 | 變更 |
|---|---|
| 側欄（含 tooltip、刪除確認、Rename 初值） | `t.prompt` → `taskTitle(t)` |
| 分頁標題 | `tabTitleFromPrompt(taskTitle(t))` |
| `@conv:` token／參照索引（host） | `taskDisplayTitle(t)` |
| Fork 標題（host） | `forkTaskTitle(taskDisplayTitle(sourceTask))` |
| Move 對話框 | `taskTitle(t)`（既有 90 字元截斷） |
| 匯出檔名 | `taskTitle(t)` |
| `@conv:` 選單的使用者可見標題 | `taskTitle(t)` |

### 3.3 不變式

1. `prompt` 建立後永不改寫（Rename 只寫 `title`）。
2. `title` 一旦存在，自動生成永不覆蓋；唯一能改的是使用者 Rename。
3. 自動生成只發生在**對話的第一個成功回合**（判定見 §4.2）。
4. 標題變更不得改變 `createdAt` / `updatedAt`。
5. 生成失敗時，`title` 保持未設定，顯示自動退回 `prompt`。
6. 沒有 `title` 的既有對話不會被自動補齊；只有使用者按下 §5.3 的動作才會處理。
7. 補齊不覆蓋舊版 Rename：`prompt` 與首則 user 文字不符時視為使用者命名，materialize 成 `title` 後跳過生成。

---

## 4. 行為規格

### 4.1 觸發點

`AnyBuff:runPrompt` 在 `startRun()` 回傳**成功且未被中斷**後，fire-and-forget 呼叫標題生成：

```ts
const result = await startRun({ ... })
if (result.ok && result.interrupted !== true) {
  void maybeGenerateConversationTitle(entry.taskId, (title) =>
    broadcastEvent({ type: 'task_title', taskId: entry.taskId, title })
  )
}
return result
```

- 不阻塞 `runPrompt` 回傳、不佔 run lock、不影響 `run_status idle`。
- 不使用 agent run：這是一次性的 utility 呼叫（§4.6）。
- 失敗只寫 log，不影響 run 結果。
- `interrupted: true` 不觸發；被中斷／失敗／App 中途關閉而缺 `title` 的對話，由 §5.3 補齊。

### 4.2 生成條件（全部成立才呼叫）

```text
settings.titleGenerationEnabled === true
task.title 不存在
transcript 中「有文字的 user 訊息」恰好 1 則   // 只做第一回合
該 task 沒有進行中的生成（in-flight set）
settings.costMode !== 'lite'                    // 尊重 Lite 成本模式
```

**「恰好 1 則 user 訊息」是刻意的**：

- 它就是「第一個回合」的判準，不需要額外 timestamp 或 migration。
- 舊對話（已有多回合）不會被**自動路徑**重新命名 → 不會覆蓋使用者舊的 Rename（舊版 Rename 存在 `prompt` 裡，無法與原始 prompt 區分）；要補齊只能由 §5.3 的明確動作觸發。
- 生成失敗後不在後續回合重試；使用者可 Rename，或由 §5.3 的補齊動作重試。這是本版刻意的取捨（§7）。

**中斷與失敗的對話**：`interrupted: true`、生成失敗、或 App 在生成途中關閉，都會讓 `title` 保持未設定；它們不會自動重試，會出現在 §5.3 的候選清單。若第一個回合被中斷後 Resume 而新增了第二則 user 訊息，§4.2 的「恰好 1 則」不再成立——同樣由 §5.3 補齊。這是刻意的分工：自動路徑保持單純，復原由使用者明確觸發。

### 4.3 輸入

從 task 的 transcript 取純文字：

| 來源 | 上限 |
|---|---|
| 第一則有文字的 user 訊息 | 1200 字元 |
| 該回合最後一則有文字的 assistant 訊息 | 800 字元 |
| 合計 | 2000 字元 |

- **不含** reasoning、工具呼叫、工具輸出、圖片內容。
- 純圖片訊息（`displayText` 空）：以 `[image attachment]` 代替第一則訊息，仍用 assistant 回答生成；兩者皆空則跳過。
- 使用 transcript 的 `displayText` 列（`beginUserTurn` 寫入的原始文字），不是展開後的 prompt。

### 4.4 模型選擇

```text
settings.titleModel（`${providerId}/${model}`）
  → task.selection.model（該對話目前的模型）
  → settings.activeModel
```

- 預設 `Same as conversation`：內容只會送到使用者已選的 provider。
- 使用者在 General 另選模型時，代表明確同意把該對話的首則訊息與回答送到該 provider（Settings hint 說明）。
- 路由失敗（provider 被移除、模型不存在）→ 捕捉後寫 log，**不寫入 `title`**（顯示退回 heuristic）；不重試。

### 4.5 Prompt（固定，v1 不可編輯）

```text
You are naming a coding conversation. Reply with ONLY a short title.

Rules:
- Write the title in the same language as the first message.
- At most 24 CJK characters, or 8 words for space-separated languages.
- No quotes, no trailing punctuation, no emoji.
- Describe the user's task, not the tools or the project structure.

<first_message>
{first_message}
</first_message>

<final_answer>
{final_answer}
</final_answer>
```

`final_answer` 為空時省略整個區塊。

### 4.6 呼叫路徑（SDK）

新增 `sdk/src/impl/utility-text.ts`（新檔，避免修改上游主體），從 `sdk/src/index.ts` 匯出：

```ts
export interface UtilityTextOptions {
  model: string
  prompt: string
  apiKeyOverrides?: Record<string, string>
  maxOutputTokens?: number
  timeoutMs?: number
}

export async function generateUtilityText(opts: UtilityTextOptions): Promise<string>
```

實作要點：

- 內部呼叫既有的 `promptAiSdk`（`sdk/src/impl/llm.ts`），補齊 SDK 必要欄位：
  - `sendAction: () => {}`、`trackEvent: () => {}`
  - `logger`：`{ debug/info/warn/error }` 的最小實作
  - `runId`／`clientSessionId`／`fingerprintId`／`userInputId`：`'anybuff-title'` 等級的常數
  - `apiKey: ''`（BYOK 走 `apiKeyOverrides`）
  - `chargeUser: false`、`maxRetries: 0`
- 先呼叫 `setProviderApiKeyOverrides(opts.apiKeyOverrides)`（SDK 內部函式），金鑰不進 `process.env`（ADR-12）。
- `messages: [userMessage(opts.prompt)]`（`@codebuff/common/util/messages`）。
- `maxOutputTokens` 預設 2048；`AbortSignal.timeout(timeoutMs ?? 120_000)`。Android WS 的 `generateTaskTitle` 請求窗同步放寬到 150 秒，確保 host 的 120 秒斷路器先決定，而不是 client 先斷。
- 以 `withRunOverrides({ defaultModel: opts.model, defaultReasoningEffort: 'default', disableAdaptiveReasoning: true })` 包住呼叫：agentless 請求原本會落到 anybuff.json 的 `defaultModel`（active model），且會繼承全域 `defaultReasoningEffort`；`'default'` 由 SDK 正規化為 `undefined`，只省略 key、不注入 `disabled`（ADR-10／32）。`disableAdaptiveReasoning` 防止使用者開啟 `adaptiveReasoning` 時又替標題選一個 effort。標題**沿用與 agent run 相同的全域 `failoverModels`**：primary 失敗時會依既有 failover 鏈嘗試備援 provider。
- **不送任何 reasoning keys**（ADR-10：不注入 `disabled`；ADR-32：`auto` 不寫 key）。
- `promptAiSdk` 回傳 `PromptResult<string>`：`aborted` 視為 fallback；其他錯誤往外拋，由 host 端捕捉。
- 走 `getModelForRequest` 後即享有 BYOK 金鑰注入、provider 相容規則、reasoning wire、failover 與 pricing 邏輯。

**為什麼不用 `client.run` 開 title agent**：會載入 system prompt、工具、transcript 與 agent state，成本與複雜度高一個量級，並污染 agent 清單。
**為什麼不用裸 fetch**：會繞過 ADR-10／25／32 的兼容與推理規則，等於重寫一份 provider 層。

### 4.7 輸出清洗（acceptance guard）

```ts
export function sanitizeGeneratedTitle(candidate: string, firstMessage: string): string | null {
  const first = (candidate ?? '').trim().split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? ''
  const t = first
    .replace(/^(?:title|標題|标题)\s*[:：]\s*/i, '')
    .replace(/^["'`「『]+|["'`」』]+$/g, '')
    .replace(/[。.!！,，;；]+$/, '')
    .trim()

  if (!t) return null
  if (displayWidth(t) < 4) return null                  // "OK"、"好"
  if (displayWidth(t) > 60) return null                 // 模型無視長度限制
  if (/[<>\n]/.test(t)) return null                     // fence／markup 注入
  if (/^(?:i (?:cannot|can't)|sorry|抱歉|無法|无法)/i.test(t)) return null
  if (t === firstMessage.trim()) return null            // 模型原樣回傳
  return t
}
```

`displayWidth`：東亞寬字元計 2、其餘計 1（emoji 計 2）。與 `sanitizeGeneratedTitle` 一起放在 `packages/host-core/src/sessions/task-title.ts`，純函式、可單測。

> **實作警告**：長 token 判定若用 `\S{32,}` 會誤判所有中文（中文沒有空格）。本版不需要長 token 判定；若未來加回，必須限定 ASCII `[A-Za-z0-9+/=_-]{32,}`。

### 4.8 寫入與競態

```ts
const before = findTaskRecord(taskId)
if (!before || before.task.title) return            // 已有人命名

const title = await generateUtilityText(...)        // 失敗 → log + return
const clean = sanitizeGeneratedTitle(title, firstMessage)
if (!clean) return

const after = findTaskRecord(taskId)
if (!after || after.task.title) return              // 期間被 Rename 或另一生成寫入
setTaskTitle(taskId, clean)                         // 寫 title，不動 updatedAt
emit(clean)                                         // task_title 事件
```

- 生成期間單飛：module-level `Set<taskId>`；完成（成功或失敗）後移除。
- `title` 一旦存在即不再生成；使用者 Rename 與生成寫入共用同一個 writer。

### 4.9 事件與 UI 更新

- 事件：`UiEvent { type: 'task_title', taskId, title }`（`UiEvent` 已有 `taskId`／`title` 欄位，契約不需修改）。
- Renderer 的 `onEvent` 收到 `task_title` → `refreshProjects()`。
- 既有的 `[projects]` effect 會把分頁標題同步成新標題；側欄跟隨 `projects` 重新渲染。
- 事件由 `handlers-runs.ts` 傳入的 callback 發出；`broadcastEvent` 由 `run/start-run.ts` 匯出（單字修改）。callback 讓 generator 不依賴 run 模組，測試可注入 no-op。

### 4.10 失敗與成本守則

| 情況 | 行為 |
|---|---|
| 網路／429／5xx／逾時 | log `[anybuff-title] … fallback`；**不寫入 `title`**，顯示退回 heuristic（候選保留） |
| 模型回空字串（推理吃光 output cap） | 同上 |
| 路由失敗（titleModel 無效） | 同上；不自動改寫使用者設定 |

> **鐵則：只有 `sanitizeGeneratedTitle` 成功才寫入。** 任何失敗都不得把 heuristic 標題物化成 `title`——那會讓暫時性錯誤（429、provider 離線）永久把該對話移出候選，靜默卡死補齊收斂。
| 使用者 Rename 在生成期間 | 寫入前偵測 `title` 已存在 → 丟棄生成結果 |
| 對話被刪除 | `findTaskRecord` 為 null → 丟棄 |
| 標題花費 | 不進統計帳本（使用者決策）；log 只記 model／耗時／結果 |
| 成本模式 `lite` | 跳過自動生成 |

log 格式（不含對話內容）：

```text
[anybuff-title] task=<id 前 8 碼> model=<provider/model> ms=<耗時> ok
[anybuff-title] task=<id 前 8 碼> model=<provider/model> ms=<耗時> fallback=<reason>
```

---

## 5. 設定（Settings → General）

### 5.1 UI

在 `desktop/src/renderer/src/components/SettingsModal.tsx` 的 General 分頁（`activeTab === 'general'`）既有 `settings-section-card` 內新增兩個 `settings-field-group`，沿用 `CustomSelect` 與 toggle row 樣式：

| 欄位 | 控制項 | 值 |
|---|---|---|
| **AI Conversation Titles** | toggle | 開（預設）／關 |
| **Title Model** | `CustomSelect` | `Same as conversation`（預設）＋所有已設定 provider 的 `${providerId}/${model}` |

另有一個**條件式**的「Generate missing titles」列（只有存在沒有 `title` 的對話時才顯示），見 §5.3。

Hint 文案要說明：

- 每個新對話會在第一次成功回覆後多送一次小型請求。
- 選 `Same as conversation` 時，內容只會送到該對話使用的 provider；改選其他 provider 等於同意把首則訊息與回答送到該處。
- 關閉後，標題維持由首則訊息推導。

### 5.2 資料與持久化

`AppSettings`／`PersistedSettings` 新增：

```ts
titleGenerationEnabled: boolean   // 預設 true
titleModel?: string               // undefined = Same as conversation
```

`SaveSettingsPayload`（`packages/host-core/src/channels/handlers-app.ts`）同步新增：

```ts
titleGenerationEnabled?: boolean
titleModel?: string | null        // null = 清除（回 Same as conversation）
```

- Renderer 每次存檔都必須帶上這兩個欄位（ADR-27 MC-0 save-payload race 教訓）。
- `getAppSettings()` 回傳兩個欄位。
- `saveSettings` handler 呼叫新的 `setTitleSettings(patch)`；`titleModel` 需通過路由格式驗證（`providerId/model` 且 provider 存在），無效值忽略並保留原設定。
- 預設值：`titleGenerationEnabled = true`（缺欄位時），`titleModel = undefined`。

### 5.3 既有／缺漏標題的一次性補齊

**動機**：舊對話（功能上線前）、第一個回合被中斷、生成失敗、生成途中關閉 App，都會讓 `title` 保持未設定。這些對話需要一次明確的補齊動作，而不是永久性的單筆 Regenerate。

**為什麼這能取代 Regenerate**：未來所有新對話都會有 LLM 標題；不滿意用 Rename。真正會缺標題的只有「舊資料、第一個回合被中斷、生成失敗／App 中途關閉」——這三種都是「沒有 title」，不是「title 不好」。所以一個補齊動作就夠，不需要 per-conversation Regenerate。

**UI**：在 Conversation Titles 卡片內，`titleGenerationEnabled` 開啟且候選數 > 0 時，額外顯示一列：

```text
141 conversations don't have a generated title yet.
Includes conversations from before this feature, interrupted runs, and failed generations.
Manually renamed conversations are kept as-is.
[ Generate titles ]        (執行中：Generating 37 of 141…  [Cancel])
```

- 候選數 = 所有專案中 `title` 空白、且**不在執行中**（`runningTaskIds` 不含）的 task 數；由 renderer 的 `projects` state 直接推導。
- 候選數 0 → 整列不渲染；沒有 `titleBackfillDoneAt` 旗標、沒有 migration marker。
- 新安裝使用者 0 筆 → 永遠看不到這一列。
- 關閉 `titleGenerationEnabled` → 整列隱藏（避免「功能關了卻還在生成」）。
- 完成後（含全部 kept）候選數自然歸零 → 列消失；若仍有失敗，列保留並顯示剩餘數，可再按一次。

**執行方式（renderer 迴圈，不是 host batch job）**：

```text
ids = projects.flatMap(p => p.tasks).filter(t => !t.title?.trim() && !runningTaskIds.has(t.id))
concurrency = 2
for each id:
  res = await window.AnyBuff.generateTaskTitle(id)
  tally generated / kept / failed
  （成功時 host 已 emit task_title → refreshProjects）
```

- 不新增 batch channel、不做 job 狀態、不持久化：App 關閉即停止，剩下的仍是候選，下次再按即可續跑。
- `Cancel` 只停止派發新工作；in-flight 的 1–2 筆會完成。同一時間只允許一個 runner（執行中按鈕禁用）。
- 設定頁關閉不影響 runner（狀態在 App 層）；重開設定頁可看到進度。
- 進度用 runner 自己的 tally（不依賴 `refreshProjects` 的非同步時序）。
- 單筆失敗不中斷整個批次；最後顯示 `Generated N · Kept M · Failed K`。
- outcome 對照：`legacy-rename`／`no-text`／`already-titled` → kept（顯示維持原樣）；`in-flight` → skipped（列會保留）；`missing`（批次中刪除）→ skipped；`failed` → failed。
- 這個動作是使用者明確觸發：不受 `costMode: 'lite'` 限制；`titleGenerationEnabled` 關閉時列不出現，但**已開始的 runner 會繼續跑完**（明確觸發的動作不被半途的 toggle 取消），且 runner 執行中列保持可見（進度／Cancel 不消失）。

**Host handler `AnyBuff:generateTaskTitle(taskId)`**：

```ts
// handlers-projects.ts
export async function generateTaskTitle(taskId: string): Promise<unknown>
```

回傳：

```ts
{ ok: true, title: string, outcome: 'generated' }
{ ok: false, outcome: 'legacy-rename' | 'no-text' | 'already-titled' | 'in-flight' | 'missing' | 'failed', error: string }
```

處理順序：

1. task 不存在 → `missing`。
2. `title` 已存在且非空白 → `already-titled`（不呼叫模型）。
3. 讀 transcript，取第一則有文字的 user 訊息。
4. **舊版 Rename 守門**：`task.prompt !== firstUserText.trim().slice(0, 300)` → 視為舊版 Rename，`setTaskTitle(taskId, taskDisplayTitle(task))`（收斂為原本的單行顯示標題；多行 prompt 本來也只以單行呈現），回 `legacy-rename`，**不呼叫模型**。
5. 沒有可用文字（純圖片且無回答）→ `setTaskTitle(taskId, taskDisplayTitle(task))`，回 `no-text`。
6. 與自動路徑共用 `runTitleGeneration(taskId, { scope: 'history' })`：第一則 user 文字 ≤1200 ＋ **整段對話最後一則** assistant 文字 ≤800；其餘規則（模型解析、清洗、競態、log）完全相同。
7. 成功 → `setTaskTitle` ＋ `task_title` 事件，回 `generated`；失敗 → 不寫入，回 `failed`（保留候選）。

- `scope: 'first-turn' | 'history'`：自動路徑取「該回合」最後一則 assistant；補齊路徑取整段對話最後一則（對舊的多回合對話更有代表性）。
- 與自動路徑共用 module-level in-flight set；已在生成中 → `in-flight`（列會保留，可重按）。
- 所有寫入（generated／materialize）都套用 §4.8 的快照＋重讀：若期間出現 `title`（Rename 或自動生成），丟棄本次結果。
- 不 bump `updatedAt`。
- materialize 也走 `setTaskTitle`（上限 120），所以 legacy／無文字 task 也會離開候選，候選數才會收斂。
- materialize 時也 emit `task_title`（顯示維持同一單行標題），讓 renderer 的候選數即時下降。
- **中斷的對話**：第一個回合被中斷 → 無 `title`；Resume 後若新增 user 訊息，§4.2 不會自動生成。兩者都在候選中；補齊時用整段對話最後一則 assistant（含 Resume 後的答案）。

**為什麼不做單筆 Regenerate UI**：同一個模型、同一份輸入、同一個 prompt，重跑一次的結果差異很小；不滿意的正常解法是 Rename。真正需要的是「沒有 title」的復原，這正是本節的動作。若未來要換 title model／prompt 後重刷全部，再把 `scope` 擴成 `force` 即可，不需要現在加 UI。

---

## 6. 檔案變更清單

### 6.1 Host（`packages/host-core`）

| 檔案 | 變更 |
|---|---|
| `src/settings/settings.ts` | `TaskRecord.title`；`setTaskTitle`；`renameTask` 改寫 `title`（上限 120、不動 `updatedAt`）；`titleGenerationEnabled`／`titleModel` 讀寫；`setTitleSettings` |
| `src/sessions/task-title.ts` | **新檔**：`conversationTitleFromPrompt`（自 `refs.ts` 移入）、`taskDisplayTitle`、`displayWidth`、`sanitizeGeneratedTitle`（純函式，無 host import） |
| `src/sessions/session-store.ts` | `forkSession` 建立新 task 後設 `title = forkTitle`（避免再花一次生成）；fork 標題改用 `taskDisplayTitle(sourceTask)` |
| `src/sessions/title-generator.ts` | **新檔**：條件判定、輸入擷取（`scope: 'first-turn' \| 'history'`）、模型解析、呼叫 SDK、清洗、競態守衛、log；`maybeGenerateConversationTitle`／`generateTaskTitle` 共用內部 `runTitleGeneration`；DI 參數供測試 |
| `src/conversations/refs.ts` | `conversationTitleFromPrompt`／`taskDisplayTitle` 改從 `sessions/task-title.ts` re-export 或 import |
| `src/channels/handlers-runs.ts` | `startRun` 成功後 fire-and-forget 觸發；傳入 `broadcastEvent` callback |
| `src/channels/handlers-projects.ts` | `generateTaskTitle(taskId)` channel wrapper：legacy／no-text／already-titled／in-flight／missing／failed |
| `src/channels/channels.ts` | 新增 `'generateTaskTitle'`（CHANNELS 57 → 58） |
| `src/channels/dispatcher.ts` | import＋registry 掛載 `generateTaskTitle` |
| `src/run/start-run.ts` | 匯出既有的私有 `broadcastEvent`（`start-run.ts:441`，加 `export` 即可；已驗證存在） |
| `src/channels/handlers-app.ts` | `SaveSettingsPayload` 兩個欄位；套用 `setTitleSettings` |
| `src/__tests__/task-title.test.ts` | **新檔**：見 §9 |

### 6.2 SDK

| 檔案 | 變更 |
|---|---|
| `sdk/src/impl/utility-text.ts` | **新檔**：`generateUtilityText`（包 `promptAiSdk`） |
| `sdk/src/index.ts` | 匯出 `generateUtilityText` 與型別 |
| `sdk/src/impl/__tests__/utility-text.test.ts` | **新檔**：mock `promptAiSdk`，驗證無 reasoning key、逾時、abort、參數傳遞 |

### 6.3 Renderer

| 檔案 | 變更 |
|---|---|
| `components/SettingsModal.tsx` | General 分頁新增 toggle＋Title Model；條件式「Generate missing titles」列（進度／Cancel）；props；存檔 payload |
| `utils/task-title.ts` | **新檔**：renderer 的 `taskTitle(task)`＝`title ?? prompt` |
| `App.tsx` | settings state；`task_title` 事件 → `refreshProjects()`；候選推導／`runTitleBackfill`（concurrency 2、Cancel、tally）；`titleForTask`／分頁同步／Rename optimistic update／`@conv:` 選單／匯出檔名／刪除確認改用 `taskTitle` |
| `components/Sidebar.tsx` | 顯示、tooltip、Rename 初值、刪除確認改用 `taskTitle`；Rename 不再改 `prompt` |
| `components/MoveConversationModal.tsx` | 改用 `taskTitle` |
| `utils/workspace-tabs.ts` | `tabTitleFromPrompt` 不變，呼叫端改傳 `taskTitle(t)` |

### 6.4 Shell 與不變的地方

- `packages/host-core/src/channels/channels.ts`：新增 `'generateTaskTitle'`（CHANNELS 57 → 58）；**除此之外沒有新 channel**。
- `desktop/src/preload/index.ts`：新增 `generateTaskTitle(taskId)` 一個 method。
- `desktop/src/main/host-bridge.ts`、`packages/host-core/src/server/ws-server.ts`：不需修改（兩者都迭代 `CHANNELS` 自動掛載）。
- `AnyBuff:renameTask` 的 payload 形狀（`{ taskId, newPrompt }`）不變；`newPrompt` 的語意改為「新的顯示標題」。
- `sdk/src/impl/llm.ts`：不改（只新增 wrapper 檔）。
- `agents/`、`packages/agent-runtime/`：不改。
- approval／ask_user 的標題（`start-run.ts` 的 `conversationTitle`）維持從 transcript 取，不在本版範圍。

---

## 7. 過度設計檢討

### 7.1 已刪除（不做）

| 原構想 | 為什麼刪 |
|---|---|
| `needsTitleUpgrade` 啟發式（8 條訊號、寬度門檻、校準） | 完整 LLM 制下「每個新對話都生成」，不需要判斷標題好壞。整個模組、門檻調參與校準表一併刪除。 |
| `titleSource: 'user' \| 'llm'` | `title` 是否存在就足以當鎖；生成前的快照＋寫入前的 `title` 重讀已能擋住 Rename 競態。 |
| `titleAttempts`／重試狀態機 | 只做第一回合；失敗就保留 heuristic，後續回合不重試。少一個持久化欄位與一條狀態路徑。 |
| 手動 **Regenerate title** 的選單／確認框 | Rename 已能覆蓋「標題不好」；同一模型＋同一輸入重跑的差異很小。**不做 UI**；§5.3 的補齊動作仍需要一個內部 `generateTaskTitle` channel。 |
| 模式 enum（Off／Auto／Always） | 完整 LLM 制只剩「開／關」＋模型選擇。兩個控制項即可。 |
| 標題來源／模型顯示 | 使用者決策：不顯示。 |
| 標題花費計入統計 | 使用者決策：不計入。只保留除錯用 log。 |
| 使用者可編輯 title prompt | v1 固定 prompt，降低表面積。 |
| 自動掃描既有對話／背景 migration | 不在啟動時批次改名（成本與同意問題）；改為 Settings 的明確動作，且只補沒有 `title` 的對話（§5.3）。 |
| 側欄批次選取＋批次 Move／Export／Delete | 與標題無關的獨立功能；本版不做。 |
| 批次匯出 | 需要新的資料夾選擇與寫檔 shell handler，且 Android 的 share sheet 一次只能一個檔；延後。 |
| 附件感知標題 | 純圖片訊息先用 `[image attachment]` 退化處理；進階策略延後。 |

### 7.2 刻意保留（每一項都有一行理由）

| 保留項 | 理由 |
|---|---|
| `TaskRecord.title?: string` | 唯一需要的 schema 變更；同時是顯示來源與「已命名」鎖。 |
| `taskDisplayTitle()`／renderer `taskTitle()` | Host 與 renderer 各一個等價 helper；所有顯示面共用同一語意，避免再次出現截斷不一致。 |
| 一次性 `generateUtilityText` | 避免開 agent run（system prompt＋tools＋transcript）帶來的成本與複雜度。 |
| `task_title` 事件 | 生成在 run 結束後才完成，沒有事件側欄不會即時更新。 |
| Settings 的「Generate missing titles」（條件式） | 唯一能覆蓋舊資料、失敗與中斷的復原入口；可見性由候選數推導，沒有永久旗標。 |
| `generateTaskTitle(taskId)` channel | 批次補齊的最小後端 primitive；沒有選單入口，未來要做 per-conversation Regenerate 時可直接重用。 |
| in-flight `Set<taskId>` | 防止使用者在生成途中送出下一則訊息造成重複呼叫。 |
| 寫入前快照＋重讀 `title` | 防止生成結果覆蓋使用者 Rename。 |
| `sanitizeGeneratedTitle` | 防止模型回長句、引號、markup 或拒絕語。 |
| 標題上限 120／`updatedAt` 不動 | 與現有 UI 截斷一致；背景工作不得擾動排序。 |
| `costMode === 'lite'` 跳過 | 只套用在自動路徑；使用者在 Settings 明確按下的補齊不受限（§5.3）。 |
| Fork 設 `title = forkTitle` | 一行，保住 `(fork)` 標記並避免一次無意義呼叫。取捨：舊（無 `title`）task 的 fork 也固定吃 heuristic＋`(fork)`，不會被 LLM 重命名——保留 fork 標記比重命名優先。 |
| 120 秒逾時＋`maxOutputTokens: 2048` | 推理模型即使不送 effort 仍可能用原生 thinking（例如 glm-5.3-flash 的 seed 預設 `high`）；1024／15 秒會先被吃光而永遠 fallback。2048 是成本上限；120 秒只是斷路器，避免慢速但有效的 2048-token 完成在付費後被 abort。 |

### 7.3 明確延後（P3+）

- 單筆 Regenerate title 的 UI（選單／確認框）；channel 已存在，未來可直接接。
- 側欄批次選取與批次 Move／Export／Delete。
- 批次匯出（資料夾模式）。
- 可編輯 title prompt。
- 標題來源 tooltip、成本統計。
- 標題失敗的 per-task 退避（目前失敗只發生一次，不會形成風暴）。
- 附件／圖片感知的標題輸入。

---

## 8. 分階段實作與驗收

### P0：資料模型與顯示一致性（無 LLM）

1. `TaskRecord.title`＋`taskDisplayTitle`＋`setTaskTitle`。
2. `renameTask` 改寫 `title`、上限 120、保留 `prompt`。
3. `forkSession` 設定 fork 的 `title`。
4. 所有顯示面改走 `taskDisplayTitle`（host）／`taskTitle`（renderer）。

**驗收**：

- 舊資料（無 `title`）顯示與現在一致（fallback 到 `prompt`）。
- Rename 後原始 `prompt` 不變；fork 標題、`@conv:` 標籤、分頁同步更新。
- 不動 `createdAt` / `updatedAt`。

### P1：LLM 生成管線與設定

1. `sdk/src/impl/utility-text.ts`＋`generateUtilityText` 匯出。
2. `task-title.ts`（寬度／清洗／顯示）＋`title-generator.ts`（條件、輸入、模型、競態、log）。
3. `handlers-runs.ts` 成功後觸發；`broadcastEvent` 匯出。
4. Settings → General：toggle＋Title Model；`SaveSettingsPayload`／`getAppSettings`／`setTitleSettings`。
5. Renderer 處理 `task_title` 事件。

**驗收**：

- 新對話第一回合成功後，側欄與分頁在數秒內換成 LLM 標題（不重整）。
- 生成期間 Rename → 生成結果被丟棄，Rename 保留。
- 關閉 toggle → 完全不呼叫（log 無紀錄）。
- 無效 titleModel → 不寫入 `title`（顯示退回 heuristic），run 不受影響。
- `costMode: 'lite'` → 不生成。

### P2：既有／缺漏標題的一次性補齊（Settings）

1. `CHANNELS`＋`generateTaskTitle` handler＋dispatcher＋preload method。
2. `title-generator.ts` 增加 `scope: 'history'` 與 legacy／no-text materialize 分支。
3. Settings → General 條件式列＋App 的 `runTitleBackfill`（concurrency 2、Cancel、tally）。
4. 測試（§9.1／§9.3）。

**驗收**：

- 舊對話（多回合、無 `title`）按下後產生 LLM 標題；側欄即時更新。
- 舊版 Rename（`prompt` 與首則 user 文字不符）不被覆蓋，顯示維持原樣。
- 被中斷／生成失敗的對話出現在候選中，補齊後消失。
- 候選歸零 → 設定列消失；重新啟動不會再出現。
- Cancel 停止派發；剩下的仍是候選，可續跑。
- 失敗的 task 保留在候選，列不會假裝完成。

### P3：硬化與文件

- 補齊 §9 測試。
- README／維護指南補一條 ADR-42 摘要（決策、檔案、限制），並同步 CHANNELS 57 → 58。
- 以 2–3 個 provider（OpenAI-compatible、Anthropic、本機）手動驗證。

---

## 9. 測試計畫

### 9.1 Host（`packages/host-core/src/__tests__/task-title.test.ts`）

- `taskDisplayTitle`：`title` 優先、空白／缺省 fallback、首行／120 字元。
- `renameTask`：寫 `title`、不改 `prompt`、上限 120、不改 `updatedAt`。
- 生成條件：
  - `titleGenerationEnabled=false` → 不呼叫。
  - `task.title` 已存在 → 不呼叫。
  - user 訊息 ≠ 1 則 → 不呼叫（舊對話）。
  - `costMode='lite'` → 不呼叫。
  - 同一 task 生成中 → 第二次不呼叫。
- 競態：生成期間 `title` 被設定 → 結果丟棄。
- 失敗：`generate` 拋錯／回空 → **不寫入 `title`**（顯示退回 heuristic）、不留例外；不得把 heuristic 物化成 `title`（避免暫時性錯誤永久卡住候選收斂）。
- 模型解析：`titleModel` → `task.selection.model` → `activeModel`。
- `sanitizeGeneratedTitle`：長句、引號、`Title:` 前綴、拒絕語、markup、原樣回傳。
- `generateTaskTitle` 補齊路徑：
  - 多回合、無 `title` → 使用整段對話最後一則 assistant（`scope: 'history'`）。
  - `prompt !== firstUserText.trim().slice(0,300)` → materialize `taskDisplayTitle`，不呼叫模型。
  - 無可用文字 → materialize，不呼叫模型。
  - `title` 已存在 → `already-titled`，不呼叫模型。
  - task 不存在 → `missing`。
  - 生成失敗 → `title` 仍空白，回 `failed`。
  - 生成期間被 Rename → 丟棄結果（§4.8 快照守衛）。
  - 不 bump `updatedAt`。
  - 與自動路徑共用 in-flight set。

### 9.2 SDK（`sdk/src/impl/__tests__/utility-text.test.ts`）

- 呼叫 `promptAiSdk` 時 `maxRetries=0`、`chargeUser=false`、`maxOutputTokens` 正確。
- providerOptions 不含任何 reasoning key。
- `aborted` → 回空／拋出可辨識錯誤由 host fallback。
- 逾時訊號傳遞。

### 9.3 Renderer

- 新增 `desktop/test/task-title.test.ts`（或併入現有 utils 測試）：`taskTitle` 的 `title ?? prompt` fallback。
- `desktop/test/conversation-mentions.test.ts`：`title ?? prompt` 的標籤與 token 解析。
- `desktop/test/workspace-tabs.test.ts`：分頁標題使用顯示標題。
- Sidebar Rename optimistic update 寫 `title`（必要時新增元件測試）。
- `task_title` 事件 → `refreshProjects`（可以純函式／事件表測試覆蓋）。
- 候選推導：`projects` 中沒有 `title` 的 task 數；0 → 列不渲染；執行中的 task 不計入。
- `runTitleBackfill`：concurrency ≤2、Cancel 停止派發、tally 正確、失敗保留候選；`missing`（批次中刪除）記為 skipped，不計入 Failed；toggle 關閉後 runner 繼續、列保持可見。
- 列在全部 kept（legacy／no-text）後也消失。
- channel 契約：`CHANNELS` 包含 `generateTaskTitle`；preload method 存在；desktop／WS 都能 dispatch。

### 9.4 手動驗證矩陣

| 情境 | 預期 |
|---|---|
| 中文長需求（多行） | 產生短中文標題 |
| 英文短需求 | 產生英文標題 |
| `/init` | 產生描述性標題（不是 `/init`） |
| 純圖片訊息 | 以回答生成；無文字時 fallback |
| 生成中按 Rename | Rename 保留 |
| 生成中關閉 toggle | toggle 只影響新觸發；已 in-flight 的生成結果仍會寫入（測試鎖定） |
| 重啟 App | 標題持久化 |
| 升級後第一次開 Settings | 顯示候選數；按 Generate 後跑完消失 |
| 舊版 Rename 的對話 | 顯示名稱不變；不重新生成 |
| 第一個回合被中斷的對話 | 出現在候選；補齊後有標題 |
| 生成失敗的對話 | 留在候選；可重按 |
| 補齊途中關閉 App | 重開後剩下的仍是候選 |
| 補齊途中關閉 toggle | runner 繼續跑完；列在 runner 期間保持可見 |
| 被中斷後 Resume（新增 user 訊息）的對話 | 不自動生成；出現在候選，補齊後有標題 |
| Android | 行為一致（host-core 共享） |

---

## 10. 風險與回滾

| 風險 | 影響 | 對策 |
|---|---|---|
| 每個新對話多一次請求 | 少量成本 | 預設可用、可關閉；`lite` 跳過；輸入上限 2000 字元 |
| titleModel 指向別的 provider | 隱私 | 預設 Same as conversation；Settings hint 明示 |
| 推理模型吃光 output cap | 空標題 | 不送 reasoning keys；清洗失敗即 fallback |
| 模型輸出不聽話 | 壞標題 | 清洗＋寬度上限＋拒絕語過濾 |
| 生成覆蓋 Rename | 使用者意圖遺失 | 寫入前 `title` 重讀；單飛 set |
| Settings 存檔抹除新欄位 | 功能忽開忽關 | `SaveSettingsPayload` 每次回傳（ADR-27 教訓） |
| 補齊覆蓋舊 Rename | 使用者命名遺失 | legacy 守門：`prompt !== firstUserText.trim().slice(0,300)` → materialize 成 `title` 後跳過；不呼叫模型 |
| 候選數永遠不歸零 | 設定列一直存在 | legacy／無文字 task 也 materialize；只有真失敗會保留（可重試） |
| 補齊批次過大 | 成本與時間 | 使用者明確按下、顯示筆數、concurrency 2、可 Cancel、可續跑；不做自動背景掃描 |
| 第一回合使用 Send now steering／Resume 新增訊息 | 該對話不自動命名（user 訊息數 >1） | 自動路徑刻意跳過；由 §5.3 補齊 |
| 補齊途中 App 關閉 | 未完成 | 每筆獨立寫入；剩下的仍是候選，下次再按即可 |
| 上游 merge 衝突 | 維護成本 | 只新增 SDK／host-core 檔案；`start-run.ts` 僅匯出一個函式 |

**回滾**：

1. 立即：Settings 關閉 toggle。
2. 程式：revert 本次 commit；`title` 欄位留在 settings 中無害，renderer 回到讀 `prompt`。
3. 補齊只新增 `title`（不改 `prompt`、不動 `updatedAt`）；回滾後 renderer 回到讀 `prompt`，舊標題仍在。

---

## 11. 附錄

### A. 流程

```text
runPrompt
  ├─ getOrCreateSession(cwd, prompt.slice(0,300))   // prompt 不變，title 未設
  ├─ startRun(...)
  │    └─ finishRun(..., interrupted:false)
  └─ (成功) void maybeGenerateConversationTitle(taskId, emit)
        ├─ 檢查 enabled / title / user 訊息數＝1 / lite / in-flight
        ├─ 取第一則 user 文字（≤1200）＋最後一則 assistant 文字（≤800）
        ├─ 解析模型：titleModel → selection.model → activeModel
        ├─ generateUtilityText → promptAiSdk（一次性、無 tools、無 reasoning）
        ├─ sanitizeGeneratedTitle
        ├─ 快照比對：title 仍為空 → setTaskTitle
        └─ emit({ type:'task_title', taskId, title })
              └─ renderer refreshProjects() → Sidebar／分頁更新
```

### A2. 補齊流程

```text
Settings → Generate missing titles
  └─ renderer loop（concurrency 2、Cancel）
       ├─ AnyBuff:generateTaskTitle(taskId)
       │    ├─ title 已存在 → already-titled
       │    ├─ prompt ≠ firstUser.trim().slice(0,300) → materialize → legacy-rename
       │    ├─ 無可用文字 → materialize → no-text
       │    └─ runTitleGeneration（scope: history）→ setTaskTitle → task_title
       └─ tally（generated／kept／failed）→ 候選數歸零則列消失
```

### B. 與參考實作的差異（設計依據）

| 主題 | OmniChat | opencode | 本計畫 |
|---|---|---|---|
| 觸發 | 每個正常回合檢查，直到有標題 | `SessionTitle.generate`，可從歷史重生成 | 只在第一個成功回合 |
| 模型 | titleModel → assistant → global | selectTitle（含 primary fallback） | titleModel → 對話模型 → global |
| 推理 | 繼承 assistant thinking budget | — | **不送 reasoning keys** |
| 競態 | 無（Rename 可能被覆蓋） | `TitleChanged` 過期丟棄 | 快照＋`title` 重讀 |
| 成本 | 不進統計 | `source:'title'` 可歸帳 | 不進統計（使用者決策） |
| 長度 | prompt 要求 ≤10 字，輸出只 trim | 100 字元 | 清洗＋60 顯示寬度上限 |

### C. 詞彙

- **heuristic 標題**：`conversationTitleFromPrompt(prompt)`——首行、≤120 字元。
- **顯示標題**：`taskDisplayTitle(task)`——`title` 或 heuristic。
- **第一個成功回合**：`startRun` 回傳 `ok && !interrupted`，且 transcript 中只有一則有文字的 user 訊息。
- **缺漏標題補齊**：Settings → General 的明確動作，對所有沒有 `title` 的 task 逐筆生成；legacy Rename 與無文字 task 只 materialize，不呼叫模型。
