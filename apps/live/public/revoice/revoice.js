import {batchWorkspace} from './revoice-batches.js';
import {cancelMediaSwitch, prepareMedia} from './revoice-comparison.js';
import {createTimelineEditor} from './revoice-timeline.js';
import {checkpoint, fields, restoreFields, flushDrafts, draftNotice} from './revoice-drafts.js';

const $ = id => document.getElementById(id);
const ENDPOINT = '/api/revoice';
const MAX_LENGTH = 360;
const MAX_BATCH_LENGTH = 4 * 3600;
const MAX_BATCH_EXCERPTS = 240;
const PROJECT_STATUS_TIMEOUT = 12_000;
const ACTIVE = new Set(['queued', 'running']);
const absent = {id: '', status: '', cues: [], speakers: [], artifacts: []};
let status;
let voices = [];
const knownVoices = new Set();
let project = absent;
let draft;
let draftSnapshot = '';
let artifactSnapshot = '';
let draftDirty = false;
let reviewFilterTouched = false;
let busy = false;
let poll;
let selection = 0;
let requestInFlight;
let projectConfirmed = false;
let projectStatusError = '';
let stopRequested = false;
let currentArtifact;
let previewRequest = 0;
let displayedResult;
let auditionEnd;
let requestedCue;
let upload;
let guestRecording;
let localSource;
let lastTimestampLink;
const editedSourceRangeFields = new Set();
const youtubeRangeFields = new Map();
let reviewSample;
let savingVoice = false;
let timelineVisible = false;
let classicReview = false;
let dialogueCopy, reviewCopy, sampleCopy, maskCopy;
const lastProject = checkpoint('recent', {privateCopy: false});
let setup, pendingSetup = false, previousFile = '';
const restoredPanels = new WeakMap();
const setupFields = ['source-url', 'source-start', 'source-end', 'source-range', 'source-language', 'target-language',
  'auto-draft-long-project', 'auto-lipsync', 'expected-speakers', 'cleanup', 'restoration', 'diarizer',
  'batch-size', 'diarization-grouping', 'diarization-step', 'diarization-smooth', 'diarization-turn'];
const maskFields = ['mask-start', 'mask-end', 'mask-x', 'mask-y', 'mask-width', 'mask-height'];
const voiceFields = ['save-voice-name', 'save-voice-transcript', 'save-voice-model'];
const reviewFields = ['speaker-filter', 'draft-warning-filter', 'audio-mode'];

function rememberSetup() {
  if (!setup) { pendingSetup = true; return; }
  if (project.id || batchFromURL()) return;
  // This compact form can save on input, including a pasted link that
  // never loses focus before the browser process closes.
  setup.write(() => ({
    fields: fields(setupFields), source: configuredSource(), name: $('source-file').files[0]?.name || previousFile,
    manual: [...editedSourceRangeFields], timestamps: [...youtubeRangeFields], timestampLink: lastTimestampLink, voices: [...knownVoices],
    panels: [...$('source-form').querySelectorAll('details')].map(item => item.open),
  }));
}

function openSetup() {
  const recent = lastProject.read();
  const valid = /^[a-zA-Z0-9_-]{1,80}$/;
  if (valid.test(recent?.project || '') || /^[a-f0-9]{32}$/.test(recent?.batch || '')) {
    const query = new URLSearchParams();
    if (valid.test(recent.project || '')) query.set('project', recent.project);
    if (/^[a-f0-9]{32}$/.test(recent.batch || '')) query.set('batch', recent.batch);
    $('resume-project').href = '?' + query;
    $('resume-project').title = recent.name || 'Last project';
    show('resume-project', true);
  }
  if (setup) return;
  setup = checkpoint('setup:' + (guestRecording?.id || 'new'), {onState: state => {
    const notes = {pending: 'Saving…', saved: 'Setup saved locally', tab: 'Setup in this tab only',
      failed: 'Setup not saved', cleared: ''};
    message('setup-save', notes[state]);
    show('reset-setup', state !== 'cleared');
  }});
  if (pendingSetup) { rememberSetup(); return; }
  const data = setup.read();
  if (!data?.fields) return;
  restoreFields(setupFields, data.fields);
  const radio = [...document.querySelectorAll('input[name="source"]')].find(r => r.value === data.source && !r.disabled);
  if (radio) radio.checked = true;
  previousFile = typeof data.name === 'string' ? data.name : '';
  if (previousFile) message('source-file-hint', 'Select ' + previousFile + ' again to reconnect the local file.');
  lastTimestampLink = typeof data.timestampLink === 'string' ? data.timestampLink : '';
  for (const id of ['source-start','source-end']) {
    if (Array.isArray(data.manual) && data.manual.includes(id)) editedSourceRangeFields.add(id);
    const pair = Array.isArray(data.timestamps) && data.timestamps.find(p => Array.isArray(p) && p[0] === id);
    if (typeof pair?.[1] === 'string') youtubeRangeFields.set(id, pair[1]);
  }
  // A pasted link may have been saved before blur applied its timestamps.
  prefillYoutubeRange();
  for (const id of Array.isArray(data.voices) ? data.voices : []) {
    if (knownVoices.size < Math.min(8, Number(status.max_speaker_profiles) || 0) &&
        voices.some(v => v.id === id)) knownVoices.add(id);
  }
  $('source-form').querySelectorAll('details').forEach((item, i) => {
    if (typeof data.panels?.[i] === 'boolean' && item.open !== data.panels[i]) {
      item.open = data.panels[i];
      restoredPanels.set(item, item.open);
    }
  });
  renderKnownVoices();
  refreshSourceFields();
  show('reset-setup', true);
  message('setup-save', setup.tab() ? 'Setup restored in this tab' : 'Setup restored');
}

function captureReview() {
  if (!projectConfirmed || !project.id || !draft?.cues.length) return;
  reviewCopy?.write(() => ({fields: fields(reviewFields), classicReview, reviewFilterTouched}), 200);
}

function scriptBase() {
  return JSON.stringify([project.prepared_at, project.latest_render, project.target_language,
    project.cues.map(c => [c.id, c.start, c.end, c.source_text, c.speaker, c.target_text, c.keep_original]),
    project.speakers.map(s => [s.id, s.label, s.profile_id])]);
}

function restoreReview() {
  const saved = dialogueCopy?.read();
  if (saved && project.cues.length && !project.source?.editor_workflow) {
    if (saved.base === scriptBase() && saved.cues?.length === draft.cues.length &&
        saved.speakers?.length === draft.speakers.length && Array.isArray(saved.cues) && Array.isArray(saved.speakers) &&
        saved.cues.every((c,i) => c?.id === draft.cues[i].id && typeof c.target_text === 'string') &&
        saved.speakers.every((s,i) => s?.id === draft.speakers[i].id && typeof s.label === 'string')) {
      draft.speakers.forEach((speaker,i) => {
        speaker.label = saved.speakers[i].label;
        speaker.profile_id = saved.speakers[i].profile_id || null;
      });
      draft.cues.forEach((cue,i) => {
        const edit = saved.cues[i];
        cue.target_text = edit.target_text;
        if (draft.speakers.some(s => s.id === edit.speaker)) cue.speaker = edit.speaker;
        if (isDraftRepair()) cue.keep_original = edit.keep_original === true;
      });
      draftDirty = true;
      show('script-save', true);
      message('script-save', dialogueCopy.tab() ? 'Dialogue restored from this tab.' : 'Local dialogue draft restored.');
      drawSpeakers();
      drawScript();
      $('project-autodub').disabled = true;
    } else {
      draftNotice('A previous dialogue draft belongs to a different version. Download it before making new edits.',
        JSON.stringify(saved), 'dialogue');
    }
  }
  const prefs = reviewCopy?.read();
  if (prefs) {
    restoreFields(reviewFields, prefs.fields);
    classicReview = prefs.classicReview === true && !project.source?.editor_workflow;
    reviewFilterTouched = prefs.reviewFilterTouched === true;
    filterScript();
    refreshEditorVisibility();
  }
  refreshRender();
}

function dom(tag, text, attrs = {}) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
  return element;
}

function show(id, visible) {
  $(id).hidden = !visible;
}

function message(id, text) {
  if ($(id).textContent !== text) $(id).textContent = text;
}

function error(text) {
  message('page-error', text);
  show('page-error', Boolean(text));
}

function apiError(detail, code) {
  if (typeof detail === 'string') return detail;
  if (detail?.message) return detail.message;
  if (Array.isArray(detail)) return detail.map(item => item.msg).filter(Boolean).join(' ');
  if (code === 404) return 'Revoice could not find this feature or project. Reload Mymio and try again.';
  return `Mymio could not complete the request (${code}).`;
}

async function api(path, {body, signal, method = 'GET'} = {}) {
  const headers = {};
  if (method !== 'GET') headers['X-Mymio-Revoice'] = '1';
  if (body && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const response = await fetch(path, {method, body, headers, signal, cache: 'no-store'});
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const failure = new Error(apiError(data?.detail, response.status));
    failure.status = response.status;
    throw failure;
  }
  if (data === null) throw new Error('Mymio returned an unreadable result.');
  return data;
}

function post(path, body) {
  return api(path, {body, method: 'POST'});
}

function projectPath(id = project.id) {
  return `${ENDPOINT}/projects/${encodeURIComponent(id)}`;
}

function parseTime(value) {
  const parts = value.trim().split(':');
  if (parts.length > 3 || parts.some((part, index) =>
    !(index === parts.length - 1 ? /^\d+(?:\.\d+)?$/ : /^\d+$/).test(part) || (parts.length > 1 && index > 0 && Number(part) >= 60))) return NaN;
  return parts.reduce((seconds, part) => seconds * 60 + Number(part), 0);
}

function sourceDuration(start, end, extended) {
  return extended ? (Math.round(end * 1000) - Math.round(start * 1000)) / 1000 :
    Math.round((end - start) * 1_000_000) / 1_000_000;
}

function clock(value, precise = false) {
  const milliseconds = Math.round(Math.max(0, Number(value) || 0) * 1000);
  const hours = Math.floor(milliseconds / 3600000);
  const minutes = Math.floor(milliseconds / 60000) % 60;
  const seconds = String(Math.floor(milliseconds / 1000) % 60).padStart(2, '0');
  const fraction = precise ? `.${String(milliseconds % 1000).padStart(3, '0').slice(0, Number(precise))}` : '';
  return `${hours ? `${hours}:${String(minutes).padStart(2, '0')}` : minutes}:${seconds}${fraction}`;
}

