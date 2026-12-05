# 多分頁體驗優化：Pristine 草稿就地接管與極簡零分頁主頁實作計畫

> **狀態**：待實作（方案拍板：2026-12-06）  
> **目標**：
> 1. 解決啟動或空閒時殘留多餘「新對話（`New Task`）」分頁的問題（**Pristine Draft 就地接管**）。
> 2. 解決關閉最後一個分頁時原地重生 `New Task` 分頁的反直覺行為（**方案 A-lite：複用既有 Welcome 畫面作為極簡零分頁主頁**）。
> 3. 一併修復 `cwd` 回到 `null` 時頂欄殘留專案名稱／branch，以及移除最後一個專案時 `createDraftTab(null)` 產生無專案空分頁的既有 bug。

---

## 1. 設計原則與明確排除項（Non-goals）

1. **主頁極簡、不重複側邊欄項目**：零分頁主頁複用既有的 `.welcome`（Logo + `Anybuff` + 標語），**不新增**「New Task 按鈕」或「最近對話卡片」（這些入口已在左側邊欄常駐，不為了湊畫面而重複）。
2. **啟動維持「進新對話」**：有已紀錄專案（`state.cwd !== null`）時，啟動仍透過 `tabsBootstrappedRef` 建立 1 個 Pristine 草稿分頁（保留打開即打字的零點擊體驗；改點歷史對話或切換專案時會自動就地接管，不留殘頁）。無任何專案時維持 0 分頁進入完整 Welcome。
3. **不關閉 APP、不傷及 ADR-38 背景任務**：關閉最後一個分頁進入 0 分頁主頁；在 0 分頁主頁按 `Ctrl/Cmd+W` 為 no-op（不呼叫 `windowClose()`，避免 Windows 下 `window-all-closed` → `app.quit()` 誤殺背景執行中的 task）。
4. **保護既有草稿與顯式多開意圖**：只要草稿已有輸入文字、附件、`!command` 輸出、`/interview` 狀態或排隊訊息（Dirty Draft），絕不就地覆蓋；點擊標題列 `+` 或按 `Ctrl/Cmd+T` 屬於明確要求新開分頁，仍照常新增。
5. **Android WebView 零行為變更**：`isAndroidShell` 沒有標題列、維持單一隱式 `MOBILE_TAB_ID` 分頁；所有零分頁主頁與多頁籤就地接管規則僅套用於桌面端（`!isAndroidShell`），僅共用 `onRemoveProject` 刪光最後一個專案時的無專案清理。
6. **不更動 Host / SDK / 設定檔 schema**：純 `desktop/src/renderer/` 層改動與對應單元測試，不觸及 `packages/host-core`、`sdk/` 或 `anybuff.json`；進入 0 分頁主頁時**不得**呼叫 `window.AnyBuff.saveCwd(null)`，確保重啟 APP 仍記得上次專案。
7. **不破壞 `composerDraftKey` 既有契約**：維持 `desktop/src/renderer/src/utils/composer-draft.ts` 的 `composerDraftKey` 與 `desktop/test/composer-draft.test.ts` 既有行為，改於 `App.tsx` 的 draft-sync effect 在 0 分頁主頁時早退處理。

---

## 2. 核心狀態模型（Model X：`cwd` 與 `lastProjectPath` 分離）

### 2.1 職責分離

目前 `App.tsx` 把 `cwd` 同時當作「目前檢視的專案」與「預設開新分頁的專案（`+` / `Ctrl+T` / `New Task`）」。進入 0 分頁主頁後若將 `cwd` 設為 `null` 以切回 Welcome 視圖，未分離的話會同時鎖死標題列 `+`、`Ctrl+T` 與側邊欄 `New Task`。因此將兩者明確拆開：

- **`cwd`（單一語意）**：代表「目前作用中分頁所屬的專案路徑」。進入 0 分頁主頁（無作用中分頁）或無任何專案時，`cwd` 一律為 `null`。
- **`lastProjectPath`（預設專案記憶）**：記住使用者最近一次開啟或切換到的有效專案路徑，作為 0 分頁主頁中「標題列 `+` / `Ctrl+T` / 側邊欄頂部 `New Task` / Settings 專案上下文」的預設專案。

### 2.2 新增狀態與衍生值（`desktop/src/renderer/src/App.tsx`）

1. **新增 state 與同步 ref**：
   ```ts
   const [lastProjectPath, setLastProjectPath] = useState<string | null>(null)
   const lastProjectPathRef = useRef<string | null>(null)
   lastProjectPathRef.current = lastProjectPath
   ```
   - Render 期衍生：`const defaultProjectPath = lastProjectPath ?? projects[0]?.path ?? null`
   - Callback 期即時讀取：`cwdRef.current ?? lastProjectPathRef.current ?? projectsRef.current[0]?.path ?? null`

