//! Local HTTP Range proxy with persistent disk chunk caching for remote Hugging Face audio.
//!
//! Why:
//! 1. Private/authenticated Hugging Face datasets require `Authorization: Bearer <token>`,
//!    which `<audio src="https://...">` cannot send on its own.
//! 2. Browser `<audio>` HTTP caches are ephemeral and often buffer aggressively ahead.
//! 3. Serving bounded `206 Partial Content` chunks backed by `app_data_dir/audio_cache/`
//!    gives YouTube-style streaming around the playback cursor, progressive packet forwarding
//!    on cache misses, cached CDN redirect targets, concurrent lookahead, and instant
//!    reopen/scrubbing at zero repeat bandwidth.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Notify, RwLock, Semaphore};

pub const CHUNK_SIZE: u64 = 512 * 1024; // 512 KB per cached chunk & per 206 window
const PREFETCH_AHEAD_CHUNKS: u64 = 6; // Keep ~3 MB warm ahead of playback cursor
const PREFETCH_CONCURRENCY: usize = 3; // Download up to 3 lookahead chunks concurrently
const RESOLVED_URL_TTL: Duration = Duration::from_secs(600); // Cache signed HF CDN URL for 10 min

#[derive(Clone, Debug)]
struct StreamEntry {
    url: String,
    token: Option<String>,
}

#[derive(Clone, Debug)]
struct ResolvedUrl {
    url: String,
    expires_at: Instant,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct CachedMeta {
    total_size: u64,
    content_type: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum FlightStatus {
    Downloading,
    Done,
    Failed(String),
}

struct InFlightInner {
    data: Vec<u8>,
    status: FlightStatus,
}

struct InFlightChunk {
    state: StdMutex<InFlightInner>,
    notify: Notify,
}

impl InFlightChunk {
    fn new(expected_len: usize) -> Arc<Self> {
        Arc::new(Self {
            state: StdMutex::new(InFlightInner {
                data: Vec::with_capacity(expected_len),
                status: FlightStatus::Downloading,
            }),
            notify: Notify::new(),
        })
    }

    fn append_bytes(&self, bytes: &[u8]) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.data.extend_from_slice(bytes);
        drop(guard);
        self.notify.notify_waiters();
    }

    fn finish_ok(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.status = FlightStatus::Done;
        drop(guard);
        self.notify.notify_waiters();
    }

    fn finish_err(&self, err: String) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.status = FlightStatus::Failed(err);
        drop(guard);
        self.notify.notify_waiters();
    }
}

#[derive(Clone)]
pub struct AudioProxyState {
    inner: Arc<AudioProxyInner>,
}

struct AudioProxyInner {
    port: u16,
    cache_dir: PathBuf,
    client: reqwest::Client,
    streams: RwLock<HashMap<String, StreamEntry>>,
    resolved_urls: RwLock<HashMap<String, ResolvedUrl>>,
    meta_cache: RwLock<HashMap<String, CachedMeta>>,
    in_flight_chunks: tokio::sync::Mutex<HashMap<String, Arc<InFlightChunk>>>,
    prefetch_sem: Arc<Semaphore>,
}

