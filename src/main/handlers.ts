/**
 * Business handlers shared by the Electron main process and the Web server.
 *
 * Everything in this module is platform-agnostic: no `electron` imports, no
 * dialogs, no shell calls. The host (Electron IPC or the HTTP/SSE server) only
 * provides the environment callbacks in `HandlerEnv` and decides how to deliver
 * the events emitted through `env.send()`.
 */
import path from 'path'
import { appendFailures, logger, setLogLevel, setLogPath } from './logger'
import { downloadCoverToDir } from './api/cover'
import { checkSaveDir } from './preflight'
import type { DownloadCoordinator } from './download/coordinator'
import type { BrowseService } from './api/browse'
import type { ConfigStore } from './config'
import { DownloadEstimator } from './download/estimate'
import { completionFolders, type CompletedFile } from './download/completion-folders'
import { getProgramListSource } from '../shared/programs'
import { sortVideosChronologically } from '../shared/video-metadata'
import type {
  ProgramInfo, VideoInfo, Settings, DownloadJob, DownloadProgress, BatchResult,
  DownloadEstimateInput, DownloadStartResult, ListVideosOptions, Quality
} from '../shared/types'

/** Platform capabilities the handlers need from their host. */
export interface HandlerEnv {
  /** Push an event to the UI (Electron: webContents.send; Web: SSE broadcast). */
  send: (channel: string, payload?: unknown) => void
  /** Pick a JSON file and parse it (null when the user cancels). */
  pickJsonFile: () => Promise<unknown | null>
  /** Ask the user where to save a JSON export (true when written). */
  saveJsonFile: (defaultName: string, data: unknown) => Promise<boolean>
  /** Ask the user for a directory (null when cancelled). */
  selectDirectory: (defaultPath?: string) => Promise<string | null>
  openPath: (target: string) => Promise<void>
  revealFile: (target: string) => Promise<void>
  openUrl: (url: string) => Promise<void>
  /** Notify the host that clipboard watching was just enabled. */
  checkClipboardNow: () => void
}

export type HandlerMap = Record<string, (...args: any[]) => any>

