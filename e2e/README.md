# E2E driver

`driver.mjs` berperan sebagai DBX host tiruan: ia men-spawn sidecar yang sudah
ter-compile (`backend/target/debug/dbx-plugin-dbx-remote-workspace.exe`), bicara
sidecar protocol v1 lewat stdio framed (`kind:u8 + len:u32 BE + payload JSON-RPC`,
kontrak di `third_party/dbx-plugin-sdk/src/lib.rs`), mengirim handshake
`plugin/initialize`, menjawab dialog `host/requestUserInput` sesuai policy
(`--prompt accept|reject`, fingerprint server selalu dicetak), dan mendorong
lifecycle `connection/test|connect|disconnect` plus `ssh/connect|status|disconnect`.
Rencana lengkap dan skenario: `docs/E2E_M1.md`; driver ini dipakai ulang di M2 (SFTP)
dan M4 (logs). Contoh satu skenario (SSH server test di `127.0.0.1:2222`, data dir
fresh per skenario agar `known_hosts` bisa direset; kredensial dibaca dari file dan
tidak pernah dicetak):

```
node e2e/driver.mjs s1 --data-dir %TEMP%\e2e-m1\data\s1 --password-file %TEMP%\e2e-m1\creds\password.txt
```

Skenario: `s1` (password), `s2` (`--key-file`), `s3a` (TOFU: prompt sekali lalu
koneksi kedua tanpa prompt), `s3b` (host key server di-regenerate, data dir `s3a`
dipakai ulang, wajib ditolak tanpa prompt), `s4` (password salah, status `failed`,
sidecar tetap hidup). Exit code `0` = PASS; bukti berupa log tiap step, dengan
field `password`/`passphrase`/`key_content` selalu di-redact.

M2 menambahkan lane transfer SFTP (`s5`–`s10`, rencana `docs/E2E_M2.md`): driver
kini mem-parse frame binary kind 1 (`u16 BE channel-len + channel + data`),
mengirim chunk upload `[offset u64 BE | chunk]` di `sftp/upload/<taskId>` dengan
satu ack ditunggu per chunk (fallback polling `sftp/transfer/status`), mengumpulkan
chunk download dari event binary `sftp/download/<taskId>` dengan validasi kontinuitas
offset, menjalankan watchdog completion (event terminal lebih dulu, polling backoff
250 ms → 15 s), dan membandingkan sha256 (`node:crypto`) fixture lokal vs byte hasil
download. Flag baru: `--upload-file FILE` atau `--bytes N` (fixture acak di temp
lokal), `--remote-path` (default `/tmp/e2e-m2/<scenario>/fixture.bin`),
`--download-to FILE` (byte download dipersist + di-hash ulang dari disk),
`--chunk-size N` (clamp kirim; cap hasil negosiasi selalu menang). Skenario:
`s5` browse (list terurut dirs-first, stat), `s6` round-trip 1 MiB, `s7` 16 MiB
(dengan bukti finish non-blocking dari timestamp), `s8` cancel mid-push
(`.part` terbersihkan), `s9` rename/delete + negatif, `s10` kebijakan tulis
inline 1 MiB, `s11` jalur latin-1 byte non-UTF-8 (skenario sendiri mem-pin
`external_config.sftp_name_encoding=latin1` di profil koneksi: nama file ber-byte
0xE4 dibuat via `podman exec` — busybox `printf` escape oktal + `xargs touch`,
butuh container `openssh-e2e`, flag `--container` untuk menimpa — lalu
`sftp/list` menampilkan bentuk escaped deterministik `na%E4ve.txt` dengan
`lossy: true` tanpa U+FFFD, dan `stat`/`read`/`rename`/`delete` meng-target
bentuk escaped; nama hasil rename tetap round-trip). Setiap skenario
membersihkan subtree remote-nya via `sftp/delete` dan fixture lokalnya;
bukti: `e2e/evidence/m2-scenarios.log`.

