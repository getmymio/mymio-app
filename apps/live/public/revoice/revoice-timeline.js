import {cancelMediaSwitch, prepareMedia} from './revoice-comparison.js';
import {createAudioTools} from './revoice-audio-tools.js';
import {createContextMenu} from './revoice-context-menu.js';
import {createKeymap} from './revoice-keymap.js';
import {checkpoint, draftNotice} from './revoice-drafts.js';

const ACTIVE = new Set(['queued', 'running']);
const MASK_ACTIONS = [
  ['mute', 'Mute range'], ['remove', 'Remove range'], ['move', 'Move to another stem'],
  ['gain', 'Adjust volume'], ['fade-in', 'Fade in'], ['fade-out', 'Fade out'],
  ['lowpass', 'Low-pass filter'], ['highpass', 'High-pass filter'],
];
const SHORTCUTS = [
  {id: 'play', label: 'Play or pause', keys: ['Space']},
  {id: 'stop', label: 'Pause playback', keys: ['K']},
  {id: 'forward', label: 'Play forward', keys: ['L']},
  {id: 'step-back', label: 'Step back 0.04 seconds', keys: ['ArrowLeft']},
  {id: 'step-forward', label: 'Step forward 0.04 seconds', keys: ['ArrowRight']},
  {id: 'previous-edit', label: 'Previous clip boundary', keys: ['ArrowUp']},
  {id: 'next-edit', label: 'Next clip boundary', keys: ['ArrowDown']},
  {id: 'start', label: 'Go to beginning', keys: ['Home']},
  {id: 'end', label: 'Go to end', keys: ['End']},
  {id: 'mark-in', label: 'Mark range start', keys: ['I']},
  {id: 'mark-out', label: 'Mark range end', keys: ['O']},
  {id: 'clear-range', label: 'Clear marked range', keys: ['Alt+X']},
  {id: 'split', label: 'Split selected clip at playhead', keys: ['Primary+K', 'B']},
  {id: 'copy', label: 'Copy selected clip', keys: ['Primary+C']},
  {id: 'paste', label: 'Paste clip at playhead', keys: ['Primary+V']},
  {id: 'delete', label: 'Remove selected clip or mask', keys: ['Delete', 'Backspace']},
  {id: 'undo', label: 'Undo timeline edit', keys: ['Primary+Z']},
  {id: 'redo', label: 'Redo timeline edit', keys: ['Primary+Shift+Z', 'Primary+Y']},
  {id: 'save', label: 'Save timeline edits', keys: ['Primary+S']},
  {id: 'zoom-in', label: 'Zoom in', keys: ['Equal']},
  {id: 'zoom-out', label: 'Zoom out', keys: ['Minus']},
  {id: 'zoom-fit', label: 'Fit timeline', keys: ['Shift+Z']},
  {id: 'compare-original', label: 'Listen to original audio', keys: ['Shift+A']},
  {id: 'compare-translated', label: 'Listen to translated audio', keys: ['Shift+B']},
  {id: 'shortcuts', label: 'Open keyboard shortcuts', keys: ['Primary+Alt+K']},
];
const REPEATABLE = new Set(['step-back', 'step-forward', 'previous-edit', 'next-edit', 'zoom-in', 'zoom-out']);
const TOOL_SPEECH = new Set(['restored', 'restored_dialogue', 'dialogue', 'speaker']);
const TOOL_PRIMARY = new Set(['restored', 'restored_dialogue', 'dialogue']);

function node(tag, text, attributes = {}) {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  for (const [name, value] of Object.entries(attributes)) result.setAttribute(name, value);
  return result;
}

function control(text, action, {label, mutating = false} = {}) {
  const result = node('button', text, {type: 'button', class: 'button secondary'});
  if (label) result.setAttribute('aria-label', label);
  if (mutating) result.dataset.timelineMutation = '';
  result.addEventListener('click', action);
  return result;
}

function field(label, input) {
  const result = node('label', label);
  result.append(input);
  return result;
}

function optionField(label, values, value, change) {
  const select = node('select');
  for (const [key, name] of values) select.add(new Option(name, key));
  select.value = value ?? '';
  select.dataset.timelineMutation = '';
  select.addEventListener('change', () => change(select.value));
  return field(label, select);
}

function textField(label, value, change, multiline = false) {
  const input = multiline ? node('textarea', undefined, {rows: 2, maxlength: 1000}) : node('input', undefined, {type: 'text', maxlength: 80});
  input.value = value || '';
  input.dataset.timelineMutation = '';
  input.addEventListener('input', () => change(input.value));
  return field(label, input);
}

function actionRow(...children) {
  const row = node('div', undefined, {class: 'action-row'});
  row.append(...children);
  return row;
}

function timecode(time = 0, precision = 2) {
  const scale = 10 ** precision;
  const safe = Math.round(Math.max(0, time) * scale) / scale;
  const minutes = Math.floor(safe / 60);
  const seconds = (safe % 60).toFixed(precision).padStart(precision ? precision + 3 : 2, '0');
  return `${Math.floor(minutes / 60) ? `${Math.floor(minutes / 60)}:` : ''}${minutes % 60}:${seconds}`;
}

