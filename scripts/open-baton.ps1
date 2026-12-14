param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$port = 7777
function Test-Baton([int]$port) {
    try {
        $result = Invoke-RestMethod "http://127.0.0.1:$port/local/delegation" -TimeoutSec 2
        return $null -ne $result.runs
    } catch { return $false }
}
if (!(Test-Baton $port)) {
    # An existing team or legacy viewer can keep its port.
    if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { $port = 7787 }
    if (!(Test-Baton $port)) {
        $node = (Get-Command node.exe).Source
        $daemon = Start-Process $node -ArgumentList @('packages/daemon/dist/index.js','start','--port',"$port") -WorkingDirectory $root -WindowStyle Hidden -PassThru
        $ready = $false
        foreach ($attempt in 1..60) {
            if (Test-Baton $port) { $ready = $true; break }
            if ($daemon.HasExited) { break }
            Start-Sleep -Milliseconds 350
        }
        if (!$ready) { throw "The Baton viewer could not start on port $port." }
    }
}
if (!$NoBrowser) { Start-Process "http://127.0.0.1:$port/?launch" }
