/**
 * Minimal `electron-log` replacement for the headless server: same `transports`
 * surface used by `src/main/logger.ts`, writing to both stdout (docker logs) and
 * the resolved log file.
 */
import fs from 'node:fs'
import path from 'node:path'

type Level = 'info' | 'debug' | 'warn' | 'error'

const LEVEL_ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 }

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0')
}

function stamp(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

const fileTransport = {
  level: 'info' as Level,
  format: '[{y}-{m}-{d} {h}:{i}:{s}.{ms}] [{level}] {text}',
  resolvePathFn: (): string => path.join(process.env['CCTVDL_CONFIG_DIR'] || '/data', 'cctvdl.log')
}

const consoleTransport = {
  level: 'info' as Level,
  format: '[{y}-{m}-{d} {h}:{i}:{s}.{ms}] [{level}] {text}'
}

function write(level: Level, args: unknown[]): void {
  const text = args.map(a => {
    if (typeof a === 'string') return a
    if (a instanceof Error) return a.stack || a.message
    try { return JSON.stringify(a) } catch { return String(a) }
  }).join(' ')
  const line = `[${stamp(new Date())}] [${level}] ${text}`

  if (LEVEL_ORDER[level] >= LEVEL_ORDER[consoleTransport.level]) {
    const out = level === 'error' || level === 'warn' ? process.stderr : process.stdout
    out.write(line + '\n')
  }
  if (LEVEL_ORDER[level] >= LEVEL_ORDER[fileTransport.level]) {
    try {
      const file = fileTransport.resolvePathFn()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.appendFileSync(file, line + '\n', 'utf-8')
    } catch {
      // Never let logging break a download.
    }
  }
}

const log = {
  transports: { file: fileTransport, console: consoleTransport },
  info: (...args: unknown[]) => write('info', args),
  debug: (...args: unknown[]) => write('debug', args),
  warn: (...args: unknown[]) => write('warn', args),
  error: (...args: unknown[]) => write('error', args)
}

export default log
