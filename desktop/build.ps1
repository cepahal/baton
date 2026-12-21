# Build from the repository root with Node, pnpm and Windows .NET Framework 4.8.
# Optional portable distribution with a separately built, reviewed Santaro release.
param([string]$SantaroRelease)
$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Push-Location $root
try {
    pnpm build
    if ($LASTEXITCODE) { throw "Baton build failed." }
    pnpm build:mcp-app
    if ($LASTEXITCODE) { throw "MCP sidebar build failed." }

    $stage = Join-Path ([IO.Path]::GetTempPath()) ("baton-package-" + [guid]::NewGuid())
    $out = Join-Path $stage "Baton"
    foreach ($dir in 'runtime','packages/daemon','apps/web') { New-Item -ItemType Directory -Force (Join-Path $out $dir) | Out-Null }
    Copy-Item packages/daemon/dist -Recurse "$out/packages/daemon/"
    Copy-Item packages/daemon/package.json "$out/packages/daemon/"
    Copy-Item apps/web/dist,apps/web/dist-mcp -Recurse "$out/apps/web/"
    Copy-Item (Get-Command node.exe).Source "$out/runtime/node.exe"
    Copy-Item desktop/README.md "$out/README.md"
    node desktop/copy-dependencies.mjs $out
    if ($LASTEXITCODE) { throw "Could not stage daemon dependencies." }

    $zip = Join-Path ([IO.Path]::GetTempPath()) 'baton-webview-sdk.zip'
    $hash = '5EA526BBD728ADDA0DA4D31219267E96460494A427E4894C4E09D9F320F4B9AA'
    if (!(Test-Path $zip) -or (Get-FileHash $zip).Hash -ne $hash) {
        Invoke-WebRequest 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.3537.50/microsoft.web.webview2.1.0.3537.50.nupkg' -OutFile $zip -UseBasicParsing
    }
    if ((Get-FileHash $zip).Hash -ne $hash) { throw "WebView2 SDK checksum mismatch." }
    $sdk = Join-Path $stage 'webview'
    New-Item -ItemType Directory $sdk | Out-Null
    tar -xf $zip -C $sdk
    if ($LASTEXITCODE) { throw "Could not extract WebView2 SDK." }
    foreach ($file in 'Core','WinForms') { Copy-Item "$sdk/lib/net462/Microsoft.Web.WebView2.$file.dll" $out }
    Copy-Item "$sdk/runtimes/win-x64/native/WebView2Loader.dll" $out
    Get-ChildItem $sdk -Filter '*LICENSE*' -File | Copy-Item -Destination "$out/runtime/"
    $nodeLicense = Join-Path (Split-Path (Get-Command node.exe).Source) 'LICENSE'
    if (Test-Path $nodeLicense) { Copy-Item $nodeLicense "$out/runtime/NODE-LICENSE" }
    & "$env:windir/Microsoft.NET/Framework64/v4.0.30319/csc.exe" /nologo /target:winexe /platform:x64 "/out:$out/Baton.exe" "/win32icon:$(Join-Path $root 'desktop\baton.ico')" /r:System.Drawing.dll /r:System.Windows.Forms.dll /r:System.Net.Http.dll /r:System.Web.Extensions.dll "/r:$out/Microsoft.Web.WebView2.Core.dll" "/r:$out/Microsoft.Web.WebView2.WinForms.dll" (Join-Path $root 'desktop\Baton.cs')
    if ($LASTEXITCODE) { throw "Desktop build failed." }

    if ($SantaroRelease) {
        $tools = New-Item -ItemType Directory -Path "$out/Santaro"
        foreach ($binary in "santaro.exe","santaro-router.exe") {
            Copy-Item -LiteralPath (Join-Path $SantaroRelease $binary) -Destination $tools.FullName
        }
        New-Item -ItemType File -Path "$out/Baton.portable" | Out-Null
    }
    $release = New-Item -ItemType Directory -Force (Join-Path $root 'dist')
    $fileName = if ($SantaroRelease) { 'Baton-Portable-windows-x64.zip' } else { 'Baton-windows-x64.zip' }
    $archive = Join-Path $release.FullName $fileName
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $tempArchive = Join-Path $stage 'Baton.zip'
    [IO.Compression.ZipFile]::CreateFromDirectory($out, $tempArchive, [IO.Compression.CompressionLevel]::Optimal, $true)
    Copy-Item -LiteralPath $tempArchive -Destination $archive -Force
    Write-Output "Packaged $archive"
} finally { Pop-Location }
