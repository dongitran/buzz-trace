/**
 * `buzz-trace calls`, end to end through the CLI and FakePhoenix: filtering (--turn, --last, --agent),
 * output modes (terminal, Markdown, JSON, compact, flat), Phoenix GraphQL cost fallback, and flag refusals.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { SpanNode } from "../src/models.js";
import { FakePhoenix, restFromNode } from "./helpers/fake-phoenix.js";
import { at, hex } from "./helpers/phoenix-thread.js";

const ROOT = hex("calls-cli-root");
const SECOND = hex("calls-cli-second");

function makeSessionSpans(): SpanNode[] {
  const mkTurn = (
    trace: string,
    agent: string,
    event: string,
    start: number,
    end: number,
    calls: Array<{ id: string; at: number; dur: number; prompt: number; cr: number; cw: number; comp: number; reas: number; asked?: string[] }>,
    replyTo?: string,
  ): SpanNode[] => {
    const rootId = `${trace}-root`;
    return [
      new SpanNode({
        span_id: rootId,
        trace_id: trace,
        parent_id: null,
        name: "agent_turn",
        span_kind: "AGENT",
        start_time: at(start),
        end_time: at(end),
        status_code: "OK",
        attributes: {
          "session.id": ROOT,
          "agent.id": agent,
          "nostr.event_id": event,
          "nostr.thread_root_id": ROOT,
          ...(replyTo ? { "nostr.reply_to_id": replyTo } : {}),
        },
      }),
      ...calls.map(
        (c, i) =>
          new SpanNode({
            span_id: c.id,
            trace_id: trace,
            parent_id: rootId,
            name: "llm:gemini-4-hydrogen-medium",
            span_kind: "LLM",
            start_time: at(c.at),
            end_time: at(c.at + c.dur),
            status_code: "OK",
            attributes: {
              "session.id": ROOT,
              "llm.model_name": "gemini-4-hydrogen-medium",
              "agy.llm_call.index": i + 1,
              "llm.token_count.prompt": c.prompt,
              "llm.token_count.prompt_details.cache_read": c.cr,
              "llm.token_count.prompt_details.cache_write": c.cw,
              "llm.token_count.completion": c.comp,
              "llm.token_count.completion_details.reasoning": c.reas,
              "llm.token_count.total": c.prompt + c.comp,
              ...Object.fromEntries(
                (c.asked ?? []).flatMap((name, k) => [
                  [`llm.output_messages.0.message.tool_calls.${k}.tool_call.id`, `${c.id}_tc_${k}`],
                  [`llm.output_messages.0.message.tool_calls.${k}.tool_call.function.name`, name],
                ]),
              ),
            },
          }),
      ),
    ];
  };

  return [
    ...mkTurn("tr1", "alpha-agent", ROOT, 0, 10, [
      { id: "sp-1-1", at: 0, dur: 3.2, prompt: 19601, cr: 0, cw: 0, comp: 237, reas: 165, asked: ["run_command"] },
      { id: "sp-1-2", at: 4, dur: 4.1, prompt: 19938, cr: 17552, cw: 0, comp: 605, reas: 400, asked: ["run_command"] },
    ]),
    ...mkTurn(
      "tr2",
      "beta-agent",
      SECOND,
      20,
      30,
      [{ id: "sp-2-1", at: 20, dur: 2.5, prompt: 20703, cr: 17889, cw: 0, comp: 129, reas: 26 }],
      ROOT,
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
  fake.spans.push(...makeSessionSpans().map((s) => restFromNode(s, "agent-infra")));
  fake.sessionCosts.set(ROOT, {
    sessionCost: 0.047142075,
    traceCosts: { tr1: 0.036, tr2: 0.011142075 },
    spanCosts: { "sp-1-1": 0.025, "sp-1-2": 0.011, "sp-2-1": 0.011142075 },
  });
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

const printed = () => out.join("\n");

describe("buzz-trace calls CLI", () => {
  it("renders every LLM call across turns with Phoenix GraphQL cost in terminal, Markdown, JSON, compact, and flat forms", async () => {
    expect(await main(["calls", ROOT, "--no-color"])).toBe(0);
    expect(printed()).toContain("BUZZ-TRACE · LLM Calls");
    expect(printed()).toContain("alpha-agent");
    expect(printed()).toContain("beta-agent");
    expect(printed()).toContain("60,242");
    expect(printed()).toContain("35,441");
    expect(printed()).toContain("$0.0471 (Phoenix)");

    out.length = 0;
    expect(await main(["calls", ROOT, "--markdown"])).toBe(0);
    expect(printed()).toContain("# Session LLM Calls:");
    expect(printed()).toContain("$0.0471");

    out.length = 0;
    expect(await main(["calls", ROOT, "--json"])).toBe(0);
    const full = JSON.parse(out[0]);
    expect(full).toMatchObject({ view: "calls", total_turns: 2, shown_turns: 2, cost_source: "phoenix" });
    expect(full.totals).toMatchObject({ calls: 3, prompt: 60242, cache_read: 35441, fresh_input: 24801, output: 971, reasoning: 591, total: 61213 });
    expect(full.turns[0].calls[0].cost_usd).toBeCloseTo(0.025, 6);

    out.length = 0;
    expect(await main(["calls", ROOT, "--compact", "--json", "--flat"])).toBe(0);
    expect(out[0]).not.toContain("\n");
    const compact = JSON.parse(out[0]);
    expect(compact.totals).toMatchObject({ calls: 3, in: 60242, cr: 35441, fresh: 24801, out: 971, reas: 591, cost_usd: 0.0471, cost_source: "phoenix" });
  });

  it("filters by --turn, --last, and --agent", async () => {
    expect(await main(["calls", ROOT, "--turn", "2", "--flat"])).toBe(0);
    expect(JSON.parse(out[0])).toMatchObject({ total_turns: 2, shown_turns: 1, turns: [{ turn: 2, agent: "beta-agent" }] });

    out.length = 0;
    expect(await main(["calls", ROOT, "--last", "1", "--flat"])).toBe(0);
    expect(JSON.parse(out[0]).turns.map((t: { turn: number }) => t.turn)).toEqual([2]);

    out.length = 0;
    expect(await main(["calls", ROOT, "--agent", "ALPHA", "--flat"])).toBe(0);
    expect(JSON.parse(out[0]).turns.map((t: { agent: string }) => t.agent)).toEqual(["alpha-agent"]);
  });

  it("refuses missing thread_id and inapplicable flags before contacting Phoenix", async () => {
    expect(await main(["calls"])).toBe(1);
    expect(err.join("\n")).toContain("'calls' requires a thread_id argument");

    err.length = 0;
    expect(await main(["calls", ROOT, "--turn", "abc"])).toBe(1);
    expect(err.join("\n")).toContain("--turn must be a positive whole number");

    err.length = 0;
    expect(await main(["calls", ROOT, "--last", "0"])).toBe(1);
    expect(err.join("\n")).toContain("--last must be a positive whole number");

    err.length = 0;
    expect(await main(["calls", ROOT, "--dialogue"])).toBe(1);
    expect(err.join("\n")).toContain("--dialogue");

    err.length = 0;
    expect(await main(["calls", ROOT, "--tool-input", "git"])).toBe(1);
    expect(err.join("\n")).toContain("--tool-input");

    err.length = 0;
    expect(await main(["calls", ROOT, "--tool", "Bash"])).toBe(1);
    expect(err.join("\n")).toContain("--tool");

    err.length = 0;
    expect(await main(["calls", ROOT, "--failures"])).toBe(1);
    expect(err.join("\n")).toContain("--failures");

    expect(fake.calls).toEqual([]);
  });

  it("reports NOT_FOUND cleanly when a thread is absent in the requested project", async () => {
    expect(await main(["calls", ROOT, "--project", "mobile", "--flat"])).toBe(0);
    const json = JSON.parse(out[0]);
    expect(json.status).toBe("NOT_FOUND");
    expect(json.turns).toEqual([]);
    expect(json.tried).toHaveLength(1);
  });

  it("lists calls in --help", async () => {
    expect(await main(["--help"])).toBe(0);
    expect(printed()).toContain("calls <thread_id>");
  });
});
