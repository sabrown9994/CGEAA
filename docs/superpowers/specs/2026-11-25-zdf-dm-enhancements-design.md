# ZDF memo enhancements (FINT-17214 gap analysis) — design

**Branch:** `zdf-dm-enhancements` (off `main`@8b6cd0d)
**Source spec:** `/Users/rpinto/Documents/FinSys/Zuora/zdf-output/fint-17214/ZDF-GAP-ANALYSIS-FINT-17214.md` (G1–G8, AC-1…AC-9)
**Status:** approved by user 2026-11-25 (approach A + intQA isolation).

## Intent
A Finance ticket (parent/child memo correction) had to be finished with direct API calls and UI steps
because ZDF could not create standalone memos, post, apply/unapply, set `zuora-version`, report what a
bill run produced, or safely snapshot across tenants. Goal: the whole FINT-17214 flow is reproducible
with `cgeaa zuora` only.

## Goals
AC-1 standalone (charge-based) debit/credit memo create (`--account`, Draft default, autoPay off,
tax lines printed, `_zdf` written even with `-f`); AC-2 `post debit-memo|credit-memo`; AC-3
`apply`/`unapply credit-memo` (invoice or debit-memo target, balance-checked, refuse-don't-cap);
AC-4 global `--zuora-version`/`ZDF_ZUORA_VERSION`; AC-5 bill-run output summary + `list credit-memos|
debit-memos` + readable traversal warnings; AC-6 `pull --output-dir/--force` overwrite protection and
`create -f --map-to`; AC-7 data-query download + presigned-URL redaction + `.gitignore` rule +
errorMessage surfacing + prod-SELECT decision; AC-8 packaging (`cp -R` keeps `.bin` symlinks);
AC-9 every new write: prod needs `--allow-prod-financial` + confirm, prints active env first.

## Non-goals / anti-goals
- No tax-engine fixing (surface it; Draft-first review). No payment-unapply command (AC-3.5 optional:
  refusal message names open balance; manual steps documented). No promotion-pipeline features.
- Anti-goal: any new write verb that can reach Production without the existing financial gate;
  any code path that persists presigned S3 credentials.

## Constraints
- Follow `zdf/CLAUDE.md` conventions (Node16 `.js` imports, Commander `getOrCreate`, Vitest `vi.hoisted`).
- Required dev flow (memory `zdf-dev-flow`): written plan → fresh implementer per task → independent
  reviewer → fix loop → whole-branch review → dedicated adversarial tester → live intQA test.
- **Live testing: intQA only, self-created records only** (recreate StagingUAT fixtures in intQA);
  isolated config (`ZDF_CONFIG_PATH` → intQA-only copy), `ZDF_OUTPUT_DIR` temp dir. **Never modify
  StagingUAT or Production.** Posted memos can't be unposted; minimize and list leftovers.
- `npm run build` + `npm test` green per task.

## Approaches considered
A. One task per AC group in dependency order (AC-4/AC-9 plumbing first; redaction early) — **chosen**:
small reviewable diffs, matches the required flow. B. Split by risk — overlaps groups. C. One big
change — breaks the flow, unreviewable.

## Decisions (builder's calls, user-approved)
- Prod read-only `data-query` SELECT needs no `--yes` (writes nothing to Zuora data); documented + tested.
- User-facing charge shape `productRatePlanChargeId`+`amount`; ZDF maps to `chargeId`+`memoItemAmount`
  on default version, passes through unchanged under `--zuora-version 330.0`.
- `taxItems`/`taxAutoCalculation` in a charge-based body → fail before any network call.
- New verbs `post|apply|unapply` classified as writes → `financial` class for memos in command-policy.

## Left to the builder
File/module layout, exact flag spellings beyond the spec, test fixtures, README wording.

## After code
Update internal docs on this branch (zdf/CLAUDE.md, README-ZDF.md, TODO.md, root CLAUDE.md,
skills/zuora/). External-facing docs are updated only after the user merges to `main`.
