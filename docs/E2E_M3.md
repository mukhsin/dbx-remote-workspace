# E2E M3, rencana eksekusi

Tujuan: menutup skenario acceptance 10 (edit dan save file remote) dan 11 (deteksi conflict) `docs/REQUIREMENTS.md` section 10, plus guard FR-3.8/3.9/3.10 dan jalur negatif, di level sidecar. Deliverable M3 yang diuji: editor remote dengan save yang aman.

Dokumen ini mandiri. Membaca `docs/REQUIREMENTS.md` section 6 dan 10, `docs/PLAN_M3.md` (keputusan kontrak), `docs/E2E_M1.md` (prosedur lingkungan), dan file ini cukup untuk eksekusi.

## Prasyarat

Implementasi M3 (units PLAN_M3.md U1–U6) hijau di level unit: save pipeline inline + chunked, conflict baseline, layer encoding. Driver M2 (`e2e/driver.mjs`) sudah bisa `sftp/read|write` dan transfer — M3 tidak menambah protokol, hanya skenario.

## Lingkungan

Prosedur container persis `docs/E2E_M1.md` langkah 1 (openssh-server, loopback 2222, kredensial temp dir, verifikasi key). Fixture teks dibuat driver (`--bytes` / teks generator dengan BOM dan CRLF) dan di-upload via `sftp/write`. Verifikasi konten independen: `podman exec <container> sha256sum` dan `xxd` untuk byte-level (BOM/line ending).

## Wire yang di-drive

Sama dengan M2 (`sftp/read`, `sftp/write`, transfer chunked, `ssh/status`). Tambahan perilaku yang diverifikasi dari dispatch, bukan asumsi: baseline conflict adalah `{size, mtime}` hasil `sftp/stat` saat buka; save chunked memakai channel `sftp/upload/<taskId>` dengan commit atomik (tidak ada `.part` tersisa).

## Skenario

| ID | Acceptance | Setup | Aksi | Expected |
| --- | --- | --- | --- | --- |
| S12 | 10 edit & save (inline) | file teks 64 KiB, data dir fresh | read (sniff 8 KiB + inline ≤1 MiB, `truncated=false`) → tulis ulang isi teredit via `sftp/write` | isi remote = draft (sha256 lokal = `podman exec sha256sum`); status connected |
| S13 | 10 + FR-3.10 (chunked save) | file teks acak 2 MiB (>1 MiB, ≤5 MB) | edit → save lewat jalur chunked (channel `sftp/upload/<taskId>` + atomic rename) | sha256 sama dengan lokal; listing tidak menyisakan `.part`; progress first/last terlihat |
| S14 | 11 conflict | file dibuka → baseline `{size,mtime}` dicatat → file diubah di remote **lewat `podman exec`** (bypass sidecar) → save dengan baseline basi | save | ditolak dengan konflik (bukan overwrite diam-diam); isi remote **tidak berubah** (sha256 independen sebelum/sesudah sama); resolusi overwrite eksplisit baru menulis |
| S15 | FR-3.8/3.9 encoding | tiga fixture: UTF-16LE + BOM, Latin-1, UTF-8 CRLF | read → decode benar → save tanpa konversi paksa → read balik | byte round-trip identik per encoding (BOM bertahan, CRLF bertahan); pilihan encoding eksplisit bekerja (konversi LF↔CRLF saat diminta) |
| S16 | FR-3.10 guards | file 6 MiB (>5 MB) dan file biner (ekstensi + NUL sniff) | coba buka untuk edit | keduanya ditolak dengan pesan yang benar (>5 MB: arahkan ke raw download/log; biner: sniff); `sftp/read` 6 MiB tetap bisa untuk unduh |
| S17 | negatif | path read-only / path tak ada | save & read | error bersih per kasus, sidecar hidup (`ping`), tanpa crash |

Setiap skenario: satu perintah driver, satu expected, bukti output dicatat ke `e2e/evidence/` (hash, potongan log).

## Kriteria selesai

- Enam skenario (S12–S17) hijau dengan bukti (hash + log driver), bukan klaim.
- `cargo test` hijau dari `backend/`; tidak ada perubahan backend di luar unit M3 yang terjelaskan.
- `e2e/README.md` diperbarui bila driver dapat flag baru (mis. `--conflict`, `--encoding`).
- Container dan temp dir dibersihkan; fixture remote `/tmp/e2e-m3/` dibersihkan lewat SFTP.
- Skenario gagal dilaporkan apa adanya.

## Konvensi sesi

Kerja di `D:\Code\dbx-remote-workspace`; referensi `dbx-remote-workspace-refs`; poteto-mode; worker `pi / zai/glm-5.3-flash`.
