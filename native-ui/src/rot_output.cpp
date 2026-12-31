// Rotated screen output, raw COM edition (Zhang 2026-12-30:
// 屏幕管理旋转没用 + 不在 GitHub 上编). The C++/WinRT version
// cannot cross-compile with llvm-mingw, so this uses plain COM
// interfaces for Windows.Graphics.Capture + D3D11 -- builds with
// both MSVC and mingw, no SDK cppwinrt headers needed.
// Capture grabs the single-decode stage window (even occluded),
// a D3D11 quad rotates it by the screen angle. Falls back to the
// plain DWM mirror (unrotated) when capture is unavailable.
#include "rot_output.hpp"

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef WINVER
#define WINVER 0x0A00
#endif
#include <unknwn.h>
#include <d3d11.h>
#include <d3dcompiler.h>
#include <dxgi1_2.h>
#include <roapi.h>
// IGraphicsCaptureItemInterop defined locally: mingw's header pulls
// windows.ui.composition.h which does not compile as C++.
#include <hstring.h>
extern "C" {
HRESULT WINAPI WindowsCreateString(const wchar_t*, UINT32, HSTRING*);
HRESULT WINAPI WindowsDeleteString(HSTRING);
}
static const IID IID_IGraphicsCaptureItemInterop = {
    0x3628e81b,0x3cac,0x4c60,{0xb7,0xf4,0x23,0xce,0x0e,0x0c,0x33,0x56}};
struct IGraphicsCaptureItemInterop : IUnknown {
  virtual HRESULT STDMETHODCALLTYPE CreateForWindow(HWND, REFIID, void**) = 0;
  virtual HRESULT STDMETHODCALLTYPE CreateForMonitor(HMONITOR, REFIID, void**) = 0;
};
#include <atomic>
#include <cmath>
#include <cstring>
#include <mutex>
#include <thread>
#include "screen_logic.hpp"

// --- Minimal WinRT COM interface definitions (vtables per IDL) ---
struct SizeInt32 { int Width, Height; };
struct IInspectable_ : IUnknown {
  virtual HRESULT STDMETHODCALLTYPE GetIids(ULONG*, IID**) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetRuntimeClassName(void**) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetTrustLevel(int*) = 0;
};
struct IClosable_ : IInspectable_ {
  virtual HRESULT STDMETHODCALLTYPE Close() = 0;
};
static const IID IID_IGraphicsCaptureItem = {
    0x79c3f95b,0x31f7,0x4ec2,{0xa4,0x64,0x63,0x2e,0xf5,0xd3,0x07,0x60}};
struct IGraphicsCaptureItem_ : IInspectable_ {
  virtual HRESULT STDMETHODCALLTYPE get_DisplayName(void**) = 0;
  virtual HRESULT STDMETHODCALLTYPE get_Size(SizeInt32*) = 0;
  virtual HRESULT STDMETHODCALLTYPE add_Closed(void*, void*) = 0;
  virtual HRESULT STDMETHODCALLTYPE remove_Closed(void*) = 0;
};
static const IID IID_IGraphicsCaptureSession = {
    0x814e42a9,0xf70f,0x4ad7,{0x93,0x9b,0xfd,0xdc,0xc6,0xeb,0x88,0x0d}};
struct IGraphicsCaptureSession_ : IInspectable_ {
  virtual HRESULT STDMETHODCALLTYPE Close() = 0;  // IClosable slot
  virtual HRESULT STDMETHODCALLTYPE StartCapture() = 0;
};
static const IID IID_IGraphicsCaptureSession2 = {
    0x2c39ae40,0x7d2e,0x5044,{0x80,0x4e,0x8b,0x67,0x99,0xd4,0xcf,0x9e}};
