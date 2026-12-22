//! Separate install roots; never adopt another application's installation.
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use ru::scheme::same_path;
use rune_update::win_install as ru;

use super::{default_root, electron, has_receipt, installed_root, protected_entries};
use crate::{EXE, Product};

#[derive(Clone)]
pub struct InstallLocation {
    root: PathBuf,
}

impl InstallLocation {
    pub fn resolve(p: &Product, dir: Option<&Path>, updated: bool) -> Result<Option<Self>, String> {
        let default = default_root(p);
        let registered = installed_root(p).filter(|path| path.is_absolute() && has_receipt(path));
        let Some(target) = dir.or(registered.as_deref()).or(default.as_deref()) else {
            return Err("no folder to install in".into());
        };
        let root = ru::checked_path_for(&p.to_spec(), target)?;
        if updated && !has_receipt(&root) { return Ok(None); }
        validate_location(p, &root)?;
        Ok(Some(Self { root }))
    }

    pub fn revalidate(&self, p: &Product) -> Result<(), String> {
        let root = ru::checked_path_for(&p.to_spec(), &self.root)?;
        validate_location(p, &root)
    }

    pub fn root(&self) -> &Path { &self.root }

    pub fn running(&self) -> bool {
        !ru::process::running_for_install(&self.root, None).is_empty()
    }

    pub fn close_running(&self, grace: Duration, send_wm_close: bool) -> bool {
        ru::process::close_for_install(&self.root, None, grace, send_wm_close)
    }
}

pub(super) fn validate_location(p: &Product, root: &Path) -> Result<(), String> {
    // Only an existing fork receipt proves ownership of a nonempty directory.
    if root.try_exists().map_err(|e| e.to_string())? && !has_receipt(root)
        && std::fs::read_dir(root).map_err(|e| e.to_string())?.next().is_some() {
        return Err(format!("{} is not empty or owned by Shuvcode", root.display()));
    }
    let overlaps = |loc: PathBuf| overlaps_path(&loc, physical(&loc).ok().as_deref(), root);
    if root.ancestors().any(|dir| electron::is_shared(dir)
        || dir.join("opencode-desktop.exe").is_file()
        || (dir != root && dir.join(EXE).is_file())
        || electron::CHANNELS.iter().any(|spec| dir.join(spec.exe).is_file()))
        || protected_entries(p).iter().filter_map(|id| ru::registry::entry_root(id)).any(overlaps)
        || electron::CHANNELS.iter().copied().filter_map(electron::find_electron_root).any(overlaps) {
        return Err("The destination overlaps another desktop install.".into());
    }
    Ok(())
}

fn inside(path: &Path, base: &Path) -> bool {
    path.ancestors().any(|parent| same_path(parent, base))
}

fn overlaps_path(loc: &Path, actual: Option<&Path>, root: &Path) -> bool {
    inside(loc, root)
        || inside(root, loc)
        || actual.is_some_and(|dir| inside(dir, root) || inside(root, dir))
}

fn physical(path: &Path) -> io::Result<PathBuf> {
    for base in path.ancestors() {
        match std::fs::symlink_metadata(base) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
            Ok(_) => {}
        }
        let full = base.canonicalize()?;
        let text = full
            .to_str()
            .ok_or_else(|| io::Error::other("invalid Unicode in install path"))?;
        let mut plain = match text.strip_prefix(r"\\?\UNC\") {
            Some(unc) => PathBuf::from(format!(r"\\{unc}")),
            None => PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(text)),
        };
        if path != base {
            plain.push(path.strip_prefix(base).map_err(io::Error::other)?);
        }
        return Ok(plain);
    }
    Err(io::Error::other("no existing volume for install folder"))
}
