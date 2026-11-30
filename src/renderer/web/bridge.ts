/**
 * Browser implementation of `window.cctvdlApi`.
 *
 * The Electron renderer talks to the main process through a preload bridge.
 * Under the desktop build that bridge is installed before this module runs, so
 * everything below is skipped. In a plain browser there is no preload, and this
 * module supplies the same API backed by the HTTP/SSE server (src/server).
 */
import { ElMessage, ElMessageBox } from 'element-plus'
import type {
  CctvdlApi, ProgramInfo, VideoInfo, Settings, DownloadJob, Quality,
  DownloadEstimateInput, ListVideosOptions
} from '../../shared/types'

async function rpc<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
  let res: Response
  try {
    res = await fetch('/api/rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ method, args })
    })
  } catch {
    throw new Error('无法连接服务端，请确认容器仍在运行')
  }
  if (!res.ok) throw new Error(`服务端返回 ${res.status}`)
  const data = await res.json() as { ok: boolean; result?: T; error?: string }
  if (!data.ok) throw new Error(data.error || '操作失败')
  return data.result as T
}

// ─── Server-sent events ────────────────────────────────────────────────────
const channelListeners = new Map<string, Set<(payload: unknown) => void>>()
let eventSource: EventSource | null = null

function ensureEvents(): void {
  if (eventSource) return
  eventSource = new EventSource('/api/events')
  eventSource.onmessage = (event) => {
    try {
      const { channel, payload } = JSON.parse(event.data) as { channel: string; payload: unknown }
      channelListeners.get(channel)?.forEach(cb => cb(payload))
    } catch {
      // Ignore malformed frames (heartbeats are comments, not messages).
    }
  }
}

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  ensureEvents()
  const set = channelListeners.get(channel) || new Set<(payload: unknown) => void>()
  channelListeners.set(channel, set)
  const handler = cb as (payload: unknown) => void
  set.add(handler)
  return () => { set.delete(handler) }
}

// ─── Local file import / export (browser-owned) ───────────────────────────
function pickJsonFile(): Promise<unknown | null> {
  return new Promise(resolve => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json,application/json'
    input.style.display = 'none'
    document.body.appendChild(input)

    let settled = false
    const finish = (value: unknown | null): void => {
      if (settled) return
      settled = true
      window.removeEventListener('focus', onFocus)
      input.remove()
      resolve(value)
    }
    // The focus heuristic covers browsers without a `cancel` event.
    const onFocus = (): void => {
      setTimeout(() => { if (!input.files?.length) finish(null) }, 400)
    }
    input.addEventListener('change', () => {
      const file = input.files?.[0]
      if (!file) { finish(null); return }
      file.text().then(text => {
        try { finish(JSON.parse(text)) }
        catch { ElMessage.error('JSON 文件格式不正确'); finish(null) }
      }).catch(() => finish(null))
    })
    input.addEventListener('cancel', () => finish(null))
    window.addEventListener('focus', onFocus, { once: true })
    input.click()
  })
}

function downloadJson(filename: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}

// ─── Directory picker (no native dialog in a browser) ─────────────────────
interface DirListing { path: string; parent: string | null; dirs: Array<{ name: string; path: string }>; writable: boolean }

