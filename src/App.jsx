import React, { useState, useEffect, useCallback, useMemo } from 'react'
import { Box, Text, useInput, useApp } from 'ink'
import { Status } from './process.js'
import { resolve } from 'path'
import { homedir } from 'os'
import clipboard from 'clipboardy'
import { detectPortFromCommand } from './config.js'

const MAX_LOGS = 300
const TERM_ROWS = process.stdout.rows || 40
const VISIBLE_LOG_LINES = Math.min(30, Math.max(5, Math.floor(TERM_ROWS / 2)))

/** Shared selector: same subset rendered in the log panel, with scroll offset */
const getVisibleLogs = (logs, offset = 0) => {
  const end = logs.length - offset
  const start = Math.max(0, end - VISIBLE_LOG_LINES)
  return logs.slice(start, end)
}

const expandPath = p => p.startsWith('~') ? resolve(homedir(), p.slice(2)) : resolve(p)

const STATUS_COLOR = {
  [Status.RUNNING]: 'green',
  [Status.STOPPED]: 'gray',
  [Status.ERROR]:   'red',
}
const STATUS_ICON = {
  [Status.RUNNING]: '●',
  [Status.STOPPED]: '○',
  [Status.ERROR]:   '✕',
}

function HelpOverlay({ onClose }) {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={3} paddingY={1} alignSelf="center" marginTop={2}>
      <Text bold color="cyan">  Ayuda — Atajos de teclado</Text>
      <Text> </Text>
      <Text>  <Text color="white">↑↓ / kj</Text>    Navegar entre servicios</Text>
      <Text>  <Text color="white">space</Text>      Iniciar/Detener servicio o folder</Text>
      <Text>  <Text color="white">r</Text>          Reiniciar servicio</Text>
      <Text>  <Text color="white">e</Text>          Expandir/colapsar folder</Text>
      <Text>  <Text color="white">/</Text>          Buscar/filtrar servicios</Text>
      <Text>  <Text color="white">PgUp/PgDn</Text>  Scroll en logs</Text>
      <Text>  <Text color="white">l / tab</Text>    Ir al final de los logs</Text>
      <Text>  <Text color="white">y</Text>          Copiar logs al portapapeles</Text>
      <Text>  <Text color="white">K</Text>          Matar puerto del servicio</Text>
      <Text>  <Text color="white">p</Text>          Matar cualquier puerto</Text>
      <Text>  <Text color="white">q / ^C</Text>     Salir</Text>
      <Text>  <Text color="white">?</Text>          Mostrar esta ayuda</Text>
      <Text> </Text>
      <Text dimColor>{'─'.repeat(34)}</Text>
      <Text> </Text>
      <Text dimColor>  Presiona cualquier tecla para cerrar</Text>
    </Box>
  )
}

function ConfirmQuit({ runningServices, onConfirm, onCancel }) {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={3} paddingY={1} alignSelf="center" marginTop={4}>
      <Text bold color="yellow">  Confirmar salida</Text>
      <Text> </Text>
      <Text>Se detendrán los siguientes servicios:</Text>
      <Text> </Text>
      {runningServices.map(svc => (
        <Text key={svc.name} color="green">
          {'  '}● {svc.name}{svc.port ? <Text color="gray">:{svc.port}</Text> : null}
        </Text>
      ))}
      <Text> </Text>
      <Text dimColor>{'─'.repeat(36)}</Text>
      <Text> </Text>
      <Box gap={4}>
        <Text bold color="red">  [s] Sí, cerrar todo</Text>
        <Text dimColor>[n] Cancelar</Text>
      </Box>
    </Box>
  )
}

function KillPortInput({ value }) {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="red" paddingX={3} paddingY={1} alignSelf="center" marginTop={4}>
      <Text bold color="red">  Kill port</Text>
      <Text> </Text>
      <Text>Enter port number to kill:</Text>
      <Text> </Text>
      <Text bold color="yellow">  {value || '...'}</Text>
      <Text> </Text>
      <Text dimColor>{'─'.repeat(30)}</Text>
      <Text dimColor>  Enter to execute · Esc to cancel</Text>
    </Box>
  )
}

