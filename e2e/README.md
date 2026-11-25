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
