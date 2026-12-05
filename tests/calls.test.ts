/**
 * Session-wide per-call LLM view (`buzz-trace calls`): exact token decomposition across runtimes, per-turn and session totals,
 * legacy summary/no-LLM-span resilience, control-character safety, and strict compact-JSON token budget.
 *
 * Fixtures use only numbers and span shapes (no message text, no private ids, no secrets).
 */
import { describe, expect, it } from "vitest";
import { ThreadAggregator } from "../src/engine/aggregator.js";
import { CallsBuilder } from "../src/engine/calls.js";
import { CallsRenderer } from "../src/formatters/calls-fmt.js";
import { SpanNode, ThreadTelemetry } from "../src/models.js";
import { countTokens } from "../src/tokenizer.js";
import { at, hex } from "./helpers/phoenix-thread.js";

const ROOT = hex("calls-root");
const T2_EV = hex("calls-turn2");
const T3_EV = hex("calls-turn3");

interface CallFx {
  at: number;
  dur: number;
  prompt: number;
  cacheRead?: number;
  cacheWrite?: number;
  completion: number;
  reasoning?: number;
  model?: string;
  cost?: number;
  asked?: string[];
  indexAttr?: [string, number];
}

function buildTurnSpans(o: {
  trace: string;
  event: string;
  replyTo?: string;
  agent: string;
  start: number;
  end: number;
  calls: CallFx[];
  tools?: Array<{ name: string; from: number; to: number }>;
  rootless?: boolean;
}): SpanNode[] {
  const rootId = `${o.trace}-root`;
  const spans: SpanNode[] = [];
  if (!o.rootless) {
    spans.push(
      new SpanNode({
        span_id: rootId,
        trace_id: o.trace,
        parent_id: null,
        name: "agent_turn",
        span_kind: "AGENT",
        start_time: at(o.start),
        end_time: at(o.end),
        status_code: "OK",
        attributes: {
          "session.id": ROOT,
          "agent.id": o.agent,
          "nostr.event_id": o.event,
          "nostr.thread_root_id": ROOT,
          ...(o.replyTo ? { "nostr.reply_to_id": o.replyTo } : {}),
        },
      }),
    );
  }
  o.calls.forEach((c, i) => {
    const model = c.model ?? "gemini-4-hydrogen-medium";
    spans.push(
      new SpanNode({
        span_id: `${o.trace}-llm${i + 1}`,
        trace_id: o.trace,
        parent_id: rootId,
        name: `llm:${model}`,
        span_kind: "LLM",
        start_time: at(c.at),
        end_time: at(c.at + c.dur),
        status_code: "OK",
        attributes: {
          "session.id": ROOT,
          "llm.model_name": model,
          "llm.token_count.prompt": c.prompt,
          "llm.token_count.completion": c.completion,
          "llm.token_count.total": c.prompt + c.completion,
          ...(c.cacheRead !== undefined ? { "llm.token_count.prompt_details.cache_read": c.cacheRead } : {}),
          ...(c.cacheWrite !== undefined ? { "llm.token_count.prompt_details.cache_write": c.cacheWrite } : {}),
          ...(c.reasoning !== undefined ? { "llm.token_count.completion_details.reasoning": c.reasoning } : {}),
          ...(c.cost !== undefined ? { "llm.cost.total": c.cost } : {}),
          ...(c.indexAttr ? { [c.indexAttr[0]]: c.indexAttr[1] } : {}),
          ...Object.fromEntries(
            (c.asked ?? []).flatMap((name, k) => [
              [`llm.output_messages.0.message.tool_calls.${k}.tool_call.id`, `tc_${i}_${k}`],
              [`llm.output_messages.0.message.tool_calls.${k}.tool_call.function.name`, name],
            ]),
          ),
        },
      }),
    );
  });
  (o.tools ?? []).forEach((tool, i) => {
    spans.push(
      new SpanNode({
        span_id: `${o.trace}-tool${i + 1}`,
        trace_id: o.trace,
        parent_id: rootId,
        name: `tool:${tool.name}`,
        span_kind: "TOOL",
        start_time: at(tool.from),
        end_time: at(tool.to),
        status_code: "OK",
        attributes: { "session.id": ROOT, "tool.name": tool.name },
      }),
    );
  });
  return spans;
}

