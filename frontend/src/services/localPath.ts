/**
 * OS-native local path handling for the local pane. The remote pane speaks
 * POSIX only, but the local lane (backend local/mod.rs, hostLocalFs) hands
 * out desktop paths — "C:\Users\me" on Windows, "/Users/me" elsewhere — so
 * the pane must join, split and climb them in the OS's own shape. Without
 * this, the POSIX helpers force a leading slash onto "D:\Code" and every
 * drive outside the home directory becomes unreachable.
 *
 * Pure functions; unit-tested in localPath.test.ts.
 */

/** The pane path that renders the drive/root listing (the "This PC" view).
 * Empty on purpose: the path input stays clean while it shows the roots. */
export const LOCAL_ROOTS = "";

/** True when the path is Windows-shaped: drive letter or backslash present. */
export function isWindowsPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

/** Path segments without the root: "D:\Code\dbx" -> ["D:", "Code", "dbx"],
 * "/Users/me" -> ["Users", "me"]. A drive root's only segment is the drive. */
export function localSegments(path: string): string[] {
  return path.split(/[\\/]+/).filter((segment) => segment !== "");
}

/** The drive root of a windows-shaped path ("D:\Code" -> "D:\") — the
 * first segment uppercased with exactly one colon-backslash pair. */
function driveRootOf(segments: string[]): string {
  const drive = (segments[0] ?? "").replace(/:$/, "").toUpperCase();
  return `${drive}:\\`;
}

/**
 * Trim, collapse duplicate separators, and normalize separators to the
 * path's own OS shape (a Windows path typed with "/" renders with "\") so
 * the pane always shows what the OS would. The drive letter uppercases and
 * a lone drive letter gains its backslash ("d:" -> "D:\"). Empty input is
 * the roots view.
 */
export function normalizeLocalPath(raw: string): string {
  const value = (raw ?? "").trim();
  if (value === "") return LOCAL_ROOTS;
  // Lenient windows detection: a bare "d:" is a drive root in the making.
  const windows = /^[A-Za-z]:/.test(value) || value.startsWith("\\");
  const unc = windows && value.startsWith("\\\\");
  const separator = windows ? "\\" : "/";
  let out = (unc ? "\\\\" : "") + value.slice(unc ? 2 : 0).replace(/[\\/]/g, separator).replace(/[\\/]{2,}/g, separator);
  out = out.replace(/[\\/]+$/, "");
  if (out === "") return separator;
  if (windows) {
    if (/^[A-Za-z]:$/.test(out)) return `${out.toUpperCase()}\\`;
    if (/^[A-Za-z]:/.test(out)) out = out[0].toUpperCase() + out.slice(1);
  }
  return out;
}

/** Absolute path that keeps the first `count` segments after the root.
 * count 0 is the root itself ("D:\" or "/"). */
export function localPathUpTo(path: string, count: number): string {
  const segments = localSegments(path);
  if (segments.length === 0) return isWindowsPath(path) ? LOCAL_ROOTS : "/";
  if (isWindowsPath(path)) {
    if (count <= 0) return driveRootOf(segments);
    const kept = segments.slice(1, 1 + count);
    if (kept.length === 0) return driveRootOf(segments);
    return `${driveRootOf(segments)}${kept.join("\\")}`;
  }
  if (count <= 0) return "/";
  return `/${segments.slice(0, count).join("/")}`;
}

/** Parent path in the same OS shape. Climbing past a drive root (or the
 * POSIX root) lands on the roots view, so D:\ stays reachable from home;
 * a posix parent of a top-level directory stays on "/". */
export function localParentPath(path: string): string {
  const segments = localSegments(path);
  if (!isWindowsPath(path)) {
    if (segments.length === 0) return LOCAL_ROOTS;
    return localPathUpTo(path, segments.length - 1);
  }
  if (segments.length <= 1) return LOCAL_ROOTS;
  return localPathUpTo(path, segments.length - 2);
}

/** Directory + entry name -> child path in the directory's OS shape. */
export function joinLocalPath(dir: string, name: string): string {
  const windows = isWindowsPath(dir);
  const separator = windows ? "\\" : "/";
  const clean = name.replace(/^[\\/]+/, "");
  const trimmed = dir.replace(/[\\/]+$/, "");
  if (trimmed === "") return `${separator}${clean}`;
  if (windows && /^[A-Za-z]:$/.test(trimmed)) return `${driveRootOf([trimmed])}${clean}`;
  return `${trimmed}${separator}${clean}`;
}