2. **`lastProjectPath` 更新時機**：
   - `loadInitialState`：取得 `state` 後，`if (state.cwd) { setLastProjectPath(state.cwd); lastProjectPathRef.current = state.cwd }`。
   - `isPreview` 初始化：補上 `setLastProjectPath('~/demo-project')`。
   - `onOpenProject(path)`：切換專案時同步更新 `setLastProjectPath(path); lastProjectPathRef.current = path`。
   - `applyOpenedFolder(path)`：開啟資料夾時同步更新 `setLastProjectPath(path); lastProjectPathRef.current = path`。
   - `onRemoveProject(project)`：若 `lastProjectPathRef.current === project.path`，改為剩餘的第一個專案 `projectsRef.current.find((p) => p.path !== project.path)?.path ?? null`（無剩餘專案則為 `null`）。

3. **新增 `queuedMessagesRef` 同步鏡像**：
   - `App.tsx` 目前僅有 `queuedMessages` state（約行 566）而無 ref。為讓穩定 callbacks（`openTaskInTab`、`newTab`、`applyOpenedFolder`）能即時判斷草稿是否有排隊訊息，須補上：
     ```ts
     const queuedMessagesRef = useRef(queuedMessages)
     queuedMessagesRef.current = queuedMessages
     ```

4. **新增 `enterZeroTabHome()` 共享轉換函式（`App.tsx`）**：
   供 `closeWorkspaceTab`（關閉最後一個分頁）與 `onRemoveProject`（移除後無任何存活分頁）共用，避免兩處狀態清理分歧：
   ```ts
   const enterZeroTabHome = useCallback(() => {
     // 1. 取消仍在飛行的 async snapshot / project lookup
     viewLoadSeqRef.current += 1
     // 2. 清空作用中分頁
     setActiveTabId(null)
     activeTabIdRef.current = null
     // 3. 阻止 draft-sync effect 在無分頁時把舊文字寫回 Map，並清乾淨 live composer 狀態
     draftKeyRef.current = ''
     pendingComposerRestoreRef.current = null
     setPrompt('')
     setAttachments([])
     attachmentsRef.current = []
     setInterviewArmed(false)
     interviewArmedRef.current = false
     pendingBashRef.current = []
     // 4. 清空目前檢視的 cwd 與畫面暫態（禁止呼叫 window.AnyBuff.saveCwd）
     setCwd(null)
     cwdRef.current = null
     setPreviewFile(null)
     setFileMenu(null)
     setProjectMenuOpen(false)
     setNotice(null)
     newTask()
   }, [newTask])
   ```
   - **重要不變式**：`enterZeroTabHome` **不得**呼叫 `window.AnyBuff.saveCwd(...)`，主行程持久化的最後開啟專案保持不變，確保重啟 APP 時 `loadInitialState` 仍會帶出上次的專案。

---

## 3. 變更一：純函式層（`desktop/src/renderer/src/utils/workspace-tabs.ts`）

在 `workspace-tabs.ts` 新增三個純函式，讓 Pristine 判斷、就地替換與多頁移除的鄰居挑選都能脫離 DOM 獨立單元測試。

### 3.1 `DraftCleanliness` 與 `isPristineDraftTab`

```ts
export interface DraftCleanliness {
  textEmpty: boolean
  sessionEmpty: boolean
  queueEmpty: boolean
}

/**
 * Only an unsent draft (`taskId === null`) with no typed text, no composer
 * extras (attachments / interview / !command output), and no queued messages
 * may be replaced in place without losing user work.
 */
export function isPristineDraftTab(
  tab: WorkspaceTab | null | undefined,
  state: DraftCleanliness
): boolean {
  return Boolean(
    tab &&
      tab.taskId === null &&
      state.textEmpty &&
      state.sessionEmpty &&
      state.queueEmpty
  )
}
```

- **關於 `tab.selection`（mode / model / reasoningEffort）**：僅切換模式或模型、未輸入任何文字或附件的空草稿仍視為 Pristine。打開歷史對話時，會由該歷史對話自身持久化的 `task.selection` 接管；若以 Pristine 狀態切換到另一個專案，既有的 `retargetDraftTab` 會保留 `tab.selection`。

### 3.2 `replaceDraftTabWithTask`

```ts
/**
 * Replace an active pristine draft tab with a host conversation in place,
 * preserving the tab id and its strip slot (consistent with `bindTabToTask`,
 * avoiding DOM remount flicker while transitioning `activeViewTaskId`).
 * Returns null if `tabId` is missing, `next.taskId` is empty, or the target
 * is already a task tab.
 */
export function replaceDraftTabWithTask(
  tabs: readonly WorkspaceTab[],
  tabId: string | null,
  next: Pick<WorkspaceTab, 'taskId' | 'projectPath' | 'title' | 'selection'>
): WorkspaceTab[] | null {
  if (!tabId || !next.taskId) return null
  const target = tabs.find((item) => item.id === tabId)
  if (!target || target.taskId !== null) return null
  return tabs.map((item) =>
    item.id === tabId
      ? {
          ...item,
          taskId: next.taskId,
          projectPath: next.projectPath,
          title: next.title,
          selection: next.selection,
        }
      : item
  )
}
```

