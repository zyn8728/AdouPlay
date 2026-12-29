#pragma once
// AdouPlay native-shell: portable minimal JSON value / parser / serializer.
// Header-only, C++17, no external dependency. Strings are UTF-8 bytes;
// \uXXXX escapes (incl. surrogate pairs) are decoded to UTF-8 on parse,
// and dump() emits UTF-8 as-is (only control chars, '"' and '\\' escape).
// Object key order is insertion order (set() replaces in place, like JS).
#include <charconv>
#include <cmath>
#include <cstddef>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

namespace adou::json {

struct Value {
  enum Type { Null, Bool, Num, Str, Arr, Obj } type = Null;
  bool b = false;
  double num = 0;
  std::string str;
  std::vector<Value> arr;
  std::vector<std::pair<std::string, Value>> obj;

  Value() = default;
  Value(bool v) : type(Bool), b(v) {}
  Value(double v) : type(Num), num(v) {}
  Value(int v) : type(Num), num(static_cast<double>(v)) {}
  Value(long long v) : type(Num), num(static_cast<double>(v)) {}
  // nullptr becomes Null (a missing C string is not an empty JSON string).
  Value(const char* v) : type(v ? Str : Null), str(v ? v : "") {}
  Value(std::string v) : type(Str), str(std::move(v)) {}

  static Value array() {
    Value v;
    v.type = Arr;
    return v;
  }
  static Value object() {
    Value v;
    v.type = Obj;
    return v;
  }

  bool isNull() const { return type == Null; }
  bool isBool() const { return type == Bool; }
  bool isNum() const { return type == Num; }
  bool isStr() const { return type == Str; }
  bool isArr() const { return type == Arr; }
  bool isObj() const { return type == Obj; }

  const Value* find(const std::string& key) const {
    if (type != Obj) return nullptr;
    for (const auto& kv : obj)
      if (kv.first == key) return &kv.second;
    return nullptr;
  }
  Value* find(const std::string& key) {
    if (type != Obj) return nullptr;
    for (auto& kv : obj)
      if (kv.first == key) return &kv.second;
    return nullptr;
  }
  // Existing key: replaced, position kept. A Null value auto-becomes an
  // object so `Value v; v.set(...)` works; other non-objects are untouched.
  void set(const std::string& key, Value v) {
    if (type == Null) type = Obj;
    if (type != Obj) return;
    for (auto& kv : obj) {
      if (kv.first == key) {
        kv.second = std::move(v);
        return;
      }
    }
    obj.emplace_back(key, std::move(v));
  }
  void erase(const std::string& key) {
    if (type != Obj) return;
    for (auto it = obj.begin(); it != obj.end(); ++it) {
      if (it->first == key) {
        obj.erase(it);
        return;
      }
    }
  }
  // A Null value auto-becomes an array; other non-arrays are untouched.
  void push(Value v) {
    if (type == Null) type = Arr;
    if (type != Arr) return;
    arr.push_back(std::move(v));
  }

  double asNum(double dflt = 0) const { return type == Num ? num : dflt; }
  std::string asStr(const std::string& dflt = "") const {
    return type == Str ? str : dflt;
  }
  bool asBool(bool dflt = false) const { return type == Bool ? b : dflt; }
};

namespace detail {

inline void appendUtf8(std::string& out, unsigned cp) {
  if (cp < 0x80) {
    out += static_cast<char>(cp);
  } else if (cp < 0x800) {
    out += static_cast<char>(0xC0 | (cp >> 6));
    out += static_cast<char>(0x80 | (cp & 0x3F));
  } else if (cp < 0x10000) {
    out += static_cast<char>(0xE0 | (cp >> 12));
    out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F));
    out += static_cast<char>(0x80 | (cp & 0x3F));
  } else {
    out += static_cast<char>(0xF0 | (cp >> 18));
    out += static_cast<char>(0x80 | ((cp >> 12) & 0x3F));
    out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F));
    out += static_cast<char>(0x80 | (cp & 0x3F));
  }
}

struct Parser {
  std::string_view s;
  std::size_t pos = 0;
  std::string& err;
  static constexpr int kMaxDepth = 200;

