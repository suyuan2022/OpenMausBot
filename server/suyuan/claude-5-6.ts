// suyuan fork: Claude Opus 5.6 and Sonnet 5.6, until upstream's model list and the installed Claude Code both know them.
import type { ManifestPrice, ModelManifestData } from "../model-manifest/schema.ts";

type Claude = ModelManifestData["engines"]["claude"];

const SOURCE = "https://platform.claude.com/docs/en/about-claude/pricing";
const ADDED: ReadonlyArray<{ id: string; name: string; before: string; price: ManifestPrice }> = [
  { id: "claude-opus-5-6", name: "Claude Opus 5.6", before: "claude-opus-5-5",
    price: { inputPerMillion: 4, cachedInputPerMillion: 0.2, outputPerMillion: 20, asOf: "2026-12-22", source: SOURCE } },
  { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", before: "claude-sonnet-5-5",
    price: { inputPerMillion: 2, cachedInputPerMillion: 0.1, outputPerMillion: 10, asOf: "2026-12-22", source: SOURCE } },
];

/** Puts each 5.6 model in front of its 5.5 sibling: `run_with: sonnet` takes the first Sonnet listed. A list that has
 * 5.6 keeps its own entry without a CLI floor, because Claude Code 2.1.325 runs both. A default of 5.5 moves to 5.6. */
export function withClaude56(manifest: ModelManifestData): ModelManifestData {
  let claude: Claude = manifest.engines.claude;
  const prices = { ...manifest.prices };
  for (const { id, name, before, price } of ADDED) {
    const listed = claude.models.some((model) => model.id === id);
    const at = claude.models.findIndex((model) => model.id === before);
    if (!listed && at < 0) continue;
    const models: Claude["models"] = listed
      ? claude.models.map((model) => {
        if (model.id !== id) return model;
        const { minCliVersion: _floor, ...open } = model;
        return open;
      })
      : [...claude.models.slice(0, at), { id, name, status: "current", contextWindow: 1_000_000 }, ...claude.models.slice(at)];
    const offered = models.some((model) => model.id === id && model.status === "current");
    claude = { default: claude.default === before && offered ? id : claude.default, models };
    prices[id] ??= price;
  }
  if (claude === manifest.engines.claude) return manifest;
  return { ...manifest, engines: { ...manifest.engines, claude }, ...(manifest.prices ? { prices } : {}) };
}

/** Claude Code 2.1.325 asks for 32K output tokens on a model it does not know; it lets this variable raise that to 128K,
 * the limit both models have. A limit already in the environment stands. */
export function raiseClaude56Output(env: NodeJS.ProcessEnv, model: string | null | undefined): void {
  if (/^claude-(?:opus|sonnet)-5-6(?:\[1m\])?$/i.test(model ?? "")) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS ??= "128000";
}
