// Community-edition behavior of upstream extensions.rs
// (ldjx7/multi-agent-account-manager @ d71eb80, Apache-2.0): without the
// private local extensions, studio manual approval is always false.
// The official build's private extension is NOT included.
pub fn is_studio_manual_approval(approval_id: &str, session_id: Option<&str>) -> bool {
  let _ = (approval_id, session_id);
  false
}
