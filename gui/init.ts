import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

interface LogRecord {
  id: number
  createdAt: number
  type: number
  model: string
  tokenName: string
  userName: string
  group: string
  promptTokens: number
  completionTokens: number
  cacheTokens: number
  totalTokens: number
  quota: number
  cost: number
  useTime: number
  firstTokenMs: number
  stream: boolean
  ok: boolean
  status: string
  content: string
  requestId: string
  requestPath: string
  effort: string
  tier: string
}

interface ModelSummary {
  model: string
  count: number
  promptTokens: number
  completionTokens: number
  cacheTokens: number
  quota: number
  cost: number
}

interface Bucket {
  label: string
  start: number
  requests: number
  cost: number
  tokens: number
}

interface Totals {
  requests: number
  promptTokens: number
  completionTokens: number
  cacheTokens: number
  quota: number
  cost: number
  useTime: number
  avgUseTime: number
}

interface UsageSummary {
  tokenName: string
  totalUsed: number
  totalAvailable: number
  totalGranted: number
  unlimitedQuota: boolean
  userTotalUsed: number
  userTotalAvailable: number
}

interface SourceInfo {
  id: string
  name: string
  baseURL: string
  tokenName: string
}

interface SessionSummary {
  sessionID: string
  title: string
  created: number
  updated: number
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
  cost: number
}

interface CostEstimate {
  inputCost: number
  cacheCost: number
  outputCost: number
  totalCost: number
  priced: boolean
}

interface SnapshotOutput {
  source: SourceInfo
  sources: SourceInfo[]
  fetchedAt: number
  from: number
  to: number
  quotaPerUnit: number
  systemName: string
  logs: LogRecord[]
  total: number
  models: ModelSummary[]
  totals: Totals
  buckets: Bucket[]
  usage: UsageSummary
  session: SessionSummary
  estimatedCost: CostEstimate
  tzOffsetMinutes: number
  notice: string
}

const RANGE_ITEMS = [
  { id: "today", label: "今日" },
  { id: "7d", label: "7 天" },
  { id: "30d", label: "30 天" },
  { id: "all", label: "全部" },
]

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "0"
  const rounded = Math.round(value)
  const negative = rounded < 0
  const digits = String(Math.abs(rounded))
  let out = ""
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ","
    out += digits[i]
  }
  return negative ? `-${out}` : out
}

function formatTokens(value: number): string {
  if (!Number.isFinite(value)) return "0"
  const abs = Math.abs(value)
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}K`
  return formatNumber(value)
}

function formatCost(usd: number): string {
  if (!Number.isFinite(usd)) return "$0"
  const abs = Math.abs(usd)
  const sign = usd < 0 ? "-" : ""
  if (abs === 0) return "$0"
  if (abs < 0.0001) return `${sign}$${abs.toFixed(6)}`
  if (abs < 0.01) return `${sign}$${abs.toFixed(4)}`
  if (abs < 1) return `${sign}$${abs.toFixed(3)}`
  return `${sign}$${abs.toFixed(2)}`
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0s"
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1).replace(/\.0$/, "") : Math.round(seconds)}s`
  const total = Math.round(seconds)
  if (total < 3600) return `${Math.floor(total / 60)}m${pad2(total % 60)}s`
  return `${Math.floor(total / 3600)}h${pad2(Math.floor((total % 3600) / 60))}m`
}

/** First-token latency from milliseconds, "-" when unknown. */
function formatLatency(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "-"
  if (ms < 1000) return `${Math.round(ms)}ms`
  return formatDuration(ms / 1000)
}

// The Desktop plugin window's own clock runs in UTC (new Date(ms).getHours() is off by the
// local UTC offset), so epoch times are formatted with the server's local offset instead.
let displayTzOffsetMinutes = -new Date().getTimezoneOffset()

function shiftedDate(ms: number): Date {
  return new Date(ms + displayTzOffsetMinutes * 60_000)
}

function formatDateTime(ms: number): string {
  const d = shiftedDate(ms)
  return `${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`
}

