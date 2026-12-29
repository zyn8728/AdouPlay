// Minimal WRL shim for cross-compiling the native shell with
// mingw-w64 (llvm-mingw) on Linux. mingw-w64 ships wrl/client.h
// (ComPtr) but not wrl/implements.h (RuntimeClass / Implements /
// Make / Callback), which WebView2EnvironmentOptions.h and
// win32_host.cpp use. On Windows/MSVC the real WRL headers are
// used and this directory is NOT on the include path, so behavior
// there is unchanged. Only the surface actually used is provided:
//   RuntimeClassFlags<ClassicCom>, Implements<Flags, Ifaces...>,
//   RuntimeClass<Flags, Ifaces...>, Make<T>(...), Callback<I>(fn)
// WebView2 interfaces each derive directly from IUnknown (not a
// chain), so all of them are inherited; the overrides here
// dominate the repeated IUnknown bases. A type that is itself an
// Implements (CoreWebView2EnvironmentOptions) delegates
// QueryInterface to it.
#pragma once

#include <atomic>
#include <tuple>
#include <type_traits>
#include <utility>

#include <objbase.h>
#include <unknwn.h>
#include <webview2-iids.h>
#include <wrl/client.h>

namespace Microsoft {
namespace WRL {

enum RuntimeClassType {
  ClassicCom = 1,
  WinRtClassicComMix = 2,
  WinRt = 4,
  InProc = 8,
  InhibitWeakReference = 0x10,
  InhibitFtmBase = 0x20,
};

template <int flags>
struct RuntimeClassFlags {
  static const int value = flags;
};

namespace Details {
struct ImplementsMarker {};
template <typename... Ts>
struct Last;
template <typename T>
struct Last<T> {
  using type = T;
};
template <typename T, typename... Rest>
struct Last<T, Rest...> {
  using type = typename Last<Rest...>::type;
};
}  // namespace Details

template <typename... T>
class Implements;

template <int flags, typename... Ifaces>
class Implements<RuntimeClassFlags<flags>, Ifaces...>
    : public Ifaces...,
      public virtual Details::ImplementsMarker {
  using FirstType = typename std::tuple_element<0, std::tuple<Ifaces...>>::type;

 public:
  Implements() : ref_(1) {}
  virtual ~Implements() = default;

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid,
                                           void** ppv) override {
    if (!ppv) return E_POINTER;
    *ppv = nullptr;
    HRESULT hr = QueryEach<Ifaces...>(riid, ppv);
    if (SUCCEEDED(hr)) return hr;
    if (IsEqualIID(riid, IID_IUnknown)) {
      if constexpr (std::is_base_of<Details::ImplementsMarker,
                                    FirstType>::value) {
        // FirstType is itself an Implements chain (e.g.
        // CoreWebView2EnvironmentOptions : RuntimeClass<Flags,
        // OptionsBase>): delegate so IUnknown still resolves to
        // the chain's first interface. Returning E_NOINTERFACE
        // here breaks COM identity rules and can make
        // CreateCoreWebView2EnvironmentWithOptions fail outright.
        return FirstType::QueryInterface(riid, ppv);
      } else {
        *ppv = static_cast<IUnknown*>(static_cast<FirstType*>(this));
        AddRef();
        return S_OK;
      }
    }
    return E_NOINTERFACE;
  }

  ULONG STDMETHODCALLTYPE AddRef() override {
    return static_cast<ULONG>(++ref_);
  }

  ULONG STDMETHODCALLTYPE Release() override {
    long n = --ref_;
    if (n == 0) delete this;
    return static_cast<ULONG>(n);
  }

 private:
  template <typename I, typename... Rest>
  HRESULT QueryEach(REFIID riid, void** ppv) {
    if constexpr (std::is_base_of<Details::ImplementsMarker, I>::value) {
      // I is itself an Implements chain (e.g. the environment
      // options base class): let it answer for its interfaces.
      HRESULT hr = I::QueryInterface(riid, ppv);
      if (SUCCEEDED(hr)) return hr;
    } else {
      if (IsEqualIID(riid, __uuidof(I))) {
        *ppv = static_cast<I*>(this);
        AddRef();
        return S_OK;
      }
    }
    if constexpr (sizeof...(Rest) > 0) {
      return QueryEach<Rest...>(riid, ppv);
    }
    return E_NOINTERFACE;
  }

  std::atomic<long> ref_;
};

template <typename... T>
using RuntimeClass = Implements<T...>;

template <typename T, typename... Args>
ComPtr<T> Make(Args&&... args) {
  ComPtr<T> ptr;
  ptr.Attach(new T(std::forward<Args>(args)...));
  return ptr;
}

namespace Details {
template <typename I, typename F, typename Sig>
struct CallbackHandler;
template <typename I, typename F, typename R, typename... A>
struct CallbackHandler<I, F, R(STDMETHODCALLTYPE I::*)(A...)>
    : public Implements<RuntimeClassFlags<ClassicCom>, I> {
  explicit CallbackHandler(F&& f) : fn_(std::forward<F>(f)) {}
  R STDMETHODCALLTYPE Invoke(A... args) override { return fn_(args...); }
  F fn_;
};
}  // namespace Details

template <typename I, typename F>
ComPtr<I> Callback(F&& f) {
  using Handler =
      Details::CallbackHandler<I, std::decay_t<F>, decltype(&I::Invoke)>;
  ComPtr<I> ptr;
  ptr.Attach(static_cast<I*>(new Handler(std::forward<F>(f))));
  return ptr;
}

}  // namespace WRL
}  // namespace Microsoft
