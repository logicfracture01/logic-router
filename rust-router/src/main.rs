use axum::{
    extract::{Path, State},
    http::{header::AUTHORIZATION, HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::Read,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

const STATE_FILE: &str = "state-rs.json";

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}
fn random_token(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    if std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut buf)).is_err() {
        buf = (0..bytes).map(|i| (now() as u8).wrapping_add(i as u8)).collect();
    }
    buf.iter().map(|b| format!("{:02x}", b)).collect()
}

#[derive(Clone, Serialize, Deserialize)]
struct Key {
    id: String,
    provider: String,
    base_url: String,
    api_key: String,
    enabled: bool,
    rpm: u64,
    tpm: u64,
}
#[derive(Clone, Serialize, Deserialize)]
struct User {
    id: String,
    name: String,
    token: String,
    rpm: u64,
    tpd: u64,
}
#[derive(Clone, Serialize, Deserialize)]
struct Job {
    id: String,
    kind: String,
    status: String, // running | paused | done | failed
    progress: u64,
    total: u64,
    checkpoint: Value,
    payload: Value,
    created_at: u64,
    updated_at: u64,
}
#[derive(Clone, Serialize, Deserialize)]
struct Limits {
    max_rps: u64,
    max_tpm: u64,
    max_inflight: usize,
    max_cpu_pct: u8,
    max_ram_mb: u64,
    gpu_enabled: bool,
}
#[derive(Clone, Serialize, Deserialize)]
struct Data {
    token: String,
    keys: Vec<Key>,
    users: Vec<User>,
    jobs: Vec<Job>,
    limits: Limits,
    log: Vec<Value>,
}
impl Default for Data {
    fn default() -> Self {
        Self {
            token: random_token(18),
            keys: vec![],
            users: vec![],
            jobs: vec![],
            limits: Limits { max_rps: 300, max_tpm: 2_000_000, max_inflight: 64, max_cpu_pct: 80, max_ram_mb: 4096, gpu_enabled: false },
            log: vec![],
        }
    }
}

struct AppState {
    data: Mutex<Data>,
    requests: AtomicU64,
    tokens: AtomicU64,
    minute: AtomicU64,
    inflight: AtomicU64,
}

fn load() -> Data {
    let path = std::path::Path::new(STATE_FILE);
    if !path.exists() {
        let d = Data::default();
        fs::write(STATE_FILE, serde_json::to_string_pretty(&d).unwrap()).ok();
        return d;
    }
    match fs::read_to_string(path).and_then(|s| serde_json::from_str::<Data>(&s).map_err(|e| std::io::Error::other(e))) {
        Ok(mut d) => {
            for j in d.jobs.iter_mut() {
                if j.status == "running" {
                    j.status = "paused".into(); // crash recovery: keep checkpoint, pause for explicit resume
                }
            }
            d
        }
        Err(e) => {
            let bad = format!("{}.corrupt-{}", STATE_FILE, now());
            fs::rename(path, bad).ok();
            eprintln!("state corrupt ({}), quarantined; starting fresh", e);
            Data::default()
        }
    }
}
fn persist(st: &AppState) {
    let data = st.data.lock().unwrap();
    let tmp = format!("{}.tmp", STATE_FILE);
    if fs::write(&tmp, serde_json::to_string_pretty(&*data).unwrap()).is_ok() {
        fs::rename(&tmp, STATE_FILE).ok();
    }
}
fn auth(headers: &HeaderMap, st: &AppState) -> bool {
    let t = headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()).unwrap_or("").trim_start_matches("Bearer ").trim();
    let d = st.data.lock().unwrap();
    t == d.token || d.users.iter().any(|u| u.token == t)
}
fn is_admin(headers: &HeaderMap, st: &AppState) -> bool {
    let t = headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()).unwrap_or("").trim_start_matches("Bearer ").trim();
    st.data.lock().unwrap().token == t
}
fn check_limits(st: &AppState, tokens: u64) -> Result<(), StatusCode> {
    let m = now() / 60;
    let stored = st.minute.load(Ordering::Relaxed);
    if stored != m {
        st.minute.store(m, Ordering::Relaxed);
        st.requests.store(0, Ordering::Relaxed);
        st.tokens.store(0, Ordering::Relaxed);
    }
    let limits = st.data.lock().unwrap().limits.clone();
    if st.requests.fetch_add(1, Ordering::Relaxed) + 1 > limits.max_rps { return Err(StatusCode::TOO_MANY_REQUESTS); }
    if st.tokens.fetch_add(tokens, Ordering::Relaxed) + tokens > limits.max_tpm { return Err(StatusCode::TOO_MANY_REQUESTS); }
    if st.inflight.load(Ordering::Relaxed) + 1 > limits.max_inflight as u64 { return Err(StatusCode::SERVICE_UNAVAILABLE); }
    Ok(())
}

