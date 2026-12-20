import {cancelMediaSwitch, prepareMedia} from './revoice-comparison.js';

import {checkpoint} from './revoice-drafts.js';
const $ = id => document.getElementById(id);
const endpoint = '/api/revoice/batches';
const active = new Set(['running', 'queued']);
const stateNames = {
  planned: 'Waiting to prepare', queued: 'Queued', running: 'Processing', ready: 'Ready to review',
  complete: 'Dub ready', partial: 'Some excerpts need a retry', failed: 'Failed', cancelled: 'Stopped',
};
const actionStages = {
  prepare: 'Starting excerpt preparation…', autodub: 'Queuing the draft…',
  cancel: 'Requesting a stop…', export: 'Checking excerpts for export…',
};

function linkFor(batch, excerpt, cue) {
  const query = new URLSearchParams({batch});
  if (excerpt) query.set('project', excerpt);
  if (cue) query.set('cue', cue);
  return `?${query}`;
}

function needsNewDub(excerpt) {
  return excerpt.rendered && (excerpt.timeline_needs_render || excerpt.exportable === false);
}

function needsAttention(excerpt) {
  return Boolean(excerpt.preparation_incomplete || excerpt.unresolved_cues || excerpt.error ||
    needsNewDub(excerpt) ||
    ['failed', 'cancelled', 'partial'].includes(excerpt.status) ||
    !excerpt.rendered && ['manual', 'partial'].includes(excerpt.translation));
}

