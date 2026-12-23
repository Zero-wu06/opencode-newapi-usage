import type {
  Bucket,
  CostEstimate,
  LogRecord,
  ModelSummary,
  RangeKey,
  SessionSummary,
  SnapshotInput,
  SnapshotOutput,
  SourceInfo,
  Totals,
  UsageSummary,
} from "./types.ts"
import { typeLabel } from "./format.ts"

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_QUOTA_PER_UNIT = 500_000
// /api/usage/token/ and /api/status are probed rarely: /api/usage/token/ also falls under New
// API's critical rate limit, so keep its cache long (token name / quota unit rarely change).
const SOURCE_CACHE_TTL_MS = 30 * 60_000
// Default server-side log cache for non-manual reads: the panel ticks every minute, but New API's
// /api/log/token is only actually called when this cache has expired (at most once per 120s by
// default -> ~10 requests / 20 minutes, comfortably under the default 20 / 20 minutes limit).
const DEFAULT_LOG_CACHE_SECONDS = 180
// New API's CriticalRateLimit defaults to 20 requests / 20 minutes per IP and is shared by
// /api/log/token and /api/usage/token/. Automatic (non-manual) fetches pause below that budget so
// manual refreshes and other critical calls from this IP still fit.
const CRITICAL_WINDOW_MS = 20 * 60_000
const AUTO_REFRESH_CRITICAL_BUDGET = 12
const MAX_LIMIT = 2000
const DEFAULT_LIMIT = 300

function formatClockTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export type NewApiErrorCode = "config" | "auth" | "network" | "http" | "parse" | "ratelimit"

export class NewApiError extends Error {
  readonly code: NewApiErrorCode
  /** For "ratelimit" errors: how long New API asked us to wait (milliseconds). */
  readonly retryAfterMs?: number

  constructor(message: string, code: NewApiErrorCode = "http", retryAfterMs?: number) {
    super(message)
    this.name = "NewApiError"
    this.code = code
    this.retryAfterMs = retryAfterMs
  }
}

function parseRetryAfter(header: string | null): number {
  if (header) {
    const seconds = Number(header)
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(Math.max(Math.round(seconds * 1000), 1000), 3_600_000)
    }
    const date = Date.parse(header)
    if (Number.isFinite(date)) {
      return Math.min(Math.max(date - Date.now(), 1000), 3_600_000)
    }
  }
  return 60_000
}

function formatWait(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest > 0 ? `${minutes} 分 ${rest} 秒` : `${minutes} 分钟`
}

export interface PluginOptions {
  /** New API root URL, e.g. http://127.0.0.1:3000 (a trailing /v1 is stripped). */
  baseURL?: unknown
  /** New API token (sk-...). Prefer leaving this out and letting the plugin reuse the OpenCode provider key. */
  apiKey?: unknown
  /** Name of an environment variable that holds the token. */
  apiKeyEnv?: unknown
  /** OpenCode provider id (e.g. "New") whose baseURL/apiKey should be used. */
  provider?: unknown
  /** Display name for an explicitly configured source. */
  name?: unknown
  /** Override quota_per_unit if /api/status does not report it. */
  quotaPerUnit?: unknown
  /** Per-request timeout in milliseconds. */
  timeoutMs?: unknown
  /**
   * Minimum seconds between automatic (non-manual) fetches of /api/log/token served from cache.
   * Default 120; clamped to 30..3600. Manual refresh always bypasses this.
   */
  cacheSeconds?: unknown
}

type ProviderLike = {
  id?: unknown
  name?: unknown
  activation?: unknown
  settings?: Record<string, unknown> | null
}

interface Candidate {
  id: string
  name: string
  baseURL: string
  apiKey: string
}

interface StatusInfo {
  quotaPerUnit: number
  systemName: string
}

interface ResolvedSource extends SourceInfo {
  apiKey: string
  status: StatusInfo
  usage: UsageSummary
}

export interface NewApiService {
  snapshot(input: SnapshotInput, signal?: AbortSignal): Promise<SnapshotOutput>
  sources(refresh?: boolean, signal?: AbortSignal): Promise<SourceInfo[]>
}

function asString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function asNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value)
  return Number.isFinite(n) ? n : 0
}

function asPositive(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : Number(value)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/** Strip trailing slashes and a trailing /v1 (or /v1/...) so management endpoints resolve against the server root. */
export function toApiRoot(input: string): string {
  let url = input.trim().replace(/\/+$/, "")
  url = url.replace(/\/v1$/i, "")
  return url.replace(/\/+$/, "")
}

function timeoutMsOf(options: PluginOptions): number {
  const value = asPositive(options.timeoutMs)
  if (!value) return DEFAULT_TIMEOUT_MS
  return Math.min(Math.max(value, 1000), 60_000)
}

async function requestJson(
  url: string,
  apiKey: string | undefined,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<any> {
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: combined,
    })
  } catch (error: any) {
    if (signal?.aborted) throw error
    if (timeout.aborted || error?.name === "TimeoutError") {
      throw new NewApiError(`请求超时（${timeoutMs}ms）：${url}`, "network")
    }
    throw new NewApiError(`无法连接 ${url}：${error?.message ?? String(error)}`, "network")
  }
  let text: string
  try {
    text = await response.text()
  } catch (error: any) {
    if (signal?.aborted) throw error
    throw new NewApiError(`读取响应失败：${url}：${error?.message ?? String(error)}`, "network")
  }
  if (response.status === 429) {
    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"))
    throw new NewApiError(
      `New API 接口限流（HTTP 429），请在 ${formatWait(retryAfterMs)}后重试`,
      "ratelimit",
      retryAfterMs,
    )
  }
  if (!response.ok) {
    throw new NewApiError(
      `HTTP ${response.status} ${response.statusText}：${url}${text ? ` — ${text.slice(0, 160)}` : ""}`,
      "http",
    )
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new NewApiError(`响应不是合法 JSON：${url} — ${text.slice(0, 120)}`, "parse")
  }
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const s = asString(value)
    if (s) return s
  }
  return undefined
}

