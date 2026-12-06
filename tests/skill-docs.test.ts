import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect } from "vitest";
import { findPackageRoot } from "../src/cli.js";

describe("buzz-trace SKILL.md", () => {
  const root = findPackageRoot();
  const skillPath = path.join(root, "skills", "buzz-trace", "SKILL.md");

  it("should exist in skills/buzz-trace/SKILL.md", () => {
    expect(fs.existsSync(skillPath)).toBe(true);
  });

  it("should have valid Agent Skills YAML frontmatter", () => {
    const content = fs.readFileSync(skillPath, "utf-8");
    const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---/);
    expect(frontmatterMatch).not.toBeNull();

    const fm = frontmatterMatch![1];
    const nameMatch = fm.match(/name:\s*([^\n]+)/);
    const descMatch = fm.match(/description:\s*([^\n]+)/);

    expect(nameMatch).not.toBeNull();
    expect(descMatch).not.toBeNull();

    const name = nameMatch![1].trim();
    const description = descMatch![1].trim();

    // Spec: name uses only lowercase letters, digits, and hyphens
    expect(name).toBe("buzz-trace");
    expect(name).toMatch(/^[a-z0-9-]+$/);

    // Spec: description starts with "Use when..."
    expect(description).toMatch(/^Use when\b/);

    // Spec: description max 1024 characters
    expect(description.length).toBeLessThanOrEqual(1024);
  });

  it("should include core principles, quick reference, recipes, and traps", () => {
    const content = fs.readFileSync(skillPath, "utf-8");
    expect(content).toContain("## Core Principles");
    expect(content).toContain("## Quick Reference");
    expect(content).toContain("## Recipes for AI Agents");
    expect(content).toContain("## Rationalization Table & Traps");
    expect(content).toContain("--compact --json");
    expect(content).toContain("buzz-trace install-skill");
  });

  it("describes the contract names and the honest edges, and no longer a source other than Phoenix's server", () => {
    const content = fs.readFileSync(skillPath, "utf8");
    for (const name of ["nostr.posted_event_id", "event_id <hex>", "`steer`", "candidates", "ambiguous", "steered messages are not recorded"]) {
      expect(content, name).toContain(name);
    }
    expect(content).not.toMatch(/--messages|--db|sqlite|phoenix\.db/i);
  });
});

