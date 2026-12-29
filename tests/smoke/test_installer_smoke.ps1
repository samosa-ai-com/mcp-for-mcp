<#
.SYNOPSIS
    Smoke tests for install/install.ps1 (PowerShell 5.1+ compatible, zero system mutations).

.DESCRIPTION
    1. Parses install/install.ps1 with [System.Management.Automation.Language.Parser]::ParseFile
       and asserts zero syntax/parse errors.
    2. Runs install.ps1 -Help and verifies documented parameters.
    3. Runs install.ps1 -DryRun (with -Service / -ForceFirewallRule) and verifies
       uv asset URL, pinned SHA-256, install source resolution, and Scheduled Task name
       are printed without performing any system mutations.
#>
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$installerPath = Join-Path (Join-Path $repoRoot 'install') 'install.ps1'

if (-not (Test-Path -LiteralPath $installerPath -PathType Leaf)) {
    throw "Installer not found at $installerPath"
}

Write-Output "[1/3] Parsing $installerPath..."
$tokens = $null
$parseErrors = $null
[void][System.Management.Automation.Language.Parser]::ParseFile($installerPath, [ref]$tokens, [ref]$parseErrors)
if ($null -ne $parseErrors -and $parseErrors.Count -gt 0) {
    $details = ($parseErrors | ForEach-Object { "$($_.Extent.StartLineNumber):$($_.Extent.StartColumnNumber) $($_.Message)" }) -join "`n"
    throw "PowerShell parse errors in ${installerPath}:`n$details"
}
Write-Output 'PASS: Parser.ParseFile reported 0 errors.'

Write-Output '[2/3] Checking -Help output...'
$helpOut = (& $installerPath -Help | Out-String)
foreach ($expectedFlag in @('-Service', '-NoStart', '-ForceFirewallRule', '-Version', '-WheelPath', '-DryRun')) {
    if ($helpOut -notmatch [regex]::Escape($expectedFlag)) {
        throw "Expected flag '$expectedFlag' missing from -Help output."
    }
}
Write-Output 'PASS: -Help output includes all expected parameters.'

