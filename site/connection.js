// Keeps the phone connected to the laptop, through the relay. No page code in here:
// the WebSocket, the clock and the timers can all be replaced in tests.
import { COMMANDS, DIRECTIONS, derive, newId, open, seal } from "./protocol.js";

const SECOND = 1000;
export const TIMES = {
  tick: SECOND,
  ping: 10 * SECOND, // How often to check that the connection still works
  pong: 5 * SECOND, // How long to wait for the answer
  open: 10 * SECOND, // How long connecting may take
  reply: 5 * SECOND, // How long the laptop has to answer a command
  helloGap: 1 * SECOND, // Never ask for everything more often than this
  helloRetry: 4 * SECOND, // Ask again if nothing came
  quiet: 9 * SECOND, // After this much silence from the laptop, ask if it's still there
  maxRetry: 15 * SECOND,
};

export const MESSAGES = {
  timeout: "No reply from laptop",
  dropped: "Connection lost. Check the laptop.",
  notSent: "Not sent",
};

const CLOSED = {
  4001: "Too many phones are linked. Reload to use this one.",
  4002: "Too many taps at once",
};

const LIVE = ["off", "starting", "on", "paused"];
const string = (value) => (typeof value === "string" ? value : "");
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

export const emptyState = () => ({
  visible: true, live: "off", recording: false, screenshots: 0, status: "", busy: false, model: "", models: [],
});

const readers = {
  visible: Boolean,
  live: (value) => (LIVE.includes(value) ? value : "off"),
  recording: Boolean,
  screenshots: (value) => (isCount(value) ? value : 0),
  status: string,
  busy: (value) => value === true,
  model: string,
  models: (value) => (Array.isArray(value) ? value.slice(0, 20).filter((m) => m && string(m.id) && string(m.label)).map(({ id, label }) => ({ id, label })) : []),
};

function withChanges(state, changes) {
  const next = { ...state };
  for (const [field, read] of Object.entries(readers)) {
    if (changes && Object.hasOwn(changes, field)) next[field] = read(changes[field]);
  }
  return next;
}

/**
 * Events: "status" when status, detail or upToDate changes, "state" when the laptop's state does.
 * status: "connecting" | "connected" | "laptop-offline" | "no-internet" | "replaced"
 */
export class Connection extends EventTarget {
  constructor({
    relay, secret, page = newId(),
    WebSocket = globalThis.WebSocket,
    now = () => Date.now(), // Unlike performance.now(), this keeps counting while the phone sleeps
    setTimer = (run, ms) => setTimeout(run, ms),
    clearTimer = (id) => clearTimeout(id),
    isOnline = () => globalThis.navigator?.onLine !== false,
  }) {
    super();
    Object.assign(this, { relay, secret, page, WebSocket, now, setTimer, clearTimer, isOnline });
    this.status = "connecting";
    this.detail = "";
    this.state = null; // Last known state, kept while disconnected
    this.upToDate = false;
    this.session = null;
    this.rev = 0;
    this.oldSessions = new Set();
    this.n = 0;
    this.pending = new Map();
    this.attempt = 0;
    this.stopped = true;
    this.link = null; // The current socket and what we know about it
  }

  async start() {
    this.stopped = false;
    const keys = await derive(this.secret);
    if (this.stopped) return;
    this.key = keys.key;
    this.room = keys.room;
    this.connect();
  }

  /** For good: disconnects and forgets everything */
  stop() {
    this.stopped = true;
    this.dropLink();
    this.clearTimer(this.retryTimer);
    this.key = this.secret = this.room = this.state = this.session = null;
  }

  // ---- Socket ----

  connect() {
    if (this.stopped || !this.key) return;
    this.dropLink();
    this.clearTimer(this.retryTimer);
    this.replaced = false;
    let socket;
    try {
      socket = new this.WebSocket(`${this.relay}/room/${this.room}?role=phone`);
    } catch {
      this.retryLater();
      return;
    }
    const time = this.now();
    const link = {
      socket, startedAt: time, opened: false, laptop: null,
      receivedAt: time, pingAt: null, // Time of a ping that has no pong yet
      laptopAt: null, helloAt: null, needsFull: true, laptopQuiet: false,
      inbound: Promise.resolve(), outbound: Promise.resolve(),
    };
    this.link = link;
    socket.onopen = () => {
      if (this.link !== link) return;
      link.opened = true;
      link.receivedAt = this.now();
      this.hello();
    };
    socket.onmessage = (event) => {
      if (this.link !== link) return;
      link.receivedAt = this.now();
      if (event.data === "pong") {
        link.pingAt = null;
        return;
      }
      // Decrypting takes a moment, so wait for the one before to keep them in order
      link.inbound = link.inbound.then(() => this.receive(link, event.data)).catch(() => {});
    };
    socket.onclose = (event) => {
      if (this.link !== link) return;
      this.detail = CLOSED[event.code] ?? "";
      if (event.code === 4001) {
        // A newer phone took this one's place. Reconnecting would only push another one out.
        this.replaced = true;
        this.dropLink();
        this.update();
        return;
      }
      this.lost();
    };
    this.tickTimer = this.setTimer(() => this.tick(), TIMES.tick);
    this.update();
  }

