// Calls back once after a burst of changes in a folder: a tick rewrites every projection file at once.
import { existsSync, watch, type FSWatcher } from 'node:fs'

export interface FolderWatch {
  close(): void
}

/** A folder that does not exist yet, such as `state/projections` before the first tick, is tried again every `retryMs`. */
export function watchFolder(folder: string, onChange: () => void, options: { debounceMs?: number; retryMs?: number } = {}): FolderWatch {
  const debounceMs = options.debounceMs ?? 500
  const retryMs = options.retryMs ?? 30_000
  let watcher: FSWatcher | null = null
  let debounce: ReturnType<typeof setTimeout> | null = null
  let retry: ReturnType<typeof setTimeout> | null = null
  let closed = false

  const changed = () => {
    if (debounce) clearTimeout(debounce)
    debounce = setTimeout(() => {
      debounce = null
      if (!closed) onChange()
    }, debounceMs)
  }

  const start = () => {
    retry = null
    if (closed) return
    try {
      if (!existsSync(folder)) throw new Error('missing')
      watcher = watch(folder, changed)
      watcher.on('error', () => {
        watcher?.close()
        watcher = null
        if (!closed) retry = setTimeout(start, retryMs)
      })
    } catch {
      retry = setTimeout(start, retryMs)
    }
  }

  start()
  return {
    close() {
      closed = true
      watcher?.close()
      for (const timer of [debounce, retry]) if (timer) clearTimeout(timer)
    }
  }
}
