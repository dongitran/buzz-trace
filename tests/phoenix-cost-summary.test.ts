/**
 * P4: Phoenix GraphQL `costSummary` fallback when spans carry no `llm.cost.total`.
 * Uses read-only `GET /graphql` with the same credentials as the REST endpoints; never writes, never asks when
 * every turn already carries a span cost, and treats unpriced `$0` responses as unknown rather than `$0.0000`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { SpanNode } from "../src/models.js";
import { FakePhoenix, restFromNode } from "./helpers/fake-phoenix.js";
import { at, hex } from "./helpers/phoenix-thread.js";

const ROOT = hex("cost-root");
const SECOND = hex("cost-second");
const API_KEY = "test-phoenix-key-0001";

function turnSpansNoCost(o: {
  trace: string;
  event: string;
  replyTo?: string;
  start: number;
  end: number;
  spanCost?: number;
  calls: Array<{ spanId: string; prompt: number; completion: number; cacheRead?: number }>;
}): SpanNode[] {
  const rootId = `${o.trace}-root`;
  return [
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
        "agent.id": "canary",
        "nostr.event_id": o.event,
        "nostr.thread_root_id": ROOT,
        ...(o.replyTo ? { "nostr.reply_to_id": o.replyTo } : {}),
        ...(o.spanCost !== undefined ? { "llm.cost.total": o.spanCost } : {}),
      },
    }),
    ...o.calls.map(
      (c, i) =>
        new SpanNode({
          span_id: c.spanId,
          trace_id: o.trace,
          parent_id: rootId,
          name: "llm:gemini-4-hydrogen-medium",
          span_kind: "LLM",
          start_time: at(o.start + i * 2),
          end_time: at(o.start + i * 2 + 1),
          status_code: "OK",
          attributes: {
            "session.id": ROOT,
            "llm.model_name": "gemini-4-hydrogen-medium",
            "llm.iteration": i + 1,
            "llm.token_count.prompt": c.prompt,
            "llm.token_count.completion": c.completion,
            "llm.token_count.total": c.prompt + c.completion,
            ...(c.cacheRead !== undefined ? { "llm.token_count.prompt_details.cache_read": c.cacheRead } : {}),
          },
        }),
    ),
  ];
}

let fake: FakePhoenix;
let out: string[];
let err: string[];

beforeEach(() => {
  fake = new FakePhoenix().install();
  fake.projects = [{ id: "UHJvamVjdDo5", name: "agent-infra" }];
  fake.sessions.push({ session_id: ROOT, project: "agent-infra", start_time: "2026-12-05T03:52:47+00:00" });
  vi.stubEnv("PHOENIX_URL", "http://phoenix.test:6006");
  out = [];
  err = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Phoenix GraphQL costSummary fallback", () => {
  it("reads per-turn and per-span costs over GET /graphql with the existing API key when llm.cost.total is absent", async () => {
    fake.requireAuth = true;
    fake.apiKeys.add(API_KEY);
    vi.stubEnv("PHOENIX_API_KEY", API_KEY);

    const spans = turnSpansNoCost({
      trace: "tr-agy",
      event: ROOT,
      start: 0,
      end: 10,
      calls: [
        { spanId: "sp-1", prompt: 19680, completion: 733, cacheRead: 0 },
        { spanId: "sp-2", prompt: 22004, completion: 181, cacheRead: 19681 },
      ],
    });
    fake.spans.push(...spans.map((s) => restFromNode(s, "agent-infra")));
    fake.sessionCosts.set(ROOT, {
      sessionCost: 0.043805925,
      traceCosts: { "tr-agy": 0.043805925 },
      spanCosts: { "sp-1": 0.0350175, "sp-2": 0.008788425 },
    });

    expect(await main(["inspect", ROOT, "--json"])).toBe(0);
    const json = JSON.parse(out[0]);
    expect(json.total_cost_usd).toBeCloseTo(0.043805925, 7);
    expect(json.cost_source).toBe("phoenix");
    expect(json.turns[0].cost_usd).toBeCloseTo(0.043805925, 7);
    expect(json.turns[0].cost_source).toBe("phoenix");

    // Every request is GET with no body, reusing the session global id without a duplicate /v1/sessions request.
    expect(fake.calls.every((c) => c.method === "GET")).toBe(true);
    expect(fake.calls.every((c) => c.body === undefined)).toBe(true);
    expect(fake.calls.every((c) => c.headers.authorization === `Bearer ${API_KEY}`)).toBe(true);
    expect(fake.count("GET", "/graphql")).toBe(1);
    expect(fake.count("GET", `/v1/sessions/${ROOT}`)).toBe(1);
  });

  it("shows Phoenix provenance in terminal, Markdown, and compact JSON", async () => {
    const spans = turnSpansNoCost({
      trace: "tr-agy",
      event: ROOT,
      start: 0,
      end: 10,
      calls: [{ spanId: "sp-1", prompt: 19680, completion: 733 }],
    });
    fake.spans.push(...spans.map((s) => restFromNode(s, "agent-infra")));
    fake.sessionCosts.set(ROOT, { sessionCost: 0.0924258, traceCosts: { "tr-agy": 0.0924258 }, spanCosts: { "sp-1": 0.0924258 } });

    await main(["inspect", ROOT, "--no-color"]);
    expect(out.join("\n")).toContain("Total Cost  : $0.0924 (Phoenix)");

    out.length = 0;
    await main(["inspect", ROOT, "--markdown"]);
    expect(out.join("\n")).toContain("| **Total Cost** | `$0.0924` (Phoenix) |");

    out.length = 0;
    await main(["query", ROOT, "--compact", "--json", "--flat"]);
    expect(JSON.parse(out[0])).toMatchObject({ cost_usd: 0.0924, cost_source: "phoenix" });
  });

  it("resolves the session global id when --project skips the initial /v1/sessions lookup", async () => {
    const spans = turnSpansNoCost({
      trace: "tr-agy",
      event: ROOT,
      start: 0,
      end: 10,
      calls: [{ spanId: "sp-1", prompt: 19680, completion: 733 }],
    });
    fake.spans.push(...spans.map((s) => restFromNode(s, "agent-infra")));
    fake.sessionCosts.set(ROOT, { sessionCost: 0.0924, traceCosts: { "tr-agy": 0.0924 } });

    expect(await main(["inspect", ROOT, "--project", "agent-infra", "--json"])).toBe(0);
    expect(JSON.parse(out[0]).total_cost_usd).toBeCloseTo(0.0924, 6);
    expect(fake.count("GET", `/v1/sessions/${ROOT}`)).toBe(1);
    expect(fake.count("GET", "/graphql")).toBe(1);
  });

  it("does not query /graphql when all turns already have llm.cost.total", async () => {
    const spans = turnSpansNoCost({
      trace: "tr-span-cost",
      event: ROOT,
      start: 0,
      end: 10,
      spanCost: 0.190097,
      calls: [{ spanId: "sp-1", prompt: 50000, completion: 200 }],
    });
    fake.spans.push(...spans.map((s) => restFromNode(s, "agent-infra")));

    expect(await main(["inspect", ROOT, "--json"])).toBe(0);
    const json = JSON.parse(out[0]);
    expect(json.total_cost_usd).toBeCloseTo(0.190097, 6);
    expect(json.cost_source).toBeUndefined();
    expect(fake.count("GET", "/graphql")).toBe(0);
  });

  it("combines span cost and Phoenix fallback honestly as 'mixed' across turns", async () => {
    const spans = [
      ...turnSpansNoCost({
        trace: "tr-1",
        event: ROOT,
        start: 0,
        end: 10,
        spanCost: 0.1,
        calls: [{ spanId: "sp-1", prompt: 20000, completion: 100 }],
      }),
      ...turnSpansNoCost({
        trace: "tr-2",
        event: SECOND,
        replyTo: ROOT,
        start: 15,
        end: 25,
        calls: [{ spanId: "sp-2", prompt: 20000, completion: 100 }],
      }),
    ];
    fake.spans.push(...spans.map((s) => restFromNode(s, "agent-infra")));
    fake.sessionCosts.set(ROOT, {
      sessionCost: 0.15,
      traceCosts: { "tr-1": 0.08, "tr-2": 0.05 },
    });

    expect(await main(["inspect", ROOT, "--json"])).toBe(0);
    const json = JSON.parse(out[0]);
    expect(json.turns[0].cost_usd).toBeCloseTo(0.1, 6);
    expect(json.turns[0].cost_source).toBeUndefined();
    expect(json.turns[1].cost_usd).toBeCloseTo(0.05, 6);
    expect(json.turns[1].cost_source).toBe("phoenix");
    expect(json.total_cost_usd).toBeCloseTo(0.15, 6);
    expect(json.cost_source).toBe("mixed");
  });

  it("treats Phoenix $0 cost for token-bearing turns (unpriced model) as null rather than $0.0000", async () => {
    const spans = turnSpansNoCost({
      trace: "tr-unpriced",
      event: ROOT,
      start: 0,
      end: 10,
      calls: [{ spanId: "sp-1", prompt: 40622, completion: 585 }],
    });
    fake.spans.push(...spans.map((s) => restFromNode(s, "agent-infra")));
    fake.sessionCosts.set(ROOT, { sessionCost: 0, traceCosts: { "tr-unpriced": 0 } });

    expect(await main(["inspect", ROOT, "--json"])).toBe(0);
    const json = JSON.parse(out[0]);
    expect(json.total_cost_usd).toBeNull();
    expect(json.turns[0].cost_usd).toBeNull();
    expect(json.cost_source).toBeUndefined();
  });

  it("degrades gracefully when /graphql is unavailable (404/405) or returns GraphQL errors", async () => {
    const spans = turnSpansNoCost({
      trace: "tr-agy",
      event: ROOT,
      start: 0,
      end: 10,
      calls: [{ spanId: "sp-1", prompt: 19680, completion: 733 }],
    });
    fake.spans.push(...spans.map((s) => restFromNode(s, "agent-infra")));

    fake.graphqlStatus = 404;
    expect(await main(["inspect", ROOT, "--json"])).toBe(0);
    expect(JSON.parse(out[0]).total_cost_usd).toBeNull();

    out.length = 0;
    fake.graphqlStatus = null;
    fake.graphqlErrors = [{ message: "Field costSummary does not exist" }];
    expect(await main(["inspect", ROOT, "--json"])).toBe(0);
    expect(JSON.parse(out[0]).total_cost_usd).toBeNull();
  });

  it("does not query /graphql for transcript, which does not show cost", async () => {
    const spans = turnSpansNoCost({
      trace: "tr-agy",
      event: ROOT,
      start: 0,
      end: 10,
      calls: [{ spanId: "sp-1", prompt: 19680, completion: 733 }],
    });
    fake.spans.push(...spans.map((s) => restFromNode(s, "agent-infra")));
    fake.sessionCosts.set(ROOT, { sessionCost: 0.0924, traceCosts: { "tr-agy": 0.0924 } });

    expect(await main(["transcript", ROOT, "--json"])).toBe(0);
    expect(fake.count("GET", "/graphql")).toBe(0);
  });
});
