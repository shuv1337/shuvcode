use super::{Event, Phase, SLOT, end, now, step};
use crate::App;
use opencode_ui::dialog::TITLE;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::{
    BODY, DialogKind, DialogSize, Fit, button, dialog_card, dialog_window, sized_modal,
};
use rune::{Cx, El, TextStyle, Tx, col, row, spacer, text};
use rune_kit::{ButtonVariant, TextInput};

pub(super) fn open(s: &App) -> bool {
    matches!(s.kernel.slots.get(&SLOT).phase, Phase::Asking { .. })
}

pub(super) fn render(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let flow = s.kernel.slots.get(&SLOT);
    let Phase::Asking { review, .. } = &flow.phase else {
        return vec![];
    };
    let k = &kit(p);
    let mono = TextStyle::new(14.0, 500.0).mono().lh(20.0);
    let mut body = col()
        .w_full()
        .padding(20.0)
        .gap(12.0)
        .child(text("Confirm remote support").font(TITLE).color(p.text))
        .child(
            text(review.hostname.clone())
                .font(mono)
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
                .color(p.text),
        )
        .child(
            text("Compare the device fingerprint before continuing.")
                .font(BODY)
                .color(p.muted)
                .wrap(),
        )
        .child(
            text(review.sas.clone())
                .font(mono)
                .color(p.text)
                .wrap_anywhere(),
        );
    let cancel = button("Cancel", ButtonVariant::Neutral)
        .on_press(end::cancel)
        .build(k)
        .key("rmm-cancel")
        .autofocus();
    let mut actions = row().w_full().gap(8.0).child(spacer()).child(cancel);
    if review.device_key_changed {
        body = body.child(text("Blocked. The device key changed. Verify the device before requesting access again.")
            .font(BODY).color(p.text).wrap());
    } else {
        if review.typed() {
            body = body.child(
                TextInput::new(&flow.input)
                    .large()
                    .width(None)
                    .label("Type the hostname exactly to confirm".to_owned())
                    .selection_style(p.field_selection)
                    .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&SLOT).input)
                    .on_change(|_: &mut App, tx: &mut Tx| tx.instant())
                    .build(k)
                    .key("rmm-hostname"),
            );
        }
        let allow = button("Confirm", ButtonVariant::Contrast)
            .disabled(!review.allows(&flow.input.text, now()))
            .on_press(|s: &mut App, tx: &mut Tx| {
                if open(s) {
                    step(s, Event::Approved, tx);
                }
            })
            .build(k)
            .key("rmm-confirm");
        actions = actions.child(allow);
    }
    let card = dialog_card(p, DialogKind::Form)
        .key("rmm-card")
        .role("dialog")
        .label("Confirm remote support")
        .modal_tx(true, end::cancel)
        .child(body.child(actions));
    sized_modal(
        "rmm",
        p,
        DialogSize::Large,
        Fit::Content,
        dialog_window(cx, s.effective_zoom()),
        card,
    )
}
