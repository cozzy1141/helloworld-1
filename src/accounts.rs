// Account store for the headless daemon. New code (not upstream):
// JSON file, mode 600, sanitized public view, per-account single-flight
// claim, quota circuit break. Since LoginFlow (2027-01-02) the file holds
// only cred_ref (broker vault ciphertext reference); cookie headers are
// never persisted — legacy plaintext rows are stripped on load/persist and
// the cookie survives only in memory for the current process.
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;

pub const QUOTA_CIRCUIT_BREAK: u8 = 90;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Account {
  pub uuid: String,
  pub alias: String,
  /// In-memory only: skip_serializing keeps it out of accounts.json.
  #[serde(default, skip_serializing)]
  pub cookie_header: String,
  /// Broker vault reference (cred://login/muse/<id>); the only credential
  /// material allowed on disk.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub cred_ref: Option<String>,
  #[serde(default)]
  pub proxy_url: Option<String>,
  /// "online" | "needs_auth" | "unknown"
  #[serde(default = "default_auth_state")]
  pub auth_state: String,
  #[serde(default)]
  pub quota_percent: Option<u8>,
  #[serde(default)]
  pub quota_text: Option<String>,
}

fn default_auth_state() -> String {
  "unknown".to_string()
}

/// Sanitized view: the only shape any endpoint may return.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PublicAccount {
  pub uuid: String,
  pub alias: String,
  pub auth_state: String,
  pub quota_percent: Option<u8>,
  pub quota_text: Option<String>,
  pub cred_ref: Option<String>,
  pub has_proxy: bool,
  pub busy: bool,
}

impl Account {
  pub fn public(&self, busy: bool) -> PublicAccount {
    PublicAccount {
      uuid: self.uuid.clone(),
      alias: self.alias.clone(),
      auth_state: self.auth_state.clone(),
      quota_percent: self.quota_percent,
      quota_text: self.quota_text.clone(),
      cred_ref: self.cred_ref.clone(),
      has_proxy: self.proxy_url.is_some(),
      busy,
    }
  }

  pub fn quota_blocked(&self) -> bool {
    self.quota_percent.map_or(false, |q| q >= QUOTA_CIRCUIT_BREAK)
  }
}

pub struct AccountStore {
  path: PathBuf,
  inner: Mutex<HashMap<String, Account>>,
  claims: Mutex<HashSet<String>>,
}

impl AccountStore {
  pub fn load(path: PathBuf) -> Result<Self, String> {
    let inner = if path.exists() {
      let raw = std::fs::read_to_string(&path)
        .map_err(|e| format!("read accounts file: {e}"))?;
      if raw.trim().is_empty() {
        HashMap::new()
      } else {
        serde_json::from_str(&raw).map_err(|e| format!("parse accounts file: {e}"))?
      }
    } else {
      HashMap::new()
    };
    let store = Self {
      path,
      inner: Mutex::new(inner),
      claims: Mutex::new(HashSet::new()),
    };
    // Migration: rewrite immediately so any legacy plaintext cookie_header
    // is erased from disk (persist never serializes it). Rows without a
    // cred_ref keep working from memory until restart, then need re-login.
    {
      let map = store.inner.lock().unwrap();
      let _ = store.persist_locked(&map);
    }
    Ok(store)
  }

