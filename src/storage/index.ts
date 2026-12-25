/**
 * `@dynamicagents/gates-core/storage`: what an adapter keeps in the registry, the
 * gate's one Durable Object. The names of its platform's channels, which core shows
 * agents, and values of its own, which core never reads.
 */

export {
  getChannelName,
  saveChannelNames,
  type ChannelName
} from "./channels.js";
export { getAdapterValue, saveAdapterValues } from "./configs.js";
