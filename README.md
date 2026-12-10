# Learn-App

A study app that students across disciplines can use semester after semester to understand their course materials and prepare for exams.

The [implementation plan](PLAN.md) describes the five milestones and the acceptance checks for each.

- **Course materials** — Collect lecture scripts, slides, photos of handwritten notes, recommended websites, audio or voice memos, and past exams.
- **Course-wide analysis** — Read the materials together, identify important concepts, and decide the appropriate depth before generating cards. Use past exams as examples of how understanding is tested across years.
- **Keyphrase overview** — Study the whole course topic by topic. Give each keyphrase a short explanation, connect related concepts, and allow edits before and after card generation.
- **Missing context** — Add explanations or references where the written material skips a step. Distinguish supplementary context from what the course materials establish.
- **Linked flashcards** — Link each card to its underlying concept. Split complex topics into quick questions covering the main idea, relevant details, and how the concept applies.
- **Answer formats** — Accept keywords for definitions and abbreviations. Let students explain concepts mentally, in writing, or aloud. Match prompts to the skill by asking students to order steps, apply a rule to a new example, or interpret a graph.
- **Self-directed review** — Choose a topic, go through its cards in order or shuffle them, and revisit difficult questions more often.
- **Review ratings** — After revealing the answer, choose *Again* if you missed an essential point, *Hard* if you recalled the essentials with effort, or *Got it* if they came readily. Revisit missed cards first.
- **Independent lectures** — Add a lecture without rebuilding other lectures’ cards or resetting their progress. Connect shared concepts through the course overview.
- **Card revisions** — Keep progress if the previous answer would still earn full credit. Treat a revised card as new if it requires different knowledge. Give a separate idea from a later lecture its own card and link it to the relevant topic.
- **Laptop and phone** — Prioritize laptop use, with phone review and offline access to synced study material as desired capabilities.

## Course analysis backend

The local HTTP API accepts German and English materials and produces a German study overview. Each finding keeps its source, lecture and reported location. The agent groups findings across lectures, writes explanations by topic, and records supplementary context separately. It checks that every extracted finding is represented and every cited ID exists. Reading quality, factual accuracy and the reported page or slide still need human review.

### Run locally

Use Node.js 24 or newer and install dependencies with `npm ci`. Choose a provider in the server environment, set its API key, then run `npm start`. For example, set `$env:LEARN_PROVIDER = 'anthropic'` in PowerShell to use Claude. The API listens on `127.0.0.1:3000`. Run `npm test` for the offline harness tests.

