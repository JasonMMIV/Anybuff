# Browser Use 與 MCP Tool Schema 修復與效能優化實作計畫

> **版本**：v1.1（2026-12-06——整合實測 Review 修訂）  
> **狀態**：待實作  
> **目標**：  
> 1. **根治 MCP 工具參數 Schema 洗白 Bug（P0）**：移植上游 `CodebuffAI/freebuff`（`ba9141ce5`）修復，停止用 `lodash.cloneDeep` 破壞 Zod v4 實例、改將 MCP 原始 JSON Schema 原封不動透過 AI SDK `jsonSchema()` 傳給模型，同時修正 AnyBuff 自有 `toTokenCountInputSchema` 的 wrapper 解包，並確保單一壞 schema 絕不會把整個 run 炸掉（per-tool graceful degradation）。  
> 2. **新增 Schema 驅動的 MCP 參數寬容修復（P0）**：在 Zod 驗證前安全轉換開源推理模型偶發的型別外殼錯誤（數字／布林字串、nullable schema、JSON 字串化 array/object、`maximum` clamp、限深 nested 遞迴），並確保修復後的參數真正送往 MCP server。  
> 3. **新增 `browser-use` 桌面補丁 Patch #9（P1）**：在不改動上游 `agents/browser-use/browser-use.ts` 的前提下（嚴守 §1 上游可合併性＋ADR-19/20 縫合層補丁先例），透過 `scripts/generate-desktop-agents.ts` 釘選 `chrome-devtools-mcp@1.15.0`、顯式啟用 `--page-id-routing`、關閉 update check、啟用 JPEG 截圖縮圖與 `15m` 閒置自動關閉、開啟 `compactContext: true`、重寫對齊 v1.15.0 工具契約且低輪數紀律的 prompt（含「工具缺失即 fail-fast」與「target 遺失恢復」指引）。  
> 4. **補齊 MCP Client 健壯性（P1）**與**修正自適應推理強度 `low` 分級退路（P2）**：`listTools` 啟動失敗不永久快取並清理 dead client、抽出可測的純函式修正純文字 MCP resource 映射，並將 `browser-use` 納入 `selectAdaptiveReasoningEffort` 的 `low` 分級（且保證缺 `low` 時絕不反向 snap 成 `'high'`）。

---

## 0. 背景與根因摘要（給實作者的脈絡）

先前實測 AnyBuff 的 `browser-use` 出現「第 1 步必報 `pageId` 缺漏、後續連撞 16 次 `expected number, received string`、最終被迫透過 `run_terminal_command` 手寫 250 行 Node.js CDP Bridge」的嚴重低效問題，根因已於本機完整重現：

1. **`lodash.cloneDeep` 破壞 Zod v4 Schema**：
   - `packages/agent-runtime/src/mcp.ts` 將 MCP 原始 JSON Schema 預先轉成 Zod v4 實例。
   - `packages/agent-runtime/src/tools/prompts.ts` 的 `getToolSet()` 對每個工具呼叫 `cloneDeep(toolDefinition)`，但 Zod v4 把內部引擎存在**不可列舉的 `_zod` 屬性**（`{ enumerable: false, writable: false }`）上，`cloneDeep` 會漏拷貝 `_zod` 卻保留原型上的 `safeParse`。
   - 接著 `ensureJsonSchemaCompatible()` 執行 `z.toJSONSchema()` 拋出 `undefined is not an object (evaluating 'schema._zod.def')`，被 `catch` 靜默降級為 `z.object({}).passthrough()`（送給模型的 schema 變成 `{ "type": "object", "properties": {}, "additionalProperties": {} }`）。
   - 而執行期 `packages/agent-runtime/src/tools/tool-executor.ts` 又重叫 `getMCPToolData()` 拿到**未經 `cloneDeep` 破壞的嚴格 Zod Schema** 進行驗證，造成「模型看不見任何參數與型別，驗證器卻嚴格要求 `pageId: number`」的致命分裂。
2. **`browser-use` 代理仍為上游 2026-07-25 原貌**：
   - `agents/browser-use/browser-use.ts` 寫死 `npx -y chrome-devtools-mcp@latest`。實測 `chrome-devtools-mcp@1.15.0`（2026-12-02）預設開啟 `--pageIdRouting`（所有 page-scoped 工具含 `evaluate_script` 皆必填數字 `pageId`），且 `press_key` **沒有** `uid` 參數；舊 prompt 不但隻字未提 `pageId`、`new_page`、`includeSnapshot: true`，還錯誤示範 `{ "uid": "...", "key": "Enter" }`。
   - 截圖預設回傳未縮放原尺寸 `image/png`、無 `compactContext`、無閒置關閉，導致上下文膨脹且殘留前次分頁狀態。

---

## 1. 設計原則與明確排除項（Non-goals）

1. **嚴守上游可合併性（§1 非談判原則＋ADR-19/20 generator patch 先例）**：**禁止修改 `agents/browser-use/browser-use.ts`**。所有 `browser-use` 的 MCP args / env、`compactContext` 與 prompt 修改一律放進 `scripts/generate-desktop-agents.ts`（Patch #9），並重新產生 `packages/host-core/src/agents/bundled-agents.ts`。
2. **保留 `packages/agent-runtime/src/tools/prompts.ts` 既有匯出**：上游新版已刪除 `buildToolDescription`、`getToolsInstructions`、`fullToolList`、`getShortToolInstructions`，但 AnyBuff 既有測試與模組仍依賴它們（見 `packages/agent-runtime/src/__tests__/prompts-schema-handling.test.ts`），**不得刪除**。
3. **保留 `common/src/mcp/client.ts` 的 `disconnectMCPClient()`**：此為 AnyBuff 供 Settings → MCP Tools「Test」按鈕回收測試行程的自有函式，**不得刪除**。
4. **單一壞 MCP Schema 絕不可拖垮整個 run**：`ensureZodSchema` 與 `serveInputSchema` 的轉換與驗證皆須具備 `try/catch` 降級保護（退回 `z.object({}).passthrough()` 並記 warn），保留原有「單一壞工具不影響整輪對話」的隔離語意。
5. **不更換模型路由、不抑制原生推理（ADR-10 / ADR-26 / ADR-32）**：開源深度推理模型 API 單價具高度成本優勢，不寫死特定模型、不在預設狀態發送推理壓抑參數；`selectAdaptiveReasoningEffort` 僅於使用者明確開啟 `adaptiveReasoning: true` 時生效，且 `low` 層級缺 `low` 時絕不反向提升成 `'high'`。
6. **不變更 `anybuff.json` schema、不實作 `run_terminal_command` 的 `BACKGROUND` 模式、不更動 `desktop/src/renderer/` UI**（`SettingsModal.tsx` 的使用者手動範本不在本次範圍）。
7. **禁止使用 PowerShell `-replace` 批次改檔**（見 `AGENTS.md` 非談判原則 #1）。

