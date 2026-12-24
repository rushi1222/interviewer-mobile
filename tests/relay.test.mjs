// Runs the real relay locally with `wrangler dev` and talks to it over real WebSockets.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const root = fileURLToPath(new URL("..", import.meta.url));
const SITE = "https://rushi1222.github.io";
const relays = [];
const sockets = new Set();
let local; // allows localhost, as in development
let strict; // the same settings as the deployed relay

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A free port below the range the system hands out by itself, so other tests don't take it first */
async function freePort() {
  for (;;) {
    const port = randomInt(10000, 30000);
    const free = await new Promise((resolve) => {
      const server = net.createServer().once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
    });
    if (free) return port;
  }
}

function killGroup(child, signal) {
  try { process.kill(-child.pid, signal); } catch { /* already gone */ }
}

async function startRelay(extra = [], tries = 3) {
  const [port, inspector] = [await freePort(), await freePort()];
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "relay-test-"));
  const child = spawn(process.execPath, [
    path.join(root, "node_modules/wrangler/bin/wrangler.js"), "dev", "--config", path.join(root, "relay/wrangler.toml"),
    "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(inspector), "--persist-to", state, ...extra,
  ], {
    cwd: root,
    detached: true, // its own process group, so its children can be stopped too
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false" },
  });
  const relay = { child, state, host: `127.0.0.1:${port}`, output: "" };
  relays.push(relay);
  child.stdout.on("data", (data) => { relay.output += data; });
  child.stderr.on("data", (data) => { relay.output += data; });
  for (const end = Date.now() + 60000; Date.now() < end; await sleep(100)) {
    if (child.exitCode !== null || child.signalCode) break;
    const ok = await fetch(`http://${relay.host}/`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
    if (ok) return relay;
  }
  killGroup(child, "SIGKILL");
  if (tries > 1 && /address already in use/i.test(relay.output)) return startRelay(extra, tries - 1);
  throw new Error(`The relay did not start:\n${relay.output}`);
}

// Also when the tests are interrupted
process.on("exit", () => relays.forEach(({ child, state }) => {
  killGroup(child, "SIGKILL");
  fs.rmSync(state, { recursive: true, force: true });
}));
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => process.exit(1));

before(async () => {
  [local, strict] = await Promise.all([startRelay(["--var", "ALLOW_LOCAL:1"]), startRelay()]);
});

after(async () => {
  for (const ws of sockets) ws.terminate();
  await Promise.all(relays.map(async ({ child, state }) => {
    const exited = child.exitCode === null && !child.signalCode && new Promise((resolve) => child.once("exit", resolve));
    killGroup(child, "SIGTERM");
    await Promise.race([exited, sleep(5000)]);
    killGroup(child, "SIGKILL");
    fs.rmSync(state, { recursive: true, force: true, maxRetries: 5 });
  }));
});

const newRoom = () => randomBytes(16).toString("hex");
const address = (room, role, relay = local) => `ws://${relay.host}/room/${room}?role=${role}`;

/** Connects and keeps everything received, split into relay notices and messages */
async function join(room, role) {
  // The goodbye arrives at once, but locally the relay can hold the line open for 10 seconds after it
  const ws = new WebSocket(address(room, role), { closeTimeout: 500 });
  sockets.add(ws);
  const client = { ws, peers: [], messages: [] };
  client.closed = new Promise((resolve) => ws.once("close", (code) => resolve(code)));
  ws.on("error", () => {});
  ws.on("message", (data, binary) => {
    const text = data.toString();
    if (!binary && text.startsWith('{"relay"')) client.peers.push(JSON.parse(text));
    else client.messages.push(text);
  });
  await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  await until(() => client.peers.length, "the first peers notice");
  return client;
}

async function until(check, what) {
  for (const end = Date.now() + 5000; Date.now() < end; await sleep(10)) if (check()) return;
  assert.fail(`Waited too long for ${what}`);
}

const peersAre = (client, laptop, phone) => until(() => {
  const last = client.peers.at(-1);
  return last.laptop === laptop && last.phone === phone;
}, `peers laptop=${laptop} phone=${phone}`);

const received = (client, ...texts) => until(() => texts.every((text) => client.messages.includes(text)), "a message");

