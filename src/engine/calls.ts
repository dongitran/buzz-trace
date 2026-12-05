/**
 * Session-wide per-call LLM telemetry view (`buzz-trace calls`).
 *
 * Shows every LLM call of every turn of a thread from start to end with exact canonical token breakdowns:
 *   - Input (prompt) = Fresh + Cache Read + Cache Write
 *   - Output (completion) includes Reasoning ("of which")
 *   - Total = Input + Output (or `llm.token_count.total` when recorded)
 *   - Cache hit rate = Cache Read / Input
 *
 * Legacy turns whose runtime wrote a single turn-summary LLM span wrapping tool executions (or zero LLM spans) are
 * labelled honestly (`summary` / `none`) and never treated as a single model call's context window.
 */

import type { AgentTurn, CostSource, SpanNode, ThreadTelemetry } from "../models.js";
import { agentNameOf, countModelCalls, findRootSpan, isToolCall } from "./aggregator.js";
import { type CallsRecorded, classifyTurnLlmSpans, extractLlmSpanMetrics, isLlmSpan } from "./llm-spans.js";

export interface CallRow {
  callIndex: number;
  spanId: string;
  model: string;
  startTime: Date | null;
  endTime: Date | null;
  durationMs: number | null;
  /** Total prompt tokens fed to the model (`freshInputTokens + cacheReadTokens + cacheWriteTokens`). */
  promptTokens: number;
  /** Uncached input tokens (`max(0, promptTokens - cacheReadTokens - cacheWriteTokens)`). */
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Total output tokens, which includes `reasoningTokens`. */
  completionTokens: number;
  /** Reasoning tokens ("of which" inside `completionTokens`). */
  reasoningTokens: number;
  /** Total tokens (`llm.token_count.total` when > 0, else `promptTokens + completionTokens`). */
  totalTokens: number;
  /** Fraction of prompt served from cache (`cacheReadTokens / promptTokens`), null when promptTokens === 0. */
  cacheHitRate: number | null;
  /** USD cost from `llm.cost.total` or Phoenix GraphQL `costSummary`; null when unavailable. */
  costUsd: number | null;
  /** Tools the model asked for in this call, in order. */
  asked: string[];
}

export interface CallsTotals {
  calls: number;
  promptTokens: number;
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number | null;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  /** Sum of recorded LLM call durations in ms. */
  durationMs: number;
  /** Per-call context trajectory (prompt tokens of first, last, and peak per-call span); null when no per-call spans exist. */
  contextFirst: number | null;
  contextLast: number | null;
  contextPeak: number | null;
  contextDelta: number | null;
  contextFactor: number | null;
  costUsd: number | null;
}

export interface TurnCalls {
  turnIndex: number;
  traceId: string;
  traceUrl: string | null;
  agent: string | null;
  model: string;
  status: string;
  callsRecorded: CallsRecorded;
  /** Exact call count when `callsRecorded === "per_call"`, else the tool-window estimate. */
  estimatedCalls: number;
  startTime: Date | null;
  endTime: Date | null;
  durationMs: number;
  costSource: "span" | "phoenix" | null;
  totals: CallsTotals;
  calls: CallRow[];
}

export interface SessionCallsReport {
  threadId: string;
  project: string | null;
  sessionId: string | null;
  channelId: string | null;
  source: string | null;
  sessionUrl: string | null;
  status: string;
  tried: string[];
  totalTurns: number;
  shownTurns: number;
  startTime: Date | null;
  endTime: Date | null;
  costSource: CostSource | null;
  totals: CallsTotals;
  turns: TurnCalls[];
}

const startOf = (span: SpanNode): number => (span.startTime ? span.startTime.getTime() : Number.POSITIVE_INFINITY);

function computeContextStats(perCallPrompts: number[]): Pick<CallsTotals, "contextFirst" | "contextLast" | "contextPeak" | "contextDelta" | "contextFactor"> {
  if (perCallPrompts.length === 0) {
    return { contextFirst: null, contextLast: null, contextPeak: null, contextDelta: null, contextFactor: null };
  }
  const first = perCallPrompts[0];
  const last = perCallPrompts[perCallPrompts.length - 1];
  const peak = Math.max(...perCallPrompts);
  return {
    contextFirst: first,
    contextLast: last,
    contextPeak: peak,
    contextDelta: last - first,
    contextFactor: first > 0 ? Number((last / first).toFixed(2)) : null,
  };
}

