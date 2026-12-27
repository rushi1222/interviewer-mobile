// The whole page in a real browser at phone size, with a stand-in relay and laptop
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { newSecret } from "../site/protocol.js";
import { phoneWording } from "../site/wording.js";
import { relayAddress, RELAY } from "../site/config.js";
import { fullState, Laptop, openPhone, startBrowser, startSite, until } from "./site-helper.mjs";

let browser;
let site;
before(async () => {
  site = await startSite();
  browser = await startBrowser();
});
after(async () => {
  await browser?.close();
  await site?.close();
});

/** A linked phone. Afterwards checks that nothing went wrong or left this computer. */
async function phoneTest(t, run, { state, connected = true, ...options } = {}) {
  const laptop = await Laptop.start();
  if (state) laptop.state = fullState(state);
  const opened = await openPhone(browser, site, laptop, options);
  const { page, phone, seen } = opened;
  const ui = {
    ...opened,
    laptop,
    key: (command) => page.locator(`[data-command="${command}"]`),
    // force: buttons that can't work right now still answer a tap, with "Not sent"
    tap: (command) => page.locator(`[data-command="${command}"]`).tap({ force: true }),
    connection: (text) => page.locator("#connection", { hasText: text }).waitFor(),
    feedback: (text) => page.locator("#feedback", { hasText: text }).waitFor(),
    text: (selector) => page.locator(selector).innerText(),
  };
  try {
    if (connected) await ui.connection(/^Connected$/);
    await run(ui);
    assert.deepEqual(seen, { outside: [], errors: [], dialogs: 0 });
    assert.deepEqual(laptop.problems, []);
  } finally {
    await phone.close();
    await laptop.close();
  }
}

