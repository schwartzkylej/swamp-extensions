import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import {
  createModelTestContext,
  withMockedFetch,
} from "jsr:@swamp-club/swamp-testing@0.20261229.102";
import sodium from "npm:libsodium-wrappers@0.9.0";
import { behavior } from "./repo.ts";

const TOKEN = "test-token-not-real";
const globalArgs = {
  owner: "example-user",
  name: "example-repo",
  token: TOKEN,
};
const REPO = "/repos/example-user/example-repo";

const apiRepo = (visibility = "public") => ({
  id: 42,
  full_name: "example-user/example-repo",
  visibility,
  default_branch: "main",
  html_url: "https://github.com/example-user/example-repo",
  private: visibility !== "public",
});

type Route = (req: Request) => Response | Promise<Response>;

/** Routes "METHOD /path?query" to a handler; anything else is a 599. */
function router(routes: Record<string, Route>) {
  return (req: Request) => {
    const url = new URL(req.url);
    const route = routes[`${req.method} ${url.pathname}${url.search}`];
    return route
      ? route(req)
      : new Response(`unexpected ${req.method} ${url}`, { status: 599 });
  };
}

const notFound = () => Response.json({ message: "Not Found" }, { status: 404 });

Deno.test("ensure records an existing repo with matching visibility", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  const { calls } = await withMockedFetch(
    router({ [`GET ${REPO}`]: () => Response.json(apiRepo("public")) }),
    () => behavior.methods.ensure.execute({ visibility: "public" }, context),
  );
  assertEquals(calls.length, 1);
  assertEquals(calls[0].headers["authorization"], `Bearer ${TOKEN}`);
  assertEquals(calls[0].headers["accept"], "application/vnd.github+json");
  assert(calls[0].headers["x-github-api-version"]);
  const [written] = getWrittenResources();
  assertEquals(written.specName, "repo");
  assertEquals(written.name, "repo");
  assertEquals(written.data, {
    id: 42,
    fullName: "example-user/example-repo",
    visibility: "public",
    defaultBranch: "main",
    htmlUrl: "https://github.com/example-user/example-repo",
  });
});

Deno.test("ensure creates a missing repo under the authenticated user", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  let created: unknown;
  await withMockedFetch(
    router({
      [`GET ${REPO}`]: notFound,
      "GET /user": () => Response.json({ login: "Example-User" }),
      "POST /user/repos": async (req) => {
        created = await req.json();
        return Response.json(apiRepo("private"), { status: 201 });
      },
    }),
    () =>
      behavior.methods.ensure.execute(
        { visibility: "private", description: "demo" },
        context,
      ),
  );
  assertEquals(created, {
    name: "example-repo",
    description: "demo",
    private: true,
  });
  assertEquals(getWrittenResources()[0].data.visibility, "private");
});

Deno.test("ensure creates a missing repo in an organization", async () => {
  const { context } = createModelTestContext({ globalArgs });
  let created: unknown;
  await withMockedFetch(
    router({
      [`GET ${REPO}`]: notFound,
      "GET /user": () => Response.json({ login: "someone-else" }),
      "POST /orgs/example-user/repos": async (req) => {
        created = await req.json();
        return Response.json(apiRepo("public"), { status: 201 });
      },
    }),
    () => behavior.methods.ensure.execute({ visibility: "public" }, context),
  );
  assertEquals(created, { name: "example-repo", visibility: "public" });
});

Deno.test("ensure throws on a visibility mismatch and changes nothing", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  const { calls } = await withMockedFetch(
    router({ [`GET ${REPO}`]: () => Response.json(apiRepo("private")) }),
    () =>
      assertRejects(
        () =>
          behavior.methods.ensure.execute({ visibility: "public" }, context),
        Error,
        "is private, not public",
      ),
  );
  assertEquals(calls.map((c) => c.method), ["GET"]);
  assertEquals(getWrittenResources(), []);
});

Deno.test("ensure reports status and GitHub's message, never the token", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withMockedFetch(
    router({
      [`GET ${REPO}`]: () =>
        Response.json({ message: "Bad credentials" }, {
          status: 401,
          headers: { "retry-after": "30" },
        }),
    }),
    async () => {
      const err = await assertRejects(() =>
        behavior.methods.ensure.execute({ visibility: "public" }, context)
      ) as Error;
      assertStringIncludes(err.message, "HTTP 401: Bad credentials");
      assertStringIncludes(err.message, "retry after 30s");
      assert(!err.message.includes(TOKEN));
    },
  );
  assertEquals(getWrittenResources(), []);
});

Deno.test("setSecret seals the value and records only name and time", async () => {
  await sodium.ready;
  const keys = sodium.crypto_box_keypair();
  const variant = sodium.base64_variants.ORIGINAL;
  const value = "s3cret-value-for-test";
  const { context, getWrittenResources, getLogs } = createModelTestContext({
    globalArgs,
  });
  let put: { encrypted_value: string; key_id: string } | undefined;
  const { calls } = await withMockedFetch(
    router({
      [`GET ${REPO}/actions/secrets/public-key`]: () =>
        Response.json({
          key_id: "key-1",
          key: sodium.to_base64(keys.publicKey, variant),
        }),
      [`PUT ${REPO}/actions/secrets/SWAMP_API_KEY`]: async (req) => {
        put = await req.json();
        return new Response(null, { status: 201 });
      },
    }),
    () =>
      behavior.methods.setSecret.execute(
        { name: "swamp_api_key", value },
        context,
      ),
  );
  assert(put);
  assertEquals(put.key_id, "key-1");
  const opened = sodium.crypto_box_seal_open(
    sodium.from_base64(put.encrypted_value, variant),
    keys.publicKey,
    keys.privateKey,
  );
  assertEquals(sodium.to_string(opened), value);

  const [written] = getWrittenResources();
  assertEquals(written.specName, "secret");
  assertEquals(written.name, "secret-SWAMP_API_KEY");
  assertEquals(Object.keys(written.data).sort(), ["name", "updatedAt"]);
  assertEquals(written.data.name, "SWAMP_API_KEY");
  assert(!JSON.stringify(getWrittenResources()).includes(value));
  assert(!JSON.stringify(getLogs()).includes(value));
  assert(calls.every((c) => !c.url.includes(value)));
});

