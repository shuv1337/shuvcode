//! One bridge transaction per window. Each phase owns its worker result channel,
//! so an old response can never authorize or replace another request.
mod connect;
mod dialog;
mod end;
mod helper;
mod protocol;

use crate::{App, servers};
use connect::{Connection, now};
use helper::Bridge;
use opencode_kernel::{AppOverlays, KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::servers::ServerKey;
use protocol::{Message, Request, Review};
use rune::{TextEdit, Tx};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::time::{Duration, Instant};

const ID: &str = "dialog.rmm";
static SLOT: Slot<Flow> = Slot::new();

#[derive(Default)]
struct Flow {
    phase: Phase,
    input: TextEdit,
}

#[derive(Default)]
enum Phase {
    #[default]
    Idle,
    Launching {
        result: Receiver<Option<Bridge>>,
        until: Instant,
    },
    Inspecting {
        bridge: Bridge,
        until: Instant,
    },
    Asking {
        bridge: Bridge,
        review: Review,
    },
    Submitting {
        bridge: Bridge,
        hostname: String,
        ttl: u32,
        until: Instant,
    },
    Redeeming {
        bridge: Bridge,
        hostname: String,
        result: Receiver<Option<Connection>>,
    },
    Active {
        bridge: Bridge,
        key: ServerKey,
        expires_at: u64,
    },
}

pub(crate) fn register(b: &mut KernelBuilder<App>) {
    b.register_slot(&SLOT);
    b.register_overlay(
        OverlayRegistration::<App>::new(ID)
            .with_is_open(dialog::open)
            .with_render(crate::overlays::layer::ACTION_DIALOG, |s, cx| {
                dialog::render(s, &crate::palette::pal(s.dark(cx)), cx)
            })
            .above(crate::deep_links::DEEP_LINK_OVERLAY_ID)
            .with_key(|s, ev, tx| {
                if ev.key != rune::Key::Escape {
                    return false;
                }
                end::cancel(s, tx);
                true
            })
            .with_dismiss(end::cancel),
    );
}

pub(crate) fn pending(s: &App) -> bool {
    !matches!(
        s.kernel.slots.untracked(&SLOT).phase,
        Phase::Idle | Phase::Active { .. }
    )
}

fn worker<T: Send + 'static>(
    f: impl FnOnce() -> Option<T> + Send + 'static,
) -> Receiver<Option<T>> {
    let (send, result) = mpsc::sync_channel(1);
    let _ = std::thread::Builder::new()
        .name("rmm".into())
        .spawn(move || {
            let _ = send.send(f());
        });
    result
}

pub(crate) fn received(s: &mut App, request_id: String, tenant_id: String, tx: &mut Tx) {
    rune_notify::bring_to_front();
    if !matches!(s.kernel.slots.untracked(&SLOT).phase, Phase::Idle) {
        crate::status_toast::say(
            s,
            "Remote support already open",
            "Finish the current request first.",
        );
        return;
    }
    let request = Request {
        request_id,
        tenant_id,
    };
    s.kernel.slots.get_mut(&SLOT).phase = Phase::Launching {
        result: worker(move || Bridge::start(request)),
        until: Instant::now() + Duration::from_secs(30),
    };
    tx.instant();
    tx.wake_after(Duration::from_millis(50));
}

pub(crate) fn shutdown(s: &mut App) {
    if let Some(flow) = s.kernel.slots.try_get_mut(&SLOT) {
        if let Phase::Active { key, .. } = &flow.phase {
            servers::remove_ephemeral(key);
            crate::windows::sync_server_removed(&s.window.id, key);
        }
        *flow = Flow::default();
    }
}

enum Event {
    Inspected(Review),
    Started(Bridge, Instant),
    Approved,
    Bundle(protocol::SessionBundleV1),
    Connected(Connection),
    Completed,
    End,
    Failed,
}

fn ready<T>(rx: &Receiver<Option<T>>) -> Result<Option<T>, ()> {
    match rx.try_recv() {
        Ok(Some(value)) => Ok(Some(value)),
        Err(TryRecvError::Empty) => Ok(None),
        _ => Err(()),
    }
}

