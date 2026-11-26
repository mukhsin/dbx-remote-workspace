import { describe, expect, it } from "vitest";
import {
  LOCAL_ROOTS,
  isWindowsPath,
  joinLocalPath,
  localParentPath,
  localPathUpTo,
  localSegments,
  normalizeLocalPath,
} from "./localPath";

describe("isWindowsPath", () => {
  it("detects drive letters and UNC shapes", () => {
    expect(isWindowsPath("D:\\Code\\dbx")).toBe(true);
    expect(isWindowsPath("C:/Users/me")).toBe(true);
    expect(isWindowsPath("c:\\")).toBe(true);
    expect(isWindowsPath("\\\\server\\share")).toBe(true);
    expect(isWindowsPath("/Users/me")).toBe(false);
    expect(isWindowsPath("/")).toBe(false);
  });
});

describe("normalizeLocalPath", () => {
  it("keeps OS-native windows shapes and uppercases the drive", () => {
    expect(normalizeLocalPath("d:\\code\\dbx")).toBe("D:\\code\\dbx");
    expect(normalizeLocalPath("D:/Code/dbx")).toBe("D:\\Code\\dbx");
    expect(normalizeLocalPath("D:\\a\\\\b\\")).toBe("D:\\a\\b");
    expect(normalizeLocalPath("d:")).toBe("D:\\");
  });

  it("keeps posix shapes posix", () => {
    expect(normalizeLocalPath("/Users/me")).toBe("/Users/me");
    expect(normalizeLocalPath("/a//b/")).toBe("/a/b");
    expect(normalizeLocalPath("/")).toBe("/");
  });

  it("maps empty input to the roots view and keeps UNC leads", () => {
    expect(normalizeLocalPath("")).toBe(LOCAL_ROOTS);
    expect(normalizeLocalPath("   ")).toBe(LOCAL_ROOTS);
    expect(normalizeLocalPath("\\\\server\\share\\")).toBe("\\\\server\\share");
  });
});

describe("localSegments", () => {
  it("splits both separators and keeps the drive as a segment", () => {
    expect(localSegments("D:\\Code\\dbx")).toEqual(["D:", "Code", "dbx"]);
    expect(localSegments("C:\\")).toEqual(["C:"]);
    expect(localSegments("/Users/me")).toEqual(["Users", "me"]);
    expect(localSegments("/")).toEqual([]);
  });
});

describe("localPathUpTo", () => {
  it("count 0 is the root itself", () => {
    expect(localPathUpTo("D:\\Code\\dbx", 0)).toBe("D:\\");
    expect(localPathUpTo("/Users/me", 0)).toBe("/");
  });

  it("keeps the first n segments after the root", () => {
    expect(localPathUpTo("D:\\Code\\dbx\\dist", 1)).toBe("D:\\Code");
    expect(localPathUpTo("D:\\Code\\dbx\\dist", 2)).toBe("D:\\Code\\dbx");
    expect(localPathUpTo("/Users/me/docs", 1)).toBe("/Users");
  });
});

describe("localParentPath", () => {
  it("climbs in the same shape and lands on roots past a drive root", () => {
    expect(localParentPath("D:\\Code\\dbx")).toBe("D:\\Code");
    expect(localParentPath("D:\\Code")).toBe("D:\\");
    expect(localParentPath("D:\\")).toBe(LOCAL_ROOTS);
    expect(localParentPath("/Users/me")).toBe("/Users");
    expect(localParentPath("/Users")).toBe("/");
    expect(localParentPath("/")).toBe(LOCAL_ROOTS);
  });
});

describe("joinLocalPath", () => {
  it("joins in the directory's own shape", () => {
    expect(joinLocalPath("D:\\Code", "dbx")).toBe("D:\\Code\\dbx");
    expect(joinLocalPath("D:\\", "notes.txt")).toBe("D:\\notes.txt");
    expect(joinLocalPath("/", "notes.txt")).toBe("/notes.txt");
    expect(joinLocalPath("/Users/me", "file.txt")).toBe("/Users/me/file.txt");
    expect(joinLocalPath("\\\\server\\share", "doc.txt")).toBe("\\\\server\\share\\doc.txt");
  });
});
