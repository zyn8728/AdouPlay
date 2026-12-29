#!/usr/bin/env bash
# Local cross-compile of the native shell on Linux (no GitHub CI
# queue): llvm-mingw clang targeting x86_64 Windows + WebView2 SDK
# headers from the NuGet package. Produces the same runnable
# package layout as .github/workflows/native-shell.yml, plus
# WebView2Loader.dll next to the exe (CI links the loader
# statically with MSVC; mingw links the DLL).
#
# Prerequisites (one-time downloads, kept outside the repo):
#   ~/workspace/toolchains/llvm-mingw-*/   (mstorsjo/llvm-mingw)
#   ~/workspace/toolchains/webview2-sdk/   (Microsoft.Web.WebView2
#                                           NuGet, extracted)
# Override with LLVM_MINGW_BIN / WEBVIEW2_SDK env vars.
# Operation/UI code is untouched: renderer/ is copied as-is and
# win32_host.cpp is compiled as-is; cross-include/ only supplies
# the WRL/EventToken/windows.h shims mingw-w64 lacks.
set -euo pipefail
cd "$(dirname "$0")/.."

TC="${LLVM_MINGW_BIN:-$(echo ~/workspace/toolchains/llvm-mingw-*/bin)}"
SDK="${WEBVIEW2_SDK:-$HOME/workspace/toolchains/webview2-sdk}"
CXX="$TC/x86_64-w64-mingw32-clang++"
WINDRES="$TC/x86_64-w64-mingw32-windres"
[ -x "$CXX" ] || { echo "llvm-mingw not found at $TC" >&2; exit 1; }
[ -f "$SDK/build/native/include/WebView2.h" ] || {
  echo "WebView2 SDK not found at $SDK" >&2; exit 1; }

BUILD=/tmp/adou-cross
mkdir -p "$BUILD"

echo "== core tests (host) =="
g++ -std=c++17 -O2 -Inative-shell/src \
  native-shell/test/test_core.cpp -o "$BUILD/test_core"
"$BUILD/test_core"

echo "== compile host =="
"$WINDRES" native-shell/src/app.rc -O coff -o "$BUILD/app.res.o"
"$CXX" -std=c++17 -O2 -DUNICODE -D_UNICODE \
  -D_WIN32_WINNT=0x0A00 -DWINVER=0x0A00 -DADOU_HAVE_WEBVIEW2=1 \
  -Inative-shell/cross-include -Inative-shell/src \
  -I"$SDK/build/native/include" \
  -c native-shell/src/win32_host.cpp -o "$BUILD/win32_host.o"

echo "== link =="
"$CXX" -mwindows -municode -static -o "$BUILD/AdouPlay.exe" \
  "$BUILD/win32_host.o" "$BUILD/app.res.o" \
  "$SDK/build/native/x64/WebView2Loader.dll" \
  -luser32 -lshell32 -lole32 -ladvapi32 -lversion -lshcore \
  -luuid -lshlwapi
"$TC/x86_64-w64-mingw32-strip" "$BUILD/AdouPlay.exe"

echo "== stage package =="
VER=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' package.json | head -1)
STAGE="dist/native-stage/AdouPlay-native"
rm -rf dist/native-stage
mkdir -p "$STAGE/renderer" "$STAGE/bridge" "$STAGE/mpv"
cp "$BUILD/AdouPlay.exe" "$STAGE/"
cp "$SDK/build/native/x64/WebView2Loader.dll" "$STAGE/"
cp renderer/* "$STAGE/renderer/"
cp native-shell/bridge/playout-bridge.js "$STAGE/bridge/"
cp vendor/mpv/mpv.exe vendor/mpv/LICENSES.md vendor/mpv/GPL-3.0.txt \
  "$STAGE/mpv/"
cp THIRD-PARTY-NOTICES.md "$STAGE/"
cp LICENSE "$STAGE/LICENSE-AdouPlay.txt"
for need in AdouPlay.exe WebView2Loader.dll renderer/index.html \
    renderer/output.html renderer/app.js bridge/playout-bridge.js \
    mpv/mpv.exe mpv/GPL-3.0.txt THIRD-PARTY-NOTICES.md \
    LICENSE-AdouPlay.txt; do
  [ -f "$STAGE/$need" ] || { echo "missing in package: $need" >&2; exit 1; }
  echo "ok $need"
done

ZIP="dist/AdouPlay-$VER-native-win.zip"
rm -f "$ZIP"
(cd dist/native-stage && zip -qr "../../$ZIP" AdouPlay-native)
echo "== sizes =="
du -sb "$STAGE" | awk '{printf "installed %d bytes (%.1f MB)\n", $1, $1/1048576}'
ls -l "$ZIP" | awk '{printf "zip %d bytes (%.1f MB)  %s\n", $5, $5/1048576, $9}'
find "$STAGE" -type f -printf '%s %p\n' | sort -rn | head -8
"$TC/x86_64-w64-mingw32-objdump" -p "$STAGE/AdouPlay.exe" \
  | grep "DLL Name" | sort -u