### 3.3 `neighborTabAfterRemoval`

修復既有的 `onRemoveProject` 隱患：當一個專案同時開著 2 個以上分頁時，原本呼叫 `neighborTabAfterClose(tabsBefore, activeId)` 只排除了 `activeId` 本身，可能選到**同一個待刪專案**的另一個鄰居分頁。新增支援一次排除整組 `removedIds` 的函式：

```ts
/**
 * Pick the nearest surviving neighbour when one or more tabs are removed at
 * once (e.g. removing a project with multiple open tabs). Prefers the next
 * surviving tab to the right of `activeId`, then falls back leftwards.
 */
export function neighborTabAfterRemoval(
  tabs: readonly WorkspaceTab[],
  activeId: string | null,
  removedIds: ReadonlySet<string>
): WorkspaceTab | null {
  if (!activeId) return tabs.find((tab) => !removedIds.has(tab.id)) ?? null
  const idx = tabs.findIndex((tab) => tab.id === activeId)
  if (idx < 0) return tabs.find((tab) => !removedIds.has(tab.id)) ?? null
  for (let i = idx + 1; i < tabs.length; i++) {
    if (!removedIds.has(tabs[i].id)) return tabs[i]
  }
  for (let i = idx - 1; i >= 0; i--) {
    if (!removedIds.has(tabs[i].id)) return tabs[i]
  }
  return null
}
```

---

## 4. 變更二：Pristine 草稿就地接管（`desktop/src/renderer/src/App.tsx`）

### 4.1 新增 `isActiveTabPristine()` helper（⚠️ 必須檢查即時 live 狀態）

```ts
const isActiveTabPristine = useCallback((): boolean => {
  if (isAndroidShell) return false
  const tab = workspaceTabsRef.current.find((t) => t.id === activeTabIdRef.current)
  if (!tab || tab.taskId !== null) return false
  const liveText = composerRef.current?.snapshot()?.text ?? promptRef.current
  const textEmpty = isComposerTextEmpty(liveText)
  const sessionEmpty = isComposerSessionEmpty({
    attachments: attachmentsRef.current,
    interviewArmed: interviewArmedRef.current,
    bashResults: pendingBashRef.current,
  })
  const queueEmpty = !queuedMessagesRef.current.some(
    (m) => m.taskId == null && m.tabId === tab.id
  )
  return isPristineDraftTab(tab, { textEmpty, sessionEmpty, queueEmpty })
}, [isAndroidShell])
```

> **關鍵原因**：`composerSessionsRef` 只有在切離分頁時才由 draft-sync effect 寫入（`App.tsx:3121-3127`）；若使用者在當前分頁剛加上附件、啟動 `/interview` 或執行 `!command`，直接讀取 `composerSessionsRef` 會拿到空的舊值而誤判為 Pristine！必須讀取 `composerRef.current?.snapshot()?.text ?? promptRef.current`、`attachmentsRef.current`、`interviewArmedRef.current`、`pendingBashRef.current` 與 `queuedMessagesRef.current`。

### 4.2 完整互動規則矩陣（16 種情境）