/** The HTTP status of a refused connection, or 101 */
function status(url, options) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, options);
    sockets.add(ws);
    ws.on("error", () => {});
    ws.once("open", () => { ws.terminate(); resolve(101); });
    ws.once("unexpected-response", (request, response) => { response.resume(); request.destroy(); resolve(response.statusCode); });
  });
}

test("messages go only to the other side of the same room", async () => {
  const room = newRoom();
  const laptop = await join(room, "laptop");
  const phones = [await join(room, "phone"), await join(room, "phone")];
  const strangers = [await join(newRoom(), "laptop"), await join(newRoom(), "phone")];
  laptop.ws.send("from laptop");
  phones[0].ws.send("from phone");
  await received(phones[0], "from laptop");
  await received(phones[1], "from laptop");
  await received(laptop, "from phone");
  await sleep(200);
  assert.deepEqual(laptop.messages, ["from phone"]);
  for (const phone of phones) assert.deepEqual(phone.messages, ["from laptop"]);
  for (const stranger of strangers) assert.deepEqual(stranger.messages, []);
});

test("messages stay in order and unchanged", async () => {
  const room = newRoom();
  const laptop = await join(room, "laptop");
  const phone = await join(room, "phone");
  const texts = Array.from({ length: 20 }, (_, i) => `${i} é 😀 {"relay":"peers"}`);
  for (const text of texts) laptop.ws.send(text);
  await received(phone, ...texts);
  assert.deepEqual(phone.messages, texts);
});

test("everyone hears who joins and leaves, including the one who joined", async () => {
  const room = newRoom();
  const phone = await join(room, "phone");
  assert.deepEqual(phone.peers[0], { relay: "peers", laptop: false, phone: true });
  const laptop = await join(room, "laptop");
  assert.deepEqual(laptop.peers[0], { relay: "peers", laptop: true, phone: true });
  await peersAre(phone, true, true);
  laptop.ws.close(1000);
  await peersAre(phone, false, true);
  assert.equal(await laptop.closed, 1000);

  const again = await join(room, "laptop");
  await peersAre(phone, true, true);
  phone.ws.terminate(); // no goodbye
  await peersAre(again, true, false);
});

test("one of two phones leaving doesn't look like no phone", async () => {
  const room = newRoom();
  const laptop = await join(room, "laptop");
  const first = await join(room, "phone");
  await join(room, "phone");
  await until(() => laptop.peers.length === 3, "both phones");
  first.ws.close();
  await until(() => laptop.peers.length === 4, "a phone leaving");
  assert.ok(laptop.peers.at(-1).phone);
});

test("a newer laptop replaces the old one", async () => {
  const room = newRoom();
  const phone = await join(room, "phone");
  const old = await join(room, "laptop");
  const fresh = await join(room, "laptop");
  assert.equal(await old.closed, 4000);
  await sleep(200);
  await peersAre(phone, true, true);
  assert.ok(phone.peers.slice(1).every((peers) => peers.laptop), "the laptop never looked offline");
  phone.ws.send("hi");
  await received(fresh, "hi");
  assert.deepEqual(old.messages, []);
});

test("a fourth phone replaces the oldest", async () => {
  const room = newRoom();
  const laptop = await join(room, "laptop");
  const phones = [];
  for (let i = 0; i < 4; i++) phones.push(await join(room, "phone"));
  assert.equal(await phones[0].closed, 4001);
  phones.push(await join(room, "phone"));
  assert.equal(await phones[1].closed, 4001);
  laptop.ws.send("hi");
  for (const phone of phones.slice(2)) await received(phone, "hi");
  for (const phone of phones.slice(0, 2)) assert.deepEqual(phone.messages, []);
});

test("messages may be 256 KB, counted in bytes", async () => {
  const room = newRoom();
  const phone = await join(room, "phone");
  const laptop = await join(room, "laptop");
  const largest = "é".repeat(128 * 1024);
  laptop.ws.send(largest);
  await received(phone, largest);
  laptop.ws.send(`${largest}a`); // fewer than 256 K characters, but one byte too many
  assert.equal(await laptop.closed, 1009);
  await peersAre(phone, false, true);
  assert.equal(phone.messages.length, 1);
});

