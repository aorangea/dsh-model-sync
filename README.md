# dsh-model-sync

DeepSeek Harness（DSH）启动时自动刷新 `opencode` / `opencode-go` 模型清单的插件。它把最新可用模型写入当前 profile 的 `cordis.patch.yml`，让下一次启动拿到完整列表。

## 功能

- DSH 启动后延迟 `delayMs`（默认 1.5 秒）执行一次同步，避开启动高峰。
- 从 OpenCode 的模型接口拉取清单，并用已安装的 pi-ai catalog 补全上下文窗口、最大输出等字段。
- 只重写 profile 里的 `opencode` 与 `opencode-go` 两个 provider 配置及 `allowedModels`，写入前自动备份；其他配置不动。
- 同一 profile 同时启动多个 DSH 时使用文件锁，只有一个实例执行同步；单次运行超时会被终止。
- 不写开机启动、不建计划任务、不改系统代理。

## 安装

要求 DSH 0.3.x、Node.js 20+。把本仓库放到本机插件目录，例如 `~/.dsh/plugins/dsh-model-sync`，然后在 DSH profile 的 `package.json` 里添加依赖：

```jsonc
{
  "dependencies": {
    "dsh-model-sync": "link:C:\\Users\\<你的用户名>\\.dsh\\plugins\\dsh-model-sync"
  }
}
```

安装依赖后，将 `dsh-model-sync` 加入该 profile 的 `dsh.profile.bundles`，重启或重载 DSH。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖默认值：

```yaml
- id: model-sync
  name: 'dsh-model-sync'
  config:
    enabled: true
    delayMs: 1500
    timeoutMs: 180000
```

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否在启动时自动同步 |
| `script` | `''` | 自定义同步脚本；留空使用包内 `tools/sync-opencode-models.mjs` |
| `args` | `['--write', '--allow-all']` | 传给同步脚本的参数，可加 `--drop-free`、`--include-paid-zen` 或 `--only=opencode` |
| `nodeExe` | `''` | 运行脚本的 Node；留空使用当前 DSH 的 Node |
| `delayMs` | `1500` | 启动后延迟毫秒数 |
| `timeoutMs` | `180000` | 单次同步超时毫秒数 |
| `logMaxBytes` | `524288` | 日志文件软上限，超出时保留后半段 |
| `stateDir` | `''` | 日志目录；留空为 `$DSH_HOME/model-sync`（默认 `~/.dsh/model-sync`） |
| `logUnchanged` | `true` | 清单无变化时是否也记一行日志 |

## 环境与路径

- `DSH_HOME`：DSH 数据目录，默认 `~/.dsh`。
- `DSH_PROFILE_DIR`：要修改的 profile 目录；默认 `$DSH_HOME/profiles/desktop`。
- `DSH_INSTALL`：DSH 应用安装目录（含 `node_modules/@earendil-works/pi-ai`）。不设置时插件会从 DSH 进程路径自动探测，也支持解包后的 `resources/app.asar/dsh`；找不到时仍会同步模型，但全部按新模型处理，配置字段可能不如安装目录可推断得完整。
- `OPENCODE_API_KEY` / `OPENCODE_GO_API_KEY`：由同步脚本从启动环境读取，用于请求对应通道的模型列表。插件本身不保存、不打印这些 key；如果当前 shell 没有该变量，脚本会尝试读取 `$DSH_HOME/.credentials.yaml` 中的引用。

也可以手动运行脚本，检查或执行同步：

```bash
# 查看当前与远端差异，不写入（按脚本默认 dry-run 行为）
node tools/sync-opencode-models.mjs --only=opencode-go

# 写入 profile（与插件启动时默认参数相同）
node tools/sync-opencode-models.mjs --write --allow-all

# 查看 DSH 内置 pi-ai 对错误配置的诊断
node tools/inspect-pi-ai-errors.mjs

# 校验当前 profile 的模型字段
node tools/validate-pi-ai-config.mjs
```

调试脚本支持 `DSH_INSTALL=...`、`DSH_PROFILE_DIR=...`，或在命令行传 `--profile-dir=<目录>` / 一个 YAML 路径。

## 工具

插件挂载两个工具，用于查看状态和立即触发一次同步：

| 工具 | 用途 |
|---|---|
| `model_sync_status` | 最近一次同步是否成功、耗时、配置是否变化，以及日志位置 |
| `model_sync_run` | 立刻运行一次同步，返回本次结果 |

改变 profile 的模型清单后，DSH 需要**重启**或重新加载配置才能使用新清单。

## 日志与故障

日志默认写入 `$DSH_HOME/model-sync/sync.log`，单文件超过 `logMaxBytes` 后自动截断保留后半段。同步失败不会阻塞 DSH 启动，错误会记入日志并反映在 `model_sync_status` 中。常见问题：

- `未找到 DSH 安装目录`：设置 `DSH_INSTALL` 指向 DSH 安装根目录后重试。
- `找不到 profile cordis.patch.yml`：确认 `DSH_PROFILE_DIR` 或默认 profile 路径正确。
- 拉取失败：检查对应 `OPENCODE_*_API_KEY` 和本机网络连通性。

## License

[MIT](./LICENSE)
