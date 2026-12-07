# Local Tutor preview

Run these commands from the repository root.

```powershell
npm.cmd run build
$env:TUTOR_MOCK_INVITE = [guid]::NewGuid().ToString('N')
Set-Clipboard -Value $env:TUTOR_MOCK_INVITE
node server/local-tutor.mjs 8787
```

Use `http://127.0.0.1:8787` and paste the generated invite into the Tutor form. When you select a file, page or line range, chapter, or concept, the Tutor shows that scope. Ask a question, select **Explain this**, or preview an example to review up to four excerpts of at most 400 characters each. Consent applies to the displayed excerpts on that request. Synthetic summaries, examples, and answers display related evidence as incomplete. Citations link to versioned originals. The local study plan is available when evidence is insufficient, the API is disabled, or a request fails.

The course outline is available after the active imported files finish extraction and at least one contains indexed text. The Worker reserves quota and claims one outline attempt per course and material revision in a single transaction. The claim survives daily quota cleanup and includes failed attempts. For a new, authorized request in the same language with the same excerpt fingerprint, the Worker reconstructs the cached outline from citation and label offsets and validates it against the current excerpts. The ledger stores fingerprints and offsets. A cache miss after a claim falls back to the local study plan. The browser derives the revision from its committed course map. The local Worker uses that revision as a key, with origin, invite, consent, and quotas enforced server-side. The Node runner stores its ledger in `server/local-tutor.sqlite` by default. Set `TUTOR_MOCK_DB` to use another SQLite file. Quota records, outline claims, and cached offsets survive a restart that reopens the same file.

Set `TUTOR_MOCK_SCENARIO` before starting the local runner to simulate `400`, `401`, `402`, `403`, `429`, `500`, `503`, `timeout`, `unknown_usage`, `truncated`, `cross_course`, `bad_source`, `bad_quote`, or `refusal`. The mock adapter and fixture share a runtime-generated authorization value only in memory. The tests exercise correct, missing, and incorrect authorization.

## Live access prerequisites

The approved live product model is `ilmu-glm-5.3-flash` through Worker-to-ILMU non-streaming Chat Completions at `https://api.ilmu.ai/v1/chat/completions`. Before enabling a live adapter, the owner must authorize the call, provision a dedicated server-only Worker Secret named `ILMU_PRODUCT_API_KEY`, confirm contest quota and billing eligibility, and manually confirm provider and evaluator access for the review period. Verify that the live path retains admission, consent, atomic quota, source validation, and the local fallback. The checked-in adapter runs in process and the checked-in Worker disables Tutor by default. Public release, learner trials, and contest submission require separate owner confirmation.

External evidence is reserved for a separately authorized opt-in action. Its input is a public query entered explicitly by the user and an external-search consent record. Course context, private excerpts, and course references stay out of that request. Any future results use URL-labeled external evidence alongside separately identified course citations. The current application has no search transport or external-search route.

## V6 course intelligence

The existing `COURSE_ORGANIZATION_MODE=flash` feature switch enables both
`analyze` (ilmu-glm-5.3) and `assistant` (ilmu-glm-5.3-flash). It is a legacy
flag name, not a model override. Keep `ILMU_PRODUCT_API_KEY` server-side.
The V6 operations use a separate SQLite request ledger: max 3 concurrent
reservations, unique request IDs, bounded payloads and timeouts. No fixed daily
request/token limit is applied to V6. Optional `COURSE_AI_TOTAL_TOKEN_LIMIT`
is a cumulative emergency ceiling (0/unset means disabled); configure a finite
ceiling and invite-only access for any publicly reachable preview. Legacy
Tutor/organization operations retain their original admission rules. The
upstream provider limits still apply. Unverified usage is conservatively
recorded at reservation size. A real provider call must be verified locally.