function collectCandidates(
  options: PluginOptions,
  providers: ProviderLike[],
  env: Record<string, string | undefined>,
): Candidate[] {
  const out: Candidate[] = []
  const seen = new Set<string>()
  const add = (id: string, name: string, baseURL: string, apiKey: string) => {
    const root = toApiRoot(baseURL)
    if (!root || !apiKey) return
    const key = `${root}|${apiKey}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ id: id || "config", name: name || "New API", baseURL: root, apiKey })
  }

  const wanted = firstString(options.provider)
  const apiKeyEnvName = firstString(options.apiKeyEnv)
  const explicitBase = firstString(options.baseURL)
  const explicitKey = firstString(
    options.apiKey,
    apiKeyEnvName ? env[apiKeyEnvName] : undefined,
    explicitBase ? env.NEWAPI_API_KEY : undefined,
  )

  if (explicitBase || explicitKey) {
    let match: ProviderLike | undefined
    if (wanted) match = providers.find((p) => asString(p?.id) === wanted)
    if (!match && explicitBase && !explicitKey) {
      const root = toApiRoot(explicitBase)
      match = providers.find((p) => {
        const base = asString(p?.settings?.baseURL)
        return base ? toApiRoot(base) === root : false
      })
    }
    if (!match && explicitKey) {
      match = providers.find((p) => asString(p?.settings?.apiKey) === explicitKey)
    }
    const base = explicitBase ?? asString(match?.settings?.baseURL)
    const key = explicitKey ?? asString(match?.settings?.apiKey)
    if (base && key) {
      add(
        wanted ?? asString(match?.id) ?? "config",
        firstString(options.name, match?.name) ?? "New API",
        base,
        key,
      )
    }
  }

  if (out.length === 0) {
    for (const provider of providers) {
      if (!provider || typeof provider !== "object") continue
      const id = asString(provider.id)
      if (!id) continue
      if (wanted && id !== wanted) continue
      if (!wanted && provider.activation !== undefined && provider.activation !== "enabled") continue
      const base = asString(provider.settings?.baseURL)
      const key = asString(provider.settings?.apiKey)
      if (!base || !key) continue
      add(id, asString(provider.name) ?? id, base, key)
    }
  }

  return out
}

function parseUsage(data: any): UsageSummary {
  const uq = data?.user_quota && typeof data.user_quota === "object" ? data.user_quota : {}
  return {
    tokenName: asString(data?.name) ?? "",
    totalUsed: asNumber(data?.total_used),
    totalAvailable: asNumber(data?.total_available),
    totalGranted: asNumber(data?.total_granted),
    unlimitedQuota: data?.unlimited_quota === true,
    userTotalUsed: asNumber(uq.total_used),
    userTotalAvailable: asNumber(uq.total_available),
  }
}

async function probeSource(
  candidate: Candidate,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  quotaOverride: number | undefined,
): Promise<ResolvedSource> {
  // Only /api/status is probed here: it is public and not under New API's CriticalRateLimit.
  // /api/usage/token/ would consume a critical request slot, so the balance endpoint is not
  // called at all any more (the panel derives everything from the log rows; the token name comes
  // from the log rows' token_name field).
  const statusJson = await requestJson(`${candidate.baseURL}/api/status`, undefined, signal, timeoutMs)
  const statusData = statusJson?.data
  if (
    statusJson?.success !== true ||
    !statusData ||
    typeof statusData !== "object" ||
    typeof statusData.quota_per_unit !== "number"
  ) {
    throw new NewApiError(`${candidate.baseURL} 不是可识别的 New API 服务（/api/status 响应不匹配）`, "config")
  }

  const quotaPerUnit =
    quotaOverride ?? (asPositive(statusData.quota_per_unit) || DEFAULT_QUOTA_PER_UNIT)
  const systemName = asString(statusData.system_name) ?? "New API"

  return {
    id: candidate.id,
    name: candidate.name,
    baseURL: candidate.baseURL,
    tokenName: "",
    apiKey: candidate.apiKey,
    status: { quotaPerUnit, systemName },
    usage: {
      tokenName: "",
      totalUsed: 0,
      totalAvailable: 0,
      totalGranted: 0,
      unlimitedQuota: false,
      userTotalUsed: 0,
      userTotalAvailable: 0,
    },
  }
}

async function fetchRawLogs(
  baseURL: string,
  apiKey: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<any[]> {
  const pageSize = 1000
  const seen = new Set<number>()
  const out: any[] = []

  for (let page = 0; page < 50; page++) {
    const url = `${baseURL}/api/log/token?p=${page}&page_size=${pageSize}&type=0`
    let json: any
    try {
      json = await requestJson(url, apiKey, signal, timeoutMs)
    } catch (error) {
      if (page === 0) throw error
      break
    }
    if (json?.success !== true) {
      if (page > 0) break
      const message = asString(json?.message) ?? asString(json?.code) ?? "unknown error"
      const code: NewApiErrorCode = json?.code === "AUTH_UNAUTHORIZED" ? "auth" : "http"
      throw new NewApiError(`获取调用记录失败：${message}`, code)
    }
    const batch: any[] = Array.isArray(json.data) ? json.data : []
    let added = 0
    for (let i = 0; i < batch.length; i++) {
      const item = batch[i]
      if (!item || typeof item !== "object") continue
      const rawId = Number(item.id)
      const key = Number.isFinite(rawId) ? rawId : -(out.length + 1)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(item)
      added++
    }
    // Servers that ignore pagination return the same full list again: stop once nothing new arrives.
    if (batch.length < pageSize || added === 0) break
  }

  return out
}

function parseOther(raw: unknown): Record<string, any> {
  if (raw && typeof raw === "object") return raw as Record<string, any>
  if (typeof raw !== "string" || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" ? (parsed as Record<string, any>) : {}
  } catch {
    return {}
  }
}

function normalizeLog(raw: any, quotaPerUnit: number): LogRecord {
  const other = parseOther(raw?.other)
  const rawTime = asNumber(raw?.created_at)
  const createdAt = rawTime > 1e12 ? rawTime : rawTime * 1000
  const quota = asNumber(raw?.quota)
  const promptTokens = asNumber(raw?.prompt_tokens)
  const completionTokens = asNumber(raw?.completion_tokens)
  const cacheTokens = asNumber(other.cache_tokens)
  const type = asNumber(raw?.type)
  const streamStatus = other.stream_status && typeof other.stream_status === "object" ? other.stream_status : {}
  const reportedStatus = asString(streamStatus.status) ?? ""
  const endReason = asString(streamStatus.end_reason) ?? ""
  const content = typeof raw?.content === "string" ? raw.content.slice(0, 500) : ""
  const ok =
    type === 2 && (reportedStatus === "" || reportedStatus === "ok" || reportedStatus === "success")
  let status = reportedStatus || (ok ? "ok" : type === 2 ? endReason || "unknown" : typeLabel(type))
  if (!ok && content && (status === "unknown" || type === 5)) status = content.slice(0, 60)

  return {
    id: asNumber(raw?.id),
    createdAt,
    type,
    model: asString(raw?.model_name) ?? "",
    tokenName: asString(raw?.token_name) ?? "",
    userName: asString(raw?.username) ?? "",
    group: asString(raw?.group) ?? "",
    promptTokens,
    completionTokens,
    cacheTokens,
    totalTokens: promptTokens + completionTokens,
    quota,
    cost: quotaPerUnit > 0 ? quota / quotaPerUnit : 0,
    useTime: asNumber(raw?.use_time),
    firstTokenMs: Math.max(0, Math.round(asNumber(other.frt))),
    stream: raw?.is_stream === true,
    ok,
    status,
    content,
    requestId: asString(raw?.request_id) ?? "",
    requestPath: asString(other.request_path) ?? "",
    effort: asString(other.reasoning_effort) ?? "",
    tier: asString(other.matched_tier) ?? "",
  }
}

function startOfDay(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function startOfHour(ms: number): number {
  const d = new Date(ms)
  d.setMinutes(0, 0, 0)
  return d.getTime()
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

function computeBounds(
  input: SnapshotInput,
  logs: LogRecord[],
  now: number,
): { range: RangeKey; from: number; to: number } {
  const range: RangeKey = input.range ?? "today"
  let minLog = Number.POSITIVE_INFINITY
  let maxLog = Number.NEGATIVE_INFINITY
  for (const log of logs) {
    if (log.createdAt < minLog) minLog = log.createdAt
    if (log.createdAt > maxLog) maxLog = log.createdAt
  }
  const hasLogs = Number.isFinite(minLog) && Number.isFinite(maxLog)

  if (range === "custom") {
    const from = Number.isFinite(input.from) ? Number(input.from) : 0
    const rawTo = Number.isFinite(input.to) ? Number(input.to) : now
    return { range, from, to: Math.max(from, rawTo) }
  }
  if (range === "all") {
    return {
      range,
      from: hasLogs ? minLog : now,
      to: Math.max(now, hasLogs ? maxLog : now),
    }
  }

  const todayStart = startOfDay(now)
  let from = todayStart
  if (range === "7d" || range === "30d") {
    const days = range === "7d" ? 7 : 30
    const d = new Date(todayStart)
    d.setDate(d.getDate() - (days - 1))
    from = d.getTime()
  }
  // Include logs that are slightly ahead of the local clock instead of silently dropping them.
  const to = Math.max(now, hasLogs ? maxLog : now)
  return { range, from, to }
}

interface RawBucket {
  label: string
  start: number
  end: number
}

function buildRawBuckets(range: RangeKey, from: number, to: number): RawBucket[] {
  const dayMs = 86_400_000
  if (range === "today" || (range === "session" && to - from <= 36 * 3_600_000)) {
    const base = startOfHour(from)
    const count = Math.min(48, Math.max(1, Math.floor((to - base) / 3_600_000) + 1))
    const buckets: RawBucket[] = []
    for (let h = 0; h < count; h++) {
      const start = base + h * 3_600_000
      const d = new Date(start)
      buckets.push({ label: `${pad2(d.getHours())}:00`, start, end: start + 3_600_000 })
    }
    return buckets
  }

  const firstDay = startOfDay(from)
  const lastDay = startOfDay(to)
  const spanDays = Math.round((lastDay - firstDay) / dayMs) + 1

  if (spanDays <= 45) {
    const buckets: RawBucket[] = []
    const count = Math.max(1, spanDays)
    for (let i = 0; i < count; i++) {
      const d = new Date(firstDay)
      d.setDate(d.getDate() + i)
      const start = d.getTime()
      const next = new Date(start)
      next.setDate(next.getDate() + 1)
      buckets.push({
        label: `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
        start,
        end: next.getTime(),
      })
    }
    return buckets
  }

  const first = new Date(firstDay)
  first.setDate(1)
  first.setHours(0, 0, 0, 0)
  const months: RawBucket[] = []
  const cursor = new Date(first.getTime())
  while (cursor.getTime() <= lastDay && months.length < 120) {
    const start = cursor.getTime()
    const next = new Date(cursor.getTime())
    next.setMonth(next.getMonth() + 1)
    months.push({
      label: `${cursor.getFullYear()}-${pad2(cursor.getMonth() + 1)}`,
      start,
      end: next.getTime(),
    })
    cursor.setMonth(cursor.getMonth() + 1)
  }
  return months
}

