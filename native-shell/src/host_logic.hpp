#pragma once
// AdouPlay native-shell: pure decision functions ported 1:1 from
// renderer/logic.js (and validateProjectJson / pdfPageCount from main.js).
// Operation logic must not drift from the JS originals: JS truthiness,
// Number() coercion and finNum() fallbacks are reproduced where the
// originals rely on them. A missing field is distinct from JSON null
// (finNum(undefined, fb) = fb, finNum(null, fb) = 0), hence field
// access goes through pointers (nullptr = undefined).
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <limits>
#include <string>
#include <utility>
#include <vector>

#include "json.hpp"

namespace adou::host {

namespace detail {

using json::Value;

inline bool truthy(const Value& v) {
  switch (v.type) {
    case Value::Null: return false;
    case Value::Bool: return v.b;
    case Value::Num: return v.num != 0 && !std::isnan(v.num);
    case Value::Str: return !v.str.empty();
    case Value::Arr:
    case Value::Obj: return true;
  }
  return false;
}

// Field of an object; nullptr = undefined (also for non-objects, whose
// JS property reads are undefined for the keys used here).
inline const Value* field(const Value& v, const char* key) {
  return v.isObj() ? v.find(key) : nullptr;
}
inline bool fieldIsStr(const Value& v, const char* key, const char* want) {
  const Value* f = field(v, key);
  return f && f->isStr() && f->str == want;
}

// JS Number(string): trims whitespace, "" -> 0, 0x/0b/0o, Infinity,
// strict decimal grammar, anything else NaN.
inline double jsNumberFromString(const std::string& raw) {
  const double nan = std::numeric_limits<double>::quiet_NaN();
  std::size_t a = 0, z = raw.size();
  auto isWs = [](unsigned char c) {
    return c == ' ' || c == '\t' || c == '\n' || c == '\v' || c == '\f' ||
           c == '\r';
  };
  while (a < z && isWs(static_cast<unsigned char>(raw[a]))) ++a;
  while (z > a && isWs(static_cast<unsigned char>(raw[z - 1]))) --z;
  std::string s = raw.substr(a, z - a);
  if (s.empty()) return 0;
  if (s == "Infinity" || s == "+Infinity")
    return std::numeric_limits<double>::infinity();
  if (s == "-Infinity") return -std::numeric_limits<double>::infinity();
  // 0x / 0b / 0o (no sign allowed in JS string conversion)
  if (s.size() > 2 && s[0] == '0' &&
      (s[1] == 'x' || s[1] == 'X' || s[1] == 'b' || s[1] == 'B' ||
       s[1] == 'o' || s[1] == 'O')) {
    int base = (s[1] == 'x' || s[1] == 'X') ? 16
               : (s[1] == 'b' || s[1] == 'B') ? 2
                                              : 8;
    double v = 0;
    for (std::size_t i = 2; i < s.size(); ++i) {
      char c = s[i];
      int d = (c >= '0' && c <= '9')   ? c - '0'
              : (c >= 'a' && c <= 'f') ? c - 'a' + 10
              : (c >= 'A' && c <= 'F') ? c - 'A' + 10
                                       : -1;
      if (d < 0 || d >= base) return nan;
      v = v * base + d;
    }
    return v;
  }
  // Decimal: [+-] (digits [. digits?] | . digits) ([eE] [+-] digits)?
  std::size_t i = 0;
  if (s[i] == '+' || s[i] == '-') ++i;
  bool digits = false;
  while (i < s.size() && s[i] >= '0' && s[i] <= '9') {
    ++i;
    digits = true;
  }
  if (i < s.size() && s[i] == '.') {
    ++i;
    while (i < s.size() && s[i] >= '0' && s[i] <= '9') {
      ++i;
      digits = true;
    }
  }
  if (!digits) return nan;
  if (i < s.size() && (s[i] == 'e' || s[i] == 'E')) {
    ++i;
    if (i < s.size() && (s[i] == '+' || s[i] == '-')) ++i;
    bool expDigits = false;
    while (i < s.size() && s[i] >= '0' && s[i] <= '9') {
      ++i;
      expDigits = true;
    }
    if (!expDigits) return nan;
  }
  if (i != s.size()) return nan;
  return std::strtod(s.c_str(), nullptr);
}

// JS Number(v); nullptr stands for undefined -> NaN.
inline double jsNumber(const Value* v) {
  const double nan = std::numeric_limits<double>::quiet_NaN();
  if (!v) return nan;
  switch (v->type) {
    case Value::Null: return 0;
    case Value::Bool: return v->b ? 1 : 0;
    case Value::Num: return v->num;
    case Value::Str: return jsNumberFromString(v->str);
    case Value::Obj: return nan;
    case Value::Arr:
      // Number(array) = Number(array.toString()): [] -> 0, [x] -> Number(x)
      // (with null/undefined elements stringifying to ""), longer -> NaN
      // unless the joined string happens to parse (it contains ',', so no).
      if (v->arr.empty()) return 0;
      if (v->arr.size() == 1) {
        if (v->arr[0].isNull()) return 0;
        return jsNumber(&v->arr[0]);
      }
      return nan;
  }
  return nan;
}

// logic.js finNum(v, fallback): finite Number(v) or fallback.
inline double finNum(const Value* v, double fallback) {
  double n = jsNumber(v);
  return std::isfinite(n) ? n : fallback;
}
inline double finNum(double v, double fallback) {
  return std::isfinite(v) ? v : fallback;
}

// layer.playMode || (layer.loop === false ? 'once' : 'loop').
// A truthy non-string playMode equals none of the known modes in JS,
// represented here by a sentinel that matches nothing.
inline std::string playModeOf(const Value& layer) {
  const Value* pm = field(layer, "playMode");
  if (pm && truthy(*pm)) return pm->isStr() ? pm->str : std::string("\0?", 2);
  const Value* loop = field(layer, "loop");
  if (loop && loop->isBool() && !loop->b) return "once";
  return "loop";
}

// endAction.type when endAction is truthy and its type is one of
// LAYER_END_ACTIONS (loop|freeze|next|goto); "" otherwise.
inline std::string layerEndActionType(const Value& layer) {
  const Value* ea = field(layer, "endAction");
  if (!ea || !truthy(*ea)) return "";
  const Value* t = field(*ea, "type");
  if (!t || !t->isStr()) return "";
  if (t->str == "loop" || t->str == "freeze" || t->str == "next" ||
      t->str == "goto")
    return t->str;
  return "";
}

inline std::string pad2(int n) {
  char buf[16];
  std::snprintf(buf, sizeof(buf), "%02d", n);
  return buf;
}

inline bool isJsSpace(unsigned char c) {
  // JS \s over a latin1 string: ASCII whitespace + NBSP (U+00A0).
  return c == ' ' || c == '\t' || c == '\n' || c == '\v' || c == '\f' ||
         c == '\r' || c == 0xA0;
}

}  // namespace detail

// logic.js layerLoops: playMode and endAction must agree; a leftover
// endAction=loop under times/duration/once must not loop forever.
// Image layers have no playMode: only endAction=loop loops.
inline bool layerLoops(const json::Value& layer) {
  using namespace detail;
  if (fieldIsStr(layer, "type", "image")) {
    const Value* ea = field(layer, "endAction");
    return ea && truthy(*ea) && fieldIsStr(*ea, "type", "loop");
  }
  if (playModeOf(layer) != "loop") return false;
  std::string eaType = layerEndActionType(layer);
  if (!eaType.empty()) return eaType == "loop";
  return true;
}

// logic.js trimRange: effective {start, end}; end may be +INFINITY
// (meaning "to the end") when duration is unknown.
inline std::pair<double, double> trimRange(const json::Value& layer,
                                           double duration) {
  using namespace detail;
  const double dur = std::max(0.0, finNum(duration, 0));
  double start = std::max(0.0, finNum(field(layer, "trimIn"), 0));
  if (dur > 0) start = std::min(start, std::max(0.0, dur - 0.05));
  double trimOut = finNum(field(layer, "trimOut"), 0);
  double end = trimOut > 0 ? trimOut
                           : std::numeric_limits<double>::infinity();
  if (dur > 0) end = std::min(end, dur);
  if (end <= start)
    end = dur > 0 ? dur : std::numeric_limits<double>::infinity();
  return {start, end};
}

// logic.js playEndDecision(layer, {playCount, elapsedSec}):
// 'loop' to replay, otherwise the end action
// (loop|freeze|next|goto from endAction, or freeze|hide|black|nextCue
// from legacy endMode). playCount includes the play that just finished;
// NaN playCount counts as 1, NaN elapsedSec as 0 (finNum defaults).
inline std::string playEndDecision(const json::Value& layer, double playCount,
                                   double elapsedSec) {
  using namespace detail;
  if (!truthy(layer)) return "freeze";  // JS: if (!layer) return 'freeze'
  const std::string mode = playModeOf(layer);
  const double count = std::max(0.0, finNum(playCount, 1));
  const double elapsed = std::max(0.0, finNum(elapsedSec, 0));
  if (mode == "times") {
    double floored = std::floor(jsNumber(field(layer, "playTimes")));
    double times = std::max(1.0, (floored == 0 || std::isnan(floored))
                                     ? 1.0
                                     : floored);  // Math.floor(x) || 1
    if (count < times) return "loop";
  } else if (mode == "duration") {
    double dur = jsNumber(field(layer, "playDurationSec"));
    if (std::isnan(dur)) dur = 0;  // Number(x) || 0
    if (dur > 0 && elapsed < dur) return "loop";
  }
  std::string eaType = layerEndActionType(layer);
  if (!eaType.empty()) {
    if (eaType == "loop" && mode != "loop") {
      // times/duration/once already hit their limit: leftover loop
      // endAction degrades to endMode (never nextCue) or freeze.
      const Value* em = field(layer, "endMode");
      if (em && em->isStr() && em->str != "nextCue" &&
          (em->str == "freeze" || em->str == "hide" || em->str == "black"))
        return em->str;
      return "freeze";
    }
    return eaType;
  }
  if (mode == "loop") return "loop";
  const Value* em = field(layer, "endMode");
  if (em && em->isStr() &&
      (em->str == "freeze" || em->str == "hide" || em->str == "black" ||
       em->str == "nextCue"))
    return em->str;
  return "freeze";
}

// logic.js expectedSyncTime: wall-clock sync -> time this layer should
// be at (seconds). Returns false for JS null (not playing / no duration
// / empty trim span). Per-layer clocks: sync.layerClocks keyed by the
// layer's cloneOf (clones share the source clock) else its id.
// nowMs NaN falls back to the current wall clock, like Date.now().
inline bool expectedSyncTime(const json::Value& sync,
                             const json::Value& layer, double duration,
                             double nowMs, double& out) {
  using namespace detail;
  const Value* effSync = &sync;
  if (truthy(sync) && truthy(layer)) {
    const Value* clocks = field(sync, "layerClocks");
    if (clocks && clocks->isObj()) {
      auto clockFor = [&](const char* keyName) -> const Value* {
        const Value* k = field(layer, keyName);
        if (!k || !truthy(*k)) return nullptr;
        std::string key;
        if (k->isStr()) key = k->str;
        else if (k->isNum()) key = json::dump(*k);  // JS String(number)-ish
        else if (k->isBool()) key = k->b ? "true" : "false";
        else return nullptr;
        return clocks->find(key);
      };
      const Value* clock = clockFor("cloneOf");
      if (!clock || !truthy(*clock)) clock = clockFor("id");
      if (clock && clock->isObj()) effSync = clock;
    }
  }
  if (!effSync->isObj()) return false;
  const Value* playing = field(*effSync, "playing");
  if (!playing || !truthy(*playing)) return false;
  if (!(finNum(duration, 0) > 0)) return false;
  duration = finNum(duration, 0);
  auto range = trimRange(truthy(layer) ? layer : json::Value::object(),
                         duration);
  const double start = range.first;
  const double end = std::isinf(range.second) ? duration : range.second;
  if (!(end > start)) return false;
  const double base = std::max(0.0, finNum(field(*effSync, "baseTime"), 0));
  double now = nowMs;
  if (!std::isfinite(now)) {
    now = static_cast<double>(
        std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch())
            .count());
  }
  const double elapsed =
      std::max(0.0, (now - finNum(field(*effSync, "epoch"), 0)) / 1000);
  double t = start + base + elapsed;
  const bool loop = !truthy(layer) || layerLoops(layer);
  if (loop) {
    const double span = end - start;
    t = start + std::fmod(std::fmod(t - start, span) + span, span);
  } else {
    t = std::min(t, std::max(start, end - 0.05));
  }
  out = t;
  return true;
}

