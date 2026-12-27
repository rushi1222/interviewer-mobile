import { Connection } from "./connection.js";
import { relayAddress } from "./config.js";
import { forgetSecret, getSecret, pairing, pairingProblem } from "./pairing.js";
import { clearSteps, getStep, setStep } from "./steps.js";
import { phoneWording } from "./wording.js";

const REDRAW = 100; // At most one redraw in this many milliseconds
const SHOW_OK = 2500;
const SHOW_ERROR = 6000;

const $ = (id) => document.getElementById(id);
const button = (command) => document.querySelector(`[data-command="${command}"]`);
const more = $("more");
const modelsPanel = $("models");

const STATUS = {
  connecting: "Connecting",
  connected: "Connected",
  "laptop-offline": "Laptop offline",
  "no-internet": "No internet",
  replaced: "Disconnected",
};
const NAMES = {
  answer: "Answer", screenshot: "Screenshot", live: "Live", voice: "Voice", toggle: "Window",
  move: "Move", place: "Jump", scroll: "Scroll", stop: "Stop", restart: "Restart", quit: "Quit", model: "Model",
};
const LIVE = { off: "Off", starting: "Starting", on: "On", paused: "Paused" };
const CONFIRM = {
  restart: { title: "Restart the app?", text: "It closes and opens again on the laptop.", yes: "Restart" },
  quit: { title: "Quit the app?", text: "You can only open it again on the laptop.", yes: "Quit" },
  unlink: { title: "Unlink this phone?", text: "To use it again, scan a new code on the laptop.", yes: "Unlink" },
};

let connection = null;

// ---- Which page to show ----

function open() {
  connection?.stop();
  connection = null;
  resetScreen();
  const relay = relayAddress();
  const secret = getSecret();
  if (!relay || !secret) {
    showNotice(relay, secret);
    return;
  }
  $("notice").hidden = true;
  $("remote").hidden = false;
  $("unsaved").hidden = pairingProblem !== "not-saved";
  connection = new Connection({ relay, secret });
  connection.addEventListener("status", drawStatus);
  connection.addEventListener("state", redrawSoon);
  connection.start().catch(() => {
    $("connection").textContent = "This browser is too old for this page";
  });
  drawStatus();
  draw();
  if (pairingProblem === "bad-link") say("", "That link didn’t work. Still using the old one.", "error");
}

function showNotice(relay, secret) {
  $("remote").hidden = true;
  $("notice").hidden = false;
  $("how-to-link").hidden = !relay;
  $("notice-unlink").hidden = Boolean(relay) || !secret;
  if (!relay) {
    $("notice-title").textContent = "Not set up yet";
    $("notice-text").textContent = "This site doesn’t have its connection address yet.";
  } else if (pairingProblem === "bad-link") {
    $("notice-title").textContent = "That link didn’t work";
    $("notice-text").textContent = "Make a new code and scan it again.";
  } else {
    $("notice-title").textContent = "Link this phone";
    $("notice-text").textContent = "Use this phone to control the app on your laptop.";
  }
}

function resetScreen() {
  if (more.open) more.close();
  if (modelsPanel.open) modelsPanel.close();
  clearTimeout(drawTimer);
  drawTimer = null;
  for (const [element, clear] of clearers) {
    clearTimeout(clear);
    delete element.dataset.result;
  }
  clearers.clear();
  waiting.clear();
  say("", "", "");
}

function unlink() {
  forgetSecret();
  clearSteps();
  drawSteps();
  open();
}

// ---- What the laptop says ----

let drawTimer = null;
let drawnAt = 0;

