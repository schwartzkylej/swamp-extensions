# swamp-extensions

Personal [swamp](https://swamp-club.com) extensions, published to the `@kschwartz` collective.

| Package | What it does |
| --- | --- |
| [`@kschwartz/github`](packages/github) | Ensure a GitHub repository, its Actions secrets and branch rulesets |

## Use

```bash
swamp extension pull @kschwartz/github
```

## Develop

Every package must reach grade A on swamp's quality rubric before it merges:

```bash
swamp extension source add './packages/*'   # once per clone: load the packages into this swamp repo
scripts/gate.sh                     # gate every package under packages/
scripts/gate.sh packages/github     # gate one package
scripts/gate_test.sh                # prove the gate rejects bad packages
```

CI runs the same gate on each pull request with a read-only swamp key. A merge to `main` runs a separate `publish` job, limited to `main` through a GitHub environment that holds the push key. It publishes every package whose version isn't on the registry yet, tags the commit `<package>/v<version>`, and fails unless the registry's own grade is A. A published package that differs from its tag fails the gate until its version is bumped.

`swamp workflow run github-bootstrap` sets up this GitHub repo: the repo itself, the `publish` environment, both swamp keys and the `main` ruleset. It reads the keys and a GitHub token for this repo from 1Password.