struct Drift {
  std::string action;  // "none" | "rate" | "seek"
  double rate = 1;
  double diff = 0;     // expected - current (circular for looping layers)
  double target = 0;   // seek destination (= expected); only for "seek"
};

// logic.js driftCorrection: small drift -> nudge playback rate, large
// drift -> seek. span is the trim span (loop period), falling back to
// the full duration when span is not positive.
inline Drift driftCorrection(double current, double expected, double duration,
                             bool loop, double span) {
  if (!std::isfinite(current) || !std::isfinite(expected))
    return {"none", 1, 0, expected};
  double diff = expected - current;
  double dur = std::max(0.0, detail::finNum(span, 0));
  if (dur == 0) dur = std::max(0.0, detail::finNum(duration, 0));
  if (loop && dur > 0) {
    diff = std::fmod(std::fmod(diff, dur) + dur * 1.5, dur) - dur / 2;
  }
  const double ad = std::fabs(diff);
  if (ad <= 0.04) return {"none", 1, diff, expected};
  if (ad > 0.35) return {"seek", 1, diff, expected};
  double rate = std::max(0.94, std::min(1.06, 1 + diff * 0.15));
  return {"rate", rate, diff, expected};
}

struct Health {
  std::string state;   // "healthy" | "pending" | "fallback"
  std::string reason;  // Chinese fallback reason, "" otherwise
};

