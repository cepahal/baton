[CmdletBinding()]
param(
    [ValidateSet('baton', 'santaro', 'keegan')]
    [string[]]$Only,
    [switch]$NoRestart,
    [switch]$Quiet
)

$ErrorActionPreference = 'Stop'

$batonRepo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$batonInstallDir = Join-Path $env:LOCALAPPDATA 'Programs\Baton'
$logDir = Join-Path $env:LOCALAPPDATA 'baton'
$logPath = Join-Path $logDir 'update.log'
$lockPath = Join-Path ([IO.Path]::GetTempPath()) 'baton-update.lock'

New-Item -ItemType Directory -Force -Path $logDir | Out-Null

function Write-Log {
    param(
        [string]$Message,
        [ValidateSet('INFO', 'WARN', 'ERROR')]
        [string]$Level = 'INFO'
    )
    $line = '[{0}] [{1}] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Level, $Message
    Add-Content -LiteralPath $script:logPath -Value $line -Encoding UTF8
    if ($Level -eq 'WARN') {
        Write-Warning $Message
    } elseif ($Level -eq 'ERROR') {
        Write-Error $Message -ErrorAction Continue
    } elseif (-not $script:Quiet) {
        Write-Output $Message
    }
}

function Get-AgentlinkServicesDir {
    if ($env:AGENTLINK_HOME -and $env:AGENTLINK_HOME.Trim()) {
        return Join-Path $env:AGENTLINK_HOME 'services'
    }
    return Join-Path $env:USERPROFILE '.agentlink\services'
}

function Read-AgentlinkService {
    param([string]$Name)
    $path = Join-Path (Get-AgentlinkServicesDir) "$Name.json"
    if (-not (Test-Path -LiteralPath $path)) {
        return $null
    }
    $raw = Get-Content -LiteralPath $path -Raw -Encoding UTF8
    $entry = $raw | ConvertFrom-Json
    if ($null -eq $entry -or $entry.version -ne 1) {
        return $null
    }
    return $entry
}

function Find-AncestorWithMarker {
    param(
        [string]$StartPath,
        [string[]]$Markers
    )
    if (-not $StartPath) {
        return $null
    }
    $current = $StartPath
    if (Test-Path -LiteralPath $current -PathType Leaf) {
        $current = Split-Path -Path $current -Parent
    } elseif (-not (Test-Path -LiteralPath $current -PathType Container)) {
        $current = Split-Path -Path $current -Parent
    }
    while ($current) {
        if (Test-Path -LiteralPath $current -PathType Container) {
            foreach ($marker in $Markers) {
                if (Test-Path -LiteralPath (Join-Path $current $marker)) {
                    return (Resolve-Path -LiteralPath $current).Path
                }
            }
        }
        $parent = Split-Path -Path $current -Parent
        if (-not $parent -or $parent -eq $current) {
            break
        }
        $current = $parent
    }
    return $null
}

function Resolve-SantaroTarget {
    $entry = Read-AgentlinkService -Name 'santaro'
    $mcpExe = $null
    if ($entry -and $entry.mcp -and $entry.mcp.command) {
        $mcpExe = [string]$entry.mcp.command
    }

    $repo = $null
    if ($env:SANTARO_REPO -and $env:SANTARO_REPO.Trim()) {
        if (Test-Path -LiteralPath $env:SANTARO_REPO -PathType Container) {
            $repo = (Resolve-Path -LiteralPath $env:SANTARO_REPO).Path
        } else {
            Write-Log "SANTARO_REPO '$($env:SANTARO_REPO)' does not exist." 'WARN'
            return $null
        }
    } elseif ($entry) {
        if ($mcpExe) {
            $repo = Find-AncestorWithMarker -StartPath $mcpExe -Markers @('Cargo.toml', '.git')
        }
        if (-not $repo -and $entry.mcp -and $entry.mcp.env -and $entry.mcp.env.SANTARO_CONFIG) {
            $repo = Find-AncestorWithMarker -StartPath ([string]$entry.mcp.env.SANTARO_CONFIG) -Markers @('Cargo.toml', '.git')
        }
    }

    if (-not $repo -or -not $mcpExe) {
        Write-Log 'Santaro repo or mcp.command not found in agentlink registry (or SANTARO_REPO); skipping Santaro.' 'WARN'
        return $null
    }

    return [PSCustomObject]@{
        Repo   = $repo
        McpExe = $mcpExe
    }
}

