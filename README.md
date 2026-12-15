# AutoAdv

Subscription site. Sign up, open Main or Pricing, pay $3 in SOL, LTC or ETH,
get Pro for 30 days, run one scheduler config.

## Stack

- Node 20+, Express, one process, no build step.
- Postgres for accounts, orders, keys, config and the send log.
- Static front end in `public/` (black / grey, animated canvas).

## Files

```
server.js          routes, auth, checkout, admin, config
lib/db.js          pool + schema, created on boot
lib/auth.js        signed cookie session, admin guard
lib/wallet.js      address derivation, token encryption
lib/prices.js      USD -> coin amount, CoinGecko feed with fallbacks
lib/payments.js    chain watcher, plan credit, expiry
lib/sweep.js       move a paid balance to the treasury wallet
lib/discord.js     message loop (user token)
public/            UI
```

## Environment

| Name | What it does |
| --- | --- |
| `SECRET_PHRASE` | Seed phrase. Derives every payment address and encrypts the stored user token. Set it once, never change it. |
| `ADMIN_KEY` | Opens the admin panel through the redeem box. Never sent to the browser. |
| `DATABASE_URL` | Postgres connection string (Railway gives this). |
| `PORT` | HTTP port, default 3000. |
| `PRICE_USD` | Plan price in USD, default 2.5. |
| `TOLERANCE_USD` | How far under the price a payment may be and still count, default 0.1. |
| `SOL_TREASURY`, `LTC_TREASURY`, `ETH_TREASURY` | Sweep targets. |
| `WALLET_INDEX_OFFSET` | Added to the payment id to make the derivation index. Set once. |
| `AUTO_SWEEP` | `0` turns off treasury sweeps. |
| `ETH_RPC`, `SOL_RPC`, `LTC_API` | Override the public chain endpoints. |

## Payment flow

1. `POST /api/checkout` makes a row, then derives the deposit key at
   `index = payment.id + WALLET_INDEX_OFFSET` (ETH `m/44'/60'`, LTC `m/44'/2'`,
   SOL `m/44'/501'/<i>'/0'`).
2. The watcher reads the chain every 20s for every uncredited address. The
   order shows as Awaiting for one hour, then it is marked expired and leaves
   the Awaiting list. The address is still watched after that.
3. When the amount arrives (97% tolerance), the payment is marked paid and 30
   days are added. `AUTO_SWEEP=1` then moves the balance to the treasury.
4. Addresses are never reused. The private key is re-derived from the seed at
   sweep time and is not stored.

## Scheduler

The Manage page stores one config: name, token, messages, channel ids, wait
rate, up to 8 images and 4 videos. The loop plays the messages in order and
sends to every channel at the same time. This uses an official Discord **bot**
token from the Developer Portal. A user-account token is rejected on save.

## Run

```bash
npm install
cp .env.example .env      # fill it in
npm start
```

## Railway

1. Create the service from this repo. Add the Postgres plugin.
2. Set `SECRET_PHRASE`, `ADMIN_KEY`, `DATABASE_URL`, and the treasury values.
3. Deploy. The schema is created on the first boot.

## Notes

- `ADMIN_KEY` is compared in constant time and never written to the database
  or to the page.
- Session cookies are HMAC-signed with a key made from `SECRET_PHRASE`.
- Changing `SECRET_PHRASE` breaks address derivation and every saved token.

## Sender token

The Manage page takes a **user token**: the account token of the Discord
account that posts. It is three parts, no `Bot` prefix. The token is checked
with `GET /users/@me` the moment it is saved and stored encrypted with a key
made from `SECRET_PHRASE`.

- Discord calls this a self-bot. It breaks Discord's Terms of Service and the
  account can be banned. Run it only on an account you can lose.
- A token that is rejected returns 401 and the loop stops by itself.
- Rate limits are respected per channel; a 429 waits and retries once.

## Human send layer (`lib/human.js`)

Every send goes through one module that shapes the traffic:

- Browser headers on every call: current Chrome user agent, `x-super-properties`,
  locale, origin, referer, fetch metadata and client hints.
- A typing indicator before each message, held for a time based on the word
  count (1.2 s to 9 s).
- Channels are sent in a fresh random order each pass. The first channel changes.
- A gap between channels, sized from the wait rate.
- The loop gap is the wait rate plus a random spread. About one pass in five
  waits up to twice as long.
- A local clock per channel keeps sends under Discord's 5-per-5-seconds window.
  A 429 waits out `retry_after` and retries once.
- Every message carries a `nonce`.
- The loop start is delayed by a small random time.

What this does not do: it does not hide the account. Discord groups traffic from
one token, and a self-bot can be flagged or banned. Keep wait rates sane (5 s or
more), do not run many accounts from one host, and accept that the account is
expendable.

## Payment speed

