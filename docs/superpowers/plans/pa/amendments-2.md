# PA-1 — amendments round 2 (adopted verbatim) and agreement record

- Source: `plan-review-2.md` (Sol, round 2, convergence): `VERDICT: CHANGES REQUIRED` with ONE BLOCKING item
  (R2-1) carrying exact binding replacement text, one OPTIONAL note (R2-2); findings 1–5, 7, 8 and O1 confirmed fixed.
- Opus re-checked R2-1: `SIGNUP_IP_LIMIT = 5` (`apps/admin/src/http/public-merchant-routes.ts:62`); the round-1
  self-test's seventh request from `10.0.0.1` was only that address's second attempt. Sol's probe output
  `[201×10, 429]` matches. Opus error, accepted.
- Adopted blocks:
  - Plan `### Task 2` → `**Amendments round 2 (binding)**`, first bullet group: Sol's R2-1 replacement text, verbatim
    (helper self-test + extra T2 command). Second bullet: Sol's confirmed-fix note 2 (`ownerEmailsOf([row.id])`).
  - Plan `### Task 4` → `**Amendments round 2 (binding)**`: R2-2 accepted as a comment-only note (OPTIONAL; no
    harness change).
- Agreement: per the pipeline rule, adopting the reviewer's binding replacement text verbatim for the only open item,
  with every other finding confirmed fixed and every Opus decision accepted, is agreement by both sides.
  Plan header: `OPUS: AGREED · Sol: AGREED by verbatim adoption`. Execution starts (Phase 3), Task 1 first.
