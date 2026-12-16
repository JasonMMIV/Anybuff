import { afterEach, describe, expect, test } from 'bun:test'
import { watchReconnectResync, type ReconnectResyncOptions } from '../src/renderer/src/host/reconnect-resync'
import type { ProjectRecord } from '../src/renderer/src/components/Sidebar'

type Listener = (event?: unknown) => void

/** Minimal window stub: event registry + the AnyBuff channel the module calls. */
interface WindowStub {
  listeners: Map<string, Listener[]>
  AnyBuff: { getState: () => Promise<unknown> }
}

const originalWindow = (globalThis as { window?: unknown }).window

function installWindow(stub: WindowStub) {
  ;(globalThis as { window?: unknown }).window = {
    listeners: stub.listeners,
    addEventListener: (type: string, handler: Listener) => {
      const list = stub.listeners.get(type) ?? []
      list.push(handler)
      stub.listeners.set(type, list)
    },
    removeEventListener: (type: string, handler: Listener) => {
      const list = stub.listeners.get(type) ?? []
      const at = list.indexOf(handler)
      if (at >= 0) list.splice(at, 1)
    },
    AnyBuff: stub.AnyBuff,
  }
}

afterEach(() => {
  ;(globalThis as { window?: unknown }).window = originalWindow
})

function baseOptions(stub: WindowStub, overrides: Partial<ReconnectResyncOptions> = {}) {
  const projects: ProjectRecord[] = [
    {
      path: 'C:/work/demo',
      name: 'demo',
      tasks: [
        { id: 'task-a', prompt: 'a', title: 'A', createdAt: 0, updatedAt: 0, cwd: 'C:/work/demo' } as never,
      ],
    },
  ]
  return {
    isPreview: false,
    getCurrentTaskId: () => 'task-a' as string | null,
    getProjects: () => projects,
    getCwd: () => 'C:/work/demo',
    basenameOf: (p: string) => p.split(/[\\/]/).pop() ?? p,
    onOpenTask: () => Promise.resolve(),
    setRunningTaskIds: () => {},
    setRunStartedAtByTask: () => {},
    ...overrides,
  }
}

async function fireReconnect() {
  const window = (globalThis as { window: { listeners: Map<string, Listener[]> } }).window
  for (const handler of window.listeners.get('anybuff:host-reconnected') ?? []) {
    handler()
    // Handlers are async; let the microtask queue drain.
    await Promise.resolve()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
}

describe('reconnect resync (ADR-45 P0-C)', () => {
  test('adopts the host running set and reconciles start times on reconnect', async () => {
    const stub: WindowStub = {
      listeners: new Map(),
      AnyBuff: { getState: () => Promise.resolve({ runningTaskIds: ['task-a', 'task-b'] }) },
    }
    installWindow(stub)
    let adopted: ReadonlySet<string> | undefined
    let reconciled: Record<string, number> | undefined
    const off = watchReconnectResync(
      baseOptions(stub, {
        setRunningTaskIds: (ids) => {
          adopted = ids
        },
        setRunStartedAtByTask: (updater) => {
          reconciled = updater({ 'task-a': 111 })
        },
      })
    )
    await fireReconnect()
    off()
    expect(adopted).toEqual(new Set(['task-a', 'task-b']))
    expect(reconciled).toEqual({ 'task-a': 111, 'task-b': expect.any(Number) })
  })

  test('reloads the visible conversation via onOpenTask when the task resolves', async () => {
    const stub: WindowStub = {
      listeners: new Map(),
      AnyBuff: { getState: () => Promise.resolve({ runningTaskIds: [] }) },
    }
    installWindow(stub)
    let opened: [string, string] | undefined
    const off = watchReconnectResync(
      baseOptions(stub, {
        onOpenTask: (project, task) => {
          opened = [project.path, task.id]
          return Promise.resolve()
        },
      })
    )
    await fireReconnect()
    off()
    expect(opened).toEqual(['C:/work/demo', 'task-a'])
  })

  test('does nothing in preview mode, with no current task, or for unknown tasks', async () => {
    const stub: WindowStub = {
      listeners: new Map(),
      AnyBuff: { getState: () => Promise.resolve({ runningTaskIds: [] }) },
    }
    installWindow(stub)
    let opened = 0
    const off = watchReconnectResync(
      baseOptions(stub, {
        isPreview: true,
        getCurrentTaskId: () => null,
        getCwd: () => null,
        onOpenTask: () => {
          opened += 1
          return Promise.resolve()
        },
      })
    )
    await fireReconnect()
    expect(opened).toBe(0)

    // Unknown task id with no cwd fallback → still no reload.
    const off2 = watchReconnectResync(
      baseOptions(stub, {
        getCurrentTaskId: () => 'task-unknown',
        getCwd: () => null,
        onOpenTask: () => {
          opened += 1
          return Promise.resolve()
        },
      })
    )
    await fireReconnect()
    off2()
    off()
    expect(opened).toBe(0)
  })

  test('off() detaches the listener', async () => {
    const stub: WindowStub = {
      listeners: new Map(),
      AnyBuff: { getState: () => Promise.resolve({ runningTaskIds: [] }) },
    }
    installWindow(stub)
    let calls = 0
    const off = watchReconnectResync(
      baseOptions(stub, {
        setRunningTaskIds: () => {
          calls += 1
        },
      })
    )
    off()
    await fireReconnect()
    expect(calls).toBe(0)
  })

  test('a failing getState does not throw into the event handler', async () => {
    const stub: WindowStub = {
      listeners: new Map(),
      AnyBuff: { getState: () => Promise.reject(new Error('host not ready')) },
    }
    installWindow(stub)
    const off = watchReconnectResync(baseOptions(stub))
    let threw = false
    try {
      await fireReconnect()
    } catch {
      threw = true
    }
    off()
    expect(threw).toBe(false)
  })
})