fn event(s: &App, phase: &Phase) -> Result<Option<Event>, ()> {
    match phase {
        Phase::Idle => Ok(None),
        Phase::Launching { until, .. }
        | Phase::Inspecting { until, .. }
        | Phase::Submitting { until, .. }
            if Instant::now() >= *until =>
        {
            Err(())
        }
        Phase::Launching { result, until } => Ok(ready(result)?.map(|b| Event::Started(b, *until))),
        Phase::Inspecting { bridge, .. } => match bridge.next()? {
            None => Ok(None),
            Some(Message::Review { review }) if review.valid(now()) => {
                Ok(Some(Event::Inspected(review)))
            }
            _ => Err(()),
        },
        Phase::Asking { review, bridge } => {
            if now() >= review.expires_at || bridge.next()?.is_some() {
                return Err(());
            }
            Ok(None)
        }
        Phase::Submitting { bridge, .. } => match bridge.next()? {
            None => Ok(None),
            Some(Message::Session { bundle }) => Ok(Some(Event::Bundle(bundle))),
            Some(Message::Complete) => Ok(Some(Event::Completed)),
            _ => Err(()),
        },
        Phase::Redeeming { result, bridge, .. } => {
            if bridge.next()?.is_some() {
                return Err(());
            }
            Ok(ready(result)?.map(Event::Connected))
        }
        Phase::Active {
            expires_at,
            key,
            bridge,
        } => {
            let closed = !s.tabs.iter().any(|tab| &tab.server == key);
            Ok(
                (closed || now() >= *expires_at || !matches!(bridge.next(), Ok(None)))
                    .then_some(Event::End),
            )
        }
    }
}

pub(crate) fn poll(s: &mut App, tx: &mut Tx) -> bool {
    let phase = &s.kernel.slots.untracked(&SLOT).phase;
    let delay = match phase {
        Phase::Idle => return false,
        Phase::Active { .. } | Phase::Asking { .. } => 500,
        _ => 50,
    };
    tx.wake_after(Duration::from_millis(delay));
    match event(s, phase) {
        Ok(None) => return false,
        Ok(Some(e)) => step(s, e, tx),
        Err(()) => step(s, Event::Failed, tx),
    }
    true
}

fn step(s: &mut App, event: Event, tx: &mut Tx) {
    let flow = s.kernel.slots.get_mut(&SLOT);
    let old = std::mem::take(&mut flow.phase);
    let asking = matches!(old, Phase::Asking { .. });
    tx.instant();
    match (old, event) {
        (Phase::Launching { .. }, Event::Started(bridge, until)) => {
            flow.phase = Phase::Inspecting { bridge, until }
        }
        (Phase::Inspecting { bridge, .. }, Event::Inspected(review)) => {
            flow.input = TextEdit::default();
            flow.phase = Phase::Asking { bridge, review };
            AppOverlays::on_overlay_opened(s, ID, tx.focused().map(str::to_owned));
            tx.focus("rmm-cancel", false);
        }
        (Phase::Asking { mut bridge, review }, Event::Approved) => {
            if review.allows(&flow.input.text, now())
                && bridge.write("confirm", Some(&review)).is_some()
            {
                flow.phase = Phase::Submitting {
                    bridge,
                    hostname: review.hostname,
                    ttl: review.ttl_secs,
                    until: Instant::now() + Duration::from_secs(120),
                };
            } else {
                crate::status_toast::say(
                    s,
                    "Remote support refused",
                    "Request expired or confirmation failed.",
                );
            }
        }
        (
            Phase::Submitting {
                bridge,
                hostname,
                ttl,
                ..
            },
            Event::Bundle(bundle),
        ) => {
            let limit = now().saturating_add(u64::from(ttl));
            flow.phase = Phase::Redeeming {
                bridge,
                hostname,
                result: worker(move || connect::redeem(bundle, limit)),
            };
        }
        (Phase::Submitting { .. }, Event::Completed) => {
            crate::status_toast::say(s, "Remote action completed", "");
        }
        (
            Phase::Redeeming {
                bridge, hostname, ..
            },
            Event::Connected(conn),
        ) => {
            let expires_at = conn.expires_at;
            if now() < expires_at
                && matches!(&*s.source, crate::Source::Live { .. })
                && let Some(key) =
                    servers::add_ephemeral(conn.server, format!("Remote support · {hostname}"))
            {
                flow.phase = Phase::Active {
                    bridge,
                    key: key.clone(),
                    expires_at,
                };
                servers::runtime::poll(s, tx);
                s.close_settings();
                servers::runtime::switch(s, &key);
                s.new_draft_tab(tx);
            } else {
                crate::status_toast::say(
                    s,
                    "Remote session unavailable",
                    "Check the lease and existing connections.",
                );
            }
        }
        (Phase::Active { key, .. }, _) => end::remove(s, &key, tx),
        (_, Event::End) => {}
        _ => crate::status_toast::say(
            s,
            "Remote support failed",
            "Check the signed bridge, request and tunnel. No retry was made.",
        ),
    }
    if asking {
        AppOverlays::on_overlay_closed(s, ID);
    }
}
