import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUNDLED_MODEL_MANIFEST, engineCatalogFrom } from "../model-manifest/bundled.ts";
import bundledJson from "../model-manifest/model-manifest.json" with { type: "json" };
import { ModelManifestStore, withCliVersionGate } from "../model-manifest/manifest.ts";
import type { ModelManifestData } from "../model-manifest/schema.ts";
import { raiseClaude56Output, withClaude56 } from "./claude-5-6.ts";

const upstream = () => structuredClone(bundledJson) as unknown as ModelManifestData;
const ids = (manifest: ModelManifestData) => manifest.engines.claude.models.map((model) => model.id);
const first = (manifest: ModelManifestData, family: string) => ids(manifest).find((id) => id.includes(family));

describe("Claude 5.6 in the model list", () => {
  it("is offered first in its family with a 1M window and a price", () => {
    expect(first(BUNDLED_MODEL_MANIFEST, "sonnet")).toBe("claude-sonnet-5-6");
    expect(first(BUNDLED_MODEL_MANIFEST, "opus")).toBe("claude-opus-5-6");
    const options = engineCatalogFrom(BUNDLED_MODEL_MANIFEST, "claude")!.options;
    expect(options.filter((option) => option.id.endsWith("-5-6")).map((option) => option.contextWindow)).toEqual([1_000_000, 1_000_000]);
    expect(BUNDLED_MODEL_MANIFEST.prices!["claude-sonnet-5-6"]!.outputPerMillion).toBe(10);
  });

  it("survives a newer download that does not list it", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-claude-56-"));
    try {
      const newer = { ...upstream(), updatedAt: "2026-12-09T07:00:00Z" };
      newer.engines.claude.default = "claude-sonnet-5-5";
      const options = { dataDir, env: {}, now: () => Date.parse("2026-12-22T00:00:00Z"), log: () => {} };
      const store = new ModelManifestStore({ ...options, fetch: async () => new Response(JSON.stringify(newer)) });
      const downloaded = await store.refresh({ force: true });
      expect(downloaded.updatedAt).toBe(newer.updatedAt);
      expect(first(downloaded, "sonnet")).toBe("claude-sonnet-5-6");
      expect(downloaded.engines.claude.default).toBe("claude-sonnet-5-6");
      expect(first(new ModelManifestStore(options).current(), "opus")).toBe("claude-opus-5-6");
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps upstream's own entry, once, and still offers it on the installed CLI", () => {
    const listed = upstream();
    listed.engines.claude.models.unshift({ id: "claude-sonnet-5-6", name: "Upstream 5.6", status: "current", minCliVersion: "9.9.9" });
    const result = withClaude56(listed);
    expect(ids(result).filter((id) => id === "claude-sonnet-5-6")).toHaveLength(1);
    expect(result.engines.claude.models[0]!.name).toBe("Upstream 5.6");
    const source = { current: () => result } as unknown as ModelManifestStore;
    const gated = withCliVersionGate(engineCatalogFrom(result, "claude")!, "claude", [2, 1, 325], source);
    expect(gated.options.find((option) => option.id === "claude-sonnet-5-6")!.needsCliUpdate).toBeUndefined();
  });

  it("raises the output limit for 5.6 only, and leaves a limit someone set", () => {
    const limit = (model: string | null, set?: string) => {
      const env: NodeJS.ProcessEnv = set ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: set } : {};
      raiseClaude56Output(env, model);
      return env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
    };
    expect(["claude-sonnet-5-6", "claude-opus-5-6", "claude-opus-5-6[1m]"].map((model) => limit(model))).toEqual(["128000", "128000", "128000"]);
    expect([limit("claude-sonnet-5-5"), limit(null)]).toEqual([undefined, undefined]);
    expect(limit("claude-sonnet-5-6", "64000")).toBe("64000");
  });
});
