#!/usr/bin/env node
/**
 * sync-opencode-models.mjs — 把 opencode 系的实时模型目录同步进 DSH profile。
 *
 * 覆盖两个 provider：
 *   opencode-go   Go 订阅通道，https://opencode.ai/inference/go/openai/v1
 *   opencode      Zen 通道（余额计费），https://opencode.ai/inference/v1
 *
 * 背景：DSH 的 llm-pi-ai 插件对 provider 不写 models 时吃 pi-ai 包内置静态表
 * （dist/providers/data/<provider>.json），只在 pi-ai 发版时更新；设置界面的
 * "获取可用模型" 对 catalog 里已有的 provider 直接短路返回本地表，从不联网。
 *
 * 用法：
 *   node tools/sync-opencode-models.mjs                     # 预览两个 provider
 *   node tools/sync-opencode-models.mjs --write             # 备份后写回
 *   node tools/sync-opencode-models.mjs --write --allow-all # 同时重建 allowedModels
 *   node tools/sync-opencode-models.mjs --only=opencode-go   # 只处理一个
 *   node tools/sync-opencode-models.mjs --drop-free         # opencode-go 剔除 *-free
 *   node tools/sync-opencode-models.mjs --include-paid-zen   # opencode 保留付费模型
 *
 * 默认保留所有免费模型（两个通道都不按 *-free 过滤）。
 *
 * 注意：Zen 通道的付费模型走账户余额（无余额时报 402），免费模型经 API 调用
 * 会报 429 FreeUsageLimitError（仅 opencode 客户端内可用）。这些模型仍会被写入
 * 配置以便统一管理，但实际能否调用取决于你的余额。
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { findDshInstall, resolveProfileDir } from './resolve-dsh.mjs'

const ARGS = process.argv.slice(2)
const FLAGS = new Set(ARGS.filter((a) => !a.includes('=')))
const OPT = Object.fromEntries(
  ARGS.filter((a) => a.includes('=')).map((a) => a.split('=').slice(0, 2)),
)

const WRITE = FLAGS.has('--write')
const ALLOW_ALL = FLAGS.has('--allow-all')
const DROP_FREE = FLAGS.has('--drop-free')
const INCLUDE_PAID_ZEN = FLAGS.has('--include-paid-zen')
const ONLY = OPT['--only'] ?? OPT.only

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const DSH_INSTALL = findDshInstall().root
const PROFILE_PATH = join(resolveProfileDir(), 'cordis.patch.yml')
const CRED_PATH = join(DSH_HOME, '.credentials.yaml')
const DATA_DIR = DSH_INSTALL
  ? join(DSH_INSTALL, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data')
  : null
const UA = 'opencode-cli/2.4.5'

/** 两个通道的定义。dropFree 为真时剔除 *-free（API 侧对免费模型限流）。 */
const PROVIDERS = [
  {
    key: 'opencode-go',
    env: 'OPENCODE_GO_API_KEY',
    baseURL: 'https://opencode.ai/inference/go/openai/v1',
    listing: 'https://opencode.ai/inference/go/openai/v1/models',
    catalog: 'opencode-go.json',
    dropFree: DROP_FREE,
    dropPaid: false,
  },
  {
    key: 'opencode',
    env: 'OPENCODE_API_KEY',
    baseURL: 'https://opencode.ai/inference/v1',
    listing: 'https://opencode.ai/inference/v1/models',
    catalog: 'opencode.json',
    dropFree: false,
    dropPaid: !INCLUDE_PAID_ZEN,
  },
]

