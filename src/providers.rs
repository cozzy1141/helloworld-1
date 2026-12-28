// Minimal ProviderId extracted from
// ldjx7/multi-agent-account-manager @ d71eb80 src-tauri/src/providers.rs
// (Apache-2.0, see ../LICENSE and ../NOTICE). Provider specs/UI metadata
// from upstream are not carried over; only the id type the protocol
// modules reference.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ProviderId(String);

impl ProviderId {
  pub fn muse() -> Self {
    Self("muse".to_string())
  }

  pub fn as_str(&self) -> &str {
    &self.0
  }

  pub fn is_muse(&self) -> bool {
    self.0 == "muse"
  }

  pub fn is_xiaodou(&self) -> bool {
    self.0 == "xiaodou"
  }
}
