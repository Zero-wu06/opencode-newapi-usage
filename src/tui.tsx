import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { For, Show, createMemo, createSignal, onCleanup } from "solid-js"
import { NewApiRpc } from "./rpc.ts"
import {
  formatCost,
  formatDateTime,
  formatDuration,
  formatLatency,
  formatNumber,
  formatRangePoint,
  formatTokens,
  RANGE_LABELS,
} from "./format.ts"
import type { Bucket, LogRecord, SnapshotInput, SnapshotOutput } from "./types.ts"

type RangeOption = "today" | "7d" | "30d" | "all"
const RANGE_OPTIONS: RangeOption[] = ["today", "7d", "30d", "all"]
const RANGE_KEYS: Record<RangeOption, string> = { today: "1", "7d": "2", "30d": "3", all: "4" }

function padEnd(text: string, width: number): string {
  const value = text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text
  return value.padEnd(width, " ")
}

function padStart(text: string, width: number): string {
  return text.length > width ? text.slice(0, width) : text.padStart(width, " ")
}

function sparkline(buckets: Bucket[]): string {
  const chars = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"]
  const max = buckets.reduce((m, b) => Math.max(m, b.cost), 0)
  if (max <= 0) return ""
  return buckets.map((b) => chars[Math.min(7, Math.floor((b.cost / max) * 7.999))] ?? " ").join("")
}

function usageHint(data: SnapshotOutput): string {
  const usage = data.usage
  const perUnit = data.quotaPerUnit || 500_000
  if (usage.userTotalAvailable > 0 || usage.userTotalUsed > 0) {
    return `账户余额 ${formatCost(usage.userTotalAvailable / perUnit)}`
  }
  if (usage.unlimitedQuota) return `令牌已用 ${formatCost(usage.totalUsed / perUnit)}`
  if (usage.totalAvailable > 0) return `令牌剩余 ${formatCost(usage.totalAvailable / perUnit)}`
  return `配额单价 ${formatNumber(perUnit)}/USD`
}

function StatCard(props: { label: string; value: string; hint?: string }) {
  const context = usePlugin()
  const theme = context.theme
  return (
    <box
      flexDirection="column"
      flexGrow={1}
      flexShrink={1}
      backgroundColor={theme.background.raised.base}
      paddingLeft={1}
      paddingRight={1}
      paddingTop={0}
      paddingBottom={0}
      gap={0}
    >
      <text fg={theme.text.faint}>{props.label}</text>
      <text fg={theme.text.base}>
        <b>{props.value}</b>
      </text>
      <Show when={props.hint}>
        <text fg={theme.text.faint}>{props.hint}</text>
      </Show>
    </box>
  )
}

function LogRow(props: { log: LogRecord }) {
  const theme = usePlugin().theme
  const log = () => props.log
  const line = () =>
    [
      formatDateTime(log().createdAt),
      padEnd(log().model || "(unknown)", 20),
      padStart(formatLatency(log().firstTokenMs), 5),
      padStart(formatTokens(log().promptTokens), 6),
      padStart(formatTokens(log().completionTokens), 6),
      padStart(formatDuration(log().useTime), 4),
      padStart(formatCost(log().cost), 8),
      log().ok ? "ok" : "ERR",
    ].join(" ")
  return (
    <text fg={log().ok ? theme.text.base : theme.text.feedback.error.base}>
      {line()}
    </text>
  )
}