Open [the study workspace](http://127.0.0.1:3000/) on the laptop. Create a course, add lecture materials, run the analysis and review the German explanations. Generate cards when you're ready. Open a topic in the review view to save its study material on that device.

Run `npm run test:browser` for the laptop-to-phone acceptance check with a synthetic course. It uses installed Microsoft Edge on Windows or Google Chrome elsewhere. Set `LEARN_BROWSER` to an installed Chromium executable to select a different browser.

| `LEARN_PROVIDER` | Server API key | Default analysis model | Course material handling |
|---|---|---|---|
| `openai` (default) | `OPENAI_API_KEY` | `gpt-4.1` | Native document input and separate audio transcription |
| `anthropic` | `ANTHROPIC_API_KEY` | `claude-sonnet-5-5` | PDF, images, text and locally extracted PPTX slide text. Supply transcripts for recordings. |
| `google` | `GEMINI_API_KEY` or `GOOGLE_API_KEY` | `gemini-3.8-flash` | PDF, images, text, inline audio and locally extracted PPTX slide text |

Restart the server after changing providers. Each run uses the selected provider for the entire course. For Claude or Gemini, export legacy PPT files as PPTX or PDF before upload. For an existing course containing raw recordings, use Google or OpenAI to analyze the full source inventory.

### Try one course from PowerShell

```powershell
$courseApi = 'http://127.0.0.1:3000/courses/beispiel'
$headers = @{ 'X-Learn-App' = '1' }
Invoke-RestMethod -Method Post -Headers $headers -Uri "$courseApi/sources?lecture=Einfuehrung&kind=lecture&name=skript.pdf" -InFile .\skript.pdf -ContentType 'application/octet-stream'
Invoke-RestMethod -Method Post -Headers $headers -Uri "$courseApi/analysis"
Invoke-RestMethod -Uri "$courseApi/analysis"
# Once status is complete
Invoke-RestMethod -Uri "$courseApi/overview" | ConvertTo-Json -Depth 12
```

- **Import** — Upload one file per request, up to 24 MB. Supported inputs include PDF, PowerPoint, JPEG, PNG, WebP, MP3, M4A, WAV, WebM, and saved HTML, Markdown or plain text. Supply a lecture label and a source kind from `lecture`, `notes`, `website`, `recording` or `exam`. URL-encode query values. Use a PDF export for slides where embedded diagrams matter. [OpenAI file-input guide](https://developers.openai.com/api/docs/guides/file-inputs)
- **Analyze** — Start a run after uploading materials. Poll its status for the current stage or failure detail. The first run builds the course overview. Later runs compare newly added sources with the published knowledge, including student edits. Switching providers applies the new provider to incoming sources. Changes from each successful run publish together.
- **Inspect** — Fetch `GET /courses/{course}/sources` for the inventory and append `/{id}` to download an original. In the overview, follow a concept’s `evidenceIds` to the findings and their `sourceId`. Locations are model-reported. A failed run leaves the previous overview available.
- **Configure** — Override the selected provider’s model with `LEARN_MODEL`. Clear this override when switching providers or set it to a model available from the new provider. `LEARN_AUDIO_MODEL` selects the OpenAI transcription model. Extraction caches are specific to provider and model.
- **Storage and limits** — Run one server process per data directory. Uploaded files, extractions, course knowledge and revision history live in SQLite under `.learn-app/` (override with `LEARN_DATA_DIR`). Source material and course context must fit their respective model requests. Split very long files before import.

### Edit and review course knowledge

Read `GET /courses/{course}/overview` to find the concept's stable `id`, current `revision` and evidence references. A concept keeps its ID when its keyphrase or topic changes. Use `X-Learn-App: 1` for writes and send JSON with `Content-Type: application/json`.

| Action | Endpoint under `/courses/{course}` | Request |
|---|---|---|
| Read concept history | `GET /concepts/{id}/history` | Course-scoped concept ID |
| Edit a concept | `PATCH /concepts/{id}` | `{"baseRevision":1,"patch":{"topic":"Statistik","explanation":"Bei geordneten Messwerten liegt der Median in der Mitte."}}` |
| Review pending changes | `GET /proposals` | Lists proposed changes and their evidence |
| Accept or dismiss | `POST /proposals/{id}` | `{"decision":"accept","baseRevision":2}` or `{"decision":"dismiss","baseRevision":2}` |

Use the revision you actually reviewed. If a write returns HTTP 409, fetch the current concept and proposal before deciding. To resolve an outdated suggestion manually, edit the current concept and dismiss the old suggestion.

### Flashcards and review

| Action | Endpoint | Result |
|---|---|---|
| List or create courses | `GET /courses`, `POST /courses` | Course slugs. Create with `{"course":"statistik"}`. |
| Generate or update cards | `POST /courses/{course}/cards` | Starts a background job using published concept revisions. |
| Check generation | `GET /courses/{course}/cards/status` | Job status and failure details |
| Load cards | `GET /courses/{course}/cards` | Questions, expected answers, concept references, generations and review progress |
| Record a rating | `POST /courses/{course}/reviews` | Send a unique `eventId`, `cardId`, `generation`, `rating` and ISO `reviewedAt` timestamp. Ratings are `again`, `hard` and `got`. |

Regenerate cards after editing concepts. A wording change can retain a card's generation and review progress. A new required answer starts a new generation. Ratings queued by an offline phone apply only to the generation it studied. The server recognizes repeated event IDs after a dropped connection.

### Private phone sync

The laptop hosts a single-student workspace. Both devices connect to the same server and database. For offline use, visit the workspace and open review on the phone while connected, then keep the browser's site data. Return to the app with the laptop reachable to sync ratings. Saved explanations and questions remain on the device until its site data is cleared.

For cross-device access, configure the following server environment variables before `npm start`. Use a private network and a TLS certificate that the phone trusts for the chosen hostname. The default setup serves only the laptop's loopback address.

| Variable | Value |
|---|---|
| `LEARN_DEVICE_ORIGIN` | Exact HTTPS origin both devices will open, for example `https://study.home:8443` |
| `LEARN_BIND_ADDRESS` | Laptop's private network IP, for example `192.168.1.10` |
| `LEARN_TLS_CERT`, `LEARN_TLS_KEY` | Paths to the certificate chain and private key in PEM format, outside the project |
| `LEARN_DEVICE_PASSWORD` | A private password of at least 16 characters, supplied in the server environment |

Point the hostname to the laptop and allow the chosen port on the private network. Sign in as `student` from each device. In device mode the port comes from the HTTPS origin (443 by default). This setup grants both devices access to the same courses. Public hosting and individual student accounts would require a separate deployment design.