function configuredSource() {
  return document.querySelector('input[name="source"]:checked').value;
}

function renderKnownVoices() {
  const limit = Math.min(8, Number(status?.max_speaker_profiles) || 0);
  show('known-speakers-options', limit > 0 && voices.length > 0);
  message('known-speaker-count', knownVoices.size ? `(${knownVoices.size})` : '');
  const select = $('speaker-profile');
  const remaining = voices.filter(voice => !knownVoices.has(voice.id));
  select.replaceChildren(...remaining.map(voice => new Option(voice.name, voice.id)));
  select.disabled = $('add-speaker-profile').disabled = knownVoices.size >= limit || !remaining.length;
  const list = $('known-speaker-list');
  list.replaceChildren(...voices.filter(voice => knownVoices.has(voice.id)).map(voice => {
    const item = dom('li');
    const remove = dom('button', 'Remove', {type: 'button', class: 'text-link', 'aria-label': `Remove ${voice.name}`});
    remove.addEventListener('click', () => {
      knownVoices.delete(voice.id);
      rememberSetup();
      renderKnownVoices();
      $('speaker-profile').focus();
    });
    item.append(dom('span', voice.name), remove);
    return item;
  }));
  list.hidden = !list.childElementCount;
}

function refreshSourceFields() {
  const source = configuredSource();
  const file = source === 'file';
  const youtube = source === 'youtube';
  show('source-file-field', file);
  show('source-url-field', youtube);
  show('source-guest-field', source === 'guest');
  $('source-file').disabled = !file || busy;
  $('source-url').disabled = !youtube || busy;
  $('source-file').required = file;
  $('source-url').required = youtube;
  $('known-speakers').disabled = busy;
  const hasSource = file ? Boolean($('source-file').files[0]) : youtube ? Boolean($('source-url').value.trim()) : Boolean(guestRecording);
  const mediaReady = status?.media_ready === true;
  const sourceReady = !youtube || status?.youtube_ready === true;
  $('prepare').disabled = busy || !mediaReady || !sourceReady || !hasSource;
  $('use-file-range').disabled = busy;
  $('use-guest-range').disabled = busy;
  const mode = $('source-range').value;
  const full = mode === 'full';
  const extended = mode !== 'excerpt';
  show('range-fields', !full);
  show('range-hint', !full);
  for (const id of ['source-start', 'source-end']) $(id).disabled = full;
  show('batch-hint', extended);
  show('batch-size-field', extended);
  $('batch-size').disabled = !extended;
  const editor = Boolean(status?.timeline_available);
  const originalLanguage = $('source-language').value;
  show('same-language-note', Boolean(originalLanguage && originalLanguage === $('target-language').value));
  $('auto-draft-long-project').closest('label').hidden = editor;
  if (editor) message('batch-hint', 'Revoice prepares long videos in excerpts. Open each excerpt to review its audio timeline.');
  const autoLipsync = Boolean(!editor && status?.auto_lipsync_available && $('auto-draft-long-project').checked);
  show('auto-lipsync-field', autoLipsync);
  $('auto-lipsync').disabled = busy || !autoLipsync;
  $('prepare').textContent = editor ? (extended ? 'Prepare long project' : 'Prepare audio editor') :
    $('auto-draft-long-project').checked ? 'Start draft dub' : extended ? 'Prepare long project' : 'Prepare excerpt';
  const studio = $('cleanup').value === 'studio';
  for (const name of ['restoration-field', 'diarizer-field', 'diarizer-help']) show(name, studio);
  const detailed = studio && $('diarizer').value === 'detailed';
  show('detailed-diarization', detailed);
  $('detailed-diarization').disabled = !detailed;
  $('expected-speakers').max = detailed ? '12' : '16';
  show('diarization-grouping-field', !$('expected-speakers').value);
  refreshLengthHint();
  show('youtube-help', status?.youtube_ready === false);
  message('youtube-help', 'YouTube import needs the local download tool. You can also use a saved video file.');
  message('source-next', !status ? 'Local tools must be available before preparing media.' :
    !mediaReady ? 'Install media tools and speech recognition to continue.' :
    !sourceReady ? 'Use a local file or install the YouTube download tool.' :
    !hasSource ? (file ? 'Choose a file to continue.' : youtube ? 'Paste a YouTube link to continue.' : 'Open a recording in Guest Room.') : '');
}

function sourceStatus(text, failed = false) {
  message('source-status', text);
  $('source-status').toggleAttribute('data-error', failed);
}

function useWholeSource(duration) {
  if (!duration) return;
  const short = duration <= MAX_LENGTH;
  $('source-range').value = short ? 'excerpt' : 'full';
  if (short) {
    $('source-start').value = '0:00';
    $('source-end').value = clock(duration, 3);
    for (const id of ['source-start', 'source-end']) editedSourceRangeFields.add(id);
  }
  sourceStatus('');
  refreshSourceFields();
  rememberSetup();
}

function inspectLocalSource() {
  const file = $('source-file').files[0];
  localSource?.release?.();
  localSource = undefined;
  sourceStatus('');
  message('source-file-name', file?.name || 'Choose a video or audio file');
  previousFile = file?.name || '';
  rememberSetup();
  message('source-file-hint', file ? 'Click or drop another file to replace it.' : 'Click to browse, or drop one file here.');
  $('source-file-name').title = file?.name || '';
  show('source-file-details', false);
  refreshSourceFields();
  if (!file || !file.size) return;

  const media = document.createElement(file.type.startsWith('audio/') ? 'audio' : 'video');
  const url = URL.createObjectURL(file);
  const listeners = new AbortController();
  const choice = {file, duration: 0, release};
  localSource = choice;
  const timeout = setTimeout(release, 8_000);
  function release() {
    if (listeners.signal.aborted) return;
    listeners.abort();
    clearTimeout(timeout);
    media.removeAttribute('src');
    media.load();
    URL.revokeObjectURL(url);
  }
  media.addEventListener('loadedmetadata', () => {
    if (localSource === choice && Number.isFinite(media.duration) && media.duration > 0) {
      choice.duration = media.duration;
      message('source-media-duration', `Duration ${clock(choice.duration, true)}`);
      show('source-file-details', true);
      show('use-file-range', choice.duration >= .3 && choice.duration <= MAX_BATCH_LENGTH);
    }
    release();
  }, {once: true, signal: listeners.signal});
  media.addEventListener('error', release, {once: true, signal: listeners.signal});
  media.preload = 'metadata';
  media.src = url;
}

function refreshLengthHint() {
  const duration = parseTime($('source-end').value) - parseTime($('source-start').value);
  show('long-excerpt', $('source-range').value === 'excerpt' && duration > 90);
  const startsFromLink = youtubeRangeFields.has('source-start');
  const endsFromLink = youtubeRangeFields.has('source-end');
  const note = startsFromLink && endsFromLink ? 'Excerpt range set from the YouTube link.' :
    startsFromLink ? 'Start time set from the YouTube link.' : endsFromLink ? 'End time set from the YouTube link.' : '';
  message('source-range-origin', note);
  show('source-range-origin', Boolean(note) && !$('range-fields').hidden);
}

function readYouTubeLink(value) {
  let url;
  try { url = new URL(value); }
  catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || value.length > 2048) return null;
  const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/');
  let id;
  if (url.hostname === 'youtu.be' && parts.length === 1) id = parts[0];
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(url.hostname)) {
    if (url.pathname === '/watch') id = url.searchParams.get('v');
    else if (parts.length === 2 && ['shorts', 'embed', 'live'].includes(parts[0])) id = parts[1];
  }
  if (!id || !/^[a-zA-Z0-9_-]{11}$/.test(id)) return null;
  for (const params of [url.searchParams, new URLSearchParams(url.hash.slice(1))]) {
    for (const key of ['t', 'start']) {
      const time = params.get(key)?.toLowerCase() || '';
      if (/^\d{1,9}(?:\.\d{1,6})?s?$/.test(time)) return {start: Number(time.replace(/s$/, ''))};
      const parts = /^(?:(\d{1,6})h)?(?:(\d{1,6})m)?(?:(\d{1,6})s?)?$/.exec(time);
      if (parts && time) return {start: Number(parts[1] || 0) * 3600 + Number(parts[2] || 0) * 60 + Number(parts[3] || 0)};
    }
  }
  return {start: null};
}

function prefillYoutubeRange() {
  const value = configuredSource() === 'youtube' ? $('source-url').value.trim() : '';
  if (lastTimestampLink === value) return;
  lastTimestampLink = value;
  for (const [id, previous] of youtubeRangeFields) $(id).value = previous;
  youtubeRangeFields.clear();
  const {start} = readYouTubeLink(value) || {};
  if (Number.isFinite(start) && start < 86400) {
    for (const [id, time] of [['source-start', start], ['source-end', Math.min(86400, start + 90)]]) {
      if (editedSourceRangeFields.has(id)) continue;
      const field = $(id);
      youtubeRangeFields.set(id, field.value);
      field.value = clock(time, Number.isInteger(time) ? false : 3);
    }
  }
  refreshLengthHint();
}

function fillLanguages({initial = false} = {}) {
  const languages = (status.languages || []).filter(item => item.id && item.id !== 'auto');
  const original = $('source-language').value;
  const target = $('target-language').value;
  $('source-language').replaceChildren(new Option('Detect automatically', 'auto'), ...languages.map(item => new Option(item.name, item.id)));
  $('target-language').replaceChildren(...languages.map(item => new Option(item.name, item.id)));
  if (languages.some(item => item.id === original)) $('source-language').value = original;
  if (languages.some(item => item.id === target)) $('target-language').value = target;
  else if (languages.some(item => item.id === 'en')) $('target-language').value = 'en';
  const studio = $('cleanup').querySelector('[value="studio"]');
  studio.disabled = !status.cleanup_modes?.some(mode => (typeof mode === 'string' ? mode : mode.id) === 'studio');
  if (studio.disabled) $('cleanup').value = 'standard';
  else if (initial && status.studio_auto_select !== false) $('cleanup').value = 'studio';
  message('cleanup-help', studio.disabled ? 'Studio separation becomes available after you install Dialogue, music and effects in the editor’s Audio tools.' :
    'Studio separation keeps a separate background track. Standard cleanup adjusts speech clarity and volume.');
  const detailed = $('diarizer').querySelector('[value="detailed"]');
  detailed.disabled = status.detailed_ready === false;
  if (detailed.disabled) $('diarizer').value = 'standard';
  else if (initial && !studio.disabled && status.detailed_ready) $('diarizer').value = 'detailed';
  message('lipsync-status', status.lipsync_available ? 'Use Lip-sync a face after rendering to make a manual adjustment.' : 'Dubbed videos use the original picture in this workspace.');
  const tools = [
    ['Media and speech recognition', status.media_ready ? 'Ready' : 'Run Setup from the Mymio Live top bar to install the local media tools.'],
    ['YouTube import', status.youtube_ready ? 'Ready' : 'Use a local file or install the YouTube tool from Setup in Mymio Live.'],
    ['Studio separation', studio.disabled ? 'Download Dialogue, music and effects in Audio tools. Standard cleanup is available.' : 'Ready'],
    ['Detailed speaker analysis', !studio.disabled && status.detailed_ready ? 'Ready' : 'Set up speaker analysis in Akustia. Standard analysis is available.'],
    ['Lip-sync', status.auto_lipsync_available ? 'Automatic and manual modes ready' : status.lipsync_available ? 'Manual mode ready' : 'Original picture is retained.'],
  ];
  $('tool-status').replaceChildren(...tools.flatMap(([label, detail]) => [dom('dt', label), dom('dd', detail)]));
  show('readiness', true);
  show('open-live-setup', !status.media_ready || !status.youtube_ready);
  renderKnownVoices();
  refreshSourceFields();
}

