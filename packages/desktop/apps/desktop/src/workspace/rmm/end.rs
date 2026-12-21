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
