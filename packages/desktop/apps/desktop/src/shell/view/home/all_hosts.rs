//! shuv1337 fork: Home's All hosts list. Once Home lists more than one server, an "All hosts"
//! row heads the projects column; chosen, the sessions pane lists every listed server's recent
//! sessions in one list, newest first, grouped by day, each row naming its project and host. A
//! row opens its session on its own server. The choice is kept for every window
//! (`shuvcode.home.allHosts`) until a server or project row is chosen.

use super::*;
use super::row::ROW_GAP;
use std::cmp::Reverse;
use std::collections::HashSet;
use std::hash::{DefaultHasher, Hash, Hasher};

use crate::session_menu::{Spot, Target};
use crate::windows::peer::all_hosts::HostData;
use opencode_i18n::t;
use opencode_kernel::{KernelBuilder, Slot};
use opencode_kit::servers::ServerKey;
use rune::{TextEdit, Tracked};

pub(crate) static ALL_HOSTS: Slot<AllHosts> = Slot::new();

/// Kept beside Desktop's global keys, under the fork's own name.
const STORE: &str = "opencode.global.dat";
const KEY: &str = "shuvcode.home.allHosts";
/// Each host's newest roots, as many as Home lists of one server.
const PER_HOST: usize = crate::home_search::HOME_SESSION_LIMIT;
/// The whole list's ceiling.
const TOTAL: usize = 3 * PER_HOST;

/// What Home's sessions pane is scoped to.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Scope {
    /// The window's first poll hasn't read the saved choice yet.
    #[default]
    Unread,
    /// The selected server or project, as upstream's Home.
    Server,
    AllHosts,
}

#[derive(Clone, Copy, Debug)]
enum Event {
    /// The saved choice, read once on the window's first poll.
    Restored(bool),
    /// The All hosts row was chosen.
    Chose,
    /// A server or project row was chosen.
    Left,
}

enum Effect {
    /// Save the choice for every window.
    Save(bool),
}

fn step(scope: &mut Scope, event: Event) -> Option<Effect> {
    let next = match event {
        Event::Restored(_) if *scope != Scope::Unread => return None,
        Event::Restored(on) => {
            *scope = if on { Scope::AllHosts } else { Scope::Server };
            return None;
        }
        Event::Chose => Scope::AllHosts,
        Event::Left => Scope::Server,
    };
    if *scope == next {
        return None;
    }
    *scope = next;
    Some(Effect::Save(next == Scope::AllHosts))
}

/// The merged list, rebuilt when any host's sessions, projects, recency or running set change.
#[derive(Default)]
enum List {
    /// Not shown: nothing held.
    #[default]
    Empty,
    Built { stamp: u64, rows: Vec<Row> },
}

pub(crate) struct Row {
    server: ServerKey,
    host: String,
    session: SessionInfo,
    project: Option<model::Project>,
    active_ms: i64,
    busy: bool,
}

#[derive(Default)]
pub(crate) struct AllHosts {
    scope: Scope,
    filter: TextEdit,
    list: List,
}

pub(crate) fn register(builder: &mut KernelBuilder<App>) {
    builder.register_slot(&ALL_HOSTS);
    // After ingest, so the checked-out server's stream events of this wake are in the list.
    builder.schedule(crate::tick::stage::DERIVE_SEARCH, "home.all_hosts", poll);
}

/// Home offers All hosts: it lists more than one server.
pub(super) fn offered(s: &App) -> bool {
    s.kernel.slots.get(&crate::projects::HOME_STATE).servers.len() > 1
}

/// Home shows All hosts: it's offered and chosen.
pub(crate) fn shown(s: &App) -> bool {
    offered(s) && s.kernel.slots.get(&ALL_HOSTS).scope == Scope::AllHosts
}

fn send(s: &mut App, event: Event) {
    let before = s.kernel.slots.untracked(&ALL_HOSTS).scope;
    let mut scope = before;
    let effect = step(&mut scope, event);
    if scope != before {
        s.kernel.slots.get_mut(&ALL_HOSTS).scope = scope;
    }
    if let Some(Effect::Save(on)) = effect {
        crate::storage::set_json(STORE, KEY, &serde_json::Value::Bool(on));
    }
}