Deno.test("setSecret fails before writing when the public key is unavailable", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  const { calls } = await withMockedFetch(
    router({
      [`GET ${REPO}/actions/secrets/public-key`]: () =>
        Response.json({ message: "Resource not accessible by integration" }, {
          status: 403,
        }),
    }),
    () =>
      assertRejects(
        () =>
          behavior.methods.setSecret.execute(
            { name: "SWAMP_API_KEY", value: "x" },
            context,
          ),
        Error,
        "HTTP 403: Resource not accessible by integration",
      ),
  );
  assertEquals(calls.length, 1);
  assertEquals(getWrittenResources(), []);
});

Deno.test("setSecret rejects names GitHub does not allow", () => {
  const schema = behavior.methods.setSecret.arguments;
  assert(!schema.safeParse({ name: "GITHUB_TOKEN", value: "x" }).success);
  assert(!schema.safeParse({ name: "1BAD", value: "x" }).success);
  assert(!schema.safeParse({ name: "A/B", value: "x" }).success);
  assert(schema.safeParse({ name: "DEPLOY_KEY", value: "x" }).success);
});

const rulesetArgs = {
  name: "protect-main",
  branch: "main",
  requiredChecks: ["gate"],
};
const LIST = `${REPO}/rulesets?includes_parents=false&per_page=100`;

Deno.test("ensureRuleset creates a ruleset when none has the name", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  let sent: Record<string, unknown> | undefined;
  await withMockedFetch(
    router({
      [`GET ${LIST}&page=1`]: () => Response.json([{ id: 1, name: "other" }]),
      [`POST ${REPO}/rulesets`]: async (req) => {
        sent = await req.json();
        return Response.json({ id: 7, name: "protect-main" }, { status: 201 });
      },
    }),
    () => behavior.methods.ensureRuleset.execute(rulesetArgs, context),
  );
  assert(sent);
  assertEquals(sent.target, "branch");
  assertEquals(sent.enforcement, "active");
  assertEquals(sent.conditions, {
    ref_name: { include: ["refs/heads/main"], exclude: [] },
  });
  const rules = sent.rules as Array<{ type: string; parameters?: unknown }>;
  assertEquals(rules.map((r) => r.type), [
    "pull_request",
    "required_status_checks",
    "non_fast_forward",
    "deletion",
  ]);
  assertEquals(rules[1].parameters, {
    strict_required_status_checks_policy: false,
    required_status_checks: [{ context: "gate" }],
  });
  const [written] = getWrittenResources();
  assertEquals(written.specName, "ruleset");
  assertEquals(written.name, "ruleset-protect-main");
  assertEquals(written.data, { id: 7, ...rulesetArgs });
});

Deno.test("ensureRuleset updates a ruleset found on a later page", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  const fullPage = Array.from({ length: 100 }, (_, i) => ({
    id: 100 + i,
    name: `r${i}`,
  }));
  const { calls } = await withMockedFetch(
    router({
      [`GET ${LIST}&page=1`]: () => Response.json(fullPage),
      [`GET ${LIST}&page=2`]: () =>
        Response.json([{ id: 9, name: "protect-main" }]),
      [`PUT ${REPO}/rulesets/9`]: () =>
        Response.json({ id: 9, name: "protect-main" }),
    }),
    () => behavior.methods.ensureRuleset.execute(rulesetArgs, context),
  );
  assertEquals(calls.map((c) => c.method), ["GET", "GET", "PUT"]);
  assertEquals(getWrittenResources()[0].data.id, 9);
});

Deno.test("ensureRuleset surfaces GitHub's validation errors", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withMockedFetch(
    router({
      [`GET ${LIST}&page=1`]: () => Response.json([]),
      [`POST ${REPO}/rulesets`]: () =>
        Response.json({
          message: "Validation Failed",
          errors: ["Invalid rule 'required_status_checks'"],
        }, { status: 422 }),
    }),
    () =>
      assertRejects(
        () => behavior.methods.ensureRuleset.execute(rulesetArgs, context),
        Error,
        "HTTP 422: Validation Failed; Invalid rule 'required_status_checks'",
      ),
  );
  assertEquals(getWrittenResources(), []);
});

Deno.test("sync refreshes the repo record", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  const { calls } = await withMockedFetch(
    router({ [`GET ${REPO}`]: () => Response.json(apiRepo("public")) }),
    () => behavior.methods.sync.execute({}, context),
  );
  assertEquals(calls.map((c) => c.method), ["GET"]);
  assertEquals(
    getWrittenResources()[0].data.fullName,
    "example-user/example-repo",
  );
});

Deno.test("sync throws when the repo is gone", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withMockedFetch(
    router({ [`GET ${REPO}`]: notFound }),
    () =>
      assertRejects(
        () => behavior.methods.sync.execute({}, context),
        Error,
        "was not found (HTTP 404)",
      ),
  );
  assertEquals(getWrittenResources(), []);
});