async function refreshTools() {
  const button = $('refresh-source-tools');
  button.disabled = true;
  sourceStatus('Checking local tools…');
  try {
    const [capabilities, library] = await Promise.all([api(`${ENDPOINT}/status`), api('/api/profiles').catch(() => voices)]);
    const initial = !status;
    status = capabilities;
    if (Array.isArray(library)) voices = library;
    displayConnection(status.media_ready ? 'ready' : 'error', status.media_ready ? 'Local workspace ready' : 'Media tools unavailable');
    sourceStatus('');
    error('');
    fillLanguages({initial});
    if (initial) openSetup();
  } catch (failure) {
    sourceStatus(failure.message, true);
  } finally {
    button.disabled = false;
  }
}

function displayConnection(state, label) {
  const connection = $('connection');
  connection.dataset.state = state;
  connection.replaceChildren(dom('span', undefined, {'aria-hidden': 'true'}), document.createTextNode(label));
}

function mediaURL(artifact) {
  if (typeof artifact?.url !== 'string') return '';
  try {
    const url = new URL(artifact.url, location.origin);
    if (url.origin === location.origin && /^\/api\/revoice\/projects\/[\w-]+\/artifacts\/[\w.-]+$/.test(url.pathname)) return url.pathname;
  } catch { return ''; }
  return '';
}

function selectedMedia() {
  return currentArtifact?.kind === 'video' ? $('preview-video') : $('preview-audio');
}

function previewStatus(text) {
  message('preview-status', text);
  show('preview-status', Boolean(text));
}

function pauseStagePreviews() {
  previewRequest += 1;
  for (const player of [$('preview-audio'), $('preview-video')]) {
    cancelMediaSwitch(player);
    player.pause();
  }
  auditionEnd = undefined;
  previewStatus('');
}

function openProjectDrawer(name, focusTarget = $(`project-${name}-heading`)) {
  const dialog = $(`project-${name}-drawer`);
  if (!dialog.open && !document.querySelector('dialog[open]')) {
    dialog.showModal();
    focusTarget.focus({preventScroll: true});
  }
  return dialog.open;
}

function openArtifact(artifact, start, autostart = false) {
  const path = mediaURL(artifact);
  if (!path || !['audio', 'video'].includes(artifact.kind)) return;
  timelineEditor.pause();
  const previous = selectedMedia();
  const offset = start ?? previous.currentTime;
  pauseStagePreviews();
  const request = previewRequest;
  currentArtifact = artifact;
  const player = selectedMedia();
  const playWhenReady = autostart && ($('project-files').hidden || openProjectDrawer('files'));
  show('player', true);
  show('preview-audio', artifact.kind === 'audio');
  show('preview-video', artifact.kind === 'video');
  message('preview-label', artifact.label);
  $('preview-download').href = path;
  show('preview-download', true);
  $('stage-results').querySelectorAll('[data-artifact-action="preview"]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.artifact === artifact.id));
  });
  if (player.getAttribute('src') !== path || player.readyState < HTMLMediaElement.HAVE_METADATA) {
    previewStatus('Loading preview…');
  }
  void (async () => {
    try {
      if (!await prepareMedia(player, path, offset) || request !== previewRequest) return;
      previewStatus('');
      if (playWhenReady) await player.play();
    } catch (failure) {
      if (request === previewRequest) {
        previewStatus(failure.name === 'NotAllowedError' ? 'Use the player’s Play button to start playback.' : failure.message);
      }
    }
  })();
}

function originalMedia() {
  const artifacts = project.artifacts.filter(item => mediaURL(item) && ['audio', 'video'].includes(item.kind));
  return artifacts.find(item => item.kind === 'audio' && /original|source/i.test(item.stage + ' ' + item.label)) || artifacts[0];
}

function listenCue(cue, translated = false) {
  const artifact = translated ? latestDubPreview() : originalMedia();
  if (!artifact) return;
  openArtifact(artifact, cue.start, true);
  auditionEnd = cue.end;
}

function dubFiles(artifacts = project.artifacts.filter(mediaURL)) {
  const render = project.latest_render;
  const audio = render ? (artifacts.find(item => item.id === `${project.latest_audio_mode === 'speech' ? 'dub' : 'mix'}-${render}`) ||
    artifacts.find(item => item.id === `dub-${render}`)) :
    artifacts.filter(item => item.kind === 'audio' && ['Dub', 'Mix'].includes(item.stage)).at(-1);
  const subtitles = render ? artifacts.find(item => item.id === `subtitles-${render}`) :
    artifacts.filter(item => item.kind === 'subtitles' && item.id !== 'source-subtitles').at(-1);
  return [newestVideo(artifacts), audio, subtitles].filter(Boolean);
}

function latestDubPreview() {
  return dubFiles().find(item => item.kind === 'audio' || item.kind === 'video');
}

function previousDub() {
  const renderedRevision = project.timeline_rendered?.revision;
  return draftDirty || (timelineVisible && timelineEditor.isDirty()) ||
    Boolean(project.source?.editor_workflow && project.latest_render && project.timeline_revision !== renderedRevision) ||
    Boolean(ACTIVE.has(project.status) && ['render_timeline', 'render', 'render_review_draft', 'autodub'].includes(project.active_action));
}

function artifactRow(artifact, previous = false) {
  const row = dom('li');
  const title = dom('div');
  const kind = {video: 'Video', audio: 'Audio', subtitles: 'Subtitles'}[artifact.kind] || 'File';
  title.append(dom('span', artifact.label, {class: 'artifact-title'}),
    dom('span', [previous ? 'Earlier version' : artifact.stage, kind].filter(Boolean).join(' · '), {class: 'artifact-kind'}));
  const actions = dom('div', undefined, {class: 'artifact-actions'});
  if (['audio', 'video'].includes(artifact.kind)) {
    const preview = dom('button', 'Preview', {class: 'button secondary', type: 'button', 'data-artifact': artifact.id,
      'data-artifact-action': 'preview', 'aria-label': `Preview ${artifact.label}`, 'aria-pressed': String(currentArtifact?.id === artifact.id)});
    preview.addEventListener('click', () => openArtifact(artifact));
    actions.append(preview);
  }
  actions.append(dom('a', 'Download', {class: 'text-link', href: mediaURL(artifact), download: '', 'data-artifact': artifact.id,
    'data-artifact-action': 'download', 'aria-label': `Download ${artifact.label}`}));
  row.append(title, actions);
  return row;
}

function showArtifacts() {
  const artifacts = project.artifacts.filter(mediaURL);
  const delivery = artifacts.length ? dubFiles(artifacts) : [];
  const prior = delivery.length > 0 && previousDub();
  show('stage-results', artifacts.length > 0);
  show('project-files', timelineVisible && artifacts.length > 0);
  if (!artifacts.length && $('project-files-drawer').open) $('project-files-drawer').close();
  show('project-dub-files', delivery.length > 0);
  $('project-dub-files').toggleAttribute('data-previous', prior);
  message('project-dub-files-heading', prior ? 'Previous dub' : 'Latest dub');
  message('project-dub-files-note', 'Generate the dub again to include the current edits.');
  show('project-dub-files-note', prior && !ACTIVE.has(project.status));
  const snapshot = JSON.stringify([artifacts, delivery.map(item => item.id), project.latest_render]);
  if (snapshot === artifactSnapshot) return;
  artifactSnapshot = snapshot;
  const {artifact: focused, artifactAction: action} = document.activeElement?.dataset || {};
  const delivered = new Set(delivery.map(item => item.id));
  const related = artifacts.filter(item => !delivered.has(item.id));
  const stages = [];
  const lines = [];
  for (const artifact of related) {
    if (['Lines', 'Editor dialogue'].includes(artifact.stage)) lines.push(artifactRow(artifact));
    else stages.push(artifactRow(artifact, Boolean(project.latest_render && /^(video|mix|dub|subtitles)-/.test(artifact.id) &&
      !artifact.id.endsWith(`-${project.latest_render}`))));
  }
  $('project-dub-artifacts').replaceChildren(...delivery.map(item => artifactRow(item)));
  $('artifacts').replaceChildren(...stages);
  $('line-artifacts').replaceChildren(...lines);
  show('line-artifacts-panel', lines.length > 0);
  if (focused && action) {
    $('stage-results').querySelector(`[data-artifact="${CSS.escape(focused)}"][data-artifact-action="${CSS.escape(action)}"]`)
      ?.focus({preventScroll: true});
  }
}

function speakerLabel(speaker) {
  return speaker.label.trim() || speaker.id;
}

function updateSpeakerLabels() {
  const labels = new Map(draft.speakers.map(speaker => [speaker.id, speakerLabel(speaker)]));
  for (const select of [$('speaker-filter'), ...$('script').querySelectorAll('select')]) {
    for (const option of select.options) {
      if (option.value && labels.has(option.value)) option.textContent = labels.get(option.value);
    }
  }
  refreshRender();
}

function isDraftRepair() {
  return Boolean(project.draft_review_required || project.approved_at);
}

