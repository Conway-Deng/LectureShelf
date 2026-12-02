# Local Tutor preview

Run these commands from the repository root with the pinned Wrangler dependency installed.

```powershell
npm.cmd run build
$env:WRANGLER_SEND_METRICS = 'false'
$tutorMockInvite = [guid]::NewGuid().ToString('N')
Set-Clipboard -Value $tutorMockInvite
npx.cmd --no-install wrangler dev --local --ip 127.0.0.1 --port 8787 --log-level error --show-interactive-dev-session=false --var TUTOR_MODE:local_mock --var "TUTOR_MOCK_INVITE:$tutorMockInvite"
```

Use the origin `http://127.0.0.1:8787` and paste the generated invite into the Tutor form. The Tutor previews up to four active-course excerpts before requesting consent. A successful mock is labeled “Synthetic mock.” Extract a local file to exercise original references. The local study plan is available when the API is disabled or a request fails.

To simulate a provider failure, restart the local command with `--var TUTOR_MOCK_SCENARIO:402` appended. Other scenarios include `400`, `401`, `403`, `429`, `500`, `503`, `timeout`, `unknown_usage`, `truncated`, `cross_course`, and `bad_source`. Duplicate request IDs report ledger status without generating another completion.

The deployment bundle can be previewed with Wrangler's dry run. A remote preview deployment requires separate owner authorization. The configuration serves the same static assets with the Tutor disabled by default.

```powershell
npm.cmd run build
npx.cmd --no-install wrangler deploy --dry-run --outdir (Join-Path ([System.IO.Path]::GetTempPath()) 'lectureshelf-preview')
# Run only after remote preview authorization.
npx.cmd --no-install wrangler deploy --name lectureshelf-preview
```

`ILMU_PRODUCT_API_KEY` is reserved as a server-only Worker Secret for a future authorized live path. The adapter creates a temporary authorization value on the first mock request and shares it only in memory with the in-process fixture. The fixture uses the non-streaming ILMU Chat Completions contract with `ilmu-glm-5.3-flash` and returns `401` when authorization is missing or wrong. Contest billing, provider authorization, and evaluator-period access require separate evidence. `TUTOR_MOCK_INVITE` and `TUTOR_MOCK_SCENARIO` are server-side local fixture settings. The SQLite ledger retains bounded request fingerprints, status, timestamps, and charged token counts.
