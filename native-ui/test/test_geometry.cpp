// Core tests: interaction geometry must match v0.20.13 rules.
#include <cstdio>
#include "../src/geometry.hpp"
#include "../src/output_logic.hpp"
#include "../src/sync_logic.hpp"
#include "../src/screen_logic.hpp"
#include "../src/gif_logic.hpp"

using namespace adou::geo;
static int failures = 0;
static void check(bool ok, const char* name) {
  std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
  if (!ok) ++failures;
}
static bool eq(const Rect& r, double x, double y, double w, double h) {
  return r.x == x && r.y == y && r.width == w && r.height == h;
}

int main() {
  // move
  check(eq(dragLayerRect({100, 100, 400, 225}, "move", 30, -20), 130, 80, 400, 225),
        "move");
  // resize east: west edge fixed
  check(eq(dragLayerRect({100, 100, 400, 225}, "resize-e", 50, 0), 100, 100, 450, 225),
        "resize-e opposite fixed");
  // resize west: east edge fixed
  check(eq(dragLayerRect({100, 100, 400, 225}, "resize-w", 50, 0), 150, 100, 350, 225),
        "resize-w opposite fixed");
  // resize north-west corner, min size 20
  check(eq(dragLayerRect({100, 100, 400, 225}, "resize-nw", 1000, 1000), 480, 305, 20, 20),
        "resize-nw min size");
  // snap move edge-to-edge within 12
  {
    auto s = snapLayerRect({505, 100, 400, 225}, "move", {{0, 0, 500, 500}}, {});
    check(s.rect.x == 500 && s.hasGuideX && s.guideX == 500, "snap edge-to-edge");
  }
  // snap move centre-to-centre
  {
    auto s = snapLayerRect({310, 100, 400, 225}, "move", {{0, 0, 1020, 500}}, {});
    check(s.rect.x == 310 && s.hasGuideX, "snap centre line present");
  }
  // no snap beyond threshold
  {
    auto s = snapLayerRect({530, 100, 400, 225}, "move", {{0, 0, 500, 500}}, {});
    check(s.rect.x == 530 && !s.hasGuideX, "no snap beyond 12");
  }
  // snap resize east edge to other layer edge
  {
    auto s = snapLayerRect({0, 0, 495, 225}, "resize-e", {{500, 0, 400, 225}}, {});
    check(s.rect.width == 500 && s.hasGuideX && s.guideX == 500,
          "snap resize edge");
  }
  // screen-management boxes snap (map/stage/display)
  {
    auto a = snapLayerRect({970, 10, 960, 1080}, "move",
        {{0, 0, 960, 1080}}, {{0, 0, 1920, 1080}}, 48);
    check(a.rect.x == 960 && a.hasGuideX, "map block snaps edge");
    auto b = snapLayerRect({1930, 0, 960, 1080}, "move",
        {{0, 0, 1920, 1080}}, {}, 48);
    check(b.rect.x == 1920 && b.hasGuideX, "stage block snaps edge");
    auto c = snapLayerRect({0, 0, 1910, 1080}, "resize-e",
        {{0, 0, 1920, 1080}}, {}, 48);
    check(c.rect.width == 1920 && c.hasGuideX, "display frame resize snaps");
    auto d = snapLayerRect({1200, 300, 960, 1080}, "move",
        {{0, 0, 960, 1080}}, {}, 48);
    check(d.rect.x == 1200 && !d.hasGuideX, "screen block beyond threshold");
    // centre snap: block centre to display centre
    auto e = snapLayerRect({500, 0, 960, 1080}, "move",
        {{0, 0, 1920, 1080}}, {}, 48);
    check(e.rect.x == 480 && e.hasGuideX && e.guideX == 960,
          "map block centre snaps to display centre");
  }
  // drop inside screen frame fills screen
  {
    auto d = rectForNewMedia({0, 0, 1920, 1080}, {{0, 0, 1920, 1080}}, {},
                             true, 900, 500);
    check(eq(d.rect, 0, 0, 1920, 1080) && d.snapped == "screen",
          "drop in frame fills screen");
  }
  // drop outside frame lands centred on mouse, 960x540
  {
    auto d = rectForNewMedia({0, 0, 1920, 1080}, {{0, 0, 960, 540}},
                             {{0, 0, 960, 540}}, true, 1500, 800);
    check(eq(d.rect, 1020, 530, 960, 540) && d.snapped == "point",
          "drop outside lands on mouse");
  }
  // menu add (no point) fills largest frame
  {
    auto d = rectForNewMedia({0, 0, 1920, 1080}, {},
                             {{10, 10, 320, 180}, {0, 0, 1280, 720}},
                             false, 0, 0);
    check(eq(d.rect, 0, 0, 1280, 720) && d.snapped == "frame",
          "menu add fills main frame");
  }
  // output target selection
  using adou::out::MonitorRect;
  check(adou::out::chooseOutputMonitor(
            {{0,0,1920,1080,true},{1920,0,1920,1080,false}}) == 1,
        "output picks extended");
  check(adou::out::chooseOutputMonitor({{0,0,1920,1080,true}}) == -1,
        "primary only no output");
  check(adou::out::chooseOutputMonitor(
            {{0,0,1920,1080,true},{1920,0,1280,720,false},
             {3200,0,3840,2160,false}}) == 2,
        "largest extended wins");
  {
    auto m = adou::out::mapLayerToOutput({480,270,960,540},
                                         {0,0,1920,1080}, 3840, 2160);
    check(m.x == 960 && m.y == 540 && m.width == 1920 && m.height == 1080,
          "layer maps to output");
  }
  // single decode: realtime video decodes once on stage, views mirror
  check(adou::sync::decodeSite(true, true) == adou::sync::DecodeSite::Stage,
        "realtime video single stage decode");
  check(adou::sync::decodeSite(false, true) == adou::sync::DecodeSite::Canvas,
        "preedit canvas decodes separately");
  check(adou::sync::realtimeDecoders(3, 0) == 3, "3 videos 3 decoders not 9");
  check(adou::sync::realtimeDecoders(4, 1) == 3, "clone adds no decoder");
  check(!adou::sync::cloneDecodes(), "clone never decodes");

  // screen management (v0.20.13 model)
  {
    auto pr = adou::scr::mapToDisplayPixels({960, 0, 960, 1080},
        {0, 0, 1920, 1080}, 1920, 0, 3840, 2160);
    check(pr.x == 3840 && pr.y == 0 && pr.w == 1920 && pr.h == 2160,
          "screen map scales by res/phys");
    check(adou::scr::fixDisplayIdxAfterDelete(1, 1) == -1 &&
              adou::scr::fixDisplayIdxAfterDelete(2, 1) == 1 &&
              adou::scr::fixDisplayIdxAfterDelete(0, 1) == 0,
          "delete display fixes screen index");
    long keys[2] = {adou::scr::outputKey(0, 0, 1920, 1080), -1};
    check(!adou::scr::bindingAvailable(keys, 2, keys[0], 1) &&
              adou::scr::bindingAvailable(keys, 2, keys[0], 0),
          "duplicate output binding blocked");
    auto fp = adou::scr::footprint({0, 0, 1920, 1080}, 90);
    check(fp.width > 1079 && fp.width < 1081 &&
              fp.height > 1919 && fp.height < 1921,
          "rotated footprint swaps size");
    auto u = adou::scr::unionRect({0, 0, 1920, 1080}, {1920, 0, 960, 1080});
    check(eq(u, 0, 0, 2880, 1080), "stage union covers all screens");
  }
  // screen block vs display overlap (Zhang 2026-12-30)
  {
    auto none = adou::scr::intersectRect({2589, 1118, 1920, 1080},
                                         {2560, 0, 1920, 1080});
    check(none.width <= 0 || none.height <= 0,
          "screen below display does not overlap, no output");
    auto part = adou::scr::intersectRect({960, 540, 1920, 1080},
                                         {0, 0, 1920, 1080});
    check(eq(part, 960, 540, 960, 540), "partial overlap intersects");
    auto src = adou::scr::overlapStageSrc({960, 540, 1920, 1080}, part,
                                          {0, 0, 1920, 1080});
    check(eq(src, 0, 0, 960, 540),
          "partial overlap outputs only overlapping stage part");
    check(adou::scr::dimAlpha(0) == 0 && adou::scr::dimAlpha(50) == 127 &&
              adou::scr::dimAlpha(100) == 255,
          "outside-frame dim 0/50/100");
  }
  {
    check(!adou::scr::displayShownInMap(true, true, false),
          "primary display frame hidden");
    check(adou::scr::displayShownInMap(false, true, false),
          "non-primary display shown even when empty");
    check(adou::scr::displayShownInMap(true, true, true),
          "eye force-show primary display");
    check(!adou::scr::displayShownInMap(false, false, true),
          "eye off hides display frame");
    Rect stg[2] = {{-480,25,1920,1080},{1440,25,960,1080}};
    auto sh = adou::scr::stageOriginShift(stg, 2);
    check(sh.x == 480 && sh.y == -25 && stg[0].x + sh.x == 0 &&
              stg[1].x + sh.x == 1920,
          "stage origin normalized to 0, relative layout kept");
  }
  {
    std::vector<unsigned char> black((size_t)320*180*4, 0);
    check(!adou::scr::thumbUsable(black.data(), 320, 180),
          "black thumb grab rejected");
    for (size_t k = 0; k < black.size() / 2; ++k) black[k] = 200;
    check(adou::scr::thumbUsable(black.data(), 320, 180),
          "lit thumb grab usable");
  }
  {
    std::vector<int> d = {100, 200, 300};
    check(adou::gif::totalMs(d) == 600, "gif total duration");
    check(adou::gif::frameAt(d, 0, true) == 0 &&
          adou::gif::frameAt(d, 100, true) == 1 &&
          adou::gif::frameAt(d, 599, true) == 2 &&
          adou::gif::frameAt(d, 600, true) == 0, "gif loop wraps");
    check(adou::gif::frameAt(d, 9999, false) == 2, "gif freeze last");
    std::vector<int> one = {100};
    check(adou::gif::frameAt(one, 5000, true) == 0, "static gif frame 0");
    check(adou::gif::effectiveDwellSec(true, 600, 5) == 0.6 &&
          adou::gif::effectiveDwellSec(false, 0, 5) == 5,
          "gif dwell by duration, static dwell unchanged");
  }
  // rotated screen output + outside-frame dim (Zhang 2026-12-30)
  {
    using namespace adou::scr;
    check(dimOpacity(0) == 255 && dimOpacity(50) == 128 &&
              dimOpacity(100) == 0,
          "dim 50 half visible, 0 bright, 100 hidden");
    Rect layers[1] = {{1500, 760, 560, 340}};
    auto view = stageViewRect({0, 0, 1920, 1080}, layers, 1);
    check(eq(view, 0, 0, 2060, 1100),
          "stage view contains overflow, not clipped");
    Rect inside[1] = {{100, 100, 800, 450}};
    check(eq(stageViewRect({0, 0, 1920, 1080}, inside, 1),
             0, 0, 1920, 1080),
          "stage view equals stage when nothing exceeds");
    auto tl180 = rotatedSrcUv(-0.5, -0.5, 180);
    auto br180 = rotatedSrcUv(0.5, 0.5, 180);
    check(tl180.u > 0.99 && tl180.v > 0.99 && br180.u < 0.01 &&
              br180.v < 0.01,
          "180 output upside down");
    auto right90 = rotatedSrcUv(0.5, 0, 90);
    auto top90 = rotatedSrcUv(0, -0.5, 90);
    check(right90.u > 0.49 && right90.u < 0.51 && right90.v < 0.01 &&
              top90.u < 0.01 && top90.v > 0.49 && top90.v < 0.51,
          "90 output clockwise");
    auto right270 = rotatedSrcUv(0.5, 0, 270);
    check(right270.v > 0.99, "270 output counter-clockwise");
    auto corner45 = rotatedSrcUv(0.5, 0.5, 45);
    check(!corner45.inside && rotatedSrcUv(0, 0, 45).inside,
          "45 whole picture visible, corners black");
    check(rotationActive(90) && rotationActive(-180) &&
              !rotationActive(0) && !rotationActive(360),
          "rotation active detection");
  }
  check(adou::sync::switchState(2, 0, 0, 0.1, 3.0) ==
            adou::sync::SwitchState::HoldOld,
        "switch holds old while new loading");
  check(adou::sync::switchState(2, 2, 0, 0.5, 3.0) ==
            adou::sync::SwitchState::ReleaseOld,
        "switch releases old at first frames");
  check(adou::sync::switchState(0, 0, 0, 0.0, 3.0) ==
            adou::sync::SwitchState::ReleaseOld,
        "image-only switch releases immediately");
  check(adou::sync::switchState(1, 0, 0, 3.5, 3.0) ==
            adou::sync::SwitchState::ReleaseOld,
        "switch timeout releases old");
  check(adou::sync::switchState(1, 0, 1, 3.5, 3.0) ==
            adou::sync::SwitchState::KeepOldBroken,
        "missing new media keeps old, no black");
  std::printf(failures ? "FAILURES %d\n" : "ALL PASS\n", failures);
  return failures ? 1 : 0;
}