  fn persist_locked(&self, map: &HashMap<String, Account>) -> Result<(), String> {
    if let Some(parent) = self.path.parent() {
      std::fs::create_dir_all(parent).map_err(|e| format!("mkdir data dir: {e}"))?;
    }
    let tmp = self.path.with_extension("json.tmp");
    let raw = serde_json::to_string_pretty(map).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, raw).map_err(|e| format!("write accounts tmp: {e}"))?;
    #[cfg(unix)]
    {
      use std::os::unix::fs::PermissionsExt;
      std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("chmod accounts tmp: {e}"))?;
    }
    std::fs::rename(&tmp, &self.path).map_err(|e| format!("rename accounts file: {e}"))?;
    Ok(())
  }

  pub fn upsert(&self, account: Account) -> Result<PublicAccount, String> {
    let has_ref = account
      .cred_ref
      .as_deref()
      .map(|r| r.starts_with("cred://login/"))
      .unwrap_or(false);
    if account.uuid.trim().is_empty()
      || (account.cookie_header.trim().is_empty() && !has_ref)
    {
      return Err("uuid and cookie_header or cred_ref are required".to_string());
    }
    let mut map = self.inner.lock().unwrap();
    map.insert(account.uuid.clone(), account.clone());
    self.persist_locked(&map)?;
    Ok(account.public(self.is_busy(&account.uuid)))
  }

  pub fn delete(&self, uuid: &str) -> bool {
    let mut map = self.inner.lock().unwrap();
    let removed = map.remove(uuid).is_some();
    if removed {
      let _ = self.persist_locked(&map);
    }
    removed
  }

  pub fn get(&self, uuid: &str) -> Option<Account> {
    self.inner.lock().unwrap().get(uuid).cloned()
  }

  pub fn list_public(&self) -> Vec<PublicAccount> {
    let map = self.inner.lock().unwrap();
    let mut out: Vec<PublicAccount> = map
      .values()
      .map(|a| a.public(self.is_busy(&a.uuid)))
      .collect();
    out.sort_by(|a, b| a.uuid.cmp(&b.uuid));
    out
  }

  pub fn update_status(
    &self,
    uuid: &str,
    auth_state: Option<&str>,
    quota_percent: Option<Option<u8>>,
    quota_text: Option<Option<String>>,
  ) {
    let mut map = self.inner.lock().unwrap();
    if let Some(a) = map.get_mut(uuid) {
      if let Some(s) = auth_state {
        a.auth_state = s.to_string();
      }
      if let Some(q) = quota_percent {
        a.quota_percent = q;
      }
      if let Some(t) = quota_text {
        a.quota_text = t;
      }
      let _ = self.persist_locked(&map);
    }
  }

  pub fn is_busy(&self, uuid: &str) -> bool {
    self.claims.lock().unwrap().contains(uuid)
  }

  /// Single-flight claim: true iff this caller now owns the account.
  pub fn try_claim(&self, uuid: &str) -> bool {
    self.claims.lock().unwrap().insert(uuid.to_string())
  }

  pub fn release(&self, uuid: &str) {
    self.claims.lock().unwrap().remove(uuid);
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn tmp_store() -> (AccountStore, PathBuf) {
    let dir = std::env::temp_dir().join(format!("acct-node-test-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join(format!("accounts-{}.json", uuid::Uuid::new_v4()));
    (AccountStore::load(path.clone()).unwrap(), path)
  }

  fn acct(uuid: &str, quota: Option<u8>) -> Account {
    Account {
      uuid: uuid.into(),
      alias: "a".into(),
      cookie_header: "session=SECRET".into(),
      cred_ref: None,
      proxy_url: None,
      auth_state: "online".into(),
      quota_percent: quota,
      quota_text: None,
    }
  }

  #[test]
  fn public_view_never_contains_cookie() {
    let (store, _p) = tmp_store();
    let view = store.upsert(acct("u1", Some(10))).unwrap();
    let json = serde_json::to_string(&view).unwrap();
    assert!(!json.contains("SECRET") && !json.contains("cookie"));
    let list = serde_json::to_string(&store.list_public()).unwrap();
    assert!(!list.contains("SECRET"));
  }

  #[test]
  fn persisted_file_never_contains_cookie() {
    let (store, path) = tmp_store();
    let mut a = acct("u1", Some(5));
    a.cred_ref = Some("cred://login/muse/abc".into());
    store.upsert(a).unwrap();
    let raw = std::fs::read_to_string(&path).unwrap();
    assert!(!raw.contains("SECRET") && !raw.contains("cookie_header"));
    assert!(raw.contains("cred://login/muse/abc"));
    // ref-only upsert (LoginFlow inject) is accepted without a cookie.
    let mut b = acct("u2", None);
    b.cookie_header = String::new();
    b.cred_ref = Some("cred://login/muse/def".into());
    assert!(store.upsert(b).is_ok());
    assert!(store.delete("u2"));
    assert!(!store.delete("u2"));
  }

  #[test]
  fn claim_is_single_flight() {
    let (store, _p) = tmp_store();
    store.upsert(acct("u1", None)).unwrap();
    assert!(store.try_claim("u1"));
    assert!(!store.try_claim("u1"));
    store.release("u1");
    assert!(store.try_claim("u1"));
  }

  #[test]
  fn quota_circuit_break_at_90() {
    assert!(!acct("u", Some(89)).quota_blocked());
    assert!(acct("u", Some(90)).quota_blocked());
    assert!(!acct("u", None).quota_blocked());
  }

  #[test]
  fn upsert_rejects_empty_cookie_and_persists_600() {
    let (store, path) = tmp_store();
    let mut bad = acct("u1", None);
    bad.cookie_header = "  ".into();
    assert!(store.upsert(bad).is_err());
    store.upsert(acct("u1", Some(5))).unwrap();
    #[cfg(unix)]
    {
      use std::os::unix::fs::PermissionsExt;
      let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
      assert_eq!(mode, 0o600);
    }
    let reloaded = AccountStore::load(path).unwrap();
    assert_eq!(reloaded.list_public().len(), 1);
  }
}
