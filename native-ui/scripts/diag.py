import glob, os, subprocess, sys
roots = glob.glob(r"C:\Program Files\Microsoft Visual Studio\*\*\VC\Tools\MSVC\*")
cl = None
for r in sorted(roots, reverse=True):
    cand = os.path.join(r, "bin", "Hostx64", "x64", "cl.exe")
    if os.path.exists(cand):
        cl = cand; vc = r; break
print("::error::diag cl=" + str(cl))
if not cl:
    sys.exit(0)
incs = [os.path.join(vc, "include")]
for kit in sorted(glob.glob(r"C:\Program Files (x86)\Windows Kits\10\Include\*"), reverse=True)[:1]:
    for sub in ("ucrt", "um", "shared", "winrt", "cppwinrt"):
        incs.append(os.path.join(kit, sub))
args = [cl, "/nologo", "/c", "/EHsc", "/std:c++17", "/utf-8",
        "/DUNICODE", "/D_UNICODE", "/DNOMINMAX", "/W3",
        "/Fo" + os.path.join(os.environ.get("TEMP", "."), "diag.obj")]
for i in incs:
    args.append("/I" + i)
args.append(os.path.join(os.path.dirname(__file__), "..", "src", "rot_output.cpp"))
r = subprocess.run(args, capture_output=True, text=True, errors="replace")
out = r.stdout + r.stderr
print(out[-4000:])
for line in out.splitlines():
    if "error" in line.lower():
        msg = line.replace("%", "%25")
        print("::error::" + msg[:900])
print("::error::diag exit=" + str(r.returncode))
try:
    root = os.path.join(os.path.dirname(__file__), "..", "..", "selftest.log")
    with open(root, "w", encoding="utf-8", errors="replace") as fh:
        fh.write(out)
except Exception as e:
    print(e)
