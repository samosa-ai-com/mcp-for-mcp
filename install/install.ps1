<#
.SYNOPSIS
    Windows PowerShell 5.1+ installer for MCP for MCP (per-user, no elevation by default).

.DESCRIPTION
    Installs uv (pinned version with fail-closed SHA-256 verification), ensures
    %USERPROFILE%\.local\bin is on the user PATH, installs mcp-for-mcp via
    `uv tool install --python 3.12`, optionally registers a per-user logon
    Scheduled Task (-Service), optionally attempts a Windows Firewall rule for
    port 8765 ONLY when -ForceFirewallRule is explicitly specified, and
    starts the gateway + opens the local UI unless -NoStart is passed. When there is a
    terminal to ask in, it also runs `mcp-for-mcp setup` before it opens the UI.

.PARAMETER NoSetup
    Do not run `mcp-for-mcp setup` after installation.

.PARAMETER Service
    Register a per-user Scheduled Task at logon (no elevation / Limited run level).

.PARAMETER NoStart
    Do not start the gateway or launch the browser after installation.

.PARAMETER ForceFirewallRule
    Explicit opt-in to attempt creating an inbound Windows Firewall rule for TCP port 8765.
    Never triggers silent UAC; fails with an actionable message if access is denied.

.PARAMETER Version
    Target mcp-for-mcp package version when installing from PyPI (default: 1.1.0). Also used for the GitHub Release wheel fallback URL.

.PARAMETER WheelPath
    Optional explicit path to a local mcp_for_mcp-*.whl file.

.PARAMETER Upgrade
    Pass --force to uv tool install to upgrade or reinstall an existing installation.

.PARAMETER DryRun
    Print the resolved installation plan (uv asset URL, checksum, install source,
    Scheduled Task name, privilege boundaries) without making any changes.

.PARAMETER Help
    Display usage information and exit.

.EXAMPLE
    .\install\install.ps1 -DryRun

.EXAMPLE
    .\install\install.ps1 -Service -NoStart
#>
[CmdletBinding()]
param(
    [switch]$NoSetup,
    [switch]$Service,
    [switch]$NoStart,
    [switch]$ForceFirewallRule,
    [string]$Version = '1.1.0',
    [string]$WheelPath = '',
    [switch]$Upgrade,
    [switch]$DryRun,
    [switch]$Help
)

$ErrorActionPreference = 'Stop'

# Pinned uv release and official Windows archive SHA-256 checksums (astral-sh/uv).
$UV_VERSION = '0.13.5'
$UV_SHA256_X64 = 'a38b8d1902b7cfbc76b423ba1bb456f623f42064cdc72628b6075b89afd1019a'
$UV_SHA256_ARM64 = '09f47edf90726084a70f9426f6e3ca4f46e9bf7cbf23b1716ec64d60b055fae3'

$DEFAULT_RELEASE_REPO = 'samosa-ai-com/mcp-for-mcp'
$GATEWAY_PORT = 8765
$GATEWAY_HOST = '127.0.0.1'
$TASK_NAME = 'MCP-for-MCP-Gateway'
$FIREWALL_RULE_NAME = 'MCP for MCP Gateway (TCP 8765)'

