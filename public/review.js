const ratings = { again: 'Nochmal', hard: 'Schwer', got: 'Gewusst' };
const priority = { again: 0, hard: 1 };
const acknowledgement = new Set(['recorded', 'duplicate', 'obsolete']);
const database = typeof indexedDB === 'undefined' ? Promise.resolve(null) : openDatabase().catch(() => null);
const updates = new EventTarget();
const channel = typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined'
  ? new BroadcastChannel('learn-app-review') : null;

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('learn-app-offline', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('decks', { keyPath: 'course' });
      request.result.createObjectStore('overviews', { keyPath: 'course' });
      request.result.createObjectStore('outbox', { keyPath: 'eventId' });
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  });
}

async function transaction(stores, mode, run) {
  const db = await database;
  if (!db) throw new Error('Lokaler Speicher ist nicht verfügbar.');
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode, { durability: mode === 'readwrite' ? 'strict' : 'default' });
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error);
    run(tx, value => { result = value; });
  });
}

function read(store, method, key) {
  return transaction(store, 'readonly', (tx, done) => {
    const request = tx.objectStore(store)[method](key);
    request.onsuccess = () => done(request.result);
  });
}

function put(store, value) {
  return transaction(store, 'readwrite', tx => tx.objectStore(store).put(value));
}

export async function cachedCourses() {
  const keys = await Promise.all(['decks', 'overviews'].map(store => read(store, 'getAllKeys').catch(() => [])));
  return [...new Set(keys.flat())].sort();
}

export async function cachedOverview(course) {
  return (await read('overviews', 'get', course).catch(() => null))?.overview ?? null;
}

export async function rememberOverview(course, overview) {
  if (!Array.isArray(overview?.topics)) return false;
  return put('overviews', { course, overview }).then(() => true, () => false);
}

async function request(course, resource, options = {}) {
  const response = await fetch('/courses/' + encodeURIComponent(course) + '/' + resource, {
    cache: 'no-store',
    signal: AbortSignal.timeout(10_000),
    ...options
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

function emit(detail) {
  updates.dispatchEvent(new CustomEvent('update', { detail }));
  channel?.postMessage(detail);
}

export function refreshReview(course) {
  emit({ course, refresh: true });
}

function shuffled(values) {
  const result = values.slice();
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export function reviewQueue(cards, pending, { topic, shuffle = false, mode = 'all', now = Date.now() }) {
  const eligible = cards.filter(card => !topic || card.topic === topic);
  const queue = shuffle ? shuffled(eligible) : eligible;
  if (mode === 'all') return queue;
  const ranked = cardsWithReviews(queue, pending);
  if (mode === 'due') return ranked.filter(card => !card.progress || Date.parse(card.progress.dueAt) <= now);
  return ranked
    .filter(card => Object.hasOwn(priority, card.progress?.rating))
    .sort((a, b) => priority[a.progress.rating] - priority[b.progress.rating]);
}

function applyReview(card, event) {
  if (event.cardId !== card.id || event.generation !== card.generation) return card;
  const previous = card.progress;
  const time = Date.parse(event.reviewedAt);
  if (previous?.reviewedAt) {
    const previousTime = Date.parse(previous.reviewedAt);
    if (previousTime > time || (previousTime === time && (!previous.eventId || previous.eventId >= event.eventId))) return card;
  }
  const interval = previous?.intervalDays ?? 0;
  const days = { again: 0, hard: Math.max(1, Math.ceil(interval * 1.2)), got: Math.max(3, interval * 2) };
  const intervalDays = Math.min(days[event.rating], 365);
  const dueAt = new Date(time + intervalDays * 86_400_000).toISOString();
  return { ...card, progress: { rating: event.rating, reviewedAt: event.reviewedAt, eventId: event.eventId,
    dueAt, intervalDays, reviews: (previous?.reviews ?? 0) + 1 } };
}

function orderedEvents(events) {
  return events.slice().sort((a, b) => a.reviewedAt.localeCompare(b.reviewedAt) || a.eventId.localeCompare(b.eventId));
}

function cardsWithReviews(cards, events) {
  const byCard = new Map();
  for (const event of orderedEvents(events)) {
    const key = conceptKey(event.cardId, event.generation);
    if (!byCard.has(key)) byCard.set(key, []);
    byCard.get(key).push(event);
  }
  return cards.map(card => (byCard.get(conceptKey(card.id, card.generation)) ?? []).reduce(applyReview, card));
}

export async function drainReviewEvents(events, send, settle) {
  const changed = new Set();
  const blocked = new Set();
  for (const { course, ...event } of orderedEvents(events)) {
    if (blocked.has(course)) continue;
    try {
      const { status } = await send(course, event);
      if (!acknowledgement.has(status)) throw new Error('Unbekannter Synchronisierungsstatus.');
      await settle(course, event, status);
      changed.add(course);
    } catch {
      blocked.add(course);
    }
  }
  return { changed, pending: Boolean(blocked.size) };
}

function settleReview(course, event, status) {
  return transaction(['decks', 'outbox'], 'readwrite', tx => {
    const decks = tx.objectStore('decks');
    const request = decks.get(course);
    request.onsuccess = () => {
      const deck = request.result;
      if (deck && status !== 'obsolete') {
        deck.cards = deck.cards.map(card => applyReview(card, event));
        decks.put(deck);
      }
      tx.objectStore('outbox').delete(event.eventId);
    };
  });
}

let syncTimer;
let syncing = false;
let retryDelay = 1000;

function scheduleSync(delay = 0) {
  if (typeof window === 'undefined' || !navigator.onLine || syncing) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(sync, delay);
}

async function sync() {
  if (syncing) return;
  syncing = true;
  try {
    const events = await read('outbox', 'getAll').catch(() => []);
    const { changed, pending } = await drainReviewEvents(events, (course, event) => request(course, 'reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Learn-App': '1' },
      body: JSON.stringify(event)
    }), settleReview);
    for (const course of changed) refreshReview(course);
    const remaining = await read('outbox', 'getAllKeys').catch(() => []);
    retryDelay = pending ? Math.min(retryDelay * 2, 60_000) : 1000;
    syncing = false;
    if (remaining.length) scheduleSync(retryDelay);
  } finally {
    syncing = false;
  }
}

if (typeof window !== 'undefined') {
  const reconnect = () => {
    retryDelay = 1000;
    scheduleSync();
  };
  window.addEventListener('online', reconnect);
  window.addEventListener('focus', reconnect);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') reconnect();
  });
  if (channel) {
    channel.onmessage = ({ data }) => {
      updates.dispatchEvent(new CustomEvent('update', { detail: data }));
      if (data.queued) scheduleSync();
    };
  }
  navigator.serviceWorker?.register('/sw.js').catch(() => {});
  scheduleSync();
}

