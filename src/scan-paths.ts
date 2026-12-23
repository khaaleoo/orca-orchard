// Which paths are specific enough to search or delete. Worker only.
import { homedir } from 'node:os'
import { resolve, sep } from 'node:path'

/** Refuses folders Orchard must never treat as a root or delete: /, your home, or shallow paths. */
export function isSafeTarget(path: string): boolean {
  const normalized = resolve(path)
  const home = homedir()
  if (normalized === home || home.startsWith(`${normalized}${sep}`)) {
    return false
  }
  return normalized.split(sep).filter(Boolean).length >= 3
}