function durationOf(clip) { return Math.max(0, clip.end - clip.start); }
function bounded(time, duration) { return Math.min(Math.max(Number(time) || 0, 0), duration); }
function precise(number) { return Math.round(number * 1000) / 1000; }
function marker(start, end) { return `${timecode(start)} – ${timecode(end)}`; }
function trackName(track) { return track?.name || track?.id || 'Unassigned'; }
function identifier(prefix) {
  return `${prefix}-${Array.from(crypto.getRandomValues(new Uint8Array(8)), byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

function splitWords(text, portion) {
  const words = [...text.matchAll(/\S+/g)];
  const approximate = Math.round(words.length * portion);
  const boundary = words.length < 2 ? approximate : Math.max(1, Math.min(words.length - 1, approximate));
  const offset = words[boundary]?.index ?? text.length;
  return [text.slice(0, offset).trim(), text.slice(offset).trim()];
}

function splitRegion(clip, at) {
  const left = structuredClone(clip);
  const portion = (at - clip.start) / durationOf(clip);
  const right = {...clip, id: identifier('clip'), start: at, lines: [],
    source_start: clip.artifact_id ? precise(clip.source_start + at - clip.start) : 0};
  for (const line of left.lines) {
    const [originalBefore, originalAfter] = splitWords(line.source_text, portion);
    const [translatedBefore, translatedAfter] = splitWords(line.target_text, portion);
    right.lines.push({...line, id: identifier('line'), source_text: originalAfter, target_text: translatedAfter});
    line.source_text = originalBefore;
    line.target_text = translatedBefore;
  }
  left.end = at;
  return [left, right];
}

// Drafts can be incomplete, but the inspector and script must be able to
// dereference every stem and edit both text fields without losing the project.
function readableDraft(copy) {
  const identified = (items, limit) => Array.isArray(items) && items.length <= limit &&
    items.every(item => typeof item?.id === 'string' && item.id) && new Set(items.map(item => item.id)).size === items.length;
  if (!identified(copy.tracks, 32) || !identified(copy.masks, 160) || !identified(copy.regions, 900)) return false;
  const tracks = new Set(copy.tracks.map(track => track.id));
  const positioned = item => tracks.has(item.track_id) && Number.isFinite(item.start) &&
    Number.isFinite(item.end) && item.start >= 0 && item.end > item.start;
  return copy.tracks.every(track => typeof track.name === 'string' && ['dialogue', 'unassigned', 'background'].includes(track.kind)) &&
    copy.masks.every(mask => positioned(mask) && MASK_ACTIONS.some(([action]) => action === mask.action) &&
      (mask.action !== 'move' || tracks.has(mask.target_track_id))) &&
    copy.regions.every(clip => positioned(clip) && identified(clip.lines, 12) &&
      clip.lines.every(line => tracks.has(line.track_id) && typeof line.source_text === 'string' && typeof line.target_text === 'string'));
}

function mediaPath(url) {
  if (typeof url !== 'string') return '';
  try {
    const parsed = new URL(url, location.origin);
    if (parsed.origin !== location.origin) return '';
    if (/^\/api\/revoice\/projects\/[\w-]+\/timeline\/compare\/[\w-]+\/original$/.test(parsed.pathname) &&
        /^\?revision=\d+&key=[a-f0-9]{24}$/.test(parsed.search)) return parsed.pathname + parsed.search;
    if (/^\/api\/revoice\/projects\/[\w-]+\/(?:artifacts|timeline\/assets)\/[\w.-]+$/.test(parsed.pathname)) return parsed.pathname;
  } catch { return ''; }
  return '';
}

export function createTimelineEditor({api, projectPath, refreshVoices, openLipSync = () => {}, onAvailability = () => {},
  onProject = () => {}, pauseOtherPlayback = () => {}, onSaveVoice}) {
  const $ = id => document.getElementById(`timeline-${id}`);
  const video = $('video');
  const audio = $('audio');
  const seekInput = $('seek');
  const rows = $('rows');
  const panel = $('panel');
  const contextMenu = createContextMenu();
  const keymap = createKeymap({commands: SHORTCUTS, onChange: updateShortcutTitles});
  const audioTools = createAudioTools({api, timelineUrl: id => endpoint('', id), onApply: applyAudioTools,
    onRefine: refineAudioTools, pauseOtherPlayback: () => { stopPlayback(); pauseOtherPlayback(); }});
  let project = null;
  let voices = [];
  let capabilities = {};
  let documentState;
  let changed = false;
  let busy = false;
  let detected = false;
  let attempted = false;
  let view = 'edit';
  let sidecar = 'inspector';
  let selection = null;
  let zoom = 1;
  let rangeStart = null;
  let rangeEnd = null;
  let clipboard = null;
  let token = 0;
  let loadSignal;
  let projectJob = null;
  let separationPoll;
  let playhead = 0;
  let lastPreviewPath = null;
  let mixPath = '';
  let monitorOffset = 0;
  let auditionUntil = null;
  let scriptAudition = null;
  let inView = false;
  let canvases = [];
  let wavePool;
  let pendingCue;
  let lastEdit;
  let editField;
  let compareTrack = null;
  let compareSide = null;
  let compareLoading = null;
  let compareSwitch = 0;
  let compareSeeking = false;
  let compareResume = false;
  let compareShared = false;
  let trackAudio = new Map();
  const past = [];
  const future = [];
  let working, workspace, draftState = '', resetRequested = false;
  const scans = new Map();
  const draftLabels = {pending: 'Saving draft…', saved: 'Draft saved locally', restored: 'Local draft restored',
    failed: 'Draft could not be saved', tab: 'Draft in this tab only'};

  function rememberWorkspace() {
    if (!documentState || !workspace) return;
    workspace.write(() => ({
      playhead, selection, zoom, view, sidecar, rangeStart, rangeEnd,
      duration: documentState.duration, video: $('video-source').value,
      review: $('auto-accept').checked, lipsync: $('auto-lipsync').checked,
      size: $('divider').getAttribute('aria-valuenow'),
      scans: [...scans], inspectorTop: $('inspector').scrollTop,
      x: $('scroll').scrollLeft, y: $('scroll').scrollTop, scriptTop: $('script-rows').scrollTop,
    }), 500);
  }

  function keepEdit() {
    if (!working || !changed) return;
    working.write(() => {
      const {revision, duration, tracks, regions, masks, reviewed} = documentState;
      return {revision, duration, tracks, regions, masks, reviewed, prepared: project.prepared_at};
    }, 300);
    rememberWorkspace();
  }

  function restoreEditor(fresh) {
    const copy = working.read();
    if (copy) {
      const matches = copy.revision === fresh.revision && copy.duration === fresh.duration && copy.prepared === project.prepared_at;
      if (matches && readableDraft(copy)) {
        past.push(snapshot());
        documentState = {...fresh, tracks: copy.tracks, regions: copy.regions, masks: copy.masks,
          reviewed: fresh.reviewed && copy.reviewed === true, workflow: null};
        changed = true;
        draftState = working.tab() ? 'tab' : 'restored';
      } else {
        draftNotice((matches ? 'This local timeline draft is damaged.' : 'The project changed since this local edit.') +
          ' Your saved project is open. Download the draft before making edits.',
          JSON.stringify(copy), 'timeline');
      }
    }
    const state = workspace.read();
    if (!state || state.duration !== fresh.duration) return;
    const time = value => Number.isFinite(value) ? bounded(value, fresh.duration) : null;
    playhead = time(state.playhead) ?? 0;
    rangeStart = time(state.rangeStart);
    rangeEnd = time(state.rangeEnd);
    if ([1, 2, 4, 8].includes(state.zoom)) zoom = state.zoom;
    if (state.view === 'script') view = 'script';
    if (state.sidecar === 'separation') sidecar = 'separation';
    if (Array.isArray(state.scans)) {
      for (const pair of state.scans.slice(-900)) {
        if (Array.isArray(pair) && regionFor(pair[0]) && pair[1]) scans.set(pair[0], pair[1]);
      }
    }
    const item = state.selection;
    if (item && (item.kind === 'clip' && regionFor(item.id) || item.kind === 'mask' && maskFor(item.id) ||
      item.kind === 'track' && trackFor(item.id))) selection = item;
    $('auto-accept').checked = state.review === true;
    $('auto-lipsync').checked = state.lipsync === true;
    return state;
  }

  function restorePosition(state) {
    if (!state) return;
    if (state.video && pictures().some(([, item]) => item.id === state.video)) {
      $('video-source').value = state.video;
      setPicture();
    }
    if (Number(state.size) > 0) resizePreview(editView.clientHeight * Number(state.size) / 100);
    for (const [node, key, value] of [[$('scroll'), 'scrollLeft', state.x], [$('scroll'), 'scrollTop', state.y],
        [$('script-rows'), 'scrollTop', state.scriptTop], [$('inspector'), 'scrollTop', state.inspectorTop]]) {
      if (Number.isFinite(value)) node[key] = value;
    }
    seek(playhead);
  }

  for (const name of ['click', 'change', 'keyup', 'pointerup', 'scroll']) {
    panel.addEventListener(name, rememberWorkspace, {capture: true, passive: true});
  }

  function showAvailability(available) {
    panel.hidden = !available;
    if (inView !== available || !detected) {
      detected = true;
      inView = available;
      onAvailability(available);
    }
  }

  function showError(error) {
    const text = typeof error === 'string' ? error : error?.message || '';
    $('error').textContent = text;
    $('error').hidden = !text;
  }

  function endpoint(part = '', id = project?.id) {
    return `${projectPath(id)}/timeline${part}`;
  }

  function artifactById(id) {
    return project?.artifacts?.find(item => item.id === id);
  }

  function mediaAsset(id) {
    return mediaPath(artifactById(id)?.url);
  }

  function currentDub() {
    const render = project?.latest_render;
    if (!render || changed) return undefined;
    const published = project.timeline_rendered;
    if (!published) return !project.source?.editor_workflow && documentState.revision === 0 ? render : undefined;
    return published.revision === documentState.revision && (!published.render || published.render === render) ? render : undefined;
  }

  function mixComparison() {
    const render = currentDub();
    return {original_url: mediaAsset('original'), translated_url: render &&
      (mediaAsset(`mix-${render}`) || mediaAsset(`dub-${render}`) || mediaAsset(`video-${render}`))};
  }

  function trackAvailability(trackId) {
    const published = documentState.comparison || {};
    const hasSource = documentState.regions.some(clip => mediaAsset(clip.artifact_id) &&
      (clip.track_id === trackId || clip.lines.some(line => lineTrack(clip, line)?.id === trackId)));
    return {original: published.original_tracks?.includes(trackId) ?? hasSource,
      translated: published.translated_tracks?.includes(trackId) ?? Boolean(translatedTrack(trackId))};
  }

  function translatedTrack(trackId) {
    const render = currentDub();
    return render && mediaPath(project.artifacts?.find(item => item.track_id === trackId &&
      item.id.startsWith(`timeline-stem-${render}-`))?.url);
  }

  function comparisonKey(trackId) {
    return `${documentState.revision}:${project.latest_render || ''}:${trackId}`;
  }

  function drawComparison() {
    if (!documentState) return;
    const track = compareTrack && trackFor(compareTrack);
    if (compareTrack && !track) {
      endComparison();
      compareTrack = null;
    }
    const cached = track && trackAudio.get(comparisonKey(track.id));
    const mix = mixComparison();
    const availability = track ? trackAvailability(track.id) : {original: Boolean(mix.original_url), translated: Boolean(mix.translated_url)};
    $('compare-heading').textContent = track ? `Compare ${track.name}` : 'Compare full excerpt';
    $('compare-heading').title = $('compare-heading').textContent;
    $('compare-mix').hidden = !track;
    for (const side of ['original', 'translated']) {
      const button = $(`compare-${side}`);
      button.disabled = Boolean(track && changed) || (cached ? !cached[`${side}_url`] : !availability[side]);
      button.setAttribute('aria-pressed', String(compareSide === side));
    }
    $('compare-note').textContent = compareLoading ? `Opening ${compareLoading} audio…` :
      track && changed ? 'Save your timeline edits to compare this track.' :
      track && (compareShared || cached?.original_is_shared) ? 'The original includes voices that overlap on the source track.' :
      !availability.translated ? 'Render the dub to compare.' :
      !availability.original ? 'No original audio is available.' : 'Same playhead position.';
    $('compare-note').title = $('compare-note').textContent;
    for (const button of rows.querySelectorAll('[data-compare-track]')) {
      button.setAttribute('aria-pressed', String(button.dataset.compareTrack === compareTrack));
    }
  }

  function endComparison() {
    compareSwitch += 1;
    compareLoading = null;
    compareSeeking = false;
    compareResume = false;
    compareSide = null;
    compareShared = false;
    cancelMediaSwitch(audio);
  }

  function resetComparisonMonitor() {
    const at = playhead;
    endComparison();
    stopPlayback();
    resetMonitor();
    seek(at);
  }

  function setCompareTrack(trackId) {
    if (compareTrack === trackId) return;
    if (compareSide || compareSeeking) resetComparisonMonitor();
    else endComparison();
    compareTrack = trackId;
    drawComparison();
  }

  async function compare(side) {
    const trackId = compareTrack;
    const key = trackId && comparisonKey(trackId);
    const resume = compareLoading ? compareResume : !master().paused || !compareSide;
    compareResume = resume;
    const sequence = ++compareSwitch;
    compareLoading = side;
    showError('');
    drawComparison();
    const current = () => sequence === compareSwitch && (!trackId || key === comparisonKey(trackId));
    try {
      let paths = trackId ? trackAudio.get(key) : mixComparison();
      if (!paths && side === 'translated') {
        const url = translatedTrack(trackId);
        if (url) paths = {translated_url: url};
      }
      if (!paths) {
        paths = await api(endpoint(`/compare/${encodeURIComponent(trackId)}`), {method: 'POST', body: {revision: documentState.revision}});
        if (!current()) return;
        trackAudio.set(key, paths);
      }
      const path = mediaPath(paths[`${side}_url`]);
      if (!path) throw new Error(side === 'original' ? 'This track has no available original audio.' : 'Render this track to compare its translated audio.');
      const player = master();
      const at = player.readyState >= HTMLMediaElement.HAVE_METADATA && !compareSeeking ?
        bounded(player.currentTime - (player === audio ? monitorOffset : 0), documentState.duration) : playhead;
      stopPlayback();
      compareSeeking = true;
      playhead = at;
      const label = `${side === 'original' ? 'Original' : 'Translated'} · ${trackId ? trackName(trackFor(trackId)) : 'Whole excerpt'}`;
      if (!(await prepareMedia(audio, path, at)) || !current()) return;
      setMonitor(path, label);
      seek(playhead);
      compareSide = side;
      compareShared = Boolean(paths.original_is_shared);
      compareSeeking = false;
      if (resume) void play();
    } catch (error) {
      if (!current()) return;
      if (compareSeeking) {
        compareSide = null;
        resetMonitor();
      }
      showError(error);
    } finally {
      if (current()) {
        compareLoading = null;
        compareSeeking = false;
        drawComparison();
      }
    }
  }

  function pictures() {
    const artifacts = (project?.artifacts || []).filter(item => item.kind === 'video' && mediaPath(item.url));
    const sync = project?.latest_sync;
    const lip = (!project?.latest_render || sync?.render === project.latest_render) &&
      artifacts.find(item => item.id === sync?.id);
    const original = artifacts.find(item => item.id === 'picture') || artifacts.find(item => /^(picture|video-source|original-video)/.test(item.id));
    const dubbed = artifacts.find(item => item.id === `video-${project?.latest_render}`) ||
      artifacts.findLast(item => item.id.startsWith('video-') && item !== original);
    const recent = currentDub() ? 'Latest' : 'Earlier';
    return [['Original video', original], [`${recent} dub`, dubbed], [`${recent} lip-sync`, lip]].filter(([, item]) => item);
  }

  function stopPlayback() {
    video.pause();
    audio.pause();
    $('play').textContent = 'Play';
    setScriptAudition(null);
  }

  function master() { return view === 'script' || video.hidden || video.error ? audio : video; }

  function resetMonitor() {
    const pictureId = $('video-source').value;
    video.muted = video.hidden || /^(?:picture|original-video|video-source)/.test(pictureId);
    const source = video.muted ? mediaAsset('original') || mediaAsset('levelled') : '';
    setMonitor(source, source ? 'Original audio' : 'Audio from the selected video');
  }

  function setMonitor(path, label, offset = 0, end = null) {
    monitorOffset = offset;
    auditionUntil = end;
    if (path) {
      if (audio.getAttribute('src') !== path) audio.src = path;
      video.muted = true;
    } else if (audio.hasAttribute('src')) {
      audio.removeAttribute('src');
      audio.load();
    }
    $('listening').textContent = label;
    $('listening').title = label;
    synchronizeAudio(true);
  }

  function setPicture(force = false) {
    const options = pictures();
    const picker = $('video-source');
    const selected = options.some(([, asset]) => asset.id === picker.value) ? picker.value : options[0]?.[1].id;
    const snapshot = options.map(([label, item]) => `${label}:${item.id}:${item.url}`).join('\n');
    if (picker.dataset.snapshot !== snapshot) {
      picker.replaceChildren(...options.map(([label, item]) => new Option(label, item.id)));
      picker.dataset.snapshot = snapshot;
      picker.value = selected || '';
    }
    picker.disabled = options.length < 2;
    const url = mediaAsset(picker.value);
    if (!force && lastPreviewPath === url) return;
    endComparison();
    stopPlayback();
    lastPreviewPath = url;
    video.hidden = !url;
    const message = $('no-video');
    message.hidden = Boolean(url);
    if (!url) {
      const audioOnly = project.source?.upload_id && mediaAsset('original') && !project.artifacts?.some(asset => asset.kind === 'video');
      message.textContent = audioOnly ? 'Audio-only excerpt' : 'Picture preview is unavailable for this excerpt.';
    }
    if (url) video.src = url;
    else if (video.hasAttribute('src')) {
      video.removeAttribute('src');
      video.load();
    }
    resetMonitor();
    seek(playhead);
  }

  function paintPlayhead() {
    const duration = documentState?.duration || 0;
    const rail = rows.querySelector('.timeline-lane');
    const left = rail ? rail.offsetLeft + rail.offsetWidth * (duration ? playhead / duration : 0) : 0;
    rows.style.setProperty('--timeline-playhead', `${left}px`);
    seekInput.value = String(playhead);
    $('clock').value = `${timecode(playhead)} / ${timecode(duration)}`;
  }

  function positionMedia(player, target) {
    if (!player.hasAttribute('src') || !Number.isFinite(player.duration)) return;
    const duration = player.duration;
    const time = bounded(target, duration);
    if (Math.abs(player.currentTime - time) > .015) player.currentTime = time;
  }

  function synchronizeAudio(force = false) {
    const target = playhead + monitorOffset;
    if (force || Math.abs(audio.currentTime - target) > .14) positionMedia(audio, target);
  }

  function seek(time) {
    playhead = bounded(time, documentState?.duration || 0);
    positionMedia(video, playhead);
    synchronizeAudio(true);
    paintPlayhead();
    rememberWorkspace();
  }

  function updateFromMedia(player) {
    if (master() !== player || !documentState || compareSeeking || player.readyState < HTMLMediaElement.HAVE_METADATA) return;
    playhead = bounded(player.currentTime - (player === audio ? monitorOffset : 0), documentState.duration);
    if (auditionUntil !== null && playhead >= auditionUntil - .015 || playhead >= documentState.duration - .015) stopPlayback();
    if (player === video && !video.paused) synchronizeAudio();
    paintPlayhead();
    rememberWorkspace();
  }

  async function play() {
    const player = master();
    if (compareSeeking || !player.hasAttribute('src')) return;
    pauseOtherPlayback();
    if (player.ended) seek(0);
    try {
      await player.play();
    } catch (error) {
      if (error.name === 'AbortError') return;
      if (player === video && video.error && master() === audio && audio.hasAttribute('src')) {
        void play();
        return;
      }
      stopPlayback();
      showError(error.name === 'NotAllowedError' ? 'Select Play again to hear the preview.' : 'The preview could not play.');
    }
  }

  video.addEventListener('error', () => {
    if (!video.error || !video.hasAttribute('src') || !documentState) return;
    video.hidden = true;
    $('no-video').textContent = 'The selected picture could not load.';
    $('no-video').hidden = false;
  });

  for (const player of [video, audio]) {
    player.addEventListener('loadedmetadata', () => positionMedia(player, playhead + (player === audio ? monitorOffset : 0)));
    player.addEventListener('timeupdate', () => updateFromMedia(player));
    player.addEventListener('ended', stopPlayback);
    player.addEventListener('pause', () => {
      if (player !== master()) return;
      if (player === video) audio.pause();
      $('play').textContent = 'Play';
      if (player.paused) setScriptAudition(null);
    });
    player.addEventListener('play', () => {
      if (player !== master()) return;
      $('play').textContent = 'Pause';
      if (player === video && audio.hasAttribute('src')) {
        synchronizeAudio(true);
        audio.play().catch(() => {});
      }
    });
  }

  $('play').addEventListener('click', () => master().paused ? void play() : stopPlayback());
  $('video-source').addEventListener('change', () => setPicture(true));
  seekInput.addEventListener('input', () => seek(Number(seekInput.value)));

  function createWavePool() {
    return {cache: new Map(), requested: new Set(), queue: [], pending: 0, id: project.id};
  }

  function waveform(canvas, clip, packet) {
    if (!packet?.peaks?.length || !packet.duration) return;
    const width = canvas.width;
    const half = canvas.height / 2;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.clearRect(0, 0, width, canvas.height);
    context.strokeStyle = 'rgba(220, 235, 250, 0.84)';
    context.beginPath();
    const divisor = packet.peaks.length / packet.duration;
    for (let pixel = 0; pixel < width; pixel += 2) {
      const time = (clip.source_start || 0) + durationOf(clip) * pixel / width;
      const peak = packet.peaks[Math.min(packet.peaks.length - 1, Math.floor(time * divisor))] || 0;
      const height = Math.max(.5, Math.min(1, Math.abs(peak)) * (half - 1));
      context.moveTo(pixel + .5, half - height);
      context.lineTo(pixel + .5, half + height);
    }
    context.stroke();
  }

  function fetchPeaks(pool) {
    while (pool === wavePool && pool.pending < 2 && pool.queue.length) {
      const id = pool.queue.shift();
      pool.pending += 1;
      api(endpoint(`/waveform/${encodeURIComponent(id)}`, pool.id)).then(packet => {
        if (pool !== wavePool) return;
        pool.cache.set(id, packet);
        for (const item of canvases) if (item.clip.artifact_id === id) waveform(item.canvas, item.clip, packet);
      }).catch(() => {}).finally(() => {
        pool.pending -= 1;
        fetchPeaks(pool);
      });
    }
  }

  function requestWave(canvas, clip) {
    if (!wavePool || !clip.artifact_id) return;
    canvases.push({canvas, clip});
    if (wavePool.cache.has(clip.artifact_id)) waveform(canvas, clip, wavePool.cache.get(clip.artifact_id));
    else if (!wavePool.requested.has(clip.artifact_id)) {
      wavePool.requested.add(clip.artifact_id);
      wavePool.queue.push(clip.artifact_id);
      fetchPeaks(wavePool);
    }
  }

  function trackFor(id) { return documentState?.tracks.find(track => track.id === id); }
  function regionFor(id) { return documentState?.regions.find(region => region.id === id); }
  function maskFor(id) { return documentState?.masks.find(mask => mask.id === id); }
  function dialogueTracks() { return documentState.tracks.filter(track => track.kind === 'dialogue'); }
  function blocked() { return busy || ACTIVE.has(project?.status); }

  function mutedByMask(region, trackId = region.track_id) {
    const masks = documentState.masks.filter(mask => mask.track_id === trackId && ['mute', 'remove'].includes(mask.action));
    let cursor = region.start;
    for (const item of masks.sort((left, right) => left.start - right.start)) {
      if (item.start > cursor) break;
      cursor = Math.max(cursor, item.end);
      if (cursor >= region.end) return true;
    }
    return false;
  }

  function destinationTrack(clip) {
    const move = documentState.masks.findLast(mask => mask.action === 'move' && mask.track_id === clip.track_id &&
      mask.start <= clip.start && mask.end >= clip.end);
    return trackFor(move?.target_track_id || clip.track_id);
  }

  function lineTrack(clip, line) {
    const assigned = trackFor(line.track_id);
    const lane = destinationTrack(clip);
    return assigned?.kind === 'unassigned' && lane?.kind === 'dialogue' ? lane : assigned;
  }

  function unresolved() {
    return documentState.regions.filter(region => {
      const track = trackFor(region.track_id);
      if (region.muted || track?.muted || destinationTrack(region)?.muted || mutedByMask(region) || track?.kind === 'background') return false;
      return track?.kind === 'unassigned' && !region.lines.length || region.lines.some(line => lineTrack(region, line)?.kind !== 'dialogue' ||
        (line.keep_original ? !region.artifact_id : !((line.source_text || '').trim() || (line.target_text || '').trim()))) ||
        new Set(region.lines.map(line => Boolean(line.keep_original))).size > 1;
    });
  }

  function selectItem(kind, id, time = null) {
    selection = {kind, id};
    if (lastEdit) lastEdit.selection = selection;
    if (time !== null) seek(time);
    showSidecar('inspector');
    for (const button of rows.querySelectorAll('[data-timeline-selection]')) {
      button.setAttribute('aria-pressed', String(button.dataset.timelineSelection === `${kind}:${id}`));
    }
    drawInspector();
    drawActions();
  }

  function focusTimelineItem(kind, id) {
    const selector = `[data-timeline-selection="${CSS.escape(`${kind}:${id}`)}"]`;
    const target = rows.querySelector(`.timeline-clip${selector}`) || rows.querySelector(selector);
    target?.scrollIntoView({block: 'nearest', inline: 'nearest'});
    (target || $('scroll')).focus({preventScroll: true});
  }

  function feedback(text = '') {
    $('edit-feedback').textContent = text;
    $('edit-feedback').hidden = !text;
    syncNotes();
  }

  function syncNotes() {
    $('notes').hidden = $('edit-feedback').hidden && $('range-controls').hidden;
  }

  function selectedClip() { return selection?.kind === 'clip' ? regionFor(selection.id) : null; }
  function selectedMask() { return selection?.kind === 'mask' ? maskFor(selection.id) : null; }
  function selectedTrack() { return trackFor(selectedClip()?.track_id || selectedMask()?.track_id || selection?.id); }

  function replaceBlockedReason(clip, start, end) {
    if (!clip?.lines.length) return '';
    const edges = [start - clip.start, clip.end - end];
    return edges.some(duration => duration > .001 && duration < .05) ?
      'Move the range edge to the clip boundary or leave at least 0.05 seconds for the surrounding dialogue.' : '';
  }

  function openAudioTools(clip = selectedClip(), track = selectedTrack()) {
    if (!capabilities.timeline_audio_tools || blocked()) return;
    void perform(async () => {
      await save();
      const source = clip && regionFor(clip.id);
      const lane = !source && track && trackFor(track.id);
      const range = markedRange();
      const start = source ? Math.max(source.start, range?.start ?? source.start) : range?.start ?? 0;
      const end = source ? Math.min(source.end, range?.end ?? source.end) : range?.end ?? documentState.duration;
      if (end - start < .3) throw new Error('Select at least 0.3 seconds inside this clip or clear the marked range.');
      stopPlayback();
      audioTools.open({projectId: project.id, revision: documentState.revision, start, end,
        regionId: source?.id, trackId: lane?.id,
        canRefine: Boolean(source?.artifact_id && trackFor(source.track_id)?.kind !== 'background'),
        replaceBlockedReason: replaceBlockedReason(source, start, end),
        label: source ? `${trackName(trackFor(source.track_id))} clip` : lane ? trackName(lane) : 'Original excerpt'});
    });
  }

  function refineAudioTools(source) {
    const clip = source.regionId && regionFor(source.regionId);
    if (!clip || !clip.artifact_id || trackFor(clip.track_id)?.kind === 'background') return;
    audioTools.close();
    showView('edit');
    selectItem('clip', clip.id);
    const details = $('inspector').querySelector('.timeline-refine');
    if (!details) return;
    details.open = true;
    details.querySelector('[data-scan-start]').value = precise(source.start);
    details.querySelector('[data-scan-end]').value = precise(source.end);
    focusInspector('.timeline-refine summary');
  }

  function replacementParts(clip, range, proposal) {
    const parts = [];
    let edited = {...clip};
    if (range.start > clip.start + .001) {
      const [before, tail] = splitRegion(edited, range.start);
      parts.push(before);
      edited = tail;
    }
    let after;
    if (range.end < clip.end - .001) [edited, after] = splitRegion(edited, range.end);
    if (proposal) edited = {...edited, artifact_id: proposal.artifact_id, source_start: proposal.source_start ?? 0};
    parts.push(edited);
    if (after) parts.push(after);
    return {parts, edited};
  }

  function arrangeAudioTools(proposals, source, action) {
    if (!['add', 'replace', 'mix'].includes(action) || !proposals.length || !proposals.every(item =>
      Number.isFinite(item.start) && Number.isFinite(item.end) && item.start >= 0 && item.end <= documentState.duration &&
      item.end - item.start >= .05 && Math.abs(item.start - source.start) < .002 && Math.abs(item.end - source.end) < .002)) {
      throw new Error('These results do not match the selected timeline range. Run the audio tool again.');
    }
    const tracks = [...documentState.tracks];
    let regions = [...documentState.regions];
    let choice;
    let primary;
    let previousDialogue;
    if (action !== 'add') {
      const clip = source.regionId && regionFor(source.regionId);
      const replacements = proposals.filter(item => TOOL_PRIMARY.has(item.role));
      if (!clip || source.start < clip.start || source.end > clip.end) {
        throw new Error('Select a recorded clip before replacing any of its audio.');
      }
      if (action === 'replace' && (replacements.length !== 1 || proposals.some(item => item.role === 'speaker'))) {
        throw new Error('Use a single dialogue result to replace this clip. Bring other results in as new stems.');
      }
      const reason = replaceBlockedReason(clip, source.start, source.end);
      if (reason) throw new Error(reason);
      if (action === 'replace') [primary] = replacements;
      const {parts, edited} = replacementParts(clip, source, primary);
      if (action === 'mix') {
        edited.muted = true;
        if (edited.lines.length === 1 && proposals.filter(item => TOOL_SPEECH.has(item.role)).length === 1) {
          previousDialogue = edited.lines[0];
        }
      }
      regions = regions.flatMap(region => region.id === clip.id ? parts : [region]);
      if (action === 'replace') choice = {kind: 'clip', id: edited.id};
    }
    for (const proposal of proposals) {
      if (proposal === primary) continue;
      const kind = TOOL_SPEECH.has(proposal.role) ? 'dialogue' : 'background';
      const gain = Number(proposal.gain_db);
      const track = {id: identifier('stem'), name: (proposal.label || 'Audio result').slice(0, 80), kind, profile_id: null,
        muted: action !== 'mix', hidden: false, gain_db: Number.isFinite(gain) ? Math.max(-36, Math.min(12, gain)) : 0};
      const region = {id: identifier('clip'), track_id: track.id, artifact_id: proposal.artifact_id,
        source_start: proposal.source_start ?? 0, start: proposal.start, end: proposal.end, muted: false, lines: []};
      if (kind === 'dialogue') {
        if (previousDialogue) {
          region.lines.push({...previousDialogue, id: identifier('line'), track_id: track.id});
          track.profile_id = trackFor(previousDialogue.track_id)?.profile_id ?? null;
        } else addLine(region, track.id);
      }
      tracks.push(track);
      regions.push(region);
      choice ||= {kind: 'track', id: track.id};
    }
    if (tracks.length > 32 || regions.length > 900 || regions.reduce((count, item) => count + item.lines.length, 0) > 720) {
      throw new Error('This excerpt has reached its editing limit. Free up a stem or choose a smaller set of results.');
    }
    return {tracks, regions, choice};
  }

  async function applyAudioTools({proposals, selection: source, action}) {
    if (!documentState || !source || source.projectId !== project?.id || source.revision !== documentState.revision || changed || blocked()) {
      throw new Error('The timeline changed since this audio was prepared. Reopen Audio tools with the current selection.');
    }
    const sequence = token;
    const previous = snapshot();
    const {tracks, regions, choice} = arrangeAudioTools(proposals, source, action);
    busy = true;
    try {
      const result = await api(projectPath(source.projectId));
      if (sequence !== token) throw new Error('The excerpt changed before the results could be applied.');
      const assets = new Set(result.artifacts.filter(item => item.kind === 'audio' && item.stage === 'Timeline audio tools').map(item => item.id));
      if (proposals.some(item => !assets.has(item.artifact_id))) throw new Error('An audio result is missing. Run the audio tool again.');
      const saved = await api(endpoint(), {method: 'PUT', body: {revision: source.revision, reviewed: false,
        tracks, regions, masks: documentState.masks}});
      if (sequence !== token) return;
      stopPlayback();
      endComparison();
      resetMonitor();
      discardMix();
      past.push(previous);
      if (past.length > 24) past.shift();
      future.length = 0;
      selection = choice;
      documentState = saved;
      working.drop();
      lastEdit = snapshot();
      editField = undefined;
      onProject({...result, timeline_revision: saved.revision, timeline_workflow: saved.workflow});
      feedback(action === 'replace' ? 'Clip updated. Check the dialogue before rendering again.' : action === 'mix' ?
        'Selected stems are in the mix. The original range is muted and available for comparison. Review any dialogue before rendering.' :
        'Stems added muted. Listen to them, then unmute the ones you want in the mix.');
    } finally {
      if (sequence === token) {
        busy = false;
        draw();
      }
    }
  }

  function canAddClip(lineCount = 0) {
    return !blocked() && documentState.regions.length < 900 &&
      documentState.regions.reduce((count, region) => count + region.lines.length, 0) + lineCount <= 720;
  }

  function jump(time) {
    seek(time);
    const rail = rows.querySelector('[data-editor-ruler]');
    if (!rail) return;
    const scroll = $('scroll');
    const position = rail.offsetWidth * playhead / documentState.duration;
    const viewport = scroll.clientWidth - rail.offsetLeft;
    if (position < scroll.scrollLeft || position > scroll.scrollLeft + viewport) {
      scroll.scrollLeft = Math.max(0, position - viewport / 2);
    }
  }

  function jumpEdit(direction) {
    const edges = [...new Set(documentState.regions.filter(clip => !trackFor(clip.track_id)?.hidden)
      .flatMap(clip => [clip.start, clip.end]))].sort((a, b) => a - b);
    jump(direction < 0 ? (edges.findLast(at => at < playhead - .001) ?? 0) :
      (edges.find(at => at > playhead + .001) ?? documentState.duration));
  }

  function markedRange() {
    return rangeStart !== null && rangeEnd !== null && rangeEnd - rangeStart >= .001 ? {start: rangeStart, end: rangeEnd} : null;
  }

  function paintRange() {
    const range = markedRange();
    const point = rangeStart ?? rangeEnd;
    const duration = documentState?.duration || 1;
    rows.classList.toggle('has-range', point !== null);
    rows.style.setProperty('--timeline-range-start', `${100 * (point ?? 0) / duration}%`);
    rows.style.setProperty('--timeline-range-width', `${range ? 100 * (range.end - range.start) / duration : 0}%`);
    $('range-controls').hidden = point === null;
    $('range-status').textContent = range ? `Marked range ${marker(range.start, range.end)}` :
      rangeStart !== null ? `In ${timecode(rangeStart)}. Mark an out point after it.` :
      rangeEnd !== null ? `Out ${timecode(rangeEnd)}. Mark an in point before it.` : '';
    syncNotes();
  }

  function markRange(side, time = playhead) {
    const at = bounded(precise(time), documentState.duration);
    if (side === 'in') {
      rangeStart = at;
      if (rangeEnd !== null && rangeEnd <= at) rangeEnd = null;
    } else {
      rangeEnd = at;
      if (rangeStart !== null && rangeStart >= at) rangeStart = null;
    }
    paintRange();
  }

  function clearRange() {
    rangeStart = null;
    rangeEnd = null;
    paintRange();
  }

  function setRange(item) {
    rangeStart = item.start;
    rangeEnd = item.end;
    paintRange();
  }

  function insideClip(clip, at) {
    return Boolean(clip && at - clip.start >= .05 && clip.end - at >= .05);
  }

  function splitClip(clip, time) {
    const at = precise(time);
    if (!insideClip(clip, at) || !canAddClip(clip.lines.length)) return false;
    const [left, right] = splitRegion(clip, at);
    documentState.regions.splice(documentState.regions.indexOf(clip), 1, left, right);
    selection = {kind: 'clip', id: right.id};
    seek(at);
    markChanged();
    feedback(right.lines.length ? 'Clip split. Check the words on both sides of the cut before approving the script.' : 'Clip split.');
    return true;
  }

  function trimClip(clip, side, time) {
    const at = precise(time);
    if (!insideClip(clip, at)) return;
    if (side === 'start' && clip.artifact_id) clip.source_start = precise(clip.source_start + at - clip.start);
    clip[side] = at;
    seek(at);
    markChanged();
    feedback(clip.lines.length ? 'Clip trimmed. Check its dialogue before approving the script.' : 'Clip trimmed.');
  }

  function copyClip(clip) {
    clipboard = structuredClone(clip);
    feedback('Clip copied. Paste it at the playhead.');
  }

  function clipboardTrack(track = selectedTrack()) {
    const original = clipboard && trackFor(clipboard.track_id);
    if (!original || !track) return original;
    return (track.kind === 'background') === (original.kind === 'background') ? track : null;
  }

  function pasteClip(track = selectedTrack(), at = playhead) {
    const target = clipboardTrack(track);
    if (!target || !canAddClip(clipboard.lines.length)) return false;
    const length = durationOf(clipboard);
    const start = Math.min(precise(at), Math.max(0, documentState.duration - length));
    const pasted = {...structuredClone(clipboard), id: identifier('clip'), track_id: target.id,
      start, end: Math.min(documentState.duration, precise(start + length))};
    for (const line of pasted.lines) {
      line.id = identifier('line');
      if (line.track_id === clipboard.track_id || !trackFor(line.track_id)) line.track_id = target.id;
    }
    documentState.regions.push(pasted);
    selection = {kind: 'clip', id: pasted.id};
    seek(start);
    markChanged();
    feedback('Clip pasted.');
    return true;
  }

  function removeItem(item, collection) {
    documentState[collection] = documentState[collection].filter(other => other.id !== item.id);
    selection = {kind: 'track', id: item.track_id};
    markChanged();
  }

  function toggleMute(item) {
    item.muted = !item.muted;
    markChanged();
  }

  function updateShortcutTitles() {
    for (const id of ['play', 'save', 'undo', 'redo', 'zoom-in', 'zoom-out', 'zoom-fit', 'shortcuts', 'compare-original', 'compare-translated']) {
      const name = SHORTCUTS.find(command => command.id === id).label;
      const keys = keymap.label(id);
      $(id).title = keys ? `${name} (${keys})` : name;
    }
  }

  function refocusTimeline() {
    if (document.activeElement !== document.body || !inView || view !== 'edit') return;
    const value = selection && `${selection.kind}:${selection.id}`;
    const selected = value && rows.querySelector(`[data-timeline-selection="${CSS.escape(value)}"]`);
    (selected || $('scroll')).focus({preventScroll: true});
  }

  function clickEditorButton(id) {
    const button = $(id);
    if (button.disabled || button.hidden) return false;
    button.click();
    return true;
  }

  function runShortcut(id, event) {
    if (id === 'shortcuts') { keymap.open(); return true; }
    if (!documentState || contextMenu.isOpen()) return false;
    if (event.repeat && !REPEATABLE.has(id)) return true;
    if (['save', 'undo', 'redo'].includes(id)) {
      clickEditorButton(id);
      refocusTimeline();
      return true;
    }
    if (view !== 'edit') return false;
    if (id === 'play' && event.code === 'Space' && event.target instanceof Element &&
        event.target.closest('button:not([data-timeline-selection]), summary, a')) return false;
    if (['play', 'zoom-in', 'zoom-out', 'zoom-fit', 'compare-original', 'compare-translated'].includes(id)) {
      return clickEditorButton(id);
    }
    const focused = event.target instanceof Element && event.target.closest('[data-timeline-selection]');
    if (focused && ['split', 'copy', 'paste', 'delete'].includes(id)) {
      const [kind, itemId] = focused.dataset.timelineSelection.split(':');
      if (selection?.kind !== kind || selection?.id !== itemId) selectItem(kind, itemId);
    }
    const clip = selectedClip();
    const mask = selectedMask();
    if (id === 'split') {
      if (!clip || !splitClip(clip, playhead)) feedback('Select a clip and move the playhead inside it to split.');
      refocusTimeline();
      return true;
    }
    const commands = {
      stop: stopPlayback,
      forward: () => void play(),
      'step-back': () => { stopPlayback(); jump(playhead - .04); },
      'step-forward': () => { stopPlayback(); jump(playhead + .04); },
      'previous-edit': () => jumpEdit(-1),
      'next-edit': () => jumpEdit(1),
      start: () => jump(0),
      end: () => jump(documentState.duration),
      'mark-in': () => markRange('in'),
      'mark-out': () => markRange('out'),
      'clear-range': clearRange,
      copy: () => clip ? copyClip(clip) : false,
      paste: () => pasteClip(),
      delete: () => !blocked() && (clip || mask) ? removeItem(clip || mask, clip ? 'regions' : 'masks') : false,
    };
    const action = commands[id];
    if (!action || action() === false) return false;
    refocusTimeline();
    return true;
  }

  function menuAction(label, action, {command, disabled, checked, destructive} = {}) {
    return {label, disabled, checked, destructive, shortcut: command && keymap.label(command), action: () => {
      action();
      refocusTimeline();
    }};
  }

  function focusInspector(selector) {
    showSidecar('inspector');
    const field = $('inspector').querySelector(selector);
    if (field) {
      field.focus({preventScroll: true});
      field.scrollIntoView({block: 'nearest'});
    }
  }

  function canRemoveTrack(track) {
    return track.kind === 'dialogue' && !documentState.regions.some(region => region.track_id === track.id ||
      region.lines.some(line => line.track_id === track.id)) &&
      !documentState.masks.some(mask => [mask.track_id, mask.target_track_id].includes(track.id));
  }

  function removeTrack(track) {
    documentState.tracks = documentState.tracks.filter(item => item !== track);
    selection = null;
    markChanged();
  }

  function clipMenu(clip, at, pointer) {
    const locked = blocked();
    const cut = insideClip(clip, precise(at));
    const canMask = !locked && documentState.masks.length < 160;
    const track = trackFor(clip.track_id);
    return [
      menuAction('Listen to clip', () => clipPlay(clip), {disabled: !mediaAsset(clip.artifact_id)}),
      menuAction(pointer ? 'Split here' : 'Split at playhead', () => splitClip(clip, at),
        {command: 'split', disabled: !cut || !canAddClip(clip.lines.length)}),
      menuAction('Trim start to this point', () => trimClip(clip, 'start', at), {disabled: !cut || locked}),
      menuAction('Trim end to this point', () => trimClip(clip, 'end', at), {disabled: !cut || locked}),
      {separator: true},
      menuAction('Copy clip', () => copyClip(clip), {command: 'copy'}),
      menuAction('Paste clip here', () => pasteClip(track, at), {command: 'paste', disabled: !clipboardTrack(track) || !canAddClip(clipboard?.lines.length)}),
      menuAction('Move clip to another stem', () => focusInspector('[data-move-region]'), {disabled: locked ||
        !documentState.tracks.some(other => other.id !== track.id && other.kind !== 'background')}),
      menuAction('Remove clip', () => removeItem(clip, 'regions'), {command: 'delete', disabled: locked, destructive: true}),
      {separator: true},
      menuAction('Mute clip', () => toggleMute(clip), {checked: clip.muted, disabled: locked}),
      menuAction('Add range mask', () => addMask(track.id, markedRange() || clip), {disabled: !canMask}),
      ...(capabilities.timeline_audio_tools ? [menuAction('Audio tools', () => openAudioTools(clip, track),
        {disabled: locked || !clip.artifact_id})] : []),
      menuAction('Refine separation', () => {
        const details = $('inspector').querySelector('.timeline-refine');
        if (details) details.open = true;
        focusInspector('.timeline-refine summary');
      }, {disabled: locked || track.kind === 'background' || !clip.artifact_id}),
    ];
  }

  function trackMenu(track, at) {
    const locked = blocked();
    const visible = visibleTracks();
    const position = visible.indexOf(track);
    return [
      menuAction('Compare original and translated', () => setCompareTrack(track.id)),
      ...(capabilities.timeline_audio_tools ? [menuAction('Audio tools', () => openAudioTools(null, track),
        {disabled: locked || !documentState.regions.some(clip => clip.track_id === track.id && clip.artifact_id)})] : []),
      menuAction('Mute stem', () => toggleMute(track), {checked: track.muted, disabled: locked}),
      menuAction('Rename stem', () => focusInspector('input[type="text"]'), {disabled: locked}),
      menuAction('Move stem up', () => moveTrack(track, -1), {disabled: locked || position <= 0}),
      menuAction('Move stem down', () => moveTrack(track, 1), {disabled: locked || position < 0 || position >= visible.length - 1}),
      {separator: true},
      menuAction('Add dialogue at this point', () => addDialogueRegion(track, at), {disabled: track.kind !== 'dialogue' || !canAddClip(1)}),
      menuAction('Paste clip here', () => pasteClip(track, at), {command: 'paste', disabled: !clipboardTrack(track) || !canAddClip(clipboard?.lines.length)}),
      menuAction('Add range mask', () => addMask(track.id, markedRange(), at), {disabled: locked || documentState.masks.length >= 160}),
      menuAction('Remove empty stem', () => removeTrack(track), {disabled: locked || !canRemoveTrack(track), destructive: true}),
    ];
  }

  function rulerMenu(at) {
    return [
      menuAction('Move playhead here', () => jump(at)),
      menuAction('Mark in', () => markRange('in', at), {command: 'mark-in'}),
      menuAction('Mark out', () => markRange('out', at), {command: 'mark-out'}),
      menuAction('Clear marked range', clearRange, {command: 'clear-range', disabled: rangeStart === null && rangeEnd === null}),
      {separator: true},
      menuAction('Paste clip here', () => pasteClip(selectedTrack(), at), {command: 'paste', disabled: !clipboardTrack() || !canAddClip(clipboard?.lines.length)}),
      menuAction('New dialogue stem', addTrack, {disabled: $('add-stem').disabled}),
      ...(capabilities.timeline_audio_tools ? [menuAction('Audio tools for original audio', () => openAudioTools(null, null),
        {disabled: blocked() || !mediaAsset('original')})] : []),
      menuAction('Fit timeline', () => clickEditorButton('zoom-fit'), {command: 'zoom-fit', disabled: $('zoom-fit').disabled}),
      menuAction('Keyboard shortcuts', keymap.open, {command: 'shortcuts'}),
    ];
  }

  function openTimelineMenu(event, pointer) {
    if (!documentState || view !== 'edit' || document.querySelector('dialog[open]')) return;
    const target = event.target;
    const scroll = $('scroll');
    if (!(target instanceof Element) || !scroll.contains(target)) return;
    const point = target.closest('[data-editor-ruler], [data-stem-lane]');
    const at = pointer && point ? bounded((event.clientX - point.getBoundingClientRect().left) /
      point.offsetWidth * documentState.duration, documentState.duration) : playhead;
    const anchor = target.closest('button[data-timeline-selection]');
    const [kind, id] = (anchor?.dataset.timelineSelection || '').split(':');
    const clip = kind === 'clip' ? regionFor(id) : null;
    const mask = kind === 'mask' ? maskFor(id) : null;
    const track = trackFor(kind === 'track' ? id : target.closest('[data-editor-track]')?.dataset.editorTrack || point?.dataset.stemLane);
    let items;
    let label;
    if (clip) {
      selectItem('clip', clip.id);
      items = clipMenu(clip, at, pointer);
      label = 'Clip actions';
    } else if (mask) {
      selectItem('mask', mask.id);
      items = [menuAction('Edit effect', () => focusInspector('select'), {disabled: blocked()}), menuAction('Mark mask range', () => setRange(mask)),
        menuAction('Remove mask', () => removeItem(mask, 'masks'), {command: 'delete', disabled: blocked(), destructive: true})];
      label = 'Range mask actions';
    } else if (track) {
      selectItem('track', track.id);
      items = trackMenu(track, at);
      label = 'Stem actions';
    } else {
      items = rulerMenu(at);
      label = 'Timeline actions';
    }
    event.preventDefault();
    const trackButton = track && rows.querySelector(`[data-timeline-selection="track:${CSS.escape(track.id)}"]`);
    contextMenu.open({label, items, anchor: anchor || trackButton || scroll,
      ...(pointer ? {x: event.clientX, y: event.clientY} : {})});
  }

  function snapshot() {
    const {tracks, regions, masks, reviewed} = documentState;
    return {timeline: structuredClone({tracks, regions, masks, reviewed}), selection};
  }

  function discardMix() {
    if (mixPath && audio.getAttribute('src') === mixPath) {
      stopPlayback();
      resetMonitor();
    }
    mixPath = '';
  }

  function markChanged({audioEdit = true, reviewEdit = audioEdit, scriptEdit = true, redraw = true} = {}) {
    const anchor = redraw ? undefined : document.activeElement;
    if (lastEdit && (!anchor || anchor !== editField)) {
      past.push(lastEdit);
      if (past.length > 24) past.shift();
    }
    editField = anchor;
    future.length = 0;
    changed = true;
    if (compareTrack && (compareSide || compareLoading) || compareSide === 'translated' || compareLoading === 'translated') {
      resetComparisonMonitor();
    }
    if (reviewEdit) documentState.reviewed = false;
    if (audioEdit) discardMix();
    if (documentState.workflow) {
      if (scriptEdit) documentState.workflow.stage = 'draft';
      else if (documentState.workflow.stage === 'rendered') documentState.workflow.stage = 'approved';
    }
    lastEdit = snapshot();
    keepEdit();
    setPicture();
    if (redraw) draw();
    else drawActions();
  }

  function restoreHistory(from, to) {
    if (blocked() || !from.length) return;
    to.push(snapshot());
    const entry = from.pop();
    documentState = {...documentState, ...entry.timeline, workflow: null};
    selection = entry.selection;
    changed = true;
    if (compareTrack && (compareSide || compareLoading) || compareSide === 'translated' || compareLoading === 'translated') {
      resetComparisonMonitor();
    }
    editField = undefined;
    lastEdit = snapshot();
    keepEdit();
    discardMix();
    setPicture();
    showError('');
    draw();
  }

  function clipPlay(clip, lineId = null) {
    const path = mediaAsset(clip.artifact_id);
    if (!path) return;
    endComparison();
    drawComparison();
    stopPlayback();
    setMonitor(path, `Listening to ${trackName(trackFor(clip.track_id))} · ${marker(clip.start, clip.end)}`,
      (clip.source_start || 0) - clip.start, clip.end);
    seek(clip.start);
    setScriptAudition(lineId);
    void play();
  }

  function moveClip(clip, to, start) {
    const old = clip.track_id;
    const length = durationOf(clip);
    clip.track_id = to;
    clip.start = precise(bounded(start, documentState.duration - length));
    clip.end = precise(clip.start + length);
    if (trackFor(to)?.kind === 'dialogue') {
      for (const line of clip.lines) if (line.track_id === old) line.track_id = to;
    }
    markChanged();
  }

  function bindDrag(button, clip, lane) {
    let drag;
    button.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      selectItem('clip', clip.id);
      if (blocked()) return;
      drag = {id: event.pointerId, x: event.clientX, y: event.clientY, start: clip.start, target: clip.track_id, moved: false};
      button.setPointerCapture(event.pointerId);
    });
    button.addEventListener('pointermove', event => {
      if (!drag || event.pointerId !== drag.id) return;
      const dx = event.clientX - drag.x;
      if (!drag.moved && Math.abs(dx) + Math.abs(event.clientY - drag.y) < 5) return;
      drag.moved = true;
      const step = event.shiftKey ? .25 : .01;
      drag.start = bounded(Math.round((clip.start + dx / lane.offsetWidth * documentState.duration) / step) * step,
        documentState.duration - durationOf(clip));
      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-stem-lane]');
      if (target && target !== lane && trackFor(target.dataset.stemLane)?.kind === 'dialogue') drag.target = target.dataset.stemLane;
      else drag.target = clip.track_id;
      for (const item of rows.querySelectorAll('[data-stem-lane]')) item.classList.toggle('is-drop-target', item.dataset.stemLane === drag.target);
      button.style.transform = `translateX(${(drag.start - clip.start) / documentState.duration * lane.offsetWidth}px)`;
      button.classList.add('is-dragging');
    });
    const settle = event => {
      if (!drag || event.pointerId !== drag.id) return;
      const settled = drag;
      drag = null;
      for (const item of rows.querySelectorAll('.is-drop-target')) item.classList.remove('is-drop-target');
      button.style.transform = '';
      button.classList.remove('is-dragging');
      if (event.type === 'pointercancel' || !settled.moved) seek(clip.start);
      else moveClip(clip, settled.target, settled.start);
    };
    button.addEventListener('pointerup', settle);
    button.addEventListener('pointercancel', settle);
    button.addEventListener('click', event => { if (event.detail === 0 || blocked()) selectItem('clip', clip.id, clip.start); });
  }

  function drawClip(clip, lane) {
    const text = clip.lines.find(line => line.source_text)?.source_text || (clip.artifact_id ? 'Audio region' : 'Script region');
    const button = node('button', undefined, {type: 'button', class: 'timeline-clip', title: text,
      'aria-label': `${text}, ${marker(clip.start, clip.end)}`, 'data-timeline-selection': `clip:${clip.id}`,
      'aria-pressed': String(selection?.kind === 'clip' && selection.id === clip.id), 'data-muted': String(Boolean(clip.muted))});
    button.style.left = `${clip.start / documentState.duration * 100}%`;
    button.style.width = `${durationOf(clip) / documentState.duration * 100}%`;
    const canvas = node('canvas', undefined, {width: 360, height: 30, 'aria-hidden': 'true'});
    button.append(canvas, node('span', text));
    bindDrag(button, clip, lane);
    requestWave(canvas, clip);
    return button;
  }

  function drawAssignment(clip, line, track) {
    const words = line.target_text.trim() || line.source_text.trim() || 'Add dialogue';
    const button = control(words, () => selectItem('clip', clip.id, clip.start),
      {label: `Line assigned to ${track.name}: ${words}`});
    button.className = 'timeline-assignment';
    button.title = `${track.name} · ${words}`;
    button.dataset.timelineSelection = `clip:${clip.id}`;
    button.setAttribute('aria-pressed', String(selection?.kind === 'clip' && selection.id === clip.id));
    button.style.left = `${clip.start / documentState.duration * 100}%`;
    button.style.width = `${durationOf(clip) / documentState.duration * 100}%`;
    return button;
  }

  function timelineStep(duration) {
    const quantity = duration / (8 * zoom);
    return [0.25, .5, 1, 2, 5, 10, 15, 30, 60].find(step => step >= quantity) || 90;
  }

  function visibleTracks() { return documentState.tracks.filter(track => !track.hidden); }

  function drawRows() {
    canvases = [];
    const {duration, tracks, regions, masks} = documentState;
    const scroller = $('scroll');
    const {scrollLeft, scrollTop} = scroller;
    const active = document.activeElement;
    const focused = rows.contains(active) ? Object.entries(active.dataset).find(([key]) =>
      ['timelineSelection', 'compareTrack', 'muteTrack'].includes(key)) : null;
    const labelWidth = Number.parseFloat(getComputedStyle(panel).getPropertyValue('--timeline-label-width')) || 190;
    const width = Math.max(360, $('scroll').clientWidth - labelWidth - 2);
    rows.style.setProperty('--timeline-content-width', `${labelWidth + width * zoom}px`);
    const step = timelineStep(duration);
    rows.style.setProperty('--timeline-tick', `${step / duration * 100}%`);
    const ruler = node('div', undefined, {class: 'timeline-ruler'});
    const assignments = activeScript().filter(({clip, track}) => clip.track_id !== track.id);
    const grid = node('div', undefined, {class: 'timeline-lane', 'data-editor-ruler': ''});
    grid.append(node('span', undefined, {class: 'timeline-range', 'aria-hidden': 'true'}));
    for (let at = 0; at < duration; at += step) {
      const tick = node('span', timecode(at, step < 1 ? 2 : 0), {class: 'timeline-tick'});
      tick.style.left = `${at / duration * 100}%`;
      grid.append(tick);
    }
    grid.addEventListener('click', event => {
      seek((event.clientX - grid.getBoundingClientRect().left) / grid.offsetWidth * duration);
      $('scroll').focus({preventScroll: true});
    });
    ruler.append(node('div', 'Stems', {class: 'timeline-label'}), grid);
    const lanes = tracks.filter(track => !track.hidden).map(track => {
      const row = node('div', undefined, {class: 'timeline-row', 'data-kind': track.kind, 'data-muted': String(track.muted)});
      const label = node('div', undefined, {class: 'timeline-label', 'data-editor-track': track.id});
      const focus = control(trackName(track), () => selectItem('track', track.id), {label: `Edit stem ${trackName(track)}`});
      focus.classList.add('timeline-name');
      focus.setAttribute('aria-pressed', String(selection?.kind === 'track' && selection.id === track.id));
      focus.dataset.timelineSelection = `track:${track.id}`;
      const mute = control('M', () => toggleMute(track), {label: `Mute ${trackName(track)}`, mutating: true});
      mute.dataset.muteTrack = track.id;
      mute.setAttribute('aria-pressed', String(track.muted));
      const ab = control('A/B', () => setCompareTrack(track.id), {label: `Compare ${trackName(track)} audio`});
      ab.classList.add('timeline-track-compare');
      ab.title = 'Compare original and translated track audio';
      ab.dataset.compareTrack = track.id;
      ab.setAttribute('aria-pressed', String(compareTrack === track.id));
      label.append(focus, ab, mute);
      const lane = node('div', undefined, {class: 'timeline-lane', 'data-stem-lane': track.id, 'aria-label': trackName(track)});
      lane.append(node('span', undefined, {class: 'timeline-range', 'aria-hidden': 'true'}));
      lane.addEventListener('click', event => {
        if (event.target === lane) {
          selectItem('track', track.id, (event.clientX - lane.getBoundingClientRect().left) / lane.offsetWidth * duration);
          $('scroll').focus({preventScroll: true});
        }
      });
      for (const clip of regions.filter(clip => clip.track_id === track.id)) lane.append(drawClip(clip, lane));
      for (const item of assignments) {
        if (item.track.id === track.id) lane.append(drawAssignment(item.clip, item.line, track));
      }
      for (const mask of masks.filter(mask => mask.track_id === track.id)) {
        const name = MASK_ACTIONS.find(([action]) => action === mask.action)?.[1] || mask.action;
        const item = node('button', name, {type: 'button', class: 'timeline-mask',
          'data-timeline-selection': `mask:${mask.id}`, 'aria-label': `${name}, ${marker(mask.start, mask.end)}`,
          'aria-pressed': String(selection?.kind === 'mask' && selection.id === mask.id)});
        item.style.left = `${mask.start / duration * 100}%`;
        item.style.width = `${durationOf(mask) / duration * 100}%`;
        item.addEventListener('click', () => selectItem('mask', mask.id, mask.start));
        lane.append(item);
      }
      row.append(label, lane);
      return row;
    });
    rows.replaceChildren(ruler, ...lanes, node('div', undefined, {class: 'timeline-playline', 'aria-hidden': 'true'}));
    scroller.scrollLeft = scrollLeft;
    scroller.scrollTop = scrollTop;
    if (focused) {
      const [key, value] = focused;
      const button = [...rows.querySelectorAll('button')].find(item => item.dataset[key] === value);
      (button || scroller).focus({preventScroll: true});
    }
    paintPlayhead();
    paintRange();
  }

  function moveTrack(track, direction) {
    const visible = visibleTracks();
    const neighbor = visible[visible.indexOf(track) + direction];
    if (!neighbor) return;
    const tracks = documentState.tracks;
    const from = tracks.indexOf(track);
    const to = tracks.indexOf(neighbor);
    [tracks[from], tracks[to]] = [tracks[to], tracks[from]];
    markChanged({audioEdit: false, scriptEdit: false});
  }

  function addLine(clip, trackId) {
    clip.lines.push({id: identifier('line'), track_id: trackId, source_text: '', target_text: '', keep_original: false});
  }

  function addDialogueRegion(track, at = playhead) {
    if (!canAddClip(1)) return;
    const start = precise(Math.min(at, Math.max(0, documentState.duration - .1)));
    const region = {id: identifier('clip'), track_id: track.id, artifact_id: null, source_start: 0,
      start, end: precise(Math.min(documentState.duration, start + 2)), muted: false, lines: []};
    addLine(region, track.id);
    documentState.regions.push(region);
    selection = {kind: 'clip', id: region.id};
    markChanged();
  }

  function addTrack() {
    const track = {id: identifier('stem'), name: `Dialogue stem ${dialogueTracks().length + 1}`,
      kind: 'dialogue', profile_id: null, muted: false, hidden: false, gain_db: 0};
    documentState.tracks.push(track);
    selection = {kind: 'track', id: track.id};
    markChanged();
    $('inspector').querySelector('input')?.focus();
  }

  function addMask(trackId = selectedTrack()?.id || visibleTracks()[0]?.id, range = markedRange() || selectedClip(), at = playhead) {
    if (!trackId || blocked() || documentState.masks.length >= 160) return;
    const start = range?.start ?? precise(Math.min(at, Math.max(0, documentState.duration - .1)));
    const end = range?.end ?? precise(Math.min(documentState.duration, start + 1));
    const mask = {id: identifier('mask'), track_id: trackId, start, end, action: 'mute',
      target_track_id: null, gain_db: -6, frequency: 1000};
    documentState.masks.push(mask);
    selection = {kind: 'mask', id: mask.id};
    markChanged();
  }

  function numberField(label, item, key, min, max, step, edit = {}) {
    const input = node('input', undefined, {type: 'number', min, max, step});
    input.value = item[key] ?? '';
    input.dataset.timelineMutation = '';
    // Save valid numbers while typing. Rebuilding the inspector on every
    // keystroke would steal focus and split one change into several undo steps.
    function update(event) {
      const value = input.valueAsNumber;
      const invalidRange = key === 'start' && value >= item.end || key === 'end' && value <= item.start;
      if (Number.isFinite(value) && input.validity.valid && !invalidRange && item[key] !== value) {
        item[key] = value;
        showError('');
        markChanged({...edit, redraw: false});
      }
      if (event.type === 'change') {
        if (invalidRange) showError('Choose an end time after the start time.');
        draw();
      }
    }
    input.addEventListener('input', update);
    input.addEventListener('change', update);
    return field(label, input);
  }

  function clipTimes(item, sourceField = false) {
    const timing = node('div', undefined, {class: 'field-grid'});
    const max = precise(documentState.duration);
    timing.append(numberField('Timeline start (seconds)', item, 'start', 0, max, .001),
      numberField('Timeline end (seconds)', item, 'end', 0, max, .001));
    if (sourceField && item.artifact_id) timing.append(numberField('Source offset (seconds)', item, 'source_start', 0, 360, .001));
    return timing;
  }

  function trackInspector(track) {
    const view = $('inspector');
    const properties = node('div', undefined, {class: 'field-grid settings-grid'});
    properties.append(textField('Stem name', track.name, value => {
      if (!value.trim()) return;
      track.name = value;
      const row = rows.querySelector(`button[data-timeline-selection="track:${CSS.escape(track.id)}"]`);
      if (row) {
        row.textContent = value;
        row.setAttribute('aria-label', `Edit stem ${value}`);
      }
      markChanged({audioEdit: false, scriptEdit: false, redraw: false});
    }), numberField('Volume (dB)', track, 'gain_db', -36, 12, .1, {reviewEdit: false, scriptEdit: false}));
    if (track.kind === 'dialogue') {
      const choices = [['', 'Choose a saved voice'], ...voices.map(voice => [voice.id, voice.name])];
      if (track.profile_id && !voices.some(voice => voice.id === track.profile_id)) choices.push([track.profile_id, 'Saved voice unavailable']);
      const voice = optionField('My Voices profile', choices, track.profile_id, value => {
        track.profile_id = value || null;
        markChanged({audioEdit: false, scriptEdit: false});
      });
      voice.querySelector('select').dataset.voiceSelect = '';
      properties.append(voice);
    } else if (track.kind === 'unassigned') {
      properties.append(node('p', 'Select a region to assign its speakers or mute it.', {class: 'hint'}));
    }
    const up = control('Move stem up', () => moveTrack(track, -1), {mutating: true});
    const down = control('Move stem down', () => moveTrack(track, 1), {mutating: true});
    if (visibleTracks()[0] === track) up.dataset.timelineAlwaysDisabled = '';
    if (visibleTracks().at(-1) === track) down.dataset.timelineAlwaysDisabled = '';
    const actions = actionRow(up, down, control(track.muted ? 'Unmute stem' : 'Mute stem', () => toggleMute(track), {mutating: true}));
    if (track.kind === 'dialogue') {
      const add = control('Add dialogue region', () => addDialogueRegion(track), {mutating: true});
      if (!canAddClip(1) && !blocked()) add.dataset.timelineAlwaysDisabled = '';
      actions.append(add);
      const speaker = project.speakers?.find(person => person.id === track.id && person.can_save_voice === true);
      const sample = speaker && artifactById(speaker.sample_artifact);
      if (onSaveVoice && sample) {
        actions.append(control('Save speaker as a voice', () => {
          const sequence = token;
          onSaveVoice(speaker, sample, {assign: voice => assignSavedVoice(sequence, track.id, voice)});
        }, {mutating: true}));
      }
      if (canRemoveTrack(track)) actions.append(control('Remove empty stem', () => removeTrack(track), {mutating: true}));
    }
    view.append(node('h3', 'Stem settings'), properties, actions);
  }

  function lineInspector(clip, line, index) {
    const wrapper = node('fieldset', undefined, {class: 'timeline-line-field'});
    const options = [['', 'Choose a speaker stem'], ...dialogueTracks().map(track => [track.id, trackName(track)])];
    const track = lineTrack(clip, line);
    wrapper.append(node('legend', `Speaker line ${index + 1}`), optionField('Speaker stem', options,
      track?.kind === 'dialogue' ? track.id : '', value => {
        line.track_id = value || clip.track_id;
        markChanged();
      }), textField('Original words', line.source_text, value => { line.source_text = value; markChanged({redraw: false}); }, true),
      textField('Translated words', line.target_text, value => { line.target_text = value; markChanged({audioEdit: false, redraw: false}); }, true));
    wrapper.append(actionRow(control('Remove speaker line', () => {
      clip.lines = clip.lines.filter(item => item.id !== line.id);
      markChanged();
    }, {mutating: true})));
    return wrapper;
  }

  function addLineToClip(clip) {
    const own = trackFor(clip.track_id);
    const current = new Set(clip.lines.map(line => lineTrack(clip, line)?.id));
    const track = dialogueTracks().find(item => !current.has(item.id)) || own;
    addLine(clip, track.id);
    markChanged();
  }

  function clipInspector(clip) {
    const view = $('inspector');
    const track = trackFor(clip.track_id);
    view.append(node('h3', 'Region settings'), clipTimes(clip, true));
    const options = documentState.tracks.filter(item => item.kind !== 'background' || item.id === track.id).map(item => [item.id, trackName(item)]);
    const move = optionField('Move region to stem', options, clip.track_id, id => moveClip(clip, id, clip.start));
    move.querySelector('select').dataset.moveRegion = '';
    view.append(move);
    const actions = actionRow();
    if (clip.artifact_id) actions.append(control('Listen to region', () => clipPlay(clip)));
    actions.append(control(clip.muted ? 'Unmute region' : 'Mute region', () => toggleMute(clip), {mutating: true}),
      control('Remove region', () => removeItem(clip, 'regions'), {mutating: true}));
    if (track.kind !== 'background' && clip.artifact_id) {
      const speakers = node('input', undefined, {type: 'number', min: 1, max: 12, step: 1, placeholder: 'Auto'});
      const start = node('input', undefined, {type: 'number', min: 0, max: documentState.duration, step: .001});
      const end = start.cloneNode();
      start.value = precise(clip.start);
      end.value = precise(clip.end);
      start.dataset.timelineMutation = '';
      end.dataset.timelineMutation = '';
      start.dataset.scanStart = '';
      end.dataset.scanEnd = '';
      speakers.dataset.timelineMutation = '';
      const queue = control('Queue separation', () => void queueSeparation(clip, start, end, speakers), {mutating: true});
      if (ACTIVE.has(documentState.separation?.status)) queue.dataset.timelineAlwaysDisabled = '';
      const refine = node('details', undefined, {class: 'timeline-refine'});
      const previous = scans.get(clip.id);
      if (previous && previous.start === clip.start && previous.end === clip.end) {
        start.value = previous.from;
        end.value = previous.to;
        speakers.value = previous.count;
        refine.open = previous.open === true;
      }
      function rememberScan() {
        if (!refine.isConnected) return;
        scans.set(clip.id, {start: clip.start, end: clip.end, from: start.value, to: end.value,
          count: speakers.value, open: refine.open});
        rememberWorkspace();
      }
      refine.addEventListener('input', rememberScan);
      refine.addEventListener('toggle', rememberScan);
      const fields = node('div', undefined, {class: 'field-grid'});
      fields.append(field('Scan from (seconds)', start), field('Scan to (seconds)', end), field('Expected speakers', speakers));
      refine.append(node('summary', 'Refine separation'), fields, actionRow(queue));
      view.append(actions, refine);
    } else view.append(actions);
    if (track.kind === 'background') return;
    const label = track.kind === 'unassigned' ? 'Assign overlapping speech' : 'Speech in this region';
    const heading = node('h3', label);
    const hint = node('p', 'Add a line for each person who speaks at the same time. Each line will use its selected stem and voice.', {class: 'hint'});
    const more = control('Add speaker line', () => addLineToClip(clip), {mutating: true});
    if (!dialogueTracks().length || clip.lines.length >= 12) more.dataset.timelineAlwaysDisabled = '';
    const originals = node('input', undefined, {type: 'checkbox'});
    originals.checked = Boolean(clip.lines.length && clip.lines.every(line => line.keep_original));
    originals.dataset.timelineMutation = '';
    originals.addEventListener('change', () => {
      for (const line of clip.lines) line.keep_original = originals.checked;
      markChanged({audioEdit: false});
    });
    const keep = node('label', undefined, {class: 'confirm-check'});
    keep.append(originals, 'Keep the original speech in this region');
    view.append(heading, hint, ...clip.lines.map((line, index) => lineInspector(clip, line, index)),
      actionRow(more, ...(clip.lines.length && clip.artifact_id ? [keep] : [])));
  }

  function maskInspector(mask) {
    const view = $('inspector');
    const destinations = documentState.tracks.filter(track => track.id !== mask.track_id).map(track => [track.id, trackName(track)]);
    const actions = destinations.length ? MASK_ACTIONS : MASK_ACTIONS.filter(([action]) => action !== 'move');
    view.append(node('h3', 'Range mask'), node('p', trackName(trackFor(mask.track_id)), {class: 'hint'}), clipTimes(mask),
      optionField('Effect', actions, mask.action, value => {
        mask.action = value;
        mask.target_track_id = value === 'move' ? destinations[0]?.[0] : null;
        if (value === 'highpass' && mask.frequency === 1000) mask.frequency = 110;
        markChanged();
      }));
    if (mask.action === 'move') view.append(optionField('Destination stem', destinations, mask.target_track_id, value => {
      mask.target_track_id = value;
      markChanged();
    }));
    if (mask.action === 'gain') view.append(numberField('Volume change (dB)', mask, 'gain_db', -36, 12, .1));
    if (['lowpass', 'highpass'].includes(mask.action)) view.append(numberField('Cutoff frequency (Hz)', mask, 'frequency', 20, 20000, 1));
    view.append(actionRow(control('Remove mask', () => removeItem(mask, 'masks'), {mutating: true})));
  }

  function drawInspector() {
    const view = $('inspector');
    const key = selection ? `${selection.kind}:${selection.id}` : '';
    const top = view.dataset.selection === key ? view.scrollTop : 0;
    view.dataset.selection = key;
    view.replaceChildren();
    if (selection?.kind === 'clip' && regionFor(selection.id)) clipInspector(regionFor(selection.id));
    else if (selection?.kind === 'mask' && maskFor(selection.id)) maskInspector(maskFor(selection.id));
    else if (selection?.kind === 'track' && trackFor(selection.id)) trackInspector(trackFor(selection.id));
    else view.append(node('h3', 'Region and stem settings'), node('p',
      'Select a region to edit its timing or assign speakers. Drag it along the ruler or to another dialogue stem.', {class: 'hint'}));
    view.scrollTop = top;
  }

  function activeScript() {
    return [...documentState.regions].sort((a, b) => a.start - b.start).flatMap(clip => {
      if (clip.muted || trackFor(clip.track_id)?.muted || mutedByMask(clip)) return [];
      return clip.lines.map(line => ({clip, line, track: lineTrack(clip, line)}))
        .filter(item => item.track?.kind === 'dialogue' && !item.track.muted && !mutedByMask(clip, item.track.id));
    });
  }

  function updateScriptAudition(button, playing) {
    button.textContent = playing ? 'Stop' : 'Listen';
    button.setAttribute('aria-label', `${playing ? 'Stop listening to' : 'Listen to'} original script line ${button.dataset.auditionLine}`);
    button.closest('.timeline-script-row').toggleAttribute('data-auditioning', playing);
  }

  function setScriptAudition(lineId) {
    if (scriptAudition === lineId) return;
    for (const id of [scriptAudition, lineId]) {
      if (!id) continue;
      const button = $('script-rows').querySelector(`[data-script-line="${CSS.escape(id)}"] [data-audition-line]`);
      if (button) updateScriptAudition(button, id === lineId);
    }
    scriptAudition = lineId;
  }

  function drawScript() {
    const list = $('script-rows');
    const top = list.scrollTop;
    list.replaceChildren(...activeScript().map(({clip, line, track}, index) => {
      const block = node('article', undefined, {class: 'timeline-script-row', 'data-script-line': line.id});
      const context = node('div');
      const play = control('Listen', () => scriptAudition === line.id ? stopPlayback() : clipPlay(clip, line.id));
      play.dataset.auditionLine = String(index + 1);
      play.disabled = !mediaAsset(clip.artifact_id);
      const range = marker(clip.start, clip.end);
      const locate = node('button', range, {type: 'button', class: 'timeline-script-time',
        'aria-label': `Go to line ${index + 1} in the audio timeline, ${range}`});
      locate.addEventListener('click', () => jumpToCue(line.id));
      context.append(node('strong', trackName(track)), locate, play);
      const original = node('p', line.source_text || 'Original words unavailable');
      const label = line.keep_original ? 'Subtitle' : 'Translation';
      const input = textField(`${label} for line ${index + 1}`, line.target_text, value => {
        line.target_text = value;
        markChanged({audioEdit: false, redraw: false});
      }, true);
      if (line.keep_original) {
        input.append(node('small', 'Keeps original speech. Leave the subtitle empty to use the original words.'));
      }
      const styled = documentState.workflow?.styled_lines?.[line.id];
      if (styled?.model_text && styled.model_text !== line.target_text) {
        input.append(node('small', `Fish delivery · ${styled.model_text}`, {class: 'timeline-style-cue'}));
      }
      block.append(context, original, input);
      updateScriptAudition(play, scriptAudition === line.id);
      return block;
    }));
    list.scrollTop = top;
  }

  function showSidecar(name) {
    const job = documentState?.separation;
    sidecar = name === 'separation' && job ? 'separation' : 'inspector';
    const separating = sidecar === 'separation';
    $('inspector').hidden = separating;
    $('separation').hidden = !separating;
    $('separation-tab').hidden = !job;
    $('inspector-tab').setAttribute('aria-pressed', String(!separating));
    $('separation-tab').setAttribute('aria-pressed', String(separating));
    $('separation-tab').dataset.state = ACTIVE.has(job?.status) ? 'working' : job?.status || '';
  }

  function proposalRegion(proposal, trackId) {
    if (!trackId) return;
    const id = `import-${proposal.id}`;
    if (regionFor(id)) return;
    documentState.regions.push({id, track_id: trackId, artifact_id: proposal.artifact_id || null,
      source_start: proposal.source_start || 0, start: proposal.start, end: proposal.end, muted: false,
      lines: [{id: identifier('line'), track_id: trackId, source_text: proposal.text || '', target_text: '', keep_original: false}]});
    selection = {kind: 'clip', id};
    markChanged();
  }

  function drawSeparation() {
    const result = documentState.separation;
    showSidecar(sidecar);
    if (!result) return;
    $('separation-status').textContent = result.message || result.status;
    $('cancel-separation').hidden = !ACTIVE.has(result.status);
    $('separation-proposals').replaceChildren(...(result.proposals || []).map(proposal => {
      const item = node('div', undefined, {class: 'timeline-suggestion'});
      const text = node('div');
      text.append(node('strong', marker(proposal.start, proposal.end)),
        node('p', proposal.text || (proposal.artifact_id ? 'Separated audio' : 'Remaining shared speech')));
      const target = node('select', undefined, {'aria-label': 'Destination stem for separation suggestion'});
      target.add(new Option('Choose a speaker stem', ''));
      for (const track of dialogueTracks()) target.add(new Option(trackName(track), track.id));
      target.dataset.timelineMutation = '';
      const imported = Boolean(regionFor(`import-${proposal.id}`));
      const add = control(imported ? 'Added' : 'Add region', () => proposalRegion(proposal, target.value), {mutating: true});
      add.dataset.timelineAlwaysDisabled = '';
      target.addEventListener('change', () => {
        if (target.value && !imported) delete add.dataset.timelineAlwaysDisabled;
        else add.dataset.timelineAlwaysDisabled = '';
        drawActions();
      });
      item.append(text, target, add);
      return item;
    }));
  }

  function missingTranslations(script = activeScript()) {
    return script.filter(({line}) => !line.keep_original && !line.target_text.trim());
  }

  function firstMissingVoice(script = activeScript()) {
    return script.find(({track, line}) => !line.keep_original && !voices.some(voice => voice.id === track.profile_id));
  }

  function firstShortLine(script = activeScript()) {
    return script.find(({clip, line}) => !line.keep_original && durationOf(clip) + 1e-8 < .05);
  }

  function isApproved() {
    const workflow = documentState.workflow;
    return documentState.reviewed && workflow?.revision === documentState.revision && ['approved', 'rendered'].includes(workflow?.stage);
  }

  function fishAvailable() { return documentState.fish_ready ?? capabilities.timeline_fish_ready ?? capabilities.fish_ready; }

  function drawActions() {
    if (!documentState) return;
    drawComparison();
    const locked = blocked();
    const activeSeparation = ACTIVE.has(documentState.separation?.status);
    const unresolvedClips = unresolved();
    const reviewed = documentState.reviewed && !unresolvedClips.length;
    const script = activeScript();
    const missing = missingTranslations(script);
    const shortLine = firstShortLine(script);
    const missingVoice = firstMissingVoice(script);
    const hasSpeech = script.some(({line}) => !line.keep_original);
    const approved = isApproved();
    const needsFish = hasSpeech && fishAvailable() === false;
    const playableDub = Boolean(mixComparison().translated_url);
    const editorStatus = ACTIVE.has(project?.status) ? (project.stage || 'Working on this excerpt…') : changed ? (draftLabels[draftState] || 'Saving draft…') :
      approved ? 'Script approved' : reviewed ? 'Tracks reviewed' : 'Review and assign the audio';
    if ($('editor-status').textContent !== editorStatus) $('editor-status').textContent = editorStatus;
    $('editor-status').title = $('editor-status').textContent;
    $('review-summary').textContent = unresolvedClips.length ?
      `${unresolvedClips.length} ${unresolvedClips.length === 1 ? 'region needs' : 'regions need'} a speaker assignment or a mute or remove decision.` :
      reviewed ? 'The tracks are reviewed.' : 'Listen to the timeline and confirm the assignments before preparing the script.';
    $('save').disabled = locked || !changed;
    $('discard').hidden = !changed;
    $('discard').disabled = locked;
    $('confirm').disabled = locked || activeSeparation || unresolvedClips.length > 0;
    $('confirm').textContent = reviewed ? 'Open script' : 'Confirm tracks';
    $('next-unassigned').hidden = !unresolvedClips.length;
    $('add-stem').disabled = locked || documentState.tracks.length >= 32;
    $('add-mask').disabled = locked || !documentState.tracks.some(track => !track.hidden) || documentState.masks.length >= 160;
    $('audio-tools').hidden = !capabilities.timeline_audio_tools;
    $('audio-tools').disabled = locked || !(mediaAsset('original') || documentState.regions.some(region => region.artifact_id));
    $('preview-mix').disabled = locked || activeSeparation || !documentState.regions.some(region => region.artifact_id);
    $('undo').disabled = locked || !past.length;
    $('redo').disabled = locked || !future.length;
    $('cancel-separation').disabled = busy;
    $('zoom-out').disabled = zoom <= 1;
    $('zoom-in').disabled = zoom >= 8;
    $('zoom-fit').disabled = zoom === 1;
    const scriptStatus = !reviewed ? 'Confirm the tracks in the audio timeline before preparing the script.' :
      !script.length ? 'There are no assigned lines. You can approve and render the reviewed audio.' :
      missing.length ? `${missing.length} ${missing.length === 1 ? 'line needs' : 'lines need'} translated dialogue.` :
      shortLine ? 'Give each dubbed line at least 0.05 seconds in the audio timeline before approving.' :
      approved ? 'This script is approved for rendering.' : 'Review the words and approve the script when it is ready.';
    if ($('script-status').textContent !== scriptStatus) $('script-status').textContent = scriptStatus;
    const renderHint = !approved ? 'Approve the script to enable rendering.' :
      playableDub ? 'The finished dub is ready to review.' :
      needsFish ? 'Set up Fish Audio Drama 3 to generate the approved script.' :
      missingVoice ? `${trackName(missingVoice.track)} needs a My Voices profile to generate the dub.` :
      hasSpeech ? 'Generate speech for the approved lines on their assigned stems.' : 'Render the reviewed source tracks.';
    if ($('render-status').textContent !== renderHint) $('render-status').textContent = renderHint;
    $('review-tracks').hidden = reviewed && (!shortLine || Boolean(missing.length));
    $('review-tracks').disabled = locked;
    $('review-tracks').textContent = reviewed ? 'Go to short region' : 'Review speaker assignments';
    $('prepare-script').disabled = locked || activeSeparation || !reviewed || !script.length;
    $('find-translation').hidden = !missing.length;
    $('find-translation').disabled = locked;
    $('approve').disabled = locked || activeSeparation || !reviewed || missing.length > 0 || Boolean(shortLine) || approved;
    $('auto-accept').disabled = locked;
    $('render').disabled = locked || activeSeparation || !approved || Boolean(shortLine || missingVoice) || hasSpeech && fishAvailable() === false;
    $('render').textContent = approved && documentState.workflow.stage === 'rendered' ? 'Render another version' : 'Generate dub';
    $('assign-voice').hidden = !missingVoice;
    $('assign-voice').disabled = locked;
    $('setup-fish').hidden = !reviewed || !needsFish;
    $('open-voices').hidden = !reviewed || !missingVoice || Boolean(voices.length);
    $('check-voice-setup').hidden = !refreshVoices || ($('setup-fish').hidden && $('open-voices').hidden);
    $('check-voice-setup').disabled = locked;
    $('preview-dub').hidden = !playableDub;
    $('lipsync-option').hidden = !capabilities.auto_lipsync_available;
    $('manual-lipsync').hidden = !capabilities.lipsync_available || project?.status !== 'complete' || !currentDub();
    for (const element of panel.querySelectorAll('[data-timeline-mutation]')) {
      element.disabled = locked || element.dataset.timelineAlwaysDisabled !== undefined;
    }
  }

  function draw() {
    if (!documentState) return;
    document.body.classList.add('timeline-ready');
    $('loading').hidden = true;
    $('tabs').hidden = false;
    $('save').hidden = false;
    seekInput.max = String(documentState.duration);
    $('edit-tab').setAttribute('aria-pressed', String(view === 'edit'));
    $('script-tab').setAttribute('aria-pressed', String(view === 'script'));
    $('edit-view').hidden = view !== 'edit';
    $('script-view').hidden = view !== 'script';
    if (view === 'edit') {
      drawRows();
      drawInspector();
      drawSeparation();
    } else drawScript();
    drawActions();
  }

  function loading(failed = false) {
    document.body.classList.remove('timeline-ready');
    showAvailability(true);
    $('tabs').hidden = true;
    $('save').hidden = true;
    $('edit-view').hidden = true;
    $('script-view').hidden = true;
    $('loading').hidden = false;
    $('loading-message').textContent = failed ? 'Saved audio and project stages are still available.' : 'Loading the audio timeline…';
    $('retry-load').hidden = !failed;
  }

  function showView(next) {
    if (view === next) return;
    contextMenu.close({restoreFocus: false});
    const wasAuditioning = view === 'script' && auditionUntil !== null;
    stopPlayback();
    view = next;
    if (wasAuditioning) resetMonitor();
    draw();
  }

  async function save(reviewed = documentState.reviewed) {
    if (!changed && reviewed === documentState.reviewed) return;
    const {revision, tracks, regions, masks} = documentState;
    const sequence = token;
    const saved = await api(endpoint(), {method: 'PUT', body: {revision, reviewed, tracks, regions, masks}});
    if (sequence !== token) throw new Error('The project changed before the timeline finished saving.');
    documentState = saved;
    changed = false;
    working.drop();
    rememberWorkspace();
    lastEdit = snapshot();
    editField = undefined;
  }

  async function assignSavedVoice(sequence, trackId, voice) {
    const track = sequence === token && trackFor(trackId);
    if (!track || blocked() || track.kind !== 'dialogue' || !voice?.id) return false;
    let saved = false;
    await perform(async () => {
      if (!voices.some(profile => profile.id === voice.id)) voices = [...voices, voice];
      track.profile_id = voice.id;
      markChanged({audioEdit: false, scriptEdit: false, redraw: false});
      await save();
      if (token !== sequence) return;
      feedback(`Saved ${voice.name || 'the voice'} and assigned it to ${trackName(track)}.`);
      saved = true;
    });
    return saved;
  }

  async function perform(action) {
    if (busy || !project?.id || !documentState) return;
    const active = token;
    busy = true;
    showError('');
    drawActions();
    try {
      await action();
    } catch (error) {
      if (token === active) showError(error);
    } finally {
      if (token === active) {
        busy = false;
        draw();
      }
    }
  }

  function jumpToCue(cueId) {
    if (!cueId) return false;
    if (!documentState) {
      pendingCue = cueId;
      return !detected || inView;
    }
    const region = documentState.regions.find(item => item.id === cueId || item.lines.some(line => line.id === cueId));
    if (!region) return false;
    showView('edit');
    selectItem('clip', region.id, region.start);
    focusTimelineItem('clip', region.id);
    return true;
  }

  async function load({separationOnly = false, force = false} = {}) {
    const id = project?.id;
    if (!id) return;
    attempted = true;
    const sequence = token;
    loadSignal?.abort();
    const signal = new AbortController();
    loadSignal = signal;
    if (!documentState && project.source?.editor_workflow) {
      showError('');
      loading();
    }
    try {
      const fresh = await api(endpoint('', id), {signal: signal.signal});
      if (sequence !== token || signal.signal.aborted) return;
      if (!(fresh.duration > 0) || !Array.isArray(fresh.tracks) || !Array.isArray(fresh.regions)) throw new Error('The saved audio timeline is unreadable.');
      if (separationOnly && documentState) {
        documentState.separation = fresh.separation;
        if (view === 'edit') drawSeparation();
        drawActions();
        scheduleSeparationPoll();
        return;
      }
      let viewport;
      if (!documentState || force || !changed) {
        contextMenu.close();
        const initial = !documentState;
        if (fresh.revision !== documentState?.revision || resetRequested) {
          past.length = 0;
          future.length = 0;
        }
        documentState = fresh;
        changed = false;
        if (resetRequested) {
          working.drop();
          resetRequested = false;
          selection = null;
          discardMix();
        } else if (initial) {
          viewport = restoreEditor(fresh);
        }
        lastEdit = snapshot();
        editField = undefined;
      } else documentState.separation = fresh.separation;
      showAvailability(true);
      setPicture();
      draw();
      restorePosition(viewport);
      if (pendingCue) {
        const cueId = pendingCue;
        pendingCue = null;
        jumpToCue(cueId);
      }
      scheduleSeparationPoll();
    } catch (error) {
      if (sequence !== token || signal.signal.aborted) return;
      if (!documentState && project.source?.editor_workflow) {
        loading(true);
        showError(error);
      } else if (!documentState) showAvailability(false);
      else showError(error);
    } finally {
      if (loadSignal === signal) loadSignal = null;
    }
  }

  function scheduleSeparationPoll() {
    clearTimeout(separationPoll);
    if (ACTIVE.has(documentState?.separation?.status)) separationPoll = setTimeout(() => void load({separationOnly: true}), 1500);
  }

  function queueSeparation(clip, from, to, speakers) {
    void perform(async () => {
      if (!speakers.validity.valid) throw new Error('Choose an expected count from 1 to 12 or leave it empty.');
      const start = Number(from.value);
      const end = Number(to.value);
      if (!from.value || !to.value || !from.validity.valid || !to.validity.valid ||
          start < clip.start - .0005 || end > clip.end + .0005 || end - start < .3 - .0005) {
        throw new Error('Choose a range of at least 0.3 seconds within the selected region.');
      }
      const expected = speakers.value;
      await save();
      const sequence = token;
      const result = await api(endpoint('/separation'), {method: 'POST', body: {revision: documentState.revision,
        start: Math.max(start, clip.start), end: Math.min(end, clip.end), region_id: clip.id,
        ...(expected ? {expected_speakers: Number(expected)} : {})}});
      if (sequence !== token) return;
      documentState.separation = result;
      showSidecar('separation');
      scheduleSeparationPoll();
    });
  }

  function postWorkflow(action, extra = {}) {
    void perform(async () => {
      await save();
      const tokenAtStart = token;
      const row = await api(endpoint(`/${action}`), {method: 'POST', body: {revision: documentState.revision, ...extra}});
      if (token !== tokenAtStart) return;
      const value = row.project || row;
      projectJob = ACTIVE.has(value.status) ? action : null;
      onProject(value);
      if (!projectJob) await load({force: true});
    });
  }

  $('edit-tab').addEventListener('click', () => showView('edit'));
  $('script-tab').addEventListener('click', () => showView('script'));
  $('inspector-tab').addEventListener('click', () => showSidecar('inspector'));
  $('separation-tab').addEventListener('click', () => showSidecar('separation'));
  $('retry-load').addEventListener('click', () => void load());
  $('compare-original').addEventListener('click', () => void compare('original'));
  $('compare-translated').addEventListener('click', () => void compare('translated'));
  $('compare-mix').addEventListener('click', () => setCompareTrack(null));
  $('save').addEventListener('click', () => void perform(() => save()));
  $('discard').addEventListener('click', () => {
    if (!changed || blocked() || !confirm('Reset the local timeline and script to the last saved project version?')) return;
    void perform(async () => {
      resetRequested = true;
      try { await load({force: true}); } finally { resetRequested = false; }
    });
  });
  $('add-stem').addEventListener('click', addTrack);
  $('add-mask').addEventListener('click', () => addMask());
  $('audio-tools').addEventListener('click', () => {
    const clip = selectedClip();
    const track = selectedTrack();
    if (clip?.artifact_id) openAudioTools(clip, null);
    else if (track && documentState.regions.some(region => region.track_id === track.id && region.artifact_id)) openAudioTools(null, track);
    else openAudioTools(null, null);
  });
  $('clear-range').addEventListener('click', clearRange);
  $('shortcuts').addEventListener('click', keymap.open);
  $('scroll').addEventListener('contextmenu', event => openTimelineMenu(event, Boolean(event.clientX || event.clientY)));
  $('undo').addEventListener('click', () => restoreHistory(past, future));
  $('redo').addEventListener('click', () => restoreHistory(future, past));
  panel.addEventListener('keydown', event => {
    if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) {
      openTimelineMenu(event, false);
    } else keymap.handle(event, runShortcut);
  });
  updateShortcutTitles();
  $('zoom-out').addEventListener('click', () => { zoom = Math.max(1, zoom / 2); draw(); });
  $('zoom-in').addEventListener('click', () => { zoom = Math.min(8, zoom * 2); draw(); });
  $('zoom-fit').addEventListener('click', () => { zoom = 1; draw(); });
  $('next-unassigned').addEventListener('click', () => {
    const clips = unresolved();
    if (!clips.length) return;
    const index = clips.findIndex(clip => clip.id === selection?.id);
    const next = clips[(index + 1) % clips.length];
    selectItem('clip', next.id, next.start);
    focusTimelineItem('clip', next.id);
  });
  $('preview-mix').addEventListener('click', () => void perform(async () => {
    await save();
    const sequence = token;
    const result = await api(endpoint(`/preview?revision=${documentState.revision}`), {method: 'POST'});
    if (sequence !== token) return;
    const audioPath = mediaPath(result.url);
    if (!audioPath) throw new Error('The edited audio preview could not be opened.');
    mixPath = `${audioPath}?revision=${encodeURIComponent(result.revision ?? documentState.revision)}`;
    endComparison();
    stopPlayback();
    setMonitor(mixPath, 'Listening to the edited mix');
    void play();
  }));
  $('confirm').addEventListener('click', () => void perform(async () => {
    await save(true);
    showView('script');
    $('script-heading').focus();
  }));
  $('review-tracks').addEventListener('click', () => {
    const region = unresolved()[0] || (documentState.reviewed ? firstShortLine()?.clip : null);
    showView('edit');
    if (region) {
      selectItem('clip', region.id, region.start);
      focusTimelineItem('clip', region.id);
    } else $('confirm').focus();
  });
  $('cancel-separation').addEventListener('click', () => void perform(async () => {
    const sequence = token;
    const result = await api(endpoint('/separation'), {method: 'DELETE'});
    if (sequence !== token) return;
    if (result) documentState.separation = result;
    scheduleSeparationPoll();
  }));
  $('prepare-script').addEventListener('click', () => postWorkflow('script', {auto_accept: $('auto-accept').checked}));
  $('find-translation').addEventListener('click', () => {
    const missing = missingTranslations()[0];
    if (!missing) return;
    $('script-rows').querySelector(`[data-script-line="${CSS.escape(missing.line.id)}"] textarea`)?.focus();
  });
  $('assign-voice').addEventListener('click', () => {
    const missing = firstMissingVoice();
    if (!missing) return;
    showView('edit');
    selectItem('track', missing.track.id, missing.clip.start);
    focusInspector('[data-voice-select]');
  });
  $('check-voice-setup').addEventListener('click', async () => {
    const sequence = token;
    const returnFocus = document.activeElement === $('check-voice-setup');
    await perform(async () => {
      const [library, fresh] = await Promise.all([refreshVoices(), api(endpoint())]);
      if (token !== sequence) return;
      voices = library;
      if (typeof fresh.fish_ready === 'boolean') documentState.fish_ready = fresh.fish_ready;
    });
    if (!returnFocus || token !== sequence || view !== 'script' || document.activeElement !== document.body) return;
    const next = [$('check-voice-setup'), $('assign-voice'), $('render'), $('approve'), $('script-heading')]
      .find(element => !element.hidden && !element.disabled);
    next?.focus();
  });
  $('approve').addEventListener('click', () => postWorkflow('approve'));
  $('render').addEventListener('click', () => postWorkflow('render', {auto_lipsync: Boolean(capabilities.auto_lipsync_available && $('auto-lipsync').checked)}));
  $('preview-dub').addEventListener('click', () => {
    const render = currentDub();
    if (!render) return;
    showView('edit');
    const sync = project.latest_sync;
    const dubbed = pictures().find(([, asset]) => asset.id === `video-${render}`)?.[1];
    const lipSync = sync?.render === render ? pictures().find(([, asset]) => asset.id === sync.id)?.[1] : null;
    const picture = lipSync || dubbed;
    if (picture) {
      $('video-source').value = picture.id;
      setPicture();
    }
    setCompareTrack(null);
    resetComparisonMonitor();
    if (playhead >= documentState.duration - .05) seek(0);
    void compare('translated');
    $('play').focus();
  });
  $('manual-lipsync').addEventListener('click', () => { stopPlayback(); openLipSync(playhead); });

  const divider = $('divider');
  const editView = $('edit-view');
  const previewGrid = panel.querySelector('.timeline-editor-grid');
  let resizing;
  function resizePreview(height) {
    const total = editView.clientHeight;
    if (!total) return;
    const reserve = Number.parseFloat(getComputedStyle(editView).getPropertyValue('--timeline-reserve')) || 192;
    const maximum = Math.max(150, total - reserve);
    const size = Math.round(100 * Math.max(150, Math.min(maximum, height)) / total);
    divider.setAttribute('aria-valuemin', String(Math.round(150 / total * 100)));
    divider.setAttribute('aria-valuemax', String(Math.round(maximum / total * 100)));
    divider.setAttribute('aria-valuenow', String(size));
    editView.style.setProperty('--timeline-preview-size', `${size}%`);
  }
  divider.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    resizing = {id: event.pointerId, start: event.clientY, height: previewGrid.clientHeight};
    divider.setPointerCapture(event.pointerId);
  });
  divider.addEventListener('pointermove', event => {
    if (resizing?.id === event.pointerId) resizePreview(resizing.height + event.clientY - resizing.start);
  });
  for (const name of ['pointerup', 'lostpointercapture']) divider.addEventListener(name, () => { resizing = undefined; });
  divider.addEventListener('dblclick', () => resizePreview(editView.clientHeight * .48));
  divider.addEventListener('keydown', event => {
    const adjustments = {ArrowUp: previewGrid.clientHeight - 22, ArrowDown: previewGrid.clientHeight + 22,
      Home: 150, End: editView.clientHeight, Enter: editView.clientHeight * .48};
    if (!Object.hasOwn(adjustments, event.key)) return;
    event.preventDefault();
    resizePreview(adjustments[event.key]);
  });

  let lastRailWidth;
  const resize = new ResizeObserver(([entry]) => {
    const width = Math.round(entry.contentRect.width);
    if (width !== lastRailWidth && documentState && inView && view === 'edit') drawRows();
    lastRailWidth = width;
  });
  resize.observe($('scroll'));

  function clear() {
    working?.close();
    workspace?.close();
    working = workspace = undefined;
    scans.clear();
    draftState = '';
    resetRequested = false;
    $('auto-accept').checked = $('auto-lipsync').checked = false;
    $('discard').hidden = true;
    editView.style.removeProperty('--timeline-preview-size');
    $('divider').removeAttribute('aria-valuenow');
    $('video-source').replaceChildren();
    delete $('video-source').dataset.snapshot;
    $('scroll').scrollTop = $('scroll').scrollLeft = $('script-rows').scrollTop = 0;
    token += 1;
    document.body.classList.remove('timeline-ready');
    audioTools.close();
    contextMenu.close({restoreFocus: false});
    clearTimeout(separationPoll);
    loadSignal?.abort();
    loadSignal = undefined;
    endComparison();
    compareTrack = null;
    trackAudio = new Map();
    stopPlayback();
    for (const player of [audio, video]) {
      player.removeAttribute('src');
      player.load();
    }
    project = null;
    documentState = undefined;
    pendingCue = undefined;
    wavePool = undefined;
    canvases = [];
    selection = null;
    projectJob = null;
    playhead = 0;
    zoom = 1;
    clipboard = null;
    clearRange();
    feedback();
    view = 'edit';
    sidecar = 'inspector';
    mixPath = '';
    lastPreviewPath = null;
    monitorOffset = 0;
    auditionUntil = null;
    past.length = 0;
    future.length = 0;
    lastEdit = undefined;
    editField = undefined;
    changed = false;
    busy = false;
    attempted = false;
    showError('');
    showAvailability(false);
    detected = false;
  }

  function update(current, library, status = {}) {
    if (!current?.id) {
      if (project) clear();
      return;
    }
    if (project?.id !== current.id) {
      clear();
      project = current;
      working = checkpoint('timeline:' + current.id, {onState: state => {
        draftState = state;
        if (changed && documentState) $('editor-status').textContent = draftLabels[state] || '';
      }});
      workspace = checkpoint('editor:' + current.id, {privateCopy: false});
      wavePool = createWavePool();
    }
    const wasActive = ACTIVE.has(project.status);
    const nowActive = ACTIVE.has(current.status);
    const voicesChanged = library !== voices;
    if (project.latest_render !== current.latest_render && (compareSide || compareLoading)) resetComparisonMonitor();
    project = current;
    voices = library || [];
    capabilities = status;
    const ready = Boolean(current.prepared_at || current.cues?.length || current.artifacts?.some(item => item.id === 'levelled'));
    if (ready && !attempted) void load();
    else if (wasActive && !nowActive) {
      projectJob = null;
      void load({force: !changed});
    } else if (documentState) {
      setPicture();
      if (voicesChanged) draw();
      else drawActions();
    }
  }

  return {update, clear, isDirty: () => changed, jumpToCue, pause: () => { stopPlayback(); audioTools.pause(); }};
}