/// A server or project row was chosen: Home goes back to it.
pub(super) fn leave(s: &mut App) {
    send(s, Event::Left);
}

fn choose(s: &mut App, tx: &mut Tx) {
    tx.instant();
    s.project_state.home_menu_open = false;
    send(s, Event::Chose);
    super::picked(s, tx);
}

fn poll(s: &mut App, _: f64, _: &mut Tx) -> bool {
    let restored = s.kernel.slots.untracked(&ALL_HOSTS).scope == Scope::Unread;
    if restored {
        let saved = crate::storage::json(STORE, KEY).and_then(|v| v.as_bool()).unwrap_or(false);
        send(s, Event::Restored(saved));
    }
    let visible = *s.route == Route::Home && !s.settings_open() && !s.project_navigation() && shown(s);
    if !visible {
        if matches!(s.kernel.slots.untracked(&ALL_HOSTS).list, List::Built { .. }) {
            s.kernel.slots.get_mut(&ALL_HOSTS).list = List::Empty;
        }
        return restored;
    }
    let stamp = stamp(s);
    if matches!(&s.kernel.slots.untracked(&ALL_HOSTS).list, List::Built { stamp: at, .. } if *at == stamp) {
        return restored;
    }
    let rows = build(s);
    s.kernel.slots.get_mut(&ALL_HOSTS).list = List::Built { stamp, rows };
    true
}

fn stamp(s: &App) -> u64 {
    let mut h = DefaultHasher::new();
    crate::servers::runtime::active(s).hash(&mut h);
    (
        crate::session_cost::sessions_structural_version_cell(Tracked::id(&s.sessions), Tracked::version(&s.sessions)),
        (Tracked::id(&s.projects), Tracked::version(&s.projects)),
        (Tracked::id(&s.recent_page), Tracked::version(&s.recent_page)),
        (Tracked::id(&s.running), Tracked::version(&s.running)),
        s.kernel.slots.version(&crate::projects::HOME_STATE),
    )
        .hash(&mut h);
    // Parked halves rotate on every `with_server`: combine them order-independently.
    let parked = crate::servers::all_hosts::parked(s).fold(0u64, |acc, (key, link)| {
        let mut eh = DefaultHasher::new();
        (key, link.all_hosts_stamp()).hash(&mut eh);
        acc ^ eh.finish()
    });
    parked.hash(&mut h);
    h.finish()
}

fn build(s: &App) -> Vec<Row> {
    let active = crate::servers::runtime::active(s);
    let mut rows = Vec::new();
    for v in &s.kernel.slots.untracked(&crate::projects::HOME_STATE).servers {
        if v.key == *active {
            let data = HostData {
                sessions: Tracked::untracked(&s.sessions),
                projects: Tracked::untracked(&s.projects),
                recent: Tracked::untracked(&s.recent_page),
                running: Tracked::untracked(&s.running),
            };
            collect(&v.key, &v.label, data, &mut rows);
        } else if let Some((_, link)) = crate::servers::all_hosts::parked(s).find(|(k, _)| **k == v.key) {
            link.with_all_hosts(|data| collect(&v.key, &v.label, data, &mut rows));
        }
    }
    rows.sort_by_key(|r| Reverse(r.active_ms));
    rows.truncate(TOTAL);
    rows
}

/// A host's newest roots (archived ones and automations' left out), as rows.
fn collect(server: &ServerKey, host: &str, data: HostData<'_>, out: &mut Vec<Row>) {
    let busy = busy_roots(&data);
    let mut roots: Vec<(&SessionInfo, i64)> = data
        .sessions
        .iter()
        .filter(|ses| ses.parent.is_none() && ses.archived().is_none() && !super::list::is_automation(&ses.title))
        .map(|ses| (ses, data.recent.active_ms(ses)))
        .collect();
    roots.sort_by_key(|(_, ms)| Reverse(*ms));
    for (ses, active_ms) in roots.into_iter().take(PER_HOST) {
        out.push(Row {
            server: server.clone(),
            host: host.to_owned(),
            project: project_of(data.projects, ses).cloned(),
            busy: busy.contains(ses.id.as_str()),
            session: ses.clone(),
            active_ms,
        });
    }
}

