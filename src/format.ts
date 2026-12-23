import type { RangeKey } from "./types.ts"

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

/** 1234567 -> "1,234,567" */
export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "0"
  return Math.round(value).toLocaleString("en-US")
}

/** 381387197 -> "381.39M", 1011333 -> "1.01M", 12345 -> "12.3K" */
export function formatTokens(value: number): string {
  if (!Number.isFinite(value)) return "0"
  const abs = Math.abs(value)
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}K`
  return formatNumber(value)
}

/** USD amount with enough precision for tiny per-call costs. */
export function formatCost(usd: number): string {
  if (!Number.isFinite(usd)) return "$0"
  const abs = Math.abs(usd)
  const sign = usd < 0 ? "-" : ""
  if (abs === 0) return "$0"
  if (abs < 0.0001) return `${sign}$${abs.toFixed(6)}`
  if (abs < 0.01) return `${sign}$${abs.toFixed(4)}`
  if (abs < 1) return `${sign}$${abs.toFixed(3)}`
  return `${sign}$${abs.toFixed(2)}`
}

/** 7 -> "7s", 62 -> "1m02s", 3725 -> "1h02m" */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0s"
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1).replace(/\.0$/, "") : Math.round(seconds)}s`
  const total = Math.round(seconds)
  if (total < 3600) return `${Math.floor(total / 60)}m${pad2(total % 60)}s`
  return `${Math.floor(total / 3600)}h${pad2(Math.floor((total % 3600) / 60))}m`
}

/** First-token latency from milliseconds (new-api `other.frt`), "-" when unknown. */
export function formatLatency(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "-"
  if (ms < 1000) return `${Math.round(ms)}ms`
  return formatDuration(ms / 1000)
}

/** Local "MM-DD HH:mm:ss". */
export function formatDateTime(ms: number): string {
  const d = new Date(ms)
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

/** Local "HH:mm:ss". */
export function formatClock(ms: number): string {
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

/** Local "YYYY-MM-DD HH:mm". */
export function formatRangePoint(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export const RANGE_LABELS: Record<RangeKey, string> = {
  today: "今日",
  "7d": "近 7 天",
  "30d": "近 30 天",
  all: "全部",
  custom: "自定义",
  session: "本会话",
}

export function typeLabel(type: number): string {
  switch (type) {
    case 1:
      return "充值"
    case 2:
      return "消费"
    case 3:
      return "管理"
    case 4:
      return "系统"
    case 5:
      return "错误"
    default:
      return "其他"
  }
}