| # | 觸發來源 | 目前狀態 | 預期行為 |
| :--- | :--- | :--- | :--- |
| 1 | 側邊欄歷史對話 / 搜尋結果訊息跳轉（`openTaskInTab`） | 目標 task 已開分頁 | 切到該既有分頁並 `onOpenTask` |
| 2 | 側邊欄歷史對話 / 搜尋結果訊息跳轉 | 目標 task 未開，目前為 **Pristine Draft** | 呼叫 `discardTabDraft(activeTab)` 清掉空草稿桶 → `replaceDraftTabWithTask` 就地替換（同步更新 `workspaceTabsRef.current` 與 `setWorkspaceTabs`）→ `await onOpenTask` |
| 3 | 側邊欄歷史對話 / 搜尋結果訊息跳轉 | 目標 task 未開，目前為 **Dirty Draft** 或 **Task Tab** | Append 新分頁並設為 active → `await onOpenTask`（保護草稿／原對話） |
| 4 | 側邊欄歷史對話 / 搜尋結果訊息跳轉 | **0 分頁主頁** | Append 第 1 個 task 分頁並設為 active → `await onOpenTask`（同時補齊 `cwd` 與 `lastProjectPath`） |
| 5 | 側邊欄某專案 `+`（`Sidebar` `onNewTask(p.path)`） | 目前為 **Pristine Draft**（同專案） | 不開新分頁；若 `cwdRef.current !== path` 補叫 `void onOpenProject(path)`，並 `setFocusSignal((n) => n + 1)` 聚焦輸入框 |
| 6 | 側邊欄某專案 `+`（`Sidebar` `onNewTask(p.path)`） | 目前為 **Pristine Draft**（不同專案） | `retargetActiveDraftTab(path)` + `clearActiveComposerExtras()` + `newTask()` + `void onOpenProject(path)` + `setFocusSignal((n) => n + 1)` |
| 7 | 側邊欄某專案 `+`（`Sidebar` `onNewTask(p.path)`） | **Dirty Draft**、**Task Tab** 或 **0 分頁主頁** | `createDraftTab(path)` + `newTask()` + 若 `path !== cwdRef.current` 呼叫 `void onOpenProject(path)` |
| 8 | 側邊欄頂部 `New Task`（`Sidebar` `onNewTask()`） | 目前為 **Pristine Draft**（任意專案） | 不開新分頁；保持目前專案與分頁，僅 `setFocusSignal((n) => n + 1)` 聚焦輸入框 |
| 9 | 側邊欄頂部 `New Task`（`Sidebar` `onNewTask()`） | **Dirty Draft**、**Task Tab** 或 **0 分頁主頁** | 以 `defaultProjectPath`（`cwdRef.current ?? lastProjectPathRef.current ?? projectsRef.current[0]?.path ?? null`）呼叫 `createDraftTab(path)` + `newTask()` + 必要時 `void onOpenProject(path)` |
| 10 | 側邊欄「新增專案（`Projects` 旁 `+`）」／Welcome「Select a Project Folder」（`selectFolder()` → `applyOpenedFolder`） | 目前為 **Pristine Draft** | 直接就地 `retargetActiveDraftTab(path)` + `clearActiveComposerExtras()`，不殘留原本的空白分頁 |
| 11 | 側邊欄「新增專案」／Welcome「Select a Project Folder」 | **Dirty Draft**、**Task Tab** 或 **0 分頁主頁** | 維持既有 `findDraftTab` 重用或 `createDraftTab(path)` |
| 12 | 頂欄專案下拉選單「Add Project…」 | 任意允許切換狀態 | `selectFolder({ keepCurrentTab: true })`（已於現行邏輯處理；0 分頁時沒有頂欄專案選單，無衝突） |
| 13 | 側邊欄專案列點擊 / 頂欄專案下拉選單選專案（`switchProjectInCurrentTab`） | 目前為 **Pristine Draft** 或 **Dirty Draft** | `retargetActiveDraftTab(path)` + `clearActiveComposerExtras()` + `await onOpenProject(path)` |
| 14 | 側邊欄專案列點擊（`switchProjectInCurrentTab`） | **0 分頁主頁**（`cwd === null`） | 因 `cwd === null` 且無 `activeTab`，`retargetActiveDraftTab` 回 `false` → `openProjectInNewTab(path)` 建立第 1 個該專案草稿分頁（含原本的 `lastProjectPath` 也可正常開啟；接著點該專案歷史對話會由 #2 就地接管） |
| 15 | 標題列 `+` 按鈕 / `Ctrl+T`（`newTab()`） | 任意狀態（含 **Pristine Draft** 與 **0 分頁主頁**） | 永遠明確新增一個分頁（`reusePristine` 為 `false`）；目標專案取 `defaultProjectPath` |
| 16 | 關閉最後一個分頁（點 `×` 或 `Ctrl+W`） | 剩最後 1 個分頁（僅 desktop） | 若分頁為 running 仍先彈確認；確認或非 running 關閉後呼叫 `enterZeroTabHome()` 進入 0 分頁主頁。已在 0 分頁主頁時按 `Ctrl+W` 為 no-op |

### 4.3 `newTab` 簽名與 `Sidebar` 接線調整

- 將 `newTab`（`App.tsx:4137-4148`）調整為：
  ```ts
  const newTab = useCallback(
    (projectPath?: string, opts?: { reusePristine?: boolean }) => {
      const path =
        projectPath ??
        cwdRef.current ??
        lastProjectPathRef.current ??
        projectsRef.current[0]?.path ??
        null
      if (!path && !isAndroidShell) return
      if (path && opts?.reusePristine && isActiveTabPristine()) {
        const active = workspaceTabsRef.current.find((t) => t.id === activeTabIdRef.current)
        if (active && active.projectPath !== path) {
          retargetActiveDraftTab(path)
          clearActiveComposerExtras()
          newTask()
        }
        if (cwdRef.current !== path) void onOpenProject(path)
        setFocusSignal((n) => n + 1)
        return
      }
      createDraftTab(path)
      newTask()
      if (path && path !== cwdRef.current) void onOpenProject(path)
    },
    [clearActiveComposerExtras, createDraftTab, isActiveTabPristine, isAndroidShell, newTask, onOpenProject, retargetActiveDraftTab]
  )
  ```
- `<Sidebar>` 呼叫處（`App.tsx:5173`）改為：
  ```tsx
  onNewTask={(projectPath) => newTab(projectPath, { reusePristine: true })}
  ```