  /** Stops listening to the socket straight away; its close event can take minutes */
  dropLink() {
    const link = this.link;
    this.link = null;
    this.clearTimer(this.tickTimer);
    if (link) {
      try {
        link.socket.close();
      } catch {
        // Already closed
      }
    }
    for (const command of [...this.pending.values()]) command.finish(false, MESSAGES.dropped);
  }

  lost() {
    this.dropLink();
    this.retryLater();
  }

  retryLater() {
    this.clearTimer(this.retryTimer);
    if (this.stopped) return;
    const wait = Math.min(SECOND * 2 ** this.attempt, TIMES.maxRetry);
    this.attempt += 1;
    this.retryTimer = this.setTimer(() => this.connect(), wait);
    this.update();
  }

  /** The page is visible again, or the internet is back */
  wake() {
    if (this.stopped || !this.key) return;
    const { link } = this;
    // Phones cut connections in the background without saying so
    if (!link?.opened || this.now() - link.receivedAt > TIMES.ping + 2 * SECOND) {
      if (link && !link.opened && this.now() - link.startedAt < 2 * SECOND) return;
      this.attempt = 0;
      this.connect();
      return;
    }
    this.ping();
    this.hello();
  }

  /** The browser says the internet is gone */
  offline() {
    if (this.link) this.lost();
    this.update();
  }

  ping() {
    const { link } = this;
    if (!link?.opened || link.pingAt !== null) return;
    link.pingAt = this.now();
    this.write("ping");
  }

  tick() {
    const { link } = this;
    if (!link) return;
    const time = this.now();
    if (!link.opened) {
      if (time - link.startedAt >= TIMES.open) return this.lost();
    } else {
      if (link.pingAt !== null && time - link.pingAt >= TIMES.pong) return this.lost();
      if (time - (link.lastPing ?? link.startedAt) >= TIMES.ping) {
        link.lastPing = time;
        this.ping();
      }
      if (link.laptop) {
        const wait = link.laptopQuiet ? TIMES.quiet : TIMES.helloRetry;
        const asked = link.helloAt !== null && time - link.helloAt < wait;
        const quiet = time - link.laptopAt;
        // The relay may not notice that the laptop fell asleep, so check on it ourselves
        if (!asked && (link.needsFull || quiet >= TIMES.quiet)) this.hello();
        if (quiet >= TIMES.quiet + TIMES.pong && !link.laptopQuiet) {
          link.laptopQuiet = true;
          link.needsFull = true;
          this.update();
        }
      }
    }
    this.tickTimer = this.setTimer(() => this.tick(), TIMES.tick);
  }

  write(text) {
    try {
      if (this.link.socket.readyState !== 1) return false;
      this.link.socket.send(text);
      return true;
    } catch {
      return false;
    }
  }

  /** Encrypts and sends, in order. False if it wasn't sent. */
  send(link, message) {
    const sent = link.outbound.then(async () => {
      const text = await seal(this.key, "phone", message);
      return this.link === link && this.write(text);
    }).catch(() => false);
    link.outbound = sent;
    return sent;
  }

  /** Asks the laptop for everything */
  hello() {
    const { link } = this;
    if (!link?.opened || link.helloTimer) return;
    const ask = () => {
      link.helloTimer = null;
      if (this.link !== link) return;
      link.helloAt = this.now();
      this.send(link, { type: "hello", page: this.page });
    };
    const wait = link.helloAt === null ? 0 : link.helloAt + TIMES.helloGap - this.now();
    if (wait <= 0) ask();
    else link.helloTimer = this.setTimer(ask, wait);
  }

  // ---- Messages from the laptop ----