function accumulateBuckets(raw: RawBucket[], logs: LogRecord[]): Bucket[] {
  const buckets: Bucket[] = raw.map((b) => ({ label: b.label, start: b.start, requests: 0, cost: 0, tokens: 0 }))
  if (!buckets.length) return buckets
  for (const log of logs) {
    // Buckets are contiguous and ascending: binary search the bucket containing the log.
    let lo = 0
    let hi = raw.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const b = raw[mid]!
      if (log.createdAt < b.start) hi = mid - 1
      else if (log.createdAt >= b.end) lo = mid + 1
      else {
        const bucket = buckets[mid]!
        bucket.requests++
        bucket.cost += log.cost
        bucket.tokens += log.totalTokens
        break
      }
    }
  }
  return buckets
}

function buildBuckets(range: RangeKey, from: number, to: number, logs: LogRecord[]): Bucket[] {
  return accumulateBuckets(buildRawBuckets(range, from, to), logs)
}

/**
 * Hourly buckets for the last `hours` hour-slots ending with the current hour (e.g. 3 bars = the
 * current hour plus the 2 previous ones). Used by the Desktop chart's 3h / 6h / 12h selector.
 */
function buildRecentHourBuckets(hours: number, now: number, logs: LogRecord[]): Bucket[] {
  const endHour = startOfHour(now)
  const firstStart = endHour - (hours - 1) * 3_600_000
  const raw: RawBucket[] = []
  for (let i = 0; i < hours; i++) {
    const start = firstStart + i * 3_600_000
    const d = new Date(start)
    raw.push({ label: `${pad2(d.getHours())}:00`, start, end: start + 3_600_000 })
  }
  return accumulateBuckets(raw, logs)
}

