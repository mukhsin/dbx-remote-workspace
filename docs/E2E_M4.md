# E2E M4, rencana eksekusi

Tujuan: menutup skenario acceptance 12–16 (baca log besar, live tail, filter regex, parsing JSON, rotasi) dan 23–26 (auto-detect, baris mentah, custom parser, payload terformat) `docs/REQUIREMENTS.md` section 10, di level sidecar. Deliverable M4 yang diuji: log explorer MVP.

Dokumen ini mandiri. Membaca `docs/REQUIREMENTS.md` section 4 dan 10, `docs/PLAN_M4.md` (keputusan kontrak pipeline), `docs/E2E_M1.md` (prosedur lingkungan), dan file ini cukup.

## Prasyarat

Implementasi M4 (units PLAN_M4.md U1–U6) hijau di level unit. Driver M2 sudah bisa spawn sidecar + binary channel; M4 menambah method `logs/*`, konsumsi channel `logs/tail/<streamId>`, dan helper baseline.

## Lingkungan

- Container persis prosedur `docs/E2E_M1.md` (loopback 2222, kredensial temp, verifikasi key).
- Sampel kalibrasi **tidak di-commit**: `hostlogic.log` (4.371.096 byte, 35.503 baris, 7.513 entri, 6.995 baris "ERROR") dan `sibs-profiler.log` (251.234 byte, 1.109, 592, 34) di-`podman cp` dari `D:\Code\dbx-remote-workspace-refs\log-sample\` ke `/tmp/e2e-m4/`, dihapus bersih setelahnya.
- Fixture sintetis (JSON payload, XML compact+multiline, custom format) dibuat driver dan di-upload via `sftp/write`.
- **Baseline independen**: driver menghitung baseline via `podman exec` (`awk`/`grep`/`sha256sum` di dalam container) — angka pembanding TIDAK berasal dari sidecar yang sedang diuji. Angka entri/baris lanjutan sudah terverifikasi empiris 2026-11-26 (lihat PLAN_M4 fakta 3).

## Wire yang di-drive

Bentuk final mengikuti dispatch `backend/src/main.rs` saat implementasi (PLAN_M4 U6); kontrak yang diverifikasi di sini:
- `logs/read {connectionId, file, offset, maxBytes?}` → `{dataBase64|entries?, nextOffset, truncated}` paging byte-offset, respons bounded (tidak pernah memuat seluruh file — bukti: ukuran tiap respons).
- `logs/search {connectionId, file, filter..., page, pageSize, sort}` → `{total, page, pageSize, truncated, entries}`; entri membawa `{no, ts?, level?, message, payload?, raw?}`; baris lanjutan mengikuti entrinya (FR-4.15).
- `logs/tail/start` → `{streamId}`; payload baris lewat frame binary `logs/tail/<streamId>` (baris lengkap UTF-8); kontrol via event JSON (`reset`/`rotated`/`eof`); `logs/tail/stop {streamId}`.
- `logs/export {file, filter..., chunk}` → chunk `{lines, nextLine, nextOffset, eof}` single-pass.

## Skenario

| ID | Acceptance | Setup | Aksi | Expected |
| --- | --- | --- | --- | --- |
| S18 | 12 baca log besar | hostlogic.log di `/tmp/e2e-m4/` | `logs/read` paging dari 0 sampai EOF | offset kontinu (nextOffset selalu benar), `truncated` benar di tiap chunk, jumlah byte total = ukuran file (baseline `stat` container); respons per chunk ter-bounded |
| S19 | 23 auto-detect + 24 baris mentah | kedua sampel | open (auto-detect) → ringkas hasil parse | parser terpilih = Log4j untuk keduanya; entri 7.513 / 592 dan baris lanjutan 27.990 / 517 cocok baseline `awk` independen; baris tanpa timestamp tampil sebagai bagian entri (tidak hilang, tidak jadi entri) |
| S20 | 14 filter + FR-4.3/4.5/4.6 | hostlogic.log | filter level=ERROR; keyword multi-kata; regex `AdapterException`; rentang waktu sempit; combo AND dan OR | tiap hasil = baseline `awk`/`grep` independen (level dievaluasi per entri, token terstruktur — "ERR" tidak menyentuh "ERROR" di payload); halaman & `total` konsisten |
| S21 | 15 parsing JSON | fixture `Request Message={...}` nested JSON | open (auto-detect JSON lines) → buka satu entri | field terstruktur terekstrak, nested ter-flatten notasi titik (FR-4.8); payload terformat valid JSON (FR-4.18/26) — re-parse payload formatted = struktur sama |
| S22 | 26 (XML) | fixture XML compact satu baris + pretty multiline | open → buka entri | XML terekstrak dari message di kedua bentuk; formatter menghasilkan indentasi konsisten dari struktur (bukan copy teks asli) |
| S23 | 25 custom regex parser | fixture format sendiri + config parser named groups (ts/level/message) | open dengan parser custom; lalu auto-detect dengan config aktif | field terpetakan benar (baseline diketahui dari generator); custom parser ikut rantai auto-detect (FR-4.17) |
| S24 | 13 live tail | file kecil, `logs/tail/start` | append 3 batch via `podman exec echo`; lalu `tail/stop`; append lagi | frame binary diterima berurutan sesuai append; setelah stop tidak ada baris baru; tanpa duplikat/kehilangan (urutan & jumlah = baseline append) |
| S25 | 16 rotasi (FR-4.12) | tail aktif | (a) truncate same-size dengan isi berbeda; (b) rotate klasik `mv` + buat baru | kedua kasus terdeteksi: event kontrol rotasi/reset, stream lanjut dari offset 0, tidak ada baris hilang; kasus (a) khusus memin kegagalan deteksi length-shrink-only |
| S26 | FR-4.10 export | filter level=ERROR aktif | `logs/export` chunked sampai eof | gabungan chunk = baseline `grep` independen (sha256 sama); chunk single-pass (jumlah RPC jelas, tidak kuaratik) |
| S27 | negatif | file tak ada; regex invalid; tail file tak ada | search/read/tail | error bersih per kasus (bukan crash, bukan timeout), `ping` hidup |

## Kriteria selesai

- Sepuluh skenario hijau dengan bukti (baseline independen + log driver) di `e2e/evidence/`.
- `cargo test` hijau dari `backend/`; angka parser di unit test dari fixture sintetis repo, sampel penuh hanya di E2E.
- `e2e/README.md` diperbarui (method logs, channel tail, helper baseline).
- Container, temp dir, fixture `/tmp/e2e-m4/`, dan salinan sampel dibersihkan; sampel tidak pernah masuk git.
- Skenario gagal dilaporkan apa adanya.

## Konvensi sesi

Kerja di `D:\Code\dbx-remote-workspace`; referensi `dbx-remote-workspace-refs`; poteto-mode; worker `pi / zai/glm-5.3-flash`.