test("the published page has a strict policy and nothing from other sites", async () => {
  const html = await readFile(new URL("../site/index.html", import.meta.url), "utf8");
  const policy = /Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  assert.equal(policy, "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
    + "connect-src wss://*.workers.dev; base-uri 'none'; form-action 'none'");
  assert.match(html, /name="robots" content="noindex/);
  assert.match(html, /name="referrer" content="no-referrer"/);
  assert.doesNotMatch(html, /(?:src|href)="(?:https?:)?\/\//);
  assert.doesNotMatch(html, /(?:src|href)="\//, "relative paths, because the site lives in a folder");
  assert.doesNotMatch(html, /interview/i);
});

test("the relay can only be replaced on this computer", () => {
  const at = (hostname, relay) => relayAddress({ hostname, search: `?relay=${relay}` });
  const usual = RELAY.includes("CHANGE-ME") ? null : RELAY;
  assert.equal(at("127.0.0.1", "ws://127.0.0.1:9"), "ws://127.0.0.1:9");
  assert.equal(at("127.0.0.1", "wss://bad.example"), usual);
  assert.equal(at("rushi1222.github.io", "ws://127.0.0.1:9"), usual);
});

test("pairing: the secret leaves the address bar and survives a reload", (t) => phoneTest(t, async ({ page, laptop, phone, address, connection }) => {
  assert.equal(page.url(), address);
  assert.equal(await page.evaluate(() => location.hash + JSON.stringify(history.state)), "null");
  assert.ok(!(await page.content()).includes(laptop.secret));
  assert.ok(!site.requests.some((url) => url.includes(laptop.secret)));
  await page.reload();
  await connection(/^Connected$/);
  // Going back must not bring the secret back either
  await page.goto(`${site.url}icon.svg`);
  await page.goBack();
  assert.ok(!page.url().includes("pair"));
  assert.equal(phone.pages().length, 1);
}));

test("a new link in the same tab replaces the old one, a broken one doesn't", async (t) => {
  const second = await Laptop.start();
  try {
    await phoneTest(t, async ({ page, laptop, connection, feedback }) => {
      await page.evaluate(() => { location.hash = "pair=broken"; });
      await feedback("That link didn’t work");
      assert.ok(!page.url().includes("#"));
      await connection(/^Connected$/);
      // The other laptop is behind the same address, so check only the saved secret and address
      const answers = [false, true];
      page.removeAllListeners("dialog");
      page.on("dialog", (dialog) => (answers.shift() ? dialog.accept() : dialog.dismiss()));
      const openLink = () => page.evaluate((secret) => { location.hash = `pair=${secret}`; }, second.secret);
      await openLink();
      await until(async () => answers.length === 1 && !page.url().includes("#"), "the question");
      assert.equal(await page.evaluate(() => localStorage.getItem("remote.secret")), laptop.secret);
      await connection(/^Connected$/);
      await openLink();
      await until(async () => !answers.length && !page.url().includes("#"), "the address bar");
      assert.equal(await page.evaluate(() => localStorage.getItem("remote.secret")), second.secret);
      await until(() => laptop.problems.length, "the new room");
      assert.match(laptop.problems[0], /Wrong address/);
      laptop.problems.length = 0;
    });
  } finally {
    await second.close();
  }
});

test("without a link it explains how to link", (t) => phoneTest(t, async ({ page, laptop }) => {
  await page.getByRole("heading", { name: "Link this phone" }).waitFor();
  assert.match(await page.locator("#how-to-link").innerText(), /Settings[\s\S]*Link phone[\s\S]*camera/);
  assert.equal(await page.locator("#remote").isVisible(), false);
  assert.equal(laptop.connections, 0);
}, { pair: false, connected: false }));

test("without a relay address it says so and doesn't connect", { skip: !RELAY.includes("CHANGE-ME") }, async () => {
  const phone = await browser.newContext();
  const page = await phone.newPage();
  const sockets = [];
  page.on("websocket", (socket) => sockets.push(socket.url()));
  await page.goto(`${site.url}#pair=${newSecret()}`);
  await page.getByRole("heading", { name: "Not set up yet" }).waitFor();
  assert.ok(!page.url().includes("#"));
  assert.deepEqual(sockets, []);
  await phone.close();
});

test("works when the browser won't save anything, and says so", async () => {
  const laptop = await Laptop.start();
  const phone = await browser.newContext({ viewport: { width: 390, height: 664 } });
  await phone.addInitScript(() => {
    Object.defineProperty(window, "localStorage", { get() { throw new DOMException("Blocked", "SecurityError"); } });
  });
  const page = await phone.newPage();
  await page.goto(`${site.url}?relay=${laptop.relay}#pair=${laptop.secret}`);
  await page.locator("#connection", { hasText: /^Connected$/ }).waitFor();
  assert.equal(await page.locator("#unsaved").isVisible(), true);
  assert.ok(!page.url().includes("#"));
  await phone.close();
  await laptop.close();
});

test("every button arrives with the right name, arguments and a rising n", (t) => phoneTest(t, async ({ page, laptop, tap, feedback }) => {
  const expected = [];
  const arrived = async (name, direction) => {
    const amount = { scroll: 20, move: 4 }[name];
    expected.push(direction ? { name, args: amount ? { direction, amount } : { direction } } : { name });
    await until(() => laptop.commands.length === expected.length, name);
  };
  for (const name of ["answer", "screenshot", "live", "voice", "toggle", "stop"]) {
    await tap(name);
    await arrived(name);
    await feedback("done");
  }
  for (const [name, direction, label, said] of [["move", "left", "Move left", "Move"], ["move", "up", "Move up", "Move"],
    ["move", "down", "Move down", "Move"], ["move", "right", "Move right", "Move"],
    ["scroll", "up", "Scroll up", "Scroll"], ["scroll", "down", "Scroll down", "Scroll"]]) {
    await page.getByRole("button", { name: label }).tap();
    await arrived(name, direction);
    await feedback(`${said}: done`);
  }
  await page.locator("#more-key").tap();
  for (const [direction, edge] of [["left", "left"], ["right", "right"], ["up", "top"], ["down", "bottom"]]) {
    await page.getByRole("button", { name: `Window to the ${edge}` }).tap();
    await arrived("place", direction);
    await page.locator("#more-feedback", { hasText: "Jump: done" }).waitFor();
  }
  await page.locator("#more-close").tap();
  for (const name of ["restart", "quit"]) {
    await page.locator("#more-key").tap();
    await page.locator(`[data-confirm="${name}"]`).tap();
    await page.locator("#confirm-yes").tap();
    await arrived(name);
    await feedback("done");
  }
  assert.deepEqual(laptop.commands.map(({ name, args }) => (args ? { name, args } : { name })), expected);
  assert.deepEqual(laptop.commands.map(({ n }) => n), expected.map((_, i) => i + 1));
  assert.equal(new Set(laptop.commands.map((command) => command.page)).size, 1);
}, { state: { busy: true } }));

test("the steps can be changed, are remembered, and go when the phone is unlinked", (t) => phoneTest(t, async ({ page, laptop, connection }) => {
  const last = async (count) => { await until(() => laptop.commands.length === count, "the command"); return laptop.commands.at(-1).args; };
  await page.locator("#more-key").tap();
  await page.locator("#scroll-step").fill("10");
  await page.locator("#move-step").fill("12");
  assert.equal(await page.locator("#scroll-value").innerText(), "10% of the answer box");
  assert.equal(await page.locator("#move-value").innerText(), "12% of the screen");
  await page.locator("#more-close").tap();
  await page.reload();
  await connection(/^Connected$/);
  await page.getByRole("button", { name: "Scroll down" }).tap();
  assert.deepEqual(await last(1), { direction: "down", amount: 10 });
  await page.getByRole("button", { name: "Move right" }).tap();
  assert.deepEqual(await last(2), { direction: "right", amount: 12 });
  await page.locator("#more-key").tap();
  await page.locator('[data-confirm="unlink"]').tap();
  await page.locator("#confirm-yes").tap();
  await page.getByRole("heading", { name: "Link this phone" }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.length), 0);
}));

test("the model can be switched from a popup, which shows the one in use", (t) => phoneTest(t, async ({ page, laptop, tap, feedback }) => {
  const models = [{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol (balanced)" }, { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6 (balanced)" }, { id: "x", label: "<img src=x onerror=alert(1)>" }];
  const note = page.locator("#model-key .note");
  await page.locator("#model-key").tap(); // an older laptop app sends no models
  await page.locator("#models-text", { hasText: "No models to choose from" }).waitFor();
  await page.locator("#models-close").tap();
  await laptop.change({ models, model: "gpt-6.2-sol" });
  await page.locator("#model-key .note", { hasText: /^GPT-6.2 Sol$/ }).waitFor();
  await page.locator("#model-key").tap();
  assert.equal(await page.locator("#models-list button").count(), 3);
  assert.equal(await page.locator("#models-list img").count(), 0);
  assert.equal(await page.locator('#models-list [aria-pressed="true"]').innerText(), "GPT-6.2 Sol (balanced)");
  await page.getByRole("button", { name: "Claude Sonnet 5.6" }).tap();
  await until(() => laptop.commands.length === 1, "the command");
  assert.deepEqual([laptop.commands[0].name, laptop.commands[0].args], ["model", { id: "claude-sonnet-5-6" }]);
  assert.equal(await page.locator("#models").evaluate((dialog) => dialog.open), false);
  await feedback("Model: done");
  await laptop.change({ model: "claude-sonnet-5-6" });
  await until(async () => (await note.innerText()) === "Sonnet 5.6", "the new model");
  laptop.reply = () => ({ ok: false, error: "That model has no key on the laptop" });
  await page.locator("#model-key").tap();
  await page.getByRole("button", { name: "GPT-6.2 Sol" }).tap();
  await feedback("Model: That model has no key on the laptop");
}));

test("a tap shows sending, then a tick only after the laptop says so", (t) => phoneTest(t, async ({ page, laptop, key, tap, feedback }) => {
  let finish;
  laptop.reply = () => new Promise((resolve) => { finish = resolve; });
  await tap("answer");
  await feedback("Answer: sending");
  assert.equal(await key("answer").getAttribute("data-result"), "sending");
  await tap("answer"); // A double tap counts once
  await until(() => finish, "the command");
  await page.waitForTimeout(200);
  assert.equal(await key("answer").getAttribute("data-result"), "sending");
  finish({ ok: true, error: "" });
  await feedback("Answer: done");
  assert.equal(await key("answer").getAttribute("data-result"), "ok");
  assert.equal(laptop.commands.length, 1);
}));

test("shows the laptop's own error, and a missing reply after 5 seconds", (t) => phoneTest(t, async ({ laptop, key, tap, feedback }) => {
  laptop.reply = () => ({ ok: false, error: "Show the window first" });
  await tap("screenshot");
  await feedback("Screenshot: Show the window first");
  assert.equal(await key("screenshot").getAttribute("data-result"), "error");
  laptop.reply = () => null;
  const start = Date.now();
  await tap("voice");
  await feedback("Voice: No reply from laptop");
  assert.ok(Date.now() - start > 4500);
  assert.equal(await key("voice").getAttribute("data-result"), "error");
}));

test("taps while offline say Not sent, and are never sent later", (t) => phoneTest(t, async ({ page, laptop, key, tap, feedback, connection }) => {
  laptop.setOnline(false);
  await connection("Laptop offline");
  for (const name of ["answer", "live", "screenshot"]) {
    assert.equal(await key(name).getAttribute("aria-disabled"), "true");
    await tap(name);
    await feedback("Not sent. Laptop offline.");
  }
  laptop.setOnline(true);
  await connection(/^Connected$/);
  await page.waitForTimeout(500);
  assert.deepEqual(laptop.commands, []);
}));

test("no internet has its own message and recovers by itself", (t) => phoneTest(t, async ({ phone, page, laptop, tap, feedback, connection }) => {
  await phone.setOffline(true);
  await connection("No internet");
  await tap("answer");
  await feedback("Not sent. No internet.");
  await phone.setOffline(false);
  await connection(/^Connected$/);
  await page.waitForTimeout(300);
  assert.deepEqual(laptop.commands, []);
}));

test("Live, Voice, Hide and Screenshot show the laptop's state, not a guess", (t) => phoneTest(t, async ({ laptop, key, tap, feedback }) => {
  const shows = (command, pattern) => until(async () => pattern.test(await key(command).innerText()), `${command} ${pattern}`);
  await shows("live", /Live\s+Off/);
  await shows("screenshot", /None waiting/);
  await tap("live");
  await feedback("done");
  await shows("live", /Off/); // Back to the truth once "Done" is gone: nothing changed
  assert.equal(await key("live").evaluate((element) => element.classList.contains("on")), false);
  await laptop.change({ live: "on", recording: true, visible: false, screenshots: 3 });
  await shows("live", /Live\s+On/);
  await shows("voice", /Voice\s+Recording/);
  await shows("toggle", /Show\s+Window/);
  await shows("screenshot", /3 waiting/);
  await laptop.change({ live: "paused", visible: true });
  await shows("live", /Paused/);
  await shows("toggle", /Hide\s+Window/);
}));

test("laptop keys are named after the phone's buttons", async (t) => {
  assert.equal(phoneWording("📸 Screenshot 2 added. Press ⌘K to send."), "📸 Screenshot 2 added. Press Answer to send.");
  assert.equal(phoneWording("🎤 Recording... Press ⌘M again to stop."), "🎤 Recording... Press Voice again to stop.");
  assert.equal(phoneWording("⏳ Press ⌘G to stop Live first."), "⏳ Press Live to stop Live first.");
  assert.equal(phoneWording("Ready. Press ⌘J to type."), "Ready.");
  assert.equal(phoneWording("Another app is using ⌘K, ⌘G, so they don't work here. Quit that app."), "");
  assert.equal(phoneWording("Nothing to change"), "Nothing to change");
  await phoneTest(t, async ({ page, laptop, tap, feedback }) => {
    await page.locator("#status", { hasText: "Press Answer to send." }).waitFor();
    laptop.reply = () => ({ ok: false, error: "Press ⌘G to stop Live first." });
    await tap("voice");
    await feedback("Voice: Press Live to stop Live first.");
  }, { state: { status: "📸 Screenshot 1 added. Press ⌘K to send." } });
});

test("Restart and Quit ask first", (t) => phoneTest(t, async ({ page, laptop }) => {
  for (const name of ["restart", "quit"]) {
    await page.locator("#more-key").tap();
    await page.locator(`[data-confirm="${name}"]`).tap();
    await page.locator("#confirm-title", { hasText: /\?$/ }).waitFor();
    await page.locator("#confirm-no").tap();
    await page.locator("#more-close").tap();
  }
  await page.waitForTimeout(200);
  assert.deepEqual(laptop.commands, []);
}));

test("unlinking forgets the secret", (t) => phoneTest(t, async ({ page, laptop }) => {
  await page.locator("#more-key").tap();
  await page.locator('[data-confirm="unlink"]').tap();
  await page.locator("#confirm-yes").tap();
  await page.getByRole("heading", { name: "Link this phone" }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  const { connections } = laptop;
  await page.reload();
  await page.getByRole("heading", { name: "Link this phone" }).waitFor();
  await page.waitForTimeout(300);
  assert.equal(laptop.connections, connections);
}));

test("fits every size, with large buttons that don't move", async (t) => {
  for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 664 }, { width: 568, height: 320 }, { width: 844, height: 390 }]) {
    await phoneTest(t, async ({ page, laptop, key }) => {
      const boxes = () => page.locator(".key").evaluateAll((all) => all.map((key) => {
        const { x, y, width, height, right, bottom } = key.getBoundingClientRect();
        return { x, y, width, height, fits: right <= innerWidth && bottom <= innerHeight, text: key.scrollWidth <= key.clientWidth };
      }));
      const before = await boxes();
      const size = `${viewport.width}x${viewport.height}`;
      for (const box of before) assert.ok(box.fits && box.text && box.width >= 48 && box.height >= 48, `${size} ${JSON.stringify(box)}`);
      const [answer, live] = before.slice(-2);
      assert.ok(live.y === answer.y && live.x > answer.x, "Live is at the bottom right");
      const areas = before.map((box) => box.width * box.height);
      assert.equal(Math.max(...areas), areas.at(-2), "Answer is the largest");
      await laptop.change({ status: "🧪 Testing the code with a long status line that needs more than one row", busy: true });
      await key("stop").waitFor();
      assert.deepEqual(await boxes(), before);
      await page.locator("#more-key").tap();
      const small = await page.locator("dialog button:visible").evaluateAll((all) => all.filter((element) => element.offsetHeight < 48 || element.offsetWidth < 48).length);
      assert.equal(small, 0);
    }, { viewport });
  }
});

