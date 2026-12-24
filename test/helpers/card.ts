import { A2A_PROTOCOL_VERSION, type AgentCard } from "@a2a-js/sdk";

/** An agent's card, unsigned: `signCard` in `./auth.ts` signs one. */
export function buildAgentCard(input: {
  name: string;
  description: string;
  url: string;
  /** Which agent at `url`, when the host serves several behind one endpoint. */
  tenant?: string;
}): AgentCard {
  return {
    name: input.name,
    description: input.description,
    version: "0.1.0",
    supportedInterfaces: [
      {
        url: input.url,
        protocolBinding: "JSONRPC",
        protocolVersion: A2A_PROTOCOL_VERSION,
        tenant: input.tenant ?? ""
      }
    ],
    provider: undefined,
    documentationUrl: undefined,
    capabilities: {
      streaming: false,
      pushNotifications: true,
      extendedAgentCard: false,
      extensions: []
    },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [],
    signatures: [],
    iconUrl: undefined
  };
}
