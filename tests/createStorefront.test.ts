/**
 * createStorefront — request shape, payout wallet rules, and the AgentWired
 * call, with fetch stubbed so the test never leaves the machine.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

process.env.FIREBASE_PROJECT_ID = "test-project";
process.env.FIREBASE_CLIENT_EMAIL = "test@example.com";
process.env.FIREBASE_PRIVATE_KEY = "x";
process.env.JWT_SHARED_SECRET = "a".repeat(40);
process.env.AGENTWIRED_URL = "https://agentwired.test";
process.env.AGENTWIRED_SERVICE_TOKEN = "service-token-for-tests";

const { buildStorefrontRequest, createStorefront, looksLikeSolanaAddress, resolvePaymentNetwork, storefrontExternalId } =
  await import("../src/tools/createStorefront.js");

const SOLANA = "BgW3xVRcWuBiGTFAoHdtJuekQNFQfoJ6GuDV9TJqSa1m";
const EVM = "0x1111111111111111111111111111111111111111";
const PAYOUT = "0x2222222222222222222222222222222222222222";
const ctx = (wallet: string) => ({ wallet, convId: "conv-1" }) as never;
const args = {
  name: "Harbor & Pine Coffee",
  vertical: "Food",
  description: "Small-batch coffee for everyday rituals.",
  items: [{
    name: "Espresso Shot",
    price: 1,
    description: "A concentrated espresso with a clean caramel finish.",
    category: "Drinks",
    imagePrompt: "editorial espresso on a stone counter",
  }],
  paymentNetwork: "base" as const,
};

const taskContext = {
  projectId: "project-1",
  taskId: "task-1",
  claimToken: "claim-token-1234567890",
};

afterEach(() => vi.unstubAllGlobals());

describe("createStorefront helpers", () => {
  it("recognises Solana addresses and rejects EVM ones", () => {
    expect(looksLikeSolanaAddress(SOLANA)).toBe(true);
    expect(looksLikeSolanaAddress(EVM)).toBe(false);
  });

  it("keys the store to the owner and the business name", () => {
    expect(storefrontExternalId(SOLANA, "Harbor & Pine Coffee")).toBe(`perkos:${SOLANA}:harbor-pine-coffee`);
  });

  it("defaults checkout to the connected wallet family", () => {
    expect(resolvePaymentNetwork({ paymentNetwork: undefined }, SOLANA)).toBe("solana");
    expect(resolvePaymentNetwork({ paymentNetwork: undefined }, EVM)).toBe("base");
    expect(resolvePaymentNetwork({ paymentNetwork: "base" }, SOLANA)).toBe("base");
  });

  it("prepares the store for its owner and leaves publishing to them", () => {
    const body = buildStorefrontRequest(args, EVM);
    expect(body).not.toHaveProperty("publish");
    expect(body.ownerUserId).toBe(`perkos:${EVM}`);
    expect(body.vertical).toBe("food");
    expect(body.updateExisting).toBe(true);
    expect(body.items[0]).toMatchObject({
      category: "Drinks",
      imagePrompt: "editorial espresso on a stone counter",
    });
    expect(body.paymentMethods).toEqual([
      { provider: "crypto", network: "base", asset: "USDC", recipient: "", enabled: true },
    ]);
  });
});

describe("createStorefront.run", () => {
  it("leaves the payment wallet and real payments to the owner, whatever an older agent sends", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ store: {
      name: args.name, status: "draft", storeUrl: "https://store.test", adminUrl: "https://store.test/admin", catalogUrl: "https://store.test/catalog", tenantId: "store-1",
    } }), { status: 201, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const older = createStorefront.input.parse({ ...args, checkoutMode: "live", payoutWallet: PAYOUT, solanaWallet: SOLANA });
    const result = await createStorefront.run({ args: older, ctx: ctx(EVM) });
    expect(result).toMatchObject({ ok: true, data: {
      status: "draft", paymentNetwork: "base", payments: expect.stringContaining("USDC on base, in test mode until the owner confirms the payment wallet"),
    } });
    expect(JSON.stringify(result)).not.toMatch(new RegExp(`${PAYOUT}|${SOLANA}|live`));
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({ checkoutMode: "test", paymentMethods: [{ recipient: "" }] });
  });

  it("uses Solana test checkout by default for a Solana owner", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ store: {
      name: args.name, status: "draft", storeUrl: "https://store.test", adminUrl: "https://store.test/admin", catalogUrl: "https://store.test/catalog", tenantId: "store-1",
    } }), { status: 201, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await createStorefront.run({ args: { ...args, paymentNetwork: undefined }, ctx: ctx(SOLANA) });
    expect(result).toMatchObject({ ok: true, data: { paymentNetwork: "solana" } });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({ paymentMethods: [{ network: "solana", asset: "USDC" }] });
  });

  it("returns the store link and what is left for the owner", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          store: {
            name: "Harbor & Pine Coffee",
            status: "draft",
            storeUrl: "https://harbor-pine-coffee-abc123.agentwired.test",
            adminUrl: "https://agentwired.test/t/harbor-pine-coffee-abc123/admin",
            pendingChanges: false,
            catalogUrl: "https://harbor-pine-coffee-abc123.agentwired.test/catalog",
            tenantId: "harbor-pine-coffee-abc123",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await createStorefront.run({ args, ctx: ctx(SOLANA) });
    expect(result).toMatchObject({
      ok: true,
      data: {
        status: "draft",
        storeUrl: "https://harbor-pine-coffee-abc123.agentwired.test",
        adminUrl: "https://agentwired.test/t/harbor-pine-coffee-abc123/admin",
        nextStep: expect.stringMatching(/still private: the owner reviews it.*publishes it at https:\/\/agentwired\.test\/t\/harbor-pine-coffee-abc123\/admin/),
      },
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://agentwired.test/api/integrations/perkos/stores");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer service-token-for-tests");
  });

  it("tells changes waiting in a public store apart from a new store", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ store: {
      name: args.name, status: "published", storeUrl: "https://store.test", adminUrl: "https://store.test/admin", catalogUrl: "https://store.test/catalog", tenantId: "store-1", pendingChanges: true,
    } }), { status: 200 })));
    const result = await createStorefront.run({ args, ctx: ctx(EVM) });
    expect(result).toMatchObject({ ok: true, data: { status: "published", pendingChanges: true, nextStep: expect.stringContaining("these changes are waiting") } });
  });

  it("keeps assignment context out of the AgentWired request", () => {
    const body = buildStorefrontRequest({ ...args, taskContext }, EVM);
    expect(body).not.toHaveProperty("taskContext");
  });

  it("passes AgentWired's error back to the agent", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "at least one item is required" }), { status: 400 })));
    const result = await createStorefront.run({ args, ctx: ctx(EVM) });
    expect(result).toMatchObject({ ok: false, errorClass: "BAD_INPUT", message: "at least one item is required" });
  });
});