function formatClock(ms: number): string {
  const d = shiftedDate(ms)
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`
}

function formatRangePoint(ms: number): string {
  const d = shiftedDate(ms)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Layout = ctx.GetService("Layout")
  const App = ctx.GetService("App")
  const changed = ctx.CreateSignal()

  const panelId = "logs"
  const debugEnabled = ctx.options.debug === true
  let debugQueue: Promise<unknown> = Promise.resolve()
  function debugLog(message: string) {
    if (!debugEnabled) return
    try {
      const line = `${new Date().toISOString()} ${message}\n`
      debugQueue = debugQueue
        .then(() => App.ReadDataFileAsync("debug.log"))
        .then((old) => App.WriteDataFileAsync("debug.log", `${old ?? ""}${line}`.slice(-16000)))
        .catch(() => {})
    } catch {
      // ignore
    }
  }

  let scope: "session" | "all" = "session"
  let activeSessionId = ""
  let range = "today"
  let model = "all"
  let source = ""
  let selectedId = ""
  // Bumping this remounts the virtual list so it starts again at the newest (top) card.
  let listResetSeq = 0
  let lastLoaded = 0
  let loading = false
  let requestSeq = 0
  let snapshot: SnapshotOutput | null = null
  let errorText = ""
  let deferred = false
  // Desktop chart window: last 1 / 3 / 6 / 12 hourly slots (see chart card selector).
  let chartHours = 6
  let hoverIndex = -1
  let autoTimer: any = null
  // UI tick interval (seconds, default 60; 0 disables the timer entirely). The server still paces
  // actual New API log fetches with its cache (default 180s), so ticking faster does not increase
  // New API requests.
  const configuredAutoRefreshSeconds = Number(ctx.options.autoRefreshSeconds)
  const AUTO_REFRESH_ENABLED = !(Number.isFinite(configuredAutoRefreshSeconds) && configuredAutoRefreshSeconds <= 0)
  const AUTO_REFRESH_INTERVAL_MS = AUTO_REFRESH_ENABLED
    ? Math.min(
        3_600_000,
        Math.max(
          15_000,
          Math.round(
            (Number.isFinite(configuredAutoRefreshSeconds) && configuredAutoRefreshSeconds > 0
              ? configuredAutoRefreshSeconds
              : 60) * 1000,
          ),
        ),
      )
    : 0

  function stopAutoTimer() {
    if (autoTimer != null) {
      try {
        clearInterval(autoTimer)
      } catch {
        // ignore
      }
      autoTimer = null
    }
  }

  function startAutoTimer() {
    stopAutoTimer()
    if (!AUTO_REFRESH_ENABLED || AUTO_REFRESH_INTERVAL_MS <= 0) return
    try {
      autoTimer = setInterval(() => {
        if (!loading) load(false, true)
      }, AUTO_REFRESH_INTERVAL_MS)
    } catch {
      autoTimer = null
    }
  }

  function findLog(id: string): LogRecord | undefined {
    if (!snapshot) return undefined
    for (const log of snapshot.logs) {
      if (String(log.id) === id) return log
    }
    return undefined
  }

  function jumpToLatest() {
    selectedId = ""
    listResetSeq++
    changed.Fire()
  }

  function load(refresh: boolean, auto = false) {
    const seq = ++requestSeq
    loading = true
    errorText = ""
    // A manual refresh restarts the one-minute automatic refresh cadence.
    if (refresh && autoTimer != null) startAutoTimer()
    debugLog(`load seq=${seq} scope=${scope} session=${activeSessionId} refresh=${refresh} auto=${auto}`)
    changed.Fire()
    task.spawn(async () => {
      try {
        const payload: Record<string, any> = {
          sessionID: activeSessionId ? activeSessionId : undefined,
          model: model === "all" ? undefined : model,
          source: source ? source : undefined,
          refresh,
          auto: auto ? true : undefined,
          limit: 500,
          chartHours,
        }
        // Session scope: omitting `range` lets the server bound the log list by the session's lifetime.
        if (scope === "all") payload.range = range
        const res = await Server.RpcAsync<SnapshotOutput>("newapi", "snapshot", payload)
        if (seq !== requestSeq) return
        if (!res.ok || !res.json) {
          const body = res.json as any
          const message =
            (body && (body.message || (body.data && body.data.message))) ||
            res.error ||
            res.text ||
            `HTTP ${res.status}`
          loading = false
          errorText = String(message)
          debugLog(`load rpc error seq=${seq}: ${errorText}`)
          changed.Fire()
          return
        }
        // Server.RpcAsync may return the raw HTTP envelope { output: ... } (or an unwrapped object
        // on newer hosts); accept both shapes.
        let out = res.json as any
        if (out && typeof out === "object" && out.output && typeof out.output === "object") out = out.output
        else if (out && typeof out === "object" && out.data && typeof out.data === "object" && out.data.logs) out = out.data
        debugLog(`load ok seq=${seq} keys=${out && typeof out === "object" ? Object.keys(out).join(",") : typeof out} logs=${out && out.logs ? out.logs.length : "?"} sessionTokens=${out && out.session ? out.session.totalTokens : "?"}`)
        if (!out || !Array.isArray(out.logs)) {
          loading = false
          errorText = `New API 返回了无法识别的数据：${String(res.text ?? "").slice(0, 160)}`
          changed.Fire()
          return
        }
        if (typeof out.tzOffsetMinutes === "number" && Number.isFinite(out.tzOffsetMinutes)) {
          displayTzOffsetMinutes = out.tzOffsetMinutes
        }
        snapshot = out as SnapshotOutput
        hoverIndex = -1
        loading = false
        loading = false
        lastLoaded = Date.now()
        errorText = ""
        if (!source && out.source && out.source.id) source = out.source.id
        if (model !== "all" && !(out.models as ModelSummary[]).some((m: ModelSummary) => m.model === model)) {
          model = "all"
          changed.Fire()
          load(false)
          return
        }
        if (selectedId) {
          let stillThere = false
          for (const log of out.logs) {
            if (String(log.id) === selectedId) {
              stillThere = true
              break
            }
          }
          if (!stillThere) selectedId = ""
        }
        changed.Fire()
      } catch (error: any) {
        if (seq !== requestSeq) return
        loading = false
        errorText = String(error?.message ?? error)
        debugLog(`load exception seq=${seq}: ${errorText}`)
        changed.Fire()
      }
    })
  }

  function ensureLoadedSoon() {
    if (deferred || loading || snapshot) return
    deferred = true
    task.defer(() => {
      deferred = false
      if (!loading && !snapshot) load(false)
    })
  }

  function statCard(label: string, value: number, text: string, hint: string): UiNode {
    return ui.col({ grow: 1, minW: 0, fill: "surface-1", radius: 10, pad: 10, gap: 2 }, [
      ui.text(label, { size: 11, color: "text-weak" }),
      ui.metric({ value, text, size: 16, weight: "semibold", color: "text-strong" }),
      ui.text(hint, { size: 10, color: "text-weaker", wrap: true }),
    ])
  }

  function selectRow(view: View): UiNode {
    const models: UiSelectOption[] = [{ value: "all", label: "全部模型" }]
    if (snapshot) {
      for (const m of snapshot.models) {
        models.push({ value: m.model, label: `${m.model} (${formatNumber(m.count)} 次 · ${formatCost(m.cost)})` })
      }
    }
    const selects: UiNode[] = [
      ui.select({
        key: "newapi-model-select",
        grow: 1,
        value: model,
        options: models,
        onChange: view.Handler((ev) => {
          const next = ev.value ?? "all"
          if (next === model) return
          model = next
          selectedId = ""
          listResetSeq++
          snapshot = null
          load(false)
        }),
      }),
    ]
    if (snapshot && snapshot.sources.length > 1) {
      const sourceOptions: UiSelectOption[] = snapshot.sources.map((s) => ({
        value: s.id,
        label: `${s.name}${s.tokenName ? ` · ${s.tokenName}` : ""}`,
      }))
      selects.push(
        ui.select({
          key: "newapi-source-select",
          w: 180,
          value: source || (snapshot.source ? snapshot.source.id : ""),
          options: sourceOptions,
          onChange: view.Handler((ev) => {
            const next = ev.value ?? ""
            if (!next || next === source) return
            source = next
            model = "all"
            selectedId = ""
            listResetSeq++
            snapshot = null
            load(false)
          }),
        }),
      )
    }
    return ui.row({ w: "full", gap: 8, align: "center" }, selects)
  }

  function buildPanel(view: View, props: PanelProps): UiNode {
    const compact = props.compact === true || props.width < 380
    // Short panels hide the chart and tighten gaps so the card list keeps as much height as possible.
    const short = props.height > 0 && props.height < 620
    const rootGap = short ? 8 : 10
    const children: UiNode[] = []

    const current = snapshot
    const subtitle = current
      ? `${current.source.name} · token ${current.source.tokenName || "-"} · 更新于 ${formatClock(current.fetchedAt)}`
      : "查看 New API 网关的调用记录、token 用量与费用"

    children.push(
      ui.row({ w: "full", gap: 6, align: "center" }, [
        ui.icon("clock", { size: 16, color: "accent" }),
        ui.col({ gap: 0, grow: 1, minW: 0 }, [
          ui.text("NewAPI 调用记录", { size: 15, weight: "semibold", color: "text-strong" }),
          ui.text(subtitle, { size: 11, color: "text-weaker", truncate: true }),
        ]),
        ui.button({
          key: "newapi-latest",
          text: "回到最新",
          icon: "arrow-up",
          size: "small",
          variant: "outline",
          onPress: view.Handler(() => jumpToLatest()),
        }),
        ui.button({
          key: "newapi-refresh",
          text: "刷新",
          icon: "refresh",
          size: "small",
          variant: "outline",
          loading,
          onPress: view.Handler(() => load(true)),
        }),
      ]),
    )

    children.push(
      ui.segmented({
        key: "newapi-scope",
        w: "full",
        items: [
          { id: "session", label: "本会话" },
          { id: "all", label: "全部记录" },
        ],
        value: scope,
        onChange: view.Handler((ev) => {
          const next = ev.value === "all" ? "all" : "session"
          if (next === scope) return
          scope = next
          model = "all"
          selectedId = ""
          listResetSeq++
          snapshot = null
          load(false)
        }),
      }),
    )

    if (scope === "all") {
      children.push(
        ui.segmented({
          key: "newapi-range",
          w: "full",
          items: RANGE_ITEMS,
          value: range,
          onChange: view.Handler((ev) => {
            const next = ev.value ?? "today"
            if (next === range) return
            range = next
            model = "all"
            selectedId = ""
            listResetSeq++
            snapshot = null
            load(false)
          }),
        }),
      )
    }

    children.push(selectRow(view))

    if (errorText && !current) {
      children.push(
        ui.col({ w: "full", fill: "status-danger-bg", radius: 10, pad: 12, gap: 6 }, [
          ui.row({ gap: 6, align: "center" }, [
            ui.icon("circle-exclamation", { size: 14, color: "status-danger" }),
            ui.text("无法获取调用记录", { size: 13, weight: "semibold", color: "status-danger-strong" }),
          ]),
          ui.text(errorText, { size: 12, color: "text-base", wrap: true, selectable: true }),
          ui.row({ gap: 8 }, [
            ui.button({
              key: "newapi-retry",
              text: "重试",
              size: "small",
              variant: "outline",
              onPress: view.Handler(() => load(true)),
            }),
          ]),
        ]),
      )
      return ui.col({ w: "full", h: "full", pad: 14, gap: rootGap, fill: "bg-base" }, children)
    }

    if (!current) {
      children.push(
        ui.row({ w: "full", pad: 24, gap: 8, align: "center", justify: "center" }, [
          ui.loader({ size: 18 }),
          ui.text("正在加载调用记录…", { size: 12, color: "text-weak" }),
        ]),
      )
      return ui.col({ w: "full", h: "full", pad: 14, gap: rootGap, fill: "bg-base" }, children)
    }

    if (errorText) {
      children.push(
        ui.col({ w: "full", fill: "status-danger-bg", radius: 8, pad: 8, gap: 4 }, [
          ui.text(`刷新失败（下方为上次数据）：${errorText}`, {
            size: 11,
            color: "status-danger-strong",
            wrap: true,
          }),
        ]),
      )
    }

    if (current.notice) {
      children.push(
        ui.col({ w: "full", fill: "status-warning-bg", radius: 8, pad: 8, gap: 4 }, [
          ui.text(current.notice, { size: 11, color: "status-warning", wrap: true }),
        ]),
      )
    }

    const totals = current.totals
    const session = current.session

    // --- Top summary: this session's tokens + cost (as requested) ---
    const hasSession = session.totalTokens > 0 || session.inputTokens > 0 || session.outputTokens > 0
    const sessionTokensText = hasSession ? formatNumber(session.totalTokens) : "-"
    const cacheTotal = session.cacheReadTokens + session.cacheWriteTokens
    const sessionHint = hasSession
      ? `约 ${formatTokens(session.totalTokens)} · 输入 ${formatTokens(session.inputTokens)}${cacheTotal > 0 ? `（缓存 ${formatTokens(cacheTotal)}）` : ""} · 输出 ${formatTokens(session.outputTokens)}${session.reasoningTokens > 0 ? ` · 推理 ${formatTokens(session.reasoningTokens)}` : ""}`
      : loading
        ? "正在读取会话用量…"
        : "无法读取会话用量（OpenCode 未返回该会话）"
    const costLabel = scope === "session" ? "本会话费用" : "所选范围费用"

    children.push(
      ui.row({ w: "full", gap: 8, align: "stretch" }, [
        ui.col({ grow: 2, minW: 0, fill: "surface-1", radius: 10, pad: 12, gap: 2 }, [
          ui.text("本会话共调用 Tokens", { size: 11, color: "text-weak" }),
          ui.metric({
            value: session.totalTokens,
            text: sessionTokensText,
            size: 23,
            weight: "semibold",
            color: "text-strong",
          }),
          ui.text(sessionHint, { size: 11, color: "text-weaker", wrap: true }),
        ]),
        ui.col({ grow: 1, minW: 96, fill: "surface-1", radius: 10, pad: 12, gap: 2 }, [
          ui.text(costLabel, { size: 11, color: "text-weak" }),
          ui.metric({
            value: totals.cost,
            text: formatCost(totals.cost),
            size: 23,
            weight: "semibold",
            color: "text-strong",
          }),
          ui.text(`${formatNumber(totals.requests)} 次调用`, { size: 11, color: "text-weaker", truncate: true }),
        ]),
      ]),
    )

    // --- Secondary stats: first-token latency, duration, balance ---
    const firstTokenSamples: number[] = []
    for (const log of current.logs) {
      if (log.firstTokenMs > 0) firstTokenSamples.push(log.firstTokenMs)
    }
    let avgFirst = 0
    let minFirst = 0
    let maxFirst = 0
    if (firstTokenSamples.length > 0) {
      minFirst = firstTokenSamples[0]!
      maxFirst = firstTokenSamples[0]!
      let sum = 0
      for (const ms of firstTokenSamples) {
        sum += ms
        if (ms < minFirst) minFirst = ms
        if (ms > maxFirst) maxFirst = ms
      }
      avgFirst = sum / firstTokenSamples.length
    }
    const hasCalls = totals.requests > 0
    const firstHint =
      firstTokenSamples.length > 0
        ? `最快 ${formatLatency(minFirst)} · 最慢 ${formatLatency(maxFirst)}`
        : hasCalls
          ? "New API 未返回首字延迟"
          : "暂无调用记录"

    const est = current.estimatedCost
    const estHint = est.priced
      ? `入 ${formatCost(est.inputCost)} · 缓 ${formatCost(est.cacheCost)} · 出 ${formatCost(est.outputCost)}`
      : hasCalls || session.totalTokens > 0
        ? "未配置模型单价"
        : "暂无调用记录"

    children.push(
      ui.row({ w: "full", gap: 8 }, [
        statCard("Tokens 估算花费", est.totalCost, formatCost(est.totalCost), estHint),
        statCard("平均首字", avgFirst, hasCalls ? formatLatency(avgFirst) : "-", firstHint),
        statCard(
          "平均耗时",
          totals.avgUseTime,
          hasCalls ? formatDuration(totals.avgUseTime) : "-",
          hasCalls ? `总耗时 ${formatDuration(totals.useTime)}` : "暂无调用记录",
        ),
      ]),
    )

    const buckets = current.buckets
    const chartHeight = props.height >= 820 ? 84 : 56
    if (!compact && !short && buckets.length > 0) {
      let totalCost = 0
      let totalRequests = 0
      let totalTokens = 0
      let peakIndex = 0
      for (let i = 0; i < buckets.length; i++) {
        const b = buckets[i]!
        totalCost += b.cost
        totalRequests += b.requests
        totalTokens += b.tokens
        if (b.cost > (buckets[peakIndex]?.cost ?? 0)) peakIndex = i
      }
      const peak = buckets[peakIndex]
      const safeHover = hoverIndex >= 0 && hoverIndex < buckets.length ? hoverIndex : -1
      const hovered = safeHover >= 0 ? buckets[safeHover] : undefined
      const infoText = hovered
        ? `${hovered.label} · ${formatCost(hovered.cost)} · ${formatNumber(hovered.requests)} 次`
        : peak
          ? `峰值 ${formatCost(peak.cost)}（${peak.label}）`
          : ""
      children.push(
        ui.col({ w: "full", fill: "surface-1", radius: 10, pad: 10, gap: 4 }, [
          ui.row({ w: "full", align: "center", gap: 8 }, [
            ui.text("费用趋势", { size: 12, weight: "medium", color: "text-weak" }),
            ui.spacer({ grow: 1 }),
            ui.segmented({
              key: "newapi-chart-hours",
              w: 216,
              items: [
                { id: "1", label: "1 小时" },
                { id: "3", label: "3 小时" },
                { id: "6", label: "6 小时" },
                { id: "12", label: "12 小时" },
              ],
              value: String(chartHours),
              onChange: view.Handler((ev) => {
                const next = Number(ev.value)
                if (next !== 1 && next !== 3 && next !== 6 && next !== 12) return
                if (next === chartHours) return
                chartHours = next
                hoverIndex = -1
                load(false)
              }),
            }),
          ]),
          ui.row({ w: "full", align: "center", gap: 6 }, [
            ui.text(`近 ${chartHours} 小时花费`, { size: 12, color: "text-weak" }),
            ui.metric({
              value: totalCost,
              text: formatCost(totalCost),
              size: 17,
              weight: "semibold",
              color: "text-strong",
            }),
            ui.text(`· ${formatNumber(totalRequests)} 次 · ${formatTokens(totalTokens)} tokens`, {
              size: 11,
              color: "text-weaker",
            }),
            ui.spacer({ grow: 1 }),
            ui.text(infoText, {
              size: 11,
              color: hovered ? "text-base" : "text-weaker",
              truncate: true,
            }),
          ]),
          ui.chart({
            key: "newapi-chart",
            kind: "bar",
            w: "full",
            height: chartHeight,
            labels: buckets.map((b) => b.label),
            series: [{ name: "费用 (USD)", values: buckets.map((b) => Number(b.cost.toFixed(6))), color: "accent" }],
            hoveredIndex: safeHover >= 0 ? safeHover : undefined,
            onHover: view.Handler((ev) => {
              const rawIdx = (ev as any).index
              const next =
                typeof rawIdx === "number" && rawIdx >= 0 && rawIdx < buckets.length ? Math.floor(rawIdx) : -1
              if (next === hoverIndex) return
              hoverIndex = next
              changed.Fire()
            }),
          }),
        ]),
      )
    }

    // --- Call list as scrollable cards (newest first; server already sorts by createdAt desc) ---
    const logs: LogRecord[] = current.logs
    function logCard(log: LogRecord): UiNode {
      const id = String(log.id)
      const isSelected = selectedId === id
      return ui.row(
        {
          key: `newapi-log-${id}`,
          w: "full",
          gap: 10,
          align: "center",
          fill: isSelected ? "surface-selected" : "surface-1",
          hover: "surface-hover",
          radius: 10,
          pad: 10,
          cursor: "pointer",
          onPress: view.Handler(() => {
            selectedId = selectedId === id ? "" : id
            changed.Fire()
          }),
        },
        [
          ui.col({ grow: 1, minW: 0, gap: 0 }, [
            ui.text("调用时间", { size: 10, color: "text-weaker" }),
            ui.text(formatDateTime(log.createdAt), { size: 13, mono: true, color: "text-strong" }),
          ]),
          ui.col({ w: 64, gap: 0 }, [
            ui.text("首字", { size: 10, color: "text-weaker" }),
            ui.text(formatLatency(log.firstTokenMs), { size: 13, mono: true, color: "text-base" }),
          ]),
          ui.col({ w: 56, gap: 0 }, [
            ui.text("耗时", { size: 10, color: "text-weaker" }),
            ui.text(formatDuration(log.useTime), { size: 13, mono: true, color: "text-base" }),
          ]),
          ui.col({ w: 48, gap: 2, align: "start" }, [
            ui.text("状态", { size: 10, color: "text-weaker" }),
            ui.badge({ text: log.ok ? "ok" : "异常", variant: log.ok ? "success" : "danger" }),
          ]),
        ],
      )
    }

    if (logs.length > 0) {
      children.push(
        ui.virtualList({
          key: `newapi-log-list-${listResetSeq}`,
          w: "full",
          grow: 1,
          shrink: true,
          minH: 110,
          count: logs.length,
          estimatedRowHeight: 56,
          gap: 6,
          version: `${current.fetchedAt}:${logs.length}:${model}`,
          rowVersions: logs.map((log) => (String(log.id) === selectedId ? "1" : "0")),
          rowKey: (index: number) => String(logs[index]!.id),
          renderRow: (index: number) => logCard(logs[index]!),
        }),
      )
    } else {
      children.push(
        ui.col(
          {
            w: "full",
            grow: 1,
            minH: 120,
            gap: 8,
            align: "center",
            justify: "center",
            fill: "surface-1",
            radius: 10,
          },
          [ui.text(loading ? "正在加载调用记录…" : "该范围内没有调用记录", { size: 12, color: "text-weak" })],
        ),
      )
    }

    const selected = selectedId ? findLog(selectedId) : undefined
    if (selected) {
      const detail: UiNode[] = [
        ui.row({ w: "full", align: "center", gap: 8 }, [
          ui.text(`调用详情 #${selected.id}`, { size: 12, weight: "semibold", color: "text-strong" }),
          ui.badge({ text: selected.ok ? "成功" : "异常", variant: selected.ok ? "success" : "danger" }),
          ui.spacer({ grow: 1 }),
          ui.button({
            key: "newapi-detail-close",
            text: "关闭",
            size: "small",
            variant: "ghost",
            onPress: view.Handler(() => {
              selectedId = ""
              changed.Fire()
            }),
          }),
        ]),
        ui.text(
          `${formatDateTime(selected.createdAt)} · ${selected.model || "(unknown)"} · 首字 ${formatLatency(selected.firstTokenMs)} · 耗时 ${formatDuration(selected.useTime)}${selected.stream ? " · 流式" : ""} · ${formatCost(selected.cost)}`,
          { size: 12, color: "text-base", wrap: true },
        ),
        ui.text(
          `Tokens: 输入 ${formatNumber(selected.promptTokens)} · 输出 ${formatNumber(selected.completionTokens)} · 缓存 ${formatNumber(selected.cacheTokens)} · quota ${formatNumber(selected.quota)}`,
          { size: 11, color: "text-weak", wrap: true },
        ),
        ui.text(
          `令牌 ${selected.tokenName || "-"} · 分组 ${selected.group || "-"}${selected.effort ? ` · 推理强度 ${selected.effort}` : ""}${selected.tier ? ` · 计费档 ${selected.tier}` : ""}${selected.requestPath ? ` · ${selected.requestPath}` : ""}`,
          { size: 11, color: "text-weak", wrap: true },
        ),
      ]
      if (selected.requestId) {
        detail.push(
          ui.text(`Request ID: ${selected.requestId}`, {
            size: 11,
            color: "text-weaker",
            mono: true,
            selectable: true,
            wrap: true,
          }),
        )
      }
      if (selected.content) {
        detail.push(
          ui.text(`内容: ${selected.content}`, {
            size: 11,
            color: selected.ok ? "text-weak" : "status-danger",
            wrap: true,
          }),
        )
      }
      children.push(ui.col({ w: "full", fill: "surface-2", radius: 8, pad: 10, gap: 4 }, detail))
    }

    const footer =
      scope === "session"
        ? `本会话共 ${formatNumber(current.total)} 次调用，已加载 ${logs.length} 条 · 上下滑动列表，点击卡片查看详情`
        : `共匹配 ${formatNumber(current.total)} 条，已加载 ${logs.length} 条 · 上下滑动列表，点击卡片查看详情`
    children.push(ui.text(footer, { size: 11, color: "text-weaker" }))

    return ui.col({ w: "full", h: "full", pad: 14, gap: rootGap, fill: "bg-base" }, children)
  }

  let lastRenderLogKey = ""

  function switchSession(sessionId: string) {
    if (activeSessionId === sessionId) return
    activeSessionId = sessionId
    snapshot = null
    selectedId = ""
    model = "all"
    listResetSeq++
    lastLoaded = 0
  }

  ctx.AddPanel({
    id: panelId,
    title: "NewAPI 调用",
    description: "查看本会话的 token 用量、费用、每次调用的时间与首字延迟",
    icon: "clock",
    width: 600,
    render: (view, props) => {
      switchSession(props.sessionId)
      const renderKey = `${props.sessionId}:${props.active ? 1 : 0}:${loading ? 1 : 0}:${snapshot ? 1 : 0}`
      if (renderKey !== lastRenderLogKey) {
        lastRenderLogKey = renderKey
        debugLog(`render session=${props.sessionId} active=${props.active} loading=${loading} hasData=${!!snapshot} width=${props.width}`)
      }
      if (props.active) {
        ensureLoadedSoon()
        if (AUTO_REFRESH_ENABLED && autoTimer == null) startAutoTimer()
      } else if (autoTimer != null) {
        stopAutoTimer()
      }
      const version = [
        changed.Version(),
        view.dark ? "d" : "l",
        scope,
        activeSessionId,
        range,
        model,
        chartHours,
        source,
        selectedId,
        loading ? "1" : "0",
        String(props.width),
        String(props.height),
      ].join("|")
      return view.Memo("newapi-panel", version, () => buildPanel(view, props))
    },
    onFocus: (props) => {
      switchSession(props.sessionId)
      if (!snapshot || Date.now() - lastLoaded > 60_000) load(false)
    },
  })

  ctx.AddCommand({
    id: "open",
    title: "NewAPI: 查看调用记录",
    description: "打开 New API 调用记录面板，查看调用明细、token 用量与费用",
    group: "NewAPI",
    keywords: "newapi 调用记录 用量 费用 日志 token usage logs",
    slash: { name: "newapi" },
    run: () => {
      debugLog("command open run: TogglePanel")
      Layout.TogglePanel(panelId)
    },
  })

  // Open the panel automatically the first time this plugin loads on a session route, so the
  // session's tokens / cost / per-call list appear in the session side region without typing
  // /newapi. Set plugin option "autoOpen": false to disable.
  const autoOpen = ctx.options.autoOpen !== false
  let autoOpened = false
  debugLog(`setup options=${JSON.stringify(ctx.options)} dataDir=${(() => { try { return App.PluginDataDir() } catch { return "?" } })()}`)
  function autoOpenPanel(source: string, attempt: number) {
    if (!autoOpen || autoOpened) return
    let route: RouteInfo | null = null
    try {
      route = App.Route()
    } catch (error: any) {
      debugLog(`autoOpen[${source}#${attempt}] route error: ${error?.message ?? error}`)
      return
    }
    if (!route || route.kind !== "session" || !route.sessionId) {
      if (attempt <= 1) debugLog(`autoOpen[${source}#${attempt}] skip route=${JSON.stringify(route)}`)
      return
    }
    let state = "closed"
    try {
      state = String(Layout.PanelState(panelId, route.sessionId))
    } catch (error: any) {
      debugLog(`autoOpen[${source}#${attempt}] PanelState error: ${error?.message ?? error}`)
      state = "closed"
    }
    let result: any = "noop"
    if (state !== "visible") {
      try {
        result = Layout.OpenPanel(panelId, { sessionId: route.sessionId })
      } catch (error: any) {
        debugLog(`autoOpen[${source}#${attempt}] OpenPanel error: ${error?.message ?? error}`)
        return
      }
    }
    debugLog(`autoOpen[${source}#${attempt}] session=${route.sessionId} state=${state} OpenPanel=>${String(result)}`)
    autoOpened = true
  }
  task.defer(() => autoOpenPanel("defer", 1))
  task.delay(0.3, () => autoOpenPanel("delay300", 1))
  task.delay(1.0, () => autoOpenPanel("delay1000", 2))
  task.delay(2.5, () => autoOpenPanel("delay2500", 3))
  if (autoOpen) {
    App.RouteChanged.Connect((route: RouteInfo) => {
      debugLog(`route changed: ${JSON.stringify(route)}`)
      task.defer(() => autoOpenPanel("route", 1))
    })
  }
})
