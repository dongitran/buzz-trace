/**
 * Renderers for the session-wide per-call LLM view (`buzz-trace calls`):
 *   - Terminal table (aligned, ANSI-aware, NO_COLOR-safe, control-character escaped)
 *   - Markdown report (overview, per-turn call tables with subtotals, canonical legend)
 *   - Full JSON (`--json`) and compact JSON (`--compact --json` / `--flat`) within a tight LLM token budget
 */

import type { CallRow, CallsTotals, SessionCallsReport, TurnCalls } from "../engine/calls.js";
import type { CostSource } from "../models.js";
import { formatCost } from "./edge-label.js";
import { printable } from "./printable.js";

export interface CallsJsonOptions {
  compact?: boolean;
  flat?: boolean;
}

const RULE = "=".repeat(80);
const NUM = new Intl.NumberFormat("en-US");
const DEFINITIONS_LEGEND = "Input = Fresh + Cache R + Cache W · Output includes Reasoning · Total = Input + Output";

const fmtInt = (n: number): string => NUM.format(n);
const fmtDur = (ms: number | null): string => {
  if (ms === null) {
    return "n/a";
  }
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
};
const fmtPct = (rate: number | null): string => (rate === null ? "—" : `${(rate * 100).toFixed(1)}%`);
const fmtRate = (rate: number | null, digits = 4): number | null => (rate === null ? null : Number(rate.toFixed(digits)));
const isoOf = (date: Date | null): string | null => (date ? date.toISOString() : null);
const threadLabel = (id: string): string => (id.length > 16 ? `${id.slice(0, 16)}...` : id);

function costSourceTag(source: CostSource | null): string {
  if (source === "phoenix") {
    return " (Phoenix)";
  }
  if (source === "mixed") {
    return " (span + Phoenix)";
  }
  return "";
}

/** Collapses consecutive identical tool names: `["run_command", "view_file", "view_file"]` -> `["run_command", "view_file×2"]`. */
export function collapseAsked(asked: string[]): string[] {
  const out: string[] = [];
  for (const name of asked) {
    const prev = out[out.length - 1];
    if (prev === name) {
      out[out.length - 1] = `${name}×2`;
    } else if (prev && prev.startsWith(`${name}×`)) {
      const count = Number(prev.slice(name.length + 1));
      out[out.length - 1] = `${name}×${count + 1}`;
    } else {
      out.push(name);
    }
  }
  return out;
}

function formatContextGrowth(totals: CallsTotals): string | null {
  if (totals.contextFirst === null || totals.contextLast === null || totals.contextPeak === null) {
    return null;
  }
  const delta = totals.contextDelta ?? 0;
  const sign = delta >= 0 ? "+" : "";
  const factor = totals.contextFactor !== null ? `, ${totals.contextFactor.toFixed(2)}x` : "";
  return `${fmtInt(totals.contextFirst)} → ${fmtInt(totals.contextLast)} (${sign}${fmtInt(delta)}${factor} · peak ${fmtInt(totals.contextPeak)})`;
}

function renderAlignedTable(headers: string[], rows: string[][], rightAlign: boolean[]): string[] {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const fmtRow = (cells: string[]) =>
    cells.map((cell, i) => (rightAlign[i] ? cell.padStart(widths[i]) : cell.padEnd(widths[i]))).join("  ");
  const sep = widths.map((w) => "─".repeat(w)).join("  ");
  return [fmtRow(headers), sep, ...rows.map(fmtRow)];
}

export class CallsRenderer {
  readonly useColors: boolean;

  constructor(useColors = true) {
    this.useColors = useColors && !("NO_COLOR" in process.env);
  }

  private c(code: string, text: string): string {
    return this.useColors ? `\u001b[${code}m${text}\u001b[0m` : text;
  }
  private bold = (text: string): string => this.c("1", text);
  private dim = (text: string): string => this.c("2", text);
  private cyan = (text: string): string => this.c("36", text);
  private green = (text: string): string => this.c("32;1", text);
  private red = (text: string): string => this.c("31;1", text);
  private yellow = (text: string): string => this.c("33;1", text);

  private badge(status: string): string {
    return status === "OK" ? this.green("[ OK ]") : this.red(`[ ${status} ]`);
  }

