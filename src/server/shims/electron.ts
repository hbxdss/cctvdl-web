/**
 * Minimal stand-in for Electron's `app` module, used when the shared business
 * modules run inside a plain Node process (the Docker/Web deployment).
 *
 * Only the surface actually consumed by `src/main/config.ts`, `logger.ts` and
 * `decryptor.ts` is implemented.
 */
import path from 'node:path'

const configDir = process.env['CCTVDL_CONFIG_DIR'] || '/data'
const downloadDir = process.env['CCTVDL_DOWNLOAD_DIR'] || '/downloads'

const knownPaths: Record<string, string> = {
  userData: configDir,
  videos: downloadDir,
  pictures: path.join(downloadDir, 'covers')
}

export const app = {
  // Tells shared modules to resolve bundled assets from `process.resourcesPath`
  // (the server entry point points that at the image's `resources/` folder).
  isPackaged: true,
  getPath: (name: string): string => knownPaths[name] ?? configDir
}
