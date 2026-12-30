import subprocess, sys
r = subprocess.run(sys.argv[1:], capture_output=True, text=True,
                   errors="replace")
sys.stdout.write(r.stdout)
sys.stderr.write(r.stderr)
if r.returncode != 0:
    for line in (r.stdout + r.stderr).splitlines():
        if "error" in line.lower():
            msg = line.replace("%", "%25").replace("\r", "").replace("\n", "%0A")
            print("::error::" + msg[:900])
sys.exit(r.returncode)
