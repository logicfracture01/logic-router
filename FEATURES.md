# Feature status

Tracking the 100-feature brief. Legend:

- **done** — implemented and tested in this repository.
- **partial** — the main mechanism exists; a documented sub-part is still open.
- **existing** — already shipped before this pass.
- **later** — not implemented yet; listed as the roadmap.

## 1. Core routing, scoring & policy engine

| # | Feature | Status |
|---|---|---|
| 1 | Declarative routing rules (`router.config.json`) | done (JSON; TOML not parsed) |
| 2 | Task-complexity classifier | existing (`taskOf` heuristics) |
| 3 | Capability-aware matching | done (`capabilities` config + `x-logic-capabilities`) |
| 4 | Cost-per-token optimizer | later |
| 5 | Latency-aware EWMA router | existing |
| 6 | Weighted A/B & canary splitting | done (`canary` config) |
| 7 | Local-first hybrid routing | partial (offline / `localOnlyProviders`) |
| 8 | Stickiness & session affinity | later |
| 9 | Custom JS middleware hooks | later |
| 10 | Dry-run route explainer | done (`/api/explain`, `logic-router explain`) |

## 2. Failover, retries & resilience

| # | Feature | Status |
|---|---|---|
| 11 | Multi-provider fallback chains | existing |
| 12 | Circuit breaker with half-open probing | existing |
| 13 | Exponential backoff + jitter + `Retry-After` | existing |
| 14 | Multi-key rotation + per-key quota | existing |
| 15 | Mid-stream failure recovery | partial (failover before the first chunk; later failures go to the DLQ) |
| 16 | Hedged / speculative requests | later |
| 17 | Context-overflow auto-escalation | partial (context trimmer; no re-route to a bigger model) |
| 18 | Graceful offline mode | partial (`governance.offline`) |
| 19 | Per-provider timeout budgets | done (TTFT + total; connect shares the total budget) |
| 20 | Dead-letter queue + replay data | done (`dlq/`, `/api/dlq`, `logic-router` inspect) |

## 3. Protocol adapters & compatibility

| # | Feature | Status |
|---|---|---|
| 21 | OpenAI-compatible proxy | existing |
| 22 | Anthropic Messages adapter (`/v1/messages`) | done (stream + non-stream) |
| 23 | Gemini `generateContent` adapter | later |
| 24 | Embeddings endpoint | done (`/v1/embeddings`) |
| 25 | Audio & TTS endpoints | later |
| 26 | Ollama / llama.cpp connector | later (use Custom URL meanwhile) |
| 27 | Provider presets | existing (11 providers) |
| 28 | Unified tool-calling normalizer | partial (Anthropic tools in/out; streaming tool deltas not translated) |
| 29 | JSON-mode polyfill | done |
| 30 | Streaming SSE normalizer | done (always terminates with `[DONE]`) |

## 4. Caching, deduplication & token savings

| # | Feature | Status |
|---|---|---|
| 31 | Exact-match response cache | existing (in-memory LRU) |
| 32 | In-flight coalescing | existing |
| 33 | Prompt-cache-friendly prefix locking | later |
| 34 | Semantic cache | later |
| 35 | Automatic context trimmer | done (`context.maxTokens`) |
| 36 | Tool-output compressor | later |
| 37 | Token pre-counter | done (`x-logic-est-tokens`) |
| 38 | Cache TTL & namespace isolation | done (`x-logic-namespace`, `/api/cache/clear`) |
| 39 | Cache-hit header telemetry | done (`X-Logic-Cache`, `X-Logic-Provider`) |
| 40 | Idempotency keys | done (`Idempotency-Key`) |

## 5. Rate limiting, quotas & cost governance

| # | Feature | Status |
|---|---|---|
| 41 | RPM / TPM limiter | existing |
| 42 | Daily & monthly spend caps | partial (daily cap: downgrade at 90%, block at 100%) |
| 43 | Real-time cost ledger | done (daily paid cost + `/api/billing`) |
| 44 | Cost-per-task attribution | done (`tasks` in usage buckets) |
| 45 | Loop / runaway-agent detector | done |
| 46 | Priority queue & lanes | done (`x-logic-priority: interactive`) |
| 47 | Free-tier quota maximizer | existing (free pool preferred, paid only on request) |
| 48 | Pricing table auto-sync | done (`providers.pricing.json`, optional URL sync) |
| 49 | Spend alert webhooks | done (50/80/90/100% thresholds) |
| 50 | Offline / free-only lock | done |

