#!/usr/bin/env python3
"""Copy ffmpeg/ffprobe/ffplay + transitive mingw DLL deps into dist/."""
import os
import re
import shutil
import subprocess

MINGW_BIN = r"C:\msys64\mingw64\bin"
BUILD = r"C:\ffbuild"
DIST = r"D:\Project Coding\DPCM\dist"
SYSTEM = {
    "kernel32.dll", "msvcrt.dll", "kernelbase.dll", "user32.dll", "gdi32.dll",
    "shell32.dll", "advapi32.dll", "ole32.dll", "oleaut32.dll", "comdlg32.dll",
    "comctl32.dll", "winmm.dll", "imm32.dll", "setupapi.dll", "bcrypt.dll",
    "version.dll", "ws2_32.dll", "wldap32.dll", "crypt32.dll", "secur32.dll",
    "iphlpapi.dll", "dbghelp.dll", "dwmapi.dll", "propsys.dll", "dxva2.dll",
    "d3d11.dll", "d3d12.dll", "dxgi.dll", "mf.dll", "mfplat.dll", "mfreadwrite.dll",
    "mfuuid.dll", "msvcrt.dll", "ntdll.dll", "rpcrt4.dll", "shlwapi.dll",
    "uuid.dll", "uiautomationcore.dll", "gdiplus.dll", "dnsapi.dll",
    "netapi32.dll", "powrprof.dll", "profapi.dll", "umpnpmgr.dll",
    "winhttp.dll", "mscms.dll", "hid.dll", "cfgmgr32.dll", "devobj.dll",
    "wtsapi32.dll", "userenv.dll", "photo.dll", "picface.dll",
    "api-ms-win-core-synch-l1-2-0.dll", "api-ms-win-core-winrt-l1-1-0.dll",
    "api-ms-win-core-string-l1-1-0.dll", "api-ms-win-core-errorhandling-l1-1-0.dll",
}

def dll_deps(path):
    out = subprocess.run(
        [r"C:\msys64\mingw64\bin\objdump.exe", "-p", path],
        capture_output=True, text=True).stdout
    return [m.group(1) for m in re.finditer(r"DLL Name:\s*(\S+)", out)]

os.makedirs(DIST, exist_ok=True)
for exe in ["ffmpeg.exe", "ffprobe.exe", "ffplay.exe"]:
    shutil.copy2(os.path.join(BUILD, exe), os.path.join(DIST, exe))

seen = {}
queue = []
for exe in ["ffmpeg.exe", "ffprobe.exe", "ffplay.exe"]:
    queue += dll_deps(os.path.join(BUILD, exe))

copied = []
missing = []
while queue:
    name = queue.pop(0)
    lname = name.lower()
    if lname in SYSTEM or lname in seen:
        continue
    seen[lname] = name
    src = os.path.join(MINGW_BIN, name)
    if not os.path.exists(src):
        # case-insensitive search
        found = None
        for f in os.listdir(MINGW_BIN):
            if f.lower() == lname:
                found = os.path.join(MINGW_BIN, f)
                name = f
                src = found
                break
        if not found:
            missing.append(name)
            continue
    dst = os.path.join(DIST, name)
    if not os.path.exists(dst):
        shutil.copy2(src, dst)
        copied.append(name)
    queue += dll_deps(src)

print("copied DLLs:", len(copied))
for c in copied:
    print("  ", c)
print("missing (should be none):", missing)