impl AudioProxyState {
    /// Binds a loopback listener synchronously so the proxy URL is valid immediately on app launch.
    pub fn start(cache_dir: PathBuf) -> Result<Self, String> {
        std::fs::create_dir_all(&cache_dir)
            .map_err(|e| format!("Failed to create audio cache dir: {e}"))?;

        let std_listener = std::net::TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("Failed to bind local audio proxy socket: {e}"))?;
        std_listener
            .set_nonblocking(true)
            .map_err(|e| format!("Failed to configure proxy socket: {e}"))?;
        let port = std_listener
            .local_addr()
            .map(|addr| addr.port())
            .map_err(|e| format!("Failed to read proxy port: {e}"))?;

        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(20))
            .pool_max_idle_per_host(8)
            .build()
            .map_err(|e| format!("Failed to construct HTTP client: {e}"))?;

        let inner = Arc::new(AudioProxyInner {
            port,
            cache_dir,
            client,
            streams: RwLock::new(HashMap::new()),
            resolved_urls: RwLock::new(HashMap::new()),
            meta_cache: RwLock::new(HashMap::new()),
            in_flight_chunks: tokio::sync::Mutex::new(HashMap::new()),
            prefetch_sem: Arc::new(Semaphore::new(PREFETCH_CONCURRENCY)),
        });

        let accept_inner = Arc::clone(&inner);
        tauri::async_runtime::spawn(async move {
            let listener = match TcpListener::from_std(std_listener) {
                Ok(l) => l,
                Err(e) => {
                    eprintln!("[audio_proxy] Failed to convert listener: {e}");
                    return;
                }
            };
            loop {
                match listener.accept().await {
                    Ok((stream, _peer)) => {
                        let _ = stream.set_nodelay(true);
                        let handler_state = Arc::clone(&accept_inner);
                        tauri::async_runtime::spawn(async move {
                            if let Err(err) = handle_connection(stream, handler_state).await {
                                let msg = err.to_string();
                                if !msg.contains("Broken pipe")
                                    && !msg.contains("Connection reset")
                                    && !msg.contains("connection was aborted")
                                {
                                    eprintln!("[audio_proxy] Connection warning: {msg}");
                                }
                            }
                        });
                    }
                    Err(e) => {
                        eprintln!("[audio_proxy] Accept error: {e}");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        });

        Ok(Self { inner })
    }

    pub fn proxy_url_for(&self, id: &str) -> String {
        format!("http://127.0.0.1:{}/stream/{}", self.inner.port, id)
    }

    pub async fn register_stream(&self, url: String, token: Option<String>) -> String {
        let trimmed_url = url.trim().to_string();
        let clean_token = token
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty());
        let id = deterministic_stream_id(&trimmed_url);

        {
            let mut streams = self.inner.streams.write().await;
            streams.insert(
                id.clone(),
                StreamEntry {
                    url: trimmed_url,
                    token: clean_token,
                },
            );
        }

        self.proxy_url_for(&id)
    }
}

#[tauri::command]
pub async fn resolve_remote_audio_proxy_url(
    state: tauri::State<'_, AudioProxyState>,
    url: String,
    token: Option<String>,
) -> Result<String, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("Audio URL cannot be empty".into());
    }
    if (!trimmed.starts_with("http://") && !trimmed.starts_with("https://"))
        || trimmed.starts_with("http://asset.localhost/")
        || trimmed.starts_with("https://asset.localhost/")
        || trimmed.starts_with("http://127.0.0.1:")
    {
        return Ok(trimmed.to_string());
    }
    Ok(state.register_stream(trimmed.to_string(), token).await)
}

/// Deterministic 128-bit hex key from canonical remote URL so disk chunks survive restarts.
fn deterministic_stream_id(url: &str) -> String {
    fn fnv1a_64(seed: u64, bytes: &[u8]) -> u64 {
        let mut hash = seed;
        for &b in bytes {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(0x100000001b3);
        }
        hash
    }
    let bytes = url.as_bytes();
    let hi = fnv1a_64(0xcbf29ce484222325, bytes);
    let lo = fnv1a_64(0xaf63bd4c8601b7df, bytes);
    format!("{hi:016x}{lo:016x}")
}

fn is_hf_host(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    let without_scheme = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
        .unwrap_or(&lower);
    let host = without_scheme.split('/').next().unwrap_or("");
    let host_no_port = host.split(':').next().unwrap_or("");
    host_no_port == "huggingface.co"
        || host_no_port.ends_with(".huggingface.co")
        || host_no_port == "hf.co"
        || host_no_port.ends_with(".hf.co")
}

fn infer_content_type(url: &str, upstream_header: Option<&str>) -> String {
    if let Some(ct) = upstream_header {
        let clean = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        if clean.starts_with("audio/") || clean.starts_with("video/") {
            return ct.to_string();
        }
    }
    let path_only = url.split('?').next().unwrap_or(url).to_ascii_lowercase();
    if path_only.ends_with(".mp3") {
        "audio/mpeg".to_string()
    } else if path_only.ends_with(".m4a") || path_only.ends_with(".mp4") {
        "audio/mp4".to_string()
    } else if path_only.ends_with(".wav") {
        "audio/wav".to_string()
    } else if path_only.ends_with(".ogg") || path_only.ends_with(".opus") {
        "audio/ogg".to_string()
    } else if path_only.ends_with(".flac") {
        "audio/flac".to_string()
    } else if path_only.ends_with(".webm") {
        "audio/webm".to_string()
    } else {
        "application/octet-stream".to_string()
    }
}

