import { DurableObject } from "cloudflare:workers";
import type { GateEnv } from "../contract/env.js";
import { installedGate } from "../worker/install.js";
import {
  AgentTasks,
  type AgentTaskRow,
  type CreateAgentTaskInput,
  type MarkCancelResult,
  type PendingAgentTaskWithDeadline
} from "./agent-tasks.js";
import {
  Agents,
  type AgentRow,
  type NewAgent,
  type UpdateAgentPatch
} from "./agents.js";
import { Channels, type ChannelName } from "./channels.js";
import { Configs } from "./configs.js";
import {
  HitlForms,
  type ClaimHitlAnswerInput,
  type CreateHitlFormInput,
  type HitlDraft,
  type HitlFormRow
} from "./hitl-forms.js";

/**
 * The gate's registry: its channels' names, its agents, their tasks and prompts,
 * and its configuration, on one Durable Object's SQLite. One object per gate
 * (`src/storage/stub.ts` names it), because the tables are joined and one gate
 * serves one workspace, a few indexed statements per message.
 *
 * Each table belongs to a ledger class in the module beside this one, which
 * owns its SQL; the methods here only forward, one line each, and what each
 * means is written at the exported function that calls it. Nothing calls the
 * object but those functions.
 *
 * - **A method that needs the installed gate is not here.** Defaults and
 *   sanitizing are the caller's side, so what arrives is what is stored.
 * - **A method is never removed or renamed in the release that stops calling
 *   it.** During a deploy the old Worker calls the new object and the new Worker
 *   the old one, for a while.
 */
export class GateRegistry extends DurableObject<GateEnv> {
  readonly #channels: Channels;
  readonly #agents: Agents;
  readonly #tasks: AgentTasks;
  readonly #forms: HitlForms;
  readonly #configs: Configs;

  constructor(ctx: DurableObjectState, env: GateEnv) {
    super(ctx, env);
    this.#channels = new Channels(ctx.storage);
    this.#agents = new Agents(ctx.storage);
    this.#tasks = new AgentTasks(ctx.storage);
    this.#forms = new HitlForms(ctx.storage);
    this.#configs = new Configs(ctx.storage);
    this.#declareBuiltins();
  }

