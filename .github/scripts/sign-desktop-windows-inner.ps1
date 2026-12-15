. "$PSScriptRoot/desktop-windows.ps1"
$archive = "$env:RUNNER_TEMP/win-desktop-stage/$stem.tar.zst"
Assert-Checksum $archive

$tar = "$env:SystemRoot\System32\tar.exe"
$required = @('shuvcode-rune.exe', 'shuvcode-rune.dll', 'shuvcode-cli.version', 'notification-icon.png', 'LICENSE', 'THIRD_PARTY_NOTICES.md')
$locale = '^i18n/[a-zA-Z0-9_-]+\.(txt|spans)$'
$entries = @(& $tar -tf $archive)
if ($LASTEXITCODE -ne 0) { throw 'Could not list Desktop payload.' }
# Only exact relative names with forward slashes can reach extraction.
foreach ($name in $entries) {
  if ($name -cnotin $required -and $name -cne 'i18n/' -and $name -cnotmatch $locale) {
    throw "Unexpected Desktop payload entry: $name"
  }
}
if (($entries | Sort-Object -Unique).Count -ne $entries.Count -or !($entries -cmatch $locale)) {
  throw 'Duplicate entries or missing locales in Desktop payload.'
}
foreach ($name in $required) {
  if ($name -cnotin $entries) { throw "Missing Desktop payload entry: $name" }
}
# Reject links and special entries before tar can follow them.
$details = @(& $tar -tvf $archive)
if ($LASTEXITCODE -ne 0 -or $details.Count -ne $entries.Count) {
  throw 'Could not verify Desktop payload entries.'
}
for ($i = 0; $i -lt $entries.Count; $i++) {
  $type = if ($entries[$i] -ceq 'i18n/') { 'd' } else { '-' }
  $escaped = [regex]::Escape($entries[$i])
  # bsdtar can print a hard link with a regular file's mode and a link target suffix.
  if ($details[$i] -cmatch ' link to | -> ' -or $details[$i] -cnotmatch "^${type}\S+\s+.*\s+$escaped$") {
    throw "Expected only regular files and the i18n directory: $($details[$i])"
  }
}
$work = "$env:RUNNER_TEMP/win-desktop-work"
New-Item -ItemType Directory $work | Out-Null
& $tar -xf $archive -C $work
if ($LASTEXITCODE -ne 0) { throw 'Could not extract Desktop payload.' }
$files = @(Get-ChildItem -LiteralPath $work -Recurse -Force | ForEach-Object {
  if ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Reparse point: $_" }
  $name = [IO.Path]::GetRelativePath($work, $_.FullName).Replace('\', '/')
  if ($_.PSIsContainer) {
    if ($name -cne 'i18n') { throw "Unexpected directory: $name" }
  } else {
    $name
  }
})
if (Compare-Object @($entries -cne 'i18n/') $files -CaseSensitive) { throw 'Extracted Desktop files differ from archive.' }
if ((Get-Content -LiteralPath "$work/shuvcode-cli.version" -Raw).Trim() -cne $env:OPENCODE_VERSION) {
  throw 'Wrong Desktop release marker.'
}
$exe = "$work/shuvcode-rune.exe"
$dll = "$work/shuvcode-rune.dll"
Assert-DesktopPE $exe
Assert-DesktopPE $dll -Dll -CheckVersion
Import-Module TrustedSigning -RequiredVersion 0.5.8
Sign-DesktopFile $exe
Sign-DesktopFile $dll
Clear-SigningSession
Assert-DesktopVersion $exe

$out = "$env:RUNNER_TEMP/win-desktop-inner-signed"
New-Item -ItemType Directory $out | Out-Null
$signed = "$out/$stem.tar.zst"
# Normalize mtimes and sort every member explicitly, including the locale files.
foreach ($file in $files) {
  [IO.File]::SetLastWriteTimeUtc((Join-Path $work $file), [DateTime]::UnixEpoch)
}
[Array]::Sort($files, [StringComparer]::Ordinal)
& $tar --format paxr --zstd --options "zstd:compression-level=19,zstd:threads=0" -cf $signed -C $work -- @files
if ($LASTEXITCODE -ne 0) { throw 'Could not pack signed Desktop payload.' }
Write-Checksum $signed
