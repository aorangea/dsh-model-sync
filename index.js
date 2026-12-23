/**
 * dsh-model-sync —— DSH 启动时自动跑一次 opencode 模型清单同步。
 *
 * 做什么：
 *   插件 apply 之后延迟 `delayMs`，用 DSH 自带的 node 执行
 *   `node tools/sync-opencode-models.mjs --write --allow-all`，
 *   把 opencode 两个 provider（opencode-go / opencode）的实时模型清单写回
 *   profile 的 cordis.patch.yml（models + allowedModels）。
 *
 * 不做什么：
 *   不写开机自启、不建计划任务、不重启 DSH。DSH 已经加载过配置，
 *   所以本次同步的成果要到**下一次启动**才生效——插件只负责让
 *   “下一次启动”永远拿到一份新鲜的清单。
 *
 * 安全约束：
 *   - 独占锁：同一 profile 有多个 DSH 实例同时启动时只有一个真正跑；
 *   - 超时：超过 timeoutMs 直接 kill，不留僵尸；
 *   - 日志：结果追加到 <stateDir>/sync.log，超限自动留后半段；
 *   - 失败静默：脚本挂了只写日志，不影响 DSH 启动。
 *
 * @module dsh-model-sync
 */

import { spawn } from 'node:child_process'
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { findDshInstall } from './tools/resolve-dsh.mjs'

export const name = 'dsh-model-sync'

/** 只需要 tools 服务来挂两个手工触发的工具；同步本体不依赖任何服务。 */
export const inject = ['tools']

const PKG_DIR = dirname(fileURLToPath(import.meta.url))
/** 随包携带的同步脚本：插件装到哪儿，它就跟到哪儿。 */
const PACKAGED_SCRIPT = join(PKG_DIR, 'tools', 'sync-opencode-models.mjs')
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const DSH_INSTALL = findDshInstall().root

/** 显式配置优先，其次包内携带。 */
const resolveScript = (cfg) => {
  if (cfg.script && existsSync(cfg.script)) return cfg.script
  if (existsSync(PACKAGED_SCRIPT)) return PACKAGED_SCRIPT
  return cfg.script || PACKAGED_SCRIPT
}

const DEFAULTS = {
  /** 总开关。 */
  enabled: true,
  /** 同步脚本绝对路径；留空则自动用包内 tools/sync-opencode-models.mjs。 */
  script: '',
  /** 传给脚本的参数。--log 由脚本自己打印到 stdout。 */
  args: ['--write', '--allow-all'],
  /** 用哪个 node 跑；空 = 当前 DSH 进程的 node（自带，最稳）。 */
  nodeExe: '',
  /** 启动后延迟多少毫秒再跑，避开 DSH 启动高峰。 */
  delayMs: 1500,
  /** 单次同步的超时（毫秒）。 */
  timeoutMs: 180_000,
  /** 日志文件软上限，超过后只保留后半段。 */
  logMaxBytes: 512 * 1024,
  /** 状态目录；空 = ~/.dsh/model-sync。 */
  stateDir: '',
  /** 脚本成功但清单没变化时，是否也写一行日志。 */
  logUnchanged: true,
}

/* ------------------------------------------------------------------ utils */

const now = () => new Date().toISOString()

const resolveState = (cfg) => {
  const dir = cfg.stateDir || join(DSH_HOME, 'model-sync')
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    /* 目录建不出来时后面写日志会失败，由 safeLog 兜住 */
  }
  return dir
}

const logFile = (cfg) => join(resolveState(cfg), 'sync.log')

const trimLog = (file, max) => {
  try {
    if (statSync(file).size <= max) return
    const text = readFileSync(file, 'utf8')
    const tail = text.slice(Math.max(0, text.length - Math.floor(max / 2)))
    const cut = tail.indexOf('\n')
    // 保留行边界，避免半行
    const clean = cut >= 0 ? tail.slice(cut + 1) : tail
    const fd = openSync(file, 'w')
    writeSync(fd, `[${now()}] log rotated\n${clean}`)
    closeSync(fd)
  } catch {
    /* noop */
  }
}

const safeLog = (cfg, line) => {
  try {
    const file = logFile(cfg)
    trimLog(file, cfg.logMaxBytes)
    appendFileSync(file, `[${now()}] ${line}\n`)
  } catch {
    /* noop */
  }
  try {
    console.log(`[dsh-model-sync] ${line}`)
  } catch {
    /* noop */
  }
}