fn parse_range_header(header_value: &str, total_size: u64) -> Option<(u64, u64)> {
    if total_size == 0 {
        return None;
    }
    let spec = header_value.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_str, end_str) = first.split_once('-')?;

    if start_str.is_empty() {
        // Suffix range: bytes=-N
        let suffix = end_str.trim().parse::<u64>().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_size.saturating_sub(suffix);
        return Some((start, total_size - 1));
    }

    let start = start_str.trim().parse::<u64>().ok()?;
    if start >= total_size {
        return None;
    }
    let end = if end_str.trim().is_empty() {
        total_size - 1
    } else {
        end_str.trim().parse::<u64>().ok()?.min(total_size - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

fn parse_content_range_total(header_value: &str) -> Option<u64> {
    let (_, total_part) = header_value.trim().rsplit_once('/')?;
    if total_part == "*" {
        return None;
    }
    total_part.trim().parse::<u64>().ok()
}

fn chunk_bounds(chunk_idx: u64, total_size: u64) -> (u64, u64) {
    let start = chunk_idx * CHUNK_SIZE;
    let end = ((chunk_idx + 1) * CHUNK_SIZE).min(total_size).saturating_sub(1);
    (start, end)
}

fn build_upstream_get(
    client: &reqwest::Client,
    url: &str,
    attach_token: Option<&str>,
    range_header: Option<String>,
) -> reqwest::RequestBuilder {
    let mut req = client.get(url);
    if let Some(token) = attach_token {
        if is_hf_host(url) {
            req = req.bearer_auth(token);
        }
    }
    if let Some(range) = range_header {
        req = req.header(reqwest::header::RANGE, range);
    }
    req
}

async fn cache_resolved_url(inner: &AudioProxyInner, id: &str, origin_url: &str, final_url: &str) {
    if final_url.is_empty() || final_url == origin_url {
        return;
    }
    inner.resolved_urls.write().await.insert(
        id.to_string(),
        ResolvedUrl {
            url: final_url.to_string(),
            expires_at: Instant::now() + RESOLVED_URL_TTL,
        },
    );
}

async fn get_cached_cdn_url(inner: &AudioProxyInner, id: &str) -> Option<String> {
    let now = Instant::now();
    let guard = inner.resolved_urls.read().await;
    guard
        .get(id)
        .filter(|entry| entry.expires_at > now)
        .map(|entry| entry.url.clone())
}

async fn clear_cached_cdn_url(inner: &AudioProxyInner, id: &str) {
    inner.resolved_urls.write().await.remove(id);
}

async fn get_or_probe_meta(
    inner: &AudioProxyInner,
    id: &str,
    entry: &StreamEntry,
) -> Result<CachedMeta, String> {
    if let Some(cached) = inner.meta_cache.read().await.get(id).cloned() {
        return Ok(cached);
    }

    let item_dir = inner.cache_dir.join(id);
    let meta_path = item_dir.join("meta.json");
    if let Ok(raw) = tokio::fs::read_to_string(&meta_path).await {
        if let Ok(meta) = serde_json::from_str::<CachedMeta>(&raw) {
            if meta.total_size > 0 {
                inner.meta_cache.write().await.insert(id.to_string(), meta.clone());
                return Ok(meta);
            }
        }
    }

    // Probe upstream size cleanly with a single-byte range GET; also captures post-redirect CDN URL.
    let resp = build_upstream_get(
        &inner.client,
        &entry.url,
        entry.token.as_deref(),
        Some("bytes=0-0".to_string()),
    )
    .send()
    .await
    .map_err(|e| format!("Upstream metadata request failed: {e}"))?;

    let final_url = resp.url().to_string();
    let status = resp.status();
    if !status.is_success() && status != reqwest::StatusCode::PARTIAL_CONTENT {
        return Err(format!("Upstream returned HTTP {status} while probing audio"));
    }
    cache_resolved_url(inner, id, &entry.url, &final_url).await;

    let header_ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    let total_size = resp
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(parse_content_range_total)
        .or_else(|| {
            resp.headers()
                .get(reqwest::header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<u64>().ok())
        })
        .unwrap_or(0);

    // Drain tiny body cleanly so the pooled upstream connection is reused immediately.
    let _ = resp.bytes().await;

    if total_size == 0 {
        let mut head_req = inner.client.head(&entry.url);
        if let Some(ref token) = entry.token {
            if is_hf_host(&entry.url) {
                head_req = head_req.bearer_auth(token);
            }
        }
        let head_resp = head_req
            .send()
            .await
            .map_err(|e| format!("Upstream HEAD request failed: {e}"))?;
        let head_final_url = head_resp.url().to_string();
        cache_resolved_url(inner, id, &entry.url, &head_final_url).await;

        let head_len = head_resp
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        if head_len == 0 {
            return Err("Could not determine remote audio length".into());
        }
        let head_ct = head_resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string())
            .or(header_ct);
        let meta = CachedMeta {
            total_size: head_len,
            content_type: infer_content_type(&entry.url, head_ct.as_deref()),
        };
        persist_meta(inner, id, &meta_path, &meta).await;
        return Ok(meta);
    }

    let meta = CachedMeta {
        total_size,
        content_type: infer_content_type(&entry.url, header_ct.as_deref()),
    };
    persist_meta(inner, id, &meta_path, &meta).await;
    Ok(meta)
}

async fn persist_meta(inner: &AudioProxyInner, id: &str, meta_path: &Path, meta: &CachedMeta) {
    if let Some(parent) = meta_path.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }
    if let Ok(json) = serde_json::to_string(meta) {
        let tmp = meta_path.with_extension("json.tmp");
        if tokio::fs::write(&tmp, json).await.is_ok() {
            let _ = tokio::fs::rename(&tmp, meta_path).await;
        }
    }
    inner.meta_cache.write().await.insert(id.to_string(), meta.clone());
}

