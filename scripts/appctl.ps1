[CmdletBinding()]
param([Parameter(ValueFromRemainingArguments=$true)][string[]]$CommandArgs)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$script:ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$controllerPathProperty = $MyInvocation.MyCommand.PSObject.Properties["Path"]
$script:ControllerPath = if ($controllerPathProperty) { [string]$controllerPathProperty.Value } else { "" }

function Get-InstallContext {
    $scriptDir = $script:ScriptRoot
    $appRoot = Split-Path -Parent $scriptDir
    $prefix = if ($env:IMAGE_PROMPT_LIBRARY_PREFIX) {
        [IO.Path]::GetFullPath($env:IMAGE_PROMPT_LIBRARY_PREFIX)
    } else {
        [IO.Path]::GetFullPath((Join-Path $appRoot "..\..\.."))
    }
    [pscustomobject]@{
        Prefix = $prefix
        AppRoot = [IO.Path]::GetFullPath($appRoot)
        AppDir = Join-Path $prefix "app"
        EnvFile = Join-Path $prefix ".env"
        RunDir = Join-Path $prefix "run"
        LogDir = Join-Path $prefix "logs"
        BinDir = Join-Path $prefix "bin"
    }
}

function Read-AppEnvironment {
    param($Context)
    $values = @{}
    if (Test-Path -LiteralPath $Context.EnvFile -PathType Leaf) {
        foreach ($line in Get-Content -LiteralPath $Context.EnvFile -Encoding UTF8) {
            if (-not $line -or $line.TrimStart().StartsWith("#") -or -not $line.Contains("=")) { continue }
            $parts = $line.Split(@("="), 2, [StringSplitOptions]::None)
            if ($parts[0] -in @("IMAGE_PROMPT_LIBRARY_PATH", "IMAGE_PROMPT_LIBRARY_AUTH_PATH", "IMAGE_PROMPT_LIBRARY_CONFIG_PATH", "IMAGE_PROMPT_LIBRARY_ALLOWED_HOSTS", "BACKEND_HOST", "BACKEND_PORT", "BACKUP_DIR")) {
                $values[$parts[0]] = $parts[1]
            }
        }
    }
    $libraryPath = if ($env:IMAGE_PROMPT_LIBRARY_PATH) { $env:IMAGE_PROMPT_LIBRARY_PATH } elseif ($values["IMAGE_PROMPT_LIBRARY_PATH"]) { $values["IMAGE_PROMPT_LIBRARY_PATH"] } else { Join-Path $env:USERPROFILE "ImagePromptLibrary" }
    $authPath = if ($env:IMAGE_PROMPT_LIBRARY_AUTH_PATH) { $env:IMAGE_PROMPT_LIBRARY_AUTH_PATH } elseif ($values["IMAGE_PROMPT_LIBRARY_AUTH_PATH"]) { $values["IMAGE_PROMPT_LIBRARY_AUTH_PATH"] } else { $null }
    $configPath = if ($env:IMAGE_PROMPT_LIBRARY_CONFIG_PATH) { $env:IMAGE_PROMPT_LIBRARY_CONFIG_PATH } elseif ($values["IMAGE_PROMPT_LIBRARY_CONFIG_PATH"]) { $values["IMAGE_PROMPT_LIBRARY_CONFIG_PATH"] } else { $null }
    $allowedHosts = if ($env:IMAGE_PROMPT_LIBRARY_ALLOWED_HOSTS) { $env:IMAGE_PROMPT_LIBRARY_ALLOWED_HOSTS } elseif ($values["IMAGE_PROMPT_LIBRARY_ALLOWED_HOSTS"]) { $values["IMAGE_PROMPT_LIBRARY_ALLOWED_HOSTS"] } else { $null }
    $hostName = if ($env:BACKEND_HOST) { $env:BACKEND_HOST } elseif ($values["BACKEND_HOST"]) { $values["BACKEND_HOST"] } else { "127.0.0.1" }
    $portText = if ($env:BACKEND_PORT) { $env:BACKEND_PORT } elseif ($values["BACKEND_PORT"]) { $values["BACKEND_PORT"] } else { "8000" }
    $backupDir = if ($env:BACKUP_DIR) { $env:BACKUP_DIR } elseif ($values["BACKUP_DIR"]) { $values["BACKUP_DIR"] } else { "$($Context.Prefix).backups" }
    [pscustomobject]@{ LibraryPath = $libraryPath; AuthPath = $authPath; ConfigPath = $configPath; AllowedHosts = $allowedHosts; Host = $hostName; Port = [int]$portText; BackupDir = $backupDir }
}