/// The roots of the host's running sessions.
fn busy_roots<'a>(data: &HostData<'a>) -> HashSet<&'a str> {
    data.running
        .iter()
        .map(|id| {
            let mut at = id.as_str();
            for _ in 0..16 {
                match data.sessions.iter().find(|x| x.id.as_str() == at).and_then(|x| x.parent.as_deref()) {
                    Some(parent) => at = parent,
                    None => break,
                }
            }
            at
        })
        .collect()
}

/// The session's project among its host's (`project_for_session`, without the worktree inventory).
fn project_of<'a>(projects: &'a [model::Project], ses: &SessionInfo) -> Option<&'a model::Project> {
    use opencode_kit::path;
    let dir = path::trim(ses.directory.trim());
    let exact = || projects.iter().find(|p| !dir.is_empty() && path::same(path::trim(&p.directory), dir));
    let by_id = || (!ses.project.is_empty() && ses.project.as_str() != "global").then(|| projects.iter().find(|p| p.id == ses.project.as_str())).flatten();
    let containing = || projects.iter().filter(|p| p.id != "global" && path::contains(&p.directory, dir)).max_by_key(|p| p.directory.len());
    exact().or_else(by_id).or_else(containing)
}

// ---------------------------------------------------------------------------------------------
// View.

/// The All hosts row atop the grouped projects: a server row's 28 pt surface (layer-03 chosen).
pub(super) fn row_view(s: &App, p: &Pal) -> Option<El> {
    if !offered(s) {
        return None;
    }
    let on = shown(s);
    let label = t!("rune.home.allHosts");
    let nav = row()
        .key("nav")
        .role("button")
        .label_static(label)
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .h(28.0)
        .px(6.0)
        .gap(8.0)
        .center_y()
        .radius(6.0)
        .focus_inset(p)
        .hover_group()
        .on_press(choose)
        .child(icon(&ic::GLOBE, 16.0).color(p.icon_muted))
        .child(text(label).key("name").font(UI).color(if on { p.text } else { p.muted }).group_color(p.text).grow(1.0).shrink().min_w(0.0).truncate());
    Some(
        row()
            .key("home-all-hosts")
            .w_full()
            .h(28.0)
            .center_y()
            .radius(6.0)
            .fill(if on { p.layer3 } else { p.bg_base })
            .hover(if on { p.layer3 } else { p.layer1 })
            .child(nav),
    )
}

