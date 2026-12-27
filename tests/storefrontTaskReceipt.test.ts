import { afterEach, describe, expect, it, vi } from "vitest";

process.env.FIREBASE_PROJECT_ID = "test-project";
process.env.FIREBASE_CLIENT_EMAIL = "test@example.com";
process.env.FIREBASE_PRIVATE_KEY = "x";
process.env.JWT_SHARED_SECRET = "a".repeat(40);
process.env.AGENTWIRED_SERVICE_TOKEN = "service-token-for-tests";

let board: ReturnType<typeof fakeFirestore>;
vi.mock("../src/activityEvents.js", () => ({ logActivity: vi.fn() }));
vi.mock("../src/firestore.js", () => ({ db: () => board.firestore }));

const { createStorefront, reconcileStorefrontTask, storefrontReceiptResult } = await import("../src/tools/createStorefront.js");

function fakeFirestore(task: Record<string, unknown>, lease: Record<string, unknown>) {
  const writes: Array<{ kind: string; value?: Record<string, unknown> }> = [];
  const taskRef = { kind: "task" };
  const leaseRef = { kind: "lease" };
  const chain = (kind: "wallet" | "project") => ({
    collection: () => ({ doc: () => kind === "wallet" ? chain("project") : taskRef }),
  });
  const firestore = {
    collection(name: string) {
      if (name === "agent_dispatch_leases") return { doc: () => leaseRef };
      return { doc: () => chain("wallet") };
    },
    async runTransaction(work: (tx: unknown) => Promise<void>) {
      await work({
        get: async (ref: unknown) => ref === taskRef
          ? { exists: true, data: () => task }
          : { exists: true, data: () => lease },
        set: (_ref: unknown, value: Record<string, unknown>) => writes.push({ kind: "set", value }),
        delete: () => writes.push({ kind: "delete" }),
      });
    },
  };
  return { firestore: firestore as never, writes };
}

const receipt = {
  tenantId: "surf-shop-1",
  storeUrl: "https://surf-shop-1.agentwired.test",
  adminUrl: "https://agentwired.test/t/surf-shop-1/admin",
  pendingChanges: false,
  imageCoverage: { assigned: 5, total: 12, requiresOwnerReview: true },
};

afterEach(() => vi.unstubAllGlobals());

describe("storefront task receipt", () => {
  it("summarizes the verified business effect", () => {
    expect(storefrontReceiptResult(receipt)).toContain("https://surf-shop-1.agentwired.test");
    expect(storefrontReceiptResult(receipt)).toContain("5/12");
  });

  it("says a new store is private until its owner publishes it", () => {
    const text = storefrontReceiptResult(receipt);
    expect(text).toContain("still private");
    expect(text).toContain("publishes it at https://agentwired.test/t/surf-shop-1/admin");
    expect(text).not.toMatch(/published|live/i);
  });

  it("says changes to a public store wait for its owner", () => {
    const text = storefrontReceiptResult({ ...receipt, pendingChanges: true });
    expect(text).toContain("these changes are waiting");
    expect(text).toContain("publishes them at https://agentwired.test/t/surf-shop-1/admin");
    expect(text).not.toContain("private");
  });

  it("completes only the task protected by the matching claim and lease", async () => {
    const claimToken = "claim-token-1234567890";
    const { firestore, writes } = fakeFirestore(
      { name: "Publish store", status: "In progress", agent: "Store-Builder", claim: { token: claimToken } },
      { token: claimToken, wallet: "0xabc", agent: "Store-Builder", projectId: "p1", taskId: "t1" },
    );
    const result = await reconcileStorefrontTask({
      wallet: "0xabc", agent: "Store-Builder",
      context: { projectId: "p1", taskId: "t1", claimToken }, receipt,
    }, firestore);
    expect(result).toBe("applied");
    expect(writes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "set", value: expect.objectContaining({ status: "Done", dispatchState: "completed", completionSource: "tool_receipt" }) }),
      expect.objectContaining({ kind: "delete" }),
    ]));
  });

  it("writes on the task that changes to a public store wait for its owner", async () => {
    const claimToken = "claim-token-1234567890";
    board = fakeFirestore(
      { name: "Update store", status: "In progress", agent: "Store-Builder", claim: { token: claimToken } },
      { token: claimToken, wallet: "0xabc", agent: "Store-Builder", projectId: "p1", taskId: "t1" },
    );
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ store: {
      ...receipt, name: "Surf Shop", status: "published", catalogUrl: "https://surf-shop-1.agentwired.test/catalog", pendingChanges: true,
    } }), { status: 200 })));
    const result = await createStorefront.run({
      args: {
        name: "Surf Shop", vertical: "retail", description: "", checkoutMode: "test",
        items: [{ name: "Board wax", price: 5, description: "Keeps your feet on the board all day." }],
        taskContext: { projectId: "p1", taskId: "t1", claimToken },
      },
      ctx: { wallet: "0xabc", agent: "Store-Builder", convId: "conv-1" } as never,
    });
    expect(result).toMatchObject({ ok: true, data: { taskReconciliation: "applied" } });
    expect(board.writes).toContainEqual(expect.objectContaining({
      kind: "set", value: expect.objectContaining({ status: "Done", result: expect.stringContaining("these changes are waiting") }),
    }));
  });

  it("does not complete a task when the claim is stale", async () => {
    const { firestore, writes } = fakeFirestore(
      { status: "In progress", agent: "Store-Builder", claim: { token: "new-token-123456" } },
      { token: "new-token-123456", wallet: "0xabc", agent: "Store-Builder", projectId: "p1", taskId: "t1" },
    );
    const result = await reconcileStorefrontTask({
      wallet: "0xabc", agent: "Store-Builder",
      context: { projectId: "p1", taskId: "t1", claimToken: "old-token-123456" }, receipt,
    }, firestore);
    expect(result).toBe("mismatch");
    expect(writes).toEqual([]);
  });
});
