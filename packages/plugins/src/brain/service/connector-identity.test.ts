import { randomUUID } from "node:crypto";
import {
  type ConnectorManifest,
  ConnectorUpdateSchema,
  RpcError,
  RpcErrorCodes,
} from "@pibot/plugins-contract/full";
import { AuditRepo, BotsRepo, openDatabase, runMigrations } from "@pibot/storage";
import { describe, expect, it } from "vitest";
import { ConnectorCatalogRepo } from "../../store/connector-catalog.ts";
import { ConnectorOperationsRepo } from "../../store/connector-operations.ts";
import { ConnectorsRepo } from "../../store/connectors.ts";
import { PluginAccessRepo } from "../../store/plugin-access.ts";
import { PluginsRepo } from "../../store/plugins.ts";
import { ConnectorPool } from "../pool/pool.ts";
import { ConnectorService } from "./connector-service.ts";

function manifest(id: string): ConnectorManifest {
  return {
    schemaVersion: 1,
    id,
    version: "1.0.0",
    name: { zh: "测试连接", en: "Test Connection" },
    description: { zh: "测试连接描述", en: "Test connection description" },
    servers: [
      {
        id: "main",
        transport: "http",
        url: "https://mcp.example.com/mcp",
        headers: {},
        auth: { kind: "oauth", secretNames: [] },
        networkDomains: [],
      },
    ],
  };
}

function createHarness() {
  const db = openDatabase(":memory:");
  runMigrations(db);
  const audit = new AuditRepo(db, { redact: (value: string) => value } as never);
  const bots = new BotsRepo(db);
  const bot =
    bots.getMain() ??
    bots.create({
      name: "Main",
      isMain: true,
      avatarShape: "circle",
      avatarColor: "#3b82f6",
      avatarEyes: "dot",
      modelProvider: "openai",
      modelId: "gpt-5",
      thinkingLevel: "medium",
      systemPrompt: "",
    });
  const operations = new ConnectorOperationsRepo(db, audit);
  const pluginAccess = new PluginAccessRepo(db, audit);
  const connectors = new ConnectorsRepo(db, audit, pluginAccess);
  const plugins = new PluginsRepo(db, audit);
  const catalog = new ConnectorCatalogRepo(db, operations, audit);
  const secrets = {
    has: () => false,
    get: async () => undefined,
    set: async () => undefined,
    prepareSet: async () => () => undefined,
    delete: async () => undefined,
    registerCommittedImport: () => undefined,
  };
  const service = new ConnectorService({
    pluginDefinitions: [],
    actorBotId: bot.id,
    plugins,
    connectors,
    operations,
    catalog,
    audit,
    secrets: secrets as never,
    userSecrets: {
      list: () => [],
      get: async () => undefined,
      exists: () => false,
      allowBot: () => undefined,
    } as never,
    pool: new ConnectorPool({ autoReap: false }),
    factory: {
      connect: async () => {
        throw new Error("not_used");
      },
    } as never,
    pluginSkills: {
      list: () => [],
      forInstallation: () => [],
      remove: () => undefined,
    } as never,
    commandEnv: {},
    home: "/tmp",
    tempDir: "/tmp",
    emit: () => undefined,
  });
  return { db, audit, bot, connectors, plugins, service };
}

describe("connector account identity update", () => {
  it("accepts user/bot identity in ConnectorUpdateSchema and rejects invalid values", () => {
    const id = randomUUID();
    expect(
      ConnectorUpdateSchema.safeParse({ id, expectedRevision: 1, identity: "bot" }).success,
    ).toBe(true);
    expect(
      ConnectorUpdateSchema.safeParse({ id, expectedRevision: 1, identity: "user" }).success,
    ).toBe(true);
    expect(
      ConnectorUpdateSchema.safeParse({ id, expectedRevision: 1, identity: "admin" }).success,
    ).toBe(false);
  });

  it("updates identity, bumps revision, and writes audit records in ConnectorsRepo", () => {
    const { db, audit, bot, connectors, plugins } = createHarness();
    try {
      const receipt = plugins.install({
        id: randomUUID(),
        manifest: manifest("custom.nobgp"),
        digest: "a".repeat(64),
        sourceKind: "json",
        actorBotId: bot.id,
      });
      const connector = receipt.connectors[0];
      expect(connector).toBeDefined();
      if (!connector) return;
      expect(connector.identity).toBe("user");
      expect(connector.revision).toBe(1);

      const asBot = connectors.update(
        { id: connector.id, expectedRevision: connector.revision, identity: "bot" },
        bot.id,
      );
      expect(asBot.identity).toBe("bot");
      expect(asBot.revision).toBe(2);

      const asUser = connectors.update(
        { id: connector.id, expectedRevision: asBot.revision, identity: "user" },
        bot.id,
      );
      expect(asUser.identity).toBe("user");
      expect(asUser.revision).toBe(3);

      const events = audit.list({ limit: 20 }).filter((row) => row.kind === "connector.changed");
      expect(events.some((row) => row.detail.reasonCode === "identity_bot")).toBe(true);
      expect(events.some((row) => row.detail.reasonCode === "identity_user")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("allows custom MCP identity changes and blocks builtin connector identity changes", () => {
    const { db, bot, plugins, service } = createHarness();
    try {
      const custom = plugins.install({
        id: randomUUID(),
        manifest: manifest("custom.mcp"),
        digest: "b".repeat(64),
        sourceKind: "json",
        actorBotId: bot.id,
      }).connectors[0];
      const builtin = plugins.install({
        id: randomUUID(),
        manifest: manifest("pibot.gmail"),
        digest: "c".repeat(64),
        sourceKind: "builtin",
        actorBotId: bot.id,
      }).connectors[0];
      expect(custom).toBeDefined();
      expect(builtin).toBeDefined();
      if (!custom || !builtin) return;

      expect(service.getConnector({ id: custom.id }).canEditIdentity).toBe(true);
      expect(service.getConnector({ id: builtin.id }).canEditIdentity).toBe(false);

      const updated = service.updateConnector({
        id: custom.id,
        expectedRevision: custom.revision,
        identity: "bot",
      });
      expect(updated.identity).toBe("bot");

      expect(() =>
        service.updateConnector({
          id: builtin.id,
          expectedRevision: builtin.revision,
          identity: "bot",
        }),
      ).toThrowError(RpcError);
      try {
        service.updateConnector({
          id: builtin.id,
          expectedRevision: builtin.revision,
          identity: "bot",
        });
      } catch (error) {
        expect(error).toBeInstanceOf(RpcError);
        expect((error as RpcError).code).toBe(RpcErrorCodes.invalidParams);
      }
    } finally {
      db.close();
    }
  });
});