- 標題列 `+`（`App.tsx:5080`）與 `Ctrl/Cmd+T`（`App.tsx:4314`）維持 `newTab()`（即 `reusePristine: false`），保留明確多開分頁的手感。

### 4.4 `applyOpenedFolder`、`openTaskInTab` 與 Ref 鎖步修補

1. **`createDraftTab` 同步更新 `workspaceTabsRef.current`（`App.tsx:860-876`）**：
   目前 `createDraftTab` 僅呼叫 `setWorkspaceTabs(...)` 而未同步更新 `workspaceTabsRef.current`（不像 `retargetActiveDraftTab`、`openTaskInTab`、`closeWorkspaceTab`）。改成以 `const nextTabs = ...; workspaceTabsRef.current = nextTabs; setWorkspaceTabs(nextTabs)` 鎖步更新，避免同 tick 後續操作讀到過期 ref。
2. **`onOpenProject` 改用 `cwdRef.current` 比對並立即更新 ref（`App.tsx:3950-3984`）**：
   目前 `onOpenProject` 使用 closure 內的 `if (path === cwd) return` 與 `[cwd, setViewTask]` 相依。若同一 tick 剛呼叫 `enterZeroTabHome()`（`setCwd(null)` 尚未 commit）又立即重開同一專案，closure `cwd` 會誤擋該次開啟。改為：
   - 開頭判斷 `if (path === cwdRef.current) return`
   - 設定專案時同步執行：`cwdRef.current = path; setCwd(path); setLastProjectPath(path); lastProjectPathRef.current = path`
   - 相依陣列改為 `[setViewTask]`（可參考同步檢視 `openProjectInNewTab` 等 caller 行為）。
3. **`applyOpenedFolder` 納入 Pristine 就地接管（`App.tsx:2085-2115`）**：
   ```ts
   if (
     (opts?.keepCurrentTab || (!isAndroidShell && isActiveTabPristine())) &&
     retargetActiveDraftTab(path)
   ) {
     clearActiveComposerExtras()
   } else {
     const existingDraft = findDraftTab(workspaceTabsRef.current, path)
     if (existingDraft) {
       setActiveTabId(existingDraft.id)
       activeTabIdRef.current = existingDraft.id
     } else createDraftTab(path)
   }
   cwdRef.current = path
   setCwd(path)
   setLastProjectPath(path)
   lastProjectPathRef.current = path
   ```
4. **`openTaskInTab` 就地替換 Pristine Draft（`App.tsx:4194-4249`）**：
   在 `!isAndroidShell` 且 `existing` 不存在時，檢查 `isActiveTabPristine()`：
   ```ts
   const activeTab = workspaceTabsRef.current.find((t) => t.id === activeTabIdRef.current)
   if (activeTab && isActiveTabPristine()) {
     discardTabDraft(activeTab)
     const replaced = replaceDraftTabWithTask(workspaceTabsRef.current, activeTab.id, {
       taskId: task.id,
       projectPath: project.path,
       title: tabTitleFromPrompt(task.prompt, 'Untitled'),
       selection: task.selection,
     })
     if (replaced) {
       workspaceTabsRef.current = replaced
       setWorkspaceTabs(replaced)
       await onOpenTask(project, task)
       return
     }
   }
   ```
   - **注意**：`replaceDraftTabWithTask` 會保留原來的 `tab.id`，因此 `activeTabId` 不變，但進入 `onOpenTask` 後 `setViewTask(task.id)` 會把 `activeViewTaskId` 切換成 `task.id`；draft-sync effect 的 `composerDraftKey` 就會從 `tab:<id>` 切換到 `<taskId>`，並在 `discardTabDraft(activeTab)` 已清掉空草稿的前提下正常還原（若有）該歷史對話自己的草稿。

---

## 5. 變更三：極簡零分頁主頁與既有 Bug 修復

### 5.1 `desktop/src/renderer/src/App.tsx`

1. **修復 `cwd` 清空時頂欄與補全資料殘留（`01.md` Bug #1）**：
   - `App.tsx:1268-1292` effect：
     ```ts
     useEffect(() => {
       if (!cwd) {
         setProjectName('')
         setBranch('')
         setFileCandidates([])
         setSkills([])
         return
       }
       // ...既有非同步查詢
     }, [cwd, isPreview])
     ```
   - `App.tsx:1300-1317` effect：
     ```ts
     useEffect(() => {
       if (!cwd) {
         setAgentMentions([])
         return
       }
       // ...既有查詢
     }, [cwd, agentMode, isPreview])
     ```

2. **關閉最後一個分頁進入 0 分頁主頁（`closeWorkspaceTab`，`App.tsx:4252-4287`）**：
   - 當 `neighborTabAfterClose(tabsNow, tabId)` 回傳 `null` 時：
     - 若 `isAndroidShell`：維持呼叫 `newTab()`（Android 無標題列、維持單一隱式分頁）。
     - 否則（桌面端）：呼叫 `enterZeroTabHome()`（取代原本強制開新頁的 `newTab()`，也不再需要先行寫入空 `setPrompt('')` 再重設）。

