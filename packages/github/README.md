# @kschwartz/github

Manage one GitHub repository from swamp. The `@kschwartz/github/repo` behavior
holds a repository's owner, name and token once, and gives you five methods:

| Method              | What it does                                                                                                                                                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ensure`            | Creates the repository if it is missing. If it exists with a different visibility, the method fails: it never changes visibility.                                                                                                                 |
| `setSecret`         | Creates or updates a GitHub Actions secret, in the repository or, with `environment`, in a deployment environment. The value is sealed with GitHub's public key before it is sent, and only the secret's name and the time it was set are stored. |
| `ensureRuleset`     | Creates or updates a branch ruleset, matched by name, that requires a pull request and any status checks you list, and blocks force-pushes and deletion of the branch. Other rules in the ruleset are kept.                                       |
| `ensureEnvironment` | Creates or updates a deployment environment that only the branches you list can deploy to, adding and removing branch policies to match.                                                                                                          |
| `sync`              | Reads the repository again and refreshes the stored `repo` record. It changes nothing on GitHub.                                                                                                                                                  |

Calls go straight to the GitHub REST API with `fetch`. The only dependency is
`libsodium-wrappers`, used to seal secrets.

## Install

```sh
swamp extension pull @kschwartz/github
```

## Set up a repository

Keep the token in a vault and refer to it with `vault.get`. This example reads
it from a 1Password vault by item title:

```sh
swamp behavior create @kschwartz/github/repo my-repo \
  --global-arg owner=example-user \
  --global-arg name=example-repo \
  --global-arg 'token=${{ vault.get(onepassword, "op://Private/<item title>/<field>") }}' \
  --json
```

The token needs admin rights on the repository: a fine-grained token with
Administration, Secrets and Environments read and write, and Actions read (to
read environments and their branch policies), or a classic token with the `repo`
scope. Creating a repository in an organization also needs permission to create
repositories there.

## Run the methods

```sh
swamp behavior run my-repo ensure --input visibility=public \
  --input 'description=Example repository' --json

swamp behavior run my-repo setSecret --input name=DEPLOY_KEY \
  --input 'value=${{ vault.get(onepassword, "op://Private/<item title>/<field>") }}' \
  --json

swamp behavior run my-repo ensureRuleset --input name=protect-main \
  --input branch=main --input 'requiredChecks:json=["gate"]' --json

swamp behavior run my-repo ensureEnvironment --input name=publish \
  --input 'branches:json=["main"]' --json

swamp behavior run my-repo setSecret --input name=DEPLOY_KEY \
  --input environment=publish \
  --input 'value=${{ vault.get(onepassword, "op://Private/<item title>/<field>") }}' \
  --json
```

Each method writes one record, which a workflow can read with CEL:

| Resource      | Data name                                         | Fields                                                                         |
| ------------- | ------------------------------------------------- | ------------------------------------------------------------------------------ |
| `repo`        | `repo`                                            | `id`, `fullName`, `visibility`, `defaultBranch`, `htmlUrl`                     |
| `secret`      | `secret-<NAME>`, or `secret-<environment>-<NAME>` | `name`, `environment` (environment secrets only), `updatedAt`; never the value |
| `ruleset`     | `ruleset-<name>`                                  | `id`, `name`, `branch`, `requiredChecks`                                       |
| `environment` | `environment-<name>`                              | `name`, `branches`                                                             |

```yaml
url: ${{ data.latest("my-repo", "repo").attributes.htmlUrl }}
```

## Behavior details

- `ensure` decides where to create a missing repository by asking GitHub who the
  token belongs to. If that login is the owner, it creates a personal
  repository; otherwise it creates the repository in the owner organization. The
  description applies only when the repository is created.
- A 404 on a private repository can also mean the token cannot see it. If
  `ensure` then fails to create it with "name already exists", check the token's
  access.
- `setSecret` upper-cases the name, as GitHub does. Names may hold letters,
  digits and underscores, must not start with a digit, and must not start with
  `GITHUB_`.
- Branch arguments take the short name, such as `main`. A full ref such as
  `refs/heads/main` is rejected, and so are the pattern characters `*`, `?`, `[`
  and `\`, which git does not allow in branch names.
- `ensureRuleset` requires a pull request with no approvals (so a solo
  maintainer can merge) and does not require branches to be up to date. On
  update it replaces its own four rule types and the branch condition (and logs
  their previous values), keeps every other rule (and logs their types), and
  sends the existing bypass actors back unchanged. Hand edits to those four
  rules, such as a higher approval count, are overwritten. It refuses to touch a
  same-named ruleset that targets tags or pushes. Rulesets inherited from an
  organization are never matched or changed.
- `requiredChecks` may be empty or left out, for a repository with no CI yet.
  The ruleset then requires only a pull request, and a status check rule
  already in it is kept as it is rather than replaced.
- `ensureEnvironment` sets the environment's deployment branch policy to
  "selected branches" only when it is not already, and then keeps the reviewers
  and wait timer it had. It then deletes every branch or tag policy not in
  `branches` before adding the missing ones, and logs both lists. Environment
  names, like ruleset names, may hold letters, digits, hyphens and underscores.
  GitHub treats environment names case-insensitively, so the `environment-` and
  environment `secret-` data names use the lower-cased environment name.
- `setSecret` with `environment` needs the environment to exist; run
  `ensureEnvironment` first.
- Errors carry the HTTP status, GitHub's message and, when GitHub sends one, the
  `Retry-After` delay. Methods do not retry; re-run the method or the workflow
  step.
- There is no delete method. Delete a repository on GitHub.

## License

MIT. See LICENSE.
