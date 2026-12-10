import { cachedCourses, cachedOverview, mountReview, refreshReview, rememberOverview } from './review.js';

const view = document.querySelector('#view');
const courses = document.querySelector('#courses');
const navigation = document.querySelector('#course-nav');
const editor = document.querySelector('#editor');
const notice = document.querySelector('#notice');
const connection = document.querySelector('#connection');
const proposalCount = document.querySelector('#proposal-count');
const kinds = {
  lecture: 'Vorlesung',
  notes: 'Notizen',
  website: 'Webseite',
  recording: 'Aufnahme',
  exam: 'Altklausur'
};
const pages = { material: 'Material', overview: 'Kursübersicht', proposals: 'Vorschläge prüfen', review: 'Lernkarten' };
const slugPattern = /^[a-z0-9_-]{1,80}$/;
let session;
let courseNames = [];
let currentPage;
let currentConcept;
let unmountReview;

function node(tag, content, className) {
  const element = document.createElement(tag);
  if (typeof content === 'string') element.textContent = content;
  else if (content) element.append(...content);
  if (className) element.className = className;
  return element;
}

function button(text, onClick, className) {
  const element = node('button', text, className);
  element.type = 'button';
  element.addEventListener('click', onClick);
  return element;
}

function field(label, control) {
  return node('label', [node('span', label), control], 'field');
}

function message(element, text = '', error = false) {
  element.hidden = !text;
  element.textContent = text;
  element.classList.toggle('error', error);
}

function courseTitle(course) {
  return course.split(/[-_]+/).filter(Boolean).map(part => part[0].toUpperCase() + part.slice(1)).join(' ') || course;
}

function route(course, page = 'material', concept) {
  const query = new URLSearchParams({ course, view: page });
  if (concept) query.set('concept', concept);
  return '#' + query;
}

function coursePath(course, resource) {
  return '/courses/' + course + '/' + resource;
}

async function request(path, { method = 'GET', body, signal } = {}) {
  const headers = {};
  const timeout = AbortSignal.timeout(body instanceof File ? 120_000 : 12_000);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  if (method !== 'GET') headers['X-Learn-App'] = '1';
  if (body instanceof File) headers['Content-Type'] = 'application/octet-stream';
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const response = await fetch(path, { method, headers, body, signal: active });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || 'Anfrage fehlgeschlagen.'), { status: response.status });
  return data;
}

function requestCourse(model, resource, options) {
  return request(coursePath(model.course, resource), { signal: model.controller.signal, ...options });
}

function failure(error) {
  return error.status ? error.message : 'Der Server ist gerade nicht erreichbar. Prüfe die Verbindung und versuche es erneut.';
}

function updateCoursePicker() {
  const names = [...new Set(courseNames)].sort((a, b) => courseTitle(a).localeCompare(courseTitle(b), 'de'));
  courses.replaceChildren(...names.map(name => new Option(courseTitle(name), name)));
  if (session && !names.includes(session.course)) courses.add(new Option(courseTitle(session.course), session.course));
  if (!courses.options.length) courses.add(new Option('Noch keine Kurse', ''));
  if (session) courses.value = session.course;
  courses.disabled = !courses.value;
}

