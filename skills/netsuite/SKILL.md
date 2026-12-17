---
name: netsuite
description: "Use when doing any NetSuite development or customization with the CGEAA `cgeaa netsuite ...` CLI (the bundled NetSuite Development Framework, NDF, which wraps Oracle's SuiteCloud SDK): SuiteScripts (user event, suitelet, map/reduce, scheduled, restlet, client, portlet), SuiteFlow workflows and SDF objects (customscript, customrecord, customrole, saved searches, custom fields/lists). Entry point for NetSuite feature work: switching environments, building a feature-scoped deploy, deploying with dependency auto-resolution and importing objects/files. For SuiteScript/SDF authoring depth use Oracle's `netsuite-*` skills when installed. Trigger on NetSuite, SuiteScript, SuiteCloud, SDF, NDF, `cgeaa netsuite`, vendor bill approval, journal entries, Zip/Brex bill-pay, moving customizations between IntQA, StagingUAT and Production, or work in the FinSys/FinTech `NetSuite/` SDF folder (`src/FileCabinet/SuiteScripts`, `src/Objects`)."
---

# Using NDF (`cgeaa netsuite`)

NDF is a developer CLI that deploys NetSuite SuiteScript + SDF custom objects from a
feature branch to a target environment, auto-generating the `deploy.xml` / `manifest.xml`
from your git diff and resolving object dependencies. It **orchestrates** Oracle's
`suitecloud` CLI — it does not talk to NetSuite over HTTP. Every command is `cgeaa netsuite <args>`.

The SDF project lives in the FinSys/FinTech repo under `NetSuite/` (`src/FileCabinet/SuiteScripts`,
`src/Objects`, `project.json`, `suitecloud.config.js`). NDF runs from anywhere via a configured
project path.

## Before running anything

- Confirm the CLI: `cgeaa netsuite --help`. If `cgeaa` isn't found, tell the user to run the repo's
  `./cgeaa-setup` (or `cd ndf && npm install && npm run build`) — this skill does **not** install it.
- One-time per machine: `cgeaa netsuite setup` writes `netsuite_project_dir` and
  `netsuite_production_auth_id` to `~/.cgeaa/config`. NDF fails fast telling you to run setup if
  either is missing.
- Requires Oracle's `suitecloud` CLI on `$PATH` and authenticated environments
  (`suitecloud account:manageauth --list`). Environments are auth IDs (e.g. `CG-intQA`, `CG-UAT`,
  `CG-Production`).

## Commands

```
cgeaa netsuite envs                         # list environments; marks active (*) and production [PROD]
cgeaa netsuite switch <authId>              # set the active environment (project.json defaultAuthId)
cgeaa netsuite build [--dry-run]            # generate deploy.xml + manifest.xml from the git diff vs main
cgeaa netsuite deploy --target <authId> [--source <authId>] [--base <ref>] [--allow-production] [--auto-import] [--dry-run] [--skip-tests]
cgeaa netsuite pull object <scriptId>       # import a custom object from NetSuite into src/Objects/
cgeaa netsuite pull file <path>             # import a File Cabinet file
```

## Feature-branch workflow

1. On your feature branch, make SuiteScript / object changes in the SDF project.
2. `cgeaa netsuite build --dry-run` to preview the feature-scoped `deploy.xml` / `manifest.xml`
   (built from `git diff main..HEAD`). `build` writes them; commit them so a PR shows the deploy scope.
3. `cgeaa netsuite deploy --target CG-intQA` to deploy to a lower environment. If a changed
   object/script references a custom object that isn't in the project, the deploy resolves it:
   `project:adddependencies` declares what already exists in the target, and for genuinely-absent
   objects NDF imports **only** the SDF-named ones from `--source` (gated — it confirms
   interactively, or needs `--auto-import` in CI) and retries, capped at 10 rounds. Imported object
   XML is left in your working tree to review/commit.
4. Promote to production by **merging to `main`**, then deploying from `main` (not from a feature
   branch). From `main` the diff vs `main` is empty, so scope the merged feature explicitly and
   opt in: `cgeaa netsuite deploy --target CG-Production --base <pre-merge-SHA> --allow-production`.
   **This step needs the user's explicit approval.** Feature work ends at step 3: never run a
   production deploy, or add `--allow-production`, unless the user explicitly asks for this
   production deploy. Show the exact command and the `--base` SHA first, and run it only after
   they say go ahead.

## Safety

- **Production guard:** `deploy --target <prod>` and `switch <prod>` are blocked unless the SDF
  project's git branch is `main`; `deploy` to prod *additionally* requires the explicit
  `--allow-production` opt-in. The guard runs before any auth swap. Production deploys happen from
  `main` after a reviewed merge, with `--base <pre-merge-SHA>` to scope the merged feature.
- **Explicit approval for production:** `--allow-production` is the CLI's opt-in, not the user's
  approval. Never pass it, `switch` to a production environment, or deploy to production without
  the user's explicit go-ahead for that specific deploy, even when the branch is `main` and the
  merge was reviewed.
- `--skip-tests` skips the SuiteCloud Jest hook (requires the project's `suitecloud.config.js` to gate
  on `NDF_SKIP_TESTS`); otherwise the hook runs on every deploy.
- Always confirm the target with `cgeaa netsuite envs` before deploying.

## SuiteScript / SDF authoring depth

For writing or reviewing the SuiteScript and SDF objects themselves (not the deploy workflow), use
Oracle's SuiteCloud development skills when they are installed (the CGEAA repo vendors them under
`skills/netsuite-*`; they are not part of the `cg-eaa` marketplace plugin): `netsuite-sdf-safe-guide` (SDF best practices,
Object XML for all script types, governance), `netsuite-suitescript-records-reference` (record/field
IDs), `netsuite-sdf-roles-and-permissions` (customrole XML, permkey/permlevel),
`netsuite-suitescript-upgrade` (1.0→2.1 migration), `netsuite-owasp-secure-coding`, and
`netsuite-uif-spa-reference`.

## Full reference

For every command, flag, the dependency-resolution loop, and the account model, read
`ndf/README-NDF.md` in the repo.