test("binary messages are refused", async () => {
  const room = newRoom();
  const phone = await join(room, "phone");
  const laptop = await join(room, "laptop");
  laptop.ws.send(Buffer.from("hi"));
  assert.equal(await laptop.closed, 1003);
  await peersAre(phone, false, true);
  assert.deepEqual(phone.messages, []);
});

test("more than 30 messages in a second closes the connection", async () => {
  const room = newRoom();
  const laptop = await join(room, "laptop");
  const phone = await join(room, "phone");
  for (let i = 0; i < 30; i++) phone.ws.send(`a${i}`);
  await received(laptop, "a29");
  await sleep(1300);
  assert.equal(phone.ws.readyState, WebSocket.OPEN, "30 are allowed");
  for (let i = 0; i < 40; i++) phone.ws.send(`b${i}`);
  assert.equal(await phone.closed, 4002);
  await peersAre(laptop, true, false);
  assert.equal(laptop.messages.length, 60);
});

test("ping gets pong, isn't passed on and isn't counted", async () => {
  const room = newRoom();
  const laptop = await join(room, "laptop");
  const phone = await join(room, "phone");
  for (let i = 0; i < 50; i++) phone.ws.send("ping");
  await until(() => phone.messages.length === 50, "50 pongs");
  assert.ok(phone.messages.every((text) => text === "pong"));
  phone.ws.send("still here");
  await received(laptop, "still here");
  assert.deepEqual(laptop.messages, ["still here"]);
});

test("a wrong room, role or address is refused", async () => {
  const room = newRoom();
  const base = `ws://${local.host}`;
  for (const bad of ["", "abc", room.toUpperCase().replace(/^./, "A"), `${room}0`, `${room}/x`, "g".repeat(32)]) {
    assert.equal(await status(`${base}/room/${bad}?role=phone`), 404, bad);
  }
  for (const query of ["", "?role=", "?role=admin", "?role=Phone"]) assert.equal(await status(`${base}/room/${room}${query}`), 400, query);
  assert.equal((await fetch(`http://${local.host}/room/${room}?role=phone`)).status, 426);
  assert.equal((await fetch(`http://${local.host}/`, { method: "POST" })).status, 405);
  assert.equal(await (await fetch(`http://${local.host}/`)).text(), "ok");
});

test("only the website may connect from a browser", async () => {
  const url = address(newRoom(), "phone", strict);
  assert.equal(await status(url), 101, "no origin: the laptop app");
  assert.equal(await status(url, { origin: SITE }), 101);
  const others = [`${SITE}.evil.example`, `${SITE}:8443`, "http://rushi1222.github.io", "https://evil.example", "null"];
  const locals = ["http://localhost:8080", "http://127.0.0.1:8080"];
  for (const origin of [...others, ...locals]) assert.equal(await status(url, { origin }), 403, origin);

  const dev = address(newRoom(), "phone");
  for (const origin of [SITE, ...locals]) assert.equal(await status(dev, { origin }), 101, origin);
  for (const origin of [...others, "http://localhost.evil.example"]) assert.equal(await status(dev, { origin }), 403, origin);
});

test("everything still works after the relay has slept", async () => {
  const room = newRoom();
  const laptop = await join(room, "laptop");
  const phones = [await join(room, "phone"), await join(room, "phone"), await join(room, "phone")];
  await sleep(12000); // idle objects hibernate after about 10 seconds
  laptop.ws.send("awake?");
  for (const phone of phones) await received(phone, "awake?");
  await join(room, "phone");
  assert.equal(await phones[0].closed, 4001, "it remembers which phone is oldest");
  laptop.ws.close();
  await peersAre(phones[1], false, true);
});

test("the deployed settings are strict and record nothing", () => {
  const settings = fs.readFileSync(path.join(root, "relay/wrangler.toml"), "utf8");
  assert.doesNotMatch(settings, /ALLOW_LOCAL|enabled = true|invocation_logs = true/);
  assert.match(settings, /\[observability\]\nenabled = false/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, "relay/worker.js"), "utf8"), /console\.|ctx\.storage/);
});
