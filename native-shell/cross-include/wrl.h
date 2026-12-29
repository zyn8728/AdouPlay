// Cross-compile (mingw-w64) stand-in for MSVC's <wrl.h>:
// mingw's ComPtr plus the local implements/Make/Callback shim.
// Not used in the MSVC/CI build.
#pragma once
#include <wrl/client.h>
#include <wrl/implements.h>
