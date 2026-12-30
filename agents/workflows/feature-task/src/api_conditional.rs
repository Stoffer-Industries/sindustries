//! Conditional-read transport for the Lobster's Rust Tasks API client.
//!
//! The Tasks API answers a conditional read with `304 Not Modified` when the
//! request carries a matching `If-None-Match` validator (the per-task
//! projection revision, `services/tasks-api/src/routes/tasks/_etag.ts`).
//! A client that never holds the validator pays the FULL payload on every
//! pass, and the Lobster re-reads a task 14+ times per workflow run — the
//! measured cost of that is 3,207 calls / 230,380 comment rows in the
//! 2026-12-27 baseline window (task `ea61dc67` AC3).
//!
//! This module keeps the validator and the last-good body in a durable file
//! and replays the body ONLY when the server confirms it is still current.
//! It mirrors the Python client's contract
//! (`agents/skills/ops/tasks-api/tasks_api_client.py::conditional_get_json`
//! and `get_workflow_projection`) so both halves of the workflow speak the
//! same conditional-read rules.
//!
//! The rules, in full:
//!
//! - A `200` that carries an `ETag` stores the validator and the body.
//! - A `200` with NO validator is live and correct but not reusable, so any
//!   older entry for that path is DROPPED rather than left to answer a
//!   later conditional read.
//! - A `304` is the ONLY thing that authorises reuse of a stored body. A
//!   `304` with no stored entry is a protocol error, not a fresh body: the
//!   client never sent a validator it could not have had, so the server
//!   answered a request the client never made conditionally.
//! - The cache is NEVER an offline fallback. Every other failure
//!   propagates, and the last-good body is left untouched.
//!
//! Entries are keyed by (origin, credential scope, path). The path is part
//! of the key, so a detail-route entry (`/tasks/:id`) and a projection-route
//! entry (`/tasks/:id/workflow-projection`) can never be confused for one
//! another even though they share one file.
//!
//! The credential scope is a short SHA-256 digest of the `Authorization`
//! header. The credential itself is never written to disk — only the
//! digest — so two callers with different credentials can never read each
//! other's cached body out of a shared namespace.

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

/// Envelope version. A file written by a different version is ignored
/// (treated as an empty cache) rather than half-understood.
const CACHE_VERSION: u32 = 1;

/// Cache file name. One file per client; the path is part of every key.
const CACHE_FILENAME: &str = "task-responses-v1.json";

/// Environment override for the cache location (tests and operators).
const CACHE_ENV_VAR: &str = "FEATURE_TASK_CACHE_PATH";

/// Directory segment for this client's cache. The Lobster acts as one
/// actor, so it gets its own namespace and never shares a file with
/// another agent's client.
const CACHE_AGENT_SCOPE: &str = "feature-task-lobster";

/// One cached read: the validator the server issued and the body it
/// answered with.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct CacheEntry {
    etag: String,
    body: Value,
}

/// The durable cache envelope: origin -> credential scope -> path -> entry.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct CacheFile {
    version: u32,
    #[serde(default)]
    origins: BTreeMap<String, BTreeMap<String, BTreeMap<String, CacheEntry>>>,
}

impl Default for CacheFile {
    fn default() -> Self {
        // The version is part of the envelope, so an empty cache is a
        // WELL-FORMED cache at the current version — not a zeroed
        // envelope that `load_cache` would reject on the next read.
        CacheFile {
            version: CACHE_VERSION,
            origins: BTreeMap::new(),
        }
    }
}

/// The outcome of one conditional read.
#[derive(Debug, Clone)]
pub(crate) struct ConditionalRead {
    /// The HTTP status: `200` for a live body, `304` for a replay.
    pub status: u16,
    /// The response body (`{"data": ...}` — the API's own envelope).
    pub body: Value,
    /// True when the body was replayed from the cache after a
    /// server-confirmed `304`.
    pub served_from_cache: bool,
}

