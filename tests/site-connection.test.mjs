// connection.js alone, with a stand-in WebSocket and a clock that only moves when told to
import test from "node:test";
import assert from "node:assert/strict";
import { Connection } from "../site/connection.js";
import { derive, newId, newSecret, open, seal } from "../site/protocol.js";
import { fullState } from "./site-helper.mjs";

async function setup({ online = { value: true } } = {}) {
  const secret = newSecret();
  const { key } = await derive(secret);
  let time = 1000;
  let id = 0;
  const timers = new Map();
  const sockets = [];
  class FakeSocket {
    readyState = 0;
    sent = [];
    constructor(url) {
      this.url = url;
      sockets.push(this);
    }
    send(text) { this.sent.push(text); }
    close() { this.readyState = 3; }
    opens() { this.readyState = 1; this.onopen(); }
    says(text) { this.onmessage({ data: text }); }
    fails(code = 1006) { this.readyState = 3; this.onclose({ code }); }
  }
  const connection = new Connection({
    relay: "wss://relay.test", secret, WebSocket: FakeSocket,
    now: () => time,
    setTimer: (run, ms) => { id += 1; timers.set(id, { run, at: time + ms }); return id; },
    clearTimer: (timer) => timers.delete(timer),
    isOnline: () => online.value,
  });
  // Encryption runs on other threads, so wait for the queues and not for a number of turns
  const settle = async () => {
    for (let i = 0; i < 4; i += 1) {
      await connection.link?.inbound;
      await connection.link?.outbound;
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const session = newId();
  const t = {
    connection, settle, sockets, session, online,
    get socket() { return sockets.at(-1); },
    async wait(seconds) {
      const end = time + seconds * 1000;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        time = Math.max(time, next[1].at);
        next[1].run();
        await settle();
        if (t.pongs && t.socket.sent.filter((text) => text === "ping").length > (t.socket.ponged ?? 0)) {
          t.socket.ponged = (t.socket.ponged ?? 0) + 1;
          t.socket.says("pong");
        }
      }
      time = end;
      await settle();
    },
    pongs: true,
    sleep(seconds) { time += seconds * 1000; }, // The clock moves but no timer runs
    peers(laptop) { t.socket.says(JSON.stringify({ relay: "peers", laptop, phone: true })); return settle(); },
    laptop: async (message) => { t.socket.says(await seal(key, "laptop", { session, ...message })); await settle(); },
    full: (rev, state = {}, more = {}) => t.laptop({ type: "state", rev, full: true, state: fullState(state), ...more }),
    sent: (socket = t.socket) => Promise.all(socket.sent.filter((text) => text !== "ping").map((text) => open(key, "phone", text))),
    hellos: async () => (await t.sent()).filter((message) => message.type === "hello").length,
    async ready(state) {
      await connection.start();
      t.socket.opens();
      await t.peers(true);
      await t.full(1, state);
    },
  };
  return t;
}

test("connects as a phone, says hello and applies the state", async () => {
  const t = await setup();
  await t.connection.start();
  assert.match(t.socket.url, /^wss:\/\/relay\.test\/room\/[0-9a-f]{32}\?role=phone$/);
  assert.equal(t.connection.status, "connecting");
  t.socket.opens();
  await t.settle();
  assert.deepEqual(await t.sent(), [{ type: "hello", page: t.connection.page }]);
  await t.peers(true);
  assert.equal(t.connection.status, "connecting", "not connected before the laptop has answered");
  await t.full(7, { screenshots: 2 });
  assert.equal(t.connection.status, "connected");
  assert.equal(t.connection.upToDate, true);
  await t.laptop({ type: "state", rev: 8, full: false, state: { live: "on" } });
  assert.equal(t.connection.state.live, "on");
  assert.equal(t.connection.state.screenshots, 2);
});

test("messages are handled in the order they arrive", async () => {
  const t = await setup();
  await t.ready();
  const { key } = await derive(t.connection.secret);
  const sealed = [];
  for (let i = 0; i < 60; i += 1) {
    sealed.push(await seal(key, "laptop", { type: "state", session: t.session, rev: i + 2, full: false, state: { status: i % 2 ? "x" : "long ".repeat(3000), screenshots: i } }));
  }
  for (const text of sealed) t.socket.says(text);
  await t.connection.link.inbound;
  assert.equal(t.connection.state.screenshots, 59);
  assert.equal(t.connection.upToDate, true, "no gap was seen");
});

test("a gap or an unknown session asks for everything", async () => {
  const bad = {
    gap: { type: "state", rev: 3, full: false, state: { live: "on" } },
    session: { type: "state", rev: 2, full: false, state: { live: "on" }, session: "another" },
  };
  for (const [name, message] of Object.entries(bad)) {
    const t = await setup();
    await t.ready();
    await t.wait(2);
    const before = await t.hellos();
    await t.laptop(message);
    assert.equal(await t.hellos(), before + 1, name);
    assert.equal(t.connection.state.live, "off", name);
    assert.equal(t.connection.upToDate, false, name);
    await t.full(9, { live: "paused" });
    assert.equal(t.connection.state.live, "paused", name);
    assert.equal(t.connection.upToDate, true, name);
  }
});

test("hello is sent at most once a second", async () => {
  const t = await setup();
  await t.ready();
  await t.wait(2);
  const before = await t.hellos();
  for (let i = 0; i < 20; i += 1) {
    await t.laptop({ type: "state", rev: 50 + i, full: false, state: {} });
    t.connection.hello();
  }
  assert.equal(await t.hellos(), before + 1);
  await t.wait(1);
  assert.equal(await t.hellos(), before + 2);
});

test("old, repeated, forged and broken messages change nothing", async () => {
  const t = await setup();
  await t.ready({ status: "first" });
  await t.laptop({ type: "state", rev: 2, full: false, state: { status: "second" } });
  await t.laptop({ type: "state", rev: 2, full: false, state: { status: "repeat" } });
  await t.full(1, { status: "old" });
  t.socket.says(await seal((await derive(newSecret())).key, "laptop", { type: "state", session: t.session, rev: 3, full: true, state: {} }));
  t.socket.says(await seal(t.connection.key, "phone", { type: "state", session: t.session, rev: 3, full: true, state: {} }));
  for (const text of ["", "nonsense", "null", "{}", '{"v":1}']) t.socket.says(text);
  await t.settle();
  assert.equal(t.connection.state.status, "second");
  // A newer session takes over, and the old one can't come back
  await t.full(1, { status: "new session" }, { session: "newer" });
  await t.full(99, { status: "old session" });
  assert.equal(t.connection.state.status, "new session");
});

test("reconnects after 1, 2, 4, 8, 15 and 15 seconds, and starts over once it worked", async () => {
  const t = await setup();
  await t.connection.start();
  for (const seconds of [1, 2, 4, 8, 15, 15]) {
    const count = t.sockets.length;
    t.socket.fails();
    await t.wait(seconds - 0.1);
    assert.equal(t.sockets.length, count, `too early for ${seconds}`);
    await t.wait(0.1);
    assert.equal(t.sockets.length, count + 1, `not after ${seconds}`);
  }
  t.socket.opens();
  await t.peers(true);
  const count = t.sockets.length;
  t.socket.fails();
  await t.wait(1);
  assert.equal(t.sockets.length, count + 1);
});

test("pings every 10 seconds and drops a connection that doesn't answer in 5", async () => {
  const t = await setup();
  await t.ready();
  const { socket } = t;
  await t.wait(11);
  assert.equal(socket.sent.filter((text) => text === "ping").length, 1);
  assert.equal(t.connection.link.socket, socket);
  t.pongs = false;
  await t.wait(9.5);
  assert.equal(t.connection.link.socket, socket);
  await t.wait(5);
  assert.notEqual(t.connection.link?.socket, socket);
  assert.equal(socket.readyState, 3);
  assert.equal(t.connection.status, "connecting");
  assert.equal(t.connection.upToDate, false);
  assert.ok(t.connection.state, "the last state is kept");
});

test("says the laptop is offline at once, or within 15 seconds if it goes quiet", async () => {
  const t = await setup();
  await t.ready();
  await t.peers(false);
  assert.equal(t.connection.status, "laptop-offline");
  await t.peers(true);
  await t.full(2);
  assert.equal(t.connection.status, "connected");
  // The relay still says it's there, but nothing answers
  await t.wait(15);
  assert.equal(t.connection.status, "laptop-offline");
  await t.full(3);
  assert.equal(t.connection.status, "connected");
});

test("waking up reconnects at once if the connection is old", async () => {
  const t = await setup();
  await t.ready();
  t.connection.wake();
  await t.settle();
  assert.equal(t.sockets.length, 1, "a fresh connection is kept");
  t.sleep(300);
  t.connection.wake();
  assert.equal(t.sockets.length, 2);
  t.socket.fails();
  t.connection.wake();
  assert.equal(t.sockets.length, 3, "doesn't wait for the next retry");
});

test("no internet is its own status", async () => {
  const t = await setup();
  await t.ready();
  t.online.value = false;
  t.connection.offline();
  assert.equal(t.connection.status, "no-internet");
  t.online.value = true;
  t.connection.wake();
  assert.equal(t.connection.status, "connecting");
});

test("commands carry a rising n, and only their own result ends them", async () => {
  const t = await setup();
  await t.ready();
  const { connection } = t;
  const first = connection.command("answer");
  const second = connection.command("move", { direction: "left" });
  await t.settle();
  const sent = (await t.sent()).filter((message) => message.type === "command");
  assert.deepEqual(sent, [
    { type: "command", session: t.session, page: connection.page, n: 1, name: "answer" },
    { type: "command", session: t.session, page: connection.page, n: 2, name: "move", args: { direction: "left" } },
  ]);
  let done = false;
  first.then(() => { done = true; });
  await t.laptop({ type: "result", page: "another phone", n: 1, ok: true, error: "" });
  await t.laptop({ type: "result", page: connection.page, n: 2, ok: false, error: "Can't move" });
  assert.equal(done, false);
  assert.deepEqual(await second, { ok: false, error: "Can't move", sent: true });
  await t.laptop({ type: "result", page: connection.page, n: 1, ok: true, error: "" });
  assert.equal((await first).ok, true);
  assert.throws(() => connection.command("format"));
  assert.throws(() => connection.command("move", { direction: "away" }));
});

test("a command without a reply fails after 5 seconds, and at once if the connection drops", async () => {
  const t = await setup();
  await t.ready();
  const first = t.connection.command("answer");
  let result = null;
  first.then((value) => { result = value; });
  await t.wait(4.9);
  assert.equal(result, null);
  await t.wait(0.1);
  assert.equal(result.error, "No reply from laptop");
  const next = await setup();
  await next.ready();
  const dropped = next.connection.command("live");
  next.socket.fails();
  assert.equal((await dropped).error, "Connection lost. Check the laptop.");
});

test("nothing is sent or saved up while the laptop is away", async () => {
  const t = await setup();
  await t.ready();
  await t.peers(false);
  const { sent, ok } = await t.connection.command("quit");
  assert.deepEqual([sent, ok], [false, false]);
  await t.peers(true);
  await t.full(2);
  await t.wait(5);
  assert.equal((await t.sent()).some((message) => message.type === "command"), false);
});

test("a drop while a tap is being encrypted doesn't send it on the next connection", async () => {
  const t = await setup();
  await t.ready();
  const tap = t.connection.command("screenshot");
  t.connection.connect();
  t.socket.opens();
  assert.equal((await tap).ok, false);
  await t.settle();
  for (const socket of t.sockets) {
    assert.equal((await t.sent(socket)).some((message) => message.type === "command"), false);
  }
});

test("doesn't fight for its place when a newer phone took it", async () => {
  const t = await setup();
  await t.ready();
  t.socket.fails(4001);
  assert.equal(t.connection.status, "replaced");
  await t.wait(120);
  assert.equal(t.sockets.length, 1);
  t.connection.wake();
  assert.equal(t.sockets.length, 2, "but does when the user comes back to it");
  assert.equal(t.connection.status, "connecting");
});

test("stopping ends everything", async () => {
  const t = await setup();
  await t.ready();
  const { socket } = t;
  t.connection.stop();
  assert.equal(socket.readyState, 3);
  assert.equal(t.connection.secret, null);
  assert.equal(t.connection.state, null);
  await t.wait(60);
  t.connection.wake();
  assert.equal(t.sockets.length, 1);
});
