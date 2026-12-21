//! Only fixed installation paths are candidates. No PATH search, shell, or URL in argv.
use std::io::BufReader;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use super::protocol::{self, Request, Response, Review};

#[cfg(windows)]
mod windows;

pub(super) struct Bridge {
    child: Child,
    #[cfg(windows)]
    _job: std::os::windows::io::OwnedHandle,
    request: Request,
    frames: Receiver<Response>,
}

impl Bridge {
    pub fn start(request: Request) -> Option<Self> {
        #[cfg(unix)]
        let path = verified_path()?;
        #[cfg(windows)]
        let (path, _file) = windows::verified_path()?;
        let mut command = Command::new(&path);
        command
            .args(["bridge", "--stdio", "--protocol", "1"])
            .current_dir(path.parent()?)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
        #[cfg(windows)]
        let (mut child, job) = windows::spawn(command)?;
        #[cfg(unix)]
        let mut child = command.spawn().ok()?;
        let (send, frames) = mpsc::sync_channel(1);
        let stdout = child.stdout.take();
        let mut bridge = Self {
            child,
            #[cfg(windows)]
            _job: job,
            request,
            frames,
        };
        let mut input = BufReader::new(stdout?);
        std::thread::Builder::new()
            .name("rmm-stdio".into())
            .spawn(move || {
                while let Some(frame) = protocol::read(&mut input) {
                    if send.send(frame).is_err() {
                        break;
                    }
                }
            })
            .ok()?;
        bridge.write("inspect", None)?;
        Some(bridge)
    }

    pub fn write(&mut self, kind: &str, review: Option<&Review>) -> Option<()> {
        protocol::send(self.child.stdin.as_mut()?, &self.request, kind, review)
    }

    pub fn next(&self) -> Result<Option<protocol::Message>, ()> {
        match self.frames.try_recv() {
            Ok(frame) if frame.matches(&self.request) => Ok(Some(frame.message)),
            Err(mpsc::TryRecvError::Empty) => Ok(None),
            _ => Err(()),
        }
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        // Bound graceful dismissal even when the bridge stops answering. The small
        // fixed command sequence fits in one pipe buffer, even without a reader.
        let _ = self.write("dismiss", None);
        drop(self.child.stdin.take());
        let until = Instant::now() + Duration::from_millis(150);
        while Instant::now() < until && matches!(self.child.try_wait(), Ok(None)) {
            std::thread::sleep(Duration::from_millis(5));
        }
        #[cfg(unix)]
        if let Ok(pid) = i32::try_from(self.child.id()) {
            // SAFETY: the helper was started as leader of its own process group.
            unsafe {
                libc::killpg(pid, libc::SIGKILL);
            }
        }
        #[cfg(windows)]
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(unix)]
fn verified_path() -> Option<std::path::PathBuf> {
    use std::os::unix::fs::MetadataExt;
    use std::path::{Component, PathBuf};

    let home = PathBuf::from(std::env::var_os("HOME")?);
    if !home.is_absolute() || home.components().any(|c| matches!(c, Component::ParentDir)) {
        return None;
    }
    // SAFETY: geteuid takes no arguments and has no preconditions.
    let uid = unsafe { libc::geteuid() };
    for relative in [".local/bin/shuvrmm-cli", ".cargo/bin/shuvrmm-cli"] {
        let path = home.join(relative);
        let Ok(file) = path.symlink_metadata() else {
            continue;
        };
        if !file.is_file() || file.uid() != uid || !matches!(file.mode() & 0o7777, 0o500 | 0o700) {
            return None;
        }
        for dir in path.ancestors().skip(1) {
            let meta = dir.symlink_metadata().ok()?;
            if !meta.is_dir() || (meta.uid() != uid && meta.uid() != 0) || meta.mode() & 0o022 != 0
            {
                return None;
            }
        }
        return Some(path);
    }
    None
}
