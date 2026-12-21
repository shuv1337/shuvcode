use crate::surfaces::browser::host::BrowserSurfaceHost;
use crate::{App, servers};
use opencode_kit::servers::ServerKey;
use rune::Tx;
use std::collections::HashSet;

pub(super) fn cancel(s: &mut App, tx: &mut Tx) {
    if super::dialog::open(s) {
        super::step(s, super::Event::End, tx);
    }
}

pub(super) fn remove(s: &mut App, key: &ServerKey, tx: &mut Tx) {
    servers::remove_ephemeral(key);
    s.remove_server_tabs_everywhere(key, tx);
    servers::runtime::poll(s, tx);
}

/// Close/quit snapshots run without a Tx. Discard temporary drafts while the
/// tabs still tell us which server owns each otherwise unscoped draft ID.
pub(super) fn purge(s: &mut App) {
    purge_panels(s, None);
    let leave = match &*s.route {
        crate::Route::Session { server, .. } => server.is_ephemeral(),
        crate::Route::Draft(id) => s.tabs.iter().find(|t| t.id == *id).map_or_else(
            || servers::runtime::active(s).is_ephemeral(),
            |tab| tab.server.is_ephemeral(),
        ),
        _ => false,
    };
    if leave {
        s.drop_shown_draft();
        *s.route = crate::Route::Home;
    }
    for tab in s.tabs.iter().filter(|t| t.server.is_ephemeral()) {
        if s.gestures.home_return_tab.as_deref() == Some(tab.uid_str()) {
            *s.gestures.home_return_tab = None;
        }
        if tab.is_draft() {
            s.kernel
                .slots
                .get_mut(&crate::restore::RESTORE)
                .clear_draft_memory(&tab.id);
        }
    }
    if s.tabs.iter().any(|t| t.server.is_ephemeral()) {
        s.tabs.retain(|t| !t.server.is_ephemeral());
    }
}

// A child may own a strip without ever owning a shell or browser tab.
// The checkout can disappear before purge, so bind the strip at write time.
pub(crate) fn remember_panel_owner(s: &mut App, sid: &str, owner: Option<&ServerKey>) {
    let server = owner.unwrap_or_else(|| s.checkout.active_untracked());
    if server.is_ephemeral()
        && let Some(flow) = s.kernel.slots.try_get_mut(&super::SLOT)
        && !flow.panels.contains_key(sid)
    {
        flow.panels.insert(sid.to_owned(), server.clone());
    }
}

// Panel rows are indexed by session ID alone. Keep the lease association
// after a tab closes, even if the server evicts the session from its list.
pub(crate) fn remember_panels(s: &mut App) {
    if !servers::has_ephemeral() {
        return;
    }
    let Some(flow) = s.kernel.slots.try_get_mut(&super::SLOT) else {
        return;
    };
    for tab in s.tabs.iter().filter(|t| t.server.is_ephemeral()) {
        flow.panels
            .entry(tab.id.clone())
            .or_insert_with(|| tab.server.clone());
    }
}

pub(crate) fn temporary_panels(s: &App, lease: Option<&ServerKey>) -> HashSet<String> {
    let mut ids = HashSet::new();
    let owns = |key: &ServerKey| key.is_ephemeral() && lease.is_none_or(|k| k == key);
    if let Some(flow) = s.kernel.slots.try_untracked(&super::SLOT) {
        ids.extend(
            flow.panels
                .iter()
                .filter(|(_, key)| owns(key))
                .map(|(sid, _)| sid.clone()),
        );
    }
    ids.extend(s.tabs.iter().filter(|t| owns(&t.server)).map(|t| t.id.clone()));
    if let crate::Route::Session { server, id } = &*s.route
        && owns(server)
    {
        ids.insert(id.clone());
    }
    // Subagent pages can be hosted by their parent's strip, including
    // strips outside the current checkout.
    let mut strips = None;
    for ((server, sid), tabs) in &s.workspace_panes.browser.session_tabs {
        if owns(server) {
            ids.insert(sid.clone());
            let map = strips.get_or_insert_with(|| s.build_browser_strip_map());
            ids.extend(tabs.iter().filter_map(|tab| map.get(tab).cloned()));
        }
    }
    if lease.is_none() && ids.is_empty() && !servers::has_ephemeral() {
        return ids;
    }
    if let Some(side) = s.kernel.slots.try_untracked(&crate::panels::SIDE) {
        for sid in side.sessions.keys() {
            if !ids.contains(sid)
                && servers::runtime::server_for_session(s, sid)
                    .as_ref()
                    .is_some_and(owns)
            {
                ids.insert(sid.clone());
            }
        }
    }
    ids
}

pub(crate) fn purge_panels(s: &mut App, lease: Option<&ServerKey>) {
    let ids = temporary_panels(s, lease);
    if ids.is_empty() {
        return;
    }
    let owners: Vec<_> = s
        .workspace_panes
        .browser
        .session_tabs
        .keys()
        .filter(|(key, _)| key.is_ephemeral() && lease.is_none_or(|k| k == key))
        .cloned()
        .collect();
    for (server, sid) in owners {
        s.close_browser_tabs_for_session(&server, &sid);
    }
    let side = s.kernel.slots.get_mut(&crate::panels::SIDE);
    for id in &ids {
        side.sessions.remove(id);
        side.forget_transient_session(id);
    }
    side.closed_order.retain(|id| !ids.contains(id));
    for id in &ids {
        opencode_feature_panels::width::forget_session_compact(s, id);
    }
    if let Some(flow) = s.kernel.slots.try_get_mut(&super::SLOT) {
        flow.panels.retain(|_, key| lease.is_some_and(|k| k != key));
    }
    crate::restore::persist::refresh_panel_snapshots(s);
}
