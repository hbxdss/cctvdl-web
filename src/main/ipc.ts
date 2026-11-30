import { ipcMain, BrowserWindow, dialog, shell } from 'electron'
import fs from 'fs'
import type { DownloadCoordinator } from './download/coordinator'
import type { BrowseService } from './api/browse'
import type { ConfigStore } from './config'
import { createHandlers, type HandlerEnv, type HandlerMap } from './handlers'

/** Register every shared handler on Electron's IPC channel. */
export function registerIpcHandlers(
  getWindow: () => BrowserWindow,
  coordinator: DownloadCoordinator,
  browse: BrowseService,
  config: ConfigStore,
  checkClipboardNow: () => void = () => {}
): void {
  // Resolve the current window lazily so handlers survive window recreation (macOS).
  const send = (channel: string, payload?: unknown): void => {
    const wc = getWindow()?.webContents
    if (wc && !wc.isDestroyed()) wc.send(channel, payload)
  }

  const env: HandlerEnv = {
    send,
    pickJsonFile: async () => {
      const result = await dialog.showOpenDialog(getWindow(), {
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }]
      })
      if (result.canceled || !result.filePaths[0]) return null
      return readJsonFile(result.filePaths[0])
    },
    saveJsonFile: async (defaultName, data) => {
      const result = await dialog.showSaveDialog(getWindow(), {
        defaultPath: defaultName,
        filters: [{ name: 'JSON', extensions: ['json'] }]
      })
      if (result.canceled || !result.filePath) return false
      fs.writeFileSync(result.filePath, JSON.stringify(data, null, 2), 'utf-8')
      return true
    },
    selectDirectory: async (defaultPath?: string) => {
      const result = await dialog.showOpenDialog(getWindow(), {
        properties: ['openDirectory'],
        defaultPath: defaultPath || undefined
      })
      return result.canceled ? null : result.filePaths[0]
    },
    openPath: async (p: string) => { await shell.openPath(p) },
    revealFile: async (p: string) => { shell.showItemInFolder(p) },
    openUrl: async (url: string) => { await shell.openExternal(url) },
    checkClipboardNow
  }

  const handlers: HandlerMap = createHandlers(coordinator, browse, config, env)
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (_event, ...args: unknown[]) => handler(...args))
  }
}

function readJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'))
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('JSON 文件格式不正确')
    throw error
  }
}