function redrawSoon() {
  drawTimer ??= setTimeout(draw, Math.max(0, drawnAt + REDRAW - performance.now()));
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function drawStatus() {
  if (!connection) return;
  const { status, detail } = connection;
  setText($("connection"), detail ? `${STATUS[status]}. ${detail}` : STATUS[status]);
  $("remote").dataset.connection = status;
  for (const element of document.querySelectorAll("[data-command]")) {
    element.setAttribute("aria-disabled", String(status !== "connected"));
  }
  $("model-key").setAttribute("aria-disabled", String(status !== "connected"));
  redrawSoon();
}

function draw() {
  clearTimeout(drawTimer);
  drawTimer = null;
  drawnAt = performance.now();
  if (!connection) return;
  const connected = connection.status === "connected";
  const { status = "", busy = false } = connection.state ?? {};
  setText($("status"), connected ? phoneWording(status) : "");
  button("stop").hidden = !(busy && connected);
  for (const command of ["screenshot", "live", "voice", "toggle"]) drawKey(command);
  drawModels();
}

/** The second line of a button and its lamp: always what the laptop last said, never a guess */
function drawKey(command) {
  const key = button(command);
  const state = connection?.state;
  const known = Boolean(state) && connection.status === "connected";
  let note = "";
  let on = false;
  if (command === "screenshot") {
    note = state?.screenshots ? `${state.screenshots} waiting` : "None waiting";
    on = state?.screenshots > 0;
  } else if (command === "live") {
    note = LIVE[state?.live];
    on = state?.live === "on";
    key.classList.toggle("half", known && (state.live === "starting" || state.live === "paused"));
  } else if (command === "voice") {
    note = state?.recording ? "Recording" : "Off";
    on = state?.recording;
  } else if (command === "toggle") {
    setText(key.querySelector(".name"), !state || state.visible ? "Hide" : "Show");
    note = "Window";
    on = state?.visible;
  }
  key.classList.toggle("on", known && Boolean(on));
  const result = { sending: "Sending", ok: "Done", error: "Failed" }[key.dataset.result];
  setText(key.querySelector(".note"), result ?? (state || command === "toggle" ? note : ""));
}

// ---- Models ----

// "Claude Sonnet 5.6 (balanced)" is too long for the button
const shortName = (label) => label.replace(/\s*\(.*\)$/, "").replace(/^Claude\s+/, "");
let listed = "";

function drawModels() {
  const { model = "", models = [] } = connection?.state ?? {};
  const result = { sending: "Sending", ok: "Done", error: "Failed" }[$("model-key").dataset.result];
  setText($("model-key").querySelector(".note"), result ?? shortName(models.find(({ id }) => id === model)?.label ?? ""));
  setText($("models-text"), models.length ? "Used from the next answer on." : "No models to choose from. Update the laptop app, or add a key there.");
  // Only rebuilt when the list changes, so a button never moves away under a finger
  const now = JSON.stringify(models);
  if (now !== listed) {
    listed = now;
    $("models-list").replaceChildren(...models.map(({ id, label }) => {
      const choice = document.createElement("button");
      choice.type = "button";
      choice.textContent = label;
      choice.dataset.model = id;
      choice.addEventListener("click", () => {
        modelsPanel.close();
        press($("model-key"), "model", { id });
      });
      return choice;
    }));
  }
  for (const choice of $("models-list").children) choice.setAttribute("aria-pressed", String(choice.dataset.model === model));
}

$("model-key").addEventListener("click", () => {
  if (connection?.status !== "connected") return say("", `Not sent. ${STATUS[connection?.status] ?? "Not connected"}.`, "error");
  drawModels();
  modelsPanel.showModal();
});
$("models-close").addEventListener("click", () => modelsPanel.close());
modelsPanel.addEventListener("click", (event) => {
  if (event.target === modelsPanel) modelsPanel.close();
});

// ---- Buttons ----

const clearers = new Map();
const waiting = new Set();
let sayTimer = null;

/** One line about the last tap, both on the page and in the More panel */
function say(command, text, kind) {
  clearTimeout(sayTimer);
  for (const id of ["feedback", "more-feedback"]) {
    const element = $(id);
    setText(element, command && text ? `${NAMES[command]}: ${text}` : text);
    element.dataset.kind = kind;
  }
  if (kind === "ok" || kind === "error") {
    sayTimer = setTimeout(() => say("", "", ""), kind === "ok" ? SHOW_OK : SHOW_ERROR);
  }
}

function mark(element, result) {
  clearTimeout(clearers.get(element));
  element.dataset.result = result;
  if (result !== "sending") {
    clearers.set(element, setTimeout(() => {
      delete element.dataset.result;
      clearers.delete(element);
      drawNotes();
    }, result === "ok" ? SHOW_OK : SHOW_ERROR));
  }
  drawNotes();
}

function drawNotes() {
  const answer = button("answer");
  setText(answer.querySelector(".note"), { sending: "Sending", ok: "Done", error: "Failed" }[answer.dataset.result] ?? "");
  for (const command of ["screenshot", "live", "voice", "toggle"]) drawKey(command);
  drawModels();
}

let lastTap = 0;

async function press(element, command, args) {
  // One at a time, so a double tap doesn't take two screenshots. Moving and scrolling can repeat.
  if (!args && waiting.has(command)) return;
  const current = connection;
  if (!current) return;
  lastTap += 1;
  const tap = lastTap;
  if (current.status !== "connected") {
    mark(element, "error");
    say("", `Not sent. ${STATUS[current.status]}.`, "error");
    return;
  }
  waiting.add(command);
  mark(element, "sending");
  say(command, "sending", "sending");
  const { ok, error } = await current.command(command, args);
  if (connection !== current) return;
  waiting.delete(command);
  mark(element, ok ? "ok" : "error");
  // Only the newest tap gets the line of text, unless an older one went wrong
  if (tap === lastTap || !ok) say(command, ok ? "done" : phoneWording(error) || "That didn’t work", ok ? "ok" : "error");
}

for (const element of document.querySelectorAll("[data-command]")) {
  const { command, direction } = element.dataset;
  element.addEventListener("click", () => press(element, command, direction && { direction, amount: getStep(command) }));
}

// ---- How far one tap goes ----

function drawSteps() {
  for (const slider of document.querySelectorAll("[data-step]")) {
    const { step } = slider.dataset;
    slider.value = getStep(step);
    setText($(`${step}-value`), `${slider.value}% of the ${step === "scroll" ? "answer box" : "screen"}`);
  }
}
for (const slider of document.querySelectorAll("[data-step]")) {
  slider.addEventListener("input", () => {
    setStep(slider.dataset.step, Number(slider.value));
    drawSteps();
  });
}
drawSteps();

// ---- More ----

let confirming = null;

function showConfirm(action) {
  confirming = action;
  $("more-main").hidden = Boolean(action);
  $("confirm").hidden = !action;
  more.setAttribute("aria-labelledby", action ? "confirm-title" : "more-title");
  if (!action) return;
  $("confirm-title").textContent = CONFIRM[action].title;
  $("confirm-text").textContent = CONFIRM[action].text;
  $("confirm-yes").textContent = CONFIRM[action].yes;
  $("confirm-no").focus();
}

$("more-key").addEventListener("click", () => {
  showConfirm(null);
  more.showModal();
});
$("more-close").addEventListener("click", () => more.close());
more.addEventListener("click", (event) => {
  if (event.target === more) more.close(); // The dimmed part around it
});
for (const element of document.querySelectorAll("[data-confirm]")) {
  element.addEventListener("click", () => showConfirm(element.dataset.confirm));
}
$("confirm-no").addEventListener("click", () => {
  const from = document.querySelector(`[data-confirm="${confirming}"]`);
  showConfirm(null);
  from.focus();
});
$("confirm-yes").addEventListener("click", () => {
  const action = confirming;
  more.close();
  if (action === "unlink") unlink();
  else press($("more-key"), action);
});
$("notice-unlink").addEventListener("click", unlink);

// ---- Coming back to the page ----

const wake = () => {
  if (document.visibilityState === "visible") connection?.wake();
};
document.addEventListener("visibilitychange", wake);
addEventListener("pageshow", wake);
addEventListener("online", wake);
addEventListener("offline", () => connection?.offline());
pairing.addEventListener("change", open);

open();
