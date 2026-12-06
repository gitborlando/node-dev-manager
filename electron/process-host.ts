import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import type { Readable } from 'node:stream'
import type {
  ProcessEvent,
  ProcessLogLevel,
  ProcessLogEntry,
  ProcessSnapshot,
  ProcessStartInput,
  ProcessStatus,
} from '../src/shared'

type ManagedChild = ChildProcessByStdio<null, Readable, Readable>

type ManagedProcess = {
  child: ManagedChild | null
  snapshot: ProcessSnapshot
  stopRequested: boolean
  waitForExit: Promise<void>
  resolveExit: () => void
}

export class ProcessHost {
  private readonly processes = new Map<string, ManagedProcess>()
  private readonly logsById = new Map<string, ProcessLogEntry[]>()
  private readonly operations = new Map<string, Promise<ProcessSnapshot>>()
  private readonly readyWaiters = new Map<string, Set<() => void>>()

  constructor(
    private readonly publishEvent: (event: ProcessEvent) => void,
  ) {}

  listProcesses = async () =>
    Array.from(this.processes.values(), ({ snapshot }) => cloneSnapshot(snapshot))

  getLogs = () => Object.fromEntries(this.logsById)

  isBusy = (processId: string) => this.operations.has(processId)

  waitForReady = async (processId: string, timeoutMs = 4000) => {
    const record = this.processes.get(processId)
    if (!record?.child) return

    const waiters = this.readyWaiters.get(processId) ?? new Set<() => void>()
    let timer: ReturnType<typeof setTimeout> | undefined
    let finish = () => {}
    const ready = new Promise<void>((resolve) => {
      finish = resolve
      timer = setTimeout(resolve, timeoutMs)
      waiters.add(finish)
      this.readyWaiters.set(processId, waiters)
    })

    try {
      await Promise.race([record.waitForExit, ready])
    } finally {
      clearTimeout(timer)
      waiters.delete(finish)
      if (waiters.size === 0) this.readyWaiters.delete(processId)
    }
  }

  startProcess = (input: ProcessStartInput) =>
    this.runExclusive(input.id, () => this.startManagedProcess(input))

  stopProcess = (processId: string) =>
    this.runExclusive(processId, () => this.stopManagedProcess(processId))

  private startManagedProcess = async (input: ProcessStartInput) => {
    const existing = this.processes.get(input.id)
    if (existing && (existing.child || isActiveStatus(existing.snapshot.status))) {
      throw new Error('PROCESS_ALREADY_RUNNING')
    }

    const child = createManagedChild(input)
    // Invalid working directories may fail before a PID is allocated.
    child.once('error', () => {})
    if (!child.pid) {
      throw new Error('PROCESS_PID_MISSING')
    }

    const now = isoNow()
    const snapshot: ProcessSnapshot = {
      id: input.id,
      status: 'running',
      pid: child.pid,
      startedAt: now,
      updatedAt: now,
      exitCode: null,
      lastError: null,
    }

    this.processes.set(input.id, {
      child,
      snapshot,
      stopRequested: false,
      ...createDeferred(),
    })

    this.emitEvent({
      type: 'status',
      processId: input.id,
      snapshot: cloneSnapshot(snapshot),
      time: now,
    })
    this.emitEvent({
      type: 'log',
      processId: input.id,
      level: 'system',
      message: `启动命令：${input.command}`,
      time: now,
    })

    this.bindLogStream(input.id, child.stdout, 'stdout')
    this.bindLogStream(input.id, child.stderr, 'stderr')
    this.bindWaiter(input.id, child)

    return cloneSnapshot(snapshot)
  }

  private stopManagedProcess = async (processId: string) => {
    const record = this.processes.get(processId)
    if (!record) {
      throw new Error('PROCESS_NOT_FOUND')
    }

    if (!record.child) {
      return cloneSnapshot(record.snapshot)
    }

    const pid = record.snapshot.pid
    if (!pid) {
      throw new Error('PROCESS_PID_MISSING')
    }

    record.stopRequested = true
    record.snapshot = {
      ...record.snapshot,
      status: 'stopping',
      updatedAt: isoNow(),
    }

    this.emitEvent({
      type: 'status',
      processId,
      snapshot: cloneSnapshot(record.snapshot),
      time: record.snapshot.updatedAt,
    })
    this.emitEvent({
      type: 'log',
      processId,
      level: 'system',
      message: '收到停止指令',
      time: isoNow(),
    })

    const stopped = await killProcessTree(pid)
    if (!stopped && record.child) {
      record.snapshot = {
        ...record.snapshot,
        status: 'error',
        updatedAt: isoNow(),
        lastError: 'PROCESS_STOP_FAILED',
      }

      this.emitEvent({
        type: 'status',
        processId,
        snapshot: cloneSnapshot(record.snapshot),
        time: record.snapshot.updatedAt,
      })
      throw new Error('PROCESS_STOP_FAILED')
    }

    await waitForExit(record.waitForExit)
    if (record.child) throw new Error('PROCESS_EXIT_TIMEOUT')
    return cloneSnapshot(this.processes.get(processId)?.snapshot ?? record.snapshot)
  }

  restartProcess = (input: ProcessStartInput) => this.runExclusive(input.id, async () => {
    const existing = this.processes.get(input.id)
    if (existing && (existing.child || isActiveStatus(existing.snapshot.status))) {
      await this.stopManagedProcess(input.id)
      await delay(350)
    }

    this.emitEvent({ type: 'reset', processId: input.id, time: isoNow() })
    return this.startManagedProcess(input)
  })

