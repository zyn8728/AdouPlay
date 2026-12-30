cmake_minimum_required(VERSION 3.20)
# Surface MSVC errors as CI annotations (logs need admin access)
if(WIN32)
  set(CMAKE_CXX_COMPILER_LAUNCHER
      "python;${CMAKE_CURRENT_SOURCE_DIR}/scripts/cl_wrap.py")
endif()
project(AdouPlayNativeUi CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_custom_target(diag_rot
  COMMAND python ${CMAKE_CURRENT_SOURCE_DIR}/scripts/diag.py
  COMMENT "diag rot_output compile (annotations)")
add_executable(AdouPlay WIN32 src/main.cpp src/thumb_codec.cpp src/rot_output.cpp)
add_dependencies(AdouPlay diag_rot)
target_compile_definitions(AdouPlay PRIVATE UNICODE _UNICODE NOMINMAX)
if(MSVC)
  target_compile_options(AdouPlay PRIVATE /utf-8 /W3 /bigobj /O1)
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
