export interface SessionTimingStats {
  /** 会话总轮数（turn.started 计数） */
  turns: number;
  /** 模型推理总步数（每轮初始一步 + 工具批次完成后重返模型的推理步数） */
  steps: number;
  /** 模型纯思考与生成总耗时（毫秒，已剔除工具执行并集耗时与人工审批等待耗时） */
  modelDurationMs: number;
  /** 工具调用墙钟总耗时（毫秒，并行工具取区间并集） */
  toolDurationMs: number;
  /** 流式生成净耗时（毫秒，各步从首 token 到该步结束的累计时长，用于计算真实流式 TPS） */
  generationDurationMs: number;
  /** 所有观测到首字响应的模型步平均 TTFT（毫秒），无记录时为 null */
  avgTtftMs: number | null;
  /** 最近一次模型步/轮次的 TTFT（毫秒），无记录时为 null */
  lastTtftMs: number | null;
  /** 已观测到 TTFT 的有效步数 */
  ttftSamples: number;
  /** 输出速度（tok/s），基于真实或估算输出 token 与生成净耗时计算，无输出时为 null */
  outputTps: number | null;
}

/** 当前 Token/缓存命中率统计口径的起算原因：rolling=近 N 轮滚动，topic=切话题后重算，reset=手动重置基线后重算 */
export type SessionStatsScopeReason = "rolling" | "topic" | "reset";

export interface SessionTokenTotals {
  /** 总 Token 用量 = totalInputTokens + outputTokens (= uncachedInputTokens + cachedReadTokens + outputTokens) */
  totalTokens: number;
  /** 总输入 Token（含缓存读取） */
  totalInputTokens: number;
  /** 未缓存输入 Token = Math.max(0, totalInputTokens - cachedReadTokens) */
  uncachedInputTokens: number;
  /** 缓存读取 Token */
  cachedReadTokens: number;
  /** 输出总 Token（含推理输出） */
  outputTokens: number;
  /** 推理/思考输出 Token（引擎有上报时 > 0） */
  reasoningTokens: number;
  /** 缓存命中率百分比（0-100 整数），totalInputTokens === 0 时为 null */
  cacheHitPercent: number | null;
}

export interface SessionTokenScopeMeta {
  /** 当前统计口径原因 */
  reason: SessionStatsScopeReason;
  /** 滚动窗口最大轮数（默认 20） */
  windowTurns: number;
  /** 当前口径内实际计入的轮数（0..windowTurns） */
  includedTurns: number;
  /** 最近一次手动重置基线时间戳（毫秒），未重置时为 null */
  resetAt: number | null;
  /** 最近一次切话题（fresh start）时间戳（毫秒），无切话题时为 null */
  freshStartAt: number | null;
}

export interface SessionTokenStats extends SessionTokenTotals {
  /** 当前生效口径元数据（近期 20 轮 / 切话题 / 手动重置） */
  scope?: SessionTokenScopeMeta;
  /** 本会话全量历史累计汇总（仅作参考，重置基线不删除原始事件与全局总账） */
  lifetime?: SessionTokenTotals;
}

export interface SessionContextBreakdown {
  /** 当前上下文已用总 Token（优先取引擎最新上报的 contextTokens，新空会话回退为三项估算之和） */
  usedTokens: number;
  /** 当前模型上下文窗口上限 Token（优先取引擎上报 contextWindow，否则按 contextWindowFor(model, catalog) 推断） */
  windowTokens: number;
  /** 上下文占用百分比（0-100 整数，四舍五入，上限 100） */
  usedPercent: number;
  /** 系统提示词估算 Token（SOUL.md + MEMORY.md + 平台系统指令包络） */
  systemPromptTokens: number;
  /** 工具定义估算 Token（内置工具面 + 挂载 MCP 服务工具 Schema 估算） */
  toolDefinitionTokens: number;
  /** 对话消息与历史工具上下文 Token（与 usedTokens 对齐闭合） */
  messageTokens: number;
  /** usedTokens 是否来自引擎真实上报（true）或纯本地静态估算（false） */
  exactWindowUsage: boolean;
}

export interface SessionStatsSnapshot {
  threadId: string;
  botId: string | null;
  groupId: string | null;
  model: string | null;
  busy: boolean;
  activeTurnId: string | null;
  activeStepStartedAt: number | null;
  activeFirstTokenAt: number | null;
  updatedAt: number;
  timing: SessionTimingStats;
  tokens: SessionTokenStats;
  context: SessionContextBreakdown;
}