  terminal(raw: SessionCallsReport): string {
    const r = printable(raw);
    const lines: string[] = [
      this.bold(RULE),
      `${this.cyan(this.bold("BUZZ-TRACE"))} · LLM Calls   ${this.badge(r.status)}`,
      this.bold(RULE),
      `  ${this.bold("Thread ID   :")} ${this.cyan(r.threadId)}`,
      `  ${this.bold("Project     :")} ${r.project ?? "(not found)"}`,
    ];
    if (r.sessionId && r.sessionId !== r.threadId) {
      lines.push(`  ${this.bold("Session ID  :")} ${r.sessionId}`);
    }
    if (r.channelId) {
      lines.push(`  ${this.bold("Channel ID  :")} ${r.channelId}`);
    }
    if (r.sessionUrl) {
      lines.push(`  ${this.bold("Phoenix UI  :")} ${this.cyan(r.sessionUrl)}`);
    }
    if (r.source) {
      lines.push(`  ${this.bold("Source      :")} ${r.source}`);
    }
    lines.push(`  ${this.bold("Turns       :")} ${r.shownTurns} shown of ${r.totalTurns} · ${r.totals.calls} LLM span${r.totals.calls === 1 ? "" : "s"}`);
    if (r.startTime && r.endTime) {
      lines.push(`  ${this.bold("Window      :")} ${r.startTime.toISOString()} → ${r.endTime.toISOString()}`);
    }
    lines.push("");

    if (r.turns.length === 0) {
      if (r.totalTurns > 0) {
        lines.push(this.dim(`  No turn matches the filters (the thread has ${r.totalTurns}).`), "");
        return lines.join("\n");
      }
      lines.push(this.dim("  (No agent turns recorded for this thread)"));
      if (r.tried.length > 0) {
        lines.push("", `  ${this.bold("Looked in:")}`, ...r.tried.map((place) => `    - ${place}`));
      }
      lines.push("");
      return lines.join("\n");
    }

    const showCost = r.turns.some((t) => t.calls.some((c) => c.costUsd !== null));

    for (const turn of r.turns) {
      lines.push(...this.terminalTurn(turn, showCost));
    }

    lines.push(this.bold("-".repeat(80)));
    lines.push(`  ${this.bold("SESSION TOTALS")}`);
    const hasSummary = r.turns.some((t) => t.callsRecorded === "summary");
    const estTotal = r.turns.reduce((acc, t) => acc + (t.callsRecorded === "per_call" ? t.calls.length : t.callsRecorded === "summary" ? t.estimatedCalls : 0), 0);
    const callsLabel = hasSummary
      ? `${r.totals.calls} LLM span${r.totals.calls === 1 ? "" : "s"} (~${estTotal} calls est.)`
      : `${r.totals.calls}`;
    lines.push(
      `  ${this.bold("Calls   :")} ${callsLabel} across ${r.shownTurns} turn${r.shownTurns === 1 ? "" : "s"} (${fmtDur(r.totals.durationMs)} model time)`,
    );
    lines.push(
      `  ${this.bold("Input   :")} ${fmtInt(r.totals.promptTokens)} total · ${fmtInt(r.totals.freshInputTokens)} fresh · ${fmtInt(r.totals.cacheReadTokens)} cache read (${fmtPct(r.totals.cacheHitRate)} hit) · ${fmtInt(r.totals.cacheWriteTokens)} cache write`,
    );
    const reasPct = r.totals.completionTokens > 0 ? ` · ${((r.totals.reasoningTokens / r.totals.completionTokens) * 100).toFixed(1)}%` : "";
    lines.push(
      `  ${this.bold("Output  :")} ${fmtInt(r.totals.completionTokens)} total (of which ${fmtInt(r.totals.reasoningTokens)} reasoning${reasPct})`,
    );
    lines.push(`  ${this.bold("Total   :")} ${this.yellow(`${fmtInt(r.totals.totalTokens)} tokens`)}`);
    const growth = formatContextGrowth(r.totals);
    if (growth) {
      lines.push(`  ${this.bold("Context :")} ${growth}`);
    }
    const sessionCost = formatCost(r.totals.costUsd);
    if (sessionCost) {
      lines.push(`  ${this.bold("Cost    :")} ${this.yellow(sessionCost)}${costSourceTag(r.costSource)}`);
    }
    lines.push(`  ${this.dim(`Definitions: ${DEFINITIONS_LEGEND}`)}`);
    lines.push("");
    return lines.join("\n");
  }

