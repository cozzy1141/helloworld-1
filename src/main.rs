// Headless account-node daemon: Muse accounts (via extracted diehao
// protocol modules, Apache-2.0) exposed as development nodes.
// Binds 127.0.0.1 only; Bearer auth via env ACCOUNT_NODE_TOKEN.
// Endpoints never return cookie headers.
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
  routing::{get, post},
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
  cookie_header: String,
  proxy_url: Option<String>,
}

async fn upsert_account(
  State(state): State<Arc<AppState>>,
  Json(body): Json<UpsertAccount>,
) -> Response {
  let account = Account {
    uuid: body.uuid,
    alias: body.alias,
    cookie_header: body.cookie_header,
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
  let outcome = protocol_muse::send_side_chat_prompt(
    &account.uuid,
    proxy.as_ref(),
    &account.cookie_header,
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
  let outcome =
    protocol_muse::fetch_account_status(proxy.as_ref(), &account.cookie_header).await;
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