enum ChunkSource {
    Cached(Vec<u8>),
    InFlight(Arc<InFlightChunk>),
}

/// Returns either complete cached chunk bytes from disk, or a shared progressive in-flight stream.
async fn acquire_chunk_source(
    inner: &Arc<AudioProxyInner>,
    id: &str,
    entry: &StreamEntry,
    total_size: u64,
    chunk_idx: u64,
    warm_lookahead: bool,
) -> ChunkSource {
    let (chunk_start, chunk_end) = chunk_bounds(chunk_idx, total_size);
    let expected_len = (chunk_end - chunk_start + 1) as usize;
    let item_dir = inner.cache_dir.join(id);
    let chunk_path = item_dir.join(format!("{chunk_idx}.bin"));

    if let Ok(bytes) = tokio::fs::read(&chunk_path).await {
        if bytes.len() == expected_len {
            return ChunkSource::Cached(bytes);
        }
    }

    let flight_key = format!("{id}:{chunk_idx}");
    let (flight, should_spawn) = {
        let mut in_flight = inner.in_flight_chunks.lock().await;
        if let Some(existing) = in_flight.get(&flight_key) {
            (Arc::clone(existing), false)
        } else {
            let created = InFlightChunk::new(expected_len);
            in_flight.insert(flight_key.clone(), Arc::clone(&created));
            (created, true)
        }
    };

    if should_spawn {
        let dl_inner = Arc::clone(inner);
        let dl_id = id.to_string();
        let dl_entry = entry.clone();
        let dl_flight = Arc::clone(&flight);
        tauri::async_runtime::spawn(async move {
            let result = stream_chunk_into_flight(
                &dl_inner,
                &dl_id,
                &dl_entry,
                &item_dir,
                &chunk_path,
                chunk_start,
                chunk_end,
                expected_len,
                &dl_flight,
            )
            .await;

            match result {
                Ok(()) => {
                    dl_flight.finish_ok();
                    if warm_lookahead {
                        spawn_lookahead_prefetch(
                            Arc::clone(&dl_inner),
                            dl_id,
                            dl_entry,
                            total_size,
                            chunk_idx,
                        );
                    }
                }
                Err(err) => dl_flight.finish_err(err),
            }

            let mut in_flight = dl_inner.in_flight_chunks.lock().await;
            in_flight.remove(&flight_key);
        });
    }

    ChunkSource::InFlight(flight)
}

async fn send_range_with_cached_cdn(
    inner: &AudioProxyInner,
    id: &str,
    entry: &StreamEntry,
    range_val: &str,
) -> Result<reqwest::Response, String> {
    if let Some(cdn_url) = get_cached_cdn_url(inner, id).await {
        // Pre-signed CDN URLs already carry auth parameters; avoid sending HF bearer header directly.
        if let Ok(resp) = build_upstream_get(&inner.client, &cdn_url, None, Some(range_val.to_string()))
            .send()
            .await
        {
            let status = resp.status();
            if status == reqwest::StatusCode::PARTIAL_CONTENT || status.is_success() {
                return Ok(resp);
            }
            if status == reqwest::StatusCode::UNAUTHORIZED
                || status == reqwest::StatusCode::FORBIDDEN
                || status == reqwest::StatusCode::GONE
                || status == reqwest::StatusCode::NOT_FOUND
            {
                clear_cached_cdn_url(inner, id).await;
            } else {
                return Err(format!("Upstream CDN returned HTTP {status} for chunk"));
            }
        } else {
            clear_cached_cdn_url(inner, id).await;
        }
    }

    let resp = build_upstream_get(
        &inner.client,
        &entry.url,
        entry.token.as_deref(),
        Some(range_val.to_string()),
    )
    .send()
    .await
    .map_err(|e| format!("Upstream chunk fetch failed: {e}"))?;

    let status = resp.status();
    if status != reqwest::StatusCode::PARTIAL_CONTENT && !status.is_success() {
        return Err(format!("Upstream returned HTTP {status} for chunk"));
    }
    let final_url = resp.url().to_string();
    cache_resolved_url(inner, id, &entry.url, &final_url).await;
    Ok(resp)
}

