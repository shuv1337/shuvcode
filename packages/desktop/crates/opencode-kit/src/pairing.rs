//! Connect links from `opencode pair`: `<server>/auth/connect/<code>`, where the code is
//! single-use and short-lived. Redeeming one asks the server for JSON and gets back a session
//! token, which is then the server's password (`Server::with_password`).

use std::time::Duration;

use serde_json::Value;

/// A pasted connect link split into the server's address and its code.
#[derive(PartialEq)]
pub struct Link {
    pub server: String,
    pub code: String,
}

impl std::fmt::Debug for Link {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Link").finish_non_exhaustive()
    }
}

/// Reads a connect link, or None when `value` isn't one. The server is the link's origin.
pub fn parse(value: &str) -> Option<Link> {
    let value = value.trim();
    let (scheme, rest) = value.split_once("://")?;
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let rest = rest.split(['?', '#']).next().unwrap_or("");
    let (host, path) = rest.split_once('/')?;
    if host.is_empty() || host.contains('@') {
        return None;
    }
    let code = path.strip_prefix("auth/connect/")?.trim_end_matches('/');
    if code.is_empty() || !code.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return None;
    }
    Some(Link { server: format!("{scheme}://{host}"), code: code.to_owned() })
}

/// Maximum response body accepted from `/auth/connect/<code>`.
const MAX_REDEEM_BYTES: u64 = 64 << 10;

/// Trades the link's code for a session token. The code works once: a second try, or one after
/// it expires, is refused. Never follows redirects so the single-use code cannot leak to another host.
pub async fn redeem(link: &Link) -> Result<String, String> {
    let config = net_trust::agent_config_for(&link.server)
        .timeout_global(Some(Duration::from_secs(10)))
        .http_status_as_error(false)
        .max_redirects(0);
    let agent = net_trust::build_agent(
        if crate::client::http::loopback(&link.server) {
            config.proxy(None)
        } else {
            config
        }
        .build(),
    );
    let req = agent
        .get(format!("{}/auth/connect/{}", link.server, link.code))
        .header("Accept", "application/json");
    #[cfg(not(target_arch = "wasm32"))]
    let sent = req.call();
    #[cfg(target_arch = "wasm32")]
    let sent = req.call_async().await;
    let mut resp = sent.map_err(|e| failed(format_args!("Can't reach {}: {e}", link.server)))?;
    match resp.status().as_u16() {
        200 => {}
        300..=399 => return Err(format!("{} redirected unexpectedly ({})", link.server, resp.status().as_u16())),
        401 => return Err("That link has expired or was already used. Make a new one with `opencode pair`.".into()),
        n => return Err(format!("{} answered {n}", link.server)),
    }
    let content_type = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("");
    if !crate::wire_error::is_json(content_type) {
        let got = if content_type.is_empty() { "none" } else { content_type };
        return Err(format!("{} sent unexpected content type ({got})", link.server));
    }
    let text = net_trust::read_body_string_limited(resp.body_mut(), MAX_REDEEM_BYTES)
        .map_err(|e| failed(format_args!("Can't read {}'s answer: {e}", link.server)))?;
    let body: Value =
        serde_json::from_str(&text).map_err(|e| failed(format_args!("{} sent something unexpected: {e}", link.server)))?;
    body["token"]
        .as_str()
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| failed(format_args!("{} sent no token", link.server)))
}

/// Formats a redeem failure out of line, so the happy path carries no formatting code.
#[cold]
#[inline(never)]
fn failed(message: std::fmt::Arguments<'_>) -> String {
    std::fmt::format(message)
}


/// Construct a pinned pairing request from the canonical tunnel origin and single-use code.
/// Validate the raw wire form so URL normalization cannot hide a path, userinfo or port.
///
/// ```
/// use opencode_kit::pairing::Link;
/// let code = "0123456789aBcD_-";
/// let url = "https://a-b.tunnel.latitudes.dev";
/// assert!(Link::pinned(url, code).is_some());
/// assert!(Link::pinned("https://shuvcode.lab-01.tunnel.latitudes.dev", code).is_some());
/// assert!(Link::pinned("https://shuvcode.tunnel.latitudes.dev", code).is_some());
/// for bad in ["http://a.tunnel.latitudes.dev", "https://127.0.0.1", "https://tunnel.latitudes.dev",
///             "https://u@a.tunnel.latitudes.dev", "https://a.b.tunnel.latitudes.dev",
///             "https://.tunnel.latitudes.dev", "https://-a.tunnel.latitudes.dev",
///             "https://a-.tunnel.latitudes.dev", "https://a_b.tunnel.latitudes.dev",
///             "https://%61.tunnel.latitudes.dev", "https://a.tunnel.latitudes.dev.evil",
///             "https://evil.lab-01.tunnel.latitudes.dev", "https://shuvcode..tunnel.latitudes.dev",
///             "https://a.shuvcode.lab-01.tunnel.latitudes.dev", "https://shuvcode.a.b.tunnel.latitudes.dev",
///             "https://LAB-01.tunnel.latitudes.dev", "https://shuvcode.LAB-01.tunnel.latitudes.dev",
///             "https://SHUVCODE.lab-01.tunnel.latitudes.dev"] {
///     assert!(Link::pinned(bad, code).is_none(), "accepted {bad}");
/// }
/// for route in ["", "shuvcode."] {
///     let origin = format!("https://{route}lab-01.tunnel.latitudes.dev");
///     for suffix in [".", "/", ":443", "?", "#", "\n", "/../", "?k=v", "@evil"] {
///         assert!(Link::pinned(&format!("{origin}{suffix}"), code).is_none());
///     }
///     for n in [0, 1, 63, 64] {
///         let origin = format!("https://{route}{}.tunnel.latitudes.dev", "a".repeat(n));
///         assert_eq!(Link::pinned(&origin, code).is_some(), (1..=63).contains(&n));
///     }
/// }
/// for n in [0, 15, 16, 64, 65] {
///     assert_eq!(Link::pinned(url, &"x".repeat(n)).is_some(), (16..=64).contains(&n));
/// }
/// assert!(Link::pinned(url, &format!("{code}/")).is_none());
/// ```
impl Link {
    pub fn pinned(server: &str, code: &str) -> Option<Self> {
        let subdomain = server.strip_prefix("https://")?.strip_suffix(".tunnel.latitudes.dev")?;
        let label = subdomain.strip_prefix("shuvcode.").unwrap_or(subdomain);
        if !(1..=63).contains(&label.len())
            || label.starts_with('-') || label.ends_with('-')
            || !label.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            || !(16..=64).contains(&code.len())
            || !code.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return None;
        }
        Some(Self { server: server.into(), code: code.into() })
    }
}