function pickDirectoryModal(initialPath: string): Promise<string | null> {
  return new Promise(resolve => {
    const overlay = document.createElement('div')
    const isNarrow = window.innerWidth <= 768
    overlay.style.cssText = `position:fixed;inset:0;z-index:3000;background:rgba(15,23,42,.45);display:flex;align-items:center;justify-content:center;padding:${isNarrow ? 12 : 24}px`

    const card = document.createElement('div')
    card.style.cssText = `width:min(520px,100%);max-height:${isNarrow ? '82vh' : '75vh'};display:flex;flex-direction:column;gap:${isNarrow ? 8 : 10}px;padding:${isNarrow ? 12 : 16}px;border-radius:14px;background:var(--el-bg-color,#fff);color:var(--el-text-color-primary,#111827);box-shadow:0 24px 48px rgba(0,0,0,.25);font-size:13px`

    const title = document.createElement('div')
    title.textContent = '选择保存目录'
    title.style.cssText = 'font-size:15px;font-weight:600'

    const pathLine = document.createElement('div')
    pathLine.style.cssText = 'font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:var(--el-text-color-regular,#475569);word-break:break-all'

    const list = document.createElement('div')
    list.style.cssText = 'flex:1;min-height:180px;max-height:46vh;overflow:auto;border:1px solid var(--el-border-color,#e5e7eb);border-radius:10px;background:var(--el-fill-color-blank,#fff)'

    const footer = document.createElement('div')
    footer.style.cssText = `display:flex;align-items:center;gap:${isNarrow ? 6 : 8}px;flex-wrap:${isNarrow ? 'wrap' : 'nowrap'}`

    const button = (label: string, primary = false): HTMLButtonElement => {
      const b = document.createElement('button')
      b.textContent = label
      b.style.cssText = `height:${isNarrow ? 40 : 32}px;padding:0 14px;border-radius:8px;cursor:pointer;font-size:13px;border:1px solid ${primary ? 'var(--el-color-primary,#2563eb)' : 'var(--el-border-color,#d1d5db)'};background:${primary ? 'var(--el-color-primary,#2563eb)' : 'transparent'};color:${primary ? '#fff' : 'inherit'};${isNarrow ? 'flex:1 1 40%;' : ''}`
      return b
    }

    const upBtn = button('↑ 上一级')
    const newBtn = button('新建文件夹')
    const cancelBtn = button('取消')
    const useBtn = button('使用此目录', true)
    const spacer = document.createElement('div')
    spacer.style.cssText = isNarrow ? 'display:none' : 'flex:1'

    footer.append(newBtn, upBtn, spacer, cancelBtn, useBtn)
    card.append(title, pathLine, list, footer)
    overlay.append(card)
    document.body.append(overlay)

    let current = ''
    let parent: string | null = null

    const close = (value: string | null): void => {
      overlay.remove()
      document.removeEventListener('keydown', onKey)
      resolve(value)
    }

    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') close(null) }
    document.addEventListener('keydown', onKey)

    const render = (listing: DirListing): void => {
      current = listing.path
      parent = listing.parent
      pathLine.textContent = listing.path
      pathLine.title = listing.path
      upBtn.disabled = parent === null
      upBtn.style.opacity = parent === null ? '0.4' : '1'
      useBtn.disabled = !listing.writable
      useBtn.style.opacity = listing.writable ? '1' : '0.4'
      list.replaceChildren()
      if (!listing.dirs.length) {
        const empty = document.createElement('div')
        empty.textContent = '（没有子文件夹）'
        empty.style.cssText = 'padding:12px;color:var(--el-text-color-secondary,#6b7280)'
        list.append(empty)
      }
      for (const dir of listing.dirs) {
        const row = document.createElement('button')
        row.type = 'button'
        row.style.cssText = `display:flex;width:100%;align-items:center;gap:8px;padding:${isNarrow ? '12px' : '9px 12px'};border:0;border-bottom:1px solid var(--el-border-color-lighter,#f1f5f9);background:transparent;cursor:pointer;text-align:left;font-size:13px;color:inherit`
        row.textContent = `📁 ${dir.name}`
        row.addEventListener('mouseenter', () => { row.style.background = 'var(--el-fill-color-light,#f8fafc)' })
        row.addEventListener('mouseleave', () => { row.style.background = 'transparent' })
        row.addEventListener('click', () => { void navigate(dir.path) })
        list.append(row)
      }
    }

    const navigate = async (target?: string): Promise<void> => {
      try {
        render(await rpc<DirListing>('fs-list', target))
      } catch (err) {
        ElMessage.error(err instanceof Error ? err.message : String(err))
      }
    }

    upBtn.addEventListener('click', () => { if (parent) void navigate(parent) })
    newBtn.addEventListener('click', () => {
      void (async () => {
        try {
          const { value } = await ElMessageBox.prompt('新文件夹名称', '新建文件夹', {
            inputPattern: /^[^/\\:*?"<>|\s]+$/,
            inputErrorMessage: '名称不能包含 / \\ : * ? " < > | 或空格'
          })
          if (value) {
            const created = await rpc<string>('fs-mkdir', current, value)
            await navigate(created)
          }
        } catch { /* cancelled or failed */ }
      })()
    })
    cancelBtn.addEventListener('click', () => close(null))
    useBtn.addEventListener('click', () => { if (current) close(current) })
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(null) })

    void navigate(initialPath)
  })
}

async function pickDirectory(defaultPath?: string): Promise<string | null> {
  let initial = defaultPath || ''
  if (!initial) {
    try {
      initial = (await rpc<DirListing>('fs-list')).path
    } catch { initial = '' }
  }
  return pickDirectoryModal(initial)
}