M3 menambahkan skenario editor remote (`s12`–`s17`, rencana `docs/E2E_M3.md`) tanpa
perubahan protokol: semuanya mengomposisi RPC yang sudah ada dari M2
(`sftp/stat|read|write`, lane transfer chunked, `ping`). Work dir remote
`/tmp/e2e-m3/<id>`; `s13` butuh `--bytes 2097152` dan `s16` butuh `--bytes 6291456`
(lane upload yang sama, tanpa flag baru). Skenario: `s12` edit+save inline 64 KiB
(dua window baca saat buka: sniff 8 KiB lalu read penuh ≤1 MiB `truncated=false`,
draft teredit balik byte-identik, sha256 dibuktikan lewat `podman exec sha256sum`),
`s13` save chunked 2 MiB ke path yang sama (progress pertama `transferred=0`,
commit atomik tanpa `.part`), `s14` konflik (mutasi eksternal via `podman exec`;
predikat simpanan `classifyRemoteChange` mirror `ui/src/services/editor/conflict.ts`
yang port `file_watch.rs classify_change`; refusal dibuktikan sha256 remote
sebelum/sesudah titik keputusan, lalu overwrite eksplisit menulis; plus dua
cabang mtime-noise: 512 KiB di atas batas re-read 256 KiB → `content-changed`,
64 KiB touch → `same` via re-read, dd swap ukuran-sama → `content-changed`),
`s15` round-trip encoding (UTF-16LE+BOM, Latin-1 yang bukan UTF-8 valid, UTF-8
campuran CRLF/LF; bukti `xxd`/`od` dari container, konversi LF→CRLF eksplisit
mendarat presisi), `s16` guard (6 MiB > cap edit 5 MB → keputusan REJECT dengan
pointer raw download yang tetap bisa via lane chunked `downloadFile`; probe biner
ber-NUL lolos stat/read tapi sniff menolak), `s17` negatif (tulis ke dir root-owned
555, baca path absen, payload 2 MiB ditolak cap 1 MiB dengan pesan "streaming
transfer"; `ping` hidup setelah tiap negatif; dir root-owned hanya bisa dibersihkan
lewat `podman exec rm -rf`).
Bukti: `e2e/evidence/m3-scenarios.log`.

