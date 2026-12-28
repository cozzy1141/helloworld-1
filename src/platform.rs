// reqwest builder extracted from
// ldjx7/multi-agent-account-manager @ d71eb80 src-tauri/src/platform.rs
// (Apache-2.0, see ../LICENSE and ../NOTICE), function
// new_reqwest_client_builder_with_alpn. Deviation: upstream also merges
// OS native root certs on desktop; the daemon uses webpki roots only
// (Linux server, no desktop cert store dependency).
use std::sync::{Arc, OnceLock};

pub fn default_rustls_crypto_provider() -> rustls::crypto::CryptoProvider {
  rustls::crypto::ring::default_provider()
}

pub fn new_reqwest_client_builder_with_alpn(alpn_http1_only: bool) -> reqwest::ClientBuilder {
  static TLS_CFG_H1: OnceLock<Arc<rustls::ClientConfig>> = OnceLock::new();
  static TLS_CFG_H2: OnceLock<Arc<rustls::ClientConfig>> = OnceLock::new();
  let build_cfg = |http1_only: bool| -> Arc<rustls::ClientConfig> {
    let _ = default_rustls_crypto_provider().install_default();
    let mut root_store = rustls::RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let mut tls = rustls::ClientConfig::builder_with_provider(Arc::new(
      default_rustls_crypto_provider(),
    ))
    .with_safe_default_protocol_versions()
    .expect("valid default TLS versions")
    .with_root_certificates(root_store)
    .with_no_client_auth();
    tls.alpn_protocols = if http1_only {
      vec![b"http/1.1".to_vec()]
    } else {
      vec![b"h2".to_vec(), b"http/1.1".to_vec()]
    };
    Arc::new(tls)
  };
  let cfg = if alpn_http1_only {
    TLS_CFG_H1.get_or_init(|| build_cfg(true))
  } else {
    TLS_CFG_H2.get_or_init(|| build_cfg(false))
  };
  reqwest::Client::builder().tls_backend_preconfigured((**cfg).clone())
}

pub fn new_reqwest_client_builder() -> reqwest::ClientBuilder {
  new_reqwest_client_builder_with_alpn(false)
}
