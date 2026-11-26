# PLAN M3, rencana pengerjaan

Rencana pengerjaan M3 Remote Editor. Deliverable `docs/REQUIREMENTS.md` section 9: "Edit file konfigurasi dan source remote"; acceptance 10–11. Rencana pengetesan: `docs/E2E_M3.md`. Konteks audit: `docs/AUDIT.md`.

Dokumen ini mandiri. Anchor diverifikasi explorer 2026-11-26 terhadap A = `D:\Code\dbx-remote-workspace-refs\repos\dbx-plugin-ssh`; nomor baris mengacu ke repo itu.

## Fakta kunci dari audit anchor

1. **Referensi memakai CodeMirror 6, bukan Monaco** — `A/frontend/package.json` nol dependency monaco; stack-nya `@codemirror/*` + `@lezer/highlight`. Alasannya struktural: build satu file dengan inline limit 10 MiB (`build.mjs:26`) dan Monaco butuh worker file yang merusak invarian single-file. `shared/frontend/editorTheme.ts` adalah API CodeMirror (`HighlightStyle`/`tags`, L144–149) — **tidak bisa di-vendor as-is untuk Monaco**; yang reusable hanya palet warnanya (`EDITOR_TOKEN_COLORS` L47–82).
2. **Conflict detection absen total di referensi** (terkonfirmasi: tidak ada hash/etag/mtime compare sebelum `sftp/write`; hanya gate permission + cap 4 MiB). FR-3.7 adalah kerja baru.
3. **Save referensi = whole-file base64** via `sftp/write` (useFilePreview.ts:287–299) dengan frontend gate 4 MiB (L37, L282–285); tidak ada jalur transfer untuk save besar, tidak ada chunking. FR-3.10 kita (≤1 MiB inline, >1 MiB lewat transfer engine) adalah kerja baru di atas M2.
4. **Encoding/line-ending: tidak ada.** Load `TextDecoder(utf-8, fatal:false)` (L134), save `TextEncoder` UTF-8 (L281) — tanpa BOM, tanpa CRLF. FR-3.8/3.9 kerja baru.
5. **Sniff biner dua lapis** bisa diport: ekstensi (set 31 ext, L33) + konten (`textSniff.ts`: NUL byte, atau rasio U+FFFD+control ≥ 0.1), sniff 8 KiB (L35), sniff gagal tidak memblok (L192–194).
6. External editor round trip (`file_watch.rs` + `useExternalEdits.ts`) = fitur desktop-only di luar FR-3; **keluar lingkup M3** (kandidat pasca-MVP). Yang diambil dari `file_watch.rs` hanya desain fingerprint: `FileFingerprint {len, modified_ms, sha256}` (L88–93) dan `classify_change → Same|ContentChanged|Undeterminable` (L164–186), SHA-256 bukan mtime noise (L40–52), maks hash 64 MiB (L52).

## Keputusan kontrak yang dipin

