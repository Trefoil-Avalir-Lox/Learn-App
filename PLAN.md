# Learn-App implementation plan

Steps 1–3 provide the local knowledge API. Steps 4–5 add linked cards, a laptop study workspace and offline phone review. Acceptance tests use synthetic German and English materials. The first real course will be used to evaluate German explanations, source quality and card depth.

## 1. Persistent course knowledge

- Store course-scoped concepts in SQLite with a stable ID, German keyphrase, explanation, topic, depth, supplementary context and references to extracted findings. Preserve finding text and source location across analyses.
- Record each published change as a numbered revision with its author and content. Import previously published overviews on upgrade. Preserve existing source downloads and the topic-oriented overview response.
- **Acceptance** — Restart the service, rename a concept and move it to another topic. Its ID, first revision and original source reference remain accessible within its course.

## 2. Incremental lecture analysis

- Analyze new sources against the published course. Classify findings as a new concept, supporting evidence, a conflicting claim or an uncertain match. Use the existing provider interface and German output throughout.
- Create new concepts and attach supporting evidence. Present conflicts and uncertain matches for review with a proposed explanation, a reason and references to the original and incoming evidence. Preserve student edits. Publish successful changes atomically and allow failed runs to retry.
- **Acceptance** — Add a second lecture containing an example and a contradictory claim. The example links to the existing concept, the contradiction appears for review, and unrelated concepts retain their revisions. Repeating the run adds no duplicate findings or proposals.

## 3. Editable overview

- Serve the current topic overview, concept history and pending proposals. Let the student edit a concept, change its topic, and accept or dismiss a proposed change. Return a conflict when an edit or acceptance uses an outdated revision.
- Keep each proposal and revision scoped to its course. Show both versions and their sources so the student can judge the change. Record accepted changes in history.
- **Acceptance** — Edit the explanation after the first lecture, then analyze the second. The student's wording stays visible until they approve a replacement. A stale browser request cannot overwrite a newer edit.

## 4. Linked flashcards and review

- Generate small German questions from accepted concept revisions. Store each card’s concept ID, source revision, expected answer and answer format. Let students follow a card directly to its explanation.
- Offer ordered and shuffled topic review with *Again*, *Hard* and *Got it*. Keep review events per card. When a concept changes, check whether the previous answer would still earn full credit. Preserve scheduling for equivalent answers and start the affected card as new when required knowledge changes.
- **Acceptance** — Adding an example preserves progress on a definition card. Changing the required answer resets that card alone. A student can revisit missed cards within the selected topic.

## 5. Laptop workflow and offline phone review

- Build a laptop workflow for uploading lecture materials, tracking analysis, reviewing cited explanations, resolving proposals and generating cards. Surface source and model errors with recovery actions.
- Add phone review for synced topics. Cache a versioned copy of explanations and cards, queue review events locally with unique IDs, and reconcile revisions and events on reconnect.
- **Device access** — A single student’s laptop hosts the shared course database. For other devices, enable the password-protected HTTPS listener on a private network and use a certificate trusted by both devices.
- **Acceptance** — Trace a card to its original source, review the synced card offline on the phone, then reconnect twice. The rating appears once.