// ─── API implementation ───────────────────────────────────────────────────
function buildApi(): CctvdlApi {
  return {
    browseProgram: (url: string) => rpc('browse-program', url),
    listVideos: (program: ProgramInfo, month: string, requestId?: number, forceRefresh?: boolean, options?: ListVideosOptions) =>
      rpc('list-videos', program, month, requestId, forceRefresh, options),
    getProgramMonthBounds: (program: ProgramInfo) => rpc('get-program-month-bounds', program),
    importProgram: (p: ProgramInfo) => rpc('import-program', p),
    importPrograms: async () => {
      const data = await pickJsonFile()
      if (data === null) return -1
      return rpc<number>('import-programs-data', data)
    },
    deleteProgram: (columnId: string) => rpc('delete-program', columnId),
    clearPrograms: () => rpc('clear-programs'),
    setProgramFavorite: (columnId: string, favorite: boolean) => rpc('set-program-favorite', columnId, favorite),
    getPrograms: () => rpc('get-programs'),
    resolveVideoBatch: (url: string, quality?: Quality) => rpc('resolve-video-batch', url, quality),
    getVideoMediaMetadata: (guid: string) => rpc('get-video-media-metadata', guid),
    getSingleVideos: () => rpc('get-single-videos'),
    addSingleVideo: (v: VideoInfo) => rpc('add-single-video', v),
    deleteSingleVideo: (guid: string) => rpc('delete-single-video', guid),
    clearSingleVideos: () => rpc('clear-single-videos'),
    importSingleVideos: async () => {
      const data = await pickJsonFile()
      if (data === null) return -1
      return rpc<number>('import-single-videos-data', data)
    },
    exportSingleVideos: async () => {
      const data = await rpc<VideoInfo[]>('export-single-videos-data')
      if (!data?.length) return false
      downloadJson('single-videos.json', data)
      return true
    },
    exportPrograms: async () => {
      const data = await rpc<ProgramInfo[]>('export-programs-data')
      if (!data?.length) return false
      downloadJson('programs.json', data)
      return true
    },
    startDownload: (jobs: DownloadJob[], forceRedownload?: boolean) => rpc('start-download', jobs, forceRedownload),
    estimateDownload: (videos: DownloadEstimateInput[], quality: Quality, savePath: string) =>
      rpc('estimate-download', videos, quality, savePath),
    retryJob: (job: DownloadJob) => rpc('retry-job', job),
    retryJobs: (jobs: DownloadJob[]) => rpc('retry-jobs', jobs),
    cancelDownload: (id: string) => rpc('cancel-download', id),
    cancelAllDownloads: () => rpc('cancel-all-downloads'),
    reorderQueue: (ids: string[]) => rpc('reorder-queue', ids),
    getSettings: () => rpc('get-settings'),
    saveSettings: (s: Settings) => rpc('save-settings', s),
    checkClipboardNow: async () => { /* no clipboard in a browser */ },
    selectDirectory: (defaultPath?: string) => pickDirectory(defaultPath),
    openPath: async (p: string) => {
      // The file lives on the machine running the container, not in the browser.
      ElMessage({ message: `文件位于服务器目录：${p}`, type: 'info', duration: 5000, showClose: true })
    },
    openUrl: async (url: string) => {
      window.open(url, '_blank', 'noopener,noreferrer')
    },
    revealFile: async (p: string) => {
      ElMessage({ message: `文件位于服务器目录：${p}`, type: 'info', duration: 5000, showClose: true })
    },
    downloadCover: (url: string, saveDir: string, baseName: string) =>
      rpc('download-cover', url, saveDir, baseName),
    onDownloadProgress: cb => subscribe('download-progress', cb),
    onJobFinished: cb => subscribe('job-finished', cb),
    onBatchFinished: cb => subscribe('batch-finished', cb),
    onBatchStarted: cb => subscribe('batch-started', cb),
    onDownloadSkipped: cb => subscribe('download-skipped', cb),
    onAlbumLoadProgress: cb => subscribe('album-load-progress', cb),
    onClipboardLink: () => () => { /* never fires in a browser */ },
    onUpdateAvailable: () => () => { /* the web build has no auto-update */ },
    onNewContent: cb => subscribe('new-content', cb),
    onNavigateDownload: () => () => { /* tabs are always reachable */ },
    getDownloadHistory: () => rpc('get-download-history'),
    clearDownloadHistory: () => rpc('clear-download-history'),
    removeFromDownloadHistory: (guid: string) => rpc('remove-from-download-history', guid),
    isMac: false
  }
}

if (typeof window !== 'undefined' && !(window as unknown as { cctvdlApi?: CctvdlApi }).cctvdlApi) {
  (window as unknown as { cctvdlApi: CctvdlApi }).cctvdlApi = buildApi()
}
