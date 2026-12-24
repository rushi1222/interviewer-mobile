// A small web server, plus a stand-in relay and laptop that speak the real protocol.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { WebSocketServer } from "ws";
import { chromium, devices } from "playwright";
import { derive, newId, newSecret, open, seal } from "../site/protocol.js";

const SITE = new URL("../site/", import.meta.url);
const TYPES = { html: "text/html", js: "text/javascript", css: "text/css", svg: "image/svg+xml", txt: "text/plain" };

/** Serves site/ under the same path as GitHub Pages. Only the address allowed by connect-src differs. */
export async function startSite() {
  const requests = [];
  const server = createServer(async (request, response) => {
    requests.push(request.url);
    const path = new URL(request.url, "http://localhost").pathname.replace(/^\/interviewer-mobile\//, "") || "index.html";
    try {
      if (path.includes("..") || path.startsWith("/")) throw new Error("Outside the site");
      let body = await readFile(new URL(path, SITE));
      if (path === "index.html") {
        const page = String(body);
        body = page.replace("connect-src wss://*.workers.dev", "connect-src ws://127.0.0.1:*");
        if (body === page) throw new Error("connect-src not found");
      }
      response.writeHead(200, { "content-type": TYPES[path.split(".").pop()] ?? "application/octet-stream" });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/interviewer-mobile/`,
    requests,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}

export const fullState = (changes = {}) => ({
  visible: true, live: "off", recording: false, screenshots: 0,
  status: "", busy: false, ...changes,
});

/** The relay and the laptop in one. Set online to false to make the laptop leave. */
export class Laptop {
  static async start(secret = newSecret()) {
    const laptop = new Laptop();
    laptop.secret = secret;
    laptop.keys = await derive(secret);
    laptop.server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((resolve) => laptop.server.on("listening", resolve));
    laptop.relay = `ws://127.0.0.1:${laptop.server.address().port}`;
    laptop.server.on("connection", (socket, request) => laptop.joined(socket, request));
    return laptop;
  }

  online = true;
  session = newId();
  rev = 0;
  state = fullState();
  commands = [];
  hellos = 0;
  connections = 0;
  problems = [];
  lastN = new Map();
  reply = () => ({ ok: true, error: "" }); // null means no reply at all
  answersPing = true;
  accepts = true;
  queue = Promise.resolve();

  joined(socket, request) {
    if (!this.accepts) return socket.close(1013);
    this.connections += 1;
    const url = new URL(request.url, "ws://localhost");
    if (url.pathname !== `/room/${this.keys.room}` || url.search !== "?role=phone") this.problems.push(`Wrong address ${url.pathname}`);
    socket.on("message", (data) => {
      const text = String(data);
      if (text === "ping") {
        if (this.answersPing) socket.send("pong");
        return;
      }
      this.queue = this.queue.then(() => this.receive(text)).catch((error) => this.problems.push(String(error)));
    });
    this.sendPeers();
  }

  raw(text) {
    for (const socket of this.server.clients) if (socket.readyState === 1) socket.send(text);
  }

  sendPeers() {
    this.raw(JSON.stringify({ relay: "peers", laptop: this.online, phone: true }));
  }

  setOnline(online) {
    this.online = online;
    if (online) {
      this.session = newId();
      this.rev = 0;
    }
    this.sendPeers();
  }

  // One at a time, so that messages leave in order
  sending = Promise.resolve();
  send(message) {
    this.sending = this.sending.then(async () => this.raw(await seal(this.keys.key, "laptop", message)));
    return this.sending;
  }

  sendFull() {
    this.rev += 1;
    return this.send({ type: "state", session: this.session, rev: this.rev, full: true, state: this.state });
  }

  change(state, { lose = false } = {}) {
    this.state = { ...this.state, ...state };
    this.rev += 1;
    if (!lose) return this.send({ type: "state", session: this.session, rev: this.rev, full: false, state });
  }

  async receive(text) {
    const message = await open(this.keys.key, "phone", text);
    if (!this.online) {
      this.problems.push(`Sent while offline: ${message.type}`);
      return;
    }
    if (message.type === "hello") {
      this.hellos += 1;
      await this.sendFull();
      return;
    }
    if (message.type !== "command") return this.problems.push(`Unknown ${message.type}`);
    if (message.session !== this.session) this.problems.push("Wrong session");
    if (message.n <= (this.lastN.get(message.page) ?? 0)) this.problems.push("n didn't rise");
    this.lastN.set(message.page, message.n);
    this.commands.push(message);
    const reply = await this.reply(message);
    if (reply) await this.send({ type: "result", page: message.page, n: message.n, ...reply });
  }

  drop() {
    for (const socket of this.server.clients) socket.terminate();
  }

  async close() {
    this.drop();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

export const startBrowser = () => chromium.launch();
export const PHONE = { ...devices["iPhone 13"], defaultBrowserType: undefined };

/** Opens the site in a fresh browser profile and notes everything suspicious */
export async function openPhone(browser, site, laptop, options = {}) {
  const { pair = true, ...context } = options;
  const phone = await browser.newContext({ ...PHONE, viewport: { width: 390, height: 664 }, reducedMotion: "reduce", ...context });
  const page = await phone.newPage();
  const seen = { outside: [], errors: [], dialogs: 0 };
  phone.on("request", (request) => {
    if (!/^(http|ws):\/\/127\.0\.0\.1[:/]|^data:/.test(request.url())) seen.outside.push(request.url());
  });
  page.on("websocket", (socket) => {
    if (!socket.url().startsWith("ws://127.0.0.1:")) seen.outside.push(socket.url());
  });
  page.on("pageerror", (error) => seen.errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error" && !/WebSocket|ERR_INTERNET_DISCONNECTED/.test(message.text())) seen.errors.push(message.text());
  });
  page.on("dialog", (dialog) => {
    seen.dialogs += 1;
    dialog.dismiss();
  });
  const address = `${site.url}?relay=${laptop.relay}`;
  await page.goto(pair ? `${address}#pair=${laptop.secret}` : address);
  return { page, phone, seen, address };
}

/** Waits until check() is truthy */
export async function until(check, what = "it", ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Waited too long for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