/// Blocking, native-only exchange. Never echo the request path or response in errors.
///
/// ```
/// use opencode_kit::pairing::{Link, redeem_pinned};
/// for server in ["http://localhost", "https://user@a.tunnel.latitudes.dev", "https://evil"] {
///     let link = Link { server: server.into(), code: "x".repeat(16) };
///     assert_eq!(redeem_pinned(&link, [0; 32]), Err("Invalid pairing link"));
/// }
/// ```
#[cfg(not(target_arch = "wasm32"))]
pub fn redeem_pinned(link: &Link, pin: [u8; 32]) -> Result<String, &'static str> {
    let link = Link::pinned(&link.server, &link.code).ok_or("Invalid pairing link")?;
    let config = net_trust::builtin_agent_config().proxy(None)
        .timeout_global(Some(Duration::from_secs(10)))
        .http_status_as_error(false).max_redirects(0).build();
    let response = net_trust::pinned_agent(config, pin)
        .get(format!("{}/auth/connect/{}", link.server, link.code))
        .header("Accept", "application/json")
        .call().map_err(|_| "Pinned connection failed")?;
    pinned_token(response)
}

/// Decode only a successful, bounded JSON pairing response. Never include the body in an error.
///
/// ```
/// use opencode_kit::pairing::pinned_token;
/// use ureq::{Body, http::Response};
/// let check = |status: u16, mime: &str, data: &str| {
///     let reply = Response::builder().status(status).header("content-type", mime)
///         .body(Body::builder().data(data.to_owned())).unwrap();
///     pinned_token(reply)
/// };
/// let json = "application/json";
/// let good = r#"{"token":"test-only","extra":true}"#;
/// assert_eq!(check(200, "Application/JSON; charset=utf-8", good).unwrap(), "test-only");
/// for code in [201, 301, 302, 307, 308, 401, 500] {
///     assert!(check(code, json, good).is_err());
/// }
/// for mime in ["", "text/html", "text/plain", "application/jsonp"] {
///     assert!(check(200, mime, good).is_err());
/// }
/// for data in ["{", "{}", "[]", r#"{"token":false}"#, r#"{"token":""}"#,
///              r#"{"token":"a","token":"b"}"#, r#"{"token":"a b"}"#] {
///     assert!(check(200, json, data).is_err());
/// }
/// let exact = good.to_owned() + &" ".repeat(65536 - good.len());
/// assert!(check(200, json, &exact).is_ok());
/// assert!(check(200, json, &(exact + " ")).is_err());
/// let duplicate = Response::builder().header("content-type", json).header("content-type", json)
///     .body(Body::builder().data(good.to_owned())).unwrap();
/// assert!(pinned_token(duplicate).is_err());
/// ```
#[cfg(not(target_arch = "wasm32"))]
pub fn pinned_token(mut response: ureq::http::Response<ureq::Body>) -> Result<String, &'static str> {
    #[derive(serde::Deserialize)]
    struct Reply { token: String }

    let mut types = response.headers().get_all("content-type").iter();
    if response.status().as_u16() != 200
        || !types.next().and_then(|v| v.to_str().ok()).is_some_and(crate::wire_error::is_json)
        || types.next().is_some()
    {
        return Err("Pairing refused");
    }
    let bytes = net_trust::read_body_bytes_limited(response.body_mut(), MAX_REDEEM_BYTES)
        .map_err(|_| "Invalid pairing response")?;
    serde_json::from_slice::<Reply>(&bytes).ok().map(|r| r.token)
        .filter(|t| !t.is_empty() && t.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or("Invalid pairing token")
}
