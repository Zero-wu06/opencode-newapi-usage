import { Rpc } from "@opencode/plugin/rpc"

const stringSchema = { type: "string" } as const
const numberSchema = { type: "number" } as const
const booleanSchema = { type: "boolean" } as const
const integerSchema = { type: "integer" } as const

const sourceInfoSchema = {
  type: "object",
  properties: {
    id: stringSchema,
    name: stringSchema,
    baseURL: stringSchema,
    tokenName: stringSchema,
  },
  required: ["id", "name", "baseURL", "tokenName"],
  additionalProperties: false,
} as const

const logRecordSchema = {
  type: "object",
  properties: {
    id: numberSchema,
    createdAt: numberSchema,
    type: numberSchema,
    model: stringSchema,
    tokenName: stringSchema,
    userName: stringSchema,
    group: stringSchema,
    promptTokens: numberSchema,
    completionTokens: numberSchema,
    cacheTokens: numberSchema,
    totalTokens: numberSchema,
    quota: numberSchema,
    cost: numberSchema,
    useTime: numberSchema,
    firstTokenMs: numberSchema,
    stream: booleanSchema,
    ok: booleanSchema,
    status: stringSchema,
    content: stringSchema,
    requestId: stringSchema,
    requestPath: stringSchema,
    effort: stringSchema,
    tier: stringSchema,
  },
  required: [
    "id",
    "createdAt",
    "type",
    "model",
    "tokenName",
    "userName",
    "group",
    "promptTokens",
    "completionTokens",
    "cacheTokens",
    "totalTokens",
    "quota",
    "cost",
    "useTime",
    "firstTokenMs",
    "stream",
    "ok",
    "status",
    "content",
    "requestId",
    "requestPath",
    "effort",
    "tier",
  ],
  additionalProperties: false,
} as const

const modelSummarySchema = {
  type: "object",
  properties: {
    model: stringSchema,
    count: numberSchema,
    promptTokens: numberSchema,
    completionTokens: numberSchema,
    cacheTokens: numberSchema,
    quota: numberSchema,
    cost: numberSchema,
  },
  required: ["model", "count", "promptTokens", "completionTokens", "cacheTokens", "quota", "cost"],
  additionalProperties: false,
} as const

const bucketSchema = {
  type: "object",
  properties: {
    label: stringSchema,
    start: numberSchema,
    requests: numberSchema,
    cost: numberSchema,
    tokens: numberSchema,
  },
  required: ["label", "start", "requests", "cost", "tokens"],
  additionalProperties: false,
} as const

const totalsSchema = {
  type: "object",
  properties: {
    requests: numberSchema,
    promptTokens: numberSchema,
    completionTokens: numberSchema,
    cacheTokens: numberSchema,
    quota: numberSchema,
    cost: numberSchema,
    useTime: numberSchema,
    avgUseTime: numberSchema,
  },
  required: [
    "requests",
    "promptTokens",
    "completionTokens",
    "cacheTokens",
    "quota",
    "cost",
    "useTime",
    "avgUseTime",
  ],
  additionalProperties: false,
} as const

const usageSchema = {
  type: "object",
  properties: {
    tokenName: stringSchema,
    totalUsed: numberSchema,
    totalAvailable: numberSchema,
    totalGranted: numberSchema,
    unlimitedQuota: booleanSchema,
    userTotalUsed: numberSchema,
    userTotalAvailable: numberSchema,
  },
  required: [
    "tokenName",
    "totalUsed",
    "totalAvailable",
    "totalGranted",
    "unlimitedQuota",
    "userTotalUsed",
    "userTotalAvailable",
  ],
  additionalProperties: false,
} as const

const sessionSummarySchema = {
  type: "object",
  properties: {
    sessionID: stringSchema,
    title: stringSchema,
    created: numberSchema,
    updated: numberSchema,
    inputTokens: numberSchema,
    outputTokens: numberSchema,
    reasoningTokens: numberSchema,
    cacheReadTokens: numberSchema,
    cacheWriteTokens: numberSchema,
    totalTokens: numberSchema,
    cost: numberSchema,
  },
  required: [
    "sessionID",
    "title",
    "created",
    "updated",
    "inputTokens",
    "outputTokens",
    "reasoningTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "totalTokens",
    "cost",
  ],
  additionalProperties: false,
} as const

const costEstimateSchema = {
  type: "object",
  properties: {
    inputCost: numberSchema,
    cacheCost: numberSchema,
    outputCost: numberSchema,
    totalCost: numberSchema,
    priced: booleanSchema,
  },
  required: ["inputCost", "cacheCost", "outputCost", "totalCost", "priced"],
  additionalProperties: false,
} as const

const snapshotInputSchema = {
  type: "object",
  properties: {
    source: stringSchema,
    sessionID: stringSchema,
    range: { type: "string", enum: ["today", "7d", "30d", "all", "custom"] },
    from: numberSchema,
    to: numberSchema,
    model: stringSchema,
    type: integerSchema,
    limit: integerSchema,
    chartHours: integerSchema,
    refresh: booleanSchema,
    auto: booleanSchema,
  },
  additionalProperties: false,
} as const

const snapshotOutputSchema = {
  type: "object",
  properties: {
    source: sourceInfoSchema,
    sources: { type: "array", items: sourceInfoSchema },
    fetchedAt: numberSchema,
    from: numberSchema,
    to: numberSchema,
    quotaPerUnit: numberSchema,
    systemName: stringSchema,
    logs: { type: "array", items: logRecordSchema },
    total: numberSchema,
    models: { type: "array", items: modelSummarySchema },
    totals: totalsSchema,
    buckets: { type: "array", items: bucketSchema },
    usage: usageSchema,
    session: sessionSummarySchema,
    estimatedCost: costEstimateSchema,
    tzOffsetMinutes: numberSchema,
    notice: stringSchema,
  },
  required: [
    "source",
    "sources",
    "fetchedAt",
    "from",
    "to",
    "quotaPerUnit",
    "systemName",
    "logs",
    "total",
    "models",
    "totals",
    "buckets",
    "usage",
    "session",
    "estimatedCost",
    "tzOffsetMinutes",
    "notice",
  ],
  additionalProperties: false,
} as const

const emptyInputSchema = {
  type: "object",
  properties: { refresh: booleanSchema },
  additionalProperties: false,
} as const

const sourcesOutputSchema = {
  type: "object",
  properties: { sources: { type: "array", items: sourceInfoSchema } },
  required: ["sources"],
  additionalProperties: false,
} as const

export const NewApiRpc = Rpc.define({
  id: "newapi",
  methods: {
    snapshot: {
      input: snapshotInputSchema,
      output: snapshotOutputSchema,
      errors: {
        failed: {
          type: "object",
          properties: { message: stringSchema, code: stringSchema },
          required: ["message", "code"],
          additionalProperties: false,
        },
      },
    },
    sources: {
      input: emptyInputSchema,
      output: sourcesOutputSchema,
      errors: {
        failed: {
          type: "object",
          properties: { message: stringSchema, code: stringSchema },
          required: ["message", "code"],
          additionalProperties: false,
        },
      },
    },
  },
  events: {},
} as const)