#[allow(clippy::too_many_arguments)]
async fn stream_chunk_into_flight(
    inner: &AudioProxyInner,
    id: &str,
    entry: &StreamEntry,
    item_dir: &Path,
    chunk_path: &Path,
    chunk_start: u64,
    chunk_end: u64,
    expected_len: usize,
    flight: &InFlightChunk,
) -> Result<(), String> {
    let range_val = format!("bytes={chunk_start}-{chunk_end}");
    let mut resp = send_range_with_cached_cdn(inner, id, entry, &range_val).await?;
    let status = resp.status();

    let mut received_full_offset: u64 = 0;
    while let Some(piece) = resp
        .chunk()
        .await
        .map_err(|e| format!("Failed reading upstream chunk stream: {e}"))?
    {
        if status == reqwest::StatusCode::OK {
            // Origin ignored Range and returned the full stream; only forward our chunk window.
            let piece_start = received_full_offset;
            let piece_end = received_full_offset + (piece.len() as u64).saturating_sub(1);
            received_full_offset += piece.len() as u64;

            if !piece.is_empty() && piece_end >= chunk_start && piece_start <= chunk_end {
                let slice_start = (chunk_start.saturating_sub(piece_start)) as usize;
                let slice_end =
                    ((chunk_end.min(piece_end) - piece_start) as usize + 1).min(piece.len());
                if slice_start < slice_end {
                    flight.append_bytes(&piece[slice_start..slice_end]);
                }
            }
            if received_full_offset > chunk_end {
                break;
            }
        } else if !piece.is_empty() {
            let current_len = {
                let guard = flight.state.lock().unwrap_or_else(|e| e.into_inner());
                guard.data.len()
            };
            let remaining = expected_len.saturating_sub(current_len);
            if remaining == 0 {
                break;
            }
            let take = piece.len().min(remaining);
            flight.append_bytes(&piece[..take]);
            if take == remaining {
                break;
            }
        }
    }

    let full_bytes = {
        let guard = flight.state.lock().unwrap_or_else(|e| e.into_inner());
        complete_chunk_bytes(&guard.data, expected_len)?
    };

    let _ = tokio::fs::create_dir_all(item_dir).await;
    let tmp = item_dir.join(format!(
        "{}.tmp",
        chunk_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("chunk")
    ));
    if tokio::fs::write(&tmp, &full_bytes).await.is_ok() {
        let _ = tokio::fs::rename(&tmp, chunk_path).await;
    }

    Ok(())
}

/// A connection dropped by the server ends the stream without an error, so the
/// length is the only proof that a chunk is whole. Reporting a short chunk as
/// finished would leave the player waiting for bytes that never arrive; an error
/// closes the connection and lets the player ask for the range again.
fn complete_chunk_bytes(data: &[u8], expected_len: usize) -> Result<Vec<u8>, String> {
    if data.len() != expected_len {
        return Err(format!(
            "Upstream closed the connection early ({} of {} bytes)",
            data.len(),
            expected_len
        ));
    }
    Ok(data.to_vec())
}

async fn await_flight_complete(flight: &InFlightChunk) -> Result<Vec<u8>, String> {
    loop {
        let notified = flight.notify.notified();
        {
            let guard = flight.state.lock().unwrap_or_else(|e| e.into_inner());
            match &guard.status {
                FlightStatus::Done => return Ok(guard.data.clone()),
                FlightStatus::Failed(err) => return Err(err.clone()),
                FlightStatus::Downloading => {}
            }
        }
        notified.await;
    }
}

async fn fetch_chunk_bytes(
    inner: &Arc<AudioProxyInner>,
    id: &str,
    entry: &StreamEntry,
    total_size: u64,
    chunk_idx: u64,
) -> Result<Vec<u8>, String> {
    match acquire_chunk_source(inner, id, entry, total_size, chunk_idx, false).await {
        ChunkSource::Cached(bytes) => Ok(bytes),
        ChunkSource::InFlight(flight) => await_flight_complete(&flight).await,
    }
}

