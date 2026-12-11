import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronIcon, FileIcon, FolderIcon, RefreshIcon, SearchIcon } from './Icons'
import { createPressHandlers } from '../utils/press-menu'

export interface TreeNode {
  name: string
  path: string
  type: 'file' | 'dir'
  children?: TreeNode[]
}

interface Props {
  root: string
  selectedPath: string | null
  /** File row click → floating preview (gap #14; the inline right-panel preview is gone). */
  onPreviewFile: (node: TreeNode) => void
  /** File row right-click / long-press → file action menu. */
  onMenuFile?: (node: TreeNode, x: number, y: number, longPress: boolean) => void
  /** Android WebView / coarse pointers trigger the menu on long-press. */
  longPressEnabled?: boolean
  /** Monotonic counter bumped by the app when the working tree may have changed
   *  (agent tool results, run terminal state, revert, `!command`). */
  refreshSignal?: number
  /** Panel is visible — signal / focus refreshes only run while shown. */
  active?: boolean
}

interface DirRowProps {
  node: TreeNode
  depth: number
  expanded: Set<string>
  loading: Set<string>
  forceExpand: boolean
  onToggle: (path: string) => void
  onPreviewFile: (n: TreeNode) => void
  onMenuFile?: (n: TreeNode, x: number, y: number, longPress: boolean) => void
  longPressEnabled?: boolean
  selectedPath: string | null
}

function DirRow({ node, depth, expanded, loading, forceExpand, onToggle, onPreviewFile, onMenuFile, longPressEnabled, selectedPath }: DirRowProps) {
  if (node.type === 'file') {
    const isSelected = node.path === selectedPath
    return (
      <div
        className={`tree-row file-row ${isSelected ? 'selected' : ''}`}
        style={{ paddingLeft: depth * 14 + 10 }}
        {...createPressHandlers({
          onActivate: () => onPreviewFile(node),
          onMenu: (x, y, longPress) => onMenuFile?.(node, x, y, longPress),
          longPressEnabled: longPressEnabled ?? false
        })}
        title={node.path}
      >
        <FileIcon />
        <span className="tree-name">{node.name}</span>
      </div>
    )
  }
  const isExpanded = forceExpand || expanded.has(node.path)
  const isLoading = loading.has(node.path)
  return (
    <>
      <div
        className={`tree-row dir ${isExpanded ? 'open' : ''}`}
        style={{ paddingLeft: depth * 14 + 6 }}
        onClick={() => onToggle(node.path)}
        title={node.path}
      >
        <ChevronIcon open={isExpanded} />
        <FolderIcon />
        <span className="tree-name">{node.name}</span>
        {isLoading && <span className="tree-spinner" />}
      </div>
      {isExpanded &&
        node.children?.map((child) => (
          <DirRow
            key={child.path}
            node={child}
            depth={depth + 1}
            expanded={expanded}
            loading={loading}
            forceExpand={forceExpand}
            onToggle={onToggle}
            onPreviewFile={onPreviewFile}
            onMenuFile={onMenuFile}
            longPressEnabled={longPressEnabled}
            selectedPath={selectedPath}
          />
        ))}
    </>
  )
}

/** Patch one directory's children in place, preserving the rest of the tree. */
function patchDir(nodes: TreeNode[], path: string, children: TreeNode[]): TreeNode[] {
  return nodes.map((node) => {
    if (node.path === path) return { ...node, children }
    if (node.children) return { ...node, children: patchDir(node.children, path, children) }
    return node
  })
}

/** Re-list every expanded branch of a freshly listed tree. */
async function decorateExpanded(
  nodes: TreeNode[],
  expandedNow: Set<string>,
  readDir: (path: string) => Promise<TreeNode[]>
): Promise<TreeNode[]> {
  return Promise.all(
    nodes.map(async (node) => {
      if (node.type !== 'dir' || !expandedNow.has(node.path)) return node
      const kids = await readDir(node.path)
      return { ...node, children: await decorateExpanded(kids, expandedNow, readDir) }
    })
  )
}

