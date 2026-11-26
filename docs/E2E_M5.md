# E2E M5, rencana eksekusi

Tujuan: menutup acceptance 17–22 (tema, restore workspace, Desktop, Web/Docker, bahasa, font) plus security testing dan packaging, sesuai deliverable M5: "Plugin DBX yang bisa diinstall".

Dokumen ini mandiri. Membaca `docs/REQUIREMENTS.md` section 5 (NFR), 10, `docs/PLAN_M5.md` (keputusan), `docs/E2E_M1.md` (prosedur container), dan file ini cukup.

## Dua jalur

1. **Otomatis (sidecar + shell, tanpa user)** — S28, S29, S33. Berjalan di mesin ini.
2. **Runbook in-host (butuh user + DBX terpasang)** — S30, S31, S32. User menjalankan langkahnya; saya mencatat bukti/temuan per langkah.

## Lingkungan

- Container SSH test: prosedur `docs/E2E_M1.md` (loopback 2222, kredensial temp).
- Untuk S31 (Web/Docker): butuh environment DBX Web/Docker yang disiapkan user — Docker tidak tersedia di mesin ini (podman ada, tapi image DBX host sendiri yang menentukan). Dicatat sebagai prasyarat user, bukan bagian otomatis.
- Fixture: file acak 100 MB untuk perf; log sampel untuk smoke UI.

## Skenario otomatis

| ID | Cakupan | Setup | Aksi | Expected |
| --- | --- | --- | --- | --- |
| S28 | Security suite (NFR-3) | container hidup, kredensial uji | satu driver run menjalankan: (a) host key berubah → tolak tanpa prompt; (b) `sftp/list|delete|rename` pada symlink dir/file → symlink tidak diikuti; (c) traversal `..` dan backslash di `sftp/*` dan `logs/*` → ditolak/dinormalisasi; (d) snapshot stderr/log sidecar di-grep terhadap password/passphrase/key → nol kebocoran; (e) frame JSON >8 MiB → ditolak bersih (bukan crash); (f) password salah → state `failed` (regresi M1) | seluruh sub-cek hijau dengan bukti log; hasil suite dicatat `e2e/evidence/m5-security.log` |
| S29 | Packaging | tree bersih, UI build hijau | `dbx-plugin package .` → verifikasi struktur `.dbxp` (ui/, bin/, manifest.json, checksums.json) + recompute sha256 cocok + registry check 3-sumber (dispatch ↔ mock ↔ invoke literals) + audit origin/license script | `.dbxp` valid; semua script hijau; ukuran artifact tercatat |
| S33 | Perf (NFR-2) | fixture 100 MB; hostlogic.log | transfer 100 MB dua arah via driver; open log 4.3 MB sampai halaman pertama | selesai tanpa error; angka waktu + memori sidecar (proses OS) dicatat di `e2e/evidence/perf-m5.log` tanpa gate arbitrer |

## Runbook in-host (user-driven)

| ID | Acceptance | Langkah user | Expected |
| --- | --- | --- | --- |
| S30 | 19 Desktop | install `.dbxp` di DBX Desktop (double-click / installer DBX) → buka plugin → connect ke container test (password dan key) → browse `/tmp/e2e-m5` → upload drag-and-drop dari Explorer → download via toolbar → edit+save file kecil | plugin terdaftar dan workbench tampil; seluruh alur berjalan; setiap langkah dicatat (screenshot/teks) — acceptance 4,5,6,10 terverifikasi di host asli |
| S31 | 20 Web/Docker | environment DBX Web/Docker user; buka plugin dari browser → connect → browse → download (bridge fallback) → upload (picker, file yang didukung browser) | alur inti jalan di Web; batasan platform terdokumentasi terjadi seperti dirancang (local browse terbatas picker, download via fileTransfer/Blob); kegagalan di luar batasan terdokumentasi = temuan |
| S32 | 17/18/21/22 UI | ganti tema terang↔gelap; ubah bahasa EN↔ID; ganti font editor di settings; restart DBX | tema ikut token host; bahasa berubah penuh dua arah; pilihan font tersimpan setelah restart; workspace state (tab aktif, path terakhir, sorting) dipulihkan (FR/NFR-4.5) |

Setiap langkah runbook: satu hasil tercatat (jalan / gagal + bukti), bukan klaim lulus.

## Kriteria selesai M5 (milestone)

- S28, S29, S33 hijau dengan bukti di `e2e/evidence/`.
- Runbook S30–S32 selesai dijalankan user; setiap langkah punya catatan hasil; temuan didokumentasikan (bukan dipaksakan hijau).
- Acceptance 1–22 kini tertutup penuh: 1–3 (M1), 4–9 (M2), 10–11 (M3), 12–16 + 23–26 (M4), 17–22 (M5 runbook) — ditambah verifikasi in-host atas 4–6/10 dari S29.
- `cargo test` + `typecheck` + build hijau; CI workflow hijau; `.dbxp` siap install; docs konsisten.
- Cleanup: container, temp dir, fixture besar dihapus.

## Konvensi sesi

Kerja di `D:\Code\dbx-remote-workspace`; referensi `dbx-remote-workspace-refs`; poteto-mode; worker `pi / zai/glm-5.3-flash`.
