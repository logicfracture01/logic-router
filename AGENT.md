# AGENT.md — Logic Router (Rust build)

Agent-first control guide. Base URL: `http://127.0.0.1:8080` (override at launch only by editing `src/main.rs`). All non-health endpoints require `Authorization: Bearer <TOKEN>`.

## Get the token

The token is generated on first run and stored in `rust-router/state-rs.json` (or wherever the process was started). Read it locally:

```sh
cd /data/user/0/ai.antigem/files/home/projects/logic-router/rust-router
node -p "require('./state-rs.json').token"
```

Set it:

```sh
TOKEN=$(node -p "require('./state-rs.json').token")
AUTH="Authorization: Bearer $TOKEN"
B=http://127.0.0.1:8080
```

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health` | none | Liveness, service name, inflight count |
| GET | `/api/status` | token | Token, keys, users, job count, limits |
| GET | `/api/limits` | admin | Current resource limits |
| PATCH | `/api/limits` | admin | Change limits |
| GET | `/api/jobs` | token | List resumable jobs |
| POST | `/api/jobs` | token | Start a job with checkpoint |
| POST | `/api/jobs/:id/step` | token | Advance progress and store checkpoint |
| POST | `/api/jobs/:id/resume` | token | Resume a paused job |
| POST | `/api/keys` | token | Add a provider key with per-key RPM/TPM |
| GET | `/v1/models` | token | Model list (`auto`, `paid`) |
| POST | `/v1/chat/completions` | token | OpenAI-compatible proxy |

## Curl recipes

```sh
# health
curl -s $B/health

# status
curl -s -H "$AUTH" $B/api/status

# read limits
curl -s -H "$AUTH" $B/api/limits

# set limits (CPU/RAM/GPU are advisory; RPS/TPM/inflight are enforced)
curl -s -X PATCH -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"max_rps":300,"max_tpm":2000000,"max_inflight":64,"max_cpu_pct":80,"max_ram_mb":4096,"gpu_enabled":false}' \
  $B/api/limits

# start a resumable job
JOB=$(curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"kind":"ingest","total":100,"checkpoint":{"offset":0},"payload":{"source":"demo"}}' \
  $B/api/jobs)
echo "$JOB"
ID=$(echo "$JOB" | node -p "JSON.parse(require('fs').readFileSync(0,'utf8')).id" 2>/dev/null || true)

# checkpoint progress
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"progress":25,"checkpoint":{"offset":25,"last_id":"abc"}}' \
  $B/api/jobs/$ID/step

# list jobs and resume a paused one after a crash
curl -s -H "$AUTH" $B/api/jobs
curl -s -X POST -H "$AUTH" $B/api/jobs/$ID/resume

# add a key
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"provider":"custom","base_url":"https://api.example.com/v1","api_key":"sk_x","rpm":2000,"tpm":2000000}' \
  $B/api/keys

# chat proxy
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello"}]}' \
  $B/v1/chat/completions
```

## Crash recovery contract

- State is JSON. Writes go to a `.tmp` file then rename (atomic).
- A corrupt `state-rs.json` is renamed to `state-rs.json.corrupt-<epoch>`; a fresh state is created.
- Jobs with status `running` become `paused` on startup. The `checkpoint` JSON is preserved. Call `/api/jobs/:id/resume` after the worker reconnects.
- To resume manually: read the checkpoint from `GET /api/jobs`, continue work from `checkpoint.offset` (or any key you stored), then call `/step` with the new progress.

## Resource limits

- Enforced: `max_rps`, `max_tpm`, `max_inflight`. Exceeding returns `429` or `503`.
- Advisory: `max_cpu_pct`, `max_ram_mb`, `gpu_enabled`. The API records them so an agent can self-throttle. For hard OS limits, run the process under cgroups/systemd with matching values.
- Every chat call estimates tokens from message size and counts them against `max_tpm`.

## Errors

`400` bad request · `401` missing/invalid token · `403` admin-only endpoint · `404` not found · `429` quota exceeded · `503` no key/overload · `502` upstream failure.

## Rules for agents

1. Health-check first: `curl -s $B/health`.
2. Always send `Authorization: Bearer $TOKEN`.
3. Before any long operation, create a job with a checkpoint.
4. After each unit of work, POST `/step` with progress and checkpoint.
5. If the connection drops or the process restarts, GET `/api/jobs`, find paused jobs, resume from the saved checkpoint.
6. Check `/api/limits` before bursts; lower your concurrency if `inflight` is high.
