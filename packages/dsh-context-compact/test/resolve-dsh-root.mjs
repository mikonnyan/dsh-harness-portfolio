import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

/**
 * Resolves `@deepseek-ai` host package root if installed locally (via `DSH_ROOT`
 * or global npm prefix), returning `null` in pure offline environments.
 */
export function resolveDshRoot() {
  const candidates = []
  if (process.env.DSH_ROOT) candidates.push(path.resolve(process.env.DSH_ROOT))
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'))
  }
  candidates.push(path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'))
  try {
    const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    const npmRoot = existsSync(npmCli)
      ? execFileSync(process.execPath, [npmCli, 'root', '-g'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      }).trim()
      : execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['root', '-g'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        shell: process.platform === 'win32',
      }).trim()
    if (npmRoot) candidates.push(path.join(npmRoot, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'))
  } catch { /* ignore */ }
  candidates.push(path.join(os.homedir(), '.local', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'))
  for (const dir of candidates) {
    if (dir && existsSync(path.join(dir, 'cordis', 'lib', 'index.js')) && existsSync(path.join(dir, 'dsh-session', 'lib', 'index.js'))) {
      return dir
    }
  }
  return null
}
