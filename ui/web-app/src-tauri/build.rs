//! Build script: compiles the standalone DPCM C core (the same sources as
//! `native/` in the monorepo, vendored in `native-core/`) and links it into
//! the Tauri binary. The codec stays byte-compatible with `dpcm.js` because
//! this is literally the native port of it — no re-implementation in Rust.
//!
//! Source resolution order:
//!   1. $DPCM_NATIVE_DIR
//!   2. ../../../native     (inside the DPCM monorepo — always preferred so
//!                           the app tracks core changes immediately)
//!   3. ./native-core       (vendored copy, for standalone builds of
//!                           ui/web-app on other machines / CI)

use std::path::{Path, PathBuf};

const SOURCES: &[&str] = &[
    "dpcm_enc.c",
    "dpcm_dec.c",
    "dpcm_file.c",
    "dpcm_meta.c",
    "dynpcm_common.c",
    "dynpcm_mdct.c",
    "wav.c",
];

fn native_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("DPCM_NATIVE_DIR") {
        let p = PathBuf::from(dir);
        if p.join("dpcm_enc.c").exists() {
            return p;
        }
        println!(
            "cargo:warning=DPCM_NATIVE_DIR={} has no dpcm_enc.c, falling back",
            p.display()
        );
    }
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    // src-tauri -> web-app -> ui -> repo root
    let mono = manifest.join("../../..").join("native");
    if mono.join("dpcm_enc.c").exists() {
        return mono;
    }
    manifest.join("native-core")
}

fn main() {
    // Required: collects capabilities + plugin ACL permission files and
    // embeds them via generate_context. Without this call every plugin
    // command (e.g. plugin:dialog|open) is denied by the ACL at runtime.
    tauri_build::build();
    // `mobile` cfg used by lib.rs' tauri mobile entry point attribute.
    println!("cargo::rustc-check-cfg=cfg(mobile)");
    let dir = native_dir();
    println!("cargo:rerun-if-env-changed=DPCM_NATIVE_DIR");
    let mut build = cc::Build::new();
    build
        .opt_level(2)
        .warnings(false)
        .include(&dir)
        .define("_USE_MATH_DEFINES", None);
    if cfg!(target_os = "windows") {
        // The vendored core uses stdio + math.h only; no extra libs needed.
        if std::env::var("TARGET").map_or(false, |t| t.contains("msvc")) {
            build.flag("/std:c11");
        } else {
            build.flag("-std=gnu11");
        }
    }
    for src in SOURCES {
        let path: &Path = &dir.join(src);
        println!("cargo:rerun-if-changed={}", path.display());
        build.file(path);
    }
    build.compile("dpcm_core");
    println!("cargo:rustc-link-search=native={}", dir.display());

    embed_windows_manifest();
}

/// The `windows-gnu` linker does not embed a manifest, so the binary loads
/// the v5 comctl32 stub which lacks `TaskDialogIndirect` (imported by tao)
/// and the process dies in the loader with STATUS_ENTRYPOINT_NOT_FOUND.
/// Embed a manifest with the Common-Controls v6 dependency via windres.
/// (MSVC targets get a default manifest from link.exe — nothing to do.)
fn embed_windows_manifest() {
    let target = std::env::var("TARGET").unwrap_or_default();
    if !target.contains("windows-gnu") {
        return;
    }
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let manifest_path = out_dir.join("dpcm-app.manifest");
    let manifest_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency>
    <dependentAssembly>
      <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0" processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/>
    </dependentAssembly>
  </dependency>
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <dpiAware xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">true</dpiAware>
      <longPathAware xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">true</longPathAware>
    </windowsSettings>
  </application>
  <compatibility xmlns="urn:schemas-microsoft-com:compatibility.v1">
    <application>
      <supportedOS Id="{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}"/>
      <supportedOS Id="{1f676c76-80e1-4239-95bb-83d0f6d0da78}"/>
      <supportedOS Id="{35138b9a-5d96-4fbd-8e2d-a2440225f93a}"/>
      <supportedOS Id="{4a2f28e3-53b9-4441-ba9c-d69d4a4a6e38}"/>
    </application>
  </compatibility>
</assembly>
"#;
    if std::fs::write(&manifest_path, manifest_xml).is_err() {
        println!("cargo:warning=failed to write Windows manifest");
        return;
    }
    let rc_path = out_dir.join("dpcm-app.rc");
    // Relative name + windres cwd below: an absolute Windows path in the rc
    // breaks windres' preprocessor (`\t`, `\u`, … are string escapes).
    let rc = "1 24 \"dpcm-app.manifest\"\n";
    if std::fs::write(&rc_path, rc).is_err() {
        println!("cargo:warning=failed to write Windows rc");
        return;
    }
    let Some(windres) = find_windres() else {
        println!("cargo:warning=windres not found: Windows (gnu) binary will lack the Common-Controls v6 manifest and may fail to start (STATUS_ENTRYPOINT_NOT_FOUND). Install MinGW-w64 binutils or set WINDRES.");
        return;
    };
    let res_path = out_dir.join("dpcm-app.res.o");
    let ok = std::process::Command::new(&windres)
        .current_dir(&out_dir)
        .args(["-O", "coff", "-i", "dpcm-app.rc", "-o"])
        .arg(&res_path)
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if !ok {
        println!("cargo:warning=windres failed to compile the Windows manifest");
        return;
    }
    // Single copy only: linking the resource twice (or alongside rustc's
    // default manifest) makes ld drop ours in the .rsrc merge.
    println!("cargo:rustc-link-arg={}", res_path.display());
}

fn find_windres() -> Option<PathBuf> {
    if let Ok(w) = std::env::var("WINDRES") {
        let p = PathBuf::from(&w);
        if p.exists() {
            return Some(p);
        }
        return Some(p); // let the spawn fail loudly-ish via warning path
    }
    // PATH lookup via a bare --version probe.
    if std::process::Command::new("windres")
        .arg("--version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
    {
        return Some(PathBuf::from("windres"));
    }
    // rustup self-contained mingw: ~/.rustup/toolchains/*/lib/rustlib/x86_64-pc-windows-gnu/bin/gcc/bin/windres.exe
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))?;
    let toolchains = PathBuf::from(home).join(".rustup").join("toolchains");
    if let Ok(rd) = std::fs::read_dir(&toolchains) {
        for entry in rd.flatten() {
            let cand = entry
                .path()
                .join("lib/rustlib/x86_64-pc-windows-gnu/bin/gcc/bin/windres.exe");
            if cand.exists() {
                let _ = cand;
                return Some(cand);
            }
        }
    }
    // MSYS2 MinGW64 (this repo's documented toolchain location).
    let msys = PathBuf::from(r"C:\msys64\mingw64\bin\windres.exe");
    if msys.exists() {
        return Some(msys);
    }
    None
}
