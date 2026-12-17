# CGEAA — Claude Code Context

## What this repo is

CGEAA (CarGurus Enterprise Applications Automation) is a single CLI entry point for three
independent automation systems:

- **Salesforce** — pure bash, no build step, wraps the `sf` CLI for deploy/validate/test/diff
- **Zuora** — TypeScript CLI (`zdf`) bundled in `zdf/`, syncs billing objects to/from a tenant
- **NetSuite** — TypeScript CLI (`ndf`) bundled in `ndf/`, does feature-scoped SDF deploys by
  orchestrating Oracle's `suitecloud` CLI

All three are invoked through the top-level `cgeaa` binary:

```bash
cgeaa deploy -o BRStaging                      # Salesforce
cgeaa zuora pull account <id>                  # Zuora (ZDF)
cgeaa netsuite deploy --target CG-intQA        # NetSuite (NDF)
```

## Repo layout

```
CGEAA/
├── cgeaa                  # Main bash dispatcher
├── cgeaa-setup            # One-time installer
├── cgeaa-uninstall        # Removes global install
├── cgeaa-lib/             # Bash modules (one per command)
│   ├── zuora.sh           # Zuora dispatch — delegates to the zdf binary
│   ├── netsuite.sh        # NetSuite dispatch — delegates to the ndf binary
│   └── *.sh               # Salesforce modules (deploy, validate, test, logs, diff, …)
├── marketplace/cg-eaa/    # Marketplace-only plugin files (plugin.json, README, CHANGELOG) for cg-eaa
├── scripts/               # Repo maintenance scripts (sync-netsuite-skills.sh, publish-plugin.sh)
├── skills/                # Claude Code skills shipped with the plugin
│   ├── salesforce/        # Team-authored — teaches the `cgeaa` Salesforce CLI
│   ├── zuora/             # Team-authored — teaches `cgeaa zuora ...` (ZDF)
│   ├── netsuite/          # Team-authored — teaches `cgeaa netsuite ...` (NDF)
│   └── netsuite-*/        # Vendored Oracle SuiteCloud dev skills (see NETSUITE-SKILLS.md)
├── zdf/                   # Zuora Development Framework (TypeScript)
│   ├── CLAUDE.md          # ZDF-specific architecture context — read this for ZDF work
│   ├── README-ZDF.md      # Full user-facing reference (commands, endpoints, limitations)
│   ├── bin/zdf.ts         # CLI entry point
│   ├── src/               # Commands, helpers, api, auth
│   └── package.json
└── ndf/                   # NetSuite Development Framework (TypeScript)
    ├── CLAUDE.md          # NDF-specific architecture context — read this for NDF work
    ├── README-NDF.md      # Full user-facing reference (commands, flags, account model)
    ├── TODO.md            # Dev-flow contract, User Roll-out, CI/CD Roadmap
    ├── bin/ndf.ts         # CLI entry point
    ├── src/               # commands/, helpers/
    └── package.json
```

## How the zuora command works

`cgeaa zuora <args>` short-circuits all Salesforce logic (no org detection, no deployment
directory change) and passes every argument verbatim to the `zdf` binary via
`cgeaa-lib/zuora.sh`. If `zdf` is not on `$PATH`, it falls back to building from
`zdf/` automatically.

## How the netsuite command works

`cgeaa netsuite <args>` short-circuits all Salesforce logic and passes every argument verbatim to
the `ndf` binary via `cgeaa-lib/netsuite.sh` (the same pattern as `cgeaa zuora`). If `ndf` is not on
`$PATH`, it falls back to building from `ndf/` automatically. NDF reads `netsuite_project_dir` /
`netsuite_production_auth_id` from `~/.cgeaa/config` (set via `cgeaa netsuite setup`).

## Building ZDF / NDF after TypeScript changes

```bash
cd zdf && npm install && npm run build   # outputs zdf/dist/zdf.js
npm test                                 # vitest — all tests must pass before committing

cd ndf && npm install && npm run build   # outputs ndf/dist/ndf.js
npm test                                 # vitest — all tests must pass before committing
```

## NetSuite (NDF — full CLI, plus vendored Oracle skills)

NetSuite support has **two layers** on the `feature/netsuite-integration` branch:

1. **NDF — the `cgeaa netsuite` CLI** (`ndf/`): a TypeScript CLI that deploys a feature branch's
   SuiteScripts **and** SDF objects to a target environment, auto-generating `deploy.xml` /
   `manifest.xml` from the git diff. Commands: `setup`, `envs`, `switch`, `build [--dry-run]`,
   `deploy --target <authId> [--source <authId>] [--base <ref>] [--allow-production] [--auto-import]
   [--dry-run] [--skip-tests]`, `pull object|file`. Production is reachable only from `main` with
   `--base <pre-merge-SHA> --allow-production`. See `ndf/README-NDF.md` / `ndf/CLAUDE.md` /
   `ndf/TODO.md`.
