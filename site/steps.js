// How far one tap scrolls or moves the window, in percent. Remembered on this phone.
const STORE = "remote-steps";
const DEFAULTS = { scroll: 20, move: 4 };

let steps = { ...DEFAULTS };
try {
  const saved = JSON.parse(localStorage.getItem(STORE));
  for (const name of Object.keys(DEFAULTS)) {
    if (Number.isInteger(saved?.[name]) && saved[name] >= 1 && saved[name] <= 100) steps[name] = saved[name];
  }
} catch {
  // Nothing saved, or this browser doesn't allow it
}

/** Undefined for buttons that have no step, such as jumping to an edge */
export const getStep = (name) => steps[name];

export function setStep(name, value) {
  steps[name] = value;
  try { localStorage.setItem(STORE, JSON.stringify(steps)); } catch { /* kept until the page closes */ }
}

export function clearSteps() {
  steps = { ...DEFAULTS };
  try { localStorage.removeItem(STORE); } catch { /* nothing was saved */ }
}
