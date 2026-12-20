//! shuv1337 fork: decode service-tier models ("gpt-6.2-sol-fast") from catalogs that omit explicit
//! speed metadata (servers without the `model_speeds` flag), so they fold into their base model as speeds.

use rustc_hash::{FxHashMap, FxHashSet};

use opencode_kit::model::{Model, ModelSpeed};

/// Candidates carry wire evidence. Wait for the full list because a base may follow its tiers.
pub(super) fn infer(models: &[Model], tiers: &[usize], speeds: &mut FxHashMap<Box<str>, ModelSpeed>) {
    if tiers.is_empty() { return; }
    let listed: FxHashSet<_> = models.iter().map(|m| (m.provider(), m.id())).collect();
    for &idx in tiers {
        let model = &models[idx];
        let Some((base, suffix)) = model.id().rsplit_once('-') else { continue };
        if matches!(suffix, "fast" | "ultrafast" | "priority" | "flex" | "standby")
            && listed.contains(&(model.provider(), base)) {
            speeds.entry(model.key.as_ref().into()).or_insert_with(|| ModelSpeed {
                base: base.to_owned(),
                id: suffix.to_owned(),
                faster: !matches!(suffix, "flex" | "standby"),
            });
        }
    }
}

/// A base model shows whenever one of its speeds would: Desktop's newest-per-family default
/// (`shown_models`) can pick a tier that ties with or postdates its base, and a hidden base would
/// take the folded tier, and its speed menu, out of every list with it.
pub(super) fn show_bases(models: &mut [Model], speeds: &FxHashMap<Box<str>, ModelSpeed>) {
    let shown: FxHashSet<String> = models
        .iter()
        .filter(|m| !m.hidden())
        .filter_map(|m| speeds.get(m.key.as_ref()).map(|sp| format!("{}:{}", m.provider(), sp.base)))
        .collect();
    for m in models.iter_mut().filter(|m| m.hidden() && shown.contains(m.key.as_ref())) {
        m.set_hidden(false);
    }
}
