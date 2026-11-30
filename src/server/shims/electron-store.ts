/**
 * File-backed replacement for `electron-store` so `ConfigStore` can be reused
 * unchanged in the Web server. Persists a single JSON document and writes it
 * atomically (tmp file + rename) to survive a container being stopped mid-write.
 */
import fs from 'node:fs'
import path from 'node:path'

interface StoreOptions<T> {
  defaults?: Partial<T>
  name?: string
  cwd?: string
  clearInvalidConfig?: boolean
}

export default class JsonStore<T extends Record<string, any>> {
  private readonly file: string
  private data: Record<string, any>

  constructor(options: StoreOptions<T> = {}) {
    const dir = options.cwd || process.env['CCTVDL_CONFIG_DIR'] || '/data'
    fs.mkdirSync(dir, { recursive: true })
    this.file = path.join(dir, `${options.name || 'config'}.json`)
    this.data = { ...(options.defaults as Record<string, any>) }
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf-8'))
        if (raw && typeof raw === 'object') this.data = { ...this.data, ...raw }
      }
    } catch {
      // Corrupt file: keep defaults and overwrite on the next successful write.
      this.data = { ...(options.defaults as Record<string, any>) }
    }
  }

  get path(): string {
    return this.file
  }

  get<K extends keyof T>(key: K): T[K] {
    return this.data[key as string] as T[K]
  }

  set<K extends keyof T>(key: K, value: T[K]): void {
    this.data[key as string] = value
    this.persist()
  }

  has<K extends keyof T>(key: K): boolean {
    return Object.prototype.hasOwnProperty.call(this.data, key as string)
  }

  delete<K extends keyof T>(key: K): void {
    delete this.data[key as string]
    this.persist()
  }

  get store(): Record<string, any> {
    return this.data
  }

  clear(): void {
    this.data = {}
    this.persist()
  }

  private persist(): void {
    const tmp = `${this.file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf-8')
    fs.renameSync(tmp, this.file)
  }
}