const conceptKey = (id, revision) => JSON.stringify([id, revision]);

function overviewConcepts(overview) {
  return new Map((overview?.topics ?? []).flatMap(topic => topic.concepts.map(concept =>
    [conceptKey(concept.id, concept.revision), { ...concept, topic: topic.title }]
  )));
}

async function refreshDeck(course, previous) {
  const startedAt = Date.now();
  const [cards, freshOverview] = await Promise.all([
    request(course, 'cards'),
    request(course, 'overview').catch(() => null)
  ]);
  if (!Array.isArray(cards)) throw new Error('Ungültige Kartenliste.');
  if (freshOverview) await rememberOverview(course, freshOverview);
  const overview = freshOverview ?? await cachedOverview(course);
  const explanations = new Map([...Object.entries(previous?.explanations ?? {}), ...overviewConcepts(overview)]);
  const missingConcepts = new Set(cards
    .filter(card => !explanations.has(conceptKey(card.conceptId, card.sourceRevision)))
    .map(card => card.conceptId));
  await Promise.all([...missingConcepts].map(async id => {
    const revisions = await request(course, 'concepts/' + encodeURIComponent(id) + '/history').catch(() => []);
    for (const concept of revisions) explanations.set(conceptKey(id, concept.revision), concept);
  }));
  const deck = {
    course,
    startedAt,
    cards,
    explanations: Object.fromEntries(cards.flatMap(card => {
      const key = conceptKey(card.conceptId, card.sourceRevision);
      return explanations.has(key) ? [[key, explanations.get(key)]] : [];
    }))
  };
  try {
    return await transaction('decks', 'readwrite', (tx, done) => {
      const store = tx.objectStore('decks');
      const readCurrent = store.get(course);
      readCurrent.onsuccess = () => {
        const current = readCurrent.result;
        if (current?.startedAt > startedAt) {
          done(current);
          return;
        }
        for (const card of cards) {
          const key = conceptKey(card.conceptId, card.sourceRevision);
          if (!deck.explanations[key] && current?.explanations[key]) deck.explanations[key] = current.explanations[key];
        }
        const local = new Map(current?.cards.map(card => [card.id, card]) ?? []);
        deck.cards = deck.cards.map(card => {
          const previousCard = local.get(card.id);
          if (previousCard?.generation === card.generation && previousCard.progress &&
            (!card.progress || Date.parse(previousCard.progress.reviewedAt) > Date.parse(card.progress.reviewedAt))) {
            return { ...card, progress: previousCard.progress };
          }
          return card;
        });
        store.put(deck);
        done({ ...deck, persisted: true });
      };
    });
  } catch {
    return { ...deck, persisted: false };
  }
}

