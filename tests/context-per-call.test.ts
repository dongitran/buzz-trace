/**
 * A turn's `llm.token_count.prompt` is summed over every model call of the turn (each tool step is one more call that
 * re-reads the whole context). The size of the context itself is that sum divided by the number of calls, and the
 * number of calls is one more than the number of tool steps: tools that run together are one step. Checked on real
 * ba twin turns: the harness's own count of calls (its uncached input, two tokens a call) matched on 15 of 15.
 */
import { describe, expect, it } from "vitest";
import { ThreadAggregator } from "../src/engine/aggregator.js";
import { ThreadQueryEngine } from "../src/engine/query.js";
import { AnomalyDetector } from "../src/engine/analyzer.js";
import { TraceDiffer } from "../src/engine/differ.js";
import { JsonRenderer } from "../src/formatters/json-fmt.js";
import { TerminalRenderer } from "../src/formatters/terminal.js";
import { SpanNode, ThreadTelemetry } from "../src/models.js";

const ROOT = "a".repeat(64);
const id = (n: number) => String(n).padStart(64, "d");
const at = (s: number) => new Date(Date.UTC(2026, 10, 8, 1, 0, 0) + s * 1000).toISOString();

interface Tool {
  name: string;
  from: number;
  to: number;
}

function turn(o: { n: number; agent: string; start: number; end: number; prompt: number; tools: Tool[]; replyTo?: string }): SpanNode[] {
  const trace = `t${o.n}`;
  return [
    new SpanNode({
      span_id: `${trace}-root`,
      trace_id: trace,
      parent_id: null,
      name: "agent_turn",
      span_kind: "AGENT",
      start_time: at(o.start),
      end_time: at(o.end),
      status_code: "OK",
      attributes: {
        "session.id": ROOT,
        "agent.name": o.agent,
        "nostr.event_id": o.n === 1 ? ROOT : id(o.n),
        "nostr.thread_root_id": ROOT,
        ...(o.replyTo ? { "nostr.reply_to_id": o.replyTo } : {}),
      },
    }),
    new SpanNode({
      span_id: `${trace}-llm`,
      trace_id: trace,
      parent_id: `${trace}-root`,
      name: "llm:sonnet",
      span_kind: "LLM",
      start_time: at(o.start),
      end_time: at(o.end),
      status_code: "OK",
      attributes: {
        "llm.model_name": "sonnet",
        "llm.token_count.prompt": o.prompt,
        "llm.token_count.completion": 300,
        "llm.token_count.total": o.prompt + 300,
      },
    }),
    ...o.tools.map(
      (tool, i) =>
        new SpanNode({
          span_id: `${trace}-tool${i}`,
          trace_id: trace,
          parent_id: `${trace}-root`,
          name: `tool:${tool.name}`,
          span_kind: "TOOL",
          start_time: at(tool.from),
          end_time: at(tool.to),
          status_code: "OK",
          attributes: { "tool.name": tool.name },
        }),
    ),
  ];
}

const reply = (from: number): Tool => ({ name: "mcp__buzz-thread__reply", from, to: from + 1 });
const search = (from: number): Tool => ({ name: "mcp__knowledge__knowledge_search", from, to: from + 0.6 });
const read = (from: number): Tool => ({ name: "mcp__buzz-thread__thread_read", from, to: from + 0.8 });

function aggregate(spans: SpanNode[]) {
  return new ThreadAggregator(ROOT, "ba").aggregate(spans);
}

describe("model calls and context per call of a turn", () => {
  it("counts one call when a turn used no tool, and one more for every step of tools", () => {
    const t = aggregate([
      ...turn({ n: 1, agent: "a", start: 0, end: 5, prompt: 20000, tools: [] }),
      ...turn({ n: 2, agent: "b", start: 10, end: 20, prompt: 69000, tools: [search(11), reply(14)], replyTo: ROOT }),
    ]);
    expect(t.turns.map((x) => x.modelCalls)).toEqual([1, 3]);
    expect(t.turns.map((x) => x.contextPerCall)).toEqual([20000, 23000]);
  });

  it("counts tools that run together as one step", () => {
    const t = aggregate(turn({ n: 1, agent: "a", start: 0, end: 12, prompt: 120000, tools: [read(1), search(1.05), reply(5)] }));
    expect(t.turns[0].modelCalls).toBe(3);
    expect(t.turns[0].contextPerCall).toBe(40000);
  });

  it("says nothing about context when the turn reported no prompt tokens", () => {
    const t = aggregate(turn({ n: 1, agent: "a", start: 0, end: 5, prompt: 0, tools: [reply(2)] }));
    expect(t.turns[0].contextPerCall).toBeUndefined();
  });
});

