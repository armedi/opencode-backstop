import { Rpc } from "@opencode/plugin/rpc"

/** Optional integration consumed by opencode-acp-provider. */
export const BackstopRpc = Rpc.define({
  id: "backstop",
  methods: {
    acpSession: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { active: { type: "boolean" }, skill: { type: "string" } },
        required: ["active"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