/// Resolve the durable cache file for this client.
///
/// `FEATURE_TASK_CACHE_PATH` overrides the location. The default is under
/// the agent's own cache directory, so this client never shares a file with
/// another agent's client.
pub(crate) fn cache_path() -> PathBuf {
    if let Ok(override_path) = std::env::var(CACHE_ENV_VAR) {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let base = match std::env::var("HOME") {
        Ok(home) if !home.trim().is_empty() => PathBuf::from(home)
            .join(".openclaw")
            .join("cache")
            .join("tasks-api"),
        _ => std::env::temp_dir()
            .join("openclaw-cache")
            .join("tasks-api"),
    };
    base.join(CACHE_AGENT_SCOPE).join(CACHE_FILENAME)
}

/// A short, non-reversible label for the authorization scope of a read.
///
/// The credential itself is never stored — only a digest of it — so two
/// callers with different credentials can never read each other's cached
/// body out of a shared namespace.
fn auth_scope(authorization: &str) -> String {
    let auth = authorization.trim();
    if auth.is_empty() {
        return "anon".to_string();
    }
    let digest = Sha256::digest(auth.as_bytes());
    hex(&digest)[..16].to_string()
}

/// Lowercase hex encoding of `bytes`.
fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// Read the cache envelope. Anything unreadable is an empty cache.
fn load_cache(path: &Path) -> CacheFile {
    let Ok(raw) = fs::read_to_string(path) else {
        return CacheFile::default();
    };
    let Ok(cache) = serde_json::from_str::<CacheFile>(&raw) else {
        return CacheFile::default();
    };
    if cache.version != CACHE_VERSION {
        return CacheFile::default();
    }
    cache
}

/// Write the cache atomically and privately.
///
/// The payload is written to a sibling temporary file, flushed, locked down
/// to `0600` and then moved into place with a rename, so a reader never
/// sees a partial file and a crash never leaves one behind.
fn store_cache(path: &Path, cache: &CacheFile) {
    let Ok(serialised) = serde_json::to_vec(cache) else {
        return;
    };
    let Some(parent) = path.parent() else {
        return;
    };
    if fs::create_dir_all(parent).is_err() {
        return;
    }
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("task-responses");
    let temp = parent.join(format!(".{name}.{}.tmp", std::process::id()));
    let _ = fs::remove_file(&temp);
    if write_private(&temp, &serialised).is_err() {
        let _ = fs::remove_file(&temp);
        return;
    }
    if fs::rename(&temp, path).is_err() {
        let _ = fs::remove_file(&temp);
    }
}

/// Write `bytes` to `path` with owner-only permissions where the platform
/// supports it.
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    #[cfg(not(unix))]
    {
        let mut file = fs::File::create(path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    Ok(())
}

/// Look up a cached read. A miss is `None`, never an error.
fn cache_lookup(path: &Path, origin: &str, scope: &str, key: &str) -> Option<CacheEntry> {
    let cache = load_cache(path);
    cache
        .origins
        .get(origin)
        .and_then(|scopes| scopes.get(scope))
        .and_then(|entries| entries.get(key))
        .cloned()
}

/// Store (or drop) the cached read for one path.
///
/// `entry: None` DROPS any older entry: a `200` with no validator is live
/// and correct but not reusable, so leaving the old entry in place would
/// let a later conditional read present a validator the server no longer
/// recognises.
fn cache_store(path: &Path, origin: &str, scope: &str, key: &str, entry: Option<CacheEntry>) {
    let mut cache = load_cache(path);
    let scopes = cache.origins.entry(origin.to_string()).or_default();
    let entries = scopes.entry(scope.to_string()).or_default();
    match entry {
        Some(entry) => {
            entries.insert(key.to_string(), entry);
        }
        None => {
            if entries.remove(key).is_none() {
                // Nothing to drop — do not rewrite the file for a no-op.
                return;
            }
        }
    }
    store_cache(path, &cache);
}

/// GET `path` with conditional-read support.
///
/// Returns the status (`304` when the server confirmed the cached body is
/// still current, `200` for a live response), the body, and whether the
/// body was replayed from the cache.
pub(crate) fn conditional_get_json(
    base_url: &str,
    path: &str,
    authorization: &str,
) -> Result<ConditionalRead> {
    let base = base_url.trim_end_matches('/');
    let url = format!("{base}{path}");
    let scope = auth_scope(authorization);
    let cache_file = cache_path();
    let entry = cache_lookup(&cache_file, base, &scope, path);

    // A GET is idempotent, so a transient gateway failure may be retried.
    // The reason it needs to be: the Tasks API runs on a single Fly Machine,
    // and `flyctl secrets set` (which the production deploy workflow runs on
    // every deploy) replaces that Machine. While it is restarting, the Fly
    // edge answers every read with 502 — see `crate::api_retry` for the
    // measured instance and the exact contract.
    let response = crate::api_retry::with_transient_retry(
        &format!("API GET {path} failed"),
        |err| anyhow::Error::new(*err),
        || {
            let mut request = ureq::get(&url).set("Authorization", authorization);
            if let Some(entry) = entry.as_ref() {
                request = request.set("If-None-Match", &entry.etag);
            }
            request.call().map_err(Box::new)
        },
    )?;
    let status = response.status();

    if status == 304 {
        let Some(entry) = entry else {
            return Err(anyhow!(
                "the server answered 304 Not Modified for {path} but no cached entry \
                 existed to replay; the conditional read contract is broken"
            ));
        };
        return Ok(ConditionalRead {
            status,
            body: entry.body,
            served_from_cache: true,
        });
    }

    if status != 200 {
        return Err(anyhow!(
            "API GET {path} returned unexpected status {status}"
        ));
    }

    let etag = response
        .header("ETag")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let body: Value = response
        .into_json()
        .map_err(|err| anyhow!("decode API response for {path}: {err}"))?;

    match etag {
        Some(etag) => cache_store(
            &cache_file,
            base,
            &scope,
            path,
            Some(CacheEntry {
                etag,
                body: body.clone(),
            }),
        ),
        None => cache_store(&cache_file, base, &scope, path, None),
    }

    Ok(ConditionalRead {
        status,
        body,
        served_from_cache: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::time::Duration;

    /// A canned HTTP response for the stub server.
    struct StubResponse {
        status: &'static str,
        headers: Vec<(&'static str, &'static str)>,
        body: String,
    }

    impl StubResponse {
        fn ok(body: &str) -> Self {
            StubResponse {
                status: "200 OK",
                headers: vec![("Content-Type", "application/json")],
                body: body.to_string(),
            }
        }

        fn not_modified() -> Self {
            StubResponse {
                status: "304 Not Modified",
                headers: Vec::new(),
                body: String::new(),
            }
        }

        /// What the Fly edge returns while the app's only Machine is
        /// restarting (`flyctl secrets set` replaces it).
        fn bad_gateway() -> Self {
            StubResponse {
                status: "502 Bad Gateway",
                headers: Vec::new(),
                body: String::new(),
            }
        }

        /// A deterministic client error, which must never be retried.
        fn unauthorized() -> Self {
            StubResponse {
                status: "401 Unauthorized",
                headers: vec![("Content-Type", "application/json")],
                body: "{\"error\":{\"code\":\"AUTH_REQUIRED\"}}".to_string(),
            }
        }

        fn with_etag(mut self, etag: &'static str) -> Self {
            self.headers.push(("ETag", etag));
            self
        }
    }

    /// Serve `responses` in order and record the request text of each.
    ///
    /// The stub reads the whole request before answering, because a server
    /// that answers mid-upload makes the client fail for reasons that have
    /// nothing to do with the behaviour under test.
    fn spawn_stub(responses: Vec<StubResponse>) -> (String, std::thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub Tasks API");
        let port = listener.local_addr().expect("local addr").port();

        let handle = std::thread::spawn(move || {
            let mut seen: Vec<String> = Vec::new();
            for stub in responses {
                let (mut stream, _) = match listener.accept() {
                    Ok(pair) => pair,
                    Err(_) => break,
                };
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let mut buffer: Vec<u8> = Vec::new();
                let mut chunk = [0u8; 1024];
                loop {
                    let read = match stream.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(count) => count,
                        Err(_) => break,
                    };
                    buffer.extend_from_slice(&chunk[..read]);
                    if String::from_utf8_lossy(&buffer).contains("\r\n\r\n") {
                        break;
                    }
                }
                seen.push(String::from_utf8_lossy(&buffer).to_string());
                let mut response = format!("HTTP/1.1 {}\r\n", stub.status);
                for (name, value) in &stub.headers {
                    response.push_str(&format!("{name}: {value}\r\n"));
                }
                if !stub.body.is_empty() {
                    response.push_str(&format!("Content-Length: {}\r\n", stub.body.len()));
                }
                response.push_str("Connection: close\r\n\r\n");
                response.push_str(&stub.body);
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
            seen
        });

        (format!("http://127.0.0.1:{port}"), handle)
    }

    /// Point the cache at a throwaway file for the duration of `body`.
    fn with_temp_cache<T>(body: impl FnOnce(&Path) -> T) -> T {
        let _guard = crate::ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("task-responses-v1.json");
        let previous = std::env::var_os(CACHE_ENV_VAR);
        std::env::set_var(CACHE_ENV_VAR, &path);
        let result = body(&path);
        match previous {
            Some(value) => std::env::set_var(CACHE_ENV_VAR, value),
            None => std::env::remove_var(CACHE_ENV_VAR),
        }
        result
    }

    #[test]
    fn auth_scope_is_stable_and_credential_specific() {
        let first = auth_scope("Bearer token-a");
        let second = auth_scope("Bearer token-a");
        let other = auth_scope("Bearer token-b");

        assert_eq!(first, second, "the same credential must map to one scope");
        assert_ne!(first, other, "different credentials must not share a scope");
        assert_eq!(auth_scope(""), "anon");
        assert_eq!(auth_scope("   "), "anon");
        assert!(
            !first.contains("token-a"),
            "the credential itself must never be written to disk"
        );
    }

    #[test]
    fn a_cached_entry_round_trips_and_is_dropped_on_request() {
        with_temp_cache(|path| {
            let entry = CacheEntry {
                etag: "\"v1\"".to_string(),
                body: serde_json::json!({"data": {"id": "t1"}}),
            };

            cache_store(
                path,
                "http://origin",
                "scope",
                "/tasks/t1",
                Some(entry.clone()),
            );
            let found = cache_lookup(path, "http://origin", "scope", "/tasks/t1");
            assert_eq!(found.map(|entry| entry.etag), Some("\"v1\"".to_string()));

            // A different scope (different credential) must not see it.
            assert!(cache_lookup(path, "http://origin", "other-scope", "/tasks/t1").is_none());
            // A different path must not see it.
            assert!(cache_lookup(path, "http://origin", "scope", "/tasks/t2").is_none());

            cache_store(path, "http://origin", "scope", "/tasks/t1", None);
            assert!(cache_lookup(path, "http://origin", "scope", "/tasks/t1").is_none());
        });
    }

    #[test]
    fn a_transient_502_is_retried_until_the_read_succeeds() {
        // The Tasks API runs on a single Fly Machine, and the production
        // deploy workflow runs `flyctl secrets set` on every deploy, which
        // replaces that Machine. While it is restarting, the Fly edge
        // answers every read with 502. The read must survive that instead of
        // failing the whole sweep.
        crate::api_retry::reset_consecutive_exhausted();
        with_temp_cache(|_path| {
            let (base_url, server) = spawn_stub(vec![
                StubResponse::bad_gateway(),
                StubResponse::ok("{\"data\":{\"id\":\"t1\"}}"),
            ]);

            let read = conditional_get_json(&base_url, "/tasks/t1", "Bearer token-a")
                .expect("a transient 502 must be retried, not surfaced");
            assert_eq!(read.status, 200);
            assert_eq!(read.body["data"]["id"], "t1");

            let requests = server.join().expect("stub server thread");
            assert_eq!(
                requests.len(),
                2,
                "the read must be attempted again after the 502"
            );
        });
    }

    #[test]
    fn a_401_is_not_retried() {
        // A 401 is deterministic: the credential will not become valid by
        // trying again, and the structured error must survive.
        crate::api_retry::reset_consecutive_exhausted();
        with_temp_cache(|_path| {
            let (base_url, server) = spawn_stub(vec![StubResponse::unauthorized()]);

            let error = conditional_get_json(&base_url, "/tasks/t1", "Bearer token-a")
                .expect_err("a 401 must not be retried");
            assert!(
                format!("{error:#}").contains("401"),
                "the status must survive: {error:#}"
            );

            let requests = server.join().expect("stub server thread");
            assert_eq!(requests.len(), 1, "a 401 must not be retried");
        });
    }

    #[test]
    fn a_200_with_a_validator_stores_the_entry_and_a_304_replays_it() {
        with_temp_cache(|path| {
            let (base_url, server) = spawn_stub(vec![
                StubResponse::ok("{\"data\":{\"id\":\"t1\"}}").with_etag("\"rev-1\""),
                StubResponse::not_modified(),
            ]);

            let first = conditional_get_json(&base_url, "/tasks/t1", "Bearer token-a")
                .expect("the first read must succeed");
            assert_eq!(first.status, 200);
            assert!(!first.served_from_cache);
            assert_eq!(first.body["data"]["id"], "t1");

            let second = conditional_get_json(&base_url, "/tasks/t1", "Bearer token-a")
                .expect("the conditional read must succeed");
            assert_eq!(second.status, 304);
            assert!(second.served_from_cache);
            assert_eq!(
                second.body["data"]["id"], "t1",
                "a 304 must replay the last-good body"
            );

            let requests = server.join().expect("stub server thread");
            assert_eq!(requests.len(), 2);
            assert!(
                !requests[0].to_lowercase().contains("if-none-match"),
                "the first read has no cached entry, so it must not send a validator"
            );
            assert!(
                requests[1]
                    .to_lowercase()
                    .contains("if-none-match: \"rev-1\""),
                "the second read must send the stored validator"
            );
            assert!(path.exists(), "the validator must be stored durably");
        });
    }

    #[test]
    fn a_304_without_a_cached_entry_is_a_protocol_error() {
        with_temp_cache(|_path| {
            let (base_url, server) = spawn_stub(vec![StubResponse::not_modified()]);

            let error = conditional_get_json(&base_url, "/tasks/t1", "Bearer token-a")
                .expect_err("a 304 with nothing to replay must fail");
            assert!(
                error
                    .to_string()
                    .contains("conditional read contract is broken"),
                "unexpected error: {error}"
            );
            server.join().expect("stub server thread");
        });
    }

    #[test]
    fn a_200_without_a_validator_drops_the_older_entry() {
        with_temp_cache(|path| {
            let (base_url, server) = spawn_stub(vec![
                StubResponse::ok("{\"data\":{\"id\":\"t1\"}}").with_etag("\"rev-1\""),
                StubResponse::ok("{\"data\":{\"id\":\"t1\"}}"),
            ]);

            conditional_get_json(&base_url, "/tasks/t1", "Bearer token-a")
                .expect("the first read must succeed");
            assert!(
                cache_lookup(path, &base_url, &auth_scope("Bearer token-a"), "/tasks/t1").is_some(),
                "the first read stores the entry"
            );

            conditional_get_json(&base_url, "/tasks/t1", "Bearer token-a")
                .expect("the second read must succeed");
            assert!(
                cache_lookup(path, &base_url, &auth_scope("Bearer token-a"), "/tasks/t1").is_none(),
                "a 200 with no validator must drop the older entry rather than leave it \
                 to answer a later conditional read"
            );

            let requests = server.join().expect("stub server thread");
            assert_eq!(requests.len(), 2);
            assert!(
                requests[1]
                    .to_lowercase()
                    .contains("if-none-match: \"rev-1\""),
                "the older validator is still sent — the server is the one that decides"
            );
        });
    }
}
