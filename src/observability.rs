// Minimal log sink replacing upstream observability.rs ring buffer
// (ldjx7/multi-agent-account-manager @ d71eb80, Apache-2.0).
// Daemon logs go to stderr; callers must never pass credentials here.
pub fn log_event(level: &str, category: &str, message: &str) {
  eprintln!("[{level}] {category}: {message}");
}