/** Fixture matching the real 8-call session token profile (prompt 215,726; cache read 176,604; completion 2,733; reasoning 1,303). */
function eightCallSpans(): SpanNode[] {
  return buildTurnSpans({
    trace: "tr-8calls",
    event: ROOT,
    agent: "agy-canary",
    start: 0,
    end: 33.22,
    calls: [
      { at: 0, dur: 4.863, prompt: 19680, cacheRead: 0, completion: 733, reasoning: 398, asked: ["run_command", "view_file", "view_file", "view_file"], indexAttr: ["agy.llm_call.index", 1] },
      { at: 5.6, dur: 2.487, prompt: 22004, cacheRead: 19681, completion: 181, reasoning: 57, asked: ["mcp__knowledge__knowledge_search", "mcp__meeting-gate__meeting_screen_show"], indexAttr: ["agy.llm_call.index", 2] },
      { at: 10.2, dur: 2.889, prompt: 22410, cacheRead: 19955, completion: 228, reasoning: 121, asked: ["view_file"], indexAttr: ["agy.llm_call.index", 3] },
      { at: 13.1, dur: 2.69, prompt: 26676, cacheRead: 22408, completion: 208, reasoning: 99, asked: ["view_file"], indexAttr: ["agy.llm_call.index", 4] },
      { at: 15.8, dur: 2.458, prompt: 29670, cacheRead: 26674, completion: 298, reasoning: 199, asked: ["mcp__knowledge__knowledge_read"], indexAttr: ["agy.llm_call.index", 5] },
      { at: 18.3, dur: 2.671, prompt: 30108, cacheRead: 27621, completion: 173, reasoning: 64, asked: ["view_file"], indexAttr: ["agy.llm_call.index", 6] },
      { at: 21.0, dur: 5.105, prompt: 32208, cacheRead: 30106, completion: 604, reasoning: 289, asked: ["run_command"], indexAttr: ["agy.llm_call.index", 7] },
      { at: 27.4, dur: 2.983, prompt: 32970, cacheRead: 30159, completion: 308, reasoning: 76, asked: [], indexAttr: ["agy.llm_call.index", 8] },
    ],
  });
}

/** Fixture matching the 3-turn, 9-call cache-write comparison session. */
function threeTurnCacheWriteSpans(): SpanNode[] {
  const m = "claude-sonnet-5-5";
  return [
    ...buildTurnSpans({
      trace: "tr-cw-1",
      event: ROOT,
      agent: "canary-b",
      start: 0,
      end: 9.0,
      calls: [
        { at: 0, dur: 1.618, model: m, prompt: 51833, cacheRead: 0, cacheWrite: 51831, completion: 20, asked: ["Bash"], indexAttr: ["claude.llm_call.index", 1] },
        { at: 2, dur: 3.729, model: m, prompt: 52039, cacheRead: 51831, cacheWrite: 206, completion: 16, asked: ["Bash"], indexAttr: ["claude.llm_call.index", 2] },
        { at: 6.5, dur: 2.218, model: m, prompt: 52428, cacheRead: 52037, cacheWrite: 389, completion: 195, asked: [], indexAttr: ["claude.llm_call.index", 3] },
      ],
    }),
    ...buildTurnSpans({
      trace: "tr-cw-2",
      event: T2_EV,
      replyTo: ROOT,
      agent: "canary-b",
      start: 20,
      end: 34.3,
      calls: [
        { at: 20, dur: 2.563, model: m, prompt: 59844, cacheRead: 52426, cacheWrite: 7416, completion: 32, asked: ["mcp__knowledge__knowledge_search", "Bash"], indexAttr: ["claude.llm_call.index", 1] },
        { at: 25, dur: 4.653, model: m, prompt: 69039, cacheRead: 59842, cacheWrite: 9195, completion: 20, asked: ["Bash"], indexAttr: ["claude.llm_call.index", 2] },
        { at: 31, dur: 2.937, model: m, prompt: 69637, cacheRead: 69037, cacheWrite: 598, completion: 284, asked: [], indexAttr: ["claude.llm_call.index", 3] },
      ],
    }),
    ...buildTurnSpans({
      trace: "tr-cw-3",
      event: T3_EV,
      replyTo: ROOT,
      agent: "canary-b",
      start: 50,
      end: 60.4,
      calls: [
        { at: 50, dur: 1.816, model: m, prompt: 70861, cacheRead: 69635, cacheWrite: 1224, completion: 32, asked: ["mcp__meeting-gate__meeting_screen_pages"], indexAttr: ["claude.llm_call.index", 1] },
        { at: 53, dur: 5.092, model: m, prompt: 71912, cacheRead: 70859, cacheWrite: 1051, completion: 20, asked: ["Bash"], indexAttr: ["claude.llm_call.index", 2] },
        { at: 58.2, dur: 2.081, model: m, prompt: 72817, cacheRead: 71910, cacheWrite: 905, completion: 173, asked: [], indexAttr: ["claude.llm_call.index", 3] },
      ],
    }),
  ];
}

