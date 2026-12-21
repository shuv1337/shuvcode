//! Protocol 1 is one transaction per verified process. The helper owns the claim,
//! signing, device key bundle, sealed secrets and decryption. Never round-trip
//! cryptographic payloads through the UI. Serde skips additive fields, while
//! duplicate or missing required fields and unknown message types fail closed.
use serde::{Deserialize, Serialize};
use std::io::{BufRead, Read, Write};

const LIMIT: usize = 64 * 1024;

#[derive(Serialize)]
pub(super) struct Request {
    pub request_id: String,
    pub tenant_id: String,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Review {
    pub hostname: String,
    pub action: String,
    pub scope: String,
    pub ttl_secs: u32,
    pub sas: String,
    pub device_key_changed: bool,
    pub expires_at: u64,
}

impl Review {
    pub fn valid(&self, now: u64) -> bool {
        let visible = |s: &str, max| {
            (1..=max).contains(&s.len())
                && s.trim() == s
                && s.bytes().all(|b| b.is_ascii_graphic() || b == b' ')
        };
        visible(&self.hostname, 63)
            && self
                .hostname
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'))
            && visible(&self.action, 32)
            && visible(&self.scope, 128)
            && visible(&self.sas, 96)
            && (1..=14400).contains(&self.ttl_secs)
            && (1..=120).contains(&self.expires_at.saturating_sub(now))
    }

    pub fn typed(&self) -> bool {
        // Fail closed for new actions and any new scope on an otherwise familiar action.
        !matches!(self.action.as_str(), "summon" | "terminal")
            || !matches!(
                self.scope.as_str(),
                "read" | "read-only" | "observe" | "terminal"
            )
    }

    pub fn allows(&self, input: &str, now: u64) -> bool {
        !self.device_key_changed && self.valid(now) && (!self.typed() || input == self.hostname)
    }
}

#[derive(Deserialize)]
pub(super) struct SessionBundleV1 {
    pub url: String,
    pub tls_leaf_spki_sha256: String,
    pub pairing_code: String,
    pub expires_at: u64,
}

#[derive(Deserialize)]
pub(super) struct Response {
    protocol: u8,
    request_id: String,
    tenant_id: String,
    #[serde(flatten)]
    pub message: Message,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum Message {
    Review { review: Review },
    Session { bundle: SessionBundleV1 },
    Complete,
}

impl Response {
    pub fn matches(&self, request: &Request) -> bool {
        self.protocol == 1
            && self.request_id == request.request_id
            && self.tenant_id == request.tenant_id
    }
}

pub(super) fn read(input: &mut dyn BufRead) -> Option<Response> {
    let mut bytes = Vec::new();
    input
        .take(LIMIT as u64)
        .read_until(b'\n', &mut bytes)
        .ok()?;
    if bytes.last() != Some(&b'\n') {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

pub(super) fn send(
    out: &mut dyn Write,
    request: &Request,
    kind: &str,
    review: Option<&Review>,
) -> Option<()> {
    #[derive(Serialize)]
    struct Command<'a> {
        protocol: u8,
        #[serde(flatten)]
        request: &'a Request,
        r#type: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        review: Option<&'a Review>,
    }
    let mut bytes = serde_json::to_vec(&Command {
        protocol: 1,
        request,
        r#type: kind,
        review,
    })
    .ok()?;
    if bytes.len() >= LIMIT {
        return None;
    }
    bytes.push(b'\n');
    out.write_all(&bytes).ok()?;
    out.flush().ok()
}
