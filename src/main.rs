// Headless account-node daemon: Muse accounts (via extracted diehao
// protocol modules, Apache-2.0) exposed as development nodes.
// Binds 127.0.0.1 only; Bearer auth via env ACCOUNT_NODE_TOKEN.
// Endpoints never return cookie headers. LoginFlow injects only a cred_ref;
// the cookie is resolved per use from the cred-broker 0600 admin socket
// (env BROKER_ADMIN_SOCKET, kind=login-session, consumer=account-node-daemon)
// and never persisted (accounts.json is ref-only).
mod accounts;
mod extensions;
mod observability;
mod platform;
mod protocol_client;
mod protocol_muse;
mod providers;
mod proxy_bridge;
mod storage;

use accounts::{Account, AccountStore};
use axum::{
  extract::{Request, State},
  http::{header, StatusCode},
  middleware::{self, Next},
  response::{IntoResponse, Response},
  routing::{delete, get, post},
  Json, Router,
};
use protocol_client::ProtocolOutcome;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

pub struct AppState {
  store: AccountStore,
  token: String,
}

fn err(status: StatusCode, msg: &str) -> Response {
  (status, Json(json!({"error": msg}))).into_response()
}

pub fn bearer_ok(expected: &str, header_value: Option<&str>) -> bool {
  if expected.is_empty() {
    return false; // fail closed: no token configured, no access
  }
  match header_value {
    Some(v) => v
      .strip_prefix("Bearer ")
      .map(|t| constant_time_eq(t.as_bytes(), expected.as_bytes()))
      .unwrap_or(false),
    None => false,
  }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
  if a.len() != b.len() {
    return false;
  }
  a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

async fn auth_mw(State(state): State<Arc<AppState>>, req: Request, next: Next) -> Response {
  let header = req
    .headers()
    .get(header::AUTHORIZATION)
    .and_then(|v| v.to_str().ok());
  if bearer_ok(&state.token, header) {
    next.run(req).await
  } else {
    err(StatusCode::UNAUTHORIZED, "unauthorized")
  }
}

async fn healthz() -> Json<Value> {
  Json(json!({"ok": true, "service": "account-node-daemon"}))
}

async fn list_accounts(State(state): State<Arc<AppState>>) -> Json<Value> {
  Json(json!({"accounts": state.store.list_public()}))
}

#[derive(Deserialize)]
struct UpsertAccount {
  uuid: String,
  alias: String,
  /// Legacy direct injection; LoginFlow sends cred_ref instead and the
  /// cookie never transits dash->daemon nor lands on disk.
  #[serde(default)]
  cookie_header: String,
  #[serde(default)]
  cred_ref: Option<String>,
  #[serde(default)]
  provider: Option<String>,
  proxy_url: Option<String>,
}

/// Resolve the cookie header for one use: in-memory legacy value first,
/// otherwise broker vault via the 0600 admin unix socket. The value exists
/// only in this call's memory; errors never carry it.
async fn resolve_cookie(account: &Account) -> Result<String, String> {
  if !account.cookie_header.trim().is_empty() {
    return Ok(account.cookie_header.clone());
  }
  let cred_ref = account
    .cred_ref
    .as_deref()
    .ok_or_else(|| "needs_auth: no cred_ref, re-login via dash".to_string())?;
  let name = cred_ref.strip_prefix("cred://").unwrap_or(cred_ref);
  let socket = std::env::var("BROKER_ADMIN_SOCKET").unwrap_or_default();
  if socket.is_empty() {
    return Err("needs_auth: BROKER_ADMIN_SOCKET not configured".to_string());
  }
  let body = serde_json::json!({
    "actor": "account-node-daemon", "name": name, "kind": "login-session",
    "consumer": "account-node-daemon", "host": ".muse.ai",
  })
  .to_string();
  let raw = unix_http_post(&socket, "/v1/keystore/resolve", &body).await?;
  let v: Value = serde_json::from_str(&raw)
    .map_err(|_| "broker resolve: bad response".to_string())?;
  if v.get("ok").and_then(|b| b.as_bool()) != Some(true) {
    let code = v.get("error").and_then(|e| e.as_str()).unwrap_or("denied");
    return Err(format!("needs_auth: broker resolve {code}"));
  }
  v.get("secret")
    .and_then(|x| x.as_str())
    .filter(|x| !x.is_empty())
    .map(|x| x.to_string())
    .ok_or_else(|| "broker resolve: empty secret".to_string())
}

async fn unix_http_post(socket: &str, path: &str, body: &str) -> Result<String, String> {
  use tokio::io::{AsyncReadExt, AsyncWriteExt};
  let mut stream = tokio::net::UnixStream::connect(socket)
    .await
    .map_err(|e| format!("broker socket: {e}"))?;
  let req = format!(
    "POST {path} HTTP/1.1\r\nHost: unix\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
    body.len()
  );
  stream
    .write_all(req.as_bytes())
    .await
    .map_err(|e| format!("broker socket write: {e}"))?;
  let mut raw = Vec::new();
  stream
    .read_to_end(&mut raw)
    .await
    .map_err(|e| format!("broker socket read: {e}"))?;
  let text = String::from_utf8_lossy(&raw).to_string();
  let (_, payload) = text
    .split_once("\r\n\r\n")
    .ok_or_else(|| "broker resolve: malformed HTTP".to_string())?;
  Ok(payload.trim().to_string())
}

async fn delete_account(
  State(state): State<Arc<AppState>>,
  axum::extract::Path(uuid): axum::extract::Path<String>,
) -> Response {
  if state.store.delete(&uuid) {
    Json(json!({"ok": true})).into_response()
  } else {
    err(StatusCode::NOT_FOUND, "account not found")
  }
}

async fn upsert_account(
  State(state): State<Arc<AppState>>,
  Json(body): Json<UpsertAccount>,
) -> Response {
  let account = Account {
    uuid: body.uuid,
    alias: body.alias,
    cookie_header: body.cookie_header,
    cred_ref: body.cred_ref,
    proxy_url: body.proxy_url,
    auth_state: "unknown".to_string(),
    quota_percent: None,
    quota_text: None,
  };
  match state.store.upsert(account) {
    // Response is the sanitized view only; cookie is never echoed.
    Ok(view) => (StatusCode::CREATED, Json(json!({"account": view}))).into_response(),
    Err(e) => err(StatusCode::BAD_REQUEST, &e),
  }
}

#[derive(Deserialize)]
struct AskBody {
  account_uuid: String,
  prompt: String,
}

fn proxy_of(account: &Account) -> Result<Option<url::Url>, Response> {
  match &account.proxy_url {
    None => Ok(None),
    Some(raw) => url::Url::parse(raw)
      .map(Some)
      .map_err(|_| err(StatusCode::BAD_REQUEST, "invalid proxy_url")),
  }
}

async fn ask(State(state): State<Arc<AppState>>, Json(body): Json<AskBody>) -> Response {
  let Some(account) = state.store.get(&body.account_uuid) else {
    return err(StatusCode::NOT_FOUND, "account not found");
  };
  if account.auth_state == "needs_auth" {
    return err(StatusCode::UNAUTHORIZED, "needs_auth");
  }
  if account.quota_blocked() {
    return err(StatusCode::TOO_MANY_REQUESTS, "quota circuit break >=90%");
  }
  if !state.store.try_claim(&account.uuid) {
    return err(StatusCode::CONFLICT, "account busy (single-flight)");
  }
  let result = ask_inner(&state, &account, &body.prompt).await;
  state.store.release(&account.uuid);
  result
}

async fn ask_inner(state: &AppState, account: &Account, prompt: &str) -> Response {
  let proxy = match proxy_of(account) {
    Ok(p) => p,
    Err(r) => return r,
  };
  let cookie = match resolve_cookie(account).await {
    Ok(c) => c,
    Err(e) => return err(StatusCode::UNAUTHORIZED, &e),
  };
  let outcome = protocol_muse::send_side_chat_prompt(
    &account.uuid,
    proxy.as_ref(),
    &cookie,
    prompt,
  )
  .await;
  match outcome {
    ProtocolOutcome::Ok(reply) => Json(json!({
      "text": reply.text,
      "thread_url": reply.thread_url,
      "media": reply.media,
    }))
    .into_response(),
    ProtocolOutcome::NeedsAuth(msg) => {
      state
        .store
        .update_status(&account.uuid, Some("needs_auth"), None, None);
      err(StatusCode::UNAUTHORIZED, &format!("needs_auth: {msg}"))
    }
    ProtocolOutcome::NeedsApproval {
      partial_text,
      thread_url,
      approval,
    } => (
      StatusCode::CONFLICT,
      Json(json!({
        "error": "needs_approval",
        "partial_text": partial_text,
        "thread_url": thread_url,
        "approval": approval,
      })),
    )
      .into_response(),
    ProtocolOutcome::FallbackWebView(msg) => {
      err(StatusCode::BAD_GATEWAY, &format!("protocol error: {msg}"))
    }
  }
}

#[derive(Deserialize)]
struct CanaryBody {
  account_uuid: String,
}

async fn canary(State(state): State<Arc<AppState>>, Json(body): Json<CanaryBody>) -> Response {
  let Some(account) = state.store.get(&body.account_uuid) else {
    return err(StatusCode::NOT_FOUND, "account not found");
  };
  if !state.store.try_claim(&account.uuid) {
    return err(StatusCode::CONFLICT, "account busy (single-flight)");
  }
  let proxy = match proxy_of(&account) {
    Ok(p) => p,
    Err(r) => {
      state.store.release(&account.uuid);
      return r;
    }
  };
  let cookie = match resolve_cookie(&account).await {
    Ok(c) => c,
    Err(e) => {
      state.store.release(&account.uuid);
      state
        .store
        .update_status(&account.uuid, Some("needs_auth"), None, None);
      return err(StatusCode::UNAUTHORIZED, &e);
    }
  };
  let outcome =
    protocol_muse::fetch_account_status(proxy.as_ref(), &cookie).await;
  state.store.release(&account.uuid);
  match outcome {
    ProtocolOutcome::Ok(status) => {
      state.store.update_status(
        &account.uuid,
        Some("online"),
        Some(status.quota_percent),
        Some(status.quota_text.clone()),
      );
      Json(json!({
        "ok": true,
        "auth_state": "online",
        "quota_percent": status.quota_percent,
        "quota_text": status.quota_text,
      }))
      .into_response()
    }
    ProtocolOutcome::NeedsAuth(msg) => {
      state
        .store
        .update_status(&account.uuid, Some("needs_auth"), None, None);
      err(StatusCode::UNAUTHORIZED, &format!("needs_auth: {msg}"))
    }
    ProtocolOutcome::NeedsApproval { .. } => {
      err(StatusCode::CONFLICT, "needs_approval")
    }
    ProtocolOutcome::FallbackWebView(msg) => {
      err(StatusCode::BAD_GATEWAY, &format!("protocol error: {msg}"))
    }
  }
}

pub fn router(state: Arc<AppState>) -> Router {
  let protected = Router::new()
    .route("/accounts", get(list_accounts).post(upsert_account))
    .route("/accounts/:uuid", delete(delete_account))
    .route("/ask", post(ask))
    .route("/canary", post(canary))
    .route_layer(middleware::from_fn_with_state(state.clone(), auth_mw));
  Router::new()
    .route("/healthz", get(healthz))
    .merge(protected)
    .with_state(state)
}

#[tokio::main]
async fn main() {
  let token = std::env::var("ACCOUNT_NODE_TOKEN").unwrap_or_default();
  if token.is_empty() {
    eprintln!("ACCOUNT_NODE_TOKEN is required (fail closed)");
    std::process::exit(2);
  }
  let port: u16 = std::env::var("ACCOUNT_NODE_PORT")
    .ok()
    .and_then(|v| v.parse().ok())
    .unwrap_or(19733);
  let data_path = std::env::var("ACCOUNT_NODE_DATA")
    .unwrap_or_else(|_| "/data/accounts.json".to_string());
  let store = AccountStore::load(data_path.into()).unwrap_or_else(|e| {
    eprintln!("account store: {e}");
    std::process::exit(2);
  });
  let state = Arc::new(AppState { store, token });
  let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
  let listener = tokio::net::TcpListener::bind(addr)
    .await
    .expect("bind 127.0.0.1");
  eprintln!("account-node-daemon listening on {addr}");
  axum::serve(listener, router(state))
    .await
    .expect("serve");
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn bearer_auth_rejects_missing_wrong_and_empty_token() {
    assert!(bearer_ok("s3cret", Some("Bearer s3cret")));
    assert!(!bearer_ok("s3cret", Some("Bearer wrong")));
    assert!(!bearer_ok("s3cret", Some("s3cret")));
    assert!(!bearer_ok("s3cret", None));
    assert!(!bearer_ok("", Some("Bearer ")));
    assert!(!bearer_ok("", None));
  }
}
