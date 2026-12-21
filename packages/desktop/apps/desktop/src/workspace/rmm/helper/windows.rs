//! Verify the signer of the actual file held open through launch. The helper
//! starts suspended and cannot create a descendant outside the kill-on-close job.
use std::ffi::CStr;
use std::fs::{File, OpenOptions};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command};

use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::Cryptography::{
    CERT_FIND_EXT_ONLY_ENHKEY_USAGE_FLAG, CERT_NAME_STR_REVERSE_FLAG, CERT_X500_NAME_STR,
    CTL_USAGE, CertGetEnhancedKeyUsage, CertNameToStrW, X509_ASN_ENCODING,
};
use windows_sys::Win32::Security::WinTrust::{
    WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0, WINTRUST_FILE_INFO,
    WTD_CHOICE_FILE, WTD_REVOKE_WHOLECHAIN, WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY,
    WTD_UI_NONE, WTHelperGetProvCertFromChain, WTHelperGetProvSignerFromChain,
    WTHelperProvDataFromStateData, WinVerifyTrust,
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject,
};
use windows_sys::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_SUSPENDED, OpenThread, ResumeThread, THREAD_SUSPEND_RESUME,
};

const SUBJECT: &str = "CN=Latitudes Technology Consulting, O=Latitudes Technology Consulting, L=Marysville, S=Washington, C=US";
const IDENTITY: &[u8] = b"1.3.6.1.4.1.311.97.324827714.692549422.356048137.316763299";

pub(super) fn verified_path() -> Option<(PathBuf, File)> {
    let path = std::env::current_exe()
        .ok()?
        .parent()?
        .join("shuvrmm-cli.exe");
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&path)
        .ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return None;
    }
    let wide: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut info = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: wide.as_ptr(),
        hFile: file.as_raw_handle(),
        ..Default::default()
    };
    let mut data = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_WHOLECHAIN,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 { pFile: &mut info },
        dwStateAction: WTD_STATEACTION_VERIFY,
        ..Default::default()
    };
    let mut guid = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    // SAFETY: file, name and both WinTrust structures live through VERIFY and CLOSE.
    let trusted = unsafe {
        let status = WinVerifyTrust(INVALID_HANDLE_VALUE, &mut guid, (&raw mut data).cast());
        let valid = status == 0 && signer_matches(data.hWVTStateData) == Some(true);
        data.dwStateAction = WTD_STATEACTION_CLOSE;
        WinVerifyTrust(INVALID_HANDLE_VALUE, &mut guid, (&raw mut data).cast());
        valid
    };
    trusted.then_some((path, file))
}

unsafe fn signer_matches(state: HANDLE) -> Option<bool> {
    // SAFETY: these provider-owned structures are only borrowed until WTD_STATEACTION_CLOSE.
    unsafe {
        let provider = WTHelperProvDataFromStateData(state);
        provider.as_ref()?;
        let signer = WTHelperGetProvSignerFromChain(provider, 0, 0, 0);
        signer.as_ref()?;
        let cert = WTHelperGetProvCertFromChain(signer, 0).as_ref()?.pCert;
        let info = cert.as_ref()?.pCertInfo.as_ref()?;
        let mut name = [0u16; 256];
        let n = CertNameToStrW(
            X509_ASN_ENCODING,
            &info.Subject,
            CERT_X500_NAME_STR | CERT_NAME_STR_REVERSE_FLAG,
            name.as_mut_ptr(),
            name.len() as u32,
        );
        if n == 0
            || !name
                .get(..n as usize - 1)?
                .iter()
                .copied()
                .eq(SUBJECT.encode_utf16())
        {
            return None;
        }
        // CertGetEnhancedKeyUsage lays out the structure, pointer array and
        // NUL-terminated OIDs in this caller-owned, pointer-aligned buffer.
        let mut storage = [0usize; 512];
        let mut size = size_of_val(&storage) as u32;
        let usage = storage.as_mut_ptr().cast::<CTL_USAGE>();
        if CertGetEnhancedKeyUsage(cert, CERT_FIND_EXT_ONLY_ENHKEY_USAGE_FLAG, usage, &mut size)
            == 0
        {
            return None;
        }
        let count = (*usage).cUsageIdentifier as usize;
        if count == 0 || (*usage).rgpszUsageIdentifier.is_null() {
            return None;
        }
        let oids = std::slice::from_raw_parts((*usage).rgpszUsageIdentifier, count);
        let has = |expected: &[u8]| {
            oids.iter()
                .any(|oid| !oid.is_null() && CStr::from_ptr(oid.cast()).to_bytes() == expected)
        };
        Some(has(IDENTITY) && has(b"1.3.6.1.5.5.7.3.3"))
    }
}

fn owned(raw: HANDLE) -> Option<OwnedHandle> {
    if raw.is_null() || raw == INVALID_HANDLE_VALUE {
        return None;
    }
    // SAFETY: called once for each freshly acquired kernel handle.
    Some(unsafe { OwnedHandle::from_raw_handle(raw) })
}

pub(super) fn spawn(mut command: Command) -> Option<(Child, OwnedHandle)> {
    // SAFETY: no named or inheritable handles, correctly sized limit structure.
    let job = unsafe {
        let job = owned(CreateJobObjectW(std::ptr::null(), std::ptr::null()))?;
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        ) == 0
        {
            return None;
        }
        job
    };
    let mut child = command
        .creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW)
        .spawn()
        .ok()?;
    // SAFETY: both handles are live, and no helper code can run until resume.
    if unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) } == 0
        || resume(child.id()).is_none()
    {
        child.kill().ok();
        child.wait().ok();
        return None;
    }
    Some((child, job))
}

fn resume(pid: u32) -> Option<()> {
    // SAFETY: std::process hides the primary thread handle. The suspended
    // process may also have running security agent threads. Snapshot and thread are RAII-owned.
    unsafe {
        let snapshot = owned(CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0))?;
        let mut entry = THREADENTRY32 {
            dwSize: size_of::<THREADENTRY32>() as u32,
            ..Default::default()
        };
        let mut more = Thread32First(snapshot.as_raw_handle(), &mut entry);
        while more != 0 {
            if entry.dwSize as usize
                >= std::mem::offset_of!(THREADENTRY32, th32OwnerProcessID) + size_of::<u32>()
                && entry.th32OwnerProcessID == pid
            {
                let thread = owned(OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID))?;
                match ResumeThread(thread.as_raw_handle()) {
                    1 => return Some(()),
                    0 => {}
                    _ => return None,
                }
            }
            entry.dwSize = size_of::<THREADENTRY32>() as u32;
            more = Thread32Next(snapshot.as_raw_handle(), &mut entry);
        }
        None
    }
}
