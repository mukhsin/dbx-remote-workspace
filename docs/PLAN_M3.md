# PLAN M3, rencana pengerjaan

Rencana pengerjaan M3 Remote Editor. Deliverable `docs/REQUIREMENTS.md` section 9: "Edit file konfigurasi dan source remote"; acceptance 10–11. Rencana pengetesan: `docs/E2E_M3.md`. Konteks audit: `docs/AUDIT.md`.

Dokumen ini mandiri. Anchor diverifikasi explorer 2026-11-26 terhadap A = `D:\Code\dbx-remote-workspace-refs\repos\dbx-plugin-ssh`; nomor baris mengacu ke repo itu.

## Fakta kunci dari audit anchor

1. **Referensi memakai CodeMirror 6, bukan Monaco** — `A/frontend/package.json` nol dependency monaco; stack-nya `@codemirror/*` + `@lezer/highlight`. `shared/frontend/editorTheme.ts` adalah API CodeMirror (`HighlightStyle`/`tags`, L144–149) dan bisa di-vendor utuh. Keputusan owner 2026-11-26: kita ikut CM6 (REQUIREMENTS v1.6) — angka pembanding di keputusan 1.
2. **Conflict detection absen total di referensi** (terkonfirmasi: tidak ada hash/etag/mtime compare sebelum `sftp/write`; hanya gate permission + cap 4 MiB). FR-3.7 adalah kerja baru.
3. **Save referensi = whole-file base64** via `sftp/write` (useFilePreview.ts:287–299) dengan frontend gate 4 MiB (L37, L282–285); tidak ada jalur transfer untuk save besar, tidak ada chunking. FR-3.10 kita (≤1 MiB inline, >1 MiB lewat transfer engine) adalah kerja baru di atas M2.
4. **Encoding/line-ending: tidak ada.** Load `TextDecoder(utf-8, fatal:false)` (L134), save `TextEncoder` UTF-8 (L281) — tanpa BOM, tanpa CRLF. FR-3.8/3.9 kerja baru.
5. **Sniff biner dua lapis** bisa diport: ekstensi (set 31 ext, L33) + konten (`textSniff.ts`: NUL byte, atau rasio U+FFFD+control ≥ 0.1), sniff 8 KiB (L35), sniff gagal tidak memblok (L192–194).
6. External editor round trip (`file_watch.rs` + `useExternalEdits.ts`) = fitur desktop-only di luar FR-3; **keluar lingkup M3** (kandidat pasca-MVP). Yang diambil dari `file_watch.rs` hanya desain fingerprint: `FileFingerprint {len, modified_ms, sha256}` (L88–93) dan `classify_change → Same|ContentChanged|Undeterminable` (L164–186), SHA-256 bukan mtime noise (L40–52), maks hash 64 MiB (L52).

## Keputusan kontrak yang dipin

