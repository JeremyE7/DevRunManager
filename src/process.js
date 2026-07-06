import { spawn, execSync } from 'child_process'
import { EventEmitter } from 'events'

export const Status = /** @type {const} */ ({
  STOPPED: 'stopped',
  RUNNING: 'running',
  ERROR:   'error',
})

const IS_WIN = process.platform === 'win32'

function spawnCmd(command, cwd) {
  if (IS_WIN) {
    return spawn('cmd.exe', ['/d', '/s', '/c', command], {
      cwd,
      env: process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  }
  return spawn('sh', ['-c', command], { cwd, env: process.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
}

/**
 * Kill process and its entire tree properly
 * @param {import('child_process').ChildProcess | null | undefined} proc
 */
function killProc(proc) {
  if (!proc?.pid) return

  if (IS_WIN) {
    // Use /t to kill process tree, /f for force
    try {
      execSync(`taskkill /pid ${proc.pid} /f /t`, { windowsHide: true, stdio: 'ignore' })
    } catch {}
  } else {
    // On Unix, kill the entire process group using negative PID
    try {
      // First try to kill the process group (includes all child processes)
      execSync(`kill -- -${proc.pid}`, { stdio: 'ignore' })
    } catch {
      // Fallback: try killing the process itself and its children
      try {
        execSync(`pkill -P ${proc.pid}`, { stdio: 'ignore' })
        execSync(`kill ${proc.pid}`, { stdio: 'ignore' })
      } catch {}
    }
  }
}

export class ProcessManager extends EventEmitter {
  /** @type {Map<string, {proc: import('child_process').ChildProcess|null, status: string, command: string, path: string}>} */
  #procs = new Map()

  start(name, path, command) {
    const existing = this.#procs.get(name)
    if (existing?.status === Status.RUNNING) return

    const child = spawnCmd(command, path)
    this.#procs.set(name, { proc: child, status: Status.RUNNING, command, path, startTime: Date.now() })

    child.on('error', err => {
      const entry = this.#procs.get(name)
      if (entry) entry.status = Status.ERROR
      this.emit('log', { name, line: err.message, level: 'error' })
      this.emit('status', { name, status: Status.ERROR })
    })

    child.stdout?.on('data', data => {
      for (const line of data.toString().split('\n')) {
        if (line.trim()) this.emit('log', { name, line: line.trimEnd(), level: 'info' })
      }
    })
    child.stderr?.on('data', data => {
      for (const line of data.toString().split('\n')) {
        if (line.trim()) this.emit('log', { name, line: line.trimEnd(), level: 'error' })
      }
    })

    child.on('exit', code => {
      const entry = this.#procs.get(name)
      if (entry && entry.status !== Status.STOPPED) {
        entry.status = code === 0 ? Status.STOPPED : Status.ERROR
        this.emit('status', { name, status: entry.status })
      }
    })

    this.emit('status', { name, status: Status.RUNNING })
  }

  stop(name) {
    const entry = this.#procs.get(name)
    if (!entry) return
    entry.status = Status.STOPPED
    killProc(entry.proc)
    this.emit('status', { name, status: Status.STOPPED })
  }

  restart(name, path, command) {
    this.stop(name)
    setTimeout(() => this.start(name, path, command), 800)
  }

  stopAll() {
    for (const [name] of this.#procs) this.stop(name)
  }

  /**
   * Returns a promise that resolves when all running processes have stopped
   */
  onAllStopped(timeout = 10000) {
    return new Promise(resolve => {
      const timer = setTimeout(resolve, timeout)

      const check = () => {
        const allStopped = [...this.#procs.values()].every(
          e => e.status === Status.STOPPED || e.status === Status.ERROR
        )
        if (allStopped) {
          clearTimeout(timer)
          resolve()
        } else {
          setTimeout(check, 100)
        }
      }
      setTimeout(check, 500) // Give processes time to respond to kill
    })
  }

  getUptime(name) {
    const entry = this.#procs.get(name)
    if (!entry || entry.status !== Status.RUNNING || !entry.startTime) return null
    return Date.now() - entry.startTime
  }

  /**
   * Force-kill whatever process is listening on a given port.
   * Returns { killed, msg } for UI feedback.
   * @param {number|string} port
   * @returns {{ killed: boolean, msg: string }}
   */
  forceKillPort(port) {
    if (IS_WIN) {
      try {
        const out = execSync(`netstat -ano | findstr :${port}`, {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        })
        const pids = new Set()
        for (const line of out.split('\n')) {
          const parts = line.trim().split(/\s+/)
          if (parts.length > 4 && parts[1]?.includes(`:${port}`)) pids.add(parts[4])
        }
        for (const pid of pids) {
          try { execSync(`taskkill /pid ${pid} /f`, { stdio: 'ignore' }) } catch {}
        }
        if (pids.size > 0) return { killed: true, msg: `Killed ${pids.size} process(es) on port ${port}` }
      } catch {}
      return { killed: false, msg: `Nothing found on port ${port}` }
    }

    // Unix: try multiple methods to find + kill
    let pids = []

    // Method 1: lsof (most common)
    try {
      const out = execSync(`lsof -ti :${port} 2>/dev/null`, {
        encoding: 'utf8', timeout: 3000,
      })
      pids = out.trim().split('\n').filter(Boolean)
    } catch {}

    // Method 2: ss -tlnp (modern Linux, no root needed for own processes)
    if (pids.length === 0) {
      try {
        const out = execSync(`ss -tlnp "sport = :${port}" 2>/dev/null`, {
          encoding: 'utf8', timeout: 3000,
        })
        // Parse pid=NNNN from ss output
        for (const m of out.matchAll(/pid=(\d+)/g)) pids.push(m[1])
      } catch {}
    }

    if (pids.length > 0) {
      for (const pid of pids) {
        try { execSync(`kill -9 ${pid} 2>/dev/null`, { stdio: 'ignore' }) } catch {}
      }
      return { killed: true, msg: `Killed ${pids.length} process(es) on port ${port}` }
    }

    // Method 3: fuser -k (simple fallback)
    try {
      execSync(`fuser -k ${port}/tcp 2>/dev/null`, { stdio: 'ignore', timeout: 3000 })
      return { killed: true, msg: `Killed process(es) on port ${port} (fuser)` }
    } catch {}

    return { killed: false, msg: `Nothing found on port ${port}` }
  }

  getStatus(name) {
    return this.#procs.get(name)?.status ?? Status.STOPPED
  }
}
