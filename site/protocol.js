// The messages between phone and laptop. The same file is used on both sides,
// so change both copies together. Described in web-agent-plan.md in the app's repo.
export const VERSION = 1;
export const COMMANDS = ["answer", "screenshot", "live", "voice", "toggle", "move", "place", "scroll", "stop", "restart", "quit", "model"];
export const DIRECTIONS = ["left", "right", "up", "down"];
export const STATE_FIELDS = ["visible", "live", "recording", "screenshots", "status", "busy", "model", "models"];

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function toBase64url(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64url(text) {
  if (typeof text !== "string" || !/^[\w-]*$/.test(text)) throw new Error("Bad base64url");
  return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

const random = (length) => crypto.getRandomValues(new Uint8Array(length));

/** A new pairing secret: 32 random bytes */
export const newSecret = () => toBase64url(random(32));

/** A random id, for sessions and pages */
export const newId = () => toBase64url(random(16));

export const isSecret = (text) => typeof text === "string" && /^[\w-]{43}$/.test(text);

/** The relay room (safe to show the relay) and the encryption key (never leaves the device) */
export async function derive(secret) {
  if (!isSecret(secret)) throw new Error("Bad pairing secret");
  const base = await crypto.subtle.importKey("raw", fromBase64url(secret), "HKDF", false, ["deriveBits", "deriveKey"]);
  const hkdf = (info) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode(info) });
  const bits = new Uint8Array(await crypto.subtle.deriveBits(hkdf("interviewer/room/v1"), base, 128));
  const room = Array.from(bits, (b) => b.toString(16).padStart(2, "0")).join("");
  const key = await crypto.subtle.deriveKey(hkdf("interviewer/key/v1"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  return { room, key };
}

/** Encrypts a message. role is the sender: "laptop" or "phone". */
export async function seal(key, role, message, iv = random(12)) {
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(role) }, key, encoder.encode(JSON.stringify(message)));
  return JSON.stringify({ v: VERSION, iv: toBase64url(iv), data: toBase64url(new Uint8Array(data)) });
}

/** Decrypts a message that must have come from role. Throws if anything about it is wrong. */
export async function open(key, role, text) {
  const { v, iv, data } = JSON.parse(text);
  if (v !== VERSION) throw new Error("Unknown message version");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64url(iv), additionalData: encoder.encode(role) }, key, fromBase64url(data));
  return JSON.parse(decoder.decode(plain));
}
