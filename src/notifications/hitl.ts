import type { HitlOption, HitlQuestion } from "@dynamicagents/g2a-protocol";
import { sanitizeAgentReply } from "../a2a/client.js";
import type { TaskSnapshot } from "../a2a/snapshot.js";
import { markHitlPromptResolved } from "../hitl/lifecycle.js";
import type { HitlRequest } from "../hitl/protocol.js";
import {
  getAgentTaskByToken,
  isTerminalTaskStatus,
  type AgentTaskRow
} from "../storage/agent-tasks.js";
import { agentRenderIdentity, type AgentRow } from "../storage/agents.js";
import {
  cancelHitlForm,
  claimHitlPromptDelivery,
  createHitlForm,
  getHitlForm,
  releaseHitlPromptDelivery,
  setHitlFormPromptMessageId
} from "../storage/hitl-forms.js";
import { adapter, gateOptions } from "../worker/install.js";

/**
 * How long a delivery's claim on asking the adapter holds before another may
 * take it over. Longer than asking takes, and short enough that an agent still
 * retrying its push finds a dead delivery's claim lapsed.
 */
const PROMPT_CLAIM_LEASE_SECONDS = 60;

/** `text`, sanitized, when there is any: every string an agent wrote is untrusted. */
function sanitized(text: string | undefined): string | undefined {
  return text === undefined ? undefined : sanitizeAgentReply(text);
}

function sanitizeOption(option: HitlOption): HitlOption {
  return {
    ...option,
    label: sanitizeAgentReply(option.label),
    ...(option.description
      ? { description: sanitized(option.description) }
      : {}),
    ...(option.example ? { example: sanitized(option.example) } : {})
  };
}

function sanitizeQuestion(question: HitlQuestion): HitlQuestion {
  const base = {
    ...question,
    prompt: sanitizeAgentReply(question.prompt),
    ...(question.header ? { header: sanitized(question.header) } : {})
  };
  switch (base.kind) {
    case "choice":
      return { ...base, options: base.options.map(sanitizeOption) };
    case "approval":
      return {
        ...base,
        artifact: {
          ...base.artifact,
          url: sanitizeAgentReply(base.artifact.url)
        }
      };
    case "text":
      return base;
  }
}

/**
 * Show a human-in-the-loop form in the channel.
 *
 * Called from the delivery boundary when a non-terminal snapshot carries a HITL
 * request data part; whether the task parks is the boundary's, decided by the
 * update's state. A task may have any number open, each its own form, answered
 * on its own. Sanitizes the agent's prompt and options before they are stored
 * or shown, persists the request keyed by `requestId` (idempotent: a
 * redelivered push does not double-post), then asks the adapter to show it and
 * records the id it returns for later updates.
 */
export async function deliverHitlRequest(
  token: string,
  row: AgentTaskRow,
  agent: AgentRow,
  snapshot: TaskSnapshot,
  req: HitlRequest
): Promise<void> {
  const request: HitlRequest = {
    ...req,
    ...(req.prompt ? { prompt: sanitized(req.prompt) } : {}),
    questions: req.questions.map(sanitizeQuestion)
  };

  // Idempotent create is the dedup guard: an at-least-once push redelivery of the
  // same input-required update returns `created: false` and skips re-posting.
  const created = await createHitlForm({
    requestId: req.requestId,
    token,
    taskId: snapshot.taskId,
    contextId: snapshot.contextId,
    agentName: row.agentName,
    channelId: row.channelId,
    replyThreadId: row.replyThreadId,
    request,
    deadlineAt: Math.floor(Date.now() / 1000) + gateOptions().hitlTtlSeconds
  });

  if (!created) {
    // A true redelivery of an already-shown prompt, unless nothing is recorded
    // for it, not even the empty id of a prompt with none.
    const existing = await getHitlForm(req.requestId);
    if (
      !existing ||
      existing.status !== "awaiting" ||
      existing.promptMessageId !== null
    ) {
      return;
    }
    // Nothing recorded has two causes: the delivery that created the form is
    // asking the adapter right now, or it died before it recorded the answer.
    // Only the second may be taken over, and the claim tells them apart by its
    // age. A delivery that finds the claim held fails, so its sender tries
    // again: by then the prompt is recorded, or the claim has lapsed.
    if (
      !(await claimHitlPromptDelivery(
        req.requestId,
        PROMPT_CLAIM_LEASE_SECONDS
      ))
    ) {
      throw new Error(
        `prompt ${req.requestId} is being delivered by another callback`
      );
    }
  }

  // A task finished, or stopped, between the boundary's `row` snapshot and here
  // can no longer be answered, so the prompt is not posted. Not posting still
  // leaves the form just created `awaiting`, and at its TTL the expiry sweep
  // would send a timeout for a question nobody was shown, so this form alone is
  // closed: a finished task's other prompts were closed by the delivery that
  // finished it.
  const current = await getAgentTaskByToken(token);
  if (!current || isTerminalTaskStatus(current.status)) {
    if (created) await cancelHitlForm(req.requestId);
    return;
  }

  let promptId: string | null;
  try {
    const author = await agentRenderIdentity(agent);
    ({ promptId } = await adapter().askHuman(
      { channelId: row.channelId, replyThreadId: row.replyThreadId },
      {
        requestId: req.requestId,
        request,
        author,
        // Whoever sent the message that woke the agent, so an adapter can
        // address the question to the person who started the task. A task no
        // person started carries a sentinel instead (a feed turn, or a row
        // written before the column existed), which the adapter addresses to
        // no one.
        startedBy: row.startedBy
      }
    ));
  } catch (err) {
    // The adapter was not asked, and this delivery knows it: the claim is
    // given up now, so the retry does not wait for it to lapse.
    await releaseHitlPromptDelivery(req.requestId);
    throw err;
  }
  // Recorded even when the adapter posted nothing to change: the empty id is
  // what tells a redelivery the adapter was already asked.
  await setHitlFormPromptMessageId(req.requestId, promptId ?? "");
  // A task that ended while this posted closed its prompts before this one had
  // a message to update, so it is closed here instead, controls and all (a
  // prompt with no id has none to update, and its form is closed all the same).
  const posted = await getHitlForm(req.requestId);
  const task = await getAgentTaskByToken(token);
  if (
    posted &&
    (posted.status !== "awaiting" || !task || isTerminalTaskStatus(task.status))
  ) {
    if (posted.status === "awaiting") await cancelHitlForm(req.requestId);
    await markHitlPromptResolved(posted, "closed");
  }
}
