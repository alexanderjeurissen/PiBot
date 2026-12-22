import {
  ConnectorAuthenticationError,
  type ConnectorConnection,
} from "@pibot/plugins-contract/full";
import { describe, expect, it } from "vitest";
import { ConnectorPool } from "./pool.ts";

describe("ConnectorPool open error propagation", () => {
  it("preserves ConnectorAuthenticationError when target.open fails", async () => {
    const pool = new ConnectorPool({ autoReap: false });
    const authError = new ConnectorAuthenticationError();

    await expect(
      pool.run(
        {
          connectorId: "conn-auth",
          generation: 1,
          open: async () => {
            throw authError;
          },
        },
        async () => "unreachable",
        new AbortController().signal,
      ),
    ).rejects.toBe(authError);

    await pool.dispose();
  });

  it("preserves arbitrary open errors instead of masking them with AbortError", async () => {
    const pool = new ConnectorPool({ autoReap: false });
    const openError = new Error("website_approval_required");

    await expect(
      pool.run(
        {
          connectorId: "conn-err",
          generation: 1,
          open: async () => {
            throw openError;
          },
        },
        async () => "unreachable",
        new AbortController().signal,
      ),
    ).rejects.toBe(openError);

    await pool.dispose();
  });

  it("still rejects with TimeoutError when opening exceeds openTimeoutMs", async () => {
    const pool = new ConnectorPool({ autoReap: false, openTimeoutMs: 20 });

    const error = await pool
      .run(
        {
          connectorId: "conn-timeout",
          generation: 1,
          open: (signal) =>
            new Promise<ConnectorConnection>((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            }),
        },
        async () => "unreachable",
        new AbortController().signal,
      )
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).name).toBe("TimeoutError");

    await pool.dispose();
  });

  it("rejects with AbortError when stop() cancels an in-flight open", async () => {
    const pool = new ConnectorPool({ autoReap: false, openTimeoutMs: 5_000 });
    let openStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      openStarted = resolve;
    });

    const pending = pool.run(
      {
        connectorId: "conn-stop",
        generation: 1,
        open: (signal) => {
          openStarted();
          return new Promise<ConnectorConnection>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        },
      },
      async () => "unreachable",
      new AbortController().signal,
    );

    await started;
    const stopPromise = pool.stop("conn-stop", 1);
    const error = await pending.catch((caught: unknown) => caught);
    await stopPromise;

    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).name).toBe("AbortError");

    await pool.dispose();
  });
});
