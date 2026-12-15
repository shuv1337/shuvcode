//! shuv1337 fork: what Home's All hosts list reads of a server the window isn't checked out on:
//! its sessions, projects, recency and running ids, without swapping or subscribing.

use std::collections::HashSet;
use std::hash::{Hash, Hasher};

use opencode_kit::model::{Project, SessionInfo};
use rune::Tracked;

use super::{At, Link, ServerData};

/// One server's data as the All hosts list reads it.
pub(crate) struct HostData<'a> {
    pub sessions: &'a [SessionInfo],
    pub projects: &'a [Project],
    pub recent: &'a crate::recent_page::Page,
    pub running: &'a HashSet<String>,
}

impl Link {
    /// Reads this server's data while its copy is at home (or held locally before joining a peer).
    pub(crate) fn with_all_hosts<R>(&self, f: impl FnOnce(HostData<'_>) -> R) -> Option<R> {
        match &self.peer {
            Some(peer) => {
                let vault = peer.vault.try_borrow().ok()?;
                (vault.at == At::Home).then(|| f(data(&vault.data)))
            }
            None => Some(f(data(&*self.local.try_borrow().ok()?))),
        }
    }

    /// Version stamp of the cells [`Link::with_all_hosts`] reads (`0` while checked out).
    pub(crate) fn all_hosts_stamp(&self) -> u64 {
        match &self.peer {
            Some(peer) => peer.vault.try_borrow().ok().filter(|v| v.at == At::Home).map_or(0, |v| stamp(&v.data)),
            None => self.local.try_borrow().map_or(0, |d| stamp(&d)),
        }
    }
}

fn data(d: &ServerData) -> HostData<'_> {
    HostData {
        sessions: Tracked::untracked(&d.sessions),
        projects: Tracked::untracked(&d.projects),
        recent: Tracked::untracked(&d.recent_page),
        running: Tracked::untracked(&d.running),
    }
}

fn stamp(d: &ServerData) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    (
        crate::session_cost::sessions_structural_version_cell(Tracked::id(&d.sessions), Tracked::version(&d.sessions)),
        (Tracked::id(&d.projects), Tracked::version(&d.projects)),
        (Tracked::id(&d.recent_page), Tracked::version(&d.recent_page)),
        (Tracked::id(&d.running), Tracked::version(&d.running)),
    )
        .hash(&mut h);
    h.finish()
}