function Show-Usage {
    Write-Output @"
MCP for MCP - Windows Installer (PowerShell 5.1+ compatible, per-user, no UAC by default)

Usage:
  install.ps1 [-NoSetup] [-Service] [-NoStart] [-ForceFirewallRule] [-Version <ver>] [-WheelPath <path>] [-Upgrade] [-DryRun] [-Help]

Parameters:
  -NoSetup            Do not run 'mcp-for-mcp setup' after installing.
  -Service            Register a per-user Scheduled Task ($TASK_NAME) at logon, without running setup.
  -NoStart            Skip starting the gateway, running setup and opening the browser.
  -ForceFirewallRule  Explicitly attempt to add an inbound firewall rule for port $GATEWAY_PORT.
  -Version <ver>      mcp-for-mcp version for GitHub Release wheel and PyPI fallback (default: $Version).
  -WheelPath <path>   Install from an explicit local .whl file (overrides ./dist/*.whl, GitHub Release, and PyPI).
  -Upgrade            Pass --force to uv tool install to upgrade/reinstall an existing install.
  -DryRun             Print the installation plan without modifying the system.
  -Help               Show this help message and exit.

Environment overrides:
  MFM_WHEEL             Path to a local mcp_for_mcp-*.whl file (-WheelPath takes precedence).
  MFM_RELEASE_REPO      GitHub owner/repo for release wheel fallback (default: $DEFAULT_RELEASE_REPO).
  MFM_RELEASE_BASE_URL  Override release download base URL (default: https://github.com/<repo>/releases/download).
"@
}

function Get-TargetArchitecture {
    # Prefer PROCESSOR_ARCHITEW6432 in case a 32-bit PowerShell host is running on 64-bit Windows.
    $rawArch = $env:PROCESSOR_ARCHITEW6432
    if ([string]::IsNullOrWhiteSpace($rawArch)) {
        $rawArch = $env:PROCESSOR_ARCHITECTURE
    }
    if ([string]::IsNullOrWhiteSpace($rawArch)) {
        throw 'Unable to determine processor architecture from PROCESSOR_ARCHITECTURE.'
    }

    switch ($rawArch.ToUpperInvariant()) {
        'AMD64' { return 'x86_64' }
        'X86_64' { return 'x86_64' }
        'ARM64' { return 'aarch64' }
        'AARCH64' { return 'aarch64' }
        default { throw "Unsupported Windows architecture '$rawArch'. Only x86_64 (AMD64) and ARM64 are supported." }
    }
}

function Get-UvReleaseSpec {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Arch
    )

    if ($Arch -eq 'x86_64') {
        $assetName = 'uv-x86_64-pc-windows-msvc.zip'
        $expectedSha256 = $UV_SHA256_X64
    }
    elseif ($Arch -eq 'aarch64') {
        $assetName = 'uv-aarch64-pc-windows-msvc.zip'
        $expectedSha256 = $UV_SHA256_ARM64
    }
    else {
        throw "Unsupported architecture for uv download: $Arch"
    }

    $baseUrl = "https://github.com/astral-sh/uv/releases/download/$UV_VERSION"
    return @{
        Version        = $UV_VERSION
        Arch           = $Arch
        AssetName      = $assetName
        AssetUrl       = "$baseUrl/$assetName"
        ChecksumUrl    = "$baseUrl/$assetName.sha256"
        ExpectedSha256 = $expectedSha256.ToLowerInvariant()
    }
}

function Get-ReleaseWheelSpec {
    param(
        [Parameter(Mandatory = $true)]
        [string]$PackageVersion
    )

    $releaseRepo = $env:MFM_RELEASE_REPO
    if ([string]::IsNullOrWhiteSpace($releaseRepo)) {
        $releaseRepo = $DEFAULT_RELEASE_REPO
    }

    $baseUrl = $env:MFM_RELEASE_BASE_URL
    if ([string]::IsNullOrWhiteSpace($baseUrl)) {
        $baseUrl = "https://github.com/$releaseRepo/releases/download"
    }
    $baseUrl = $baseUrl.TrimEnd('/')

    $wheelName = "mcp_for_mcp-$PackageVersion-py3-none-any.whl"
    return @{
        WheelName  = $wheelName
        WheelUrl   = "$baseUrl/v$PackageVersion/$wheelName"
        PyPiTarget = "mcp-for-mcp==$PackageVersion"
    }
}

function Test-ValidWheelFile {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path
    )

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return $false
    }
    $item = Get-Item -LiteralPath $Path
    if ($item.Length -lt 4) {
        return $false
    }
    $stream = [System.IO.File]::OpenRead($Path)
    try {
        $header = New-Object byte[] 4
        $read = $stream.Read($header, 0, 4)
        if ($read -ne 4 -or -not ($header[0] -eq 0x50 -and $header[1] -eq 0x4B -and $header[2] -eq 0x03 -and $header[3] -eq 0x04)) {
            return $false
        }
    }
    finally {
        $stream.Dispose()
    }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = $null
    try {
        $zip = [System.IO.Compression.ZipFile]::OpenRead($Path)
        return ($zip.Entries.Count -gt 0)
    }
    catch {
        return $false
    }
    finally {
        if ($null -ne $zip) {
            $zip.Dispose()
        }
    }
}

function Resolve-InstallSource {
    param(
        [string]$ExplicitWheelPath,
        [Parameter(Mandatory = $true)]
        [string]$PackageVersion
    )

    # Source resolution order:
    #   1. Explicit -WheelPath parameter (fail closed if missing)
    #   2. Local ./dist/*.whl beside the script (repo root) or current working directory
    #   3. GitHub Release wheel (v<Version>/mcp_for_mcp-<Version>-py3-none-any.whl)
    #   4. PyPI mcp-for-mcp==<Version> fallback if the GitHub Release download fails
    if (-not [string]::IsNullOrWhiteSpace($ExplicitWheelPath)) {
        if (-not (Test-Path -LiteralPath $ExplicitWheelPath -PathType Leaf)) {
            throw "Specified -WheelPath does not exist: $ExplicitWheelPath"
        }
        $resolved = (Resolve-Path -LiteralPath $ExplicitWheelPath).Path
        return @{
            Kind   = 'wheel-param'
            Target = $resolved
            Note   = 'Explicit -WheelPath parameter'
        }
    }

    $candidateDirs = @()
    if (-not [string]::IsNullOrWhiteSpace($PSScriptRoot)) {
        $repoDist = Join-Path (Split-Path -Parent $PSScriptRoot) 'dist'
        $candidateDirs += $repoDist
        $besideDist = Join-Path $PSScriptRoot 'dist'
        $candidateDirs += $besideDist
    }
    $cwdDist = Join-Path (Get-Location).Path 'dist'
    $candidateDirs += $cwdDist

    foreach ($dir in ($candidateDirs | Select-Object -Unique)) {
        if (Test-Path -LiteralPath $dir -PathType Container) {
            $wheels = @(Get-ChildItem -LiteralPath $dir -Filter 'mcp_for_mcp-*.whl' -File | Sort-Object LastWriteTime -Descending)
            if ($wheels.Count -gt 0) {
                $preferred = $wheels[0]
                return @{
                    Kind   = 'local-dist-wheel'
                    Target = $preferred.FullName
                    Note   = "Discovered wheel in $dir"
                }
            }
        }
    }

    $releaseSpec = Get-ReleaseWheelSpec -PackageVersion $PackageVersion
    return @{
        Kind           = 'github-release'
        Target         = $releaseSpec.WheelUrl
        WheelName      = $releaseSpec.WheelName
        FallbackTarget = $releaseSpec.PyPiTarget
        Note           = "GitHub Release wheel (falls back to $($releaseSpec.PyPiTarget) on PyPI if download fails)"
    }
}

function Ensure-UserPathContains {
    param(
        [Parameter(Mandatory = $true)]
        [string]$BinDir
    )

    # PRIVILEGE BOUNDARY: Modifies HKCU\Environment (EnvironmentTarget::User) only.
    # Never modifies Machine PATH, so no Administrator elevation or UAC is required.
    $normalizedTarget = $BinDir.TrimEnd('\')
    $currentUserPath = [Environment]::GetEnvironmentVariable('Path', [EnvironmentVariableTarget]::User)
    $segments = @()
    if (-not [string]::IsNullOrWhiteSpace($currentUserPath)) {
        $segments = @($currentUserPath.Split(';') | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    }

    $alreadyPresent = $false
    foreach ($seg in $segments) {
        if ($seg.TrimEnd('\').Equals($normalizedTarget, [StringComparison]::OrdinalIgnoreCase)) {
            $alreadyPresent = $true
            break
        }
    }

    if (-not $alreadyPresent) {
        $updatedSegments = @($segments + $normalizedTarget)
        $newUserPath = [string]::Join(';', $updatedSegments)
        [Environment]::SetEnvironmentVariable('Path', $newUserPath, [EnvironmentVariableTarget]::User)
        Write-Output "Added '$normalizedTarget' to User PATH."
    }
    else {
        Write-Output "User PATH already contains '$normalizedTarget'."
    }

    # Also ensure the current PowerShell process can invoke uv / mcp-for-mcp immediately.
    $rawProcPath = if ($null -eq $env:PATH) { '' } else { $env:PATH }
    $procSegments = @($rawProcPath.Split(';') | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $inProc = $false
    foreach ($seg in $procSegments) {
        if ($seg.TrimEnd('\').Equals($normalizedTarget, [StringComparison]::OrdinalIgnoreCase)) {
            $inProc = $true
            break
        }
    }
    if (-not $inProc) {
        $env:PATH = "$normalizedTarget;$env:PATH"
    }
}

function Install-PinnedUvIfMissing {
    param(
        [Parameter(Mandatory = $true)]
        [hashtable]$UvSpec,
        [Parameter(Mandatory = $true)]
        [string]$LocalBinDir
    )

    # The caller uses the output of this function as the path to uv, so messages go to Write-Host.
    $existingUv = Get-Command uv -ErrorAction SilentlyContinue
    $targetUvExe = Join-Path $LocalBinDir 'uv.exe'
    if ($null -ne $existingUv) {
        Write-Host "uv already available at $($existingUv.Source); skipping download."
        return $existingUv.Source
    }
    if (Test-Path -LiteralPath $targetUvExe -PathType Leaf) {
        Write-Host "uv already installed at $targetUvExe; skipping download."
        return $targetUvExe
    }

    # Windows PowerShell 5.1 defaults may omit TLS 1.2; enable it explicitly for GitHub HTTPS.
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    if (-not (Test-Path -LiteralPath $LocalBinDir -PathType Container)) {
        New-Item -ItemType Directory -Path $LocalBinDir -Force | Out-Null
    }

    $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("mfm-uv-" + [System.Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null

    try {
        $zipPath = Join-Path $tempRoot $UvSpec.AssetName
        $shaPath = Join-Path $tempRoot ($UvSpec.AssetName + '.sha256')
        $extractDir = Join-Path $tempRoot 'extract'

        Write-Host "Downloading uv $($UvSpec.Version) ($($UvSpec.Arch)) from $($UvSpec.AssetUrl)..."
        Invoke-WebRequest -Uri $UvSpec.AssetUrl -OutFile $zipPath -UseBasicParsing
        Invoke-WebRequest -Uri $UvSpec.ChecksumUrl -OutFile $shaPath -UseBasicParsing

        # Fail closed: verify downloaded archive against BOTH the official .sha256 file and pinned hash.
        $shaContent = (Get-Content -LiteralPath $shaPath -Raw).Trim()
        $shaMatch = [regex]::Match($shaContent, '^([0-9a-fA-F]{64})\b')
        if (-not $shaMatch.Success) {
            throw "Official checksum file at $($UvSpec.ChecksumUrl) did not contain a valid SHA-256 digest."
        }
        $remoteSha256 = $shaMatch.Groups[1].Value.ToLowerInvariant()
        if ($remoteSha256 -ne $UvSpec.ExpectedSha256) {
            throw "Remote SHA-256 ($remoteSha256) does not match pinned expected SHA-256 ($($UvSpec.ExpectedSha256)). Aborting."
        }

        $actualSha256 = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualSha256 -ne $UvSpec.ExpectedSha256) {
            throw "Downloaded archive SHA-256 ($actualSha256) does not match expected ($($UvSpec.ExpectedSha256)). Aborting."
        }

        Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
        $uvFound = Get-ChildItem -LiteralPath $extractDir -Filter 'uv.exe' -Recurse -File | Select-Object -First 1
        if ($null -eq $uvFound) {
            throw "uv.exe was not found inside downloaded archive $($UvSpec.AssetName)."
        }
        Copy-Item -LiteralPath $uvFound.FullName -Destination $targetUvExe -Force

        $uvxFound = Get-ChildItem -LiteralPath $extractDir -Filter 'uvx.exe' -Recurse -File | Select-Object -First 1
        if ($null -ne $uvxFound) {
            Copy-Item -LiteralPath $uvxFound.FullName -Destination (Join-Path $LocalBinDir 'uvx.exe') -Force
        }

        Write-Host "Verified SHA-256 ($actualSha256) and installed uv to $targetUvExe."
        return $targetUvExe
    }
    finally {
        if (Test-Path -LiteralPath $tempRoot) {
            Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Register-PerUserScheduledTask {
    param(
        [Parameter(Mandatory = $true)]
        [string]$ExecutablePath
    )

    # PRIVILEGE BOUNDARY: Registers a per-user Scheduled Task with RunLevel Limited.
    # Runs at logon under the current user account with zero UAC / elevation required.
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    # Loopback-only by default (127.0.0.1:8765). Bare `serve` honors persisted
    # app_settings bind/TLS values and MFM_* env overrides on every start.
    $action = New-ScheduledTaskAction -Execute $ExecutablePath -Argument 'serve'
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -RestartCount 3 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -StartWhenAvailable
    $principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited

    Register-ScheduledTask `
        -TaskName $TASK_NAME `
        -Action $action `
        -Trigger $trigger `
        -Settings $settings `
        -Principal $principal `
        -Description 'MCP for MCP single-endpoint LAN MCP gateway (per-user)' `
        -Force | Out-Null

    Write-Output "Registered per-user Scheduled Task '$TASK_NAME' for '$currentUser' (RunLevel Limited)."
}

function Ensure-FirewallRuleOptIn {
    # PRIVILEGE BOUNDARY: Creating an inbound Windows Firewall rule normally requires
    # Administrator privileges. We NEVER silently elevate or prompt UAC; if denied,
    # we fail honestly with instructions for the user.
    $existing = Get-NetFirewallRule -DisplayName $FIREWALL_RULE_NAME -ErrorAction SilentlyContinue
    if ($null -ne $existing) {
        Write-Output "Firewall rule '$FIREWALL_RULE_NAME' already exists."
        return
    }

    try {
        New-NetFirewallRule `
            -DisplayName $FIREWALL_RULE_NAME `
            -Direction Inbound `
            -Action Allow `
            -Protocol TCP `
            -LocalPort $GATEWAY_PORT `
            -Profile Private | Out-Null
        Write-Output "Created Windows Firewall inbound rule '$FIREWALL_RULE_NAME' for TCP/$GATEWAY_PORT (Private profile)."
    }
    catch {
        throw "Failed to create Windows Firewall rule '$FIREWALL_RULE_NAME' (Administrator privileges are typically required; no silent UAC is attempted). Re-run from an elevated PowerShell prompt if you want LAN access, or omit -ForceFirewallRule for loopback-only use. Details: $($_.Exception.Message)"
    }
}

function Wait-GatewayHealthy {
    param(
        [Parameter(Mandatory = $true)]
        [string]$HealthUrl,
        [int]$TimeoutSeconds = 30
    )

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        try {
            $resp = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2
            if ($null -ne $resp -and $resp.status -eq 'ok') {
                return $true
            }
        }
        catch {
            Start-Sleep -Milliseconds 500
        }
    }
    return $false
}

function Get-BestEffortLanUrls {
    param(
        [int]$Port
    )

    $urls = @()
    try {
        $hostName = [System.Net.Dns]::GetHostName()
        $addresses = [System.Net.Dns]::GetHostAddresses($hostName)
        foreach ($addr in $addresses) {
            if ($addr.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) {
                $ip = $addr.IPAddressToString
                if (-not $ip.StartsWith('127.') -and -not $ip.StartsWith('169.254.')) {
                    $urls += "http://${ip}:${Port}"
                }
            }
        }
    }
    catch {
        # Best-effort only; ignore DNS/interface enumeration failures.
    }
    return @($urls | Select-Object -Unique)
}

if ($Help) {
    Show-Usage
    exit 0
}

$arch = Get-TargetArchitecture
$uvSpec = Get-UvReleaseSpec -Arch $arch
$localBinDir = Join-Path $env:USERPROFILE '.local\bin'
if ([string]::IsNullOrWhiteSpace($WheelPath) -and -not [string]::IsNullOrWhiteSpace($env:MFM_WHEEL)) {
    $WheelPath = $env:MFM_WHEEL
}
# Setup asks questions, so it needs a terminal.
$runSetup = -not ($NoSetup -or $Service -or $NoStart -or $Upgrade) -and
    -not ([Console]::IsInputRedirected -or [Console]::IsOutputRedirected)
$sourceSpec = Resolve-InstallSource -ExplicitWheelPath $WheelPath -PackageVersion $Version

if ($DryRun) {
    Write-Output '=== MCP for MCP Windows Installer Dry-Run Plan ==='
    Write-Output "Architecture        : $arch"
    Write-Output "uv Version          : $($uvSpec.Version)"
    Write-Output "uv Asset URL        : $($uvSpec.AssetUrl)"
    Write-Output "uv Checksum URL     : $($uvSpec.ChecksumUrl)"
    Write-Output "uv Expected SHA256  : $($uvSpec.ExpectedSha256)"
    Write-Output "User Bin Dir        : $localBinDir"
    Write-Output "Install Source Kind : $($sourceSpec.Kind)"
    Write-Output "Install Target      : $($sourceSpec.Target)"
    if ($sourceSpec.Kind -eq 'github-release') {
        Write-Output "PyPI Fallback       : $($sourceSpec.FallbackTarget)"
    }
    Write-Output "Install Note        : $($sourceSpec.Note)"
    Write-Output "Upgrade (-Upgrade)  : $($Upgrade.IsPresent)"
    Write-Output "Scheduled Task (-Service) : $($Service.IsPresent) (TaskName: $TASK_NAME, per-user Limited)"
    Write-Output "Firewall Rule (-ForceFirewallRule) : $($ForceFirewallRule.IsPresent) (Rule: $FIREWALL_RULE_NAME, opt-in only)"
    Write-Output "Run Setup           : $runSetup"
    Write-Output "Start & Browser     : $(-not $NoStart.IsPresent) (http://${GATEWAY_HOST}:${GATEWAY_PORT})"
    exit 0
}

$uvExe = Install-PinnedUvIfMissing -UvSpec $uvSpec -LocalBinDir $localBinDir
Ensure-UserPathContains -BinDir $localBinDir

$mcpExe = Join-Path $localBinDir 'mcp-for-mcp.exe'
$alreadyInstalled = $false
if ($sourceSpec.Kind -eq 'github-release' -and -not $Upgrade -and (Test-Path -LiteralPath $mcpExe -PathType Leaf)) {
    # uv would install the same version again, and that fails while the gateway runs: Windows locks its files.
    $alreadyInstalled = (& $mcpExe --version | Select-Object -Last 1) -eq "mcp-for-mcp $Version"
}

$releaseTempRoot = $null
$releaseWheelPath = $null
try {
    $installTarget = $sourceSpec.Target
    $installKind = $sourceSpec.Kind

    if ($sourceSpec.Kind -eq 'github-release' -and -not $alreadyInstalled) {
        # Windows PowerShell 5.1 defaults may omit TLS 1.2 even when uv was already installed.
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        $releaseTempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("mfm-whl-" + [System.Guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $releaseTempRoot -Force | Out-Null
        $releaseWheelPath = Join-Path $releaseTempRoot $sourceSpec.WheelName

        try {
            Write-Output "Downloading GitHub Release wheel from $($sourceSpec.Target)..."
            Invoke-WebRequest -Uri $sourceSpec.Target -OutFile $releaseWheelPath -UseBasicParsing -ErrorAction Stop
            if (-not (Test-ValidWheelFile -Path $releaseWheelPath)) {
                throw 'Downloaded file was empty or not a valid wheel archive.'
            }
            $installTarget = $releaseWheelPath
            $installKind = 'github-release-wheel'
        }
        catch {
            Write-Warning "Failed to download GitHub Release wheel from $($sourceSpec.Target): $($_.Exception.Message). Falling back to PyPI pin ($($sourceSpec.FallbackTarget))."
            if ($null -ne $releaseWheelPath -and (Test-Path -LiteralPath $releaseWheelPath)) {
                Remove-Item -LiteralPath $releaseWheelPath -Force -ErrorAction SilentlyContinue
            }
            $installTarget = $sourceSpec.FallbackTarget
            $installKind = 'pypi'
        }
    }

    if ($alreadyInstalled) {
        Write-Output "mcp-for-mcp $Version is already installed; skipping."
    }
    else {
        $installArgs = @('tool', 'install', '--python', '3.12')
        if ($Upgrade) {
            $installArgs += '--force'
        }
        $installArgs += $installTarget

        Write-Output "Installing mcp-for-mcp ($installKind) via uv $($installArgs -join ' ')..."
        & $uvExe @installArgs
        if ($LASTEXITCODE -ne 0) {
            if ($installKind -eq 'pypi') {
                throw "uv tool install failed for '$installTarget' from PyPI after GitHub Release wheel fallback (exit code $LASTEXITCODE). Verify release availability on GitHub Releases or PyPI, build a local wheel, or pass -WheelPath."
            }
            if (-not $Upgrade) {
                throw "uv tool install failed with exit code $LASTEXITCODE. For upgrades or reinstalls, re-run with -Upgrade."
            }
            throw "uv tool install failed with exit code $LASTEXITCODE."
        }
    }
}
finally {
    if ($null -ne $releaseTempRoot -and (Test-Path -LiteralPath $releaseTempRoot)) {
        Remove-Item -LiteralPath $releaseTempRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}

if (-not (Test-Path -LiteralPath $mcpExe -PathType Leaf)) {
    $cmd = Get-Command mcp-for-mcp -ErrorAction SilentlyContinue
    if ($null -ne $cmd) {
        $mcpExe = $cmd.Source
    }
    else {
        throw "mcp-for-mcp.exe was not found in '$localBinDir' or PATH after installation."
    }
}

if ($Service) {
    Register-PerUserScheduledTask -ExecutablePath $mcpExe
}

if ($ForceFirewallRule) {
    Ensure-FirewallRuleOptIn
}

$localUrl = "http://${GATEWAY_HOST}:${GATEWAY_PORT}"
$healthUrl = "$localUrl/healthz"

if (-not $NoStart) {
    $alreadyHealthy = $false
    try {
        $probe = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
        if ($null -ne $probe -and $probe.status -eq 'ok') {
            $alreadyHealthy = $true
        }
    }
    catch {
        $alreadyHealthy = $false
    }

    if (-not $alreadyHealthy) {
        if ($Service) {
            Write-Output "Starting Scheduled Task '$TASK_NAME'..."
            Start-ScheduledTask -TaskName $TASK_NAME
        }
        else {
            Write-Output "Starting gateway process ($mcpExe serve)..."
            Start-Process -FilePath $mcpExe -ArgumentList @('serve') -WindowStyle Hidden | Out-Null
        }

        if (-not (Wait-GatewayHealthy -HealthUrl $healthUrl -TimeoutSeconds 30)) {
            throw "Gateway did not become healthy at $healthUrl within 30 seconds."
        }
    }

    if ($runSetup) {
        Write-Output ''
        # Not called with &: inside `irm ... | iex` the questions would go into the pipeline.
        $setup = Start-Process -FilePath $mcpExe -ArgumentList @('setup') -NoNewWindow -Wait -PassThru
        if ($setup.ExitCode -ne 0) {
            throw 'mcp-for-mcp is installed, but setup did not finish (see above). Run it again with: mcp-for-mcp setup'
        }
        Write-Output ''
    }

    Write-Output "Opening browser at $localUrl..."
    Start-Process $localUrl | Out-Null
}

Write-Output ''
Write-Output 'MCP for MCP installation complete.'
Write-Output "Local UI / Endpoint : $localUrl"
$lanUrls = Get-BestEffortLanUrls -Port $GATEWAY_PORT
foreach ($lanUrl in $lanUrls) {
    Write-Output "LAN URL (best-effort): $lanUrl (requires --lan / 0.0.0.0 bind + firewall opt-in)"
}
