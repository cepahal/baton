[CmdletBinding()]
param(
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

$batonRepo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$updaterScript = (Resolve-Path (Join-Path $PSScriptRoot 'update-local.ps1')).Path
$hookMarker = '# baton-auto-update-hook'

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

function Resolve-SantaroRepo {
    if ($env:SANTARO_REPO -and $env:SANTARO_REPO.Trim()) {
        if (Test-Path -LiteralPath $env:SANTARO_REPO -PathType Container) {
            return (Resolve-Path -LiteralPath $env:SANTARO_REPO).Path
        }
        Write-Warning "SANTARO_REPO '$($env:SANTARO_REPO)' does not exist; skipping santaro."
        return $null
    }

    $entry = Read-AgentlinkService -Name 'santaro'
    if ($entry) {
        if ($entry.mcp -and $entry.mcp.command) {
            $repo = Find-AncestorWithMarker -StartPath ([string]$entry.mcp.command) -Markers @('Cargo.toml', '.git')
            if ($repo) { return $repo }
        }
        if ($entry.mcp -and $entry.mcp.env -and $entry.mcp.env.SANTARO_CONFIG) {
            $repo = Find-AncestorWithMarker -StartPath ([string]$entry.mcp.env.SANTARO_CONFIG) -Markers @('Cargo.toml', '.git')
            if ($repo) { return $repo }
        }
    }

    Write-Warning 'Santaro repo not found in agentlink registry (or SANTARO_REPO); skipping santaro.'
    return $null
}

function Resolve-KeeganRepo {
    if ($env:KEEGAN_REPO -and $env:KEEGAN_REPO.Trim()) {
        if (Test-Path -LiteralPath $env:KEEGAN_REPO -PathType Container) {
            return (Resolve-Path -LiteralPath $env:KEEGAN_REPO).Path
        }
        Write-Warning "KEEGAN_REPO '$($env:KEEGAN_REPO)' does not exist; skipping keegan."
        return $null
    }

    $entry = Read-AgentlinkService -Name 'keegan'
    if ($entry) {
        if ($entry.info -and $entry.info.projects) {
            foreach ($proj in $entry.info.projects) {
                if ($proj.name -eq 'keegan' -and $proj.root -and (Test-Path -LiteralPath $proj.root -PathType Container)) {
                    return (Resolve-Path -LiteralPath $proj.root).Path
                }
            }
        }
        if ($entry.mcp -and $entry.mcp.command) {
            $keeganPkg = $null
            try { $keeganPkg = (& ([string]$entry.mcp.command) -c 'import keegan,os;print(os.path.dirname(keegan.__file__))' 2>$null | Select-Object -First 1) } catch { $keeganPkg = $null }
            if ($keeganPkg) { $repo = Find-AncestorWithMarker -StartPath ([string]$keeganPkg).Trim() -Markers @('pyproject.toml', '.git') }
            if ($repo) { return $repo }
        }
    }

    Write-Warning 'Keegan repo not found in agentlink registry (or KEEGAN_REPO); skipping keegan.'
    return $null
}

$targets = @(
    @{ Name = 'baton'; Repo = $batonRepo },
    @{ Name = 'santaro'; Repo = (Resolve-SantaroRepo) },
    @{ Name = 'keegan'; Repo = (Resolve-KeeganRepo) }
)

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$updaterForSh = ($updaterScript -replace '\\', '/') -replace "'", "''"

foreach ($target in $targets) {
    $name = $target.Name
    $repo = $target.Repo
    if (-not $repo) {
        continue
    }

    $gitDir = Join-Path $repo '.git'
    if (-not (Test-Path -LiteralPath $gitDir)) {
        Write-Warning "Skipping $name ($repo): .git directory not found."
        continue
    }

    $hooksDir = Join-Path $gitDir 'hooks'
    $hookPath = Join-Path $hooksDir 'post-commit'
    $exists = Test-Path -LiteralPath $hookPath -PathType Leaf
    $isOurs = $false
    if ($exists) {
        $existing = Get-Content -LiteralPath $hookPath -Raw -Encoding UTF8
        $isOurs = $existing -match [regex]::Escape($hookMarker)
    }

    if ($Uninstall) {
        if (-not $exists) {
            Write-Output "[$name] No post-commit hook found; nothing to remove."
        } elseif (-not $isOurs) {
            Write-Warning "[$name] Skipping $hookPath (existing hook is not managed by Baton)."
        } else {
            Remove-Item -LiteralPath $hookPath -Force
            Write-Output "[$name] Removed post-commit hook from $hookPath."
        }
        continue
    }

    if ($exists -and -not $isOurs) {
        Write-Warning "[$name] Skipping $hookPath (existing hook is not managed by Baton)."
        continue
    }

    New-Item -ItemType Directory -Force -Path $hooksDir | Out-Null
    $hookLines = @(
        '#!/bin/sh',
        $hookMarker,
        ('powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command "Start-Process powershell.exe -WindowStyle Hidden -ArgumentList ''-NoProfile'',''-NonInteractive'',''-ExecutionPolicy'',''Bypass'',''-File'',''{0}'',''-Only'',''{1}'',''-Quiet''" >/dev/null 2>&1 &' -f $updaterForSh, $name),
        ''
    )
    $hookContent = $hookLines -join "`n"
    [System.IO.File]::WriteAllText($hookPath, $hookContent, $utf8NoBom)

    if ($exists) {
        Write-Output "[$name] Updated post-commit hook at $hookPath."
    } else {
        Write-Output "[$name] Installed post-commit hook at $hookPath."
    }
}