  bool fail(const char* msg) {
    err = std::string(msg) + " at offset " + std::to_string(pos);
    return false;
  }
  char peek() const { return pos < s.size() ? s[pos] : '\0'; }
  void skipWs() {
    while (pos < s.size() &&
           (s[pos] == ' ' || s[pos] == '\t' || s[pos] == '\n' ||
            s[pos] == '\r'))
      ++pos;
  }
  bool consumeLiteral(std::string_view lit) {
    if (s.substr(pos, lit.size()) == lit) {
      pos += lit.size();
      return true;
    }
    return false;
  }
  bool parseHex4(unsigned& out) {
    if (pos + 4 > s.size()) return fail("truncated \\u escape");
    unsigned v = 0;
    for (int i = 0; i < 4; ++i) {
      char c = s[pos++];
      v <<= 4;
      if (c >= '0' && c <= '9') v |= static_cast<unsigned>(c - '0');
      else if (c >= 'a' && c <= 'f') v |= static_cast<unsigned>(c - 'a' + 10);
      else if (c >= 'A' && c <= 'F') v |= static_cast<unsigned>(c - 'A' + 10);
      else return fail("invalid \\u escape");
    }
    out = v;
    return true;
  }
  // Parses a string starting at the opening quote; appends UTF-8 to out.
  bool parseStringRaw(std::string& out) {
    ++pos;  // opening quote
    while (true) {
      if (pos >= s.size()) return fail("unterminated string");
      unsigned char c = static_cast<unsigned char>(s[pos++]);
      if (c == '"') return true;
      if (c < 0x20) return fail("control character in string");
      if (c != '\\') {
        out += static_cast<char>(c);  // UTF-8 bytes pass through
        continue;
      }
      if (pos >= s.size()) return fail("unterminated escape");
      char e = s[pos++];
      switch (e) {
        case '"': out += '"'; break;
        case '\\': out += '\\'; break;
        case '/': out += '/'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case 'u': {
          unsigned cp = 0;
          if (!parseHex4(cp)) return false;
          if (cp >= 0xD800 && cp <= 0xDBFF) {
            // High surrogate: combine with a following \uDC00-\uDFFF.
            if (pos + 1 < s.size() && s[pos] == '\\' && s[pos + 1] == 'u') {
              std::size_t save = pos;
              pos += 2;
              unsigned lo = 0;
              if (!parseHex4(lo)) return false;
              if (lo >= 0xDC00 && lo <= 0xDFFF) {
                cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
              } else {
                // Not a pair: lone high surrogate -> U+FFFD, then the
                // second escape is a code point of its own.
                appendUtf8(out, 0xFFFD);
                cp = (lo >= 0xD800 && lo <= 0xDFFF) ? 0xFFFD : lo;
                (void)save;
              }
            } else {
              cp = 0xFFFD;  // lone high surrogate
            }
          } else if (cp >= 0xDC00 && cp <= 0xDFFF) {
            cp = 0xFFFD;  // lone low surrogate
          }
          appendUtf8(out, cp);
          break;
        }
        default: return fail("invalid escape");
      }
    }
  }
  bool parseNumber(Value& out) {
    std::size_t start = pos;
    if (peek() == '-') ++pos;
    if (peek() == '0') {
      ++pos;
    } else if (peek() >= '1' && peek() <= '9') {
      while (peek() >= '0' && peek() <= '9') ++pos;
    } else {
      return fail("invalid number");
    }
    if (peek() == '.') {
      ++pos;
      if (!(peek() >= '0' && peek() <= '9')) return fail("invalid number");
      while (peek() >= '0' && peek() <= '9') ++pos;
    }
    if (peek() == 'e' || peek() == 'E') {
      ++pos;
      if (peek() == '+' || peek() == '-') ++pos;
      if (!(peek() >= '0' && peek() <= '9')) return fail("invalid number");
      while (peek() >= '0' && peek() <= '9') ++pos;
    }
    std::string_view tok = s.substr(start, pos - start);
    double v = 0;
#ifdef __MINGW32__
    // mingw-w64/libc++ has no floating-point std::from_chars yet.
    // The token is already syntax-validated above, and strtod
    // agrees on overflow/underflow, so parse with strtod directly.
    {
      std::string tmp(tok);
      char* end = nullptr;
      v = std::strtod(tmp.c_str(), &end);
      if (end != tmp.c_str() + tmp.size()) return fail("invalid number");
    }
#else
    auto res = std::from_chars(tok.data(), tok.data() + tok.size(), v);
    if (res.ec == std::errc::result_out_of_range) {
      // Overflow -> +/-Infinity (like JS), underflow -> 0. strtod agrees.
      std::string tmp(tok);
      v = std::strtod(tmp.c_str(), nullptr);
    } else if (res.ec != std::errc() || res.ptr != tok.data() + tok.size()) {
      std::string tmp(tok);
      char* end = nullptr;
      v = std::strtod(tmp.c_str(), &end);
      if (end != tmp.c_str() + tmp.size()) return fail("invalid number");
    }
#endif
    out = Value(v);
    return true;
  }
  bool parseValue(Value& out, int depth) {
    skipWs();
    if (pos >= s.size()) return fail("unexpected end of input");
    char c = peek();
    if (c == '{') {
      if (depth >= kMaxDepth) return fail("nesting deeper than 200");
      ++pos;
      Value obj = Value::object();
      skipWs();
      if (peek() == '}') {
        ++pos;
        out = std::move(obj);
        return true;
      }
      while (true) {
        skipWs();
        if (peek() != '"') return fail("expected object key string");
        std::string key;
        if (!parseStringRaw(key)) return false;
        skipWs();
        if (peek() != ':') return fail("expected ':' in object");
        ++pos;
        Value val;
        if (!parseValue(val, depth + 1)) return false;
        obj.set(key, std::move(val));  // duplicate key: last wins, JS order
        skipWs();
        if (peek() == ',') {
          ++pos;
          continue;
        }
        if (peek() == '}') {
          ++pos;
          break;
        }
        return fail("expected ',' or '}' in object");
      }
      out = std::move(obj);
      return true;
    }
    if (c == '[') {
      if (depth >= kMaxDepth) return fail("nesting deeper than 200");
      ++pos;
      Value arr = Value::array();
      skipWs();
      if (peek() == ']') {
        ++pos;
        out = std::move(arr);
        return true;
      }
      while (true) {
        Value val;
        if (!parseValue(val, depth + 1)) return false;
        arr.push(std::move(val));
        skipWs();
        if (peek() == ',') {
          ++pos;
          continue;
        }
        if (peek() == ']') {
          ++pos;
          break;
        }
        return fail("expected ',' or ']' in array");
      }
      out = std::move(arr);
      return true;
    }
    if (c == '"') {
      std::string str;
      if (!parseStringRaw(str)) return false;
      out = Value(std::move(str));
      return true;
    }
    if (c == 't') {
      if (!consumeLiteral("true")) return fail("invalid literal");
      out = Value(true);
      return true;
    }
    if (c == 'f') {
      if (!consumeLiteral("false")) return fail("invalid literal");
      out = Value(false);
      return true;
    }
    if (c == 'n') {
      if (!consumeLiteral("null")) return fail("invalid literal");
      out = Value();
      return true;
    }
    if (c == '-' || (c >= '0' && c <= '9')) return parseNumber(out);
    return fail("unexpected character");
  }
};

