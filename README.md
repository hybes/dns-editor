# DNS Manager

A self-hosted Cloudflare DNS control centre built with Nuxt 4 and Nuxt UI. It provides a focused interface for browsing zones, creating and editing DNS records, managing imports and exports, and accessing supported Cloudflare security tools. The **Console** exposes the 3,020 API commands in [Cloudflare CLI 1.0](https://developers.cloudflare.com/changelog/post/2026-12-08-general-availability/). The zone and account pages use the same catalogue.

## Requirements

- Node.js `22.22.3+`, `24.15.0+`, or `26+`
- npm 11+
- A Cloudflare API token with access to the accounts, zones, and features you intend to manage
- `OPENAI_API_KEY` for the optional AI DNS editor and AI domain ideas
- For catalogue maintenance, Git and a Node version supported by cf 1.0 (22.23+, 24.22+ or 26.12+ on those release lines)

People sign in with a DNS Manager account (a username and password). Each account adds its own Cloudflare API tokens, called connections, which the server stores in a SQLite database, encrypted with AES-256-GCM, and never sends back to the browser. Passwords are stored as scrypt hashes, and sessions are HttpOnly cookies. Anyone who can reach the site can create an account, and each account only sees the connections it adds. Self-host the app in an environment you trust.

## Setup

Install the exact dependency tree from the lockfile:

```bash
npm ci
```

Start the development server at `http://localhost:3000`:

```bash
npm run dev
```

## Using the app

Create an account on the sign-up page, then add a Cloudflare connection. **Cloudflare connections** in the account menu at the bottom of the sidebar lists them, and adds, renames or removes them. With several connections, such as one per Cloudflare login, their zones appear together, and each request uses the first connection that can see the zone or account it's about. New connections go first; **Use first** on the connections page changes the priority when tokens overlap. **Your account** changes the password, which also signs out the account's other sessions.

The easiest way to get a token is to let the app make one. **Create a set-up token in Cloudflare** on the connections page opens Cloudflare's token form with the one permission that needs (User API Tokens Edit, as in Cloudflare's **Create Additional Tokens** template); create it and paste it on the connections page. The app then offers to create a token called DNS Manager for all your accounts and zones, with either every permission its pages use or every Cloudflare permission (for the Console), verifies it can list zones, saves it as the first connection and then deletes the one-off token. Failed verification adds no connection and keeps the set-up token available to try again. The permissions it asks for are listed in [`shared/utils/cloudflare.js`](shared/utils/cloudflare.js) and matched to Cloudflare's permission groups by name when the token is made. The connections page also has a link that fills in Cloudflare's token form, for choosing permissions by hand.

- The **sidebar** lists your zones through a zone switcher and shows the current zone's pages. A page the token can't use because of a missing permission, or because R2 isn't turned on, shows with a lock, and opening it says what to change; pages your plan doesn't include are left out.
    - **Overview**: status, name servers, DNSSEC status, SSL/TLS mode and Bot Fight Mode.
    - **Records**: the zone's DNS records, with import and export of BIND zone files, a record scan and the zone's record quota.
    - **DNSSEC**: turn DNSSEC on or off, the DS record and DNSKEY fields your registrar asks for with copy buttons, multi-signer, pre-signed and NSEC3 settings, and the zone signing keys.
    - **DNS settings**: CNAME flattening, multi-provider DNS, name server type and TTL, the SOA record, zone mode and secondary overrides.
    - **Zone transfers**: Cloudflare as a secondary (incoming transfers, with "Transfer now") and as a primary (outgoing transfers, on or off, with "Notify secondaries now").
    - **Zone settings**: 23 common settings for HTTPS and TLS, network, security, and caching and speed, each saved as you change it.
    - **Files**: an R2 bucket for the zone's own files, named with the zone’s unique ID (`dm-<zone-id>`) in the zone's account, so each domain's files stay apart. Create the bucket from the page, then browse folders, upload (up to 100 MB a file), download, delete, and optionally make the files public on an r2.dev address or a subdomain of the zone. It needs R2 turned on for the account and Workers R2 Storage Edit on the token. For a bucket created by an older version, the owner can review and connect it on the Files page. Each older bucket can belong to only one zone; its files and public addresses stay in place.
    - **Rules** and **Analytics**.
