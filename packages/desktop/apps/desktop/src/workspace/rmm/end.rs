use crate::{App, servers};
use opencode_kit::servers::ServerKey;
use rune::Tx;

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
