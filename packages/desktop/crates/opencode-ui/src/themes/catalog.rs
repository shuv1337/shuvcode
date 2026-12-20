//! Shared catalog entries for embedded themes on native, bundled macOS and web.

use std::sync::{Arc, RwLock};

#[cfg(any(target_arch = "wasm32", bundle_themes))]
use super::AssetJson;
use super::{BASE, Head, Info, ThemeSource, Tokens};

pub(super) fn static_entries(src: &'static str) -> impl Iterator<Item = Arc<Info>> {
    let mut rest = src.trim_start().strip_prefix('[').expect("theme catalog is not a list");
    std::iter::from_fn(move || {
        rest = rest.trim_start().trim_start_matches(',').trim_start();
        if rest.starts_with(']') {
            return None;
        }
        let mut one = serde_json::Deserializer::from_str(rest).into_iter::<Head>();
        let head = one.next().expect("theme catalog ended before ]").expect("invalid embedded theme");
        let (json, after) = rest.split_at(one.byte_offset());
        rest = after;
        #[cfg(any(target_arch = "wasm32", bundle_themes))]
        let json = AssetJson::Static(json);
        Some(Arc::new(Info {
            id: head.id,
            name: head.name,
            source: ThemeSource::Bundled,
            tokens: Tokens::Asset { json, read: RwLock::new(None) },
        }))
    })
}

pub(super) fn picker_order(list: &mut [Arc<Info>]) {
    list.sort_by(|a, b| (a.id != BASE, a.id.as_str()).cmp(&(b.id != BASE, b.id.as_str())));
}