describe("anomalies judged on the context of one call", () => {
  const turnOf = (turnIndex: number, agent: string, promptTokens: number, modelCalls: number) => ({
    turnIndex,
    traceId: `tr-${turnIndex}`,
    agentName: agent,
    modelName: "sonnet",
    durationMs: 8000,
    promptTokens,
    completionTokens: 300,
    reasoningTokens: 0,
    totalTokens: promptTokens + 300,
    modelCalls,
    contextPerCall: Math.round(promptTokens / modelCalls),
    statusCode: "OK",
    statusMessage: null,
    promptPreview: "",
    responsePreview: "",
    tools: [],
    spans: [],
  });
  const of = (...turns: ReturnType<typeof turnOf>[]) => new ThreadTelemetry({ threadId: "th", turns });
  const types = (t: ThreadTelemetry) => new AnomalyDetector().analyze(t).map((a) => a.type);

  it("does not call 170k tokens summed over three calls a bloated context", () => {
    expect(types(of(turnOf(1, "paul", 170000, 3)))).not.toContain("TOKEN_BLOAT");
  });

  it("still calls a single 200k-token context bloated", () => {
    const bloat = new AnomalyDetector().analyze(of(turnOf(1, "paul", 200000, 1))).find((a) => a.type === "TOKEN_BLOAT");
    expect(bloat?.message).toContain("200,000");
  });

  it("does not read a turn with more calls than the last one as token inflation", () => {
    // 2 calls of ~23k, then 3 calls of ~38k: the sums differ 2.5x, the contexts 1.7x.
    expect(types(of(turnOf(1, "paul", 45536, 2), turnOf(2, "paul", 114606, 3)))).not.toContain("TOKEN_INFLATION");
  });

  it("flags an agent whose context per call keeps growing round after round", () => {
    // Paul in a thread session: ~23k, ~40k, ~57k, ~72k per call (what a repeated static prompt block does).
    const t = of(turnOf(1, "paul", 69177, 3), turnOf(2, "paul", 120412, 3), turnOf(3, "paul", 170112, 3), turnOf(4, "paul", 144581, 2));
    const growth = new AnomalyDetector().analyze(t).filter((a) => a.type === "CONTEXT_GROWTH");
    expect(growth).toHaveLength(1);
    expect(growth[0].turnIndex).toBe(4);
    // Growth to ~72k is worth saying but is not a failure: only a context that has become large is a WARNING.
    expect(growth[0].severity).toBe("INFO");
    expect(growth[0].details).toMatchObject({ agent: "paul", firstTurn: 1, lastTurn: 4, firstContext: 23059, lastContext: 72291 });
    expect(growth[0].message).toMatch(/23,059.*72,291/);
  });

  describe("what the growth is made of", () => {
    // Per round the spans show: the turn's completion tokens, its tool results (bytes / ~3.5 per token) and the next
    // message (its envelope). What grows beyond that is sent again with every prompt.
    const withParts = (turn: ReturnType<typeof turnOf>, o: { toolBytes?: number; inputTokens?: number; completion?: number }) => ({
      ...turn,
      completionTokens: o.completion ?? 300,
      inputTextTokens: o.inputTokens ?? 0,
      tools: o.toolBytes ? [{ name: "knowledge_search", statusCode: "OK", durationMs: 600, error: null, inputSummary: "", outputBytes: o.toolBytes, spanId: "s" }] : [],
    });

    it("says what is re-sent when the spans explain only a small part of each round's growth", () => {
      // Paul in thread A: +16k a round, while his replies, tool results and the new messages are about 1.5k.
      const parts = { toolBytes: 1700, inputTokens: 300, completion: 720 };
      const t = of(
        withParts(turnOf(1, "paul", 69177, 3), parts),
        withParts(turnOf(2, "paul", 120412, 3), parts),
        withParts(turnOf(3, "paul", 170112, 3), parts),
        withParts(turnOf(4, "paul", 144581, 2), parts),
      );
      const growth = new AnomalyDetector().analyze(t).find((a) => a.type === "CONTEXT_GROWTH")!;
      expect(growth.details?.explainedPerRound).toBeGreaterThan(1000);
      expect(growth.details?.explainedPerRound).toBeLessThan(2500);
      expect(growth.details?.unexplainedPerRound).toBeGreaterThan(13000);
      expect(growth.message).toMatch(/re-sent with every prompt/);
      expect(growth.message).toMatch(/visible in the spans/);
    });

    it("does not claim anything is re-sent when tool results account for the growth", () => {
      // 60 KB of tool output a round is ~17k tokens: the conversation itself is growing.
      const parts = { toolBytes: 60000, inputTokens: 300 };
      const t = of(
        withParts(turnOf(1, "paul", 69000, 3), parts),
        withParts(turnOf(2, "paul", 120000, 3), parts),
        withParts(turnOf(3, "paul", 170000, 3), parts),
      );
      const growth = new AnomalyDetector().analyze(t).find((a) => a.type === "CONTEXT_GROWTH")!;
      expect(growth.details?.unexplainedPerRound).toBeLessThan(3000);
      expect(growth.message).not.toMatch(/re-sent/);
      expect(growth.message).toMatch(/replies, tool results and new messages account for/i);
    });
  });

  it("raises growth to a WARNING once the context per call is large", () => {
    const t = of(turnOf(1, "paul", 69000, 3), turnOf(2, "paul", 160000, 3), turnOf(3, "paul", 280000, 3), turnOf(4, "paul", 330000, 3));
    const growth = new AnomalyDetector().analyze(t).find((a) => a.type === "CONTEXT_GROWTH");
    expect(growth?.severity).toBe("WARNING");
  });

  it("a thread whose only finding is context growth is not a failing thread", () => {
    const t = of(turnOf(1, "paul", 69177, 3), turnOf(2, "paul", 120412, 3), turnOf(3, "paul", 170112, 3), turnOf(4, "paul", 144581, 2));
    t.anomalies = new AnomalyDetector().analyze(t);
    const failing = new ThreadQueryEngine().filter(t, { failuresOnly: true });
    expect(failing.turns).toEqual([]);
  });

  it("does not flag two turns, a flat context, or two agents each with little growth", () => {
    expect(types(of(turnOf(1, "paul", 69000, 3), turnOf(2, "paul", 120000, 3)))).not.toContain("CONTEXT_GROWTH");
    expect(types(of(turnOf(1, "kent", 69000, 3), turnOf(2, "kent", 70000, 3), turnOf(3, "kent", 71000, 3)))).not.toContain("CONTEXT_GROWTH");
    expect(types(of(turnOf(1, "paul", 69000, 3), turnOf(2, "kent", 69000, 3), turnOf(3, "paul", 80000, 3), turnOf(4, "kent", 80000, 3)))).not.toContain(
      "CONTEXT_GROWTH",
    );
  });
});

