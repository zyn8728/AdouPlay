#include "thumb_codec.hpp"

static const char kB64Table[] =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
std::string thumbB64Encode(const unsigned char* d, size_t n) {
  std::string o;
  for (size_t i = 0; i < n; i += 3) {
    int remain = (int)(n - i);
    unsigned int v = ((unsigned int)d[i]) << 16;
    if (remain > 1) v |= ((unsigned int)d[i + 1]) << 8;
    if (remain > 2) v |= (unsigned int)d[i + 2];
    o += kB64Table[(v >> 18) & 63];
    o += kB64Table[(v >> 12) & 63];
    o += remain > 1 ? kB64Table[(v >> 6) & 63] : '=';
    o += remain > 2 ? kB64Table[v & 63] : '=';
  }
  return o;
}
static int thumbB64Value(char c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}
std::vector<unsigned char> thumbB64Decode(const std::string& s) {
  std::vector<unsigned char> o;
  int val = 0;
  int bits = -8;
  for (size_t i = 0; i < s.size(); ++i) {
    int v = thumbB64Value(s[i]);
    if (v < 0) continue;
    val = (val << 6) | v;
    bits += 6;
    if (bits >= 0) {
      o.push_back((unsigned char)((val >> bits) & 0xFF));
      bits -= 8;
    }
  }
  return o;
}
std::string thumbEncodeB64(const unsigned char* thumb, int thumbW,
                           int thumbH) {
  if (!thumb || thumbW <= 0 || thumbH <= 0) return "";
  const int TW = 160;
  const int TH = 90;
  std::vector<unsigned char> small;
  small.resize((size_t)TW * (size_t)TH * 4u);
  for (int y = 0; y < TH; ++y) {
    for (int x = 0; x < TW; ++x) {
      int sx = x * thumbW / TW;
      int sy = y * thumbH / TH;
      size_t si = ((size_t)sy * (size_t)thumbW + (size_t)sx) * 4u;
      size_t di = ((size_t)y * (size_t)TW + (size_t)x) * 4u;
      small[di] = thumb[si];
      small[di + 1] = thumb[si + 1];
      small[di + 2] = thumb[si + 2];
      small[di + 3] = 255;
    }
  }
  return thumbB64Encode(small.data(), small.size());
}
bool thumbDecodeB64(const std::string& b64,
                    std::vector<unsigned char>& out, int& w, int& h) {
  if (b64.empty()) return false;
  std::vector<unsigned char> raw = thumbB64Decode(b64);
  const int TW = 160;
  const int TH = 90;
  if (raw.size() != (size_t)TW * (size_t)TH * 4u) return false;
  out.swap(raw);
  w = TW;
  h = TH;
  return true;
}