function renderIssue() {
  if (!draft?.cues.length) return 'No speech was detected in the excerpt.';
  if (isDraftRepair()) return '';
  const used = new Set(draft.cues.map(cue => cue.speaker));
  const missing = draft.speakers.find(speaker => used.has(speaker.id) && (!voices.some(voice => voice.id === speaker.profile_id) || !speaker.label.trim()));
  if (missing) return `Name and assign a voice to ${speakerLabel(missing)}.`;
  if (draft.cues.some(cue => !cue.target_text.trim())) return 'Add translated words to each empty line in the dub script.';
  return '';
}

function refreshRender() {
  const processing = ACTIVE.has(project.status);
  if (!processing) stopRequested = false;
  const issue = renderIssue();
  $('render').disabled = Boolean(issue) || busy || processing;
  $('render').textContent = isDraftRepair() ? 'Update draft' : project.status === 'complete' ? 'Render another version' :
    project.status === 'failed' ? 'Retry dub' : 'Create dubbed video';
  const accepting = Boolean(project.status === 'complete' && project.draft_review_required && !project.unresolved_cues);
  show('accept-draft', accepting);
  $('accept-draft').disabled = busy || draftDirty;
  $('render').classList.toggle('primary', !accepting);
  $('render').classList.toggle('secondary', accepting);
  show('draft-review-note', Boolean(project.draft_review_required));
  message('review-intro', isDraftRepair() ? 'Listen to the draft and correct any flagged lines.' :
    'Check speaker assignments and edit the translation before rendering.');
  message('draft-review-note', project.unresolved_cues ?
    `The draft kept the original speech for ${project.unresolved_cues} ${project.unresolved_cues === 1 ? 'flagged line' : 'flagged lines'}. Edit any lines you can fix and choose Update draft. Remaining issues stay flagged.` :
    'Listen to the draft, then accept it or make changes and update it. Verified draft voices are reused unless you choose another voice.');
  show('discard-edits', draftDirty && !processing && !busy);
  message('render-status', processing ? 'You can preview saved stages while processing.' : accepting && !draftDirty ? '' :
    issue || (draftDirty ? 'Your edits will be used in the next render.' : 'Ready to render.'));
  $('review-panel').querySelectorAll('input, select, textarea').forEach(input => { input.disabled = processing || busy; });
  $('speakers').querySelectorAll('[data-save-voice]').forEach(button => { button.disabled = processing || busy; });
  $('audio-mode').querySelector('[value="mix"]').disabled = !project.artifacts.some(item => item.id === 'background');
  if ($('audio-mode').selectedOptions[0]?.disabled) $('audio-mode').value = 'speech';
}

function markEdited() {
  draftDirty = true;
  dialogueCopy?.write(() => ({base: scriptBase(),
    cues: draft.cues.map(({id, target_text, speaker, keep_original}) => ({id, target_text, speaker, keep_original})),
    speakers: draft.speakers.map(({id, label, profile_id}) => ({id, label, profile_id})),
  }), 280);
  refreshRender();
}

function drawSpeakers() {
  show('voice-help', !voices.length);
  const items = draft.speakers.map((speaker, index) => {
    const field = dom('fieldset', undefined, {class: 'speaker-card'});
    field.append(dom('legend', `Speaker ${index + 1}`));
    const labelInput = dom('input', undefined, {type: 'text', maxlength: '80', 'aria-label': `Name for speaker ${index + 1}`});
    labelInput.value = speaker.label;
    labelInput.addEventListener('input', () => {
      speaker.label = labelInput.value;
      markEdited();
      updateSpeakerLabels();
    });
    const select = dom('select', undefined, {'aria-label': `Saved voice for speaker ${index + 1}`, 'data-voice-speaker': speaker.id});
    select.add(new Option(isDraftRepair() ? 'Keep draft voice if available' : 'Choose a saved voice', ''));
    for (const voice of voices) select.add(new Option(voice.name, voice.id));
    if (speaker.profile_id && !voices.some(voice => voice.id === speaker.profile_id)) {
      select.add(new Option('Saved voice unavailable', speaker.profile_id));
    }
    select.value = speaker.profile_id || '';
    select.addEventListener('change', () => { speaker.profile_id = select.value || null; markEdited(); });
    const label = dom('label', 'Display name');
    label.append(labelInput);
    const voice = dom('label', 'My Voices');
    voice.append(select);
    field.append(label, voice);
    const sample = project.artifacts.find(item => item.id === speaker.sample_artifact && item.kind === 'audio');
    if (sample && mediaURL(sample)) {
      const actions = dom('div', undefined, {class: 'speaker-actions'});
      const listen = dom('button', 'Listen to sample', {type: 'button', class: 'listen', 'aria-label': `Listen to sample for speaker ${index + 1}`});
      listen.addEventListener('click', () => openArtifact(sample, 0, true));
      actions.append(listen);
      if (speaker.can_save_voice === true) {
        const save = dom('button', 'Save as a voice', {type: 'button', class: 'button secondary', 'data-save-voice': '', 'aria-label': `Save speaker ${index + 1} as a voice`});
        save.addEventListener('click', () => void openVoiceDialog(speaker, sample));
        actions.append(save);
      }
      field.append(actions);
      if (speaker.sample_text) field.append(dom('p', speaker.sample_text, {class: 'speaker-preview'}));
    }
    return field;
  });
  $('speakers').replaceChildren(...items);
}

function filterScript() {
  const selection = $('speaker-filter').value;
  const flaggedOnly = $('draft-warning-filter').checked && !$('draft-warning-field').hidden;
  let visible = 0;
  for (const row of $('script').rows) {
    row.hidden = Boolean(selection && row.dataset.speaker !== selection || flaggedOnly && row.dataset.flagged !== 'true');
    if (!row.hidden) visible++;
  }
  show('script-empty', !visible);
  show('script-table', Boolean(visible));
}

function drawScript() {
  const speakerFilter = $('speaker-filter');
  const previousFilter = speakerFilter.value;
  speakerFilter.replaceChildren(new Option('All speakers', ''), ...draft.speakers.map(speaker => new Option(speakerLabel(speaker), speaker.id)));
  if (draft.speakers.some(speaker => speaker.id === previousFilter)) speakerFilter.value = previousFilter;
  const warningsByCue = new Map((project.draft_warnings || []).map(warning => [warning.cue_id, warning.message]));
  const dubbed = new Set(project.dubbed_cues || []);
  const hasDub = dubbed.size > 0 && Boolean(newestVideo());
  show('draft-warning-field', warningsByCue.size > 0);
  const rows = draft.cues.map((cue, index) => {
    const row = dom('tr');
    row.dataset.speaker = cue.speaker;
    row.dataset.cue = cue.id;
    const timing = dom('td');
    const range = dom('span', `${clock(cue.start, true)} – ${clock(cue.end, true)}`, {class: 'time-range'});
    const listen = dom('button', 'Original', {type: 'button', class: 'listen', 'aria-label': `Listen to line ${index + 1}`});
    listen.disabled = !originalMedia();
    listen.addEventListener('click', () => listenCue(cue));
    const auditions = dom('div', undefined, {class: 'line-auditions'});
    auditions.append(listen);
    if (hasDub && dubbed.has(cue.id)) {
      const translated = dom('button', 'Dub', {type: 'button', class: 'listen', 'aria-label': `Listen to dubbed line ${index + 1}`});
      translated.addEventListener('click', () => listenCue(cue, true));
      auditions.append(translated);
    }
    timing.append(range, auditions);
    const speaker = dom('td');
    const select = dom('select', undefined, {'aria-label': `Speaker for line ${index + 1}`});
    for (const choice of draft.speakers) select.add(new Option(speakerLabel(choice), choice.id));
    select.value = cue.speaker;
    select.addEventListener('change', () => {
      cue.speaker = select.value;
      row.dataset.speaker = cue.speaker;
      markEdited();
      filterScript();
    });
    speaker.append(select);
    const target = dom('td');
    const input = dom('textarea', undefined, {rows: '2', maxlength: '1000', placeholder: 'Enter the translated line', 'aria-label': `Translated line ${index + 1}`});
    input.value = cue.target_text;
    input.addEventListener('input', () => { cue.target_text = input.value; markEdited(); });
    target.append(input);
    if (warningsByCue.has(cue.id)) {
      row.dataset.flagged = 'true';
      target.append(dom('p', warningsByCue.get(cue.id), {class: 'draft-line-warning'}));
    }
    if (isDraftRepair() && (warningsByCue.has(cue.id) || cue.keep_original)) {
      const keep = dom('input', undefined, {type: 'checkbox'});
      keep.checked = Boolean(cue.keep_original);
      keep.addEventListener('change', () => { cue.keep_original = keep.checked; markEdited(); });
      const label = dom('label', undefined, {class: 'confirm-check'});
      label.append(keep, 'Keep original speech');
      target.append(label);
    }
    row.append(timing, speaker, dom('td', cue.source_text), target);
    return row;
  });
  $('script').replaceChildren(...rows);
  filterScript();
}

function syncDraft() {
  const snapshot = JSON.stringify([project.cues, project.speakers, project.draft_warnings, project.dubbed_cues, project.latest_render]);
  if (draftDirty || draftSnapshot === snapshot) return;
  if (!reviewFilterTouched) $('draft-warning-filter').checked = Boolean(project.draft_warnings?.length);
  draftSnapshot = snapshot;
  draft = {
    cues: project.cues.map(cue => ({...cue, target_text: cue.target_text || ''})),
    speakers: project.speakers.map(speaker => ({...speaker, label: speaker.label || speaker.id})),
  };
  drawSpeakers();
  drawScript();
}