fn spawn_lookahead_prefetch(
    inner: Arc<AudioProxyInner>,
    id: String,
    entry: StreamEntry,
    total_size: u64,
    current_chunk: u64,
) {
    let total_chunks = total_size.div_ceil(CHUNK_SIZE);
    let item_dir = inner.cache_dir.join(&id);
    for offset in 1..=PREFETCH_AHEAD_CHUNKS {
        let target_chunk = current_chunk + offset;
        if target_chunk >= total_chunks {
            break;
        }
        let task_inner = Arc::clone(&inner);
        let task_id = id.clone();
        let task_entry = entry.clone();
        let chunk_path = item_dir.join(format!("{target_chunk}.bin"));
        tauri::async_runtime::spawn(async move {
            if tokio::fs::try_exists(&chunk_path).await.unwrap_or(false) {
                return;
            }
            let Ok(_permit) = task_inner.prefetch_sem.acquire().await else {
                return;
            };
            if tokio::fs::try_exists(&chunk_path).await.unwrap_or(false) {
                return;
            }
            let _ = fetch_chunk_bytes(&task_inner, &task_id, &task_entry, total_size, target_chunk)
                .await;
        });
    }
}

/// Streams a `206 Partial Content` slice progressively from an active `InFlightChunk`.
/// Waits until the first required byte arrives before emitting HTTP `206` headers so
/// upstream errors still surface cleanly as `502 Bad Gateway`.
async fn stream_inflight_slice<W: tokio::io::AsyncWrite + Unpin>(
    writer: &mut W,
    flight: &InFlightChunk,
    content_type: &str,
    req_start: u64,
    slice_from: usize,
    slice_end_excl: usize,
    total_size: u64,
    keep_alive: bool,
) -> Result<bool, std::io::Error> {
    let mut cursor = slice_from;
    let mut headers_sent = false;
    let total_slice_len = slice_end_excl.saturating_sub(slice_from);
    let actual_end = req_start + (total_slice_len as u64).saturating_sub(1);
    let conn_val = if keep_alive { "keep-alive" } else { "close" };

    while cursor < slice_end_excl {
        let notified = flight.notify.notified();
        let (pending, status) = {
            let guard = flight.state.lock().unwrap_or_else(|e| e.into_inner());
            let available_end = guard.data.len().min(slice_end_excl);
            let pending = if available_end > cursor {
                guard.data[cursor..available_end].to_vec()
            } else {
                Vec::new()
            };
            (pending, guard.status.clone())
        };

        if !pending.is_empty() {
            if !headers_sent {
                let headers = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Type: {content_type}\r\nContent-Range: bytes {req_start}-{actual_end}/{total_size}\r\nContent-Length: {total_slice_len}\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: private, max-age=3600\r\nConnection: {conn_val}\r\n\r\n"
                );
                writer.write_all(headers.as_bytes()).await?;
                headers_sent = true;
            }
            writer.write_all(&pending).await?;
            writer.flush().await?;
            cursor += pending.len();
            continue;
        }

        match status {
            FlightStatus::Done => break,
            FlightStatus::Failed(err) => {
                if !headers_sent {
                    write_simple_status(writer, "502 Bad Gateway", &err, false).await?;
                    return Ok(false);
                }
                return Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, err));
            }
            FlightStatus::Downloading => {
                notified.await;
            }
        }
    }

    if !headers_sent {
        let headers = format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Type: {content_type}\r\nContent-Range: bytes {req_start}-{actual_end}/{total_size}\r\nContent-Length: 0\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: private, max-age=3600\r\nConnection: {conn_val}\r\n\r\n"
        );
        writer.write_all(headers.as_bytes()).await?;
        writer.flush().await?;
    }

    Ok(keep_alive)
}

