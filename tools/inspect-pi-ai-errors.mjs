/**
 * 复现 DSH llm-pi-ai 对 profile 配置的解析诊断：列出每个 provider 的
 * catalogError 与 modelErrors。设置界面里某个 provider「飘红」时，
 * 红色文案就是这里的第一个 modelError。
 *
 * 用法: node tools/inspect-pi-ai-errors.mjs [patchPath]
 *
 * 原理：llm-pi-ai 的 src/*.ts 不能被 Node 直接从 node_modules 里剥类型，
 * 所以复制一份到 dsh 安装目录旁（那里能向上解析到 dsh/node_modules），
 * 跑完即删。
 */
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { findDshInstall, resolveProfileDir } from './resolve-dsh.mjs'

const DSH = findDshInstall().root
if (!DSH) {
  console.error('未找到 DSH 安装目录，请设置 DSH_INSTALL 环境变量。')
  process.exit(1)
}
const require = createRequire(join(DSH, 'package.json'))
const YAML = require('yaml')

const cliPatch = process.argv.find((value) => value.endsWith('.yml') || value.endsWith('.yaml'))
const patchPath = cliPatch || join(resolveProfileDir(), 'cordis.patch.yml')
const entries = YAML.parse(readFileSync(patchPath, 'utf8'))
const entry = entries.find((e) => e && e.id === 'llm-pi-ai')
if (!entry) {
  console.log('no llm-pi-ai entry')
  process.exit(0)
}

const tmp = mkdtempSync(join(DSH, '_probe-'))
const pkg = join(tmp, 'pkg')
try {
  cpSync(join(DSH, 'node_modules/@deepseek-ai/dsh-llm-pi-ai'), pkg, { recursive: true })
  const mod = await import(pathToFileURL(join(pkg, 'src/config.ts')).href)
  const resolved = mod.resolveProfiles(entry.config.providers, 'deferred')
  for (const [provider, value] of resolved) {
    const modelErrors = value.modelErrors ?? new Map()
    console.log(`== ${provider}`)
    console.log(`   api: ${value.api}  baseURL: ${value.baseURL}`)
    console.log(`   catalogError: ${value.catalogError ?? '(none)'}`)
    console.log(`   modelErrors (${modelErrors.size}):`)
    for (const [id, message] of modelErrors) console.log(`     - ${id}: ${message}`)
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
