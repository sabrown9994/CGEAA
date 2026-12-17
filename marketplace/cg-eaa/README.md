# cg-eaa

Claude Code skills for the `cgeaa` CLI (CarGurus Enterprise Applications Automation). The CLI is one
entry point for the three systems EA develops on:

- **Salesforce**: `cgeaa deploy | validate | test | diff | logs | rollback`, a wrapper around the `sf` CLI.
- **Zuora**: `cgeaa zuora ...` (ZDF), which pulls and pushes billing objects (accounts, subscriptions,
  invoices, memos, products, workflows, HTML templates) between tenants.
- **NetSuite**: `cgeaa netsuite ...` (NDF), which deploys a feature branch's SuiteScripts and SDF
  objects to a NetSuite environment, building `deploy.xml` and `manifest.xml` from the git diff.

The plugin teaches Claude how to use these commands safely: which commands write to an environment,
how to confirm the target first, and which environments are off limits.

> **Generated copy: do not edit here.** The source of truth is the
> [CGEAA repository](https://github.com/sabrown9994/CGEAA). This directory is published from CGEAA
> commit `@SOURCE_COMMIT@` by `scripts/publish-plugin.sh`. Make changes in CGEAA and republish; a
> change made only here is overwritten by the next publish.

## Installation

The plugin does not install the CLI. Install both:

1. **The `cgeaa` CLI.** Clone the CGEAA repository and run `./cgeaa-setup`. It puts `cgeaa` on your
   `PATH` and builds the Zuora (`zdf`) and NetSuite (`ndf`) tools.
2. **The plugin**, from the `cg-internal` marketplace:

   ```
   /plugin install cg-eaa@cg-internal
   ```

## Skills

| Skill | Use it for |
|-------|------------|
| `salesforce` | Deploying, validating, testing, diffing and rolling back Salesforce metadata with `cgeaa` |
| `zuora` | Zuora billing development with `cgeaa zuora ...`: pull, edit and push billing objects, memos, bill runs, workflows and HTML templates |
| `netsuite` | NetSuite feature work with `cgeaa netsuite ...`: switching environments, building and deploying a feature-scoped SDF change, importing objects and files |

Claude picks the skill from what you ask, for example "deploy this branch to BRStaging", "pull
Zuora account A-123 from intQA" or "deploy my NetSuite feature to CG-intQA".

## Requirements

- The `cgeaa` CLI (see Installation), on a version that matches this plugin. If a skill names a
  command or flag your CLI does not have, update CGEAA and rerun `./cgeaa-setup`.
- **Salesforce:** the `sf` CLI, authenticated to the orgs you use.
- **Zuora:** Zuora OAuth credentials for each tenant, set up with `cgeaa zuora` (see
  `zdf/README-ZDF.md` in CGEAA).
- **NetSuite:** Oracle's `suitecloud` CLI with authenticated environments, and `cgeaa netsuite setup`
  run once.

## Contributing

Open changes against the CGEAA repository, not this directory. The skills are in `skills/` there,
and this README, `plugin.json` and the changelog are in `marketplace/cg-eaa/`. After the change
merges to CGEAA `main`, the maintainer republishes with `scripts/publish-plugin.sh` and opens a PR
here. The CODEOWNERS are @rpinto and DevX Architecture.
