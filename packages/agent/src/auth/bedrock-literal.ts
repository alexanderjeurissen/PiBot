import type { Provider, StreamOptions } from "@earendil-works/pi-ai";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import { AgentError } from "../core/errors.ts";

type Json = Record<string, unknown>;
const isJson = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Claude on Bedrock rejects a tool whose input schema has anyOf, oneOf or allOf at the root with
 * a 400, and pi-ai's Converse adapter sends tool schemas unchanged (its Anthropic Messages adapter
 * drops them). Bedrock also requires the root to be `type: "object"`, so a schema that was only a
 * root combinator, such as a discriminated union, gets `type: "object"` and `properties: {}`
 * instead of becoming `{}`. Arguments are still validated against the full schema.
 */
export function withoutRootSchemaCombinators(payload: unknown): unknown {
  if (!isJson(payload) || !isJson(payload.toolConfig) || !Array.isArray(payload.toolConfig.tools))
    return payload;
  return {
    ...payload,
    toolConfig: {
      ...payload.toolConfig,
      tools: payload.toolConfig.tools.map((tool: unknown) => {
        const spec = isJson(tool) && isJson(tool.toolSpec) ? tool.toolSpec : undefined;
        const input = spec && isJson(spec.inputSchema) ? spec.inputSchema : undefined;
        if (!input || !isJson(input.json)) return tool;
        const { anyOf, oneOf, allOf, ...json } = input.json;
        if (anyOf === undefined && oneOf === undefined && allOf === undefined) return tool;
        return {
          ...(tool as Json),
          toolSpec: {
            ...spec,
            inputSchema: { ...input, json: { type: "object", properties: {}, ...json } },
          },
        };
      }),
    },
  };
}

export function literalBedrock(provider: Provider): Provider {
  function request<T extends Parameters<Provider["streamSimple"]>[0]>(
    model: T,
    options?: StreamOptions,
  ) {
    const env = { ...options?.env };
    const region = env.AWS_REGION;
    if (
      !region ||
      !/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/.test(region) ||
      !env.AWS_ACCESS_KEY_ID ||
      !env.AWS_SECRET_ACCESS_KEY
    )
      throw new Error("Explicit AWS credentials required");
    // Suppress the SDK's region-based endpoint discovery so shared config cannot redirect
    // signed requests. The native adapter infers the region from this pinned endpoint.
    delete env.AWS_REGION;
    delete env.AWS_DEFAULT_REGION;
    delete env.AWS_PROFILE;
    env.AWS_BEDROCK_SKIP_AUTH = "0";
    const baseUrl = `https://bedrock-runtime.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}`;
    // The AWS SDK bypasses fetch: with a manual proxy, refuse unless pi will tunnel this exact
    // endpoint through it (a stray NO_PROXY would otherwise send it directly).
    if (
      env.HTTPS_PROXY &&
      resolveHttpProxyUrlForTarget(baseUrl, env)?.href !== new URL(env.HTTPS_PROXY).href
    )
      throw new AgentError("proxy_unsupported");
    return {
      model: { ...model, baseUrl },
      options: {
        ...options,
        env,
        region: undefined,
        profile: undefined,
        bearerToken: undefined,
        apiKey: undefined,
        // Strip first so a caller's hook, such as cache diagnostics, sees the payload as sent.
        onPayload: async (payload: unknown, selected: T) => {
          const next = withoutRootSchemaCombinators(payload);
          return (await options?.onPayload?.(next, selected)) ?? next;
        },
      },
    };
  }
  return {
    ...provider,
    stream(model, context, options) {
      const prepared = request(model, options);
      return provider.stream(prepared.model, context, prepared.options as typeof options);
    },
    streamSimple(model, context, options) {
      const prepared = request(model, options);
      return provider.streamSimple(prepared.model, context, prepared.options as typeof options);
    },
  };
}
