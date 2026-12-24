# 清单154 CI 下载 LGPL libmpv（zhongfly/mpv-winbuild 最新 release
# 的 mpv-dev-lgpl-x86_64 资产，非 v3），校验 sha256.txt 后解出
# libmpv-2.dll 到 vendor/libmpv，并写来源/许可证说明随包分发。
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$destDir = Join-Path $root 'vendor\libmpv'
New-Item -ItemType Directory -Force -Path $destDir | Out-Null

$headers = @{ 'User-Agent' = 'AdouPlay-CI'; 'Accept' = 'application/vnd.github+json' }
if ($env:GITHUB_TOKEN) { $headers['Authorization'] = "Bearer $env:GITHUB_TOKEN" }
$release = Invoke-RestMethod -Headers $headers `
  -Uri 'https://api.github.com/repos/zhongfly/mpv-winbuild/releases/latest'
$asset = $release.assets | Where-Object {
  $_.name -match '^mpv-dev-lgpl-x86_64-\d+-git-[0-9a-f]+\.7z$'
} | Select-Object -First 1
if (-not $asset) { throw 'mpv-dev-lgpl asset not found in latest release' }
Write-Host "libmpv asset: $($asset.name) from $($release.tag_name)"

$tmp = Join-Path $env:RUNNER_TEMP 'libmpv-dl'
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$archive = Join-Path $tmp $asset.name
Invoke-WebRequest -Headers $headers -Uri $asset.browser_download_url -OutFile $archive

# 校验 release 的 sha256.txt（有则必校）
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
$dll = Get-ChildItem -Recurse (Join-Path $tmp 'extract') -Filter 'libmpv-2.dll' |
  Select-Object -First 1
if (-not $dll) { throw 'libmpv-2.dll not found in archive' }
Copy-Item $dll.FullName (Join-Path $destDir 'libmpv-2.dll') -Force
$dllHash = (Get-FileHash -Algorithm SHA256 (Join-Path $destDir 'libmpv-2.dll')).Hash.ToLower()
$dllSize = (Get-Item (Join-Path $destDir 'libmpv-2.dll')).Length
Write-Host "libmpv-2.dll $dllSize bytes sha256 $dllHash"


# libmpv 依赖 vulkan-1.dll，CI runner 无显卡驱动时缺失（Win32 126）。
# 下载 LunarG 官方 Vulkan 运行时，解出 x64 vulkan-1.dll 随 libmpv 放。
$vulkanDest = Join-Path $destDir 'vulkan-1.dll'
try {
  $vkInstaller = Join-Path $tmp 'VulkanRT-X64-Components.zip'
  Invoke-WebRequest -Uri 'https://vulkan.lunarg.com/sdk/download/1.4.363.0/windows/VulkanRT-X64-1.4.363.0-Components.zip' -OutFile $vkInstaller
  Expand-Archive -Path $vkInstaller -DestinationPath (Join-Path $tmp 'extract-vulkan') -Force
  $vkDll = Get-ChildItem -Recurse (Join-Path $tmp 'extract-vulkan') -Filter 'vulkan-1.dll' |
    Where-Object { $_.FullName -match 'x64|64' } | Select-Object -First 1
  if (-not $vkDll) {
    $vkDll = Get-ChildItem -Recurse (Join-Path $tmp 'extract-vulkan') -Filter 'vulkan-1.dll' |
      Sort-Object Length -Descending | Select-Object -First 1
  }
  if ($vkDll) {
    Copy-Item $vkDll.FullName $vulkanDest -Force
    Write-Host "vulkan-1.dll $($vkDll.Length) bytes from $($vkDll.FullName)"
  } else { Write-Host '::error::vulkan-1.dll not found in VulkanRT installer' }
} catch {
  Write-Host "::error::vulkan runtime fetch failed: $_"
}

$licenses = @"
# libmpv 原生纹理芯来源与许可证

- 文件：``libmpv-2.dll``（未修改的 LGPL 预编译构建，动态加载，
  与 AdouPlay 本体聚合分发；删除本目录即移除原生芯，软件自动
  回退 mpv/原芯不黑屏）
- 来源：zhongfly/mpv-winbuild GitHub Actions 构建
  - Release：``$($release.tag_name)``
  - 资产：``$($asset.name)``
  - 资产 SHA-256：``$archiveHash``
  - ``libmpv-2.dll`` 大小 $dllSize 字节，SHA-256：``$dllHash``
  - 下载：https://github.com/zhongfly/mpv-winbuild/releases/tag/$($release.tag_name)
- 许可证：LGPL 构建（mpv LGPLv2.1+ / FFmpeg LGPL），按 LGPL
  条款分发。对应源码：
  - mpv：https://github.com/mpv-player/mpv
  - FFmpeg：https://github.com/FFmpeg/FFmpeg
  - 构建脚本：https://github.com/zhongfly/mpv-winbuild
  - LGPL 全文：https://www.gnu.org/licenses/lgpl-3.0.txt
"@
Set-Content -Path (Join-Path $destDir 'LICENSES.md') -Value $licenses -Encoding utf8

# mpv.exe 回退芯（仓库不含大文件，CI 同源下载）：同一 release 的
# mpv-x86_64 资产解出 mpv.exe 到 vendor/mpv，校验 sha256.txt。
$mpvAsset = $release.assets | Where-Object {
  $_.name -match '^mpv-x86_64-\d+-git-[0-9a-f]+\.7z$'
} | Select-Object -First 1
if (-not $mpvAsset) { throw 'mpv-x86_64 asset not found in latest release' }
Write-Host "mpv asset: $($mpvAsset.name)"
$mpvArchive = Join-Path $tmp $mpvAsset.name
Invoke-WebRequest -Headers $headers -Uri $mpvAsset.browser_download_url -OutFile $mpvArchive
$mpvArchiveHash = (Get-FileHash -Algorithm SHA256 $mpvArchive).Hash.ToLower()
if ($shaAsset) {
  $mpvLine = Get-Content $shaFile | Where-Object { $_ -match [regex]::Escape($mpvAsset.name) } |
    Select-Object -First 1
  if ($mpvLine -and $mpvLine -notmatch $mpvArchiveHash) {
    throw "sha256 mismatch for $($mpvAsset.name)"
  }
  Write-Host "mpv sha256 verified: $mpvArchiveHash"
}
& $sevenZip x $mpvArchive "-o$tmp\extract-mpv" -y | Out-Null
$mpvExe = Get-ChildItem -Recurse (Join-Path $tmp 'extract-mpv') -Filter 'mpv.exe' |
  Select-Object -First 1
if (-not $mpvExe) { throw 'mpv.exe not found in archive' }
$mpvDestDir = Join-Path $root 'vendor\mpv'
New-Item -ItemType Directory -Force -Path $mpvDestDir | Out-Null
Copy-Item $mpvExe.FullName (Join-Path $mpvDestDir 'mpv.exe') -Force
$mpvHash = (Get-FileHash -Algorithm SHA256 (Join-Path $mpvDestDir 'mpv.exe')).Hash.ToLower()
$mpvSize = (Get-Item (Join-Path $mpvDestDir 'mpv.exe')).Length
Write-Host "mpv.exe $mpvSize bytes sha256 $mpvHash"
$mpvLicenses = @"
# mpv 播放芯来源与许可证

- 文件：``mpv.exe``（未修改的预编译构建，独立进程 sidecar，
  通过 JSON IPC 命名管道控制，与 AdouPlay 本体聚合分发）
- 来源：zhongfly/mpv-winbuild GitHub Actions 构建
  - Release：``$($release.tag_name)``
  - 资产：``$($mpvAsset.name)``
  - 资产 SHA-256：``$mpvArchiveHash``
  - ``mpv.exe`` 大小 $mpvSize 字节，SHA-256：``$mpvHash``
  - 下载：https://github.com/zhongfly/mpv-winbuild/releases/tag/$($release.tag_name)
- 许可证：该 mpv.exe 为 GPL 构建（mpv GPLv2+ / FFmpeg GPL），
  按 GPLv3 条款分发。对应源码：
  - mpv：https://github.com/mpv-player/mpv
  - FFmpeg：https://github.com/FFmpeg/FFmpeg
  - 构建脚本：https://github.com/zhongfly/mpv-winbuild
  - GPLv3 全文：https://www.gnu.org/licenses/gpl-3.0.txt
- 说明：AdouPlay 本体不链接 mpv 代码，仅以独立进程方式调用；
  删除本目录即完全移除 mpv 芯，软件回原芯。
"@
Set-Content -Path (Join-Path $mpvDestDir 'LICENSES.md') -Value $mpvLicenses -Encoding utf8
