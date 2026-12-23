export type RangeKey = "today" | "7d" | "30d" | "all" | "custom" | "session"

export interface SnapshotInput {
  /** Source (provider) id. Defaults to the first detected New API source. */
  source?: string
  /**
   * OpenCode session id (Desktop session panel). When set, the response also carries the
   * session's own token totals, and omitting `range` restricts logs to the session's lifetime.
   */
  sessionID?: string
  /** Time range. Omit together with `sessionID` to scope to the session, otherwise defaults to "today". */
  range?: RangeKey
  /** Custom range start, epoch milliseconds (only with range: "custom"). */
  from?: number
  /** Custom range end, epoch milliseconds (only with range: "custom"). */
  to?: number
  /** Exact model name, or omit / "all" for every model. */
  model?: string
  /** Log type filter (new-api: 1 topup, 2 consume, 3 manage, 4 system, 5 error). */
  type?: number
  /** Maximum number of log rows to return (default 300, max 2000). */
  limit?: number
  /**
   * When set (1..48), `buckets` is built as `chartHours` hourly slots ending with the current hour
   * (the Desktop chart's 近 3 / 6 / 12 小时 selector) instead of the range's own buckets.
   */
  chartHours?: number
  /** Skip the short source-detection cache and re-probe New API endpoints. */
  refresh?: boolean
  /**
   * True for the Desktop panel's automatic once-a-minute refresh tick. Auto fetches are skipped
   * when the recent New API critical-request budget is nearly used up (manual refresh ignores it).
   */
  auto?: boolean
}

export interface LogRecord {
  id: number
  /** Epoch milliseconds. */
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
  /** Raw new-api quota units. */
  quota: number
  /** USD cost (quota / quota_per_unit). */
  cost: number
  /** Seconds. */
  useTime: number
  /** Time to first token in milliseconds (new-api `other.frt`); 0 when not reported. */
  firstTokenMs: number
  stream: boolean
  ok: boolean
  /** "ok" or the failure reason reported by new-api. */
  status: string
  content: string
  requestId: string
  requestPath: string
  effort: string
  tier: string
}

export interface ModelSummary {
  model: string
  count: number
  promptTokens: number
  completionTokens: number
  cacheTokens: number
  quota: number
  cost: number
}

export interface Bucket {
  label: string
  /** Bucket start, epoch milliseconds. */
  start: number
  requests: number
  cost: number
  tokens: number
}

export interface Totals {
  requests: number
  promptTokens: number
  completionTokens: number
  cacheTokens: number
  quota: number
  cost: number
  useTime: number
  avgUseTime: number
}

export interface UsageSummary {
  tokenName: string
  /** Quota units. Divide by quotaPerUnit for USD. */
  totalUsed: number
  totalAvailable: number
  totalGranted: number
  unlimitedQuota: boolean
  userTotalUsed: number
  userTotalAvailable: number
}

export interface SourceInfo {
  id: string
  name: string
  baseURL: string
  tokenName: string
}

/** Cost estimated from token consumption with the model unit prices configured in OpenCode. */
export interface CostEstimate {
  /** Fresh (non-cached) prompt tokens × input price. */
  inputCost: number
  /** Cache-read tokens × cache read price. */
  cacheCost: number
  /** Completion tokens (output + reasoning) × output price. */
  outputCost: number
  totalCost: number
  /** True when at least one matched call's model had a configured unit price. */
  priced: boolean
}

/** Token usage of the OpenCode session itself (from OpenCode, not from New API). */
export interface SessionSummary {
  sessionID: string
  title: string
  /** Epoch milliseconds. */
  created: number
  /** Epoch milliseconds. */
  updated: number
  /** Non-cached input tokens. */
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** input + output + reasoning + cache read + cache write. */
  totalTokens: number
  /** Cost reported by OpenCode (may be 0 when model pricing is not configured there). */
  cost: number
}

export interface SnapshotOutput {
  source: SourceInfo
  sources: SourceInfo[]
  /** Epoch milliseconds. */
  fetchedAt: number
  /** Effective range, epoch milliseconds (inclusive). */
  from: number
  to: number
  quotaPerUnit: number
  systemName: string
  logs: LogRecord[]
  /** Matched rows before the `limit` cap. */
  total: number
  models: ModelSummary[]
  totals: Totals
  buckets: Bucket[]
  usage: UsageSummary
  /** Session token totals; all zeros / empty fields when no sessionID was supplied or it could not be read. */
  session: SessionSummary
  /** Cost of the filtered calls computed from token usage × configured model prices (not New API's quota). */
  estimatedCost: CostEstimate
  /**
   * Server local timezone offset east of UTC in minutes (e.g. 480 for UTC+8). Desktop plugin
   * windows format epoch times with this instead of their own clock timezone.
   */
  tzOffsetMinutes: number
  /** Non-empty when cached data was served because New API is rate limiting or a previous fetch failed. */
  notice: string
}