function updateNavigation() {
  navigation.hidden = !session;
  if (!session) return;
  for (const link of navigation.querySelectorAll('a')) {
    link.href = route(session.course, link.dataset.view);
    if (link.dataset.view === currentPage) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  const count = session.proposals?.length;
  proposalCount.hidden = !count;
  proposalCount.textContent = count || '';
}

async function loadCourses() {
  const [online, cached] = await Promise.allSettled([request('/courses'), cachedCourses()]);
  courseNames = [
    ...(online.status === 'fulfilled' ? online.value : []),
    ...(cached.status === 'fulfilled' ? cached.value : [])
  ].filter(name => slugPattern.test(name));
  message(connection, online.status === 'rejected' ? 'Offline' : '');
  if (!location.hash && courseNames.length) {
    location.replace(route(courseNames[0], online.status === 'rejected' ? 'review' : 'material'));
  }
  readLocation();
}

function readLocation() {
  const query = new URLSearchParams(location.hash.slice(1));
  const course = query.get('course');
  const page = Object.hasOwn(pages, query.get('view')) ? query.get('view') : 'material';
  const concept = page === 'overview' ? query.get('concept') : null;
  if (session?.course === course && currentPage === page && currentConcept === concept) {
    updateCoursePicker();
    return;
  }

  if (editor.open) editor.close();
  message(notice);
  currentPage = page;
  currentConcept = concept;
  if (session?.course !== course) {
    session?.controller.abort();
    clearTimeout(session?.timer);
    session = slugPattern.test(course || '') ? {
      course, controller: new AbortController(), jobs: {}, busy: new Set(), errors: {}, pending: {}
    } : undefined;
    if (session) void refreshCourse(session);
  }

  updateCoursePicker();
  updateNavigation();
  renderPage();
}

function renderPage() {
  unmountReview?.();
  unmountReview = undefined;
  if (!session) {
    document.title = 'Learn App';
    view.replaceChildren(node('h1', 'Meine Kurse'), node('div', [
      node('h2', 'Kurs auswählen oder anlegen'),
      node('p', 'Unter „Neuer Kurs“ kannst du einen Kurs für deine Vorlesungsunterlagen anlegen.'),
      button('Neuen Kurs anlegen', () => {
        const details = document.querySelector('#new-course');
        details.open = true;
        details.querySelector('input').focus();
      }, 'primary')
    ], 'panel empty-state'));
    return;
  }
  document.title = pages[currentPage] + ' · ' + courseTitle(session.course) + ' · Learn App';
  const heading = node('div', [node('p', courseTitle(session.course), 'course-name'), node('h1', pages[currentPage])], 'page-heading');
  const body = node('div', null, 'page-body');
  view.replaceChildren(heading, body);
  if (currentPage === 'review') {
    const model = session;
    const job = node('section');
    const review = node('div', null, 'review-container');
    job.id = 'card-job';
    body.append(job, review);
    renderJobs(model);
    unmountReview = mountReview(review, model.course, { onConcept: id => navigateToConcept(model, id) });
  } else if (currentPage === 'material') {
    renderMaterial(body, session);
  } else {
    renderKnowledge(body, session);
  }
}

function syncPage(model) {
  if (session !== model) return;
  updateNavigation();
  if (currentPage === 'material') renderInventory(model);
  if (currentPage === 'overview' || currentPage === 'proposals') renderKnowledge(view.querySelector('.page-body'), model);
  renderJobs(model);
}

async function refreshCourse(model) {
  const payloads = { sources: 'sources', overview: 'overview', proposals: 'proposals' };
  await Promise.allSettled([
    ...Object.entries(payloads).map(async ([name, path]) => {
      const requestId = (model.pending[name] || 0) + 1;
      model.pending[name] = requestId;
      let value;
      let errorMessage;
      try {
        value = await requestCourse(model, path);
        if (name === 'overview' && model.pending[name] === requestId && session === model) {
          void rememberOverview(model.course, value).catch(() => {});
        }
      } catch (error) {
        if (name === 'overview' && error.status === 404) value = null;
        else {
          errorMessage = failure(error);
          if (name === 'overview') value = await cachedOverview(model.course).catch(() => null);
        }
      }
      if (model.pending[name] !== requestId || session !== model) return;
      if (value !== undefined) model[name] = value;
      model.errors[name] = errorMessage;
    }),
    pollJobs(model)
  ]);
  syncPage(model);
}

const jobResources = { analysis: 'analysis', cards: 'cards/status' };

async function pollJobs(model) {
  clearTimeout(model.timer);
  const poll = (model.poll || 0) + 1;
  model.poll = poll;
  let published = false;
  await Promise.all(Object.entries(jobResources).map(async ([job, path]) => {
    try {
      const value = await requestCourse(model, path);
      if (session !== model || model.poll !== poll) return;
      if (model.jobs[job]?.status === 'running' && value.status === 'complete') {
        if (job === 'analysis') published = true;
        else refreshReview(model.course);
      }
      model.jobs[job] = value;
      model.errors[job] = undefined;
    } catch (error) {
      if (session !== model || model.poll !== poll) return;
      model.errors[job] = failure(error);
    }
  }));
  if (session !== model || model.poll !== poll) return;
  renderJobs(model);
  if (published) {
    void refreshCourse(model);
  } else if (Object.keys(jobResources).some(job => model.jobs[job]?.status === 'running')) {
    model.timer = setTimeout(() => void pollJobs(model), 1400);
  }
}

function headingWithCount(title, value) {
  const heading = node('h2', title);
  if (value !== undefined) heading.append(node('span', String(value), 'count'));
  return heading;
}

function renderMaterial(body, model) {
  const file = node('input');
  file.type = 'file';
  file.required = true;
  file.accept = '.pdf,.ppt,.pptx,.jpg,.jpeg,.png,.webp,.mp3,.m4a,.wav,.webm,.html,.md,.txt';
  const lecture = node('input');
  lecture.required = true;
  lecture.maxLength = 200;
  lecture.placeholder = 'z. B. 01 Einführung';
  const kind = node('select', Object.entries(kinds).map(([id, name]) => new Option(name, id)));
  const submit = node('button', 'Datei hochladen', 'primary');
  const formMessage = node('p', null, 'form-message');
  formMessage.setAttribute('role', 'status');
  formMessage.hidden = true;
  const fileField = field('Datei', file);
  const fileHint = node('small', 'Maximal 24 MB pro Datei.');
  fileHint.id = 'file-hint';
  file.setAttribute('aria-describedby', fileHint.id);
  fileField.append(fileHint);
  const form = node('form', [
    node('div', [field('Vorlesung', lecture), field('Quellentyp', kind)], 'form-row'),
    fileField, node('div', [submit], 'actions'), formMessage
  ], 'stack');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!lecture.value.trim()) {
      message(formMessage, 'Gib eine Vorlesung an.', true);
      lecture.focus();
      return;
    }
    const selected = file.files[0];
    if (!selected) return;
    if (selected.size > 24_000_000) {
      message(formMessage, 'Die Datei ist größer als 24 MB.', true);
      return;
    }
    const query = new URLSearchParams({ name: selected.name, lecture: lecture.value.trim(), kind: kind.value });
    form.setAttribute('aria-busy', 'true');
    submit.disabled = true;
    message(formMessage, 'Datei wird hochgeladen …');
    try {
      await requestCourse(model, 'sources?' + query, { method: 'POST', body: selected });
      file.value = '';
      message(formMessage, 'Datei hochgeladen.');
      await refreshCourse(model);
    } catch (error) {
      message(formMessage, failure(error), true);
    } finally {
      form.removeAttribute('aria-busy');
      submit.disabled = false;
    }
  });
  const inventory = node('div');
  inventory.id = 'inventory';
  const analysis = node('section');
  analysis.id = 'analysis-job';
  body.append(node('div', [
    node('section', [node('h2', 'Material hinzufügen'), form], 'panel'),
    analysis
  ], 'material-grid'), inventory);
  renderInventory(model);
  renderJobs(model);
}