// logic.js mpvHealthDecision: file-loaded alone does not prove mpv is
// showing frames; healthy needs IPC + file + vo + video size +
// playback time + a successful screenshot. Past the timeout (default
// 4000 ms when timeoutMs is not positive) it falls back with the
// reason of the first stage that never arrived.
inline Health mpvHealthDecision(bool processExited, bool ipcConnected,
                                bool fileLoaded, const std::string& vo,
                                double videoWidth, double videoHeight,
                                bool hasPlaybackTime, bool screenshotOk,
                                double elapsedMs, double timeoutMs) {
  double elapsed = std::isnan(elapsedMs) ? 0 : elapsedMs;  // Number(x) || 0
  double timeout = timeoutMs > 0 ? timeoutMs : 4000;
  if (processExited) return {"fallback", "mpv 进程已退出"};
  if (ipcConnected && fileLoaded && !vo.empty() && videoWidth > 0 &&
      videoHeight > 0 && hasPlaybackTime && screenshotOk)
    return {"healthy", ""};
  if (elapsed < timeout) return {"pending", ""};
  const char* reason =
      !ipcConnected ? "mpv IPC 未连上（进程没起来）"
      : !fileLoaded ? "mpv 未载入文件（file-loaded 未到）"
      : vo.empty()  ? "mpv 视频输出未创建（vo 为空）"
      : !(videoWidth > 0 && videoHeight > 0)
          ? "mpv 无视频参数（解码未出帧）"
      : !hasPlaybackTime ? "mpv 无播放时间（未开始播放）"
                         : "mpv 抓帧失败（解码帧拿不到）";
  return {"fallback", reason};
}