async fn handle_connection(stream: TcpStream, inner: Arc<AudioProxyInner>) -> Result<(), std::io::Error> {
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);

    loop {
        let mut request_line = String::new();
        let n = reader.read_line(&mut request_line).await?;
        if n == 0 {
            return Ok(());
        }

        let mut parts = request_line.split_whitespace();
        let method = parts.next().unwrap_or("").to_ascii_uppercase();
        let raw_target = parts.next().unwrap_or("/");
        let version = parts.next().unwrap_or("HTTP/1.1");
        let path = raw_target.split('?').next().unwrap_or("/");

        let mut range_header: Option<String> = None;
        let mut client_wants_close = version.eq_ignore_ascii_case("HTTP/1.0");
        loop {
            let mut line = String::new();
            let bytes_read = reader.read_line(&mut line).await?;
            if bytes_read == 0 || line == "\r\n" || line == "\n" {
                break;
            }
            if let Some((name, val)) = line.split_once(':') {
                let lower_name = name.trim().to_ascii_lowercase();
                if lower_name == "range" {
                    range_header = Some(val.trim().to_string());
                } else if lower_name == "connection" {
                    let lower_val = val.trim().to_ascii_lowercase();
                    if lower_val.contains("close") {
                        client_wants_close = true;
                    } else if lower_val.contains("keep-alive") {
                        client_wants_close = false;
                    }
                }
            }
        }
        let keep_alive = !client_wants_close;
        let conn_val = if keep_alive { "keep-alive" } else { "close" };

        if method == "OPTIONS" {
            let res = format!(
                "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: Range\r\nContent-Length: 0\r\nConnection: {conn_val}\r\n\r\n"
            );
            write_half.write_all(res.as_bytes()).await?;
            write_half.flush().await?;
            if !keep_alive {
                return Ok(());
            }
            continue;
        }

        if method != "GET" && method != "HEAD" {
            write_simple_status(&mut write_half, "405 Method Not Allowed", "Method not allowed", false).await?;
            return Ok(());
        }

        let Some(id) = path.strip_prefix("/stream/") else {
            write_simple_status(&mut write_half, "404 Not Found", "Unknown proxy route", false).await?;
            return Ok(());
        };
        if id.is_empty() || id.contains('/') || id.contains("..") {
            write_simple_status(&mut write_half, "400 Bad Request", "Invalid stream id", false).await?;
            return Ok(());
        }

        let entry = {
            let streams = inner.streams.read().await;
            streams.get(id).cloned()
        };
        let Some(entry) = entry else {
            write_simple_status(&mut write_half, "404 Not Found", "Stream not registered", false).await?;
            return Ok(());
        };

        let meta = match get_or_probe_meta(&inner, id, &entry).await {
            Ok(m) => m,
            Err(err) => {
                write_simple_status(&mut write_half, "502 Bad Gateway", &err, false).await?;
                return Ok(());
            }
        };

        if method == "HEAD" {
            let headers = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: private, max-age=3600\r\nConnection: {}\r\n\r\n",
                meta.content_type, meta.total_size, conn_val
            );
            write_half.write_all(headers.as_bytes()).await?;
            write_half.flush().await?;
            if !keep_alive {
                return Ok(());
            }
            continue;
        }

        if let Some(ref rh) = range_header {
            let Some((req_start, req_end)) = parse_range_header(rh, meta.total_size) else {
                let headers = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{}\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\nConnection: {}\r\n\r\n",
                    meta.total_size, conn_val
                );
                write_half.write_all(headers.as_bytes()).await?;
                write_half.flush().await?;
                if !keep_alive {
                    return Ok(());
                }
                continue;
            };

            let chunk_idx = req_start / CHUNK_SIZE;
            let (chunk_start, chunk_end) = chunk_bounds(chunk_idx, meta.total_size);
            let serve_end = req_end.min(chunk_end);

            let slice_from = (req_start - chunk_start) as usize;
            let slice_to = (serve_end - chunk_start) as usize + 1;
            let should_warm_lookahead = req_start > 0 || req_end.saturating_sub(req_start) > 4096;

            let stay_open = match acquire_chunk_source(&inner, id, &entry, meta.total_size, chunk_idx, should_warm_lookahead).await {
                ChunkSource::Cached(chunk_bytes) => {
                    if should_warm_lookahead {
                        spawn_lookahead_prefetch(
                            Arc::clone(&inner),
                            id.to_string(),
                            entry.clone(),
                            meta.total_size,
                            chunk_idx,
                        );
                    }
                    let bounded_to = slice_to.min(chunk_bytes.len());
                    let payload = &chunk_bytes[slice_from.min(bounded_to)..bounded_to];
                    let actual_end = req_start + (payload.len() as u64).saturating_sub(1);
                    let headers = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Type: {}\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: private, max-age=3600\r\nConnection: {}\r\n\r\n",
                        meta.content_type,
                        req_start,
                        actual_end,
                        meta.total_size,
                        payload.len(),
                        conn_val
                    );
                    write_half.write_all(headers.as_bytes()).await?;
                    write_half.write_all(payload).await?;
                    write_half.flush().await?;
                    keep_alive
                }
                ChunkSource::InFlight(flight) => {
                    stream_inflight_slice(
                        &mut write_half,
                        &flight,
                        &meta.content_type,
                        req_start,
                        slice_from,
                        slice_to,
                        meta.total_size,
                        keep_alive,
                    )
                    .await?
                }
            };

            if !stay_open {
                return Ok(());
            }
            continue;
        }

        // Fallback: GET without Range header (stream sequentially through cached chunks).
        let headers = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: private, max-age=3600\r\nConnection: {}\r\n\r\n",
            meta.content_type, meta.total_size, conn_val
        );
        write_half.write_all(headers.as_bytes()).await?;

        let total_chunks = meta.total_size.div_ceil(CHUNK_SIZE);
        for chunk_idx in 0..total_chunks {
            let bytes = match fetch_chunk_bytes(&inner, id, &entry, meta.total_size, chunk_idx).await {
                Ok(b) => b,
                Err(_) => return Ok(()),
            };
            if write_half.write_all(&bytes).await.is_err() {
                return Ok(());
            }
        }
        write_half.flush().await?;
        if !keep_alive {
            return Ok(());
        }
    }
}

