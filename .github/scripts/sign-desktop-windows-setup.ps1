. "$PSScriptRoot/desktop-windows.ps1"
$setup = "$env:RUNNER_TEMP/win-setup-unsigned/$stem-setup.exe"
Assert-Checksum $setup
if ((Get-Item -LiteralPath $setup).Length -lt 10MB) { throw 'Windows setup is smaller than 10 MiB.' }
Assert-DesktopPE $setup -CheckVersion
Import-Module TrustedSigning -RequiredVersion 0.5.8
Sign-DesktopFile $setup
$out = "$env:RUNNER_TEMP/win-signed"
New-Item -ItemType Directory $out | Out-Null
$finalSetup = "$out/shuvcode-desktop-$env:OPENCODE_VERSION-windows-x64-setup.exe"
Copy-Item -LiteralPath $setup -Destination $finalSetup
Write-Checksum $finalSetup
Clear-SigningSession

$smoke = Join-Path $env:RUNNER_TEMP 'smoke-install'
# Piping the GUI executable makes PowerShell wait for setup to exit.
& $finalSetup --silent --dir $smoke --log "$env:RUNNER_TEMP\smoke-setup.log" | Out-Host
if ($LASTEXITCODE -ne 0) { throw "Windows smoke install exited with $LASTEXITCODE" }
$receipt = Get-Content -LiteralPath "$smoke/install.json" -Raw | ConvertFrom-Json
if ($receipt.app -cne 'shuvcode' -or $receipt.artifact -cne 'desktop' -or $receipt.channel -cne 'stable' -or
    $receipt.method -cne 'direct' -or $receipt.root -ine $smoke) { throw 'Invalid Desktop install receipt.' }
if ((Get-Content -LiteralPath "$smoke/shuvcode-cli.version" -Raw).Trim() -cne $env:OPENCODE_VERSION) {
  throw 'Wrong installed Desktop release marker.'
}
Assert-DesktopSignature "$smoke/shuvcode-rune.exe"
Assert-DesktopSignature "$smoke/shuvcode-rune.dll"
Assert-DesktopVersion "$smoke/shuvcode-rune.exe"
Assert-DesktopLaunch "$smoke/shuvcode-rune.exe"