struct IGraphicsCaptureSession2_ : IInspectable_ {
  virtual HRESULT STDMETHODCALLTYPE get_IsCursorCaptureEnabled(BYTE*) = 0;
  virtual HRESULT STDMETHODCALLTYPE put_IsCursorCaptureEnabled(BYTE) = 0;
};
static const IID IID_IGraphicsCaptureSession3 = {
    0xf2cdd966,0x22ae,0x5ea1,{0x95,0x96,0x3a,0x28,0x93,0x44,0xc3,0xbe}};
struct IGraphicsCaptureSession3_ : IInspectable_ {
  virtual HRESULT STDMETHODCALLTYPE get_IsBorderRequired(BYTE*) = 0;
  virtual HRESULT STDMETHODCALLTYPE put_IsBorderRequired(BYTE) = 0;
};
struct IDirect3D11CaptureFrame_;
struct IGraphicsCaptureSession__;
static const IID IID_IDirect3D11CaptureFramePool = {
    0x24eb6d22,0x1975,0x422e,{0x82,0xe7,0x78,0x0d,0xbd,0x8d,0xdf,0x24}};
struct IDirect3D11CaptureFramePool_ : IInspectable_ {
  virtual HRESULT STDMETHODCALLTYPE Close() = 0;  // IClosable slot
  virtual HRESULT STDMETHODCALLTYPE Recreate(void*, int, int, SizeInt32) = 0;
  virtual HRESULT STDMETHODCALLTYPE TryGetNextFrame(
      IDirect3D11CaptureFrame_** ) = 0;
  virtual HRESULT STDMETHODCALLTYPE add_FrameArrived(void*, void*) = 0;
  virtual HRESULT STDMETHODCALLTYPE remove_FrameArrived(void*) = 0;
  virtual HRESULT STDMETHODCALLTYPE CreateCaptureSession(
      IGraphicsCaptureItem_*, IGraphicsCaptureSession_** ) = 0;
};
static const IID IID_IDirect3D11CaptureFramePoolStatics2 = {
    0x589b103f,0x6bbc,0x5df5,{0xa9,0x91,0x02,0xe2,0x8b,0x3b,0x66,0xd5}};
struct IDirect3D11CaptureFramePoolStatics2_ : IInspectable_ {
  virtual HRESULT STDMETHODCALLTYPE CreateFreeThreaded(
      void* device, int pixelFormat, int numberOfBuffers, SizeInt32 size,
      IDirect3D11CaptureFramePool_** ) = 0;
};
static const IID IID_IDirect3D11CaptureFrame = {
    0xfa50c623,0x38da,0x4b32,{0xac,0xf3,0xfa,0x97,0x34,0xad,0x80,0x0e}};
struct IDirect3D11CaptureFrame_ : IInspectable_ {
  virtual HRESULT STDMETHODCALLTYPE Close() = 0;  // IClosable slot
  virtual HRESULT STDMETHODCALLTYPE get_Surface(void**) = 0;
  virtual HRESULT STDMETHODCALLTYPE get_SystemRelativeTime(long long*) = 0;
  virtual HRESULT STDMETHODCALLTYPE get_ContentSize(SizeInt32*) = 0;
};
static const IID IID_IDirect3DDxgiInterfaceAccess = {
    0xa9b3d012,0x3df2,0x4ee3,{0xb8,0xd1,0x86,0x95,0xf4,0x57,0xd3,0xc1}};
struct IDirect3DDxgiInterfaceAccess_ : IUnknown {
  virtual HRESULT STDMETHODCALLTYPE GetInterface(REFIID, void**) = 0;
};
extern "C" HRESULT WINAPI CreateDirect3D11DeviceFromDXGIDevice(
    IDXGIDevice*, IInspectable**);