function summarizeTotals(
  rows: CallRow[],
  perCallPrompts: number[],
  fallbackTurnTotals?: {
    promptTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    completionTokens: number;
    reasoningTokens: number;
    totalTokens: number;
    costUsd: number | null;
  },
): CallsTotals {
  if (rows.length === 0 && fallbackTurnTotals) {
    const prompt = fallbackTurnTotals.promptTokens;
    const cacheRead = fallbackTurnTotals.cacheReadTokens;
    const cacheWrite = fallbackTurnTotals.cacheWriteTokens;
    return {
      calls: 0,
      promptTokens: prompt,
      freshInputTokens: Math.max(0, prompt - cacheRead - cacheWrite),
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      cacheHitRate: prompt > 0 ? cacheRead / prompt : null,
      completionTokens: fallbackTurnTotals.completionTokens,
      reasoningTokens: fallbackTurnTotals.reasoningTokens,
      totalTokens: fallbackTurnTotals.totalTokens,
      durationMs: 0,
      ...computeContextStats(perCallPrompts),
      costUsd: fallbackTurnTotals.costUsd,
    };
  }
  const promptTokens = rows.reduce((acc, r) => acc + r.promptTokens, 0);
  const freshInputTokens = rows.reduce((acc, r) => acc + r.freshInputTokens, 0);
  const cacheReadTokens = rows.reduce((acc, r) => acc + r.cacheReadTokens, 0);
  const cacheWriteTokens = rows.reduce((acc, r) => acc + r.cacheWriteTokens, 0);
  const completionTokens = rows.reduce((acc, r) => acc + r.completionTokens, 0);
  const reasoningTokens = rows.reduce((acc, r) => acc + r.reasoningTokens, 0);
  const totalTokens = rows.reduce((acc, r) => acc + r.totalTokens, 0);
  const durationMs = rows.reduce((acc, r) => acc + (r.durationMs ?? 0), 0);
  const costedRows = rows.filter((r) => r.costUsd !== null);
  const rowCost = costedRows.length > 0 ? costedRows.reduce((acc, r) => acc + (r.costUsd ?? 0), 0) : null;
  const costUsd = fallbackTurnTotals?.costUsd ?? rowCost;

  return {
    calls: rows.length,
    promptTokens,
    freshInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheHitRate: promptTokens > 0 ? cacheReadTokens / promptTokens : null,
    completionTokens,
    reasoningTokens,
    totalTokens,
    durationMs,
    ...computeContextStats(perCallPrompts),
    costUsd,
  };
}

export class CallsBuilder {
  build(telemetry: ThreadTelemetry): SessionCallsReport {
    const turns = telemetry.turns.map((turn) => this.buildTurn(turn));

    const allRows = turns.flatMap((t) => t.calls);
    const allPerCallPrompts = turns
      .filter((t) => t.callsRecorded === "per_call")
      .flatMap((t) => t.calls.map((c) => c.promptTokens));

    const promptTokens = turns.reduce((acc, t) => acc + t.totals.promptTokens, 0);
    const freshInputTokens = turns.reduce((acc, t) => acc + t.totals.freshInputTokens, 0);
    const cacheReadTokens = turns.reduce((acc, t) => acc + t.totals.cacheReadTokens, 0);
    const cacheWriteTokens = turns.reduce((acc, t) => acc + t.totals.cacheWriteTokens, 0);
    const completionTokens = turns.reduce((acc, t) => acc + t.totals.completionTokens, 0);
    const reasoningTokens = turns.reduce((acc, t) => acc + t.totals.reasoningTokens, 0);
    const totalTokens = turns.reduce((acc, t) => acc + t.totals.totalTokens, 0);
    const durationMs = allRows.reduce((acc, r) => acc + (r.durationMs ?? 0), 0);

    const costedTurns = turns.filter((t) => t.totals.costUsd !== null);
    const totalCostUsd = costedTurns.length > 0 ? costedTurns.reduce((acc, t) => acc + (t.totals.costUsd ?? 0), 0) : null;
    const sources = new Set(costedTurns.map((t) => t.costSource).filter((s): s is "span" | "phoenix" => s !== null));
    const costSource: CostSource | null = sources.size === 0 ? null : sources.size === 1 ? [...sources][0] : "mixed";

    const totals: CallsTotals = {
      calls: allRows.length,
      promptTokens,
      freshInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cacheHitRate: promptTokens > 0 ? cacheReadTokens / promptTokens : null,
      completionTokens,
      reasoningTokens,
      totalTokens,
      durationMs,
      ...computeContextStats(allPerCallPrompts),
      costUsd: totalCostUsd,
    };

    return {
      threadId: telemetry.threadId,
      project: telemetry.project,
      sessionId: telemetry.sessionId,
      channelId: telemetry.nostrChannelId ?? null,
      source: telemetry.source,
      sessionUrl: telemetry.phoenixSessionUrl ?? null,
      status: telemetry.status,
      tried: telemetry.sourcesTried,
      totalTurns: telemetry.totalTurns,
      shownTurns: turns.length,
      startTime: telemetry.startTime ?? null,
      endTime: telemetry.endTime ?? null,
      costSource,
      totals,
      turns,
    };
  }

