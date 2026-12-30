cmake_minimum_required(VERSION 3.20)
# Surface MSVC errors as CI annotations (logs need admin access)
if(WIN32)
  set(CMAKE_CXX_COMPILER_LAUNCHER
      "python;${CMAKE_CURRENT_SOURCE_DIR}/scripts/cl_wrap.py")
endif()
project(AdouPlayNativeUi CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_custom_target(diag_echo ALL
  COMMAND ${CMAKE_COMMAND} -E echo "::error::diag-echo-test")
add_executable(AdouPlay WIN32 src/main.cpp src/thumb_codec.cpp src/rot_output.cpp)
# C++/WinRT projection headers live in the SDK cppwinrt folder;
# CMake-generated VS projects do not always add it to the include path.
if(MSVC)
  file(GLOB CPPWINRT_DIRS
    "C:/Program Files (x86)/Windows Kits/10/Include/*/cppwinrt")
  if(CPPWINRT_DIRS)
    list(SORT CPPWINRT_DIRS)
    list(GET CPPWINRT_DIRS -1 CPPWINRT_DIR)
    target_include_directories(AdouPlay PRIVATE ${CPPWINRT_DIR})
    message(STATUS "cppwinrt headers: ${CPPWINRT_DIR}")
  endif()
endif()
target_compile_definitions(AdouPlay PRIVATE UNICODE _UNICODE NOMINMAX _WIN32_WINNT=0x0A00 WINVER=0x0A00)
if(MSVC)
  target_compile_options(AdouPlay PRIVATE /utf-8 /W3 /bigobj /O1 /EHsc)
else()
  target_compile_options(AdouPlay PRIVATE -Wall)
endif()
# System DLLs only: no Electron, no WebView2.
target_link_libraries(AdouPlay PRIVATE user32 gdi32 gdiplus shell32 comdlg32 dwmapi mfplat mfreadwrite mfuuid ole32 d3d11 dxgi d3dcompiler windowsapp)

enable_testing()
add_executable(test_geometry test/test_geometry.cpp)
if(MSVC)
  target_compile_options(test_geometry PRIVATE /utf-8)
endif()
add_test(NAME geometry COMMAND test_geometry)
