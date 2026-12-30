#include "rot_output.hpp"

#if defined(_MSC_VER)
#ifndef _SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS
#define _SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS
#endif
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
#include <atomic>
#include <cmath>
#include <cstring>
#include <mutex>
#include <thread>
#include <winrt/base.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include "screen_logic.hpp"

using namespace winrt::Windows::Graphics;
using namespace winrt::Windows::Graphics::Capture;
using namespace winrt::Windows::Graphics::DirectX;

namespace adou::rot {
namespace {

const char* kShader = R"(
cbuffer C : register(b0) {
  float4 srcUv;   // xy = uv origin, zw = uv size
  float2 cs;      // cos, sin of clockwise angle
  float extent;   // |cos|+|sin|
  float pad;
};
struct VSOut { float4 pos : SV_Position; float2 q : TEXCOORD0; };
VSOut vsMain(float2 pos : POSITION) {
  VSOut o; o.pos = float4(pos, 0, 1);
  o.q = float2(pos.x * 0.5, -pos.y * 0.5);  // y down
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

struct ComRelease {
  template <class T> void operator()(T* p) const { if (p) p->Release(); }
};
template <class T> using ComPtr = std::unique_ptr<T, ComRelease>;

}  // namespace

struct Renderer::Impl {
  Params params;
  std::mutex mu;
  std::thread th;
  std::atomic<bool> running{false};
  std::atomic<bool> failed{false};
  std::atomic<bool> started{false};
  HANDLE wake = nullptr;   // frame arrived / params changed
  HANDLE stopEv = nullptr;