/** profile 的 cordis.patch.yml —— 同步脚本的唯一写入目标。 */
const patchPath = () => {
  const dir = process.env.DSH_PROFILE_DIR
  if (dir) return join(dir, 'cordis.patch.yml')
  return join(DSH_HOME, 'profiles', 'desktop', 'cordis.patch.yml')
}

const fingerprint = (file) => {
  try {
    const st = statSync(file)
    return { mtimeMs: st.mtimeMs, size: st.size }
  } catch {
    return null
  }
}

/** 尝试拿独占锁；拿到返回 release，拿不到返回 null。 */
const acquireLock = (dir) => {
  const lock = join(dir, 'sync.lock')
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lock, 'wx')
      writeSync(fd, String(process.pid))
      closeSync(fd)
      return () => {
        try {
          unlinkSync(lock)
        } catch {
          /* noop */
        }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') return null
      // 残留锁：pid 已经不在就清掉重试
      let pid = 0
      try {
        pid = Number(readFileSync(lock, 'utf8').trim()) || 0
      } catch {
        /* noop */
      }
      let alive = false
      if (pid > 0) {
        try {
          process.kill(pid, 0)
          alive = true
        } catch {
          alive = false
        }
      }
      if (alive) return null
      try {
        unlinkSync(lock)
      } catch {
        return null
      }
    }
  }
  return null
}