- Turnstile, DNS Views, DNS Firewall and **Transfer peers** (the peers, TSIG keys and ACLs zone transfers use) apply to the whole account, so they appear under the zone's account name.
- **Zones** lists every zone the token can see. For domains registered with Cloudflare Registrar it also shows the renewal date, an auto-renew switch and the renewal price, and can sort by renewal date. Registrations carry no price, so the price is Cloudflare's quote for the domain, or its current price for a standard name on the same ending, which the page says.
- **Registrar** (`/registrar`) lists an account's Cloudflare Registrar domains with their status, expiry and auto-renew, shows each registration's details and any workflow in progress, and registers new domains. For the chosen account, [Registrar Domains Read](https://developers.cloudflare.com/api/registrar/registrations/methods/list/) allows lookups and [Registrar Domains Admin](https://developers.cloudflare.com/api/registrar/registrations/methods/create/) also allows purchases and renewals. For an existing connection, use **Manage tokens** to update the token shown, then **Check again**. Cloudflare also requires a valid payment method and the registration agreement. Set a default contact in the Cloudflare dashboard or enter the registrant details during checkout.
- **Usage and billing** (`/usage`) shows, for one account and period: metered usage by product from Cloudflare's billable usage API (which Cloudflare marks as alpha), each R2 bucket's storage and Class A and B operations with the zones' buckets linked to their Files pages, the account's subscriptions, and its billing history with receipt downloads. Each part needs its own permission (Billing Read, Workers R2 Storage and Account Analytics Read) and loads on its own.
- **Sharing** (`/sharing`) gives other DNS Manager accounts access to some of your domains, as described below.
- **⌘K** (Ctrl+K) searches zones, pages, tools and actions.
- **Records** are created and edited in a side panel over the table, so filters and scroll position stay put. A record's URL (`/zones/<zone>/records/<record>`) opens the same panel. **Scan for records** in the **More** menu, and in an empty zone, asks Cloudflare to look up common records at the domain's current DNS provider; nothing is added until you accept it.
- **Check DNS** on Records reads the selected zone and checks mail policies, aliases and proxy settings. It compares up to 12 record sets through Google and Cloudflare public DNS and follows up to three external host aliases by looking up addresses for the original name. Use **Check record** on a row for a specific comparison. Resolver failures leave the answer unconfirmed.
- **Paste records**, on the Records toolbar (in the **More** menu on narrow screens) and in the **Add record** panel, adds A, AAAA, CNAME, MX and TXT records from whatever a provider gives you: a table, zone-file rows, a dashboard's stacked Type, Name and Value fields, or an email. Pasting reads the text straight away, and new records start selected, ready for **Add**. Records that already exist or conflict are shown but not added, and replacing an alias target has to be ticked. Tables, rows and stacked fields are read on the server without an AI key. With a key, any other text goes to OpenAI for extraction, and only names and values that appear in your text are accepted. The zone inventory and resolver answers stay out of the prompt.
- **Record** and **Paste** in Check DNS compare values with the zone. Only editors can select changes and apply them; with view access, a paste is compared only. Reviews expire after ten minutes or on restart. The server checks for changes before applying and Check DNS rechecks afterwards.
- **Ask AI** uses GPT-6.3 Astra through the OpenAI Responses API. Each question can run two read-only checks against the selected zone, with up to 15 public record sets in total. OpenAI receives your messages, recent replies and a summary including relative DNS names, provider categories and check results. Raw record values, credentials and comments are excluded from tool results. The server keeps the last five exchanges in memory for 20 minutes of inactivity. **New chat** starts a separate conversation. The assistant has no write tools. **Review pasted records** compares your original text again before you can select changes.

Pages render in the browser (`ssr: false`); the Nitro server only serves the `/api` routes that proxy Cloudflare.

## Sharing domains

**Share domains** on the Sharing page picks some of your domains, a level for each area of them (DNS records, analytics, DNSSEC and DNS settings, zone settings, rules, files, and renewals) and whether the person sees renewal prices. Levels are **No access**, **View**, **Edit** and, where it applies, **Edit and delete**. Any domain can differ from the defaults, and can have its own price, which the person sees instead of Cloudflare's, for example what you charge a customer. Saving makes a one-time invite link, valid for 7 days, to send however you like; the person signs in or creates an account, and the domains appear in their list marked with who shares them. Changes to a share apply at once, and **Remove** ends it.

Your connection makes the Cloudflare requests for a shared domain, and its token never reaches the other person. The server checks every request on a shared domain against the levels, and anything not explicitly allowed is refused: account-wide pages (Turnstile, DNS Views, DNS Firewall, transfer peers, Registrar, usage and billing) stay yours, and commands in the Console only work on a shared domain where they belong to an area the person has access to. The mapping of routes and commands to areas is in [`server/utils/access.js`](server/utils/access.js).

## Security

- Passwords are scrypt hashes; sign-in, sign-up and password checks are rate-limited per address.
- Sign-in and sign-up also need a [Cap](https://trycap.dev) check, a small proof-of-work puzzle the browser solves, from our Cap server at `cap.brth.uk`. See [Cap on sign-in and sign-up](#cap-on-sign-in-and-sign-up).
- Sessions are random values in an HttpOnly, SameSite=Lax cookie (Secure over HTTPS), stored only as hashes, lasting 30 days from the last visit. Changing the password signs out other sessions; deleting an account removes its connections and shares.
- Cloudflare tokens are encrypted with AES-256-GCM and only decrypted on the server for the request that needs one.
- Every `/api` request passes through [`server/middleware/auth.js`](server/middleware/auth.js), which refuses requests from other sites (by `Origin`), requires a session, picks the connection and enforces sharing. Request bodies over 25 MB are refused.
- In production, pages send `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, a same-origin referrer policy and HSTS (which browsers only honour over HTTPS).
- Run the app behind HTTPS. Behind a proxy, it reads `X-Forwarded-Proto`, `X-Forwarded-Host` and `X-Forwarded-For`, so make sure the proxy sets them and the app isn't reachable around it.

## How the app talks to Cloudflare

The server calls Cloudflare by cf command name, such as `dns records list` or `zones settings edit`, rather than by hand-written API paths. [`server/cf/catalogue.json`](server/cf/catalogue.json) lists every API command in the cf release it was built from, with each command's method, path, arguments and flags, and where each flag goes in the request: the query string, a header, or a field in the JSON body. [`server/utils/cfCommand.js`](server/utils/cfCommand.js) turns a command and its values into the same request cf would send, with the same checks: required arguments, choices, numbers and true/false values, and flags that can't be combined. The exceptions are DNS analytics and R2 metrics, which use Cloudflare's GraphQL API; cf has no command for them. R2 object keys keep their slashes in the path (`docs/report.pdf`), as Cloudflare's API spec requires, where cf itself encodes them as `%2F`.

The Node server sends API requests with the signed-in user’s connection and zone permissions. The CLI runs during catalogue verification. Deployment uses the existing Docker image and a persistent SQLite volume.

To move to a newer cf release, rebuild the catalogue from that release's source and check it:

```bash
npm run cf:sync            # latest cf on npm, or: npm run cf:sync -- 1.0.0
npm run cf:check           # compare every command's request with cf's own --dry-run
```

`cf:sync` reads path and query mappings from the GA `cf schema` metadata and reads headers, body fields, upload mappings and redaction rules from the tagged command sources. The sync reports CLI-specific behaviour that requires separate handling. The Console accepts JSON input for Workers AI and registration. Registration uses the guided Registrar page for purchases. Deleting a Worker in the Console leaves its Containers in place. Use the CLI for its optional Container cleanup.

`cf:check` downloads the exact CLI version in the catalogue and compares a sample request for each API command with the CLI’s dry run. It checks the HTTP method, path, query, body encoding and preview body, including uploaded filenames and redacted fields. The check uses dummy credentials and a local registration schema. An unexpected CLI rejection or request mismatch fails the check.

## Console

**Console** in the sidebar (`/console`) runs any cf API command with the saved token:

- Search finds commands by what they do and ranks them as `cf cli search` does; browsing walks the same groups `cf <group> --help` lists. Commands that only run on your own machine, such as `cf dev` or `cf deploy`, are listed and say so.
- Each command shows its help, its API method and path, and a field for every argument and flag, labelled with where it goes in the request. Account commands have an account picker and zone commands a zone picker; commands that act on either let you choose.
- **Command** shows the equivalent cf command line to copy into a terminal. **Dry run** shows the request without sending it, as `--dry-run` does. **Run** sends it and shows what cf would print (the `result`), Cloudflare's whole response, and the request that was sent, with **Next page** for paged lists.
- Commands cf asks to confirm, and every delete, ask here too.

A link such as `/console?command=dns+dnssec+get&zone=<zone id>` opens a command with a zone chosen. Bookmarks and recent commands from the beta open the GA name when the HTTP method and API path identify a single replacement.

## Tools

Three utilities sit outside any zone under **Tools** in the sidebar:

- **DNS Lookup** (`/tools/dns-lookup`) queries Cloudflare's and Google's public resolvers over DNS-over-HTTPS and shows the answers side by side, with TTLs, DNSSEC validation and a resolvers-agree check. Entering an IP address runs a reverse lookup. The records page's **More** menu opens the tool pre-filled with that zone.
- **Propagation Check** (`/tools/propagation`) asks the zone's own nameservers and 15 public resolvers (Cloudflare, Google, Quad9, OpenDNS and others across several countries) for a record over plain DNS, then reports which resolvers already return the expected value or match the nameservers, how long stale caches have left, and whether the nameservers agree with each other. Record rows have a **Check propagation** action that opens the tool pre-filled; proxied records compare against the nameservers because their public answer is Cloudflare's edge.
- **Domain Search** (`/tools/domain-search`) checks whether a name is registered across a chosen set of endings using each registry's RDAP service (bootstrapped from IANA), falls back to a public-resolver NS query where a registry publishes no RDAP, shows Porkbun's public first-year price as a reference figure, and optionally Cloudflare Registrar's live price and whether it can register each name for the chosen account. Choose **Buy with Cloudflare** to review a live quote and register without leaving the results. The external options open Cloudflare, Porkbun or Namecheap. Names that already exist as zones on the token are flagged.

**AI ideas** sends the project brief and naming preferences to OpenAI when you request ideas. **More like these** also sends selected and previous suggestions to avoid repeats. Choose names and check them across the selected endings, up to 60 domains. Only the normal registry and Registrar checks determine availability and price. Generating ideas never starts a purchase.

These tools contact third-party services from this server: the resolvers, the relevant registry's RDAP endpoint, IANA and Porkbun receive only the names being looked up, never the Cloudflare token. The propagation check needs outbound UDP/TCP port 53 from wherever the app is hosted, and it won't query name server addresses in private, loopback or link-local ranges. Cloudflare Registrar is the one purchase made in the app. Domain Search and Registrar share a checkout that shows Cloudflare's quote, asks you to confirm the exact total and checks the price again immediately before submitting. It charges the account's default payment method and can't be refunded. The Console won't run `registrar registrations create` for the same reason, apart from a dry run. Purchases from other registrars complete on their own sites.

## Cap on sign-in and sign-up

The sign-in and sign-up forms show Cap's widget ([`app/components/CapCheck.vue`](app/components/CapCheck.vue)). Selecting it solves a challenge from `https://cap.brth.uk/<site key>/`; submitting without selecting it runs the same check first. The form sends the token as `capToken`, and the server confirms it once with Cap's `siteverify` ([`server/utils/cap.js`](server/utils/cap.js)) after the rate limits and before checking the password or making the account. Tokens work once, so the widget resets after every submission.

| Variable                       | Purpose                                                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `NUXT_CAP_SECRET_KEY`          | The site key's secret from the Cap dashboard. Server only, set at run time; never commit it.           |
| `NUXT_PUBLIC_CAP_SITE_KEY`     | The public site key, `cb61c77ed2` by default. Set it to empty to turn Cap off on a self-hosted copy.   |
| `NUXT_PUBLIC_CAP_API_ENDPOINT` | Optional. Replaces `https://cap.brth.uk/<site key>/`, for another Cap server (the e2e tests use this). |

- A missing, used, expired or made-up token gets a 400 that the form shows under the widget, logged as info once per address per ten minutes.
- If Cap can't be reached (no answer in 5 seconds, a network error or a 5xx), the sign-in or sign-up goes through unverified so nobody is locked out. There's one warning when the outage starts, and an info line with how many went through once Cap answers again. The account line in the log says `not checked by Cap` and carries `capVerified: false`. The rate limits still apply.
- If `NUXT_CAP_SECRET_KEY` is missing or Cap refuses it, requests also go through unverified, and it's logged as an error (at start-up and once every ten minutes).
- In the browser, the widget's own console output is turned off and its failed checks are logged once per page at info (the visitor's browser blocked it) or warn (Cap unreachable). A check that hasn't finished in 30 seconds sends the form without a token and swaps in a fresh widget.
- The widget loads its WebAssembly solver from `cdn.jsdelivr.net`. The only Content-Security-Policy directive the app sends is `frame-ancestors 'none'`, so nothing else needs allowing; if you add `script-src`, `connect-src` or `worker-src`, allow `https://cap.brth.uk`, `https://cdn.jsdelivr.net` and `blob:`.

## Validation

```bash
npm run lint
npm run test:monitoring  # secrets filter, log attributes and SDK envelopes; no network requests
npm run build
npm run test:e2e   # after build: accounts, Cap, connections and sharing against stand-ins
npm run cf:check   # after changing the catalogue or server/utils/cfCommand.js
```

`test:e2e` starts the built server on port 3997 with a temporary data directory and a stand-in Cloudflare API and Cap server on port 3998 (`CLOUDFLARE_API_BASE`, `NUXT_PUBLIC_CAP_API_ENDPOINT`). It checks that sign-up and sign-in refuse missing, made-up and reused Cap tokens and go through unverified while Cap is down, then signs up three accounts and checks what each can and can't do.

The production build uses Nitro's Node server preset and retains the `server/api/*` routes that proxy Cloudflare requests.

## Production

Build and run locally:

```bash
npm run build
npm run start
```

Or build the included container, keeping the data directory on a volume:

```bash
docker build -t dns-manager .
docker run --rm -p 3000:3000 -v dns-manager-data:/app/.data -e NUXT_TOKEN_KEY -e NUXT_CAP_SECRET_KEY -e OPENAI_API_KEY dns-manager
```

| Variable                             | Purpose                                                                       |
| ------------------------------------ | ----------------------------------------------------------------------------- |
| `NUXT_DATA_DIR`                      | Where the SQLite database lives (`.data` by default). Keep it on a volume.    |
| `NUXT_TOKEN_KEY`                     | 32 random bytes, base64, to encrypt stored tokens. Strongly recommended.      |
| `OPENAI_API_KEY`, `OPENAI_DNS_MODEL` | The key enables Ask AI, instruction extraction and domain ideas. The model setting controls extraction and domain ideas. Ask AI uses GPT-6.3 Astra.                              |
| `NUXT_CAP_SECRET_KEY`                | Cap's secret for sign-in and sign-up. See [Cap](#cap-on-sign-in-and-sign-up). |
| `CLOUDFLARE_API_BASE`                | For the end-to-end tests only; leave unset.                                   |

The server keeps its data in `NUXT_DATA_DIR` (`.data` by default): the SQLite database of accounts, sessions and encrypted connections. Set `NUXT_TOKEN_KEY` to 32 random bytes, base64-encoded (`openssl rand -base64 32`), to encrypt the stored tokens with a key kept outside that directory. Without it, the server makes a key once and saves it as `token.key` in the data directory, so a copy of the directory would be enough to read the tokens. Changing or losing the key makes the stored tokens unreadable, and each connection has to be added again.

To back up, copy the data directory while the app is stopped, or use `sqlite3 dns-manager.sqlite ".backup backup.sqlite"` while it runs (the database uses write-ahead logging, so copying the file alone mid-write can miss changes). Keep `NUXT_TOKEN_KEY` with the backup, separately. The container has a health check on `/api/health`, which also confirms the database answers.

Theme tokens live in [`app/assets/css/main.css`](app/assets/css/main.css), while Nuxt UI component defaults live in [`app/app.config.js`](app/app.config.js).

## Error monitoring

Browser and Nitro server errors and logs go to our self-hosted [GlitchTip](https://error.cnnct.uk), under `connect-dorset / dns-editor`, using the standard Nuxt Sentry SDK. The project's public DSN is the default everywhere; override `SENTRY_DSN` for the server and `NUXT_PUBLIC_SENTRY_DSN` for the browser at runtime. Nothing waits on GlitchTip, so the app and the build carry on if it's unreachable. See [`.env.example`](.env.example).

**When it reports.** Only the real deployment reports. Setting a DSN doesn't turn it on anywhere else.

- The server reports only when Coolify runs it, which it detects from `COOLIFY_FQDN`, `COOLIFY_URL` or `SOURCE_COMMIT` (Coolify sets these in every container). `npm run dev`, `npm run start` or `nuxt preview` after a local build, a local `docker run` and the tests send nothing.
- The browser reports only when the page isn't on a local address: `localhost`, `127.0.0.1`, `::1`, `0.0.0.0`, `*.localhost`, `*.local`, `*.test`, private IPs (`10.x`, `172.16–31.x`, `192.168.x`, link-local) and LAN names with no dot.
- Even if the SDK starts, events, transactions and logs from a page or request on one of those addresses are dropped. This includes errors from the container's own health check on `127.0.0.1`.
- The environment is `production` on the deployment and `development` anywhere else. Set `SENTRY_ENVIRONMENT` (server) and `NUXT_PUBLIC_SENTRY_ENVIRONMENT` (browser) to name another, such as `preview` in Coolify's preview deployment variables.
- To test GlitchTip from your machine on purpose, start the server with `SENTRY_FORCE=1` and `NUXT_PUBLIC_SENTRY_FORCE=1`. Forced events are tagged `development` and skip the local-address filter. Tests stay off even when forced.

**Issues.** Uncaught errors, and every 5xx an API route returns, become issues with their stack, the original error as the cause, the request (URL, query, headers and body), breadcrumbs and the signed-in account (id and username). They're tagged `application: dns-editor`, `service: dns-editor` and `runtime: browser` or `server`. Errors are sampled at 100%; production traces at 1%, with no tracing in development. Release-health sessions, replay, profiling, metrics and client reports stay off.

**Logs.** The Logs page shows one line per event, starting with its area, such as `cloudflare: GET /zones/…/dns_records timed out after 20000 ms` or `dns: ben created A www.example.com in zone …`. GlitchTip shows the Service beside each line, so the text doesn't repeat the app's name. Opening a line shows the same facts as attributes: ids, status codes, durations, counts, Cloudflare error codes, the account and the error's message and stack. Every line carries `service.name: dns-editor`, `runtime` (`server`, `browser`, or `cron` for the hourly tidy job), the environment and release, and on the server `host.name`, the container's hostname. To see this app's logs, choose **dns-editor** in the Service filter, and use Host to pick a container. Node's own warnings (ExperimentalWarning, DeprecationWarning and the like) are sent once per process for each kind, as info, and repeats are dropped.

What's logged, all through [`shared/utils/log.js`](shared/utils/log.js):

- Errors: failed API requests (5xx), Cloudflare connection failures, tokens that can't be decrypted, an unconfirmed domain registration, a broken `NUXT_TOKEN_KEY`, a missing or refused `NUXT_CAP_SECRET_KEY`, a database that won't open and a failed tidy job.
- Warnings: Cloudflare timeouts, 5xx and rate limiting (once a minute per path), writes Cloudflare refused, 400s from API routes, refused cross-site or oversized requests, sharing refusals, rate limits and failed sign-ins, Cap outages, failed token set-up steps, registrations refused or repriced, RDAP, DNS-over-HTTPS and Porkbun failures, and requests the browser couldn't get answered.
- Info, for notable events only: start-up, sign-ins and account changes, Cap refusals (once per address per ten minutes), connections added or removed, shares made, changed, accepted or left, DNS record changes and zone imports, AI editor changes, Console commands that change something, file uploads, domain registrations and tidy-job counts.

Any other `console.warn` and `console.error` output also reaches the log feed.

**What's removed.** Only secrets: passwords, Cloudflare and other API tokens, `Authorization` headers, cookies and session ids, invite links, one-time, MFA and recovery codes, OAuth codes and state, signed URL signatures, Cap tokens and secrets, TSIG and Turnstile secrets, database bound parameters and card numbers. They're removed by field name (in any spelling, at any depth) and by shape in text, such as `password=…` after any label, `Bearer …` and 40-character Cloudflare tokens. Usernames, zone and record names, record contents, URLs, paths, status codes, error messages and stacks are kept. Request bodies are only read on routes that carry DNS, zone and sharing data. Routes that take passwords, Cloudflare tokens, invite links, bypass tokens, uploaded files or pasted text, and the Console (`/api/cf/run`, where a command such as `workers secrets update` carries a secret), send no body; a Console error or log line carries the command, its account or zone, the values of inputs that go in the URL, and the names (not values) of everything else. Any new route starts without body capture until it's added to the list in `shared/utils/sentry.js`. The filter is in [`shared/utils/sentry.js`](shared/utils/sentry.js) and tested by `npm run test:monitoring`.

Source maps upload only when `SENTRY_AUTH_TOKEN` is provided at build time. In Coolify on `host.cnnct.uk`, add it as a **build-time variable** for the Dockerfile build pack; the build stage reads it through `ARG SENTRY_AUTH_TOKEN`, and the runtime image contains only the built output. For a local container build, pass `--build-arg SENTRY_AUTH_TOKEN`. Uploads target `https://error.cnnct.uk/`, organisation `connect-dorset`, project `dns-editor`; `SENTRY_URL` can override the build endpoint for local upload tests. Upload failures warn and let the build finish. Generated maps are deleted, including after upload failures, and are never served publicly. Commit association and deploy records are disabled.

No hosting changes are needed: Coolify already sets the variables the server checks. `SENTRY_HOST_NAME` sets the Host shown for the server's logs if the container's hostname isn't helpful. `SENTRY_DISABLED=true` and `NUXT_PUBLIC_SENTRY_DISABLED=true` disable the server and browser respectively. Pushing to `main` still triggers Coolify's usual deployment for `dns.brth.dev` and `dns.brth.uk`.

## Privacy and indexing

This is an authenticated operational tool, not a public website. The app emits both `robots` metadata and an `X-Robots-Tag` header to prevent indexing.
