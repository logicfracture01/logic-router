---
title: Logic Router
emoji: ⚡
colorFrom: blue
colorTo: green
sdk: docker
app_port: 7860
pinned: false
---

# Logic Router

> **Rust edition:** see [README-RUST.md](README-RUST.md) for the Rust port. Autonomous agents should read [AGENT.md](AGENT.md) first — it documents every endpoint with curl recipes, resumable jobs and resource limits.

# Logic Router (Node reference implementation)

A minimal, dependency-free local router for free LLM API tiers. Built for Android/Termux. One OpenAI-compatible endpoint, a small web dashboard, automatic failover, bounded concurrency, circuit breakers, and a supervisor that restarts crashes.

No gradients, no sample data, no trial credits. Keys stay on the device.

## Run

```sh
pkg install -y nodejs
git clone https://github.com/logicfracture01/logic-router.git
cd logic-router
npm start
```

`npm start` runs `supervisor.js`, which starts the server, probes `/health` every 5 seconds, and restarts it after a crash, hang, or repeated failed probes. Use `npm run serve` for the bare server without supervision.

Open `http://127.0.0.1:20129/`. The local token is printed in the terminal and shown in the dashboard. The server binds to `127.0.0.1` only.

The dashboard is a dark single-page console with **Overview**, **Playground**, **Providers & Keys**, **Routing & Stacks**, **Request Logs**, **Cache & Config**, and **Admin** tabs. Sign in with a username and password (admin or teammate), or paste a bearer token such as the admin token or the master API key.

## Load and recovery behavior

- **Bounded concurrency:** at most `MAX_INFLIGHT` (64) upstream calls run at once; up to `MAX_QUEUE` (256) wait in a FIFO queue. Excess requests get `503` with `Retry-After` instead of exhausting memory.
- **Adaptive limit:** the effective concurrency shrinks on upstream failures and recovers on successes.
- **Per-key cap:** no single key exceeds `KEY_INFLIGHT` (4) concurrent requests.
- **Circuit breaker:** after `BREAKER_THRESHOLD` (3) failures a key is opened with exponential backoff and jitter; one half-open probe tests recovery. `Retry-After` from the provider is honored.
- **Timeouts:** upstream calls abort after `UPSTREAM_TIMEOUT_MS` (120s), queued requests after `QUEUE_TIMEOUT_MS` (30s), and stalled streams are cut after `STREAM_IDLE_MS` (30s).
- **Retries:** transient network errors and HTTP 5xx retry up to `MAX_RETRIES` (1) with jitter before rotating to the next key.
- **State safety:** state is written atomically via temp file + rename; a corrupt state file is quarantined and a fresh one is created.
- **Self-healing:** uncaught exceptions close and re-open the listener in-process. The supervisor provides the outer crash-restart loop with exponential backoff (up to 30s, 60s after 10 restarts in 10 minutes).
- **Observability:** `GET /health` (no auth) for supervision; `GET /api/metrics` (auth) for counters, latency percentiles, per-provider stats, and system events.

Tune via environment variables, for example:

```sh
MAX_INFLIGHT=128 MAX_QUEUE=512 KEY_INFLIGHT=8 npm start
```

Quick load probe (writes nothing):

```sh
node tools/loadtest.js 400 60
```

## Teammates and shared capacity

The pool is shared, the keys are private. Every teammate gets their own bearer token and two models.

