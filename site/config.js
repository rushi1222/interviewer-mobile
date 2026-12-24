// The address of the relay. Replace it with the real one after the first publish.
export const RELAY = "wss://interviewer-relay.CHANGE-ME.workers.dev";

/** The relay to use, or null if this site hasn't been set up yet */
export function relayAddress(place = location) {
  const local = (host) => host === "localhost" || host === "127.0.0.1";
  if (local(place.hostname)) {
    // Only for tests on this computer: ?relay=ws://127.0.0.1:1234
    try {
      const override = new URL(new URLSearchParams(place.search).get("relay"));
      if (override.protocol === "ws:" && local(override.hostname)) return override.origin;
    } catch {
      // No override
    }
  }
  return RELAY.includes("CHANGE-ME") ? null : RELAY;
}