function updateProject(value) {
  const next = value.project || value;
  project = {...absent, ...next};
  const exists = Boolean(project.id);
  const processing = ACTIVE.has(project.status);
  const complete = project.status === 'complete';
  const hasScript = project.cues.length > 0;
  const overview = batches.select(batchFromURL(), project.id);
  const currentStep = !exists && !overview ? 'source' : complete ? 'render' : 'review';
  for (const name of ['source', 'review', 'render']) $(`step-${name}`).removeAttribute('aria-current');
  $(`step-${currentStep}`).setAttribute('aria-current', 'step');
  show('source-panel', !exists && !overview);
  show('project-panel', exists);
  show('new-revoice-project', exists);
  refreshEditorVisibility();
  if (status?.timeline_available) timelineEditor.update(project, voices, status);
  if (!exists) return;
  const title = project.name || project.title || project.source_name || 'Video excerpt';
  message('project-heading', title);
  $('project-heading').title = title;
  const language = status?.languages?.find(item => item.id === project.target_language)?.name;
  const range = Number.isFinite(project.start) && Number.isFinite(project.end) ? `${clock(project.start, true)} – ${clock(project.end, true)}` : '';
  const summary = [range, language ? `${language} dub` : ''].filter(Boolean).join(' · ');
  message('project-summary', summary);
  $('project-summary').title = summary;
  const stages = {queued: 'Waiting to start', running: 'Processing', ready: 'Ready to review', complete: 'Dub complete', failed: 'Processing stopped', cancelled: 'Stopped'};
  message('project-stage', stopRequested ? 'Stopping processing…' : project.stage || stages[project.status] || '');
  message('project-progress-note', stopRequested ? 'Completed stages stay available while processing stops.' :
    processing ? 'You can leave this screen and reopen the project from Project history.' : '');
  show('project-progress-note', processing);
  const progress = $('project-progress');
  if (Number.isFinite(project.progress)) progress.value = Math.max(0, Math.min(100, project.progress));
  else progress.removeAttribute('value');
  message('project-percent', progress.hasAttribute('value') ? `${Math.round(progress.value)}%` : '');
  updateProjectActivity(processing);
  show('cancel', projectConfirmed && processing);
  $('cancel').disabled = busy || stopRequested;
  message('cancel', stopRequested ? 'Stopping…' : 'Stop processing');
  const preparationInterrupted = !project.prepared_at && project.active_action === 'prepare';
  show('retry-prepare', !processing && (project.preparation_incomplete ||
    ['failed', 'cancelled'].includes(project.status) && (!hasScript || preparationInterrupted)));
  $('retry-prepare').disabled = busy;
  show('project-autodub', projectConfirmed && !project.source?.editor_workflow && !processing && (!complete || project.unresolved_cues > 0));
  $('project-autodub').disabled = busy || draftDirty;
  $('project-autodub').textContent = project.active_action === 'autodub' ? 'Retry draft dub' : 'Create draft dub';
  message('project-error', project.error || '');
  show('project-error', Boolean(project.error));
  $('project-error').classList.toggle('error', project.status !== 'cancelled');
  const projectMessage = project.message || (project.translation === 'manual' ? 'Add your translations in the dub script. The original dialogue and its timestamps are ready.' :
    project.translation === 'partial' ? 'Some lines still need a translation. The automatic draft keeps their original speech.' : '');
  message('project-message', projectMessage);
  show('project-message', Boolean(projectMessage));
  const lipSync = project.automatic_lipsync_status;
  const lipSyncResult = lipSync?.message || (lipSync?.applied > 0 ?
    `Automatic lip-sync applied to ${lipSync.applied} ${lipSync.applied === 1 ? 'shot' : 'shots'}.` : '');
  if ($('automatic-lipsync-result').textContent !== lipSyncResult) message('automatic-lipsync-result', lipSyncResult);
  const processingNotes = project.processing_notes || [];
  show('project-processing-notes', processingNotes.length > 0);
  $('project-processing-note-list').replaceChildren(...processingNotes.map(note => dom('li', note.message)));
  show('automatic-lipsync-result', Boolean(lipSyncResult));
  showArtifacts();
  const preview = latestDubPreview();
  show('play-latest', Boolean(preview && (complete || project.latest_render)));
  message('play-latest', previousDub() ? 'Play previous dub' : 'Play latest dub');
  if (complete && preview && preview.id !== displayedResult) {
    if (!currentArtifact || (currentArtifact.id === displayedResult && selectedMedia().paused)) openArtifact(preview);
    displayedResult = preview.id;
  }
  syncDraft();
  refreshRender();
  refreshLipsync();
}

function refreshEditorVisibility() {
  const hasScript = Boolean(project.id && project.cues.length);
  const v2Project = project.source?.editor_workflow;
  show('review-panel', hasScript && !v2Project && (!timelineVisible || classicReview));
  show('classic-review', hasScript && timelineVisible && !v2Project);
  document.body.classList.toggle('editing-timeline', timelineVisible);
  document.body.classList.toggle('classic-editing', hasScript && timelineVisible && !v2Project && classicReview);
  refreshProjectDrawers();
  message('classic-review', classicReview ? 'Hide classic script tools' : 'Open classic script tools');
  $('classic-review').setAttribute('aria-expanded', String(classicReview));
}

function updateProjectActivity(processing) {
  const activity = $('project-activity');
  if (activity.hidden) {
    message('project-activity-caption', '');
    message('project-activity-announcement', '');
    return;
  }
  const stage = $('project-stage').textContent;
  const percent = $('project-percent').textContent;
  const problem = project.status === 'failed' || (project.error && project.status !== 'cancelled');
  const caption = problem ? 'Processing issue' : [stage, processing && percent].filter(Boolean).join(' · ');
  activity.dataset.tone = problem ? 'issue' : processing ? 'working' : 'idle';
  activity.title = project.error || caption || 'View project activity';
  message('project-activity-caption', caption || 'Activity');
  message('project-activity-announcement', project.error ? `Processing issue. ${project.error}` : caption);
}

function refreshProjectDrawers() {
  const ready = timelineVisible && !$('timeline-tabs').hidden;
  const details = $('project-details');
  const previews = $('stage-results');
  const panel = $('project-panel');
  const dockHeader = ready && desktopEditor.matches && !classicReview;
  const headerHost = dockHeader ? desktopTopbar : $('main');
  if (workspaceHeading.parentElement !== headerHost) {
    const focus = workspaceHeading.contains(document.activeElement) ? document.activeElement : null;
    if (dockHeader) headerHost.insertBefore(workspaceHeading, $('connection'));
    else headerHost.prepend(workspaceHeading);
    focus?.focus({preventScroll: true});
  }

  const detailHost = ready ? $('project-activity-content') : panel;
  if (details.parentElement !== detailHost) {
    if (ready) detailHost.append(details);
    else detailHost.insertBefore(details, $('project-activity-drawer'));
  }
  show('project-activity', ready);
  show('project-activity-announcement', ready && !$('project-activity-drawer').open);
  updateProjectActivity(ACTIVE.has(project.status));
  if (!ready && $('project-activity-drawer').open) $('project-activity-drawer').close();

  const filesHost = timelineVisible ? $('project-files-content') : panel;
  if (previews.parentElement !== filesHost) {
    if (timelineVisible) filesHost.append(previews);
    else filesHost.insertBefore(previews, $('project-files-drawer'));
  }
  show('project-files', timelineVisible && !previews.hidden);
  if (!timelineVisible && $('project-files-drawer').open) $('project-files-drawer').close();
}

function stopPoll() {
  clearTimeout(poll);
  requestInFlight?.abort();
  requestInFlight = undefined;
}

function showProjectStatusError(text) {
  projectStatusError = text;
  message('project-status-error', text);
  show('project-status-recovery', Boolean(text));
}

async function pollProject(id, token) {
  stopPoll();
  const controller = new AbortController();
  const first = !projectConfirmed;
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, PROJECT_STATUS_TIMEOUT);
  requestInFlight = controller;
  $('retry-project-status').disabled = true;
  if (first) {
    message('project-stage', 'Opening project…');
    show('project-progress', true);
  }
  try {
    const response = await api(projectPath(id), {signal: controller.signal});
    if (token !== selection || requestInFlight !== controller || controller.signal.aborted) return false;
    if ((response.project || response).id !== id) throw new Error('Mymio returned an unreadable project status.');
    projectConfirmed = true;
    showProjectStatusError('');
    updateProject(response);
    if (first) {
      if (project.latest_audio_mode === 'mix' && !$('audio-mode').querySelector('[value="mix"]').disabled) {
        $('audio-mode').value = 'mix';
      }
      selectProjectOption(project.id, project.name || project.title || 'Opened project');
      setProjectURL(project.id);
      lastProject.write(() => ({project: project.id, batch: batchFromURL(), name: project.name || project.title}));
      restoreReview();
      if (!requestedCue) $('project-heading').focus({preventScroll: true});
    }
    if (requestedCue && !ACTIVE.has(project.status)) {
      if (!(status?.timeline_available && timelineEditor.jumpToCue(requestedCue))) {
        const row = Array.from($('script').rows).find(item => item.dataset.cue === requestedCue);
        $('speaker-filter').value = '';
        if (row?.dataset.flagged !== 'true') $('draft-warning-filter').checked = false;
        filterScript();
        if (row && !timelineVisible) row.querySelector('textarea').focus();
        else $('project-heading').focus({preventScroll: true});
      }
      requestedCue = undefined;
    }
    if (ACTIVE.has(project.status)) poll = setTimeout(() => void pollProject(id, token), 1200);
    return true;
  } catch (failure) {
    if (token !== selection || requestInFlight !== controller || controller.signal.aborted && !timedOut) return false;
    const reason = timedOut ? 'Mymio took too long to respond.' : failure.message;
    showProjectStatusError(first ? `Could not open this project. ${reason}` : `Could not refresh the project status. ${reason}`);
    if (first) {
      message('project-stage', 'Project unavailable');
      show('project-progress', false);
    }
    else if (ACTIVE.has(project.status) && failure.status !== 404) poll = setTimeout(() => void pollProject(id, token), 3500);
    return false;
  } finally {
    clearTimeout(timeout);
    if (requestInFlight === controller) {
      requestInFlight = undefined;
      $('retry-project-status').disabled = busy;
    }
  }
}

function clearMedia() {
  pauseStagePreviews();
  for (const player of [$('preview-audio'), $('preview-video')]) {
    player.removeAttribute('src');
    player.load();
  }
  currentArtifact = undefined;
  displayedResult = undefined;
  show('player', false);
}

async function openProject(id) {
  flushDrafts();
  dialogueCopy?.close();
  reviewCopy?.close();
  show('script-save', false);
  dialogueCopy = id ? checkpoint('script:' + id, {onState: state => {
    const notes = {pending: 'Saving dialogue…', saved: 'Dialogue saved locally', tab: 'Dialogue in this tab only',
      failed: 'Dialogue not saved', cleared: ''};
    message('script-save', notes[state]);
    show('script-save', state !== 'cleared');
  }}) : null;
  reviewCopy = id ? checkpoint('review:' + id, {privateCopy: false}) : null;
  if (!id) openSetup();
  stopPoll();
  const token = ++selection;
  error('');
  timelineEditor.clear();
  timelineVisible = false;
  classicReview = false;
  clearMedia();
  draftDirty = false;
  draft = undefined;
  reviewFilterTouched = false;
  artifactSnapshot = '';
  draftSnapshot = '';
  projectConfirmed = false;
  stopRequested = false;
  showProjectStatusError('');
  const query = new URLSearchParams(location.search);
  requestedCue = query.get('project') === id ? query.get('cue') : undefined;
  show('voice-saved', false);
  $('audio-mode').value = 'speech';
  $('speaker-filter').value = '';
  $('draft-warning-filter').checked = false;
  $('line-artifacts-panel').open = false;
  setProjectURL(id);
  updateProject(id ? {...absent, id, stage: 'Opening project…'} : absent);
  if (id) await pollProject(id, token);
}