2. **Vendored Oracle SuiteCloud *Development* skills** (`skills/netsuite-*`): Oracle's agent skills,
   vendored verbatim from [oracle/netsuite-suitecloud-sdk](https://github.com/oracle/netsuite-suitecloud-sdk)
   at a pinned commit (UPL-1.0), teaching the raw `suitecloud` SDK CLI. The team-authored
   `skills/netsuite/` skill teaches the `cgeaa netsuite` workflow and points to these for authoring depth.

- Vendored-skill provenance, the list, and update instructions: [skills/NETSUITE-SKILLS.md](skills/NETSUITE-SKILLS.md)
  (to refresh: bump `PINNED_SHA` in `scripts/sync-netsuite-skills.sh` and re-run).
- The Business User skills (`netsuite-ai-connector-instructions`, `netsuite-finance-analyst`) are
  intentionally excluded.

## Shipping state

ZDF and NDF changes have merged to `main` (PR #19, #20); the `rollout` branch is retained only for NDF
CI/CD testing. NDF's CI/CD now runs on the FinSys repo's `cicd/netsuite` branch:
`.github/workflows/netsuite-deploy-ndf.yml` deploys a feature's scripts **and** objects via
`cgeaa netsuite deploy` on push to `qa`/`staging`/`cicd/netsuite*`, with a per-branch Jest gate,
**scoped test execution** (NDF exports `NDF_CHANGED_SCRIPTS` → the SuiteCloud hook runs
`jest --findRelatedTests`, plus a custom extractor for AMD `define` deps), and production hard-refused;
a companion `netsuite-jest.yml` runs the full suite on every PR. The production/`main` cutover is
deliberately pending approval — see `ndf/CLAUDE.md` "NDF in CI/CD" and `ndf/TODO.md` "CI/CD Roadmap".

ZDF's debit/credit-memo capabilities (FINT-17214) are on the `zdf-dm-enhancements` branch, **pending merge**
to `main`: standalone charge-based `create debit-memo|credit-memo --account`, `post`, `apply`/`unapply
credit-memo`, `list credit-memos|debit-memos`, global `--zuora-version` / `--output-dir` / `--force`, the
bill-run document report, and data-query result download. First live run against intQA 2026-11-25 (findings fixed on the
branch); fixes re-verified live on intQA 2026-11-27 (24/24 checks). See `zdf/CLAUDE.md` and `zdf/README-ZDF.md`; open follow-ups are in
`zdf/TODO.md` "Known limitations / follow-ups".

## Publishing the cg-eaa plugin (cg-internal marketplace)

The team skills reach other CarGurus developers as the internal plugin **`cg-eaa`** in the
`cg-internal` marketplace (`cargurus-eng/cargurus-claude-plugins` on code.cargurus.com, path
`plugins/ea/cg-eaa/`). Since the 2026-12-07 marketplace restriction (`strictKnownMarketplaces`),
`cg-internal` is the only marketplace most developers can install from, so the self-hosted
`.claude-plugin/marketplace.json` in this repo no longer works for anyone else. The root
`.claude-plugin/plugin.json` (`cgeaa`) stays for local development (`claude --plugin-dir .`).

- **CGEAA is the source of truth** (the same model as the Violet plugin): the marketplace copy is
  generated and never edited by hand. Plugin-only files live in `marketplace/cg-eaa/`; the skills are
  `skills/salesforce`, `skills/zuora` and `skills/netsuite` (the `SKILLS` list in
  `scripts/publish-plugin.sh`).
- **Publish only from `main`.** `scripts/publish-plugin.sh <marketplace-clone>` checks that `main`
  matches `origin/main` and builds the copy with `git archive`, so uncommitted files are never
  published. It writes the source commit into the copy's README. `--ref` exists for local testing
  only.
- **Release steps:** in CGEAA, bump `version` in `marketplace/cg-eaa/.claude-plugin/plugin.json` and
  add a `marketplace/cg-eaa/CHANGELOG.md` entry with the skill change; merge to `main`; run the
  script; in the marketplace clone, set the same `version` in the `cg-eaa` entry of
  `.claude-plugin/marketplace.json`, run the validators from its README and open a PR that names
  the CGEAA commit. CODEOWNERS of `/plugins/ea/cg-eaa/` are @rpinto and
  `@cargurus-eng/devx-architecture` (the marketplace requires a team owner on every plugin); a DevX
  Architecture member gives the approving review (an author cannot approve their own PR).
- **Oracle `netsuite-*` skills are not in `cg-eaa`.** They are third-party, so the marketplace only
  accepts them through `external-plugins/` with an AppSec review (`APPROVAL.md`, pinned SHA). Plan:
  vendor them as a separate external plugin at the pinned SHA in `skills/NETSUITE-SKILLS.md`, then
  add it to `dependencies` in `marketplace/cg-eaa/.claude-plugin/plugin.json`, so installing `cg-eaa`
  installs it too.
- **Repository move (pending):** `marketplace/cg-eaa/` still points at `github.com/sabrown9994/CGEAA`
  (`homepage` in `plugin.json`, two links in `README.md`). If the repo moves (proposed:
  `github.com/cargurus-ea/CGEAA`), update those, `README-CGEAA.md`, `zdf/docs/TEAM-GUIDE.md` and
  `ndf/TODO.md`, then republish.

### In-flight work not yet in the marketplace copy

The first publish (`cg-eaa` 1.0.0) is built from `main`. Work that changes the skills on other
branches reaches the marketplace only after it merges to `main` and is republished with a version
bump. As of 2026-12-15:

- `zdf-cross-tenant-hardening` changes `skills/zuora/SKILL.md` (push re-fetch scope, not-found
  handling, memo push-create, counterpart checks and other cross-tenant rules). After it merges:
  bump `cg-eaa` to 1.1.0, add a changelog entry, publish and open a marketplace PR.
- Check any other open branch with `git diff --stat main...<branch> -- skills/salesforce skills/zuora
  skills/netsuite` before assuming the marketplace copy is current.
- Merging such a branch may conflict with the `skills/netsuite/SKILL.md` wording change that came
  with the first publish (the Oracle skills are described as optional, not bundled); keep that
  wording.

## Salesforce bash conventions

- All modules in `cgeaa-lib/` are sourced at startup by `cgeaa`
- Logging helpers: `log_info`, `log_error`, `log_success`, `log_warn` (from `utils.sh`)
- Config: two-layer `key=value` files — `~/.cgeaa/config` (global) + `.cgeaa/config` (project)
- No build step — edit bash files and commit directly
