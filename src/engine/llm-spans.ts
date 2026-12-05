/**
 * Canonical LLM span parsing and token decomposition for buzz-trace.
 *
 * Every runtime observed in Phoenix writes OpenInference `llm.token_count.*` (some also write OpenTelemetry `gen_ai.usage.*`):
 *   - `prompt`      = total input tokens fed to the model (`freshInput + cacheRead + cacheWrite`)
 *   - `cacheRead`   = `llm.token_count.prompt_details.cache_read` (fallback `gen_ai.usage.cache_read.input_tokens`)
 *   - `cacheWrite`  = `llm.token_count.prompt_details.cache_write` (fallback `gen_ai.usage.cache_write.input_tokens`)
 *   - `freshInput`  = `max(0, prompt - cacheRead - cacheWrite)` (uncached input tokens)
 *   - `completion`  = total output tokens, WHICH INCLUDES `reasoning`
 *   - `reasoning`   = `llm.token_count.completion_details.reasoning` ("of which" inside `completion`)
 *   - `total`       = `llm.token_count.total` when positive, else `prompt + completion`
 */

import type { SpanNode } from "../models.js";

/** How a turn's LLM spans were recorded by its runtime. */
export type CallsRecorded = "per_call" | "summary" | "none";

/** A tool call requested by a model call (`llm.output_messages.0.message.tool_calls.N`). */
export interface AskedToolCall {
  id: string;
  name: string | null;
}

/** Parsed metrics for one LLM span. */
export interface LlmSpanMetrics {
  span: SpanNode;
  spanId: string;
  callIndex: number;
  model: string;
  startTime: Date | null;
  endTime: Date | null;
  durationMs: number | null;
  promptTokens: number;
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  /** Span-recorded cost in USD (`llm.cost.total`), or undefined when absent. */
  costUsd: number | undefined;
  asked: AskedToolCall[];
}

const MAX_ASKS = 64;

const PER_CALL_INDEX_ATTRS = [
  "llm.iteration",
  "agy.llm_call.index",
  "claude.llm_call.index",
  "codex.llm_call.index",
  "gemini.iteration",
] as const;

/** A finite number from a span attribute, else undefined. */
export function finiteNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function nonNegInt(value: unknown): number {
  const n = finiteNumber(value);
  return n !== undefined && n > 0 ? Math.round(n) : 0;
}

/** Whether a span is an explicit LLM span (not an `agent_turn` root carrying summary metadata). */
export function isLlmSpan(span: SpanNode): boolean {
  return span.name.startsWith("llm:") || span.spanKind === "LLM";
}

/** The model name carried by a span's attributes, or undefined when none is set. */
export function spanModelName(attrs: Record<string, unknown>): string | undefined {
  for (const key of ["llm.model_name", "llm.model", "gen_ai.request.model", "model"]) {
    const val = attrs[key];
    if (typeof val === "string" && val.trim() !== "") {
      return val.trim();
    }
  }
  return undefined;
}

/** Per-call index recorded on an LLM span, if any. */
export function perCallIndexOf(span: SpanNode): number | undefined {
  for (const key of PER_CALL_INDEX_ATTRS) {
    const n = finiteNumber(span.attributes[key]);
    if (n !== undefined && n >= 1) {
      return Math.round(n);
    }
  }
  return undefined;
}

/** The tool calls a model call asked for (`llm.output_messages.0.message.tool_calls.N`), in order. */
export function toolCallsAskedBy(span: SpanNode): AskedToolCall[] {
  const asked: AskedToolCall[] = [];
  for (let i = 0; i < MAX_ASKS; i++) {
    const prefix = `llm.output_messages.0.message.tool_calls.${i}.tool_call`;
    const id = span.attributes[`${prefix}.id`];
    if (typeof id !== "string") {
      break;
    }
    const name = span.attributes[`${prefix}.function.name`];
    asked.push({ id, name: typeof name === "string" ? name : null });
  }
  return asked;
}

/** Extracts normalized token, model, duration, cost, and tool-ask metrics from one LLM span. */
export function extractLlmSpanMetrics(span: SpanNode, ordinal: number): LlmSpanMetrics {
  const attrs = span.attributes;
  const model = spanModelName(attrs) ?? (span.name.startsWith("llm:") ? span.name.slice(4) : "unknown-model");
  const promptTokens = nonNegInt(attrs["llm.token_count.prompt"] ?? attrs["gen_ai.usage.input_tokens"]);
  const cacheReadTokens = nonNegInt(attrs["llm.token_count.prompt_details.cache_read"] ?? attrs["gen_ai.usage.cache_read.input_tokens"]);
  const cacheWriteTokens = nonNegInt(attrs["llm.token_count.prompt_details.cache_write"] ?? attrs["gen_ai.usage.cache_write.input_tokens"]);
  const freshInputTokens = Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens);
  const completionTokens = nonNegInt(attrs["llm.token_count.completion"] ?? attrs["gen_ai.usage.output_tokens"]);
  const reasoningTokens = nonNegInt(attrs["llm.token_count.completion_details.reasoning"]);
  const rawTotal = nonNegInt(attrs["llm.token_count.total"]);
  const totalTokens = rawTotal > 0 ? rawTotal : promptTokens + completionTokens;
  const costUsd = finiteNumber(attrs["llm.cost.total"]);

  return {
    span,
    spanId: span.spanId,
    callIndex: perCallIndexOf(span) ?? ordinal,
    model,
    startTime: span.startTime ?? null,
    endTime: span.endTime ?? null,
    durationMs: span.startTime && span.endTime ? span.durationMs : null,
    promptTokens,
    freshInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    completionTokens,
    reasoningTokens,
    totalTokens,
    costUsd,
    asked: toolCallsAskedBy(span),
  };
}

/**
 * Classifies whether a turn's LLM spans represent individual model calls (`per_call`), a single turn-wide summary span
 * (`summary`, as emitted by older runtimes that wrap all tool executions inside one `llm:*` span), or no LLM spans (`none`).
 */
export function classifyTurnLlmSpans(
  llmSpans: SpanNode[],
  toolWindows: Array<[number, number]>,
  toolCount = toolWindows.length,
): CallsRecorded {
  if (llmSpans.length === 0) {
    return "none";
  }
  if (llmSpans.length >= 2) {
    return "per_call";
  }
  const only = llmSpans[0];
  if (perCallIndexOf(only) !== undefined || toolCount === 0) {
    return "per_call";
  }
  const start = only.startTime?.getTime();
  const end = only.endTime?.getTime();
  if (start === undefined || end === undefined) {
    return "summary";
  }
  const wrapsAnyTool = toolWindows.some(([ts, te]) => start <= ts && te <= end);
  return wrapsAnyTool ? "summary" : "per_call";
}
