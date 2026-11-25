# PLAN M2, rencana pengerjaan

Rencana pengerjaan M2 SFTP File Manager: dari ekstraksi kode sampai UI, ditutup pengetesan E2E. Deliverable `docs/REQUIREMENTS.md` section 9: "Pengalaman FileZilla yang berfungsi"; acceptance 4–9. Rencana pengetesannya terpisah: `docs/E2E_M2.md`. Konteks audit dan keputusan reuse: `docs/AUDIT.md`.

Dokumen ini mandiri. Anchor di bawah diverifikasi explorer pada 2026-11-26 terhadap referensi di `D:\Code\dbx-remote-workspace-refs\repos\` (A = `dbx-plugin-ssh`, B = `dbx-logviewer`); nomor baris mengacu ke repo referensi apa adanya.

## Aturan lisensi (wajib, dari AUDIT correction 6)

- Kode dari A = MIT: pertahankan teks MIT "Copyright (c) 2026 jinpy.he" di root `LICENSE`; setiap file hasil copy diberi komentar asal + catatan modifikasi (pola yang sudah dipakai M1 di `backend/src/model.rs` dan lainnya).
- Modul dari B = Apache-2.0: pertahankan lisensi dan nyatakan perubahan di file yang dimodifikasi.
- Tidak ada NOTICE di kedua repo; penanda asal adalah tambahan kita. Jangan pernah menyalin direktori `backend/vendor/*` atau `frontend/vendor/*` milik A.

## Keputusan kontrak yang dipin (dibuktikan anchor, divergen dari referensi bila dicatat)

1. **Session key**: method M2 memakai `connectionId` (konsisten dengan dispatch M1 kita), bukan `sessionId` referensi. FR-1.2 = satu session SSH per koneksi, jadi registry M1 (`SessionManager`, keyed by connection id) cukup; `sessionId` baru muncul kalau FR multi-session benar-benar dibutuhkan.
2. **Penamaan method transfer**: REQUIREMENTS section 6 menulis `transfer/start`, tetapi bukti referensi (A `main.rs:2113–2262`) menunjukkan split yang tidak bisa disatukan: `sftp/upload/start|finish`, `sftp/download/start|next|finish`, `sftp/transfer/cancel|status`. Nama channel `sftp/upload/<taskId>` / `sftp/download/<taskId>` identik antara REQUIREMENTS dan referensi. Diputuskan: **ikut referensi**.
3. **mkdir**: REQUIREMENTS menulis `sftp/mkdir`; referensi memakai `sftp/createDirectory` (A `main.rs:1180`). Diputuskan: **`sftp/mkdir`** (ikut REQUIREMENTS, kontrak kita).
4. **Progress interval**: referensi 100 ms (A `progress_throttle.rs:18`); kebijakan kita **250 ms** (NFR-2.3). Mekanisme first/last event diport apa adanya (`should_emit(final_frame)` L29: final frame selalu emit + majukan window; frame pertama selalu emit).
5. **Inline write cap 1 MiB** (bukan 4 MiB `sftp_ext.rs:29`): mengikuti `sftp_write_path` (A `ssh.rs:5711`) dan koreksi AUDIT gotcha #1; E2E S10 sudah memin tingkah ini.
6. **Konstanta transfer**: `TRANSFER_CHUNK_SIZE = 256 * 1024`, `MAX_TRANSFER_SIZE = 16 GiB` (A `model.rs:5–6`) diambil sama.
7. **Timing frontend** diport apa adanya: ack-loss ladder `[3000, 8000, 15000, 30000]` ms tanpa batas retry (`useTransferQueue.ts:487`), completion watchdog `[1000, 2000, 4000, 8000]` ms cap 15 s (`:76–77`), retention task terminal 30 s ring 200 (`:156–157`).

## Permukaan RPC M2 (subset referensi; respons mengikuti bentuk anchor)

| Method | Params | Respons | Anchor mekanik di referensi |
| --- | --- | --- | --- |
| `sftp/home` | `connectionId` | `{path}` | `sftp_home` ssh.rs:4534 |
| `sftp/list` | `connectionId`, `path` | `{entries}` terurut dirs-first | `sftp_list_path` ssh.rs:5450 |
| `sftp/stat` | `connectionId`, `path` | metadata passthrough | `sftp_ext::stat` |
| `sftp/mkdir` | `connectionId`, `path` | `{success}` | `sftp_create_directory` ssh.rs:5681 |
| `sftp/rename` | `connectionId`, `sourcePath`, `targetPath` | `{success}` | `sftp_rename` ssh.rs:5755 |
| `sftp/delete` | `connectionId`, `path`, `recursive?` | `{success}`; tolak `/`; symlink tidak diikuti | `sftp_delete` ssh.rs:5792 |
| `sftp/read` | `connectionId`, `path`, `offset?`, `maxBytes?` (default 256 KiB) | `{dataBase64, truncated}` (`take(max+1)` + truncate) | `sftp_read_path` ssh.rs:5653 |
| `sftp/write` | `connectionId`, `path`, `dataBase64` | `{success}`; cap 1 MiB; temp + commit | `sftp_write_path` ssh.rs:5711, `commit_remote_file` ssh.rs:13264 |
| `sftp/upload/start` | `connectionId`, `remotePath`, `size`, `resumeTaskId?` | `{taskId, chunkSize, resumeOffset}` | `start_upload` ssh.rs:6563, resume `open_resume_spool` 6844 |
| binary `sftp/upload/<taskId>` | frame `[offset 8B BE \| chunk]` | event `sftp/upload/ack {taskId, offset, length, nextOffset}` tanpa throttle; offset mismatch = error | `append_upload` ssh.rs:6896 (validasi 6921–6927) |
| `sftp/upload/finish` | `taskId` | balik langsung; push background; commit atomik | `finish_upload` ssh.rs:6974, push loop 7474–7548 |
| `sftp/download/start` | `connectionId`, `remotePath`, `offset?` | task payload | `start_download` ssh.rs:8565 |
| `sftp/download/next` | `taskId`, `offset` | `{taskId, offset, length, eof, fileName}` + binary `sftp/download/<taskId>` berisi `[offset \| data]` | `download_chunk` ssh.rs:10185, emit 9270–9275 |
| `sftp/download/finish` | `taskId` | task payload; incomplete = error | `complete_download` ssh.rs:10701 |
| `sftp/transfer/cancel` | `taskId`, `reason?` | `{success}`; bersihkan spool/asset | `cancel_transfer` ssh.rs:10554 |
| `sftp/transfer/status` | `taskId` | task payload | `transfer_status` ssh.rs:11076 |

Event progress: `sftp/transfer/progress` `{taskId, direction, transferred, size, phase, status}` (A ssh.rs:1784–1810; fase upload `staging|uploading`). Salin pipa `SFTP_WRITE_PIPELINE_DEPTH = 64` (ssh.rs:13883) dan `SFTP_REQUEST_TIMEOUT_SECS = 60` (13876).

**Yang sengaja TIDAK diambil dari referensi**: sudo lanes, kompresi gzip/lzpack (`decide_transfer_compression`), multistream window, tree download (`start_tree_download` 9316), archive/extract, symlink ops, bookmarks, chmod, diskUsage, rename-unique, touch, upload-local, transfer history/resumable UI, `sftp/archive|extract|upload-local` (A `main.rs:1319–1382`). Semua bisa masuk belakangan; tidak menghalangi acceptance.

## Unit kerja (poteto: satu unit = satu commit hijau)

### U1 — `backend/src/security/path_validation.rs`
Sumber: B `backend/src/path.rs` (170 baris). Ambil bagian pure: `remote_join_ok` (L7), normalisasi + guard traversal (`..`, backslash, empty); bentuk ulang model multi-root logviewer menjadi normalisasi path remote tunggal (SFTP absolut legal; guard `..` tetap). `is_log_name` **tidak** ikut (M4). `safe_join` versi B terikat `Session` + canonicalize lokal — jangan dibawa; tulis ulang tipis di atas `remote_join_ok`.
Hijau: unit test ported/adapted (B punya 5 test, L100–164) + kasus traversal tambahan. Lisensi Apache-2.0 tercatat di header.

### U2 — `backend/src/sftp/{client,browser,operations,metadata}`
Sumber: A `ssh.rs` handler tabel di atas + `sftp_with_compat` (4488). Copy-then-delete: fungsi dipindah utuh dulu, lalu tail-and-shift (terminal/sudo/vault references dibuang). Respons `sftp/list` dirs-first sort (5491–5543). Semua method menerima `connectionId` → lookup `SessionManager` (M1).
Strategi test: pure test untuk normalisasi/sort/parsing; integration test `#[ignore]` melawan container SSH test (127.0.0.1:2222, prosedur `E2E_M2.md` langkah lingkungan) dijalankan manual saat container hidup.
Hijau: `cargo test` hijau + integration suite hijau terhadap container.

### U3 — `backend/src/sftp/transfer`
Sumber: A `start_upload` 6563, `append_upload` 6896, `finish_upload` 6974, push loop 7474–7548, `start_download` 8565, `download_chunk` 10185, `complete_download` 10701, `cancel_transfer` 10554, `commit_remote_file` 13264, `remote_transfer_paths` 13144 (staging `.dbx-upload-{taskId}.part` + backup), spool `<transfer_dir>/upload-{taskId}.part` + meta json (12978–13014). Port `progress_throttle.rs` utuh (114 baris, MIT) lalu set interval 250 ms (keputusan #4).
Simplification kita: tanpa sudo/lzpack/gzip/multistream/tree lane; resume `resumeTaskId` diambil (murah, sudah bagian dari `open_resume_spool`); retention sweep spool ikut.
Hijau: unit test offset validation, ack payload, watchdog state, cancel cleanup (spool+meta+staging hilang), commit plan; integration upload/download round-trip terhadap container dengan hash sha256.

### U4 — Dispatch + binary router (`backend/src/main.rs`)
Tambah arm tabel RPC di atas; router binary: prefix `"sftp/upload/"` → append (A `main.rs:2701–2718`; unknown channel = `-32601`). Registrasi task engine di `Plugin` (registry upload/finishing/download). Konsistensi manifest: permissions sudah ada `host.binary`; pastikan method di dispatch == yang UI pakai (pola method-registry check CI referensi, jadi checklist review).
Hijau: `cargo test` hijau (dispatch test pola M1: unknown method, missing params, payload valid).

### U5 — E2E sidecar (eksekusi `docs/E2E_M2.md`)
Perluas `e2e/driver.mjs` sesuai rencana E2E (binary channel, upload/download loop, watchdog, sha256). Jalankan S5–S10 (+S11 bila U6 sftp_raw sudah masuk), simpan bukti `e2e/evidence/`.
Hijau: 7/7 skenario sesuai kriteria selesai E2E_M2.md.

### U6 — `backend/src/sftp/{sftp_raw,sftp_name}` (latin-1 lane, bisa menyusul setelah U5 hijau)
Sumber: A `sftp_raw.rs` (RawSftp API L397+), `sftp_name.rs` (NameEncoding, wire escape `%XX`, `has_wire_lane` L137). Simplification: encoding policy hanya dari `external_config.sftp_name_encoding` (`auto|latin1`, default auto) — infra `preferences.rs` referensi tidak dibawa. Latin-1 hanya lane `sftp/list|read|mkdir|rename|delete`; fallback ke crate client bila raw gagal establish (pola A ssh.rs:5690–5693).
Hijau: integration test nama non-UTF-8 (S11) + unit test escape/unescape.

### U7 — Frontend `ui/src/services/transfer` (port state machine)
Sumber: A `useTransferQueue.ts` (loop L438–463, ack ladder L487–533, watchdog L246–254, settle L204–212, cancel L558–586) + `lib/transferQueue.ts` (statuses L12, L95). Port sebagai plain TS store-agnostic + Svelte store tipis (pola `stores/connection.svelte.ts`). Timing table keputusan #7.
Hijau: unit test state machine (vitest/node) — queued→running→terminal, ack-loss ladder, cancel path.

### U8 — Vendor lib drag-drop + dual-pane UI
Vendor pure TS dari A `frontend/src/lib/`: `dropEntries.ts`, `hostFileDrop.ts`, `clipboardFiles.ts`, `batchUpload.ts`, `folderUpload.ts` (semua framework-free, terverifikasi explorer) dengan header MIT. Kemudian UI fresh Svelte: dual-pane file-browser (local via DesktopLocalFileSystem abstraction, remote via `sftp/*`), transfer queue component, toolbar FR-2.5, context menu FR-2.3, breadcrumb FR-2.8, path input FR-2.9. Slicing UI: remote pane dulu (pakai driver/manual via mock), local pane + drag-drop kemudian.
Hijau: `pnpm typecheck` 0 error + build satu file hijau + smoke manual via dev server `?mock=1` (mock diperluas mengproxy ke sidecar sungguhan bila perlu).

## Urutan & alur commit

U1 → U2 → U3 → U4 → **U5 (E2E hijau = tulang punggung M2 terbukti)** → U6 → S11 → U7 → U8. Commit per unit hijau; temuan selama ekstraksi dicatat di pesan commit. `cargo test` dijalankan dari `backend/` di setiap unit (config NASM). Worker bila perlu: `pi / zai/glm-5.3-flash`.

## Risiko & mitigasi

1. **Ekstraksi dari ssh.rs monolith** — anchor nomor baris di atas membatasi area baca; copy-then-delete, jangan refactor sambil copy.
2. **Finish non-blocking** — pola wajib dari referensi (bridge deadline mematikan RPC panjang, AUDIT gotcha #4): finish balik dulu, completion via event + watchdog. E2E S7 membuktikan ini.
3. **Ordering binary** — satu lane per channel dijamin SDK; jangan membuat channel per chunk.
4. **Ukuran pekerjaan** — U2/U3 adalah potongan terbesar; kalau melebar, pangkas dulu ke subset RPC tanpa latin-1 (U6 menunda) supaya E2E S5–S10 tetap bisa jalan.

## Definisi selesai M2

Semua unit hijau + E2E `docs/E2E_M2.md` 7/7 dengan bukti + `cargo test` hijau dari `backend/` + UI smoke manual (typecheck 0, build satu file, render + operasi via mock) + docs konsisten (REQUIREMENTS tidak berubah kecuali ada koreksi faktual ala M1, dicatat).
