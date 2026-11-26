# DBX Remote Workspace, dokumen requirement

Sumber: [percakapan ChatGPT](https://chatgpt.com/share/6b06aeb2-6afc-83ec-94cf-ba4fdc73ef93), disusun ulang sebagai dokumen requirement.

Status: draft v1.6.

Riwayat revisi:
- v1.1–v1.4 (owner):
  - urutan tab Files, Logs, Editor
  - UI dwibahasa
  - font editor default Google Sans Code
  - path input local ala FileZilla
  - auto-detect parser dengan JSON dan XML
  - custom parser regex
  - payload JSON/XML tampil terformat rapi
- v1.5 (koreksi faktual dari audit technical spike):
  - hasil lengkap di AUDIT.md
- v1.6 (owner, 2026-11-26): editor remote CodeMirror 6 menggantikan Monaco; alasan berbasis bukti di PLAN_M3 keputusan 1:
  - worker Monaco berisiko di iframe opaque-origin
  - ukuran: 3,75 MB min vs ~185 KB gzip CM6 pada build satu file yang selalu ter-parse
  - referensi terbukti memakai CM6

## 1. Ringkasan

DBX Remote Workspace adalah satu plugin untuk DBX (database client, dbxio.com). Plugin ini mengelola remote server melalui SSH/SFTP, mengedit file remote, dan menganalisis log, semuanya tanpa berpindah aplikasi. Pengalaman yang dituju: FileZilla untuk transfer file, editor remote ala VS Code, dan log explorer, di dalam satu workbench DBX.

Plugin ini dibuat baru, bukan fork dari dua plugin referensi. Kode dari referensi diambil sebagian setelah audit.

## 2. Masalah yang diselesaikan

Dua plugin DBX yang ada sekarang tidak memenuhi kebutuhan:

- `dbx-plugin-ssh` punya remote browse, tetapi hanya upload dan download. Tidak ada tampilan side by side local dan remote seperti FileZilla.
- `dbx-logviewer` fungsinya sudah oke, tetapi UI masih berbahasa Cina dan stylenya kurang baik.

Satu plugin baru menggabungkan keduanya, menambah editor remote, dan memperbaiki UI.

## 3. Keputusan yang sudah disepakati

| Keputusan | Pilihan |
| --- | --- |
| Platform target | DBX Desktop dan DBX Web/Docker, keduanya |
| Struktur plugin | Satu plugin, satu workbench, tiga tab: Files, Logs, Editor |
| Bahasa UI | English dan Indonesia, bisa diganti di settings |
| Tema | Token tema native DBX, terang dan gelap |
| Frontend | Svelte 5 + TypeScript + Vite |
| Styling | Tailwind CSS + shadcn-svelte, ikon Lucide |
| Editor kode | CodeMirror 6 |
| Font editor | Google Sans Code sebagai default, bisa diganti di settings |
| Backend | Rust + Tokio, native sidecar |
| SSH/SFTP | russh, reuse implementasi dari referensi setelah audit |
| Transfer | Chunked binary transport, bukan Base64 di JSON-RPC |
| Rilis | File plugin `.dbxp` independen |
| Parser log | Auto-detect. Parser bawaan: pola Log4j, plain text, JSON, XML, timestamp umum. Parser regex custom dari user ikut dalam auto-detect |

## 4. Kebutuhan fungsional

### FR-1 Manajemen koneksi SSH

- FR-1.1 Autentikasi dengan password, private key, dan SSH agent.
- FR-1.2 Satu koneksi SSH dipakai bersama oleh tab Files, Logs, dan Editor. Berpindah tab tidak membuat koneksi ulang.
- FR-1.3 Multi koneksi SSH aktif bersamaan.
- FR-1.4 Koneksi tersimpan sebagai connection profile: nama, host, port, username, metode autentikasi, path remote default, strictHostKeyChecking.
- FR-1.5 Verifikasi known_hosts yang ketat. Koneksi pertama meminta user memverifikasi fingerprint. Koneksi berikutnya menolak koneksi bila key berubah. Tidak ada opsi accept-all host keys.
- FR-1.6 Dukungan ProxyJump mengikuti kemampuan plugin referensi SSH.
- FR-1.7 Lifecycle koneksi mengikuti kontrak DBX: connection/test, connection/connect, connection/disconnect.

### FR-2 Tab Files, file manager dual-pane

Layout empat area: toolbar, browser local di kiri, browser remote di kanan, transfer queue. Konsepnya FileZilla.

- FR-2.1 Drag file local ke panel remote untuk upload. Drag file remote ke panel local untuk download.
- FR-2.2 Double-click folder untuk navigasi. Double-click file untuk membukanya di tab Editor.
- FR-2.3 Context menu: rename, delete, copy path, properties.
- FR-2.4 Multi-select dengan Ctrl dan Shift, untuk file maupun folder.
- FR-2.5 Toolbar: refresh, new folder, upload, download, delete.
- FR-2.6 Transfer queue dengan progress per file, status, dan cancellation.
- FR-2.7 Bookmark direktori remote.
- FR-2.8 Breadcrumb navigation.
- FR-2.9 Path input yang bisa diedit di atas panel local dan panel remote. Mengetik path lalu Enter memindahkan tampilan ke path tersebut, seperti FileZilla.
- FR-2.10 Sorting berdasarkan name, size, modified date.
- FR-2.11 Search atau filter nama file.
- FR-2.12 Operasi file: create directory, rename, delete.
- FR-2.13 Shortcut keyboard: F2 rename, Delete hapus, Ctrl+C copy, Ctrl+V paste atau upload, F5 refresh, Enter open, Backspace naik ke direktori induk.

### FR-3 Tab Editor, editor file remote

- FR-3.1 Editor remote CodeMirror 6 dengan syntax highlighting.
- FR-3.2 Multiple editor tabs.
- FR-3.3 Line numbers dan find/replace.
- FR-3.4 Save dan Save As langsung ke remote.
- FR-3.5 Indikator dirty state per tab.
- FR-3.6 Reload file dari remote.
- FR-3.7 Conflict detection sebelum overwrite. Saat save, plugin membandingkan hash atau metadata file dengan kondisi saat dibuka. Bila file berubah di remote, tampilkan conflict resolution, jangan overwrite diam-diam.
- FR-3.8 Pilihan encoding: UTF-8, UTF-16, Latin-1.
- FR-3.9 Pilihan line ending: LF dan CRLF.
- FR-3.10 Batas ukuran file editor 5 MB, bisa diatur. File lebih besar diarahkan ke Log Viewer atau raw download. Save di atas 1 MiB wajib lewat transfer engine chunked dengan atomic rename, bukan tulis inline, karena jalur inline dibatasi 1 MiB. Konstanta batas editor ditegakkan di lapisan yang melakukan save, bukan dua lapisan berbeda.
- FR-3.11 Font editor default Google Sans Code. Font dan opsi tampilan bisa diganti di settings.

### FR-4 Tab Logs, log explorer

- FR-4.1 Live tail mengikuti pertumbuhan file log, dengan pause dan resume.
- FR-4.2 Full-text search dan pencarian regex.
- FR-4.3 Filter level log: TRACE, DEBUG, INFO, WARN, ERROR, FATAL.
- FR-4.4 Filter rentang timestamp, from dan to.
- FR-4.5 Filter keyword.
- FR-4.6 Multi-condition filter dengan AND dan OR, dibangun lewat custom filter builder. Contoh kondisi: `level = ERROR AND timestamp >= 2026-11-25 14:00 AND message CONTAINS "ORA-"`.
- FR-4.7 Highlight baris yang match.
- FR-4.8 Parser JSON lines menampilkan field terstruktur. Baris yang kebanyakan teks dengan payload JSON di dalamnya tetap terparse, JSON-nya diekstrak menjadi field. Field timestamp, level, dan message dikenali dari nama yang umum, seperti timestamp, time, @timestamp, ts, date, level, severity, lvl, message, dan msg. Field nested diratakan dengan notasi titik agar bisa difilter.
- FR-4.9 Grouping stack trace Java sebagai satu event multiline. (Dicantumkan di daftar fitur target, ditunda ke pasca-MVP sesuai tabel prioritas. Aturan baris lanjutan di FR-4.15 sudah mengelompokkan stack trace sebagai entri, jadi fitur ini tinggal lapisan presentasinya.)
- FR-4.10 Export hasil filter ke file untuk diunduh.
- FR-4.11 Virtualized rendering untuk daftar baris log.
- FR-4.12 Deteksi rotasi log. Tail mendeteksi perubahan inode atau identitas file, membuka ulang file, dan melanjutkan stream. Deteksi tidak boleh hanya mengandalkan ukuran file.
- FR-4.13 Auto-detect parser. Saat file dibuka, reader mengambil sampel baris awal, mencoba parser bawaan berurutan, dan memilih parser dengan rasio keberhasilan parse tertinggi. Bila tidak ada parser yang melewati ambang, file jatuh ke plain text. Parser bisa dipaksa manual per file dari UI, karena auto-detect bisa salah pada file campuran.
- FR-4.14 Baris yang gagal parse tetap tampil sebagai teks mentah, tidak pernah hilang dari tampilan. Log yang tidak konsisten tetap bisa dibaca walau tidak terstruktur.
- FR-4.15 Aturan baris lanjutan. Baris yang tidak berawalan timestamp adalah kelanjutan entri sebelumnya, bukan entri baru. Aturan ini mengelompokkan stack trace, payload XML multiline, dan payload multiline lain ke entri asalnya. Baris lanjutan tidak pernah hilang dan tidak pernah dihitung sebagai entri tersendiri di filter level.
- FR-4.16 Parser XML payload. XML muncul di dalam message, dua bentuk: compact satu baris setelah `request =` atau `response =`, dan pretty-printed multiline. XML diekstrak dari message dan disimpan sebagai payload terstruktur. Log kantor tidak memakai file XML murni, jadi parser XML file penuh tidak masuk lingkup.
- FR-4.17 Custom parser berupa konfigurasi regex dengan named capture group di settings, untuk format yang tidak dikenali parser bawaan. Parser hasil konfigurasi ikut dalam rantai auto-detect di FR-4.13.
- FR-4.18 Tampilan payload terformat. Payload JSON dan XML tampil rapi saat entri dibuka atau di-expand. Bentuk compact satu baris dan bentuk multiline berantakan keduanya diformat ulang dari struktur hasil parse, dengan indentasi konsisten. Formatter tidak peduli payload asalnya sudah rapi atau belum, karena output dibentuk dari struktur, bukan dari teks asli. Stream tetap satu baris per entri, supaya live tail tetap cepat dan tampilan tidak meledak oleh payload besar.

### Format log nyata yang jadi target

Dua sampel dari server kantor mengkalibrasi parser. Angka diukur dari sampel dengan grep dan wc. Sampel mentah tersimpan di `D:\Code\dbx-remote-workspace-refs\log-sample\` (hostlogic.log, sibs-profiler.log), di luar repo karena berisi log produksi; jangan di-commit.

| File | Baris | Entri | Baris lanjutan | Level |
| --- | --- | --- | --- | --- |
| hostlogic.log, 4,3 MB | 35.503 | 7.513 | 27.990, 79 persen | 6.995 ERROR, 486 DEBUG, 32 INFO |
| sibs-profiler.log, 251 KB | 1.109 | 592 | 517, 47 persen | 565 DEBUG, 27 ERROR |

Dua-duanya memakai pola Log4j yang sama, `yyyy-MM-dd HH:mm:ss,SSS LEVEL logger (location) - message`, dan mayoritas isi filenya justru baris lanjutan berupa stack trace dan payload multiline. JSON muncul sebagai payload nested satu baris di dalam message, contohnya `Request Message={"applicationId":...,"custInfo":{"name":...}}`. XML muncul sebagai payload SOAP, compact satu baris dan pretty-printed multiline.

## 5. Kebutuhan non-fungsional

### NFR-1 Platform

Plugin berjalan di DBX Desktop dan DBX Web/Docker. Perbedaan platform ditangani lewat abstraction layer, bukan dua UI terpisah.

Kemampuan per platform:

| Capability | Desktop | Web/Docker |
| --- | --- | --- |
| Remote SFTP | Native sidecar | Native sidecar |
| Remote browse, upload, download | Ya | Ya |
| Local browse | Native filesystem, dengan permission | Browser filesystem |
| Drag local ke remote | Ya | File yang didukung browser |
| Drag remote ke local | Ya | Browser download |
| Editor remote | Ya | Ya |
| Live log streaming | Ya | Ya |
| Local path arbitrer | Ya, terkontrol permission | Tidak ada akses bebas |

Frontend berinteraksi dengan filesystem hanya melalui interface `LocalFileSystem` (list, read, write, createDirectory, delete, rename). Implementasinya dua: `DesktopLocalFileSystem` memakai filesystem API sidecar dengan path validation, `BrowserLocalFileSystem` memakai file picker dan File System Access API bila tersedia, dengan fallback picker atau download.

Batasan yang diketahui: mode Web tidak bisa menjamin pengalaman browse filesystem semulus Desktop. Ini batasan platform, bukan masalah UI. Path input local (FR-2.9) bekerja penuh di Desktop. Di mode Web, mengetik path arbitrer hanya bekerja untuk direktori yang diizinkan browser, misalnya lewat File System Access API atau folder yang dipilih lewat picker.

### NFR-2 Performa

- NFR-2.1 File besar tidak boleh dibaca seluruhnya ke memory. Pembacaan log berbasis offset, incremental.
- NFR-2.2 Transfer file memakai chunked binary transport. Kap protokol sidecar hasil verifikasi audit: frame JSON 8 MiB, frame binary 64 MiB. Transfer besar wajib chunked lewat binary channel. Tulis inline langsung dibatasi 1 MiB per panggilan, baca inline default 256 KiB dengan offset dan flag truncated. Angka kecil ini kebijakan plugin, bukan batas host, dan kebijakan kita dinyatakan di sini.
- NFR-2.3 Nilai default transfer: chunk 256 KiB, 3 transfer konkuren, maksimum 3 retry, interval progress 250 ms, timeout bisa diatur, buffer terbatas. Event progress pertama dan terakhir selalu dikirim walau throttling aktif.
- NFR-2.4 Setiap transfer berjalan async dan bisa dibatalkan, dengan task ID, arah, source, destination, total dan transferred bytes, serta status: queued, running, paused, completed, failed, cancelled.
- NFR-2.5 Upload menulis ke file `.part` lalu atomic rename bila filesystem remote mendukung. Download menulis ke file local temporary lalu rename setelah selesai.
- NFR-2.6 Filter lanjutan untuk file besar diproses di backend. Filter sederhana boleh di frontend.
- NFR-2.7 Sidecar membatasi pemakaian resource, termasuk cache log yang bounded.

### NFR-3 Keamanan

| Area | Requirement |
| --- | --- |
| SSH host key | Verifikasi known_hosts ketat, lihat FR-1.5 |
| Kredensial | Disimpan di DBX Secret Store, bukan JSON konfigurasi biasa |
| Private key | Tidak pernah di-log atau terekspos |
| Remote path | Divalidasi dan dinormalisasi |
| Symlink | Tidak diikuti rekursif secara default |
| Upload | File temporary plus atomic replacement |
| Delete rekursif | Wajib konfirmasi |
| Editor save | Conflict detection, lihat FR-3.7 |
| Log | Redaksi kredensial dan token |
| RPC | Setiap request divalidasi |
| Sidecar | Resource usage dibatasi |
| AI/MCP | Persetujuan eksplisit untuk operasi tulis |

Catatan keamanan dari percakapan: sidecar berjalan dengan privilege user yang menjalankan DBX, jadi sidecar bukan sandbox keamanan untuk filesystem local.

### NFR-4 UI dan UX

- NFR-4.1 UI konsisten dengan tema DBX, memakai tema native tokens, mendukung mode terang dan gelap.
- NFR-4.2 UI mendukung dua bahasa, English dan Indonesia. Bahasa default English, bisa diganti di settings.
- NFR-4.3 Error handling yang jelas di setiap operasi.
- NFR-4.4 Layout responsif.
- NFR-4.5 Workspace state dipulihkan saat plugin dibuka lagi: tab aktif, path local dan remote terakhir, preferensi sorting, preferensi editor dan logs.

## 6. Arsitektur

Lapisan dari atas ke bawah:

1. Plugin UI Svelte 5: Files dual-pane, Logs explorer, Editor CodeMirror 6.
2. Platform abstraction: LocalFilesystem, RemoteFilesystem, Transfer, Editor, LogStream.
3. DBX Plugin Host API, JSON-RPC, binary transport.
4. Rust native sidecar: SSH manager, SFTP engine, log engine, session manager.
5. Remote server: SSH, SFTP, filesystem, file log.

### Model session

Satu koneksi memiliki satu SSH session yang menampung SFTP session, operasi file, log readers, dan transfer tasks. Setiap session menyimpan connection_id, workbench_id, session_id, connection state, operasi aktif, dan last activity. Untuk multi-workbench, session dipakai dengan reference counting agar menutup satu tab tidak memutus session yang masih dipakai tab lain.

### Kontrak RPC

Metode JSON-RPC: ssh/connect, ssh/disconnect, ssh/status, sftp/list, sftp/stat, sftp/mkdir, sftp/rename, sftp/delete, sftp/read, sftp/write, transfer/start, transfer/cancel, transfer/status, logs/open, logs/read, logs/tail/start, logs/tail/stop, logs/search.

Transfer memakai binary channel, bukan Base64 di JSON-RPC. Nama channel: `sftp/upload/<taskId>`, `sftp/download/<taskId>`, dan `logs/tail/<streamId>`. Setiap frame binary diawali offset 8 byte big-endian. Upload push dari UI ke sidecar, download pull per chunk dengan payload binary dari sidecar. Ordering per channel dijamin FIFO oleh SDK. RPC finish transfer tidak menahan koneksi sampai selesai, karena bridge deadline mematikan RPC panjang. Pola yang benar dari referensi: finish langsung balik, completion lewat event plus watchdog polling status. Payload log tail mengalir lewat binary channel, event JSON hanya untuk kontrol seperti rotasi dan EOF, supaya entri berpayload besar tidak mendekati cap frame JSON 8 MiB. Log reader memakai request offset dengan respons berisi data, nextOffset, fileSize, dan truncated.

Integrasi DBX: manifest.json untuk identity, permissions, entrypoints, dan workbench contribution. `window.dbxPlugin` untuk komunikasi UI ke host, `invoke()` untuk RPC ke sidecar, `sendBinary()` dan `onBinary()` untuk binary transfer, `host.storage` untuk preferensi UI, `DBX_PLUGIN_DATA_DIR` untuk data backend. SDK sidecar `dbx-plugin-sdk` tidak ada di crates.io, jadi di-vendor dari referensi dan di-pin lewat `[patch.crates-io]`. Crate tersebut berlisensi Apache-2.0 tanpa file LICENSE di repo asalnya, jadi teks lisensinya kita yang sertakan.

### Struktur backend Rust

Modul: rpc (handlers, requests, events), ssh (manager, connection, authentication, known_hosts, proxy), sftp (client, browser, operations, transfer, metadata), logs (reader, tail, parser, filter, query), sessions (manager, lifecycle), security (credentials, path_validation, redaction).

### Struktur frontend Svelte

Folder: components (connection, file-browser, editor, log-viewer, transfer-queue), features (files, editor, logs), services (rpc, connection, filesystem, transfer, events), adapters (local desktop dan browser, remote sftp), stores (connections, workspace, editor, transfers), lib (types, utils).

### Penyimpanan data

| Data | Penyimpanan |
| --- | --- |
| Konfigurasi koneksi | DBX connection config |
| Password dan passphrase | DBX Secret Store |
| Known hosts | Persistent backend data |
| Workspace preferences | DBX Host Storage |
| Recent files | DBX Host Storage |
| Transfer aktif | Runtime memory |
| Cache log | Backend cache, bounded |
| Buffer editor belum disimpan | UI memory atau recovery storage |

Log content remote tidak disimpan permanen secara default.

## 7. Reuse dari repositori referensi

| Sumber | Lisensi | Yang diambil |
| --- | --- | --- |
| jinpy666/dbx-plugin-ssh | MIT | SSH connection, authentication, operasi SFTP, transfer engine |
| yxlongery/dbx-logviewer | Apache-2.0 | Log reader, filtering, pagination, live tail, chunked download |

Syarat reuse per komponen, hasil audit: kode MIT dari jinpy666/dbx-plugin-ssh membawa teks MIT dengan Copyright (c) 2026 jinpy.he ke tempat kode itu hidup. Crate `dbx-plugin-sdk` yang di-vendor berlisensi Apache-2.0 dan tidak punya file LICENSE di repo asal, jadi teks Apache-2.0 lengkap kita sertakan saat vendor. Setiap modul yang diekstrak dari dbx-logviewer tetap Apache-2.0, teks lisensinya dipertahankan dan perubahan dinyatakan di file yang dimodifikasi. Tidak ada file NOTICE di kedua repo. Tidak ada copyright header per file di kedua repo, jadi penanda asal pada file hasil copy adalah tambahan kita. Jangan menyalin direktori vendor pihak ketiga mana pun. Matriks reuse final per komponen ada di AUDIT.md.

## 8. Lingkup MVP

Masuk rilis pertama: SSH password dan private key, known hosts, dual-pane browser, drag-and-drop, transfer queue, remote editor, basic log search, regex filter, live tail, JSON parsing, parser XML payload, auto-detect parser, pengelompokan baris lanjutan, custom parser regex.

Ditunda ke pasca-MVP: stack trace grouping, multi-server comparison, visualisasi log atau chart, SFTP sync/diff, integrasi MCP.

## 9. Milestone

| Milestone | Isi | Deliverable |
| --- | --- | --- |
| M1 Foundation | Vendor SDK sidecar dan host-bridge helpers, setup plugin Svelte dan Rust, manifest dan workbench registration, integrasi RPC, SSH connection manager, authentication dan known_hosts, UI koneksi dasar | Bisa connect ke SSH server |
| M2 SFTP File Manager | Abstraction filesystem local dan remote, dual-pane browser, drag-and-drop, upload dan download queue, progress dan cancellation, operasi file | Pengalaman FileZilla yang berfungsi |
| M3 Remote Editor | CodeMirror 6, multiple tabs, syntax highlighting, save dan reload, conflict detection, encoding | Edit file konfigurasi dan source remote |
| M4 Log Viewer | Incremental reader, live tail, search dan regex, filter lanjutan, JSON parser, stack trace grouping, virtualized rendering | Log explorer MVP siap produksi |
| M5 Cross-platform dan hardening | Integrasi Desktop dan Web/Docker, review permission, test performa, security testing, packaging | Plugin DBX yang bisa diinstall |

Estimasi dari percakapan: sekitar 7 sprint, satu developer full-time, tanpa perubahan besar pada DBX host API. Ini estimasi perencanaan, bukan komitmen.

Technical spike sudah dijalankan. Kedua repositori di-clone, diaudit dua explorer paralel, disintesis satu explainer, hasilnya AUDIT.md berisi matriks reuse final dan integration plan. Spike membuktikan backend SFTP dan log viewer bisa digabung asalkan satu engine SSH saja dan modul logviewer diambil dari file yang bebas russh.

## 10. Kriteria penerimaan

Skenario minimum dari percakapan, diuji di Desktop dan Web/Docker dengan Docker test environment berisi OpenSSH server:

1. Connect dengan password.
2. Connect dengan private key.
3. Reject host key yang tidak dikenal atau berubah.
4. Browse direktori remote.
5. Upload file dengan drag-and-drop.
6. Download file.
7. Transfer file besar.
8. Cancel transfer.
9. Rename dan delete.
10. Edit dan save file remote.
11. Deteksi conflict file remote.
12. Baca log besar.
13. Live tail.
14. Filter regex.
15. Parsing log JSON.
16. Tangani log rotation.
17. Ganti tema terang dan gelap.
18. Restore workspace state.
19. Berjalan di Desktop.
20. Berjalan di Web/Docker.
21. Ganti bahasa UI antara English dan Indonesia.
22. Ganti font editor di settings, lalu pilihan tersimpan setelah restart.
23. Auto-detect memilih parser pola Log4j untuk hostlogic.log dan sibs-profiler.log, dan baris lanjutan terhitung ke entri sebelumnya.
24. Baris yang gagal parse tetap tampil sebagai teks mentah.
25. Custom parser regex dari settings memetakan timestamp, level, dan message pada log dengan format sendiri.
26. XML dan JSON payload di message terbuka sebagai blok terformat dengan indentasi konsisten, untuk bentuk satu baris maupun multiline berantakan.

Lapisan test: unit test Rust (parser, auto-detect, filter, path validation), integration test Rust (SSH/SFTP), test RPC (request/response, cancellation), unit test frontend (file browser, filter, editor state), E2E (upload, download, edit, log tail), test platform, test security (host key, symlink, path traversal).

## 11. Item terbuka

- Konfigurasi permission local browse Desktop: path mana yang boleh diakses dan bagaimana user memberi izin. Percakapan menyebut "permission-controlled" tanpa detail. Path input local di FR-2.9 memperbesar kebutuhan ini, terutama di mode Web.
- Konfirmasi Sidecar Protocol v1 sebagian terjawab oleh audit: SDK vendored di repo SSH plus `docs/PROTOCOL.zh-CN.md` adalah implementasi kerja protokol v1, framed transport, dan secret-bound connection fields. Sisa aksinya diff SDK vendored terhadap salinan DBX CLI terbaru, bukan mencari dokumentasi dari nol.