function Resolve-KeeganTarget {
    $entry = Read-AgentlinkService -Name 'keegan'
    $repo = $null

    if ($env:KEEGAN_REPO -and $env:KEEGAN_REPO.Trim()) {
        if (Test-Path -LiteralPath $env:KEEGAN_REPO -PathType Container) {
            $repo = (Resolve-Path -LiteralPath $env:KEEGAN_REPO).Path
        } else {
            Write-Log "KEEGAN_REPO '$($env:KEEGAN_REPO)' does not exist." 'WARN'
            return $null
        }
    } elseif ($entry) {
        if ($entry.info -and $entry.info.projects) {
            foreach ($proj in $entry.info.projects) {
                if ($proj.name -eq 'keegan' -and $proj.root -and (Test-Path -LiteralPath $proj.root -PathType Container)) {
                    $repo = (Resolve-Path -LiteralPath $proj.root).Path
                    break
                }
            }
        }
        if (-not $repo -and $entry.mcp -and $entry.mcp.command) {
            $keeganPkg = $null
            try { $keeganPkg = (& ([string]$entry.mcp.command) -c 'import keegan,os;print(os.path.dirname(keegan.__file__))' 2>$null | Select-Object -First 1) } catch { $keeganPkg = $null }
            if ($keeganPkg) { $repo = Find-AncestorWithMarker -StartPath ([string]$keeganPkg).Trim() -Markers @('pyproject.toml', '.git') }
        }
    }

    if (-not $repo) {
        Write-Log 'Keegan repo not found in agentlink registry (or KEEGAN_REPO); skipping Keegan.' 'WARN'
        return $null
    }

    return [PSCustomObject]@{
        Repo = $repo
    }
}

