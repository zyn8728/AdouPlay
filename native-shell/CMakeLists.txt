cmake_minimum_required(VERSION 3.20)
project(AdouPlayNativeShell CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Portable core tests (build & run on any OS)
add_executable(test_core test/test_core.cpp)
target_include_directories(test_core PRIVATE src)
enable_testing()
add_test(NAME core COMMAND test_core)

if(WIN32)
  # Native host. Requires WebView2 SDK headers/libs on the include
  # path (CI fetches the Microsoft.Web.WebView2 NuGet package and
  # passes -DWEBVIEW2_SDK=<extracted dir>). Without the SDK the
  # host compiles to a stub that explains itself.
  add_executable(AdouPlay WIN32 src/win32_host.cpp src/app.rc)
  # wWinMain entry point requires UNICODE, else link fails on WinMain
  target_compile_definitions(AdouPlay PRIVATE UNICODE _UNICODE)
  target_include_directories(AdouPlay PRIVATE src)
  if(MSVC)
    # Chinese UI/log string literals are UTF-8 in source.
    target_compile_options(AdouPlay PRIVATE /utf-8)
  endif()
  if(DEFINED WEBVIEW2_SDK)
    target_include_directories(AdouPlay PRIVATE
      ${WEBVIEW2_SDK}/build/native/include)
    target_link_directories(AdouPlay PRIVATE
      ${WEBVIEW2_SDK}/build/native/x64)
    target_compile_definitions(AdouPlay PRIVATE ADOU_HAVE_WEBVIEW2=1)
    target_link_libraries(AdouPlay PRIVATE WebView2LoaderStatic)
  endif()
  target_link_libraries(AdouPlay PRIVATE
    user32 shell32 ole32 advapi32 version shcore uuid shlwapi)
endif()