function sourceLink(model, source) {
  const link = node('a', source.name);
  link.href = coursePath(model.course, 'sources/' + encodeURIComponent(source.id));
  link.download = source.name;
  return link;
}

function renderInventory(model) {
  const element = document.querySelector('#inventory');
  if (!element) return;
  const published = new Set(model.overview?.sources.map(source => source.id));
  const contents = [headingWithCount('Hochgeladene Dateien', model.sources?.length)];
  if (model.errors.sources) contents.push(node('p', model.errors.sources, 'error'));
  if (model.sources?.length) {
    const rows = model.sources.map(source => node('tr', [
      node('td', [sourceLink(model, source), node('span', source.lecture + ' · ' + kinds[source.kind], 'mobile-meta')]),
      node('td', source.lecture),
      node('td', kinds[source.kind] || source.kind),
      node('td', [node('span', published.has(source.id) ? 'Analysiert' : 'Ausstehend', published.has(source.id) ? 'tag is-ready' : 'tag')])
    ]));
    const headings = ['Datei', 'Vorlesung', 'Quellentyp', 'Status'].map(title => {
      const header = node('th', title);
      header.scope = 'col';
      return header;
    });
    contents.push(node('div', [node('table', [node('thead', [node('tr', headings)]), node('tbody', rows)])], 'table-wrap'));
  } else if (!model.errors.sources) {
    contents.push(node('p', model.sources ? 'Für diesen Kurs sind noch keine Dateien hochgeladen.' : 'Dateien werden geladen …', 'muted'));
  }
  element.replaceChildren(node('section', contents, 'panel'));
}

