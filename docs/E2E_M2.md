# E2E M2, rencana eksekusi

Tujuan: menutup skenario acceptance 4 sampai 9 `docs/REQUIREMENTS.md` section 10 (browse direktori remote, upload, download, transfer besar, cancel, rename/delete) plus jalur negatif, di level sidecar. Deliverable M2 yang diuji: "pengalaman FileZilla yang berfungsi" pada lapisan transport dan operasi file.

Dokumen ini mandiri. Membaca `docs/REQUIREMENTS.md` section 6 dan 10, `docs/AUDIT.md`, `docs/E2E_M1.md` (prosedur lingkungan), dan file ini cukup untuk eksekusi. Konteks keputusan ada di masing-masing dokumen, tidak di percakapan mana pun.

Rencana pengerjaan implementasi M2 (ekstraksi kode, frontend, urutan commit) ada terpisah di `docs/PLAN_M2.md`; dokumen ini khusus pengetesan E2E.

## Status awal (2026-11-26)

- M1 hijau di level sidecar: 5/5 skenario, bukti `e2e/evidence/m1-scenarios.log`, commit `13d26aa`; perbaikan UI `1ef7821`. `cargo test` (dari `backend/`) hijau.
- Driver `e2e/driver.mjs` sudah bisa handshake, lifecycle connection, ssh connect/status/disconnect, dan dialog host-key dengan policy accept/reject. M2 memperluasnya, bukan menulis ulang.
- Prasyarat eksekusi: implementasi M2 beres dulu — modul `backend/src/sftp/` (client, browser, operations, metadata, transfer), path validation `security/path_validation`, dan dispatch RPC di `backend/src/main.rs`, dengan unit/integration test hijau. E2E tidak menulis ulang implementasi; bug yang ketemu adalah temuan, diperbaiki lewat commit terpisah dengan alasan tercatat.
- Manifest sudah mendeklarasikan `host.binary` (wajib untuk binary channel).

## Yang tidak masuk lingkup

- Gesture drag-and-drop di UI dan dual-pane visual: diuji manual/in-host, bukan lewat driver. Sidecar memvalidasi jalur transport upload/download-nya (acceptance 5).
- Method `logs/*`: M4. ProxyJump lanjutan: bukan M2. Test di dalam DBX host (install `.dbxp`): M5.

## Lingkungan, prosedur dari M1 dengan pembelajaran tercatat

- Podman machine WSL2, container `docker.io/linuxserver/openssh-server` (sekarang **Alpine-based**, tanpa apt), publish **`127.0.0.1:2222 -> 2222` saja** (verifikasi netstat: `127.0.0.1:2222 LISTENING`). Kredensial throwaway di temp dir (password acak + keypair ed25519), tidak pernah masuk git atau log.
- sshd memakai SFTP subsystem bawaan (`/usr/lib/ssh/sftp-server`, sudah dikonfigurasi init image) — tidak ada setup tambahan untuk M2.
- ssh-keyscan Windows 9.5 TIDAK bisa terhadap OpenSSH 10.3 di image (KEX `sntrup761`); verifikasi keyscan/password-auth lewat client di dalam container. Auth key dari Windows tetap jalan.
- Regenerasi host key (kalau perlu skenario semacam S3b): `rm -rf /config/ssh_host_keys /etc/ssh/ssh_host_* && ssh-keygen -A` lalu restart container — init menyalin key baru saat direktori hilang.
- `cargo` selalu dijalankan dengan cwd `backend/` (config `backend/.cargo/config.toml` berisi `AWS_LC_SYS_PREBUILT_NASM=1`; dari root, config tidak ikut dan build gagal di NASM).
- Remote work dir test: `/tmp/e2e-m2/` (writable semua user), dibersihkan lewat `sftp/delete` di akhir skenario.

## Kontrak wire yang di-drive (sumber kebenaran: `third_party/dbx-plugin-sdk/src/lib.rs`, referensi `D:\Code\dbx-remote-workspace-refs\repos\dbx-plugin-ssh` `backend/src/main.rs`, `backend/src/ssh.rs`, `backend/src/model.rs`, plus `docs/PROTOCOL.zh-CN.md` di repo referensi)

- Frame sama dengan M1: `1 byte kind (0=JSON, 1=BINARY) + u32 BE length`. Frame binary payload: `u16 BE channel-len + channel name + data`. Per-channel FIFO dijamin SDK (`ChannelExecutor`).
- Kap protokol: frame JSON 8 MiB, frame binary 64 MiB. Kebijakan plugin: chunk transfer 256 KiB, tulis inline (`sftp/write`) maks 1 MiB, baca inline (`sftp/read`) default 256 KiB dengan offset + flag `truncated`.
- Upload (push): RPC alokasi task mengembalikan `{taskId, chunkSize, resumeOffset}`; driver mengirim frame `[offset 8B BE | chunk]` di channel `sftp/upload/<taskId>`; sidecar menjawab event `sftp/upload/ack` per chunk (fallback: backoff polling `sftp/transfer/status`). RPC finish **langsung balik sebelum push remote selesai**; completion datang lewat event plus watchdog polling status.
- Download (pull): RPC per chunk `sftp/download/next {taskId, offset}`; sidecar memancarkan binary `sftp/download/<taskId>` berisi `[offset | data]` dan RPC mengembalikan `{offset, length, eof}`.
- Commit remote atomik: tulis ke `upload-<taskId>.part` lalu atomic rename; setelah completion, listing remote tidak boleh menyisakan `.part` (NFR-2.5).
- Progress: interval 250 ms, **event pertama dan terakhir selalu terkirim** (NFR-2.3).
- Lifecycle connection/ssh sama persis dengan M1 (handshake numeric id, callback string id, prompt host-key).
- Keputusan penamaan method task transfer (`transfer/start` di section 6 vs `sftp/upload/start` referensi) direkam saat implementasi; default mengikuti referensi (`sftp/upload/start|finish`, `sftp/download/start|next`, `sftp/transfer/cancel|status`). Driver mengikuti keputusan final di dispatch `backend/src/main.rs`.

