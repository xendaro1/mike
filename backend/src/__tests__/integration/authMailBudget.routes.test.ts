// Supabase Auth counts every message it sends (sign-up confirmation,
// recovery, email change) against one hourly budget for the whole instance.
// Sign-up and password reset are anonymous, so one mailbox is mailed only a
// few times an hour whatever the client, and a password reset still answers
// the same 204 whatever happened.
//
// The real app.ts limiter stack, with GoTrue replaced by spies on the
// request client. Each test loads a fresh app, so each starts with empty
// limiter stores.
import type express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { auth, budgetClaims, budgetRpc } = vi.hoisted(() => {
  process.env.FRONTEND_URL = "https://app.example.test";
  process.env.SUPABASE_URL = "http://supabase.test.local";
  process.env.SUPABASE_PUBLISHABLE_KEY = "test-publishable-key";
  process.env.SUPABASE_SECRET_KEY = "test-service-key";
  // The per-client limits are not under test: keep them out of the way.
  process.env.RATE_LIMIT_GENERAL_MAX = "10000";
  process.env.RATE_LIMIT_AUTH_EMAIL_MAX = "10000";
  process.env.RATE_LIMIT_AUTH_MAIL_RECIPIENT_MAX_PER_HOUR = "2";
  process.env.RATE_LIMIT_AUTH_MAIL_ANONYMOUS_MAX_PER_HOUR = "10000";
  process.env.RATE_LIMIT_AUTH_MAIL_SIGNUP_MAX_PER_HOUR = "10000";
  return {
    auth: { resetPasswordForEmail: vi.fn(), signUp: vi.fn() },
    budgetClaims: [] as Array<"signup" | "recovery">,
    budgetRpc: vi.fn(),
  };
});

vi.mock("../../lib/authSession", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createRequestSupabase: () => ({ auth }),
}));

vi.mock("../../lib/supabase", () => ({
  createServerSupabase: () => ({ rpc: budgetRpc }),
}));

const origin = "https://app.example.test";
let app: express.Express;
let client = 0;

/** A request from a client address no other request in the test uses. */
function fromNewClient(path: string) {
  client += 1;
  return request(app)
    .post(path)
    .set("Origin", origin)
    .set("X-Forwarded-For", `203.0.113.${client}`);
}

const reset = (email: unknown) => fromNewClient("/auth/password-reset").send({ email });
const signup = (email: string) => fromNewClient("/auth/signup").send({ email });

