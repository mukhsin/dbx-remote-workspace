# E2E M1, rencana eksekusi

Tujuan: menutup skenario acceptance 1 sampai 3 `docs/REQUIREMENTS.md` section 10, plus jalur negatif, di level sidecar. Deliverable M1 yang diuji: "bisa connect ke SSH server dengan verifikasi host-key ketat".

Dokumen ini mandiri. Membaca `docs/REQUIREMENTS.md` section 6 dan 10, `docs/AUDIT.md`, dan file ini cukup untuk eksekusi. Konteks keputusan ada di masing-masing dokumen, tidak di percakapan mana pun.

## Lingkungan yang sudah terverifikasi

- Windows, rustc/cargo 1.97.1, node 26, pnpm, bun tersedia.
- Docker TIDAK tersedia.
- Podman 6.1.4 tersedia dan podman machine (WSL2) statusnya Running.
- WSL Ubuntu-26.04 ada (cadangan kalau podman bermasalah).
- Repo plugin: `D:\Code\dbx-remote-workspace` (project T3 terdaftar, dua script: backend tests, UI build).
- Repo referensi: `D:\Code\dbx-remote-workspace-refs\repos\`.
- M1 sudah hijau: `cargo test` 66 passed, UI build satu file. E2E ini tidak mengubah kode backend; kalau ternyata perlu ubah kode, itu temuan, laporkan, jangan ubah diam-diam tanpa alasan yang dicatat.

## Yang tidak masuk lingkup

- Test di dalam DBX host (install `.dbxp`, klik connect): skenario 19-20, di M5, butuh user.
- Validasi ke server produksi kantor: opsional, bukan bagian ini. Kredensial hanya lewat kartu secret, tidak pernah lewat chat.

## Langkah 1, SSH server test di container

Jalankan satu container OpenSSH di `127.0.0.1:2222`:

1. Generate kredensial throwaway di temp dir: satu password acak, satu keypair `ssh-keygen` (ed25519, tanpa passphrase).
2. Image: `docker.io/linuxserver/openssh-server` (env `USER_NAME`, `PASSWORD_ACCESS`, `PUBLIC_KEY_FILE`, `DOCKER_MODS` tidak perlu) atau Dockerfile kecil sendiri berbasis alpine plus openssh. Yang penting: password auth aktif, public key test terpasang di `authorized_keys`, dan ada cara me-regenerate host key server untuk skenario S3b.
3. Port mapping `127.0.0.1:2222 -> 2222`. Container hanya ekspos di loopback.
4. Verifikasi dulu servernya hidup sebelum menyentuh sidecar: `ssh -p 2222 user@127.0.0.1` dengan key dan dengan password dari mesin Windows, plus `ssh-keyscan -p 2222 127.0.0.1` untuk memastikan host key terbaca. Kalau ssh client Windows tidak ada, verifikasi lewat container terpisah atau `podman run --rm alpine ssh ...`.

Kredensial test disimpan di temp dir di luar repo, tidak pernah masuk git, tidak pernah ke-log.

## Langkah 2, protocol driver

Satu script (Node atau Python, pilih yang paling sedikit dependency) yang spawn `backend/target/debug/dbx-plugin-dbx-remote-workspace.exe` dan bicara sidecar protocol v1 lewat stdio framed. Sumber kebenaran kontrak wire: `third_party/dbx-plugin-sdk/src/lib.rs` (frame format, `plugin/initialize`, `HostClient` request) dan referensi `D:\Code\dbx-remote-workspace-refs\repos\dbx-plugin-ssh\docs\PROTOCOL.zh-CN.md`.

Ringkasan wire yang sudah terverifikasi audit:

- Frame: `1 byte kind (0=JSON, 1=BINARY) + u32 big-endian length`, lalu payload JSON-RPC.
- Handshake: `plugin/initialize` dari host, plugin membalas identity.
- Request plugin ke host (misal prompt host key `host/requestUserInput`): JSON-RPC request dengan id di arah yang sama, driver wajib menjawab dengan response untuk id yang sama. Driver menampung prompt, mencetak fingerprint yang ditawarkan server, dan bisa diatur menerima atau menolak lewat flag.
- Method yang di-drive: `connection/test`, `connection/connect` (payload lifecycle, profile + `connection_secrets`), `ssh/connect {connectionId}`, `ssh/status {connectionId}`, `ssh/disconnect {connectionId}`, `connection/disconnect`. Bentuk payload persis seperti di-dispatch `backend/src/main.rs` dan diparse `backend/src/model.rs::from_lifecycle_params`.

Driver menyimpan `DBX_PLUGIN_DATA_DIR` sementara per skenario supaya state known_hosts bisa direset antar skenario. Driver adalah lever jangka panjang: M2 dan M4 akan memakainya lagi, jadi tulis sebagai `e2e/driver.mjs` (atau setara) di repo, bukan skrip buangan.

## Langkah 3, lima skenario

Setiap skenario: satu perintah, satu expected outcome, bukti output dicatat.

| ID | Setup | Aksi | Expected |
| --- | --- | --- | --- |
| S1 | Container hidup, `DBX_PLUGIN_DATA_DIR` fresh, auth password | connection/test, lalu connection/connect + ssh/connect | test sukses; status `connected` |
| S2 | Data dir fresh, auth private key (keypair langkah 1) | sama dengan S1 | status `connected` |
| S3a | Data dir fresh (known_hosts kosong) | ssh/connect dengan prompt di-auto-accept | prompt fingerprint muncul sekali, lalu `connected`; ssh/connect kedua TANPA prompt baru (TOFU learned) |
| S3b | Host key server di-regenerate, data dir dipakai ulang dari S3a | ssh/connect | ditolak karena key berubah, TANPA prompt |
| S4 | Auth password, password salah | ssh/connect | status `failed` dengan pesan auth, bukan crash |

Expected penuh per skenario ada di `docs/REQUIREMENTS.md` section 10 baris 1-3 dan FR-1.5.

## Kriteria selesai

- Lima skenario hijau dengan bukti output per skenario (potongan log driver, bukan klaim).
- `cargo test` tetap 66 passed, tidak ada perubahan kode backend yang tidak terjelaskan.
- Driver masuk repo (`e2e/`), beserta cara pakainya di `e2e/README.md` satu paragraf.
- Container dan temp dir dibersihkan setelah selesai.
- Skenario yang gagal dilaporkan apa adanya dengan alasan terverifikasi, bukan dipaksakan hijau.

## Konvensi sesi

- Kerja di `D:\Code\dbx-remote-workspace` (project T3). Referensi di `D:\Code\dbx-remote-workspace-refs\`.
- Kalau spawn worker, pakai `pi / zai/glm-5.3-flash` (sudah tercatat di `~/.agents/pstack-models.md`).
- Prinsip kerja: poteto-mode. Verifikasi dengan bukti di permukaan nyata, commit per unit yang hijau.