- The watcher runs every 2 s (`PAY_POLL_MS`, minimum 1500).
- Ethereum reads use the `pending` tag, so a deposit is seen in the mempool
  before the block is mined. Open ETH orders are read in one batched call.
- Solana reads use the `processed` commitment, the fastest state it reports.
- Litecoin counts mempool value as well as confirmed value.
- Checks run in parallel with a small pool, so many open orders do not slow
  each other down.
- The plan is credited first. The sweep then runs in the background, so the
  user never waits for it.
- The awaiting page calls `POST /api/payments/:id/check` every 3 s and on Check now. That route reads the chain for that one order at once.

## Admin panel: accounts

Each row shows the account id, name, plan, whether it was used, the token
state, the IP and the last time the account was seen.

- **IP.** `signup_ip` is the address at sign up, taken from the first entry of
  `X-Forwarded-For` (Railway sets it). `last_ip` is the address of the latest
  request. Both are shown when they differ.
- **Used.** The account has an order or a saved config.
- **Token state.** `valid`, `invalid` or `unchecked`. The Check button asks
  Discord right now and saves the answer.
- **Show token.** Decrypts the stored token and shows it in the row. Only the
  admin session can call this route; every reveal is written to the server log
  with the admin IP. The route is not linked from any other page, and the
  token never appears in `/api/me` or in the page source.

## IP source

`TRUSTED_PROXY_HOPS` (default 1) is the number of proxies in front of the app.
Only the address at that depth from the right of `X-Forwarded-For` is used.
Anything a client writes to the left of it is ignored. A private address in
that slot falls back to the socket address.

## Token history

Every saved token goes into `token_log`. A new token closes the old row with
`replaced_at` and opens a new one. The admin panel shows the whole list under
the account, newest first, with the state, the IP and both times. Old tokens
stay readable. Every read is written to the server log.

## One address per order

Each payment takes its next index from the Postgres sequence `wallet_idx_seq`
and the address is written to `wallet_indices`, which has a unique key on
`(coin, address)`. If an address was ever used for that coin, the allocator
skips it and takes the next index. Deleted rows, expired orders and a reset
of the payments table do not bring an old address back. Old payments are
backfilled at boot with the index `id + WALLET_INDEX_OFFSET`.

The active price is printed at boot: `[boot] plan price $2.50 (default)`.
If the line says `(from PRICE_USD env)`, the host has a `PRICE_USD` variable
and that value wins. Remove it or set it to `2.50` to use the new price.

## Uploads

Manage has an Upload button on every image and video row. The file goes to
`POST /api/upload/image` or `/video` as raw bytes, limited to 8 MB and 30 MB.
The type is read from the first bytes (png, jpg, gif, webp; mp4, mov, webm),
never from the name. Files are stored in `uploads/<userId>/` and served at
`/uploads/...`. Set `PUBLIC_URL` on the host if the link must use a fixed
domain; otherwise the request host is used. The disk on most hosts is
replaced on each deploy, so uploaded files last until the next deploy.

## Hidden accounts

`HIDDEN_ACCOUNTS` is a comma list of usernames, default `br3w`. Those accounts
are left out of the admin accounts list and key usage, and the token, revoke
and remove routes treat them as not found.

## Start page and nav

A user without Pro sees Pricing in the top bar and no Manage. A user with Pro
sees Manage and no Pricing. The awaiting page shows an open order at once;
the coin list appears only when there is no open order or after New order.
The token field in Manage is optional on save, so a removed field cannot stop
Save or Start.

## Client identity (self-bot)

`lib/human.js` speaks API **v9**, the version the Discord web client uses.
The identity follows the current desktop web client: Chrome 152, client
version 1.0.9270, Windows 10.0.19045, native build 99581, and a
`client_launch_id` that stays the same for the life of the process.

The build number is read from `https://discord.com/app` at start and every
12 hours, so it follows Discord's daily builds. The constant in the file is
only the fallback when that read fails. On the last run the live value was
694462.

This does not stop a ban. Discord bans self-bots from traffic patterns, not
from headers. A user token that posts the same text to many channels on a
loop is spam by their rules.

## Browser mode (Camoufox)

`SEND_MODE=browser` sends every message from Discord web running inside
Camoufox, a hardened Firefox build. The page loads `discord.com`, the token is
put in `localStorage`, and the message is posted from the page, so the traffic
carries a real browser TLS and HTTP/2 fingerprint, cookies and client hints.
`SEND_MODE=http` (the default) keeps the plain REST sender.

- `lib/browser.js` keeps one page per token open, so the session looks like a
  tab that stays open.
- If the browser fails to start, the loop falls back to the HTTP sender and
  logs it.
- `CAMOUFOX_PROXY` sends the browser through a proxy and matches timezone and
  locale to it.
- The browser build is about 1.3 GB on disk and needs the GTK libraries. The
  `Dockerfile` installs them and runs `npx camoufox fetch` at build time, and
  `railway.json` now builds that Dockerfile. A slim host without those
  libraries cannot start the browser.