beforeEach(async () => {
  budgetClaims.length = 0;
  budgetRpc.mockReset().mockImplementation(async (
    name: string,
    args: {
      target_kind: "signup" | "recovery";
      target_anonymous_hourly_limit: number;
      target_signup_hourly_limit: number;
    },
  ) => {
    if (name !== "claim_anonymous_auth_mail_budget") {
      return { data: null, error: new Error(`Unexpected RPC: ${name}`) };
    }
    const signupClaims = budgetClaims.filter((kind) => kind === "signup").length;
    if (
      budgetClaims.length >= args.target_anonymous_hourly_limit ||
      (args.target_kind === "signup" &&
        signupClaims >= args.target_signup_hourly_limit)
    ) {
      return { data: false, error: null };
    }
    budgetClaims.push(args.target_kind);
    return { data: true, error: null };
  });
  vi.resetModules();
  ({ app } = await import("../../app.js"));
  auth.resetPasswordForEmail.mockReset().mockResolvedValue({ data: {}, error: null });
  auth.signUp.mockReset().mockImplementation(async ({ email }: { email: string }) => ({
    data: { user: { id: `user-${email}`, email }, session: null },
    error: null,
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("anonymous authentication mail", () => {
  it("shares one reserved budget across spoofed addresses and preserves recovery capacity", async () => {
    vi.stubEnv("RATE_LIMIT_AUTH_MAIL_ANONYMOUS_MAX_PER_HOUR", "3");
    vi.stubEnv("RATE_LIMIT_AUTH_MAIL_SIGNUP_MAX_PER_HOUR", "2");

    expect((await signup("first@example.test")).status).toBe(201);
    expect((await signup("second@example.test")).status).toBe(201);

    const refusedSignup = await signup("third@example.test");
    expect(refusedSignup.status).toBe(429);
    expect(refusedSignup.body.code).toBe("rate_limited");

    // The sign-up sub-cap leaves the final anonymous reservation for recovery.
    expect((await reset("member@example.test")).status).toBe(204);
    // Exhaustion remains indistinguishable from an accepted reset request.
    expect((await reset("other-member@example.test")).status).toBe(204);

    expect(auth.signUp).toHaveBeenCalledTimes(2);
    expect(auth.resetPasswordForEmail).toHaveBeenCalledTimes(1);
    expect(budgetClaims).toEqual(["signup", "signup", "recovery"]);
    expect(budgetRpc).toHaveBeenCalledWith(
      "claim_anonymous_auth_mail_budget",
      {
        target_kind: "signup",
        target_anonymous_hourly_limit: 3,
        target_signup_hourly_limit: 2,
      },
    );
  });

  it("fails closed without changing password-reset response semantics", async () => {
    budgetRpc.mockResolvedValue({
      data: null,
      error: new Error("budget database unavailable"),
    });

    expect((await signup("new@example.test")).status).toBe(500);
    const recovery = await reset("member@example.test");
    expect(recovery.status).toBe(204);
    expect(recovery.text).toBe("");
    expect(auth.signUp).not.toHaveBeenCalled();
    expect(auth.resetPasswordForEmail).not.toHaveBeenCalled();
  });

  it("mails one address only a few times an hour, whatever the client", async () => {
    const responses = [];
    for (const email of [
      "lawyer@example.test",
      "Lawyer@Example.TEST",
      // A +tag reaches the same mailbox.
      "lawyer+again@example.test",
      " lawyer@example.test ",
    ]) {
      responses.push(await reset(email));
    }

    expect(auth.resetPasswordForEmail).toHaveBeenCalledTimes(2);
    expect(responses.map((response) => response.status)).toEqual([204, 204, 204, 204]);
    // A refused reset answers like one that went through: same status, no
    // body, no header that tells a mailbox's count or when it resets. (A
    // real processed request also sets the reset flow's cookie, which the
    // mocked client here does not.)
    const [sent, , , refused] = responses;
    expect(refused.text).toBe("");
    expect(Object.keys(refused.headers).sort()).toEqual(Object.keys(sent.headers).sort());
    expect(refused.headers["retry-after"]).toBeUndefined();
    expect(Object.keys(refused.headers).filter((name) => name.startsWith("ratelimit"))).toEqual(
      Object.keys(sent.headers).filter((name) => name.startsWith("ratelimit")),
    );
    // Express also routes this spelling to the reset; it is refused alike.
    const respelled = await fromNewClient("/AUTH/Password-Reset/").send({ email: "lawyer@example.test" });
    expect(respelled.status).toBe(204);
    expect(respelled.text).toBe("");
    expect(auth.resetPasswordForEmail).toHaveBeenCalledTimes(2);
    // Another address is untouched.
    await reset("partner@example.test");
    expect(auth.resetPasswordForEmail).toHaveBeenCalledTimes(3);
  });

  it("counts sign-up and recovery mail to one address together", async () => {
    expect((await signup("new@example.test")).status).toBe(201);
    expect((await reset("new@example.test")).status).toBe(204);

    const third = await signup("new@example.test");
    expect(third.status).toBe(429);
    expect(third.body.code).toBe("rate_limited");
    expect((await reset("new@example.test")).status).toBe(204);
    expect(auth.signUp).toHaveBeenCalledTimes(1);
    expect(auth.resetPasswordForEmail).toHaveBeenCalledTimes(1);
  });

  it("does not count sign-ups that were refused, which mailed nobody", async () => {
    // Refused by the sign-up route itself: a disposable address.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const refused = await signup("someone@mailinator.com");
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe("disposable_email");
    }
    // Refused by Auth.
    auth.signUp.mockResolvedValue({
      data: { user: null, session: null },
      error: { status: 422, code: "signup_disabled", message: "Signups not allowed for this instance" },
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await signup("member@example.test")).status).toBe(422);
    }
    expect(auth.signUp).toHaveBeenCalledTimes(3);
    // That mailbox still has its whole hour.
    for (let attempt = 0; attempt < 2; attempt += 1) await reset("member@example.test");
    expect(auth.resetPasswordForEmail).toHaveBeenCalledTimes(2);
  });
});