/** Filter a tree by a query, keeping dirs that contain matches. */
function filterTree(nodes: TreeNode[], q: string): TreeNode[] {
  const query = q.trim().toLowerCase()
  if (!query) return nodes
  const out: TreeNode[] = []
  for (const n of nodes) {
    if (n.type === 'file') {
      if (n.name.toLowerCase().includes(query)) out.push(n)
    } else {
      const kids = filterTree(n.children ?? [], query)
      if (kids.length > 0 || n.name.toLowerCase().includes(query)) {
        out.push({ ...n, children: kids })
      }
    }
  }
  return out
}

const PREVIEW_TREE: TreeNode[] = [
  {
    name: 'demo-project',
    path: 'demo-project',
    type: 'dir',
    children: [
      { name: 'anybuff.json', path: 'demo-project/anybuff.json', type: 'file' },
      {
        name: 'src',
        path: 'demo-project/src',
        type: 'dir',
        children: [
          { name: 'calculator.js', path: 'demo-project/src/calculator.js', type: 'file' },
          { name: 'index.js', path: 'demo-project/src/index.js', type: 'file' }
        ]
      }
    ]
  }
]

/** Debounce coalescing a burst of agent tool results into one re-list. */
const REFRESH_DEBOUNCE_MS = 300

export default function FileTree({ root, selectedPath, onPreviewFile, onMenuFile, longPressEnabled, refreshSignal, active = true }: Props) {
  const [tree, setTree] = useState<TreeNode[]>([])
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState<Set<string>>(new Set())
  const [refreshing, setRefreshing] = useState(false)
  const treeRef = useRef<TreeNode[]>([])
  treeRef.current = tree
  const expandedRef = useRef<Set<string>>(expanded)
  expandedRef.current = expanded
  /** Latest tree content (JSON) — skip identical refreshes to avoid re-render churn. */
  const treeSignatureRef = useRef('')
  /** Guards against a slow, stale listDir response overwriting a newer one. */
  const loadSeqRef = useRef(0)
  /** Sequence id of the load that currently owns the header spinner. */
  const spinnerSeqRef = useRef(0)
  const activeRef = useRef(active)
  activeRef.current = active
  /** Previous visibility, so only the hidden→visible edge triggers a reload. */
  const wasActiveRef = useRef(active)

  const readDir = useCallback(
    async (path: string): Promise<TreeNode[]> => {
      const nodes = await window.AnyBuff.listDir(path)
      return Array.isArray(nodes) ? (nodes as TreeNode[]) : []
    },
    []
  )

  /**
   * (Re)list the root plus every currently expanded folder, keeping the user's
   * open branches. Collapsed folders drop their cached children so the next
   * expand re-reads them from disk.
   */
  const loadTree = useCallback(
    async (expandedNow: Set<string>, showSpinner: boolean) => {
      if (typeof window.AnyBuff === 'undefined') return
      const seq = ++loadSeqRef.current
      if (showSpinner) {
        spinnerSeqRef.current = seq
        setRefreshing(true)
      }
      try {
        const rootNodes = await readDir(root)
        const next = await decorateExpanded(rootNodes, expandedNow, readDir)
        if (loadSeqRef.current !== seq) return
        const signature = JSON.stringify(next)
        if (signature === treeSignatureRef.current) return
        treeSignatureRef.current = signature
        setTree(next)
      } catch {
        // Host down or the folder vanished — keep the last good tree on screen.
      } finally {
        // Only the spinner owner clears it; a superseded load must not leave
        // the button spinning forever (a newer silent refresh can't clear it).
        if (showSpinner && spinnerSeqRef.current === seq) setRefreshing(false)
      }
    },
    [readDir, root]
  )

  // Mount / project switch: reset the tree and fetch the fresh root.
  useEffect(() => {
    loadSeqRef.current += 1
    treeSignatureRef.current = ''
    setTree([])
    setExpanded(new Set())
    expandedRef.current = new Set()
    setLoading(new Set())
    setQuery('')
    if (typeof window.AnyBuff === 'undefined') {
      treeSignatureRef.current = JSON.stringify(PREVIEW_TREE)
      setTree(PREVIEW_TREE)
      return
    }
    // A closed panel fetches on its first open instead of while hidden.
    if (!activeRef.current) return
    void loadTree(new Set(), false)
  }, [root, loadTree])

  // Agent activity (tool results / run end / revert / !command) signals a
  // refresh; debounce the burst and only re-list while the panel is visible.
  useEffect(() => {
    if (!refreshSignal || !activeRef.current || typeof window.AnyBuff === 'undefined') return
    const timer = setTimeout(() => {
      // The panel may have closed during the debounce window.
      if (!activeRef.current) return
      void loadTree(expandedRef.current, false)
    }, REFRESH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [refreshSignal, loadTree])

  // Re-opening the panel may reveal changes made while it was hidden.
  useEffect(() => {
    const wasActive = wasActiveRef.current
    wasActiveRef.current = active
    if (wasActive || !active || typeof window.AnyBuff === 'undefined') return
    void loadTree(expandedRef.current, false)
  }, [active, loadTree])

  // Returning to the app (window focus / visibility) picks up external edits.
  useEffect(() => {
    if (typeof window.AnyBuff === 'undefined') return
    const refreshIfVisible = () => {
      if (!activeRef.current) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void loadTree(expandedRef.current, false)
    }
    window.addEventListener('focus', refreshIfVisible)
    document.addEventListener('visibilitychange', refreshIfVisible)
    return () => {
      window.removeEventListener('focus', refreshIfVisible)
      document.removeEventListener('visibilitychange', refreshIfVisible)
    }
  }, [loadTree])

  const refreshNow = useCallback(() => {
    if (typeof window.AnyBuff === 'undefined') return
    void loadTree(expandedRef.current, true)
  }, [loadTree])

  const toggle = useCallback(
    (path: string) => {
      if (expanded.has(path)) {
        const next = new Set(expanded)
        next.delete(path)
        expandedRef.current = next
        setExpanded(next)
        return
      }
      const next = new Set(expanded).add(path)
      // Keep the ref in lockstep so a refresh fired before the next render
      // still reloads the branch the user just opened.
      expandedRef.current = next
      setExpanded(next)
      if (typeof window.AnyBuff === 'undefined') return
      const findNode = (nodes: TreeNode[]): TreeNode | undefined => {
        for (const node of nodes) {
          if (node.path === path) return node
          if (node.children) {
            const hit = findNode(node.children)
            if (hit) return hit
          }
        }
        return undefined
      }
      // Children cached from a previous expansion are shown as-is.
      if (findNode(treeRef.current)?.children) return
      setLoading((prev) => new Set(prev).add(path))
      // Bump the sequence so an in-flight full refresh (whose snapshot may
      // predate this branch) cannot overwrite the children we are loading. If a
      // newer load starts meanwhile it includes this branch and owns the tree.
      const seq = ++loadSeqRef.current
      void readDir(path)
        .then(async (kids) => {
          const decorated = await decorateExpanded(kids, next, readDir)
          // A newer load (another expand or refresh) owns the tree now.
          if (loadSeqRef.current !== seq) return
          setTree((prevTree) => patchDir(prevTree, path, decorated))
        })
        .catch(() => {
          // Host down or the folder vanished — keep the tree as-is.
        })
        .finally(() => {
          setLoading((prev) => {
            const copy = new Set(prev)
            copy.delete(path)
            return copy
          })
        })
    },
    [expanded, readDir]
  )

  const select = useCallback((n: TreeNode) => onPreviewFile(n), [onPreviewFile])
  const visible = useMemo(() => filterTree(tree, query), [tree, query])
  const forceExpand = query.trim().length > 0

  return (
    <div className="file-tree">
      <div className="panel-header">
        <SearchIcon size={13} />
        <input
          className="tree-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter files…"
          spellCheck={false}
        />
        {typeof window.AnyBuff !== 'undefined' && (
          <button
            type="button"
            className="tree-refresh"
            onClick={refreshNow}
            disabled={refreshing}
            title="Refresh files"
            aria-label="Refresh files"
          >
            <RefreshIcon size={13} className={refreshing ? 'spin-icon' : ''} />
          </button>
        )}
      </div>
      <div className="tree-scroll">
        {visible.map((node) => (
          <DirRow
            key={node.path}
            node={node}
            depth={0}
            expanded={expanded}
            loading={loading}
            forceExpand={forceExpand}
            onToggle={toggle}
            onPreviewFile={select}
            onMenuFile={onMenuFile}
            longPressEnabled={longPressEnabled}
            selectedPath={selectedPath}
          />
        ))}
        {visible.length === 0 && <div className="panel-empty">No files to display in this folder</div>}
      </div>
    </div>
  )
}
