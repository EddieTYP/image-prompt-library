[CmdletBinding()]
param(
    [string]$AppRoot = (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)),
    [string]$PythonExe = "",
    [string[]]$PythonPrefixArgs = @()
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Test-PythonCandidate {
    param([string]$Exe, [string[]]$PrefixArgs)
    return (Get-PythonCandidateInfo -Exe $Exe -PrefixArgs $PrefixArgs).Supported
}

function Get-PythonCandidateInfo {
    param([string]$Exe, [string[]]$PrefixArgs)
    try {
        $output = @(& $Exe @PrefixArgs -c "import sys; print('.'.join(map(str, sys.version_info[:3]))); raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" 2>$null)
        $version = if ($output.Count) { [string]$output[$output.Count - 1] } else { "unknown" }
        return [pscustomobject]@{ Supported = $LASTEXITCODE -eq 0; Version = $version.Trim() }
    } catch {
        return [pscustomobject]@{ Supported = $false; Version = "unavailable" }
    }
}

function New-PythonRequirementMessage {
    param([string[]]$Detected = @())
    $message = "Image Prompt Library requires Python 3.10 or newer."
    if ($Detected.Count) { $message += " Detected unsupported Python: $($Detected -join ',')." }
    return $message + " Install Python from https://www.python.org/downloads/windows/, make sure the Python launcher is available and 'py -3' works, then rerun setup."
}

function Find-SupportedPython {
    if ($PythonExe) {
        $info = Get-PythonCandidateInfo -Exe $PythonExe -PrefixArgs $PythonPrefixArgs
        if (-not $info.Supported) {
            throw (New-PythonRequirementMessage -Detected @("$PythonExe $($info.Version)"))
        }
        return [pscustomobject]@{ Exe = $PythonExe; PrefixArgs = @($PythonPrefixArgs) }
    }
    $detected = New-Object Collections.Generic.List[string]
    foreach ($candidate in @(
        [pscustomobject]@{ Name = "py"; PrefixArgs = @("-3") },
        [pscustomobject]@{ Name = "python"; PrefixArgs = @() }
    )) {
        $command = Get-Command $candidate.Name -ErrorAction SilentlyContinue
        if ($command) {
            $info = Get-PythonCandidateInfo -Exe $command.Source -PrefixArgs $candidate.PrefixArgs
            if ($info.Supported) {
                return [pscustomobject]@{ Exe = $command.Source; PrefixArgs = @($candidate.PrefixArgs) }
            }
            $detected.Add("$($candidate.Name) $($info.Version)")
        }
    }
    throw (New-PythonRequirementMessage -Detected ([string[]]$detected))
}

function Invoke-PythonChecked {
    param([string]$Exe, [string[]]$Arguments, [string]$FailureMessage)
    # pip prints the installation path even when redirected to a legacy code page.
    $previousEncoding = $env:PYTHONIOENCODING
    try {
        $env:PYTHONIOENCODING = "utf-8"
        & $Exe @Arguments
        if ($LASTEXITCODE -ne 0) { throw $FailureMessage }
    } finally {
        $env:PYTHONIOENCODING = $previousEncoding
    }
}

$AppRoot = [IO.Path]::GetFullPath($AppRoot)
if (-not (Test-Path -LiteralPath (Join-Path $AppRoot "pyproject.toml") -PathType Leaf)) {
    throw "Runtime setup requires pyproject.toml under $AppRoot"
}

$python = Find-SupportedPython
$venvPython = Join-Path $AppRoot ".venv\Scripts\python.exe"
if (-not (Test-Path -LiteralPath $venvPython -PathType Leaf)) {
    $venvArgs = @($python.PrefixArgs) + @("-m", "venv", (Join-Path $AppRoot ".venv"))
    Invoke-PythonChecked -Exe $python.Exe -Arguments $venvArgs -FailureMessage "Could not create the version-local Python environment."
} elseif (-not (Test-PythonCandidate -Exe $venvPython -PrefixArgs @())) {
    throw "Existing .venv Python is unsupported; remove .venv and rerun setup."
}

Invoke-PythonChecked -Exe $venvPython -Arguments @("-m", "pip", "install", "--upgrade", "pip") -FailureMessage "Could not prepare pip in the version-local environment."
Invoke-PythonChecked -Exe $venvPython -Arguments @("-m", "pip", "install", $AppRoot) -FailureMessage "Could not install Image Prompt Library into the version-local environment."
$probeLibrary = Join-Path ([IO.Path]::GetTempPath()) ("image-prompt-library-runtime-probe-" + [Guid]::NewGuid().ToString("N"))
$incomingLibrary = $env:IMAGE_PROMPT_LIBRARY_PATH
$incomingProbe = $env:IMAGE_PROMPT_LIBRARY_OFFLINE_PROBE
try {
    $env:IMAGE_PROMPT_LIBRARY_PATH = $probeLibrary
    $env:IMAGE_PROMPT_LIBRARY_OFFLINE_PROBE = $probeLibrary
    Push-Location -LiteralPath $AppRoot
    try {
        Invoke-PythonChecked -Exe $venvPython -Arguments @("-c", "import backend.main, uvicorn") -FailureMessage "The installed runtime could not import Image Prompt Library."
    } finally {
        Pop-Location
    }
} finally {
    $env:IMAGE_PROMPT_LIBRARY_OFFLINE_PROBE = $incomingProbe
    if ($null -eq $incomingLibrary) { Remove-Item Env:IMAGE_PROMPT_LIBRARY_PATH -ErrorAction SilentlyContinue }
    else { $env:IMAGE_PROMPT_LIBRARY_PATH = $incomingLibrary }
    if (Test-Path -LiteralPath $probeLibrary) { Remove-Item -LiteralPath $probeLibrary -Recurse -Force }
}
Write-Output "Runtime setup complete."