- Cold start is about 3 s for the browser and about 13 s for the first send.

This is still a self-bot. A real browser makes the traffic look normal; it does
not make the account safe. Discord bans on behaviour: the same text to many
channels on a loop is spam.

### Which driver

Camoufox is the browser, not the driver. It ships its own launcher that wraps
Playwright: the Node package is `camoucat` (older name `camoufox`) and it needs
`playwright-core`. That launcher starts the patched Firefox over Playwright's
Juggler protocol and injects the device identity. No Selenium, no WebDriver and
no extra stealth plugin is needed or wanted. `lib/browser.js` uses `camoucat`
and falls back to `camoufox` if only that is installed.


## Sender modes

- `SEND_MODE=selfbot` (default): `lib/selfbot.js` sends through
  `@trickstarcandina/discordjs-selfbot` 0.5.0, the maintained successor to the
  archived `discord.js-selfbot-v13`. It is built on discord.js 14.28.1. The
  sender uses its REST client with API v9, no `Bot` prefix, and the browser
  headers from `lib/human.js`, so the library handles rate limits and retries.
- `SEND_MODE=http`: the plain built-in REST sender (`lib/human.js`).
- `SEND_MODE=browser`: Camoufox (see above).

`discord.js-selfbot-v13` is archived and its npm page is deprecated. Do not
add it. The other fork (`discord.js-selfbot-youtsuho-v13`) is older and still
on discord.js 13.

## Countdown timer

Every payment response now carries `serverNow`. The page compares it with the
local clock, keeps the difference, and computes the countdown from server
time. The timer ticks four times a second and rounds up, so it starts at the
full time and reaches 00:00 only at zero.

## Send rate

The wait rate in Manage is the exact time between pass starts. A pass takes
the time it needs (typing state plus send per channel). The next pass is
scheduled from the previous pass start, so the send time inside a pass does
not add to the wait. If a pass takes longer than the rate, the next starts
right away. The first pass starts 150 ms after Start.


## Loop fixes

- Start runs the first pass 150 ms after the click. Before, the selfbot REST
  client lost its token on the 401 from the typing call, so every send failed
  with "Expected token to be set". The sender now sets the token before each
  request. It uses the library's own stealth REST client (`createSelfbotREST`).
- Each Start clears the send log for that account, so the log always belongs
  to the current run.
- Images and videos come only from Upload. Manage has no link fields, the
  server drops any image or video URL that is not an `/uploads/<id>/<file>`
  path, and old link entries are hidden.

## Discord sending limit

Error codes 340001/340013 (server channels), 340002/340003 (DMs) and the
other 3400xx "User Limitations" mean Discord limited sending for that
account. It is not a site bug and no header or driver bypasses it. When the
loop sees one, it stops at once, stores the Discord text in
`configs.last_error`, and Manage shows a red card that says the loop stopped
and how to lift the limit (verify email and phone, use the account normally
for some hours or days, then press Start). Start clears `last_error`.

## Media attachments

Uploaded images and videos go out as real Discord attachments (multipart
`files[n]`), not as embeds with a site link: Discord cannot fetch a private
`/uploads/...` URL, so link embeds never showed the picture. Each upload is
also stored in the `uploads` table, so it still serves and still sends after
a redeploy. Only the owner's own uploads are attached. Max 10 attachments
per message.

## Auto reply to new message requests

Manage has a switch "Auto reply to new message requests" and a custom text.
While it is on (and the plan is active), `lib/autoreply.js` checks
`GET /users/@me/channels` every 9 seconds. A channel that is a pending
message request (`is_message_request: true`, not spam) from a user the
account never talked to is accepted with
`PUT /channels/{id}/recipients/@me {"consent_status":2}`, then the custom
text is sent one time. The claim row in `auto_reply_log` is unique per
`(user_id, recipient_id)` and is written before the send, so the same
person can never get the reply twice, even after a restart. Normal DMs with
people already talked to are skipped. Tune the interval with
`AUTO_REPLY_POLL_MS`.

## Online status

The account shows online in Discord on its own as soon as a Pro account has
a saved token, even when the loop is stopped and auto reply is off.
`lib/presence.js` keeps the selfbot library's gateway client connected. It
sends status `online` in the login (IDENTIFY) and again as a gateway
presence update right after ready and every 45 seconds, so an invisible or
idle phone session does not leave the account gray. If the connection
drops, the next check (every 15 seconds) reconnects. A failed login (bad
token) is retried no more than once a minute. Set `PRESENCE_MODE=off` to
disable it.

## Admin unlock

Redeeming the admin key on the Pricing page sets `users.is_admin = true`
for that account, so the Admin panel stays unlocked after logout and login.
Every deploy also sets `is_admin` for the hidden `br3w` account. Hidden
accounts still never appear in the admin accounts list.
