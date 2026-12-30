#pragma once
#include <cstddef>
#include <string>
#include <vector>
// Preset thumbnail base64 codec (separate TU: main.cpp is huge).
std::string thumbB64Encode(const unsigned char* d, size_t n);
std::vector<unsigned char> thumbB64Decode(const std::string& s);
std::string thumbEncodeB64(const unsigned char* thumb, int thumbW,
                           int thumbH);
bool thumbDecodeB64(const std::string& b64,
                    std::vector<unsigned char>& out, int& w, int& h);