1. **Editor = CodeMirror 6** (keputusan owner 2026-11-26, merevisi REQUIREMENTS v1.5 yang mem-pin Monaco; REQUIREMENTS v1.6 sudah diubah). Alasan berbasis bukti: (a) worker Monaco wajib (`editor.worker` 0,28 MB min + worker per bahasa; AMD deprecated sejak 0.53 sehingga wajib ESM + bundler worker) dan berisiko gagal jalan di iframe opaque-origin via Blob URL — invarian host kita; (b) `editor.main` + worker = 3,75 MB min / ~1 MB gzip vs CM6 set lengkap ~185 KB gzip, dan build satu file kita mem-parse seluruhnya setiap workbench dibuka; (c) referensi A terbukti memakai CM6 6 di host DBX dan build pola yang sama, `editorTheme.ts` di-vendor utuh. Font tetap Google Sans Code (FR-3.11, tak berubah).
2. **Save split sesuai FR-3.10**: ≤1 MiB inline `sftp/write`; 1 MiB < ukuran ≤ 5 MB (default, configurable) lewat transfer engine chunked M2 (spool `.part` + atomic rename — persis pola upload, tanpa kode baru di backend); >5 MB ditolak untuk edit dengan arahan ke raw download. Konstanta cap editor ditegakkan di layer yang melakukan save (satu tempat, AUDIT correction #2).
3. **Conflict detection FR-3.7**: baseline `{size, mtime}` dari `sftp/stat` saat file dibuka; saat save, re-stat: beda → konflik (dialog: overwrite/compare/cancel); untuk file ≤256 KiB opsional hash konten via `sftp/read` agar konflik lebih presisi; stat gagal → `Undeterminable` → tanya, jangan asumsi (semantik `classify_change` file_watch.rs diangkat ke remote).
4. **Encoding FR-3.8**: deteksi BOM saat buka (UTF-8 BOM, UTF-16LE/BE) + pilihan eksplisit user; Latin-1 lewat decode byte-per-byte; save meng-encode sesuai pilihan; tanpa pilihan = tulis ulang byte persis seperti asal (round-trip default, E2E S15 memin ini).
5. **Line ending FR-3.9**: pertahankan apa adanya (CRLF/LF campuran tetap campuran); toggle konversi eksplisit LF↔CRLF di UI.
6. **Dirty/reload/conflict state per tab** (FR-3.2/3.5/3.6): satu tab = satu baseline + satu draft; reload re-baseline dengan konfirmasi bila dirty.

## Unit kerja (poteto: satu unit = satu commit hijau)

### U1 — vendor tema + runtime tema host
`shared/frontend/hostThemeRuntime.ts` (L90–114 subscribe env/locale/theme) dan `shared/frontend/editorTheme.ts` utuh (CM6 `HighlightStyle`, L144–173, cached per scheme) di-vendor as-is (pure TS) dengan header asal MIT. Hijau: build + smoke tema gelap/terang di dev server.

### U2 — `ui/src/services/editor` (buka file)
Sniff (port `textSniff.ts` + extension set), read inline ≤1 MiB dengan `truncated` guard, deteksi BOM/encoding, decode sesuai keputusan 4; file >5 MB / biner ditolak dengan pesan benar (S16). Konstanta satu tempat: `SNIFF_BYTES=8*1024`, `INLINE_MAX=1MiB`, `EDIT_MAX=5MiB`.
Hijau: unit test sniff/decode/guard (vitest).

### U3 — save pipeline
Inline ≤1 MiB via `sftp/write`; chunked via transfer M2 untuk ≤5 MB (encode → chunk 256 KiB → channel upload → finish; tanpa backend baru); tulis byte sesuai encoding + line ending pilihan (keputusan 4–5). Cap ditegakkan satu tempat.
Hijau: unit test split decision + encode; integration round-trip ke container.

### U4 — conflict detection
Baseline capture saat buka + re-stat saat save (keputusan 3); state per tab: clean/dirty/stale; dialog konflik (overwrite/compare/cancel); reload re-baseline.
Hijau: unit test `classify` port; integration: ubah remote via podman exec → save terdeteksi konflik (S14).

### U5 — CodeMirror 6 integration
Dependencies tercatat di `ui/package.json`: `codemirror`, `@codemirror/state|view|commands|language|search`, plus bahasa target file remote (xml, json, sql, yaml, properties/ini, shell, java, python — via `@codemirror/language-data` atau pilihan eksplisit). Tanpa worker. Tema dari U1, multiple tabs (FR-3.2), dirty indikator (FR-3.5), find/replace (FR-3.3), font Google Sans Code default (FR-3.11). Catat ukuran bundle setelah build sebagai bukti (ekspektasi ratusan KB, bukan MB).
Hijau: typecheck 0, build satu file, smoke render di dev server.

### U6 — UI settings editor
Pilihan encoding + line ending per save dialog dan default settings (FR-3.8/3.9/3.11 persist via `host.storage`).
Hijau: typecheck + smoke persist.

### U7 — E2E (eksekusi `docs/E2E_M3.md`)
Hijau: 6/6 skenario (S12–S17) dengan bukti hash.

## Urutan & alur commit

U1 → U2 → U3 → U4 → U5 → U6 → U7. Risiko Monaco-vs-single-file tidak ada lagi setelah keputusan CM6 (keputusan 1); ukuran bundle tetap dicatat di U5 sebagai bukti.

## Definisi selesai M3

Seluruh unit hijau + E2E_M3 6/6 (S12–S17) dengan bukti + `cargo test` hijau dari `backend/` + build satu file dengan ukuran tercatat + docs konsisten.