## 6. Security, privacy & guardrails

| # | Feature | Status |
|---|---|---|
| 51 | PII & secret redaction | done (opt-in via `privacy.redact`) |
| 52 | Data-residency / local-only tags | done (`privacy: local-only`) |
| 53 | Prompt-injection sanitizer | partial (flags suspicious tool output; no rewrite) |
| 54 | Tool-call firewall | done (flag or block, non-streaming) |
| 55 | Virtual client API keys | existing (teammates + tokens, scoped by owner) |
| 56 | Encrypted secret store | later (state file is mode 0600) |
| 57 | Audit log with redaction | existing (`ACCESS_LOG` metadata only) |
| 58 | Output guardrails | done (regex, length, required JSON) |
| 59 | CORS & localhost hardening | existing |
| 60 | TLS / mTLS local proxy | later |

## 7. MCP server & suite orchestration

| # | Feature | Status |
|---|---|---|
| 61 | Native MCP server | done (`logic-router mcp`, 4 tools) |
| 62 | MCP tool aggregator | later |
| 63 | Smart tool-set pruning | later |
| 64 | `logic-suite` workflow router | later |
| 65 | Multi-model debate / consensus | later |
| 66 | Draft-and-verify cascade | later |
| 67 | Parallel batch runner | done (`logic-router batch`) |
| 68 | Subagent spawn proxy | later |
| 69 | MCP stdio-to-HTTP/SSE bridge | later |
| 70 | Prompt template registry | done (`/api/prompts`, `template: "@name"`) |

## 8. Observability, tracing & benchmarking

| # | Feature | Status |
|---|---|---|
| 71 | Live TUI dashboard | later (web status page exists) |
| 72 | OpenTelemetry export | done (OTLP/HTTP JSON spans) |
| 73 | Structured JSONL request logs | existing (`ACCESS_LOG`) |
| 74 | Provider bench scoreboard | done (`logic-router bench`) |
| 75 | Replay / shadow testing | later |
| 76 | Diff viewer for model upgrades | later |
| 77 | Health-check daemon | existing (supervisor + breaker maintenance) |
| 78 | Prometheus `/metrics` | done |
| 79 | Error-rate breakdown | done (`/api/errors`, 7-day per provider/status) |
| 80 | Exportable HTML/CSV report | done (`logic-router report`) |

## 9. Low-RAM, mobile & CLI ergonomics

| # | Feature | Status |
|---|---|---|
| 81 | Zero-copy streaming pass-through | existing |
| 82 | Memory-capped LRU | existing (LRU + configurable limits) |
| 83 | Single-command CLI prompt | done (`logic-router ask`, stdin) |
| 84 | Interactive config wizard | partial (`logic-router init` detects env keys + Ollama) |
| 85 | Hot-reload configuration | done (`fs.watchFile` on the config) |
| 86 | Background service manager | done (`start` / `stop` / `status`) |
| 87 | Alias & model-mapping table | existing (`ALIASES`, configurable) |
| 88 | Zero-dependency core | existing |
| 89 | Doctor diagnostics | done |
| 90 | Shell completions | done (bash, zsh, fish, powershell) |

## 10. Packaging, testing & ecosystem

| # | Feature | Status |
|---|---|---|
| 91 | npm package | partial (`bin`, `exports`, types; not published) |
| 92 | Single-file executable / SEA builds | later |
| 93 | Docker & Compose image | existing Dockerfile (no Compose file) |
| 94 | Mock provider server for CI | done (`tools/mock-provider.js`) |
| 95 | Chaos & failover test suite | done (`test/router.test.js`, 22 tests) |
| 96 | JSON Schema for `router.config.json` | done (`router.config.schema.json`) |
| 97 | SDK client wrappers | done (`sdk/`, JS + TypeScript types) |
| 98 | Evaluation harness | done (`logic-router eval suite.json`) |
| 99 | Community preset packs | done (`presets/`, 4 packs) |
| 100 | Web status page | done (`/status`) |

## Test coverage

`npm test` spawns real router processes against the mock upstream and asserts:
proxy forwarding, 429 failover, breaker opening, exact cache hits, idempotency
replay, loop guard, dry-run explain, authenticated metrics, public status page,
embeddings proxying, JSON-mode repair, redaction, capability filtering, TTFT
abort, DLQ entries, daily spend cap, free-only mode, cache namespaces, config
hot reload, context trimming, SSE `[DONE]` normalization and the Anthropic
Messages adapter.
