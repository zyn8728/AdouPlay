// Portable core tests: run anywhere with a C++17 compiler.
//   g++ -std=c++17 -I src test/test_core.cpp -o /tmp/test_core && /tmp/test_core
#include <cassert>
#include <cmath>
#include <cstdio>
#include <limits>
#include <string>
#include <vector>

#include "host_logic.hpp"
#include "json.hpp"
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

  // ---- json.hpp ----
  {
    using namespace adou::json;
    auto J = [](const char* s) {
      Value v;
      std::string e;
      assert(parse(s, v, e));
      assert(e.empty());
      return v;
    };
    Value v = J(R"({"name":"广州","n":3,"f":1.5,"ok":true,"nil":null,)"
                R"("arr":[1,"x",false],"obj":{"a":1}})");
    assert(v.isObj() && v.find("name")->asStr() == "广州");
    assert(v.find("n")->asNum() == 3 && near(v.find("f")->asNum(), 1.5));
    assert(v.find("ok")->asBool() && v.find("nil")->isNull());
    assert(v.find("arr")->isArr() && v.find("arr")->arr.size() == 3);
    assert(v.find("obj")->find("a")->asNum() == 1);
    assert(v.find("missing") == nullptr);
    assert(v.find("arr")->find("a") == nullptr);
    assert(v.find("name")->asNum(9) == 9);       // wrong type -> default
    assert(v.find("n")->asStr("d") == "d");
    assert(v.find("n")->asBool(true));

    // dump: compact, key order kept, UTF-8 raw, round-trip stable
    std::string d1 = dump(v);
    assert(d1.find("广州") != std::string::npos);
    assert(dump(J(d1.c_str())) == d1);
    assert(dump(J(R"({"b":1,"a":2,"b":3})")) == R"({"b":3,"a":2})");
    assert(dump(J(" [ ] ")) == "[]" && dump(J("{}")) == "{}");
    assert(dump(J("null")) == "null" && dump(J("true")) == "true");

    // numbers: integers without '.', -0 -> 0, exact round-trip
    assert(dump(Value(3)) == "3" && dump(Value(-42LL)) == "-42");
    assert(dump(Value(1000.0)) == "1000" && dump(J("1e3")) == "1000");
    assert(dump(Value(-0.0)) == "0" && dump(Value(0.1)) == "0.1");
    double precise = J("0.12345678901234567").asNum();
    assert(J(dump(Value(precise)).c_str()).asNum() == precise);
    assert(dump(Value(std::numeric_limits<double>::infinity())) == "null");
    assert(dump(Value(std::numeric_limits<double>::quiet_NaN())) == "null");
    assert(J("1e999").asNum() == std::numeric_limits<double>::infinity());

    // strings: escapes, \uXXXX, surrogate pairs, lone surrogate -> U+FFFD
    assert(J(R"("a\nb\t\"q\"\\\/")").asStr() == "a\nb\t\"q\"\\/");
    assert(J(R"("广州")").asStr() == "广州");  // raw UTF-8
    assert(J(R"("\u5e7f\u5dde")").asStr() == "广州");  // \uXXXX escapes
    assert(J(R"("\ud83d\ude00")").asStr() == "😀");
    assert(J(R"("\ud83dX")").asStr() == "�X");
    assert(dump(Value(std::string("a\"b\\c\x01\x1f\n"))) ==
           R"("a\"b\\c\u0001\u001f\n")");
    assert(J(dump(Value(std::string("x\x01y"))).c_str()).asStr() ==
           std::string("x\x01y"));

    // building: set replaces in place, erase, push, Null auto-convert
    Value o = Value::object();
    o.set("a", Value(1));
    o.set("b", Value(2));
    o.set("a", Value(3));
    assert(dump(o) == R"({"a":3,"b":2})");
    o.erase("a");
    o.erase("missing");
    assert(dump(o) == R"({"b":2})");
    Value a = Value::array();
    a.push(Value("x"));
    a.push(Value(true));
    assert(dump(a) == R"(["x",true])");
    Value autoObj;
    autoObj.set("k", Value(1));
    assert(autoObj.isObj());
    Value autoArr;
    autoArr.push(Value(1));
    assert(autoArr.isArr());
    assert(Value("s").isStr() && Value(std::string("s")).asStr() == "s");
    assert(Value().isNull() && Value(false).isBool());

    // parse errors: trailing garbage, truncation, bad grammar, depth
    auto bad = [](const std::string& s) {
      Value out = Value(7);
      std::string e;
      assert(!parse(s, out, e));
      assert(!e.empty());
      assert(out.asNum() == 7);  // untouched on failure
    };
    bad("");
    bad("{} x");
    bad("[1,]");
    bad(R"({"a" 1})");
    bad("{'a':1}");
    bad("tru");
    bad("01");
    bad("1.");
    bad("-");
    bad("\"unterminated");
    bad(std::string("\"a\x01b\""));  // raw control char in string
    bad(R"("\x")");
    bad(std::string(250, '[') + std::string(250, ']'));
    assert(J((std::string(100, '[') + "1" + std::string(100, ']')).c_str())
               .isArr());
  }

  // ---- host_logic.hpp (ported from renderer/logic.js + main.js) ----
  {
    using namespace adou::json;
    namespace host = adou::host;
    auto J = [](const char* s) {
      Value v;
      std::string e;
      assert(parse(s, v, e));
      return v;
    };
    const double INF = std::numeric_limits<double>::infinity();
    const double NANV = std::numeric_limits<double>::quiet_NaN();

    // layerLoops
    assert(host::layerLoops(J("{}")));
    assert(host::layerLoops(Value()));  // JS: layerLoops(null) -> true
    assert(!host::layerLoops(J(R"({"loop":false})")));
    assert(host::layerLoops(
        J(R"({"playMode":"loop","endAction":{"type":"loop"}})")));
    assert(!host::layerLoops(
        J(R"({"playMode":"loop","endAction":{"type":"next"}})")));
    // leftover endAction=loop must not override times/duration/once
    assert(!host::layerLoops(
        J(R"({"playMode":"times","endAction":{"type":"loop"}})")));
    assert(!host::layerLoops(
        J(R"({"playMode":"duration","endAction":{"type":"loop"}})")));
    assert(host::layerLoops(
        J(R"({"type":"image","endAction":{"type":"loop"}})")));
    assert(!host::layerLoops(J(R"({"type":"image"})")));
    assert(host::layerLoops(
        J(R"({"playMode":"loop","endAction":{"type":"bogus"}})")));

    // trimRange
    auto tr = host::trimRange(J(R"({"trimIn":10,"trimOut":20})"), 60);
    assert(near(tr.first, 10) && near(tr.second, 20));
    tr = host::trimRange(J("{}"), 60);
    assert(near(tr.first, 0) && near(tr.second, 60));
    tr = host::trimRange(J("{}"), 0);
    assert(near(tr.first, 0) && tr.second == INF);
    tr = host::trimRange(J(R"({"trimIn":100})"), 60);  // clamped before end
    assert(near(tr.first, 59.95) && near(tr.second, 60));
    tr = host::trimRange(J(R"({"trimIn":10,"trimOut":5})"), 60);
    assert(near(tr.first, 10) && near(tr.second, 60));  // end<=start -> dur
    tr = host::trimRange(J(R"({"trimIn":-3,"trimOut":999})"), 60);
    assert(near(tr.first, 0) && near(tr.second, 60));
    tr = host::trimRange(J(R"({"trimIn":10,"trimOut":5})"), 0);
    assert(near(tr.first, 10) && tr.second == INF);

    // playEndDecision: times / duration / leftover loop / legacy endMode
    assert(host::playEndDecision(J("{}"), 1, 0) == "loop");
    assert(host::playEndDecision(Value(), 1, 0) == "freeze");
    Value times = J(
        R"({"playMode":"times","playTimes":3,"endAction":{"type":"next"}})");
    assert(host::playEndDecision(times, 1, 0) == "loop");
    assert(host::playEndDecision(times, 2, 0) == "loop");
    assert(host::playEndDecision(times, 3, 0) == "next");
    assert(host::playEndDecision(times, NANV, 0) == "loop");  // count -> 1
    Value timesFloor = J(R"({"playMode":"times","playTimes":2.9})");
    assert(host::playEndDecision(timesFloor, 1, 0) == "loop");
    assert(host::playEndDecision(timesFloor, 2, 0) == "freeze");  // floor->2
    Value durMode = J(
        R"({"playMode":"duration","playDurationSec":10,)"
        R"("endAction":{"type":"goto","targetId":"p2"}})");
    assert(host::playEndDecision(durMode, 1, 5) == "loop");
    assert(host::playEndDecision(durMode, 1, 10) == "goto");
    Value leftover = J(
        R"({"playMode":"times","playTimes":1,)"
        R"("endAction":{"type":"loop"},"endMode":"hide"})");
    assert(host::playEndDecision(leftover, 1, 0) == "hide");
    Value leftoverNext = J(
        R"({"playMode":"once","endAction":{"type":"loop"},)"
        R"("endMode":"nextCue"})");
    assert(host::playEndDecision(leftoverNext, 1, 0) == "freeze");
    assert(host::playEndDecision(
               J(R"({"playMode":"loop","endAction":{"type":"next"}})"), 1,
               0) == "next");
    assert(host::playEndDecision(J(R"({"loop":false,"endMode":"black"})"),
                                 1, 0) == "black");
    assert(host::playEndDecision(
               J(R"({"playMode":"once","endMode":"nextCue"})"), 1, 0) ==
           "nextCue");
    assert(host::playEndDecision(J(R"({"playMode":"once"})"), 1, 0) ==
           "freeze");

    // expectedSyncTime: plain, loop wrap, trim span, non-loop clamp,
    // per-layer clocks (clone shares source clock)
    double t = -1;
    Value sync = J(R"({"playing":true,"epoch":1000,"baseTime":0})");
    assert(host::expectedSyncTime(sync, J("{}"), 60, 11000, t));
    assert(near(t, 10));
    assert(host::expectedSyncTime(sync, J("{}"), 60, 1000 + 65000, t));
    assert(near(t, 5));  // wraps inside the loop
    Value trimLayer = J(R"({"playMode":"loop","trimIn":10,"trimOut":20})");
    assert(host::expectedSyncTime(
        J(R"({"playing":true,"epoch":0,"baseTime":0})"), trimLayer, 60,
        25000, t));
    assert(near(t, 15));  // 10 + (25 mod 10)
    assert(host::expectedSyncTime(
        J(R"({"playing":true,"epoch":0,"baseTime":5})"), trimLayer, 60, 0,
        t));
    assert(near(t, 15));  // baseTime is offset from trimIn
    assert(host::expectedSyncTime(
        J(R"({"playing":true,"epoch":0,"baseTime":0})"),
        J(R"({"playMode":"once"})"), 60, 100000, t));
    assert(near(t, 59.95));  // non-loop clamps near the end
    assert(!host::expectedSyncTime(
        J(R"({"playing":false,"epoch":0})"), J("{}"), 60, 0, t));
    assert(!host::expectedSyncTime(sync, J("{}"), 0, 0, t));
    assert(!host::expectedSyncTime(Value(), J("{}"), 60, 0, t));
    Value clockSync = J(
        R"({"playing":true,"epoch":0,"baseTime":0,"layerClocks":{)"
        R"("src":{"playing":true,"epoch":0,"baseTime":30},)"
        R"("own":{"playing":true,"epoch":0,"baseTime":5}}})");
    assert(host::expectedSyncTime(
        clockSync, J(R"({"id":"own","cloneOf":"src"})"), 60, 0, t));
    assert(near(t, 30));  // clone follows the source clock
    assert(host::expectedSyncTime(clockSync, J(R"({"id":"own"})"), 60, 0, t));
    assert(near(t, 5));
    assert(host::expectedSyncTime(clockSync, J(R"({"id":"other"})"), 60,
                                  2000, t));
    assert(near(t, 2));  // no own clock -> global sync

    // driftCorrection: none / rate / seek, loop circular distance
    auto dr = host::driftCorrection(10, 10.02, 60, false, 0);
    assert(dr.action == "none" && near(dr.rate, 1));
    dr = host::driftCorrection(0, 0.04, 60, false, 0);
    assert(dr.action == "none");
    dr = host::driftCorrection(10, 10.2, 60, false, 0);
    assert(dr.action == "rate" && near(dr.rate, 1.03) && near(dr.diff, 0.2));
    dr = host::driftCorrection(10.2, 10, 60, false, 0);
    assert(dr.action == "rate" && near(dr.rate, 0.97));
    dr = host::driftCorrection(0, 0.35, 60, false, 0);
    assert(dr.action == "rate");
    dr = host::driftCorrection(10, 11, 60, false, 0);
    assert(dr.action == "seek" && near(dr.target, 11) && near(dr.diff, 1));
    // trim 10..20 looping: 19.9 -> 10.1 is +0.2, not a -9.8 seek
    dr = host::driftCorrection(19.9, 10.1, 60, true, 10);
    assert(dr.action == "rate" && near(dr.diff, 0.2));
    dr = host::driftCorrection(19.99, 10.01, 60, true, 10);
    assert(dr.action == "none" && near(dr.diff, 0.02));
    // span missing -> full duration is the loop period
    dr = host::driftCorrection(59.9, 0.1, 60, true, 0);
    assert(dr.action == "rate" && near(dr.diff, 0.2));
    dr = host::driftCorrection(NANV, 10, 60, false, 0);
    assert(dr.action == "none" && near(dr.diff, 0));

    // mpvHealthDecision: healthy / pending / timeout reasons
    auto ok = host::mpvHealthDecision(false, true, true, "gpu", 1920, 1080,
                                      true, true, 100, 4000);
    assert(ok.state == "healthy" && ok.reason.empty());
    ok = host::mpvHealthDecision(false, true, true, "gpu", 1920, 1080, true,
                                 true, 99999, 4000);
    assert(ok.state == "healthy");  // healthy beats the timeout
    auto h = host::mpvHealthDecision(true, true, true, "gpu", 1920, 1080,
                                     true, true, 100, 4000);
    assert(h.state == "fallback" && h.reason == "mpv 进程已退出");
    h = host::mpvHealthDecision(false, true, true, "", 0, 0, false, false,
                                100, 4000);
    assert(h.state == "pending" && h.reason.empty());
    h = host::mpvHealthDecision(false, false, false, "", 0, 0, false, false,
                                4000, 4000);
    assert(h.state == "fallback" &&
           h.reason == "mpv IPC 未连上（进程没起来）");
    h = host::mpvHealthDecision(false, true, false, "", 0, 0, false, false,
                                5000, 4000);
    assert(h.reason == "mpv 未载入文件（file-loaded 未到）");
    h = host::mpvHealthDecision(false, true, true, "", 0, 0, false, false,
                                5000, 4000);
    assert(h.reason == "mpv 视频输出未创建（vo 为空）");
    h = host::mpvHealthDecision(false, true, true, "gpu", 0, 1080, false,
                                false, 5000, 4000);
    assert(h.reason == "mpv 无视频参数（解码未出帧）");
    h = host::mpvHealthDecision(false, true, true, "gpu", 1920, 1080, false,
                                false, 5000, 4000);
    assert(h.reason == "mpv 无播放时间（未开始播放）");
    h = host::mpvHealthDecision(false, true, true, "gpu", 1920, 1080, true,
                                false, 5000, 4000);
    assert(h.reason == "mpv 抓帧失败（解码帧拿不到）");
    // timeoutMs <= 0 -> default 4000
    h = host::mpvHealthDecision(false, false, false, "", 0, 0, false, false,
                                3999, 0);
    assert(h.state == "pending");
    h = host::mpvHealthDecision(false, false, false, "", 0, 0, false, false,
                                4000, 0);
    assert(h.state == "fallback");

    // backup / project file names + rotation
    assert(host::backupFileName(2026, 12, 9, 3, 4, 5) ==
           "autosave-20261209-030405.json");
    assert(host::projectFileName(12, 22, 15, 41) == "Adou1222-1541");
    assert(host::projectFileName(1, 2, 3, 4) == "Adou0102-0304");
    std::vector<std::string> names = {
        "autosave-20261201-000000.json", "autosave-20261202-000000.json",
        "autosave-20261203-000000.json", "autosave-20261204-000000.json",
        "autosave-20261205-000000.json", "autosave-20261206-000000.json",
        "autosave-20261207-000000.json", "notes.txt",
        "autosave-2026120-000000.json",          // 7 digits: not a backup
        "autosave-20261208-000000.json.tmp"};    // suffix: not a backup
    auto del = host::backupRotation(names, 5);
    assert(del.size() == 2 && del[0] == "autosave-20261201-000000.json" &&
           del[1] == "autosave-20261202-000000.json");
    del = host::backupRotation(names, 0);  // always keep at least 1
    assert(del.size() == 6 && del.back() == "autosave-20261206-000000.json");
    assert(host::backupRotation(names, 99).empty());
    assert(host::backupRotation({}, 5).empty());

    // validateProjectJson (main.js semantics + Chinese messages)
    std::string err;
    int scenes = -1, media = -1;
    assert(host::validateProjectJson(
        R"({"scenes":[{},{}],"media":[{}]})", err, scenes, media));
    assert(err.empty() && scenes == 2 && media == 1);
    assert(host::validateProjectJson(R"({"previewScene":{}})", err, scenes,
                                     media));
    assert(scenes == 0 && media == 0);
    assert(host::validateProjectJson(R"({"programSnapshot":{"x":1}})", err,
                                     scenes, media));
    assert(host::validateProjectJson(
        R"({"scenes":null,"previewScene":{}})", err, scenes, media));
    assert(!host::validateProjectJson("[]", err, scenes, media));
    assert(err == "工程数据不是对象，已取消保存（原文件未动）");
    assert(!host::validateProjectJson(R"({"scenes":{}})", err, scenes, media));
    assert(err == "工程数据 scenes 不是数组，已取消保存（原文件未动）");
    assert(!host::validateProjectJson(
        R"({"scenes":[],"media":"x"})", err, scenes, media));
    assert(err == "工程数据 media 不是数组，已取消保存（原文件未动）");
    assert(!host::validateProjectJson("{}", err, scenes, media));
    assert(err == "工程数据缺少预案，已取消保存（原文件未动）");
    assert(!host::validateProjectJson(R"({"scenes":null})", err, scenes,
                                      media));
    assert(err == "工程数据缺少预案，已取消保存（原文件未动）");
    assert(!host::validateProjectJson("{bad json", err, scenes, media));
    assert(!err.empty());

    // pdfPageCount
    assert(host::pdfPageCount(
               "<< /Type /Page >> << /Type/Page >> << /Type /Pages >>") ==
           2);
    assert(host::pdfPageCount("<< /Type\n/Page /MediaBox [0 0 9 9] >>") == 1);
    assert(host::pdfPageCount("<< /Type /PageX >>") == 0);  // letter follows
    assert(host::pdfPageCount("<< /Count 12 >> << /Count 3 >>") == 12);
    assert(host::pdfPageCount("<< /Count12 >>") == 0);  // \s+ required
    assert(host::pdfPageCount("") == 0);
    // pages win over /Count when both present
    assert(host::pdfPageCount("/Type /Page /Count 99") == 1);

    // fileUrlToPath
    assert(host::fileUrlToPath("file:///D:/a%20b.mp4") == "D:\\a b.mp4");
    assert(host::fileUrlToPath("file:///home/u/a%20b.mp4") ==
           "/home/u/a b.mp4");
    assert(host::fileUrlToPath("file://server/share/a.mp4") ==
           "\\\\server\\share\\a.mp4");
    assert(host::fileUrlToPath("file://localhost/D:/a.mp4") == "D:\\a.mp4");
    assert(host::fileUrlToPath("FILE:///D:/a.mp4") == "D:\\a.mp4");
    assert(host::fileUrlToPath("file:///D:") == "D:");
    assert(host::fileUrlToPath("file:///D:/") == "D:\\");
    assert(host::fileUrlToPath("file:///D:/a.mp4?x=1#frag") == "D:\\a.mp4");
    assert(host::fileUrlToPath("file:///D:/%E5%B9%BF%E5%B7%9E.mp4") ==
           "D:\\广州.mp4");
    assert(host::fileUrlToPath("file:///D:/a%zzb.mp4") ==
           "D:\\a%zzb.mp4");  // bad escape: segment kept raw
    assert(host::fileUrlToPath("https://example.com/a.mp4").empty());
    assert(host::fileUrlToPath("D:\\a.mp4").empty());
    assert(host::fileUrlToPath("").empty());
  }

  std::puts("native-shell core tests: ALL PASS");
  return 0;
}