function normalizeChartHours(value: unknown): number | undefined {
  const n = Number(value)
  if (!Number.isFinite(n)) return undefined
  const hours = Math.floor(n)
  if (hours < 1) return undefined
  return Math.min(hours, 48)
}

function summarize(logs: LogRecord[]): Totals {
  const totals: Totals = {
    requests: logs.length,
    promptTokens: 0,
    completionTokens: 0,
    cacheTokens: 0,
    quota: 0,
    cost: 0,
    useTime: 0,
    avgUseTime: 0,
  }
  for (const log of logs) {
    totals.promptTokens += log.promptTokens
    totals.completionTokens += log.completionTokens
    totals.cacheTokens += log.cacheTokens
    totals.quota += log.quota
    totals.cost += log.cost
    totals.useTime += log.useTime
  }
  totals.avgUseTime = totals.requests > 0 ? totals.useTime / totals.requests : 0
  return totals
}

function summarizeModels(logs: LogRecord[]): ModelSummary[] {
  const map = new Map<string, ModelSummary>()
  for (const log of logs) {
    const key = log.model || "(unknown)"
    let item = map.get(key)
    if (!item) {
      item = { model: key, count: 0, promptTokens: 0, completionTokens: 0, cacheTokens: 0, quota: 0, cost: 0 }
      map.set(key, item)
    }
    item.count++
    item.promptTokens += log.promptTokens
    item.completionTokens += log.completionTokens
    item.cacheTokens += log.cacheTokens
    item.quota += log.quota
    item.cost += log.cost
  }
  return [...map.values()].sort((a, b) => b.count - a.count || b.cost - a.cost)
}

function publicSource(source: ResolvedSource): SourceInfo {
  return { id: source.id, name: source.name, baseURL: source.baseURL, tokenName: source.tokenName }
}

function emptySession(sessionID: string): SessionSummary {
  return {
    sessionID,
    title: "",
    created: 0,
    updated: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    cost: 0,
  }
}

function toSessionSummary(sessionID: string, raw: any): SessionSummary {
  const out = emptySession(sessionID)
  if (!raw || typeof raw !== "object") return out
  const tokens = raw.tokens && typeof raw.tokens === "object" ? raw.tokens : {}
  const cache = tokens.cache && typeof tokens.cache === "object" ? tokens.cache : {}
  out.title = asString(raw.title) ?? ""
  out.created = asNumber(raw.time?.created)
  out.updated = asNumber(raw.time?.updated)
  out.inputTokens = asNumber(tokens.input)
  out.outputTokens = asNumber(tokens.output)
  out.reasoningTokens = asNumber(tokens.reasoning)
  out.cacheReadTokens = asNumber(cache.read)
  out.cacheWriteTokens = asNumber(cache.write)
  out.totalTokens =
    out.inputTokens + out.outputTokens + out.reasoningTokens + out.cacheReadTokens + out.cacheWriteTokens
  out.cost = asNumber(raw.cost)
  return out
}

interface SessionCallInfo {
  created: number
  completed: number
  promptTokens: number
  completionTokens: number
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  model: string
  providerID: string
}

/**
 * Extracts one entry per assistant message (= one model call) from OpenCode's session context.
 * New API records prompt_tokens = input + cache.read + cache.write and
 * completion_tokens = output + reasoning, which lets us fingerprint each call exactly.
 */
function extractSessionCalls(raw: unknown): SessionCallInfo[] | null {
  let arr: unknown = raw
  if (arr && typeof arr === "object" && !Array.isArray(arr) && Array.isArray((arr as any).data)) {
    arr = (arr as any).data
  }
  if (!Array.isArray(arr)) return null
  const calls: SessionCallInfo[] = []
  for (const item of arr) {
    if (!item || typeof item !== "object") continue
    const m = item as any
    if (m.type !== "assistant") continue
    const tokens = m.tokens
    if (!tokens || typeof tokens !== "object") continue
    const cache = tokens.cache && typeof tokens.cache === "object" ? tokens.cache : {}
    const time = m.time && typeof m.time === "object" ? m.time : {}
    const created = asNumber(time.created)
    const completed =
      asNumber(time.completed) || asNumber(time.streamed) || asNumber(time.firstToken) || created
    const inputTokens = asNumber(tokens.input)
    const outputTokens = asNumber(tokens.output)
    const reasoningTokens = asNumber(tokens.reasoning)
    const cacheReadTokens = asNumber(cache.read)
    const cacheWriteTokens = asNumber(cache.write)
    const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens
    const completionTokens = outputTokens + reasoningTokens
    const modelRef = m.model && typeof m.model === "object" ? m.model : {}
    calls.push({
      created,
      completed: Math.max(completed, created),
      promptTokens,
      completionTokens,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens,
      cacheWriteTokens,
      model: asString(modelRef.id) ?? asString(m.modelID) ?? "",
      providerID: asString(modelRef.providerID) ?? asString(m.providerID) ?? "",
    })
  }
  calls.sort((a, b) => a.created - b.created || a.completed - b.completed)
  return calls
}

