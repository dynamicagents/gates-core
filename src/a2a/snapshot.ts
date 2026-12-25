import {
  StreamResponse,
  type Artifact,
  type Message,
  type TaskState
} from "@a2a-js/sdk";
import { partsText } from "./parts.js";

/**
 * The gate's normalized view of "where a task stands right now".
 *
 * In A2A v1.0 a push notification carries a {@link StreamResponse} — the same
 * envelope the streaming transports use — rather than the full `Task` snapshot
 * v0.3 delivered. That envelope has four shapes: a whole `Task`, a
 * `TaskStatusUpdateEvent` delta, a `TaskArtifactUpdateEvent` delta, or a
 * stand-alone `Message`. The first two are the only ones that advance a task's
 * lifecycle, and both carry everything the Slack delivery boundary needs, so
 * they are flattened into the shape below and every downstream consumer works
 * off it instead of branching on the envelope.
 *
 * Artifact updates and stand-alone messages produce no snapshot: the gate
 * delivers replies from the status message, and a message with no task
 * association can't be correlated to a pending task row.
 */
export interface TaskSnapshot {
  taskId: string;
  contextId: string;
  state: TaskState;
  /** The agent's message for this state, when it published one. */
  statusMessage?: Message;
  /** Only populated by whole-`Task` payloads; deltas carry no artifacts. */
  artifacts: Artifact[];
}

/**
 * Flatten a push-notification / stream envelope into a {@link TaskSnapshot},
 * or `null` when it carries no task lifecycle state (artifact deltas,
 * stand-alone messages, or a task payload with no status).
 */
export function snapshotOf(response: StreamResponse): TaskSnapshot | null {
  const payload = response.payload;
  if (!payload) return null;

  switch (payload.$case) {
    case "task": {
      const task = payload.value;
      if (!task.status) return null;
      return {
        taskId: task.id,
        contextId: task.contextId,
        state: task.status.state,
        statusMessage: task.status.message,
        artifacts: task.artifacts ?? []
      };
    }
    case "statusUpdate": {
      const update = payload.value;
      if (!update.status) return null;
      return {
        taskId: update.taskId,
        contextId: update.contextId,
        state: update.status.state,
        statusMessage: update.status.message,
        artifacts: []
      };
    }
    default:
      return null;
  }
}

/**
 * Read an untrusted push body into a {@link TaskSnapshot}. v1.0 senders write it
 * as the protobuf-JSON of a {@link StreamResponse}, so it goes through the
 * generated decoder rather than a cast. Null when it is not one, or carries no
 * task state.
 */
export function readSnapshot(body: unknown): TaskSnapshot | null {
  try {
    return snapshotOf(StreamResponse.fromJSON(body));
  } catch {
    return null;
  }
}

/**
 * The agent's reply text for a snapshot: the status message if it carries any,
 * else the first artifact with text. Returns "" if nothing textual was produced.
 */
export function snapshotText(snapshot: TaskSnapshot): string {
  const statusText = partsText(snapshot.statusMessage?.parts);
  if (statusText) return statusText;

  for (const artifact of snapshot.artifacts) {
    const text = partsText(artifact.parts);
    if (text) return text;
  }
  return "";
}
