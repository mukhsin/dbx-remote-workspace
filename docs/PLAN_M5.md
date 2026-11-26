# PLAN M5, rencana pengerjaan

Rencana pengerjaan M5 Cross-platform dan hardening. Deliverable `docs/REQUIREMENTS.md` section 9: "Plugin DBX yang bisa diinstall"; acceptance 17–22 plus security testing dan packaging. Rencana pengetesan: `docs/E2E_M5.md`. Konteks audit: `docs/AUDIT.md`.

Dokumen ini mandiri. Anchor diverifikasi explorer 2026-11-26 terhadap A = `dbx-plugin-ssh`, B = `dbx-logviewer` (di `dbx-remote-workspace-refs\repos\`); nomor baris mengacu ke repo masing-masing.

## Fakta kunci dari audit anchor

1. **Packaging resmi**: CLI `@dbx-app/plugin-cli@0.1.3`, perintah **`dbx-plugin package .`** (A `ci.yml:388–414`) menghasilkan `dist/*.dbxp` + `*.artifact.json`. Format `.dbxp` = zip berisi `ui/`, `bin/<target>/<binary>`, `manifest.json`, `checksums.json` (`{"algorithm":"sha256","files":{...}}` — pola `B/scripts/make-test-pkg.sh:32–44`).
2. **Gate CI referensi yang jadi template**: 4-way method-registry check (backend dispatch table ↔ mock host methods ↔ frontend `invoke("...")` literals ↔ docs, yang terakhir report-only — `scripts/mock_host_registry_check.mjs`), container smoke job dengan image di-pin sha (`ci.yml:250–252`) + env `DBX_PLUGIN_SIDECAR`/`DBX_SMOKE_PASSWORD`, static-link check + run smoke `debian:11`/`alpine:3` untuk binary Linux (L416–448), completeness check 5 target (L469).
3. **Deteksi Desktop vs Web/Docker = feature detection, bukan versi**: RPC sidecar `local/capabilities` → `{canSaveLocal, downloadsDir}` (A `useSftpDownload.ts:82–92`); bridge `fileTransfer` optional-chained; `saveFile` Host API 1.1+ fallback; `capabilities` object (env.d.ts L75+). Tidak ada parsing versi.
4. **Simpan file tanpa `local` sink**: bridge `fileTransfer` `beginSave({name}) → write(handleId, offset, slice 256 KiB) → finish` (B `app.js:386–393`; A mengonsumsi `{nextOffset}` dari `write` dan punya `cancel`); fallback web = Blob URL (B L394–398) dan `saveFile` dengan cap 512 MiB + warning di atasnya (A `useSftpDownload.ts:47, 386–407`).
5. `dbx-plugin.toml` kedua referensi identik strukturnya: `schema_version=1`, `[backend] language/directory/binary`, `[package] include ["assets","ui"]`.
6. Pattern manifest yang relevan untuk review permission: binding `name/host/port/username/password/secret`, `visible_when` single + `all_of`/`any_of`, `required_when`, `picker {kind:"file", content_field}` (A manifest L48–348; B L34–116).

## Keputusan kontrak yang dipin

1. **Abstraksi LocalFileSystem** (NFR-1): interface `list|read|write|createDirectory|delete|rename`; implementasi `DesktopLocalFileSystem` (via RPC sidecar baru `local/capabilities` + operasi fs di bawah plugin data dir + path yang diizinkan user) dan `BrowserLocalFileSystem` (picker + File System Access API bila ada, fallback picker/download). Batasan mode Web terdokumentasi sebagai batasan platform (path input FR-2.9 penuh hanya di Desktop) — bukan bug UI.
2. **Download/save tanpa local sink**: ladder yang sama dengan referensi — sidecar staging (desktop) → `fileTransfer` bridge → `saveFile` (1.1+) → Blob; warning + cap 512 MiB di path memory. Diport dari anchor 4.
3. **CI minimal kita**: tiga job (validate `cargo fmt/clippy/test` dari `backend/`; frontend `typecheck`+`build`; ssh-smoke container) — matrix 5 target dan release dibiarkan menyusul saat rilis pertama; smoke script kita = driver `e2e/driver.mjs` (bukan port python), dengan image di-pin digest dan env terpisah dari kode.
4. **Registry check diadaptasi 3 sumber** (kita belum punya docs protokol terpisah): backend dispatch ↔ `ui/src/mocks/mockDbxHost.ts` ↔ literal `invoke("...")` di `ui/src/**`; docs jadi report-only bila nanti ada.
5. **Security testing** (NFR-3) otomatis di level sidecar + satu pass review manual: host key changed (sudah S3b M1), symlink tidak diikuti, path traversal, redaksi kredensial di log/status, kap frame (8/64 MiB) ditolak bersih, auth gagal → state failed. Review permission manifest: daftar permissions minimal (`host.events, host.binary, host.storage, host.workbench` — tanpa `host.filesystem` kecuali U1 benar-benar memakainya).
6. **Origin/license audit otomatis**: script kecil memeriksa setiap file hasil copy membawa header asal + lisensi (MIT/Apache-2.0 sesuai sumber) dan `THIRD_PARTY_NOTICES` lengkap (SDK Apache-2.0, A MIT, B Apache-2.0, tanpa NOTICE — AUDIT correction 6f).

## Unit kerja (poteto: satu unit = satu commit hijau)

### U1 — LocalFileSystem abstraction
Interface + dua implementasi (keputusan 1); RPC sidecar `local/capabilities` (+ operasi fs scoped ke direktori berizin; gate ala `local_downloads::can_save_local` A `file_watch.rs:287–296`). Hijau: unit test interface + integration Desktop (capabilities benar), dan mode web via mock (canSaveLocal=false).

### U2 — Download/save fallback ladder
Port ladder keputusan 2 ke `ui/src/services/` (sink selection + caps + cancel path; `write` mengonsumsi `{nextOffset}` ala A, bukan versi B yang abaikan).
Hijau: unit test sink decision + smoke ketiga jalur via mock host.

### U3 — Security suite (otomatis)
Rust tests + skenario driver untuk daftar keputusan 5; traversal (`..`, backslash, encoded) dijalankan lewat `sftp/*` dan `logs/*`; symlink: list/delete/rename pada symlink dir/file; redaksi: snapshot log sidecar di-grep terhadap kredensial; caps: frame >8 MiB JSON ditolak bersih.
Hijau: suite hijau penuh, bukti di `e2e/evidence/`.

### U4 — Permission & license audit
Review manifest (keputusan 5) + script audit origin/license (keputusan 6) masuk repo (`scripts/`).
Hijau: script jalan bersih di tree; laporan singkat dicatat.

### U5 — CI workflow
`.github/workflows/ci.yml` tiga job (keputusan 3) + registry check script (keputusan 4). Smoke job memakai container openssh + `node e2e/driver.mjs s1..s4` sebagai smoke minimal (image di-pin).
Hijau: workflow hijau di CI (atau dijalankan lokal setara bila CI belum tersedia).

### U6 — Packaging
`dbx-plugin.toml` verifikasi; build UI (satu file) + `dbx-plugin package .` target windows-x64 pertama; verifikasi `checksums.json` + struktur `.dbxp` (script kecil); catat ukuran artifact.
Hijau: `.dbxp` dihasilkan dan terverifikasi strukturnya.

### U7 — Perf pass
Transfer 100 MB (timur recorded), open log 4.3 MB (waktu sampai halaman pertama), memory sidecar saat transfer + tail (Task Manager / `podman stats` tidak berlaku — pakai proses OS); angka dicatat tanpa gate arbitrer; regressi jelas ditindaklanjuti.
Hijau: angka tercatat di `e2e/evidence/perf-m5.log`.

### U8 — Runbook in-host (butuh user)
Eksekusi `docs/E2E_M5.md` S28–S32: install `.dbxp` di DBX Desktop, alur connect/browse/upload/download drag-and-drop, mode Web/Docker, dan pass UI acceptance 17/18/21/22 (tema, restore workspace, bahasa, font). User menjalankan, saya mencatat bukti/temuan.

## Risiko & mitigasi

1. **DBX host adalah pihak luar** — runbook M5 butuh instalasi DBX Desktop dan environment Web/Docker (Docker tidak tersedia di mesin ini; Web/Docker env harus disiapkan user). Semua yang bisa diotomasi diselesaikan dulu di S27–S28.
2. **`.dbxp` tooling versi** — pin versi CLI (referensi pin 0.1.3); bila format berubah, anchor checksums.json memungkinkan verifikasi manual.
3. **Static-link Windows** tidak relevan seperti musl Linux; yang dicatat: binary Windows tidak boleh butuh runtime di luar yang di-install DBX (uji di mesin bersih via runbook).

## Definisi selesai M5

Suite keamanan hijau + packaging `.dbxp` terverifikasi + CI hijau + runbook in-house selesai dijalankan user dengan catatan + perf tercatat + docs konsisten; acceptance 17–22 tertutup di runbook.