/** 跑一次脚本：返回 { ok, code, signal, ms, stdout, stderr, timedOut }。 */
const runScript = (cfg, scriptPath) =>
  new Promise((resolve) => {
    const startedAt = Date.now()
    const exe = cfg.nodeExe || process.execPath
    const child = spawn(exe, [scriptPath, ...cfg.args], {
      cwd: dirname(scriptPath),
      windowsHide: true,
      env: {
        ...process.env,
        DSH_MODEL_SYNC_TRIGGER: 'dsh-boot',
        DSH_HOME,
        ...(DSH_INSTALL ? { DSH_INSTALL: process.env.DSH_INSTALL || DSH_INSTALL } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const LIMIT = 64 * 1024
    let stdout = ''
    let stderr = ''
    let timedOut = false

    const collect = (chunk, target) => {
      const text = chunk.toString('utf8')
      if (target === 'out') stdout = (stdout + text).slice(-LIMIT)
      else stderr = (stderr + text).slice(-LIMIT)
    }

    child.stdout?.on('data', (c) => collect(c, 'out'))
    child.stderr?.on('data', (c) => collect(c, 'err'))

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        /* noop */
      }
    }, cfg.timeoutMs)
    timer.unref?.()

    const finish = (code, signal) => {
      clearTimeout(timer)
      resolve({
        ok: code === 0 && !timedOut,
        code,
        signal,
        ms: Date.now() - startedAt,
        stdout,
        stderr,
        timedOut,
      })
    }

    child.on('error', (error) => {
      stderr = `${stderr}\nspawn error: ${String(error?.message ?? error)}`
      finish(-1, null)
    })
    child.on('close', (code, signal) => finish(code, signal))
  })

/* ------------------------------------------------------------------- core */

const state = {
  /** 最近一次运行摘要（给工具用）。 */
  last: null,
  /** 是否正在跑。 */
  running: false,
}

const summarize = (cfg, trigger, result, changed) => ({
  trigger,
  ok: result.ok,
  exitCode: result.code,
  signal: result.signal,
  timedOut: result.timedOut,
  durationMs: result.ms,
  patchChanged: changed,
  restartRequired: changed,
  at: now(),
  stdoutTail: tailLines(result.stdout, 40),
  stderrTail: tailLines(result.stderr, 20),
})

const tailLines = (text, n) => {
  const lines = String(text ?? '').trimEnd().split('\n')
  return lines.slice(-n).join('\n')
}

async function runOnce(cfg, trigger) {
  const scriptPath = resolveScript(cfg)
  if (!existsSync(scriptPath)) {
    safeLog(cfg, `[${trigger}] skipped: script not found → ${scriptPath}`)
    return { ok: false, skipped: true, reason: 'script-missing', script: scriptPath }
  }

  const release = acquireLock(resolveState(cfg))
  if (!release) {
    safeLog(cfg, `[${trigger}] skipped: another sync holds the lock`)
    return { ok: false, skipped: true, reason: 'locked' }
  }

  state.running = true
  const file = patchPath()
  const before = fingerprint(file)
  safeLog(cfg, `[${trigger}] start: node ${scriptPath} ${cfg.args.join(' ')}`)

  try {
    const result = await runScript(cfg, scriptPath)
    const after = fingerprint(file)
    const changed =
      (before?.mtimeMs ?? -1) !== (after?.mtimeMs ?? -1) ||
      (before?.size ?? -1) !== (after?.size ?? -1)

    if (result.ok) {
      if (changed) {
        safeLog(
          cfg,
          `[${trigger}] ok in ${result.ms}ms — cordis.patch.yml changed, takes effect on next DSH start`,
        )
      } else if (cfg.logUnchanged) {
        safeLog(cfg, `[${trigger}] ok in ${result.ms}ms — model list unchanged`)
      }
    } else {
      const why = result.timedOut
        ? `timeout after ${cfg.timeoutMs}ms`
        : `exit ${result.code ?? 'null'}${result.signal ? ` (${result.signal})` : ''}`
      safeLog(cfg, `[${trigger}] failed: ${why}`)
      if (result.stderr.trim()) safeLog(cfg, `[${trigger}] stderr: ${tailLines(result.stderr, 20)}`)
    }

    const summary = summarize(cfg, trigger, result, changed)
    state.last = summary
    return summary
  } catch (error) {
    safeLog(cfg, `[${trigger}] crashed: ${String(error?.message ?? error)}`)
    const summary = { trigger, ok: false, crashed: true, error: String(error?.message ?? error), at: now() }
    state.last = summary
    return summary
  } finally {
    state.running = false
    release()
  }
}

/* ------------------------------------------------------------------ apply */

export function apply(ctx, rawConfig = {}) {
  const cfg = { ...DEFAULTS, ...rawConfig }
  if (cfg.enabled === false) return
  if (!Array.isArray(cfg.args)) cfg.args = DEFAULTS.args

  resolveState(cfg)

  // 启动钩子：延迟一拍再跑，避免和 DSH 自己的配置加载抢 IO。
  ctx.effect(() => {
    const timer = setTimeout(() => {
      const scriptPath = resolveScript(cfg)
      if (!existsSync(scriptPath)) {
        safeLog(cfg, `boot skipped: script not found → ${scriptPath}`)
        return
      }
      safeLog(cfg, `armed: sync on DSH boot (${scriptPath})`)
      void runOnce(cfg, 'boot')
    }, Math.max(0, cfg.delayMs))
    timer.unref?.()
    return () => {
      clearTimeout(timer)
    }
  }, 'dsh-model-sync.boot')

  /* 工具（服务缺失就静默跳过，不影响启动同步）。 */
  const textOutput = {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  }

  const registerTool = (tool) => {
    try {
      if (!ctx.tools || typeof ctx.tools.register !== 'function') return
      ctx.effect(() => ctx.tools.register(tool), `dsh-model-sync.tool.${tool.name}`)
    } catch (error) {
      safeLog(cfg, `tool ${tool.name} registration skipped: ${String(error?.message ?? error)}`)
    }
  }

  registerTool({
    name: 'model_sync_status',
    description:
      'Shows the opencode model-sync state: script path, whether it runs on DSH boot, the last run summary, and the tail of sync.log. 中文：查看 opencode 模型同步状态（脚本路径、启动是否自动跑、最近一次结果、日志尾部）。',
    parameters: {
      type: 'object',
      properties: {
        logLines: { type: 'integer', description: 'How many trailing log lines to return. 返回日志尾部行数。' },
      },
      additionalProperties: false,
    },
    output: textOutput,
    execute: async (args) => {
      const n = Number.isInteger(args?.logLines) ? Math.min(Math.max(args.logLines, 1), 200) : 20
      let logTail = ''
      try {
        const text = readFileSync(logFile(cfg), 'utf8')
        logTail = text.trimEnd().split('\n').slice(-n).join('\n')
      } catch {
        logTail = '(no log yet)'
      }
      return {
        enabled: cfg.enabled !== false,
        runsOnBoot: true,
        script: resolveScript(cfg),
        scriptExists: existsSync(resolveScript(cfg)),
        args: cfg.args,
        patch: patchPath(),
        running: state.running,
        last: state.last,
        logFile: logFile(cfg),
        logTail,
      }
    },
  })

  registerTool({
    name: 'model_sync_run',
    description:
      'Runs the opencode model sync right now (same command as the boot hook) and returns the outcome. A changed cordis.patch.yml takes effect on the next DSH start. 中文：立即执行一次 opencode 模型同步（与启动钩子同一条命令），返回结果；配置有变化需重启 DSH 生效。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textOutput,
    execute: async () => {
      if (state.running) return { ok: false, skipped: true, reason: 'already-running', last: state.last }
      return runOnce(cfg, 'tool')
    },
  })
}
