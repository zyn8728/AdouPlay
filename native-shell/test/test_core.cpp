// Portable core tests: run anywhere with a C++17 compiler.
//   g++ -std=c++17 -I src test/test_core.cpp -o /tmp/test_core && /tmp/test_core
#include <cassert>
#include <cmath>
#include <cstdio>
#include <string>

#include "mpv_ipc.hpp"
#include "placement.hpp"

using namespace adou;

static bool near(double a, double b) { return std::fabs(a - b) < 1e-9; }

int main() {
  // IPC command building incl. Windows path + quote escaping
  std::string cmd = mpv::buildCommand(
      {"loadfile", "C:\\素材\\广州 \"未来\".mp4", "replace"}, 7);
  assert(cmd.find("\"request_id\":7") != std::string::npos);
  assert(cmd.find("C:\\\\素材") != std::string::npos);
  assert(cmd.find("\\\"未来\\\"") != std::string::npos);
  assert(!cmd.empty() && cmd.back() == '\n');

  std::string set = mpv::buildSetProperty("pause", "true", 8);
  assert(set ==
         "{\"command\":[\"set_property\",\"pause\",true],"
         "\"request_id\":8}\n");

  std::uint64_t id = 0;
  assert(mpv::extractUint("{\"data\":1.5,\"request_id\":42,"
                          "\"error\":\"success\"}",
                          "request_id", id));
  assert(id == 42);
  assert(mpv::replyOk("{\"error\":\"success\",\"request_id\":42}"));
  assert(!mpv::replyOk("{\"error\":\"property not found\"}"));
  assert(mpv::isEvent("{\"event\":\"end-file\",\"reason\":\"eof\"}",
                      "end-file"));
  assert(!mpv::isEvent("{\"event\":\"file-loaded\"}", "end-file"));

  auto args = mpv::layerArgs("12345", "\\\\.\\pipe\\adou-1", "");
  bool hasWid = false, hasCacheCap = false, hasHwdec = false;
  for (auto& a : args) {
    if (a == "--wid=12345") hasWid = true;
    if (a == "--demuxer-max-bytes=32MiB") hasCacheCap = true;
    if (a == "--hwdec=auto-safe") hasHwdec = true;
  }
  assert(hasWid && hasCacheCap && hasHwdec);

  // Placement: layer fills stage screen exactly -> fills block
  geom::Rect r = geom::mapLayerToDisplay({0, 0, 1920, 1080},
                                         {0, 0, 1920, 1080},
                                         {0, 0, 3840, 2160});
  assert(near(r.w, 3840) && near(r.h, 2160));

  // Layer half off the right edge of the screen -> clipped half
  r = geom::mapLayerToDisplay({960, 0, 1920, 1080}, {0, 0, 1920, 1080},
                              {100, 50, 1920, 1080});
  assert(near(r.x, 1060) && near(r.w, 960));

  // Layer not touching this screen -> empty (no window on neighbour)
  r = geom::mapLayerToDisplay({3000, 0, 500, 500}, {0, 0, 1920, 1080},
                              {0, 0, 1920, 1080});
  assert(r.empty());

  // Independent X/Y scale (display block edited apart from stage)
  r = geom::mapLayerToDisplay({0, 0, 1000, 1000}, {0, 0, 1000, 1000},
                              {0, 0, 2000, 500});
  assert(near(r.w, 2000) && near(r.h, 500));

  auto ir = geom::roundRect({10.4, 20.6, 100.2, 50.0});
  assert(ir.x == 10 && ir.y == 21 && ir.w == 101 && ir.h == 50);

  std::puts("native-shell core tests: ALL PASS");
  return 0;
}