/// The sessions pane while All hosts shows: the sticky filter, then every host's sessions by day.
/// `scoped`: the project picker sits in the field (Medium tier, Consolidated navigation), the only
/// way back to a server or project there.
pub(super) fn sessions_column(s: &App, p: &Pal, tier: Tier, width: f32, scoped: bool, selected: Option<&model::Project>) -> El {
    let state = s.kernel.slots.get(&ALL_HOSTS);
    let narrow = tier == Tier::Narrow;
    let header = col().key("home-sessions-header").w_full().pt(if narrow { 24.0 } else { 48.0 }).pb(if narrow { 4.0 } else { 12.0 }).fill(p.bg_base).sticky_top(0.0).child(field(s, p, &state.filter, scoped.then(|| super::projects::scope_trigger(s, p, selected))));
    let query = state.filter.text.trim().to_lowercase();
    let rows: &[Row] = match &state.list {
        List::Built { rows, .. } => rows,
        List::Empty => &[],
    };
    let matching: Vec<&Row> = rows.iter().filter(|r| query.is_empty() || matches(r, &query)).collect();
    let labels_w = (width - 12.0 - 12.0 - 16.0 - ROW_GAP).max(0.0);

    let now = s.now_minute_ms();
    let day = |ms: i64| crate::view::sidebar::recent_view::local_day_cached(ms, now);
    let (today, yesterday) = (day(now), day(now.saturating_sub(86_400_000)));
    let mut groups: [Vec<&Row>; 3] = Default::default();
    for r in matching {
        let d = day(r.active_ms);
        groups[if d == today { 0 } else if d == yesterday { 1 } else { 2 }].push(r);
    }
    let titles = [t!("home.sessions.group.today"), t!("home.sessions.group.yesterday"), t!("home.sessions.group.older")];
    let mut list = col().key("groups").role("list").w_full();
    let shown_groups: Vec<_> = groups.iter().zip(titles).filter(|(rows, _)| !rows.is_empty()).collect();
    if shown_groups.is_empty() {
        let message = if query.is_empty() { t!("rune.home.allHosts.empty").to_owned() } else { t!("home.sessions.search.noResults", query = state.filter.text.trim()) };
        list = list.child(text(message).key("home-all-hosts-empty").font(UI).color(p.muted).px(8.0).pt(24.0));
    } else {
        list = list.pt(if narrow { 4.0 } else { 12.0 }).pb(64.0);
    }
    let count = shown_groups.len();
    for (n, (rows, title)) in shown_groups.into_iter().enumerate() {
        let mut head = row()
            .key(format!("h-{title}"))
            .w_full()
            .h(28.0)
            .pl(if narrow { 6.0 } else { 12.0 })
            .center_y()
            .fill(p.bg_base)
            .sticky_top(tier.header_top())
            .stuck_fade(16.0, 16.0)
            .child(text(title).font(HOME).color(p.muted));
        if n == 0 {
            head = head
                .child(el().key("cover").absolute(0.0, -12.0).w_full().h(12.0).fill(p.bg_base))
                .child(el().key("shade").absolute(0.0, 28.0).w_full().h(16.0).linear_gradient(std::f32::consts::PI, session_view::style::eased_fade(p.bg_base)));
        }
        list = list.child(head).child(el().key(format!("pad-{title}")).w_full().h(if narrow { 8.0 } else { 16.0 }));
        for r in rows {
            list = list.child(session_row(s, p, r, labels_w, tier).mb(1.0));
        }
        if n + 1 < count {
            list = list.child(el().key(format!("end-{title}")).w_full().h(23.0));
        }
    }
    let column = col().key("home-column").grow(1.0).shrink().min_w(0.0);
    let column = if tier == Tier::Wide { column.max_w(SESSIONS_MAX) } else { column };
    column.child(header).child(list).scroll_bar_hover("home")
}

fn matches(r: &Row, query: &str) -> bool {
    let project = r.project.as_ref().map_or_else(|| opencode_kit::path::basename(&r.session.directory).to_owned(), |p| p.name.clone());
    [title_of(&r.session), project, r.host.clone()].iter().any(|v| v.to_lowercase().contains(query))
}

/// The filter: Home's search field's look, filtering the list in place.
fn field(s: &App, p: &Pal, filter: &TextEdit, picker: Option<El>) -> El {
    let placeholder = t!("rune.home.allHosts.search");
    let mut f = row()
        .key("home-search")
        .w_full()
        .h(36.0)
        .pl(12.0)
        .pr(8.0)
        .gap(8.0)
        .center_y()
        .radius(6.0)
        .fill(if filter.focused { p.layer2 } else { p.search_bg })
        .hover(p.layer2)
        .child(icon(&ic::MAGNIFYING_GLASS, 16.0).color(p.icon_muted))
        .child(
            session_view::style::field(filter, HOME)
                .key("all-hosts-filter")
                .label_static(placeholder)
                .spellcheck(s.settings.spellcheck)
                .single_line()
                .grow(1.0)
                .shrink()
                .h(24.0)
                .color(p.text)
                .placeholder(placeholder, p.faint)
                .caret(p.text, p.selection)
                .selection_style(p.field_selection)
                .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&ALL_HOSTS).filter)
                .on_input_key(|s: &mut App, ev, tx| {
                    crate::tab_hints::key_down(s, ev, tx);
                    crate::keys::global(s, ev, tx) || crate::knobs::open_key(s, ev, tx)
                }),
        );
    if !filter.text.is_empty() {
        f = f.child(
            row()
                .key("search-clear")
                .role("button")
                .label_static(t!("common.clear"))
                .size(24.0, 24.0)
                .center()
                .radius(4.0)
                .focus_inset(p)
                .hover(p.hover)
                .press(p.pressed)
                .hover_motion(INSTANT, INSTANT)
                .on_press(|s: &mut App, tx: &mut Tx| {
                    tx.instant();
                    s.kernel.slots.get_mut(&ALL_HOSTS).filter = TextEdit::default();
                })
                .child(icon(&ic::CLOSE, 16.0).color(p.icon_muted)),
        );
    }
    if let Some(picker) = picker {
        if !filter.text.is_empty() {
            f = f.child(el().key("scope-divider").mx(2.0).w(1.0).h(16.0).fill(p.border_muted).a11y_hidden());
        }
        f = f.child(picker);
    }
    f
}

