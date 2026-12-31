/**
 * Manage one GitHub repository from swamp. `ensure` creates the repository
 * when it is missing and refuses to change the visibility of one that exists,
 * `setSecret` writes a GitHub Actions secret (repository or environment)
 * sealed with GitHub's public key, `ensureRuleset` creates or updates a branch
 * ruleset, `ensureEnvironment` keeps a deployment environment open to listed
 * branches only, and `sync` refreshes the stored repository record. Calls go
 * to the GitHub REST API with `fetch`; the token comes from a vault.
 *
 * @module
 */
import { z } from "npm:zod@4";
import sodium from "npm:libsodium-wrappers@0.8.4";

const API = "https://api.github.com";
const API_VERSION = "2026-03-10";

const GlobalArgsSchema = z.object({
  owner: z.string().regex(/^[A-Za-z0-9-]+$/).describe(
    "User or organization that owns the repository",
  ),
  name: z.string().regex(/^(?!\.\.?$)[A-Za-z0-9._-]+$/).describe(
    "Repository name, without the owner",
  ),
  token: z.string().min(1).meta({
    sensitive: true,
    description: "GitHub token with admin rights on the repository",
  }),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const Visibility = z.enum(["public", "private", "internal"]);

const RepoSchema = z.object({
  id: z.number().int(),
  fullName: z.string(),
  visibility: Visibility,
  defaultBranch: z.string(),
  htmlUrl: z.string(),
});
type Repo = z.infer<typeof RepoSchema>;

const SecretSchema = z.object({
  name: z.string(),
  environment: z.string().optional(),
  updatedAt: z.iso.datetime(),
});

const RulesetSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  branch: z.string(),
  requiredChecks: z.array(z.string()),
});

const EnvironmentSchema = z.object({
  name: z.string(),
  branches: z.array(z.string()),
});

// Used in data instance names and URL paths, so keep it filesystem-safe.
const SafeName = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);

