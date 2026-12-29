# 原生小外壳 CI 取 mpv.exe（仓库不含大文件）：zhongfly/mpv-winbuild
# 最新 release 的 mpv-x86_64 资产，校验 sha256.txt 后解出 mpv.exe
# 到 vendor/mpv。与 fetch-libmpv.ps1 同源，但不下载 libmpv
# （小外壳版不带隐藏原生芯）。
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$destDir = Join-Path $root 'vendor\mpv'
New-Item -ItemType Directory -Force -Path $destDir | Out-Null

$headers = @{ 'User-Agent' = 'AdouPlay-CI'; 'Accept' = 'application/vnd.github+json' }
if ($env:GITHUB_TOKEN) { $headers['Authorization'] = "Bearer $env:GITHUB_TOKEN" }
$release = Invoke-RestMethod -Headers $headers `
  -Uri 'https://api.github.com/repos/zhongfly/mpv-winbuild/releases/latest'
$asset = $release.assets | Where-Object {
  $_.name -match '^mpv-x86_64-\d+-git-[0-9a-f]+\.7z$'
} | Select-Object -First 1
if (-not $asset) { throw 'mpv-x86_64 asset not found in latest release' }
Write-Host "mpv asset: $($asset.name) from $($release.tag_name)"

$tmp = Join-Path $env:RUNNER_TEMP 'mpv-dl'
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$archive = Join-Path $tmp $asset.name
Invoke-WebRequest -Headers $headers -Uri $asset.browser_download_url -OutFile $archive

$shaAsset = $release.assets | Where-Object { $_.name -eq 'sha256.txt' } |
  Select-Object -First 1
$archiveHash = (Get-FileHash -Algorithm SHA256 $archive).Hash.ToLower()
if ($shaAsset) {
  $shaFile = Join-Path $tmp 'sha256.txt'
  Invoke-WebRequest -Headers $headers -Uri $shaAsset.browser_download_url -OutFile $shaFile
  $line = Get-Content $shaFile | Where-Object { $_ -match [regex]::Escape($asset.name) } |
    Select-Object -First 1
  if ($line -and $line -notmatch $archiveHash) {
    throw "sha256 mismatch for $($asset.name): $archiveHash vs $line"
  }
  Write-Host "sha256 verified: $archiveHash"
}

$sevenZip = (Get-Command 7z -ErrorAction SilentlyContinue).Source
if (-not $sevenZip) { $sevenZip = 'C:\Program Files\7-Zip\7z.exe' }
& $sevenZip x $archive "-o$tmp\extract" -y | Out-Null
$exe = Get-ChildItem -Recurse (Join-Path $tmp 'extract') -Filter 'mpv.exe' |
  Select-Object -First 1
if (-not $exe) { throw 'mpv.exe not found in archive' }
Copy-Item $exe.FullName (Join-Path $destDir 'mpv.exe') -Force
$hash = (Get-FileHash -Algorithm SHA256 (Join-Path $destDir 'mpv.exe')).Hash.ToLower()
$size = (Get-Item (Join-Path $destDir 'mpv.exe')).Length
Write-Host "mpv.exe $size bytes sha256 $hash (release $($release.tag_name), asset $($asset.name))"
