export type Locale = "en" | "id";

const catalogs = {
  en: {
    "app.title": "DBX Remote Workspace",
    "app.subtitle": "SSH/SFTP connection",
    "form.name": "Connection name",
    "form.host": "SSH host",
    "form.port": "Port",
    "form.username": "Username",
    "form.auth": "Authentication",
    "form.auth.password": "Password",
    "form.auth.key": "Private key",
    "form.password": "Password",
    "form.keyContent": "Private key content",
    "form.passphrase": "Key passphrase (optional)",
    "form.remotePath": "Default remote path",
    "form.connect": "Connect",
    "form.disconnect": "Disconnect",
    "form.required": "Host and username are required.",
    "status.label": "Status",
    "status.connecting": "Connecting…",
    "status.connected": "Connected",
    "status.failed": "Failed",
    "status.closed": "Closed",
    "error.bridge": "Plugin bridge unavailable.",
    "error.connect": "Connection failed",
  },
  id: {
    "app.title": "DBX Remote Workspace",
    "app.subtitle": "Koneksi SSH/SFTP",
    "form.name": "Nama koneksi",
    "form.host": "Host SSH",
    "form.port": "Port",
    "form.username": "Nama pengguna",
    "form.auth": "Autentikasi",
    "form.auth.password": "Kata sandi",
    "form.auth.key": "Kunci privat",
    "form.password": "Kata sandi",
    "form.keyContent": "Isi kunci privat",
    "form.passphrase": "Frasa sandi kunci (opsional)",
    "form.remotePath": "Path remote bawaan",
    "form.connect": "Hubungkan",
    "form.disconnect": "Putuskan",
    "form.required": "Host dan nama pengguna wajib diisi.",
    "status.label": "Status",
    "status.connecting": "Menghubungkan…",
    "status.connected": "Terhubung",
    "status.failed": "Gagal",
    "status.closed": "Terputus",
    "error.bridge": "Jembatan plugin tidak tersedia.",
    "error.connect": "Koneksi gagal",
  },
} as const;

export type MessageKey = keyof typeof catalogs.en;

// Full settings integration comes in a later milestone; for now the locale
// is picked from ?lang= and defaults to English (NFR-4.2).
export function currentLocale(): Locale {
  const param = new URLSearchParams(location.search).get("lang");
  return param === "id" ? "id" : "en";
}

export function t(key: MessageKey, locale: Locale = currentLocale()): string {
  return catalogs[locale][key];
}
