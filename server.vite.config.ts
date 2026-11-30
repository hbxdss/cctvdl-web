import { defineConfig } from 'vite'
import { builtinModules } from 'node:module'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf-8'))

// Node built-ins and the optional ffmpeg binary stay external; the rest of the
// production dependencies are bundled into a single CJS file so the runtime
// image needs no node_modules.
const external = [
  ...builtinModules,
  ...builtinModules.map(m => `node:${m}`),
  'ffmpeg-static'
]

export default defineConfig({
  resolve: {
    alias: {
      // Swap the Electron-only modules for their headless equivalents. These
      // aliases apply to our own source only (see src/server/shims).
      electron: resolve(__dirname, 'src/server/shims/electron.ts'),
      'electron-store': resolve(__dirname, 'src/server/shims/electron-store.ts'),
      'electron-log': resolve(__dirname, 'src/server/shims/electron-log.ts')
    }
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    'process.env.NODE_ENV': JSON.stringify('production')
  },
  build: {
    outDir: 'out/server',
    emptyOutDir: true,
    target: 'node22',
    minify: false,
    lib: {
      entry: resolve(__dirname, 'src/server/index.ts'),
      formats: ['cjs'],
      fileName: () => 'server.cjs'
    },
    rollupOptions: {
      external,
      output: { format: 'cjs' }
    }
  }
})