describe("what the docs and the code say about sources", () => {
  const root = findPackageRoot();
  const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

  it("README says the same contract names as src/contract.ts, and mentions no removed source", () => {
    const readme = read("README.md");
    const contract = read("src/contract.ts");
    for (const name of ["nostr.posted_event_id", "steer.priority", "nostr.sender_name"]) {
      expect(contract).toContain(name);
      expect(readme).toContain(name);
    }
    expect(readme).not.toMatch(/--messages|--db|sqlite|phoenix\.db|PHOENIX_DB_PATH/i);
  });

  it("README and SKILL.md say how an old trace is completed with span annotations, and that buzz-trace only reads them", () => {
    for (const file of ["README.md", "skills/buzz-trace/SKILL.md"]) {
      const text = read(file);
      for (const part of ["POST /v1/span_annotations", "nostr.posted_event_id", "annotator_kind", '"CODE"', "result", "label", "identifier", "span annotation", "never writes"]) {
        expect(text, `${file} mentions ${part}`).toContain(part);
      }
    }
  });

  it("the CHANGELOG describes, under 0.4.2, the reading of span annotations", () => {
    const changelog = read("CHANGELOG.md");
    const start = changelog.indexOf("## [0.4.2]");
    expect(start).toBeGreaterThan(-1);
    expect(changelog.slice(start, changelog.indexOf("## [", start + 5))).toContain("span annotation");
  });

  it("README, SKILL.md, and CHANGELOG document the 0.6.0 calls command, canonical token definitions, and Phoenix cost fallback", () => {
    const readme = read("README.md");
    const skill = read("skills/buzz-trace/SKILL.md");
    const changelog = read("CHANGELOG.md");
    for (const part of ["buzz-trace calls", "fresh_input", "cache_read", "cache_write", "reasoning", "model_calls_source", "cost_source", "GET /graphql"]) {
      expect(readme, `README mentions ${part}`).toContain(part);
    }
    for (const part of ["buzz-trace calls", "model_calls_source", "call_prompt_tokens", "cost_source", "GET /graphql", "fresh_input", "cache_write"]) {
      expect(skill, `SKILL.md mentions ${part}`).toContain(part);
    }
    const start = changelog.indexOf("## [0.6.0]");
    expect(start).toBeGreaterThan(-1);
    const entry = changelog.slice(start, changelog.indexOf("## [", start + 5));
    expect(entry).toContain("buzz-trace calls");
    expect(entry).toContain("costSummary");
  });

  it("no source file reads a database or a relay: Phoenix's server is the only source", () => {
    const walk = (dir: string): string[] =>
      fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    for (const file of walk("src").filter((f) => f.endsWith(".ts"))) {
      const code = read(file);
      expect(code, file).not.toMatch(/node:sqlite|DatabaseSync|better-sqlite|WebSocket|nostr-tools|buzz messages thread/);
    }
  });

  it("the package declares no dependency on a database driver or a Nostr client", () => {
    const pkg = JSON.parse(read("package.json")) as { dependencies?: Record<string, string> };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual(["gpt-tokenizer"]);
  });

  it("README, SKILL.md, and CHANGELOG (under ## [0.7.0]) document buzz-trace self-update, --no-update, and BUZZ_TRACE_AUTO_UPDATE", () => {
    const readme = read("README.md");
    const skill = read("skills/buzz-trace/SKILL.md");
    const changelog = read("CHANGELOG.md");

    for (const part of ["buzz-trace self-update", "--no-update", "BUZZ_TRACE_AUTO_UPDATE"]) {
      expect(readme, `README mentions ${part}`).toContain(part);
      expect(skill, `SKILL.md mentions ${part}`).toContain(part);
    }

    const start = changelog.indexOf("## [0.7.0]");
    expect(start).toBeGreaterThan(-1);
    const nextSection = changelog.indexOf("## [", start + 5);
    const entry = nextSection === -1 ? changelog.slice(start) : changelog.slice(start, nextSection);
    for (const part of ["buzz-trace self-update", "--no-update", "BUZZ_TRACE_AUTO_UPDATE"]) {
      expect(entry, `CHANGELOG [0.7.0] mentions ${part}`).toContain(part);
    }
  });

  it("README, SKILL.md, and CHANGELOG (under ## [0.8.0]) document automatic global skill sync and BUZZ_TRACE_AUTO_SKILL_SYNC", () => {
    const readme = read("README.md");
    const skill = read("skills/buzz-trace/SKILL.md");
    const changelog = read("CHANGELOG.md");

    for (const part of [
      "BUZZ_TRACE_AUTO_SKILL_SYNC",
      "BUZZ_TRACE_SKILL_SYNC_DEBUG",
      "BUZZ_TRACE_SKILL_EXTRA_DIRS",
    ]) {
      expect(readme, `README mentions ${part}`).toContain(part);
      expect(skill, `SKILL.md mentions ${part}`).toContain(part);
    }
    expect(readme).toMatch(/automatically\s+detects\s+and\s+synchronizes/i);
    expect(skill).toMatch(/automatically\s+detect\s+and\s+synchronize/i);

    const start = changelog.indexOf("## [0.8.0]");
    expect(start).toBeGreaterThan(-1);
    const nextSection = changelog.indexOf("## [", start + 5);
    const entry = nextSection === -1 ? changelog.slice(start) : changelog.slice(start, nextSection);
    for (const part of [
      "Automatic global AI skill synchronization",
      "BUZZ_TRACE_AUTO_SKILL_SYNC",
      "BUZZ_TRACE_SKILL_SYNC_DEBUG",
      "BUZZ_TRACE_SKILL_EXTRA_DIRS",
      "postinstall",
      "self-update",
    ]) {
      expect(entry, `CHANGELOG [0.8.0] mentions ${part}`).toContain(part);
    }
  });
});