// logic.js backupFileName: autosave-YYYYMMDD-HHMMSS.json (mon is 1-12).
inline std::string backupFileName(int year, int mon, int day, int hour,
                                  int min, int sec) {
  return "autosave-" + std::to_string(year) + detail::pad2(mon) +
         detail::pad2(day) + "-" + detail::pad2(hour) + detail::pad2(min) +
         detail::pad2(sec) + ".json";
}

// logic.js backupRotation: names of the oldest autosave-*.json files to
// delete so `keep` remain (at least 1; other files never touched).
inline std::vector<std::string> backupRotation(std::vector<std::string> names,
                                               int keep) {
  const std::size_t limit =
      static_cast<std::size_t>(std::max(1, keep == 0 ? 1 : keep));
  std::vector<std::string> backups;
  for (const auto& n : names) {
    // /^autosave-\d{8}-\d{6}\.json$/
    if (n.size() != 9 + 8 + 1 + 6 + 5) continue;
    if (n.compare(0, 9, "autosave-") != 0) continue;
    if (n[17] != '-') continue;
    if (n.compare(24, 5, ".json") != 0) continue;
    bool digits = true;
    for (int i = 9; i < 17 && digits; ++i)
      digits = n[i] >= '0' && n[i] <= '9';
    for (int i = 18; i < 24 && digits; ++i)
      digits = n[i] >= '0' && n[i] <= '9';
    if (digits) backups.push_back(n);
  }
  std::sort(backups.begin(), backups.end());
  if (backups.size() <= limit) return {};
  return std::vector<std::string>(backups.begin(),
                                  backups.begin() + (backups.size() - limit));
}