namespace adou::rot {
namespace {
const char* kShader = R"(
cbuffer C : register(b0) {
  float4 srcUv; float2 cs; float extent; float pad;
};
struct VSOut { float4 pos : SV_Position; float2 q : TEXCOORD0; };
VSOut vsMain(float2 pos : POSITION) {
  VSOut o; o.pos = float4(pos, 0, 1);
  o.q = float2(pos.x * 0.5, -pos.y * 0.5);
  return o;
}
Texture2D tex : register(t0);
SamplerState samp : register(s0);
float4 psMain(VSOut i) : SV_Target {
  float2 xy = i.q * extent;
  float2 p = float2(cs.x * xy.x + cs.y * xy.y,
                    -cs.y * xy.x + cs.x * xy.y);
  if (any(p < -0.5) || any(p > 0.5)) return float4(0, 0, 0, 1);
  float2 uv = srcUv.xy + (p + 0.5) * srcUv.zw;
  return tex.Sample(samp, uv);
}
)";
template <class T> struct ComPtr {
  T* p = nullptr;
  ~ComPtr() { reset(); }
  void reset(T* v = nullptr) { if (p) p->Release(); p = v; }
  T* get() const { return p; }
  T** put() { reset(); return &p; }
  T* operator->() const { return p; }
  explicit operator bool() const { return p != nullptr; }
};
}  // namespace

struct Renderer::Impl {
  Params params;
  std::mutex mu;
  std::thread th;
  std::atomic<bool> running{false}, failed{false}, started{false};
  ULONGLONG lastFailTick = 0;
  HANDLE wake = nullptr, stopEv = nullptr;

