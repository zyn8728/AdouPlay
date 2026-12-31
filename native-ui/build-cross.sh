#!/bin/bash
# Local cross-compile + package (Zhang 2026-12-30: 不在 GitHub 上编,
# 每次都要点允许). llvm-mingw clang -> x86_64 Windows, static,
# system DLLs only.
# ONE mpv only (Zhang 2026-12-31 redo): libmpv embedded, D3D11
# render into ONE shared texture presented same-frame to display +
# canvas. No mpv.exe, no prototype exe in the package.
set -euo pipefail
cd "$(dirname "$0")"
TC="${LLVM_MINGW_BIN:-$(echo ~/workspace/toolchains/llvm-mingw-*/bin)}"
CXX="$TC/x86_64-w64-mingw32-clang++"
[ -x "$CXX" ] || { echo "llvm-mingw not found at $TC" >&2; exit 1; }
OUT="${1:-$HOME/workspace/goals/stageplay/files/AdouPlay-native-ui-local.zip}"

echo "== unit tests =="
g++ -std=c++17 -O2 -o /tmp/adou-test-geometry test/test_geometry.cpp
/tmp/adou-test-geometry | tail -1

echo "== cross compile =="
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
"$CXX" -std=c++17 -O2 -DUNICODE -D_UNICODE -DNOMINMAX \
  -mwindows -municode -static -o "$STAGE/AdouPlay.exe" \
  src/main.cpp src/thumb_codec.cpp src/rot_output.cpp \
  -luser32 -lgdi32 -lgdiplus -lshell32 -lcomdlg32 -ldwmapi \
  -lmfplat -lmfreadwrite -lmfuuid -lole32 -loleaut32 -lstrmiids \
  -ld3d11 -ldxgi -ld3dcompiler -lwindowsapp
"$TC/x86_64-w64-mingw32-strip" "$STAGE/AdouPlay.exe"
echo "DLL deps:"; "$TC/x86_64-w64-mingw32-objdump" -p "$STAGE/AdouPlay.exe" \
  | grep "DLL Name" | grep -viE "api-ms-win|USER32|GDI32|gdiplus|SHELL32|comdlg32|dwmapi|MFPlat|MFReadWrite|ole32|OLEAUT32|d3d11|dxgi|D3DCOMPILER" \
  && { echo "unexpected non-system DLL" >&2; exit 1; } || true

echo "== package (only libmpv, no mpv.exe) =="
mkdir -p "$STAGE/libmpv"
cp libmpv/libmpv-2.dll libmpv/LICENSES.md "$STAGE/libmpv/"
cp ../LICENSE "$STAGE/LICENSE-AdouPlay.txt"
cp ../THIRD-PARTY-NOTICES.md "$STAGE/THIRD-PARTY-NOTICES.md"
# Hard check: exactly one mpv core in the package.
[ ! -e "$STAGE/mpv" ] && [ ! -e "$STAGE/AdouPlay-shared-prototype.exe" ] \
  || { echo "old mpv/prototype leaked into package" >&2; exit 1; }
mkdir -p "$(dirname "$OUT")"
rm -f "$OUT"
(cd "$STAGE" && zip -qr "$OUT" .)
ls -la "$OUT"
unzip -l "$OUT"