// logic.js projectFileName: AdouMMDD-HHMM (no year, mon is 1-12).
inline std::string projectFileName(int mon, int day, int hour, int min) {
  return "Adou" + detail::pad2(mon) + detail::pad2(day) + "-" +
         detail::pad2(hour) + detail::pad2(min);
}

// main.js validateProjectJson: parse + shape checks, same Chinese error
// messages (parse failures surface the JSON parser's message instead of
// JS SyntaxError text). On success err is cleared and scenes/media hold
// the array sizes (0 when the field is absent/null).
inline bool validateProjectJson(const std::string& text, std::string& err,
                                int& scenes, int& media) {
  scenes = 0;
  media = 0;
  json::Value parsed;
  if (!json::parse(text, parsed, err)) return false;
  if (!parsed.isObj()) {
    err = "工程数据不是对象，已取消保存（原文件未动）";
    return false;
  }
  const json::Value* sc = parsed.find("scenes");
  const json::Value* me = parsed.find("media");
  if (sc && sc->isArr()) scenes = static_cast<int>(sc->arr.size());
  if (me && me->isArr()) media = static_cast<int>(me->arr.size());
  if (sc && !sc->isNull() && !sc->isArr()) {
    err = "工程数据 scenes 不是数组，已取消保存（原文件未动）";
    return false;
  }
  if (me && !me->isNull() && !me->isArr()) {
    err = "工程数据 media 不是数组，已取消保存（原文件未动）";
    return false;
  }
  const json::Value* preview = parsed.find("previewScene");
  const json::Value* program = parsed.find("programSnapshot");
  const bool hasScenes = sc && sc->isArr();
  if (!hasScenes && !(preview && detail::truthy(*preview)) &&
      !(program && detail::truthy(*program))) {
    err = "工程数据缺少预案，已取消保存（原文件未动）";
    return false;
  }
  err.clear();
  return true;
}

// main.js pdfPageCount: count /Type\s*\/Page not followed by a letter
// (/Pages excluded); when none, the largest /Count value. `bytes` is
// the raw file content (may contain NULs), read as latin1 like main.js.
inline int pdfPageCount(const std::string& bytes) {
  const std::size_t n = bytes.size();
  long long pages = 0;
  for (std::size_t i = 0; i + 5 <= n;) {
    if (bytes.compare(i, 5, "/Type") != 0) {
      ++i;
      continue;
    }
    std::size_t j = i + 5;
    while (j < n && detail::isJsSpace(static_cast<unsigned char>(bytes[j])))
      ++j;
    if (j + 5 <= n && bytes.compare(j, 5, "/Page") == 0) {
      unsigned char after =
          j + 5 < n ? static_cast<unsigned char>(bytes[j + 5]) : 0;
      bool letter = (after >= 'a' && after <= 'z') ||
                    (after >= 'A' && after <= 'Z');
      if (!letter) {
        ++pages;
        i = j + 5;
        continue;
      }
    }
    ++i;
  }
  if (pages > 0) return static_cast<int>(pages);
  long long maxCount = 0;
  for (std::size_t i = 0; i + 6 <= n;) {
    if (bytes.compare(i, 6, "/Count") != 0) {
      ++i;
      continue;
    }
    std::size_t j = i + 6;
    if (j < n && detail::isJsSpace(static_cast<unsigned char>(bytes[j]))) {
      while (j < n && detail::isJsSpace(static_cast<unsigned char>(bytes[j])))
        ++j;
      if (j < n && bytes[j] >= '0' && bytes[j] <= '9') {
        long long v = 0;
        while (j < n && bytes[j] >= '0' && bytes[j] <= '9') {
          v = v * 10 + (bytes[j] - '0');
          if (v > 1000000000LL) v = 1000000000LL;
          ++j;
        }
        maxCount = std::max(maxCount, v);
        i = j;
        continue;
      }
    }
    ++i;
  }
  return static_cast<int>(maxCount);
}

