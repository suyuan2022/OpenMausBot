// suyuan fork: what runs as the page starts, before the app's script has loaded. src/main.tsx imports only this.
import "./last-frame";
import { dropBootSnapshot, startBootSnapshot } from "./boot-snapshot";
import { forgetHome, forgetMediaCache } from "./home-cache";
import { installPageUpdate } from "./page-update";
import { opensOnHome, plainStart } from "./phone-home";
import { resumeOnPushTarget } from "./push-resume";

if (typeof location !== "undefined") {
  // How the page started, read before the app takes a notification or a link out of the address (./phone-home.ts).
  opensOnHome();
  plainStart();
  // Pairing again, maybe as someone else: the last session's list of bots must not show to the next one.
  if (location.pathname === "/pair") { forgetHome(); forgetMediaCache(); }
  resumeOnPushTarget(location.search);
  startBootSnapshot();
  installPageUpdate();
}

/** The session answered "signed out" (src/main.tsx): nothing kept of the bots may show, and the list asked for as the
 * page started is not this page's to read. */
export function signedOutAtStart(): void {
  dropBootSnapshot();
  forgetHome();
  forgetMediaCache();
}
