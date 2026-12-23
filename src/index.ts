import { Plugin } from "@opencode/plugin"
import { NewApiRpc } from "./rpc.ts"
import {
  createNewApiService,
  NewApiError,
  type NewApiErrorCode,
  type PluginOptions,
} from "./newapi.ts"
import {
  formatCost,
  formatDateTime,
  formatDuration,
  formatLatency,
  formatNumber,
  formatRangePoint,
  formatTokens,
  RANGE_LABELS,
  typeLabel,
} from "./format.ts"
import type { RangeKey, SnapshotInput, SnapshotOutput } from "./types.ts"

const TOOL_RANGES = ["today", "7d", "30d", "all"] as const

function toErrorPayload(error: unknown): { message: string; code: string } {
  if (error instanceof NewApiError) return { message: error.message, code: error.code }
  const message = error instanceof Error ? error.message : String(error)
  return { message, code: "internal" as NewApiErrorCode }
}

function formatToolReport(output: SnapshotOutput, range: RangeKey, detailCount: number): string {
  const lines: string[] = []
  const tokenName = output.source.tokenName || output.usage.tokenName || "-"
  lines.push(`New API 调用记录 · 来源 ${output.source.name}（token: ${tokenName}）`)
  lines.push(
    `时间范围：${formatRangePoint(output.from)} ~ ${formatRangePoint(output.to)}（${RANGE_LABELS[range] ?? range}，服务器本地时间）`,
  )
  if (output.notice) lines.push(`提示：${output.notice}`)

  const totals = output.totals
  lines.push(
    `汇总：${formatNumber(totals.requests)} 次请求 · 输入 ${formatNumber(totals.promptTokens)} tokens · 输出 ${formatNumber(
      totals.completionTokens,
    )} tokens · 缓存 ${formatNumber(totals.cacheTokens)} tokens · 费用 ${formatCost(totals.cost)} · 平均耗时 ${formatDuration(
      totals.avgUseTime,
    )}`,
  )

  if (output.models.length > 0) {
    lines.push("", "按模型：")
    for (const model of output.models) {
      lines.push(
        `- ${model.model}：${formatNumber(model.count)} 次，输入 ${formatNumber(model.promptTokens)}，输出 ${formatNumber(
          model.completionTokens,
        )}，缓存 ${formatNumber(model.cacheTokens)}，费用 ${formatCost(model.cost)}`,
      )
    }
  }

  if (output.logs.length === 0) {
    lines.push("", "该范围内没有调用记录。")
  } else {
    const shown = Math.min(detailCount, output.logs.length)
    lines.push("", `最近 ${shown} 条调用（共匹配 ${formatNumber(output.total)} 条）：`)
    for (let i = 0; i < shown; i++) {
      const log = output.logs[i]!
      const parts = [
        formatDateTime(log.createdAt),
        log.model || "(unknown)",
        `in ${formatNumber(log.promptTokens)} / out ${formatNumber(log.completionTokens)}`,
      ]
      if (log.cacheTokens > 0) parts.push(`cache ${formatNumber(log.cacheTokens)}`)
      parts.push(`首字 ${formatLatency(log.firstTokenMs)}`, `耗时 ${formatDuration(log.useTime)}`, formatCost(log.cost))
      parts.push(log.ok ? "ok" : `异常: ${log.status || typeLabel(log.type)}`)
      if (log.requestId) parts.push(`req=${log.requestId}`)
      lines.push(`${i + 1}. ${parts.join(" · ")}`)
    }
    if (output.total > output.logs.length) {
      lines.push(`（仅返回前 ${output.logs.length} 条明细；可调整 limit 或 model/range 过滤条件）`)
    }
  }

  const usage = output.usage
  const perUnit = output.quotaPerUnit || 500_000
  if (usage.totalUsed > 0 || usage.userTotalUsed > 0 || usage.unlimitedQuota) {
    const tokenPart = usage.unlimitedQuota
      ? `令牌已用 ${formatCost(usage.totalUsed / perUnit)}（无限额度）`
      : `令牌已用 ${formatCost(usage.totalUsed / perUnit)} / 剩余 ${formatCost(usage.totalAvailable / perUnit)}`
    const userPart =
      usage.userTotalUsed > 0 || usage.userTotalAvailable > 0
        ? `；账户已用 ${formatCost(usage.userTotalUsed / perUnit)}，剩余 ${formatCost(usage.userTotalAvailable / perUnit)}`
        : ""
    lines.push("", `配额：${tokenPart}${userPart}`)
  }

  return lines.join("\n")
}