const reportOf = (spans: SpanNode[]) => {
  const telemetry = new ThreadAggregator(ROOT, "agent-infra").aggregate(spans);
  telemetry.source = "http://phoenix.test:6006";
  telemetry.phoenixSessionUrl = `http://phoenix.test:6006/redirects/sessions/${ROOT}`;
  return new CallsBuilder().build(telemetry);
};

describe("CallsBuilder", () => {
  it("computes exact per-call fresh input, cache read, output, reasoning, totals, and context growth on the 8-call session", () => {
    const r = reportOf(eightCallSpans());
    expect(r.turns).toHaveLength(1);
    const t = r.turns[0];
    expect(t.callsRecorded).toBe("per_call");
    expect(t.calls).toHaveLength(8);
    expect(t.calls.map((c) => c.promptTokens)).toEqual([19680, 22004, 22410, 26676, 29670, 30108, 32208, 32970]);
    expect(t.calls.map((c) => c.cacheReadTokens)).toEqual([0, 19681, 19955, 22408, 26674, 27621, 30106, 30159]);
    expect(t.calls.map((c) => c.freshInputTokens)).toEqual([19680, 2323, 2455, 4268, 2996, 2487, 2102, 2811]);
    expect(t.calls.map((c) => c.completionTokens)).toEqual([733, 181, 228, 208, 298, 173, 604, 308]);
    expect(t.calls.map((c) => c.reasoningTokens)).toEqual([398, 57, 121, 99, 199, 64, 289, 76]);
    expect(t.calls[0].asked).toEqual(["run_command", "view_file", "view_file", "view_file"]);

    expect(r.totals).toMatchObject({
      calls: 8,
      promptTokens: 215726,
      freshInputTokens: 39122,
      cacheReadTokens: 176604,
      cacheWriteTokens: 0,
      completionTokens: 2733,
      reasoningTokens: 1303,
      totalTokens: 218459,
      contextFirst: 19680,
      contextLast: 32970,
      contextPeak: 32970,
      contextDelta: 13290,
      contextFactor: 1.68,
    });
    expect(r.totals.cacheHitRate).toBeCloseTo(176604 / 215726, 6);
  });

  it("computes fresh input = prompt - cache_read - cache_write across multi-turn cache-write sessions", () => {
    const r = reportOf(threeTurnCacheWriteSpans());
    expect(r.turns).toHaveLength(3);
    expect(r.turns[0].totals).toMatchObject({
      calls: 3,
      promptTokens: 156300,
      freshInputTokens: 6,
      cacheReadTokens: 103868,
      cacheWriteTokens: 52426,
      completionTokens: 231,
      reasoningTokens: 0,
      totalTokens: 156531,
    });
    expect(r.totals).toMatchObject({
      calls: 9,
      promptTokens: 570410,
      freshInputTokens: 18,
      cacheReadTokens: 497577,
      cacheWriteTokens: 72815,
      completionTokens: 792,
      reasoningTokens: 0,
      totalTokens: 571202,
      contextFirst: 51833,
      contextLast: 72817,
      contextPeak: 72817,
      contextDelta: 20984,
      contextFactor: 1.4,
    });
    expect(r.totals.cacheHitRate).toBeCloseTo(497577 / 570410, 6);
  });

  it("handles legacy single-summary LLM spans without claiming a single call's context", () => {
    const spans = buildTurnSpans({
      trace: "tr-legacy",
      event: ROOT,
      agent: "legacy-agent",
      start: 0,
      end: 10,
      calls: [{ at: 0, dur: 10, prompt: 132998, cacheRead: 100000, completion: 286, model: "sonnet", cost: 0.190097 }],
      tools: [
        { name: "Bash", from: 2, to: 3 },
        { name: "Bash", from: 5, to: 7 },
      ],
    });
    const r = reportOf(spans);
    expect(r.turns[0].callsRecorded).toBe("summary");
    expect(r.turns[0].estimatedCalls).toBe(3);
    expect(r.turns[0].calls).toHaveLength(1);
    expect(r.totals.promptTokens).toBe(132998);
    expect(r.totals.contextFirst).toBeNull();
    expect(r.totals.contextPeak).toBeNull();
    expect(r.totals.costUsd).toBeCloseTo(0.190097, 6);
  });

  it("handles turns with zero LLM spans gracefully without error", () => {
    const spans = buildTurnSpans({
      trace: "tr-none",
      event: ROOT,
      agent: "auth-err-agent",
      start: 0,
      end: 4.9,
      calls: [],
    });
    const r = reportOf(spans);
    expect(r.turns[0].callsRecorded).toBe("none");
    expect(r.turns[0].calls).toEqual([]);
    expect(r.totals.calls).toBe(0);
    expect(r.totals.totalTokens).toBe(0);
    expect(r.totals.cacheHitRate).toBeNull();
    expect(r.totals.contextFirst).toBeNull();
  });

  it("clamps fresh input at 0 if a runtime ever reports cache_read + cache_write > prompt", () => {
    const spans = buildTurnSpans({
      trace: "tr-clamp",
      event: ROOT,
      agent: "weird-agent",
      start: 0,
      end: 5,
      calls: [{ at: 0, dur: 1, prompt: 100, cacheRead: 80, cacheWrite: 50, completion: 10 }],
    });
    const r = reportOf(spans);
    expect(r.turns[0].calls[0].freshInputTokens).toBe(0);
    expect(r.turns[0].calls[0].promptTokens).toBe(100);
  });
});