M4 menambahkan skenario log explorer (`s18`–`s27`, rencana `docs/E2E_M4.md`) di atas
method `logs/*` yang baru: `logs/open` (auto-detect parser + jumlah entri/baris lanjutan),
`logs/read` (paging byte-offset bounded, respons membawa `nextOffset`/`fileSize`/
`truncated`), `logs/search` (filter entri + pagination + sort), `logs/tail/start` /
`logs/tail/stop` (streamId `{connectionId}:{file}:{millis}`), dan `logs/export`
(chunk single-pass dengan cursor `{line, offset}` yang di-echo). Payload baris tail
lewat channel binary `logs/tail/<streamId>` dengan frame `[offset u64 BE | baris UTF-8 |
\n]` (satu frame per baris; driver mem-parse lewat `takeTailLine`); event kontrol
(`reset`/`rotated`/`eof`/`error`, selalu membawa `streamId`) lewat event JSON
`logs/tail/event` (`takeTailEvent`, `tailEventsAfter` untuk bukti hening pasca-stop).
Sampel kalibrasi TIDAK di-commit: di-`podman cp` dari `dbx-remote-workspace-refs\log-sample\`
ke `/tmp/e2e-m4/` sebelum run dan dihapus bersih setelahnya; fixture sintetis dibuat driver
via `sftp/write` ke `/tmp/e2e-m4/<id>/`. Baseline independen dihitung di dalam container
(`containerFileFacts` wc/sha256sum, `containerAwkCount`/`containerAwkPipe` dengan
program awk pembentuk blok entri di `awkBlockCounter`/`awkBlockLines` — blok entri =
baris berawalan timestamp `yyyy-MM-dd HH:mm:ss,SSS` + baris lanjutannya, `\r` distrip
untuk meniru `decode_line`), angka pembanding tidak pernah berasal dari sidecar yang
diuji. Skenario: `s18` baca besar (byte union sha256 = stat container), `s19`
auto-detect Log4j + pin entri 7513/592 lanjutan 27990/517, `s20` filter level/keyword/
regex/time/AND/OR semua = baseline awk (level token terstruktur: `ERR` ditolak di
boundary), `s21` JSON lines flatten notasi titik + payload formatted re-parse,
`s22` XML compact + pretty konvergen ke output formatter kanonik, `s23` custom parser
named-group + rantai auto-detect, `s24` live tail append via `podman exec` (urutan,
offset kontinu, stop hening), `s25` rotasi same-size truncate + `mv` (event `rotated`,
stream lanjut dari offset 0, tanpa duplikat), `s26` export chunk union sha256 = baseline
+ jumlah RPC minimum, `s27` negatif (file hilang, regex invalid, tail file hilang,
`ERR`, parser custom tanpa pattern; `ping` hidup tiap kasus).
Bukti: `e2e/evidence/m4-scenarios.log` + stdout per skenario di `e2e/evidence/m4/<id>.log`.
Catatan defect s26 (ditutup): run pertama merah karena resume offset export dihitung
dari panjang baris ter-decode (\r CRLF terbuang) dan cap 5000 memecah entri sehingga
fragmen lanjutan kehilangan identitas entri dan tersaring keluar; perbaikan backend
commit 5d7c8cb (resume dari byte mentah + stop di boundary entri), rerun hijau dengan
sha256 gabungan = baseline container, bukti di `e2e/evidence/m4/s26-post-fix.log`
(run gagal pertama disimpan di `s26-first-run-fail.log`, analisis di lampiran
`m4-scenarios.log`). Driver tidak melonggarkan union sha256; assertion packing
diperbaiki mengikuti kontrak (cap = maksimum, bukan kuota). Driver bisa juga
di-import sebagai modul (guard `main`) untuk menguji generator baseline:
`import { awkBlockCounter, awkBlockLines } from './driver.mjs'`.

M5 menambahkan skenario keamanan `s28` (docs/E2E_M5.md S28, PLAN_M5 decision 5,
NFR-3): satu run, enam sub-cek terhadap container sshd di 127.0.0.1:2222, satu
baris bukti PASS per sub-cek di log. (a) host key berubah ditolak tanpa prompt:
TOFU belajar di data dir fresh, host key container di-regenerate (`podman exec rm
/config/ssh_host_keys/*` + `podman restart`, banner sshd ditunggu), reconnect
dengan policy `reject` wajib gagal menyebut perubahan key + MITM, `ssh/status`
`failed`, prompts=0. (b) symlink tidak diikuti: `ln -s` via `podman exec`,
`sftp/list` melaporkan kind `symlink`, delete/rename link menyentuh link saja,
delete rekursif atas dir beranak symlink membiarkan subtree target utuh (sha256
ground truth container). (c) traversal: ejaan `..`, backslash, dan `%2e%2e`
di-drive ke `sftp/list|read|mkdir|delete` dan `logs/open|read`; dua ejaan pertama
ditolak guard -32602 (`normalize_remote_path`), ejaan percent lolos guard BY
DESIGN dan mendarat sebagai nama literal di server (ENOENT, lane `auto` tidak
pernah unescape); ping hidup setelah tiap probe; canary korban di luar work dir
tetap byte-identik. (d) redaksi kredensial: satu sesi sidecar penuh (password
dan key ed25519 ber-passphrase) dengan stderr di-tee mentah ke file sementara,
grep password/passphrase/baris body key/marker PEM = nol semua, file dihapus.
(e) kap frame: JSON terdeklarasi 8 MiB+1 dan binary 64 MiB+1024+1 ditolak
bersih — SDK menutup proses dengan pesan `plugin frame is too large` (exit 1,
tanpa hang, tanpa panic); instance baru menjawab `ping`. (f) password salah ->
`ssh/status` `failed` dengan pesan auth, sidecar hidup (regresi M1 S4).
Flag baru: `--passphrase-file`. Work dir `/tmp/e2e-m5/s28` dibersihkan; file
tee stderr hidup di temp OS dan dihapus setelah grep.
Bukti: `e2e/evidence/m5-security.log` + ringkasan `cargo test` di
`e2e/evidence/m5-security-rust.log`.

CI (`.github/workflows/ci.yml`, M5 U5) menjalankan job `ssh-smoke` dengan resep
yang sama secara lokal: image `linuxserver/openssh-server` di-pin digest
(`sha256:c8431b8982e7eb3935ebf9c46607d19c6417e39c12ce884cc66945df2e9334e8`),
semua operasi container lewat `podman` (driver langsung spawn `podman`),
kredensial acak dibuat per-run ke file (tanpa workflow secrets), lalu driver
`s1..s4` — sebelum `s3b`, kedua pohon key host dibersihkan
(`/config/ssh_host_keys` + `/etc/ssh/ssh_host_*`) sebelum restart agar init
image me-regenerate key dan key lama tidak bangkit (mode gagal U3/s28);
`s3b` sengaja memakai ulang data dir `s3a`. Bukti preparasi lokal (s1..s4
PASS terhadap container live, plus lane backend): `e2e/evidence/m5-ci-prep.log`;
registry check 3 sumber: `e2e/evidence/m5-registry.log`.