test("Stop is there only while the laptop is busy", (t) => phoneTest(t, async ({ laptop, key }) => {
  const shown = (value) => until(async () => (await key("stop").isVisible()) === value, `Stop ${value}`);
  await shown(false);
  await laptop.change({ busy: true });
  await shown(true);
  await laptop.change({ busy: false });
  await shown(false);
}));

test("questions and answers are never shown, and text can't become part of the page", (t) => phoneTest(t, async ({ page, laptop }) => {
  await laptop.change({ question: "PRIVATE", answer: { id: 1, text: "PRIVATE", writing: false }, heard: "PRIVATE", status: "<img src=x onerror=alert(1)>" });
  await page.locator("#status", { hasText: "<img" }).waitFor();
  assert.ok(!(await page.content()).includes("PRIVATE"));
  assert.equal(await page.locator("#status *").count(), 0);
  laptop.reply = () => ({ ok: false, error: "<img src=x onerror=alert(1)>" });
  await page.locator('[data-command="answer"]').tap();
  await page.locator("#feedback", { hasText: "<img" }).waitFor();
  assert.equal(await page.locator("#feedback *").count(), 0);
}));

test("catches up after a dropped connection and a lost update", (t) => phoneTest(t, async ({ page, laptop, key, connection }) => {
  laptop.accepts = false;
  laptop.drop();
  await connection("Connecting");
  await laptop.change({ live: "on" });
  laptop.accepts = true;
  await connection(/^Connected$/);
  await until(async () => /On/.test(await key("live").innerText()), "Live on");
  await laptop.change({ screenshots: 4 }, { lose: true });
  await laptop.change({ status: "Ready" });
  await until(async () => /4 waiting/.test(await key("screenshot").innerText()), "the lost update");
}));
