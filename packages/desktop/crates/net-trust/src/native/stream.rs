use super::{
    LIVE_POOL_BYTES, Ordering, RUSTLS_CONN_ESTIMATE_BYTES, Read, Write, shared_rustls_config,
};
/// Error from wrapping a connected [`std::net::TcpStream`] in TLS via [`TlsTcpStream::connect`].
#[derive(Debug)]
pub enum TlsConnectError {
    /// Server hostname could not be represented as a valid TLS SNI or IP server name.
    InvalidHost,
    /// TLS configuration or handshake failure (for example, certificate verification refusal).
    Tls(String),
    /// Underlying socket I/O failure during the TLS handshake (timeout, reset, EOF).
    Io(std::io::Error),
}

/// TLS-wrapped [`std::net::TcpStream`] sharing the process-wide [`rustls::ClientConfig`]
/// (compiled-in roots + OS trust store) for non-`ureq` multiplexed streams.
#[derive(Debug)]
pub struct TlsTcpStream {
    stream: rustls::StreamOwned<rustls::ClientConnection, std::net::TcpStream>,
}

impl Drop for TlsTcpStream {
    fn drop(&mut self) {
        LIVE_POOL_BYTES.fetch_sub(RUSTLS_CONN_ESTIMATE_BYTES, Ordering::Relaxed);
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl TlsTcpStream {
    /// Performs the blocking TLS client handshake on `tcp` for `host` within `timeout`, using
    /// the shared process-wide `rustls::ClientConfig` (compiled-in + OS trust store).
    pub fn connect(
        tcp: std::net::TcpStream,
        host: &str,
        timeout: std::time::Duration,
    ) -> Result<Self, TlsConnectError> {
        Self::connect_with_pin(tcp, host, timeout, None)
    }

    pub fn connect_with_pin(
        mut tcp: std::net::TcpStream,
        host: &str,
        timeout: std::time::Duration,
        pin: Option<[u8; 32]>,
    ) -> Result<Self, TlsConnectError> {
        let deadline = std::time::Instant::now() + timeout;
        let host_bare = host
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .unwrap_or(host);
        let name = rustls::pki_types::ServerName::try_from(host_bare)
            .map_err(|_| TlsConnectError::InvalidHost)?
            .to_owned();
        let config = pin.map_or_else(shared_rustls_config, super::pinned_leaf_config);
        let mut conn = rustls::ClientConnection::new(config, name)
            .map_err(|err| TlsConnectError::Tls(err.to_string()))?;
        while conn.is_handshaking() {
            let rem = deadline.saturating_duration_since(std::time::Instant::now());
            if rem.is_zero() {
                return Err(TlsConnectError::Io(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "TLS handshake timed out",
                )));
            }
            tcp.set_read_timeout(Some(rem)).ok();
            tcp.set_write_timeout(Some(rem)).ok();
            match conn.complete_io(&mut tcp) {
                Ok(_) => {}
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(err) => {
                    if let Some(tls_err) = err
                        .get_ref()
                        .and_then(|inner| inner.downcast_ref::<rustls::Error>())
                    {
                        return Err(TlsConnectError::Tls(tls_err.to_string()));
                    }
                    return Err(TlsConnectError::Io(err));
                }
            }
        }
        LIVE_POOL_BYTES.fetch_add(RUSTLS_CONN_ESTIMATE_BYTES, Ordering::Relaxed);
        Ok(Self {
            stream: rustls::StreamOwned::new(conn, tcp),
        })
    }

    /// Underlying TCP socket handle (stable for the lifetime of this stream).
    pub fn tcp(&self) -> &std::net::TcpStream {
        self.stream.get_ref()
    }
    /// True when rustls has encrypted records waiting to flush to the underlying TCP socket.
    pub fn wants_write(&self) -> bool {
        self.stream.conn.wants_write()
    }
}

impl Read for TlsTcpStream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.stream.read(buf)
    }
}

impl Write for TlsTcpStream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.stream.write(buf)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.stream.flush()
    }
}