describe("how the context of a call is shown", () => {
  const thread = aggregate([
    ...turn({ n: 1, agent: "paul", start: 0, end: 12, prompt: 69177, tools: [search(2), reply(8)] }),
    ...turn({ n: 2, agent: "paul", start: 20, end: 30, prompt: 144581, tools: [reply(24)], replyTo: ROOT }),
  ]);

  it("full JSON carries model_calls and context_per_call for every turn", () => {
    const turns = thread.toJSON().turns;
    expect(turns.map((t) => [t.model_calls, t.context_per_call])).toEqual([
      [3, 23059],
      [2, 72291],
    ]);
  });

  it("compact JSON adds calls and ctx only to a turn that made more than one call", () => {
    const compact = JSON.parse(new JsonRenderer().render(thread, { compact: true, flat: true }));
    expect(compact.turns[0]).toMatchObject({ calls: 3, ctx: 23059 });
    const solo = aggregate(turn({ n: 1, agent: "a", start: 0, end: 5, prompt: 20000, tools: [] }));
    const soloCompact = JSON.parse(new JsonRenderer().render(solo, { compact: true, flat: true }));
    expect(soloCompact.turns[0].calls).toBeUndefined();
    expect(soloCompact.turns[0].ctx).toBeUndefined();
  });

  it("the terminal report says the context is an estimate", () => {
    const out = new TerminalRenderer(false).render(thread);
    expect(out).toContain("Context  : ~23,059 per call × ~3 calls");
  });
});

// ── Per-call LLM spans (P1): exact call count, peak context, and per-call series ────────────────────────────────────────