3. **移除專案時收斂並徹底移除 `createDraftTab(null)`（`onRemoveProject`，`App.tsx:4502-4548`——`01.md` Bug #2）**：
   - 收集該專案所有被移除的分頁：`const removedTabs = tabsBefore.filter((t) => t.projectPath === project.path)`，逐一呼叫 `discardTabDraft(t)` 清除草稿。
   - 更新 `lastProjectPath`：計算 `remainingProjects = projectsRef.current.filter((p) => p.path !== project.path)`，若 `lastProjectPathRef.current === project.path`，將 `lastProjectPath` 與 `lastProjectPathRef.current` 設為 `remainingProjects[0]?.path ?? null`。
   - 挑選存活的鄰居分頁：`const next = neighborTabAfterRemoval(tabsBefore, activeTabIdRef.current, new Set(removedTabs.map((t) => t.id)))`。
   - 若 `activeWasRemoved`：
     - `if (next) { void activateWorkspaceTab(next); focusWorkspaceTab(next.id) }`
     - `else { enterZeroTabHome() }`
   - 徹底刪除 `createDraftTab(null)` 呼叫（以後整個 codebase 中不應再有「無專案的 `New Task` 假分頁」）。

4. **Draft-sync effect 防護（`App.tsx:3087-3157`）**：
   - 在 `useEffect` 開頭加上：
     ```ts
     if (!isAndroidShell && !activeTabId) {
       draftKeyRef.current = ''
       return
     }
     ```
   - 如此既不在 0 分頁主頁把空白字串或舊狀態寫入 `draftsRef` 的 `'__new__:'` key，又完全不破壞 `composer-draft.ts` 的 `composerDraftKey` 純函式契約與 `desktop/test/composer-draft.test.ts` 測試。

5. **標題列 `+` 按鈕（`App.tsx:5077-5086`）**：
   - `disabled={!defaultProjectPath}`
   - `title={defaultProjectPath ? 'New tab (Ctrl+T)' : 'Select a project folder first'}`
   - 在已有專案的 0 分頁主頁上，`+` 仍保持可點擊，一點即可回到 `defaultProjectPath` 開新對話。

6. **頂欄與極簡 Welcome 畫面（`App.tsx:5283-5342`）**：
   - 頂欄右側 `Select Folder` 按鈕僅在完全沒有任何專案時顯示：
     ```tsx
     {!cwd && projects.length === 0 && (
       <button className="btn primary topbar-select-folder-btn" onClick={() => void selectFolder()} title="Select Folder">
         <FolderIcon size={14} /> <span className="topbar-btn-text">Select Folder</span>
       </button>
     )}
     ```
   - Welcome 畫面中，`Select a Project Folder` 主按鈕僅在 `projects.length === 0` 時顯示：
     ```tsx
     {!cwd ? (
       <>
         <div className="welcome">
           <div className="welcome-logo">
             <AppIcon size={72} />
           </div>
           <h1>Anybuff</h1>
           <p className="welcome-sub">Use any model with a team of specialized sub-agents.</p>
           {projects.length === 0 && (
             <button className="btn primary big" onClick={() => void selectFolder()}>
               <FolderIcon size={16} /> Select a Project Folder
             </button>
           )}
           {!hasProvider && (
             <button className="link-btn" onClick={() => setShowSettings(true)}>
               No provider configured? Open Settings →
             </button>
           )}
         </div>
         {interactivePromptBanners}
       </>
     ) : ( ... )}
     ```

7. **ADR-38 背景任務審批／提問安全網（關鍵！）**：
   - 目前 `visibleApprovalRequest`（`App.tsx:5545-5589`）與 `visibleAskUser`（`App.tsx:5591-5608`）僅渲染在 `!cwd` 的 `else` 分支內部。
   - **問題**：依 ADR-38，使用者可以把正在執行的分頁關閉讓它在背景繼續跑；若關掉的是最後一個分頁、畫面停在 0 分頁主頁，背景任務隨後發出 `approvalRequest` 或 `ask_user` 時，`promptVisibleInActiveTab` 會因該 task 無開啟分頁而回傳 `true`（`prompt-routing.ts:28`），但若 UI 掛載點不在 `!cwd` 分支，使用者會完全看不到審批按鈕而導致 run 靜默卡死！
   - **解法**：將 `visibleApprovalRequest` 與 `visibleAskUser` 的 JSX 抽出為共用的 `interactivePromptBanners`（或獨立小元件），同時渲染於 `!cwd` 分支的 `<div className="welcome">` 下方（仍在 `<main>` 的 flex column 內）以及 `cwd` 分支的原位置（`chat-scroll-wrap` 之後、`TodoCard` / `Composer` 之前）。

