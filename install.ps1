#Requires -Version 5.1
<#
.SYNOPSIS
  Install the latest YetAnotherElectronTerm on Windows.

.DESCRIPTION
  Downloads the latest NSIS installer from GitHub releases, installs it
  silently into the current user's profile, and installs a `yaet` CLI shim
  on the user PATH.

.EXAMPLE
  irm https://raw.githubusercontent.com/invince/YAET/master/install.ps1 | iex
#>

$ErrorActionPreference = 'Stop'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }

$Repo        = 'invince/YAET-RELEASE'
$AppName     = 'YetAnotherElectronTerm'
$BinaryName  = 'YetAnotherElectronTerm.exe'
$InstallDir  = Join-Path $env:LOCALAPPDATA "Programs\$AppName"
$ShimDir     = Join-Path $env:USERPROFILE '.local\bin'

Write-Host "Fetching latest release information from GitHub..." -ForegroundColor Cyan
$release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" `
  -Headers @{ 'User-Agent' = 'YAET-installer'; 'Accept' = 'application/vnd.github+json' }

$asset = $release.assets | Where-Object { $_.name -match 'Setup.*\.exe$' } | Select-Object -First 1
if (-not $asset) {
  throw "No Windows installer found in release $($release.tag_name). Wait for the GitHub build to finish: https://github.com/$Repo/releases"
}

$tmp = Join-Path $env:TEMP $asset.name
Write-Host "Downloading $($asset.name)..." -ForegroundColor Cyan
Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $tmp

Write-Host "Installing to $InstallDir ..." -ForegroundColor Cyan
# NSIS: /S = silent, /D=<dir> must be the LAST argument and unquoted. Passing
# ArgumentList as one raw string keeps PowerShell from quoting the /D path.
$proc = Start-Process -FilePath $tmp -ArgumentList "/S /D=$InstallDir" -Wait -PassThru
if ($proc.ExitCode -ne 0) {
  throw "Installer exited with code $($proc.ExitCode)."
}
Remove-Item $tmp -ErrorAction SilentlyContinue

$exe = Join-Path $InstallDir $BinaryName
if (-not (Test-Path $exe)) {
  $candidates = @(
    $exe,
    (Join-Path $env:LOCALAPPDATA "Programs\$AppName\$BinaryName"),
    (Join-Path $env:ProgramFiles "$AppName\$BinaryName"),
    (Join-Path ${env:ProgramFiles(x86)} "$AppName\$BinaryName")
  )
  $exe = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
}
if (-not $exe) {
  throw "Installed binary not found. Check the installer output, then launch $AppName from the Start Menu."
}

# Headless CLI shim: forwards `yaet ...` to the installed GUI binary, which
# re-execs itself as Node for --mcp (see back/src/host/electron/electronMain.js).
New-Item -ItemType Directory -Force -Path $ShimDir | Out-Null
$shim = Join-Path $ShimDir 'yaet.cmd'
$shimContent = @"
@echo off
"$exe" %*
"@
Set-Content -Path $shim -Value $shimContent -Encoding ASCII

# Persist the shim directory on the *user* PATH (no admin required).
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not $userPath) { $userPath = '' }
$onPath = ($userPath -split ';') | Where-Object { $_ -and ($_.TrimEnd('\') -ieq $ShimDir.TrimEnd('\')) }
if (-not $onPath) {
  $newPath = ($userPath.TrimEnd(';'))
  if ($newPath) { $newPath += ';' }
  $newPath += $ShimDir
  [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
  Write-Host "Added $ShimDir to the user PATH (open a new terminal to use 'yaet')." -ForegroundColor Yellow
}
$env:Path = "$env:Path;$ShimDir"

Write-Host "Installation complete!" -ForegroundColor Green
Write-Host "Launch:  $exe"
Write-Host "CLI:     $shim  (e.g. yaet --mcp)"
Write-Host ""
Write-Host "Note: the installer is unsigned, so SmartScreen may warn on first run." -ForegroundColor Yellow
