/**
 * Headless Web server for cctvdl.
 *
 * Reuses the desktop app's business layer (browser/API/download pipeline) and
 * exposes it over HTTP: JSON-RPC for commands, Server-Sent Events for progress,
 * plus a directory browser for the "save to" settings. The Vue renderer is served
 * as a static SPA, so the same UI runs in a browser.
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { ConfigStore } from '../main/config'
import { CctvApiService } from '../main/api/cctv'
import { BrowseService } from '../main/api/browse'
import { SegmentDecryptor, createDefaultDecrypt } from '../main/download/decryptor'
import { Finalizer } from '../main/download/finalizer'
import { DownloadCoordinator } from '../main/download/coordinator'
import { createHandlers, type HandlerEnv, type HandlerMap } from '../main/handlers'
import { logger, setLogLevel, setLogPath } from '../main/logger'
import { ffmpegPath } from '../main/download/ffmpeg'
import { getProgramListSource } from '../shared/programs'
import type { DownloadJob } from '../shared/types'

declare const __APP_VERSION__: string

const VERSION = process.env['CCTVDL_VERSION'] || __APP_VERSION__ || '0.0.0'
const PORT = Number(process.env['PORT'] || 8080)
const HOST = process.env['CCTVDL_HOST'] || '0.0.0.0'
const CONFIG_DIR = process.env['CCTVDL_CONFIG_DIR'] || '/data'
const DOWNLOAD_DIR = process.env['CCTVDL_DOWNLOAD_DIR'] || '/downloads'
const RESOURCE_DIR = path.resolve(process.env['CCTVDL_RESOURCE_DIR'] || path.join(__dirname, '..', 'resources'))
const WEB_DIR = path.resolve(process.env['CCTVDL_WEB_DIR'] || path.join(__dirname, '..', 'web'))

// Shared modules resolve bundled assets via `process.resourcesPath`; point it at
// the image's resources folder so decrypt scripts are found.
;(process as unknown as { resourcesPath: string }).resourcesPath = RESOURCE_DIR
process.env['CCTVDL_DECRYPT_DIR'] ||= path.join(RESOURCE_DIR, 'decrypt')

fs.mkdirSync(CONFIG_DIR, { recursive: true })
fs.mkdirSync(DOWNLOAD_DIR, { recursive: true })

// ─── Services ──────────────────────────────────────────────────────────────
const config = new ConfigStore()
const settings = config.getSettings()
setLogLevel(settings.logLevel)
if (settings.logPath) setLogPath(settings.logPath)

const api = new CctvApiService()
const browse = new BrowseService()
const decryptor = new SegmentDecryptor(createDefaultDecrypt(), settings.threadCount)
const finalizer = new Finalizer()
const coordinator = new DownloadCoordinator(api, decryptor, finalizer, config)

// ─── Event fan-out (SSE) ───────────────────────────────────────────────────
const clients = new Set<http.ServerResponse>()

function writeEvent(res: http.ServerResponse, channel: string, payload?: unknown): void {
  if (res.writableEnded) return
  try {
    res.write(`data: ${JSON.stringify({ channel, payload })}\n\n`)
  } catch {
    clients.delete(res)
  }
}

function broadcast(channel: string, payload?: unknown): void {
  for (const res of clients) writeEvent(res, channel, payload)
}

const env: HandlerEnv = {
  send: broadcast,
  // The browser owns file picking/downloading; the UI uses the *-data endpoints.
  pickJsonFile: async () => { throw new Error('Web 端不支持直接打开本地文件，请使用浏览器导入') },
  saveJsonFile: async () => { throw new Error('Web 端不支持写入本地文件，请使用浏览器导出') },
  selectDirectory: async () => { throw new Error('Web 端请使用目录浏览接口') },
  openPath: async () => { /* files live on the host; nothing to open */ },
  revealFile: async () => { /* same as above */ },
  openUrl: async () => { /* the browser opens links itself */ },
  checkClipboardNow: () => { /* no clipboard in the browser */ }
}

const handlers: HandlerMap = createHandlers(coordinator, browse, config, env)

// ─── Filesystem browser (settings: choose / download / create folder) ───────
const ALLOWED_ROOTS = [DOWNLOAD_DIR, CONFIG_DIR]

