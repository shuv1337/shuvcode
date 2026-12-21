use opencode_kit::{client::Server, pairing};
use std::time::{SystemTime, UNIX_EPOCH};

use super::protocol::SessionBundleV1;

#[allow(
    clippy::disallowed_methods,
    reason = "Lease expiry must not follow the --clock fixture override"
)]
pub(super) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(u64::MAX, |t| t.as_secs())
}

pub(super) struct Connection {
    pub server: Server,
    pub expires_at: u64,
}

pub(super) fn redeem(bundle: SessionBundleV1, approved_until: u64) -> Option<Connection> {
    let expires_at = bundle.expires_at;
    if !(1..=14400).contains(&expires_at.saturating_sub(now())) || expires_at > approved_until {
        return None;
    }
    let hex = bundle.tls_leaf_spki_sha256;
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut pin = [0; 32];
    for (i, byte) in pin.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok()?;
    }
    let link = pairing::Link::pinned(&bundle.url, &bundle.pairing_code)?;
    let token = pairing::redeem_pinned(&link, pin).ok()?;
    let server = Server::pinned(&link.server, pin)?.with_password(&token);
    (now() < expires_at).then_some(Connection { server, expires_at })
}