---

## 2. 工作項一：MCP Tool Schema 保真、安全克隆與寬容修復（P0 核心）

> 對應上游 `CodebuffAI/freebuff` commit `ba9141ce5`（2026-09-28）與 `c98a4f971`（2026-11-05），並補上 AnyBuff 專屬的 total schema 降級保護、`toTokenCountInputSchema` 解包與純量／nested 寬容修復。

### 2.1 新增 `packages/agent-runtime/src/util/zod-safe-clone.ts`

```ts
import { cloneDeepWith } from 'lodash'

/**
 * lodash cloneDeep destroys zod v4 schema instances.
 *
 * zod v4 stores its engine on a non-enumerable `_zod` property, and lodash
 * only copies enumerable own properties. The clone therefore looks like a
 * schema (has safeParse/def/type) but has no `_zod` internals, and any zod
 * internal that touches `schema._zod.*` detonates with:
 *   "undefined is not an object (evaluating 'schema._zod.def')"
 *
 * This deep-clones plain data (descriptions, maps, arrays) exactly like
 * cloneDeep, but passes zod schema instances through by reference so their
 * internals survive.
 */
export function cloneDeepKeepingZod<T>(value: T): T {
  const cloned = cloneDeepWith(value, (node) => {
    if (isZodSchemaInstance(node)) {
      return node as T
    }
    return undefined
  })
  return cloned as T
}

function isZodSchemaInstance(node: unknown): boolean {
  if (typeof node !== 'object' || node === null) {
    return false
  }
  const candidate = node as { _zod?: unknown }
  return typeof candidate._zod === 'object' && candidate._zod !== null
}
```

### 2.2 新增 `packages/agent-runtime/src/tools/serve-input-schema.ts`

關鍵設計要點：
- **Total `ensureZodSchema`**：`zod-from-json-schema@0.4.2` 遇到壞 regex（例如 `pattern: '['`）或異常 JSON Schema 會直接 throw。若不在這裡捕捉，`getToolSet()`（位於 `loopAgentSteps` 主迴圈前）、`parseRawCustomToolCall()` 與 `fullToolList()` 都會把單一壞 schema 升級成整個 run 崩潰。因此 `ensureZodSchema` 必須 `try/catch`，失敗時透過 `opts?.logger?.warn ?? console.warn` 印出 `[anybuff-mcp]` 警告並退回 `z.object({}).passthrough()`。
- **Memoization**：以 `WeakMap<Record<string, unknown>, z.ZodType>` 快取相同 raw JSON Schema 物件的轉換結果，避免同一份 schema 在每個 step／每次 tool call 重複執行 `convertJsonSchemaToZod`。
- **原樣透傳給 LLM**：原始 JSON Schema 直接交給 AI SDK `jsonSchema(normalizedJsonSchema, { validate })`（不寫 dead code 的 `served.description ??= ...`），讓模型看到完整參數定義；`validate` callback 內亦加 `try/catch` 防止異常 schema 在 `safeParse` 期拋錯。

```ts
import { jsonSchema as wrapJsonSchema } from 'ai'
import z from 'zod/v4'
import { convertJsonSchemaToZod } from 'zod-from-json-schema'

import type { Logger } from '@codebuff/common/types/contracts/logger'

const jsonSchemaToZodCache = new WeakMap<Record<string, unknown>, z.ZodType>()

function warnSchemaIssue(
  opts: { logger?: Logger; name?: string } | undefined,
  message: string,
  error: unknown,
): void {
  const detail = error instanceof Error ? error.message : String(error)
  if (opts?.logger) {
    opts.logger.warn({ toolName: opts.name, error: detail }, message)
  } else {
    console.warn(`${message} (${detail})`)
  }
}

/**
 * Ensures the inputSchema is a Zod schema. If it's a JSON Schema object
 * (from MCP or serialized SDK custom tools), converts it to Zod.
 *
 * Total by design: third-party MCP servers can emit JSON Schemas that
 * zod-from-json-schema cannot compile (e.g. invalid regex `pattern: "["`).
 * Falling back to a permissive passthrough object prevents a single broken
 * tool schema from aborting the entire agent run.
 */
export function ensureZodSchema(
  schema: z.ZodType | Record<string, unknown>,
  opts?: { logger?: Logger; name?: string },
): z.ZodType {
  if (
    schema &&
    typeof (schema as { safeParse?: unknown }).safeParse === 'function'
  ) {
    return schema as z.ZodType
  }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return z.object({}).passthrough()
  }

  const raw = schema as Record<string, unknown>
  const cached = jsonSchemaToZodCache.get(raw)
  if (cached) return cached

  let compiled: z.ZodType
  try {
    compiled = convertJsonSchemaToZod(raw)
  } catch (error) {
    warnSchemaIssue(
      opts,
      `[anybuff-mcp] Failed to convert JSON Schema for "${opts?.name ?? 'unknown'}"; validation is permissive.`,
      error,
    )
    compiled = z.object({}).passthrough()
  }
  jsonSchemaToZodCache.set(raw, compiled)
  return compiled
}

export function ensureJsonSchemaCompatible(
  schema: z.ZodType,
  opts?: { logger?: Logger; name?: string },
): z.ZodType {
  try {
    z.toJSONSchema(schema, { io: 'input' })
    return schema
  } catch (error) {
    warnSchemaIssue(
      opts,
      `[anybuff-mcp] Failed to convert Zod inputSchema to JSON Schema for tool "${opts?.name ?? 'unknown'}"; falling back to empty passthrough object.`,
      error,
    )
    const fallback = z.object({}).passthrough()
    return schema.description ? fallback.describe(schema.description) : fallback
  }
}

/**
 * Prepares a custom/MCP tool's inputSchema for the AI SDK:
 * - Zod schemas (internal/TypeScript tools): validated via ensureJsonSchemaCompatible.
 * - Raw JSON Schema objects (MCP / serialized SDK custom tools): served VERBATIM
 *   via AI SDK's `jsonSchema()` so the model sees every declared property/type/required
 *   field without a lossy JSON Schema -> Zod -> JSON Schema round-trip.
 */
export function serveInputSchema(
  inputSchema: z.ZodType | Record<string, unknown>,
  opts?: { logger?: Logger; name?: string },
): z.ZodType | ReturnType<typeof wrapJsonSchema> {
  if (
    inputSchema &&
    typeof (inputSchema as { safeParse?: unknown }).safeParse === 'function'
  ) {
    return ensureJsonSchemaCompatible(inputSchema as z.ZodType, opts)
  }

  const rawJsonSchema =
    inputSchema && typeof inputSchema === 'object' && !Array.isArray(inputSchema)
      ? (inputSchema as Record<string, unknown>)
      : {}
  const normalizedJsonSchema: Record<string, unknown> =
    rawJsonSchema.type == null || rawJsonSchema.type === ''
      ? { ...rawJsonSchema, type: 'object' }
      : { ...rawJsonSchema }

  const validationSchema = ensureZodSchema(normalizedJsonSchema, opts)
  return wrapJsonSchema(
    normalizedJsonSchema as unknown as Parameters<typeof wrapJsonSchema>[0],
    {
      validate: (value: unknown) => {
        try {
          const result = validationSchema.safeParse(value)
          return result.success
            ? { success: true as const, value: result.data }
            : { success: false as const, error: result.error }
        } catch (error) {
          warnSchemaIssue(
            opts,
            `[anybuff-mcp] Runtime schema validation threw for "${opts?.name ?? 'unknown'}"; allowing payload through.`,
            error,
          )
          return { success: true as const, value }
        }
      },
    },
  )
}
```