function isInsideAllowedRoot(target: string): boolean {
  const resolved = path.resolve(target)
  return ALLOWED_ROOTS.some(root => {
    const base = path.resolve(root)
    return resolved === base || resolved.startsWith(base + path.sep)
  })
}

function listDirs(target?: string): {
  path: string
  parent: string | null
  dirs: Array<{ name: string; path: string }>
  writable: boolean
} {
  const resolved = path.resolve(target && target.trim() ? target : DOWNLOAD_DIR)
  if (!isInsideAllowedRoot(resolved)) throw new Error('只能浏览挂载的视频/配置目录')
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(resolved, { withFileTypes: true })
  } catch {
    throw new Error(`目录不存在或无法读取：${resolved}`)
  }
  const dirs = entries
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => ({ name: entry.name, path: path.join(resolved, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  let writable = false
  try {
    fs.accessSync(resolved, fs.constants.W_OK)
    writable = true
  } catch { /* read-only mount */ }
  const parent = ALLOWED_ROOTS.some(root => path.resolve(root) === resolved) ? null : path.dirname(resolved)
  return { path: resolved, parent, dirs, writable }
}

function makeDir(parentInput: string, nameInput: string): string {
  const parent = path.resolve(parentInput || DOWNLOAD_DIR)
  if (!isInsideAllowedRoot(parent)) throw new Error('只能在挂载目录内创建文件夹')
  const name = (nameInput || '').replace(/[/\\:*?"<>|\x00-\x1f]/g, '').trim()
  if (!name || name === '.' || name === '..') throw new Error('文件夹名称不合法')
  const target = path.join(parent, name)
  fs.mkdirSync(target, { recursive: true })
  return target
}

// ─── Queue snapshot for freshly connected clients ───────────────────────────
function queueSnapshot(res: http.ServerResponse): void {
  const pending = config.getPendingJobs()
  if (!pending.length) return
  writeEvent(res, 'batch-started', {
    total: pending.length,
    jobs: pending.map((job: DownloadJob) => ({ id: job.id, title: job.title, guid: job.guid }))
  })
}

// ─── New-content check (favorited programmes) ──────────────────────────────
let lastNewContentCheck = 0
async function maybeCheckNewContent(): Promise<void> {
  if (Date.now() - lastNewContentCheck < 10 * 60 * 1000) return
  lastNewContentCheck = Date.now()
  const programs = config.getPrograms().filter(p => p.favoritedAt != null)
  if (!programs.length) return
  const history = new Set(config.getDownloadHistory().map(entry => entry.guid))
  const now = new Date()
  const month = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`
  await Promise.allSettled(programs.map(async program => {
    const source = getProgramListSource(program)
    const list = source.type === 'album'
      ? await browse.getLatestAlbumVideos(source.id, source.serviceId)
      : await browse.getColumnVideoList(source.id, 1, month)
    const newCount = list.filter(v => !history.has(v.guid)).length
    if (newCount > 0) broadcast('new-content', { columnId: program.columnId, count: newCount })
  }))
}

// ─── HTTP helpers ──────────────────────────────────────────────────────────
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store'
  })
  res.end(data)
}

async function readBody(req: http.IncomingMessage, limitBytes = 50 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limitBytes) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
    req.on('error', reject)
  })
}

function serveStatic(res: http.ServerResponse, urlPath: string): void {
  const decoded = decodeURIComponent(urlPath.split('?')[0])
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '')
  const target = path.resolve(WEB_DIR, relative)
  if (!(target === WEB_DIR || target.startsWith(WEB_DIR + path.sep))) {
    res.writeHead(403).end('Forbidden')
    return
  }
  let file = target
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    // SPA fallback: unknown paths render the app shell.
    file = path.join(WEB_DIR, 'index.html')
    if (!fs.existsSync(file)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Web UI 未构建')
      return
    }
  }
  const ext = path.extname(file).toLowerCase()
  const isHtml = ext === '.html'
  const headers: http.OutgoingHttpHeaders = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': isHtml ? 'no-cache' : 'public, max-age=31536000, immutable'
  }
  res.writeHead(200, headers)
  fs.createReadStream(file).pipe(res)
}

// ─── RPC dispatcher ────────────────────────────────────────────────────────
const extraHandlers: HandlerMap = {
  'fs-list': (target?: string) => listDirs(target),
  'fs-mkdir': (parent: string, name: string) => makeDir(parent, name)
}

const allHandlers: HandlerMap = { ...handlers, ...extraHandlers }

async function handleRpc(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let payload: { method?: unknown; args?: unknown }
  try {
    payload = JSON.parse(await readBody(req))
  } catch (err) {
    sendJson(res, 400, { ok: false, error: `请求解析失败：${err instanceof Error ? err.message : err}` })
    return
  }
  const method = typeof payload.method === 'string' ? payload.method : ''
  const fn = allHandlers[method]
  if (!fn) {
    sendJson(res, 404, { ok: false, error: `未知接口：${method}` })
    return
  }
  const args = Array.isArray(payload.args) ? payload.args : []
  try {
    const result = await fn(...args)
    sendJson(res, 200, { ok: true, result: result === undefined ? null : result })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logger.warn(`rpc ${method} failed: ${message}`)
    sendJson(res, 200, { ok: false, error: message })
  }
}

// ─── Server ────────────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  const started = Date.now()
  const urlPath = (req.url || '/').split('?')[0]
  res.on('finish', () => {
    if (settings.logLevel === 'debug') {
      logger.debug(`${req.method} ${urlPath} ${res.statusCode} ${Date.now() - started}ms`)
    }
  })

  if (urlPath === '/api/health') {
    sendJson(res, 200, {
      ok: true,
      version: VERSION,
      uptimeSeconds: Math.round(process.uptime()),
      downloadDir: DOWNLOAD_DIR,
      configDir: CONFIG_DIR
    })
    return
  }

  if (urlPath === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    })
    res.write(': connected\n\n')
    clients.add(res)
    queueSnapshot(res)
    void maybeCheckNewContent().catch(() => { /* network may be unavailable */ })
    req.on('close', () => clients.delete(res))
    return
  }

  if (urlPath === '/api/rpc') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: '请使用 POST' })
      return
    }
    void handleRpc(req, res)
    return
  }

  if (urlPath.startsWith('/api/')) {
    sendJson(res, 404, { ok: false, error: '未知接口' })
    return
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end('Method Not Allowed')
    return
  }
  serveStatic(res, urlPath)
})

const heartbeat = setInterval(() => {
  for (const res of clients) {
    if (res.writableEnded) clients.delete(res)
    else res.write(': ping\n\n')
  }
}, 15_000)
heartbeat.unref()

// Apply the persisted concurrency/quality settings before any job can run.
coordinator.setConcurrentVideos(settings.concurrentVideos ?? 1)

// Resume jobs persisted before the last restart (progress events flow to any
// client that connects later via the queue snapshot).
const pending = config.getPendingJobs()
if (pending.length > 0) {
  logger.info(`Resuming ${pending.length} pending job(s) from previous session`)
  coordinator.resumePending(pending)
}

// Warn early (once) when the ffmpeg binary cannot run, so failures are not
// mistaken for network errors.
const ffmpeg = spawnSync(ffmpegPath(), ['-version'], { encoding: 'utf-8', timeout: 15_000 })
if (ffmpeg.error || ffmpeg.status !== 0) {
  logger.error(`ffmpeg unavailable at ${ffmpegPath()}: ${ffmpeg.error?.message || ffmpeg.stderr?.slice(0, 200)}`)
} else {
  logger.info(`ffmpeg ready: ${ffmpegPath()}`)
}

server.listen(PORT, HOST, () => {
  logger.info(`cctvdl web server ${VERSION} listening on http://${HOST}:${PORT} (downloads: ${DOWNLOAD_DIR}, config: ${CONFIG_DIR})`)
})

function shutdown(signal: string): void {
  logger.info(`received ${signal}, shutting down`)
  clearInterval(heartbeat)
  for (const res of clients) {
    try { res.end() } catch { /* already closed */ }
  }
  clients.clear()
  coordinator.shutdown()
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 5000).unref()
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('unhandledRejection', (reason) => {
  logger.error(`unhandled rejection: ${reason instanceof Error ? reason.stack || reason.message : reason}`)
})
process.on('uncaughtException', (err) => {
  logger.error(`uncaught exception: ${err.stack || err.message}`)
})
