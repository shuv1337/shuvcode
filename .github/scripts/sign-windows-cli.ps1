$ErrorActionPreference = 'Stop'
$root = Join-Path $env:RUNNER_TEMP 'win-sign'
$expected = @(
  'bun/shuvcode-windows-arm64/bin/shuvcode.exe'
  'bun/shuvcode-windows-x64/bin/shuvcode.exe'
  'bun/shuvcode-windows-x64-baseline/bin/shuvcode.exe'
  'node/shuvcode-node-windows-arm64/bin/shuvcode-node.exe'
  'node/shuvcode-node-windows-x64/bin/shuvcode-node.exe'
)
$actual = @(Get-ChildItem -LiteralPath $root -File -Recurse -Force -Filter '*.exe' | ForEach-Object {
  [IO.Path]::GetRelativePath($root, $_.FullName).Replace('\', '/')
})
if (Compare-Object $expected $actual -CaseSensitive) { throw 'Unexpected or missing Windows executables.' }

# Generate the expected checksums locally so manifest entries never supply paths to open.
function Checksum([string]$path, [string]$name) {
  $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
  "$hash  $name"
}
foreach ($runtime in 'bun', 'node') {
  $manifest = Join-Path $root "$runtime/SHA256SUMS.txt"
  $hashes = foreach ($path in $expected -like "$runtime/*") {
    Checksum (Join-Path $root $path) $path.Split('/', 2)[1]
  }
  if (Compare-Object $hashes @(Get-Content -LiteralPath $manifest) -CaseSensitive) {
    throw "Invalid $runtime checksums."
  }
}
Remove-Item -LiteralPath (Join-Path $root 'bun/SHA256SUMS.txt'), (Join-Path $root 'node/SHA256SUMS.txt')

Install-Module TrustedSigning -Repository PSGallery -Scope CurrentUser -Force
foreach ($path in $expected) {
  $binary = Join-Path $root $path
  Invoke-TrustedSigning -Endpoint $env:SIGNING_ENDPOINT -CodeSigningAccountName $env:SIGNING_ACCOUNT `
    -CertificateProfileName $env:SIGNING_PROFILE -Files $binary -FileDigest SHA256 `
    -TimestampRfc3161 'http://timestamp.acs.microsoft.com' -TimestampDigest SHA256
  $signature = Get-AuthenticodeSignature -LiteralPath $binary
  if ($signature.Status -ne 'Valid') { throw "Invalid signature on ${path}: $($signature.Status)" }
  if ($signature.SignerCertificate.Subject -cne $env:EXPECTED_PUBLISHER) { throw "Wrong publisher on $path" }
  if (!$signature.TimeStamperCertificate) { throw "Missing timestamp on $path" }
}

foreach ($path in $expected -like '*-x64*') {
  $binary = Join-Path $root $path
  $version = & $binary --version
  if ($LASTEXITCODE -ne 0 -or ($version -join "`n" -creplace '^(shuvcode(-node)? )?v?', '') -cne $env:OPENCODE_VERSION) {
    throw "Version smoke failed for $path"
  }
}

$signed = foreach ($path in $expected) { Checksum (Join-Path $root $path) $path }
# Use LF even on Windows for sha256sum on Linux.
Set-Content -LiteralPath (Join-Path $root 'SHA256SUMS.txt') -Value (($signed -join "`n") + "`n") -NoNewline -Encoding utf8NoBOM
