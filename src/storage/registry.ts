import { DurableObject } from "cloudflare:workers";
import type { MessageRef } from "../contract/conversation.js";
import type { GateEnv } from "../contract/env.js";
import { settleDue } from "../turns/due.js";
import { installedGate } from "../worker/install.js";
import {
  AgentTasks,
  type AgentTaskRow,
  type CreateAgentTaskInput,
  type TaskPlace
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
import { Stops } from "./stops.js";
import { registry } from "./stub.js";
import { WorkingMessages } from "./working-messages.js";

/** How long the alarm leaves what it could not settle before trying again. */
const SETTLE_AGAIN_MS = 60_000;

/**
 * The longest the alarm goes without ringing. Each ring drops the rows past
 * their retention, which are due at no time of their own: a gate whose work all
 * ends early, or that has none, would keep them.
 */
const SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;

/** Where the time of the next such ring is kept, in unix milliseconds. */
const SWEEP_AT = "sweep_at";

/** Recompute the registry's next alarm after an out-of-band data import. */
export async function armRegistryAlarm(): Promise<void> {
  await registry().armAlarm();
}

/**
 * The gate's registry: its channels' names, its agents, their tasks and prompts,
 * the messages that show them working, the stops people made, and its
 * configuration, on one Durable Object's SQLite. One object per gate (`src/storage/stub.ts` names it), because
 * the tables are joined and one gate serves one workspace, a few indexed
 * statements per message.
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
  readonly #working: WorkingMessages;
  readonly #stops: Stops;
  readonly #configs: Configs;

  constructor(ctx: DurableObjectState, env: GateEnv) {
    super(ctx, env);
    this.#channels = new Channels(ctx.storage);
    this.#agents = new Agents(ctx.storage);
    this.#tasks = new AgentTasks(ctx.storage);
    this.#forms = new HitlForms(ctx.storage);
    this.#working = new WorkingMessages(ctx.storage);
    this.#stops = new Stops(ctx.storage);
    this.#configs = new Configs(ctx.storage);
    this.#declareBuiltins();
    if (ctx.storage.kv.get(SWEEP_AT) === undefined) {
      ctx.storage.kv.put(SWEEP_AT, Date.now() + SWEEP_EVERY_MS);
    }
  }

  /**
   * Here rather than at a deploy step, because a deploy restarts the object: a
   * built-in the new code declares has its row before anything reads it.
   */
  #declareBuiltins(): void {
    const gate = installedGate();
    if (!gate) return;
    this.#agents.declareBuiltins(gate.builtins.agents, {
      taskDeadlineSeconds: gate.options.defaultTaskDeadlineSeconds,
      contextScope: gate.options.defaultContextScope
    });
  }

  /**
   * Whatever is due (`src/turns/due.ts`): a task past its deadline, a rejected
   * callback nobody made good, a prompt past its TTL, a message still showing
   * work, and once a day at least, the rows past their retention. Never cleared
   * by what settles one early: an alarm that finds nothing due sets the next.
   */
  override async alarm(): Promise<void> {
    await settleDue();
    this.ctx.storage.kv.put(SWEEP_AT, Date.now() + SWEEP_EVERY_MS);
    const due = this.#nextDue();
    // What is due still could not be settled, and would fire again at once.
    const now = Date.now();
    await this.ctx.storage.setAlarm(due > now ? due : now + SETTLE_AGAIN_MS);
  }

  /** When something is next due, in unix milliseconds. */
  #nextDue(): number {
    const due = [
      this.#tasks.nextDue(),
      this.#forms.nextDue(),
      this.#working.nextDue()
    ].filter((at) => at !== null);
    return Math.min(
      this.ctx.storage.kv.get<number>(SWEEP_AT)!,
      ...due.map((seconds) => seconds * 1000)
    );
  }

  /**
   * Set the alarm for what is due first, after a write that can bring it forward.
   * At the time itself even when that has passed, never later: a busy gate writes
   * more often than any delay given here, and would put its alarm off for good.
   */
  #setAlarm(): void {
    void this.armAlarm();
  }

  armAlarm(): Promise<void> {
    return this.ctx.storage.setAlarm(this.#nextDue());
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

  listChannelsForAgents(
    agentNames: string[]
  ): { agentName: string; channelId: string }[] {
    return this.#agents.channelsOf(agentNames);
  }

  updateAgent(name: string, patch: UpdateAgentPatch): AgentRow | null {
    return this.#agents.update(name, patch);
  }

  /**
   * Its open tasks go with it, so their messages are looked at for having no
   * work left to show: found by those tasks, so before they are deleted.
   *
   * `false` for a built-in, with nothing touched. It is the gate's to declare, and
   * the next start would give it a new row without what an admin had decided. Read
   * from `kind`, so a remote agent under a built-in's name can still go.
   */
  unregisterAgent(name: string): boolean {
    if (this.#agents.get(name)?.kind === "local") return false;
    this.#working.checkNow(name);
    this.#agents.delete(name);
    this.#setAlarm();
    return true;
  }

  detachAgentChannel(agentName: string, channelId: string): void {
    this.#agents.detachChannel(agentName, channelId);
  }

  // Tasks: src/storage/agent-tasks.ts

  createAgentTask(
    task: CreateAgentTaskInput,
    receivedAt: number
  ): AgentTaskRow | null {
    const recorded = this.#tasks.byToken(task.token);
    if (recorded) return recorded;
    if (this.#stops.hasSince(task, receivedAt)) return null;
    this.#tasks.create(task);
    this.#setAlarm();
    return this.#tasks.byToken(task.token);
  }

  findOrCreateAgentTask(
    task: CreateAgentTaskInput,
    receivedAt: number
  ): AgentTaskRow | null {
    const recorded = this.#tasks.byToken(task.token);
    if (recorded) return recorded;
    if (this.#stops.hasSince(task, receivedAt)) return null;
    return this.#tasks.toJoin(task) ?? this.createAgentTask(task, receivedAt);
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

  startsAnyTask(places: readonly TaskPlace[]): boolean {
    return places.some((place) => !this.#tasks.toJoin(place));
  }

  /** Called by 0.1 alone, which a deploy overlaps with. */
  hasAgentWithoutOpenTask(
    agentNames: readonly string[],
    channelId: string,
    threadKey: string
  ): boolean {
    return agentNames.some(
      (name) => !this.#tasks.openInThread(name, channelId, threadKey)
    );
  }

  getAgentTaskByToken(token: string): AgentTaskRow | null {
    return this.#tasks.byToken(token);
  }

  expireAgentTasks(): AgentTaskRow[] {
    return this.#tasks.expire();
  }

  expiryHandled(token: string): void {
    this.#tasks.expiryHandled(token);
  }

  updateAgentTaskTaskId(token: string, taskId: string): boolean {
    return this.#tasks.setTaskId(token, taskId);
  }

  recordAgentTaskError(token: string, message: string): void {
    this.#tasks.recordError(token, message);
    this.#setAlarm();
  }

  getRejectedAgentTasks(): AgentTaskRow[] {
    return this.#tasks.rejected();
  }

  rejectionReported(token: string): void {
    this.#tasks.rejectionReported(token);
  }

  recordReceivedMessageId(
    token: string,
    messageId: string,
    park = false
  ): boolean {
    return this.#tasks.recordReceivedMessageId(token, messageId, park);
  }

  claimTaskUpdateDelivery(
    token: string,
    messageId: string,
    park: boolean
  ): string | null {
    return this.ctx.storage.transactionSync(() =>
      this.#tasks.claimUpdateDelivery(token, messageId, park)
    );
  }

  finishTaskUpdateDelivery(
    token: string,
    messageId: string,
    leaseId: string,
    delivered: boolean
  ): void {
    this.#tasks.finishUpdateDelivery(token, messageId, leaseId, delivered);
  }

  suspendForInput(token: string): boolean {
    return this.#tasks.suspendForInput(token);
  }

  resumeFromInput(token: string, answered: boolean): boolean {
    const parked = this.#tasks.resumeFromInput(token, answered);
    this.#setAlarm();
    return parked;
  }

  finishAgentTask(
    token: string,
    status: "completed" | "canceled"
  ): AgentTaskRow | null {
    return this.#tasks.finish(token, status);
  }

  sweepAgentTasks(olderThanSeconds: number): number {
    this.#working.sweep(olderThanSeconds);
    this.#stops.sweep(olderThanSeconds);
    return this.#tasks.sweep(olderThanSeconds);
  }

  // Stops: src/storage/stops.ts

  stopMessage(message: MessageRef, instanceId?: string): AgentTaskRow[] {
    return this.ctx.storage.transactionSync(() => {
      const previous =
        instanceId === undefined
          ? undefined
          : this.#stops.workflowTasks(instanceId);
      if (previous !== undefined) return previous;

      this.#stops.save(message);
      const tasks = this.#tasks.pendingByMessage(
        message.channelId,
        message.messageId
      );
      for (const { token } of tasks) this.#tasks.finish(token, "canceled");
      if (instanceId !== undefined)
        this.#stops.saveWorkflowTasks(instanceId, tasks);
      return tasks;
    });
  }

  isMessageStopped(message: MessageRef, receivedAt: number): boolean {
    return this.#stops.hasSince(message, receivedAt);
  }

  // Working messages: src/storage/working-messages.ts

  saveWorkingMessage(message: MessageRef): void {
    this.#working.save(message);
    this.#setAlarm();
  }

  takeDueWorkingMessages(): MessageRef[] {
    return this.#working.takeDue();
  }

  deleteWorkingMessage(message: MessageRef): void {
    this.#working.delete(message);
  }

  // Prompts: src/storage/hitl-forms.ts

  createHitlForm(form: CreateHitlFormInput): boolean {
    const created = this.#forms.create(form);
    this.#setAlarm();
    return created;
  }

  getHitlForm(requestId: string): HitlFormRow | null {
    return this.#forms.get(requestId);
  }

  getHitlFormByPlatformRef(platformRef: string): HitlFormRow | null {
    return this.#forms.getByPlatformRef(platformRef);
  }

  saveHitlFormPlatformRef(requestId: string, platformRef: string): void {
    this.#forms.savePlatformRef(requestId, platformRef);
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
    const reopened = this.#forms.reopen(requestId);
    this.#setAlarm();
    return reopened;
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

  // Configuration: src/storage/configs.ts

  setConfigs(values: Record<string, string>): void {
    this.#configs.set(values);
  }

  getConfig(key: string): string | null {
    return this.#configs.get(key);
  }

  approveAgentDomain(domain: string): string[] {
    return this.#configs.approveAgentDomain(domain);
  }

  withdrawAgentDomain(domain: string): string[] {
    return this.#configs.withdrawAgentDomain(domain);
  }
}