function NewApiPage() {
  const context = usePlugin()
  const theme = context.theme
  const rpc = context.client.rpc(NewApiRpc)

  const [data, setData] = createSignal<SnapshotOutput | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [loading, setLoading] = createSignal(true)
  const [range, setRange] = createSignal<RangeOption>("today")
  const [model, setModel] = createSignal("all")
  const [sourceId, setSourceId] = createSignal<string | undefined>(undefined)

  let requestSeq = 0
  let disposed = false
  onCleanup(() => {
    disposed = true
  })

  async function load(next: { range?: RangeOption; model?: string; source?: string | undefined; refresh?: boolean } = {}) {
    const seq = ++requestSeq
    const nextRange = next.range ?? range()
    const nextModel = next.model ?? model()
    const nextSource = "source" in next ? next.source : sourceId()
    setLoading(true)
    setError(null)
    const input: SnapshotInput = {
      range: nextRange,
      model: nextModel === "all" ? undefined : nextModel,
      source: nextSource,
      refresh: next.refresh === true,
      limit: 400,
    }
    try {
      const result = (await rpc.snapshot(input)) as SnapshotOutput
      if (disposed || seq !== requestSeq) return
      setData(result)
      // Drop a stale model filter if the new range no longer contains that model.
      if (nextModel !== "all" && !result.models.some((m) => m.model === nextModel)) {
        setModel("all")
        if (result.models.length !== 0 || result.total === 0) {
          void load({ range: nextRange, model: "all", source: nextSource })
          return
        }
      }
      setLoading(false)
    } catch (err: any) {
      if (disposed || seq !== requestSeq) return
      setError(err?.message ? String(err.message) : String(err))
      setLoading(false)
    }
  }

  function selectRange(next: RangeOption) {
    setRange(next)
    setModel("all")
    void load({ range: next, model: "all" })
  }

  function cycleModel() {
    const options = ["all", ...(data()?.models.map((m) => m.model) ?? [])]
    const index = Math.max(0, options.indexOf(model()))
    const next = options[(index + 1) % options.length] ?? "all"
    setModel(next)
    void load({ model: next })
  }

  function cycleSource() {
    const sources = data()?.sources ?? []
    if (sources.length < 2) {
      context.ui.toast.show({ message: "只有一个 New API 来源", variant: "info" })
      return
    }
    const currentId = data()?.source.id
    const index = Math.max(0, sources.findIndex((s) => s.id === currentId))
    const next = sources[(index + 1) % sources.length]
    if (!next) return
    setSourceId(next.id)
    setModel("all")
    void load({ source: next.id, model: "all" })
  }

  context.keymap.layer(() => ({
    mode: "global",
    priority: 20,
    commands: [
      {
        id: "newapi.page.refresh",
        title: "刷新 NewAPI 调用记录",
        bind: "r",
        run: () => void load({ refresh: true }),
      },
      { id: "newapi.page.today", title: "NewAPI: 今日", bind: "1", run: () => selectRange("today") },
      { id: "newapi.page.7d", title: "NewAPI: 近 7 天", bind: "2", run: () => selectRange("7d") },
      { id: "newapi.page.30d", title: "NewAPI: 近 30 天", bind: "3", run: () => selectRange("30d") },
      { id: "newapi.page.all", title: "NewAPI: 全部", bind: "4", run: () => selectRange("all") },
      { id: "newapi.page.model", title: "NewAPI: 切换模型过滤", bind: "m", run: cycleModel },
      { id: "newapi.page.source", title: "NewAPI: 切换来源", bind: "s", run: cycleSource },
    ],
    bindings: [
      "newapi.page.refresh",
      "newapi.page.today",
      "newapi.page.7d",
      "newapi.page.30d",
      "newapi.page.all",
      "newapi.page.model",
      "newapi.page.source",
    ],
  }))

  void load()

  const rangeLine = createMemo(() => {
    const current = data()
    if (!current) return ""
    return `${formatRangePoint(current.from)} ~ ${formatRangePoint(current.to)}`
  })

  const chartLine = createMemo(() => {
    const current = data()
    if (!current) return ""
    const buckets = current.buckets
    if (buckets.length <= 1) return ""
    const spark = sparkline(buckets)
    if (!spark) return ""
    const first = buckets[0]?.label ?? ""
    const last = buckets[buckets.length - 1]?.label ?? ""
    return `费用趋势 ${spark}  ${first} → ${last}  (峰值 ${formatCost(Math.max(...buckets.map((b) => b.cost)))})`
  })

  const rows = createMemo(() => data()?.logs ?? [])

  return (
    <box flexDirection="column" flexGrow={1} paddingLeft={2} paddingRight={2} paddingTop={1} gap={1}>
      <box flexDirection="row" gap={2} alignItems="center">
        <text fg={theme.text.base}>
          <b>NewAPI 调用记录</b>
        </text>
        <Show when={data()}>
          {(current) => (
            <text fg={theme.text.muted}>
              {`${current().source.name} · token ${current().source.tokenName || "-"} · ${current().systemName}`}
            </text>
          )}
        </Show>
        <Show when={loading()}>
          <text fg={theme.text.feedback.info.base}>加载中…</text>
        </Show>
      </box>

      <box flexDirection="row" gap={2}>
        <For each={RANGE_OPTIONS}>
          {(option) => (
            <text fg={range() === option ? theme.text.feedback.success.base : theme.text.muted}>
              {`${RANGE_KEYS[option]} ${RANGE_LABELS[option]}${range() === option ? " ●" : ""}`}
            </text>
          )}
        </For>
        <text fg={theme.text.muted}>{`模型 ${model() === "all" ? "全部" : model()}`}</text>
        <Show when={rangeLine()}>
          <text fg={theme.text.faint}>{rangeLine()}</text>
        </Show>
      </box>

      <Show when={error()}>
        <box flexDirection="column" gap={0}>
          <text fg={theme.text.feedback.error.base}>{`加载失败：${error()}`}</text>
          <text fg={theme.text.faint}>检查 New API 地址/令牌，或按 r 重试</text>
        </box>
      </Show>

      <Show when={data()?.notice}>
        <text fg={theme.text.feedback.warning.base}>{data()?.notice}</text>
      </Show>

      <Show when={data()}>
        {(current) => (
          <box flexDirection="column" gap={1}>
            <box flexDirection="row" gap={2}>
              <StatCard
                label="请求"
                value={`${formatNumber(current().totals.requests)} 次`}
                hint={`匹配 ${formatNumber(current().total)} 条`}
              />
              <StatCard
                label="Tokens"
                value={formatTokens(current().totals.promptTokens + current().totals.completionTokens)}
                hint={`入 ${formatTokens(current().totals.promptTokens)} · 出 ${formatTokens(
                  current().totals.completionTokens,
                )} · 缓存 ${formatTokens(current().totals.cacheTokens)}`}
              />
              <StatCard
                label="费用"
                value={formatCost(current().totals.cost)}
                hint={`平均 ${formatCost(current().totals.requests ? current().totals.cost / current().totals.requests : 0)} / 次`}
              />
              <StatCard
                label="平均耗时"
                value={formatDuration(current().totals.avgUseTime)}
                hint={usageHint(current())}
              />
            </box>
            <Show when={chartLine()}>
              <text fg={theme.text.muted}>{chartLine()}</text>
            </Show>
          </box>
        )}
      </Show>

      <box flexDirection="row" gap={1}>
        <text fg={theme.text.faint}>{padEnd("时间", 14)}</text>
        <text fg={theme.text.faint}>{padEnd("模型", 20)}</text>
        <text fg={theme.text.faint}>{padStart("首字", 5)}</text>
        <text fg={theme.text.faint}>{padStart("输入", 6)}</text>
        <text fg={theme.text.faint}>{padStart("输出", 6)}</text>
        <text fg={theme.text.faint}>{padStart("耗时", 4)}</text>
        <text fg={theme.text.faint}>{padStart("费用", 8)}</text>
        <text fg={theme.text.faint}>状态</text>
      </box>

      <scrollbox flexGrow={1} scrollY={true} focused={true}>
        <Show
          when={rows().length > 0}
          fallback={
            <Show when={!loading() && !error()}>
              <text fg={theme.text.muted}>该范围内没有调用记录</text>
            </Show>
          }
        >
          <For each={rows()}>{(log) => <LogRow log={log} />}</For>
        </Show>
      </scrollbox>

      <text fg={theme.text.faint}>
        r 刷新 · 1/2/3/4 切换时间范围 · m 切换模型 · s 切换来源 · ↑↓ 或滚轮滚动
      </text>
    </box>
  )
}

export default Plugin.define({
  id: "newapi-usage.tui",
  setup(context) {
    const unregister = context.ui.router.register({
      name: "newapi",
      render: () => <NewApiPage />,
    })
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "newapi-usage.open",
          title: "NewAPI: 查看调用记录",
          description: "打开 New API 调用记录、token 用量与费用页面",
          group: "NewAPI",
          palette: true,
          suggested: true,
          slash: { name: "newapi", aliases: ["newapi-usage"] },
          run: () => {
            context.ui.router.navigate({ type: "plugin", name: "newapi" })
          },
        },
      ],
      bindings: ["newapi-usage.open"],
    }))
    return () => unregister()
  },
})
