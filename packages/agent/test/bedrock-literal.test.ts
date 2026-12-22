import { normalizeContext } from "@earendil-works/pi-ai";
import { amazonBedrockProvider } from "@earendil-works/pi-ai/providers/amazon-bedrock";
import { AMAZON_BEDROCK_MODELS } from "@earendil-works/pi-ai/providers/amazon-bedrock.models";
import { expect, it } from "vitest";
import { literalBedrock, withoutRootSchemaCombinators } from "../src/auth/bedrock-literal.ts";

const parameters = {
  type: "object",
  properties: { path: { type: "string" }, old: { type: "string" }, edits: { type: "array" } },
  required: ["path"],
  anyOf: [{ required: ["old"] }, { required: ["edits"] }],
};
const env = {
  AWS_REGION: "us-west-2",
  AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "secret-example",
};

it("sends Bedrock tool schemas without root anyOf, oneOf or allOf", async () => {
  const model = AMAZON_BEDROCK_MODELS["global.anthropic.claude-opus-5-5"];
  if (!model) throw new Error("model missing from the catalog");
  let sent: unknown;
  const stream = literalBedrock(amazonBedrockProvider()).streamSimple(
    model,
    normalizeContext({
      systemPrompt: "test",
      tools: [{ name: "edit_file", description: "Edit a file", parameters }],
      messages: [{ role: "user", content: "hi", timestamp: 0 }],
    }),
    {
      env,
      onPayload: (payload) => {
        sent = payload;
        // Stop before the request leaves the process.
        throw new Error("captured");
      },
    },
  );
  for await (const _event of stream) {
    // Drain until the captured error ends the stream.
  }
  expect(sent).toMatchObject({
    toolConfig: {
      tools: [
        {
          toolSpec: {
            name: "edit_file",
            inputSchema: {
              json: { type: "object", properties: parameters.properties, required: ["path"] },
            },
          },
        },
      ],
    },
  });
  const json = (
    sent as { toolConfig: { tools: [{ toolSpec: { inputSchema: { json: object } } }] } }
  ).toolConfig.tools[0].toolSpec.inputSchema.json;
  expect(json).not.toHaveProperty("anyOf");
  // The tool definition itself keeps the constraint for argument validation.
  expect(parameters.anyOf).toHaveLength(2);
});

it("gives a schema that was only a root combinator an empty object root", () => {
  const oneOf = [
    { type: "object", properties: { mode: { const: "recent" } }, required: ["mode"] },
    { type: "object", properties: { mode: { const: "search" } }, required: ["mode"] },
  ];
  const payload = {
    modelId: "m",
    toolConfig: {
      tools: [{ toolSpec: { name: "read_messages", inputSchema: { json: { oneOf } } } }],
    },
  };
  expect(withoutRootSchemaCombinators(payload)).toEqual({
    modelId: "m",
    toolConfig: {
      tools: [
        {
          toolSpec: {
            name: "read_messages",
            inputSchema: { json: { type: "object", properties: {} } },
          },
        },
      ],
    },
  });
});

it("leaves payloads without root combinators untouched", () => {
  const payload = {
    modelId: "m",
    toolConfig: { tools: [{ toolSpec: { name: "t", inputSchema: { json: { type: "object" } } } }] },
  };
  expect(withoutRootSchemaCombinators(payload)).toEqual(payload);
  expect(withoutRootSchemaCombinators({ modelId: "m" })).toEqual({ modelId: "m" });
  expect(withoutRootSchemaCombinators("raw")).toBe("raw");
});
