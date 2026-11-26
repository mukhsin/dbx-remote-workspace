import { afterEach, describe, expect, it } from "vitest";
import { createMockLocalFs } from "./mockLocalFs";

function setSearch(search: string | undefined): void {
  const holder = globalThis as { location?: unknown };
  if (search === undefined) delete holder.location;
  else holder.location = { search };
}

afterEach(() => setSearch(undefined));

describe("createMockLocalFs capabilities", () => {
  it("desktop flavor reports the local sink", async () => {
    setSearch("?mock=1");
    const mock = createMockLocalFs();
    await expect(mock.invoke("local/capabilities")).resolves.toEqual({
      canSaveLocal: true,
      downloadsDir: mock.HOME,
    });
  });

  it("the web flag flips capabilities so the resolver picks the browser lane", async () => {
    setSearch("?mock=web");
    const mock = createMockLocalFs();
    await expect(mock.invoke("local/capabilities")).resolves.toEqual({
      canSaveLocal: false,
      downloadsDir: "",
    });
  });

  it("every other local/* behavior is unchanged in web mode", async () => {
    setSearch("?mock=web");
    const mock = createMockLocalFs();
    await expect(mock.invoke("local/home")).resolves.toEqual({ path: mock.HOME });
    await mock.invoke("local/mkdir", { path: `${mock.HOME}/made-in-web` });
    const listed = (await mock.invoke("local/list", { path: mock.HOME })) as {
      entries: { name: string }[];
    };
    expect(listed.entries.map((entry) => entry.name)).toContain("made-in-web");
  });
});
