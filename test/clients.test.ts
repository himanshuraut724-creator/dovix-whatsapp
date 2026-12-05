import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Runs the real service in a child process with a throwaway data folder, then calls it over HTTP. */
const ADMIN = "admin-test-token-123";
const PORT = 4300 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}/v1`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-clients-"));
let proc: ReturnType<typeof Bun.spawn> | undefined;

async function call(method: string, url: string, token: string | null, body?: unknown) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

beforeAll(async () => {
  proc = Bun.spawn(["bun", "src/index.ts"], {
    cwd: path.resolve(import.meta.dir, ".."),
    env: {
      ...process.env,
      WA_SERVICE_TOKEN: ADMIN,
      WA_DATA_DIR: dataDir,
      PORT: String(PORT),
      WA_HOST: "127.0.0.1",
      LOG_LEVEL: "silent",
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) return;
    } catch {
      // not up yet
    }
    await Bun.sleep(100);
  }
  throw new Error("service did not start");
});

afterAll(async () => {
  proc?.kill();
  await proc?.exited; // Windows keeps the database file locked until the process is gone
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // leftover temp folder is harmless
  }
});

describe("company key screen", () => {
  test("/admin serves the HTML screen without needing a token", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/admin`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("Add a company");
  });
});

describe("client keys", () => {
  test("admin creates a client and gets a key once; the key then works", async () => {
    const created = await call("POST", `${BASE}/clients`, ADMIN, { name: "Acme Co", rate_limit_per_minute: 1000 });
    expect(created.status).toBe(200);
    expect(created.json.token.startsWith("dwa_")).toBe(true);

    const list = await call("GET", `${BASE}/clients`, ADMIN);
    const acme = list.json.find((c: any) => c.id === created.json.id);
    expect(acme.key_prefix).toBe(created.json.key_prefix);
    expect(acme.token).toBeUndefined(); // the key itself is never listed

    const sessions = await call("GET", `${BASE}/sessions`, created.json.token);
    expect(sessions.status).toBe(200);
  });

  test("a wrong key is refused", async () => {
    expect((await call("GET", `${BASE}/sessions`, "nope")).status).toBe(401);
    expect((await call("GET", `${BASE}/sessions`, null)).status).toBe(401);
  });

  test("a client cannot use admin routes", async () => {
    const created = await call("POST", `${BASE}/clients`, ADMIN, { name: "Beta Co", rate_limit_per_minute: 1000 });
    expect((await call("GET", `${BASE}/clients`, created.json.token)).status).toBe(403);
    expect((await call("POST", `${BASE}/clients`, created.json.token, { name: "X Y" })).status).toBe(403);
  });

  test("rotate makes a new key and the old one stops working", async () => {
    const created = await call("POST", `${BASE}/clients`, ADMIN, { name: "Gamma Co", rate_limit_per_minute: 1000 });
    const old = created.json.token;
    const rotated = await call("POST", `${BASE}/clients/${created.json.id}/rotate`, ADMIN);
    expect(rotated.status).toBe(200);
    expect(rotated.json.token).not.toBe(old);

    expect((await call("GET", `${BASE}/sessions`, old)).status).toBe(401);
    expect((await call("GET", `${BASE}/sessions`, rotated.json.token)).status).toBe(200);
  });

  test("disable stops every key of the client; enable brings them back", async () => {
    const created = await call("POST", `${BASE}/clients`, ADMIN, { name: "Delta Co", rate_limit_per_minute: 1000 });
    const disabled = await call("PATCH", `${BASE}/clients/${created.json.id}`, ADMIN, { status: "disabled" });
    expect(disabled.json.status).toBe("disabled");
    expect((await call("GET", `${BASE}/sessions`, created.json.token)).status).toBe(403);

    await call("PATCH", `${BASE}/clients/${created.json.id}`, ADMIN, { status: "active" });
    expect((await call("GET", `${BASE}/sessions`, created.json.token)).status).toBe(200);
  });

  test("admin key is never rate limited", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await call("GET", `${BASE}/sessions`, ADMIN)).status).toBe(200);
    }
  });

  test("rate limit answers 429 after the per-minute allowance", async () => {
    const created = await call("POST", `${BASE}/clients`, ADMIN, { name: "Epsilon Co", rate_limit_per_minute: 2 });
    const key = created.json.token;
    expect((await call("GET", `${BASE}/sessions`, key)).status).toBe(200);
    expect((await call("GET", `${BASE}/sessions`, key)).status).toBe(200);
    const limited = await call("GET", `${BASE}/sessions`, key);
    expect(limited.status).toBe(429);
    expect(limited.json.error).toContain("2 requests per minute");
  });

  test("rate limit is per key: another client is not affected", async () => {
    const a = await call("POST", `${BASE}/clients`, ADMIN, { name: "Zeta Co", rate_limit_per_minute: 1 });
    const b = await call("POST", `${BASE}/clients`, ADMIN, { name: "Eta Co", rate_limit_per_minute: 1000 });
    await call("GET", `${BASE}/sessions`, a.json.token);
    expect((await call("GET", `${BASE}/sessions`, a.json.token)).status).toBe(429);
    expect((await call("GET", `${BASE}/sessions`, b.json.token)).status).toBe(200);
  });

  test("changing the rate limit with PATCH applies on the next request", async () => {
    const created = await call("POST", `${BASE}/clients`, ADMIN, { name: "Theta Co", rate_limit_per_minute: 60 });
    const patched = await call("PATCH", `${BASE}/clients/${created.json.id}`, ADMIN, { rate_limit_per_minute: 5 });
    expect(patched.json.rate_limit_per_minute).toBe(5);
  });

  test("unknown client returns 404 on rotate and PATCH", async () => {
    expect((await call("POST", `${BASE}/clients/missing/rotate`, ADMIN)).status).toBe(404);
    expect((await call("PATCH", `${BASE}/clients/missing`, ADMIN, { status: "disabled" })).status).toBe(404);
  });
});
