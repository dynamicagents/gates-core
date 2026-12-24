import { registry } from "./stub.js";
import { applySteps, camelSqlOf, type Sql, type TableStep } from "./tables.js";

/**
 * The names of the channels people talk in, keyed by the channel's id. A channel
 * is what a gate controls, so core keeps this for every gate; only the adapter
 * package can list the names, so it is what saves them.
 *
 * A name is a label and never an identity: it is what the `<turn>` wrapper shows
 * an agent, and nothing finds a channel by one. A channel that has no name, or
 * that has not been listed yet, has no row, and whoever shows it falls back to
 * its id.
 */
const STEPS: readonly TableStep[] = [
  (sql) => {
    sql`CREATE TABLE da_channels (
      channel_id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`;
  }
];

export interface ChannelName {
  channelId: string;
  /** As people write it, without a marker such as `#`. */
  name: string;
}

/** The channel table, inside the registry. */
export class Channels {
  readonly #sql: Sql;

  constructor(storage: DurableObjectStorage) {
    applySteps(storage, "da_channels", STEPS);
    this.#sql = camelSqlOf(storage);
  }

  /** A name that has not changed is not written again. */
  save(channels: readonly ChannelName[]): void {
    for (const { channelId, name } of channels) {
      this.#sql`
        INSERT INTO da_channels (channel_id, name) VALUES (${channelId}, ${name})
        ON CONFLICT (channel_id) DO UPDATE SET
          name = excluded.name,
          updated_at = unixepoch()
        WHERE name <> excluded.name`;
    }
  }

  name(channelId: string): string | null {
    const [row] = this.#sql<{ name: string }>`
      SELECT name FROM da_channels WHERE channel_id = ${channelId}`;
    return row?.name ?? null;
  }
}

/**
 * Save the names of these channels, following a rename. Idempotent, so an adapter
 * package can pass everything it lists on every pass; it passes the whole list
 * in one call, because the registry that answers it also serves every message.
 *
 * A channel left out keeps the name it had: an old message from one can still
 * reach an agent.
 */
export async function saveChannelNames(
  channels: readonly ChannelName[]
): Promise<void> {
  if (channels.length === 0) return;
  await registry().saveChannelNames([...channels]);
}

/** The channel's name, or `null` for one that has none or is not listed yet. */
export async function getChannelName(
  channelId: string
): Promise<string | null> {
  return registry().getChannelName(channelId);
}