  private terminalTurn(turn: TurnCalls, showCost: boolean): string[] {
    const agent = turn.agent ?? "(agent not recorded)";
    const status = turn.status === "OK" ? this.green("OK") : this.red(turn.status);
    const kindNote =
      turn.callsRecorded === "per_call"
        ? `${turn.calls.length} call${turn.calls.length === 1 ? "" : "s"}`
        : turn.callsRecorded === "summary"
          ? `summary · ~${turn.estimatedCalls} calls est.`
          : "no per-call LLM spans";
    const out = [
      `  ${this.bold(`Turn ${turn.turnIndex}`)} · ${this.cyan(this.bold(agent))} · ${turn.model} [${status}] ${this.dim(`(${kindNote} · ${fmtDur(turn.durationMs)})`)}`,
    ];

    if (turn.calls.length === 0) {
      out.push(`    ${this.dim("(no per-call LLM spans recorded for this turn)")}`, "");
      return out;
    }

    if (turn.callsRecorded === "summary") {
      out.push(`    ${this.yellow(`Note: runtime wrote one turn-summary LLM span (~${turn.estimatedCalls} calls estimated from tool windows).`)}`);
    }

    const headers = ["#", "Model", "Dur", "Input", "Fresh", "Cache R", "Cache W", "Output", "Reas", "Total", ...(showCost ? ["Cost"] : []), "Tools"];
    const rightAlign = [true, false, true, true, true, true, true, true, true, true, ...(showCost ? [true] : []), false];

    const rows = turn.calls.map((c) => [
      turn.callsRecorded === "summary" ? "sum" : String(c.callIndex),
      c.model,
      fmtDur(c.durationMs),
      fmtInt(c.promptTokens),
      fmtInt(c.freshInputTokens),
      fmtInt(c.cacheReadTokens),
      fmtInt(c.cacheWriteTokens),
      fmtInt(c.completionTokens),
      fmtInt(c.reasoningTokens),
      fmtInt(c.totalTokens),
      ...(showCost ? [formatCost(c.costUsd) ?? "—"] : []),
      c.asked.length > 0 ? collapseAsked(c.asked).join(", ") : "—",
    ]);

    rows.push([
      "Tot",
      `hit ${fmtPct(turn.totals.cacheHitRate)}`,
      fmtDur(turn.totals.durationMs),
      fmtInt(turn.totals.promptTokens),
      fmtInt(turn.totals.freshInputTokens),
      fmtInt(turn.totals.cacheReadTokens),
      fmtInt(turn.totals.cacheWriteTokens),
      fmtInt(turn.totals.completionTokens),
      fmtInt(turn.totals.reasoningTokens),
      fmtInt(turn.totals.totalTokens),
      ...(showCost ? [formatCost(turn.totals.costUsd) ?? "—"] : []),
      "",
    ]);

    for (const line of renderAlignedTable(headers, rows, rightAlign)) {
      out.push(`    ${line}`);
    }
    out.push("");
    return out;
  }