interface PerCallSpec {
  at: number;
  dur: number;
  prompt: number;
  cacheRead?: number;
  cacheWrite?: number;
  completion: number;
  reasoning?: number;
  model?: string;
  indexAttr?: [string, number];
}

function perCallTurn(o: {
  n: number;
  agent: string;
  start: number;
  end: number;
  calls: PerCallSpec[];
  tools: Tool[];
  replyTo?: string;
  rootSummaryPrompt?: number;
  rootModel?: string;
}): SpanNode[] {
  const trace = `pc${o.n}`;
  const model = o.calls[0]?.model ?? "gemini-4-hydrogen-medium";
  return [
    new SpanNode({
      span_id: `${trace}-root`,
      trace_id: trace,
      parent_id: null,
      name: "agent_turn",
      span_kind: "AGENT",
      start_time: at(o.start),
      end_time: at(o.end),
      status_code: "OK",
      attributes: {
        "session.id": ROOT,
        "agent.id": o.agent,
        "nostr.event_id": o.n === 1 ? ROOT : id(o.n),
        "nostr.thread_root_id": ROOT,
        ...(o.replyTo ? { "nostr.reply_to_id": o.replyTo } : {}),
        ...(o.rootSummaryPrompt !== undefined ? { "llm.token_count.prompt": o.rootSummaryPrompt } : {}),
        ...(o.rootModel ? { "llm.model_name": o.rootModel } : {}),
      },
    }),
    ...o.calls.map((c, i) => {
      const m = c.model ?? model;
      return new SpanNode({
        span_id: `${trace}-llm${i}`,
        trace_id: trace,
        parent_id: `${trace}-root`,
        name: `llm:${m}`,
        span_kind: "LLM",
        start_time: at(c.at),
        end_time: at(c.at + c.dur),
        status_code: "OK",
        attributes: {
          "llm.model_name": m,
          "llm.token_count.prompt": c.prompt,
          "llm.token_count.completion": c.completion,
          "llm.token_count.total": c.prompt + c.completion,
          ...(c.cacheRead !== undefined ? { "llm.token_count.prompt_details.cache_read": c.cacheRead } : {}),
          ...(c.cacheWrite !== undefined ? { "llm.token_count.prompt_details.cache_write": c.cacheWrite } : {}),
          ...(c.reasoning !== undefined ? { "llm.token_count.completion_details.reasoning": c.reasoning } : {}),
          ...(c.indexAttr ? { [c.indexAttr[0]]: c.indexAttr[1] } : {}),
        },
      });
    }),
    ...o.tools.map(
      (tool, i) =>
        new SpanNode({
          span_id: `${trace}-tool${i}`,
          trace_id: trace,
          parent_id: `${trace}-root`,
          name: `tool:${tool.name}`,
          span_kind: "TOOL",
          start_time: at(tool.from),
          end_time: at(tool.to),
          status_code: "OK",
          attributes: { "tool.name": tool.name },
        }),
    ),
  ];
}