- **Roles:** the admin token is printed at startup. Admin creates users in the **Admin** tab (or `POST /api/users`), sets each user's `rpmLimit` / `rpdLimit`, and can rotate or revoke their tokens. Only the admin can see the user list, `/api/metrics`, `/api/config` and `/api/billing`.
- **Master API key:** a second admin-equivalent key, separate from the admin token, for API clients. `GET /api/master-key` reveals it, `POST /api/master-key/rotate` rotates it (admin only). Set `MASTER_API_KEY` in the environment to pin it and disable rotation from the UI; otherwise it is generated and stored in state.
- **Password login:** the login screen accepts username + password as well as a bearer token. `POST /api/auth/login` returns an HMAC-signed session token valid for 12 hours. The admin password comes from `ADMIN_PASSWORD` or `POST /api/admin/password` (scrypt-hashed in state). Teammates can be created with an optional password (`POST /api/users {"password":"..."}`) or get one later via `POST /api/users/:id/password`. Failed logins are rate-limited per IP (10 per 5 minutes).
- **Privacy:** a user can fully manage only their own keys (add, pause, remove, clear cooldown). `/api/status` returns only their keys, with masked values — key strings are never exposed by any API. Cross-user key operations return `404`; admin endpoints return `403`.
- **Shared free pool:** all keys with tier `free` form one pool. Requests from any user can use any healthy free key, so combined capacity is the sum of everyone's contributions. Each user is capped by their own RPM/RPD quota (e.g. friend1 60 RPM, teammate97 150 RPM).
- **Exact-per-key safety:** per-key RPM/RPD caps from the provider catalog are still enforced, so a key is never driven past its published free tier.
- **Two models per user:** `auto` routes to the free pool; `paid` routes only to keys the admin tagged `paid`, and every paid request is logged per user in `/api/billing` (requests, tokens, estimated cost) for later settlement. Non-admin users get `403` if they request any other model ID.
- **Smart local routing:** `auto` classifies the prompt locally (code, reasoning, vision, bulk/cheap, general) and ranks available free keys by capability for that task, then by health and remaining quota. Classification is returned in `x-logic-router-task`. No extra API call is made and prompts are not sent anywhere for classification.
- **Quota errors:** exceeding a personal quota returns `429` with `Retry-After`, counted separately from provider rate limits.

Each teammate connects with:

```sh
export OPENAI_BASE_URL=http://127.0.0.1:20129/v1
export OPENAI_API_KEY=<their token>
```

## Cache and usage monitoring

- **Response cache:** identical non-streaming requests are cached in memory (default 10 min TTL, 500 entries, 512 KB per entry). Cache hits return instantly with `x-logic-router-cache: HIT`. Set `"cache": false` or `"cache_control": {"type": "no-cache"}` in a request to bypass it.
- **Single-flight:** concurrent identical requests share one upstream call (`COALESCED`).
- **Stale fallback:** if every provider fails, a recently expired cached response is returned with `STALE` instead of an error.
- **Monitor:** the **Cache** tab shows hit rate, entries, saved requests/tokens, TTL controls and a preview of cached entries. `/api/cache`, `/api/cache/clear` expose the same data.
- **Usage:** requests, tokens and estimated list-price value are recorded per provider and per day (30 days retained). The **Usage** tab shows 7-day bars and a provider table. `/api/usage` returns the raw counters. Estimates are clearly labeled, not billed amounts.
- **Request IDs:** every response carries `x-request-id`; pass your own via the same header. IDs appear in logs.
- **Runtime config:** `/api/config` GET/PATCH tunes cache, concurrency, retries and breaker threshold without a restart. Environment variables `CACHE=0`, `CACHE_TTL_MS`, `CACHE_MAX`, `CACHE_ENTRY_MAX` and `ACCESS_LOG=logs/access.jsonl` set defaults and optional JSONL access logging.

## Routing, failover and backups

