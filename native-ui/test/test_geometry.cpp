// Core tests: interaction geometry must match v0.20.13 rules.
#include <cmath>
#include <cstdio>
#include "../src/geometry.hpp"
#include "../src/output_logic.hpp"
#include "../src/sync_logic.hpp"
#include "../src/screen_logic.hpp"
#include "../src/gif_logic.hpp"
#include "../src/composite.hpp"
#include "../src/preload.hpp"
#include "../src/shared_tex.hpp"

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
  {
    // GPU composite (AdouPlay-13): no lavfi movie+overlay graph,
    // per-layer hwdec textures + shader quads. Pure math here:
    // crop in layer frame + composite cap at display resolution.
    auto cuv = adou::comp::cropUv(1920,1080,960,0,0,0);
    check(cuv.u0==0.5 && cuv.u1==1.0,
          "crop in layer frame: 1920 frame crop 960 = half picture");
    auto cuv2 = adou::comp::cropUv(1920,1080,0,0,540,0);
    check(cuv2.v0==0.5 && cuv2.v1==1.0, "crop top half in frame");
    check(adou::comp::capScale(7680,4320,3840,2160)==0.5,"composite capped at display 4K not 8K");
    check(adou::comp::capScale(1920,1080,3840,2160)==1.0,"composite under cap unscaled");
    // AdouPlay-14 black-screen fixes: hwdec fallback ladder and
    // opaque video alpha (only alpha-channel images use alpha).
    check(adou::comp::nextHwMode(0)==1 && adou::comp::nextHwMode(1)==2 &&
          adou::comp::nextHwMode(2)==-1,
          "hwdec fallback d3d11va -> copy -> software decode");
    check(!adou::comp::layerUsesAlpha(false,true) &&
          adou::comp::layerUsesAlpha(true,true) &&
          !adou::comp::layerUsesAlpha(true,false),
          "video opaque, only alpha image uses texture alpha");
  }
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
  // decode display first, canvas mirrors a copy (Zhang model)
  check(adou::sync::decodeSite(true, true, true, false) ==
            adou::sync::DecodeSite::Display,
        "realtime decode goes to display first");
  check(adou::sync::decodeSite(true, true, false, false) ==
            adou::sync::DecodeSite::Stage,
        "no display falls back to stage");
  check(adou::sync::decodeSite(true, true, true, true) ==
            adou::sync::DecodeSite::Stage,
        "rotated/clone falls back to stage");
  check(adou::sync::decodeSite(false, true, true, false) ==
            adou::sync::DecodeSite::Canvas,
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
    // 33版: 已绑定项也能选, 找到原持有者互换, 不拦
    check(adou::scr::bindingHolder(keys, 2, keys[0], 1) == 0 &&
              adou::scr::bindingHolder(keys, 2, keys[0], 0) == -1 &&
              adou::scr::bindingHolder(keys, 2, 424242, 1) == -1,
          "bound output selectable, holder found for swap");
    // 33版: 添加屏幕默认整屏, 不是 960x1080 半屏
    adou::scr::DispSize ds[2] = {{2560, 1600, true, true},
                                 {1920, 1080, false, true}};
    auto sz = adou::scr::defaultScreenSize(ds, 2);
    check(sz.w == 1920 && sz.h == 1080,
          "added screen defaults to whole extended display");
    auto sz2 = adou::scr::defaultScreenSize(ds, 1);
    check(sz2.w == 2560 && sz2.h == 1600,
          "added screen defaults to whole primary if only display");
    auto sz3 = adou::scr::defaultScreenSize(nullptr, 0);
    check(sz3.w == 1920 && sz3.h == 1080,
          "added screen fallback 1920x1080 whole");
    // 36版: 新加显示器默认1920x1080整屏; 选显示器跟分辨率走
    auto nd = adou::scr::newDisplayDefaultSize();
    check(nd.w == 1920 && nd.h == 1080,
          "new display defaults to 1920x1080 whole");
    auto fol = adou::scr::sizeFollowingMonitor(3840, 2160);
    check(fol.w == 3840 && fol.h == 2160,
          "selecting output follows monitor resolution");
    auto fol0 = adou::scr::sizeFollowingMonitor(0, 0);
    check(fol0.w == 1920 && fol0.h == 1080,
          "bad monitor size falls back to 1920x1080");
    adou::scr::MonPick mp[2] = {{true, true}, {false, true}};
    check(adou::scr::pickDisplayToAdd(mp, 2) == 1,
          "add display prefers free extended over primary");
    adou::scr::MonPick mp2[2] = {{true, true}, {false, false}};
    check(adou::scr::pickDisplayToAdd(mp2, 2) == 0,
          "add display takes primary only if no extended free");
    adou::scr::MonPick mp3[1] = {{false, false}};
    check(adou::scr::pickDisplayToAdd(mp3, 1) == -1,
          "no free output -> unbound 1920x1080 default");
    // 37版: 添加屏幕跟新添加/所选显示器整屏走, 不是第一块;
    // 手动改过的显示尺寸 (phys) 就跟手动的, 不覆盖回去
    adou::scr::DispSize ds37[2] = {{1920, 1080, false, true},
                                   {3840, 2160, false, true}};
    auto a37 = adou::scr::addedScreenSize(ds37, 2, 1);
    check(a37.w == 3840 && a37.h == 2160,
          "added screen follows selected/new display whole size");
    adou::scr::DispSize ds37m[2] = {{1920, 1080, false, true},
                                    {1600, 900, false, false}};
    auto m37 = adou::scr::addedScreenSize(ds37m, 2, 1);
    check(m37.w == 1600 && m37.h == 900,
          "added screen follows manually edited display size");
    auto f37 = adou::scr::addedScreenSize(ds37, 2, -1);
    check(f37.w == 1920 && f37.h == 1080,
          "no selection falls back to first extended whole");
    auto e37 = adou::scr::addedScreenSize(nullptr, 0, 0);
    check(e37.w == 1920 && e37.h == 1080,
          "no display falls back to 1920x1080 whole");
    // 38版 regression (Zhang真机37: 显示器1/屏幕1 3840x1080,
    // 新加显示器2蓝框1920, 添加屏幕2却3840溢出): dialog open
    // resets selDisplay=0, not an explicit pick, so the added
    // screen must follow the latest added display 2 (1920).
    adou::scr::DispSize ds38[2] = {{3840, 1080, false, true},
                                   {1920, 1080, false, true}};
    int t38 = adou::scr::addedScreenTargetIdx(2, 0, false, -1);
    check(t38 == 1, "38: stale default sel -> latest display");
    auto a38 = adou::scr::addedScreenSize(ds38, 2, t38);
    check(a38.w == 1920 && a38.h == 1080,
          "38: screen 2 follows display 2 1920, no overflow");
    check(adou::scr::addedScreenTargetIdx(2, 0, false, 1) == 1,
          "38: just-added display is the target");
    check(adou::scr::addedScreenTargetIdx(2, 0, true, 1) == 0,
          "38: explicit pick of display 1 wins");
    check(adou::scr::addedScreenTargetIdx(2, 1, true, -1) == 1,
          "38: explicit pick of display 2 wins");
    adou::scr::DispSize ds38m[2] = {{3840, 1080, false, true},
                                    {1600, 900, false, true}};
    auto m38 = adou::scr::addedScreenSize(
        ds38m, 2, adou::scr::addedScreenTargetIdx(2, 0, false, -1));
    check(m38.w == 1600 && m38.h == 900,
          "38: manually edited display size followed, not reset");
    check(adou::scr::addedScreenTargetIdx(0, 0, false, -1) == -1,
          "38: no display -> no target");
    check(adou::scr::addedScreenTargetIdx(1, 0, false, -1) == 0,
          "38: single display is the target");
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
    // Canvas frame follows stage frame (Zhang 2026-12-31): 90deg
    // stage 1920x1080 -> canvas frame portrait 1080x1920, TL
    // corner moves to top-right (clockwise, same as output).
    Pt ctr{960, 540};
    auto tl90 = rotatePoint({0, 0}, ctr, 90);
    auto br90 = rotatePoint({1920, 1080}, ctr, 90);
    check(std::abs(tl90.x - 1500) < 1e-6 &&
              std::abs(tl90.y - (-420)) < 1e-6 &&
              std::abs(br90.x - 420) < 1e-6 &&
              std::abs(br90.y - 1500) < 1e-6,
          "canvas frame 90deg corners clockwise portrait");
    auto b90 = rotatedBounds({0, 0, 1920, 1080}, ctr, 90);
    check(std::abs(b90.x - 420) < 1e-6 && std::abs(b90.y + 420) < 1e-6 &&
              std::abs(b90.width - 1080) < 1e-6 &&
              std::abs(b90.height - 1920) < 1e-6,
          "canvas frame 90deg bounds 1080x1920");
    // Arbitrary angle: forward then inverse returns the point
    // (mouse hit/drag inverse transform), centre fixed.
    auto fwd = rotatePoint({300, 200}, ctr, 37);
    auto back = unrotatePoint(fwd, ctr, 37);
    check(std::abs(back.x - 300) < 1e-9 && std::abs(back.y - 200) < 1e-9,
          "canvas rotation inverse round-trip 37deg");
    auto c37 = rotatePoint(ctr, ctr, 37);
    check(c37.x == ctr.x && c37.y == ctr.y, "rotation centre fixed");
    auto b45 = rotatedBounds({0, 0, 1920, 1080}, ctr, 45);
    check(b45.width > 1920 && b45.height > 1080 &&
              std::abs(b45.width - b45.height) < 1e-6,
          "canvas frame 45deg bounds square-ish larger");
    auto b0 = rotatedBounds({0, 0, 1920, 1080}, ctr, 0);
    check(eq(b0, 0, 0, 1920, 1080), "canvas frame 0deg unchanged");
  }
  check(adou::sync::firstFrameReady(true, 0, 0, 0),
        "mpv playback-restart means first frame");
  check(!adou::sync::firstFrameReady(false, 60, 0.01, 0),
        "duration alone is not a presented frame");
  check(adou::sync::firstFrameReady(false, 60, 2.2, 2.0),
        "time-pos past in-point fallback");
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
  {
    auto org = adou::geo::canvasOrigin(100, 50, 0, 0, 0.5, 0, 0);
    check(org.ox == 108 && org.oy == 58,
          "canvas origin top-left at screen 0,0");
    auto org2 = adou::geo::canvasOrigin(100, 50, 1920, 0, 0.5, 0, 0);
    check(org2.ox == 108 - 960, "second screen offset from origin");
  }
  check(adou::sync::playStart(0) > 0 && adou::sync::playStart(2) > 2,
        "default skip first frame");
  check(adou::sync::playEnd(58) < 58, "default skip last frame");
  {
    using namespace adou::preload;
    auto small = plan(5*1048576, kTotalCap);
    check(small.size()==1 && planBytes(small)==5*1048576,
          "preload small file whole");
    auto big = plan(4000ull*1048576, kTotalCap);
    check(big.size()==2 && planBytes(big)==kPerFileCap &&
          big[0].off==0 && big[1].off+big[1].len==4000ull*1048576,
          "preload big file head+tail capped 10MiB");
    check(planBytes(plan(4000ull*1048576, 3*1048576))==3*1048576,
          "preload respects remaining budget");
    check(plan(0, kTotalCap).empty() && plan(100, 0).empty(),
          "preload empty/budget-out none");
    check(nextPresetIndex(0,3)==1 && nextPresetIndex(2,3)==0 &&
          nextPresetIndex(-1,3)==0 && nextPresetIndex(0,0)==-1 &&
          nextPresetIndex(0,1)==0,
          "preload only next preset index wraps");
    check(kTotalCap==64ull*1024*1024,
          "preload next preset budget capped 64MiB");
  }
  {
    auto p = adou::shared::planPresent(0x1234, 42, true, true);
    check(p.sameFrame() && p.frameSeq == 42,
          "shared texture same frame display+canvas");
    check(!adou::shared::planPresent(0, 1, true, true).sameFrame(),
          "no texture no present");
    int w, h;
    adou::shared::textureSize(7680, 4320, 3840, 2160, w, h);
    check(w == 3840 && h == 2160, "shared texture capped at display 4K");
    adou::shared::textureSize(1920, 1080, 3840, 2160, w, h);
    check(w == 1920 && h == 1080, "shared texture under cap unscaled");
  }

  {
    // AdouPlay-16 GPU engine math: letterbox inside frame,
    // render size capped at display need, even aligned.
    auto lb = adou::comp::letterbox(0, 0, 1920, 1080, 1.0);
    check(lb.x == 420 && lb.y == 0 && lb.w == 1080 && lb.h == 1080,
          "keepRatio letterbox centred in frame");
    auto lb2 = adou::comp::letterbox(100, 50, 960, 540, 16.0 / 9.0);
    check(lb2.x == 100 && lb2.y == 50 && lb2.w == 960 && lb2.h == 540,
          "keepRatio exact aspect fills frame");
    int rw, rh;
    adou::comp::renderSize(7680, 4320, 3840, 2160, rw, rh);
    check(rw == 3840 && rh == 2160,
          "source render capped at display, not 8K");
    adou::comp::renderSize(961, 541, 3840, 2160, rw, rh);
    check(rw == 960 && rh == 540, "source render even aligned");
    adou::comp::renderSize(4, 4, 3840, 2160, rw, rh);
    check(rw == 16 && rh == 16, "source render minimum 16");
  }
  {
    // Preset drag reorder within visible group.
    std::vector<int> order={0,1,2,3,4};
    int dest=adou::geo::reorderPresets(order,{0,1,2,3,4},0,3);
    check(dest==2 && order==std::vector<int>({1,2,0,3,4}),
          "preset drag 0 -> gap3");
    order={0,1,2,3,4};
    dest=adou::geo::reorderPresets(order,{0,1,2,3,4},4,0);
    check(dest==0 && order==std::vector<int>({4,0,1,2,3}),
          "preset drag last -> front");
    order={0,1,2,3,4};
    check(adou::geo::reorderPresets(order,{0,1,2,3,4},2,2)==-1 &&
          adou::geo::reorderPresets(order,{0,1,2,3,4},2,3)==-1,
          "preset drag same place no move");
    // Other-group presets keep their slots.
    order={0,1,2,3,4};
    dest=adou::geo::reorderPresets(order,{0,2,4},2,0);
    check(dest==0 && order==std::vector<int>({4,0,1,2,3}),
          "preset drag within group only");
  }
  {
    // Layer drag: middle moves, only edge/corner resizes.
    using adou::geo::layerHitMode;
    check(layerHitMode(100,100,500,400,300,250)=="move","drag middle move");
    check(layerHitMode(100,100,500,400,102,250)=="resize-w","drag west edge");
    check(layerHitMode(100,100,500,400,498,398)=="resize-se","drag se corner");
    check(layerHitMode(100,100,500,400,300,102)=="resize-n","drag north edge");
    check(layerHitMode(100,100,500,400,50,250)=="","outside no hit");
    // Small frame: centre still moves, not resize.
    check(layerHitMode(100,100,124,124,112,112)=="move","small frame centre move");
    // 18版: unselected layer grabs = move even on edge; selected
    // edge = resize. Hold state machine + drag deadline.
    check(layerHitMode(100,100,500,400,102,250,false)=="move",
          "unselected edge grab moves");
    check(layerHitMode(100,100,500,400,300,250,false)=="move",
          "unselected middle moves");
    check(layerHitMode(100,100,500,400,50,250,false)=="",
          "unselected outside no hit");
    check(adou::comp::holdOldPicture(true,true,false,0.5),
          "hold old while new loading");
    check(!adou::comp::holdOldPicture(true,true,true,0.5),
          "hold releases on first frame");
    check(adou::comp::holdOldPicture(true,true,false,4.0),
          "hold never timeout-swaps to black");
    using adou::comp::SwitchAction;
    check(adou::comp::switchDecision(true,true,false,false,0.5)==
              SwitchAction::KeepFront,
          "switch not ready keeps front playing");
    check(adou::comp::switchDecision(true,true,true,false,0.5)==
              SwitchAction::SwapToBack,
          "switch ready swaps to prepared back");
    check(adou::comp::switchDecision(true,true,false,true,0.5)==
              SwitchAction::KeepFrontFailed,
          "switch failed keeps old picture");
    check(adou::comp::switchDecision(true,true,false,false,10.0)==
              SwitchAction::KeepFrontFailed,
          "switch timeout keeps old picture, no black");
    check(adou::comp::switchDecision(true,true,true,true,99.0)==
              SwitchAction::SwapToBack,
          "switch ready wins over timeout");
    check(adou::comp::switchDecision(false,true,false,false,0.5)==
              SwitchAction::SwapToBack,
          "switch not armed swaps normally");
    check(adou::comp::switchDecision(true,false,false,false,0.5)==
              SwitchAction::SwapToBack,
          "switch no front picture swaps normally");
    check(!adou::comp::holdOldPicture(false,true,false,0.5),
          "no hold when not armed (delete layer)");
    check(!adou::comp::holdOldPicture(true,false,false,0.5),
          "no hold without old picture");
    // 22版 pause sync: play entry clears UI+engine, pause sets both.
    {
      adou::comp::PauseState ps{true, true};
      ps.playEntry();
      check(!ps.ui && !ps.engine && ps.inSync(),
            "play entry clears sticky pause ui+engine");
      ps.toggle();
      check(ps.ui && ps.engine && ps.inSync(),
            "pause entry sets ui+engine");
      ps.toggle();
      check(!ps.ui && !ps.engine && ps.inSync(),
            "resume clears ui+engine");
      adou::comp::PauseState stuck{false, true};  // 21版 bug state
      stuck.playEntry();
      check(!stuck.engine && stuck.inSync(),
            "play entry unsticks engine-only pause");
    }
    check(adou::comp::dragDeadline(0,10.0)==10.0 &&
          adou::comp::dragDeadline(5.0,10.0)==5.0,
          "drag deadline first dirty wins");
  }
  {
    // 20版 preset drag: any slot to any gap incl. last->front,
    // front->last, cross-row, overshoot clamped (never -1).
    using adou::geo::presetInsertIndex;
    // area 0,0 cols4 slot 100x84(+28=112? use slotH=84) gap10
    auto ins=[&](double x,double y,int n=8){
      return presetInsertIndex(x,y,0,0,4,100,84,0,n); };
    check(ins(20,20)==0,"preset insert front left half");
    check(ins(-500,-500)==0,"preset insert overshoot front");
    check(ins(80,20)==1,"preset insert after first");
    check(ins(20,120)==4,"preset insert second row first");
    check(ins(400,120)==8,"preset insert end last row");
    check(ins(9999,9999)==8,"preset insert overshoot end");
    check(ins(430,20)==4,"preset insert first row right end");
    check(ins(9999,20)==8,"preset insert past right edge end");
    check(adou::geo::presetGridCols(0,464,100)==4,"preset cols fit");
    check(adou::geo::presetGridCols(500,964,100)==4,
          "preset cols area width not right edge");
    std::vector<int> order{0,1,2,3,4,5,6,7};
    int d=adou::geo::reorderPresets(order,{0,1,2,3,4,5,6,7},7,0);
    check(d==0 && order[0]==7 && order[7]==6,"preset last to front");
    d=adou::geo::reorderPresets(order,{0,1,2,3,4,5,6,7},0,8);
    check(d==7 && order[7]==7 && order[0]==0,"preset front to last");
  }
  {
    // Zhang 20版: preset saved outside the stage frame showed
    // inside it. Logical coords preserved; UV by front view only.
    using adou::comp::ViewRect; using adou::comp::uvForLogical;
    // Stage 0,0,1920,1080; layer fully right-outside 1920..2880.
    // Front view includes it: view 0,0,2880,1080.
    auto uv = uvForLogical({0,0,2880,1080}, 1920,0,960,1080);
    check(uv.u0==1920.0/2880 && uv.u1==1.0 && uv.v0==0 && uv.v1==1.0,
          "outside-right layer stays outside stage uv");
    auto st = uvForLogical({0,0,2880,1080}, 0,0,1920,1080);
    check(st.u0==0 && st.u1==1920.0/2880,
          "stage frame uv excludes outside layer");
    // Half outside: layer 1440..2400, view 0..2400.
    auto half = uvForLogical({0,0,2400,1080}, 1440,0,960,1080);
    check(half.u0==0.6 && half.u1==1.0, "half-outside layer uv");
    // Negative coords: layer -960..0, view -960..1920 (w 2880).
    auto neg = uvForLogical({-960,0,2880,1080}, -960,0,960,1080);
    check(neg.u0==0 && neg.u1==960.0/2880, "negative-coord layer uv");
    auto negStage = uvForLogical({-960,0,2880,1080}, 0,0,1920,1080);
    check(negStage.u0==960.0/2880 && negStage.u1==1.0,
          "stage uv with negative view origin");
    // Switch preparing: front view still stage-only; new logical
    // outside rect maps beyond texture (>1), never into frame.
    auto prep = uvForLogical({0,0,1920,1080}, 1920,0,960,1080);
    check(prep.u0==1.0 && prep.u1==1.5,
          "preparing switch: outside rect uv beyond texture");
    auto prepNeg = uvForLogical({0,0,1920,1080}, -960,-540,960,540);
    check(prepNeg.u0==-0.5 && prepNeg.u1==0 && prepNeg.v1==0,
          "preparing switch: negative rect uv before texture");
  }

  {
    // 24版 1px black row between frames: shared edge computed
    // once, directly equal, all coordinates on pixel edges.
    Rect upper{0, 0, 1920, 540.4};       // fractional bottom
    Rect lower{0, 546, 1920, 540};
    auto mv = snapLayerRect(lower, "move", {upper}, {});
    check(mv.rect.y == 540 && pixelRect(upper).y + pixelRect(upper).height == mv.rect.y,
          "snap move top == upper bottom pixel edge, no row gap");
    auto rs = snapLayerRect({0, 0, 1920, 535}, "resize-s",
                            {{0, 540.6, 1920, 540}}, {});
    check(rs.rect.height == 541 && rs.rect.y + rs.rect.height == 541,
          "snap resize-s bottom == lower top pixel edge");
    auto rn = snapLayerRect({0, 546, 1920, 534}, "resize-n",
                            {upper}, {});
    check(rn.rect.y == 540 && rn.rect.y + rn.rect.height == 1080,
          "snap resize-n top == upper bottom, bottom fixed");
    auto mx = snapLayerRect({966, 0, 954, 1080}, "move",
                            {{0, 0, 960.4, 1080}}, {});
    check(mx.rect.x == 960, "snap move left == left frame right edge");
    auto rw = snapLayerRect({466, 0, 494, 1080}, "resize-w",
                            {{0, 0, 460.4, 1080}}, {});
    check(rw.rect.x == 460 && rw.rect.x + rw.rect.width == 960,
          "snap resize-w left == guide, right fixed");
    check(eq(dragLayerRect({10.4, 20.6, 400.4, 225.4}, "move", 0, 0),
             10, 21, 401, 225) &&
          isPixelRect(dragLayerRect({10.4, 20.6, 400.4, 225.4},
                                    "move", 3.3, -2.2)),
          "drag move lands on pixel edges");
    auto dw = dragLayerRect({100.4, 0, 400, 225}, "resize-w", 50, 0);
    check(dw.x + dw.width == 500 && isPixelRect(dw),
          "drag resize-w opposite edge exact pixel");
    check(keepRatioHeight(1000, 1920, 1080) == 563 &&
          keepRatioHeight(960, 1920, 1080) == 540,
          "keepRatio height rounded to pixel");
    // Output windows: adjacent edges identical, size by subtraction.
    auto o1 = adou::scr::mapToDisplayPixels({0, 10.4, 100, 10.4},
        {0, 0, 100, 100}, 0, 0, 100, 100);
    auto o2 = adou::scr::mapToDisplayPixels({0, 20.8, 100, 10.4},
        {0, 0, 100, 100}, 0, 0, 100, 100);
    check(o1.y + o1.h == o2.y, "output windows share edge, no 1px row");
    auto l1 = adou::out::mapLayerToOutput({0, 10.4, 100, 10.4},
                                          {0, 0, 100, 100}, 100, 100);
    auto l2 = adou::out::mapLayerToOutput({0, 20.8, 100, 10.4},
                                          {0, 0, 100, 100}, 100, 100);
    check(l1.y + l1.height == l2.y,
          "output layers share edge, no 1px row");
    // Screen-management boxes use the same snap: stage blocks
    // stacked with a fractional height end up sharing one edge.
    auto sb = snapLayerRect({0, 1086, 1920, 1080}, "move",
                            {{0, 0, 1920, 1080.4}}, {}, 48);
    check(sb.rect.y == 1080, "stage blocks share pixel edge");
  }
  {
    // 25版三条:
    // 1) 映射没了: map block exactly covering display 2
    // (plane x=2560, 1920x1080; stage 1080x1920 rot90) still
    // maps onto it; left/right independent.
    Rect disp2{2560, 0, 1920, 1080};
    Rect map{2560, 0, 1920, 1080};
    auto inter = adou::scr::intersectRect(map, disp2);
    check(eq(inter, 2560, 0, 1920, 1080),
          "25 map block exactly on display2 still intersects");
    auto pr = adou::scr::mapToDisplayPixels(inter, disp2,
                                            2560, 0, 1920, 1080);
    check(pr.x == 2560 && pr.y == 0 && pr.w == 1920 && pr.h == 1080,
          "25 mapping output rect = display2 pixels");
    check(adou::scr::displayShownInMap(false, true, false),
          "25 non-primary display blue frame shown");
    auto fp = adou::scr::footprint({420, -420, 1920, 1080}, 90);
    check(std::abs(fp.width - 1080) < 0.01 &&
          std::abs(fp.height - 1920) < 0.01,
          "25 stage footprint 1080x1920 at rot90, map unchanged");
    check(eq(map, 2560, 0, 1920, 1080),
          "25 left map independent of right stage rotation");
    // 28) Chain: canvas plane never rotates; only green frame.
    check(adou::scr::canvasPlaneRotation(90) == 0 &&
          adou::scr::canvasPlaneRotation(180) == 0 &&
          adou::scr::canvasPlaneRotation(0) == 0,
          "28 canvas plane rotation always 0, picture upright");
    auto fp28 = adou::scr::footprint({0, 0, 1920, 1080}, 90);
    check(std::abs(fp28.width - 1080) < 0.01 &&
          std::abs(fp28.height - 1920) < 0.01,
          "28 green stage frame footprint portrait at 90");
    // 29) 虚拟映射就是画布: green frame footprint on the virtual
    // plane is the canvas region; yellow layers share its coords,
    // canvas/picture upright; red actual-load unchanged.
    auto vf = adou::scr::virtualFrameRect({420, -420, 1920, 1080}, 90);
    check(std::abs(vf.x - 840) < 0.01 && std::abs(vf.y + 840) < 0.01 &&
          std::abs(vf.width - 1080) < 0.01 &&
          std::abs(vf.height - 1920) < 0.01,
          "29 virtual canvas green frame portrait at 90");
    auto back = adou::scr::stageRectFromVirtualFrame(vf, 90);
    check(std::abs(back.x - 420) < 0.01 && std::abs(back.y + 420) < 0.01 &&
          std::abs(back.width - 1920) < 0.01 &&
          std::abs(back.height - 1080) < 0.01,
          "29 drag green frame on virtual canvas round-trips stage");
    auto vf30 = adou::scr::virtualFrameRect({0, 0, 1920, 1080}, 30);
    auto back30 = adou::scr::stageRectFromVirtualFrame(vf30, 30);
    check(std::abs(back30.width - 1920) < 0.01 &&
          std::abs(back30.height - 1080) < 0.01,
          "29 virtual frame inverse at 30deg");
    Rect stages[2] = {{420, -420, 1920, 1080}, {3000, 0, 960, 1080}};
    double rots[2] = {90, 0};
    auto vb = adou::scr::virtualCanvasBounds(stages, rots, 2);
    check(std::abs(vb.x - 840) < 0.01 && std::abs(vb.y + 840) < 0.01 &&
          std::abs(vb.width - 3120) < 0.01 &&
          std::abs(vb.height - 1920) < 0.01,
          "29 canvas bounds = virtual mapping bounds, no extra canvas");
    auto src29 = adou::scr::overlapStageSrc(map, inter, vf);
    check(std::abs(src29.x - 840) < 0.01 &&
          std::abs(src29.y + 840) < 0.01 &&
          std::abs(src29.width - 1080) < 0.01 &&
          std::abs(src29.height - 1920) < 0.01,
          "29 output src = green frame on virtual canvas, red sends it");
    // 2) 切换停前一帧: back prepares paused at in-point,
    // publish never seeks; capture live exception.
    check(adou::comp::preparePaused(false) &&
          !adou::comp::preparePaused(true),
          "25 back prepares paused, capture live");
    check(!adou::comp::publishSeeks(true) &&
          !adou::comp::publishSeeks(false),
          "25 publish swap+unpause, no seek flash");
    check(adou::comp::switchDecision(true, true, false, false, 0.5) ==
              adou::comp::SwitchAction::KeepFront,
          "25 front keeps playing while back prepares");
    // 3) 图层=框同大同位, 框线压边里面1像素, 画面填满无缝.
    auto cov1 = adou::comp::pixelCoverRect(0, 0, 1920, 540.4);
    auto cov2 = adou::comp::pixelCoverRect(0, 540.4, 1920, 539.6);
    check(cov1.y + cov1.h >= cov2.y && cov2.y == 540,
          "25 abutting pictures cover shared edge, no black row");
    auto cov3 = adou::comp::pixelCoverRect(10.4, 20.6, 100.2, 50.2);
    check(cov3.x == 10 && cov3.y == 20 && cov3.x + cov3.w == 111 &&
          cov3.y + cov3.h == 71,
          "25 picture covers every frame pixel edge to edge");
    auto corner = adou::geo::insetFrameCorner(
        {0, 0}, {0, 1080}, {1920, 0}, 1.0);
    check(corner.x > 0.99 && corner.x < 1.01 &&
          corner.y > 0.99 && corner.y < 1.01,
          "25 frame line 1px inside picture edge");
    auto corner2 = adou::geo::insetFrameCorner(
        {1920, 1080}, {1920, 0}, {0, 1080}, 1.0);
    check(corner2.x > 1918.99 && corner2.x < 1919.01 &&
          corner2.y > 1078.99 && corner2.y < 1079.01,
          "25 frame line inside bottom-right edge too");
  }
  {
    // 32) 图层转黄框跟着转: 1080x1920 layer at 90deg, picture
    // footprint 1920x1080; frame corners must match picture.
    Rect lr{449, -435, 1080, 1920};
    adou::geo::PtD pts[4];
    adou::geo::rotatedLayerCorners(lr, 90, pts);
    double x0 = pts[0].x, x1 = pts[0].x, y0 = pts[0].y, y1 = pts[0].y;
    for (auto q : pts) {
      x0 = std::min(x0, q.x); x1 = std::max(x1, q.x);
      y0 = std::min(y0, q.y); y1 = std::max(y1, q.y);
    }
    check(std::abs((x1 - x0) - 1920) < 0.01 &&
          std::abs((y1 - y0) - 1080) < 0.01,
          "32 yellow frame rotates with picture at 90");
    auto fp = adou::geo::rotatedLayerFootprint(lr, 90);
    check(std::abs(fp.width - 1920) < 0.01 &&
          std::abs(fp.height - 1080) < 0.01 &&
          std::abs(fp.x - 29) < 0.01 && std::abs(fp.y + 15) < 0.01,
          "32 rotated footprint fills green frame area");
    // Hit as drawn: centre moves, visual right edge resizes-e
    // (local +x axis points down-canvas at 90deg, so the visual
    // bottom edge is resize-e), point inside unrotated portrait
    // rect but outside rotated picture misses.
    double cx = lr.x + lr.width / 2, cy = lr.y + lr.height / 2;
    check(adou::geo::rotatedLayerHitMode(lr, 90, cx, cy, true, 12) ==
              "move",
          "32 rotated layer centre moves");
    check(adou::geo::rotatedLayerHitMode(lr, 90, cx, cy + 540, true,
                                         12) == "resize-e",
          "32 rotated frame edge resizes as drawn");
    check(adou::geo::rotatedLayerHitMode(lr, 90, cx, cy - 900, true,
                                         12).empty(),
          "32 outside rotated picture misses frame");
    check(adou::geo::rotatedLayerHitMode(lr, 90, cx + 900, cy, false,
                                         12) == "move",
          "32 unselected rotated layer grab moves");
    // Resize visual bottom edge (resize-e) by +100 canvas-y:
    // width grows 100, opposite visual top edge stays fixed.
    Rect grown = adou::geo::dragRotatedLayerRect(lr, "resize-e", 0, 100,
                                                 90);
    auto fp0 = adou::geo::rotatedLayerFootprint(lr, 90);
    auto fp1 = adou::geo::rotatedLayerFootprint(grown, 90);
    check(std::abs(grown.width - 1180) < 0.01 &&
          std::abs(fp1.y - fp0.y) < 0.01 &&
          std::abs((fp1.y + fp1.height) - (fp0.y + fp0.height + 100)) <
              0.01,
          "32 rotated resize opposite edge fixed");
    Rect moved = adou::geo::dragRotatedLayerRect(lr, "move", 40, -25, 90);
    check(moved.x == lr.x + 40 && moved.y == lr.y - 25,
          "32 rotated move follows canvas delta");
    // 45deg corners stay on the picture quad.
    adou::geo::PtD p45[4];
    adou::geo::rotatedLayerCorners({0, 0, 200, 100}, 45, p45);
    double d01 = std::hypot(p45[1].x - p45[0].x, p45[1].y - p45[0].y);
    check(std::abs(d01 - 200) < 0.01, "32 frame edge length at 45");
  }
  {
    // 39版 (Zhang: 上面输出是画布输出, 显示器圆点是该显示器
    // 单独输出, 关了就算画布开着也不显示): two gates in series.
    check(adou::scr::displayOutputActive(true, true),
          "39 canvas on + display on shows");
    check(!adou::scr::displayOutputActive(true, false),
          "39 canvas on + display off does not show");
    check(!adou::scr::displayOutputActive(false, true),
          "39 canvas off + display on does not show");
    check(!adou::scr::displayOutputActive(false, false),
          "39 both off does not show");
    // His photo: display 1 (3840) + display 2 (1920), dot on
    // display 2 switched off. A block on display 2 gets no
    // window; a block on display 1 still outputs normally.
    adou::scr::OutputCandidate both[2] = {
        {true, false, true, 3840.0 * 1080},
        {true, false, false, 1920.0 * 1080}};
    check(adou::scr::pickOutputDisplay(both, 2, true) == 0,
          "39 display2 gated off, display1 still picked");
    adou::scr::OutputCandidate only2[2] = {
        {true, false, true, 0},
        {true, false, false, 1920.0 * 1080}};
    check(adou::scr::pickOutputDisplay(only2, 2, true) == -1,
          "39 block only on gated-off display gets no window");
    check(adou::scr::pickOutputDisplay(only2, 2, false) == 1,
          "39 ungated check still sees overlap (canvas stays on)");
    // Block spanning both: gated-off larger side skipped, the
    // on display takes the overlapping part.
    adou::scr::OutputCandidate span[2] = {
        {true, false, false, 3000.0 * 1080},
        {true, false, true, 1000.0 * 1080}};
    check(adou::scr::pickOutputDisplay(span, 2, true) == 1,
          "39 spanning block outputs to the on display");
    // Primary / unbound never picked, gate or not.
    adou::scr::OutputCandidate prim[2] = {
        {true, true, true, 2560.0 * 1600},
        {false, false, true, 1920.0 * 1080}};
    check(adou::scr::pickOutputDisplay(prim, 2, true) == -1 &&
              adou::scr::pickOutputDisplay(prim, 2, false) == -1,
          "39 primary/unbound never output");
  }
  std::printf(failures ? "FAILURES %d\n" : "ALL PASS\n", failures);
  return failures ? 1 : 0;
}
