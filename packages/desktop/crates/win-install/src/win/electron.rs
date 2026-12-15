//! Read-only recognition of official install roots. Never migrate, retarget or remove them.
use std::path::{Path, PathBuf};
use rune_update::win_install as ru;
use windows_registry::CURRENT_USER;

const SHARED: &str = "@opencodedesktop";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ChannelSpec {
    pub exe: &'static str,
    pub guid: &'static str,
}

pub(super) const CHANNELS: &[ChannelSpec] = &[
    ChannelSpec {
        exe: "OpenCode.exe",
        guid: "d074f30d-5f88-5885-b075-be1348cc7676",
    },
    ChannelSpec {
        exe: "OpenCode Dev.exe",
        guid: "b82a3793-6cb8-5d2a-9ed8-4e6f2297ac4b",
    },
];

pub(super) fn is_shared(path: &Path) -> bool {
    path.file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case(SHARED))
}

fn uninstall_key(id: &str) -> String {
    format!(r"{}\{id}", ru::UNINSTALL_KEY)
}

fn location(key: &str, value: &str) -> Option<String> {
    CURRENT_USER.open(key).ok()?.get_string(value).ok()
}

pub(super) fn find_electron_root(spec: ChannelSpec) -> Option<PathBuf> {
    let uninstall = uninstall_key(spec.guid);
    let from_icon = || {
        let icon = location(&uninstall, "DisplayIcon")?;
        let path = icon.trim().trim_end_matches(",0").trim().trim_matches('"');
        Some(Path::new(path).parent()?.to_owned())
    };
    let folder = |s: String| PathBuf::from(s.trim().trim_matches('"'));
    [
        location(&format!(r"Software\{}", spec.guid), "InstallLocation").map(folder),
        location(&uninstall, "InstallLocation").map(folder),
        from_icon(),
    ]
    .into_iter()
    .flatten()
    .find(|root| root.is_absolute() && (root.join(spec.exe).is_file() || root.join("opencode-desktop.exe").is_file()))
}
