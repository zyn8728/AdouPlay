// Case shim: WebView2.h includes "EventToken.h"; mingw-w64
// ships it lowercase and the Linux filesystem is case-sensitive.
#pragma once
#include <eventtoken.h>
