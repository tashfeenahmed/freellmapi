# Verifies Windows Authenticode signatures on every signed release artifact
# when Windows code signing is enabled in .github/workflows/desktop-release.yml.
#
# Checks:
#   1. FreeLLMAPI-Setup-*.exe (the NSIS installer)
#   2. win-unpacked/FreeLLMAPI.exe (the packaged app executable)
#   3. FreeLLMAPI.exe extracted from FreeLLMAPI-*-win.zip (portable download)
#   4. The installed FreeLLMAPI.exe and Uninstall FreeLLMAPI.exe placed by the
#      NSIS installer during the smoke test (proving the embedded binaries and
#      uninstaller are all validly signed)
#   5. resources/app-update.yml carries publisherName matching the certificate
#      so electron-updater verifies future updates against the same publisher.
#
# Usage: pwsh desktop/scripts/verify-win-signatures.ps1 -Dist desktop/dist-electron -ExpectedPublisher "SignPath Foundation"
param(
  [Parameter(Mandatory = $true)][string]$Dist,
  [Parameter(Mandatory = $true)][string]$ExpectedPublisher
)

$ErrorActionPreference = 'Stop'
$Dist = (Resolve-Path $Dist).Path

function Find-SignTool {
  $cmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }

  $kitsRoot = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
  if (Test-Path $kitsRoot) {
    $found = Get-ChildItem -Path $kitsRoot -Recurse -Filter 'signtool.exe' -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -match '\\x64\\signtool\.exe$' } |
      Sort-Object FullName -Descending |
      Select-Object -First 1
    if ($found) { return $found.FullName }
  }
  throw 'signtool.exe was not found on PATH or under Windows Kits\10\bin'
}

$signtool = Find-SignTool
Write-Host "Using signtool: $signtool"

function Test-PublisherMatch([string]$Subject, [string]$Expected) {
  if ([string]::IsNullOrWhiteSpace($Subject) -or [string]::IsNullOrWhiteSpace($Expected)) {
    return $false
  }
  # Full DN match (e.g. "CN=SignPath Foundation, O=SignPath Foundation, ...")
  if ($Expected -match '(^|,\s*)CN=') {
    return $Subject.Contains($Expected)
  }
  # Common Name match (matches electron-updater's CN fallback)
  return $Subject -match "(^|,\s*)CN=$([regex]::Escape($Expected))(\s*,|$)"
}

function Assert-Signed([string]$FilePath, [string]$Label) {
  if (-not (Test-Path $FilePath)) {
    throw "${Label}: file not found at $FilePath"
  }
  Write-Host "== verifying signature: $Label ($FilePath)"
  & $signtool verify /pa /v $FilePath
  if ($LASTEXITCODE -ne 0) {
    throw "${Label}: signtool verify /pa /v failed with exit code $LASTEXITCODE"
  }

  $sig = Get-AuthenticodeSignature -LiteralPath $FilePath
  if ($sig.Status -ne 'Valid') {
    throw "${Label}: Get-AuthenticodeSignature returned status '$($sig.Status)' ($($sig.StatusMessage))"
  }
  if ($null -eq $sig.TimeStamperCertificate) {
    throw "${Label}: signature has no RFC 3161 timestamp"
  }
  $subject = $sig.SignerCertificate.Subject
  if (-not (Test-PublisherMatch -Subject $subject -Expected $ExpectedPublisher)) {
    throw "${Label}: certificate subject '$subject' does not match expected publisher '$ExpectedPublisher'"
  }
  Write-Host "   OK: Valid, timestamped, Subject='$subject'"
}

# 1. NSIS installer
$setup = Get-ChildItem -Path $Dist -Filter 'FreeLLMAPI-Setup-*.exe' | Select-Object -First 1
if (-not $setup) { throw "No FreeLLMAPI-Setup-*.exe found in $Dist" }
Assert-Signed -FilePath $setup.FullName -Label 'NSIS installer'

# 2. Unpacked app exe
$unpackedExe = Join-Path $Dist 'win-unpacked\FreeLLMAPI.exe'
Assert-Signed -FilePath $unpackedExe -Label 'unpacked app exe'

# 3. Portable zip app exe
$zip = Get-ChildItem -Path $Dist -Filter 'FreeLLMAPI-*-win.zip' | Select-Object -First 1
if (-not $zip) { throw "No FreeLLMAPI-*-win.zip found in $Dist" }
$zipTemp = Join-Path $env:RUNNER_TEMP 'verify-win-zip'
if (Test-Path $zipTemp) { Remove-Item -Recurse -Force $zipTemp }
Expand-Archive -Path $zip.FullName -DestinationPath $zipTemp -Force
try {
  $zipExe = Get-ChildItem -Path $zipTemp -Recurse -Filter 'FreeLLMAPI.exe' | Select-Object -First 1
  if (-not $zipExe) { throw "FreeLLMAPI.exe not found inside $($zip.Name)" }
  Assert-Signed -FilePath $zipExe.FullName -Label "portable zip app exe ($($zip.Name))"
} finally {
  if (Test-Path $zipTemp) { Remove-Item -Recurse -Force $zipTemp }
}

# 4. Installed app exe and NSIS uninstaller (placed by smoke-win-gpu-sandbox.ps1)
$installedExe = Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA 'Programs') -Recurse -Filter 'FreeLLMAPI.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $installedExe) {
  throw 'Installed FreeLLMAPI.exe not found under %LOCALAPPDATA%\Programs (run smoke-win-gpu-sandbox.ps1 first)'
}
$installDir = $installedExe.DirectoryName
Assert-Signed -FilePath $installedExe.FullName -Label 'installed app exe'

$uninstallerExe = Join-Path $installDir 'Uninstall FreeLLMAPI.exe'
Assert-Signed -FilePath $uninstallerExe -Label 'installed NSIS uninstaller'

# 5. app-update.yml carries publisherName so electron-updater enforces signature checks
$appUpdateYml = Join-Path $installDir 'resources\app-update.yml'
if (-not (Test-Path $appUpdateYml)) {
  throw "app-update.yml not found at $appUpdateYml"
}
$updateConfig = Get-Content -Raw -Path $appUpdateYml
if ($updateConfig -notmatch 'publisherName:' -or -not $updateConfig.Contains($ExpectedPublisher)) {
  throw "app-update.yml does not declare publisherName '$ExpectedPublisher':`n$updateConfig"
}
Write-Host "== app-update.yml publisherName verified: $ExpectedPublisher"
