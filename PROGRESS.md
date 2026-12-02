# Port to Rust — progress

Goal: port Logic Router to Rust with crash-resumable operations, resource limiter, agent-first HTTP API, `README.md` (human) and `AGENT.md` (agent), commit each step.

## Done
- 2026-12-02: Inspected environment: no `rustc`/`cargo`; Node router present and clean on `main`.

## Current
- Rust toolchain install still downloading (132 MB, log `$TMPDIR/rust-install2.log`).
- `rust-router/Cargo.toml` and `src/main.rs` staged (core server with jobs, limits, auth, proxy).
- AGENT.md and README-RUST.md written with every endpoint, curl recipes, crash-recovery and limits.
- Rust installed: rustc/cargo 1.100.1.
- First `cargo build --release` was SIGKILLed by Android memory pressure (parallel rustc).
- Now: low-memory profile in Cargo.toml + `CARGO_BUILD_JOBS=1`; rebuild in background `$TMPDIR/rust-build2.log`.
- Next: fix compile errors, smoke test, commit.

## Next
1. Rust core: state load/save with atomic writes + corrupt quarantine + backups.
2. HTTP API with axum/tokio: `/health`, `/api/status`, `/api/metrics`, `/api/alerts`, `/api/cache`, `/api/keys`, `/api/users`, `/api/routing`, `/api/models`, `/api/backup`, `/v1/models`, `/v1/chat/completions`.
3. Resumable jobs endpoint `/api/jobs` with checkpoint files.
4. Resource limiter: CPU/RAM/request/token quotas via `/api/limits`.
5. Agent-first docs: `AGENT.md` with curl recipes, `README.md` rewrite summary.
6. Build, smoke test, commit and push after each working step.

## Resume rule
On `continue`, read this file first, resume from Current, never restart from scratch.