function Stop-ProcessesAndWait {
    param(
        [int[]]$ProcessIds,
        [string]$Label,
        [int]$TimeoutSeconds = 15
    )
    $uniqueIds = @($ProcessIds | Where-Object { $_ -gt 0 } | Select-Object -Unique)
    if ($uniqueIds.Count -eq 0) {
        return
    }

    foreach ($procId in $uniqueIds) {
        Write-Log "Stopping $Label (PID $procId)..."
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        $alive = @(Get-Process -Id $uniqueIds -ErrorAction SilentlyContinue)
        if ($alive.Count -eq 0) {
            return
        }
        Start-Sleep -Milliseconds 250
    }

    $stillAlive = @(Get-Process -Id $uniqueIds -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
    if ($stillAlive.Count -gt 0) {
        throw "Timed out waiting for $Label process(es) to exit: $($stillAlive -join ', ')"
    }
}

# Acquire exclusive lock so two runs cannot overlap.
$lockStream = $null
try {
    try {
        $lockStream = [System.IO.File]::Open(
            $lockPath,
            [System.IO.FileMode]::OpenOrCreate,
            [System.IO.FileAccess]::ReadWrite,
            [System.IO.FileShare]::None
        )
        $lockInfo = "PID=$PID`nStarted=$(Get-Date -Format 'o')`n"
        $lockBytes = [System.Text.Encoding]::UTF8.GetBytes($lockInfo)
        $lockStream.SetLength(0)
        $lockStream.Write($lockBytes, 0, $lockBytes.Length)
        $lockStream.Flush()
    } catch {
        Write-Log "Another update is already in progress (lock: $lockPath)." 'WARN'
        exit 1
    }

    $targets = if ($Only -and $Only.Count -gt 0) {
        @($Only | Select-Object -Unique)
    } else {
        @('baton', 'santaro', 'keegan')
    }

    Write-Log "Starting local update for: $($targets -join ', ')"

    $doBaton = $targets -contains 'baton'
    $santaroInfo = if ($targets -contains 'santaro') { Resolve-SantaroTarget } else { $null }
    $keeganInfo = if ($targets -contains 'keegan') { Resolve-KeeganTarget } else { $null }

    # 1. Build everything first, before closing any running processes.
    $batonZip = Join-Path $batonRepo 'dist\Baton-windows-x64.zip'
    if ($doBaton) {
        Write-Log 'Building Baton desktop package...'
        & (Join-Path $batonRepo 'desktop\build.ps1')
        if (-not (Test-Path -LiteralPath $batonZip)) {
            throw "Expected Baton archive was not created: $batonZip"
        }
        Write-Log "Built $batonZip"
    }

    # Santaro runs installed binaries directly. Close hosts before replacing locked binaries.
    $santaroBuiltExe = $null
    if ($santaroInfo) {
        $santaroBuiltExe = Join-Path $santaroInfo.Repo 'target\release\santaro-router.exe'
        Write-Log "Building Santaro in $($santaroInfo.Repo)..."
        $prevTargetDir = $env:CARGO_TARGET_DIR
        Push-Location $santaroInfo.Repo
        try {
            Remove-Item Env:CARGO_TARGET_DIR -ErrorAction SilentlyContinue
            # cargo reports progress on stderr. Windows PowerShell 5.1 turns each stderr line
            # into an error record, which 'Stop' makes fatal, so only the exit code decides here.
            $prevPreference = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                & cargo build --release 2>&1 | ForEach-Object { "$_" }
            } finally {
                $ErrorActionPreference = $prevPreference
            }
            if ($LASTEXITCODE -ne 0) {
                throw "Santaro cargo build --release failed with exit code $LASTEXITCODE."
            }
        } finally {
            Pop-Location
            if ($null -eq $prevTargetDir) {
                Remove-Item Env:CARGO_TARGET_DIR -ErrorAction SilentlyContinue
            } else {
                $env:CARGO_TARGET_DIR = $prevTargetDir
            }
        }
        if (-not (Test-Path -LiteralPath $santaroBuiltExe)) {
            throw "Expected Santaro binary was not created: $santaroBuiltExe"
        }
        Write-Log "Built $santaroBuiltExe"
    }

    if ($keeganInfo) {
        Write-Log "Keegan ($($keeganInfo.Repo)) uses an editable install; no build needed."
    }

    # 2. Stop running processes.
    if ($doBaton) {
        $batonPids = @()
        $batonProcs = @(Get-CimInstance Win32_Process -Filter "Name = 'Baton.exe'" -ErrorAction SilentlyContinue)
        foreach ($p in $batonProcs) {
            $batonPids += [int]$p.ProcessId
        }
        $daemonNeedle = Join-Path $batonInstallDir 'packages\daemon'
        $repoDaemon = Join-Path $batonRepo 'packages\daemon\dist\index.js'
        $nodeProcs = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue)
        foreach ($p in $nodeProcs) {
            if ($p.CommandLine -and ($p.CommandLine.IndexOf($daemonNeedle, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                ($p.CommandLine.IndexOf($repoDaemon, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $p.CommandLine -match '\bstart\s+--port\s+7777(?:\s|$)'))) {
                $batonPids += [int]$p.ProcessId
            }
        }
        Stop-ProcessesAndWait -ProcessIds $batonPids -Label 'Baton'
    }

    if ($keeganInfo) {
        $keeganPids = @()
        $pythonProcs = @(Get-CimInstance Win32_Process -Filter "Name LIKE 'python%'" -ErrorAction SilentlyContinue)
        foreach ($p in $pythonProcs) {
            if ($p.CommandLine -and (
                $p.CommandLine.IndexOf('-m keegan', [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                $p.CommandLine.IndexOf('keegan serve', [StringComparison]::OrdinalIgnoreCase) -ge 0
            )) {
                $keeganPids += [int]$p.ProcessId
            }
        }
        Stop-ProcessesAndWait -ProcessIds $keeganPids -Label 'Keegan'
    }

    # 3. Install.
    $updated = @()

    if ($doBaton) {
        Write-Log "Installing Baton to $batonInstallDir..."
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $extractStage = Join-Path ([IO.Path]::GetTempPath()) ("baton-install-" + [guid]::NewGuid())
        try {
            [System.IO.Compression.ZipFile]::ExtractToDirectory($batonZip, $extractStage)
            $stagedApp = Join-Path $extractStage 'Baton'
            if (-not (Test-Path -LiteralPath $stagedApp -PathType Container)) {
                throw "Expected top-level 'Baton' folder inside $batonZip"
            }
            $installParent = Split-Path -Path $batonInstallDir -Parent
            New-Item -ItemType Directory -Force -Path $installParent | Out-Null
            if (Test-Path -LiteralPath $batonInstallDir) {
                Remove-Item -LiteralPath $batonInstallDir -Recurse -Force
            }
            Copy-Item -LiteralPath $stagedApp -Destination $batonInstallDir -Recurse -Force
        } finally {
            if (Test-Path -LiteralPath $extractStage) {
                Remove-Item -LiteralPath $extractStage -Recurse -Force -ErrorAction SilentlyContinue
            }
        }

        if (-not $NoRestart) {
            $batonExe = Join-Path $batonInstallDir 'Baton.exe'
            Write-Log "Starting $batonExe..."
            Start-Process -FilePath $batonExe -WorkingDirectory $batonInstallDir
        }
        $updated += "Baton -> $batonInstallDir"
    }

    if ($santaroInfo) {
        # The host may run the router itself or the santaro launcher beside it, which loads it.
        $builtFull = [IO.Path]::GetFullPath($santaroBuiltExe)
        $launcherFull = Join-Path (Split-Path $builtFull) 'santaro.exe'
        $mcpFull = [IO.Path]::GetFullPath($santaroInfo.McpExe)
        if ($mcpFull -ne $builtFull -and $mcpFull -ne $launcherFull) {
            throw "The agentlink registry runs Santaro from $($santaroInfo.McpExe), not the build at $santaroBuiltExe, so the new build would never load. Point the host's Santaro MCP entry at the repo's target\release\santaro-router.exe."
        }
        $updated += "Santaro -> built $santaroBuiltExe; running sessions reload it within a few seconds"
    }

    if ($keeganInfo) {
        $updated += "Keegan -> editable install ($($keeganInfo.Repo))"
    }

    Write-Log 'Update summary:'
    foreach ($item in $updated) {
        Write-Log "  - $item"
    }
    Write-Log 'Note: Claude Desktop/Code must reconnect the Keegan MCP server. Santaro reloads on its own.'
} finally {
    if ($lockStream) {
        $lockStream.Dispose()
        Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
    }
}