/**
 * Attributes New API log rows to one OpenCode session. New API logs only know the token, not the
 * session, so each assistant call is matched to a log row by exact (prompt, completion) token
 * usage plus completion-time proximity; remaining calls fall back to a tight time window.
 */
function matchSessionLogs(calls: SessionCallInfo[], logs: LogRecord[]): Set<number> {
  const matched = new Set<number>()
  const used = new Array<boolean>(calls.length).fill(false)

  // Pass 1: exact token usage fingerprint (handles interleaved sessions on the same token).
  const TOKEN_WINDOW_MS = 120_000
  for (let ci = 0; ci < calls.length; ci++) {
    const call = calls[ci]!
    let bestIndex = -1
    let bestDiff = Number.POSITIVE_INFINITY
    for (let li = 0; li < logs.length; li++) {
      const log = logs[li]!
      if (matched.has(log.id)) continue
      if (log.promptTokens !== call.promptTokens || log.completionTokens !== call.completionTokens) continue
      const diff = Math.abs(log.createdAt - call.completed)
      if (diff > TOKEN_WINDOW_MS || diff >= bestDiff) continue
      bestDiff = diff
      bestIndex = li
    }
    if (bestIndex >= 0) {
      matched.add(logs[bestIndex]!.id)
      used[ci] = true
    }
  }

  // Pass 2: calls without an exact token twin (rounded usage, failed calls, ...) match a nearby row.
  const BEFORE_MS = 2_000
  const AFTER_MS = 15_000
  for (let ci = 0; ci < calls.length; ci++) {
    if (used[ci]) continue
    const call = calls[ci]!
    let bestIndex = -1
    let bestDiff = Number.POSITIVE_INFINITY
    for (let li = 0; li < logs.length; li++) {
      const log = logs[li]!
      if (matched.has(log.id)) continue
      if (log.createdAt < call.created - BEFORE_MS || log.createdAt > call.completed + AFTER_MS) continue
      const diff = Math.abs(log.createdAt - call.completed)
      if (diff >= bestDiff) continue
      bestDiff = diff
      bestIndex = li
    }
    if (bestIndex >= 0) {
      matched.add(logs[bestIndex]!.id)
      used[ci] = true
    }
  }
  return matched
}

export type SessionLookup = (sessionID: string) => Promise<unknown>
export type SessionMessagesLookup = (sessionID: string) => Promise<unknown>
export type ModelLookup = () => Promise<unknown>

interface PriceTier {
  /** USD per 1M tokens. */
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** 0 = applies to any context size; otherwise minimum context tier size. */
  contextSize: number
}

interface PriceIndex {
  byProviderAndId: Map<string, PriceTier[]>
  byId: Map<string, PriceTier[]>
}

function parsePriceTiers(costRaw: unknown): PriceTier[] {
  const arr = Array.isArray(costRaw) ? costRaw : costRaw && typeof costRaw === "object" ? [costRaw] : []
  const tiers: PriceTier[] = []
  for (const item of arr) {
    if (!item || typeof item !== "object") continue
    const c = item as any
    const cache = c.cache && typeof c.cache === "object" ? c.cache : {}
    const tier = c.tier && typeof c.tier === "object" ? c.tier : null
    tiers.push({
      input: asNumber(c.input),
      output: asNumber(c.output),
      cacheRead: asNumber(cache.read),
      cacheWrite: asNumber(cache.write),
      contextSize: tier && tier.type === "context" ? asNumber(tier.size) : 0,
    })
  }
  return tiers
}

function buildPriceIndex(raw: unknown): PriceIndex {
  const byProviderAndId = new Map<string, PriceTier[]>()
  const byId = new Map<string, PriceTier[]>()
  let list: unknown = raw
  if (list && typeof list === "object" && !Array.isArray(list) && Array.isArray((list as any).data)) {
    list = (list as any).data
  }
  if (!Array.isArray(list)) return { byProviderAndId, byId }
  for (const item of list) {
    if (!item || typeof item !== "object") continue
    const m = item as any
    const id = asString(m.id)
    if (!id) continue
    const tiers = parsePriceTiers(m.cost)
    if (tiers.length === 0) continue
    const providerID = asString(m.providerID)
    if (providerID) byProviderAndId.set(`${providerID}/${id}`, tiers)
    if (!byId.has(id)) byId.set(id, tiers)
  }
  return { byProviderAndId, byId }
}

function pickPriceTier(tiers: PriceTier[], promptTokens: number): PriceTier | undefined {
  let best: PriceTier | undefined
  for (const tier of tiers) {
    if (tier.contextSize > 0 && promptTokens > tier.contextSize) continue
    if (!best) {
      best = tier
      continue
    }
    // Prefer a base (contextSize 0) tier, else the smallest context tier that still covers the call.
    if (tier.contextSize === 0 && best.contextSize > 0) best = tier
    else if (tier.contextSize > 0 && best.contextSize > 0 && tier.contextSize < best.contextSize) best = tier
  }
  return best ?? tiers[tiers.length - 1]
}

/**
 * New API 的高峰时段（Asia/Shanghai 工作日 9-12、14-18 点）按基础单价的 2 倍计费；
 * 估算花费统一按高峰期价格计算（基础单价 × 2）。
 */
const PEAK_PRICE_MULTIPLIER = 2

