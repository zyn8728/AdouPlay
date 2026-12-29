# Fetch OFFICIAL mpv Windows build (mpv-player/mpv releases),
# normal MSVC build -- NOT the 119MB full build previously bundled.
# Verifies asset name/source and reports sizes. Extracts to stage-mpv/.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$headers = @{ 'User-Agent' = 'AdouPlay-CI'; 'Accept' = 'application/vnd.github+json' }
if ($env:GITHUB_TOKEN) { $headers['Authorization'] = "Bearer $env:GITHUB_TOKEN" }
$release = Invoke-RestMethod -Headers $headers `
  -Uri 'https://api.github.com/repos/mpv-player/mpv/releases/latest'
$asset = $release.assets | Where-Object {
  $_.name -match '^mpv-v[\d.]+-x86_64-pc-windows-msvc\.zip$'
} | Select-Object -First 1
if (-not $asset) {
  Write-Host "assets: $($release.assets.name -join ', ')"
  throw 'official mpv x86_64 MSVC zip not found in latest release'
}
Write-Host "mpv official asset: $($asset.name) tag=$($release.tag_name) size=$($asset.size) url=$($asset.browser_download_url)"
if ($asset.browser_download_url -notmatch '^https://github\.com/mpv-player/mpv/releases/download/') {
  throw "unexpected mpv download source: $($asset.browser_download_url)"
}
$tmp = Join-Path $env:RUNNER_TEMP 'mpv-official'
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$zip = Join-Path $tmp $asset.name
Invoke-WebRequest -Headers $headers -Uri $asset.browser_download_url -OutFile $zip
$zipSize = (Get-Item $zip).Length
Write-Host "mpv zip bytes=$zipSize"
$dest = Join-Path $root 'stage-mpv'
if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
Expand-Archive $zip -DestinationPath $dest -Force
$exe = Get-ChildItem -Recurse $dest -Filter 'mpv.exe' | Select-Object -First 1
if (-not $exe) { throw 'mpv.exe not found in official zip' }
# Flatten: move mpv.exe and sibling dlls to stage-mpv root
$srcDir = $exe.DirectoryName
if ($srcDir -ne $dest) {
  Get-ChildItem $srcDir -File | ForEach-Object {
    Move-Item $_.FullName (Join-Path $dest $_.Name) -Force
  }
}
$exeSize = (Get-Item (Join-Path $dest 'mpv.exe')).Length
$hash = (Get-FileHash -Algorithm SHA256 (Join-Path $dest 'mpv.exe')).Hash.ToLower()
Write-Host "mpv.exe bytes=$exeSize sha256=$hash"
if ($exeSize -ge 119000000) { throw "mpv.exe too large ($exeSize), not the normal build" }
Get-ChildItem $dest -Recurse -File | ForEach-Object {
  Write-Host ("mpv file {0} {1}" -f $_.Length, $_.FullName)
}
