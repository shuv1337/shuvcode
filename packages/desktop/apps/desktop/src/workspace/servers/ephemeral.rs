//! Contributed connections are runtime-only. The registry entry exposes no
//! credential and has no editable/savable HTTP row. Only its owner has the lease.
use super::registry::Entry;
use opencode_kit::{
    client::Server,
    servers::{HttpBase, ServerKey},
};
use opencode_servers::{ServerConn, plugin_server::PluginStatus};
use std::cell::RefCell;
use std::sync::atomic::{AtomicU64, Ordering};

struct Live {
    entry: Entry,
    server: Server,
}

thread_local! {
    static LIVE: RefCell<Option<Live>> = const { RefCell::new(None) };
}

pub(crate) fn has_ephemeral() -> bool {
    LIVE.with_borrow(Option::is_some)
}

pub(crate) fn add_ephemeral(server: Server, name: String) -> Option<ServerKey> {
    server.tls_pin()?;
    if has_ephemeral() || super::find(&server.base, |_| ()).is_some() {
        return None;
    }
    static LEASE: AtomicU64 = AtomicU64::new(1);
    let nonce = LEASE.fetch_add(1, Ordering::Relaxed);
    let key = ServerKey::plugin("rmm", &format!("lease-{nonce}"));
    let conn = ServerConn::Plugin {
        key: key.clone(),
        plugin: "rmm".into(),
        managed: false,
        status: PluginStatus::Ready {
            http: HttpBase::new(&server.base),
        },
        display_name: Some(name.clone()),
        label: None,
    };
    LIVE.set(Some(Live {
        entry: Entry { conn, name },
        server: server.with_scope(key.as_str()),
    }));
    super::changed();
    Some(key)
}

pub(crate) fn remove_ephemeral(key: &ServerKey) {
    if LIVE.with_borrow(|live| live.as_ref().is_some_and(|l| l.entry.key() == *key)) {
        LIVE.set(None);
        super::changed();
    }
}

pub(super) fn entry() -> Option<Entry> {
    LIVE.with_borrow(|live| live.as_ref().map(|l| l.entry.clone()))
}

pub(super) fn client(conn: &ServerConn) -> Option<Server> {
    LIVE.with_borrow(|live| {
        live.as_ref()
            .filter(|l| &l.entry.conn == conn)
            .map(|l| l.server.clone())
    })
}