// A full ref would be prefixed again, as refs/heads/refs/heads/main. GitHub
// reads * ? [ \ as patterns; git forbids them in branch names.
const BranchName = z.string().min(1).regex(
  /^(?!refs\/)/,
  "Pass the short branch name, such as main, not a full ref such as refs/heads/main",
).regex(/^[^*?[\\]*$/, "Pass a branch name, not a pattern: no * ? [ or \\");

const EnsureArgs = z.object({
  visibility: z.enum(["public", "private"]).describe(
    "Visibility the repository must have; used when creating it",
  ),
  description: z.string().optional().describe(
    "Description set when the repository is created",
  ),
});

const SetSecretArgs = z.object({
  // GitHub: letters, digits and underscores, not starting with a digit or GITHUB_.
  name: z.string().regex(/^(?!GITHUB_)[A-Z_][A-Z0-9_]*$/i).describe(
    "Actions secret name",
  ),
  value: z.string().min(1).meta({
    sensitive: true,
    description: "Secret value; read it from a vault",
  }),
  environment: SafeName.optional().describe(
    "Deployment environment to set the secret in; omit for a repository secret",
  ),
});

const EnsureRulesetArgs = z.object({
  name: SafeName.describe(
    "Ruleset name: letters, digits, hyphens and underscores",
  ),
  branch: BranchName.describe("Branch to protect, such as main"),
  requiredChecks: z.array(z.string().min(1)).default([]).describe(
    "Status check contexts that must pass before a merge; empty leaves any existing check rule as it is",
  ),
});

const EnsureEnvironmentArgs = z.object({
  name: SafeName.describe(
    "Environment name: letters, digits, hyphens and underscores",
  ),
  branches: z.array(BranchName).min(1).describe(
    "Branches allowed to deploy to the environment; all others are refused",
  ),
});

// Rule types ensureRuleset writes; it keeps every other rule as it is.
const MANAGED_RULES = [
  "pull_request",
  "required_status_checks",
  "non_fast_forward",
  "deletion",
];

// GitHub response shapes; zod drops every other field.
const ApiRepo = z.object({
  id: z.number().int(),
  full_name: z.string(),
  visibility: Visibility,
  default_branch: z.string(),
  html_url: z.string(),
});
const ApiUser = z.object({ login: z.string() });
const ApiPublicKey = z.object({ key_id: z.string(), key: z.string() });
const ApiRuleset = z.object({ id: z.number().int(), name: z.string() });
const ApiRulesetDetail = z.object({
  target: z.string(),
  // Kept whole so unmanaged rules go back exactly as GitHub sent them.
  rules: z.array(z.looseObject({ type: z.string() })).default([]),
  conditions: z.unknown().optional(),
  // Only sent to callers with write access to the ruleset.
  bypass_actors: z.array(z.unknown()).optional(),
});
const ApiEnvironment = z.object({
  deployment_branch_policy: z.object({ custom_branch_policies: z.boolean() })
    .nullish(),
  protection_rules: z.array(z.object({
    wait_timer: z.number().int().optional(),
    prevent_self_review: z.boolean().optional(),
    reviewers: z.array(z.object({
      type: z.string(),
      reviewer: z.object({ id: z.number().int() }),
    })).optional(),
  })).default([]),
});
const ApiBranchPolicies = z.object({
  branch_policies: z.array(z.object({
    id: z.number().int(),
    name: z.string(),
    type: z.string().optional(),
  })),
});

type Context = {
  globalArgs: GlobalArgs;
  signal?: AbortSignal;
  logger: { info(message: string, ...args: unknown[]): void };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
};

/** Reads GitHub's error message, and its `errors` details, from a body. */
function errorDetail(text: string): string {
  try {
    const body = JSON.parse(text);
    const details = Array.isArray(body.errors)
      ? body.errors.map((e: unknown) =>
        typeof e === "string"
          ? e
          : (e as { message?: string; code?: string }).message ??
            (e as { code?: string }).code
      )
      : [];
    return [body.message, ...details].filter(Boolean).join("; ");
  } catch {
    return text.slice(0, 200);
  }
}

/**
 * Calls the GitHub REST API and returns the parsed JSON body, or `null` for
 * an empty body. With `allow404`, a 404 also returns `null`. Any other
 * failure throws with the HTTP status and GitHub's message; the token is only
 * ever sent as a header.
 */
async function github(
  ctx: Context,
  method: string,
  path: string,
  body?: unknown,
  allow404 = false,
): Promise<unknown> {
  const res = await fetch(API + path, {
    method,
    headers: {
      Authorization: `Bearer ${ctx.globalArgs.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": API_VERSION,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: ctx.signal,
  });
  const text = await res.text();
  if (allow404 && res.status === 404) return null;
  if (!res.ok) {
    const retry = res.headers.get("retry-after");
    throw new Error(
      `GitHub ${method} ${path} failed: HTTP ${res.status}: ${
        errorDetail(text)
      }${retry ? ` (retry after ${retry}s)` : ""}`,
    );
  }
  return text ? JSON.parse(text) : null;
}

function repoPath(ctx: Context): string {
  return `/repos/${ctx.globalArgs.owner}/${ctx.globalArgs.name}`;
}

function toRepo(data: unknown): Repo {
  const r = ApiRepo.parse(data);
  return {
    id: r.id,
    fullName: r.full_name,
    visibility: r.visibility,
    defaultBranch: r.default_branch,
    htmlUrl: r.html_url,
  };
}

/** Finds a repository-level ruleset by exact name, reading every page. */
async function findRuleset(
  ctx: Context,
  name: string,
): Promise<{ id: number } | undefined> {
  for (let page = 1;; page++) {
    const list = z.array(ApiRuleset).parse(
      await github(
        ctx,
        "GET",
        `${
          repoPath(ctx)
        }/rulesets?includes_parents=false&per_page=100&page=${page}`,
      ),
    );
    const hit = list.find((r) => r.name === name);
    if (hit || list.length < 100) return hit;
  }
}

/** Lists an environment's deployment branch policies, reading every page. */
async function listBranchPolicies(ctx: Context, envPath: string) {
  const all = [];
  for (let page = 1;; page++) {
    const { branch_policies } = ApiBranchPolicies.parse(
      await github(
        ctx,
        "GET",
        `${envPath}/deployment-branch-policies?per_page=100&page=${page}`,
      ),
    );
    all.push(...branch_policies);
    if (branch_policies.length < 100) return all;
  }
}

/**
 * The `@kschwartz/github/repo` behavior: one instance per GitHub repository.
 * Global arguments name the repository and carry the token; the `repo`,
 * `secret`, `ruleset` and `environment` resources record what the methods
 * last wrote.
 */
export const behavior = {
  type: "@kschwartz/github/repo",
  version: "2026.12.31.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    repo: {
      description: "The repository as GitHub last reported it",
      schema: RepoSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    secret: {
      description: "An Actions secret's name and when it was set; no value",
      schema: SecretSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    ruleset: {
      description: "A branch ruleset this behavior created or updated",
      schema: RulesetSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    environment: {
      description: "A deployment environment and the branches that may deploy",
      schema: EnvironmentSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    ensure: {
      description:
        "Create the repository if it is missing; fail if it exists with another visibility",
      arguments: EnsureArgs,
      execute: async (args: z.infer<typeof EnsureArgs>, ctx: Context) => {
        const { owner, name } = ctx.globalArgs;
        ctx.logger.info("Ensuring {owner}/{name} exists as {visibility}", {
          owner,
          name,
          visibility: args.visibility,
        });
        let live = await github(ctx, "GET", repoPath(ctx), undefined, true);
        if (live === null) {
          const user = ApiUser.parse(await github(ctx, "GET", "/user"));
          const personal = user.login.toLowerCase() === owner.toLowerCase();
          live = personal
            ? await github(ctx, "POST", "/user/repos", {
              name,
              description: args.description,
              private: args.visibility === "private",
            })
            : await github(ctx, "POST", `/orgs/${owner}/repos`, {
              name,
              description: args.description,
              visibility: args.visibility,
            });
          ctx.logger.info("Created {owner}/{name}", { owner, name });
        }
        const repo = toRepo(live);
        if (repo.visibility !== args.visibility) {
          throw new Error(
            `${repo.fullName} is ${repo.visibility}, not ${args.visibility}. ` +
              "ensure never changes visibility: change it on GitHub or change the argument.",
          );
        }
        const handle = await ctx.writeResource("repo", "repo", repo);
        ctx.logger.info("Recorded {fullName} ({visibility})", {
          fullName: repo.fullName,
          visibility: repo.visibility,
        });
        return { dataHandles: [handle] };
      },
    },
    setSecret: {
      description:
        "Create or update a repository or environment Actions secret, sealed with GitHub's public key",
      arguments: SetSecretArgs,
      execute: async (args: z.infer<typeof SetSecretArgs>, ctx: Context) => {
        // GitHub stores secret names in upper case.
        const name = args.name.toUpperCase();
        const env = args.environment;
        // GitHub environment names are case-insensitive; data names are not.
        const envKey = env?.toLowerCase();
        const scope = env ? `environment ${env}` : "the repository";
        const base = env
          ? `${repoPath(ctx)}/environments/${env}/secrets`
          : `${repoPath(ctx)}/actions/secrets`;
        ctx.logger.info("Setting Actions secret {secret} in {scope}", {
          secret: name,
          scope,
        });
        const key = ApiPublicKey.parse(
          await github(ctx, "GET", `${base}/public-key`),
        );
        await sodium.ready;
        const variant = sodium.base64_variants.ORIGINAL;
        const sealed = sodium.to_base64(
          sodium.crypto_box_seal(
            sodium.from_string(args.value),
            sodium.from_base64(key.key, variant),
          ),
          variant,
        );
        await github(ctx, "PUT", `${base}/${name}`, {
          encrypted_value: sealed,
          key_id: key.key_id,
        });
        // Secret names hold no hyphen, so the two name forms cannot collide.
        const handle = await ctx.writeResource(
          "secret",
          envKey ? `secret-${envKey}-${name}` : `secret-${name}`,
          {
            name,
            ...(env ? { environment: env } : {}),
            updatedAt: new Date().toISOString(),
          },
        );
        ctx.logger.info("Set Actions secret {secret} in {scope}", {
          secret: name,
          scope,
        });
        return { dataHandles: [handle] };
      },
    },
    ensureRuleset: {
      description:
        "Create or update a branch ruleset requiring a pull request and any listed status checks, blocking force-push and deletion; other rules are kept",
      arguments: EnsureRulesetArgs,
      execute: async (
        args: z.infer<typeof EnsureRulesetArgs>,
        ctx: Context,
      ) => {
        const { name, branch, requiredChecks } = args;
        // With no checks listed, the check rule is not ours: leave it as it is.
        const managed = requiredChecks.length > 0
          ? MANAGED_RULES
          : MANAGED_RULES.filter((t) => t !== "required_status_checks");
        ctx.logger.info("Ensuring ruleset {name} on {branch}", {
          name,
          branch,
        });
        const body = {
          name,
          target: "branch",
          enforcement: "active",
          conditions: {
            ref_name: { include: [`refs/heads/${branch}`], exclude: [] },
          },
          rules: [
            {
              type: "pull_request",
              parameters: {
                dismiss_stale_reviews_on_push: false,
                require_code_owner_review: false,
                require_last_push_approval: false,
                required_approving_review_count: 0,
                required_review_thread_resolution: false,
              },
            },
            {
              type: "required_status_checks",
              parameters: {
                strict_required_status_checks_policy: false,
                required_status_checks: requiredChecks.map((context) => ({
                  context,
                })),
              },
            },
            { type: "non_fast_forward" },
            { type: "deletion" },
          ].filter((r) => managed.includes(r.type)),
        };
        const existing = await findRuleset(ctx, name);
        let saved;
        if (existing) {
          const path = `${repoPath(ctx)}/rulesets/${existing.id}`;
          const live = ApiRulesetDetail.parse(await github(ctx, "GET", path));
          if (live.target !== "branch") {
            throw new Error(
              `Ruleset ${name} targets ${live.target}, not branch. ` +
                "ensureRuleset changes only branch rulesets: pick another name.",
            );
          }
          const kept = live.rules.filter((r) => !managed.includes(r.type));
          if (kept.length > 0) {
            ctx.logger.info("Keeping unmanaged rules in {name}: {types}", {
              name,
              types: kept.map((r) => r.type).join(", "),
            });
          }
          ctx.logger.info(
            "Replacing {name}'s branch condition and rules {types}; they were {previous}",
            {
              name,
              types: managed.join(", "),
              previous: JSON.stringify({
                conditions: live.conditions,
                rules: live.rules.filter((r) => managed.includes(r.type)),
              }),
            },
          );
          // GitHub's docs do not say an omitted bypass_actors is left alone,
          // so send back the list it returned. A missing list means no write
          // access (the PUT then fails) or an empty list, which stays empty.
          saved = ApiRuleset.parse(
            await github(ctx, "PUT", path, {
              ...body,
              rules: [...body.rules, ...kept],
              ...(live.bypass_actors
                ? { bypass_actors: live.bypass_actors }
                : {}),
            }),
          );
        } else {
          saved = ApiRuleset.parse(
            await github(ctx, "POST", `${repoPath(ctx)}/rulesets`, body),
          );
        }
        const handle = await ctx.writeResource("ruleset", `ruleset-${name}`, {
          id: saved.id,
          name,
          branch,
          requiredChecks,
        });
        ctx.logger.info("{action} ruleset {name} ({id})", {
          action: existing ? "Updated" : "Created",
          name,
          id: saved.id,
        });
        return { dataHandles: [handle] };
      },
    },
    ensureEnvironment: {
      description:
        "Create or update a deployment environment that only the listed branches can deploy to",
      arguments: EnsureEnvironmentArgs,
      execute: async (
        args: z.infer<typeof EnsureEnvironmentArgs>,
        ctx: Context,
      ) => {
        const { name } = args;
        const branches = [...new Set(args.branches)];
        const envPath = `${repoPath(ctx)}/environments/${name}`;
        ctx.logger.info("Ensuring environment {name} for {branches}", {
          name,
          branches: branches.join(", "),
        });
        const raw = await github(ctx, "GET", envPath, undefined, true);
        const live = raw === null ? null : ApiEnvironment.parse(raw);
        if (!live?.deployment_branch_policy?.custom_branch_policies) {
          // GitHub's docs do not say an omitted field is left alone on update,
          // so send back the reviewers and wait timer it returned.
          const body: Record<string, unknown> = {
            deployment_branch_policy: {
              protected_branches: false,
              custom_branch_policies: true,
            },
          };
          for (const rule of live?.protection_rules ?? []) {
            if (rule.wait_timer !== undefined) {
              body.wait_timer = rule.wait_timer;
            }
            if (rule.reviewers) {
              body.reviewers = rule.reviewers.map((r) => ({
                type: r.type,
                id: r.reviewer.id,
              }));
              body.prevent_self_review = rule.prevent_self_review;
            }
          }
          await github(ctx, "PUT", envPath, body);
          ctx.logger.info("{action} environment {name} with custom branches", {
            action: live ? "Updated" : "Created",
            name,
          });
        }
        const policies = await listBranchPolicies(ctx, envPath);
        const wanted = (p: { name: string; type?: string }) =>
          p.type !== "tag" && branches.includes(p.name);
        const have = new Set(policies.filter(wanted).map((p) => p.name));
        const extra = policies.filter((p) => !wanted(p));
        const missing = branches.filter((b) => !have.has(b));
        // Remove first: a failure part-way then leaves fewer branches allowed.
        for (const p of extra) {
          await github(
            ctx,
            "DELETE",
            `${envPath}/deployment-branch-policies/${p.id}`,
          );
        }
        for (const branch of missing) {
          await github(ctx, "POST", `${envPath}/deployment-branch-policies`, {
            name: branch,
            type: "branch",
          });
        }
        ctx.logger.info(
          "Environment {name}: removed [{removed}], added [{added}]",
          {
            name,
            removed: extra.map((p) => `${p.type ?? "branch"}:${p.name}`)
              .join(", "),
            added: missing.join(", "),
          },
        );
        const handle = await ctx.writeResource(
          "environment",
          // GitHub environment names are case-insensitive; data names are not.
          `environment-${name.toLowerCase()}`,
          { name, branches },
        );
        return { dataHandles: [handle] };
      },
    },
    sync: {
      description: "Refresh the stored repository record from GitHub",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Context) => {
        const { owner, name } = ctx.globalArgs;
        ctx.logger.info("Reading {owner}/{name}", { owner, name });
        const live = await github(ctx, "GET", repoPath(ctx), undefined, true);
        if (live === null) {
          throw new Error(
            `${owner}/${name} was not found (HTTP 404). Run ensure, or check that the token can read it.`,
          );
        }
        const repo = toRepo(live);
        const handle = await ctx.writeResource("repo", "repo", repo);
        ctx.logger.info("Recorded {fullName} ({visibility})", {
          fullName: repo.fullName,
          visibility: repo.visibility,
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
