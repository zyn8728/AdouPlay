#pragma once
// AdouPlay native-shell: portable mpv JSON IPC helpers.
// No external JSON dependency: we only build commands and scan the
// few fields the host needs (request_id / error / event). Full JSON
// parsing for property replies happens in the host layer.
#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace adou::mpv {

inline std::string jsonEscape(std::string_view s) {
  std::string out;
  out.reserve(s.size() + 8);
  for (char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b"; break;
      case '\f': out += "\\f"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (static_cast<unsigned char>(c) < 0x20) {
          const char* hex = "0123456789abcdef";
          out += "\\u00";
          out += hex[(c >> 4) & 0xF];
          out += hex[c & 0xF];
        } else {
          out += c;  // UTF-8 bytes pass through (mpv IPC is UTF-8)
        }
    }
  }
  return out;
}

// {"command":["loadfile","...","replace"],"request_id":7}\n
inline std::string buildCommand(const std::vector<std::string>& args,
                                std::uint64_t requestId) {
  std::string out = "{\"command\":[";
  for (size_t i = 0; i < args.size(); ++i) {
    if (i) out += ',';
    out += '"';
    out += jsonEscape(args[i]);
    out += '"';
  }
  out += "],\"request_id\":";
  out += std::to_string(requestId);
  out += "}\n";
  return out;
}

inline std::string buildSetProperty(std::string_view name,
                                    std::string_view rawJsonValue,
                                    std::uint64_t requestId) {
  std::string out = "{\"command\":[\"set_property\",\"";
  out += jsonEscape(name);
  out += "\",";
  out += rawJsonValue;  // caller supplies a JSON literal: true/80/"x"
  out += "],\"request_id\":";
  out += std::to_string(requestId);
  out += "}\n";
  return out;
}

// Scan helpers over one IPC line. Deliberately tolerant: mpv may add
// fields; we only need these three to route replies and end actions.
inline bool extractUint(std::string_view line, std::string_view key,
                        std::uint64_t& value) {
  std::string pat = "\"";
  pat += key;
  pat += "\":";
  size_t pos = line.find(pat);
  if (pos == std::string_view::npos) return false;
  pos += pat.size();
  while (pos < line.size() && line[pos] == ' ') ++pos;
  if (pos >= line.size() || line[pos] < '0' || line[pos] > '9') return false;
  std::uint64_t v = 0;
  while (pos < line.size() && line[pos] >= '0' && line[pos] <= '9') {
    v = v * 10 + static_cast<std::uint64_t>(line[pos] - '0');
    ++pos;
  }
  value = v;
  return true;
}

inline bool isEvent(std::string_view line, std::string_view eventName) {
  std::string pat = "\"event\":\"";
  pat += eventName;
  pat += '"';
  return line.find(pat) != std::string_view::npos;
}

inline bool replyOk(std::string_view line) {
  return line.find("\"error\":\"success\"") != std::string_view::npos;
}

// Launch arguments for one output video layer, mirroring mpv-core.js
// v0.20.14 (hwdec auto-safe, capped demuxer cache, no OSC/OSD).
// wid: native child window handle the video renders into.
inline std::vector<std::string> layerArgs(const std::string& wid,
                                          const std::string& pipeName,
                                          const std::string& logFile) {
  std::vector<std::string> a = {
      "--wid=" + wid,
      "--input-ipc-server=" + pipeName,
      "--no-config",
      "--idle=yes",
      "--force-window=yes",
      "--keep-open=yes",
      "--msg-level=all=info",
      "--hwdec=auto-safe",
      "--osc=no",
      "--osd-level=0",
      "--input-default-bindings=no",
      "--input-vo-keyboard=no",
      "--cursor-autohide=no",
      "--video-sync=display-resample",
      "--demuxer-max-bytes=32MiB",
      "--demuxer-max-back-bytes=8MiB",
      "--vd-lavc-skiploopfilter=nonkey",
      "--screenshot-format=jpg",
      "--screenshot-jpeg-quality=70",
  };
  if (!logFile.empty()) a.push_back("--log-file=" + logFile);
  return a;
}

}  // namespace adou::mpv