- **Per-key quota overrides:** admins can set `rpmLimit`, `rphLimit`, `rpdLimit` and `tpmLimit` on any key via `POST /api/keys` or `PATCH /api/keys/:id`. These override the catalog defaults, so a key advertised as 2k RPM / 2M TPM is never driven past that. Non-streaming replies use upstream `usage`; streaming replies use a documented ~4-bytes-per-token estimate (flagged `estimated: true` in the access log).
- **Load seeding:** `node tools/seed.js 100 2000 2000000 https://api.example.com/v1` creates 100 demo users, each with one key at 2k RPM / 2M TPM, through the local API. Useful for testing the pooled-capacity scenario.
- **Backup keys:** an admin can mark a key as `backup`. Those keys are held back and only used when every primary key is rate-limited, cooled down or disabled. Toggle with `PATCH /api/keys/:id {"backup":true}`.
- **Latency-aware ranking:** each key tracks an EMA of upstream latency; the `latency` routing strategy prefers faster keys automatically.
- **Routing strategies:** `PATCH /api/routing` accepts `auto` (task-based), `health`, `latency` or `round-robin`, plus a `chain` of preferred provider IDs. Chain position boosts a key's score.
- **Per-model rules:** `PATCH /api/models` sets `enabled`, `preferred` providers, `capabilities` and a `weight` for any model ID. Disabled models are refused; preferred providers are the only ones considered for that exact model. `/v1/models` exposes the rules.
- **Failover metrics:** `/api/metrics` includes `failovers` — how many times a request had to rotate away from a failing key.
- **Backups:** rotating snapshots are written automatically every 10 minutes and kept in `backups/` (max 10). `POST /api/backup` creates one, `GET /api/backup` lists them, and `POST /api/backup/:id/restore` restores state while keeping the current admin token. Corrupt `state.json` is quarantined as `.corrupt-*` on startup.

## Runtime configuration, governance and privacy

`router.config.json` (JSON, validated by `router.config.schema.json`) is loaded at boot and hot-reloaded on change. Every section is optional:

- `limits` / `cache` / `routing`: concurrency, timeouts (including a TTFT budget), cache size, strategy and preferred chain.
- `aliases`: friendly model names mapped to provider model IDs.
- `capabilities`: capability → provider IDs (`vision`, `tool_calling`, `json_mode`, …). Requests declare needs with `x-logic-capabilities: vision,json_mode`; unsupported providers are filtered out.
- `canary`: per-model weighted A/B splits, e.g. `{"auto":[{"provider":"groq","weight":90},{"provider":"gemini","weight":10}]}`.
- `governance`: `freeOnly` (block paid routes), `offline` (only local providers), `dailySpendCap` (USD; downgrade at 90%, block at 100%) and `loopGuard` (reject runaway repeated agent turns with `409`).
- `privacy`: `redact` masks API keys, emails and phone numbers before prompts leave the device; `localOnlyProviders` marks local engines so `privacy: "local-only"` requests never go to the cloud.
- `jsonMode.polyfillProviders`: providers without native `response_format` get an instruction plus one repair retry.
- `context.maxTokens`: trims old middle turns before dispatch.

The same file can be edited through the API: `GET/PATCH /api/config/file` (admin). Other endpoints: `GET /api/explain` (dry-run decision), `GET /api/dlq` + `/api/dlq/:id` (dead letters), `POST /api/cache/clear {"namespace":"..."}`.

Request headers: `X-Logic-Namespace` isolates cache entries, `Idempotency-Key` replays a response safely, `X-Logic-Privacy: local-only`, `X-Logic-Capabilities`. Responses add `X-Logic-Cache`, `X-Logic-Provider`, `x-logic-est-tokens`, `x-logic-router-trimmed`, `x-logic-router-redacted` and `x-logic-router-budget`.

Protocols: OpenAI chat, Anthropic Messages (`/v1/messages`, accepts `x-api-key`), embeddings (`/v1/embeddings`) and streaming SSE normalized to terminate with `data: [DONE]`.

A feature-by-feature status of the 100-feature brief is in `FEATURES.md`.

## CLI

```sh
npx logic-router ask "explain this stack trace"      # or pipe stdin
npx logic-router explain "write a python parser"     # dry run, no tokens spent
npx logic-router batch prompts.jsonl --concurrency 3 # resumable JSONL runner
npx logic-router init                                # starter router.config.json
npx logic-router doctor                              # auth, DNS, state perms, config
npx logic-router report [--csv]                       # HTML/CSV usage report
npx logic-router serve | start | stop | status        # foreground or background
npx logic-router completions bash                    # bash|zsh|fish|powershell
```

`LOGIC_ROUTER_URL` (default `http://127.0.0.1:20129`), `LOGIC_ROUTER_KEY` and `LOGIC_ROUTER_MODEL` configure it; without a key it reads the local `state.json` token.

## MCP server

