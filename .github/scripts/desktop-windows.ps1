$ErrorActionPreference = 'Stop'
if ($env:OPENCODE_VERSION -cnotmatch '^\d+\.\d+\.\d+-shuv\.\d+$') { throw 'Invalid Desktop release version.' }
$stem = "Shuvcode-Rune-$env:OPENCODE_VERSION-windows-x64"

function Get-Checksum([string]$path) {
  $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
  "$hash  $([IO.Path]::GetFileName($path))`n"
}

function Assert-Checksum([string]$path) {
  if ((Get-Content -LiteralPath "$path.sha256" -Raw) -cne (Get-Checksum $path)) {
    throw "Invalid SHA-256 for $path"
  }
}

function Write-Checksum([string]$path) {
  Set-Content -LiteralPath "$path.sha256" -Value (Get-Checksum $path) -NoNewline -Encoding utf8NoBOM
}

function Assert-DesktopPE([string]$path, [switch]$Dll, [switch]$CheckVersion) {
  $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($path))
  try {
    if ($reader.ReadUInt16() -ne 0x5a4d) { throw "Missing DOS header: $path" }
    $reader.BaseStream.Position = 0x3c
    $offset = $reader.ReadUInt32()
    if ($offset -lt 64 -or $offset + 26 -gt $reader.BaseStream.Length) { throw "Invalid PE offset: $path" }
    $reader.BaseStream.Position = $offset
    if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664) { throw "Expected AMD64: $path" }
    $reader.BaseStream.Position = $offset + 20
    $optional = $reader.ReadUInt16()
    if ($optional -lt 240 -or $offset + 24 + $optional -gt $reader.BaseStream.Length) {
      throw "Invalid PE32+ optional header size: $path"
    }
    $flags = $reader.ReadUInt16()
    if (!($flags -band 2) -or [bool]($flags -band 0x2000) -ne $Dll.IsPresent -or $reader.ReadUInt16() -ne 0x20b) {
      throw "Unexpected PE32+ image type: $path"
    }
  } finally {
    $reader.Dispose()
  }
  if ($CheckVersion) {
    $info = (Get-Item -LiteralPath $path).VersionInfo
    if ($info.ProductVersion -cne $env:OPENCODE_VERSION -or $info.CompanyName -cne 'Shuvcode') {
      throw "Unexpected Desktop version or company: $path"
    }
  }
}

function Assert-DesktopSignature([string]$path) {
  $signature = Get-AuthenticodeSignature -LiteralPath $path
  if ($signature.Status -cne 'Valid' -or $signature.SignerCertificate.Subject -cne $env:EXPECTED_PUBLISHER -or
      !$signature.TimeStamperCertificate) { throw "Invalid Desktop signature, publisher or timestamp: $path" }
}

function Sign-DesktopFile([string]$path) {
  Invoke-TrustedSigning -Endpoint $env:SIGNING_ENDPOINT -CodeSigningAccountName $env:SIGNING_ACCOUNT `
    -CertificateProfileName $env:SIGNING_PROFILE -Files $path -FileDigest SHA256 `
    -TimestampRfc3161 'http://timestamp.acs.microsoft.com' -TimestampDigest SHA256
  Assert-DesktopSignature $path
}

function Clear-SigningSession {
  az logout
  if ($LASTEXITCODE -ne 0) { throw 'Azure logout failed.' }
  $dir = Join-Path $env:USERPROFILE '.azure'
  if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
  # The smoke process must not inherit the job's OIDC request credentials.
  $env:ACTIONS_ID_TOKEN_REQUEST_TOKEN = $null
  $env:ACTIONS_ID_TOKEN_REQUEST_URL = $null
}

# Opens the real window in an isolated profile against an unreachable server and lets
# `--launch-trace-quit` close it once the first frame is presented (10 s fallback for live content
# plus 2 s). A window-creation deadlock (#598) never presents a frame, so the hard timeout fails it.
function Assert-DesktopLaunch([string]$exe, [int]$timeoutSeconds = 90) {
  $root = Join-Path $env:RUNNER_TEMP ("launch-smoke-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory $root | Out-Null
  $trace = Join-Path $root 'launch.jsonl'
  $start = [Diagnostics.ProcessStartInfo]::new($exe)
  foreach ($arg in @('--server', 'http://127.0.0.1:9', '--launch-trace', $trace, '--launch-trace-quit', '2000')) {
    $start.ArgumentList.Add($arg)
  }
  $start.UseShellExecute = $false
  $start.WorkingDirectory = $root
  $start.Environment['RUNE_DIRS_ROOT'] = $root
  $start.Environment['OPENCODE_RUNE_OTEL'] = '0'
  $process = [Diagnostics.Process]::Start($start)
  try {
    if (!$process.WaitForExit($timeoutSeconds * 1000)) {
      $process.Kill($true)
      throw "Desktop launch did not quit within $timeoutSeconds seconds: $exe"
    }
    if ($process.ExitCode -ne 0) { throw "Desktop launch exited with $($process.ExitCode): $exe" }
  } finally {
    $process.Dispose()
  }
  if (!(Test-Path -LiteralPath $trace)) { throw "Desktop launch wrote no trace: $trace" }
  $run = Get-Content -LiteralPath $trace | Select-Object -Last 1 | ConvertFrom-Json
  if ($run.windows -lt 1 -or $null -eq $run.marks_ns.'frame.first.presented' -or $null -eq $run.marks_ns.'quit.requested') {
    throw "Desktop launch trace has no window, first frame or traced quit: $trace"
  }
  Write-Host "Desktop window presented its first frame at $([math]::Round($run.marks_ns.'frame.first.presented' / 1e6)) ms and quit cleanly ($($run.renderer))."
}

function Assert-DesktopVersion([string]$exe) {
  $reported = (& $exe --version | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or $reported -cne "shuvcode-rune $env:OPENCODE_VERSION (stable)") {
    throw "Wrong Desktop version: $reported"
  }
}
