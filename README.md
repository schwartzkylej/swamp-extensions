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
scripts/gate.sh                     # gate every package under packages/
scripts/gate.sh packages/github     # gate one package
scripts/gate_test.sh                # prove the gate rejects testdata/bad
```

CI runs the same gate on each pull request. A merge to `main` publishes every package whose version isn't on the registry yet, then fails unless the registry's own grade is A.