`logic-router mcp` speaks MCP over stdio and exposes `route_completion`, `list_models`, `check_provider_health` and `get_spend_report`, so coding agents can use the router as a tool without shell access.

## Observability

- `GET /metrics` exports Prometheus counters and gauges (requests, failovers, retries, timeouts, inflight, queue, latency percentiles, cache, per-provider ok/fail, keys, spend, heap). Admin token required unless `METRICS_PUBLIC=1`.
- `GET /status` is a small auto-refreshing HTML page with provider health and counts. Spend is only shown when a valid bearer token is sent.
- `ACCESS_LOG=logs/access.jsonl` keeps structured per-request JSONL for `jq`.

## Tests

`npm test` runs the integration suite: real router processes against the scripted mock upstream (`tools/mock-provider.js`), covering failover, breakers, caching, idempotency, loop guard, explain, metrics, embeddings, JSON repair, redaction, capability filtering, TTFT aborts, DLQ, spend caps, free-only mode, cache namespaces, hot reload, context trimming, SSE normalization and the Anthropic adapter.

## Token throughput

Use `node tools/token-capacity.js <tokensPerMinute> <tokensPerRequest> <latencyMs>` to convert a token target into request rate and concurrency.

For **100M tokens/minute** (~1.0T tokens/week):
- at ~11k tokens/request: **9,091 requests/min**, ~152 rps, ~107 concurrent requests, ~6.7 MB/s payload — a tuned 2-vCPU router can relay this, but providers must supply 1T tokens/week.
- at ~1k tokens/request: **100,000 requests/min**, ~1,667 rps, ~1,167 concurrent — needs multiple instances with shared state.

The router does not generate tokens; it only relays. Token quota is almost always the real limit, not local CPU.

## Recovery, alerts and deployment checks

- `node tools/recover.js --info|--token|--reset-token` reads or resets the admin token directly from `state.json` without exposing keys. Use `--reset-token` if you are locked out.
- `GET /api/alerts` returns quota warnings and invalid paid-key alerts. A warning is issued once when a user reaches 80% of their daily request quota. A paid key that returns 401/403 is flagged in `/api/billing` under `invalidPaidKeys`.
- `HF_TOKEN=hf_... node tools/hf-preflight.js` checks whether the token is valid, whether the account can create a Docker Space on `cpu-basic`, and whether the Space already exists.
- `.github/workflows/smoke.yml` runs syntax checks, the capacity calculator, then boots the router and checks `/health` and `/v1/models` on every push.

## Performance notes

The router now keeps the hot path lean:

- `GET /health` is served before URL parsing, auth, JSON helpers, disk reads or memory sampling.
- Static UI, manifest and logo are read once at startup and served from buffers with cache headers.
- Per-request state persistence was removed from usage/quota/log paths; counters flush in one background write per second.
- Request IDs use a cheap counter instead of `randomUUID`.
- Keep-alive is tuned (65 s), `setNoDelay` is on, and the queue/backpressure logic prevents overload from turning into crashes.
- Response caching and single-flight coalescing avoid duplicate upstream calls.

Benchmark on this 2-vCPU Android device (`node tools/loadtest.js 20000 200 /health`, client and server on the same device): **~185 rps**, 0 errors. The practical target of **256k requests/day** is only **~178 requests/minute = ~3 rps average** (with ~11k tokens/request at 20B tokens/week). Even a 10x peak is ~30 rps, comfortably below the measured fast-path ceiling. Real chat calls are slower because they wait on upstream providers, but cache hits and single-flight coalescing absorb most of that.

Token budget, not CPU, is the real constraint at this scale: 20B tokens/week is ~2.9B tokens/day. Verify the pooled daily token quotas of your free keys, or add paid keys, before expecting this volume to be served entirely from free tiers.

On HF CPU Basic, an automatic preset applies when `HF_SPACE_ID` is present: `MAX_INFLIGHT=256`, `MAX_QUEUE=1024`, `KEY_INFLIGHT=16`, `CACHE_MAX=2000`. Use `node tools/capacity.js 256000 700 10` to size your own peak. Concurrency needed is small at this volume; the bottleneck is upstream latency, not local CPU.