inline void dumpString(const std::string& s, std::string& out) {
  out += '"';
  const char* hex = "0123456789abcdef";
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b"; break;
      case '\f': out += "\\f"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          out += "\\u00";
          out += hex[(c >> 4) & 0xF];
          out += hex[c & 0xF];
        } else {
          out += static_cast<char>(c);  // UTF-8 as-is
        }
    }
  }
  out += '"';
}

inline void dumpNumber(double v, std::string& out) {
  if (!std::isfinite(v)) {
    out += "null";  // NaN / Infinity, like JSON.stringify
    return;
  }
  if (v == 0) {
    out += '0';  // also -0, like JSON.stringify
    return;
  }
  if (std::fabs(v) < 1e15 && std::trunc(v) == v) {
    char buf[32];
    std::snprintf(buf, sizeof(buf), "%.0f", v);
    out += buf;
    return;
  }
  // Shortest round-trip representation (std::to_chars general).
  char buf[64];
  auto res = std::to_chars(buf, buf + sizeof(buf), v);
  if (res.ec == std::errc()) {
    out.append(buf, res.ptr);
    return;
  }
  std::snprintf(buf, sizeof(buf), "%.17g", v);
  out += buf;
}

inline void dumpInto(const Value& v, std::string& out, int depth) {
  if (depth > 512) {  // only reachable for hand-built cyclic-deep values
    out += "null";
    return;
  }
  switch (v.type) {
    case Value::Null: out += "null"; break;
    case Value::Bool: out += v.b ? "true" : "false"; break;
    case Value::Num: dumpNumber(v.num, out); break;
    case Value::Str: dumpString(v.str, out); break;
    case Value::Arr: {
      out += '[';
      for (std::size_t i = 0; i < v.arr.size(); ++i) {
        if (i) out += ',';
        dumpInto(v.arr[i], out, depth + 1);
      }
      out += ']';
      break;
    }
    case Value::Obj: {
      out += '{';
      for (std::size_t i = 0; i < v.obj.size(); ++i) {
        if (i) out += ',';
        dumpString(v.obj[i].first, out);
        out += ':';
        dumpInto(v.obj[i].second, out, depth + 1);
      }
      out += '}';
      break;
    }
  }
}

}  // namespace detail

// Full JSON parse. On failure returns false, err describes the problem
// (with byte offset), and out is left untouched. Trailing non-whitespace
// is an error; container nesting is capped at 200 levels.
inline bool parse(std::string_view text, Value& out, std::string& err) {
  detail::Parser p{text, 0, err};
  Value tmp;
  if (!p.parseValue(tmp, 0)) return false;
  p.skipWs();
  if (p.pos != text.size()) return p.fail("trailing characters after value");
  err.clear();
  out = std::move(tmp);
  return true;
}

// Compact serialization, insertion-ordered keys, like JSON.stringify.
inline std::string dump(const Value& v) {
  std::string out;
  detail::dumpInto(v, out, 0);
  return out;
}

}  // namespace adou::json
