// Cross-compile (mingw-w64) wrapper around the real windows.h.
// mingw's DEFINE_ENUM_FLAG_OPERATORS expands to non-constexpr
// operators, which breaks WebView2EnvironmentOptions.h's
// `static const ... kAllChannels = A | B | ...;` in-class
// initializer (MSVC's version is constexpr). Redefine it as
// constexpr after the real header has been processed; enums
// already declared inside winnt.h keep the original operators.
#pragma once
#include_next <windows.h>
#ifdef __cplusplus
#undef DEFINE_ENUM_FLAG_OPERATORS
#define DEFINE_ENUM_FLAG_OPERATORS(ENUMTYPE)                              \
  extern "C++" {                                                          \
  constexpr ENUMTYPE operator|(ENUMTYPE a, ENUMTYPE b) {                  \
    return ENUMTYPE(((int)a) | ((int)b));                                 \
  }                                                                       \
  inline ENUMTYPE& operator|=(ENUMTYPE& a, ENUMTYPE b) {                  \
    return (ENUMTYPE&)(((int&)a) |= ((int)b));                            \
  }                                                                       \
  constexpr ENUMTYPE operator&(ENUMTYPE a, ENUMTYPE b) {                  \
    return ENUMTYPE(((int)a) & ((int)b));                                 \
  }                                                                       \
  inline ENUMTYPE& operator&=(ENUMTYPE& a, ENUMTYPE b) {                  \
    return (ENUMTYPE&)(((int&)a) &= ((int)b));                            \
  }                                                                       \
  constexpr ENUMTYPE operator~(ENUMTYPE a) {                              \
    return ENUMTYPE(~((int)a));                                           \
  }                                                                       \
  constexpr ENUMTYPE operator^(ENUMTYPE a, ENUMTYPE b) {                  \
    return ENUMTYPE(((int)a) ^ ((int)b));                                 \
  }                                                                       \
  inline ENUMTYPE& operator^=(ENUMTYPE& a, ENUMTYPE b) {                  \
    return (ENUMTYPE&)(((int&)a) ^= ((int)b));                            \
  }                                                                       \
  }
#endif