  private buildTurn(turn: AgentTurn): TurnCalls {
    const spans = [...turn.spans].sort((a, b) => startOf(a) - startOf(b));
    const root = findRootSpan(spans);
    const llmSpans = spans.filter(isLlmSpan);
    const toolSpans = spans.filter(isToolCall);
    const toolWindows: Array<[number, number]> = [];
    for (const tool of toolSpans) {
      if (tool.startTime) {
        toolWindows.push([tool.startTime.getTime(), (tool.endTime ?? tool.startTime).getTime()]);
      }
    }

    const callsRecorded = classifyTurnLlmSpans(llmSpans, toolWindows, toolSpans.length);
    const estimatedCalls = callsRecorded === "per_call" ? llmSpans.length : countModelCalls(toolWindows);

    const calls: CallRow[] = llmSpans.map((span, idx) => {
      const m = extractLlmSpanMetrics(span, idx + 1);
      const costUsd = m.costUsd ?? turn.spanCosts?.[span.spanId] ?? null;
      return {
        callIndex: m.callIndex,
        spanId: m.spanId,
        model: m.model,
        startTime: m.startTime,
        endTime: m.endTime,
        durationMs: m.durationMs,
        promptTokens: m.promptTokens,
        freshInputTokens: m.freshInputTokens,
        cacheReadTokens: m.cacheReadTokens,
        cacheWriteTokens: m.cacheWriteTokens,
        completionTokens: m.completionTokens,
        reasoningTokens: m.reasoningTokens,
        totalTokens: m.totalTokens,
        cacheHitRate: m.promptTokens > 0 ? m.cacheReadTokens / m.promptTokens : null,
        costUsd,
        asked: m.asked.map((call) => call.name ?? call.id),
      };
    });

    const perCallPrompts = callsRecorded === "per_call" ? calls.map((c) => c.promptTokens) : [];
    const totals = summarizeTotals(calls, perCallPrompts, {
      promptTokens: turn.promptTokens,
      cacheReadTokens: turn.cacheReadTokens ?? 0,
      cacheWriteTokens: turn.cacheWriteTokens ?? 0,
      completionTokens: turn.completionTokens,
      reasoningTokens: turn.reasoningTokens,
      totalTokens: turn.totalTokens,
      costUsd: turn.costUsd ?? null,
    });

    const agent = root ? (agentNameOf(root.attributes) ?? turn.agentName) : null;
    return {
      turnIndex: turn.turnIndex,
      traceId: turn.traceId,
      traceUrl: turn.traceUrl ?? null,
      agent,
      model: turn.modelName,
      status: turn.statusCode,
      callsRecorded,
      estimatedCalls,
      startTime: turn.startTime ?? null,
      endTime: turn.endTime ?? null,
      durationMs: turn.durationMs,
      costSource: totals.costUsd !== null ? (turn.costSource ?? "span") : null,
      totals,
      calls,
    };
  }
}