8. **Settings / AgentWizard 的專案上下文（`App.tsx:5104-5141`）**：
   - 定義 `const effectiveSettingsCwd = cwd ?? defaultProjectPath`。
   - 傳給 `<SettingsModal cwd={effectiveSettingsCwd} ... />` 與 `{showAgentWizard && effectiveSettingsCwd ? <AgentWizardModal cwd={effectiveSettingsCwd} ... /> : ...}`，確保使用者在 0 分頁主頁開啟 Settings 仍可正常檢視／管理預設專案的 Local Agents、MCP Servers 與 Skills。

9. **更新過時註解**：
   - `onDeleteTask`（`App.tsx:4419`）與 `tabsBootstrappedRef`（`App.tsx:1257`）的註解同步說明最後一個分頁關閉時改進 0 分頁主頁。

### 5.2 `desktop/src/renderer/src/components/RightPanel.tsx` & `ChangesPanel.tsx`

- 在 `RightPanelProps`（`RightPanel.tsx:8-21`）與 `ChangesPanel` `Props`（`ChangesPanel.tsx:6-10`）新增選填屬性 `hasProjects?: boolean`。
- `App.tsx:5673` 呼叫 `<RightPanel ... hasProjects={projects.length > 0} />`，並由 `RightPanel.tsx:72` 傳遞給 `<ChangesPanel ... hasProjects={props.hasProjects} />`。
- 當 `!cwd` 時，兩個元件顯示一致的空狀態文案：
  - `RightPanel.tsx:70`：`{tab === 'files' && !cwd && <div className="panel-empty">{hasProjects ? 'No open tab.' : 'Select a project folder first.'}</div>}`
  - `ChangesPanel.tsx:86`：`{!cwd && <div className="panel-empty">{hasProjects ? 'No open tab.' : 'Select a project folder first.'}</div>}`
  （避免已有專案卻只因目前在 0 分頁主頁，右側欄卻誤提示「請先選資料夾」）。

---

## 6. 邊界情境與常見陷阱清單（Pitfalls）

1. **陷阱：用 `composerSessionsRef` 判斷 Pristine Draft 會漏判 live 附件／interview／`!command`**  
   `composerSessionsRef` 只在切換分頁當下才存檔；當前分頁的附件與 `/interview` 存在 live state / refs 中。`isActiveTabPristine()` **必須**讀 `composerRef.current?.snapshot()?.text ?? promptRef.current`、`attachmentsRef.current`、`interviewArmedRef.current`、`pendingBashRef.current` 與 `queuedMessagesRef.current`。
2. **陷阱：進入 0 分頁主頁時誤把 `cwd = null` 存回磁碟**  
   絕對不要在 `enterZeroTabHome()` 呼叫 `window.AnyBuff.saveCwd`，否則下次重開 APP 會無法自動帶出上次專案的初始 `New Task` 分頁。
3. **陷阱：標題列 `+`、`Ctrl+T` 與側邊欄 `New Task` 仍依賴 `cwd` 而在 0 分頁主頁失效**  
   三者與 `SettingsModal` 必須使用 `defaultProjectPath`（`lastProjectPath ?? projects[0]?.path ?? null`）作為 fallback，只有「真的沒有任何專案」時才 disable `+`。
4. **陷阱：0 分頁主頁遺漏 ADR-38 的 `approval` / `ask_user` 掛載點**  
   背景 run 關閉最後分頁後仍會跑完並可能等待審批或提問，務必讓 `interactivePromptBanners` 在 `!cwd` 分支也能正常渲染。
5. **陷阱：`onOpenProject` 的 stale `cwd` closure**  
   `onOpenProject` 目前以 `if (path === cwd) return` 早退；改用 `cwdRef.current` 並在函式內立即更新 `cwdRef.current = path`，才能避免同 tick 剛回到 0 分頁又立刻開啟同專案時被誤擋。
6. **陷阱：`onRemoveProject` 刪掉多開分頁專案時選錯鄰居**  
   若專案 A 開有兩個分頁 `[A1, A2, B1]` 且目前停在 `A1`，刪掉專案 A 時必須用 `neighborTabAfterRemoval` 一次排除 `{A1, A2}` 才會正確跳到 `B1`，而不是選到即將一起被移除的 `A2`。
7. **陷阱：`createDraftTab` 未同步寫入 `workspaceTabsRef.current`**  
   目前只有 `createDraftTab` 沒寫 ref，若同 tick 連續觸發兩次分頁操作會讀到舊陣列；須補齊同步寫入。
8. **陷阱：修改 `composerDraftKey` 破壞既有單元測試**  
   不要更改 `composer-draft.ts` 的 `composerDraftKey` 行為；改於 `App.tsx` 的 draft-sync effect 在 `!isAndroidShell && !activeTabId` 時早退，即可同時保留既有單元測試契約。

---

