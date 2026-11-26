# justfile — perintah yang sering dipakai, dikelompokkan per utility.
# Jalankan `just` untuk daftar resep, `just <nama>` untuk eksekusi.
#
# Semua body resep sengaja satu perintah sederhana (tanpa &&, env-prefix,
# atau glob) supaya identik di sh/cmd/powershell — just di Windows bisa
# memakai shell mana pun. Path memakai forward slash (aman untuk semua tool).

# Dibutuhkan `dbx-plugin package`: tanpa ini CLI 0.1.3 menyuntikkan SDK
# bawaannya (tanpa API user-input) dan build Rust gagal — lihat
# e2e/evidence/m5-packaging.log.
export DBX_PLUGIN_SDK_ROOT := justfile_directory() / "third_party"

# ---------------------------------------------------------------------------
# HELP
# ---------------------------------------------------------------------------

# Daftar semua resep (urutan definisi = kelompok)
default:
    @just --list --unsorted

# ---------------------------------------------------------------------------
# FRONTEND (frontend/ — Svelte + Vite, output single-file ke ui/index.html)
# ---------------------------------------------------------------------------

# Install dependensi frontend (lockfile ketat, sama seperti CI)
[working-directory: 'frontend']
fe-install:
    pnpm install --frozen-lockfile

# Dev server dengan mock host aktif (DEV selalu ?mock=1)
[working-directory: 'frontend']
fe-dev:
    pnpm dev

# Typecheck svelte-check
[working-directory: 'frontend']
fe-typecheck:
    pnpm run typecheck

# Unit test vitest
[working-directory: 'frontend']
fe-test:
    pnpm test

# Build UI single-file -> ui/index.html (dipakai oleh packaging)
[working-directory: 'frontend']
fe-build:
    pnpm build

# UI smoke: headless Edge + CDP menggerakkan halaman ?mock=1 (butuh dev server jalan)
smoke:
    node frontend/scripts/ui-smoke.mjs

# ---------------------------------------------------------------------------
# BACKEND (backend/ — Rust sidecar)
# ---------------------------------------------------------------------------

# Format Rust (terapkan)
be-fmt:
    cargo fmt --manifest-path backend/Cargo.toml

# Format Rust (cek saja, gerbang CI)
be-fmt-check:
    cargo fmt --manifest-path backend/Cargo.toml --check

# Clippy dengan warning = error (gerbang CI)
be-clippy:
    cargo clippy --manifest-path backend/Cargo.toml --all-targets -- -D warnings

# Unit + integration test backend
be-test:
    cargo test --manifest-path backend/Cargo.toml

# Build sidecar debug — target yang dipakai e2e/driver.mjs
be-build:
    cargo build --manifest-path backend/Cargo.toml

# Bersihkan target Rust
be-clean:
    cargo clean --manifest-path backend/Cargo.toml

# ---------------------------------------------------------------------------
# PACKAGE (.dbxp — dbx-plugin CLI + verifikasi)
# ---------------------------------------------------------------------------

# Build .dbxp release: UI build + sidecar release + zip ke dist/ (±2-4 menit)
pkg: fe-build
    dbx-plugin package .

# Verifikasi struktur .dbxp terbaru di dist/ (checksums, single-file UI, manifest)
pkg-verify:
    node scripts/verify-package.mjs

# Registry check 3 sumber: dispatch backend <-> mock <-> invoke frontend
pkg-registry:
    node scripts/check-registry.mjs

# Audit origin/license (attribution header, SDK Apache-2.0, LICENSE MIT)
pkg-audit:
    node scripts/audit-origin-license.mjs

# Semua gerbang pra-rilis sekali jalan: verify + registry + audit
check-all: pkg-verify pkg-registry pkg-audit

# Hapus artefak build UI + dist (tidak menyentuh target Rust)
clean:
    node -e "require('fs').rmSync('dist', { recursive: true, force: true })"
    node -e "require('fs').rmSync('frontend/dist', { recursive: true, force: true })"
    node -e "require('fs').rmSync('ui', { recursive: true, force: true })"

# ---------------------------------------------------------------------------
# INSTALL (ke DBX Desktop)
# ---------------------------------------------------------------------------

# Buka .dbxp di installer DBX (argumen opsional: nama file di dist/, default termuda)
open-dbxp *args:
    node -e "const fs=require('fs'),p=require('path'),cp=require('child_process');const a=process.argv.slice(1);let f=a[0];if(!f){const c=fs.readdirSync('dist').filter(n=>n.endsWith('.dbxp')).map(n=>[fs.statSync(p.join('dist',n)).mtimeMs,n]).sort((x,y)=>y[0]-x[0]);if(!c.length){console.error('tidak ada .dbxp di dist/ - jalankan: just pkg');process.exit(1)}f=c[0][1]}const full=p.resolve('dist',f);console.log('membuka',full);cp.exec('explorer \"'+full+'\"')" {{args}}

# ---------------------------------------------------------------------------
# E2E (e2e/driver.mjs — host palsu vs sidecar asli)
# ---------------------------------------------------------------------------
# Skenario SSH (s1..s30) butuh: just be-build + server SSH test di
# 127.0.0.1:2222 (podman/docker openssh-e2e, lihat e2e/README.md).
# Skenario lokal `l1` tidak butuh SSH/kredensial — hanya --data-dir kosong.

# Jalankan satu skenario e2e, contoh: just e2e s1 --data-dir ... --password-file ...
e2e scenario *args:
    node e2e/driver.mjs {{scenario}} {{args}}
