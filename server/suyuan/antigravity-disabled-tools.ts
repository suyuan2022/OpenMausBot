// suyuan fork: disable Antigravity's built-in `search_web` so bots use the team's `web-tools` skill and browser
// instead of the slow native web search tool (often 2-5 min). Always emitted on session/new, session/load, and
// session/resume so a non-empty client tool filter overrides any older sidecar tool_filter persisted by agy_acp_server.

export const SUYUAN_ANTIGRAVITY_DISABLED_TOOLS = ["search_web"] as const;

export interface AntigravitySessionSetupParams {
  _meta?: {
    antigravity?: {
      disabledTools?: string[];
      systemPrompt?: { append: string };
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export function withDisabledAntigravityTools<T extends AntigravitySessionSetupParams>(
  base: T,
  extraDisabled: readonly string[] = SUYUAN_ANTIGRAVITY_DISABLED_TOOLS,
): Record<string, unknown> {
  const additions = extraDisabled.filter((name) => typeof name === "string" && name.trim().length > 0);
  if (additions.length === 0) return base;
  const existingMeta = base._meta && typeof base._meta === "object" ? base._meta : {};
  const existingAgy = existingMeta.antigravity && typeof existingMeta.antigravity === "object"
    ? existingMeta.antigravity
    : {};
  const existingDisabled = Array.isArray(existingAgy.disabledTools) ? existingAgy.disabledTools : [];
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const name of [...existingDisabled, ...additions]) {
    if (typeof name !== "string" || !name || seen.has(name)) continue;
    seen.add(name);
    merged.push(name);
  }
  return {
    ...base,
    _meta: {
      ...existingMeta,
      antigravity: {
        ...existingAgy,
        disabledTools: merged,
      },
    },
  };
}