function selectProjectOption(id, label) {
  const dropdown = $('project-select');
  if (id && !Array.from(dropdown.options).some(option => option.value === id)) dropdown.add(new Option(label, id));
  dropdown.value = id;
}

function setProjectURL(id) {
  const url = new URL(location.href);
  if (url.searchParams.get('project') !== id) url.searchParams.delete('cue');
  if (id) {
    url.searchParams.delete('upload');
    url.searchParams.set('project', id);
  } else url.searchParams.delete('project');
  history.replaceState(null, '', url);
}

async function refreshProjects(selected = project.id) {
  const projects = await api(`${ENDPOINT}/projects`);
  const items = Array.isArray(projects) ? projects : projects.projects || [];
  $('project-select').replaceChildren(new Option('New project', ''), ...items.map(item => {
    const title = item.name || item.title || item.source_name || 'Video excerpt';
    const position = Number.isFinite(item.start) ? ` · ${clock(item.start)}` : '';
    return new Option(title + position, item.id);
  }));
  selectProjectOption(selected, project.name || project.title || 'Opened project');
  $('project-select').disabled = false;
}

function setBusy(value) {
  busy = value;
  refreshSourceFields();
  if (project.id) refreshRender();
  $('project-select').disabled = value;
  $('batch-select').disabled = value;
  $('new-revoice-project').disabled = value;
  $('cancel').disabled = value || stopRequested;
  $('retry-project-status').disabled = value || Boolean(requestInFlight);
}

async function submitSource(event) {
  event.preventDefault();
  if (busy) return;
  const source = configuredSource();
  const fileMode = source === 'file';
  const guest = source === 'guest' ? guestRecording : null;
  const file = fileMode ? $('source-file').files[0] : null;
  const youtube = source === 'youtube' ? $('source-url').value.trim() : '';
  if (fileMode && !file?.size) {
    sourceStatus('Choose a video or audio file with some content.', true);
    $('source-file').focus();
    return;
  }
  if (source === 'youtube' && !readYouTubeLink(youtube)) {
    sourceStatus('Paste a secure YouTube link to one video.', true);
    $('source-url').focus();
    return;
  }
  if (source === 'guest' && !guest) {
    sourceStatus('Open a recording in Guest Room before starting the dub.', true);
    return;
  }
  prefillYoutubeRange();
  const mode = $('source-range').value;
  const extended = mode !== 'excerpt';
  const full = mode === 'full';
  const minimum = extended ? .31 : .3;
  const excerptSeconds = Number($('batch-size').value);
  const start = full ? 0 : parseTime($('source-start').value);
  const end = full ? null : parseTime($('source-end').value);
  const duration = sourceDuration(start, end, extended);
  if (!full && (!Number.isFinite(start) || !Number.isFinite(end) || end > 86400 ||
      duration < minimum || duration > (extended ? MAX_BATCH_LENGTH : MAX_LENGTH))) {
    sourceStatus(extended ? 'Choose a valid range from 0.31 seconds up to four hours.' : 'Choose a valid excerpt up to six minutes and at least 0.3 seconds long.', true);
    $(Number.isFinite(start) ? 'source-end' : 'source-start').focus();
    return;
  }
  const knownDuration = guest?.duration ?? (file && (upload?.file === file ? upload.duration : localSource?.file === file ? localSource.duration : 0));
  if (knownDuration > 0 && !full && start >= knownDuration) {
    sourceStatus('Choose a start before the end of this file.', true);
    $('source-start').focus();
    return;
  }
  const availableEnd = knownDuration > 0 && !full ? Math.min(knownDuration, end) : end ?? knownDuration;
  const availableDuration = sourceDuration(start, availableEnd, extended);
  if (knownDuration > 0 && availableDuration + .03 < minimum) {
    sourceStatus(full ? 'Choose a file at least 0.31 seconds long.' : 'Choose a longer range inside the file.', true);
    $(full ? (guest ? 'use-guest-range' : 'source-file') : 'source-start').focus();
    return;
  }
  if (availableDuration > MAX_BATCH_LENGTH && full) {
    sourceStatus('Choose Custom long range to prepare up to four hours from this file.', true);
    $('source-range').focus();
    return;
  }
  if (extended && (!excerptSeconds || availableDuration > excerptSeconds * MAX_BATCH_EXCERPTS)) {
    const length = $('batch-size');
    const needed = Math.max(30, Math.ceil(availableDuration / MAX_BATCH_EXCERPTS));
    sourceStatus(`For this range, use at least ${needed} seconds per excerpt.`, true);
    length.closest('details').open = true;
    length.focus();
    return;
  }
  error('');
  setBusy(true);
  try {
    let stop = end;
    const input = {start, source_language: $('source-language').value, target_language: $('target-language').value, cleanup: $('cleanup').value};
    const editor = Boolean(status?.timeline_available);
    const automaticDraft = !editor && $('auto-draft-long-project').checked;
    if (editor) input.editor_workflow = true;
    if (knownVoices.size) input.speaker_profile_ids = [...knownVoices];
    if (automaticDraft && status?.auto_lipsync_available && $('auto-lipsync').checked) {
      input.auto_lipsync = true;
    }
    if (youtube) input.youtube_url = youtube;
    if ($('expected-speakers').value) input.expected_speakers = Number($('expected-speakers').value);
    if (input.cleanup === 'studio') {
      input.restoration = $('restoration').value;
      input.diarizer = $('diarizer').value;
      if (input.diarizer === 'detailed') {
        input.diarization_settings = {
          clustering: input.expected_speakers ? 'adaptive' : $('diarization-grouping').value,
          step: Number($('diarization-step').value),
          smooth: $('diarization-smooth').checked,
          min_turn: Number($('diarization-turn').value),
        };
      }
    }
    if (extended) input.excerpt_seconds = excerptSeconds;
    if (fileMode) {
      if (upload?.file !== file) {
        sourceStatus('Copying the file to the local project…');
        const body = new FormData();
        body.append('file', file);
        upload = {file, ...await post(`${ENDPOINT}/uploads`, body)};
      }
    }
    const preparedUpload = guest || (fileMode ? upload : null);
    if (preparedUpload) {
      input.upload_id = preparedUpload.id;
      if (!full && Number.isFinite(preparedUpload.duration)) stop = Math.min(stop, preparedUpload.duration);
      if (!full && sourceDuration(start, stop, extended) < minimum) {
        throw new Error('Choose a longer range inside the uploaded file.');
      }
    }
    if (!full) input.end = stop;
    if (extended) {
      sourceStatus('Planning the excerpts…');
      const created = await post(`${ENDPOINT}/batches`, input);
      const action = automaticDraft ? 'autodub' : 'prepare';
      const destination = batches.linkFor(created.id);
      try {
        await post(`${ENDPOINT}/batches/${encodeURIComponent(created.id)}/${action}`);
        location.href = destination;
      } catch (failure) {
        history.replaceState(null, '', destination);
        updateProject(absent);
        await batches.open(created.id, true, `The project is saved. ${failure.message}`);
        void batches.loadHistory();
      }
      return;
    }
    sourceStatus('Opening the excerpt…');
    input.automatic_draft = automaticDraft;
    const created = await post(`${ENDPOINT}/projects`, input);
    const id = (created.project || created).id;
    await openProject(id);
    sourceStatus('');
  } catch (failure) {
    sourceStatus(failure.message, true);
  } finally {
    setBusy(false);
  }
}

async function submitProject(action, body, {onQueued, onError} = {}) {
  if (busy || action === 'cancel' && stopRequested) return false;
  setBusy(true);
  stopPoll();
  error('');
  try {
    const response = await post(`${projectPath()}/${action}`, body);
    if (action === 'cancel' && response.stopping) {
      stopRequested = true;
      updateProject(project);
    }
    onQueued?.();
    if (action === 'render' || action === 'autodub') {
      dialogueCopy?.drop();
      draftDirty = false;
      draftSnapshot = '';
    }
  } catch (failure) {
    if (onError) onError(failure.message);
    else error(failure.message);
    if (ACTIVE.has(project.status)) poll = setTimeout(() => void pollProject(project.id, selection), 1200);
    return false;
  } finally {
    setBusy(false);
  }
  return pollProject(project.id, selection);
}

async function initialize() {
  const params = new URLSearchParams(location.search);
  const linkedProject = params.get('project');
  const linkedUpload = params.get('upload');
  const [capabilities, voiceLibrary, history] = await Promise.allSettled([
    api(`${ENDPOINT}/status`), api('/api/profiles'), refreshProjects(),
  ]);
  if (capabilities.status === 'rejected') {
    displayConnection('error', 'Mymio unavailable');
    error(capabilities.reason.message);
    show('readiness', true);
    $('readiness').open = true;
    return;
  }
  status = capabilities.value;
  voices = voiceLibrary.status === 'fulfilled' && Array.isArray(voiceLibrary.value) ? voiceLibrary.value : [];
  displayConnection(status.media_ready ? 'ready' : 'error', status.media_ready ? 'Local workspace ready' : 'Media tools unavailable');
  if (!status.media_ready) error(status.message || 'Install the local media tools in Mymio Setup to prepare an excerpt.');
  else if (history.status === 'rejected') error(history.reason.message);
  else if (voiceLibrary.status === 'rejected') error('My Voices could not be loaded. Reload Revoice before matching speakers.');
  fillLanguages({initial: true});
  void batches.loadHistory();
  if (linkedProject && /^[a-zA-Z0-9_-]{1,80}$/.test(linkedProject)) await openProject(linkedProject);
  else if (batchFromURL()) {
    updateProject(absent);
    await batches.open(batchFromURL(), true);
    lastProject.write(() => ({batch: batchFromURL()}));
  } else {
    if (linkedUpload) await loadGuestRecording(linkedUpload);
    openSetup();
  }
}