## Langkah 1, perluasan driver (`e2e/driver.mjs`)

- Kirim/terima frame binary kind 1 dengan channel prefix; loop upload push (baca file lokal → chunk 256 KiB → frame `[offset|chunk]`), listener event `ack` + backoff poll fallback.
- Loop download pull sampai `eof`, validasi kontinuitas offset, kumpulkan byte ke buffer.
- Hash `sha256` lokal vs hasil download balik (`node:crypto`) sebagai bukti byte-faithful; ukuran file via `sftp/stat`.
- Watchdog completion: setelah finish, polling status dengan backoff 1–15 s sampai status terminal; catat durasi.
- Flag baru: `--upload-file`, `--download-to`, `--remote-path`, `--bytes` (generate fixture acak), `--chunk-size`. Redaksi kredensial tetap; bukti hash + ukuran, bukan klaim.

## Langkah 2, skenario

Setiap skenario: satu perintah, satu expected outcome, bukti output dicatat. Data dir `DBX_PLUGIN_DATA_DIR` fresh per skenario (prompt host-key auto-accept sekali di connect pertama, sama pola M1).

| ID | Acceptance | Setup | Aksi | Expected |
| --- | --- | --- | --- | --- |
| S5 | 4 browse | container hidup, data dir fresh, `mkdir` + `sftp/write` 2 file kecil + 1 folder di `/tmp/e2e-m2` | `sftp/list` `/` lalu `/tmp/e2e-m2`, `sftp/stat` satu file | daftar entri terurut dengan metadata (nama, size, mtime, dir/file); navigasi path dalam; stat cocok |
| S6 | 5 upload + 6 download | fixture acak 1 MiB di temp lokal | upload chunked via binary channel + finish + watchdog, lalu download balik | ack per chunk; progress first/last; `stat` size cocok; sha256 hasil download = sha256 lokal; tidak ada `.part` tersisa |
| S7 | 7 transfer besar | fixture acak 16 MiB | upload besar → completion event + watchdog; download balik | chunked murni (tidak ada frame melebihi kap); finish non-blocking terbukti (RPC balik < completion); sha256 sama |
| S8 | 8 cancel | upload 16 MiB berjalan | `sftp/transfer/cancel` di tengah jalan | status `cancelled`; `.part` remote terbersihkan; sidecar tetap hidup (`ping`) |
| S9 | 9 rename dan delete | dua fixture + satu folder | `mkdir`, `rename` file, `delete` file, lalu negatif: delete/rename path yang tidak ada | operasi sukses dan listing menggambar; negatif menghasilkan error bersih (bukan crash), `ping` hidup |
| S10 | NFR-2.2 kebijakan inline | fixture acak 2 MiB | `sftp/write` inline 2 MiB | ditolak dengan pesan arahkan ke streaming transfer API; sidecar hidup |
| S11 | edge nama non-UTF-8 (byte-faithful, keputusan lingkup `sftp_raw` M2) | file dengan nama byte non-UTF-8 dibuat via `podman exec touch` | `sftp/list` + `rename` file itu | nama tampil tanpa replacement U+FFFD dan bisa di-target operasi |

Bukti opsional independen: `podman exec <container> sha256sum <remote file>` sebagai pembanding di luar sidecar (S6/S7).

## Kriteria selesai

- Tujuh skenario hijau dengan bukti output per skenario (log driver + hash, bukan klaim), tersimpan di `e2e/evidence/`.
- `cargo test` hijau dari `backend/`; jumlah test boleh bertambah karena test M2 baru, tidak ada test lama yang rusak.
- Driver diperluas tanpa mengubah kontrak SDK; `e2e/README.md` diperbarui satu paragraf.
- Container dan temp dir dibersihkan; remote work dir `/tmp/e2e-m2` dibersihkan lewat SFTP sebelum container dihancurkan.
- Skenario yang gagal dilaporkan apa adanya dengan alasan terverifikasi, bukan dipaksakan hijau.

## Konvensi sesi

- Kerja di `D:\Code\dbx-remote-workspace` (project T3). Referensi di `D:\Code\dbx-remote-workspace-refs\`.
- Kalau spawn worker, pakai `pi / zai/glm-5.3-flash` (tercatat di `~/.agents/pstack-models.md`).
- Prinsip kerja: poteto-mode. Verifikasi dengan bukti di permukaan nyata, commit per unit yang hijau.