/** Cost from token usage × the unit prices configured for each model in OpenCode (USD per 1M), at peak pricing. */
function estimateCost(logs: LogRecord[], prices: PriceIndex, sourceId: string): CostEstimate {
  const out: CostEstimate = { inputCost: 0, cacheCost: 0, outputCost: 0, totalCost: 0, priced: false }
  for (const log of logs) {
    const tiers = prices.byProviderAndId.get(`${sourceId}/${log.model}`) ?? prices.byId.get(log.model)
    if (!tiers) continue
    const price = pickPriceTier(tiers, log.promptTokens)
    if (!price) continue
    if (price.input > 0 || price.output > 0 || price.cacheRead > 0 || price.cacheWrite > 0) out.priced = true
    const cacheTokens = Math.min(log.cacheTokens, log.promptTokens)
    const freshInput = Math.max(0, log.promptTokens - cacheTokens)
    out.inputCost += (freshInput / 1_000_000) * price.input * PEAK_PRICE_MULTIPLIER
    out.cacheCost += (cacheTokens / 1_000_000) * price.cacheRead * PEAK_PRICE_MULTIPLIER
    out.outputCost += (log.completionTokens / 1_000_000) * price.output * PEAK_PRICE_MULTIPLIER
  }
  out.totalCost = out.inputCost + out.cacheCost + out.outputCost
  return out
}

/**
 * Estimated cost straight from the OpenCode session's assistant calls. Independent of New API
 * log retention, so older sessions whose New API rows already rolled out of the latest-1000
 * window still show a token-based estimate.
 */
function estimateCostFromCalls(
  calls: SessionCallInfo[],
  prices: PriceIndex,
  sourceId: string,
  modelFilter?: string,
): CostEstimate {
  const out: CostEstimate = { inputCost: 0, cacheCost: 0, outputCost: 0, totalCost: 0, priced: false }
  for (const call of calls) {
    if (modelFilter && modelFilter !== "all" && call.model !== modelFilter) continue
    const tiers =
      prices.byProviderAndId.get(`${call.providerID || sourceId}/${call.model}`) ??
      prices.byProviderAndId.get(`${sourceId}/${call.model}`) ??
      prices.byId.get(call.model)
    if (!tiers) continue
    const price = pickPriceTier(tiers, call.promptTokens)
    if (!price) continue
    if (price.input > 0 || price.output > 0 || price.cacheRead > 0 || price.cacheWrite > 0) out.priced = true
    out.inputCost += (call.inputTokens / 1_000_000) * price.input * PEAK_PRICE_MULTIPLIER
    out.cacheCost +=
      ((call.cacheReadTokens / 1_000_000) * price.cacheRead +
        (call.cacheWriteTokens / 1_000_000) * price.cacheWrite) *
      PEAK_PRICE_MULTIPLIER
    out.outputCost += ((call.outputTokens + call.reasoningTokens) / 1_000_000) * price.output * PEAK_PRICE_MULTIPLIER
  }
  out.totalCost = out.inputCost + out.cacheCost + out.outputCost
  return out
}

/** Optional JSON persistence (wired to ctx.storage) so cache/cooldown survive plugin & server restarts. */
export interface CachePersistence {
  load(key: string): Promise<unknown>
  save(key: string, value: unknown): Promise<void>
}

interface SharedRuntime {
  logCache: Map<string, { at: number; raw: any[] }>
  cooldownUntil: Map<string, number>
  criticalCalls: number[]
  inflight: Map<string, Promise<{ raw: any[]; at: number }>>
  hydrate: Map<string, Promise<void>>
}

/**
 * All plugin instances in the server process (every workspace location, every window/TUI/tool
 * caller) share one runtime: a single log cache, one in-flight fetch per source, one cooldown map
 * and one critical-request budget. Without this, opening several workspaces would multiply the
 * New API requests and quickly trip its 20 requests / 20 minutes critical limit.
 */
function getSharedRuntime(): SharedRuntime {
  const host = globalThis as any
  const symbol = Symbol.for("opencode-newapi-usage.runtime.v1")
  if (!host[symbol]) {
    const runtime: SharedRuntime = {
      logCache: new Map(),
      cooldownUntil: new Map(),
      criticalCalls: [],
      inflight: new Map(),
      hydrate: new Map(),
    }
    host[symbol] = runtime
  }
  return host[symbol] as SharedRuntime
}