## 7. 測試與驗證計畫

### 7.1 新增單元測試（`desktop/test/workspace-tabs.test.ts`）

1. **`isPristineDraftTab`**：
   - 純空草稿（`taskId: null` 且 text / session / queue 全空）→ `true`
   - 已是 `taskTab`（`taskId !== null`）→ `false`
   - `textEmpty: false`、`sessionEmpty: false`、`queueEmpty: false` 任一為假 → `false`
   - 僅修改過 `selection`（mode / model / reasoningEffort）但三項皆空 → `true`
   - `tab` 為 `null` 或 `undefined` → `false`
2. **`replaceDraftTabWithTask`**：
   - 成功就地替換：保留原 `id` 與索引位置、更新 `taskId`/`projectPath`/`title`/`selection`、其餘分頁不變且不 mutate 原陣列
   - 拒絕替換 `taskTab`、不存在的 `tabId`、`null` `tabId` 或空 `taskId`（皆回傳 `null`）
3. **`neighborTabAfterRemoval`**：
   - 單一分頁移除行為同 `neighborTabAfterClose`
   - 多分頁專案移除（例如 `[A1, A2, B1]`，`activeId = A1`，`removedIds = {A1, A2}`）正確跳過 `A2` 回傳 `B1`
   - 前方鄰居回退（例如 `[B1, A1, A2]`，`activeId = A2`，`removedIds = {A1, A2}`）正確回傳 `B1`
   - 全部被移除時回傳 `null`

### 7.2 自動化指令驗證

於 repo 根目錄依序執行：

```powershell
bun --cwd desktop run typecheck
bun --cwd desktop run test
bun --cwd desktop run build
bun --cwd desktop run build:web
```

預期：TypeScript（`tsconfig.node.json` + `tsconfig.web.json`）0 錯誤、`desktop/test/` 全部通過（含新增的 `workspace-tabs.test.ts` 案例與既有的 `composer-draft.test.ts`）、Electron 與 web preview build 皆成功。

### 7.3 手動 E2E 驗證清單

1. **Pristine 接管（歷史對話）**：啟動 APP 進入預設專案的 `New Task` → 不打字直接點側邊欄任意歷史對話（同專案或跨專案皆可）→ 該分頁就地變為該歷史對話，標題列仍僅 1 個分頁、不殘留多餘 `New Task`。
2. **Pristine 接管（他專案 `+`）**：啟動進入專案 A 的 `New Task` → 點側邊欄專案 B 旁的 `+` → 原分頁就地切換為專案 B（標題列圓形字母與頂欄專案名／branch 同步切換為 B），仍僅 1 個分頁。
3. **Dirty 保護（文字）**：在 `New Task` 輸入任意文字 → 點歷史對話或專案 B `+` → 開啟新分頁，原草稿分頁與輸入文字完整保留。
4. **Dirty 保護（附件 / `/interview`）**：未打字但加入附件或啟動 `/interview` → 點歷史對話 → 視為 Dirty，開新分頁不覆蓋。
5. **顯式多開**：在 Pristine `New Task` 上按標題列 `+` 或 `Ctrl+T` → 明確新增第 2 個 `New Task` 分頁。
6. **關閉最後一頁進入 0 分頁主頁**：依序關閉分頁（點 `×` 或 `Ctrl+W`）直到最後一頁 → 標題列分頁區清空（只剩可點擊的 `+`）、主區域顯示極簡 Welcome（Logo + `Anybuff` + 標語，**無** `Select a Project Folder` 大按鈕）、頂欄顯示乾淨 `Anybuff` 且無殘留 branch、右側欄顯示 `No open tab.`。
7. **0 分頁主頁快捷鍵與恢復**：在 0 分頁主頁按 `Ctrl+W` 不會關閉視窗；按 `Ctrl+T`、點標題列 `+` 或點側邊欄 `New Task` 會立即在 `defaultProjectPath` 開出新對話分頁。
8. **0 分頁主頁開啟 Settings**：在 0 分頁主頁點側邊欄 `Settings` → 仍可檢視預設專案的 Local Agents / MCP Servers / Skills。
9. **ADR-38 背景任務互動安全網**：啟動一個會觸發 `approval` 或 `ask_user` 的任務，在執行中關閉該（最後一個）分頁進入 0 分頁主頁 → 該任務隨後觸發請求時，banner 正常出現於主頁下方且可點擊回應。
10. **移除最後專案與重啟恢復**：
    - 移除最後一個專案 → 回到無專案 Welcome（出現 `Select a Project Folder` 大按鈕與頂欄 `Select Folder`、`+` disabled、標題列 0 分頁無殘留 null 分頁、頂欄無殘留專案名／branch）。
    - 若尚有專案時在 0 分頁主頁直接關閉視窗並重啟 APP → 仍會自動開啟上次專案的 `New Task` 分頁（證明未誤覆寫持久化 `cwd`）。
