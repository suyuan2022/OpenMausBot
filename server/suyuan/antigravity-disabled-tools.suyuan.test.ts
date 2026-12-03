import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { createAcpDriver } from "../drivers/acp/core.ts";
import { antigravitySessionSetup, antigravityTokenPath } from "../drivers/antigravity-acp.ts";
import { AntigravityDriver } from "../drivers/antigravity.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { SUYUAN_ANTIGRAVITY_DISABLED_TOOLS, withDisabledAntigravityTools } from "./antigravity-disabled-tools.ts";

const TESTING = join(dirname(fileURLToPath(import.meta.url)), "..", "testing");
const FAKE_ACP = join(TESTING, "fake-acp-cli.ts");
const scratch: string[] = [];
const instances: ProviderInstance[] = [];

function fakeRuntime() {
  const directory = mkdtempSync(join(tmpdir(), "omb-suyuan-agy-disabled-"));
  scratch.push(directory);
  const executable = join(directory, "fake-antigravity.ts");
  const harness = join(directory, process.platform === "win32" ? "localharness_external.exe" : "localharness_external");
  copyFileSync(FAKE_ACP, executable);
  copyFileSync(FAKE_ACP, harness);
  if (process.platform !== "win32") {
    chmodSync(executable, 0o755);
    chmodSync(harness, 0o755);
  }
  return { directory, executable };
}

function storeToken(instanceId: string): void {
  const token = antigravityTokenPath(instanceId);
  mkdirSync(dirname(token), { recursive: true });
  writeFileSync(token, "{}", { mode: 0o600 });
}

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.dispose();
  while (scratch.length) await removeTempDir(scratch.pop()!);
});

describe("withDisabledAntigravityTools", () => {
  it("disables search_web when upstream session setup is empty", () => {
    expect(SUYUAN_ANTIGRAVITY_DISABLED_TOOLS).toEqual(["search_web"]);
    expect(withDisabledAntigravityTools(antigravitySessionSetup({ agentInfo: { version: "1.5.22" } }))).toEqual({
      _meta: { antigravity: { disabledTools: ["search_web"] } },
    });
  });

  it("preserves run_workflow on 1.4.2-1.4.5 and appends search_web without mutating input", () => {
    const base = antigravitySessionSetup({ agentInfo: { version: "1.4.3" } });
    const snapshot = structuredClone(base);
    expect(withDisabledAntigravityTools(base)).toEqual({
      _meta: { antigravity: { disabledTools: ["run_workflow", "search_web"] } },
    });
    expect(base).toEqual(snapshot);
  });

  it("preserves systemPrompt and deduplicates already-disabled tools", () => {
    const base = antigravitySessionSetup({ agentInfo: { version: "1.4.3" } }, "Team rules.");
    const once = withDisabledAntigravityTools(base);
    const twice = withDisabledAntigravityTools(once);
    expect(once).toEqual({
      _meta: { antigravity: { disabledTools: ["run_workflow", "search_web"], systemPrompt: { append: "Team rules." } } },
    });
    expect(twice).toEqual(once);
  });

  it("preserves sibling _meta keys and returns base unchanged when additions are empty", () => {
    const base = { _meta: { other: true, antigravity: { systemPrompt: { append: "Hi" } } } };
    expect(withDisabledAntigravityTools(base, [])).toBe(base);
    expect(withDisabledAntigravityTools(base)).toEqual({
      _meta: { other: true, antigravity: { systemPrompt: { append: "Hi" }, disabledTools: ["search_web"] } },
    });
  });
});

