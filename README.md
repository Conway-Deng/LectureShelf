# LectureShelf

> Turn messy course folders into an ILMU AI-organized study workspace.

**Live App:** [lectureshelf.conway-study.workers.dev](https://lectureshelf.conway-study.workers.dev/)  
**Hackathon:** ILMUcode : Jom Bina Hackathon

---

## Overview

University students rarely receive one clean textbook. Instead, course materials arrive across scattered weekly `.pdf`, `.pptx`, `.docx`, `.txt`, `.md`, and `.lean` files. **LectureShelf** turns an entire messy course folder into a structured, source-grounded AI learning workspace while keeping all original lecture files privately on the user's device in browser IndexedDB.

## Key Features

- **Whole-Folder Multi-Format Import & Local Privacy**: Drag and drop individual files or entire folders (`PDF`, `DOCX`, `PPTX`, `TXT`, `Markdown`, `Lean`). Client-side extraction parses text in the browser while originals stay local in IndexedDB.
- **ILMU AI Course Organization**: With explicit user consent, LectureShelf dispatches extracted excerpts to **ILMU** (`ilmu-glm-5.3-flash`) to organize lectures and labs into a structured **Course Outline** by lesson and core concepts, using bounded parallel requests and server-side analysis caching.
- **Multilingual Learning (`EN` / `Bahasa Melayu` / `中文`)**: Switch the workspace UI and concept explanations seamlessly between English, Bahasa Melayu, and Chinese.
- **Split-View Original Reader & Instant Search (`Ctrl+K`)**: Jump from any AI concept or citation back to the lecturer's original PDF page or slide, and search across all indexed course materials and versions.
- **App-Wide AI Assistant**: Ask follow-up questions anywhere in the app. Course questions stay grounded in verified source excerpts, and the assistant replies in the language of the user's question (unless another language is explicitly requested).
- **Progress, Inline Mixed Review & Spaced Repetition**:
  - **Recent mixed review** generates and grades mixed question sets across the course right inside **Progress**.
  - **Review weak topics** surfaces concepts linked to missed answers or topics not yet marked as studied.
  - **Review mistakes and similar questions** schedules missed questions locally at `1, 3, 7, 14, 30`-day intervals for active recall.

## Live Demo & Quick Judge Access

- **Live URL:** https://lectureshelf.conway-study.workers.dev/
- **Pre-filled Demo Credentials:** Email `example@123.com` · Password `123` *(or click **Continue as Example**)*
- **AI Status:** Public **ILMU AI** is enabled on the live Worker (no preview access code needed).
- **Pre-loaded Sample Courses:**
  - `CS101 · Algorithms & Data Structures` (3 PDFs with sample study history and due mistakes)
  - `LOGIC101 · Introduction to Formal Logic` (2 PDFs)

## Project Structure

| Path | Purpose |
|---|---|
| `public/` | Static HTML shell, CSS theme, pinned `pdfjs-dist@6.5.438` assets, and sample courses |
| `src/` | Frontend ES modules (import, extraction, search, AI workspace, practice, spaced review, i18n) |
| `worker/` | Cloudflare Worker entry, ILMU orchestration, bounded JSON adapters, and `TutorLedger` Durable Object |
| `server/` | Local Node HTTP server + SQLite ledger (`local-tutor.mjs`) for offline/local development |
| `scripts/` | Deterministic asset builder (`build.mjs`), local server launcher (`start-local.mjs`), demo generators |
| `test/` | Automated `node:test` test suites covering extraction, indexing, Worker APIs, AI contracts, and review |
| `wrangler.jsonc` | Cloudflare Workers, static assets, and `TutorLedger` Durable Object configuration |

## Local Development & Deployment

### Prerequisites

- Node.js `>= 20` (tested on Node `v24.18.0`)
- An **ILMU** API key (`ILMU_PRODUCT_API_KEY`) for live AI features

### Commands

```bash
# Install dependencies
npm install

# Run the automated test suite (357 tests)
npm test

# Build production static assets into dist/
npm run build

# Start local development server on http://127.0.0.1:8787/
npm run start

# Build and deploy to Cloudflare Workers
npm run deploy
```

### Environment Variables & Secrets

- **Local development**: Set `ILMU_PRODUCT_API_KEY` in a gitignored `.env` file before running `npm run start`.
- **Cloudflare Workers production**: Store `ILMU_PRODUCT_API_KEY` via Cloudflare Worker Secrets (`wrangler secret put ILMU_PRODUCT_API_KEY`). Never commit API keys or `.env` files to version control.

## Verification

- `npm test`: **357 / 357** tests passing (`node --test --test-isolation=none "test/*.test.mjs"`).
- Deterministic build output verified via `npm run build` (`dist/version.json` tracks git `HEAD`).