  markdown(raw: SessionCallsReport): string {
    const r = printable(raw);
    const out: string[] = [
      `# Session LLM Calls: \`${threadLabel(r.threadId)}\``,
      "",
      "| Metric | Value |",
      "| :--- | :--- |",
      `| **Thread ID** | \`${r.threadId}\` |`,
      `| **Project** | \`${r.project ?? "(not found)"}\` |`,
    ];
    if (r.sessionUrl) {
      out.push(`| **Phoenix UI** | ${r.sessionUrl} |`);
    }
    if (r.source) {
      out.push(`| **Source** | \`${r.source}\` |`);
    }
    out.push(`| **Status** | \`${r.status}\` |`);
    out.push(`| **Turns** | \`${r.shownTurns} shown of ${r.totalTurns}\` |`);
    out.push(`| **LLM Calls** | \`${r.totals.calls}\` (\`${fmtDur(r.totals.durationMs)}\` model time) |`);
    out.push(
      `| **Input Tokens** | \`${fmtInt(r.totals.promptTokens)}\` (Fresh: \`${fmtInt(r.totals.freshInputTokens)}\` · Cache Read: \`${fmtInt(r.totals.cacheReadTokens)}\` · Cache Write: \`${fmtInt(r.totals.cacheWriteTokens)}\` · Hit: \`${fmtPct(r.totals.cacheHitRate)}\`) |`,
    );
    out.push(
      `| **Output Tokens** | \`${fmtInt(r.totals.completionTokens)}\` (Reasoning: \`${fmtInt(r.totals.reasoningTokens)}\`) |`,
    );
    out.push(`| **Total Tokens** | \`${fmtInt(r.totals.totalTokens)}\` |`);
    const growth = formatContextGrowth(r.totals);
    if (growth) {
      out.push(`| **Context Growth** | \`${growth}\` |`);
    }
    const cost = formatCost(r.totals.costUsd);
    if (cost) {
      out.push(`| **Total Cost** | \`${cost}\`${costSourceTag(r.costSource)} |`);
    }
    out.push("");

    if (r.turns.length === 0) {
      if (r.totalTurns > 0) {
        out.push(`_No turn matches the filters (the thread has ${r.totalTurns})._`, "");
        return out.join("\n");
      }
      out.push("_No agent turns recorded for this thread._", "");
      if (r.tried.length > 0) {
        out.push("**Looked in:**", "", ...r.tried.map((place) => `- ${place}`), "");
      }
      return out.join("\n");
    }

    const showCost = r.turns.some((t) => t.calls.some((c) => c.costUsd !== null));

    for (const turn of r.turns) {
      const agent = turn.agent === null ? "(agent not recorded)" : `\`${turn.agent}\``;
      out.push(`## Turn ${turn.turnIndex} — ${agent} · \`${turn.model}\` · ${turn.status}`, "");
      if (turn.calls.length === 0) {
        out.push("_no per-call LLM spans recorded for this turn._", "");
        continue;
      }
      if (turn.callsRecorded === "summary") {
        out.push(`> Runtime wrote one turn-summary LLM span (~${turn.estimatedCalls} calls est.).`, "");
      }
      const headerCols = ["#", "Model", "Duration", "Input", "Fresh", "Cache Read", "Cache Write", "Output", "Reasoning", "Total", ...(showCost ? ["Cost"] : []), "Tools"];
      const alignCols = ["---:", ":---", "---:", "---:", "---:", "---:", "---:", "---:", "---:", "---:", ...(showCost ? ["---:"] : []), ":---"];
      out.push(`| ${headerCols.join(" | ")} |`);
      out.push(`| ${alignCols.join(" | ")} |`);
      for (const c of turn.calls) {
        const idx = turn.callsRecorded === "summary" ? "summary" : String(c.callIndex);
        const tools = c.asked.length > 0 ? collapseAsked(c.asked).map((t) => `\`${t}\``).join(", ") : "—";
        const cols = [
          idx,
          `\`${c.model}\``,
          `\`${fmtDur(c.durationMs)}\``,
          fmtInt(c.promptTokens),
          fmtInt(c.freshInputTokens),
          fmtInt(c.cacheReadTokens),
          fmtInt(c.cacheWriteTokens),
          fmtInt(c.completionTokens),
          fmtInt(c.reasoningTokens),
          fmtInt(c.totalTokens),
          ...(showCost ? [formatCost(c.costUsd) ?? "—"] : []),
          tools,
        ];
        out.push(`| ${cols.join(" | ")} |`);
      }
      const subCols = [
        "**Subtotal**",
        `hit \`${fmtPct(turn.totals.cacheHitRate)}\``,
        `\`${fmtDur(turn.totals.durationMs)}\``,
        `**${fmtInt(turn.totals.promptTokens)}**`,
        `**${fmtInt(turn.totals.freshInputTokens)}**`,
        `**${fmtInt(turn.totals.cacheReadTokens)}**`,
        `**${fmtInt(turn.totals.cacheWriteTokens)}**`,
        `**${fmtInt(turn.totals.completionTokens)}**`,
        `**${fmtInt(turn.totals.reasoningTokens)}**`,
        `**${fmtInt(turn.totals.totalTokens)}**`,
        ...(showCost ? [`**${formatCost(turn.totals.costUsd) ?? "—"}**`] : []),
        "",
      ];
      out.push(`| ${subCols.join(" | ")} |`, "");
    }

    out.push(`> ${DEFINITIONS_LEGEND}`, "");
    return out.join("\n");
  }

  private totalsJson(t: CallsTotals) {
    return {
      calls: t.calls,
      prompt: t.promptTokens,
      fresh_input: t.freshInputTokens,
      cache_read: t.cacheReadTokens,
      cache_write: t.cacheWriteTokens,
      cache_hit_rate: fmtRate(t.cacheHitRate, 4),
      output: t.completionTokens,
      reasoning: t.reasoningTokens,
      total: t.totalTokens,
      duration_ms: Math.round(t.durationMs),
      context_first: t.contextFirst,
      context_last: t.contextLast,
      context_peak: t.contextPeak,
      context_delta: t.contextDelta,
      context_factor: t.contextFactor,
      cost_usd: t.costUsd,
    };
  }

  private callJson(c: CallRow) {
    return {
      call_index: c.callIndex,
      span_id: c.spanId,
      model: c.model,
      start_time: isoOf(c.startTime),
      end_time: isoOf(c.endTime),
      duration_ms: c.durationMs === null ? null : Math.round(c.durationMs),
      prompt: c.promptTokens,
      fresh_input: c.freshInputTokens,
      cache_read: c.cacheReadTokens,
      cache_write: c.cacheWriteTokens,
      cache_hit_rate: fmtRate(c.cacheHitRate, 4),
      output: c.completionTokens,
      reasoning: c.reasoningTokens,
      total: c.totalTokens,
      cost_usd: c.costUsd,
      asked: c.asked,
    };
  }