Write-Output '[3/3] Checking -DryRun plan output...'
$savedArch = $env:PROCESSOR_ARCHITECTURE
$savedUserProfile = $env:USERPROFILE
try {
    if ([string]::IsNullOrWhiteSpace($env:PROCESSOR_ARCHITECTURE)) {
        $env:PROCESSOR_ARCHITECTURE = 'AMD64'
    }
    if ([string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        $env:USERPROFILE = $HOME
    }

    $dryRunOut = (& $installerPath -DryRun -Service -NoStart -ForceFirewallRule | Out-String)
    foreach ($needle in @(
            'github.com/astral-sh/uv/releases/download/',
            'uv Expected SHA256',
            'Install Source Kind',
            'MCP-for-MCP-Gateway',
            'Firewall Rule (-ForceFirewallRule) : True'
        )) {
        if ($dryRunOut -notmatch [regex]::Escape($needle)) {
            throw "Expected '$needle' missing from -DryRun output.`nActual output:`n$dryRunOut"
        }
    }
}
finally {
    $env:PROCESSOR_ARCHITECTURE = $savedArch
    $env:USERPROFILE = $savedUserProfile
}
Write-Output 'PASS: -DryRun plan verified with zero mutations.'

Write-Output '[4/5] Checking -DryRun with -WheelPath and without -Service/-ForceFirewallRule...'
$tempWheel = Join-Path ([System.IO.Path]::GetTempPath()) ("mfm-smoke-" + [System.Guid]::NewGuid().ToString('N') + '.whl')
try {
    Set-Content -LiteralPath $tempWheel -Value 'dummy-wheel-placeholder' -Encoding Ascii
    $wheelDryOut = (& $installerPath -DryRun -WheelPath $tempWheel | Out-String)
    foreach ($needle in @(
            'Install Source Kind : wheel-param',
            'Firewall Rule (-ForceFirewallRule) : False'
        )) {
        if ($wheelDryOut -notmatch [regex]::Escape($needle)) {
            throw "Expected '$needle' missing from -WheelPath -DryRun output.`nActual output:`n$wheelDryOut"
        }
    }
}
finally {
    if (Test-Path -LiteralPath $tempWheel -PathType Leaf) {
        Remove-Item -LiteralPath $tempWheel -Force
    }
}
Write-Output 'PASS: -DryRun -WheelPath resolution verified.'

Write-Output '[5/5] Checking unknown parameter rejection and optional ScriptAnalyzer...'
$unknownFailed = $false
try {
    & $installerPath -DefinitelyUnknownFlag | Out-Null
}
catch {
    $unknownFailed = $true
}
if (-not $unknownFailed) {
    throw 'Expected unknown parameter -DefinitelyUnknownFlag to fail.'
}

if ($null -ne (Get-Command Invoke-ScriptAnalyzer -ErrorAction SilentlyContinue)) {
    $findings = Invoke-ScriptAnalyzer -Path $installerPath -Severity Error
    if ($null -ne $findings -and $findings.Count -gt 0) {
        $formatted = ($findings | ForEach-Object { "$($_.Line):$($_.Column) $($_.RuleName) $($_.Message)" }) -join "`n"
        throw "Invoke-ScriptAnalyzer reported errors:`n$formatted"
    }
    Write-Output 'PASS: Invoke-ScriptAnalyzer reported 0 Error findings.'
}
else {
    Write-Output 'INFO: PSScriptAnalyzer not installed; skipping Invoke-ScriptAnalyzer.'
}
$installerText = Get-Content -LiteralPath $installerPath -Raw
if ($installerText -notmatch 'New-ScheduledTaskAction\s+-Execute\s+\$ExecutablePath\s+-Argument\s+''serve''') {
    throw "Expected Register-PerUserScheduledTask to invoke bare 'serve' without --host/--port."
}
if ($installerText -notmatch 'Start-Process\s+-FilePath\s+\$mcpExe\s+-ArgumentList\s+@\(''serve''\)') {
    throw "Expected immediate gateway start to invoke bare @('serve') without --host/--port."
}
if ($installerText -match 'serve[^\r\n]*--(host|port)') {
    throw "install.ps1 must not pin --host or --port on default 'serve' invocations."
}
Write-Output 'PASS: Scheduled Task and Start-Process use bare serve without --host/--port.'

Write-Output '[6/6] Checking GitHub Release wheel fallback (dry-run + static)...'
$tempRemoteDir = Join-Path ([System.IO.Path]::GetTempPath()) ("mfm-remote-" + [System.Guid]::NewGuid().ToString('N'))
$savedArchRelease = $env:PROCESSOR_ARCHITECTURE
$savedUserProfileRelease = $env:USERPROFILE
try {
    New-Item -ItemType Directory -Path $tempRemoteDir -Force | Out-Null
    $standaloneInstaller = Join-Path $tempRemoteDir 'install.ps1'
    Copy-Item -LiteralPath $installerPath -Destination $standaloneInstaller -Force
    if ([string]::IsNullOrWhiteSpace($env:PROCESSOR_ARCHITECTURE)) {
        $env:PROCESSOR_ARCHITECTURE = 'AMD64'
    }
    if ([string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        $env:USERPROFILE = $HOME
    }

    Push-Location $tempRemoteDir
    try {
        $releaseDryOut = (& $standaloneInstaller -DryRun | Out-String)
        foreach ($needle in @(
                'Install Source Kind : github-release',
                'https://github.com/samosa-ai-com/mcp-for-mcp/releases/download/v',
                'py3-none-any.whl',
                'PyPI Fallback       : mcp-for-mcp=='
            )) {
            if ($releaseDryOut -notmatch [regex]::Escape($needle)) {
                throw "Expected '$needle' missing from standalone -DryRun output.`nActual output:`n$releaseDryOut"
            }
        }

        $overrideDryOut = (& $standaloneInstaller -DryRun -Version '9.9.9-test' | Out-String)
        foreach ($needle in @(
                'https://github.com/samosa-ai-com/mcp-for-mcp/releases/download/v9.9.9-test/mcp_for_mcp-9.9.9-test-py3-none-any.whl',
                'PyPI Fallback       : mcp-for-mcp==9.9.9-test'
            )) {
            if ($overrideDryOut -notmatch [regex]::Escape($needle)) {
                throw "Expected '$needle' missing from overridden -Version -DryRun output.`nActual output:`n$overrideDryOut"
            }
        }
    }
    finally {
        Pop-Location
    }
}
finally {
    $env:PROCESSOR_ARCHITECTURE = $savedArchRelease
    $env:USERPROFILE = $savedUserProfileRelease
    if (Test-Path -LiteralPath $tempRemoteDir) {
        Remove-Item -LiteralPath $tempRemoteDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

foreach ($pattern in @(
        "DEFAULT_RELEASE_REPO\s*=\s*'samosa-ai-com/mcp-for-mcp'",
        'mcp_for_mcp-\$PackageVersion-py3-none-any\.whl',
        'Invoke-WebRequest[^\r\n]*-UseBasicParsing',
        'Test-ValidWheelFile',
        'Write-Warning[^\r\n]*Falling back to PyPI pin',
        'Remove-Item[^\r\n]*\$releaseTempRoot'
    )) {
    if ($installerText -notmatch $pattern) {
        throw "Expected pattern '$pattern' missing from install.ps1."
    }
}
if ($installerText -match '(published in M6|before M6)') {
    throw 'install.ps1 still contains stale M6 release wording.'
}
Write-Output 'PASS: GitHub Release wheel fallback verified.'

Write-Output 'PASS: All PowerShell installer smoke checks passed.'
