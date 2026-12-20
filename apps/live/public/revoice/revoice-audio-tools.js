import {cancelMediaSwitch, prepareMedia} from './revoice-comparison.js';

import {checkpoint} from './revoice-drafts.js';
const ACTIVE = new Set(['queued', 'running']);
const MIX = 'stem-mix';
const MINIMUM_SECONDS = .3;
const PROFILES = [
  ['dialogue', 'General dialogue'], ['indoor', 'Indoor noise'], ['outdoor', 'Outdoor noise'],
  ['wind', 'Wind rumble'], ['traffic', 'Traffic rumble'],
];
const TOOLS = {
  restore: {label: 'Restore dialogue', action: 'Process dialogue',
    detail: 'Reduce rumble, noise and level differences in recorded speech.'},
  split: {label: 'Voice and backing', action: 'Split soundtrack',
    detail: 'Extract one voice stem and one backing stem. The backing keeps music and other sounds together.'},
  scene: {label: 'Dialogue, music and effects', action: 'Separate dialogue, music and effects',
    detail: 'Make three time-aligned stems for dialogue, music and sound effects. Check quiet speech for bleed.'},
  speakers: {label: 'Overlapping speakers', action: 'Separate overlapping speakers',
    detail: 'Extract up to two voices from overlapping speech. Use a short section with the same two people, then audition each result.'},
  music: {label: 'Music stems', action: 'Separate music stems',
    detail: 'Make time-aligned vocal, drums, bass and other-instrument stems from one music mix.'},
  drums: {label: 'Drum kit', action: 'Separate drum kit',
    detail: 'Split drums into kit parts. A full music mix is first processed to isolate the drums.'},
};

function element(tag, text, attributes = {}) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

function button(text, action, primary = false) {
  const node = element('button', text, {type: 'button', class: `button${primary ? ' primary' : ''}`});
  node.addEventListener('click', action);
  return node;
}

function group(...children) {
  const node = element('div', null, {class: 'revoice-audio-actions'});
  node.append(...children);
  return node;
}

function field(name, control) {
  const label = element('label', name);
  control.setAttribute('aria-label', name);
  label.append(control);
  return label;
}

function select(options, value) {
  const node = element('select');
  for (const [key, label] of options) node.add(new Option(label, key));
  node.value = value;
  return node;
}

function formatTime(time) {
  const ticks = Math.round(time * 100);
  return `${Math.floor(ticks / 6000)}:${((ticks % 6000) / 100).toFixed(2).padStart(5, '0')}`;
}

function safeMedia(path, base) {
  if (!path) return '';
  try {
    const url = new URL(path, location.origin);
    const project = base.replace(/\/timeline$/, '');
    if (url.origin !== location.origin || !url.pathname.startsWith(`${project}/`)) return '';
    const tail = url.pathname.slice(project.length);
    if (!/^\/artifacts\/[\w.-]+$/.test(tail)) return '';
    return url.pathname + url.search;
  } catch {
    return '';
  }
}

function sameSelection(job, selection) {
  return job && selection && job.kind !== 'install' && job.revision === selection.revision &&
    (job.region_id || null) === (selection.regionId || null) &&
    (job.track_id || null) === (selection.trackId || null) &&
    Math.abs(job.start - selection.start) <= .001 && Math.abs(job.end - selection.end) <= .001;
}

function filename(label) {
  return `${label.replace(/[<>:"/\\|?*]/g, '-').slice(0, 90).trim() || 'Audio result'}.wav`;
}

function download(label, path) {
  return element('a', 'WAV', {class: 'button', href: path, download: filename(label),
    'aria-label': `Download ${label}`});
}