  private compactTotals(t: CallsTotals, costSource: CostSource | null) {
    return {
      calls: t.calls,
      in: t.promptTokens,
      fresh: t.freshInputTokens,
      cr: t.cacheReadTokens,
      ...(t.cacheWriteTokens > 0 ? { cw: t.cacheWriteTokens } : {}),
      ...(t.cacheHitRate !== null ? { hit: fmtRate(t.cacheHitRate, 3) } : {}),
      out: t.completionTokens,
      ...(t.reasoningTokens > 0 ? { reas: t.reasoningTokens } : {}),
      tok: t.totalTokens,
      ...(t.contextFirst !== null && t.contextLast !== null && t.contextPeak !== null
        ? { ctx: [t.contextFirst, t.contextLast, t.contextPeak] }
        : {}),
      ...(t.costUsd !== null ? { cost_usd: Number(t.costUsd.toFixed(4)) } : {}),
      ...(costSource === "phoenix" || costSource === "mixed" ? { cost_source: costSource } : {}),
    };
  }

  json(r: SessionCallsReport, options: CallsJsonOptions = {}): string {
    const indent = options.flat ? 0 : 2;
    if (options.compact) {
      const compactPayload = {
        thread_id: r.threadId,
        status: r.status,
        ...(!options.flat && r.sessionUrl ? { session_url: r.sessionUrl } : {}),
        total_turns: r.totalTurns,
        shown_turns: r.shownTurns,
        ...(r.status === "NOT_FOUND" && r.tried.length > 0 ? { tried: r.tried } : {}),
        totals: this.compactTotals(r.totals, r.costSource),
        turns: r.turns.map((turn) => ({
          turn: turn.turnIndex,
          agent: turn.agent,
          model: turn.model,
          ...(turn.callsRecorded !== "per_call" ? { recorded: turn.callsRecorded, est_calls: turn.estimatedCalls } : {}),
          ...(r.turns.length > 1 ? { totals: this.compactTotals(turn.totals, turn.costSource) } : {}),
          calls: turn.calls.map((c) => {
            const asked = collapseAsked(c.asked);
            return {
              n: c.callIndex,
              ...(c.model !== turn.model ? { model: c.model } : {}),
              ...(c.durationMs !== null ? { ms: Math.round(c.durationMs) } : {}),
              in: c.promptTokens,
              fresh: c.freshInputTokens,
              cr: c.cacheReadTokens,
              ...(c.cacheWriteTokens > 0 ? { cw: c.cacheWriteTokens } : {}),
              out: c.completionTokens,
              ...(c.reasoningTokens > 0 ? { reas: c.reasoningTokens } : {}),
              ...(c.costUsd !== null ? { cost: Number(c.costUsd.toFixed(4)) } : {}),
              ...(asked.length > 0 ? { asked } : {}),
            };
          }),
        })),
      };
      return JSON.stringify(compactPayload, null, indent);
    }

    return JSON.stringify(
      {
        view: "calls",
        thread_id: r.threadId,
        project: r.project,
        session_id: r.sessionId,
        channel_id: r.channelId,
        source: r.source,
        session_url: r.sessionUrl,
        status: r.status,
        ...(r.status === "NOT_FOUND" && r.tried.length > 0 ? { tried: r.tried } : {}),
        total_turns: r.totalTurns,
        shown_turns: r.shownTurns,
        start_time: isoOf(r.startTime),
        end_time: isoOf(r.endTime),
        ...(r.costSource === "phoenix" || r.costSource === "mixed" ? { cost_source: r.costSource } : {}),
        totals: this.totalsJson(r.totals),
        turns: r.turns.map((turn) => ({
          turn_index: turn.turnIndex,
          trace_id: turn.traceId,
          trace_url: turn.traceUrl,
          agent: turn.agent,
          model: turn.model,
          status: turn.status,
          calls_recorded: turn.callsRecorded,
          estimated_calls: turn.estimatedCalls,
          start_time: isoOf(turn.startTime),
          end_time: isoOf(turn.endTime),
          duration_ms: Math.round(turn.durationMs),
          ...(turn.costSource === "phoenix" ? { cost_source: "phoenix" as const } : {}),
          totals: this.totalsJson(turn.totals),
          calls: turn.calls.map((c) => this.callJson(c)),
        })),
      },
      null,
      indent,
    );
  }
}