  bool start(const Params& p) {
    params = p;
    failed = false;
    started = false;
    wake = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    stopEv = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!wake || !stopEv) return false;
    running = true;
    th = std::thread([this] { run(); });
    // Give capture a moment to prove itself; if it died already the
    // caller keeps the DWM mirror instead of a black output.
    for (int i = 0; i < 100 && running && !failed && !started; ++i)
      Sleep(5);
    if (failed || !running) { stop(); return false; }
    return true;
  }
  void stop() {
    if (stopEv) SetEvent(stopEv);
    if (th.joinable()) th.join();
    running = false;
    if (wake) { CloseHandle(wake); wake = nullptr; }
    if (stopEv) { CloseHandle(stopEv); stopEv = nullptr; }
  }
  void run() {
    try {
      winrt::init_apartment(winrt::apartment_type::multi_threaded);
      Params p;
      { std::lock_guard<std::mutex> g(mu); p = params; }
      // D3D11 device
      ComPtr<ID3D11Device> dev;
      ComPtr<ID3D11DeviceContext> ctx;
      D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1,
                                    D3D_FEATURE_LEVEL_11_0,
                                    D3D_FEATURE_LEVEL_10_1,
                                    D3D_FEATURE_LEVEL_10_0};
      ID3D11Device* rawDev = nullptr;
      ID3D11DeviceContext* rawCtx = nullptr;
      HRESULT hr = D3D11CreateDevice(
          nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
          D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels, 4,
          D3D11_SDK_VERSION, &rawDev, nullptr, &rawCtx);
      if (FAILED(hr) || !rawDev) { failed = true; running = false; return; }
      dev.reset(rawDev); ctx.reset(rawCtx);
      ComPtr<IDXGIDevice> dxgi;
      {
        IDXGIDevice* raw = nullptr;
        if (FAILED(dev->QueryInterface(IID_PPV_ARGS(&raw))) || !raw) {
          failed = true; running = false; return;
        }
        dxgi.reset(raw);
      }
      winrt::com_ptr<::IInspectable> insp;
      if (FAILED(CreateDirect3D11DeviceFromDXGIDevice(dxgi.get(),
                                                      insp.put()))) {
        failed = true; running = false; return;
      }
      auto rtDevice = insp.as<Direct3D11::IDirect3DDevice>();
      // Capture item for the stage window (works while occluded)
      GraphicsCaptureItem item{nullptr};
      {
        auto interop = winrt::get_activation_factory<
            GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
        hr = interop->CreateForWindow(
            p.src, winrt::guid_of<GraphicsCaptureItem>(),
            winrt::put_abi(item));
        if (FAILED(hr) || !item) { failed = true; running = false; return; }
      }
      auto size = item.Size();
      if (size.Width <= 0 || size.Height <= 0) {
        failed = true; running = false; return;
      }
      auto pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
          rtDevice, DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, size);
      auto session = pool.CreateCaptureSession(item);
      session.IsCursorCaptureEnabled(false);
      try { session.IsBorderRequired(false); } catch (...) {}
      pool.FrameArrived(
          [this](Direct3D11CaptureFramePool const&,
                 winrt::Windows::Foundation::IInspectable const&) {
            if (wake) SetEvent(wake);
          });
      session.StartCapture();
      started = true;
      // Swapchain on the output window
      ComPtr<IDXGIFactory2> factory;
      {
        IDXGIFactory2* raw = nullptr;
        if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&raw))) || !raw) {
          failed = true; running = false; return;
        }
        factory.reset(raw);
      }
      RECT dc{};
      GetClientRect(p.dest, &dc);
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
      {
        IDXGISwapChain1* raw = nullptr;
        if (FAILED(factory->CreateSwapChainForHwnd(dev.get(), p.dest, &sd,
                                                   nullptr, nullptr, &raw)) ||
            !raw) { failed = true; running = false; return; }
        swap.reset(raw);
      }
      // Shaders
      ComPtr<ID3DBlob> vsBlob, psBlob;
      {
        ID3DBlob *v = nullptr, *ps = nullptr, *e = nullptr;
        D3DCompile(kShader, std::strlen(kShader), nullptr, nullptr,
                   nullptr, "vsMain", "vs_5_0", 0, 0, &v, &e);
        if (e) e->Release();
        e = nullptr;
        D3DCompile(kShader, std::strlen(kShader), nullptr, nullptr,
                   nullptr, "psMain", "ps_5_0", 0, 0, &ps, &e);
        if (e) e->Release();
        if (!v || !ps) {
          if (v) v->Release();
          if (ps) ps->Release();
          failed = true; running = false; return;
        }
        vsBlob.reset(v); psBlob.reset(ps);
      }
      ComPtr<ID3D11VertexShader> vs;
      ComPtr<ID3D11PixelShader> ps;
      {
        ID3D11VertexShader* v = nullptr;
        ID3D11PixelShader* q = nullptr;
        dev->CreateVertexShader(vsBlob->GetBufferPointer(),
                                vsBlob->GetBufferSize(), nullptr, &v);
        dev->CreatePixelShader(psBlob->GetBufferPointer(),
                               psBlob->GetBufferSize(), nullptr, &q);
        if (!v || !q) {
          if (v) v->Release();
          if (q) q->Release();
          failed = true; running = false; return;
        }
        vs.reset(v); ps.reset(q);
      }
      ComPtr<ID3D11InputLayout> layout;
      {
        D3D11_INPUT_ELEMENT_DESC el{"POSITION", 0,
            DXGI_FORMAT_R32G32_FLOAT, 0, 0,
            D3D11_INPUT_PER_VERTEX_DATA, 0};
        ID3D11InputLayout* raw = nullptr;
        dev->CreateInputLayout(&el, 1, vsBlob->GetBufferPointer(),
                               vsBlob->GetBufferSize(), &raw);
        if (!raw) { failed = true; running = false; return; }
        layout.reset(raw);
      }
      ComPtr<ID3D11Buffer> vbuf, cbuf;
      {
        float verts[] = {-1, -1, -1, 1, 1, -1, 1, 1};
        D3D11_BUFFER_DESC bd{};
        bd.ByteWidth = sizeof verts;
        bd.BindFlags = D3D11_BIND_VERTEX_BUFFER;
        D3D11_SUBRESOURCE_DATA init{verts, 0, 0};
        ID3D11Buffer* raw = nullptr;
        dev->CreateBuffer(&bd, &init, &raw);
        if (!raw) { failed = true; running = false; return; }
        vbuf.reset(raw);
        bd.ByteWidth = 32;
        bd.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        bd.Usage = D3D11_USAGE_DYNAMIC;
        bd.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
        raw = nullptr;
        dev->CreateBuffer(&bd, nullptr, &raw);
        if (!raw) { failed = true; running = false; return; }
        cbuf.reset(raw);
      }
      ComPtr<ID3D11SamplerState> sampler;
      {
        D3D11_SAMPLER_DESC ss{};
        ss.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
        ss.AddressU = ss.AddressV = ss.AddressW =
            D3D11_TEXTURE_ADDRESS_CLAMP;
        ID3D11SamplerState* raw = nullptr;
        dev->CreateSamplerState(&ss, &raw);
        if (!raw) { failed = true; running = false; return; }
        sampler.reset(raw);
      }
      ComPtr<ID3D11Texture2D> tex;
      ComPtr<ID3D11ShaderResourceView> srv;
      int texW = 0, texH = 0;
      bool haveFrame = false;
      while (WaitForSingleObject(stopEv, 0) != WAIT_OBJECT_0) {
        HANDLE waits[2] = {stopEv, wake};
        WaitForMultipleObjects(2, waits, FALSE, 100);
        if (WaitForSingleObject(stopEv, 0) == WAIT_OBJECT_0) break;
        Params cur;
        { std::lock_guard<std::mutex> g(mu); cur = params; }
        // drain to newest frame
        Direct3D11CaptureFrame frame{nullptr};
        while (auto f = pool.TryGetNextFrame()) frame = f;
        if (frame) {
          auto access = frame.Surface()
              .as<::Windows::Graphics::DirectX::Direct3D11::
                      IDirect3DDxgiInterfaceAccess>();
          ID3D11Texture2D* rawTex = nullptr;
          if (access && SUCCEEDED(access->GetInterface(
                  IID_PPV_ARGS(&rawTex))) && rawTex) {
            ComPtr<ID3D11Texture2D> frameTex(rawTex);
            D3D11_TEXTURE2D_DESC td{};
            frameTex->GetDesc(&td);
            if (!tex || texW != (int)td.Width ||
                texH != (int)td.Height) {
              tex.reset(); srv.reset();
              td.BindFlags = D3D11_BIND_SHADER_RESOURCE;
              td.MiscFlags = 0;
              ID3D11Texture2D* raw = nullptr;
              if (SUCCEEDED(dev->CreateTexture2D(&td, nullptr, &raw)) &&
                  raw) {
                tex.reset(raw);
                texW = (int)td.Width; texH = (int)td.Height;
                ID3D11ShaderResourceView* rawSrv = nullptr;
                dev->CreateShaderResourceView(tex.get(), nullptr, &rawSrv);
                srv.reset(rawSrv);
              }
            }
            if (tex && srv) {
              ctx->CopyResource(tex.get(), frameTex.get());
              haveFrame = true;
            }
          }
          frame.Close();
        }
        if (!IsWindow(cur.dest)) break;
        RECT cc{};
        GetClientRect(cur.dest, &cc);
        int w = std::max(1L, cc.right), h = std::max(1L, cc.bottom);
        if (w != destW || h != destH) {
          destW = w; destH = h;
          ctx->OMSetRenderTargets(0, nullptr, nullptr);
          swap->ResizeBuffers(2, (UINT)w, (UINT)h,
                              DXGI_FORMAT_B8G8R8A8_UNORM, 0);
        }
        ComPtr<ID3D11Texture2D> back;
        {
          ID3D11Texture2D* raw = nullptr;
          if (FAILED(swap->GetBuffer(0, IID_PPV_ARGS(&raw))) || !raw)
            continue;
          back.reset(raw);
        }
        ComPtr<ID3D11RenderTargetView> rtv;
        {
          ID3D11RenderTargetView* raw = nullptr;
          dev->CreateRenderTargetView(back.get(), nullptr, &raw);
          if (!raw) continue;
          rtv.reset(raw);
        }
        ID3D11RenderTargetView* rtvs[] = {rtv.get()};
        ctx->OMSetRenderTargets(1, rtvs, nullptr);
        float black[4] = {0, 0, 0, 1};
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
            std::memcpy(mapped.pData, cb, sizeof cb);
            ctx->Unmap(cbuf.get(), 0);
          }
          D3D11_VIEWPORT vp{0, 0, (float)destW, (float)destH, 0, 1};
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
      session.Close();
      pool.Close();
    } catch (...) {
      failed = true;
    }
    running = false;
  }
};

Renderer::Renderer() : impl_(std::make_unique<Impl>()) {}
Renderer::~Renderer() { stop(); }
bool Renderer::active() const { return impl_->running && !impl_->failed; }
void Renderer::stop() { impl_->stop(); }
bool Renderer::update(const Params& p) {
  if (!p.dest || !p.src) return false;
  if (impl_->running && !impl_->failed) {
    bool sameWindow;
    {
      std::lock_guard<std::mutex> g(impl_->mu);
      sameWindow = impl_->params.dest == p.dest &&
                   impl_->params.src == p.src;
      if (sameWindow) impl_->params = p;
    }
    if (sameWindow) {
      if (impl_->wake) SetEvent(impl_->wake);
      return true;
    }
    impl_->stop();
  }
  return impl_->start(p);
}

}  // namespace adou::rot

#else  // non-MSVC (local mingw syntax check): capture unavailable
namespace adou::rot {
struct Renderer::Impl {};
Renderer::Renderer() : impl_(std::make_unique<Impl>()) {}
Renderer::~Renderer() = default;
bool Renderer::update(const Params&) { return false; }
void Renderer::stop() {}
bool Renderer::active() const { return false; }
}  // namespace adou::rot
#endif
