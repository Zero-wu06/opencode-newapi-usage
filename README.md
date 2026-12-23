# opencode-newapi-usage

在 [OpenCode](https://opencode.ai) 里直接查看 **New API（new-api）** 网关的模型调用记录、Token 用量与花费。

一个插件包同时提供三种入口：

| 入口 | 位置 | 用途 |
| --- | --- | --- |
| **Desktop 面板** | OpenCode Desktop 会话右侧「NewAPI 调用」标签 | 本会话 Token / 估算花费 / 实际费用、费用趋势图、可上下滑动的调用卡片列表 |
| **TUI 页面** | OpenCode 终端 TUI，输入 `/newapi` | 终端里的用量汇总与调用记录表 |
| **Agent 工具 `newapi_logs`** | 对话中由模型调用 | 问模型「看看今天的调用记录 / 花了多少钱」即可得到汇总与明细 |

---

## 功能特性

### Desktop 面板

- **顶部两张卡片**
  - **本会话共调用 Tokens**：来自 OpenCode 当前会话统计，`input + cache.read + cache.write + output + reasoning`，下方小字展示输入 / 缓存 / 输出 / 推理拆分。
  - **本会话费用**：把 New API 日志精确归属到当前会话后，按 `quota / quota_per_unit` 得到的实际扣费（USD）。
- **第二行三张卡片**
  - **Tokens 估算花费**：按 Token 消耗量 × 模型在 OpenCode 中配置的单价计算，**统一按 New API 高峰期价格（基础单价 × 2）** 估算：
    - 输入 = `(prompt_tokens − cache_tokens) × input 单价 × 2`
    - 缓存 = `cache_tokens × cache.read 单价 × 2`
    - 输出 = `completion_tokens（含推理）× output 单价 × 2`
    - 下方小字展示三部分各自金额。单价来自 provider 模型配置 `cost: { input, output, cache: { read, write } }`（USD / 1M tokens）。
  - **平均首字**：首字延迟均值（含最快 / 最慢），首字延迟取 New API 日志 `other.frt`（毫秒）。
  - **平均耗时**：单次调用平均耗时（含总耗时），取日志 `use_time`。
- **费用趋势柱状图**
  - 右上角切换近 **1 / 3 / 6 / 12 小时**（按整点小时分桶，含当前小时）。
  - 图表上方显示该时间段总花费、调用次数、Tokens。
  - 鼠标悬停某根柱子时显示 `HH:00 · 费用 · 次数` 并高亮；移开后显示峰值。
  - 面板高度 < 620 时自动隐藏图表，把空间留给列表。
- **调用记录卡片列表**
  - 虚拟列表（只渲染可见行），支持滚轮上下滑动，自动撑满到面板底部。
  - 每张卡片显示：**调用时间、首字、耗时、状态**（`ok` / `异常`）。
  - 点击卡片高亮并展开详情：模型、输入/输出/缓存 Tokens、费用、首字、耗时、令牌、分组、推理强度、计费档位、请求路径、Request ID、错误信息等；再点一次收起。
  - 标题栏 **「回到最新」**：一键滚回最新一条并收起详情、取消选中。
  - 标题栏 **「刷新」**：手动刷新（立即向 New API 拉取一次，并重置自动刷新计时）。
- **范围与筛选**
  - 「本会话 / 全部记录」切换：默认「本会话」只显示当前会话的调用；「全部记录」下可选 今日 / 7 天 / 30 天 / 全部。
  - 「全部模型」下拉按模型过滤；配置了多个 New API 来源时会出现来源下拉。
- **自动打开**：插件在会话页加载时自动打开面板（每个插件生命周期一次；可在配置中关闭）。
- **时间显示**：统一按服务器本地时区格式化（Desktop 插件运行时钟是 UTC，服务端会返回 `tzOffsetMinutes` 供其换算）。

### TUI 页面

输入 `/newapi`（或命令面板 `NewAPI: 查看调用记录`）打开整页视图：

- `1` 今日、`2` 近 7 天、`3` 近 30 天、`4` 全部
- `m` 切换模型过滤、`s` 切换来源、`r` 刷新
- 表格列：时间、模型、首字、输入、输出、耗时、费用、状态

### Agent 工具 `newapi_logs`

对话里直接问例如「查一下我近 7 天的调用记录和费用」，模型会调用该工具。

参数：`range`（`today | 7d | 30d | all`，默认 `today`）、`model`（可选）、`limit`（明细条数 1~100，默认 15）、`source`（可选）。
返回：时间范围、请求次数 / 输入输出缓存 Tokens / 费用 / 平均耗时汇总、按模型统计、最近调用明细（含首字与耗时）。

---

## 数据口径

### 数据来源

| 接口 | 用途 | 备注 |
| --- | --- | --- |
| `GET {root}/api/log/token` | 该令牌的调用记录（时间、模型、Tokens、quota、`use_time`、`other.frt`、`other.cache_tokens`、`other.stream_status` 等） | 受 New API 关键限流约束 |
| `GET {root}/api/status` | `quota_per_unit`（quota → USD 换算）、站点名称 | 公共接口，不占关键限流额度；缓存 30 分钟 |

插件**不再调用** `/api/usage/token/`（该接口同样占用关键限流额度，面板已不需要它；令牌名从日志行的 `token_name` 读取）。

- 实际费用 = `quota / quota_per_unit`（USD）
- 首字延迟 = `other.frt`（毫秒；负值或缺失显示 `-`）
- 总耗时 = `use_time`（秒）
- 状态：`type === 2` 且 `other.stream_status.status` 为空 / `ok` / `success` 记为 `ok`，否则为异常

> `/api/log/token` 只返回**该令牌自己的**记录。OpenCode 使用专用令牌时，面板只显示该令牌的调用；需要看别的令牌的记录，可在插件选项里显式指定另一个 `apiKey`。

### 会话归属（本会话费用 / 调用列表）

New API 日志只记录令牌、不记录 OpenCode 会话 ID。插件通过读取当前会话的消息列表做**精确归属**：

1. 每条 `assistant` 消息代表一次模型调用，带有 `tokens { input, output, reasoning, cache: { read, write } }` 与起止时间。
2. New API 日志的 `prompt_tokens = input + cache.read + cache.write`、`completion_tokens = output + reasoning`，据此做**用量指纹匹配**，再用完成时间就近确认（允许 120 秒内偏差，取最近一条）。
3. 指纹匹配不到的调用再用紧时间窗兜底（消息创建前 2 秒 ~ 完成后 15 秒）。
4. 一条消息与一条日志一对一匹配；没有对应会话消息的记录（其他会话、历史会话、标题生成等辅助请求）不计入。

因此同一令牌下交替/同时运行多个会话时，本会话只会统计自己的调用。

> 若会话消息读取失败，会退回按会话起止时间窗口估算。

### Tokens 估算花费

- 范围：与上方「本会话费用」所选范围 / 模型过滤保持一致。
- **本会话**模式下直接由该会话的 assistant 消息逐条汇总（不依赖 New API 日志是否还在），所以旧会话也能显示。
- **全部记录**模式下由匹配到的 New API 日志汇总。
- 单价读取 OpenCode 模型目录中该 provider 模型的 `cost` 字段（USD / 1M tokens），**统一乘 2 按高峰期价格估算**（对应 New API 高峰时段 `0.3 / 1.2 / 0.006` 这类倍率）。
- 它**不是** New API 实际扣费；非高峰时段、分组倍率、活动折扣等都会让两者不同。高峰倍率目前是 `src/newapi.ts` 里的常量 `PEAK_PRICE_MULTIPLIER = 2`，需要调整时改这里即可。

provider 配置中的 `cost` 需使用 V2 结构（`cache_read` 旧写法不会被识别）：

```jsonc
"cost": {
  "input": 0.15,
  "output": 0.6,
  "cache": { "read": 0.003, "write": 0 }
}
```

### 已知限制

- **New API `/api/log/token` 只返回该令牌最近 1000 条调用记录**（不支持分页/时间过滤参数）。较早的旧会话其调用可能已滚出这 1000 条：
  - 「本会话费用」显示 `$0`、调用列表为空、平均首字/耗时为 `-`；
  - 但「本会话共调用 Tokens」和「Tokens 估算花费」来自 OpenCode 会话自身统计，仍然准确，且**不显示额外提示条**。
  - 要查看已滚出的历史记录，需要在 New API 后台或带账号权限的日志接口查询。
- 面板调用列表默认最多加载 500 条（`limit: 500`；RPC 最大 2000）；顶部与费用统计按全部匹配记录计算，首字/耗时均值按已加载明细计算。

---

## 安装与配置

### 作为本地目录插件安装

把本目录放到任意位置，然后在 `~/.config/opencode/opencode.jsonc`（或项目 `opencode.jsonc` / `.opencode/opencode.jsonc`）的 `plugins` 里加入：

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-newapi-usage",
      "options": { "provider": "New" }
    }
  ]
}
```

- `options.provider` 指向 OpenCode 里那个指向 New API 的 provider id（例如 `"New"`）。插件会复用它的 `settings.baseURL` 与 `settings.apiKey`，并调用 `/api/status` 确认它确实是 New API。
- 不写 `provider` 时会遍历所有已启用的 provider，自动找出可用的 New API 来源（多个来源可在面板/TUI 中切换）。
- 不想加载时可在 `plugins` 里用 `"-newapi-usage"` 停用。

### 作为 npm 包安装（发布到 npm 或 Git 之后）

```sh
opencode plugin add opencode-newapi-usage
# 或直接写进 opencode.jsonc 的 plugins（可用对象形式传 options）
```

### 插件选项

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `provider` | 自动探测 | OpenCode provider id，复用其 `baseURL` + `apiKey` |
| `baseURL` | — | 显式指定 New API 根地址（末尾带 `/v1` 会自动去掉） |
| `apiKey` / `apiKeyEnv` | — | 显式指定令牌，或存放令牌的环境变量名 |
| `name` | `"New API"` | 显式来源的显示名 |
| `quotaPerUnit` | 取 `/api/status` | 覆盖 `quota_per_unit` |
| `timeoutMs` | `10000` | 单次 New API 请求超时（毫秒） |
| `cacheSeconds` | `180` | 非手动读取时 `/api/log/token` 的最小真实拉取间隔秒数（30~3600）；手动「刷新」不受限 |
| `autoRefreshSeconds` | `60` | 面板界面自动刷新间隔秒数（15~3600）；设为 `0` 完全关闭定时器 |
| `autoOpen` | `true` | 插件加载时自动打开会话右侧面板；设为 `false` 仅通过 `/newapi` 打开 |
| `debug` | `false` | 在插件数据目录写入 `debug.log` 便于排查 |

```jsonc
{
  "options": {
    "provider": "New",
    // 可选显式方式：
    // "baseURL": "http://127.0.0.1:3000",
    // "apiKeyEnv": "NEWAPI_API_KEY",
    "cacheSeconds": 180,
    "autoRefreshSeconds": 60,
    "autoOpen": true
  }
}
```

---

## 限流保护与缓存策略

New API 默认对关键接口启用 **CriticalRateLimit：每 IP 每 20 分钟 20 次**，`/api/log/token`、`/api/usage/token/` 以及登录等关键操作共用这份额度（另有全局 `/api/*` 限流默认 360 次 / 180 秒）。插件做了以下保护：

1. **不调用 `/api/usage/token/`**；来源探测只用不占关键额度的 `/api/status`，缓存 30 分钟。
2. **全进程共享运行时**（`globalThis[Symbol.for("opencode-newapi-usage.runtime.v1")]`）：
   - 同一 OpenCode 服务进程内，所有工作区位置、多个窗口、TUI、Agent 工具共用一份日志缓存；
   - 同一来源的并发请求会合并成一次（in-flight 去重）；
   - 共用一份 429 冷却计时与关键请求计数。
3. **持久化缓存与冷却**：最近一次日志与 429 冷却通过插件存储落盘，服务/插件重启后继续生效，避免重启后立即重新拉取。
4. **自动刷新节流**：界面默认每 60 秒刷新一次（本会话 Token 来自 OpenCode，实时更新），但只有日志缓存超过 `cacheSeconds`（默认 180 秒）才真正请求 `/api/log/token`；纯自动运行约 6~7 次 / 20 分钟。
5. **关键请求预算**：最近 20 分钟滑动窗口内我们发出的关键请求达到 12 次后，所有**非手动**刷新直接返回缓存并在顶部提示恢复时间（「点刷新可立即更新」）；手动「刷新」始终放行。
6. **429 冷却**：收到 429 时按 `Retry-After` 记录冷却；冷却期内所有刷新（包括手动）直接返回缓存并提示剩余时间，或返回明确的重试等待时间，不发请求。
7. 想在限流严格的站点上更保守：调大 `cacheSeconds`（如 `300`）或设 `autoRefreshSeconds: 0` 只用手动刷新。

---

## 使用方法

### Desktop

1. 打开一个会话，面板会自动出现在右侧；也可以随时在输入框输入 `/newapi` 或从命令面板选「NewAPI: 查看调用记录」打开/收起。
2. 面板顶部查看本会话 Tokens、实际费用、估算花费；下方看趋势图和调用卡片列表。
3. 点击卡片看详情；点标题栏「回到最新」回到最新一条；点「刷新」立即拉取。

### TUI

输入 `/newapi` 打开整页；`1/2/3/4` 切范围，`m` 切模型，`s` 切来源，`r` 刷新。

### 对话

直接问模型，例如「帮我查一下今天用了多少 token、花了多少钱」，模型会调用 `newapi_logs`。

---

## 常见问题

**Q：上方「本会话费用」和「Tokens 估算花费」为什么不一样？**
A：前者是 New API 实际扣费（`quota / quota_per_unit`，包含高峰 2 倍、分组倍率、活动折扣等）；后者按 OpenCode 模型配置单价 **统一乘 2 按高峰价** 估算，不包含分组倍率等，两者本来就不保证相等。

**Q：切到旧会话显示 0 次调用 / $0？**
A：New API 令牌日志只保留最近 1000 条，旧会话的调用已滚出窗口；本会话 Tokens 与估算花费仍由 OpenCode 会话消息计算并正常显示。

**Q：提示「New API 限流中，显示的是 xx:xx:xx 的缓存数据」？**
A：站点触发了 429 冷却，插件正在使用缓存；等提示时间结束或按提示时间后再手动刷新即可，期间点刷新也不会发请求。

**Q：修改了插件代码后 Desktop 提示启用/需要确认？**
A：OpenCode Desktop 的插件信任与文件指纹绑定，修改 `gui/` 后会重新询问一次；点「启用」即可。正常使用不会反复询问。

**Q：估算花费显示「未配置模型单价」？**
A：provider 的模型没有配置 `cost`，或仍在使用旧的 `cache_read` 写法（需改为 `cache: { read, write }`）。

**Q：怎么完全停用？**
A：在 `opencode.jsonc` 的 `plugins` 里加入 `"-newapi-usage"`（或移除插件条目），即不再加载、不发任何请求。

---

## 开发

```sh
npm install
npm run typecheck    # tsc -p tsconfig.json --noEmit && tsc -p gui/tsconfig.json --noEmit
```

- 服务端 / TUI 类型检查：`tsc -p tsconfig.json --noEmit`（`src/**/*.ts(x)`）
- GUI 契约类型检查：`tsc -p gui/tsconfig.json --noEmit`（使用 `@opencode/plugin/gui-experimental` 的 `opencode.d.ts`）
- 修改本地插件后 OpenCode 会自动重载（配置目录被监听）；Desktop GUI 部分热重载由客户端检测，必要时在 **Settings › Extensions › Plugins** 点 Reload，或执行 `opencode service restart`。
- 服务端核心逻辑在 `src/newapi.ts`，可脱离 OpenCode 用任意 HTTP mock 测试；`gui/init.ts` 为单文件 Desktop 窗口插件，不依赖外部模块（只 `import plugin from "@opencode/plugin"`、`import ui from "@opencode/ui"`）。
- 版本要求：OpenCode `>= 2.6.0 < 3.0.0`（GUI contract `1.22`），Node `>= 20`。

### 目录结构

```
opencode-newapi-usage/
├── package.json          # exports: "."(server) / "./tui" / "./rpc" / "./gui-experimental"
├── tsconfig.json
├── README.md
├── LICENSE
├── .gitignore
├── src/
│   ├── index.ts          # 服务端插件：注册 RPC、newapi_logs 工具，注入会话/模型/存储依赖
│   ├── newapi.ts         # 来源探测、请求与缓存/限流、记录归一化、会话归属匹配、费用估算、分桶统计
│   ├── rpc.ts            # newapi.snapshot / newapi.sources RPC 契约（JSON Schema）
│   ├── tui.tsx           # TUI 页面与 /newapi 命令（OpenTUI Solid）
│   ├── format.ts         # 数字/费用/耗时/时间/首字格式化
│   └── types.ts          # 共享类型
└── gui/
    ├── plugin.toml       # Desktop GUI 插件清单（contract 1.22，capabilities = ["server-rpc"]）
    ├── init.ts           # Desktop 面板、/newapi 命令、自动打开、自动刷新定时器
    └── tsconfig.json
```

### RPC 接口

| 方法 | 输入 | 输出 |
| --- | --- | --- |
| `newapi.snapshot` | `{ source?, sessionID?, range?, from?, to?, model?, type?, limit?, chartHours?, refresh?, auto? }` | 来源、日志明细、汇总、模型统计、小时桶、会话用量、估算花费、时区偏移、限流提示等 |
| `newapi.sources` | `{ refresh? }` | 可用 New API 来源列表 |

HTTP 调用方式（需要 OpenCode 服务在运行）：

```sh
opencode api POST /api/rpc/newapi/snapshot --data '{"input":{"range":"today","limit":5}}'
```

---

## 许可证

MIT © opencode-newapi-usage contributors
