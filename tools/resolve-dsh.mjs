/** 定位本机 DeepSeek Harness 安装目录与 DSH profile。 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

function looksLikeDsh(root) {
  if (!root) return false
  return (
    existsSync(join(root, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data')) ||
    existsSync(join(root, 'node_modules', '@deepseek-ai', 'dsh-llm-pi-ai'))
  )
}

/** 依次尝试 DSH_INSTALL、当前模块/可执行文件/cwd 的上级目录与常见桌面安装布局。 */
export function findDshInstall() {
  const env = process.env.DSH_INSTALL
  if (env) return { root: resolve(env), source: 'DSH_INSTALL' }

  const seen = new Set()
  const candidates = []
  const add = (path) => {
    const full = path && resolve(path)
    if (!full || seen.has(full)) return
    seen.add(full)
    candidates.push(full)
  }
  const scanUp = (from, levels) => {
    let dir = from
    for (let i = 0; i < levels && dir; i += 1) {
      add(dir)
      add(join(dir, 'resources', 'app.asar', 'dsh'))
      add(join(dir, 'resources', 'app', 'dsh'))
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }

  for (const base of [process.argv[1], process.argv[0], process.cwd()]) {
    if (base) scanUp(dirname(resolve(base)), 8)
  }
  scanUp(dirname(process.execPath), 4)

  for (const candidate of candidates) {
    if (looksLikeDsh(candidate)) return { root: candidate, source: 'auto' }
  }
  return { root: null, source: 'none' }
}

/** profile 目录优先级：--profile-dir=... > DSH_PROFILE_DIR > $DSH_HOME/profiles/desktop。 */
export function resolveProfileDir() {
  const arg = process.argv.find((value) => value.startsWith('--profile-dir='))
  if (arg) return resolve(arg.slice('--profile-dir='.length))
  if (process.env.DSH_PROFILE_DIR) return resolve(process.env.DSH_PROFILE_DIR)
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'profiles', 'desktop')
}
