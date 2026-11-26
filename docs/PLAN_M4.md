# PLAN M4, rencana pengerjaan

Rencana pengerjaan M4 Log Viewer. Deliverable `docs/REQUIREMENTS.md` section 9: "Log explorer MVP siap produksi"; acceptance 12–16 dan 23–26. Rencana pengetesan: `docs/E2E_M4.md`. Konteks audit: `docs/AUDIT.md`.

Dokumen ini mandiri. Anchor diverifikasi explorer 2026-11-26 terhadap B = `D:\Code\dbx-remote-workspace-refs\repos\dbx-logviewer`; nomor baris mengacu ke repo itu apa adanya.

## Fakta kunci dari audit anchor

1. **Pipeline logviewer nol parsing terstruktur** — terkonfirmasi: tidak ada serde-parse/JSON di jalur log backend maupun UI. Semua isi FR-4.8/4.13/4.15/4.16/4.17/4.18 adalah **kerja baru**, bukan ekstraksi.
2. Yang berharga dari B murni mekanik pembacaan: scan/pagination/context (`search.rs`), tail polling (`tail.rs`), export chunk (`download.rs`), `is_log_name` (`path.rs` L16–23, termasuk suffix numerik rotasi `audit.log.1`).
3. Sampel kalibrasi terverifikasi empiris (folder `refs\log-sample\`, **tidak di-commit**): hostlogic.log 4.371.096 byte / 35.503 baris / 7.513 entri (baris berawalan timestamp) / 6.995 baris ber-substring "ERROR"; sibs-profiler.log 251.234 byte / 1.109 / 592 / 34. Baris lanjutan = total − entri (27.990 dan 517), cocok dengan tabel REQUIREMENTS section 4.

## Keputusan kontrak yang dipin (divergensi dari referensi dicatat eksplisit)

1. **`file` = path remote absolut** (validasi lewat `security/path_validation` M2), bukan model root-shortname relatif B (`safe_join` path.rs L70–92). Tab Files M2 sudah berbasis path absolut; tidak ada konsep log roots di plugin kita.
2. **Urutan pipeline: parse → entri → filter.** Referensi memfilter baris mentah (`match_line` search.rs L81); FR-4.15 mewajibkan baris lanjutan mengikuti entrinya, jadi filter bekerja di level entri. Konsekuensi tercatat: baris tanpa timestamp tidak pernah dibuang karena time filter (perilaku B L107 justru yang kita hindari).
3. **Level terstruktur, bukan substring.** B mencocokkan level dengan substring case-insensitive (search.rs L99) — "ERR" menyentuh "ERROR". Fix ekstraksi AUDIT: token pembatas, mapping TRACE..FATAL.
4. **Time parsing tz-aware.** Port scanner lenient `parse_time_num` (search.rs L214–271, termasuk heuristik stop `k > j + 30` L261 dan `days_from_civil` L178) tapi **buang hardwire `+28800` di L194**; offset dari suffix (`Z`, `±hh[:mm]`); timestamp naive dibandingkan apa adanya (naive-vs-naive), suffix mengubah ke epoch.
5. **Regex pakai crate `regex`** di balik seam yang sama (`Option<&Regex>`), menggantikan `SimpleRegex` (B `regex.rs`, subset zero-dep, terkonfirmasi skippable). Fallback substring untuk baris >100 KB (search.rs L84–87) dipertahankan. Dependency baru tercatat: `regex = "1"`.
6. **Payload tail lewat binary channel** `logs/tail/<streamId>` (koreksi REQUIREMENTS via AUDIT correction #3): frame binary berisi baris lengkap UTF-8; kontrol (reset/rotasi/EOF) lewat event JSON. B mengirim semua sebagai JSON event — tidak dibawa.
7. **Rotasi identity-based** (FR-4.12): size + mtime wajib, inode best-effort via extended stat bila server mendukung; reopen saat shrink **dan** saat perubahan same-size (kegagalan mode B: hanya length-shrink, tail.rs L58–59).
8. **Export byte-offset single-pass** (fix kuaratik B `download.rs` L49–59 yang re-scan dari 0 tiap call); tetap laporkan `nextLine`/`eof`; cap chunk: 5.000 baris atau 1 MiB, mana yang lebih dulu.
9. **Kap dipin dari B**: `MAX_RETURN_LINES = 20000` (main.rs L43, alasan cap JSON 8 MiB tetap relevan), `MAX_PAGE_SIZE = 500` (L45), `lastN` tail default 200 min 1000 (tail.rs L32), context max 20 (search.rs L31). Poll tail remote **2 s** (tail.rs L99; kita tidak punya mode lokal).
10. **streamId** format `{connectionId}:{file}:{millis}` dengan stop kaskade prefix `"{id}:"` (tail.rs L42, lifecycle.rs L94–102) — dipin polanya; lifecycle disconnect M2 ikut menghentikan stream.

## Unit kerja (poteto: satu unit = satu commit hijau)

### U1 — `backend/src/logs/path` (ekstraksi kecil)
`is_log_name` + `ALLOWED_EXTS = ["log","out"]` (B path.rs L16–23, main.rs L41) dengan test rotasinya (path.rs L150–158). Apache-2.0 dicatat di header.

### U2 — `backend/src/logs/filter`
`match_line` versi entri: keyword multi-word AND case-sensitive (search.rs L92–97), level terstruktur (keputusan 3), regex crate seam (keputusan 5), rentang waktu pakai parser baru (keputusan 4). Pagination + context window: port mekanik `expand_context` (search.rs L113–140, cap context 20, second-pass) tapi dijalankan atas entri hasil parse, bukan re-scan byte 0 per call bila parser menyimpan index entri (offset entri disimpan saat parse — context jadi O(window), bukan O(file)).
Hijau: unit test semua kombinasi filter + kasus pin dari B (L309–311 untuk perilaku time, diganti perilaku entri).

### U3 — `backend/src/logs/parser` (FRESH — tidak ada leluhur di kedua referensi)
- Model baris: entri (baris berawalan timestamp) + baris lanjutan (FR-4.15) — grup stack trace/payload multiline ke entri asal; baris lanjutan tidak pernah hilang dan tidak dihitung entri (FR-4.14 tetap: baris gagal parse tampil mentah).
- Parser Log4j `yyyy-MM-dd HH:mm:ss,SSS LEVEL logger (location) - msg`; plain-text fallback.
- Parser JSON lines (FR-4.8): kenali nama field umum (timestamp/time/@timestamp/ts/date, level/severity/lvl, message/msg), nested di-flatten notasi titik.
- Ekstraksi payload JSON di dalam message (`Request Message={...}` satu baris) dan XML (FR-4.16: compact satu baris setelah `request =`/`response =`, dan pretty multiline) → payload terstruktur.
- Formatter payload rapi (FR-4.18): output dibentuk dari struktur parse, indentasi konsisten, compact maupun berantakan masuk sama.
- Auto-detect (FR-4.13): sampel baris awal, coba parser berurutan, pilih rasio sukses tertinggi, ambang miss → plain text; parser bisa dipaksa manual per file.
- Custom regex parser (FR-4.17): konfigurasi named capture group (timestamp/level/message) dari settings, ikut rantai auto-detect.
Hijau: unit test dengan fixture sintetis mini di repo (bentuk sama dengan sampel nyata) + angka pin: fixture 5 entri/7 baris dsb. Kalibrasi sampel penuh ditunda ke E2E (sampel tidak masuk repo).

### U4 — `backend/src/logs/{reader,tail}`
- Reader incremental berbasis offset byte (NFR-2.1): baca terbatas, `nextOffset`, `truncated`; tanpa load seluruh file.
- Tail di atas transport M2 (satu session per koneksi): initial last-N (probe 256 KB, buang baris setengah-cut — port tail.rs L203–212), poll 2 s (keputusan 9), chunk baca 1 MB dengan backtrack baris setengah-cut (tail.rs L238–261), rotasi identity-based (keputusan 7), stop registry prefix (keputusan 10), payload binary channel + event kontrol (keputusan 6).
Hijau: unit test probe/backtrack/rotasi-state; integration tail terhadap container: append → frame terima; truncate same-size → reset terdeteksi.

### U5 — `backend/src/logs/search` (orkestrasi)
Search = parse (cache bounded per file, NFR-2.7) → filter entri → sort asc/desc → slice halaman → context window → `{total, page, pageSize, truncated, entries}`. Export chunked byte-offset single-pass (keputusan 8). Multi-condition filter (FR-4.6) diterima backend sebagai daftar kondisi terstruktur dengan join AND/OR.
Hijau: unit test pagination/context/AND-OR; integration search ke container dengan baseline independen.

### U6 — Dispatch `logs/browse|read|search|tail/start|tail/stop|export` + konsistensi manifest
Nama method final mengikuti REQUIREMENTS section 6 (`logs/open, logs/read, logs/tail/start, logs/tail/stop, logs/search`; export = `logs/export` baru, dicatat). Unknown → method_not_found pola M1.
Hijau: `cargo test` hijau dari `backend/`; dispatch test pola M1.

### U7 — Frontend log explorer (fresh, Svelte)
Virtualized rendering (FR-4.11 — wajib, buffer 20.000 entri), filter builder AND/OR (FR-4.6), quick-time buttons + distbar + pagination (pola salvage dari B `ui/app.js`: escape/stash highlight L14–41, event shim L402–413, quick-time L146–152, distbar L49–63 — pola logika diport, tulisan diterjemahkan EN/ID), export save loop. Tail render konsumsi binary channel via bridge `onBinary`.
Hijau: typecheck 0 + build satu file + unit test state (filter builder, pagination).

### U8 — E2E (eksekusi `docs/E2E_M4.md`)
Hijau: seluruh skenario E2E_M4 hijau dengan bukti + baseline independen.

## Urutan & alur commit

U1 → U2 → U3 → U4 → U5 → U6 → **E2E (U8 bisa mulai parsial setelah U6)** → U7 → tutup E2E penuh. Dependency baru tercatat di U2: `regex = "1"`. Sampel log tidak pernah di-commit; masuk container via `podman cp` saat E2E dan dihapus bersih.

## Risiko & mitigasi

1. **Parser adalah kerja baru terbesar** — fixture sintetis kecil di unit test dulu, sampel penuh hanya di E2E; angka baseline dihitung independen (awk/grep di container), bukan diklaim.
2. **Cache parser per file bisa memakan memori** (NFR-2.7): cache bounded (LRU kecil, mis. 4 file) + index entri ringan (offset byte + level), isi baris tetap dibaca on-demand.
3. **Tail same-size truncation** — S25 (E2E_M4) memin kasus ini karena deteksi length-shrink saja terbukti rapuh (AUDIT gotcha #6).
4. **Virtualisasi + payload besar** — jangan render payload formatted inline di daftar; hanya saat entri dibuka (FR-4.18: stream tetap satu baris per entri).

## Definisi selesai M4

Seluruh unit hijau + E2E `docs/E2E_M4.md` lengkap dengan baseline independen + `cargo test` hijau dari `backend/` + UI smoke (typecheck 0, build satu file, render sampel via dev server) + docs konsisten.

## Status lingkungan pasca-M3 (serah terima, 2026-11-26)

Kondisi saat M3 ditutup, diverifikasi ulang sebelum M4 mulai.

- M3 mendarat di `main` `93c6130`, tree bersih, nol perubahan backend, 132 test UI hijau, `cargo test` 151 passed. Driver `e2e/driver.mjs` sudah bisa frame binary, spawn sidecar, dan `podman exec` sebagai ground truth; M4 tinggal menambah method `logs/*`, konsumsi channel `logs/tail/<streamId>`, dan helper baseline.
- Container `openssh-e2e` dihapus sesuai kriteria cleanup M3. Provisioning ulang dengan env yang benar: `PASSWORD_ACCESS=true` plus `USER_PASSWORD=<pw>` (bukan `PASSWORD_ACCESS=<pw>`; kesalahan itu membuat image init menonaktifkan password auth dan M3 harus memperbaiki sshd in-place, tercatat di header `e2e/evidence/m3-scenarios.log`), `USER_NAME=e2e`, `PUBLIC_KEY=<isi id_ed25519.pub>`, port `127.0.0.1:2222:2222`.
- Kredensial temp sudah terhapus (pola M1: `$LOCALAPPDATA/Temp/e2e-m1/creds`, password acak + keypair ed25519, generate ulang).
- Sampel kalibrasi terverifikasi di disk 2026-11-26: `hostlogic.log` 4.371.096 byte, `sibs-profiler.log` 251.234 byte, angka persis fakta 3.
- Dependency baru `regex = "1"` (keputusan 5) belum ada di `backend/Cargo.toml`; `cargo build` pertama M4 butuh jaringan untuk fetch.
- Gotcha git-bash: `podman exec openssh-e2e ls /tmp/...` dari shell interaktif kena path-rewrite MSYS ke path Windows. Bungkus dalam `sh -c` atau jangan jalankan dari driver Node (driver tidak terpengaruh).
- Worker sesi: `pi / zai/glm-5.3-flash` sesuai konvensi E2E_M3; pola M3 (satu unit satu commit hijau, delegate implementasi, lead review dan verifikasi tiap unit) terbukti dan bisa diulang.