async fn write_simple_status<W: tokio::io::AsyncWrite + Unpin>(
    writer: &mut W,
    status: &str,
    body: &str,
    keep_alive: bool,
) -> Result<(), std::io::Error> {
    let payload = body.as_bytes();
    let conn_val = if keep_alive { "keep-alive" } else { "close" };
    let res = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nConnection: {conn_val}\r\n\r\n",
        payload.len()
    );
    writer.write_all(res.as_bytes()).await?;
    writer.write_all(payload).await?;
    writer.flush().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_a_chunk_cut_short_by_the_server() {
        assert_eq!(complete_chunk_bytes(&[1, 2, 3], 3), Ok(vec![1, 2, 3]));
        assert!(complete_chunk_bytes(&[1, 2], 3).is_err());
        assert!(complete_chunk_bytes(&[], 3).is_err());
    }

    #[test]
    fn parses_open_and_bounded_ranges() {
        assert_eq!(parse_range_header("bytes=0-", 1000), Some((0, 999)));
        assert_eq!(parse_range_header("bytes=100-249", 1000), Some((100, 249)));
        assert_eq!(parse_range_header("bytes=100-5000", 1000), Some((100, 999)));
        assert_eq!(parse_range_header("bytes=-128", 1000), Some((872, 999)));
        assert_eq!(parse_range_header("bytes=1000-", 1000), None);
    }

    #[test]
    fn hashes_urls_deterministically() {
        let a = deterministic_stream_id("https://huggingface.co/datasets/a/b/resolve/main/audio/001.mp3");
        let b = deterministic_stream_id("https://huggingface.co/datasets/a/b/resolve/main/audio/001.mp3");
        let c = deterministic_stream_id("https://huggingface.co/datasets/a/b/resolve/main/audio/002.mp3");
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_eq!(a.len(), 32);
    }

    #[test]
    fn restricts_hf_token_forwarding_to_hf_domains() {
        assert!(is_hf_host("https://huggingface.co/datasets/user/repo/resolve/main/001.mp3"));
        assert!(is_hf_host("https://cdn-lfs-us-1.huggingface.co/foo"));
        assert!(is_hf_host("https://cas-bridge.xethub.hf.co/bar"));
        assert!(!is_hf_host("https://evil.example.com/huggingface.co/001.mp3"));
    }

    #[test]
    fn streams_inflight_slice_progressively_before_completion() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("tokio runtime");
        rt.block_on(async {
            let flight = InFlightChunk::new(10);
            let producer = Arc::clone(&flight);
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(15)).await;
                producer.append_bytes(b"hello");
                tokio::time::sleep(Duration::from_millis(15)).await;
                producer.append_bytes(b"world");
                producer.finish_ok();
            });

            let mut sink: Vec<u8> = Vec::new();
            let stay_open = stream_inflight_slice(&mut sink, &flight, "audio/mpeg", 2, 2, 7, 10, true)
                .await
                .expect("stream slice should succeed");
            assert!(stay_open);
            let response = String::from_utf8(sink).expect("valid ascii headers+body");
            assert!(response.starts_with("HTTP/1.1 206 Partial Content\r\n"));
            assert!(response.contains("Content-Range: bytes 2-6/10\r\n"));
            assert!(response.contains("Content-Length: 5\r\n"));
            assert!(response.contains("Connection: keep-alive\r\n"));
            assert!(response.ends_with("llowo"));
        });
    }
}