export function batchWorkspace({api, post, clock, dom}) {
  let current = null;
  let selectedBatch = '';
  let pending = '';
  let stopping = false;
  let timer;
  let readingBatch;
  let rowsSnapshot = '';
  let downloadsSnapshot = '';
  let reviewPath = '';
  let loadedReview = '';
  let previewPath = '';
  let originalPath = '';
  let hasPicture = false;
  let side = 'translated';
  let comparisonChange = 0;
  let changingAudio = false;
  const picture = $('batch-video');
  const audio = $('batch-audio');
  const playhead = $('batch-playhead');
  let workspace, resume;
  const list = $('batch-excerpts').closest('.batch-table');
  function rememberBatch() {
    if (!workspace || !current || $('batch-panel').hidden) return;
    workspace.write(() => ({
      filter: $('batch-attention-only').checked, scroll: list.scrollTop,
      preview: $('batch-preview').open, review: $('batch-review').open,
      time: resume?.time ?? player().currentTime, side: resume?.side || side, path: previewPath,
    }), 450);
  }
  list.addEventListener('scroll', rememberBatch, {passive: true});
  $('batch-attention-only').addEventListener('change', rememberBatch);
  for (const id of ['batch-review','batch-preview']) $(id).addEventListener('toggle', rememberBatch);

  function pathname(id) {
    return `${endpoint}/${encodeURIComponent(id)}`;
  }

  function error(message, canRetry = false) {
    if ($('batch-error').textContent !== message) $('batch-error').textContent = message;
    $('batch-error').hidden = !message;
    $('batch-recovery').hidden = !message;
    $('batch-retry-status').hidden = !canRetry;
  }

  function stopPolling() {
    clearTimeout(timer);
    readingBatch?.abort();
    readingBatch = undefined;
  }

  function syncHistorySelection() {
    const picker = $('batch-select');
    picker.value = Array.from(picker.options).some(option => option.value === selectedBatch) ? selectedBatch : '';
  }

  function select(id, projectId) {
    if (id !== selectedBatch) {
      stopPolling();
      stopping = false;
      error('');
    }
    selectedBatch = id;
    syncHistorySelection();
    const visible = Boolean(id && !projectId);
    $('batch-panel').hidden = !visible;
    if (!visible) {
      stopPolling();
      if (changingAudio) {
        comparisonChange += 1;
        changingAudio = false;
        cancelMediaSwitch(audio);
      }
      pausePreview();
    }
    $('batch-back').hidden = !id || !projectId;
    if (id) $('batch-back').href = linkFor(id);
    return visible;
  }

  function filterExcerpts() {
    const onlyAttention = !$('batch-attention-field').hidden && $('batch-attention-only').checked;
    const rows = Array.from($('batch-excerpts').rows);
    let visible = 0;
    for (const row of rows) {
      row.hidden = onlyAttention && row.dataset.attention !== 'true';
      if (!row.hidden) visible += 1;
    }
    const counter = $('batch-excerpt-count');
    counter.hidden = !onlyAttention;
    if (onlyAttention) counter.value = `${visible} of ${rows.length} shown`;
  }

  function exportPath(batch, artifact) {
    const base = `${pathname(batch.id)}/artifacts/${encodeURIComponent(artifact.id)}`;
    return batch.export_revision ? `${base}?${new URLSearchParams({revision: batch.export_revision})}` : base;
  }

  function player() { return hasPicture ? picture : audio; }

  function comparisonStatus(message) {
    const status = $('batch-comparison-status');
    status.textContent = message;
    status.hidden = !message;
  }

  function refreshTransport() {
    const master = player();
    const duration = Number.isFinite(master.duration) ? master.duration : Math.max(0, (current?.end || 0) - (current?.start || 0));
    playhead.max = String(duration);
    playhead.value = String(master.currentTime);
    const elapsed = clock(master.currentTime, true);
    const length = clock(duration, true);
    const sourceTime = current?.start > 0 ? `Source time ${clock(current.start + master.currentTime, true)}` : '';
    $('batch-clock').value = `${elapsed} / ${length}`;
    $('batch-clock').title = sourceTime;
    playhead.setAttribute('aria-valuetext', [`${elapsed} of ${length}`, sourceTime].filter(Boolean).join(', '));
    $('batch-play').textContent = master.paused ? 'Play' : 'Pause';
    $('batch-play').disabled = changingAudio || !previewPath;
    playhead.disabled = changingAudio || !duration || !previewPath;
    $('batch-original').disabled = changingAudio;
    $('batch-translated').disabled = changingAudio;
    $('batch-original').setAttribute('aria-pressed', String(side === 'original'));
    $('batch-translated').setAttribute('aria-pressed', String(side === 'translated'));
  }

  function followPicture(force = false) {
    if (!hasPicture || side !== 'original' || !Number.isFinite(audio.duration)) return;
    if (force || Math.abs(audio.currentTime - picture.currentTime) > .14) {
      audio.currentTime = Math.min(picture.currentTime, audio.duration);
    }
  }

  function pausePreview() {
    picture.pause();
    audio.pause();
    refreshTransport();
  }

  async function playPreview() {
    const active = comparisonChange;
    try {
      const master = player();
      if (master.ended) master.currentTime = 0;
      followPicture(true);
      await master.play();
      if (active === comparisonChange && !master.paused && hasPicture && side === 'original') await audio.play();
    } catch {
      if (active !== comparisonChange) return;
      pausePreview();
      comparisonStatus('Playback could not start. Press Play to try again.');
    }
  }

  async function chooseSound(next) {
    if (changingAudio || next === side || next === 'original' && !originalPath) return;
    const active = ++comparisonChange;
    const master = player();
    const time = master.currentTime;
    const playing = !master.paused;
    const original = next === 'original';
    const previousAudio = audio.getAttribute('src');
    changingAudio = true;
    pausePreview();
    comparisonStatus(!hasPicture || original ? `Loading ${original ? 'original' : 'translated'} audio…` : '');
    try {
      if (!hasPicture || original) {
        const ready = await prepareMedia(audio, original ? originalPath : previewPath, time);
        if (!ready || active !== comparisonChange) return;
      }
      side = next;
      picture.muted = original;
      comparisonStatus(original && hasPicture ? 'Original audio with the exported picture.' : '');
    } catch {
      if (active !== comparisonChange) return;
      if (!hasPicture && previousAudio) await prepareMedia(audio, previousAudio, time).catch(() => {});
      if (active !== comparisonChange) return;
      comparisonStatus(`${original ? 'Original' : 'Translated'} audio could not be loaded. Try selecting it again.`);
    } finally {
      if (active === comparisonChange) {
        changingAudio = false;
        refreshTransport();
      }
    }
    if (playing && active === comparisonChange && $('batch-preview').open) await playPreview();
  }

  function displayPreview(batch) {
    const video = batch.artifacts.find(artifact => artifact.id === 'video');
    const translatedAudio = batch.artifacts.find(artifact => artifact.id === 'audio');
    const artifact = video || translatedAudio;
    const path = artifact ? exportPath(batch, artifact) : '';
    originalPath = batch.original_comparison ? `${pathname(batch.id)}/comparison/original` : '';
    $('batch-preview').hidden = !path;
    $('batch-comparison').hidden = !path || !originalPath;
    $('batch-preview-heading').textContent = originalPath ? 'Compare full project audio' : video ? 'Watch the combined video' : 'Listen to the combined audio';
    if (path === previewPath) {
      if (!originalPath && side === 'original') void chooseSound('translated');
      return;
    }
    comparisonChange += 1;
    cancelMediaSwitch(audio);
    changingAudio = false;
    pausePreview();
    side = 'translated';
    previewPath = path;
    hasPicture = Boolean(video);
    picture.hidden = !hasPicture;
    picture.muted = false;
    for (const media of [picture, audio]) {
      media.removeAttribute('src');
      media.load();
    }
    if (path) player().src = path;
    comparisonStatus(path && batch.original_comparison === false ? 'Original audio is unavailable for one or more excerpts.' : '');
    refreshTransport();
  }

  async function loadReview() {
    const path = reviewPath;
    const status = $('batch-review-status');
    if (!path || !$('batch-review').open || loadedReview === path) return;
    loadedReview = path;
    status.textContent = 'Loading the dialogue review…';
    try {
      const report = await api(path);
      if (reviewPath !== path) return;
      const groups = (report.excerpts || []).flatMap(excerpt => {
        const item = current.excerpts.find(candidate => candidate.index === excerpt.index);
        const cues = excerpt.cues || [];
        const notes = excerpt.processing_notes || [];
        if (!item || !cues.length && !notes.length) return [];
        const details = dom('details');
        const count = cues.length ? ` · ${cues.length} ${cues.length === 1 ? 'flagged line' : 'flagged lines'}` : '';
        details.append(dom('summary', `Excerpt ${item.index} · ${clock(item.start, true)}–${clock(item.end, true)}${count}`));
        const list = dom('ul', undefined, {class: 'review-cues'});
        for (const cue of cues) {
          const line = dom('li');
          line.append(dom('a', `${clock(cue.start, true)} · Open line`, {
            href: linkFor(current.id, item.id, cue.cue_id), class: 'text-link',
          }));
          if (cue.source_text) line.append(dom('p', cue.source_text));
          if (cue.target_text) line.append(dom('p', cue.target_text, {class: 'hint'}));
          line.append(dom('p', cue.message, {class: 'draft-line-warning'}));
          list.append(line);
        }
        for (const note of notes) list.append(dom('li', note.message, {class: 'hint'}));
        details.append(list);
        return [details];
      });
      $('batch-review-list').replaceChildren(...groups);
      status.textContent = groups.length ? '' : 'This export has no flagged dialogue or processing notes.';
    } catch (failure) {
      if (reviewPath !== path) return;
      loadedReview = '';
      status.textContent = `${failure.message} Reopen this section to retry.`;
    }
  }

  function displayDownloads(batch) {
    const snapshot = JSON.stringify([batch.id, batch.artifacts, batch.export_revision, batch.original_comparison]);
    if (snapshot === downloadsSnapshot) return;
    downloadsSnapshot = snapshot;
    $('batch-exports').replaceChildren(...batch.artifacts.map(artifact => dom('a', artifact.label, {
      href: exportPath(batch, artifact), class: 'text-link', download: '',
    })));
    displayPreview(batch);
    const review = batch.artifacts.find(artifact => artifact.id === 'review');
    const path = review ? exportPath(batch, review) : '';
    if (path !== reviewPath) {
      reviewPath = path;
      loadedReview = '';
      $('batch-review-list').replaceChildren();
      $('batch-review-status').textContent = '';
    }
    $('batch-review').hidden = !path;
    void loadReview();
  }

  function display(batch) {
    const initial = current?.id !== batch.id;
    if (initial) {
      workspace?.close();
      workspace = checkpoint('batch:' + batch.id, {privateCopy: false});
      resume = workspace.read();
      $('batch-attention-only').checked = resume?.filter === true;
    }
    current = batch;
    const busy = active.has(batch.status);
    if (!busy) stopping = false;
    const total = batch.excerpts.length;
    const fullyDubbed = batch.complete_dubs ?? batch.rendered;
    const remaining = Math.max(0, total - fullyDubbed);
    const remainingExcerpts = remaining === 1 ? 'one excerpt' : `${remaining} excerpts`;
    const canResume = batch.excerpts.some(excerpt => !excerpt.prepared &&
      (excerpt.preparation_incomplete || !excerpt.rendered && ['planned', 'failed', 'cancelled'].includes(excerpt.status)));
    const running = batch.excerpts.find(excerpt => excerpt.id === batch.active_excerpt);
    const reviewCues = batch.review_cues ?? batch.excerpts.reduce((count, excerpt) => count + (excerpt.unresolved_cues || 0), 0);
    const needsDraft = batch.exportable && (batch.export_current === false || !batch.artifacts.length);
    const useEditor = Boolean(batch.source?.editor_workflow);
    const staleExport = batch.export_current === false && batch.artifacts.length > 0;
    const currentFinal = batch.export_current === true && batch.artifacts.length > 0 && !batch.draft_export && !batch.review_export;
    $('batch-heading').textContent = batch.name;
    $('batch-summary').textContent = [
      `${clock(batch.start, true)} – ${clock(batch.end, true)}`,
      `${batch.prepared} of ${total} prepared`,
      `${fullyDubbed} of ${total} ready to export`,
      reviewCues ? `${reviewCues} ${reviewCues === 1 ? 'line needs' : 'lines need'} review` : '',
    ].filter(Boolean).join(' · ');
    const stage = pending ? actionStages[pending] : stopping ? 'Stopping…' :
      !busy && staleExport && !batch.error ? 'Edits need a new export' :
      [...new Set([batch.stage || stateNames[batch.status], running?.stage])].filter(Boolean).join(' · ');
    if ($('batch-stage').textContent !== stage) $('batch-stage').textContent = stage;
    const excerptShare = batch.active_action === 'autodub' ? 90 : 100;
    const progress = running ? Math.max(batch.progress, (running.index - 1 + (running.progress || 0) / 100) * excerptShare / total) : batch.progress;
    const meter = $('batch-progress');
    const percent = $('batch-percent');
    const determinate = busy && !pending && Number.isFinite(progress);
    meter.hidden = !busy && !pending;
    percent.hidden = !determinate;
    if (determinate) {
      meter.value = Math.max(0, Math.min(100, progress));
      percent.textContent = `${Math.round(meter.value)}%`;
    } else meter.removeAttribute('value');
    $('batch-prepare').hidden = busy || !canResume;
    $('batch-prepare').disabled = pending;
    $('batch-prepare').textContent = batch.status === 'planned' ? 'Prepare excerpts' : 'Resume preparation';
    $('batch-autodub').hidden = useEditor || busy || (fullyDubbed === total && batch.artifacts.length > 0 && !needsDraft);
    $('batch-autodub').disabled = pending;
    const savedRetry = batch.status !== 'complete' && batch.active_action === 'autodub' && batch.retry_existing;
    const retryFlagged = Boolean(reviewCues && (savedRetry || batch.status === 'complete' && !needsDraft));
    $('batch-autodub').dataset.retryExisting = String(retryFlagged);
    $('batch-autodub').textContent = retryFlagged ? 'Retry flagged lines' :
      needsDraft || fullyDubbed === total ? 'Assemble full draft' :
      batch.active_action === 'autodub' ? 'Resume draft dubs' : 'Create draft dubs';
    $('batch-cancel').hidden = !busy;
    $('batch-cancel').disabled = Boolean(pending) || stopping;
    $('batch-export').disabled = busy || pending || fullyDubbed !== total;
    $('batch-export').textContent = currentFinal ? 'Export again' : batch.artifacts.length ? 'Export latest dubs' : 'Export full project';
    const reviewable = batch.excerpts.filter(excerpt => !excerpt.preparation_incomplete && !active.has(excerpt.status) &&
      (excerpt.prepared ?? (excerpt.rendered || excerpt.status === 'ready')));
    const next = reviewable.find(excerpt => needsNewDub(excerpt) || excerpt.unresolved_cues || excerpt.draft_review_required ||
      !excerpt.rendered && ['manual', 'partial'].includes(excerpt.translation)) ??
      (useEditor ? reviewable.find(excerpt => !excerpt.rendered) : undefined);
    const hint = $('batch-review-hint');
    hint.textContent = busy ? 'You can leave this page while Revoice works. Reopen the project to see saved results.' :
      pending ? '' :
      canResume && !batch.prepared && !batch.artifacts.length ? 'Prepare the source before reviewing its excerpts.' :
      staleExport ? (!useEditor && needsDraft && remaining ?
        'This preview uses an earlier version. Assemble full draft to include your changes.' : remaining ?
        `The previous export is available. Finish ${remainingExcerpts} to export the latest version.` :
        'The previous export is available. Export latest dubs to include your changes.') :
      useEditor && remaining ? `Finish ${remainingExcerpts} before exporting.${next ? '' : ' Open a prepared excerpt to review its timeline and render the dub.'}` :
      batch.review_export ? (reviewCues ?
        'The combined draft keeps original speech on flagged lines. Review them below or open an excerpt to make corrections.' :
        'The combined draft is ready. The review report lists any processing steps that used an alternative.') :
      batch.draft_export ? 'The combined draft is ready to watch. The final export is available after all lines are resolved.' :
      currentFinal ? 'The full dub is ready to preview or download.' :
      fullyDubbed === total ? 'Export the full project to join the dubs and subtitles.' :
      'Open an excerpt to check its speakers, translation and draft.';
    hint.hidden = !hint.textContent;
    const continuation = $('batch-continue');
    continuation.hidden = Boolean(busy || pending || !next);
    if (!continuation.hidden) {
      continuation.textContent = `Continue with excerpt ${next.index}`;
      continuation.href = linkFor(batch.id, next.id);
    }
    error(batch.error || '');
    $('batch-downloads').hidden = !batch.artifacts.length;
    $('batch-downloads').dataset.stale = String(staleExport);
    $('batch-download-heading').textContent = staleExport ? 'Previous export' : batch.review_export ? 'Review draft downloads' :
      batch.draft_export ? 'Draft downloads' : 'Final downloads';
    $('batch-verification').hidden = !batch.verified_export;
    $('batch-verification').textContent = staleExport ? 'Verified audio and video.' : 'The full video and audio passed media verification.';
    displayDownloads(batch);
    $('step-source').removeAttribute('aria-current');
    $(batch.artifacts.length ? 'step-review' : 'step-render').removeAttribute('aria-current');
    $(batch.artifacts.length ? 'step-render' : 'step-review').setAttribute('aria-current', 'step');
    $('batch-attention-field').hidden = !batch.excerpts.some(needsAttention);
    if ($('batch-attention-field').hidden) $('batch-attention-only').checked = false;
    const snapshot = JSON.stringify([batch.id, batch.excerpts]);
    if (rowsSnapshot === snapshot) return;
    rowsSnapshot = snapshot;
    const focusedId = document.activeElement?.dataset?.excerpt;
    const rows = batch.excerpts.map(item => {
      const row = dom('tr');
      const attention = needsAttention(item);
      row.dataset.attention = String(attention);
      if (active.has(item.status)) row.dataset.state = 'working';
      else if (attention) row.dataset.state = 'attention';
      const time = `${clock(item.start, true)} – ${clock(item.end, true)}`;
      const detail = active.has(item.status) ? item.stage || stateNames[item.status] :
        item.preparation_incomplete ? 'Preparation needs a retry' : item.rendered && item.timeline_needs_render ? 'Edited since last dub' :
        needsNewDub(item) ? 'Dub files need a new render' : item.rendered ? item.unresolved_cues ?
        'Draft includes original speech' : item.draft_review_required ? 'Draft ready to review' :
        item.lip_synced ? 'Dub ready · lip-sync available' : 'Dub ready' : stateNames[item.status] || item.status;
      const status = dom('td');
      status.append(dom('span', detail));
      if (item.error) status.append(dom('small', item.error, {class: 'batch-row-note'}));
      else if (item.unresolved_cues) status.append(dom('small', `${item.unresolved_cues} ${item.unresolved_cues === 1 ? 'line needs' : 'lines need'} review`, {class: 'batch-row-note'}));
      else if (item.translation === 'manual' || item.translation === 'partial') status.append(dom('small', 'Translation needs review', {class: 'batch-row-note'}));
      if (Number.isInteger(item.speaker_count) && item.speaker_count > 0) {
        status.append(dom('small', `${item.speaker_count} ${item.speaker_count === 1 ? 'speaker' : 'speakers'}`, {class: 'batch-row-note'}));
      }
      const actions = dom('td');
      if (item.status === 'planned') actions.textContent = '—';
      else actions.append(dom('a', needsNewDub(item) ? 'Open editor' :
        item.rendered ? 'View dub' : active.has(item.status) || item.status === 'failed' ? 'View stages' : 'Open excerpt', {
        class: 'text-link', href: linkFor(batch.id, item.id), 'data-excerpt': item.id,
        'aria-label': `Open excerpt ${item.index}`,
      }));
      row.append(dom('td', String(item.index)), dom('td', time), status, actions);
      return row;
    });
    $('batch-excerpts').replaceChildren(...rows);
    filterExcerpts();
    if (initial && resume) {
      if (Number.isFinite(resume.scroll)) list.scrollTop = resume.scroll;
      if (resume.review && !$('batch-review').hidden) $('batch-review').open = true;
      else if (resume.preview && !$('batch-preview').hidden) $('batch-preview').open = true;
      if (!previewPath || resume.path !== previewPath || !resume.preview) resume = null;
      else player().preload = 'metadata';
    }
    if (focusedId) $('batch-excerpts').querySelector(`[data-excerpt="${CSS.escape(focusedId)}"]`)?.focus();
  }

  async function open(id, first = false, notice = '') {
    if (pending || id !== selectedBatch || $('batch-panel').hidden) return;
    stopPolling();
    const request = new AbortController();
    const retry = $('batch-retry-status');
    retry.disabled = true;
    readingBatch = request;
    try {
      const result = await api(pathname(id), {signal: request.signal});
      if (request.signal.aborted) return;
      display(result);
      if (notice) error(notice);
      if (first) $('batch-heading').focus({preventScroll: true});
      if (active.has(result.status)) timer = setTimeout(() => void open(id), 1800);
    } catch (failure) {
      if (request.signal.aborted) return;
      if (current?.id !== id) $('batch-stage').textContent = 'Project could not be opened.';
      error(failure.message, true);
      if (failure.status !== 404 && current?.id === id && active.has(current.status)) timer = setTimeout(() => void open(id), 3500);
    } finally {
      if (readingBatch === request) {
        readingBatch = undefined;
        retry.disabled = false;
      }
    }
  }

  async function action(name) {
    if (!current || pending) return;
    const {id} = current;
    if (name === 'cancel' && stopping) return;
    const query = name === 'autodub' ? `?retry_existing=${$('batch-autodub').dataset.retryExisting}` : '';
    pending = name;
    stopPolling();
    display(current);
    let updated;
    let failureMessage;
    try {
      updated = await post(`${pathname(id)}/${name}${query}`);
    } catch (failure) {
      failureMessage = failure.message;
    } finally {
      pending = '';
    }
    if (id !== selectedBatch || $('batch-panel').hidden) return;
    stopping = name === 'cancel' && Boolean(updated) && active.has(updated.status);
    display(updated || current);
    if (failureMessage) error(failureMessage);
    if (active.has(current.status)) timer = setTimeout(() => void open(id), failureMessage ? 3500 : 1800);
  }

  async function loadHistory() {
    const list = await api(endpoint).catch(() => null);
    if (!Array.isArray(list)) return;
    $('batch-select').replaceChildren(new Option('Open a long project', ''), ...list.map(item =>
      new Option(`${item.name} · ${clock(item.start)}–${clock(item.end)}`, item.id)));
    $('batch-history').hidden = !list.length;
    syncHistorySelection();
  }

  $('batch-select').addEventListener('change', event => { if (event.target.value) location.href = linkFor(event.target.value); });
  $('batch-retry-status').addEventListener('click', () => void open(selectedBatch, true));
  $('batch-attention-only').addEventListener('change', filterExcerpts);
  $('batch-review').addEventListener('toggle', () => void loadReview());
  $('batch-preview').addEventListener('toggle', () => { if (!$('batch-preview').open) pausePreview(); });
  $('batch-original').addEventListener('click', () => void chooseSound('original'));
  $('batch-translated').addEventListener('click', () => void chooseSound('translated'));
  $('batch-play').addEventListener('click', () => { if (player().paused) void playPreview(); else pausePreview(); });
  playhead.addEventListener('input', () => {
    resume = null;
    player().currentTime = Number(playhead.value);
    followPicture(true);
    rememberBatch();
  });
  for (const media of [picture, audio]) {
    for (const name of ['loadedmetadata', 'timeupdate', 'play', 'pause', 'ended']) {
      media.addEventListener(name, () => {
        if (media !== player()) return;
        if (name === 'loadedmetadata' && resume && previewPath === resume.path) {
          const saved = resume;
          resume = null;
          if (Number.isFinite(saved.time) && saved.time > 0 && saved.time < media.duration) media.currentTime = saved.time;
          if (saved.side === 'original' && originalPath) void chooseSound('original');
        }
        if (name === 'timeupdate' && !changingAudio && !resume) rememberBatch();
        if (name === 'timeupdate') followPicture();
        if (name === 'pause' || name === 'ended') audio.pause();
        refreshTransport();
      });
    }
  }
  $('batch-prepare').addEventListener('click', () => void action('prepare'));
  $('batch-autodub').addEventListener('click', () => void action('autodub'));
  $('batch-cancel').addEventListener('click', () => void action('cancel'));
  $('batch-export').addEventListener('click', () => void action('export'));

  return {select, open, loadHistory, linkFor};
}