export function createHandlers(
  coordinator: DownloadCoordinator,
  browse: BrowseService,
  config: ConfigStore,
  env: HandlerEnv
): HandlerMap {
  const send = env.send
  const completedFiles: CompletedFile[] = []
  const downloadEstimator = new DownloadEstimator()
  const handlers: HandlerMap = {}

  handlers['browse-program'] = async (url: string): Promise<ProgramInfo> => {
    const info = await browse.resolveColumnInfo(url)
    const source = getProgramListSource(info)
    if (source.type === 'vcctv') {
      const anyVideos = await browse.getLatestVcctvVideos(source.id, source.chid).catch(() => [])
      if (!anyVideos.length) throw new Error('无法解析节目信息')
      return info
    }
    if (source.type === 'album') {
      // Import validation only needs proof that the source is non-empty. Do not
      // traverse a multi-year album here; month-specific loading will fetch the
      // relevant edge efficiently after import.
      const anyVideos = await browse.getLatestAlbumVideos(source.id, source.serviceId).catch(() => [])
      if (!anyVideos.length) throw new Error('无法解析节目信息')
      return info
    }
    // Guard against zombie columns: pages that carry a column_id but whose
    // video list is permanently empty (e.g. standalone movie pages on CCTV).
    // A single no-month query (d='') returns all-time content — real columns
    // always have historical videos; zombie columns return empty regardless of
    // time range. One request is enough; no month-loop needed.
    const anyVideos = await browse.getColumnVideoList(info.columnId, 1, '').catch(() => [])
    if (!anyVideos.length) {
      throw new Error('无法解析节目信息')
    }
    return info
  }

  handlers['list-videos'] = async (
    program: ProgramInfo, month: string, requestId?: number, forceRefresh = false, options?: ListVideosOptions
  ): Promise<VideoInfo[]> => {
    const source = getProgramListSource(program)
    let videos: VideoInfo[]
    if (source.type === 'vcctv') {
      videos = await browse.getVcctvVideoList(source.id, source.chid, month)
    } else if (source.type === 'album') {
      if (forceRefresh) browse.clearAlbumCache(source.id, source.serviceId)
      videos = await browse.getAlbumVideoList(
        source.id,
        month,
        source.serviceId,
        list => send('album-load-progress', {
          columnId: program.columnId,
          ...(requestId == null ? {} : { requestId }),
          videos: list
        })
      )
    } else {
      videos = await browse.getColumnVideoList(source.id, 1, month)
    }
    if (options?.includeHighlights ?? config.getSettings().includeHighlights) {
      const supplementary = options?.strictSupplementary
        ? await browse.getSupplementaryVideos(program, month, true)
        : await browse.getSupplementaryVideos(program, month)
      const seen = new Set(videos.map(video => video.guid))
      videos = sortVideosChronologically([
        ...videos,
        ...supplementary.filter(video => !seen.has(video.guid))
      ])
    }
    logger.debug(`list-videos: ${program.name}, source=${source.type}:${source.id}, month=${month || 'all'}, count=${videos.length}`)
    return videos
  }

  handlers['get-program-month-bounds'] = async (program: ProgramInfo) => {
    const source = getProgramListSource(program)
    if (source.type === 'vcctv') return browse.getVcctvMonthBounds(source.id, source.chid)
    return source.type === 'album'
      ? browse.getAlbumMonthBounds(source.id, source.serviceId)
      : browse.getColumnMonthBounds(source.id)
  }

  handlers['import-program'] = (program: ProgramInfo) => config.addProgram(program)

  // Delete by columnId (safe against index drift)
  handlers['delete-program'] = (columnId: string) => config.deleteProgram(columnId)

  handlers['clear-programs'] = () => config.clearPrograms()

  handlers['set-program-favorite'] = (columnId: string, favorite: boolean) =>
    config.setProgramFavorite(columnId, favorite)

  handlers['get-programs'] = () => config.getPrograms()

  // Standalone (non-column) videos: resolve a video page → persist/list/remove.
  handlers['resolve-video-batch'] = (url: string, quality?: Settings['quality']) =>
    browse.resolveSingleVideoBatch(url, quality)
  handlers['get-video-media-metadata'] = (guid: string) => browse.getVideoMediaMetadata(guid)
  handlers['get-single-videos'] = () => config.getSingleVideos()
  handlers['add-single-video'] = (v: VideoInfo) => config.addSingleVideo(v)
  handlers['delete-single-video'] = (guid: string) => config.deleteSingleVideo(guid)
  handlers['clear-single-videos'] = () => config.clearSingleVideos()

  // Import/export via a platform file dialog. Returns the number added, or -1
  // when the dialog was cancelled.
  handlers['import-programs'] = async () => {
    const data = await env.pickJsonFile()
    if (data === null) return -1
    return config.importPrograms(data)
  }

  handlers['export-programs'] = async () => {
    const programs = config.getPrograms()
    if (!programs.length) return false
    return env.saveJsonFile('programs.json', programs)
  }

  handlers['import-single-videos'] = async () => {
    const data = await env.pickJsonFile()
    if (data === null) return -1
    return config.importSingleVideos(data)
  }

  handlers['export-single-videos'] = async () => {
    const videos = config.getSingleVideos()
    if (!videos.length) return false
    return env.saveJsonFile('single-videos.json', videos)
  }

  // Data-level import/export used by the Web UI (the browser owns the file
  // picker / download, so the server only validates and stores).
  handlers['import-programs-data'] = (data: unknown) => config.importPrograms(data)
  handlers['export-programs-data'] = () => config.getPrograms()
  handlers['import-single-videos-data'] = (data: unknown) => config.importSingleVideos(data)
  handlers['export-single-videos-data'] = () => config.getSingleVideos()

  const launchBatch = (jobs: DownloadJob[], skipHistory: boolean): DownloadStartResult => {
    // Filter out already-downloaded videos (unless this is an explicit retry).
    const downloadedGuids = new Set(skipHistory || !jobs.length
      ? [] : config.getDownloadHistory().map(entry => entry.guid))
    const newJobs = skipHistory
      ? jobs
      : jobs.filter(job => {
          if (job.guid && downloadedGuids.has(job.guid)) {
            send('download-skipped', { guid: job.guid, title: job.title, reason: '已下载' })
            return false
          }
          return true
        })
    if (newJobs.length > 0) {
      // Check every destination before any task starts; skipped history needs no directory.
      for (const saveDir of new Set(newJobs.map(job => path.dirname(job.savePath)))) {
        const pf = checkSaveDir(saveDir)
        if (!pf.ok) throw new Error(pf.reason)
      }
      // Apply current concurrentVideos setting before starting
      const settings = config.getSettings()
      coordinator.setConcurrentVideos(settings.concurrentVideos ?? 1)
      const addedJobs = coordinator.appendJobs(newJobs)
      const addedIds = new Set(addedJobs.map(job => job.id))
      for (const job of newJobs) {
        if (!addedIds.has(job.id)) send('download-skipped', { guid: job.guid, title: job.title, reason: '已在下载队列中' })
      }
      if (addedJobs.length > 0) {
        send('batch-started', {
          total: addedJobs.length,
          jobs: addedJobs.map(j => ({ id: j.id, title: j.title, guid: j.guid }))
        })
      }
      return {
        added: addedJobs.length,
        skipped: jobs.length - addedJobs.length,
        addedGuids: addedJobs.map(job => job.guid)
      }
    } else return { added: 0, skipped: jobs.length, addedGuids: [] }
  }

  handlers['start-download'] = (jobs: DownloadJob[], forceRedownload?: boolean) =>
    launchBatch(jobs, !!forceRedownload)

  handlers['estimate-download'] = (videos: DownloadEstimateInput[], quality: Quality, savePath: string) =>
    downloadEstimator.estimate(videos, quality, savePath)

  // Retry bypasses the download-history filter and resumes from any cached segments.
  handlers['retry-job'] = (job: DownloadJob) => launchBatch([job], true)
  handlers['retry-jobs'] = (jobs: DownloadJob[]) => launchBatch(jobs, true)

  handlers['cancel-download'] = (jobId: string) => coordinator.cancel(jobId)

  handlers['cancel-all-downloads'] = () => coordinator.cancelAll()

  handlers['reorder-queue'] = (ids: string[]) => coordinator.reorderQueue(ids)

  handlers['get-settings'] = () => {
    const settings = config.getSettings()
    logger.info(`get-settings: savePath=${settings.savePath}, threadCount=${settings.threadCount}`)
    return settings
  }

  handlers['save-settings'] = (settings: Settings) => {
    logger.info(`save-settings: savePath=${settings.savePath}, threadCount=${settings.threadCount}`)
    const wasWatchingClipboard = config.getSettings().clipboardWatch === true
    config.saveSettings(settings)
    const saved = config.getSettings()
    if (!wasWatchingClipboard && saved.clipboardWatch === true) env.checkClipboardNow()
    setLogLevel(saved.logLevel)
    setLogPath(saved.logPath ?? '')
    return true
  }

  handlers['check-clipboard-now'] = () => env.checkClipboardNow()

  handlers['get-download-history'] = () => config.getDownloadHistory()

  handlers['clear-download-history'] = () => config.clearDownloadHistory()
  handlers['remove-from-download-history'] = (guid: string) => config.removeFromDownloadHistory(guid)

  handlers['select-directory'] = (defaultPath?: string) => env.selectDirectory(defaultPath)

  handlers['open-path'] = (p: string) => env.openPath(p)

  handlers['open-url'] = (url: string) => {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('仅支持打开 HTTP(S) 链接')
    return env.openUrl(parsed.href)
  }

  handlers['reveal-file'] = (p: string) => env.revealFile(p)

  handlers['download-cover'] = async (url: string, saveDir: string, baseName: string) => {
    try {
      return await downloadCoverToDir(url, saveDir, baseName)
    } catch (err) {
      throw new Error(`封面下载失败：${err instanceof Error ? err.message : err}`)
    }
  }

  coordinator.on('progress', (p: DownloadProgress) => {
    send('download-progress', p)
  })

  coordinator.on('jobFinished', (job: DownloadJob) => {
    if (job.state === 'Completed' && job.outputPath) {
      completedFiles.push({ outputPath: job.outputPath, saveRoot: job.saveRoot })
    }
    send('job-finished', job)
  })

  coordinator.on('batchFinished', (result: BatchResult) => {
    const folders = completionFolders(completedFiles)
    completedFiles.length = 0
    send('batch-finished', result)
    if (result.failedJobs.length > 0) {
      appendFailures(new Date().toISOString(), result.failedJobs)
    }
    if (result.completed > 0 && config.getSettings().autoOpenFolder) {
      for (const folder of folders) void env.openPath(folder)
    }
  })

  return handlers
}