1. **Editor tetap Monaco** sesuai REQUIREMENTS section 3 (keputusan owner); palet warna diport dari `EDITOR_TOKEN_COLORS` ke tema Monaco. **Fallback prasyarat-jelas**: bila Monaco melanggar invarian build satu file (worker tidak bisa inline, atau bundle tembus 10 MiB inline limit) — fallback ke CodeMirror 6 + vendor `editorTheme.ts` utuh, dengan bukti ukuran build dicatat dan disetujui owner sebelum dipakai. Jangan ganti diam-diam.
2. **Save split sesuai FR-3.10**: ≤1 MiB inline `sftp/write`; 1 MiB < ukuran ≤ 5 MB (default, configurable) lewat transfer engine chunked M2 (spool `.part` + atomic rename — persis pola upload, tanpa kode baru di backend); >5 MB ditolak untuk edit dengan arahan ke raw download. Konstanta cap editor ditegakkan di layer yang melakukan save (satu tempat, AUDIT correction #2).
3. **Conflict detection FR-3.7**: baseline `{size, mtime}` dari `sftp/stat` saat file dibuka; saat save, re-stat: beda → konflik (dialog: overwrite/compare/cancel); untuk file ≤256 KiB opsional hash konten via `sftp/read` agar konflik lebih presisi; stat gagal → `Undeterminable` → tanya, jangan asumsi (semantik `classify_change` file_watch.rs diangkat ke remote).
4. **Encoding FR-3.8**: deteksi BOM saat buka (UTF-8 BOM, UTF-16LE/BE) + pilihan eksplisit user; Latin-1 lewat decode byte-per-byte; save meng-encode sesuai pilihan; tanpa pilihan = tulis ulang byte persis seperti asal (round-trip default, E2E S15 memin ini).
5. **Line ending FR-3.9**: pertahankan apa adanya (CRLF/LF campuran tetap campuran); toggle konversi eksplisit LF↔CRLF di UI.
6. **Dirty/reload/conflict state per tab** (FR-3.2/3.5/3.6): satu tab = satu baseline + satu draft; reload re-baseline dengan konfirmasi bila dirty.

## Unit kerja (poteto: satu unit = satu commit hijau)

### U1 — vendor tema + runtime tema host
`shared/frontend/hostThemeRuntime.ts` (L90–114 subscribe env/locale/theme) di-vendor as-is (pure TS). `editorTheme.ts` hanya paletnya (L47–82) diport ke format tema Monaco di `ui/src/lib/monacoTheme.ts`; catatan asal + konversi di header. Hijau: build + smoke tema gelap/terang di dev server.

### U2 — `ui/src/services/editor` (buka file)
Sniff (port `textSniff.ts` + extension set), read inline ≤1 MiB dengan `truncated` guard, deteksi BOM/encoding, decode sesuai keputusan 4; file >5 MB / biner ditolak dengan pesan benar (S16). Konstanta satu tempat: `SNIFF_BYTES=8*1024`, `INLINE_MAX=1MiB`, `EDIT_MAX=5MiB`.
Hijau: unit test sniff/decode/guard (vitest).

### U3 — save pipeline
Inline ≤1 MiB via `sftp/write`; chunked via transfer M2 untuk ≤5 MB (encode → chunk 256 KiB → channel upload → finish; tanpa backend baru); tulis byte sesuai encoding + line ending pilihan (keputusan 4–5). Cap ditegakkan satu tempat.
Hijau: unit test split decision + encode; integration round-trip ke container.

### U4 — conflict detection
Baseline capture saat buka + re-stat saat save (keputusan 3); state per tab: clean/dirty/stale; dialog konflik (overwrite/compare/cancel); reload re-baseline.
Hijau: unit test `classify` port; integration: ubah remote via podman exec → save terdeteksi konflik (S14).

### U5 — Monaco integration
Bundling worker inline (`?worker&inline`), tema dari U1, multiple tabs (FR-3.2), dirty indikator (FR-3.5), find/replace (FR-3.3), font Google Sans Code default (FR-3.11). **Ukur bundle** setelah build: catat ukuran vs limit 10 MiB; keputusan fallback keputusan 1 hanya dengan bukti + persetujuan owner.
Hijau: typecheck 0, build satu file, smoke render di dev server.

### U6 — UI settings editor
Pilihan encoding + line ending per save dialog dan default settings (FR-3.8/3.9/3.11 persist via `host.storage`).
Hijau: typecheck + smoke persist.

### U7 — E2E (eksekusi `docs/E2E_M3.md`)
Hijau: 7/7 skenario dengan bukti hash.

## Urutan & alur commit

U1 → U2 → U3 → U4 → U5 → U6 → U7. Risiko utama hanya satu: Monaco vs single-file (keputusan 1) — ukur di U5 sekaligus, jangan menunggu akhir.

## Definisi selesai M3

Seluruh unit hijau + E2E_M3 7/7 dengan bukti + `cargo test` hijau dari `backend/` + build satu file dengan ukuran tercatat + docs konsisten.