function renderJobs(model) {
  renderJob(model, 'analysis', document.querySelector('#analysis-job'));
  renderJob(model, 'cards', document.querySelector('#card-job'));
}

function renderJob(model, job, element) {
  if (!element) return;
  const status = model.jobs[job]?.status;
  const detail = model.jobs[job]?.detail;
  const label = job === 'analysis' ? 'Analyse' : 'Kartengenerierung';
  const error = model.errors[job];
  element.hidden = job === 'cards' && (!navigator.onLine || Boolean(error && model.errors.overview));
  const working = model.busy.has(job);
  const canStart = job === 'analysis' ? !!model.sources?.length : !!model.overview?.topics.length;
  const text = working ? label + ' wird gestartet …' : error || ({
    idle: job === 'analysis'
      ? 'Starte die Analyse, sobald du Material hochgeladen hast.'
      : 'Erzeuge Lernkarten aus den Begriffen deiner Kursübersicht.',
    running: label + ' läuft …',
    complete: label + ' abgeschlossen.',
    failed: label + ' fehlgeschlagen.'
  })[status] || 'Status wird geladen …';

  element.className = 'panel job-panel';
  if (!element.firstChild) {
    const jobStatus = node('p', null, 'job-status');
    jobStatus.setAttribute('role', 'status');
    const detail = node('p', null, 'muted job-detail');
    const start = button('', () => void runJob(model, job), 'primary job-start');
    const retry = button('Verbindung erneut prüfen', () => void refreshCourse(model), 'job-retry');
    element.append(node('h2', label), jobStatus, detail, node('div', [start, retry], 'actions'));
  }
  const jobStatus = element.querySelector('.job-status');
  if (jobStatus.textContent !== text) message(jobStatus, text, !!error || status === 'failed');
  const jobDetail = element.querySelector('.job-detail');
  message(jobDetail, ['running', 'failed'].includes(status) && detail ? detail : '');
  const start = element.querySelector('.job-start');
  start.textContent = status === 'failed' ? 'Erneut versuchen' : job === 'analysis' ? 'Analyse starten' : 'Lernkarten generieren';
  start.disabled = !canStart || !status || working || status === 'running' || !!error;
  element.querySelector('.job-retry').hidden = !error;
}

async function runJob(model, job) {
  model.busy.add(job);
  message(notice);
  renderJobs(model);
  try {
    await requestCourse(model, job, { method: 'POST' });
    model.jobs[job] = { status: 'running' };
  } catch (error) {
    if (session === model) message(notice, failure(error), true);
  } finally {
    model.busy.delete(job);
    if (session === model) void pollJobs(model);
  }
}