  /**
   * Here rather than at a deploy step, because a deploy restarts the object: a
   * built-in the new code declares has its row before anything reads it.
   */
  #declareBuiltins(): void {
    const gate = installedGate();
    if (!gate?.channel.builtins) return;
    const { channel, options } = gate;
    this.#agents.declareBuiltins(
      gate.channel.builtins.agents.map((agent) => ({
        ...agent,
        displayName: channel.sanitizeName(agent.displayName)
      })),
      {
        taskDeadlineSeconds: options.defaultTaskDeadlineSeconds,
        contextScope: options.defaultContextScope
      }
    );
  }

  // Channels: src/storage/channels.ts

  saveChannelNames(channels: ChannelName[]): void {
    this.#channels.save(channels);
  }

  getChannelName(channelId: string): string | null {
    return this.#channels.name(channelId);
  }

  // Agents: src/storage/agents.ts

  registerAgent(agent: NewAgent): AgentRow {
    return this.#agents.register(agent);
  }

  attachAgentChannel(agentName: string, channelId: string): void {
    this.#agents.attachChannel(agentName, channelId);
  }

  getAgent(name: string): AgentRow | null {
    return this.#agents.get(name);
  }

  listAgents(): AgentRow[] {
    return this.#agents.list();
  }

  getAgentsForChannel(channelId: string): AgentRow[] {
    return this.#agents.forChannel(channelId);
  }

  getAgentInChannel(channelId: string, agentName: string): AgentRow | null {
    return this.#agents.inChannel(channelId, agentName);
  }

  listChannelsForAgents(
    agentNames: string[]
  ): { agentName: string; channelId: string }[] {
    return this.#agents.channelsOf(agentNames);
  }

  updateAgent(name: string, patch: UpdateAgentPatch): AgentRow | null {
    return this.#agents.update(name, patch);
  }

  /**
   * Children first: SQLite enforces foreign keys in a Durable Object, so an
   * agent anything still references cannot be deleted.
   */
  unregisterAgent(name: string): void {
    this.ctx.storage.transactionSync(() => {
      this.#forms.deleteForAgent(name);
      this.#tasks.deleteForAgent(name);
      this.#agents.delete(name);
    });
  }

  detachAgentChannel(agentName: string, channelId: string): void {
    this.#agents.detachChannel(agentName, channelId);
  }

  // Tasks: src/storage/agent-tasks.ts

  createAgentTask(task: CreateAgentTaskInput): void {
    this.#tasks.create(task);
  }

  getPendingAgentTasksByMessage(
    channelId: string,
    messageId: string
  ): AgentTaskRow[] {
    return this.#tasks.pendingByMessage(channelId, messageId);
  }

  getOpenAgentTaskInThread(
    agentName: string,
    channelId: string,
    threadKey: string
  ): AgentTaskRow | null {
    return this.#tasks.openInThread(agentName, channelId, threadKey);
  }

  getAgentTaskByToken(token: string): AgentTaskRow | null {
    return this.#tasks.byToken(token);
  }

  getPendingAgentTasksByEventId(eventId: string): AgentTaskRow[] {
    return this.#tasks.pendingByEventId(eventId);
  }

  getPendingAgentTasksWithDeadlinesByEventId(
    eventId: string
  ): PendingAgentTaskWithDeadline[] {
    return this.#tasks.pendingWithDeadlinesByEventId(eventId);
  }

  updateAgentTaskTaskId(token: string, taskId: string): boolean {
    return this.#tasks.setTaskId(token, taskId);
  }

  markCancelRequested(token: string): MarkCancelResult {
    return this.#tasks.markCancelRequested(token);
  }

  recordAgentTaskError(token: string, message: string): void {
    this.#tasks.recordError(token, message);
  }

  recordReceivedMessageId(token: string, messageId: string): boolean {
    return this.#tasks.recordReceivedMessageId(token, messageId);
  }

  suspendForInput(token: string): boolean {
    return this.#tasks.suspendForInput(token);
  }

  resumeFromInput(token: string): string | null {
    return this.#tasks.resumeFromInput(token);
  }

  finishAgentTask(token: string, status: "completed" | "canceled"): boolean {
    return this.#tasks.finish(token, status);
  }

  deleteAgentTask(token: string): void {
    this.#tasks.delete(token);
  }

  sweepAgentTasks(olderThanSeconds: number): number {
    return this.#tasks.sweep(olderThanSeconds);
  }

  // Prompts: src/storage/hitl-forms.ts

  createHitlForm(form: CreateHitlFormInput): boolean {
    return this.#forms.create(form);
  }

  getHitlForm(requestId: string): HitlFormRow | null {
    return this.#forms.get(requestId);
  }

  claimHitlPromptDelivery(requestId: string, leaseSeconds: number): boolean {
    return this.#forms.claimPromptDelivery(requestId, leaseSeconds);
  }

  releaseHitlPromptDelivery(requestId: string): void {
    this.#forms.releasePromptDelivery(requestId);
  }

  setHitlFormPromptMessageId(requestId: string, promptMessageId: string): void {
    this.#forms.setPromptMessageId(requestId, promptMessageId);
  }

  saveHitlDraft(requestId: string, userId: string, draft: HitlDraft): boolean {
    return this.#forms.saveDraft(requestId, userId, draft);
  }

  claimHitlAnswer(
    requestId: string,
    input: ClaimHitlAnswerInput
  ): HitlFormRow | null {
    return this.#forms.claimAnswer(requestId, input);
  }

  reopenHitlForm(requestId: string): boolean {
    return this.#forms.reopen(requestId);
  }

  cancelHitlForm(requestId: string): boolean {
    return this.#forms.cancel(requestId);
  }

  cancelHitlFormsByToken(token: string): HitlFormRow[] {
    return this.#forms.cancelByToken(token);
  }

  expireStaleHitlForms(now: number): HitlFormRow[] {
    return this.#forms.expire(now);
  }

  sweepHitlForms(olderThanSeconds: number): number {
    return this.#forms.sweep(olderThanSeconds);
  }

  // Configuration: src/storage/configs.ts

  setConfig(key: string, value: string): void {
    this.#configs.set(key, value);
  }

  getConfig(key: string): string | null {
    return this.#configs.get(key);
  }

  unsetConfig(key: string): void {
    this.#configs.unset(key);
  }
}
