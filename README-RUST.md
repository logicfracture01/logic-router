# Logic Router — Rust edition

A small, dependency-light Rust HTTP service that proxies free LLM API tiers with one token, per-key quotas, resumable jobs and resource limits. It is the Rust port of the Node router in this repo.

## Run

```sh
cd rust-router
cargo build --release
./target/release/logic-router-rs
```

It listens on `0.0.0.0:8080`, writes `state-rs.json` next to the binary, and prints the admin token on startup.

## What it does

- **One token for everything** — admin token plus optional user tokens.
- **Shared key pool** — add provider keys with `rpm` and `tpm`; requests rotate to an enabled key.
- **Rate limiting** — global `max_rps`, `max_tpm`, `max_inflight` enforced per minute; exceeding returns `429`/`503`.
- **Resumable jobs** — create a job with a JSON checkpoint, update progress, and resume it after a crash. Jobs marked `running` at startup are paused automatically.
- **Crash-safe state** — atomic temp-file + rename, corrupt files quarantined as `.corrupt-*`.
- **OpenAI-compatible proxy** — `POST /v1/chat/completions` forwards to the selected provider key.
- **Agent-first control API** — every feature is reachable by curl; see [AGENT.md](../AGENT.md).

## Documentation

- **Humans:** this file and the main [README.md](../README.md).
- **Agents:** [AGENT.md](../AGENT.md) — endpoint table, curl recipes, crash-recovery contract, error codes and rules for autonomous use.

## Status

This is the initial Rust port. It implements the core router, jobs, limits and docs. The Node implementation remains the feature-complete reference (cache, backups, users, per-model rules, task classifier); porting those features continues in `PROGRESS.md`.