Static assets served through GitHub Pages' CDN scale far beyond this. To go beyond a few thousand rps, run multiple router instances behind a load balancer with shared state (Redis/Postgres).

## Deploy to Hugging Face Spaces

`Dockerfile` and the Space frontmatter in this README are ready for a **Docker Space** on `cpu-basic` (2 vCPU, 16 GB RAM, 50 GB ephemeral disk). The router itself uses only tens of MB of RAM, so the hardware is plenty.

Important constraints:
- Creating a Docker/Gradio Space on `cpu-basic` currently requires a paid HF plan (PRO / Team / Enterprise), even though the hardware has no hourly cost. Static Spaces are free but cannot run this Node backend.
- The Space sleeps after ~48 h of inactivity on free hardware.
- Outbound network is limited to ports 80/443/8080 — all bundled providers use 443, so routing works.
- `STATE_FILE=/data/state.json` is ephemeral unless you mount a paid Storage Bucket at `/data`. Without a bucket, keys/users are lost on restart. Store provider keys in HF **Secrets**, not in the repo.
- The container listens on `7860` to match `app_port`. Override `PORT`/`HOST` if needed.

This still does not make 1M RPM possible: the benchmark on comparable 2-vCPU hardware is ~185 rps (~11k RPM).

## Setup

In the **Providers & Keys** tab, add a key for any provider, then use `auto` as the model in your client or in the **Playground**.

| Provider | Free limits | Get a key |
|---|---|---|
| Groq | 30 RPM / 1,000 RPD | console.groq.com/keys |
| Google AI Studio | 15 RPM / 1,000 RPD | aistudio.google.com/apikey |
| OpenRouter `:free` | 20 RPM / 50 RPD | openrouter.ai/keys |
| Token Harbor | 60 RPM, rolling 7-day allowance | tokenharbor.ai |
| OpenTyphoon | 200 RPM, no daily cap published | playground.opentyphoon.ai/api-key |
| Requesty | 20 RPM / 200 RPD | requesty.ai |
| MegaNova AI | 20–200 RPM / 50–500 RPD | meganova.ai |
| Kilo Gateway | 200 req/hour/IP | kilo.ai/gateway |
| FreeInference | dynamic | freeinference.org |
| AMD Radeon Cloud | 30 RPM/key, daily points | developer.amd.com.cn (China site) |
| Next Router | limits set by provider | nextrouter.site |

Any other OpenAI-compatible endpoint can be added as **Custom URL**. The form asks for the **Base URL** (for example `https://api.example.com/v1`), the **Model ID**, and the API key; the router calls `POST <base>/chat/completions` with that model. The older `baseUrl|key` label form is still accepted for existing keys.

## Client configuration

```sh
export OPENAI_BASE_URL=http://127.0.0.1:20129/v1
export OPENAI_API_KEY=<token from the dashboard>
```

```sh
curl http://127.0.0.1:20129/v1/chat/completions \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello"}]}'
```

Model IDs: `auto`, aliases `fast` / `smart` / `coder` / `free`, or an exact free model ID. Streaming is supported.

## Files

- `server.js` — server, provider catalog, routing, queue, breakers, metrics.
- `supervisor.js` — health probes and crash/hang restarts.
- `public/index.html` — single-file dashboard.
- `cli.js` — `logic-router` CLI (ask, explain, batch, init, doctor, report, service, completions).
- `mcp-server.js` — MCP stdio server with routing, model, health and spend tools.
- `lib/` — runtime config, prompt tools (tokens, redaction, loop guard, trimmer), Anthropic adapter, DLQ.
- `sdk/` — `createRouterClient()` with TypeScript types.
- `presets/` — starter configs: free-tier-maximizer, privacy-local-first, coding-agent, low-ram-termux.
- `router.config.schema.json` — JSON Schema for the runtime config.
- `tools/mock-provider.js` — scripted upstream for tests and demos.
- `test/router.test.js` — integration suite (`npm test`).
- `state.json` — runtime state (gitignored, mode 0600).

Zero npm dependencies.