describe("CallsRenderer", () => {
  const plain = new CallsRenderer(false);

  it("renders a terminal table with every call, per-turn subtotals, session totals, and canonical definitions", () => {
    const out = plain.terminal(reportOf(eightCallSpans()));
    expect(out).toContain("BUZZ-TRACE · LLM Calls");
    expect(out).toContain("Turn 1 · agy-canary");
    expect(out).toContain("19,680");
    expect(out).toContain("32,970");
    expect(out).toContain("run_command, view_file×3");
    expect(out).toContain("215,726");
    expect(out).toContain("39,122");
    expect(out).toContain("176,604");
    expect(out).toContain("81.9%");
    expect(out).toContain("2,733");
    expect(out).toContain("1,303");
    expect(out).toContain("218,459");
    expect(out).toContain("19,680 → 32,970 (+13,290, 1.68x · peak 32,970)");
    expect(out).toContain("Input = Fresh + Cache R + Cache W");
  });

  it("renders Markdown with overview, per-turn tables, and subtotals", () => {
    const md = plain.markdown(reportOf(threeTurnCacheWriteSpans()));
    expect(md).toContain("# Session LLM Calls:");
    expect(md).toContain("## Turn 1 — `canary-b`");
    expect(md).toContain("## Turn 3 — `canary-b`");
    expect(md).toContain("| **Subtotal** |");
    expect(md).toContain("51,831");
    expect(md).toContain("570,410");
    expect(md).toContain("87.2%");
  });

  it("renders compact JSON within the stated token budget (< 500 tokens for 8 calls; < 720 for 3 turns / 9 calls)", () => {
    const compact8 = plain.json(reportOf(eightCallSpans()), { compact: true, flat: true });
    expect(compact8).not.toContain("\n");
    const parsed8 = JSON.parse(compact8);
    expect(parsed8.totals).toMatchObject({
      calls: 8,
      in: 215726,
      fresh: 39122,
      cr: 176604,
      hit: 0.819,
      out: 2733,
      reas: 1303,
      tok: 218459,
      ctx: [19680, 32970, 32970],
    });
    expect(parsed8.turns[0].calls).toHaveLength(8);
    expect(parsed8.turns[0].calls[0]).toMatchObject({ n: 1, in: 19680, fresh: 19680, cr: 0, out: 733, reas: 398, asked: ["run_command", "view_file×3"] });
    expect(countTokens(compact8)).toBeLessThan(500);

    const compact9 = plain.json(reportOf(threeTurnCacheWriteSpans()), { compact: true, flat: true });
    expect(countTokens(compact9)).toBeLessThan(720);
  });

  it("includes per-call model in compact JSON when a turn mixes models, and honors ANSI color / NO_COLOR", () => {
    const spans = buildTurnSpans({
      trace: "tr-mix",
      event: ROOT,
      agent: "mix-agent",
      start: 0,
      end: 6,
      calls: [
        { at: 0, dur: 1, model: "model-a", prompt: 1000, completion: 50, cost: 0.001 },
        { at: 2, dur: 0.4, model: "model-b", prompt: 1200, completion: 40, cost: 0.002 },
      ],
    });
    const r = reportOf(spans);
    const compact = JSON.parse(plain.json(r, { compact: true }));
    expect(compact.turns[0].calls[0].model).toBe("model-a");
    expect(compact.turns[0].calls[1].model).toBeUndefined();
    expect(compact.turns[0].calls[1].cost).toBe(0.002);

    const saved = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
    try {
      expect(new CallsRenderer(true).terminal(r)).toContain("\u001b[");
      process.env.NO_COLOR = "1";
      expect(new CallsRenderer(true).terminal(r)).not.toContain("\u001b[");
    } finally {
      if (saved === undefined) {
        delete process.env.NO_COLOR;
      } else {
        process.env.NO_COLOR = saved;
      }
    }
  });

  it("labels legacy summary turns and 0-LLM turns clearly in terminal and Markdown", () => {
    const legacy = reportOf(
      buildTurnSpans({
        trace: "tr-legacy",
        event: ROOT,
        agent: "legacy",
        start: 0,
        end: 10,
        calls: [{ at: 0, dur: 10, prompt: 132998, completion: 286, model: "sonnet" }],
        tools: [
          { name: "Bash", from: 2, to: 3 },
          { name: "Bash", from: 5, to: 7 },
        ],
      }),
    );
    expect(plain.terminal(legacy)).toContain("summary");
    expect(plain.terminal(legacy)).toContain("~3 calls est.");
    expect(plain.terminal(legacy)).toContain("1 LLM span (~3 calls est.)");
    expect(plain.markdown(legacy)).toContain("~3 calls est.");

    const none = reportOf(buildTurnSpans({ trace: "tr-none", event: ROOT, agent: "empty", start: 0, end: 2, calls: [] }));
    expect(plain.terminal(none)).toContain("no per-call LLM spans recorded");
    expect(plain.markdown(none)).toContain("no per-call LLM spans recorded");
  });

  it("escapes control characters in terminal and Markdown while keeping JSON exact", () => {
    const spans = buildTurnSpans({
      trace: "tr-esc",
      event: ROOT,
      agent: "bad\u001b[2Jagent",
      start: 0,
      end: 3,
      calls: [{ at: 0, dur: 1, prompt: 100, completion: 10, model: "m\u001b]0;x\u0007", asked: ["tool\u001b[31m"] }],
    });
    const r = reportOf(spans);
    for (const rendered of [plain.terminal(r), plain.markdown(r)]) {
      expect(rendered).not.toContain("\u001b");
      expect(rendered).toContain("\\x1b[2J");
    }
    const json = JSON.parse(plain.json(r));
    expect(json.turns[0].agent).toBe("bad\u001b[2Jagent");
  });

  it("handles NOT_FOUND and filtered-out empty turns cleanly", () => {
    const missing = new CallsBuilder().build(
      new ThreadTelemetry({ threadId: ROOT, project: null, status: "NOT_FOUND", sourcesTried: ["http://phoenix.test:6006: no spans for it"] }),
    );
    expect(plain.terminal(missing)).toContain("No agent turns recorded");
    expect(plain.terminal(missing)).toContain("http://phoenix.test:6006: no spans for it");
    expect(plain.markdown(missing)).toContain("_No agent turns recorded");

    const filtered = { ...reportOf(eightCallSpans()), turns: [], shownTurns: 0 };
    expect(plain.terminal(filtered)).toContain("No turn matches the filters (the thread has 1)");
    expect(plain.markdown(filtered)).toContain("No turn matches the filters (the thread has 1)");
  });
});
