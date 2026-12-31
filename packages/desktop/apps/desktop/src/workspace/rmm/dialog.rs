use super::{Event, Phase, SLOT, end, now, step};
use crate::App;
use opencode_ui::dialog::TITLE;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::scroller::scroller;
use opencode_ui::widgets::{
    BODY, BODY_MED, DialogKind, DialogSize, Fit, button, dialog_card, dialog_window, sized_modal,
};
use rune::{Cx, El, TextStyle, Tx, col, row, spacer, text};
use rune_kit::ButtonVariant;

pub(super) fn open(s: &App) -> bool {
    matches!(s.kernel.slots.get(&SLOT).phase, Phase::Asking { .. })
}

pub(super) fn render(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let flow = s.kernel.slots.get(&SLOT);
    let Phase::Asking { review, .. } = &flow.phase else {
        return vec![];
    };
    let k = &kit(p);
    let guidance = if review.device_key_changed {
        text("Blocked. The device key changed. Verify the device before requesting access again.")
            .color(p.danger)
    } else {
        text("Compare this code with the device code shown in ShuvRMM before approving.")
            .color(p.muted)
    };
    let verification = col()
        .w_full()
        .padding(16.0)
        .gap(8.0)
        .radius(8.0)
        .fill(p.bg_base)
        .border(0.5, p.border_muted)
        .child(
            text("Device verification code")
                .font(BODY_MED)
                .color(p.text),
        )
        .child(
            text(review.sas.clone())
                .font(TextStyle::new(20.0, 600.0).mono().lh(28.0))
                .color(p.text)
                .wrap_anywhere(),
        )
        .child(guidance.font(BODY).wrap());
    let body = col()
        .w_full()
        .gap(12.0)
        .child(
            text(review.hostname.clone())
                .font(TextStyle::new(14.0, 500.0).mono().lh(20.0))
                .color(p.text)
                .wrap_anywhere(),
        )
        .child(
            text(format!("Action   {}", review.action))
                .font(BODY)
                .color(p.text)
                .wrap_anywhere(),
        )
        .child(
            text(format!("Scope   {}", review.scope))
                .font(BODY)
                .color(p.text)
                .wrap_anywhere(),
        )
        .child(
            text(format!("Access duration   {} seconds", review.ttl_secs))
                .font(BODY)
                .color(p.text)
                .wrap(),
        )
        .child(verification);
    let viewport = col().w_full().shrink().min_h(0.0);
    let review_scroll = scroller("rmm-review")
        .always_visible()
        .build::<App>(p, viewport, body);
    let deny = button("Deny", ButtonVariant::Neutral)
        .on_press(end::cancel)
        .build(k)
        .key("rmm-deny")
        .autofocus();
    let mut actions = row().w_full().gap(8.0).child(spacer()).child(deny);
    if !review.device_key_changed {
        let approve = button("Approve", ButtonVariant::Contrast)
            .disabled(!review.allows(now()))
            .on_press(|s: &mut App, tx: &mut Tx| {
                if open(s) {
                    step(s, Event::Approved, tx);
                }
            })
            .build(k)
            .key("rmm-approve");
        actions = actions.child(approve);
    }
    let card = dialog_card(p, DialogKind::Form)
        .key("rmm-card")
        .role("dialog")
        .label("Confirm remote support")
        .modal_tx(true, end::cancel)
        .padding(20.0)
        .gap(12.0)
        .child(text("Confirm remote support").font(TITLE).color(p.text))
        .child(review_scroll)
        .child(actions);
    sized_modal(
        "rmm",
        p,
        DialogSize::Large,
        Fit::Content,
        dialog_window(cx, s.effective_zoom()),
        card,
    )
}
