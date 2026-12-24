import { describe, it, expect } from "vitest";
import { registrySql, useStorageReset } from "../testing/index.js";
import { getChannelName, saveChannelNames } from "./channels.js";

useStorageReset();

describe("the channels' names", () => {
  it("are saved as a list and read by id", async () => {
    await saveChannelNames([
      { channelId: "C1", name: "general" },
      { channelId: "C2", name: "random" }
    ]);
    expect(await getChannelName("C1")).toBe("general");
    expect(await getChannelName("C2")).toBe("random");
  });

  it("are null for a channel that has none, or is not listed yet", async () => {
    expect(await getChannelName("D1")).toBeNull();
  });

  it("follow a rename, and keep a channel the list leaves out", async () => {
    await saveChannelNames([
      { channelId: "C1", name: "general" },
      { channelId: "C2", name: "random" }
    ]);
    await saveChannelNames([{ channelId: "C1", name: "everyone" }]);
    expect(await getChannelName("C1")).toBe("everyone");
    expect(await getChannelName("C2")).toBe("random");
  });

  it("can be shared by two channels, since a name identifies neither", async () => {
    await saveChannelNames([
      { channelId: "C_OLD", name: "general" },
      { channelId: "C_NEW", name: "general" }
    ]);
    expect(await getChannelName("C_OLD")).toBe("general");
    expect(await getChannelName("C_NEW")).toBe("general");
  });

  it("are not written again when they have not changed", async () => {
    const updatedAt = async () =>
      Object.fromEntries(
        (
          await registrySql<{ channel_id: string; updated_at: number }>(
            "SELECT channel_id, updated_at FROM da_channels"
          )
        ).map((row) => [row.channel_id, row.updated_at])
      );
    await saveChannelNames([
      { channelId: "C1", name: "general" },
      { channelId: "C2", name: "random" }
    ]);
    await registrySql("UPDATE da_channels SET updated_at = 1");

    await saveChannelNames([
      { channelId: "C1", name: "general" },
      { channelId: "C2", name: "renamed" }
    ]);
    const after = await updatedAt();
    expect(after.C1).toBe(1);
    expect(after.C2).toBeGreaterThan(1);
  });

  it("take an empty list as nothing to save", async () => {
    await expect(saveChannelNames([])).resolves.toBeUndefined();
  });
});
