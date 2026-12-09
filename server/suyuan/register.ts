// suyuan fork: everything the fork adds to the server, wired in by one import in server/index.ts. That file may not grow
// (scripts/testing/file-size-ratchet.test.ts), so routes register here and broadcast() calls suyuanFrame on one line.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Notification } from "../../shared/notification.ts";
import { DATA_DIR } from "../config.ts";
import { ownerOrAdmin } from "../request-auth.ts";
import { ROUTES } from "../routes/table.ts";
import type { Upgrades } from "../routes/upgrades.ts";
import { createAutomationQuietHours } from "./automation-quiet-hours.ts";
import { createPublicPairingRoutes, publicPairingGateFor } from "./public-pairing-gate.ts";
import { createTingwuAsrRoutes } from "./tingwu-asr.ts";
import { webPushFor } from "./web-push.ts";
import { createWebPushRoutes } from "./web-push-routes.ts";
export { clearReplyFirstMessageId, persistAssistantText, takeReplyFirstMessageId } from "./multi-bubble.ts";
export { fitTurnPromptForHarness } from "./unseen-prompt-guard.ts";

// The "hasn't heard back from Claude" notice (server/first-reply-rescue.ts) stays off unless the environment asks for it:
// its two ways out, switch AI and connect a subscription, are no use here, and the chat's working line already counts
// the wait. The rescue reads the variable afresh each time it arms, so setting it here covers every turn.
process.env.OMB_FIRST_REPLY_NOTICE_MS ??= "0";
// Upstream v0.1.178 runs an extra warm-summary prompt after 3 minutes idle in active sessions; turn it off by default
// to avoid unnecessary idle LLM calls unless explicitly opted in.
process.env.OMB_WARM_SUMMARY ??= "0";

export const automationQuietHours = createAutomationQuietHours();

const tingwuAsr = createTingwuAsrRoutes({ dataDir: DATA_DIR, isOwner: ownerOrAdmin });
ROUTES.push(
  createPublicPairingRoutes({ gate: () => publicPairingGateFor(DATA_DIR) }),
  createWebPushRoutes({ push: () => webPushFor(DATA_DIR), isOwner: ownerOrAdmin }),
  tingwuAsr.route,
);

/** Block unauthenticated remote pairing unless a temporary host window is open. */
export function refusePublicPairing(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
  cloudOrHosted: boolean,
): boolean {
  return publicPairingGateFor(DATA_DIR).refuse(req, res, method, path, cloudOrHosted);
}

/** Register suyuan fork WebSocket upgrades without growing server/index.ts. */
export function suyuanUpgrades(upgrades: Upgrades): void {
  tingwuAsr.attachUpgrades(upgrades);
}

/** Every frame server/index.ts broadcasts: a notify also goes out as Web Push. */
export function suyuanFrame(payload: Record<string, unknown>): void {
  if (payload.kind === "notify") void webPushFor(DATA_DIR).deliver(payload.notification as Notification);
}