async function loadGuestRecording(id) {
  if (!/^[a-f0-9]{32}$/.test(id)) {
    sourceStatus('This guest recording link is incomplete. Open the recording in Guest Room again.', true);
    return;
  }
  const projectSelection = selection;
  try {
    const recording = await api(`${ENDPOINT}/uploads/${id}`, {signal: AbortSignal.timeout(10000)});
    if (recording.id !== id || !['guest_recording','episode_track'].includes(recording.origin) || !Number.isFinite(recording.duration) || recording.duration < .3)
      throw new Error('The guest recording could not be read. Open it from Guest Room again.');
    guestRecording = recording;
    const choice = $('source-guest-choice').querySelector('input');
    choice.disabled = false;
    show('source-guest-choice', true);
    message('source-guest-recording', `${recording.name} · ${clock(recording.duration, 3)}`);
    show('use-guest-range', recording.duration <= MAX_BATCH_LENGTH);
    if (projectSelection !== selection || busy || configuredSource() !== 'file' || $('source-file').files.length) return;
    choice.checked = true;
    $('expected-speakers').value = recording.expected_speakers ? String(recording.expected_speakers) : '';
    $('cleanup').value = 'standard';
    $('diarizer').value = 'standard';
    $('source-end').value = clock(Math.min(90, recording.duration), 3);
    refreshSourceFields();
    $('target-language').focus();
  } catch (failure) {
    sourceStatus(failure.message, true);
  }
}

function refreshLipsync() {
  show('open-lipsync', Boolean(lipSyncVideo()));
}

function lipSyncVideo() {
  if (!status?.lipsync_available || project.status !== 'complete') return;
  const rendered = project.timeline_rendered;
  if (project.source?.editor_workflow &&
      (rendered?.revision !== project.timeline_revision || rendered?.render !== project.latest_render)) return;
  return newestVideo();
}

function newestVideo(artifacts = project.artifacts.filter(mediaURL)) {
  const videos = artifacts.filter(artifact => artifact.kind === 'video' && artifact.id !== 'picture');
  const sync = project.latest_sync?.render === project.latest_render ? project.latest_sync?.id : undefined;
  return project.latest_render ? (videos.find(artifact => artifact.id === sync) ||
    videos.find(artifact => artifact.id === `video-${project.latest_render}`)) : videos.at(-1);
}

function maskCoordinates() {
  return Object.fromEntries(['x', 'y', 'width', 'height'].map(name => [name, Number($(`mask-${name}`).value) / 100]));
}

function updateMask() {
  const {x, y, width, height} = maskCoordinates();
  Object.assign($('mask-region').style, {left: `${x * 100}%`, top: `${y * 100}%`, width: `${width * 100}%`, height: `${height * 100}%`});
}

function setMask(x, y, width, height) {
  for (const [name, value] of Object.entries({x, y, width, height})) $(`mask-${name}`).value = (value * 100).toFixed(1);
  updateMask();
}

function openFaceMask(at = 0) {
  const artifact = lipSyncVideo();
  const dialog = $('lipsync-dialog');
  if (!artifact || busy || dialog.open) return;
  const duration = project.duration || project.end - project.start;
  const start = Math.max(0, Math.min(at, duration - .44));
  message('mask-error', '');
  message('mask-preview-status', 'Loading the selected frame…');
  $('mask-box-settings').open = false;
  setMask(.25, .12, .5, .6);
  $('mask-start').value = clock(start, 3);
  $('mask-end').value = clock(Math.min(duration, start + 2), 3);
  message('mask-frame-time', clock(at, 2));
  dialog.dataset.previewFrame = String(at);
  maskCopy = checkpoint('face:' + project.id);
  const settings = maskCopy.read();
  if (settings?.artifact === artifact.id) {
    restoreFields(maskFields, settings.fields);
    if (Number.isFinite(settings.frame)) dialog.dataset.previewFrame = String(settings.frame);
    updateMask();
  }
  timelineEditor.pause();
  selectedMedia().pause();
  dialog.showModal();
  $('mask-video').src = mediaURL(artifact);
}

function bindLipsync() {
  const dialog = $('lipsync-dialog');
  const video = $('mask-video');
  const frame = $('mask-preview');
  const seek = $('mask-seek');
  const frameControls = [seek, $('mask-mark-start'), $('mask-mark-end')];
  for (const type of ['input','pointerup','click']) dialog.addEventListener(type, event => {
    if (type === 'click' && !frameControls.includes(event.target)) return;
    if (type === 'pointerup' && !frame.contains(event.target)) return;
    const artifact = lipSyncVideo()?.id;
    if (artifact) maskCopy?.write(() => ({artifact, fields: fields(maskFields), frame: Number(seek.value)}), 200);
  });
  let anchor;
  function point(event) {
    const bounds = frame.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
      y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)),
    };
  }
  $('open-lipsync').addEventListener('click', () => openFaceMask(selectedMedia().currentTime));
  $('close-lipsync').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    maskCopy?.close();
    maskCopy = null;
    delete frame.dataset.ready;
    frame.style.aspectRatio = '';
    frame.style.maxWidth = '';
    for (const control of frameControls) control.disabled = true;
    video.removeAttribute('src');
    video.load();
  });
  video.addEventListener('loadedmetadata', () => {
    if (!dialog.open || !Number.isFinite(video.duration) || !video.videoWidth || !video.videoHeight) return;
    seek.max = video.duration;
    seek.value = Math.min(Number(dialog.dataset.previewFrame), Math.max(0, video.duration - .04));
    video.currentTime = Number(seek.value);
    frame.style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
    frame.style.maxWidth = `${320 * video.videoWidth / video.videoHeight}px`;
    frame.dataset.ready = '';
    for (const control of frameControls) control.disabled = false;
    message('mask-preview-status', '');
    message('mask-frame-time', clock(video.currentTime, 2));
  });
  video.addEventListener('error', () => {
    if (dialog.open) message('mask-preview-status', 'The preview could not load. Close and try again, or enter the face box coordinates.');
  });
  seek.addEventListener('input', () => {
    video.currentTime = Number(seek.value);
    message('mask-frame-time', clock(video.currentTime, 2));
  });
  $('mask-mark-start').addEventListener('click', () => { $('mask-start').value = clock(Number(seek.value), 3); });
  $('mask-mark-end').addEventListener('click', () => { $('mask-end').value = clock(Number(seek.value), 3); });
  for (const id of ['x', 'y', 'width', 'height']) $(`mask-${id}`).addEventListener('input', updateMask);
  frame.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !frame.hasAttribute('data-ready')) return;
    anchor = point(event);
    frame.setPointerCapture(event.pointerId);
  });
  frame.addEventListener('pointermove', event => {
    if (!anchor || !frame.hasPointerCapture(event.pointerId)) return;
    const end = point(event);
    const width = Math.abs(anchor.x - end.x);
    const height = Math.abs(anchor.y - end.y);
    if (width >= .01 && height >= .01) setMask(Math.min(anchor.x, end.x), Math.min(anchor.y, end.y), width, height);
  });
  frame.addEventListener('lostpointercapture', () => { anchor = undefined; });
  $('lipsync-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    const coordinates = maskCoordinates();
    const {x, y, width, height} = coordinates;
    const start = parseTime($('mask-start').value);
    const end = parseTime($('mask-end').value);
    if (x + width > 1.00001 || y + height > 1.00001) {
      message('mask-error', 'Keep the entire face box inside the image.');
      return;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || end - start < .4 || end - start > 8 || end > (video.duration || project.end - project.start)) {
      message('mask-error', 'Choose a range from 0.4 to 8 seconds inside the completed video.');
      return;
    }
    message('mask-error', '');
    const submit = $('mask-render');
    submit.disabled = true;
    submit.textContent = 'Starting…';
    try {
      await submitProject('lipsync', {...coordinates, width: Math.min(width, 1 - x), height: Math.min(height, 1 - y), start, end}, {
        onQueued: () => { maskCopy?.drop(); dialog.close(); }, onError: failure => {
          if (dialog.open) message('mask-error', failure);
          else error(failure);
        },
      });
    } finally {
      submit.disabled = false;
      submit.textContent = 'Render lip-sync';
    }
  });
}

async function openVoiceDialog(speaker, sample, {assign} = {}) {
  const dialog = $('voice-dialog');
  if (dialog.open || busy || ACTIVE.has(project.status)) return;
  const review = {speaker, projectId: project.id, assign};
  reviewSample = review;
  timelineEditor.pause();
  selectedMedia().pause();
  $('save-voice-form').reset();
  $('save-voice-name').value = speakerLabel(speaker);
  $('save-voice-transcript').value = speaker.sample_text || '';
  sampleCopy = checkpoint('sample:' + project.id + ':' + speaker.id);
  const settings = sampleCopy.read();
  if (settings?.artifact === sample.id) restoreFields(voiceFields.slice(0, 2), settings.fields);
  $('voice-sample-preview').src = mediaURL(sample);
  $('save-voice-model').replaceChildren(new Option('Loading models…', ''));
  $('submit-save-voice').disabled = true;
  message('save-voice-error', '');
  show('save-voice-no-model', false);
  dialog.showModal();
  try {
    const models = await api('/api/checkpoints');
    if (reviewSample !== review) return;
    const installed = models.filter(model => model.status === 'ready');
    $('save-voice-model').replaceChildren(...installed.map(model => new Option(model.name, model.id)));
    if (installed.some(model => model.id === 'fish-drama3')) $('save-voice-model').value = 'fish-drama3';
    if (settings?.artifact === sample.id) restoreFields(['save-voice-model'], settings.fields);
    $('submit-save-voice').disabled = !installed.length;
    show('save-voice-no-model', !installed.length);
  } catch (failure) {
    if (reviewSample === review) message('save-voice-error', failure.message);
  }
}

