import assert from "node:assert/strict";
import { test } from "node:test";

import { createReadinessCheck } from "./health.ts";
import { readClientIpSettings } from "./security/request.ts";

function setup(query: () => Promise<unknown>) {
  const logs: string[] = [];
  const check = createReadinessCheck({ query, log: (m) => logs.push(m) });
  return { check, logs };
}

test("answers true when the query succeeds", async () => {
  const { check, logs } = setup(async () => ({}));
  assert.equal(await check(), true);
  assert.deepEqual(logs, []);
});

test("answers false and logs the reason once while it stays the same", async () => {
  let message = "connection refused";
  const { check, logs } = setup(async () => {
    throw new Error(message);
  });
  assert.equal(await check(), false);
  assert.equal(await check(), false);
  assert.equal(logs.length, 1);
  message = "password authentication failed";
  assert.equal(await check(), false);
  assert.equal(logs.length, 2);
});

test("logs again after a recovery", async () => {
  let failing = true;
  const { check, logs } = setup(async () => {
    if (failing) throw new Error("down");
  });
  await check();
  failing = false;
  assert.equal(await check(), true);
  failing = true;
  await check();
  assert.equal(logs.length, 2);
});

test("shares one query between concurrent calls", async () => {
  let calls = 0;
  const { check } = setup(async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  const results = await Promise.all(Array.from({ length: 10 }, () => check()));
  assert.equal(calls, 1);
  assert.deepEqual(results, Array(10).fill(true));
});

test("names a missing secret without its value", async () => {
  const { check, logs } = setup(async () => {
    throw new Error(
      "BETTER_AUTH_SECRET must be at least 32 characters in production.",
    );
  });
  await check();
  assert.match(logs[0], /BETTER_AUTH_SECRET/);
});

test("does not log a connection string", async () => {
  const { check, logs } = setup(async () => {
    throw new Error("cannot connect to postgres://user:geheim@host/db");
  });
  await check();
  assert.doesNotMatch(logs[0], /geheim/);
  assert.doesNotMatch(logs[0], /user/);
  assert.match(logs[0], /host\/db/);
});

test("says something useful for an AggregateError with an empty message", async () => {
  const { check, logs } = setup(async () => {
    const refused = Object.assign(new Error(""), { code: "ECONNREFUSED" });
    throw Object.assign(new AggregateError([refused, refused]), {
      code: "ECONNREFUSED",
    });
  });
  assert.equal(await check(), false);
  assert.match(logs[0], /ECONNREFUSED/);
});

test("hides a password that contains an unencoded at sign", async () => {
  const { check, logs } = setup(async () => {
    throw new Error("cannot connect to postgres://u:pa@ss@host/db");
  });
  await check();
  assert.doesNotMatch(logs[0], /pa|ss@|u:/);
  assert.match(logs[0], /host\/db/);
});

test("hides credentials that contain a slash, hash or second at sign", async () => {
  const { check, logs } = setup(async () => {
    throw new Error(
      "cannot connect to postgres://signudoc:a@b/c#d@db:5432/signudoc",
    );
  });
  await check();
  assert.doesNotMatch(logs[0], /signudoc:|a@b|c#d/);
  assert.match(logs[0], /db:5432\/signudoc/);
});

test("uses the first inner error of an AggregateError without an outer code", async () => {
  const inner = Object.assign(new Error(""), { code: "ECONNREFUSED" });
  const { check, logs } = setup(async () => {
    throw new AggregateError([inner, inner]);
  });
  await check();
  assert.match(logs[0], /ECONNREFUSED/);
});

test("uses the inner message when the inner error has no code", async () => {
  const { check, logs } = setup(async () => {
    throw new AggregateError([new Error("socket hang up")]);
  });
  await check();
  assert.match(logs[0], /socket hang up/);
});

test("answers false when the query throws synchronously", async () => {
  const { check, logs } = setup(() => {
    throw new Error("BETTER_AUTH_SECRET is required.");
  });
  assert.equal(await check(), false);
  assert.match(logs[0], /BETTER_AUTH_SECRET/);
});

function clientIpCheck(env: Record<string, string | undefined>) {
  const logs: string[] = [];
  let queries = 0;
  const check = createReadinessCheck({
    query: async () => {
      queries += 1;
    },
    validateConfig: () => readClientIpSettings(env),
    log: (m) => logs.push(m),
  });
  return { check, logs, queries: () => queries };
}

test("is not ready for an invalid TRUSTED_PROXIES and names the reason", async () => {
  const { check, logs, queries } = clientIpCheck({
    CLIENT_IP_HEADER: "x-forwarded-for",
    TRUSTED_PROXIES: "proxy.internal",
  });
  assert.equal(await check(), false);
  assert.equal(queries(), 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /TRUSTED_PROXIES.*proxy\.internal/);
});

test("is not ready for an invalid CLIENT_IP_HEADER", async () => {
  const { check, logs } = clientIpCheck({ CLIENT_IP_HEADER: "x real ip" });
  assert.equal(await check(), false);
  assert.match(logs[0], /CLIENT_IP_HEADER/);
});

test("is ready for valid and for unset client address settings", async () => {
  for (const env of [
    { CLIENT_IP_HEADER: "x-forwarded-for", TRUSTED_PROXIES: "10.0.0.0/8" },
    { CLIENT_IP_HEADER: "x-real-ip" },
    {},
    { VERCEL: "1", TRUSTED_PROXIES: "proxy.internal" },
  ]) {
    const { check, logs, queries } = clientIpCheck(env);
    assert.equal(await check(), true, JSON.stringify(env));
    assert.equal(queries(), 1);
    assert.deepEqual(logs, []);
  }
});