function createPreviewMixer(player, onError) {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  let audioContext;
  let gain;
  let active;
  let linked = [];

  function gainFor(id) {
    if (!active?.chosen.has(id) || active.muted.has(id)) return 0;
    return 10 ** ((active.levels.get(id) || 0) / 20);
  }

  function update() {
    if (gain) {
      const volume = active ? gainFor(active.clockId) : 1;
      gain.gain.setTargetAtTime(volume, audioContext.currentTime, .012);
    }
    for (const {stem, audio} of linked) {
      audio.volume = player.volume * gainFor(stem.id);
      audio.muted = player.muted;
    }
  }

  function pause() {
    for (const {audio} of linked) audio.pause();
  }

  function play() {
    if (audioContext?.state === 'suspended') void audioContext.resume().catch(() => {});
    for (const {audio} of linked) {
      if (!audio.paused) continue;
      const current = active;
      audio.play().catch(error => {
        if (active === current && !player.paused && error.name !== 'AbortError') {
          player.pause();
          onError('The stem mix could not play. Try Play again or listen to a single stem.');
        }
      });
    }
  }

  function sync(force = false) {
    if (player.seeking) return;
    for (const {audio} of linked) {
      const time = Math.min(player.currentTime, audio.duration);
      if (Number.isFinite(time) && (force || Math.abs(audio.currentTime - time) > .12)) {
        audio.currentTime = time;
      }
    }
  }

  function clear() {
    pause();
    for (const {audio} of linked) {
      cancelMediaSwitch(audio);
      audio.removeAttribute('src');
      audio.load();
    }
    active = undefined;
    linked = [];
    update();
  }

  async function load(stems, mix, offset) {
    if (!gain) {
      audioContext = new AudioContextClass();
      gain = audioContext.createGain();
      audioContext.createMediaElementSource(player).connect(gain);
      gain.connect(audioContext.destination);
    }
    active = {...mix, clockId: stems[0].id};
    linked = stems.slice(1).map(stem => ({stem, audio: new Audio()}));
    update();
    const loaded = await Promise.all(linked.map(({stem, audio}) => prepareMedia(audio, stem.path, offset)));
    return loaded.every(Boolean);
  }

  player.addEventListener('volumechange', update);
  player.addEventListener('seeking', pause);
  player.addEventListener('waiting', pause);
  player.addEventListener('playing', () => { sync(true); play(); });
  player.addEventListener('seeked', () => {
    sync(true);
    if (!player.paused) play();
  });
  player.addEventListener('timeupdate', () => { if (!player.paused) sync(); });
  player.addEventListener('pause', pause);
  player.addEventListener('ended', pause);
  return {supported: Boolean(AudioContextClass), load, clear, update, pause};
}