namespace detail {

// decodeURIComponent for one path segment; false = JS would throw
// (bad % escape or invalid UTF-8), caller keeps the raw segment.
inline bool decodeUriComponent(const std::string& seg, std::string& out) {
  out.clear();
  for (std::size_t i = 0; i < seg.size();) {
    if (seg[i] != '%') {
      out += seg[i++];
      continue;
    }
    auto hexVal = [](char c) -> int {
      if (c >= '0' && c <= '9') return c - '0';
      if (c >= 'a' && c <= 'f') return c - 'a' + 10;
      if (c >= 'A' && c <= 'F') return c - 'A' + 10;
      return -1;
    };
    if (i + 2 >= seg.size()) return false;
    int hi = hexVal(seg[i + 1]), lo = hexVal(seg[i + 2]);
    if (hi < 0 || lo < 0) return false;
    out += static_cast<char>(hi * 16 + lo);
    i += 3;
  }
  // decodeURIComponent rejects byte sequences that are not valid UTF-8
  // (overlong forms and UTF-16 surrogates included).
  for (std::size_t i = 0; i < out.size();) {
    unsigned char c = static_cast<unsigned char>(out[i]);
    if (c < 0x80) {
      ++i;
      continue;
    }
    std::size_t len = 0;
    unsigned cp = 0, minCp = 0;
    if ((c & 0xE0) == 0xC0) {
      len = 2; cp = c & 0x1F; minCp = 0x80;
    } else if ((c & 0xF0) == 0xE0) {
      len = 3; cp = c & 0x0F; minCp = 0x800;
    } else if ((c & 0xF8) == 0xF0) {
      len = 4; cp = c & 0x07; minCp = 0x10000;
    } else {
      return false;
    }
    if (i + len > out.size()) return false;
    for (std::size_t k = 1; k < len; ++k) {
      unsigned char cc = static_cast<unsigned char>(out[i + k]);
      if ((cc & 0xC0) != 0x80) return false;
      cp = (cp << 6) | (cc & 0x3F);
    }
    if (cp < minCp || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF))
      return false;
    i += len;
  }
  return true;
}

}  // namespace detail

// logic.js fileUrlToPath: file:///D:/a%20b.mp4 -> D:\a b.mp4,
// file:///home/u/a.mp4 -> /home/u/a.mp4,
// file://server/share/a.mp4 -> \\server\share\a.mp4.
// Non-file:// URLs return "" (JS null).
inline std::string fileUrlToPath(const std::string& url) {
  // /^file:\/\/([^/?#]*)([^?#]*)/i
  if (url.size() < 7) return "";
  const char* scheme = "file://";
  for (int i = 0; i < 7; ++i) {
    char c = url[i];
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    if (c != scheme[i]) return "";
  }
  std::size_t hostEnd = 7;
  while (hostEnd < url.size() && url[hostEnd] != '/' && url[hostEnd] != '?' &&
         url[hostEnd] != '#')
    ++hostEnd;
  std::string host = url.substr(7, hostEnd - 7);
  std::size_t pathEnd = hostEnd;
  while (pathEnd < url.size() && url[pathEnd] != '?' && url[pathEnd] != '#')
    ++pathEnd;
  std::string path = url.substr(hostEnd, pathEnd - hostEnd);

  // Decode per segment; a segment decodeURIComponent would reject
  // (bad % / invalid UTF-8) is kept raw, like the JS try/catch.
  std::string decoded;
  std::size_t segStart = 0;
  while (true) {
    std::size_t slash = path.find('/', segStart);
    std::string seg = path.substr(
        segStart, slash == std::string::npos ? std::string::npos
                                             : slash - segStart);
    std::string dec;
    decoded += detail::decodeUriComponent(seg, dec) ? dec : seg;
    if (slash == std::string::npos) break;
    decoded += '/';
    segStart = slash + 1;
  }

  std::string hostLower = host;
  for (auto& c : hostLower)
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  if (!host.empty() && hostLower != "localhost") {
    std::string out = "\\\\" + host;
    for (char c : decoded) out += (c == '/' ? '\\' : c);
    return out;
  }
  // /^\/[a-zA-Z]:(\/|$)/
  if (decoded.size() >= 3 && decoded[0] == '/' &&
      ((decoded[1] >= 'a' && decoded[1] <= 'z') ||
       (decoded[1] >= 'A' && decoded[1] <= 'Z')) &&
      decoded[2] == ':' &&
      (decoded.size() == 3 || decoded[3] == '/')) {
    std::string out;
    for (std::size_t i = 1; i < decoded.size(); ++i)
      out += (decoded[i] == '/' ? '\\' : decoded[i]);
    return out;
  }
  return decoded;
}

}  // namespace adou::host