function Get-CurrentVersion {
    param($Context)
    $pointer = Join-Path $Context.AppDir "current-version"
    if (-not (Test-Path -LiteralPath $pointer -PathType Leaf)) { throw "No installed version is selected." }
    $version = (Get-Content -LiteralPath $pointer -Raw).Trim()
    if (-not $version -or $version -eq "." -or $version -eq ".." -or $version -match '[\\/]') { throw "The current version pointer is invalid." }
    $versionsRoot = [IO.Path]::GetFullPath((Join-Path $Context.AppDir "versions"))
    $root = [IO.Path]::GetFullPath((Join-Path $versionsRoot $version))
    if (-not $root.StartsWith($versionsRoot + "\", [StringComparison]::OrdinalIgnoreCase)) { throw "The current version pointer is invalid." }
    if (-not (Test-Path -LiteralPath $root -PathType Container)) { throw "The current version directory is missing: $root" }
    [pscustomobject]@{ Version = $version; Root = $root; Python = Join-Path $root ".venv\Scripts\python.exe" }
}

function Get-ValidatedInstalledVersion {
    param($Context, [string]$Version, [string]$Label = "Selected")
    if (-not $Version -or $Version -in @(".", "..") -or $Version -match '[\\/]') {
        throw "$Label version pointer is invalid."
    }
    $versionsRoot = [IO.Path]::GetFullPath((Join-Path $Context.AppDir "versions"))
    $root = [IO.Path]::GetFullPath((Join-Path $versionsRoot $Version))
    if (-not $root.StartsWith($versionsRoot + "\", [StringComparison]::OrdinalIgnoreCase)) {
        throw "$Label version pointer is invalid."
    }
    if (-not (Test-Path -LiteralPath $root -PathType Container)) { throw "$Label version directory is missing: $root" }
    foreach ($relative in @(
        "VERSION",
        "pyproject.toml",
        "backend\main.py",
        "frontend\dist\index.html",
        "scripts\appctl.ps1",
        "scripts\install.ps1",
        "scripts\install-sample-data.ps1",
        "scripts\setup-runtime.ps1"
    )) {
        if (-not (Test-Path -LiteralPath (Join-Path $root $relative) -PathType Leaf)) {
            throw "$Label version target is missing expected payload $relative."
        }
    }
    if ((Get-Content -LiteralPath (Join-Path $root "VERSION") -Raw).Trim() -ne $Version) {
        throw "$Label version target VERSION does not match its pointer."
    }
    $python = Join-Path $root ".venv\Scripts\python.exe"
    if (-not (Test-Path -LiteralPath $python -PathType Leaf)) {
        throw "$Label version target is missing version-local Python."
    }
    return [pscustomobject]@{ Version = $Version; Root = $root; Python = $python }
}

function Read-ServerRecord {
    param($Context)
    $path = Join-Path $Context.RunDir "server.json"
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
    try {
        # Legacy records are UTF-8 without a BOM. Windows PowerShell defaults to the local code page.
        $record = [IO.File]::ReadAllText($path, [Text.UTF8Encoding]::new($false, $true)) | ConvertFrom-Json
        if (-not $record -or $record -is [Array]) { throw "invalid structure" }
        foreach ($name in @("pid", "process_start_time_utc", "process_start_time_utc_ticks", "process_executable_path", "version", "app_root", "host", "port", "stdout_log", "stderr_log", "created_at")) {
            if (-not $record.PSObject.Properties[$name]) { throw "missing field" }
        }
        if (-not (Test-JsonInteger -Value $record.pid -Minimum 1 -Maximum ([int]::MaxValue))) { throw "invalid pid" }
        if (-not (Test-JsonInteger -Value $record.process_start_time_utc_ticks -Minimum 1 -Maximum ([long]::MaxValue))) { throw "invalid ticks" }
        if (-not (Test-JsonInteger -Value $record.port -Minimum 1 -Maximum 65535)) { throw "invalid port" }
        foreach ($name in @("process_start_time_utc", "process_executable_path", "version", "app_root", "host", "stdout_log", "stderr_log", "created_at")) {
            if ($record.$name -isnot [string] -or -not $record.$name.Trim()) { throw "invalid string field" }
        }
        if (-not (Test-UtcTimestamp -Value $record.process_start_time_utc)) { throw "invalid process timestamp" }
        if (-not (Test-UtcTimestamp -Value $record.created_at)) { throw "invalid creation timestamp" }
        $startTime = [DateTime]::ParseExact($record.process_start_time_utc, "o", [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind)
        if ($startTime.Ticks -ne [long]$record.process_start_time_utc_ticks) { throw "inconsistent process timestamp" }
        if (-not (Test-BindHost -HostName $record.host)) { throw "invalid host" }
        return $record
    } catch {
        throw "The runtime record is malformed and was retained: $path"
    }
}

function Test-JsonInteger {
    param($Value, [long]$Minimum, [long]$Maximum)
    if ($Value -isnot [int] -and $Value -isnot [long]) { return $false }
    return [long]$Value -ge $Minimum -and [long]$Value -le $Maximum
}

function Test-UtcTimestamp {
    param($Value)
    if ($Value -isnot [string] -or -not $Value) { return $false }
    $parsed = [DateTime]::MinValue
    return [DateTime]::TryParseExact($Value, "o", [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind, [ref]$parsed) -and $parsed.Kind -eq [DateTimeKind]::Utc
}

function Test-BindHost {
    param([string]$HostName)
    if (-not $HostName -or $HostName.Length -gt 253 -or $HostName.StartsWith("[") -or $HostName.EndsWith("]")) { return $false }
    $address = $null
    if ([Net.IPAddress]::TryParse($HostName, [ref]$address)) { return $true }
    if ($HostName -notmatch '^[A-Za-z0-9.-]+$') { return $false }
    $dnsName = $HostName.TrimEnd('.')
    if (-not $dnsName) { return $false }
    foreach ($label in $dnsName.Split('.')) {
        if ($label.Length -lt 1 -or $label.Length -gt 63 -or $label -notmatch '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$') { return $false }
    }
    return $true
}

function Get-ProbeHost {
    param([string]$HostName)
    if ($HostName -in @("0.0.0.0", "::")) { return "127.0.0.1" }
    return $HostName
}

function Get-AppUrl {
    param([string]$HostName, [int]$Port)
    if (-not (Test-BindHost -HostName $HostName) -or $Port -lt 1 -or $Port -gt 65535) { throw "The app endpoint is invalid." }
    $HostName = Get-ProbeHost -HostName $HostName
    $urlHost = if ($HostName.Contains(":")) { "[" + $HostName.Replace("%", "%25") + "]" } else { $HostName }
    return "http://{0}:{1}/" -f $urlHost, $Port
}

function Get-StartFailureLogMessage {
    param($Context)
    return "Logs: stdout=$(Join-Path $Context.LogDir 'app.out.log'); stderr=$(Join-Path $Context.LogDir 'app.err.log'); previous stdout=$(Join-Path $Context.LogDir 'app.previous.out.log'); previous stderr=$(Join-Path $Context.LogDir 'app.previous.err.log')."
}

function Write-ServerRecordFileAtomically {
    param([string]$Path, $Record)
    $directory = Split-Path -Parent $Path
    $temporaryPath = Join-Path $directory ((Split-Path -Leaf $Path) + ".{0}.tmp" -f [Guid]::NewGuid().ToString("N"))
    try {
        # Older controllers use Get-Content after rollback and need the UTF-8 BOM.
        $encoding = New-Object Text.UTF8Encoding($true)
        [IO.File]::WriteAllText($temporaryPath, ($Record | ConvertTo-Json), $encoding)
        [IO.File]::Move($temporaryPath, $Path)
    } finally {
        if ([IO.File]::Exists($temporaryPath)) { [IO.File]::Delete($temporaryPath) }
    }
}

function Write-ServerRecordAtomically {
    param($Context, $Record)
    Write-ServerRecordFileAtomically -Path (Join-Path $Context.RunDir "server.json") -Record $Record
}

function Write-RecoveryServerRecord {
    param($Context, $Record)
    $path = Join-Path $Context.RunDir ("server.recovery.{0}.json" -f [Guid]::NewGuid().ToString("N"))
    Write-ServerRecordFileAtomically -Path $path -Record $Record
    return $path
}

function Test-ServerRecordMatches {
    param($Expected, $Actual)
    return [long]$Expected.pid -eq [long]$Actual.pid -and
        [long]$Expected.process_start_time_utc_ticks -eq [long]$Actual.process_start_time_utc_ticks -and
        [string]::Equals([string]$Expected.process_executable_path, [string]$Actual.process_executable_path, [StringComparison]::OrdinalIgnoreCase) -and
        [string]::Equals([string]$Expected.created_at, [string]$Actual.created_at, [StringComparison]::Ordinal)
}

function Test-ServerRecordMatchesVersion {
    param($Record, $Version)
    try {
        $recordRoot = [IO.Path]::GetFullPath([string]$Record.app_root).TrimEnd('\')
        $versionRoot = [IO.Path]::GetFullPath([string]$Version.Root).TrimEnd('\')
        $recordPython = [IO.Path]::GetFullPath([string]$Record.process_executable_path)
        $versionPython = [IO.Path]::GetFullPath([string]$Version.Python)
    } catch {
        return $false
    }
    return [string]::Equals([string]$Record.version, [string]$Version.Version, [StringComparison]::Ordinal) -and
        [string]::Equals($recordRoot, $versionRoot, [StringComparison]::OrdinalIgnoreCase) -and
        [string]::Equals($recordPython, $versionPython, [StringComparison]::OrdinalIgnoreCase)
}

function Remove-ServerRecordIfMatches {
    param($Context, $ExpectedRecord)
    try { $actualRecord = Read-ServerRecord $Context }
    catch { return $false }
    if (-not $actualRecord -or -not (Test-ServerRecordMatches -Expected $ExpectedRecord -Actual $actualRecord)) { return $false }
    Remove-Item -LiteralPath (Join-Path $Context.RunDir "server.json") -Force
    return $true
}

function Get-NormalizedTransactionPath {
    param([string]$Path)
    $full = [IO.Path]::GetFullPath($Path)
    if ($full.StartsWith('\\?\UNC\', [StringComparison]::OrdinalIgnoreCase)) {
        $full = '\\' + $full.Substring(8)
    } elseif ($full.StartsWith('\\?\', [StringComparison]::OrdinalIgnoreCase)) {
        $full = $full.Substring(4)
    }
    return [IO.Path]::GetFullPath($full).TrimEnd('\')
}

if (-not ('ImagePromptLibrary.NativePaths' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace ImagePromptLibrary {
    public static class NativePaths {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint length, uint flags);

        public static string GetFinalPath(string path) {
            using (SafeFileHandle handle = CreateFile(path, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
                if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
                StringBuilder buffer = new StringBuilder(32768);
                uint length = GetFinalPathNameByHandle(handle, buffer, (uint)buffer.Capacity, 0);
                if (length == 0 || length >= buffer.Capacity) throw new Win32Exception(Marshal.GetLastWin32Error());
                return buffer.ToString();
            }
        }
    }
}
'@
}

function Get-PhysicalPathIdentity {
    param([string]$Path)
    $normalized = Get-NormalizedTransactionPath -Path $Path
    $suffix = New-Object Collections.Generic.List[string]
    $cursor = $normalized
    while (-not [IO.Directory]::Exists($cursor) -and -not [IO.File]::Exists($cursor)) {
        $leaf = [IO.Path]::GetFileName($cursor)
        if (-not $leaf) { throw "No existing ancestor could be resolved for path: $Path" }
        $suffix.Insert(0, $leaf)
        $cursor = [IO.Path]::GetDirectoryName($cursor)
    }
    $physical = Get-NormalizedTransactionPath -Path ([ImagePromptLibrary.NativePaths]::GetFinalPath($cursor))
    foreach ($component in $suffix) { $physical = Join-Path $physical $component }
    return (Get-NormalizedTransactionPath -Path $physical)
}

function Get-UninstallUserProfilePhysicalIdentity {
    $profile = Get-NormalizedTransactionPath -Path $env:USERPROFILE
    $parent = Get-PhysicalPathIdentity -Path ([IO.Path]::GetDirectoryName($profile))
    return (Get-NormalizedTransactionPath -Path (Join-Path $parent ([IO.Path]::GetFileName($profile))))
}

function Get-PrefixTransactionName {
    param($Context)
    $bytes = [Text.Encoding]::UTF8.GetBytes((Get-PhysicalPathIdentity -Path $Context.Prefix).ToUpperInvariant())
    $sha256 = [Security.Cryptography.SHA256]::Create()
    try {
        $name = "ImagePromptLibrary.Transaction." + (($sha256.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') }) -join '')
    } finally {
        $sha256.Dispose()
    }
    return $name
}

function Enter-PrefixTransactionLock {
    param($Context)
    $name = Get-PrefixTransactionName -Context $Context
    $mutex = New-Object Threading.Mutex($false, $name)
    try {
        if (-not $mutex.WaitOne([TimeSpan]::FromMinutes(2))) {
            throw "Another Image Prompt Library transaction is already running for this prefix."
        }
    } catch [Threading.AbandonedMutexException] {
    } catch {
        $mutex.Dispose()
        throw
    }
    try {
        $marker = Join-Path $Context.Prefix 'app\update.active'
        if ((Test-Path -LiteralPath $marker) -and (
            -not $env:IMAGE_PROMPT_LIBRARY_UPDATE_OWNER -or
            [IO.File]::ReadAllText($marker) -cne $env:IMAGE_PROMPT_LIBRARY_UPDATE_OWNER
        )) { throw "Settings update in progress or interrupted. Check app/update.json before retrying." }
    } catch {
        $mutex.ReleaseMutex()
        $mutex.Dispose()
        throw
    }
    return $mutex
}

function Exit-PrefixTransactionLock {
    param([Threading.Mutex]$Mutex)
    if ($Mutex) {
        try { $Mutex.ReleaseMutex() } finally { $Mutex.Dispose() }
    }
}

function Get-RecordedProcess {
    param($Record)
    if (-not $Record -or -not $Record.PSObject.Properties["pid"]) { return $null }
    try { return Get-Process -Id ([int]$Record.pid) -ErrorAction SilentlyContinue }
    catch { return $null }
}

function Get-OwnedProcess {
    param($Record)
    if (-not $Record -or -not $Record.PSObject.Properties["pid"] -or -not $Record.PSObject.Properties["process_start_time_utc_ticks"] -or -not $Record.PSObject.Properties["process_executable_path"]) { return $null }
    $process = Get-RecordedProcess $Record
    if (-not $process) { return $null }
    try { $lease = New-ProcessLease -Process $process }
    catch {
        $process.Dispose()
        return $null
    }
    if (-not (Test-ProcessIdentity -Process $lease.Process -Record $Record)) {
        Close-ProcessLease -Lease $lease
        return $null
    }
    return $lease
}

function Get-OwnedRuntimeState {
    param($Context, $Version)
    $record = Read-ServerRecord -Context $Context
    if (-not $record) {
        return [pscustomobject]@{ running = $false; host = $null; port = $null }
    }
    $lease = Get-OwnedProcess $record
    if (-not $lease) {
        $recordedProcess = Get-RecordedProcess $record
        if ($recordedProcess) {
            $recordedProcess.Dispose()
            throw "The recorded PID belongs to a different process; refusing lifecycle changes."
        }
        return [pscustomobject]@{ running = $false; host = $null; port = $null }
    }
    try {
        if (-not (Test-ServerRecordMatchesVersion -Record $record -Version $Version)) {
            throw "The owned runtime record does not match the selected version, app root, and executable."
        }
        return [pscustomobject]@{ running = $true; host = [string]$record.host; port = [int]$record.port }
    } finally {
        Close-ProcessLease -Lease $lease
    }
}

function New-ProcessLease {
    param($Process)
    $safeHandle = $null
    $referenceAdded = $false
    try {
        $safeHandle = $Process.SafeHandle
        $safeHandle.DangerousAddRef([ref]$referenceAdded)
        if (-not $referenceAdded) { throw "The process handle could not be retained." }
        return [pscustomobject]@{ Process = $Process; SafeHandle = $safeHandle; ReferenceAdded = $true }
    } catch {
        if ($referenceAdded -and $safeHandle) { $safeHandle.DangerousRelease() }
        throw
    }
}

function Close-ProcessLease {
    param($Lease)
    if (-not $Lease) { return }
    try {
        if ($Lease.ReferenceAdded) {
            $Lease.SafeHandle.DangerousRelease()
            $Lease.ReferenceAdded = $false
        }
    } finally {
        $Lease.Process.Dispose()
    }
}

function Test-ProcessIdentity {
    param($Process, $Record)
    try {
        $Process.Refresh()
        if ($Process.HasExited) { return $false }
        $ticks = $Process.StartTime.ToUniversalTime().Ticks
        $path = $Process.Path
    } catch { return $false }
    return $ticks -eq [long]$Record.process_start_time_utc_ticks -and [string]::Equals($path, [string]$Record.process_executable_path, [StringComparison]::OrdinalIgnoreCase)
}

function Test-ProcessExited {
    param($Process)
    try {
        $Process.Refresh()
        return $Process.HasExited
    } catch [InvalidOperationException] {
        return $true
    } catch {
        return $false
    }
}

function Stop-VerifiedProcess {
    param($Lease)
    if (Test-ProcessExited -Process $Lease.Process) { return $true }
    try { $Lease.Process.Kill() }
    catch {
        if (Test-ProcessExited -Process $Lease.Process) { return $true }
        return $false
    }
    try { $Lease.Process.WaitForExit(10000) | Out-Null } catch {}
    return Test-ProcessExited -Process $Lease.Process
}

function Wait-ForExactProcessExit {
    param($Lease)
    while (-not (Test-ProcessExited -Process $Lease.Process)) {
        try { $Lease.Process.WaitForExit(1000) | Out-Null }
        catch { Start-Sleep -Milliseconds 100 }
    }
}

function Test-AppHealth {
    param([string]$HostName, [int]$Port, [string]$ExpectedVersion)
    try {
        $healthUri = (Get-AppUrl -HostName $HostName -Port $Port) + "api/health"
        $health = Invoke-RestMethod -Uri $healthUri -TimeoutSec 2
        return $health.ok -eq $true -and [string]$health.version -eq $ExpectedVersion
    } catch {
        return $false
    }
}

function Test-PortInUse {
    param([string]$HostName, [int]$Port)
    $probeHost = Get-ProbeHost -HostName $HostName
    $client = New-Object Net.Sockets.TcpClient
    try {
        $result = $client.BeginConnect($probeHost, $Port, $null, $null)
        if (-not $result.AsyncWaitHandle.WaitOne(500)) { return $false }
        $client.EndConnect($result)
        return $client.Connected
    } catch { return $false }
    finally { $client.Close() }
}

function Get-StartedProcessIdentity {
    param($Process, [string]$ExpectedPath, [int]$TimeoutMilliseconds = 2000)
    $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMilliseconds)
    do {
        $startTime = $null
        $actualPath = $null
        try {
            $Process.Refresh()
            $startTime = $Process.StartTime.ToUniversalTime()
            $actualPath = $Process.Path
        } catch {}
        if ($startTime -and $actualPath) {
            if (-not [string]::Equals($actualPath, $ExpectedPath, [StringComparison]::OrdinalIgnoreCase)) {
                throw "The launched app executable did not match the selected version. Expected $ExpectedPath, got $actualPath."
            }
            return [pscustomobject]@{ StartTime = $startTime; Path = $actualPath }
        }
        try { if ($Process.HasExited) { break } } catch { break }
        Start-Sleep -Milliseconds 25
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "The app process identity could not be read. See logs for details."
}

function Get-ServerRuntimeData {
    param($Context, $Version = $null)
    try { $record = Read-ServerRecord $Context }
    catch { return [pscustomobject]@{ State = "stale runtime record"; Record = $null } }
    if (-not $record) { return [pscustomobject]@{ State = "stopped"; Record = $null } }

    $lease = Get-OwnedProcess $record
    if (-not $lease) { return [pscustomobject]@{ State = "stale runtime record"; Record = $record } }
    try {
        if ($Version -and -not (Test-ServerRecordMatchesVersion -Record $record -Version $Version)) {
            return [pscustomobject]@{ State = "stale runtime record"; Record = $record }
        }
        $expectedVersion = if ($Version) { $Version.Version } else { $record.version }
        if (Test-AppHealth -HostName $record.host -Port $record.port -ExpectedVersion $expectedVersion) {
            return [pscustomobject]@{ State = "running"; Record = $record }
        }
        return [pscustomobject]@{ State = "unhealthy"; Record = $record }
    } finally {
        Close-ProcessLease -Lease $lease
    }
}

function Get-AppStatusData {
    param($Context, $Environment, $Version, [switch]$CheckDatabaseIntegrity)
    $runtime = Get-ServerRuntimeData $Context $Version
    $statusScript = @'
import json, sqlite3, sys
from pathlib import Path

library = Path(sys.argv[1])
check_integrity = sys.argv[2] == "1"
payload = {"items": None, "database": "missing", "generation": "unavailable"}
try:
    db = library / "db.sqlite"
    if db.exists():
        # Older SQLite builds skip CHECK constraints on mode=ro connections.
        mode = "rw" if check_integrity else "ro"
        with sqlite3.connect(db.absolute().as_uri() + "?mode=" + mode, uri=True) as conn:
            conn.execute("PRAGMA query_only = ON")
            if check_integrity and conn.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                payload["database"] = "error"
            else:
                payload["items"] = conn.execute("SELECT COUNT(*) FROM items").fetchone()[0]
                payload["database"] = "ok"
except Exception:
    payload["database"] = "error" if check_integrity else "unavailable"
try:
    from backend.services.openai_codex_native import CodexNativeAuthStore, configured_client_id
    if not configured_client_id():
        payload["generation"] = "not configured"
    elif CodexNativeAuthStore().path.is_file():
        payload["generation"] = "connected"
    else:
        payload["generation"] = "not connected"
except Exception:
    pass
print(json.dumps(payload))
'@
    if (-not (Test-Path -LiteralPath $Version.Python -PathType Leaf)) {
        return [pscustomobject]@{ Items = $null; Database = "unavailable"; Generation = "unavailable"; Runtime = $runtime.State; Record = $runtime.Record }
    }
    $statusPayload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($statusScript))
    $statusLauncher = "import base64;exec(compile(base64.b64decode('$statusPayload'),'status','exec'))"
    $checkIntegrity = if ($CheckDatabaseIntegrity) { "1" } else { "0" }
    $output = & $Version.Python @("-c", $statusLauncher, $Environment.LibraryPath, $checkIntegrity) 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $output) {
        return [pscustomobject]@{ Items = $null; Database = "unavailable"; Generation = "unavailable"; Runtime = $runtime.State; Record = $runtime.Record }
    }
    try {
        $payload = $output | ConvertFrom-Json
        return [pscustomobject]@{ Items = $payload.items; Database = $payload.database; Generation = $payload.generation; Runtime = $runtime.State; Record = $runtime.Record }
    } catch {
        return [pscustomobject]@{ Items = $null; Database = "unavailable"; Generation = "unavailable"; Runtime = $runtime.State; Record = $runtime.Record }
    }
}

function Show-Status {
    param($Context)
    $environment = Read-AppEnvironment $Context
    $version = Get-CurrentVersion $Context
    $status = Get-AppStatusData -Context $Context -Environment $environment -Version $version
    Write-Output "Image Prompt Library status"
    Write-Output ("Version: " + $version.Version)
    Write-Output ("Library: " + $environment.LibraryPath)
    $url = if ($status.Runtime -in @("running", "unhealthy") -and $status.Record) {
        Get-AppUrl -HostName $status.Record.host -Port $status.Record.port
    } else {
        Get-AppUrl -HostName $environment.Host -Port $environment.Port
    }
    Write-Output ("URL: " + $url)
    Write-Output ("App: " + $status.Runtime)
    Write-Output ("Items: " + $(if ($null -eq $status.Items) { "unavailable" } else { $status.Items }))
    Write-Output ("Generation: " + $status.Generation)
    Write-Output "Run image-prompt-library doctor for detailed diagnostics."
}

function Show-Doctor {
    param($Context)
    Write-Output "App"
    try {
        $version = Get-CurrentVersion $Context
        Write-Output ("  Current version: OK (" + $version.Version + ")")
        $runtime = Get-AppStatusData -Context $Context -Environment (Read-AppEnvironment $Context) -Version $version
        Write-Output ("  Process: " + $runtime.Runtime)
    } catch {
        $version = $null
        Write-Output ("  Current version: ERROR - " + $_.Exception.Message)
    }

    Write-Output "Library"
    try {
        $environment = Read-AppEnvironment $Context
        if (Test-Path -LiteralPath $environment.LibraryPath -PathType Container) { Write-Output "  Library path: OK" }
        else { Write-Output ("  Library path: MISSING - " + $environment.LibraryPath) }
    } catch { Write-Output ("  Library path: ERROR - " + $_.Exception.Message) }

    Write-Output "Database"
    $databaseFailed = $false
    try {
        $environment = Read-AppEnvironment $Context
        $database = Join-Path $environment.LibraryPath "db.sqlite"
        if (-not $version) { Write-Output "  Database: UNAVAILABLE" }
        else {
            $status = Get-AppStatusData -Context $Context -Environment $environment -Version $version -CheckDatabaseIntegrity
            if ($status.Database -eq "missing") { Write-Output ("  Database: MISSING - " + $database) }
            elseif ($status.Database -eq "ok" -and $null -ne $status.Items) { Write-Output ("  Database: OK ({0} items)" -f $status.Items) }
            elseif ($status.Database -eq "error") {
                $databaseFailed = $true
                Write-Output "  Database: ERROR - integrity check failed"
            }
            else { Write-Output "  Database: UNAVAILABLE" }
        }
    } catch { Write-Output ("  Database: ERROR - " + $_.Exception.Message) }

    Write-Output "Generation"
    try {
        if ($version) {
            $generation = Get-AppStatusData -Context $Context -Environment (Read-AppEnvironment $Context) -Version $version
            Write-Output ("  Generation: " + $generation.Generation)
        } else { Write-Output "  Generation: unavailable until an app version is selected." }
    } catch { Write-Output ("  Generation: ERROR - " + $_.Exception.Message) }

    Write-Output "Updates / Runtime"
    try {
        $pointerState = Get-VersionPointerState -Context $Context
        if (-not $pointerState.Previous) {
            Write-Output "  Previous version: MISSING"
        } else {
            $previousVersion = Get-ValidatedInstalledVersion -Context $Context -Version $pointerState.Previous -Label "Previous"
            Write-Output ("  Previous version: OK (" + $previousVersion.Version + ")")
        }
    } catch { Write-Output ("  Previous version: ERROR - " + $_.Exception.Message) }
    try {
        if ($version -and (Test-Path -LiteralPath $version.Python -PathType Leaf)) { Write-Output "  Version-local Python: OK" }
        else { Write-Output "  Version-local Python: MISSING" }
    } catch { Write-Output ("  Version-local Python: ERROR - " + $_.Exception.Message) }
    try {
        $versionsPath = Join-Path $Context.AppDir "versions"
        $backupRemnants = @()
        $stagingRemnants = @()
        if (Test-Path -LiteralPath $versionsPath -PathType Container) {
            foreach ($item in @(Get-ChildItem -LiteralPath $versionsPath -Force)) {
                if ($item.Name -match '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?\.backup$') { $backupRemnants += $item.Name }
                elseif ($item.Name -match '^\.staging-[0-9a-fA-F]{32}$') { $stagingRemnants += $item.Name }
            }
        }
        if ($backupRemnants.Count) { Write-Output ("  Installer backup remnants: WARN - " + (($backupRemnants | Sort-Object) -join ", ")) }
        else { Write-Output "  Installer backup remnants: OK" }
        if ($stagingRemnants.Count) { Write-Output ("  Installer staging remnants: WARN - " + (($stagingRemnants | Sort-Object) -join ", ")) }
        else { Write-Output "  Installer staging remnants: OK" }
    } catch { Write-Output ("  Installer remnants: ERROR - " + $_.Exception.Message) }
    try {
        $shim = Join-Path $Context.BinDir "image-prompt-library.cmd"
        if (Test-Path -LiteralPath $shim -PathType Leaf) { Write-Output "  Command shim: OK" }
        else { Write-Output ("  Command shim: MISSING - " + $shim) }
    } catch { Write-Output ("  Command shim: ERROR - " + $_.Exception.Message) }
    try {
        $userPath = [Environment]::GetEnvironmentVariable("Path", [EnvironmentVariableTarget]::User)
        $binDir = [IO.Path]::GetFullPath($Context.BinDir).TrimEnd('\')
        $pathEntries = @($userPath -split [IO.Path]::PathSeparator | ForEach-Object {
            $entry = $_.Trim().Trim('"')
            if ($entry) {
                try { [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($entry)).TrimEnd('\') } catch {}
            }
        })
        if (@($pathEntries | Where-Object { [string]::Equals($_, $binDir, [StringComparison]::OrdinalIgnoreCase) }).Count -gt 0) { Write-Output "  User PATH: OK" }
        else { Write-Output ("  User PATH: MISSING - " + $Context.BinDir) }
    } catch { Write-Output ("  User PATH: ERROR - " + $_.Exception.Message) }
    try {
        if (Test-Path -LiteralPath $Context.LogDir -PathType Container) { Write-Output ("  Logs: OK - " + $Context.LogDir) }
        else { Write-Output ("  Logs: MISSING - " + $Context.LogDir) }
    } catch { Write-Output ("  Logs: ERROR - " + $_.Exception.Message) }

    Write-Output "Next steps"
    Write-Output "  Run image-prompt-library status for a concise summary."
    if ($databaseFailed) { exit 1 }
}

function Start-AppInternal {
    param($Context, [string[]]$Arguments, $VersionOverride = $null, [switch]$InstallerUpgrade)
    $settings = Read-AppEnvironment -Context $Context
    $hostName = $settings.Host
    $portText = [string]$settings.Port
    $noBrowser = $false
    for ($index = 0; $index -lt $Arguments.Count; $index++) {
        switch ($Arguments[$index]) {
            "--host" {
                $index++
                if ($index -ge $Arguments.Count) { throw "--host requires a value." }
                $hostName = $Arguments[$index]
            }
            "--port" {
                $index++
                if ($index -ge $Arguments.Count) { throw "--port requires a value." }
                $portText = $Arguments[$index]
            }
            "--no-browser" { $noBrowser = $true }
            default { throw "Unknown start option: $($Arguments[$index])" }
        }
    }
    try { $port = [int]$portText }
    catch { throw "Port must be an integer from 1 to 65535." }
    if ($port -lt 1 -or $port -gt 65535) { throw "Port must be an integer from 1 to 65535." }
    if (-not (Test-BindHost -HostName $hostName)) { throw "Host must be a single valid DNS name or IP address." }

    $version = if ($VersionOverride) { $VersionOverride } else { Get-CurrentVersion $Context }
        try { $record = Read-ServerRecord $Context }
        catch { throw "Cannot start with a malformed runtime record. Run image-prompt-library doctor." }
        if ($record) {
            $ownedLease = Get-OwnedProcess $record
            if ($ownedLease) {
                try {
                    if ($env:IMAGE_PROMPT_LIBRARY_UPDATE_TRIAL) { throw "Another managed process is already running." }
                    if (-not (Test-ServerRecordMatchesVersion -Record $record -Version $version)) {
                        throw "The managed app process does not match the selected version, app root, and executable. Run image-prompt-library doctor."
                    }
                    if (Test-AppHealth -HostName $record.host -Port $record.port -ExpectedVersion $version.Version) {
                        $existingUrl = Get-AppUrl -HostName $record.host -Port $record.port
                        Write-Output ("Image Prompt Library is already running at " + $existingUrl)
                        if (-not $noBrowser) {
                            try { Start-Process $existingUrl }
                            catch { Write-Warning "The app is running, but its URL could not be opened automatically." }
                        }
                        return
                    }
                    throw "The managed app process is unhealthy; it was not replaced. Run image-prompt-library stop before starting again."
                } finally {
                    Close-ProcessLease -Lease $ownedLease
                }
            }
            $recordedProcess = Get-RecordedProcess $record
            if ($recordedProcess) {
                $recordedProcess.Dispose()
                throw "The runtime record conflicts with a live process. Run image-prompt-library doctor."
            }
            if (-not (Remove-ServerRecordIfMatches -Context $Context -ExpectedRecord $record)) {
                throw "The runtime record changed while start was inspecting it; it was retained."
            }
        }
        if (Test-PortInUse -HostName $hostName -Port $port) {
            throw "Port $port is already in use by a process not managed by this install. Try image-prompt-library start --port <next-port>."
        }

        $env:IMAGE_PROMPT_LIBRARY_PATH = [IO.Path]::GetFullPath($settings.LibraryPath)
        if ($settings.AuthPath) { $env:IMAGE_PROMPT_LIBRARY_AUTH_PATH = $settings.AuthPath }
        if ($settings.ConfigPath) { $env:IMAGE_PROMPT_LIBRARY_CONFIG_PATH = $settings.ConfigPath }
        $env:IMAGE_PROMPT_LIBRARY_ALLOWED_HOSTS = $settings.AllowedHosts
        $env:BACKEND_HOST = $hostName
        $env:BACKEND_PORT = [string]$port
        $env:BACKUP_DIR = $settings.BackupDir
        if ($InstallerUpgrade) {
            Push-Location -LiteralPath $version.Root
            try {
                & $version.Python -E -B -X utf8 -m backend.services.windows_upgrade restart
                $restartCode = $LASTEXITCODE
            } finally {
                Pop-Location
            }
            if ($restartCode -eq 0) {
                Write-Output ("Image Prompt Library is running at " + (Get-AppUrl -HostName $hostName -Port $port))
            }
            exit $restartCode
        }
        New-Item -ItemType Directory -Force -Path $Context.RunDir | Out-Null
        New-Item -ItemType Directory -Force -Path $Context.LogDir | Out-Null
        $outLog = Join-Path $Context.LogDir "app.out.log"
        $errLog = Join-Path $Context.LogDir "app.err.log"
        $previousOut = Join-Path $Context.LogDir "app.previous.out.log"
        $previousErr = Join-Path $Context.LogDir "app.previous.err.log"
        if (Test-Path -LiteralPath $outLog) { Move-Item -LiteralPath $outLog -Destination $previousOut -Force }
        if (Test-Path -LiteralPath $errLog) { Move-Item -LiteralPath $errLog -Destination $previousErr -Force }

        $arguments = if (Test-Path -LiteralPath (Join-Path $version.Root "backend\update_runner.py") -PathType Leaf) {
            @("-m", "backend.update_runner", "serve")
        } else {
            @("-m", "uvicorn", "backend.main:app", "--host", $hostName, "--port", [string]$port)
        }
        $process = $null
        $processLease = $null
        $record = $null
        $priorApiGate = $env:IMAGE_PROMPT_LIBRARY_API_GATE
        $priorStartId = $env:IMAGE_PROMPT_LIBRARY_START_ID
        $priorTransactionName = $env:IMAGE_PROMPT_LIBRARY_TRANSACTION_NAME
        try {
            $env:IMAGE_PROMPT_LIBRARY_TRANSACTION_NAME = Get-PrefixTransactionName -Context $Context
            $env:IMAGE_PROMPT_LIBRARY_START_ID = [Guid]::NewGuid().ToString("N")
            $migrationMarker = Join-Path $Context.AppDir (".migrating-" + $env:IMAGE_PROMPT_LIBRARY_START_ID)
            $env:IMAGE_PROMPT_LIBRARY_API_GATE = Join-Path $Context.RunDir "image-api.lock"
            [IO.File]::Open($env:IMAGE_PROMPT_LIBRARY_API_GATE, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::ReadWrite).Dispose()
            $process = Start-Process -FilePath $version.Python -ArgumentList $arguments -WorkingDirectory $version.Root -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru
            $processLease = New-ProcessLease -Process $process
            $executablePath = [IO.Path]::GetFullPath($version.Python)
            $identity = Get-StartedProcessIdentity -Process $processLease.Process -ExpectedPath $executablePath
            $startTime = $identity.StartTime
            $actualExecutablePath = $identity.Path
            $record = [pscustomobject][ordered]@{
                pid = $processLease.Process.Id
                process_start_time_utc = $startTime.ToString("o")
                process_start_time_utc_ticks = $startTime.Ticks
                process_executable_path = $actualExecutablePath
                version = $version.Version
                app_root = $version.Root
                host = $hostName
                port = $port
                update_trial = $env:IMAGE_PROMPT_LIBRARY_UPDATE_TRIAL
                stdout_log = $outLog
                stderr_log = $errLog
                created_at = [DateTime]::UtcNow.ToString("o")
            }
            $deadline = [DateTime]::UtcNow.AddSeconds(30)
            $migrationDeadline = [DateTime]::UtcNow.AddMinutes(30)
            while ([DateTime]::UtcNow -lt $deadline -and [DateTime]::UtcNow -lt $migrationDeadline) {
                if (Test-AppHealth -HostName $hostName -Port $port -ExpectedVersion $version.Version) {
                    if (-not (Test-ProcessIdentity -Process $processLease.Process -Record $record)) {
                        throw "The launched app process identity changed before publication."
                    }
                    Write-ServerRecordAtomically -Context $Context -Record $record
                    $url = Get-AppUrl -HostName $hostName -Port $port
                    Write-Output ("Image Prompt Library is running at " + $url)
                    if (-not $noBrowser) {
                        try { Start-Process $url }
                        catch { Write-Warning "The app is running, but its URL could not be opened automatically." }
                    }
                    return
                }
                if (Test-ProcessExited -Process $processLease.Process) { break }
                # An older installer may have selected this version without
                # backing up first. Keep the normal timeout for all other starts.
                if ([IO.File]::Exists($migrationMarker)) { $deadline = [DateTime]::UtcNow.AddSeconds(30) }
                Start-Sleep -Milliseconds 250
            }
            throw "The app did not become healthy. $(Get-StartFailureLogMessage -Context $Context)"
        } catch {
            $failure = $_.Exception.Message
            if ($processLease -and -not (Test-ProcessExited -Process $processLease.Process)) {
                $stopped = Stop-VerifiedProcess -Lease $processLease
                if (-not $stopped) {
                    if (-not $record) {
                        Wait-ForExactProcessExit -Lease $processLease
                        throw "$failure Cleanup retained the exact process handle until exit; no partial ownership record was written."
                    }
                    try {
                        $primaryRecordPath = Join-Path $Context.RunDir "server.json"
                        if ([IO.File]::Exists($primaryRecordPath)) {
                            $recoveryPath = Write-RecoveryServerRecord -Context $Context -Record $record
                        } else {
                            try {
                                Write-ServerRecordAtomically -Context $Context -Record $record
                                $recoveryPath = $primaryRecordPath
                            } catch {
                                $recoveryPath = Write-RecoveryServerRecord -Context $Context -Record $record
                            }
                        }
                    } catch {
                        Wait-ForExactProcessExit -Lease $processLease
                        throw "$failure Cleanup evidence could not be published; the exact process handle was retained until exit."
                    }
                    throw "$failure Cleanup could not confirm exit; ownership evidence was retained at $recoveryPath."
                }
            }
            # Report a failed trial separately only after confirming its exact
            # process has exited. A missing runtime record alone is not proof.
            if ($InstallerUpgrade -eq $false -and $env:IMAGE_PROMPT_LIBRARY_UPDATE_TRIAL -and
                $processLease -and (Test-ProcessExited -Process $processLease.Process)) {
                [Console]::Error.WriteLine($failure)
                exit 18
            }
            throw $failure
        } finally {
            $env:IMAGE_PROMPT_LIBRARY_START_ID = $priorStartId
            $env:IMAGE_PROMPT_LIBRARY_TRANSACTION_NAME = $priorTransactionName
            $env:IMAGE_PROMPT_LIBRARY_API_GATE = $priorApiGate
            if ($processLease) { Close-ProcessLease -Lease $processLease }
            elseif ($process) { $process.Dispose() }
        }
}

function Start-App {
    param($Context, [string[]]$Arguments, $VersionOverride = $null)
    $transactionLock = Enter-PrefixTransactionLock -Context $Context
    try {
        Start-AppInternal -Context $Context -Arguments $Arguments -VersionOverride $VersionOverride
    } finally {
        Exit-PrefixTransactionLock -Mutex $transactionLock
    }
}

function Stop-AppInternal {
    param($Context)
    $record = Read-ServerRecord $Context
        if ($env:IMAGE_PROMPT_LIBRARY_STOP_TRIAL -and (
            -not $record -or -not $record.PSObject.Properties["update_trial"] -or
            $record.update_trial -cne $env:IMAGE_PROMPT_LIBRARY_STOP_TRIAL
        )) { throw "The runtime no longer belongs to this update." }
        if (-not $record) {
            Write-Output "Image Prompt Library is already stopped."
            return
        }
        $lease = Get-OwnedProcess $record
        if (-not $lease) {
            $recordedProcess = Get-RecordedProcess $record
            if ($recordedProcess) {
                $recordedProcess.Dispose()
                throw "The runtime record conflicts with a live process; it was not stopped."
            }
            if (-not (Remove-ServerRecordIfMatches -Context $Context -ExpectedRecord $record)) {
                throw "The runtime record changed while stop was inspecting it; it was retained."
            }
            Write-Output "Image Prompt Library is stopped."
            return
        }
        $apiGate = $null
        try {
            # A queued or running OpenAI API worker owns a shared handle.
            # Keep the exclusive handle through process exit to also close
            # the race with submissions that arrive after this check.
            try {
                $gatePath = Join-Path $Context.RunDir "image-api.lock"
                $apiGate = [IO.File]::Open($gatePath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
            } catch [IO.IOException] {
                throw "Cannot stop safely. Wait for OpenAI API requests to finish, then try again. The app is still running."
            }
            if (-not (Stop-VerifiedProcess -Lease $lease)) { throw "The app process did not stop; the runtime record was retained." }
            if (-not (Remove-ServerRecordIfMatches -Context $Context -ExpectedRecord $record)) {
                throw "The app stopped, but its runtime record changed and was retained."
            }
        } finally {
            if ($apiGate) { $apiGate.Dispose() }
            Close-ProcessLease -Lease $lease
        }
        Write-Output "Image Prompt Library is stopped."
}

function Stop-App {
    param($Context)
    $transactionLock = Enter-PrefixTransactionLock -Context $Context
    try {
        Stop-AppInternal -Context $Context
    } finally {
        Exit-PrefixTransactionLock -Mutex $transactionLock
    }
}

function Write-VersionPointerAtomic {
    param([string]$Path, [AllowEmptyString()][string]$Value)
    if (-not $Value) {
        if (Test-Path -LiteralPath $Path) {
            if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "Cannot remove non-file version pointer: $Path" }
            [IO.File]::Delete($Path)
        }
        return
    }
    $directory = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Path))
    New-Item -ItemType Directory -Force -Path $directory | Out-Null
    $temporary = Join-Path $directory ('.' + [IO.Path]::GetFileName($Path) + '.' + [Guid]::NewGuid().ToString('N') + '.tmp')
    $backup = $temporary + '.bak'
    try {
        [IO.File]::WriteAllBytes($temporary, [Text.Encoding]::ASCII.GetBytes($Value + [Environment]::NewLine))
        if (Test-Path -LiteralPath $Path) {
            if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "Cannot atomically replace non-file $Path." }
            [IO.File]::Replace($temporary, $Path, $backup)
        } else {
            [IO.File]::Move($temporary, $Path)
        }
    } finally {
        if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
        if ([IO.File]::Exists($backup)) { [IO.File]::Delete($backup) }
    }
}

function Get-VersionPointerState {
    param($Context)
    $currentPath = Join-Path $Context.AppDir "current-version"
    $previousPath = Join-Path $Context.AppDir "previous-version"
    return [pscustomobject]@{
        Current = if (Test-Path -LiteralPath $currentPath -PathType Leaf) { (Get-Content -LiteralPath $currentPath -Raw).Trim() } else { "" }
        Previous = if (Test-Path -LiteralPath $previousPath -PathType Leaf) { (Get-Content -LiteralPath $previousPath -Raw).Trim() } else { "" }
    }
}

function Restore-VersionPointerState {
    param($Context, $State)
    $errors = New-Object Collections.Generic.List[string]
    # A write can fail after replacing the file. Retry only a mismatched
    # pointer once, while the prefix lock is held, then check both on disk.
    $actual = $null
    for ($attempt = 0; $attempt -lt 2; $attempt++) {
        if (-not $actual -or $actual.Current -cne $State.Current) {
            try {
                Write-VersionPointerAtomic -Path (Join-Path $Context.AppDir "current-version") -Value $State.Current
            } catch {
                $errors.Add("current-version: $($_.Exception.Message)")
            }
        }
        if (-not $actual -or $actual.Previous -cne $State.Previous) {
            try {
                Write-VersionPointerAtomic -Path (Join-Path $Context.AppDir "previous-version") -Value $State.Previous
            } catch {
                $errors.Add("previous-version: $($_.Exception.Message)")
            }
        }
        $actual = Get-VersionPointerState -Context $Context
        if ($actual.Current -ceq $State.Current -and $actual.Previous -ceq $State.Previous) { return }
    }
    throw "Pointer restoration failed: the selected versions could not be confirmed. $($errors -join '; ')"
}

function Restore-VersionSwitch {
    param($Context, $PointerState, $Runtime, $OldVersion, [string[]]$RestartArguments)
    $errors = New-Object Collections.Generic.List[string]
    $output = New-Object Collections.Generic.List[object]
    try {
        Restore-VersionPointerState -Context $Context -State $PointerState
    } catch {
        $errors.Add($_.Exception.Message)
    }
    if ($Runtime.running -and -not $errors.Count) {
        try {
            foreach ($line in @(Start-AppInternal -Context $Context -Arguments $RestartArguments -VersionOverride $OldVersion 2>&1)) { $output.Add($line) }
        } catch {
            $errors.Add("old-version restart: $($_.Exception.Message)")
        }
    }
    return [pscustomobject]@{ Errors = [string[]]$errors; Output = [object[]]$output }
}

function Switch-VersionTransactional {
    param($Context, [string]$TargetVersion)
    $current = Get-CurrentVersion $Context
    $pointerState = Get-VersionPointerState -Context $Context
    if (-not $TargetVersion -or $TargetVersion -in @('.', '..') -or $TargetVersion -match '[\\/]') {
        throw "The previous version pointer is invalid."
    }
    $target = Get-ValidatedInstalledVersion -Context $Context -Version $TargetVersion -Label "Previous"
    $receiptMigration = "backend\migrations\013_item_write_receipts.sql"
    if ((Test-Path -LiteralPath (Join-Path $current.Root $receiptMigration) -PathType Leaf) -and
        -not (Test-Path -LiteralPath (Join-Path $target.Root $receiptMigration) -PathType Leaf)) {
        $settings = Read-AppEnvironment -Context $Context
        $library = [IO.Path]::GetFullPath($settings.LibraryPath)
        Push-Location -LiteralPath $current.Root
        try {
            & $current.Python -E -B -X utf8 -m backend.services.windows_upgrade check-rollback $library
            if ($LASTEXITCODE -ne 0) {
                throw "Rollback stopped. The older app cannot back up a Library upgraded to schema 013. Preserve the upgraded Library separately and use your pre-upgrade backup for full recovery."
            }
        } finally {
            Pop-Location
        }
    }
    $runtime = Get-OwnedRuntimeState -Context $Context -Version $current
    $restartArgs = @("--host", $runtime.host, "--port", [string]$runtime.port, "--no-browser")
    if ($runtime.running) { Stop-AppInternal -Context $Context }
    try {
        Write-VersionPointerAtomic -Path (Join-Path $Context.AppDir "current-version") -Value $TargetVersion
        $nextPrevious = if ($env:IMAGE_PROMPT_LIBRARY_ROLLBACK_FROM) {
            [string]$env:IMAGE_PROMPT_LIBRARY_ROLLBACK_PREVIOUS
        } else { $current.Version }
        Write-VersionPointerAtomic -Path (Join-Path $Context.AppDir "previous-version") -Value $nextPrevious
    } catch {
        $pointerFailure = $_.Exception.Message
        $recovery = Restore-VersionSwitch -Context $Context -PointerState $pointerState -Runtime $runtime -OldVersion $current -RestartArguments $restartArgs
        foreach ($line in $recovery.Output) { Write-Output $line }
        if ($recovery.Errors.Count) {
            throw "Version pointer switch failed: $pointerFailure Recovery failed: $($recovery.Errors -join '; ')"
        }
        throw "Version pointer switch failed: $pointerFailure Restored $($current.Version)."
    }
    if ($runtime.running) {
        try {
            Start-AppInternal -Context $Context -Arguments $restartArgs -VersionOverride $target
        } catch {
            $recovery = Restore-VersionSwitch -Context $Context -PointerState $pointerState -Runtime $runtime -OldVersion $current -RestartArguments $restartArgs
            foreach ($line in $recovery.Output) { Write-Output $line }
            if ($recovery.Errors.Count) {
                throw "Rollback target failed health checks. Recovery failed: $($recovery.Errors -join '; ')"
            }
            throw "Rollback target failed health checks; restored $($current.Version)."
        }
    }
}

function Rollback-App {
    param($Context)
    $transactionLock = Enter-PrefixTransactionLock -Context $Context
    try {
        $pointer = Join-Path $Context.AppDir "previous-version"
        if (-not (Test-Path -LiteralPath $pointer -PathType Leaf)) { throw "No previous version is available for rollback." }
        $previous = (Get-Content -LiteralPath $pointer -Raw).Trim()
        if (-not $previous) { throw "No previous version is available for rollback." }
        if ($env:IMAGE_PROMPT_LIBRARY_ROLLBACK_FROM -and (
            (Get-CurrentVersion $Context).Version -ne $env:IMAGE_PROMPT_LIBRARY_ROLLBACK_FROM -or
            $previous -ne $env:IMAGE_PROMPT_LIBRARY_ROLLBACK_TO -or
            (Get-OwnedRuntimeState -Context $Context -Version (Get-CurrentVersion $Context)).running
        )) { throw "The installation changed before recovery." }
        Switch-VersionTransactional -Context $Context -TargetVersion $previous
    } finally {
        Exit-PrefixTransactionLock -Mutex $transactionLock
    }
}

function Update-App {
    param($Context, [string[]]$Arguments)
    $version = "latest"
    if (@($Arguments).Count) {
        if (@($Arguments).Count -ne 2 -or $Arguments[0] -ne "--version" -or -not $Arguments[1]) {
            throw "Update accepts only optional --version <tag>."
        }
        $version = $Arguments[1]
    }
    $current = Get-CurrentVersion $Context
    $installer = Join-Path $current.Root "scripts\install.ps1"
    if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) { throw "The current Image Prompt Library version is incomplete." }
    $environment = Read-AppEnvironment -Context $Context
    $installParameters = @{
        Version = $version
        Prefix = $Context.Prefix
        LibraryPath = $environment.LibraryPath
    }
    if ($env:IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL) {
        $installParameters.ReleaseBaseUrl = $env:IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL
    }
    # Updates reuse the existing bin directory. Keep the user's PATH choice intact.
    $installArguments = @("-Version", $installParameters.Version, "-Prefix", $installParameters.Prefix, "-LibraryPath", $installParameters.LibraryPath, "-SkipPath")
    if ($env:IMAGE_PROMPT_LIBRARY_UPDATE_FROM) { $installArguments += "-NoStart" }
    if (Test-Path -LiteralPath $current.Python -PathType Leaf) { $installArguments += @("-PythonExe", $current.Python) }
    if ($installParameters.ContainsKey("ReleaseBaseUrl")) { $installArguments += @("-ReleaseBaseUrl", $installParameters.ReleaseBaseUrl) }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer @installArguments
    if ($LASTEXITCODE -ne 0) { throw "Update failed." }
}

function Install-SampleData {
    param($Context, [string[]]$Arguments)
    $updateOnly = @($Arguments).Count -gt 0 -and $Arguments[-1] -eq "--update"
    if ($updateOnly) { $Arguments = @($Arguments | Select-Object -First ($Arguments.Count - 1)) }
    if (@($Arguments).Count -lt 1 -or @($Arguments).Count -gt 2 -or -not $Arguments[0]) {
        throw "Sample-data requires <en|zh_hans|zh_hant> and accepts optional [gpt-image-2-skill|awesome-gpt-image-2] [--update]."
    }
    $language = $Arguments[0]
    $package = if (@($Arguments).Count -eq 2) { $Arguments[1] } else { "gpt-image-2-skill" }
    if ($language -notin @("en", "zh_hans", "zh_hant")) { throw "Unsupported sample language: $language" }
    if ($package -notin @("gpt-image-2-skill", "awesome-gpt-image-2")) { throw "Unsupported sample package: $package" }
    $current = Get-CurrentVersion $Context
    $installer = Join-Path $current.Root "scripts\install-sample-data.ps1"
    if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) { throw "The current Image Prompt Library version is incomplete." }
    $environment = Read-AppEnvironment -Context $Context
    $options = @()
    if ($updateOnly) { $options += "-UpdateOnly" }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer -Language $language -Package $package -AppRoot $current.Root -LibraryPath $environment.LibraryPath @options
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

function Get-NormalizedUninstallPath {
    param([AllowEmptyString()][string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { throw "Uninstall target paths must not be empty." }
    try {
        $full = [IO.Path]::GetFullPath($Path)
        if ($full.StartsWith('\\?\UNC\', [StringComparison]::OrdinalIgnoreCase)) {
            $full = '\\' + $full.Substring(8)
        } elseif ($full.StartsWith('\\?\', [StringComparison]::OrdinalIgnoreCase)) {
            $full = $full.Substring(4)
        }
        $full = [IO.Path]::GetFullPath($full)
        $root = [IO.Path]::GetPathRoot($full)
    } catch {
        throw "Uninstall target path is invalid: $Path"
    }
    if (-not $root) { throw "Uninstall target path is invalid: $Path" }
    if ($full.Length -gt $root.Length) { $full = $full.TrimEnd('\') }
    return $full
}

function Test-UninstallPathWithinOrEqual {
    param([string]$Path, [string]$Parent)
    $target = Get-NormalizedUninstallPath -Path $Path
    $container = Get-NormalizedUninstallPath -Path $Parent
    if ($target.Equals($container, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    $containerPrefix = if ($container.EndsWith('\')) { $container } else { $container + '\' }
    return $target.StartsWith($containerPrefix, [StringComparison]::OrdinalIgnoreCase)
}

function Assert-UninstallTargets {
    param($Context, $Environment)
    $prefix = Get-NormalizedUninstallPath -Path $Context.Prefix
    $library = Get-NormalizedUninstallPath -Path $Environment.LibraryPath
    foreach ($target in @($prefix, $library)) {
        if ($target.Equals([IO.Path]::GetPathRoot($target), [StringComparison]::OrdinalIgnoreCase)) {
            throw "Uninstall target paths must not be filesystem roots."
        }
    }
    $userProfile = Get-UninstallUserProfilePhysicalIdentity
    foreach ($target in @($prefix, $library)) {
        $targetIdentity = Get-PhysicalPathIdentity -Path $target
        if (Test-UninstallPathWithinOrEqual -Path $userProfile -Parent $targetIdentity) {
            throw "Uninstall target paths must not contain the user profile."
        }
    }
    if ((Test-UninstallPathWithinOrEqual -Path $prefix -Parent $library) -or
        (Test-UninstallPathWithinOrEqual -Path $library -Parent $prefix)) {
        throw "The app prefix and private library must not contain each other."
    }
    return [pscustomobject]@{ Prefix = $prefix; Library = $library; BinDir = Join-Path $prefix "bin" }
}

function Assert-UninstallTargetNotReparse {
    param([string]$Path, [string]$Name)
    $normalized = Get-NormalizedUninstallPath -Path $Path
    $root = [IO.Path]::GetPathRoot($normalized)
    $parts = @($normalized.Substring($root.Length).Split(@('\'), [StringSplitOptions]::RemoveEmptyEntries))
    $cursor = $root
    foreach ($part in $parts) {
        $cursor = Join-Path $cursor $part
        try {
            $attributes = [IO.File]::GetAttributes($cursor)
        } catch {
            $cause = if ($_.Exception.InnerException) { $_.Exception.InnerException } else { $_.Exception }
            if ($cause -is [IO.FileNotFoundException] -or $cause -is [IO.DirectoryNotFoundException]) {
                return $normalized
            }
            throw
        }
        if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "$Name uninstall target must not use a reparse-point ancestor: $cursor"
        }
    }
    return $normalized
}

function Test-UninstallPathEntryMatch {
    param([AllowEmptyString()][string]$Entry, [string]$NormalizedPath)
    if ([string]::IsNullOrWhiteSpace($Entry)) { return $false }
    $candidate = $Entry.Trim()
    if ($candidate.Length -ge 2 -and $candidate[0] -eq '"' -and $candidate[$candidate.Length - 1] -eq '"') {
        $candidate = $candidate.Substring(1, $candidate.Length - 2)
    }
    try {
        return (Get-NormalizedUninstallPath -Path $candidate).Equals($NormalizedPath, [StringComparison]::OrdinalIgnoreCase)
    } catch {
        return $false
    }
}

function Remove-UserPathEntry {
    param([string]$BinDir)
    $normalized = Get-NormalizedUninstallPath -Path $BinDir
    $userPath = [Environment]::GetEnvironmentVariable("Path", [EnvironmentVariableTarget]::User)
    if ($null -eq $userPath) { return }
    $kept = New-Object Collections.Generic.List[string]
    $removed = $false
    foreach ($entry in @($userPath -split ';')) {
        if (Test-UninstallPathEntryMatch -Entry $entry -NormalizedPath $normalized) {
            $removed = $true
        } else {
            $kept.Add($entry)
        }
    }
    if ($removed) {
        [Environment]::SetEnvironmentVariable("Path", ($kept -join ';'), [EnvironmentVariableTarget]::User)
    }
}

function Remove-UninstallTree {
    param([string]$Target, [string]$Root)
    $validated = Get-NormalizedUninstallPath -Path $Target
    if (-not (Test-UninstallPathWithinOrEqual -Path $validated -Parent $Root)) {
        throw "Uninstall cleanup path is outside the configured target."
    }
    if (-not (Test-Path -LiteralPath $validated)) { return }
    $item = Get-Item -LiteralPath $validated -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        if ($item.PSIsContainer) {
            [IO.Directory]::Delete($validated, $false)
        } else {
            [IO.File]::Delete($validated)
        }
        return
    }
    if ($item.PSIsContainer) {
        foreach ($child in @(Get-ChildItem -LiteralPath $validated -Force)) {
            Remove-UninstallTree -Target $child.FullName -Root $Root
        }
        [IO.Directory]::Delete($validated, $false)
    } else {
        [IO.File]::Delete($validated)
    }
}

function Remove-ExactUninstallTree {
    param([string]$Target, [string]$ExpectedTarget)
    $validated = Get-NormalizedUninstallPath -Path $Target
    $expected = Get-NormalizedUninstallPath -Path $ExpectedTarget
    if (-not $validated.Equals($expected, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Uninstall cleanup target did not match the validated target."
    }
    Assert-UninstallTargetNotReparse -Path $validated -Name "Validated" | Out-Null
    Remove-UninstallTree -Target $validated -Root $expected
}

function Get-UninstallOptions {
    param([string[]]$Arguments)
    $deleteLibrary = $false
    $yes = $false
    foreach ($argument in @($Arguments)) {
        switch -CaseSensitive ($argument) {
            "--delete-library" {
                if ($deleteLibrary) { throw "Uninstall option was specified more than once: --delete-library" }
                $deleteLibrary = $true
            }
            "--yes" {
                if ($yes) { throw "Uninstall option was specified more than once: --yes" }
                $yes = $true
            }
            default { throw "Uninstall accepts only --delete-library and --yes." }
        }
    }
    return [pscustomobject]@{ DeleteLibrary = $deleteLibrary; Yes = $yes }
}

function Get-UninstallWorkingDirectory {
    param($Targets)
    $systemRoot = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($env:SystemRoot))
    if (-not $systemRoot -or -not (Test-Path -LiteralPath $systemRoot -PathType Container)) {
        throw "A safe working directory could not be determined for uninstall."
    }
    foreach ($target in @($Targets.Prefix, $Targets.Library)) {
        if (Test-UninstallPathWithinOrEqual -Path $systemRoot -Parent $target) {
            throw "A safe working directory could not be determined for uninstall."
        }
    }
    return $systemRoot
}

function Get-UninstallTombstoneParent {
    param([string]$Prefix)
    $parent = [IO.Path]::GetDirectoryName((Get-NormalizedUninstallPath -Path $Prefix))
    $grandparent = if ($parent) { [IO.Path]::GetDirectoryName($parent) } else { $null }
    if ($grandparent -and
        [IO.Path]::GetPathRoot($grandparent).Equals([IO.Path]::GetPathRoot($parent), [StringComparison]::OrdinalIgnoreCase)) {
        return $grandparent
    }
    return $parent
}

function Move-PrefixToUninstallTombstone {
    param($Context, [string]$ExpectedPrefix)
    if (-not $script:ControllerPath) { throw "Deferred uninstall requires a file-based controller." }
    $prefix = Get-NormalizedUninstallPath -Path $Context.Prefix
    $expected = Get-NormalizedUninstallPath -Path $ExpectedPrefix
    if (-not $prefix.Equals($expected, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Deferred uninstall target does not match this install."
    }
    $controller = Get-NormalizedUninstallPath -Path $script:ControllerPath
    if (-not (Test-UninstallPathWithinOrEqual -Path $controller -Parent $prefix)) {
        throw "Deferred uninstall controller is outside this install."
    }
    $parent = Get-UninstallTombstoneParent -Prefix $prefix
    $leaf = [IO.Path]::GetFileName($prefix)
    $tombstone = Join-Path $parent ("." + $leaf + ".uninstall-" + [Guid]::NewGuid().ToString("N"))
    if ([IO.Directory]::Exists($tombstone) -or [IO.File]::Exists($tombstone)) {
        throw "Deferred uninstall tombstone already exists."
    }
    $relativeController = $controller.Substring($prefix.Length).TrimStart('\')
    $token = [Guid]::NewGuid().ToString("N")
    $bin = Join-Path $prefix "bin"
    $marker = Join-Path $bin ".retired-generation"
    New-Item -ItemType Directory -Path $tombstone | Out-Null
    $moved = New-Object Collections.Generic.List[string]
    try {
        foreach ($child in @(Get-ChildItem -LiteralPath $prefix -Force)) {
            if ($child.FullName.Equals($bin, [StringComparison]::OrdinalIgnoreCase)) { continue }
            Move-Item -LiteralPath $child.FullName -Destination $tombstone
            $moved.Add($child.Name)
        }
        [IO.File]::WriteAllText($marker, $token, [Text.Encoding]::ASCII)
        return [pscustomobject]@{
            Tombstone = $tombstone
            Controller = Join-Path $tombstone $relativeController
            Failure = $tombstone + ".failed.txt"
            Token = $token
        }
    } catch {
        for ($index = $moved.Count - 1; $index -ge 0; $index--) {
            $name = $moved[$index]
            $retiredPath = Join-Path $tombstone $name
            if (Test-Path -LiteralPath $retiredPath) { Move-Item -LiteralPath $retiredPath -Destination $prefix }
        }
        if ([IO.File]::Exists($marker)) { [IO.File]::Delete($marker) }
        if ([IO.Directory]::Exists($tombstone)) { [IO.Directory]::Delete($tombstone, $false) }
        throw
    }
}

function Test-ProcessStartIdentity {
    param([int]$ProcessId, [long]$StartTimeUtcTicks)
    $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if (-not $process) { return $false }
    try { return $process.StartTime.ToUniversalTime().Ticks -eq $StartTimeUtcTicks }
    catch { return $false }
    finally { $process.Dispose() }
}

function Start-DeferredPrefixRemoval {
    param($Context, $Retired, [int]$ReadyTimeoutMilliseconds = 5000)
    if ($env:IMAGE_PROMPT_LIBRARY_CMD_DELEGATE_PID -notmatch '^\d+$' -or
        $env:IMAGE_PROMPT_LIBRARY_CMD_DELEGATE_START_TICKS -notmatch '^\d+$') {
        throw "Deferred uninstall requires the delegate process identity."
    }
    $delegatePid = [int]$env:IMAGE_PROMPT_LIBRARY_CMD_DELEGATE_PID
    $delegateStartTicks = [long]$env:IMAGE_PROMPT_LIBRARY_CMD_DELEGATE_START_TICKS
    $readyPath = Join-Path ([IO.Path]::GetTempPath()) ("image-prompt-library-uninstall-" + [Guid]::NewGuid().ToString("N") + ".ready")
    $arguments = @(
        "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $Retired.Controller,
        "internal-delete-prefix", "--tombstone", $Retired.Tombstone, "--ready", $readyPath,
        "--delegate-pid", [string]$delegatePid, "--delegate-start-ticks", [string]$delegateStartTicks,
        "--failure", $Retired.Failure, "--token", $Retired.Token
    )
    $quoted = @($arguments | ForEach-Object { '"' + $_.Replace('"', '\"') + '"' })
    $oldPrefix = [Environment]::GetEnvironmentVariable("IMAGE_PROMPT_LIBRARY_PREFIX", [EnvironmentVariableTarget]::Process)
    try {
        [Environment]::SetEnvironmentVariable("IMAGE_PROMPT_LIBRARY_PREFIX", $Context.Prefix, [EnvironmentVariableTarget]::Process)
        Start-Process -FilePath (Join-Path $PSHOME "powershell.exe") -ArgumentList ($quoted -join " ") -WindowStyle Hidden | Out-Null
    } finally {
        [Environment]::SetEnvironmentVariable("IMAGE_PROMPT_LIBRARY_PREFIX", $oldPrefix, [EnvironmentVariableTarget]::Process)
    }
    $deadline = [DateTime]::UtcNow.AddMilliseconds($ReadyTimeoutMilliseconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        if ([IO.File]::Exists($readyPath)) {
            [IO.File]::Delete($readyPath)
            return
        }
        Start-Sleep -Milliseconds 50
    }
    throw "The deferred uninstall cleanup helper did not start."
}

function Invoke-DeferredPrefixRemoval {
    param($Context, [string[]]$Arguments)
    if (@($Arguments).Count -ne 12 -or $Arguments[0] -ne "--tombstone" -or $Arguments[2] -ne "--ready" -or
        $Arguments[4] -ne "--delegate-pid" -or $Arguments[6] -ne "--delegate-start-ticks" -or
        $Arguments[8] -ne "--failure" -or $Arguments[10] -ne "--token") {
        throw "Internal prefix cleanup arguments are invalid."
    }
    $tombstone = Get-NormalizedUninstallPath -Path $Arguments[1]
    $readyPath = [IO.Path]::GetFullPath($Arguments[3])
    $delegatePid = [int]$Arguments[5]
    $delegateStartTicks = [long]$Arguments[7]
    $failurePath = [IO.Path]::GetFullPath($Arguments[9])
    $token = [string]$Arguments[11]
    $prefix = Get-NormalizedUninstallPath -Path $Context.Prefix
    $parent = Get-UninstallTombstoneParent -Prefix $prefix
    $expectedPattern = '^\.' + [regex]::Escape([IO.Path]::GetFileName($prefix)) + '\.uninstall-[a-f0-9]{32}$'
    if (-not [IO.Path]::GetDirectoryName($tombstone).Equals($parent, [StringComparison]::OrdinalIgnoreCase) -or
        [IO.Path]::GetFileName($tombstone) -notmatch $expectedPattern -or
        -not $failurePath.Equals($tombstone + ".failed.txt", [StringComparison]::OrdinalIgnoreCase) -or
        $token -notmatch '^[a-f0-9]{32}$') {
        throw "Internal tombstone cleanup target is unsafe."
    }
    try {
        Assert-UninstallTargetNotReparse -Path $tombstone -Name "Retired app prefix" | Out-Null
        [IO.File]::WriteAllText($readyPath, "ready", [Text.Encoding]::ASCII)
        $deadline = [DateTime]::UtcNow.AddSeconds(15)
        while ([DateTime]::UtcNow -lt $deadline -and (Test-ProcessStartIdentity -ProcessId $delegatePid -StartTimeUtcTicks $delegateStartTicks)) {
            Start-Sleep -Milliseconds 50
        }
        if (Test-ProcessStartIdentity -ProcessId $delegatePid -StartTimeUtcTicks $delegateStartTicks) {
            throw "The uninstall delegate did not exit before deferred cleanup."
        }
        $transactionLock = Enter-PrefixTransactionLock -Context $Context
        try {
            $marker = Join-Path $prefix "bin\.retired-generation"
            if ([IO.File]::Exists($marker) -and [IO.File]::ReadAllText($marker).Equals($token, [StringComparison]::Ordinal)) {
                Move-Item -LiteralPath (Join-Path $prefix "bin") -Destination $tombstone
                [IO.Directory]::Delete($prefix, $false)
            }
            Assert-UninstallTargetNotReparse -Path $tombstone -Name "Retired app prefix" | Out-Null
            Remove-ExactUninstallTree -Target $tombstone -ExpectedTarget $tombstone
        } finally {
            Exit-PrefixTransactionLock -Mutex $transactionLock
        }
    } catch {
        [IO.File]::WriteAllText($failurePath, $_.Exception.Message, [Text.Encoding]::UTF8)
        throw
    } finally {
        if ([IO.File]::Exists($readyPath)) { [IO.File]::Delete($readyPath) }
    }
}

function Test-CachedRelease {
    param([IO.FileInfo]$File, [string]$Prefix, [IO.Stream]$Stream)
    $version = $File.Directory.Name
    if ($File.Name -ne "image-prompt-library-$version.tar.gz" -or
        $File.Directory.Parent.FullName -ne (Join-Path $Prefix "app\downloads")) { return $false }
    # A portable backup starts with manifest.json. A matching checksum alone
    # does not distinguish it from a downloaded release.
    try {
        $Stream.Position = 0
        $header = [byte[]]::new(16)
        $gzip = [IO.Compression.GZipStream]::new($Stream, [IO.Compression.CompressionMode]::Decompress, $true)
        try {
            $count = $gzip.Read($header, 0, $header.Length)
            if ($count -lt 8 -or [Text.Encoding]::ASCII.GetString($header).Split([char]0)[0] -notin @("VERSION", "LICENSE")) {
                return $false
            }
        } finally { $gzip.Dispose() }
        $checksum = [IO.FileInfo]::new("$($File.FullName).sha256")
        if (-not $checksum.Exists -or $checksum.Length -gt 4096 -or
            ($checksum.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
        $Stream.Position = 0
        $sha256 = [Security.Cryptography.SHA256]::Create()
        try {
            $hash = [BitConverter]::ToString($sha256.ComputeHash($Stream)).Replace("-", "")
            return ([IO.File]::ReadAllText($checksum.FullName) -split '\s+')[0] -eq $hash
        } finally { $sha256.Dispose() }
    } catch { return $false }
}

function Assert-NoInstalledBackups {
    param([string]$Prefix, [string]$BackupDir, [string]$Root)
    $legacy = Join-Path $Prefix "backups"
    $configured = Get-NormalizedUninstallPath -Path $BackupDir
    $nested = $configured -ne $Root -and (Test-UninstallPathWithinOrEqual -Path $configured -Parent $Root)
    $directories = [Collections.Generic.Stack[string]]::new()
    $directories.Push($Root)
    while ($directories.Count) {
        $folder = $directories.Pop()
        $protected = (Test-UninstallPathWithinOrEqual -Path $folder -Parent $legacy) -or
            ($nested -and (Test-UninstallPathWithinOrEqual -Path $folder -Parent $configured))
        foreach ($entry in [IO.DirectoryInfo]::new($folder).GetFileSystemInfos()) {
            $path = $entry.FullName
            $reason = "Possible backup"
            if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                if (-not $protected -and $path -ne $legacy -and $path -ne $configured) { continue }
            } elseif ($entry.Attributes -band [IO.FileAttributes]::Directory) {
                $directories.Push($path)
                continue
            } elseif ($entry.Name -eq ".image-prompt-library-backup-output.lock" -and $entry.Length -le 1) {
                continue
            } elseif (-not $protected) {
                # --output accepts arbitrary names. Read just the gzip signature
                # even for copied archives without a sidecar or extension.
                $named = $entry.Name -match '\.(tar\.gz|tgz)$'
                if (-not $named -and $entry.Length -lt 2) { continue }
                $share = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
                $stream = $entry.Open([IO.FileMode]::Open, [IO.FileAccess]::Read, $share)
                try {
                    if (-not $named -and ($stream.ReadByte() -ne 31 -or $stream.ReadByte() -ne 139)) { continue }
                    if ($Root -eq $Prefix -and (Test-CachedRelease -File $entry -Prefix $Prefix -Stream $stream)) { continue }
                } finally { $stream.Dispose() }
                if ($folder.StartsWith((Join-Path $Prefix "app\downloads\"), [StringComparison]::OrdinalIgnoreCase)) {
                    $reason = "Unverified download or possible backup"
                }
            }
            throw "$reason found at $path. Move and verify backups outside the installation and library before uninstalling."
        }
    }
}

function Invoke-UninstallInternal {
    param($Context, [string[]]$Arguments)
    $options = Get-UninstallOptions -Arguments $Arguments
    Assert-UninstallTargetNotReparse -Path $Context.Prefix -Name "App prefix" | Out-Null
    $environment = Read-AppEnvironment -Context $Context
    Assert-UninstallTargetNotReparse -Path $environment.LibraryPath -Name "Private library" | Out-Null
    $targets = Assert-UninstallTargets -Context $Context -Environment $environment
    Assert-NoInstalledBackups -Root $targets.Prefix -Prefix $targets.Prefix -BackupDir $environment.BackupDir
    if ($options.DeleteLibrary -and [IO.Directory]::Exists($targets.Library)) {
        Assert-NoInstalledBackups -Root $targets.Library -Prefix $targets.Prefix -BackupDir $environment.BackupDir
    }
    $workingDirectory = Get-UninstallWorkingDirectory -Targets $targets
    if ($options.DeleteLibrary -and -not $options.Yes) {
        $confirmation = Read-Host "Type DELETE to remove the private library"
        if ($confirmation -cne "DELETE") {
            Write-Output "Uninstall cancelled."
            return
        }
    }
    Set-Location -LiteralPath $workingDirectory
    [Environment]::CurrentDirectory = $workingDirectory
    Stop-AppInternal -Context $Context
    Remove-UserPathEntry -BinDir $targets.BinDir
    if (-not $options.DeleteLibrary) {
        Write-Output "Private library preserved at $($targets.Library)"
    }
    $deferPrefixRemoval = $env:IMAGE_PROMPT_LIBRARY_CMD_SHIM -eq "1"
    if (-not $deferPrefixRemoval) {
        Remove-ExactUninstallTree -Target $targets.Prefix -ExpectedTarget $targets.Prefix
    }
    if ($options.DeleteLibrary) {
        try {
            Remove-ExactUninstallTree -Target $targets.Library -ExpectedTarget $targets.Library
        } catch {
            if (-not $deferPrefixRemoval) { Write-Output "Application removed at $($targets.Prefix)." }
            throw "Application removal succeeded, but private library removal failed: $($_.Exception.Message)"
        }
        if ($deferPrefixRemoval) {
            $retired = Move-PrefixToUninstallTombstone -Context $Context -ExpectedPrefix $targets.Prefix
            Start-DeferredPrefixRemoval -Context $Context -Retired $retired
            Write-Output "Image Prompt Library and private library retired; cleanup continues in the background."
        } else {
            Write-Output "Image Prompt Library and private library uninstalled."
        }
    } else {
        if ($deferPrefixRemoval) {
            $retired = Move-PrefixToUninstallTombstone -Context $Context -ExpectedPrefix $targets.Prefix
            Start-DeferredPrefixRemoval -Context $Context -Retired $retired
            Write-Output "Image Prompt Library retired; cleanup continues in the background."
        } else {
            Write-Output "Image Prompt Library uninstalled."
        }
    }
}

function Invoke-Uninstall {
    param($Context, [string[]]$Arguments)
    $prefix = Get-NormalizedUninstallPath -Path $Context.Prefix
    $profile = Get-NormalizedUninstallPath -Path $env:USERPROFILE
    if ($prefix.Equals([IO.Path]::GetPathRoot($prefix), [StringComparison]::OrdinalIgnoreCase) -or
        $prefix.Equals($profile, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Uninstall app prefix is unsafe."
    }
    Assert-UninstallTargetNotReparse -Path $prefix -Name "App prefix" | Out-Null
    $prefixIdentity = Get-PhysicalPathIdentity -Path $prefix
    $profileIdentity = Get-UninstallUserProfilePhysicalIdentity
    if (Test-UninstallPathWithinOrEqual -Path $profileIdentity -Parent $prefixIdentity) {
        throw "Uninstall app prefix is unsafe."
    }
    $transactionLock = Enter-PrefixTransactionLock -Context $Context
    try {
        Invoke-UninstallInternal -Context $Context -Arguments $Arguments
    } finally {
        Exit-PrefixTransactionLock -Mutex $transactionLock
    }
}

function Invoke-LibraryArchive {
    param($Context, [string]$Operation, [string[]]$Arguments)
    $transactionLock = Enter-PrefixTransactionLock -Context $Context
    $oldLibrary = $env:IMAGE_PROMPT_LIBRARY_PATH
    $oldAuth = $env:IMAGE_PROMPT_LIBRARY_AUTH_PATH
    $oldConfig = $env:IMAGE_PROMPT_LIBRARY_CONFIG_PATH
    $oldBackup = $env:BACKUP_DIR
    $oldPrefix = $env:IMAGE_PROMPT_LIBRARY_PREFIX
    $oldArchiveCwd = $env:_IPL_ARCHIVE_CWD
    $locationPushed = $false
    try {
        $version = Get-CurrentVersion -Context $Context
        $helper = Join-Path $version.Root "scripts\library-archive.py"
        if (-not (Test-Path -LiteralPath $helper -PathType Leaf)) {
            throw "Portable backup support is missing from this installed version."
        }
        $settings = Read-AppEnvironment -Context $Context
        $env:IMAGE_PROMPT_LIBRARY_PATH = [IO.Path]::GetFullPath($settings.LibraryPath)
        $env:BACKUP_DIR = [IO.Path]::GetFullPath($settings.BackupDir)
        $env:IMAGE_PROMPT_LIBRARY_PREFIX = $Context.Prefix
        if ($settings.AuthPath) { $env:IMAGE_PROMPT_LIBRARY_AUTH_PATH = $settings.AuthPath }
        if ($settings.ConfigPath) { $env:IMAGE_PROMPT_LIBRARY_CONFIG_PATH = $settings.ConfigPath }
        $env:_IPL_ARCHIVE_CWD = $PWD.ProviderPath
        Push-Location -LiteralPath $version.Root
        $locationPushed = $true
        & $version.Python $helper $Operation @Arguments
        if ($LASTEXITCODE -ne 0) { throw "Portable backup command failed with exit code $LASTEXITCODE." }
    } finally {
        if ($locationPushed) { Pop-Location }
        if ($null -eq $oldLibrary) { Remove-Item Env:IMAGE_PROMPT_LIBRARY_PATH -ErrorAction SilentlyContinue } else { $env:IMAGE_PROMPT_LIBRARY_PATH = $oldLibrary }
        if ($null -eq $oldAuth) { Remove-Item Env:IMAGE_PROMPT_LIBRARY_AUTH_PATH -ErrorAction SilentlyContinue } else { $env:IMAGE_PROMPT_LIBRARY_AUTH_PATH = $oldAuth }
        if ($null -eq $oldConfig) { Remove-Item Env:IMAGE_PROMPT_LIBRARY_CONFIG_PATH -ErrorAction SilentlyContinue } else { $env:IMAGE_PROMPT_LIBRARY_CONFIG_PATH = $oldConfig }
        $env:IMAGE_PROMPT_LIBRARY_PREFIX = $oldPrefix
        $env:_IPL_ARCHIVE_CWD = $oldArchiveCwd
        if ($null -eq $oldBackup) { Remove-Item Env:BACKUP_DIR -ErrorAction SilentlyContinue } else { $env:BACKUP_DIR = $oldBackup }
        Exit-PrefixTransactionLock -Mutex $transactionLock
    }
}

function Show-Usage {
    Write-Output "Usage: image-prompt-library <version|status|doctor|start|stop|update|rollback|backup|verify-backup|restore|sample-data|uninstall>"
}

try {
    $argumentCount = @($CommandArgs).Count
    $command = if ($argumentCount) { $CommandArgs[0].ToLowerInvariant() } else { "help" }
    $rest = @()
    if ($argumentCount -gt 1) { $rest = @($CommandArgs[1..($argumentCount - 1)]) }
    $context = Get-InstallContext
    switch ($command) {
        "version" { (Get-CurrentVersion $context).Version }
        "status" { Show-Status -Context $context }
        "doctor" { Show-Doctor -Context $context }
        "start" { Start-App -Context $context -Arguments $rest }
        "stop" {
            if (@($rest).Count) { throw "Stop does not accept arguments." }
            Stop-App -Context $context
        }
        "update" { Update-App -Context $context -Arguments $rest }
        "backup" { Invoke-LibraryArchive -Context $context -Operation "backup" -Arguments $rest }
        "verify-backup" { Invoke-LibraryArchive -Context $context -Operation "verify-backup" -Arguments $rest }
        "restore" { Invoke-LibraryArchive -Context $context -Operation "restore" -Arguments $rest }
        "sample-data" { Install-SampleData -Context $context -Arguments $rest }
        "uninstall" { Invoke-Uninstall -Context $context -Arguments $rest }
        "rollback" {
            if (@($rest).Count) { throw "Rollback does not accept arguments." }
            Rollback-App -Context $context
        }
        "internal-upgrade-start" { Start-AppInternal -Context $context -Arguments $rest -InstallerUpgrade }
        "internal-start" {
            # v0.12.0's installed updater rolls back the pointer on any launch
            # failure but cannot roll back data. Finish installing while stopped.
            $pointers = Get-VersionPointerState -Context $context
            if (-not $env:IMAGE_PROMPT_LIBRARY_UPDATE_TRIAL -and $pointers.Previous -eq "v0.12.0" -and
                $pointers.Current -ne $pointers.Previous -and
                (Test-Path -LiteralPath (Join-Path (Get-CurrentVersion $context).Root "backend\migrations\013_item_write_receipts.sql") -PathType Leaf)) {
                Write-Output "Installed while stopped. Run image-prompt-library start on the host to back up and upgrade the library."
            } else {
                Start-AppInternal -Context $context -Arguments $rest
            }
        }
        "internal-stop" { Stop-AppInternal -Context $context }
        "internal-delete-prefix" { Invoke-DeferredPrefixRemoval -Context $context -Arguments $rest }
        "internal-owned-runtime" {
            $selectedVersion = Get-CurrentVersion -Context $context
            Get-OwnedRuntimeState -Context $context -Version $selectedVersion | ConvertTo-Json -Compress
        }
        "help" { Show-Usage }
        default { [Console]::Error.WriteLine("Unknown command: $command"); Show-Usage; exit 2 }
    }
} catch {
    [Console]::Error.WriteLine("ERROR: " + $_.Exception.Message)
    exit 1
}
