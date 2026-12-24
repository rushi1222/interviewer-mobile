// The laptop writes its messages for someone at its keyboard. These are the same keys on the phone.
const KEYS = { K: "Answer", H: "Screenshot", G: "Live", M: "Voice", B: "Hide", I: "Restart", U: "Quit" };

/** Names the phone's button instead of a ⌘ key, and leaves out sentences that only help at the laptop */
export function phoneWording(text) {
  if (!text.includes("⌘")) return text;
  if (/another app is using/i.test(text)) return "";
  return text.replace(/⌘([A-Z])\b/g, (key, letter) => KEYS[letter] ?? key)
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !sentence.includes("⌘"))
    .join(" ");
}