> **隱性依賴說明（已實測驗證 `ai@7.0.77`）**：當模型送出如 `{ pageId: "1" }` 時，`serveInputSchema` 內部的 `validate` 會回傳失敗，AI SDK 的 `parseToolCall` 會先嘗試 `experimental_repairToolCall`（[llm.ts](file:///c:/Users/w2bn1/GitHub/Anybuff/sdk/src/impl/llm.ts#L640-L747) 原樣回傳 `toolCall`），再次 parse 失敗後由外層 `catch` 以 `{ type: 'tool-call', invalid: true, input: <parsed JSON> }` 透傳給 `processStreamWithTools` → `executeCustomToolCall` → `parseRawCustomToolCall`，再由下方的 `repairCustomToolInput` 完成修復與執行。此依賴將於 §6.1 以 `processStream` 整合測試鎖定，避免未來升級 AI SDK 時靜默失效。

### 2.3 修改 `packages/agent-runtime/src/mcp.ts` 與同步過期註解

1. **`packages/agent-runtime/src/mcp.ts`**：
   - 移除頂部 `import { convertJsonSchemaToZod } from 'zod-from-json-schema'`。
   - 修改 `getMCPToolData` 寫入 `writeTo` 的迴圈（原行 57–63）：
     ```ts
     for (const { name, description, inputSchema } of mcpData) {
       // Store the raw JSON Schema from the MCP server, NOT a pre-converted Zod
       // instance. Tool definitions must stay JSON-serializable, and consumers
       // serve the raw JSON Schema verbatim to the LLM while converting to Zod
       // only at validation time (serveInputSchema / ensureZodSchema).
       writeTo[mcpName + MCP_TOOL_SEPARATOR + name] = {
         inputSchema: (inputSchema ?? { type: 'object', properties: {} }) as Record<
           string,
           unknown
         >,
         endsAgentStep: true,
         description,
       }
     }
     ```
2. **同步更新過期註解**：
   - `common/src/util/file.ts` 行 45–47：將 `a Zod schema (from MCP tools)` 更新為 `a raw JSON Schema object (from MCP tools and serialized SDK custom tools) or a Zod schema (from in-process custom tools)`。

### 2.4 修改 `packages/agent-runtime/src/tools/prompts.ts`

1. 替換 import：
   - 移除 `import { cloneDeep } from 'lodash'` 與 `import { convertJsonSchemaToZod } from 'zod-from-json-schema'`。
   - 新增：
     ```ts
     import { cloneDeepKeepingZod } from '../util/zod-safe-clone'
     import {
       ensureJsonSchemaCompatible,
       ensureZodSchema,
       serveInputSchema,
     } from './serve-input-schema'
     ```
   - 加上 `export { ensureZodSchema }` 確保既有 import（`tool-executor.ts`、`prompts-schema-handling.test.ts`）零破壞。
   - 移除檔內重複定義的 `ensureZodSchema`（原行 26–38）與 `ensureJsonSchemaCompatible`（原行 40–48）。
2. 修改 `getToolSet()` 內的 custom/MCP 工具迴圈（原行 419–430），同時更新過期註解（並可選擇在 `getToolSet` 參數補 optional `logger?: Logger` 傳給 `serveInputSchema`，即使未傳也會走 `console.warn`）：
   ```ts
   const toolDefinitions = await additionalToolDefinitions()
   for (const [toolName, toolDefinition] of Object.entries(toolDefinitions)) {
     const clonedDef = cloneDeepKeepingZod(toolDefinition)
     // Custom/MCP tool inputSchema is typically a raw JSON Schema object (or a
     // Zod schema for in-process custom tools). Serve raw JSON Schema verbatim.
     const safeSchema = serveInputSchema(clonedDef.inputSchema, {
       name: toolName,
     })
     toolSet[toolName] = {
       ...clonedDef,
       inputSchema: safeSchema,
     } as (typeof toolSet)[string]
   }
   ```
3. **保留** `buildToolDescription`、`toolDescriptions`、`getToolsInstructions`、`fullToolList`、`getShortToolInstructions` 全數不刪。

### 2.5 修改 `packages/agent-runtime/src/run-agent-step.ts`

1. 新增 `import { cloneDeepKeepingZod } from './util/zod-safe-clone'`（若檔內無其他 `cloneDeep` 用法，移除未使用的 `cloneDeep` import）。
2. 修改 `additionalToolDefinitions()`（原行 250）：`cloneDeep(...)` → `cloneDeepKeepingZod(...)`。
3. **修改 `toTokenCountInputSchema()`（原行 204–237）解包 AI SDK `jsonSchema()` wrapper**：
   - **真實原因**：`toolsForTokenCount` 目前餵給本地 `countTokensJson(toolsForTokenCount)` 做上下文預算估算（不再打遠端 Anthropic `count_tokens` API）。若未解包 AI SDK `jsonSchema()` wrapper（`{ _type, jsonSchema, validate }`），本地 token 計數會把 wrapper 殼算進去，且讓結構偏離純 JSON Schema。
   - 在 `safeParse` 判斷與 plain object 判斷之間插入解包分支：
     ```ts
     if (
       typeof (inputSchema as { safeParse?: unknown }).safeParse === 'function'
     ) {
       try {
         jsonSchema = z.toJSONSchema(inputSchema as z.ZodType, {
           io: 'input',
         }) as Record<string, unknown>
       } catch {
         jsonSchema = { type: 'object', properties: {} }
       }
     } else if (
       typeof inputSchema === 'object' &&
       !Array.isArray(inputSchema) &&
       'jsonSchema' in inputSchema &&
       typeof (inputSchema as { jsonSchema?: unknown }).jsonSchema === 'object' &&
       (inputSchema as { jsonSchema?: unknown }).jsonSchema !== null &&
       !Array.isArray((inputSchema as { jsonSchema?: unknown }).jsonSchema)
     ) {
       // Unwrap AI SDK jsonSchema() wrapper produced by serveInputSchema() so
       // local token estimation measures the real JSON Schema, not wrapper fields.
       jsonSchema = {
         ...((inputSchema as { jsonSchema: Record<string, unknown> }).jsonSchema),
       }
     } else if (typeof inputSchema === 'object' && !Array.isArray(inputSchema)) {
       // Already a plain object (e.g. a pre-serialized JSON Schema) — copy it.
       jsonSchema = { ...(inputSchema as Record<string, unknown>) }
     } else {
       return undefined
     }
     ```
   - 保留後方 `delete jsonSchema['$schema']` 與 `type` 回填邏輯。

### 2.6 新增 `packages/agent-runtime/src/util/repair-custom-tool-input.ts` 並接入 `tool-executor.ts`

1. 建立 `packages/agent-runtime/src/util/repair-custom-tool-input.ts`：
   - 完整涵蓋：
     - 嚴格 schema 驅動（**絕不碰明確宣告 `type: 'string'` 的欄位**）。
     - 支援單一型別、nullable 陣列型別（如 `type: ['number', 'null']`）與 `anyOf` / `oneOf` 變體（前提是該欄位**不**接受 `string` 變體，避免把合法字串誤轉）。
     - 數字／整數字串轉 `number`（`"-1"`, `"1"`, `"3.5"`）；布林字串容許大小寫（`"true"`, `"True"`, `"false"`, `"False"`）。
     - `schema.maximum` clamp 僅於 schema 宣告數字／整數型別時生效。
     - JSON 字串化的 array/object（以 `[` 或 `{` 開頭）還原為結構物件。
     - **限深遞迴（`maxDepth = 3`）**支援 nested `object`（`properties`）與 `array`（`items`）。

   ```ts
   const MAX_REPAIR_DEPTH = 3

   function collectTypes(prop: Record<string, unknown>): Set<string> {
     const types = new Set<string>()
     const addType = (t: unknown) => {
       if (typeof t === 'string') types.add(t)
       else if (Array.isArray(t)) {
         for (const item of t) {
           if (typeof item === 'string') types.add(item)
         }
       }
     }
     addType(prop.type)
     for (const key of ['anyOf', 'oneOf'] as const) {
       const variants = prop[key]
       if (!Array.isArray(variants)) continue
       for (const variant of variants) {
         if (variant && typeof variant === 'object') {
           addType((variant as Record<string, unknown>).type)
         }
       }
     }
     return types
   }

   function findMaximum(prop: Record<string, unknown>): number | undefined {
     if (typeof prop.maximum === 'number') return prop.maximum
     for (const key of ['anyOf', 'oneOf'] as const) {
       const variants = prop[key]
       if (!Array.isArray(variants)) continue
       for (const variant of variants) {
         if (
           variant &&
           typeof variant === 'object' &&
           typeof (variant as Record<string, unknown>).maximum === 'number'
         ) {
           return (variant as Record<string, unknown>).maximum as number
         }
       }
     }
     return undefined
   }

   function repairValue(
     value: unknown,
     schema: unknown,
     depth: number,
   ): unknown {
     if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
       return value
     }
     const prop = schema as Record<string, unknown>
     const types = collectTypes(prop)
     const acceptsString = types.has('string')
     const wantsInteger = types.has('integer')
     const wantsNumber = types.has('number')
     const wantsBoolean = types.has('boolean')
     const wantsArray = types.has('array')
     const wantsObject = types.has('object')

     let current: unknown = value

     // 1. Scalar coercion only when schema does NOT also accept a plain string.
     if (typeof current === 'string' && !acceptsString) {
       const trimmed = current.trim()
       if (wantsInteger && /^-?\d+$/.test(trimmed)) {
         const parsed = Number(trimmed)
         if (Number.isSafeInteger(parsed)) current = parsed
       } else if (wantsNumber && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
         const parsed = Number(trimmed)
         if (Number.isFinite(parsed)) current = parsed
       } else if (wantsBoolean) {
         const lower = trimmed.toLowerCase()
         if (lower === 'true' || lower === 'false') {
           return lower === 'true'
         }
       }
     }

     // 2. Clamp numeric values above schema.maximum (only for numeric schemas).
     if (typeof current === 'number' && (wantsNumber || wantsInteger)) {
       const max = findMaximum(prop)
       if (max !== undefined && current > max) {
         return max
       }
       return current
     }

     // 3. Parse JSON-encoded arrays/objects when schema expects structure.
     if (typeof current === 'string') {
       const trimmed = current.trim()
       if (
         (wantsArray && trimmed.startsWith('[')) ||
         (wantsObject && trimmed.startsWith('{'))
       ) {
         try {
           const decoded: unknown = JSON.parse(trimmed)
           if (
             (wantsArray && Array.isArray(decoded)) ||
             (wantsObject &&
               decoded !== null &&
               typeof decoded === 'object' &&
               !Array.isArray(decoded))
           ) {
             current = decoded
           }
         } catch {
           // Leave invalid JSON untouched so Zod reports a clear validation error.
         }
       }
     }

     if (depth >= MAX_REPAIR_DEPTH) return current

     // 4. Bounded recursion into nested object properties and array items.
     if (
       Array.isArray(current) &&
       prop.items &&
       typeof prop.items === 'object' &&
       !Array.isArray(prop.items)
     ) {
       for (let i = 0; i < current.length; i++) {
         current[i] = repairValue(current[i], prop.items, depth + 1)
       }
     } else if (
       current !== null &&
       typeof current === 'object' &&
       !Array.isArray(current) &&
       prop.properties &&
       typeof prop.properties === 'object'
     ) {
       const record = current as Record<string, unknown>
       const childProps = prop.properties as Record<string, unknown>
       for (const [k, v] of Object.entries(record)) {
         if (k in childProps) {
           record[k] = repairValue(v, childProps[k], depth + 1)
         }
       }
     }

     return current
   }

   /**
    * Conservatively repairs custom/MCP tool parameters against their JSON Schema
    * when the value's intent is unambiguous and only its wire wrapper is wrong.
    */
   export function repairCustomToolInput(
     parameters: Record<string, unknown>,
     rawSchema: unknown,
   ): void {
     const properties = (rawSchema as { properties?: unknown } | null)?.properties
     if (!properties || typeof properties !== 'object') return

     const propMap = properties as Record<string, unknown>
     for (const [param, value] of Object.entries(parameters)) {
       if (!(param in propMap)) continue
       parameters[param] = repairValue(value, propMap[param], 0)
     }
   }
   ```
2. 修改 `packages/agent-runtime/src/tools/tool-executor.ts`：
   - 替換 `import { cloneDeep } from 'lodash'`（先確認檔內無其他 `cloneDeep` 用法）為 `import { cloneDeepKeepingZod } from '../util/zod-safe-clone'`，並新增 `import { repairCustomToolInput } from '../util/repair-custom-tool-input'`。
   - 在 `parseRawCustomToolCall()`（原行 619–646）：
     - 在 `const paramsSchema = ensureZodSchema(rawSchema, { name: toolName })` 之前呼叫 `repairCustomToolInput(processedParameters, rawSchema)`。
     - **關鍵修正（原行 638）**：將 `const input = JSON.parse(JSON.stringify(parsedInput.input))` 改為 `const input = JSON.parse(JSON.stringify(processedParameters))`，確保修復後的參數真正傳給 MCP server！
   - 在 `executeCustomToolCall()`（原行 678）：將 `writeTo: cloneDeep(fileContext.customToolDefinitions)` 改為 `writeTo: cloneDeepKeepingZod(fileContext.customToolDefinitions)`。

---

## 3. 工作項二：MCP Client 健壯性與可測試性補齊（P1）

修改 `common/src/mcp/client.ts`（**務必完整保留 `disconnectMCPClient()`，不可刪除**）：

1. **抽出純函式 `mapMCPContentToToolResultOutputs(content)` 並 export**（取代內嵌映射，對齊上游 `content-mapping.ts` 且不需 mock 整個 MCP SDK 即可單測）：
   ```ts
   export function mapMCPContentToToolResultOutputs(
     content: CallToolResult['content'],
   ): ToolResultOutput[] {
     return content.map((c: (typeof content)[number]) => {
       if (c.type === 'text') {
         return { type: 'json', value: c.text } satisfies ToolResultOutput
       }
       if (c.type === 'audio' || c.type === 'image') {
         return {
           type: 'media',
           data: c.data,
           mediaType: c.mimeType,
         } satisfies ToolResultOutput
       }
       if (c.type === 'resource') {
         if ('text' in c.resource) {
           return {
             type: 'json',
             value: c.resource.text as string,
           } satisfies ToolResultOutput
         }
         const mimeType = c.resource.mimeType ?? 'application/octet-stream'
         const blobData = getResourceData(c.resource)
         if (mimeType.startsWith('image/')) {
           return {
             type: 'media',
             data: blobData,
             mediaType: mimeType,
           } satisfies ToolResultOutput
         }
         return {
           type: 'json',
           value: `[Binary resource ${c.resource.uri}: ${mimeType}, ~${Math.round((blobData.length * 3) / 4)} bytes, not displayable]`,
         } satisfies ToolResultOutput
       }
       const fallbackValue =
         'uri' in c && typeof (c as { uri: unknown }).uri === 'string'
           ? (c as { uri: string }).uri
           : JSON.stringify(c)
       return { type: 'json', value: fallbackValue } satisfies ToolResultOutput
     })
   }
   ```
   - `callMCPTool` 直接改回傳 `mapMCPContentToToolResultOutputs(content)`。
2. **`listMCPTools()` 失敗不永久快取，且對「初次啟動即失敗的死 client」一併清理（不誤殺已成功運作中的並發 client）**：
   - 新增模組內追蹤集合 `const listedClients = new Set<string>()`（`disconnectMCPClient` 裡同步 `listedClients.delete(clientId)`）。
   - `listMCPTools` 實作：
     ```ts
     export function listMCPTools(
       clientId: string,
       ...args: Parameters<typeof Client.prototype.listTools>
     ): ReturnType<typeof Client.prototype.listTools> {
       const client = runningClients[clientId]
       if (!client) {
         throw new Error(`listTools: client not found with id: ${clientId}`)
       }
       if (!listToolsCache[clientId]) {
         const listing = client.listTools(...args)
         listToolsCache[clientId] = listing
         listing.then(
           () => {
             listedClients.add(clientId)
           },
           () => {
             if (listToolsCache[clientId] === listing) {
               delete listToolsCache[clientId]
             }
             // If this client has never succeeded at listTools (startup crash /
             // broken stdio pipe), evict it from runningClients and close it so
             // the next retry spawns a fresh server instead of retrying a corpse.
             if (!listedClients.has(clientId) && runningClients[clientId] === client) {
               delete runningClients[clientId]
               void client.close().catch(() => {})
             }
           },
         )
       }
       return listToolsCache[clientId]
     }
     ```
3. **新增輕量 `@internal` test seam**，供單測穩定驗證快取清除與死 client 回收：
   ```ts
   /** @internal Test-only hook for injecting a mock MCP client. */
   export function __setMCPClientForTest(
     clientId: string,
     client: Pick<Client, 'listTools' | 'callTool' | 'close'>,
   ): void {
     runningClients[clientId] = client as Client
     delete listToolsCache[clientId]
     listedClients.delete(clientId)
   }

   /** @internal Test-only hook for resetting module caches between tests. */
   export function __resetMCPClientStateForTest(): void {
     for (const key of Object.keys(runningClients)) delete runningClients[key]
     for (const key of Object.keys(listToolsCache)) delete listToolsCache[key]
     listedClients.clear()
   }
   ```

---

## 4. 工作項三：`browser-use` 桌面補丁 Patch #9（P1）

> **規則**：比照 Patch #8（`researcher-web`），**不動 `agents/browser-use/browser-use.ts`**，僅在 `scripts/generate-desktop-agents.ts` 新增 Patch #9 並重新生成 `packages/host-core/src/agents/bundled-agents.ts`。

### 4.1 調整 `scripts/generate-desktop-agents.ts`

1. 更新檔案頂部註解，補上 `9. Browser-use desktop alignment (browser-use)` 說明。
2. 新增常數（以下所有 CLI flags 與 env 變數均已實測驗證 `chrome-devtools-mcp@1.15.0` 支援且有效，註解**不寫死工具數量**）：
   ```ts
   const BROWSER_USE_IDS = new Set(['browser-use'])

   /**
    * Pinned chrome-devtools-mcp args for AnyBuff desktop (Patch #9):
    * - Pinned to 1.15.0 (no `@latest` drift).
    * - Explicit `--page-id-routing` (safe concurrent ADR-38 tabs; never rely on implicit default).
    * - Deterministic 1280x720 viewport + JPEG downscaled screenshots (lower vision token cost).
    * - `--idle-timeout 15m`: long enough for deep reasoning models thinking mid-task,
    *   while still reaping abandoned headless Chrome instances.
    * - Disables performance traces (`--no-category-performance`), heap snapshots
    *   (`--no-category-memory`), telemetry (`--no-usage-statistics`), and CrUX.
    */
   const ANYBUFF_BROWSER_USE_MCP_ARGS = [
     '-y',
     'chrome-devtools-mcp@1.15.0',
     '--headless',
     '--isolated',
     '--page-id-routing',
     '--viewport',
     '1280x720',
     '--screenshot-format',
     'jpeg',
     '--screenshot-quality',
     '75',
     '--screenshot-max-width',
     '1280',
     '--screenshot-max-height',
     '960',
     '--idle-timeout',
     '15m',
     '--no-category-performance',
     '--no-category-memory',
     '--no-usage-statistics',
     '--no-performance-crux',
   ]

   const ANYBUFF_BROWSER_USE_MCP_ENV = {
     CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1',
   }
   ```
   > **實測確認**：`chrome-devtools-mcp@1.15.0` 的 `check-for-updates.js` 確實檢查 `process.env['CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS']`，且 `@modelcontextprotocol/sdk` 的 `StdioClientTransport` 會以 `{ ...getDefaultEnvironment(), ...env }` 合併系統預設環境變數；`--no-category-performance` 移除 3 個 performance trace 工具、`--no-category-memory` 移除 `take_heapsnapshot`。

3. 撰寫對齊 `chrome-devtools-mcp@1.15.0` 的 `ANYBUFF_BROWSER_USE_SYSTEM_PROMPT` 與 `ANYBUFF_BROWSER_USE_INSTRUCTIONS`，**必含以下全部要點**：
   - **MCP 啟動失敗即 Fail-Fast（涵蓋工具消失與連續錯誤）**：
     - 若可用工具清單中**沒有任何 `chrome-devtools__*` 工具**，代表 MCP server 啟動失敗，必須立刻透過 `set_output` 回報 `overallStatus: "failure"` 並說明原因；**嚴禁**自行啟動 Chrome／Edge 或手寫 CDP／WebSocket 橋接腳本。
     - 若 `chrome-devtools` MCP 工具連續失敗 2 次（連線失敗或參數 schema 錯誤），同樣立即回報 `overallStatus: "failure"` 與精確錯誤訊息。
     - `run_terminal_command` 僅允許用於檢查或啟動目標 app／dev server，嚴禁用於啟動獨立瀏覽器或手寫 CDP 腳本。
   - **明確區分 `pageId` 規則與例外**：
     - `list_pages` 與 `new_page` **不需要** `pageId`。
     - 其餘所有 page-scoped 工具（`navigate_page`、`take_snapshot`、`take_screenshot`、`click`、`fill`、`fill_form`、`hover`、`press_key`、`evaluate_script`、`list_console_messages`、`list_network_requests`、`wait_for`、`close_page` 等）一律必填**數字型別 `pageId`**（如 `1`，絕不加引號）。
   - **首步隔離與並行安全（ADR-38）**：
     - 有起始 URL 時，優先直接呼叫 `new_page` 並傳入**唯一的 `isolatedContext` 名稱**（例如帶時間戳或隨機後綴，切勿寫死固定名稱），1 步取得乾淨隔離分頁與其 `pageId`。
     - 若未提供起始 URL，先呼叫 `list_pages` 確認是否已有目標分頁，否則立即回報無法開啟頁面。
     - **嚴禁導頁或關閉非本次任務建立的分頁**（避免干擾並行的其他任務分頁）。
   - **正確的 `press_key` 參數**：
     - `press_key` 接受 `{ "pageId": <number>, "key": "Enter" }`（支援 `"Control+w"` 等組合鍵與可選 `includeSnapshot: true`），**沒有 `uid` 參數**；如需聚焦特定元素請先 `click` 或 `fill`。
   - **壓縮輪數紀律**：
     - `click`、`fill`、`fill_form`、`hover`、`press_key` 皆支援 `"includeSnapshot": true`；互動後若需看最新 DOM 直接開啟，免去額外一輪 `take_snapshot`。
     - 多個唯讀 DOM 檢查合併為**單次** `evaluate_script`（純讀取時傳 `"waitForStableDom": false` 加速回傳；`function` 必須為箭頭函式或函式表達式並傳數字 `pageId`）。
     - 預設以 `take_snapshot` 與 `evaluate_script` 驗證；**僅在需要驗證視覺排版、顏色、樣式或圖片呈現時**才呼叫 `take_screenshot`。
     - 驗證步驟已明確通過且取得證據時，**禁止**為「再確認一次」而 reload 重跑整套流程。
   - **閒置／Target 遺失恢復**：
     - 若工具回報 page/target 不存在（例如深度思考過久觸發瀏覽器閒置關閉），先呼叫 `list_pages`；若清單為空則重新 `new_page` 續做未完成步驟，**不要重跑已確認通過的步驟**。
   - **收尾順序與完整結構化回報**：
     - **先擷取並記下 `finalUrl` 與 `finalPageTitle`**，再針對本次自行開啟的分頁呼叫 `close_page({ pageId })`（若回報最後一頁不可關閉則忽略）。
     - 透過 `set_output` 回報時，完整填寫 `overallStatus`、`summary`、`finalUrl`、`finalPageTitle`、`results`（逐項驗證結果）、`consoleErrors` 與 `lessons`（不要只填 `summary`）。

4. 實作 `applyBrowserUsePatch(def: AgentDefinition): AgentDefinition`（**不 mutate 原 `def.mcpServers` 參考**）：
   ```ts
   function applyBrowserUsePatch(def: AgentDefinition): AgentDefinition {
     const origMcp =
       def.mcpServers && typeof def.mcpServers === 'object'
         ? (def.mcpServers as Record<string, any>)
         : {}
     const origChrome = origMcp['chrome-devtools']
     const origArgs: string[] = Array.isArray(origChrome?.args) ? origChrome.args : []
     const origSystem = typeof def.systemPrompt === 'string' ? def.systemPrompt : ''

     const hasLatestArg = origArgs.some(
       (a) => typeof a === 'string' && a.includes('@latest'),
     )
     const hasExplicitPageIdRouting = origArgs.includes('--page-id-routing')
     const mentionsPageId = origSystem.includes('pageId')
     if (!origChrome || !hasLatestArg || hasExplicitPageIdRouting || mentionsPageId) {
       console.warn(
         `[patch #9] upstream browser-use drifted (hasChrome=${Boolean(origChrome)}, hasLatest=${hasLatestArg}, hasPageIdRouting=${hasExplicitPageIdRouting}, mentionsPageId=${mentionsPageId}) — review whether Patch #9 is still needed`,
       )
     }

     const nextChromeServer = origChrome
       ? {
           ...origChrome,
           args: [...ANYBUFF_BROWSER_USE_MCP_ARGS],
           env: {
             ...(origChrome.env && typeof origChrome.env === 'object'
               ? origChrome.env
               : {}),
             ...ANYBUFF_BROWSER_USE_MCP_ENV,
           },
         }
       : {
           command: 'npx',
           args: [...ANYBUFF_BROWSER_USE_MCP_ARGS],
           env: { ...ANYBUFF_BROWSER_USE_MCP_ENV },
         }

     return {
       ...def,
       compactContext: true,
       mcpServers: {
         ...origMcp,
         'chrome-devtools': nextChromeServer,
       },
       systemPrompt: ANYBUFF_BROWSER_USE_SYSTEM_PROMPT,
       instructionsPrompt: ANYBUFF_BROWSER_USE_INSTRUCTIONS,
     }
   }
   ```
5. 在 `applyDesktopPatch(id, def)` 末段（Patch #8 之後）掛入：
   ```ts
   if (BROWSER_USE_IDS.has(id)) {
     patched = applyBrowserUsePatch(patched)
   }
   ```
6. 執行 `bun scripts/generate-desktop-agents.ts` 更新 `packages/host-core/src/agents/bundled-agents.ts`。

---

## 5. 工作項四：自適應推理強度 opt-in 清單與 `low` 層級退路修正（P2）

修改 `sdk/src/impl/model-provider.ts` 行 207–217（`selectAdaptiveReasoningEffort`）：

1. 將 `browser-use` 加入 `low` regex。
2. **修正 `low` 層級的 fallback 陷阱**：原本當 `preferred` 不在 `efforts` 中時，會照 `['high', 'medium', 'low', 'minimal', 'none']` 一律往上 snap 到 `'high'`——若模型 ladder 為 `['medium', 'high']`（沒有 `'low'`），原本 `browser-use` 走 `else` 得 `'medium'`，改為 `preferred = 'low'` 後反而會被拉升成 `'high'`！
3. **精準修正（不動 `medium` / `high` 的既有行為，保留 `adaptive-reasoning.test.ts` 原單測全數通過）**：
   ```ts
   const preferred: AnybuffReasoningEffort =
     /thinker|debugger|reviewer|plan|base-deep|architect|integration-agent|performance-specialist|incident-coordinator|release-manager|docs-architect|evaluator/.test(
       id,
     )
       ? 'high'
       : /editor|test-writer|general-agent|base2|base$/.test(id)
         ? 'medium'
         : /file-picker|code-searcher|context-pruner|researcher|synthesizer|browser-use/.test(
               id,
             )
           ? 'low'
           : 'medium'
   const efforts = params.efforts
   if (!efforts?.length) return params.supported ? preferred : undefined
   if (efforts.includes(preferred)) return preferred
   // Low-tier agents must never snap UP to high/medium when the ladder lacks
   // 'low' — pick 'minimal' if offered, otherwise omit and let the provider use
   // its default (never snap to 'none', preserving ADR-10/ADR-32).
   if (preferred === 'low') {
     return efforts.includes('minimal') ? 'minimal' : undefined
   }
   const order: AnybuffReasoningEffort[] = ['high', 'medium', 'low', 'minimal', 'none']
   return order.find((effort) => efforts.includes(effort))
   ```

---

## 6. 測試與驗證計畫

### 6.1 新增／擴充自動化單元測試與整合測試

1. **`packages/agent-runtime/src/__tests__/prompts-schema-handling.test.ts`**：
   - `cloneDeepKeepingZod` 複製含 Zod v4 schema 的物件後，`z.toJSONSchema(cloned.inputSchema, { io: 'input' })` 不拋錯且保留屬性。
   - `getMCPToolData` + `getToolSet` 餵入 `chrome-devtools-mcp` 風格 JSON Schema（含 `pageId: number`, `uid: string`, `includeSnapshot: boolean`, `required: ['pageId', 'uid']`, `additionalProperties: false`）：
     - `asSchema(toolSet['chrome-devtools__click'].inputSchema).jsonSchema` 完整保留 `properties.pageId.type === 'number'`、`properties.includeSnapshot.type === 'boolean'`、`required: ['pageId', 'uid']`（**絕不退化成 `{ properties: {} }`**）。
   - `serveInputSchema` 收到無頂層 `type` 的 JSON Schema 時補上 `type: 'object'` 且不 mutate 原物件。
   - **Per-tool graceful degradation**：`serveInputSchema` / `ensureZodSchema` 收到 `convertJsonSchemaToZod` 會 throw 的壞 schema（`{ type: 'object', properties: { a: { type: 'string', pattern: '[' } } }`）時**不拋錯**、仍原樣服務原始 JSON Schema，且同一個 MCP server 的其他合法工具完全不受影響。
2. **`packages/agent-runtime/src/__tests__/to-token-count-input-schema.test.ts`**：
   - 傳入 `ai.jsonSchema({ type: 'object', properties: { pageId: { type: 'number' } }, required: ['pageId'] })` 時，正確解包出原始 JSON Schema，不含 `_type`、`validate`、`jsonSchema` 鍵。
   - 傳入缺 `type` 的 `ai.jsonSchema({ properties: { x: { type: 'string' } } })` 時，解包並補回 `type: 'object'`。
3. **新增 `packages/agent-runtime/src/__tests__/repair-custom-tool-input.test.ts`**：
   - `parseRawCustomToolCall` 搭配 raw JSON Schema：
     - `{ pageId: "1" }`（`type: 'number'`）→ 驗證通過且 `input.pageId === 1`。
     - `{ pageId: "2" }`（nullable `type: ['number', 'null']` 或 `anyOf: [{ type: 'number' }, { type: 'null' }]`）→ `input.pageId === 2`。
     - `{ timeout: "5000" }`（`type: 'integer', maximum: 30000`）→ `5000`；`{ timeout: 999999 }` → clamp 為 `30000`。
     - `{ includeSnapshot: "True" }` / `{ includeSnapshot: "false" }`（`type: 'boolean'`）→ `true` / `false`。
     - `{ args: '["1_11"]' }`（`type: 'array'`）→ `['1_11']`。
     - Nested 物件／陣列欄位（depth ≤ 3）：`{ items: [{ count: "3" }] }` → `[{ count: 3 }]`。
     - `{ uid: "1" }`（`type: 'string'`，即使 schema 帶有 `maximum` 等異常屬性）→ **維持字串 `"1"` 不被誤轉或 clamp**。
     - `{ pageId: "not-a-number" }` → 不轉換，維持 Zod 驗證失敗。
4. **`packages/agent-runtime/src/__tests__/tool-validation-error.test.ts`（`processStream` 整合測試）**：
   - 沿用既有 `processStream` harness：註冊一個帶 raw JSON Schema（`pageId: { type: 'number' }` required）的 MCP／custom tool，在 mock stream 注入 `{ pageId: "1" }` 的 tool-call chunk，斷言：
     - `onResponseChunk` 收到的 `tool_call` 事件其 `input` 為 `{ pageId: 1 }`；
     - `requestToolCall` 實際收到的 `input` 為 `{ pageId: 1 }`（鎖定從 stream → `executeCustomToolCall` → `parseRawCustomToolCall` 的完整修復鏈路）。
5. **新增 `common/src/mcp/__tests__/client.test.ts`**：
   - 測試 `mapMCPContentToToolResultOutputs`：`text` → `json`、`image/png` → `media`、text `resource` → `json`（非 `media`）、binary non-image `resource` → `[Binary resource ...]` 摘要、`image/*` binary `resource` → `media`。
   - 透過 `__setMCPClientForTest` / `__resetMCPClientStateForTest` 測試 `listMCPTools`：
     - 首次 reject 後同時清除 `listToolsCache` 與 dead `runningClients` 並呼叫 `client.close()`；
     - 重新注入新 client 後可再次成功 `listMCPTools`；
     - 已成功過一次 `listTools` 的 client 不會在異常時被誤清。
6. **`packages/host-core/src/__tests__/bundled-agents.test.ts`**：
   - 新增 `describe('bundledAgents["browser-use"] (Patch #9)', ...)` 鎖定：
     - `mcpServers['chrome-devtools'].args` 包含 `'chrome-devtools-mcp@1.15.0'`、`'--page-id-routing'`、`'--screenshot-format'`、`'jpeg'`、`'--idle-timeout'`、`'15m'`、`'--no-category-performance'`、`'--no-category-memory'`、`'--no-usage-statistics'`、`'--no-performance-crux'`，且**不含** `'@latest'`；
     - `mcpServers['chrome-devtools'].env?.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS === '1'`；
     - `compactContext === true`；
     - `systemPrompt` 包含 `'pageId'`、`'new_page'`、`'includeSnapshot'`、`'isolatedContext'`，且**不包含精確舊範例** `'"uid": "...", "key": "Enter"'`；
     - `instructionsPrompt` 包含「工具清單缺少 `chrome-devtools__*` 時立即回報 failure、禁止自起 Chrome／手寫 CDP bridge」與 target 遺失恢復指引。
7. **`sdk/src/impl/__tests__/adaptive-reasoning.test.ts`**：
   - `selectAdaptiveReasoningEffort({ agentId: 'browser-use', supported: true, efforts: ['low', 'medium', 'high'] })` → `'low'`；
   - `selectAdaptiveReasoningEffort({ agentId: 'browser-use', supported: true, efforts: ['medium', 'high'] })` → `undefined`（**鎖定絕不反向 snap 到 `'high'`**）；
   - `selectAdaptiveReasoningEffort({ agentId: 'browser-use', supported: true, efforts: ['minimal', 'medium', 'high'] })` → `'minimal'`。

### 6.2 必跑建置與驗證指令（依序執行，不可跳步）

> 依 `AGENTS.md` 規定，動到 `common` / `packages/agent-runtime` / `sdk` / `packages/host-core` 後，必須重編 `build:sdk` 與 `build:host-core`；同時須補齊 `common` 與 `packages/agent-runtime` 各自的 `typecheck`（`typecheck:host-core` 涵蓋不到 `agent-runtime` 的測試檔）。

```powershell
# 1. 重新生成 bundled-agents.ts
bun scripts/generate-desktop-agents.ts

# 2. 建置 SDK 與 host-core（順序不可顛倒）
bun run build:sdk
bun run build:host-core

# 3. 完整型別檢查
bun --cwd common run typecheck
bun --cwd packages/agent-runtime run typecheck
bun run typecheck:host-core
bun --cwd desktop run typecheck

# 4. 單元與整合測試（Windows PowerShell 安全寫法，避免 package.json 內的 POSIX `find` 撞到 Windows FIND.EXE）
$runtimeTests = Get-ChildItem -Path packages/agent-runtime/src -Recurse -Filter "*.test.ts" |
  Where-Object { $_.Name -notlike "*.integration.test.ts" } |
  Select-Object -ExpandProperty FullName
bun test @runtimeTests

bun test common/src/mcp/__tests__/client.test.ts
bun run test:host-core
cd sdk; bun test src/impl/__tests__ src/__tests__/followups-policy.test.ts
```

**預期結果**：全部建置、typecheck 與測試皆 `0 fail`、`exit code 0`。

### 6.3 實機端對端冒煙驗證（選配但強烈建議）

使用**真正的 Electron App**（`bun run dev`，不可只開沒有 host-core 的 `preview:web` 罐頭模式）於 AnyBuff 內以開源推理模型發起一次 `browser-use` 任務。被測目標頁可使用 `https://example.com`，或先跑 `bun --cwd desktop run build:web` 再起 `bun --cwd desktop run preview:web`（`http://localhost:5199/`）作為被測網頁：
- **通過標準**：
  1. 第 1 步即正確呼叫 `new_page`（帶唯一 `isolatedContext`），**0 次** `Invalid parameters for chrome-devtools__*` 錯誤；
  2. 操作後善用 `includeSnapshot: true` 或合併 `evaluate_script`，總工具步數控制在 **3–6 步內**；
  3. 全程**不觸發**任何 `run_terminal_command` 自起 Chrome／手寫 CDP bridge；
  4. 收尾先記下 `finalUrl` / `finalPageTitle`，再正確呼叫 `close_page` 與 `set_output`（含完整 `results` / `consoleErrors` / `lessons`）。

---

## 7. 常見陷阱與收尾提醒（給實作模型的防踩雷清單）

1. **別刪除 `prompts.ts` 的舊匯出**：不要照抄上游最新 `prompts.ts` 整檔覆蓋，否則會刪掉 AnyBuff 單測仍在使用的 `buildToolDescription`／`fullToolList`／`getToolsInstructions`。
2. **別改動 `agents/browser-use/browser-use.ts`**：任何對 `browser-use` 的修改都必須透過 `scripts/generate-desktop-agents.ts` 的 Patch #9 注入，且必須建立新的 `mcpServers` 物件避免 mutate 原 `def`。
3. **別漏掉 `ensureZodSchema` 的 `try/catch`**：單一壞 MCP schema（如無效 regex）只能讓該工具退化為 permissive 驗證，絕不可拋錯中斷整個 run。
4. **別漏掉 `toTokenCountInputSchema` 的 `jsonSchema()` wrapper 解包**：這是 AnyBuff 本地特有函式，確保本地 `countTokensJson` 估算的是真實 JSON Schema 而非 AI SDK wrapper 殼。
5. **別讓 `parseRawCustomToolCall` 送出未修復的 `parsedInput.input`**：行 638 務必改為序列化修復後的 `processedParameters`。
6. **別刪掉 `common/src/mcp/client.ts` 的 `disconnectMCPClient()`**，並在其中同步清理 `listedClients`。
7. **別破壞 `selectAdaptiveReasoningEffort` 對 `medium`/`high` 的既有 snap 行為**：只為 `preferred === 'low'` 加上「缺 `low` 時最多找 `minimal`，否則回 `undefined`，絕不往上 snap 到 `'high'`」。
8. **收尾文檔同步建議**：所有測試通過後，如要同步 `AnyBuff 專案全貌與維護者指南.md`，建議將架構決策「ADR-40：MCP Tool Schema 原樣透傳與 Zod 安全克隆（對齊上游 `ba9141ce5`）」與「§5 維護帳本：`browser-use` Patch #9（`chrome-devtools-mcp@1.15.0`）」分開記錄，維持 ADR 單一主題慣例。
