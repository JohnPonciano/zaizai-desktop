import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Settings } from './settings'

export const SETUP_VERSION = 1

export function setupReviewed(settings: Settings): boolean {
  return settings.setupVersion === SETUP_VERSION
}

export function computerAuthorized(settings: Settings): boolean {
  return setupReviewed(settings) && settings.computerAccessGranted && Boolean(settings.token)
}

export function isConfiguredWorkspace(path: unknown, workspaces: string[]): boolean {
  return typeof path === 'string' && workspaces.includes(path)
}

export function isLocalAccessPage(url: string, rendererDirectory: string): boolean {
  try {
    if (!url.startsWith('file:')) return false
    const path = resolve(fileURLToPath(url))
    return ['onboarding.html', 'pairing.html'].some(name =>
      path === resolve(join(rendererDirectory, name)))
  } catch {
    return false
  }
}