export function createNewApiService(
  options: PluginOptions,
  getProviders: () => Promise<unknown[]>,
  getSession?: SessionLookup,
  getSessionMessages?: SessionMessagesLookup,
  getModels?: ModelLookup,
  persistence?: CachePersistence,
  env: Record<string, string | undefined> = process.env,
): NewApiService {
  const timeoutMs = timeoutMsOf(options)
  const quotaOverride = asPositive(options.quotaPerUnit)
  const logCacheTtlMs =
    Math.min(3600, Math.max(30, Math.floor(asPositive(options.cacheSeconds) ?? DEFAULT_LOG_CACHE_SECONDS))) * 1000
  let cache: { key: string; at: number; sources: ResolvedSource[] } | null = null
  let probeCooldownUntil = 0
  const shared = getSharedRuntime()

  function pruneCritical(now: number) {
    while (shared.criticalCalls.length > 0 && now - shared.criticalCalls[0]! >= CRITICAL_WINDOW_MS) {
      shared.criticalCalls.shift()
    }
  }

  function recordCritical() {
    const now = Date.now()
    shared.criticalCalls.push(now)
    pruneCritical(now)
  }

  function criticalCount(now: number): number {
    pruneCritical(now)
    return shared.criticalCalls.length
  }

  function persist(key: string, value: unknown) {
    if (!persistence) return
    try {
      void persistence.save(key, value).catch(() => {})
    } catch {
      // ignore persistence failures
    }
  }

  /** Restore durable cache/cooldown for a source once per server process (survives restarts). */
  function hydrate(key: string): Promise<void> {
    if (!persistence) return Promise.resolve()
    if (shared.logCache.has(key) && shared.hydrate.has(key)) return shared.hydrate.get(key)!
    let task = shared.hydrate.get(key)
    if (!task) {
      task = (async () => {
        try {
          const saved = (await persistence.load(`log:${key}`)) as any
          if (saved && typeof saved === "object" && Array.isArray(saved.raw) && Number.isFinite(saved.at)) {
            const existing = shared.logCache.get(key)
            if (!existing || existing.at < saved.at) shared.logCache.set(key, { at: saved.at, raw: saved.raw })
          }
          const cool = (await persistence.load(`cool:${key}`)) as any
          if (cool && typeof cool === "object" && Number.isFinite(cool.until)) {
            const until = Number(cool.until)
            if (until > (shared.cooldownUntil.get(key) ?? 0)) shared.cooldownUntil.set(key, until)
          }
        } catch {
          // ignore unreadable cache
        }
      })()
      shared.hydrate.set(key, task)
    }
    return task
  }

  async function loadRawLogs(
    source: ResolvedSource,
    refresh: boolean,
    signal: AbortSignal | undefined,
  ): Promise<{ raw: any[]; notice: string }> {
    const key = `${source.id}|${source.baseURL}`
    await hydrate(key)
    const cached = shared.logCache.get(key)
    const now = Date.now()
    const isFresh = cached !== undefined && now - cached.at < logCacheTtlMs

    if (!refresh && isFresh) return { raw: cached!.raw, notice: "" }

    const until = shared.cooldownUntil.get(key) ?? 0
    if (until > now) {
      const wait = until - now
      if (cached && refresh) {
        return { raw: cached.raw, notice: `New API 限流中，显示的是 ${formatClockTime(cached.at)} 的缓存数据，${formatWait(wait)}后可刷新` }
      }
      if (cached) return { raw: cached.raw, notice: "" }
      throw new NewApiError(`New API 调用记录接口限流中，请在 ${formatWait(wait)}后重试`, "ratelimit", wait)
    }

    // Any non-manual fetch (auto tick, filter change, TUI, agent tool) yields once our recent
    // critical-request budget is nearly used up; manual refresh (refresh=true) always goes through.
    if (!refresh) {
      if (criticalCount(now) >= AUTO_REFRESH_CRITICAL_BUDGET) {
        if (cached) {
          const oldest = shared.criticalCalls[0] ?? now
          const wait = Math.max(1000, oldest + CRITICAL_WINDOW_MS - now)
          return {
            raw: cached.raw,
            notice: `自动刷新已暂停以避免 New API 限流，约 ${formatWait(wait)}后恢复；点「刷新」可立即更新`,
          }
        }
      }
    }

    // Coalesce concurrent fetches from multiple windows/locations into one New API request.
    const pending = shared.inflight.get(key)
    if (pending) {
      try {
        const done = await pending
        return { raw: done.raw, notice: "" }
      } catch (error) {
        if (error instanceof NewApiError && error.code === "ratelimit" && cached) {
          const wait = error.retryAfterMs ?? 60_000
          return {
            raw: cached.raw,
            notice: `New API 限流中，显示的是 ${formatClockTime(cached.at)} 的缓存数据，${formatWait(wait)}后可刷新`,
          }
        }
        throw error
      }
    }

    const task = (async () => {
      recordCritical()
      const raw = await fetchRawLogs(source.baseURL, source.apiKey, signal, timeoutMs)
      return { raw, at: Date.now() }
    })()
    shared.inflight.set(key, task)
    try {
      const done = await task
      shared.logCache.set(key, done)
      shared.cooldownUntil.delete(key)
      persist(`log:${key}`, done)
      return { raw: done.raw, notice: "" }
    } catch (error) {
      if (error instanceof NewApiError && error.code === "ratelimit") {
        const wait = error.retryAfterMs ?? 60_000
        const untilAt = Date.now() + wait
        shared.cooldownUntil.set(key, untilAt)
        persist(`cool:${key}`, { until: untilAt })
        if (cached) {
          return { raw: cached.raw, notice: `New API 限流中，显示的是 ${formatClockTime(cached.at)} 的缓存数据，${formatWait(wait)}后可刷新` }
        }
      }
      throw error
    } finally {
      shared.inflight.delete(key)
    }
  }

  async function listProviders(): Promise<ProviderLike[]> {
    try {
      const providers = await getProviders()
      if (Array.isArray(providers)) return providers as ProviderLike[]
      const data = providers && typeof providers === "object" ? (providers as any).data : undefined
      return Array.isArray(data) ? (data as ProviderLike[]) : []
    } catch {
      return []
    }
  }

  async function resolveSources(force: boolean, signal?: AbortSignal): Promise<ResolvedSource[]> {
    const providers = await listProviders()
    const candidates = collectCandidates(options, providers, env)
    if (candidates.length === 0) {
      throw new NewApiError(
        "没有找到可用的 New API 来源。请在 opencode.json 的插件选项里配置 baseURL + apiKey（或 apiKeyEnv），或配置一个指向 New API 的 provider（如 \"provider\": \"New\"）。",
        "config",
      )
    }

    const cacheKey = JSON.stringify(candidates.map((c) => [c.id, c.baseURL, c.apiKey.length]))
    if (!force && cache && cache.key === cacheKey) {
      if (Date.now() - cache.at < SOURCE_CACHE_TTL_MS || Date.now() < probeCooldownUntil) return cache.sources
    }

    // Only /api/status is probed (public, not under the critical rate limit).
    const results = await Promise.all(
      candidates.map(async (candidate) => {
        try {
          return { ok: true as const, source: await probeSource(candidate, signal, timeoutMs, quotaOverride) }
        } catch (error: any) {
          if (signal?.aborted) throw error
          return { ok: false as const, candidate, error }
        }
      }),
    )
    const good = results.filter((r): r is { ok: true; source: ResolvedSource } => r.ok).map((r) => r.source)
    if (good.length > 0) {
      cache = { key: cacheKey, at: Date.now(), sources: good }
      return good
    }

    const failures = results.filter((r): r is { ok: false; candidate: Candidate; error: any } => !r.ok)

    // New API may be rate limiting /api/status or /api/usage/token/: keep using the last known
    // sources instead of failing while the cooldown expires.
    if (cache && cache.key === cacheKey) {
      const limited = failures.find((f) => f.error instanceof NewApiError && f.error.code === "ratelimit")
      const wait = limited?.error?.retryAfterMs ?? 15_000
      probeCooldownUntil = Date.now() + Math.min(Math.max(wait, 5_000), 120_000)
      return cache.sources
    }

    const first = failures[0]
    const detail = failures
      .map((f) => `${f.candidate.name} (${f.candidate.baseURL}): ${f.error?.message ?? String(f.error)}`)
      .join("；")
    const code: NewApiErrorCode = first?.error instanceof NewApiError ? first.error.code : "network"
    throw new NewApiError(`无法连接任何 New API 来源：${detail}`, code)
  }

  async function snapshot(input: SnapshotInput = {}, signal?: AbortSignal): Promise<SnapshotOutput> {
    const now = Date.now()
    const requestedSession = asString(input.sessionID)
    const sessionPromise: Promise<unknown> =
      requestedSession && getSession ? getSession(requestedSession).catch(() => undefined) : Promise.resolve(undefined)
    const sessionMessagesPromise: Promise<unknown> =
      requestedSession && getSessionMessages
        ? getSessionMessages(requestedSession).catch(() => null)
        : Promise.resolve(null)
    const modelsPromise: Promise<unknown> = getModels ? getModels().catch(() => null) : Promise.resolve(null)

    // Source metadata (/api/status, /api/usage/token/) is cached; an explicit refresh only forces
    // the log list to be re-fetched so we do not burn the New API rate limit budget.
    const sources = await resolveSources(false, signal)
    const wantedId = asString(input.source)
    const selected = (wantedId ? sources.find((s) => s.id === wantedId) : undefined) ?? sources[0]!

    const { raw: rawLogs, notice } = await loadRawLogs(selected, Boolean(input.refresh), signal)
    const quotaPerUnit = selected.status.quotaPerUnit
    const logs = rawLogs
      .map((raw) => normalizeLog(raw, quotaPerUnit))
      .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)

    // /api/usage/token/ is no longer called; derive the token name from the log rows instead.
    if (!selected.tokenName) {
      const logTokenName = logs.find((log) => log.tokenName)?.tokenName
      if (logTokenName) selected.tokenName = logTokenName
    }

    const session = toSessionSummary(requestedSession ?? "", await sessionPromise)
    const sessionCalls = requestedSession ? extractSessionCalls(await sessionMessagesPromise) : null

    // With a sessionID and no explicit range, scope the logs to this session's own model calls.
    let bounds: { range: RangeKey; from: number; to: number }
    let inRange: LogRecord[]
    let sessionNotice = ""
    if (!input.range && requestedSession) {
      const fallbackStart = session.created > 0 ? session.created : now
      const endedRecently = session.updated > 0 && now - session.updated < 5 * 60_000
      const fallbackTo =
        endedRecently || session.updated === 0 ? Math.max(now, fallbackStart) : Math.max(session.updated + 2000, fallbackStart)
      bounds = { range: "session", from: fallbackStart, to: fallbackTo }
      if (sessionCalls) {
        const matchedIds = matchSessionLogs(sessionCalls, logs)
        inRange = logs.filter((log) => matchedIds.has(log.id))
        if (sessionCalls.length > 0) {
          bounds = {
            range: "session",
            from: Math.min(bounds.from, sessionCalls[0]!.created),
            to: Math.max(bounds.to, sessionCalls[sessionCalls.length - 1]!.completed),
          }

        }
      } else {
        // Session messages unavailable: fall back to the old time-window estimate.
        inRange = logs.filter((log) => log.createdAt >= bounds.from && log.createdAt <= bounds.to)
        sessionNotice = "未能读取会话消息，调用记录按会话时间范围估算，可能包含同一令牌下其他会话的调用"
      }
    } else {
      bounds = computeBounds(input, logs, now)
      inRange = logs.filter((log) => log.createdAt >= bounds.from && log.createdAt <= bounds.to)
    }

    const typeFilter = input.type
    const typeScoped = typeFilter === undefined ? inRange : inRange.filter((log) => log.type === typeFilter)

    const models = summarizeModels(typeScoped)

    const modelFilter = asString(input.model)
    const matched =
      modelFilter && modelFilter !== "all"
        ? typeScoped.filter((log) => log.model === modelFilter)
        : typeScoped

    const rawLimit = asNumber(input.limit)
    const limit = rawLimit > 0 ? Math.min(Math.floor(rawLimit), MAX_LIMIT) : DEFAULT_LIMIT

    const totals = summarize(matched)
    const priceIndex = buildPriceIndex(await modelsPromise)
    // Session scope estimates from the session's own messages so old sessions stay accurate even
    // when New API's latest-1000 log window no longer contains their calls.
    const estimatedCost =
      !input.range && requestedSession && sessionCalls
        ? estimateCostFromCalls(sessionCalls, priceIndex, selected.id, modelFilter)
        : estimateCost(matched, priceIndex, selected.id)
    const chartHours = normalizeChartHours(input.chartHours)
    const buckets = chartHours
      ? buildRecentHourBuckets(chartHours, now, matched)
      : buildBuckets(bounds.range, bounds.from, bounds.to, matched)
    const output: SnapshotOutput = {
      source: publicSource(selected),
      sources: sources.map(publicSource),
      fetchedAt: now,
      from: bounds.from,
      to: bounds.to,
      quotaPerUnit,
      systemName: selected.status.systemName,
      logs: matched.slice(0, limit),
      total: matched.length,
      models,
      totals,
      buckets,
      usage: selected.usage,
      session,
      estimatedCost,
      tzOffsetMinutes: -new Date().getTimezoneOffset(),
      notice: sessionNotice ? (notice ? `${notice}；${sessionNotice}` : sessionNotice) : notice,
    }
    return output
  }

  async function sources(refresh = false, signal?: AbortSignal): Promise<SourceInfo[]> {
    return (await resolveSources(refresh, signal)).map(publicSource)
  }

  return { snapshot, sources }
}