  dispose = async () => {
    await Promise.allSettled(this.operations.values())
    const activeIds = Array.from(this.processes.entries())
      .filter(([, record]) => record.child !== null)
      .map(([processId]) => processId)

    const results = await Promise.allSettled(activeIds.map(processId => this.stopProcess(processId)))
    const failedIds = activeIds.filter((_, index) => results[index].status === 'rejected')
    if (failedIds.length) throw new Error(`PROCESS_SHUTDOWN_FAILED: ${failedIds.join(', ')}`)
  }

  private runExclusive = async (processId: string, operation: () => Promise<ProcessSnapshot>) => {
    if (this.operations.has(processId)) throw new Error('PROCESS_BUSY')
    const task = Promise.resolve().then(operation)
    this.operations.set(processId, task)
    try {
      return await task
    } finally {
      this.operations.delete(processId)
    }
  }

  private emitEvent = (event: ProcessEvent) => {
    if (event.type === 'reset') this.logsById.set(event.processId, [])
    if (event.type === 'log') {
      const { processId, level, message, time } = event
      if (level !== 'system' && /https?:\/\/|ready in|listening/i.test(message)) {
        for (const resolve of this.readyWaiters.get(processId) ?? []) resolve()
        this.readyWaiters.delete(processId)
      }
      const logs = this.logsById.get(processId) ?? []
      this.logsById.set(processId, [...logs, { processId, level, message, time }].slice(-400))
    }
    this.publishEvent(event)
  }

  private bindLogStream = (
    processId: string,
    stream: Readable,
    level: ProcessLogLevel,
  ) => {
    const reader = createInterface({
      input: stream,
      crlfDelay: Infinity,
    })

    reader.on('line', (message) => {
      const normalized = message.trimEnd()
      if (!normalized) {
        return
      }

      this.emitEvent({
        type: 'log',
        processId,
        level,
        message: normalized,
        time: isoNow(),
      })
    })

    reader.on('error', (error) => {
      this.emitEvent({
        type: 'log',
        processId,
        level: 'system',
        message: `日志读取失败：${toErrorMessage(error)}`,
        time: isoNow(),
      })
    })
  }

  private bindWaiter = (processId: string, child: ManagedChild) => {
    let settled = false

    const finalize = (
      nextStatus: ProcessStatus,
      exitCode: number | null,
      lastError: string | null,
      logMessage: string,
    ) => {
      if (settled) {
        return
      }
      settled = true

      const record = this.processes.get(processId)
      if (!record) {
        return
      }

      record.child = null
      record.resolveExit()
      record.snapshot = {
        ...record.snapshot,
        status: nextStatus,
        pid: null,
        updatedAt: isoNow(),
        exitCode,
        lastError,
      }

      this.emitEvent({
        type: 'log',
        processId,
        level: 'system',
        message: logMessage,
        time: isoNow(),
      })
      this.emitEvent({
        type: 'status',
        processId,
        snapshot: cloneSnapshot(record.snapshot),
        time: record.snapshot.updatedAt,
      })
    }

    child.once('exit', (code) => {
      const record = this.processes.get(processId)
      const exitCode = code ?? null
      if (record?.stopRequested || code === 0) {
        finalize('stopped', exitCode, null, `进程退出：code=${formatCode(exitCode)}`)
        return
      }

      finalize(
        'error',
        exitCode,
        `进程异常退出，code=${formatCode(exitCode)}`,
        `进程退出：code=${formatCode(exitCode)}`,
      )
    })

    child.once('error', (error) => {
      finalize(
        'error',
        null,
        `等待进程退出失败：${toErrorMessage(error)}`,
        `进程退出异常：${toErrorMessage(error)}`,
      )
    })
  }
}

const createManagedChild = (input: ProcessStartInput) => {
  if (process.platform === 'win32') {
    return spawn('cmd', ['/C', input.command], {
      cwd: input.cwd,
      env: {
        ...process.env,
        FORCE_COLOR: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
  }

  return spawn('sh', ['-lc', input.command], {
    cwd: input.cwd,
    detached: true,
    env: {
      ...process.env,
      FORCE_COLOR: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

const killProcessTree = async (pid: number) => {
  if (process.platform === 'win32') {
    return new Promise<boolean>((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })

      killer.once('close', (code) => {
        resolve(code === 0)
      })
      killer.once('error', () => {
        resolve(false)
      })
    })
  }

  try {
    process.kill(-pid, 'SIGTERM')
    return true
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
      return true
    } catch {
      return false
    }
  }
}

const isoNow = () => new Date().toISOString()

const formatCode = (code: number | null) => String(code ?? 'null')

const cloneSnapshot = (snapshot: ProcessSnapshot): ProcessSnapshot => ({
  ...snapshot,
})

const isActiveStatus = (status: ProcessSnapshot['status']) =>
  status === 'starting' || status === 'running' || status === 'stopping'

const toErrorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

const createDeferred = () => {
  let resolveExit = () => {}

  const waitForExit = new Promise<void>((resolve) => {
    resolveExit = resolve
  })

  return {
    waitForExit,
    resolveExit,
  }
}

const waitForExit = async (promise: Promise<void>) => {
  await Promise.race([promise, delay(3000).then(() => undefined)])
}
