<#
.SYNOPSIS
    Runs the documented Windows one-liner for real: irm <url>/install.ps1 | iex

.DESCRIPTION
    test_installer_smoke.ps1 only parses install.ps1 and does dry runs from a file. This test serves
    the script over HTTP, as GitHub Releases does, and runs the same command as the README, so it
    installs uv and mcp-for-mcp and starts the gateway. The one-liner runs twice: first without uv on
    the PATH, then with the uv that the first run installed. Last, it runs `mcp-for-mcp setup` and the
    command that setup prints for starting the gateway at sign-in.

    It changes the current user's PATH, tools and app configs, so it only runs on a CI machine that
    is thrown away afterwards.

.PARAMETER WheelDir
    Folder with the mcp_for_mcp-*.whl to install.
#>
param(
    [Parameter(Mandatory = $true)]
    [string]$WheelDir
)
$ErrorActionPreference = 'Stop'

if ($env:GITHUB_ACTIONS -ne 'true') {
    throw 'This test really installs MCP for MCP for the current user. It only runs in GitHub Actions.'
}

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$work = Join-Path ([System.IO.Path]::GetTempPath()) ('mfm-oneliner-' + [System.Guid]::NewGuid().ToString('N'))
$site = Join-Path $work 'site'
$cwd = Join-Path $work 'cwd'
$wheel = Get-Item -Path (Join-Path $WheelDir 'mcp_for_mcp-*.whl')
$version = $wheel.Name.Split('-')[1]
# Laid out like GitHub Releases, so the installer downloads the wheel of this commit as users do.
New-Item -ItemType Directory -Path $cwd, (Join-Path $site "v$version") -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $repoRoot 'install\install.ps1') -Destination $site
Copy-Item -LiteralPath $wheel.FullName -Destination (Join-Path $site "v$version")

$listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
$listener.Start()
$port = $listener.LocalEndpoint.Port
$listener.Stop()

# The setup-uv action moves uv's tool folders with UV_* variables. Users do not have those.
Get-ChildItem Env:UV_* | Remove-Item

$binDir = Join-Path $env:USERPROFILE '.local\bin'
$mcpExe = Join-Path $binDir 'mcp-for-mcp.exe'
$python = (Get-Command python).Source
$savedPath = $env:PATH
$server = Start-Process -FilePath $python -PassThru -WindowStyle Hidden `
    -ArgumentList @('-m', 'http.server', $port, '--bind', '127.0.0.1', '--directory', "`"$site`"")
Push-Location $cwd
try {
    $env:PATH = (@($env:PATH.Split(';') | Where-Object {
                $_ -and -not (Test-Path -LiteralPath (Join-Path $_ 'uv.exe'))
            }) -join ';')
    if ($null -ne (Get-Command uv -ErrorAction SilentlyContinue)) {
        throw 'uv is still on the PATH, so the uv download would not be tested.'
    }

    $env:MFM_RELEASE_BASE_URL = "http://127.0.0.1:$port"
    $url = "$env:MFM_RELEASE_BASE_URL/install.ps1"
    for ($i = 0; $i -lt 40; $i++) {
        try { Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 2 | Out-Null; break }
        catch { Start-Sleep -Milliseconds 250 }
    }

    foreach ($run in @('without uv', 'with uv installed')) {
        Write-Output "--- One-liner, $run"
        powershell -NoProfile -ExecutionPolicy Bypass -c "irm $url | iex"
        if ($LASTEXITCODE -ne 0) {
            throw "The one-liner ($run) failed with exit code $LASTEXITCODE."
        }
        if (-not (Test-Path -LiteralPath $mcpExe -PathType Leaf)) {
            throw "The one-liner ($run) did not install $mcpExe."
        }
        $health = Invoke-RestMethod -Uri 'http://127.0.0.1:8765/healthz' -TimeoutSec 5
        if ($health.status -ne 'ok') {
            throw "The gateway is not healthy after the one-liner ($run)."
        }
        $env:PATH = "$binDir;$env:PATH"
    }

    $userPath = [Environment]::GetEnvironmentVariable('Path', [EnvironmentVariableTarget]::User)
    if ($userPath.Split(';') -notcontains $binDir) {
        throw "A new terminal would not find mcp-for-mcp: $binDir is not in the user PATH."
    }

    Write-Output '--- mcp-for-mcp setup'
    & $mcpExe setup --yes
    if ($LASTEXITCODE -ne 0) {
        throw "mcp-for-mcp setup failed with exit code $LASTEXITCODE."
    }

    # The same form as WINDOWS_SERVICE_COMMAND in mcp_for_mcp/cli/service.py.
    Write-Output '--- Start at sign-in'
    powershell -NoProfile -ExecutionPolicy Bypass -c "& ([scriptblock]::Create((irm $url))) -Service"
    if ($LASTEXITCODE -ne 0) {
        throw "Installing with -Service failed with exit code $LASTEXITCODE."
    }
    $task = Get-ScheduledTask -TaskName 'MCP-for-MCP-Gateway'
    if ($task.Actions[0].Execute -ne $mcpExe) {
        throw "The scheduled task runs '$($task.Actions[0].Execute)' instead of '$mcpExe'."
    }
}
finally {
    Pop-Location
    $env:PATH = $savedPath
    Remove-Item Env:MFM_RELEASE_BASE_URL -ErrorAction SilentlyContinue
    Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName 'MCP-for-MCP-Gateway' -Confirm:$false -ErrorAction SilentlyContinue
    Get-Process -Name 'mcp-for-mcp' -ErrorAction SilentlyContinue | Stop-Process -Force
}
Write-Output 'PASS: the one-liner installs, starts the gateway and leads on to setup, and -Service adds the task.'