  async receive(link, text) {
    if (typeof text !== "string") return;
    const outer = JSON.parse(text);
    if (outer.relay !== undefined) {
      if (outer.relay === "peers" && this.link === link) this.peers(link, outer.laptop === true);
      return;
    }
    const message = await open(this.key, "laptop", text);
    if (this.link !== link) return;
    if (message.type === "result") this.result(message);
    else if (message.type === "state") this.changed(link, message);
  }

  peers(link, laptop) {
    this.attempt = 0;
    this.detail = "";
    if (!laptop) link.needsFull = true;
    link.laptop = laptop;
    link.laptopAt = this.now();
    link.laptopQuiet = false;
    if (laptop) this.hello();
    this.update();
  }

  result({ page, n, ok, error }) {
    if (page !== this.page) return;
    this.heardFromLaptop();
    this.pending.get(n)?.finish(ok === true, ok === true ? "" : string(error) || "That didn't work");
  }

  heardFromLaptop() {
    this.link.laptopAt = this.now();
    this.link.laptopQuiet = false;
  }

  changed(link, { session, rev, full, state }) {
    if (typeof session !== "string" || !session || !isCount(rev)) return;
    if (full === true) {
      // An older copy sent again
      if (this.oldSessions.has(session) || (session === this.session && rev < this.rev)) return;
      if (this.session && session !== this.session) this.oldSessions.add(this.session);
      this.session = session;
      this.rev = rev;
      link.laptop = true;
      link.needsFull = false;
      if (link.helloTimer) {
        this.clearTimer(link.helloTimer);
        link.helloTimer = null;
      }
      this.heardFromLaptop();
      this.setState(withChanges(emptyState(), state));
      return;
    }
    if (this.oldSessions.has(session) || (session === this.session && rev <= this.rev)) return;
    this.heardFromLaptop();
    if (link.needsFull) return; // Already asked for everything
    if (session !== this.session || rev !== this.rev + 1) return this.missed(link);
    this.rev = rev;
    this.setState(withChanges(this.state, state));
  }

  missed(link) {
    link.needsFull = true;
    this.hello();
    this.update();
  }

  setState(state) {
    this.state = state;
    this.update();
    this.dispatchEvent(new Event("state"));
  }

  /** Works out the status, and tells the page if it's different */
  update() {
    const { link } = this;
    const ready = Boolean(link?.opened && link.laptop && !link.laptopQuiet);
    let status = "connecting";
    if (this.replaced) status = "replaced";
    else if (!this.isOnline() && !link?.opened) status = "no-internet";
    else if (link?.opened && (link.laptop === false || link.laptopQuiet)) status = "laptop-offline";
    // After a gap the buttons still work, because the session is known
    else if (ready && this.session && (!link.needsFull || this.status === "connected")) status = "connected";
    const upToDate = status === "connected" && !link.needsFull;
    if (status === "connected") this.detail = "";
    const seen = `${status} ${this.detail} ${upToDate}`;
    this.status = status;
    this.upToDate = upToDate;
    if (seen === this.seen) return;
    this.seen = seen;
    this.dispatchEvent(new Event("status"));
  }

  // ---- Commands ----

  /** Sends a button press. Resolves with { ok, error }; it never waits to send it later. */
  command(name, args) {
    if (!COMMANDS.includes(name)) throw new Error("Unknown command");
    const directions = { move: DIRECTIONS, place: DIRECTIONS, scroll: ["up", "down"] }[name];
    if (directions && !directions.includes(args?.direction)) throw new Error("Unknown direction");
    const { link, status, session } = this;
    if (status !== "connected") return Promise.resolve({ ok: false, error: MESSAGES.notSent, sent: false });
    this.n += 1;
    const { n } = this;
    return new Promise((resolve) => {
      const startedAt = this.now();
      const finish = (ok, error, sent = true) => {
        if (!this.pending.delete(n)) return;
        this.clearTimer(timer);
        resolve({ ok, error, sent });
      };
      const timer = this.setTimer(() => {
        const silent = this.link === link && link.receivedAt <= startedAt;
        finish(false, MESSAGES.timeout);
        // Nothing at all has come back, so the tap may be stuck in this phone. Closing the
        // connection throws it away instead of letting it reach the laptop much later.
        if (silent) this.lost();
      }, TIMES.reply);
      this.pending.set(n, { finish });
      const message = { type: "command", session, page: this.page, n, name };
      if (args) message.args = args;
      this.send(link, message).then((sent) => {
        if (!sent) finish(false, MESSAGES.notSent, false);
      });
    });
  }
}