function bindVoiceDialog() {
  $('save-voice-form').addEventListener('input', event => {
    if (voiceFields.includes(event.target.id)) {
      const artifact = reviewSample?.speaker?.sample_artifact;
      sampleCopy?.write(() => ({artifact, fields: fields(voiceFields)}), 200);
    }
  });
  $('voice-dialog').addEventListener('close', () => { sampleCopy?.close(); sampleCopy = null; });
  const dialog = $('voice-dialog');
  $('close-save-voice').addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (savingVoice) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    reviewSample = undefined;
    $('voice-sample-preview').removeAttribute('src');
    $('voice-sample-preview').load();
  });
  $('save-voice-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (!reviewSample || savingVoice) return;
    const review = reviewSample;
    const {speaker, projectId, assign} = review;
    const name = $('save-voice-name').value.trim();
    const transcript = $('save-voice-transcript').value.trim();
    const checkpoint = $('save-voice-model').value;
    if (!name || !transcript || !checkpoint || !$('save-voice-single').checked || !$('save-voice-rights').checked) {
      message('save-voice-error', 'Confirm the sample, transcript and speech model before saving.');
      return;
    }
    savingVoice = true;
    $('submit-save-voice').disabled = true;
    $('close-save-voice').disabled = true;
    message('save-voice-error', 'Saving the sample to My Voices…');
    try {
      const voice = review.savedVoice || await post(`${projectPath(projectId)}/speakers/${encodeURIComponent(speaker.id)}/save-voice`, {
        name, transcript, checkpoint_id: checkpoint, confirmed_single_speaker: true, rights_confirmed: true,
      });
      review.savedVoice = voice;
      sampleCopy?.drop();
      const library = await api('/api/profiles').catch(() => voices);
      const available = Array.isArray(library) ? library : voices;
      voices = [...available.filter(item => item.id !== voice.id), voice];
      renderKnownVoices();
      if (assign) {
        if (await assign(voice)) {
          dialog.close();
          document.querySelector(`[data-timeline-selection="track:${CSS.escape(speaker.id)}"]`)?.focus();
        } else {
          timelineEditor.update(project, voices, status);
          message('save-voice-error', `${voice.name} is saved in My Voices. Close this dialog and select it from the stem’s voice list.`);
        }
        return;
      }
      speaker.profile_id = voice.id;
      drawSpeakers();
      markEdited();
      message('voice-saved', `${voice.name} is saved in My Voices and assigned to ${speakerLabel(speaker)}.`);
      show('voice-saved', true);
      dialog.close();
      $('speakers').querySelector(`[data-voice-speaker="${CSS.escape(speaker.id)}"]`)?.focus();
    } catch (failure) {
      message('save-voice-error', failure.message);
    } finally {
      savingVoice = false;
      $('submit-save-voice').disabled = Boolean(review.savedVoice && assign);
      $('close-save-voice').disabled = false;
    }
  });
}

function bind() {
  for (const type of ['input', 'change']) $('source-form').addEventListener(type, rememberSetup);
  $('source-form').addEventListener('toggle', event => {
    const panel = event.target;
    if (panel.tagName !== 'DETAILS' || !setup) return;
    const restored = restoredPanels.get(panel);
    restoredPanels.delete(panel);
    if (restored !== panel.open) rememberSetup();
  }, true);
  $('reset-setup').addEventListener('click', () => {
    if (!setup || busy || !confirm('Reset the source, languages and processing choices for this setup?')) return;
    if (setup.drop()) location.reload();
  });
  $('review-panel').addEventListener('change', captureReview);
  $('source-form').addEventListener('submit', submitSource);
  $('refresh-source-tools').addEventListener('click', () => void refreshTools());
  $('source-file').addEventListener('change', inspectLocalSource);
  const dropTarget = $('source-file-field').querySelector('.source-drop-target');
  dropTarget.addEventListener('dragover', event => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    if (busy) return;
    event.dataTransfer.dropEffect = 'copy';
    dropTarget.toggleAttribute('data-dragging', true);
  });
  dropTarget.addEventListener('dragleave', () => dropTarget.removeAttribute('data-dragging'));
  dropTarget.addEventListener('drop', event => {
    event.preventDefault();
    dropTarget.removeAttribute('data-dragging');
    if (busy || !event.dataTransfer?.files.length) return;
    if (event.dataTransfer.files.length !== 1) {
      sourceStatus('Drop one video or audio file at a time.', true);
      return;
    }
    $('source-file').files = event.dataTransfer.files;
    inspectLocalSource();
  });
  $('use-file-range').addEventListener('click', () => useWholeSource(localSource?.duration));
  $('use-guest-range').addEventListener('click', () => useWholeSource(guestRecording?.duration));
  $('add-speaker-profile').addEventListener('click', () => {
    const select = $('speaker-profile');
    if (!select.value) return;
    knownVoices.add(select.value);
    rememberSetup();
    renderKnownVoices();
    if (!select.disabled) select.focus();
    else $('known-speaker-list').lastElementChild?.querySelector('button')?.focus();
  });
  for (const radio of document.querySelectorAll('input[name="source"]')) radio.addEventListener('change', () => {
    sourceStatus('');
    prefillYoutubeRange();
    refreshSourceFields();
  });
  for (const id of ['source-start', 'source-end']) $(id).addEventListener('input', () => {
    editedSourceRangeFields.add(id);
    youtubeRangeFields.delete(id);
    sourceStatus('');
    refreshLengthHint();
  });
  for (const id of ['source-language', 'target-language']) $(id).addEventListener('change', refreshSourceFields);
  for (const id of ['source-range', 'cleanup', 'diarizer', 'auto-draft-long-project']) $(id).addEventListener('change', refreshSourceFields);
  $('expected-speakers').addEventListener('input', refreshSourceFields);
  const canLeave = () => flushDrafts() || confirm('Local draft saving failed. Leave and lose the unsaved edits?');
  for (const link of [$('batch-back'), document.querySelector('.topbar .back')]) {
    link.addEventListener('click', event => { if (!canLeave()) event.preventDefault(); });
  }
  $('source-url').addEventListener('change', prefillYoutubeRange);
  $('source-url').addEventListener('input', () => { sourceStatus(''); refreshSourceFields(); });
  $('batch-select').addEventListener('change', event => {
    if (canLeave()) return;
    event.stopImmediatePropagation();
    $('batch-select').value = batchFromURL();
  }, {capture: true});
  function changeProject(next) {
    if (!canLeave()) {
      $('project-select').value = project.id;
      return;
    }
    if (batchFromURL()) location.href = next ? `?${new URLSearchParams({project: next})}` : '?';
    else void openProject(next);
  }
  $('project-select').addEventListener('change', () => changeProject($('project-select').value));
  $('new-revoice-project').addEventListener('click', () => changeProject(''));
  $('cancel').addEventListener('click', () => void submitProject('cancel'));
  $('retry-project-status').addEventListener('click', () => {
    if (project.id && projectStatusError && !busy) void pollProject(project.id, selection);
  });
  $('project-activity').addEventListener('click', () => {
    const failure = $('project-error');
    if (openProjectDrawer('activity', failure.hidden ? $('project-activity-heading') : failure)) {
      show('project-activity-announcement', false);
    }
  });
  $('project-activity-drawer').addEventListener('close', refreshProjectDrawers);
  $('project-files').addEventListener('click', () => {
    showArtifacts();
    if (openProjectDrawer('files')) timelineEditor.pause();
  });
  $('project-files-drawer').addEventListener('close', () => {
    if ($('project-files-drawer').open) return;
    pauseStagePreviews();
  });
  $('play-latest').addEventListener('click', () => {
    const preview = latestDubPreview();
    if (preview) {
      showArtifacts();
      openArtifact(preview, undefined, true);
    }
  });
  $('retry-prepare').addEventListener('click', () => void submitProject('prepare'));
  $('project-autodub').addEventListener('click', () => {
    if (!draftDirty || confirm('Discard unsaved dialogue edits and use the saved version for the draft?')) {
      void submitProject('autodub');
    }
  });
  $('speaker-filter').addEventListener('change', filterScript);
  $('draft-warning-filter').addEventListener('change', () => { reviewFilterTouched = true; filterScript(); });
  $('accept-draft').addEventListener('click', () => void submitProject('accept-draft'));
  $('discard-edits').addEventListener('click', () => {
    dialogueCopy?.drop();
    draftDirty = false;
    draftSnapshot = '';
    syncDraft();
    refreshRender();
    $('project-autodub').disabled = busy;
  });
  $('render-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!renderIssue() && !busy && !ACTIVE.has(project.status)) {
      const repair = isDraftRepair();
      const cues = draft.cues.map(({id, start, end, source_text, target_text, speaker, keep_original}) => (
        {id, start, end, source_text, target_text: target_text.trim(), speaker, ...(keep_original && repair ? {keep_original} : {})}));
      const speakers = draft.speakers.map(({id, label, profile_id}) => ({id, label: label.trim() || (repair ? id : ''), profile_id}));
      const payload = {cues, speakers, audio_mode: $('audio-mode').value};
      if (repair) payload.repair_draft = true;
      void submitProject('render', payload);
    }
  });
  for (const id of ['preview-audio', 'preview-video']) {
    $(id).addEventListener('error', () => {
      if (currentArtifact && selectedMedia() === $(id)) previewStatus('This file could not be previewed. Select Preview to try again.');
    });
    $(id).addEventListener('timeupdate', () => {
      if (auditionEnd !== undefined && selectedMedia() === $(id) && $(id).currentTime >= auditionEnd) {
        $(id).pause();
        auditionEnd = undefined;
      }
    });
  }
  bindVoiceDialog();
  bindLipsync();
}

function batchFromURL() {
  const id = new URLSearchParams(location.search).get('batch');
  return /^[a-f0-9]{32}$/.test(id || '') ? id : '';
}

const batches = batchWorkspace({api, post, clock, dom});
const desktopEditor = matchMedia('(min-width: 900px) and (min-height: 600px)');
const desktopTopbar = document.querySelector('.topbar-inner');
const workspaceHeading = document.querySelector('.workspace-heading');
desktopEditor.addEventListener('change', refreshProjectDrawers);
const timelineReadiness = new MutationObserver(refreshProjectDrawers);
timelineReadiness.observe($('timeline-tabs'), {attributes: true, attributeFilter: ['hidden']});
const classic = dom('button', 'Open classic script tools', {id: 'classic-review', class: 'button secondary', type: 'button',
  'aria-controls': 'review-panel', 'aria-expanded': 'false', hidden: ''});
$('review-panel').before(classic);
classic.addEventListener('click', () => { classicReview = !classicReview; refreshEditorVisibility(); captureReview(); });
const timelineEditor = createTimelineEditor({api, projectPath,
  refreshVoices: async () => {
    const library = await api('/api/profiles');
    if (!Array.isArray(library)) throw new Error('Mymio returned an unreadable voice list.');
    voices = library;
    renderKnownVoices();
    return voices;
  },
  onSaveVoice: openVoiceDialog,
  openLipSync: openFaceMask,
  onAvailability: visible => { timelineVisible = visible; refreshEditorVisibility(); },
  onProject: row => {
    if (row.id !== project.id) return;
    stopPoll();
    updateProject(row);
    if (ACTIVE.has(row.status)) poll = setTimeout(() => void pollProject(row.id, selection), 500);
  },
  pauseOtherPlayback: pauseStagePreviews,
});
bind();
void initialize();