describe("real per-call LLM spans override the tool-window heuristic", () => {
  // Real per-call numbers from a live 8-call session whose 11 tools did not overlap cleanly (heuristic miscounted 12 calls).
  const eightCallSession = () =>
    perCallTurn({
      n: 1,
      agent: "canary",
      start: 0,
      end: 33.2,
      calls: [
        { at: 0, dur: 4.863, prompt: 19680, cacheRead: 0, completion: 733, reasoning: 398, indexAttr: ["agy.llm_call.index", 1] },
        { at: 5.6, dur: 2.487, prompt: 22004, cacheRead: 19681, completion: 181, reasoning: 57, indexAttr: ["agy.llm_call.index", 2] },
        { at: 10.2, dur: 2.889, prompt: 22410, cacheRead: 19955, completion: 228, reasoning: 121, indexAttr: ["agy.llm_call.index", 3] },
        { at: 13.1, dur: 2.69, prompt: 26676, cacheRead: 22408, completion: 208, reasoning: 99, indexAttr: ["agy.llm_call.index", 4] },
        { at: 15.8, dur: 2.458, prompt: 29670, cacheRead: 26674, completion: 298, reasoning: 199, indexAttr: ["agy.llm_call.index", 5] },
        { at: 18.3, dur: 2.671, prompt: 30108, cacheRead: 27621, completion: 173, reasoning: 64, indexAttr: ["agy.llm_call.index", 6] },
        { at: 21.0, dur: 5.105, prompt: 32208, cacheRead: 30106, completion: 604, reasoning: 289, indexAttr: ["agy.llm_call.index", 7] },
        { at: 27.4, dur: 2.983, prompt: 32970, cacheRead: 30159, completion: 308, reasoning: 76, indexAttr: ["agy.llm_call.index", 8] },
      ],
      tools: [
        { name: "run_command", from: 4.87, to: 5.605 },
        { name: "view_file", from: 5.61, to: 5.635 },
        { name: "view_file", from: 5.64, to: 5.64 },
        { name: "view_file", from: 5.65, to: 5.651 },
        { name: "mcp__knowledge__knowledge_search", from: 8.1, to: 10.226 },
        { name: "mcp__meeting-gate__meeting_screen_show", from: 10.23, to: 10.23 },
        { name: "view_file", from: 13.09, to: 13.09 },
        { name: "view_file", from: 15.79, to: 15.79 },
        { name: "mcp__knowledge__knowledge_read", from: 18.26, to: 18.285 },
        { name: "view_file", from: 20.98, to: 20.981 },
        { name: "run_command", from: 26.11, to: 27.401 },
      ],
    });

  it("derives exact call count, peak context, and per-call prompt series from the LLM spans", () => {
    const t = aggregate(eightCallSession());
    const turn1 = t.turns[0];
    expect(turn1.modelCalls).toBe(8);
    expect(turn1.modelCallsSource).toBe("spans");
    expect(turn1.contextPerCall).toBe(32970);
    expect(turn1.callPromptTokens).toEqual([19680, 22004, 22410, 26676, 29670, 30108, 32208, 32970]);
    expect(turn1.promptTokens).toBe(215726);
    expect(turn1.cacheReadTokens).toBe(176604);
    expect(turn1.completionTokens).toBe(2733);
    expect(turn1.reasoningTokens).toBe(1303);
    expect(turn1.totalTokens).toBe(218459);
  });

  it("exposes call_prompt_tokens and model_calls_source in full JSON, exact calls/ctx in compact JSON, and exact range in terminal", () => {
    const t = aggregate(eightCallSession());
    const full = t.toJSON().turns[0];
    expect(full.model_calls).toBe(8);
    expect(full.context_per_call).toBe(32970);
    expect(full.model_calls_source).toBe("spans");
    expect(full.call_prompt_tokens).toEqual([19680, 22004, 22410, 26676, 29670, 30108, 32208, 32970]);

    const compact = JSON.parse(new JsonRenderer().render(t, { compact: true, flat: true }));
    expect(compact.turns[0]).toMatchObject({ calls: 8, ctx: 32970 });

    const out = new TerminalRenderer(false).render(t);
    expect(out).toContain("Context  : 19,680 → 32,970 across 8 calls");
    expect(out).not.toContain("~17,977");
  });

  it("notes peak separately in terminal when a mid-turn call exceeded the last call", () => {
    const t = aggregate(
      perCallTurn({
        n: 1,
        agent: "canary",
        start: 0,
        end: 10,
        calls: [
          { at: 0, dur: 1, prompt: 20000, completion: 100 },
          { at: 2, dur: 1, prompt: 50000, completion: 100 },
          { at: 4, dur: 1, prompt: 30000, completion: 100 },
        ],
        tools: [],
      }),
    );
    expect(t.turns[0].contextPerCall).toBe(50000);
    expect(new TerminalRenderer(false).render(t)).toContain("Context  : 20,000 → 30,000 (peak 50,000) across 3 calls");
  });

  it("treats a single LLM span that ran before a tool (or carries an iteration index) as 1 real call, not a summary", () => {
    const cancelled = aggregate(
      perCallTurn({
        n: 1,
        agent: "canary",
        start: 0,
        end: 6,
        calls: [{ at: 0, dur: 2, prompt: 24000, completion: 200 }],
        tools: [{ name: "run_command", from: 2.1, to: 5.5 }],
      }),
    );
    expect(cancelled.turns[0].modelCalls).toBe(1);
    expect(cancelled.turns[0].modelCallsSource).toBe("spans");
    expect(cancelled.turns[0].contextPerCall).toBe(24000);
    expect(new TerminalRenderer(false).render(cancelled)).toContain("Context  : 24,000 (1 call)");

    const indexed = aggregate(
      perCallTurn({
        n: 2,
        agent: "canary",
        start: 0,
        end: 6,
        calls: [{ at: 0, dur: 6, prompt: 24000, completion: 200, indexAttr: ["llm.iteration", 1] }],
        tools: [{ name: "run_command", from: 2, to: 3 }],
      }),
    );
    expect(indexed.turns[0].modelCalls).toBe(1);
    expect(indexed.turns[0].modelCallsSource).toBe("spans");
  });

  it("does not double-count root-span summary tokens when child LLM spans are present", () => {
    const t = aggregate(
      perCallTurn({
        n: 1,
        agent: "gemini-twin",
        start: 0,
        end: 12,
        rootSummaryPrompt: 67943,
        rootModel: "gemini-3.8-flash",
        calls: [
          { at: 0, dur: 2, prompt: 22474, completion: 93, model: "gemini-3.8-flash" },
          { at: 4, dur: 2, prompt: 22597, cacheRead: 20423, completion: 193, model: "gemini-3.8-flash" },
          { at: 8, dur: 2, prompt: 22872, cacheRead: 20553, completion: 11, model: "gemini-3.8-flash" },
        ],
        tools: [
          { name: "agent_info", from: 2.1, to: 2.2 },
          { name: "reply", from: 6.1, to: 7.4 },
        ],
      }),
    );
    expect(t.turns[0].promptTokens).toBe(67943);
    expect(t.turns[0].modelCalls).toBe(3);
    expect(t.turns[0].contextPerCall).toBe(22872);
  });

  it("catches TOKEN_BLOAT on peak call prompt even when the turn average is under the threshold", () => {
    const t = aggregate(
      perCallTurn({
        n: 1,
        agent: "canary",
        start: 0,
        end: 20,
        calls: [
          { at: 0, dur: 2, prompt: 30000, completion: 100 },
          { at: 5, dur: 2, prompt: 95000, completion: 100 },
          { at: 10, dur: 2, prompt: 160000, completion: 100 },
        ],
        tools: [search(3), reply(8)],
      }),
    );
    const bloat = new AnomalyDetector().analyze(t).find((a) => a.type === "TOKEN_BLOAT");
    expect(bloat).toBeDefined();
    expect(bloat?.message).toContain("peak 160,000 tokens in one model call");
    expect(bloat?.message).not.toContain("~");
    expect(bloat?.details).toMatchObject({ modelCalls: 3, contextPerCall: 160000 });
  });

  it("uses exact peak context in CONTEXT_GROWTH and diff without estimate tildes when measured from spans", () => {
    const t = aggregate([
      ...perCallTurn({
        n: 1,
        agent: "canary",
        start: 0,
        end: 10,
        calls: [
          { at: 0, dur: 1, prompt: 20000, completion: 100 },
          { at: 3, dur: 1, prompt: 25000, completion: 100 },
        ],
        tools: [reply(1.5)],
      }),
      ...perCallTurn({
        n: 2,
        agent: "canary",
        start: 20,
        end: 30,
        replyTo: ROOT,
        calls: [
          { at: 20, dur: 1, prompt: 40000, completion: 100 },
          { at: 23, dur: 1, prompt: 48000, completion: 100 },
        ],
        tools: [reply(21.5)],
      }),
      ...perCallTurn({
        n: 3,
        agent: "canary",
        start: 40,
        end: 50,
        replyTo: id(2),
        calls: [
          { at: 40, dur: 1, prompt: 60000, completion: 100 },
          { at: 43, dur: 1, prompt: 70000, completion: 100 },
        ],
        tools: [reply(41.5)],
      }),
    ]);

    const growth = new AnomalyDetector().analyze(t).find((a) => a.type === "CONTEXT_GROWTH");
    expect(growth).toBeDefined();
    expect(growth?.details).toMatchObject({ firstContext: 25000, lastContext: 70000 });
    expect(growth?.message).toContain("grew from 25,000 (Turn 1) to 70,000 (Turn 3)");

    const diffResult = new TraceDiffer().diff(t.turns[0], t.turns[2]);
    expect(diffResult.diff.context_per_call).toEqual({ a: 25000, b: 70000, delta_tokens: 45000, pct_change: 180, measured: true });
    expect(diffResult.diff.model_calls).toEqual({ a: 2, b: 2, delta_count: 0 });
    expect(TraceDiffer.renderTerminal(diffResult, false)).toContain("peak per model call)");
  });
});