function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value) element.textContent = value;
  if (className) element.className = className;
  return element;
}

function button(text, action, className) {
  const element = node('button', text, className);
  element.type = 'button';
  element.addEventListener('click', action);
  return element;
}

function option(value, text) {
  const element = node('option', text);
  element.value = value;
  return element;
}

export function mountReview(element, course, { onConcept } = {}) {
  const signals = new AbortController();
  const { signal } = signals;
  const panel = node('section', '', 'panel review');
  const info = node('p', 'Karten werden geladen …', 'notice');
  info.setAttribute('role', 'status');
  const controls = node('div', '', 'actions');
  const body = node('div');
  panel.append(node('h2', 'Karteikarten wiederholen'), info, controls, body);
  element.replaceChildren(panel);

  const topic = node('select');
  const order = node('select');
  order.append(option('ordered', 'Der Reihe nach'), option('shuffle', 'Gemischt'));
  const topicField = node('label', 'Thema', 'field');
  topicField.append(topic);
  const orderField = node('label', 'Reihenfolge', 'field');
  orderField.append(order);
  const start = button('Runde starten', () => begin('all'), 'primary');
  const due = button('Fällige Karten wiederholen', () => begin('due'));
  const revisit = button('Schwierige Karten wiederholen', () => begin('difficult'));
  controls.append(topicField, orderField, start, due, revisit);
  controls.hidden = true;

  let deck;
  let pending = [];
  let queue = [];
  let roundExplanations = {};
  let index = 0;
  let refreshing = false;
  let refreshRequested = false;
  let connection = 'loading';
  let error = '';

  function displayState() {
    const offline = connection === 'offline' || !navigator.onLine;
    const ready = Boolean(navigator.serviceWorker?.controller && deck?.persisted !== false);
    const base = deck
      ? (offline ? 'Offline · Gespeicherte Karten' : (ready ? 'Karten offline verfügbar' : 'Karten für die Wiederholung geladen'))
      : (connection === 'loading' ? 'Karten werden geladen …' : 'Es sind keine gespeicherten Karten verfügbar.');
    const waiting = pending.length ? ' · ' + pending.length + ' ausstehende Bewertungen' : '';
    info.textContent = base + waiting + (error ? ' · ' + error : '');
    info.classList.toggle('error', Boolean(error));
    const topics = ['', ...new Set((deck?.cards ?? []).map(card => card.topic))];
    if (topics.length !== topic.options.length || topics.some((value, i) => value !== topic.options[i].value)) {
      const selected = topic.value;
      topic.replaceChildren(...topics.map(value => option(value, value || 'Alle Themen')));
      topic.value = topics.includes(selected) ? selected : '';
    }
    controls.hidden = !deck?.cards.length;
    due.disabled = !selectQueue('due', false).length;
    revisit.disabled = !selectQueue('difficult', false).length;
  }

  function selectQueue(mode, shuffle = order.value === 'shuffle') {
    return reviewQueue(deck?.cards ?? [], pending, { topic: topic.value, shuffle, mode });
  }

  function begin(mode) {
    queue = selectQueue(mode);
    roundExplanations = deck?.explanations ?? {};
    index = 0;
    showCard();
  }

  function showCard() {
    const round = queue;
    const card = queue[index];
    if (!card) {
      body.replaceChildren(node('p', queue.length ? 'Runde abgeschlossen.' : 'Für diese Auswahl sind keine Karten verfügbar.'));
      return;
    }
    const heading = node('h3', card.question);
    heading.tabIndex = -1;
    const count = node('p', 'Karte ' + (index + 1) + ' von ' + queue.length + ' · ' + card.topic);
    const response = node('div');
    const solution = node('div');
    const ordering = card.format === 'ordering' && Array.isArray(card.options);
    const note = ordering ? null : node('textarea');
    const choices = ordering ? shuffled(card.options) : null;
    let recording = false;

    if (ordering) {
      const list = node('ol');
      response.append(node('p', 'Bringe die Schritte in die richtige Reihenfolge.'), list);
      const updateOrder = () => {
        list.replaceChildren(...choices.map((choice, position) => {
          const item = node('li');
          const move = direction => {
            const target = position + direction;
            [choices[position], choices[target]] = [choices[target], choices[position]];
            updateOrder();
            list.children[target].querySelectorAll('button')[direction === -1 ? 1 : 0].focus();
          };
          const up = button('↑', () => move(-1));
          up.setAttribute('aria-label', choice + ' nach oben');
          up.disabled = position === 0;
          const down = button('↓', () => move(1));
          down.setAttribute('aria-label', choice + ' nach unten');
          down.disabled = position === choices.length - 1;
          item.append(node('span', choice), up, down);
          return item;
        }));
      };
      updateOrder();
      solution.append(node('h4', 'Richtige Reihenfolge'));
      const correct = node('ol');
      correct.append(...card.options.map(choice => node('li', choice)));
      solution.append(correct);
    } else {
      const noteLabel = node('label', 'Deine Antwort (optional)', 'field');
      note.placeholder = 'Schlüsselbegriffe oder kurze Antwort';
      noteLabel.append(note);
      response.append(node('p', 'Antworte im Kopf, laut oder schriftlich.'), noteLabel);
      solution.append(node('h4', 'Erwartete Antwort'), node('p', card.answer, 'review-answer'));
    }

    const explanation = roundExplanations[conceptKey(card.conceptId, card.sourceRevision)];
    if (explanation) {
      const details = node('details');
      details.append(
        node('summary', 'Zugehörige Erklärung öffnen'),
        node('h4', explanation.keyphrase),
        node('p', explanation.explanation, 'review-answer')
      );
      if (explanation.supplementaryContext) details.append(
        node('h4', 'Ergänzender Kontext'), node('p', explanation.supplementaryContext, 'review-answer')
      );
      if (onConcept) {
        const open = button('In der Kursübersicht ansehen', () => onConcept(explanation.id, explanation));
        void cachedOverview(course).then(overview => {
          if (overviewConcepts(overview).has(conceptKey(card.conceptId, card.sourceRevision))) details.append(open);
        });
      }
      solution.append(details);
    } else {
      solution.append(node('p', 'Die zugehörige Erklärung ist auf diesem Gerät nicht gespeichert.'));
    }

    const grading = node('div', '', 'actions');
    for (const [rating, label] of Object.entries(ratings)) {
      grading.append(button(label, async () => {
        if (recording) return;
        recording = true;
        const event = {
          course, cardId: card.id, generation: card.generation,
          eventId: crypto.randomUUID(), rating, reviewedAt: new Date().toISOString()
        };
        try {
          await put('outbox', event);
        } catch {
          error = 'Bewertung konnte auf diesem Gerät nicht gespeichert werden.';
          displayState();
          recording = false;
          return;
        }
        emit({ course, queued: true });
        scheduleSync();
        if (signal.aborted) return;
        error = '';
        pending.push(event);
        displayState();
        if (queue === round && queue[index] === card) {
          index++;
          showCard();
        }
      }, rating === 'got' ? 'primary' : undefined));
    }
    solution.append(grading);
    const reveal = button('Antwort aufdecken', () => {
      response.querySelectorAll('button, textarea').forEach(input => { input.disabled = true; });
      reveal.replaceWith(solution);
      grading.querySelector('button').focus();
    }, 'primary');
    body.replaceChildren(count, heading, response, reveal);
    heading.focus();
  }

  async function loadLocal() {
    const [saved, events] = await Promise.all([
      read('decks', 'get', course).catch(() => null),
      read('outbox', 'getAll').catch(() => [])
    ]);
    if (signal.aborted) return;
    if (saved && (!deck || deck.startedAt <= saved.startedAt)) deck = saved;
    pending = events.filter(event => event.course === course);
    displayState();
  }

  async function refresh() {
    if (refreshing) {
      refreshRequested = true;
      return;
    }
    refreshing = true;
    if (navigator.onLine) {
      try {
        deck = await refreshDeck(course, deck);
        connection = 'online';
      } catch {
        connection = 'offline';
      }
    } else {
      connection = 'offline';
    }
    refreshing = false;
    if (signal.aborted) return;
    displayState();
    if (!queue.length) {
      if (deck?.cards.length) body.replaceChildren();
      else body.replaceChildren(node('p', deck ? 'Für diesen Kurs wurden noch keine Karten erstellt.' :
        'Öffne die Wiederholung einmal mit Verbindung zum Server.'), button('Erneut versuchen', refresh));
    }
    if (refreshRequested) {
      refreshRequested = false;
      void refresh();
    }
  }

  topic.addEventListener('change', displayState);
  window.addEventListener('online', refresh, { signal });
  window.addEventListener('offline', () => { connection = 'offline'; displayState(); }, { signal });
  navigator.serviceWorker?.addEventListener('controllerchange', displayState, { signal });
  updates.addEventListener('update', async ({ detail }) => {
    if (detail.course !== course) return;
    await loadLocal();
    if (detail.refresh && !signal.aborted) await refresh();
  }, { signal });
  void loadLocal().then(() => {
    if (!signal.aborted) return refresh();
  });
  return () => signals.abort();
}
