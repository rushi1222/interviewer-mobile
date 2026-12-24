// Passes encrypted messages between one laptop and its phones.
// It can't read them, and it stores and logs nothing.
import { DurableObject } from "cloudflare:workers";

const SITE = "https://rushi1222.github.io";
const ROLES = ["laptop", "phone"];
const MAX_PHONES = 3;
const MAX_BYTES = 256 * 1024;
const MAX_PER_SECOND = 30;
const encoder = new TextEncoder();

function originAllowed(origin, env) {
  // Browsers always send an Origin. The laptop app sends none.
  if (origin === null || origin === SITE) return true;
  if (env.ALLOW_LOCAL !== "1") return false; // only set by `wrangler dev --var`
  try {
    return ["localhost", "127.0.0.1"].includes(new URL(origin).hostname);
  } catch {
    return false;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (url.pathname === "/") return new Response("ok");
    const room = /^\/room\/([0-9a-f]{32})$/.exec(url.pathname)?.[1];
    if (!room) return new Response("Not found", { status: 404 });
    if (!originAllowed(request.headers.get("Origin"), env)) return new Response("Forbidden", { status: 403 });
    if (!ROLES.includes(url.searchParams.get("role"))) return new Response("Bad role", { status: 400 });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(request);
  },
};

export class Room extends DurableObject {
  // Times of each connection's latest messages. Lost when the object sleeps, which is
  // harmless: it only sleeps after far more than the one second these cover.
  recent = new WeakMap();

  constructor(ctx, env) {
    super(ctx, env);
    // Answered by the runtime, so a ping doesn't wake the object
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request) {
    const role = new URL(request.url).searchParams.get("role");
    const { 0: client, 1: server } = new WebSocketPair();
    const same = this.online(role);

    // The newest connection wins, so one that died silently never blocks a reconnect
    if (role === "laptop") {
      for (const ws of same) this.close(ws, 4000, "Replaced by a newer laptop");
    } else {
      const age = (ws) => ws.deserializeAttachment().joined;
      same.sort((a, b) => age(a) - age(b));
      for (const ws of same.slice(0, Math.max(0, same.length - MAX_PHONES + 1))) this.close(ws, 4001, "Too many phones");
    }

    const joined = 1 + Math.max(0, ...same.map((ws) => ws.deserializeAttachment().joined));
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment({ role, joined });
    this.sendPeers();
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    if (ws.readyState !== WebSocket.OPEN) return; // already being closed
    if (this.tooFast(ws)) return this.drop(ws, 4002, "Too many messages");
    if (typeof message !== "string") return this.drop(ws, 1003, "Text only");
    if (message.length > MAX_BYTES || encoder.encode(message).length > MAX_BYTES) return this.drop(ws, 1009, "Message too large");
    const { role } = ws.deserializeAttachment();
    for (const other of this.online(role === "laptop" ? "phone" : "laptop")) this.send(other, message);
  }

  webSocketClose(ws, code) {
    // Answer the goodbye, or the other end waits for it. 1005 and 1006 mean "no code" and can't be sent.
    this.close(ws, code === 1005 || code === 1006 ? 1000 : code);
    this.sendPeers(ws);
  }

  webSocketError(ws) {
    this.sendPeers(ws);
  }

  /** Open connections. Ones that are closing can still be listed by the runtime, so skip them. */
  online(role, except) {
    return this.ctx.getWebSockets(role).filter((ws) => ws !== except && ws.readyState === WebSocket.OPEN);
  }

  sendPeers(leaving) {
    const laptops = this.online("laptop", leaving);
    const phones = this.online("phone", leaving);
    const text = JSON.stringify({ relay: "peers", laptop: laptops.length > 0, phone: phones.length > 0 });
    for (const ws of [...laptops, ...phones]) this.send(ws, text);
  }

  tooFast(ws) {
    const now = Date.now();
    const times = (this.recent.get(ws) ?? []).filter((time) => now - time < 1000);
    times.push(now);
    this.recent.set(ws, times);
    return times.length > MAX_PER_SECOND;
  }

  drop(ws, code, reason) {
    this.close(ws, code, reason);
    this.sendPeers(ws);
  }

  close(ws, code, reason) {
    try { ws.close(code, reason); } catch { /* already gone */ }
  }

  send(ws, text) {
    try { ws.send(text); } catch { /* went away meanwhile */ }
  }
}