async fn health(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({"ok":true,"service":"logic-router-rs","uptime":now(),"inflight":st.inflight.load(Ordering::Relaxed)}))
}
async fn status(State(st): State<Arc<AppState>>, h: HeaderMap) -> Result<Json<Value>, StatusCode> {
    if !auth(&h, &st) { return Err(StatusCode::UNAUTHORIZED); }
    let d = st.data.lock().unwrap();
    Ok(Json(json!({
        "token": d.token,
        "keys": d.keys.iter().map(|k| json!({"id":k.id,"provider":k.provider,"enabled":k.enabled,"rpm":k.rpm,"tpm":k.tpm})).collect::<Vec<_>>(),
        "users": d.users.iter().map(|u| json!({"id":u.id,"name":u.name,"rpm":u.rpm})).collect::<Vec<_>>(),
        "jobs": d.jobs.len(),
        "limits": d.limits,
    })))
}
async fn get_limits(State(st): State<Arc<AppState>>, h: HeaderMap) -> Result<Json<Value>, StatusCode> {
    if !is_admin(&h, &st) { return Err(StatusCode::FORBIDDEN); }
    Ok(Json(json!(st.data.lock().unwrap().limits)))
}
async fn patch_limits(State(st): State<Arc<AppState>>, h: HeaderMap, Json(body): Json<Value>) -> Result<Json<Value>, StatusCode> {
    if !is_admin(&h, &st) { return Err(StatusCode::FORBIDDEN); }
    {
        let mut d = st.data.lock().unwrap();
        if let Some(v) = body.get("max_rps").and_then(Value::as_u64) { d.limits.max_rps = v.max(1); }
        if let Some(v) = body.get("max_tpm").and_then(Value::as_u64) { d.limits.max_tpm = v.max(1); }
        if let Some(v) = body.get("max_inflight").and_then(Value::as_u64) { d.limits.max_inflight = v.max(1) as usize; }
        if let Some(v) = body.get("max_cpu_pct").and_then(Value::as_u64) { d.limits.max_cpu_pct = v.min(100) as u8; }
        if let Some(v) = body.get("max_ram_mb").and_then(Value::as_u64) { d.limits.max_ram_mb = v.max(64); }
        if let Some(v) = body.get("gpu_enabled").and_then(Value::as_bool) { d.limits.gpu_enabled = v; }
    }
    persist(&st);
    Ok(Json(json!({"ok":true})))
}
async fn list_jobs(State(st): State<Arc<AppState>>, h: HeaderMap) -> Result<Json<Value>, StatusCode> {
    if !auth(&h, &st) { return Err(StatusCode::UNAUTHORIZED); }
    Ok(Json(json!({"jobs": st.data.lock().unwrap().jobs})))
}
async fn create_job(State(st): State<Arc<AppState>>, h: HeaderMap, Json(body): Json<Value>) -> Result<Json<Value>, StatusCode> {
    if !auth(&h, &st) { return Err(StatusCode::UNAUTHORIZED); }
    let job = Job {
        id: random_token(6),
        kind: body.get("kind").and_then(Value::as_str).unwrap_or("generic").into(),
        status: "running".into(),
        progress: 0,
        total: body.get("total").and_then(Value::as_u64).unwrap_or(1).max(1),
        checkpoint: body.get("checkpoint").cloned().unwrap_or_else(|| json!({})),
        payload: body.get("payload").cloned().unwrap_or_else(|| json!({})),
        created_at: now(),
        updated_at: now(),
    };
    let id = job.id.clone();
    st.data.lock().unwrap().jobs.push(job);
    persist(&st);
    Ok(Json(json!({"ok":true,"id":id})))
}
async fn job_step(State(st): State<Arc<AppState>>, h: HeaderMap, Path(id): Path<String>, Json(body): Json<Value>) -> Result<Json<Value>, StatusCode> {
    if !auth(&h, &st) { return Err(StatusCode::UNAUTHORIZED); }
    let mut d = st.data.lock().unwrap();
    let j = d.jobs.iter_mut().find(|j| j.id == id).ok_or(StatusCode::NOT_FOUND)?;
    if let Some(p) = body.get("progress").and_then(Value::as_u64) { j.progress = p.min(j.total); }
    if j.progress >= j.total { j.status = "done".into(); }
    if let Some(c) = body.get("checkpoint") { j.checkpoint = c.clone(); }
    j.updated_at = now();
    let out = json!({"id":j.id,"status":j.status,"progress":j.progress,"total":j.total});
    drop(d);
    persist(&st);
    Ok(Json(out))
}
async fn job_resume(State(st): State<Arc<AppState>>, h: HeaderMap, Path(id): Path<String>) -> Result<Json<Value>, StatusCode> {
    if !auth(&h, &st) { return Err(StatusCode::UNAUTHORIZED); }
    {
        let mut d = st.data.lock().unwrap();
        let j = d.jobs.iter_mut().find(|j| j.id == id).ok_or(StatusCode::NOT_FOUND)?;
        j.status = "running".into();
        j.updated_at = now();
    }
    persist(&st);
    Ok(Json(json!({"ok":true,"id":id,"status":"running"})))
}
async fn add_key(State(st): State<Arc<AppState>>, h: HeaderMap, Json(body): Json<Value>) -> Result<Json<Value>, StatusCode> {
    if !auth(&h, &st) { return Err(StatusCode::UNAUTHORIZED); }
    let key = Key {
        id: random_token(6),
        provider: body.get("provider").and_then(Value::as_str).unwrap_or("custom").into(),
        base_url: body.get("base_url").and_then(Value::as_str).unwrap_or("").trim_end_matches('/').into(),
        api_key: body.get("api_key").and_then(Value::as_str).unwrap_or("").into(),
        enabled: true,
        rpm: body.get("rpm").and_then(Value::as_u64).unwrap_or(2000),
        tpm: body.get("tpm").and_then(Value::as_u64).unwrap_or(2_000_000),
    };
    if key.api_key.is_empty() || key.base_url.is_empty() { return Err(StatusCode::BAD_REQUEST); }
    let id = key.id.clone();
    st.data.lock().unwrap().keys.push(key);
    persist(&st);
    Ok(Json(json!({"ok":true,"id":id})))
}
async fn models(State(st): State<Arc<AppState>>, h: HeaderMap) -> Result<Json<Value>, StatusCode> {
    if !auth(&h, &st) { return Err(StatusCode::UNAUTHORIZED); }
    Ok(Json(json!({"object":"list","data":[json!({"id":"auto"}),json!({"id":"paid"})]})))
}
async fn chat(State(st): State<Arc<AppState>>, h: HeaderMap, Json(body): Json<Value>) -> Result<Json<Value>, StatusCode> {
    if !auth(&h, &st) { return Err(StatusCode::UNAUTHORIZED); }
    let messages = body.get("messages").and_then(Value::as_array).ok_or(StatusCode::BAD_REQUEST)?;
    let est_tokens = messages.iter().map(|m| m.to_string().len() / 4).sum::<usize>() as u64 + 64;
    check_limits(&st, est_tokens)?;
    let key = {
        let d = st.data.lock().unwrap();
        d.keys.iter().find(|k| k.enabled).cloned()
    };
    let key = key.ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    st.inflight.fetch_add(1, Ordering::Relaxed);
    let url = format!("{}/chat/completions", key.base_url);
    let client = reqwest::Client::new();
    let res = client.post(&url).bearer_auth(&key.api_key).json(&body).send().await;
    st.inflight.fetch_sub(1, Ordering::Relaxed);
    match res {
        Ok(r) if r.status().is_success() => {
            let bytes = r.bytes().await.map_err(|_| StatusCode::BAD_GATEWAY)?;
            let val: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({"raw": String::from_utf8_lossy(&bytes)}));
            Ok(Json(val))
        }
        Ok(r) => Err(StatusCode::from_u16(r.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY)),
        Err(_) => Err(StatusCode::BAD_GATEWAY),
    }
}

#[tokio::main]
async fn main() {
    let state = Arc::new(AppState {
        data: Mutex::new(load()),
        requests: AtomicU64::new(0),
        tokens: AtomicU64::new(0),
        minute: AtomicU64::new(0),
        inflight: AtomicU64::new(0),
    });
    {
        let d = state.data.lock().unwrap();
        println!("logic-router-rs ready: token={} keys={} jobs={}", d.token, d.keys.len(), d.jobs.len());
    }
    let app = Router::new()
        .route("/health", get(health))
        .route("/api/status", get(status))
        .route("/api/limits", get(get_limits).patch(patch_limits))
        .route("/api/jobs", get(list_jobs).post(create_job))
        .route("/api/jobs/:id/step", post(job_step))
        .route("/api/jobs/:id/resume", post(job_resume))
        .route("/api/keys", post(add_key))
        .route("/v1/models", get(models))
        .route("/v1/chat/completions", post(chat))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("0.0.0.0:8080").await.unwrap();
    axum::serve(listener, app).await.unwrap();
}