export function createAudioTools({api, timelineUrl = id => `/api/revoice/projects/${encodeURIComponent(id)}/timeline`,
  onApply = () => {}, onRefine = () => {}, pauseOtherPlayback = () => {}}) {
  const dialog = element('dialog', null, {class: 'revoice-audio-tools', 'aria-labelledby': 'revoice-audio-tools-title'});
  const heading = element('h2', 'Audio tools', {id: 'revoice-audio-tools-title', tabindex: '-1'});
  const selectionLabel = element('p', null, {class: 'hint'});
  const title = element('div');
  title.append(heading, selectionLabel);
  const closeButton = button('Close', close);
  closeButton.setAttribute('aria-label', 'Close audio tools');
  const header = element('header', null, {class: 'revoice-audio-heading'});
  header.append(title, closeButton);

  const navigation = group();
  navigation.classList.add('revoice-audio-tabs');
  navigation.setAttribute('role', 'group');
  navigation.setAttribute('aria-label', 'Audio tool workflow');
  const localTab = button('Processing', () => show('local'));
  const reviewTab = button('Review results', () => show('review'));
  navigation.append(localTab, reviewTab);
  const message = element('p', null, {class: 'notice error', role: 'alert', hidden: ''});
  const content = element('div', null, {class: 'revoice-audio-content'});
  const nativeStatus = element('div', null, {class: 'revoice-audio-job', hidden: ''});
  const nativeJobHeading = element('div', null, {class: 'revoice-audio-job-heading'});
  const nativeJobTitle = element('strong');
  const nativeJobInfo = element('p', null, {class: 'hint', role: 'status'});
  const nativeJobHint = element('p', 'You can close this dialog and reopen Audio tools on the same selection.', {class: 'hint'});
  const nativeProgress = element('progress', null, {max: '100'});
  const nativePercent = element('span', null, {class: 'revoice-audio-job-percent'});
  const stopButton = button('Stop processing', () => void perform(async current => {
    const response = await api(`${base}/audio-tools`, {method: 'DELETE'});
    if (current()) {
      stopping = Boolean(response.stopping);
      updateNativeStatus();
      await refresh();
    }
  }));
  nativeJobHeading.append(nativeJobTitle, nativePercent, stopButton);
  nativeStatus.append(nativeJobHeading, nativeJobInfo, nativeProgress, nativeJobHint);
  const player = element('audio', null, {controls: '', preload: 'metadata', 'aria-label': 'Audio tools preview'});
  player.addEventListener('play', pauseOtherPlayback);
  const mixer = createPreviewMixer(player, fail);
  dialog.append(header, navigation, message, nativeStatus, content);
  document.body.append(dialog);

  let context;
  let base = '';
  let tab = 'local';
  let mode = 'restore';
  let opening = 0;
  let poll;
  let loading;
  let nativeJob;
  let stopping = false;
  let busy = false;
  let capabilities;
  let models;
  let capabilitiesMessage = '';
  let result;
  let audioSwitch = 0;
  let restoreOptions;
  let restoreExpanded;
  let opener;
  let prefs, mixDraft;
  function rememberTools() {
    if (!dialog.open) return;
    prefs?.write(() => ({mode, restoreOptions, restoreExpanded}), 220);
    const review = result;
    if (review) mixDraft?.write(() => ({job: review.job.id, muted: [...review.muted], chosen: [...review.chosen],
      levels: [...review.levels], output: review.output}), 220);
  }
  for (const type of ['input','change','click']) dialog.addEventListener(type, rememberTools);

  function fail(error) {
    message.textContent = typeof error === 'string' ? error : error?.message || '';
    message.hidden = !message.textContent;
  }

  function pause() {
    player.pause();
    mixer.pause();
  }

  function resetPlayer() {
    audioSwitch += 1;
    pause();
    mixer.clear();
    cancelMediaSwitch(player);
    player.removeAttribute('src');
    player.load();
  }

  function close() {
    if (dialog.open) dialog.close();
  }

  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    prefs?.close();
    mixDraft?.close();
    opening += 1;
    clearTimeout(poll);
    loading?.abort();
    resetPlayer();
    if (opener?.isConnected) opener.focus();
  });

  function payload() {
    const {revision, start, end, regionId, trackId} = context;
    const range = {revision, start, end};
    if (regionId) range.region_id = regionId;
    else if (trackId) range.track_id = trackId;
    return range;
  }

  async function perform(run) {
    if (busy) return;
    const ticket = opening;
    const focusKey = document.activeElement?.dataset.audioFocus;
    const current = () => dialog.open && opening === ticket;
    busy = true;
    fail('');
    lockControls();
    try {
      await run(current);
    } catch (error) {
      if (current()) fail(error);
    } finally {
      if (current()) {
        busy = false;
        lockControls();
        if (focusKey && !dialog.contains(document.activeElement)) {
          if (!stopButton.hidden && !stopButton.disabled) stopButton.focus();
          else focusControl(focusKey);
        }
      }
    }
  }

  function lockControls() {
    for (const control of dialog.querySelectorAll('[data-audio-action]')) {
      control.disabled = busy || control.dataset.audioAction === 'disabled';
    }
    localTab.disabled = reviewTab.disabled = busy;
  }

  function focusControl(key) {
    const control = content.querySelector(`[data-audio-focus="${key}"]`);
    (control && !control.disabled ? control : content.querySelector('select'))?.focus();
  }

  function action(text, run, {primary = false, disabled = false} = {}) {
    const control = button(text, () => void perform(run), primary);
    control.dataset.audioAction = disabled ? 'disabled' : '';
    control.disabled = busy || disabled;
    return control;
  }

  function launch(next) {
    if (tab === next) return;
    tab = next;
    fail('');
    resetPlayer();
    render();
    (next === 'review' ? content.querySelector('h3') : content.querySelector('select'))?.focus();
  }

  function show(next) {
    if (!busy) launch(next);
  }

  function refreshTabs() {
    navigation.hidden = !result;
    localTab.setAttribute('aria-pressed', String(tab === 'local'));
    reviewTab.setAttribute('aria-pressed', String(tab === 'review'));
  }

  function updateNativeStatus() {
    const job = nativeJob;
    const active = ACTIVE.has(job?.status);
    const installing = job?.kind === 'install';
    const matching = installing ? job.mode === mode : sameSelection(job, context);
    const showFinished = job && matching && tab === 'local' &&
      (job.status !== 'complete' || installing);
    nativeStatus.hidden = !active && !showFinished;
    if (nativeStatus.hidden) return;
    const tool = TOOLS[job.mode]?.label || 'Audio tools';
    const label = job.status === 'cancelled' ? 'Stopped' : job.status === 'failed' ? 'Could not finish' :
      installing ? job.status === 'complete' ? 'Model ready' : 'Preparing model' : job.stage || 'Processing audio';
    const title = `${tool} · ${label}`;
    if (nativeJobTitle.textContent !== title) nativeJobTitle.textContent = title;
    if (nativeJobInfo.textContent !== (job.message || '')) nativeJobInfo.textContent = job.message || '';
    const stopLabel = stopping ? 'Stopping…' : installing ? 'Cancel download' : 'Stop processing';
    if (stopButton.textContent !== stopLabel) stopButton.textContent = stopLabel;
    stopButton.hidden = !active;
    stopButton.dataset.audioAction = stopping ? 'disabled' : '';
    stopButton.disabled = busy || stopping;
    nativeProgress.hidden = !active;
    nativeJobHint.hidden = !active;
    nativeProgress.setAttribute('aria-label', installing ? 'Model setup progress' : 'Audio processing progress');
    const amount = active && Number.isFinite(job.progress) ? Math.round(job.progress) : null;
    nativePercent.hidden = amount === null;
    if (amount === null) nativeProgress.removeAttribute('value');
    else {
      nativePercent.textContent = `${amount}%`;
      nativeProgress.value = amount;
    }
  }

  function present(job) {
    if (!job.proposals?.length || result?.job.id === job.id) return;
    const proposals = job.proposals.flatMap(proposal => {
      const path = safeMedia(proposal.url, base);
      return path ? [{...proposal, path}] : [];
    });
    if (!proposals.length) {
      fail('The result audio could not be located. Process the selection again.');
      return;
    }
    const output = mixer.supported && proposals.length > 1 ? MIX : proposals[0].id;
    resetPlayer();
    result = {job, original: safeMedia(job.original_url, base), proposals, chosen: new Set(proposals.map(proposal => proposal.id)),
      muted: new Set(), levels: new Map(), output};
    const saved = mixDraft?.read();
    if (saved && job.id && saved.job === job.id) {
      const ids = new Set(result.chosen);
      if (Array.isArray(saved.chosen)) result.chosen = new Set(saved.chosen.filter(id => ids.has(id)));
      if (Array.isArray(saved.muted)) result.muted = new Set(saved.muted.filter(id => ids.has(id)));
      if (ids.has(saved.output)) result.output = saved.output;
      for (const pair of Array.isArray(saved.levels) ? saved.levels : []) {
        if (Array.isArray(pair) && ids.has(pair[0]) && Number.isFinite(pair[1]))
          result.levels.set(pair[0], Math.max(-36, Math.min(0, pair[1])));
      }
    }
  }

  function resumeSavedTool(job) {
    if (!TOOLS[job?.mode] || (!sameSelection(job, context) && !(job.kind === 'install' && ACTIVE.has(job.status)))) return;
    mode = job.mode;
    if (mode === 'restore') {
      for (const [option, value] of Object.entries(restoreOptions)) {
        if (typeof job[option] === typeof value) restoreOptions[option] = job[option];
      }
    }
  }

  async function refresh({first = false} = {}) {
    clearTimeout(poll);
    const ticket = opening;
    const previous = nativeJob;
    const readiness = JSON.stringify([capabilities, models?.[mode], capabilitiesMessage]);
    try {
      const data = await api(`${base}/audio-tools`, {signal: loading?.signal});
      if (!dialog.open || ticket !== opening) return;
      const stopFocused = document.activeElement === stopButton;
      capabilities = data.capabilities;
      models = data.models;
      capabilitiesMessage = '';
      nativeJob = data.job;
      if (first && !previous && (!prefs?.read() || ACTIVE.has(nativeJob?.status))) resumeSavedTool(nativeJob);
      if (!ACTIVE.has(nativeJob?.status)) stopping = false;
      if (sameSelection(nativeJob, context) && nativeJob.status === 'complete' && result?.job.id !== nativeJob.id) {
        const previousResult = result;
        present(nativeJob);
        if (result !== previousResult && (first || tab === 'review' || nativeJob.mode === mode && ACTIVE.has(previous?.status))) {
          if (tab === 'review') {
            render();
            content.querySelector('h3')?.focus();
          } else launch('review');
          return;
        }
      }
      if (first || tab === 'local' && (ACTIVE.has(previous?.status) !== ACTIVE.has(nativeJob?.status) ||
          readiness !== JSON.stringify([capabilities, models?.[mode], capabilitiesMessage]))) render();
      else {
        refreshTabs();
        updateNativeStatus();
      }
      if (stopFocused && stopButton.hidden && tab === 'local') focusControl('primary');
    } catch (error) {
      if (!dialog.open || ticket !== opening || error.name === 'AbortError') return;
      capabilitiesMessage = error.message;
      if (tab === 'local') render();
    }
    if (dialog.open && ticket === opening && ACTIVE.has(nativeJob?.status)) poll = setTimeout(() => void refresh(), 900);
  }

  async function start(install, current) {
    const extra = mode === 'restore' ? {...restoreOptions, dereverb: restoreOptions.dereverb && Boolean(capabilities?.dereverb),
      detail: restoreOptions.detail && Boolean(capabilities?.detail)} : {};
    const body = install ? {mode} : {...payload(), mode, ...extra};
    const job = await api(`${base}/audio-tools${install ? '/install' : ''}`, {method: 'POST', body});
    if (!current()) return;
    nativeJob = job;
    if (ACTIVE.has(job?.status)) poll = setTimeout(() => void refresh(), 450);
    else if (!install && job?.status === 'complete') {
      present(job);
      if (result) launch('review');
    } else if (install && job?.status === 'complete') {
      await refresh({first: true});
    }
    if (tab === 'local') render();
  }

  function restoreControls(onChange) {
    const controls = element('div', null, {class: 'revoice-audio-restore'});
    const fields = element('div', null, {class: 'revoice-audio-fields'});
    const profile = select(PROFILES, restoreOptions.profile);
    profile.dataset.audioFocus = 'profile';
    profile.addEventListener('change', () => { restoreOptions.profile = profile.value; });
    fields.append(field('Recording problem', profile));
    const strength = element('input', null, {type: 'range', min: '0', max: '100',
      value: String(restoreOptions.strength), 'aria-label': 'Strength'});
    const value = element('output', `${restoreOptions.strength}%`);
    strength.dataset.audioFocus = 'strength';
    strength.setAttribute('aria-valuetext', value.textContent);
    strength.addEventListener('input', () => {
      restoreOptions.strength = Number(strength.value);
      value.textContent = `${restoreOptions.strength}%`;
      strength.setAttribute('aria-valuetext', value.textContent);
      onChange();
    });
    const range = element('div', null, {class: 'revoice-audio-strength'});
    range.append(strength, value);
    const strengthField = element('label', 'Strength');
    strengthField.append(range);
    fields.append(strengthField);
    const processing = element('details', null, {class: 'revoice-audio-options'});
    processing.open = restoreExpanded;
    processing.addEventListener('toggle', () => { if (processing.isConnected) restoreExpanded = processing.open; });
    processing.append(element('summary', 'Restoration controls', {'data-audio-focus': 'restoration-controls'}));
    const optionsGrid = element('div', null, {class: 'revoice-audio-checks'});
    for (const [key, label, supported] of [
      ['low_cut', 'Cut low rumble', true], ['denoise', 'Reduce noise', true],
      ['dereverb', 'Reduce room echo', capabilities?.dereverb], ['detail', 'Restore vocal detail', capabilities?.detail],
      ['level', 'Even out volume', true],
    ]) {
      const check = element('input', null, {type: 'checkbox'});
      check.dataset.audioFocus = key;
      check.checked = Boolean(supported && restoreOptions[key]);
      check.disabled = !supported;
      check.addEventListener('change', () => {
        restoreOptions[key] = check.checked;
        onChange();
      });
      const line = element('label', null, {class: 'revoice-audio-check'});
      line.append(check, document.createTextNode(label));
      if (!supported) line.append(element('small', 'Optional model required'));
      optionsGrid.append(line);
    }
    processing.append(optionsGrid);
    controls.append(fields, processing);
    return controls;
  }

  function localControls() {
    const panel = element('div', null, {class: 'revoice-audio-local'});
    const picker = element('select');
    for (const [name, keys] of [['Speech and scenes', ['restore', 'split', 'scene', 'speakers']],
      ['Music', ['music', 'drums']]]) {
      const group = element('optgroup', null, {label: name});
      for (const key of keys) group.append(new Option(TOOLS[key].label, key));
      picker.append(group);
    }
    picker.value = mode;
    picker.dataset.audioAction = '';
    picker.dataset.audioFocus = 'tool';
    picker.addEventListener('change', () => {
      mode = picker.value;
      fail('');
      render();
      content.querySelector('select')?.focus();
    });
    const tool = TOOLS[mode];
    panel.append(field('Audio tool', picker), element('p', tool.detail, {class: 'hint'}));

    if (mode === 'speakers' && context.regionId && context.canRefine !== false) {
      const turns = element('details', null, {class: 'revoice-audio-options'});
      turns.append(element('summary', 'Find speaker turns'),
        element('p', 'Identify when each person speaks and move those turns to different tracks.', {class: 'hint'}),
        button('Open speaker-turn review', () => {
          const selection = context;
          close();
          onRefine(selection);
        }));
      panel.append(turns);
    }

    if ((!capabilities && !models) || capabilitiesMessage) {
      panel.append(element('p', capabilitiesMessage || 'Checking which tools are ready…', {class: 'hint', role: 'status'}));
      if (capabilitiesMessage) {
        const retry = button('Check again', () => void refresh({first: true}));
        retry.dataset.audioFocus = 'primary';
        panel.append(group(retry));
      }
      return panel;
    }

    const model = models?.[mode];
    const originalExcerpt = !context.regionId && !context.trackId;
    const preparedExcerpt = mode === 'split' && originalExcerpt && model?.prepared_excerpt;
    const mediaReady = capabilities?.restore !== false;
    const available = mediaReady && (preparedExcerpt || (model?.ready ?? Boolean(capabilities?.[mode])));
    const installable = model?.downloadable ?? model?.installable ?? model?.can_install ??
      Boolean(model && !available && ['split', 'scene', 'music', 'drums', 'speakers'].includes(mode));
    const duration = context.end - context.start;
    const limit = Number(model?.max_seconds ?? model?.max_duration_seconds);
    const longEnough = duration >= MINIMUM_SECONDS;
    const withinLimit = !limit || duration <= limit + .001;
    let detail = !available ? model?.message || 'This tool is currently unavailable.' : '';
    if (!mediaReady) detail = 'Install the local media tools in Mymio Setup to use audio processing.';
    else if (!longEnough) detail = 'Select at least 0.3 seconds for audio processing.';
    else if (!withinLimit) detail = `Select ${limit} seconds or less for ${tool.label.toLowerCase()}.`;
    if (detail) panel.append(element('p', detail, {class: 'revoice-audio-readiness', role: 'status'}));
    const active = ACTIVE.has(nativeJob?.status);
    const disabled = !available || active || !longEnough || !withinLimit;
    const controls = group();
    let primary;
    if (mediaReady && installable && !available) {
      primary = action('Download model', current => start(true, current), {primary: true, disabled: active});
      controls.append(primary);
      const megabytes = Number(model?.size_mb ?? model?.size_bytes / 1_000_000);
      if (megabytes > 0 && !/\bMB\b/i.test(detail)) {
        controls.append(element('small', `About ${Math.ceil(megabytes)} MB`, {class: 'hint'}));
      }
    } else {
      primary = action(tool.action, current => start(false, current), {primary: true, disabled});
      controls.append(primary);
      if (mode === 'restore' && available) {
        const hint = element('p', null, {class: 'revoice-audio-readiness', role: 'status', hidden: ''});
        const updateRestore = () => {
          const advancedEffect = restoreOptions.dereverb && capabilities?.dereverb || restoreOptions.detail && capabilities?.detail;
          const hasEffect = restoreOptions.low_cut || restoreOptions.denoise || restoreOptions.level || advancedEffect;
          const problem = !restoreOptions.strength ? 'Raise Strength to process the recording.' :
            !hasEffect ? 'Choose at least one restoration control.' : '';
          hint.hidden = !problem;
          hint.textContent = problem;
          primary.dataset.audioAction = disabled || problem ? 'disabled' : '';
          primary.disabled = busy || disabled || Boolean(problem);
        };
        panel.append(restoreControls(updateRestore), hint);
        updateRestore();
      }
    }
    primary.dataset.audioFocus = 'primary';
    panel.append(controls);
    return panel;
  }

  function reviewControls() {
    const panel = element('div', null, {class: 'revoice-audio-review'});
    const review = result;
    if (!review) return panel;
    const available = review.proposals;
    const canMix = mixer.supported && available.length > 1;
    const outputOptions = available.map(proposal => [proposal.id, proposal.label]);
    if (canMix) outputOptions.unshift([MIX, 'Stem mix']);
    const output = select(outputOptions, review.output);
    output.disabled = outputOptions.length < 2;
    const compare = group();
    compare.classList.add('comparison-switch');
    compare.setAttribute('role', 'group');
    compare.setAttribute('aria-label', 'A/B preview');
    const choiceA = button('A · Original', () => void listen('original'));
    const choiceB = button('B · Processed', () => void listen('processed'));
    choiceA.disabled = !review.original;
    compare.append(choiceA, choiceB);
    const listening = element('p', null, {class: 'hint', role: 'status'});
    const top = element('div', null, {class: 'revoice-audio-compare-top'});
    top.append(field('Processed audio', output), compare);
    const reviewName = TOOLS[review.job.mode]?.label || 'Processed audio';
    const title = element('h3', reviewName, {tabindex: '-1'});
    let side = review.side || (review.original ? 'original' : 'processed');
    let pendingSwitch;
    let unloadedOffset;
    const emptyMix = () => output.value === MIX && !review.chosen.size;
    function updatePreview() {
      choiceA.setAttribute('aria-pressed', String(side === 'original'));
      choiceB.setAttribute('aria-pressed', String(side === 'processed'));
      choiceB.disabled = emptyMix();
      const current = side === 'original' ? 'Original' : output.options[output.selectedIndex]?.text || 'Processed audio';
      listening.textContent = choiceB.disabled ? 'Check a stem to hear the mix.' : `${current} at the current position`;
    }
    async function listen(next, playNow = false) {
      const chosen = available.find(proposal => proposal.id === output.value);
      const mix = next === 'processed' && output.value === MIX;
      const path = next === 'original' ? review.original : (mix ? available[0] : chosen)?.path;
      if (!path) return;
      const {offset, playing} = pendingSwitch || {offset: unloadedOffset ?? (player.currentTime || 0), playing: !player.paused};
      if (mix && emptyMix()) {
        resetPlayer();
        pendingSwitch = undefined;
        unloadedOffset = offset;
        side = review.side = next;
        review.output = output.value;
        fail('');
        updatePreview();
        return;
      }
      const sequence = ++audioSwitch;
      pendingSwitch = {next, offset, playing: playing || playNow};
      pause();
      mixer.clear();
      fail('');
      listening.textContent = 'Aligning preview…';
      try {
        const ready = await Promise.all([prepareMedia(player, path, offset),
          mix ? mixer.load(available, review, offset) : true]);
        if (!ready.every(Boolean) || sequence !== audioSwitch) return;
        unloadedOffset = undefined;
        side = next;
        review.side = side;
        review.output = output.value;
        updatePreview();
        if (playing || playNow) await player.play();
      } catch (error) {
        if (sequence === audioSwitch && dialog.open) {
          mixer.clear();
          fail(error);
          listening.textContent = 'Select an A/B side or choose another stem to try again.';
        }
      } finally {
        if (sequence === audioSwitch) pendingSwitch = undefined;
      }
    }
    output.addEventListener('change', () => {
      review.output = output.value;
      void listen('processed');
    });
    const initial = side === 'original' ? review.original : available.find(proposal => proposal.id === output.value)?.path;
    if (initial && !player.getAttribute('src')) player.src = initial;

    const stems = element('fieldset', null, {class: 'revoice-audio-options revoice-audio-stems'});
    stems.append(element('legend', 'Result stems'));
    const note = element('p', 'Stem mix plays the checked stems. Fader levels carry to the timeline. Mute buttons affect this preview.', {class: 'hint'});
    const controls = group();
    const applyNote = element('p', null, {class: 'hint'});
    const footer = element('footer', null, {class: 'revoice-audio-review-footer'});
    footer.append(applyNote, controls);
    const mixRows = [];
    const showMixer = () => {
      for (const row of mixRows) row.hidden = output.value !== MIX;
      note.hidden = !canMix || output.value !== MIX;
    };
    output.addEventListener('change', showMixer);
    for (const proposal of available) {
      const line = element('div', null, {class: 'revoice-audio-stem'});
      const keep = element('input', null, {type: 'checkbox', 'aria-label': `Keep ${proposal.label}`});
      keep.checked = review.chosen.has(proposal.id);
      keep.addEventListener('change', () => {
        if (keep.checked) review.chosen.add(proposal.id);
        else review.chosen.delete(proposal.id);
        mixer.update();
        if (output.value === MIX && (pendingSwitch?.next || side) === 'processed' &&
            (emptyMix() || unloadedOffset !== undefined)) {
          void listen('processed');
        } else if (!pendingSwitch) {
          updatePreview();
        }
        updateActions();
      });
      const choose = element('label', null, {class: 'revoice-audio-check'});
      choose.append(keep, document.createTextNode(proposal.label));
      const audition = button('Listen', () => {
        output.value = proposal.id;
        showMixer();
        void listen('processed', true);
      });
      audition.setAttribute('aria-label', `Listen to ${proposal.label}`);
      line.append(choose, group(audition, download(proposal.label, proposal.path)));
      if (canMix) {
        const channel = element('div', null, {class: 'revoice-audio-channel'});
        const muted = button('Mute', () => {
          if (review.muted.has(proposal.id)) review.muted.delete(proposal.id);
          else review.muted.add(proposal.id);
          muted.setAttribute('aria-pressed', String(review.muted.has(proposal.id)));
          mixer.update();
        });
        muted.setAttribute('aria-label', `Mute ${proposal.label} in stem mix`);
        muted.setAttribute('aria-pressed', String(review.muted.has(proposal.id)));
        const level = review.levels.get(proposal.id) || 0;
        const fader = element('input', null, {type: 'range', min: '-36', max: '0', step: '1', value: String(level),
          'aria-label': `${proposal.label} level`, 'aria-valuetext': `${level} dB`});
        const levelDisplay = element('output', `${level} dB`);
        fader.addEventListener('input', () => {
          review.levels.set(proposal.id, Number(fader.value));
          levelDisplay.textContent = `${fader.value} dB`;
          fader.setAttribute('aria-valuetext', levelDisplay.textContent);
          mixer.update();
        });
        channel.append(muted, fader, levelDisplay);
        line.append(channel);
        mixRows.push(channel);
      }
      stems.append(line);
    }
    if (review.original) {
      const originalFile = download('Original selection', review.original);
      originalFile.textContent = 'Original WAV';
      compare.append(originalFile);
    }
    function useResults(actionName) {
      return async current => {
        const proposals = available.filter(proposal => review.chosen.has(proposal.id)).map(({path, ...proposal}) =>
          ({...proposal, gain_db: review.levels.get(proposal.id) || 0}));
        await onApply({proposals, selection: {...context}, job: review.job, action: actionName});
        if (current()) close();
      };
    }
    function updateActions() {
      const selected = available.filter(proposal => review.chosen.has(proposal.id));
      const canReplace = context.regionId && selected.length && !context.replaceBlockedReason;
      const restored = review.job.mode === 'restore';
      const actions = [];
      if (canReplace) actions.push(action(restored ? 'Replace selected clip' : 'Use selected stems in timeline',
        useResults(restored ? 'replace' : 'mix'), {primary: true}));
      actions.push(action('Add as reference stems', useResults('add'), {primary: !canReplace, disabled: !selected.length}));
      controls.replaceChildren(...actions);
      applyNote.textContent = !selected.length ? 'Check the stems you want to keep.' :
        canReplace ? (restored ? 'Replacing this clip keeps its timing.' :
          'Using these stems keeps the selected source range muted on the timeline. Reference stems are added muted.') :
          context.replaceBlockedReason || 'Reference stems enter the timeline muted. To replace audio in place, select one clip before opening Audio tools.';
    }
    updateActions();
    updatePreview();
    showMixer();
    panel.append(title, top, player, listening, note, stems);
    const notes = (Array.isArray(review.job.notes) ? review.job.notes : []).filter(note => typeof note === 'string' && note.trim());
    if (notes.length) {
      const details = element('details', null, {class: 'revoice-audio-options'});
      const list = element('ul');
      list.append(...notes.map(note => element('li', note)));
      details.append(element('summary', 'Processing notes'), list);
      panel.append(details);
    }
    panel.append(footer);
    if (side === 'processed' && output.value === MIX) queueMicrotask(() => {
      if (dialog.open && tab === 'review' && result === review) void listen('processed');
    });
    return panel;
  }

  function render() {
    const active = document.activeElement;
    const key = active && content.contains(active) && active.dataset.audioFocus;
    refreshTabs();
    updateNativeStatus();
    content.replaceChildren(tab === 'review' ? reviewControls() : localControls());
    lockControls();
    if (key) focusControl(key);
  }

  function open(selection) {
    if (!selection?.projectId || !Number.isFinite(selection.start) || !Number.isFinite(selection.end) || selection.end <= selection.start) return false;
    if (!dialog.open) opener = document.activeElement;
    opening += 1;
    clearTimeout(poll);
    loading?.abort();
    loading = new AbortController();
    resetPlayer();
    context = {...selection};
    base = timelineUrl(selection.projectId);
    tab = 'local';
    mode = 'restore';
    result = undefined;
    nativeJob = undefined;
    stopping = false;
    busy = false;
    capabilities = models = undefined;
    capabilitiesMessage = '';
    restoreOptions = {profile: 'dialogue', strength: 65, low_cut: true, denoise: true, dereverb: false, detail: false, level: true};
    restoreExpanded = false;
    prefs = checkpoint('audio:' + context.projectId, {privateCopy: false});
    mixDraft = checkpoint('mix:' + context.projectId);
    const setup = prefs.read();
    if (setup && Object.hasOwn(TOOLS, setup.mode)) {
      mode = setup.mode;
      restoreExpanded = setup.restoreExpanded === true;
      const saved = setup.restoreOptions;
      if (PROFILES.some(([key]) => key === saved?.profile)) restoreOptions.profile = saved.profile;
      if (Number.isFinite(saved?.strength)) restoreOptions.strength = Math.max(0, Math.min(100, saved.strength));
      for (const key of ['low_cut', 'denoise', 'dereverb', 'detail', 'level']) {
        if (typeof saved?.[key] === 'boolean') restoreOptions[key] = saved[key];
      }
    }
    selectionLabel.textContent = `${selection.label || 'Selected audio'} · ${formatTime(selection.start)}–${formatTime(selection.end)}`;
    fail('');
    if (!dialog.open) dialog.showModal();
    render();
    heading.focus();
    void refresh({first: true});
    return true;
  }

  return {open, close, pause};
}