function renderKnowledge(body, model) {
  if (!body) return;
  const openSources = new Set(Array.from(body.querySelectorAll('details[data-sources][open]'), item => item.dataset.sources));
  body.replaceChildren();
  if (currentPage === 'proposals') {
    renderProposals(body, model);
    return;
  }
  if (model.errors.overview) {
    const text = model.overview ? 'Offline gespeicherte Übersicht' : model.errors.overview;
    body.append(node('p', text, model.overview ? 'notice' : 'notice error'));
    if (!model.overview) body.append(node('div', [button('Übersicht erneut laden', () => void refreshCourse(model))], 'actions'));
  }
  if (!model.overview?.topics.length) {
    const text = model.overview
      ? 'Die Analyse hat keine Begriffe ergeben.'
      : model.overview === null ? 'Sobald die Analyse abgeschlossen ist, erscheinen hier die Begriffe deines Kurses.' : 'Übersicht wird geladen …';
    if (!model.errors.overview) body.append(node('p', text, 'panel'));
    return;
  }
  const topics = node('div', null, 'stack');
  for (const group of model.overview.topics) {
    const section = node('section', [headingWithCount(group.title, group.concepts.length)], 'topic');
    for (const concept of group.concepts) {
      const title = node('h3', concept.keyphrase);
      title.tabIndex = -1;
      title.dataset.concept = concept.id;
      const sourceDetails = node('details', [
        node('summary', 'Quellen (' + concept.evidenceIds.length + ')'),
        evidenceList(model, concept.evidenceIds)
      ], 'trace');
      sourceDetails.dataset.sources = concept.id;
      sourceDetails.open = openSources.has(concept.id) || concept.id === currentConcept;
      const actions = node('div', [
        button('Bearbeiten', () => openEditor(model, { ...concept, topic: group.title })),
        button('Versionsverlauf', () => void showHistory(model, concept))
      ], 'actions');
      for (const item of actions.children) item.disabled = !!model.errors.overview;
      section.append(node('article', [
        node('div', [title, node('span', concept.depth, 'tag')], 'concept-heading'),
        node('p', concept.explanation, 'long-text'),
        ...supplement(concept),
        sourceDetails,
        actions
      ], 'panel concept'));
    }
    topics.append(section);
  }
  const warnings = model.overview.warnings || [];
  if (warnings.length) body.append(node('details', [
    node('summary', 'Analysehinweise (' + warnings.length + ')'),
    node('ul', warnings.map(warning => {
      const source = model.overview.sources.find(item => item.id === warning.sourceId);
      return node('li', source ? [sourceLink(model, source), document.createTextNode(' · ' + warning.message)] : warning.message);
    }))
  ], 'panel'));
  body.append(topics);
  if (!currentConcept || model.focused === currentConcept) return;
  const target = Array.from(body.querySelectorAll('[data-concept]')).find(item => item.dataset.concept === currentConcept);
  if (target) {
    model.focused = currentConcept;
    target.focus();
    target.scrollIntoView({ block: 'center' });
  }
}

function supplement(concept) {
  if (!concept.supplementaryContext) return [];
  return [node('div', [
    node('h4', 'Ergänzender Kontext'),
    node('p', concept.supplementaryContext, 'long-text')
  ], 'supplement')];
}

function navigateToConcept(model, id) {
  model.focused = undefined;
  location.hash = route(model.course, 'overview', id);
}

function evidenceList(model, ids) {
  const findings = new Map((model.overview?.evidence || []).map(item => [item.id, item]));
  const sources = new Map((model.overview?.sources || []).map(item => [item.id, item]));
  const items = ids.map(id => findings.get(id)).filter(Boolean);
  if (!items.length) return node('p', 'Keine Quellenbelege verfügbar.', 'muted');
  return node('ul', items.map(item => {
    const source = sources.get(item.sourceId);
    const location = [item.lecture || source?.lecture, item.location].filter(Boolean).join(' · ');
    return node('li', [
      node('div', [
        ...(source ? [sourceLink(model, source)] : []),
        node('span', location, 'muted')
      ], 'citation-heading'),
      node('p', item.finding, 'long-text')
    ]);
  }), 'citations');
}

