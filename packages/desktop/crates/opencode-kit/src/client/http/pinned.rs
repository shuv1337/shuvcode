use super::Server;

#[cfg(not(target_arch = "wasm32"))]
impl Server {
    /// A fresh pool and transport state keep pinned sessions isolated from ordinary clients.
    ///
    /// ```
    /// use opencode_kit::client::Server;
    /// assert!(Server::pinned("http://example.org", [1; 32]).is_none());
    /// let s = Server::pinned("https://example.org", [2; 32]).unwrap().with_password("secret");
    /// assert_eq!(s.clone().with_scope("scope").tls_pin(), Some([2; 32]));
    /// assert_eq!(Server::anonymous(&s.base).tls_pin(), None);
    /// assert!(!format!("{s:?}").contains("secret"));
    /// ```
    pub fn pinned(base: &str, pin: [u8; 32]) -> Option<Self> {
        base.strip_prefix("https://")?;
        let mut server = Self::anonymous(base).with_remote_files();
        server.tls_pin = Some(pin);
        Some(server)
    }
}

impl Server {
    pub fn tls_pin(&self) -> Option<[u8; 32]> { self.tls_pin }
}
