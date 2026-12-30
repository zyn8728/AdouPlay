cmake_minimum_required(VERSION 3.20)
project(AdouPlayNativeUi CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_executable(AdouPlay WIN32 src/main.cpp)
target_compile_definitions(AdouPlay PRIVATE UNICODE _UNICODE NOMINMAX)
if(MSVC)
  target_compile_options(AdouPlay PRIVATE /utf-8 /W3 /bigobj /O1)
else()
  target_compile_options(AdouPlay PRIVATE -Wall)
endif()
# System DLLs only: no Electron, no WebView2.
target_link_libraries(AdouPlay PRIVATE user32 gdi32 gdiplus shell32 comdlg32 dwmapi mfplat mfreadwrite mfuuid ole32)

enable_testing()
add_executable(test_geometry test/test_geometry.cpp)
if(MSVC)
  target_compile_options(test_geometry PRIVATE /utf-8)
endif()
add_test(NAME geometry COMMAND test_geometry)
# TEMP diagnostic target: compile main.cpp with cl and surface errors
# as CI annotations. Remove once Build is green.
if(MSVC)
  add_custom_target(diag_compile ALL
    COMMAND ${CMAKE_COMMAND} -E echo "::error::diag-annotation-test"
    COMMAND python ${CMAKE_CURRENT_SOURCE_DIR}/scripts/diag.py)
endif()
if(MSVC)
  add_dependencies(AdouPlay diag_compile)
endif()
