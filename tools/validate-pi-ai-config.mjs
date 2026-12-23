/**
 * 校验 profile patch 里 llm-pi-ai 那一行的 config 是否符合插件 schema。
 * 用法: node tools/validate-pi-ai-config.mjs [patchPath]
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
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
const mod = await import(pathToFileURL(join(DSH, 'node_modules', '@deepseek-ai', 'dsh-llm-pi-ai', 'lib', 'index.js')).href)
const data = entry.config
try {
  mod.Config(data)
  console.log('OK: schema accepts the config')
} catch (error) {
  console.log('FAIL:', error?.message ?? String(error))
  if (error?.cause) console.log('CAUSE:', error.cause)
  if (Array.isArray(error?.errors)) console.log('ERRORS:', JSON.stringify(error.errors, null, 2))
}
