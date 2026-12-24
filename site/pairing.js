// The pairing secret. This runs before everything else on the page, so that the
// secret leaves the address bar even if the rest of the page fails to load.
import { isSecret } from "./protocol.js";

const KEY = "remote.secret";
let current = null;

export const pairing = new EventTarget();
/** "" | "bad-link" | "not-saved" */
export let pairingProblem = "";

export const getSecret = () => current;

export function forgetSecret() {
  current = null;
  pairingProblem = "";
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Storage is blocked, so there is nothing in it
  }
}

/** Takes a #pair= link out of the address bar and keeps its secret. True if there was one. */
function takeLink() {
  const match = /^#pair=(.*)$/s.exec(location.hash);
  if (!match) return false;
  history.replaceState(null, "", location.pathname + location.search);
  if (!isSecret(match[1])) {
    pairingProblem = "bad-link";
    return true;
  }
  // Someone else's link must not quietly take over this phone
  if (current && current !== match[1]
    && !confirm("Use this new link? This phone is already linked. Only continue if you just scanned the code on your own laptop.")) return true;
  current = match[1];
  pairingProblem = "";
  try {
    localStorage.setItem(KEY, current);
    if (localStorage.getItem(KEY) !== current) throw new Error("Not saved");
  } catch {
    pairingProblem = "not-saved";
  }
  return true;
}

try {
  const saved = localStorage.getItem(KEY);
  if (isSecret(saved)) current = saved;
} catch {
  // Storage is blocked
}
takeLink();

addEventListener("hashchange", () => {
  if (takeLink()) pairing.dispatchEvent(new Event("change"));
});

// Linked or unlinked in another tab
addEventListener("storage", (event) => {
  if (event.key !== KEY && event.key !== null) return;
  const next = event.key === null ? null : event.newValue;
  current = isSecret(next) ? next : null;
  pairingProblem = "";
  pairing.dispatchEvent(new Event("change"));
});
