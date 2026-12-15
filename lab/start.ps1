<#
.SYNOPSIS
  Starts HookMe and opens it in your browser.
.PARAMETER Demo
  Offline demo catalog (generated tones) to try the app without network or accounts. Separate data folder.
.PARAMETER Lan
  Wi-Fi mode: lets your phone (same Wi-Fi) use HookMe. Prints the address and a PIN.
.PARAMETER Test
  Runs the C# test suite (and the JS tests if Node.js is installed) instead of starting the app.
#>
param([switch]$Demo, [switch]$Test, [switch]$Lan)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$sdks = if (Get-Command dotnet -ErrorAction SilentlyContinue) { & dotnet --list-sdks 2>$null } else { @() }
if (-not ($sdks | Where-Object { $_ -match '^(\d+)\.' -and [int]$Matches[1] -ge 10 })) {
    Write-Host ".NET 10 SDK not found. Install it with:" -ForegroundColor Yellow
    Write-Host "  winget install Microsoft.DotNet.SDK.10" -ForegroundColor Yellow
    Write-Host "Then close and reopen PowerShell so it can find 'dotnet'." -ForegroundColor Yellow
    exit 1
}

if ($Test) {
    & dotnet run --project tests/HookMe.Tests -c Release
    $failed = $LASTEXITCODE
    if (Get-Command node -ErrorAction SilentlyContinue) { & node --test tests/js/window.test.mjs; $failed += $LASTEXITCODE }
    exit $failed
}

$url = 'http://127.0.0.1:5178'
$runArgs = @('run', '--project', 'src/HookMe', '-c', 'Release')
$appArgs = @()
if ($Demo) { $appArgs += '--demo' }
if ($Lan) { $appArgs += '--lan' }
if ($appArgs.Count) { $runArgs += @('--') + $appArgs }

# Open the browser once the server answers (first build takes ~20 s).
Start-Job -ScriptBlock {
    param($u)
    for ($i = 0; $i -lt 90; $i++) {
        try { Invoke-WebRequest "$u/api/state" -UseBasicParsing -TimeoutSec 2 | Out-Null; Start-Process $u; return } catch { Start-Sleep 1 }
    }
} -ArgumentList $url | Out-Null

Write-Host "HookMe starting on $url  (Ctrl+C to stop)" -ForegroundColor Cyan
& dotnet @runArgs
