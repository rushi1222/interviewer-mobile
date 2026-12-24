# interviewer-mobile

A phone companion for a private desktop app. The phone can press the app's buttons and shows whether each one is on. It never receives questions or answers.

- `site/`: the website the phone opens, published with GitHub Pages.
- `relay/`: a small Cloudflare Worker that passes messages between the laptop and the phone.
- `tests/`: tests for both.

The desktop app itself isn't in this repository.

## Pairing and encryption

1. The laptop makes a random 32-byte secret and shows it as a QR code.
2. The phone opens the link in the code. The secret is in the part after `#`, which browsers don't send to any server. The page saves it on the phone and removes it from the address bar.
3. Both sides derive two things from the secret with HKDF-SHA-256: a room name, so the relay can match them up, and an AES-256-GCM key, which never leaves the two devices.
4. Every message is encrypted with that key. Changed messages, and messages sent back as if from the other side, are refused.

Anyone who sees the QR code can link their own phone. Unlink on the laptop makes the old secret useless. The code itself doesn't expire, so don't share a picture of it.

The secret is kept in the browser's storage, which every GitHub Pages site under the same account name shares. Don't publish untrusted pages under that account.

## What the relay can and can't see

It can see room names, IP addresses, whether a laptop or phone is connected, and the time and size of messages. It can't see what is in them, and it can't make up a command, because it never has the key.

It stores nothing, and its logs are turned off. Only the published website, or a client that isn't a browser, can connect. A room takes one laptop and three phones; a newer one replaces the oldest.

## Run it locally

Needs Node 22.19 or newer.

```sh
npm ci
npx playwright install chromium
npm test
```

To run only the relay, accepting pages from `localhost`:

```sh
npx wrangler dev --config relay/wrangler.toml --var ALLOW_LOCAL:1
```

## Publishing

A push to `main` runs the tests. If they pass, the relay goes to Cloudflare and `site/` goes to GitHub Pages. If they fail, nothing is published.

First time:

1. In Settings > Pages, set the source to **GitHub Actions**.
2. In the Cloudflare dashboard, open Workers & Pages once, so the account has a `workers.dev` subdomain.
3. Add the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
4. Push. The relay is published, and the site job stops because it doesn't know the relay's address yet.
5. Copy the address from the relay job into `site/config.js`, starting with `wss://`, and push again.
