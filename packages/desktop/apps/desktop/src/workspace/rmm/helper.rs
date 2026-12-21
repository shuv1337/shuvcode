//! Only fixed installation paths are candidates. No PATH search, shell, or URL in argv.
use std::io::BufReader;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use super::protocol::{self, Request, Response, Review};

#[cfg(windows)]
#[allow(unsafe_code)]
mod windows;

static PROCESSES: AtomicUsize = AtomicUsize::new(0);

// Rune's fast-exit hook runs after the last window closes. Give outstanding
// reapers time to terminate their process groups before the runtime goes away.
pub(crate) fn finish_quit() {
    let until = Instant::now() + Duration::from_millis(500);
    while PROCESSES.load(Ordering::Acquire) != 0 && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(5));
    }
}

struct Process {
    child: Child,
    #[cfg(windows)]
    _job: std::os::windows::io::OwnedHandle,
}

pub(super) struct Bridge {
    input: std::process::ChildStdin,
    _lifetime: mpsc::Sender<()>,
    request: Request,
    frames: Receiver<Response>,
}

impl Bridge {
    pub fn start(request: Request) -> Option<Self> {
        #[cfg(unix)]
        let (path, _file) = verified_path()?;
        #[cfg(target_os = "linux")]
        let mut command = {
            use std::os::fd::AsRawFd;
            // execve resolves this descriptor before closing CLOEXEC fds.
            Command::new(format!("/proc/self/fd/{}", _file.as_raw_fd()))
        };
        #[cfg(windows)]
        let (path, _file) = windows::verified_path()?;
        #[cfg(not(target_os = "linux"))]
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
        let mut child = {
            #[cfg(not(target_os = "linux"))]
            {
                // macOS lacks procfs descriptor exec. Hold the verified inode
                // through spawn and check the path again immediately before it.
                // A same-uid rename after this check is still possible.
                use std::os::unix::fs::MetadataExt;
                let opened = _file.metadata().ok()?;
                let named = path.symlink_metadata().ok()?;
                if (opened.dev(), opened.ino()) != (named.dev(), named.ino()) {
                    return None;
                }
            }
            command.spawn().ok()?
        };
        let (send, frames) = mpsc::sync_channel(1);
        let stdout = child.stdout.take();
        let stdin = child.stdin.take();
        PROCESSES.fetch_add(1, Ordering::Relaxed);
        let process = Process {
            child,
            #[cfg(windows)]
            _job: job,
        };
        let (lifetime, stopped) = mpsc::channel();
        std::thread::Builder::new()
            .name("rmm-reaper".into())
            .spawn(move || {
                stopped.recv().ok();
                drop(process);
            })
            .ok()?;
        let mut bridge = Self {
            input: stdin?,
            _lifetime: lifetime,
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
        protocol::send(&mut self.input, &self.request, kind, review)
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
        self.write("dismiss", None);
        // Fields drop in declaration order: close stdin, then wake the reaper.
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        // Do not try_wait here. Even a leader that exits immediately must stay
        // unreaped until after killpg to reserve its PID and cover descendants.
        std::thread::sleep(Duration::from_millis(150));
        #[cfg(unix)]
        if let Ok(pid) = i32::try_from(self.child.id())
            && pid > 0
        {
            // SAFETY: positive, unreaped leader of the group we created.
            #[allow(unsafe_code)]
            unsafe {
                libc::killpg(pid, libc::SIGKILL);
            }
        }
        #[cfg(windows)]
        self.child.kill().ok();
        self.child.wait().ok();
        PROCESSES.fetch_sub(1, Ordering::Release);
    }
}

#[cfg(unix)]
fn verified_path() -> Option<(std::path::PathBuf, std::fs::File)> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    use std::path::{Component, PathBuf};

    let home = PathBuf::from(std::env::var_os("HOME")?);
    if !home.is_absolute() || home.components().any(|c| matches!(c, Component::ParentDir)) {
        return None;
    }
    // SAFETY: geteuid takes no arguments and has no preconditions.
    #[allow(unsafe_code)]
    let uid = unsafe { libc::geteuid() };
    for relative in [".local/bin/shuvrmm-cli", ".cargo/bin/shuvrmm-cli"] {
        let path = home.join(relative);
        let Ok(opened) = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK)
            .open(&path)
        else {
            continue;
        };
        let file = opened.metadata().ok()?;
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
        return Some((path, opened));
    }
    None
}