export default Plugin.define({
  id: "newapi-usage",
  async setup(ctx) {
    const service = createNewApiService(
      ctx.options as PluginOptions,
      async () => {
        const providers = await ctx.provider.list()
        return providers as unknown as unknown[]
      },
      async (sessionID: string) => {
        const session = await ctx.session.get({ sessionID })
        return session as unknown
      },
      async (sessionID: string) => {
        const messages = await ctx.session.context({ sessionID })
        return messages as unknown
      },
      async () => {
        const models = await ctx.model.list()
        return models as unknown
      },
      {
        load: (key: string) => ctx.storage.get(`newapi-usage:${key}`),
        save: (key: string, value: unknown) => ctx.storage.set(`newapi-usage:${key}`, value as any),
      },
    )

    await ctx.rpc.register(NewApiRpc, {
      snapshot: async (input, context) => {
        try {
          const result = await service.snapshot(input as SnapshotInput, context.signal)
          return result as unknown as Record<string, never>
        } catch (error) {
          if (context.signal.aborted) throw error
          const payload = toErrorPayload(error)
          return context.error("failed", payload.message, payload)
        }
      },
      sources: async (input, context) => {
        try {
          const refresh = (input as { refresh?: boolean } | undefined)?.refresh === true
          const list = await service.sources(refresh, context.signal)
          return { sources: list } as { sources: typeof list }
        } catch (error) {
          if (context.signal.aborted) throw error
          const payload = toErrorPayload(error)
          return context.error("failed", payload.message, payload)
        }
      },
    })

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "newapi_logs",
        description:
          "查询 New API（new-api）网关的模型调用记录：按时间范围（今日/近7天/近30天/全部）和模型过滤，返回请求次数、token 用量、费用汇总、按模型统计以及最近的调用明细。用户询问 API 调用记录、用量、花费、余额时使用。",
        input: {
          type: "object",
          properties: {
            range: {
              type: "string",
              enum: [...TOOL_RANGES],
              description: "时间范围：today（默认）、7d、30d、all",
            },
            model: { type: "string", description: "只统计指定模型（可选）" },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 100,
              description: "明细条数，默认 15，最大 100",
            },
            source: { type: "string", description: "来源 ID（多来源时可选）" },
          },
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const args = (input ?? {}) as {
            range?: string
            model?: string
            limit?: number
            source?: string
          }
          const range: RangeKey = (TOOL_RANGES as readonly string[]).includes(args.range ?? "")
            ? (args.range as RangeKey)
            : "today"
          const limit =
            typeof args.limit === "number" && Number.isFinite(args.limit)
              ? Math.min(Math.max(Math.floor(args.limit), 1), 100)
              : 15
          try {
            const output = await service.snapshot(
              {
                range,
                model: args.model,
                source: args.source,
                limit: 200,
              },
              context.signal,
            )
            const content = formatToolReport(output, range, limit)
            return {
              content,
              metadata: {
                range,
                requests: output.totals.requests,
                cost: output.totals.cost,
                promptTokens: output.totals.promptTokens,
                completionTokens: output.totals.completionTokens,
                cacheTokens: output.totals.cacheTokens,
                totalMatched: output.total,
              },
            }
          } catch (error) {
            return { content: `查询 New API 调用记录失败：${toErrorPayload(error).message}` }
          }
        },
      })
    })
  },
})