/** 从 .credentials.yaml 的 refs 段取一个引用值。 */
function readRef(name) {
  const text = readFileSync(CRED_PATH, 'utf8')
  const m = text.match(new RegExp(`^\\s*${name}:\\s*(\\S+)\\s*$`, 'm'))
  if (!m) throw new Error(`凭据引用 ${name} 未找到（${CRED_PATH}）`)
  return m[1].replace(/^["']|["']$/g, '')
}

/** 内置静态表：id -> 条目。 */
function loadInstalledCatalog(file) {
  if (!DATA_DIR) {
    console.warn('[warn] 未找到 DSH 安装目录（可用 DSH_INSTALL 环境变量指定），全部按新模型处理')
    return new Map()
  }
  const path = join(DATA_DIR, file)
  const index = new Map()
  if (!existsSync(path)) {
    console.warn(`[warn] 未找到内置模型表：${path}，全部按新模型处理`)
    return index
  }
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  for (const group of Object.values(raw)) {
    if (!group || typeof group !== 'object') continue
    for (const entry of Object.values(group)) {
      if (entry && typeof entry.id === 'string') index.set(entry.id, entry)
    }
  }
  return index
}

/** 归一化 modalities.input -> DSH 的 text/image。 */
function toInput(modalities) {
  const ins = Array.isArray(modalities?.input) ? modalities.input : []
  const out = []
  if (ins.some((m) => String(m).startsWith('text'))) out.push('text')
  if (ins.some((m) => String(m).startsWith('image/'))) out.push('image')
  return out.length > 0 ? out : ['text']
}

/** capabilities.reasoning.effort -> DSH reasoningEfforts。 */
function toEfforts(caps) {
  const list = caps?.reasoning?.effort
  if (!Array.isArray(list) || list.length === 0) return undefined
  const out = {}
  for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    if (list.includes(level)) out[level] = level
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** 是否付费：cost 形如 {text:{input:{price},output:{price}}}。 */
function isPaid(entry) {
  const cost = entry?.cost
  if (!cost || typeof cost !== 'object') return false
  const walk = (node) => {
    if (!node || typeof node !== 'object') return false
    if (typeof node.price === 'number' && node.price > 0) return true
    return Object.values(node).some(walk)
  }
  return walk(cost)
}

function yamlScalar(value) {
  const s = String(value)
  return /^[A-Za-z0-9._\-+ ]+$/.test(s) && s.length > 0 && s.trim() === s ? s : JSON.stringify(s)
}

/** 一条 modelProfile 渲染成 YAML 列表项。 */
function renderModel(model) {
  const pad = ' '.repeat(10)
  const sub = ' '.repeat(12)
  const lines = [`${pad}- id: ${yamlScalar(model.id)}`, `${sub}name: ${yamlScalar(model.name)}`]
  lines.push(`${sub}contextWindow: ${model.contextWindow}`, `${sub}maxTokens: ${model.maxTokens}`, `${sub}input:`)
  for (const m of model.input) lines.push(`${sub}  - ${m}`)
  if (model.reasoningEfforts) {
    lines.push(`${sub}reasoningEfforts:`)
    for (const [k, v] of Object.entries(model.reasoningEfforts)) lines.push(`${sub}  ${k}: ${v}`)
  }
  if (model.compat) {
    lines.push(`${sub}compat:`)
    for (const [k, v] of Object.entries(model.compat)) lines.push(`${sub}  ${k}: ${v}`)
  }
  return lines.join('\n')
}

/** 替换 providers.<key> 区块。 */
function replaceProviderBlock(yamlText, key, block) {
  const lines = yamlText.split('\n')
  const start = lines.findIndex((l) => new RegExp(`^ {6}${key}:\\s*$`).test(l))
  if (start < 0) throw new Error(`cordis.patch.yml 中未找到 "      ${key}:" 区块`)
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*(#.*)?$/.test(lines[i])) continue
    if (/^ {0,6}\S/.test(lines[i])) { end = i; break }
  }
  return [...lines.slice(0, start), block, ...lines.slice(end)].join('\n')
}

/** 重写 allowedModels：给定 provider 的条目换成新集合，其它 provider 保留。 */
function syncAllowedModels(yamlText, perProvider) {
  const lines = yamlText.split('\n')
  const start = lines.findIndex((l) => /^\s{2,6}allowedModels:\s*$/.test(l))
  if (start < 0) { console.warn('[warn] 未找到 allowedModels 段，跳过'); return yamlText }
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*(#.*)?$/.test(lines[i])) continue
    if (/^ {0,4}\S/.test(lines[i])) { end = i; break }
  }
  const keep = []
  let current = null
  for (let i = start + 1; i < end; i += 1) {
    const line = lines[i]
    const p = line.match(/^\s*-\s*provider:\s*(\S+)/)
    if (p) { current = { provider: p[1].replace(/["']/g, ''), model: undefined }; keep.push(current); continue }
    const m = line.match(/^\s*model:\s*(\S+)/)
    if (m && current) current.model = m[1].replace(/["']/g, '')
  }
  const touched = new Set(Object.keys(perProvider))
  const others = keep.filter((e) => e.model && !touched.has(e.provider))
  const pad = ' '.repeat(6)
  const entries = [
    ...Object.entries(perProvider).flatMap(([provider, models]) =>
      models.map((m) => [`${pad}- provider: ${provider}`, `${pad}  model: ${m.id}`].join('\n'))),
    ...others.map((e) => [`${pad}- provider: ${e.provider}`, `${pad}  model: ${e.model}`].join('\n')),
  ]
  return [...lines.slice(0, start + 1), ...entries, ...lines.slice(end)].join('\n')
}

async function syncOne(def) {
  const key = readRef(def.env)
  const res = await fetch(def.listing, {
    headers: { Authorization: `Bearer ${key}`, 'User-Agent': UA, Accept: 'application/json' },
  })
  if (!res.ok) throw new Error(`GET ${def.listing} -> ${res.status} ${(await res.text()).slice(0, 160)}`)
  const payload = await res.json()
  const listing = Array.isArray(payload.data) ? payload.data : []
  const installed = loadInstalledCatalog(def.catalog)

  const models = []
  for (const entry of listing) {
    const id = String(entry.id ?? '')
    if (!id) continue
    if (entry.type && entry.type !== 'chat') continue
    if (/embedding/i.test(id)) continue
    if (def.dropFree && /-free$/.test(id)) continue
    if (def.dropPaid && isPaid(entry)) continue

    const known = installed.get(id)
    const contextWindow = Number(entry.limit?.context ?? known?.contextWindow ?? 0) || 200000
    const maxTokens = Number(entry.limit?.output ?? known?.maxTokens ?? 0) || 131072
    const input = known?.input ?? toInput(entry.modalities)
    const reasoningEfforts = toEfforts(entry.capabilities)
      ?? (known?.thinkingLevelMap ? { ...known.thinkingLevelMap } : undefined)

    const model = { id, name: entry.name ?? known?.name ?? id, contextWindow, maxTokens, input }
    if (reasoningEfforts) model.reasoningEfforts = reasoningEfforts

    // compat 只能用「当前 api 的 gate 声明为 offer」的字段。两个 provider 都写成
    // api: openai-completions，而 supportsTemperature / forceAdaptiveThinking 属于
    // anthropic-messages 的 gate —— 写在这里会被 llm-pi-ai 判成
    // `sets compat "supportsTemperature", but its api is "openai-completions", which
    // does not take it`，modelErrors 一出现，整个 provider 行就在设置界面飘红。
    if (known?.api !== 'openai-completions') model.compat = { thinkingFormat: 'deepseek' }
    models.push(model)
  }
  models.sort((a, b) => a.id.localeCompare(b.id))

  const block = [
    `      ${def.key}:`,
    `        apiKeyEnv: ${def.env}`,
    `        # 由 tools/sync-opencode-models.mjs 生成，来源 ${def.listing}`,
    '        api: openai-completions',
    `        baseURL: ${def.baseURL}`,
    '        models:',
    ...models.map(renderModel),
  ].join('\n')

  const fresh = models.filter((m) => !installed.has(m.id))
  const dropped = [...installed.keys()].filter((id) => !models.some((m) => m.id === id))

  console.log(`\n=== ${def.key}  (${def.listing})`)
  console.log(`实时 ${listing.length} 条 -> 写入 ${models.length} 个 chat 模型`)
  if (fresh.length === 0) console.log('  新增：无')
  else {
    console.log(`  内置表缺失、本次新增 ${fresh.length} 个：`)
    for (const m of fresh) console.log(`    + ${m.id.padEnd(30)} ${m.name}`)
  }
  if (dropped.length > 0) {
    console.log(`  内置表有、本次未写入 ${dropped.length} 个（已下线，或被过滤规则排除）：`)
    console.log(`    - ${dropped.slice(0, 24).join(', ')}${dropped.length > 24 ? ` … 其余 ${dropped.length - 24} 个` : ''}`)
  }
  return { block, models }
}

async function main() {
  const selected = ONLY ? PROVIDERS.filter((p) => p.key === ONLY) : PROVIDERS
  if (selected.length === 0) throw new Error(`未知的 --only=${ONLY}，可选：${PROVIDERS.map((p) => p.key).join(', ')}`)

  const results = []
  for (const def of selected) results.push({ def, ...(await syncOne(def)) })

  if (!WRITE) {
    console.log('\n--- 预览（每个 provider 前 24 行，未写入）---')
    for (const r of results) {
      console.log(r.block.split('\n').slice(0, 24).join('\n'))
      console.log('...')
    }
    console.log('\n用 --write 写回 cordis.patch.yml')
    return
  }

  const original = readFileSync(PROFILE_PATH, 'utf8')
  const backup = `${PROFILE_PATH}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
  copyFileSync(PROFILE_PATH, backup)

  let next = original
  for (const r of results) next = replaceProviderBlock(next, r.def.key, r.block)
  if (ALLOW_ALL) {
    next = syncAllowedModels(next, Object.fromEntries(results.map((r) => [r.def.key, r.models])))
  }
  writeFileSync(PROFILE_PATH, next, 'utf8')

  console.log(`\n已写入 ${PROFILE_PATH}`)
  console.log(`备份：${backup}`)
  console.log('重启 DSH 后生效。')
}

main().catch((err) => { console.error('[失败]', err.message); process.exit(1) })