function explanationPanel(title, concept, sources) {
  return node('section', [
    node('h4', title),
    node('p', [node('strong', concept.keyphrase), document.createTextNode(' · ' + concept.topic + ' · ' + concept.depth)], 'muted'),
    node('p', concept.explanation, 'long-text'),
    ...supplement(concept),
    sources
  ], 'comparison');
}

function renderProposals(body, model) {
  if (model.errors.proposals) body.append(
    node('p', model.errors.proposals, 'notice error'),
    node('div', [button('Vorschläge erneut laden', () => void refreshCourse(model))], 'actions')
  );
  if (!model.proposals?.length) {
    if (!model.errors.proposals) body.append(node('p', model.proposals ? 'Keine offenen Vorschläge.' : 'Vorschläge werden geladen …', 'panel'));
    return;
  }
  for (const proposal of model.proposals) {
    const stale = proposal.currentRevision !== proposal.baseRevision;
    const compare = node('div', [
      explanationPanel('Aktuelle Version', proposal.current, evidenceList(model, proposal.current.evidenceIds)),
      explanationPanel('Vorgeschlagene Änderung', proposal.proposed, evidenceList(model, proposal.evidenceIds))
    ], 'comparison-grid');
    const actions = node('div', [
      button('Übernehmen', () => void resolveProposal(model, proposal, 'accept', actions), 'primary'),
      button('Verwerfen', () => void resolveProposal(model, proposal, 'dismiss', actions))
    ], 'actions');
    actions.firstChild.disabled = stale || !!model.errors.proposals;
    actions.lastChild.disabled = !!model.errors.proposals;
    body.append(node('article', [
      node('div', [
        node('h2', proposal.current.keyphrase),
        node('span', proposal.kind === 'conflict' ? 'Widerspruch' : 'Zuordnung prüfen', 'tag')
      ], 'concept-heading'),
      node('p', proposal.reason, 'long-text'),
      ...(stale ? [
        node('p', 'Die aktuelle Version wurde seit diesem Vorschlag bearbeitet. Du kannst sie manuell ändern und den Vorschlag anschließend verwerfen.', 'notice'),
        node('details', [
          node('summary', 'Version zum Zeitpunkt des Vorschlags'),
          explanationPanel('Version ' + proposal.baseRevision, proposal.original, evidenceList(model, proposal.originalEvidenceIds))
        ], 'trace'),
        editCurrent(model, proposal.current)
      ] : []),
      compare,
      actions
    ], 'panel proposal'));
  }
}

function editCurrent(model, concept) {
  const edit = button('Aktuelle Version bearbeiten', () => openEditor(model, concept));
  edit.disabled = Boolean(model.errors.proposals);
  return edit;
}

async function resolveProposal(model, proposal, decision, actions) {
  for (const control of actions.children) control.disabled = true;
  message(notice);
  try {
    await requestCourse(model, 'proposals/' + encodeURIComponent(proposal.id), {
      method: 'POST', body: { decision, baseRevision: proposal.currentRevision }
    });
    if (session === model) message(notice, decision === 'accept' ? 'Vorschlag übernommen.' : 'Vorschlag verworfen.');
  } catch (error) {
    if (session === model) message(notice, error.status === 409
      ? 'Der Vorschlag hat sich geändert. Prüfe die aktuelle Version erneut.' : failure(error), true);
  } finally {
    if (session === model) await refreshCourse(model);
  }
}

function dialogHeading(title) {
  const heading = node('h2', title);
  heading.id = 'editor-heading';
  return heading;
}

