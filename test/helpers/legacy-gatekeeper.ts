import { beforeEach } from "vitest";
import {
  dispatchToAgent as dispatch,
  type DispatchAgentRef,
  type DispatchMetadata,
  type DispatchResult
} from "../../src/dispatch/dispatch.js";
import { recordVerifiedOrigin } from "../../src/storage/configs.js";
import { installTestChannel } from "../../src/testing/index.js";

/**
 * The Slack gatekeeper's names for the paths that put values on the wire,
 * mapped onto core, for `test/wire-literals.spec.ts`. That spec is new with
 * core, but its expected values are the ones the Slack gatekeeper sent before
 * the split, byte for byte: the wire must not move when the code does. Writing
 * the spec in the old names keeps it readable against what it pins. Nothing
 * else should import it.
 *
 * Every mapping is one-to-one: the Slack thread ts is the conversation's
 * `threadKey`, the message ts its `messageId`, the Slack user id the caller's
 * `id`. A mapping that changed a value would change what the literals see, so
 * it would fail them, not hide a break.
 */

export {
  buildDispatchId,
  resumeAgentTask,
  timeoutAgentTask
} from "../../src/dispatch/dispatch.js";
export { setAllowedRemoteAgentDomains } from "../../src/storage/configs.js";

/** The gatekeeper pins its origin through the authenticated-request path now. */
export const setPublicUrl = recordVerifiedOrigin;

/** The dispatch payload as the Slack gatekeeper spelled it. */
export interface LegacyDispatchPayload {
  eventId: string;
  text: string;
  channelId: string;
  channelName: string | null;
  threadTs: string;
  messageTs: string;
  user: {
    slackUserId: string;
    displayName: string | null;
    isPrimaryOwner?: boolean;
    isOrgAdmin?: boolean;
  };
  metadata: DispatchMetadata;
}

export function dispatchToAgent(
  agent: DispatchAgentRef,
  p: LegacyDispatchPayload
): Promise<DispatchResult> {
  return dispatch(agent, {
    eventId: p.eventId,
    text: p.text,
    ref: {
      channelId: p.channelId,
      threadKey: p.threadTs,
      messageId: p.messageTs
    },
    channelName: p.channelName,
    caller: { id: p.user.slackUserId, displayName: p.user.displayName },
    metadata: p.metadata
  });
}

/**
 * Stands in for the Slack gatekeeper's ReactionWorkflow binding, which the
 * spec stubs so a park or wake does not reach a real instance. Core nudges the
 * channel instead (`taskLedgerChanged`), so nothing ever calls this.
 */
export const env = {
  REACTION_WORKFLOW: {
    async get(_id: string): Promise<WorkflowInstance> {
      throw new Error("core never signals a ReactionWorkflow");
    }
  }
};

// Every core path needs an installed channel; the spec predates there being one.
beforeEach(() => {
  installTestChannel();
});