  bool start(const Params& p) {
    params = p; failed = false; started = false;
    wake = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    stopEv = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!wake || !stopEv) return false;
    running = true;
    th = std::thread([this] { run(); });
    for (int i = 0; i < 200 && running && !failed && !started; ++i)
      Sleep(5);
    if (failed || !running || !started) { stop(); return false; }
    return true;
  }
  void stop() {
    if (stopEv) SetEvent(stopEv);
    if (th.joinable()) th.join();
    running = false;
    if (wake) { CloseHandle(wake); wake = nullptr; }
    if (stopEv) { CloseHandle(stopEv); stopEv = nullptr; }
  }
  void fail() { failed = true; running = false; }

  void run() {
    RoInitialize(RO_INIT_MULTITHREADED);
    Params p;
    { std::lock_guard<std::mutex> g(mu); p = params; }
    ComPtr<ID3D11Device> dev; ComPtr<ID3D11DeviceContext> ctx;
    D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1,
        D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_1,
        D3D_FEATURE_LEVEL_10_0};
    if (FAILED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE,
            nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels, 4,
            D3D11_SDK_VERSION, dev.put(), nullptr, ctx.put())) || !dev)
      return fail();
    ComPtr<IDXGIDevice> dxgi;
    if (FAILED(dev->QueryInterface(IID_PPV_ARGS(dxgi.put())))) return fail();
    ComPtr<IInspectable> rtDevice;
    if (FAILED(CreateDirect3D11DeviceFromDXGIDevice(dxgi.get(),
            rtDevice.put())) || !rtDevice)
      return fail();
    // Capture item for stage window
    ComPtr<IGraphicsCaptureItem_> item;
    {
      HSTRING name = nullptr;
      const wchar_t* cls = L"Windows.Graphics.Capture.GraphicsCaptureItem";
      if (FAILED(WindowsCreateString(cls, (UINT32)wcslen(cls), &name)))
        return fail();
      ComPtr<IGraphicsCaptureItemInterop> interop;
      HRESULT hr = RoGetActivationFactory(
          name, IID_IGraphicsCaptureItemInterop, (void**)interop.put());
      WindowsDeleteString(name);
      if (FAILED(hr) || !interop) return fail();
      hr = interop->CreateForWindow(p.src, IID_IGraphicsCaptureItem,
                                    (void**)item.put());
      if (FAILED(hr) || !item) return fail();
    }
    SizeInt32 size{0, 0};
    if (FAILED(item->get_Size(&size)) || size.Width <= 0 ||
        size.Height <= 0)
      return fail();
    ComPtr<IDirect3D11CaptureFramePool_> pool;
    {
      HSTRING name = nullptr;
      const wchar_t* cls =
          L"Windows.Graphics.Capture.Direct3D11CaptureFramePool";
      if (FAILED(WindowsCreateString(cls, (UINT32)wcslen(cls), &name)))
        return fail();
      ComPtr<IDirect3D11CaptureFramePoolStatics2_> statics;
      HRESULT hr = RoGetActivationFactory(
          name, IID_IDirect3D11CaptureFramePoolStatics2,
          (void**)statics.put());
      WindowsDeleteString(name);
      if (FAILED(hr) || !statics) return fail();
      // DirectXPixelFormat::B8G8R8A8UIntNormalized = 87
      hr = statics->CreateFreeThreaded(rtDevice.get(), 87, 2, size,
                                       pool.put());
      if (FAILED(hr) || !pool) return fail();
    }
    ComPtr<IGraphicsCaptureSession_> session;
    if (FAILED(pool->CreateCaptureSession(item.get(), session.put())) ||
        !session)
      return fail();
    {
      ComPtr<IGraphicsCaptureSession2_> s2;
      if (SUCCEEDED(session->QueryInterface(
              IID_IGraphicsCaptureSession2, (void**)s2.put())) && s2)
        s2->put_IsCursorCaptureEnabled(0);
      ComPtr<IGraphicsCaptureSession3_> s3;
      if (SUCCEEDED(session->QueryInterface(
              IID_IGraphicsCaptureSession3, (void**)s3.put())) && s3)
        s3->put_IsBorderRequired(0);
    }
    if (FAILED(session->StartCapture())) return fail();
    // Swapchain on output window
    ComPtr<IDXGIFactory2> factory;
    if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(factory.put()))))
      return fail();
    RECT dc{}; GetClientRect(p.dest, &dc);
    int destW = std::max(1L, dc.right), destH = std::max(1L, dc.bottom);
    DXGI_SWAP_CHAIN_DESC1 sd{};
    sd.Width = (UINT)destW; sd.Height = (UINT)destH;
    sd.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    sd.SampleDesc.Count = 1;
    sd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
    sd.BufferCount = 2;
    sd.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
    sd.Scaling = DXGI_SCALING_STRETCH;
    ComPtr<IDXGISwapChain1> swap;
    if (FAILED(factory->CreateSwapChainForHwnd(dev.get(), p.dest, &sd,
            nullptr, nullptr, swap.put())) || !swap)
      return fail();
    ComPtr<ID3DBlob> vsBlob, psBlob;
    {
      ID3DBlob* e = nullptr;
      D3DCompile(kShader, strlen(kShader), nullptr, nullptr, nullptr,
                 "vsMain", "vs_5_0", 0, 0, vsBlob.put(), &e);
      if (e) e->Release();
      e = nullptr;
      D3DCompile(kShader, strlen(kShader), nullptr, nullptr, nullptr,
                 "psMain", "ps_5_0", 0, 0, psBlob.put(), &e);
      if (e) e->Release();
      if (!vsBlob || !psBlob) return fail();
    }
    ComPtr<ID3D11VertexShader> vs; ComPtr<ID3D11PixelShader> ps;
    dev->CreateVertexShader(vsBlob->GetBufferPointer(),
        vsBlob->GetBufferSize(), nullptr, vs.put());
    dev->CreatePixelShader(psBlob->GetBufferPointer(),
        psBlob->GetBufferSize(), nullptr, ps.put());
    if (!vs || !ps) return fail();
    ComPtr<ID3D11InputLayout> layout;
    {
      D3D11_INPUT_ELEMENT_DESC el{"POSITION", 0,
          DXGI_FORMAT_R32G32_FLOAT, 0, 0, D3D11_INPUT_PER_VERTEX_DATA, 0};
      dev->CreateInputLayout(&el, 1, vsBlob->GetBufferPointer(),
          vsBlob->GetBufferSize(), layout.put());
      if (!layout) return fail();
    }
    ComPtr<ID3D11Buffer> vbuf, cbuf;
    {
      float verts[] = {-1,-1, -1,1, 1,-1, 1,1};
      D3D11_BUFFER_DESC bd{};
      bd.ByteWidth = sizeof verts;
      bd.BindFlags = D3D11_BIND_VERTEX_BUFFER;
      D3D11_SUBRESOURCE_DATA init{verts, 0, 0};
      dev->CreateBuffer(&bd, &init, vbuf.put());
      bd.ByteWidth = 32;
      bd.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
      bd.Usage = D3D11_USAGE_DYNAMIC;
      bd.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
      dev->CreateBuffer(&bd, nullptr, cbuf.put());
      if (!vbuf || !cbuf) return fail();
    }
    ComPtr<ID3D11SamplerState> sampler;
    {
      D3D11_SAMPLER_DESC ss{};
      ss.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
      ss.AddressU = ss.AddressV = ss.AddressW =
          D3D11_TEXTURE_ADDRESS_CLAMP;
      dev->CreateSamplerState(&ss, sampler.put());
      if (!sampler) return fail();
    }
    started = true;  // only now claim the output (else DWM mirror)
    ComPtr<ID3D11Texture2D> tex;
    ComPtr<ID3D11ShaderResourceView> srv;
    int texW = 0, texH = 0;
    bool haveFrame = false;
    while (WaitForSingleObject(stopEv, 0) != WAIT_OBJECT_0) {
      WaitForSingleObject(stopEv, 16);
      if (WaitForSingleObject(stopEv, 0) == WAIT_OBJECT_0) break;
      Params cur;
      { std::lock_guard<std::mutex> g(mu); cur = params; }
      // drain to newest frame
      ComPtr<IDirect3D11CaptureFrame_> frame;
      for (;;) {
        IDirect3D11CaptureFrame_* f = nullptr;
        if (FAILED(pool->TryGetNextFrame(&f)) || !f) break;
        frame.reset(f);
      }
      if (frame) {
        ComPtr<IUnknown> surface;
        if (SUCCEEDED(frame->get_Surface((void**)surface.put())) &&
            surface) {
          ComPtr<IDirect3DDxgiInterfaceAccess_> access;
          if (SUCCEEDED(surface->QueryInterface(
                  IID_IDirect3DDxgiInterfaceAccess,
                  (void**)access.put())) && access) {
            ComPtr<ID3D11Texture2D> frameTex;
            if (SUCCEEDED(access->GetInterface(
                    IID_PPV_ARGS(frameTex.put()))) && frameTex) {
              D3D11_TEXTURE2D_DESC td{};
              frameTex->GetDesc(&td);
              if (!tex || texW != (int)td.Width ||
                  texH != (int)td.Height) {
                tex.reset(); srv.reset();
                td.BindFlags = D3D11_BIND_SHADER_RESOURCE;
                td.MiscFlags = 0;
                if (SUCCEEDED(dev->CreateTexture2D(&td, nullptr,
                        tex.put())) && tex) {
                  texW = (int)td.Width; texH = (int)td.Height;
                  dev->CreateShaderResourceView(tex.get(), nullptr,
                                                srv.put());
                }
              }
              if (tex && srv) {
                ctx->CopyResource(tex.get(), frameTex.get());
                haveFrame = true;
              }
            }
          }
        }
      }
      if (!IsWindow(cur.dest)) break;
      RECT cc{}; GetClientRect(cur.dest, &cc);
      int w = std::max(1L, cc.right), h = std::max(1L, cc.bottom);
      if (w != destW || h != destH) {
        destW = w; destH = h;
        ctx->OMSetRenderTargets(0, nullptr, nullptr);
        swap->ResizeBuffers(2, (UINT)w, (UINT)h,
                            DXGI_FORMAT_B8G8R8A8_UNORM, 0);
      }
      ComPtr<ID3D11Texture2D> back;
      if (FAILED(swap->GetBuffer(0, IID_PPV_ARGS(back.put()))) || !back)
        continue;
      ComPtr<ID3D11RenderTargetView> rtv;
      dev->CreateRenderTargetView(back.get(), nullptr, rtv.put());
      if (!rtv) continue;
      ID3D11RenderTargetView* rtvs[] = {rtv.get()};
      ctx->OMSetRenderTargets(1, rtvs, nullptr);
      float black[4] = {0,0,0,1};
      ctx->ClearRenderTargetView(rtv.get(), black);
      if (haveFrame && srv && !cur.blackout) {
        double a = cur.angleDeg * 3.141592653589793 / 180.0;
        float cb[8];
        double tw = std::max(1, texW), th = std::max(1, texH);
        cb[0] = (float)(cur.srcRect.left / tw);
        cb[1] = (float)(cur.srcRect.top / th);
        cb[2] = (float)((cur.srcRect.right - cur.srcRect.left) / tw);
        cb[3] = (float)((cur.srcRect.bottom - cur.srcRect.top) / th);
        cb[4] = (float)std::cos(a);
        cb[5] = (float)std::sin(a);
        cb[6] = (float)adou::scr::rotExtent(cur.angleDeg);
        cb[7] = 0;
        D3D11_MAPPED_SUBRESOURCE mapped{};
        if (SUCCEEDED(ctx->Map(cbuf.get(), 0, D3D11_MAP_WRITE_DISCARD,
                0, &mapped))) {
          memcpy(mapped.pData, cb, sizeof cb);
          ctx->Unmap(cbuf.get(), 0);
        }
        D3D11_VIEWPORT vp{0,0,(float)destW,(float)destH,0,1};
        ctx->RSSetViewports(1, &vp);
        ctx->IASetInputLayout(layout.get());
        ctx->IASetPrimitiveTopology(
            D3D11_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP);
        ID3D11Buffer* vbs[] = {vbuf.get()};
        UINT stride = 8, offset = 0;
        ctx->IASetVertexBuffers(0, 1, vbs, &stride, &offset);
        ctx->VSSetShader(vs.get(), nullptr, 0);
        ctx->PSSetShader(ps.get(), nullptr, 0);
        ID3D11Buffer* cbs[] = {cbuf.get()};
        ctx->PSSetConstantBuffers(0, 1, cbs);
        ID3D11ShaderResourceView* srvs[] = {srv.get()};
        ctx->PSSetShaderResources(0, 1, srvs);
        ID3D11SamplerState* ss[] = {sampler.get()};
        ctx->PSSetSamplers(0, 1, ss);
        ctx->Draw(4, 0);
        ID3D11ShaderResourceView* none[] = {nullptr};
        ctx->PSSetShaderResources(0, 1, none);
      }
      swap->Present(1, 0);
    }
    running = false;
    RoUninitialize();
  }
};

Renderer::Renderer() : impl_(std::make_unique<Impl>()) {}
Renderer::~Renderer() { stop(); }
bool Renderer::active() const { return impl_->running && !impl_->failed; }
void Renderer::stop() { impl_->stop(); }
bool Renderer::update(const Params& p) {
  if (!p.dest || !p.src) return false;
  if (impl_->running && !impl_->failed && impl_->started) {
    bool sameWindow;
    {
      std::lock_guard<std::mutex> g(impl_->mu);
      sameWindow = impl_->params.dest == p.dest &&
                   impl_->params.src == p.src;
      if (sameWindow) impl_->params = p;
    }
    if (sameWindow) return true;
    impl_->stop();
  } else if (impl_->running || impl_->failed) {
    impl_->stop();
    if (GetTickCount64() - impl_->lastFailTick < 5000) return false;
  }
  bool ok = impl_->start(p);
  if (!ok) impl_->lastFailTick = GetTickCount64();
  return ok;
}
}  // namespace adou::rot