describe("AntigravityDriver disabledTools wire behavior", () => {
  it("sends search_web (alongside run_workflow on 1.4.3) on both session/new and session/resume", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const rpc = join(fake.directory, "rpc.jsonl");
    const instanceId = "suyuan-agy-disabled-resume";
    storeToken(instanceId);

    const createInstance = async () => {
      const instance = await AntigravityDriver.create({
        instanceId,
        displayName: "Antigravity",
        enabled: true,
        config: { cli: fake.executable, fullAuto: false },
        environment: {
          FAKE_ACP_AUTH_METHOD: "oauth-personal",
          FAKE_ACP_MODELS: "gemini-3.8-flash",
          FAKE_ACP_AGENT_NAME: "Google Antigravity",
          FAKE_ACP_AGENT_VERSION: "1.4.3",
          FAKE_ACP_RPC_APPEND_FILE: rpc,
        },
      });
      instances.push(instance);
      return instance;
    };

    const first = await createInstance();
    const firstEvents = recordEvents(first.adapter);
    const turn1 = await first.adapter.sendTurn({
      threadId: "agy-disable-thread",
      text: "first turn",
      approvalMode: "full",
      cwd: fake.directory,
    });
    expect(await firstEvents.until((e) => e.type === "turn.completed" && e.turnId === turn1.turnId)).toMatchObject({ ok: true });
    const sessionId = (firstEvents.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    await first.dispose();
    instances.pop();

    // Fresh process resuming an existing session must re-send disabledTools so old sidecar metadata is overridden.
    const second = await createInstance();
    const secondEvents = recordEvents(second.adapter);
    const turn2 = await second.adapter.sendTurn({
      threadId: "agy-disable-thread",
      text: "second turn",
      approvalMode: "full",
      cwd: fake.directory,
      resumeCursor: sessionId,
    });
    expect(await secondEvents.until((e) => e.type === "turn.completed" && e.turnId === turn2.turnId)).toMatchObject({ ok: true });

    const calls = readFileSync(rpc, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; cwd?: string; sessionId?: string; meta?: unknown })
      .filter((call) => call.cwd === realpathSync(fake.directory) && (call.method === "session/new" || call.method === "session/resume"));

    expect(calls).toEqual([
      expect.objectContaining({
        method: "session/new",
        meta: { antigravity: { disabledTools: ["run_workflow", "search_web"] } },
      }),
      expect.objectContaining({
        method: "session/resume",
        sessionId,
        meta: { antigravity: { disabledTools: ["run_workflow", "search_web"] } },
      }),
    ]);
  }, 90_000);

  it("also sends disabledTools on session/load when an ACP driver uses load instead of resume", async () => {
    const fake = fakeRuntime();
    const rpc = join(fake.directory, "rpc-load.jsonl");
    const driver = createAcpDriver({
      driverKind: "antigravityAgent",
      displayName: "Antigravity Load Test",
      models: { default: "gemini-3.8-flash", options: [{ id: "gemini-3.8-flash", label: "Gemini" }] },
      defaultCli: fake.executable,
      nativeSource: "antigravity.acp",
      loginNote: "login",
      spawnArgs: () => [],
      pickAuthMethod: () => null,
      authFailure: "continue",
      isAuthenticated: () => true,
      resumeMethod: "load",
      sessionSetupParams: (initialized, system) => withDisabledAntigravityTools(antigravitySessionSetup(initialized, system)),
    });
    const instance = await driver.create({
      instanceId: "suyuan-agy-disabled-load",
      displayName: "Antigravity Load",
      enabled: true,
      config: { cli: fake.executable, fullAuto: false },
      environment: {
        FAKE_ACP_MODELS: "gemini-3.8-flash",
        FAKE_ACP_AGENT_VERSION: "1.5.22",
        FAKE_ACP_RPC_APPEND_FILE: rpc,
      },
    });
    instances.push(instance);

    const events = recordEvents(instance.adapter);
    const t1 = await instance.adapter.sendTurn({ threadId: "load-thread", text: "hi", cwd: fake.directory });
    expect(await events.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId)).toMatchObject({ ok: true });
    const sessionId = (events.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;

    // Force a fresh process and resume via session/load.
    const instance2 = await driver.create({
      instanceId: "suyuan-agy-disabled-load-2",
      displayName: "Antigravity Load 2",
      enabled: true,
      config: { cli: fake.executable, fullAuto: false },
      environment: {
        FAKE_ACP_MODELS: "gemini-3.8-flash",
        FAKE_ACP_AGENT_VERSION: "1.5.22",
        FAKE_ACP_RPC_APPEND_FILE: rpc,
      },
    });
    instances.push(instance2);
    const events2 = recordEvents(instance2.adapter);
    const t2 = await instance2.adapter.sendTurn({ threadId: "load-thread", text: "again", cwd: fake.directory, resumeCursor: sessionId });
    expect(await events2.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId)).toMatchObject({ ok: true });

    const calls = readFileSync(rpc, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; cwd?: string; sessionId?: string; meta?: unknown })
      .filter((call) => call.cwd === realpathSync(fake.directory) && (call.method === "session/new" || call.method === "session/load"));

    expect(calls).toEqual([
      expect.objectContaining({
        method: "session/new",
        meta: { antigravity: { disabledTools: ["search_web"] } },
      }),
      expect.objectContaining({
        method: "session/load",
        sessionId,
        meta: { antigravity: { disabledTools: ["search_web"] } },
      }),
    ]);
  }, 90_000);
});