/// One session (`HomeSessionRow`'s look): its project's avatar, title, and "<project> · <host>";
/// the activity ring while it works. It opens on its own server, behind the page on a middle or
/// ⌘-click, and has Home's right-click menu there.
fn session_row(s: &App, p: &Pal, r: &Row, labels_w: f32, tier: Tier) -> El {
    let ses = &r.session;
    let name = project_or_dir(r.project.as_ref(), &ses.directory);
    let open = s.tabs.iter().any(|t| t.is(&r.server, &ses.id) && !t.is_draft());
    let target = Target::on(&r.server, &ses.id, Spot::Row);
    let marked = s.kernel.slots.get(&crate::session_menu::MENUS).on.as_ref() == Some(&target);
    let avatar = crate::icons::session_avatar(s, p, r.project.as_ref(), &name, open, false).key("avatar");
    let title = text(title_of(ses)).font(HOME_MED).color(p.text).truncate().shrink().min_w(0.0).max_w((labels_w * 0.7).min(480.0)).dir(rune::Direction::Auto);
    let place = t!("palette.session.location", project = name, server = r.host.as_str());
    let place = row().key("project-room").grow(1.0).shrink().min_w(0.0).child(text(place).key("project-name").font(HOME).color(p.muted).truncate().shrink().min_w(0.0).dir(rune::Direction::Auto));
    let mut el_row = row()
        .key(format!("r-{}-{}", r.server, ses.id))
        .role("button")
        .label(title_of(ses))
        .focusable(true)
        .w_full()
        .h(40.0)
        .pl(if tier == Tier::Narrow { 6.0 } else { 12.0 })
        .pr(12.0)
        .gap(ROW_GAP)
        .center_y()
        .radius(6.0)
        .focus_inset(p)
        .hover_group()
        .hover(p.hover)
        .press(p.pressed)
        .child(avatar);
    if marked {
        el_row = el_row.fill(p.hover).hover(rune::Color::TRANSPARENT);
    }
    let labels = match crate::session_menu_view::field(s, p, &target, UI_MED.lh(24.0)) {
        Some(field) => row().key("labels").grow(1.0).shrink().min_w(0.0).gap(ROW_GAP).center_y().child(field).child(place),
        None => {
            let (server, id) = (r.server.clone(), ses.id.to_string());
            el_row = el_row.pointer_buttons([rune::PointerButton::Middle]).on_press(move |s: &mut App, tx: &mut Tx| open_row(s, &server, &id, tx));
            row().key("labels").grow(1.0).shrink().min_w(0.0).gap(ROW_GAP).center_y().child(title).child(place)
        }
    };
    let ring = r.busy.then(|| activity_ring(p).key("ring"));
    crate::session_menu::on_home(el_row.child(labels).children(ring), target)
}

/// Opens `id` on `server`. In front, the window works against `server` from here on, as the
/// session search opens another server's session (`switcher::run_action`): the page's checks that
/// run later in this turn (its folder's, `location_missing`) must ask that server, not Home's.
fn open_row(s: &mut App, server: &ServerKey, id: &str, tx: &mut Tx) {
    if super::opens_in_background(tx) {
        crate::servers::runtime::with_server(s, server, |s| s.open_in_background(id));
        return;
    }
    crate::servers::runtime::switch(s, server);
    s.clear_home_search(false, tx);
    s.open(id, tx);
}