/** @param {{ services: import('./config.js').Service[], folders?: import('./config.js').Folder[], manager: import('./process.js').ProcessManager }} */
export default function App({ services, folders, manager }) {
  const { exit } = useApp()
  const [expandedFolders, setExpandedFolders] = useState(() =>
    folders ? Object.fromEntries(folders.map(f => [f.name, true])) : {}
  )
  const [cursor, setCursor]         = useState(0)
  const [statuses, setStatuses]     = useState(() =>
    Object.fromEntries(services.map(s => [s.name, s.essential ? Status.RUNNING : Status.STOPPED]))
  )
  const [logs, setLogs]             = useState(() => Object.fromEntries(services.map(s => [s.name, []])))
  const [logScrollOffset, setLogScrollOffset] = useState(0)
  const [confirming, setConfirming] = useState(false)
  const [copyStatus, setCopyStatus] = useState(null) // {ok: boolean, msg: string} | null
  const [searchMode, setSearchMode] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [showHelp, setShowHelp] = useState(false)
  const [killStatus, setKillStatus] = useState(null) // {ok: boolean, msg: string} | null
  const [killPortMode, setKillPortMode] = useState(false)
  const [killPortInput, setKillPortInput] = useState('')

  // Build hierarchical view model — tree order: folder → its services → next folder → ...
  const viewItems = useMemo(() => {
    const items = []
    const inFolders = new Set(folders?.flatMap(f => f.services?.map(s => s.name)) ?? [])

    if (folders?.length) {
      for (const folder of folders) {
        items.push({ type: 'folder', folder, depth: 0 })
        for (const fSvc of folder.services ?? []) {
          // Reference full service definition from the master list
          const fullSvc = services.find(s => s.name === fSvc.name) ?? fSvc
          items.push({ type: 'service', service: fullSvc, folderName: folder.name, depth: 1 })
        }
      }
    }

    // Ungrouped services at the end
    for (const svc of services) {
      if (!inFolders.has(svc.name)) {
        items.push({ type: 'service', service: svc, depth: 0 })
      }
    }

    return items
  }, [services, folders])

  const visibleItems = useMemo(() => {
    if (!folders?.length) return viewItems
    return viewItems.filter(item => {
      if (item.type === 'folder') return true
      if (item.depth > 0) return expandedFolders[item.folderName]
      return true
    })
  }, [viewItems, folders, expandedFolders])

  // Filter items by search query (feature 7)
  const filteredItems = useMemo(() => {
    if (!searchQuery) return visibleItems
    const q = searchQuery.toLowerCase()
    return visibleItems.filter(item =>
      item.type === 'folder' || item.service.name.toLowerCase().includes(q)
    )
  }, [visibleItems, searchQuery])

  // Clamp cursor when filtered list shrinks
  useEffect(() => {
    if (cursor >= filteredItems.length) {
      setCursor(Math.max(0, filteredItems.length - 1))
    }
  }, [filteredItems.length])

  useEffect(() => {
    // Batch status updates: multiple rapid events → single render
    let batch = {}
    let timer = null
    const flush = () => {
      setStatuses(prev => ({ ...prev, ...batch }))
      batch = {}
      timer = null
    }

    manager.on('status', ({ name, status }) => {
      batch[name] = status
      if (!timer) timer = setTimeout(flush, 50)
    })
    manager.on('log', ({ name, line, level }) => {
      setLogs(prev => {
        const next = [...(prev[name] ?? []), { text: line, level: level || 'info' }]
        return { ...prev, [name]: next.length > MAX_LOGS ? next.slice(-MAX_LOGS) : next }
      })
    })
  }, [])

  const doExit = useCallback(() => {
    manager.stopAll()
    setTimeout(() => exit(), 100)
  }, [])

  const toggleService = useCallback(idx => {
    const item = filteredItems[idx]
    if (!item || item.type !== 'service') return
    const svc = item.service
    const current = manager.getStatus(svc.name)
    if (current === Status.RUNNING) {
      manager.stop(svc.name)
    } else {
      manager.start(svc.name, expandPath(svc.path), svc.command)
    }
  }, [filteredItems])

  const toggleFolder = useCallback(idx => {
    const item = filteredItems[idx]
    if (!item || item.type !== 'folder') return
    const folder = item.folder
    setExpandedFolders(prev => ({ ...prev, [folder.name]: !prev[folder.name] }))
  }, [filteredItems])

  const toggleFolderServices = useCallback(idx => {
    const item = filteredItems[idx]
    if (!item || item.type !== 'folder') return
    const folder = item.folder
    const folderSvcs = folder.services ?? []

    // Toggle all services in folder based on first service state
    if (folderSvcs.length === 0) return
    const firstSvc = folderSvcs[0]
    const firstRunning = manager.getStatus(firstSvc.name) === Status.RUNNING

    for (const svc of folderSvcs) {
      if (firstRunning) {
        manager.stop(svc.name)
      } else {
        manager.start(svc.name, expandPath(svc.path), svc.command)
      }
    }
  }, [filteredItems])

  const activeItem = filteredItems[cursor]
  const activeLogs = activeItem?.type === 'service' ? logs[activeItem.service.name] ?? [] : []
  const visibleLogs = getVisibleLogs(activeLogs, logScrollOffset)
  const hasLogsAbove = activeLogs.length > VISIBLE_LOG_LINES + logScrollOffset
  const runningServices = services.filter(s => statuses[s.name] === Status.RUNNING)

  const copyToClipboard = useCallback(() => {
    const visible = getVisibleLogs(activeLogs, logScrollOffset)
    if (visible.length === 0) {
      setCopyStatus({ ok: false, msg: 'No logs to copy' })
      setTimeout(() => setCopyStatus(null), 2000)
      return
    }
    const text = visible.map(l => l.text ?? l).join('\n')
    try {
      clipboard.writeSync(text)
      setCopyStatus({ ok: true, msg: `Copied ${visible.length} lines` })
    } catch {
      setCopyStatus({ ok: false, msg: 'Failed to copy' })
    }
    setTimeout(() => setCopyStatus(null), 2000)
  }, [activeLogs, logScrollOffset])

  // Reset scroll offsets when navigating to different service
  useEffect(() => {
    setLogScrollOffset(0)
  }, [cursor])

  useInput((input, key) => {
    if (showHelp) { setShowHelp(false); return }

    if (confirming) {
      if (input === 's' || input === 'S') doExit()
      if (input === 'n' || input === 'N' || key.escape) setConfirming(false)
      return
    }

    if (searchMode) {
      if (key.escape || input === '\r') { setSearchMode(false); setSearchQuery(''); return }
      if (key.backspace || key.delete) { setSearchQuery(q => q.slice(0, -1)); return }
      if (input && input.length === 1 && !key.ctrl && !key.meta) { setSearchQuery(q => q + input); return }
      return
    }

    if (killPortMode) {
      if (key.escape) { setKillPortMode(false); setKillPortInput(''); return }
      if (key.return || key.enter || input === '\r') {
        if (killPortInput) {
          const port = parseInt(killPortInput, 10)
          const result = manager.forceKillPort(port)
          setKillStatus({ ok: result.killed, msg: result.msg })
          setTimeout(() => setKillStatus(null), 4000)
        }
        setKillPortMode(false); setKillPortInput('')
        return
      }
      if (key.backspace || key.delete) { setKillPortInput(p => p.slice(0, -1)); return }
      if (input >= '0' && input <= '9') { setKillPortInput(p => p + input); return }
      return
    }

    if (input === 'p' || (key.ctrl && input === 'p')) { setKillPortMode(true); setKillPortInput(''); return }
    if (input === '?') { setShowHelp(true); return }
    if (input === 'q' || (key.ctrl && input === 'c')) { setConfirming(true); return }
    if (input === '/') { setSearchMode(true); setSearchQuery(''); return }

    if (key.upArrow   || input === 'k') setCursor(c => Math.max(0, c - 1))
    if (key.downArrow || input === 'j') setCursor(c => Math.min(filteredItems.length - 1, c + 1))
    if (key.pageUp)   setLogScrollOffset(o => Math.min(o + VISIBLE_LOG_LINES, Math.max(0, activeLogs.length - VISIBLE_LOG_LINES)))
    if (key.pageDown) setLogScrollOffset(o => Math.max(0, o - VISIBLE_LOG_LINES))

    if (input === ' ') {
      const item = filteredItems[cursor]
      if (item?.type === 'folder') toggleFolderServices(cursor)
      else toggleService(cursor)
    }
    if (input === 'r') {
      const item = filteredItems[cursor]
      if (item?.type === 'service') {
        const s = item.service
        manager.restart(s.name, expandPath(s.path), s.command)
      }
    }
    if (input === 'e') {
      const item = filteredItems[cursor]
      if (item?.type === 'folder') toggleFolder(cursor)
    }
    if (key.tab || input === 'l') setLogScrollOffset(0)
    if (input === 'y') copyToClipboard()
    if (input === 'K') {
      const item = filteredItems[cursor]
      if (item?.type === 'service') {
        const svc = item.service
        let port = svc.port
        if (port == null) port = detectPortFromCommand(svc.command)
        if (port == null) {
          setKillStatus({ ok: false, msg: `No port for ${svc.name} — add port: to YAML or use --urls` })
          setTimeout(() => setKillStatus(null), 4000)
          return
        }
        const result = manager.forceKillPort(port)
        setKillStatus({ ok: result.killed, msg: result.msg })
        setTimeout(() => setKillStatus(null), 4000)
      }
    }
  })

  if (showHelp) {
    return <HelpOverlay onClose={() => setShowHelp(false)} />
  }

  if (killPortMode) {
    return <KillPortInput value={killPortInput} />
  }

  if (confirming) {
    return <ConfirmQuit runningServices={runningServices} onConfirm={doExit} onCancel={() => setConfirming(false)} />
  }

  return (
    <Box flexDirection="column" flexGrow={1}>
      <Box flexDirection="row" flexGrow={1} height={TERM_ROWS - 3} overflow="hidden">

        <Box flexDirection="column" paddingX={1} width={38} flexShrink={0}>
          <Text bold color="magenta">  microfronts</Text>
          {searchQuery ? (
            <Text color="yellow">  /{searchQuery}</Text>
          ) : null}
          <Text> </Text>
          {filteredItems.map((item, i) => {
            const selected = i === cursor
            if (item.type === 'folder') {
              const folder = item.folder
              const isExpanded = expandedFolders[folder.name] ?? true
              const folderSvcs = folder.services ?? []
              const runningCount = folderSvcs.filter(s => statuses[s.name] === Status.RUNNING).length
              const totalCount = folderSvcs.length
              return (
                <Box key={folder.name}>
                  <Text backgroundColor={selected ? '#1e1e2e' : undefined} bold={selected}>
                    {' '}
                    <Text color="cyan">{isExpanded ? '▼' : '▶'}</Text>
                    {' '}
                    <Text color={selected ? 'white' : 'cyan'} bold>📁 {folder.name}</Text>
                    {totalCount > 0 && (
                      <Text color="gray" dimColor> ({runningCount}/{totalCount})</Text>
                    )}
                  </Text>
                </Box>
              )
            }
            const svc = item.service
            const st = statuses[svc.name] ?? Status.STOPPED
            return (
              <Box key={svc.name} paddingLeft={item.depth * 2}>
                <Text backgroundColor={selected ? '#1e1e2e' : undefined} bold={selected}>
                  {' '}
                  <Text color={STATUS_COLOR[st]}>{STATUS_ICON[st]}</Text>
                  {' '}
                  <Text color={selected ? 'white' : 'gray'}>{svc.name.padEnd(16)}</Text>
                  {svc.port ? <Text color="cyan" dimColor>:{svc.port}</Text> : null}
                  {' '}
                  {svc.essential
                    ? <Text color="cyan" dimColor>core</Text>
                    : null
                  }
                </Text>
              </Box>
            )
          })}
          <Text> </Text>
          <Text dimColor>{'─'.repeat(32)}</Text>
          <Text dimColor> ↑↓  navegar</Text>
          <Text dimColor> spc toggle</Text>
          <Text dimColor>  r  restart</Text>
          <Text dimColor>  e  expand/collapse</Text>
          <Text dimColor>  /  buscar</Text>
          <Text dimColor> PgU/D scroll logs</Text>
          <Text dimColor>  l  ir a fin logs</Text>
          <Text dimColor>  K  kill port svc</Text>
          <Text dimColor>  p  kill port any</Text>
          <Text dimColor>  q  salir</Text>
          <Text dimColor>  ?  ayuda</Text>
        </Box>

        <Box flexDirection="column" paddingX={1} flexGrow={1} overflow="hidden">
          <Text bold color={logScrollOffset > 0 ? 'magenta' : 'gray'}>
            {`  logs: ${activeItem?.type === 'service' ? activeItem.service.name : ''}`}
            {activeItem?.type === 'service' ? `  ${activeItem.service.command}` : ''}
            {logScrollOffset > 0 ? ` [↑${logScrollOffset}]` : ''}
          </Text>
          <Text> </Text>
          {visibleLogs.map((entry, i) => {
            const raw = typeof entry === 'string' ? entry : entry.text
            const isError = typeof entry === 'object' && entry.level === 'error'
            return (
              <Text key={i} color={isError ? 'red' : undefined} dimColor={!isError} wrap="wrap">{raw}</Text>
            )
          })}
          {copyStatus && (
            <Text color={copyStatus.ok ? 'green' : 'red'}>
              {copyStatus.ok ? '✓' : '✕'} {copyStatus.msg}
            </Text>
          )}
          {killStatus && (
            <Text color={killStatus.ok ? 'green' : 'yellow'}>
              {killStatus.ok ? '!' : '○'} {killStatus.msg}
            </Text>
          )}
        </Box>

      </Box>

      <Box paddingX={2}>
        {(() => {
          const running = services.filter(s => statuses[s.name] === Status.RUNNING)
          const stopped = services.filter(s => statuses[s.name] === Status.STOPPED)
          const errors  = services.filter(s => statuses[s.name] === Status.ERROR)
          const chunks = []
          if (running.length) chunks.push(<Text key="r" color="green">● {running.length} running</Text>)
          if (stopped.length) chunks.push(<Text key="s" color="gray">○ {stopped.length} stopped</Text>)
          if (errors.length) chunks.push(<Text key="e" color="red">✕ {errors.length} error</Text>)
          return chunks.flatMap((chunk, i) => i > 0 ? [<Text key={`s${i}`} dimColor> · </Text>, chunk] : [chunk])
        })()}
      </Box>
    </Box>
  )
}
