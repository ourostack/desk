# Runs one command as a freshly created, non-administrator local user and exits with its exit code.
# Usage: run-as-standard-user.ps1 -WorkDir <dir> -Command '<cmd.exe command line>'
# GitHub's Windows runners run as an administrator, so this is how the Desk suite is run as a user without elevation.
param(
  [Parameter(Mandatory = $true)][string]$WorkDir,
  [Parameter(Mandatory = $true)][string]$Command,
  [string]$LogDir = (Join-Path $env:RUNNER_TEMP 'standard-user-logs'),
  # The runner's D: drive is a separate, faster disk than the system drive: five git-heavy test files took about a third less time there (2026-11-13). Fall back to C: where there is no D: or D: is not NTFS (Desk's native Windows archive guard requires NTFS).
  [string]$TempDir = ''
)
$ErrorActionPreference = 'Stop'
function Get-DriveFormat([string]$Letter) {
  try {
    $drive = [IO.DriveInfo]::new($Letter)
    if ($drive.IsReady) { return $drive.DriveFormat }
    return 'not-ready'
  } catch {
    return 'unavailable'
  }
}
$cFormat = Get-DriveFormat 'C'
$dFormat = Get-DriveFormat 'D'
if ([string]::IsNullOrWhiteSpace($TempDir)) {
  $TempDir = if ((Test-Path 'D:\') -and ($dFormat -ceq 'NTFS')) { 'D:\deskstd-tmp' } else { 'C:\deskstd-tmp' }
}
Write-Host "standard-user temp dir: $TempDir (C:=$cFormat, D:=$dFormat)"
$userName = 'deskstd'
# Throwaway account on an ephemeral runner; the password never leaves this job.
$plain = 'Ds!' + [guid]::NewGuid().ToString('N')
Write-Host "::add-mask::$plain"
$secure = ConvertTo-SecureString $plain -AsPlainText -Force
if (-not (Get-LocalUser -Name $userName -ErrorAction SilentlyContinue)) {
  New-LocalUser -Name $userName -Password $secure -PasswordNeverExpires -AccountNeverExpires | Out-Null
} else {
  Set-LocalUser -Name $userName -Password $secure
}
if (Get-LocalGroupMember -Group 'Administrators' -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "*\$userName" }) {
  throw "$userName must not be an administrator"
}
$workspace = (Resolve-Path $WorkDir).Path
$tmp = $TempDir
New-Item -ItemType Directory -Force -Path $tmp, $LogDir | Out-Null
foreach ($dir in @($workspace, $tmp, $LogDir)) {
  icacls $dir /grant "${userName}:(OI)(CI)M" /T /C /Q | Out-Null
}
# This script assumes an ephemeral runner: handing the checkout to the new user and trusting every directory in
# Git ('safe.directory *') are acceptable only because the runner is discarded after the job.
# A person owns their own checkout. Without this Git refuses the repository as 'dubious ownership' for the new user.
icacls $workspace /setowner $userName /T /C /Q | Out-Null
git config --system --add safe.directory '*'

$nodeDir = Split-Path (Get-Command node).Source
$gitDir = Split-Path (Get-Command git).Source
# The same machine-wide PATH a person gets (PowerShell 7, Git, Python and so on), plus the runner's Node and Git.
$machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
$wrapper = Join-Path $LogDir 'run.cmd'
@"
@echo off
set "PATH=$nodeDir;$gitDir;$machinePath"
set "TEMP=$tmp"
set "TMP=$tmp"
set "CI=true"
cd /d "$WorkDir"
echo whoami: & whoami
echo token elevation and integrity level: & whoami /groups | findstr /i "Mandatory Administrators"
$Command
exit /b %ERRORLEVEL%
"@ | Set-Content -Encoding ASCII $wrapper
icacls $wrapper /grant "${userName}:(R)" /Q | Out-Null

$cred = New-Object System.Management.Automation.PSCredential("$env:COMPUTERNAME\$userName", $secure)
$out = Join-Path $LogDir 'stdout.log'
$err = Join-Path $LogDir 'stderr.log'
$exitCode = 1
$p = $null
$printed = 0L
$printedErr = $false
function Show-NewOutput([bool]$final) {
  if (-not (Test-Path $out)) { return }
  $stream = [IO.File]::Open($out, 'Open', 'Read', 'ReadWrite')
  try {
    $stream.Seek($printed, 'Begin') | Out-Null
    $bytes = New-Object byte[] ($stream.Length - $printed)
    $count = $stream.Read($bytes, 0, $bytes.Length)
    if ($count -eq 0) { return }
    $end = $count
    if (-not $final) { $end = [Array]::LastIndexOf($bytes, [byte]10, [Math]::Max($count - 1, 0)) + 1 }
    if ($end -gt 0) { Write-Host -NoNewline ([Text.Encoding]::UTF8.GetString($bytes, 0, $end)); $script:printed += $end }
  } finally { $stream.Dispose() }
}
try {
$p = Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" -ArgumentList '/d', '/c', "`"$wrapper`"" `
  -Credential $cred -WorkingDirectory $WorkDir -LoadUserProfile -PassThru `
  -RedirectStandardOutput $out -RedirectStandardError $err
# Keeps the exit code readable after the wait.
$null = $p.Handle
# The job log shows the run as it happens, so a job that is cancelled or stuck still shows the file it was on. Only whole lines are printed while it runs.
while (-not $p.WaitForExit(500)) { Show-NewOutput $false }
Show-NewOutput $true
Get-Content $err | ForEach-Object { Write-Host "[stderr] $_" }
$printedErr = $true
$exitCode = $p.ExitCode
} finally {
  # Stop the standard-user process tree before exiting so a cancelled shard leaves no orphaned cmd, node, or conhost processes racing with artifact upload.
  $ErrorActionPreference = 'Continue'
  if ($null -ne $p) {
    try {
      if (-not $p.HasExited) {
        & taskkill /PID $p.Id /T /F 2>$null | Out-Null
        $p.WaitForExit(5000) | Out-Null
      }
    } catch {}
    try { Show-NewOutput $true } catch {}
  }
  if (-not $printedErr -and (Test-Path $err)) {
    try { Get-Content $err | ForEach-Object { Write-Host "[stderr] $_" } } catch {}
  }
  try { & taskkill /FI "USERNAME eq $env:COMPUTERNAME\$userName" /F 2>$null | Out-Null } catch {}
  Remove-LocalUser -Name $userName -ErrorAction SilentlyContinue
}
exit $exitCode