function openEditor(model, concept) {
  const labels = {
    keyphrase: 'Begriff',
    topic: 'Thema',
    explanation: 'Erklärung',
    depth: 'Tiefe',
    supplementaryContext: 'Ergänzender Kontext'
  };
  const fields = Object.entries(labels).map(([name, label]) => {
    const control = name === 'depth'
      ? node('select', ['Grundlage', 'Vertiefung', 'Anwendung'].map(value => new Option(value, value)))
      : node(['explanation', 'supplementaryContext'].includes(name) ? 'textarea' : 'input');
    control.name = name;
    control.required = name !== 'supplementaryContext';
    control.value = concept[name];
    return field(label, control);
  });
  const status = node('p', null, 'form-message');
  status.setAttribute('role', 'status');
  const save = node('button', 'Speichern', 'primary');
  const form = node('form', [
    dialogHeading('Begriff bearbeiten'),
    ...fields,
    status,
    node('div', [save, button('Abbrechen', () => editor.close())], 'actions')
  ], 'stack');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const entries = Array.from(new FormData(form), ([key, value]) => [key, value.trim()]);
    if (entries.some(([key, value]) => key !== 'supplementaryContext' && !value)) {
      message(status, 'Fülle die Pflichtfelder aus.', true);
      return;
    }
    save.disabled = true;
    message(status, 'Änderungen werden gespeichert …');
    try {
      await requestCourse(model, 'concepts/' + encodeURIComponent(concept.id), {
        method: 'PATCH', body: { baseRevision: concept.revision, patch: Object.fromEntries(entries) }
      });
      if (session !== model) return;
      if (form.isConnected) editor.close();
      message(notice, 'Änderungen gespeichert.');
      await refreshCourse(model);
    } catch (error) {
      if (error.status !== 409) {
        message(status, failure(error), true);
        save.disabled = false;
        return;
      }
      message(status, 'Dieser Begriff wurde inzwischen geändert. Kopiere bei Bedarf deinen Text, schließe das Fenster und öffne die aktuelle Version erneut.', true);
      await refreshCourse(model);
    }
  });
  editor.replaceChildren(form);
  editor.showModal();
}

async function showHistory(model, concept) {
  const content = node('div', [node('p', 'Versionsverlauf wird geladen …')], 'stack');
  content.setAttribute('aria-live', 'polite');
  editor.replaceChildren(dialogHeading('Versionsverlauf · ' + concept.keyphrase), content, button('Schließen', () => editor.close()));
  editor.showModal();
  try {
    const revisions = await requestCourse(model, 'concepts/' + encodeURIComponent(concept.id) + '/history');
    content.replaceChildren(...revisions.reverse().map(revision => explanationPanel(
      'Version ' + revision.revision,
      revision,
      evidenceList(model, revision.evidenceIds)
    )));
  } catch (error) {
    content.replaceChildren(node('p', failure(error), 'error'));
  }
}

courses.addEventListener('change', () => { if (courses.value) location.hash = route(courses.value, connection.hidden ? 'material' : 'review'); });
document.querySelector('.skip-link').addEventListener('click', event => {
  event.preventDefault();
  document.querySelector('#main').focus();
});
document.querySelector('#course-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const output = document.querySelector('#course-message');
  const input = form.elements.namedItem('name');
  const submit = form.querySelector('button');
  const slug = input.value.toLowerCase().replaceAll('ä', 'ae').replaceAll('ö', 'oe')
    .replaceAll('ü', 'ue').replaceAll('ß', 'ss').normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80).replace(/-$/g, '');
  if (!slug) {
    message(output, 'Verwende mindestens einen Buchstaben von A bis Z oder eine Ziffer.', true);
    return;
  }
  submit.disabled = true;
  message(output, 'Kurs wird angelegt …');
  try {
    const result = await request('/courses', { method: 'POST', body: { course: slug } });
    courseNames.push(result.course);
    form.reset();
    form.closest('details').open = false;
    message(output);
    location.hash = route(result.course);
    readLocation();
  } catch (error) {
    message(output, failure(error), true);
  } finally {
    submit.disabled = false;
  }
});

window.addEventListener('hashchange', readLocation);
window.addEventListener('offline', () => {
  message(connection, 'Offline');
  if (session) renderJobs(session);
});
window.addEventListener('online', () => {
  void loadCourses();
  if (session) void refreshCourse(session);
});
void loadCourses();
