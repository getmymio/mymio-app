import { faceExpressionGroupsV2, type FaceChannelsV2, type FaceExpressionV2 } from './faceExpressionsV2.js';

type PreviewHand = {
  side: 'left' | 'right';
  x: number;
  y: number;
  angle: number;
  thumbRight: boolean;
  openness: number;
  pinch: number;
  fingers: readonly [number, number, number, number, number];
  opacity: number;
};

type Channels = FaceChannelsV2 & {
  hands: readonly PreviewHand[];
};

type Expression = Omit<FaceExpressionV2, 'pose'> & { pose: Partial<Channels> };

const headMovements: readonly Expression[] = [
  { label: 'Turn left', pose: { turn: -.78 } },
  { label: 'Turn right', pose: { turn: .78 } },
  { label: 'Look up', pose: { nod: -.78 } },
  { label: 'Look down', pose: { nod: .78 } },
  { label: 'Nod', pose: { nod: .73 }, duration: 1150 },
  { label: 'Tilt left', pose: { lean: -.34 } },
  { label: 'Tilt right', pose: { lean: .34 } },
];

function previewHand(side: PreviewHand['side'], fingers: PreviewHand['fingers'], pinch = 0): PreviewHand {
  const sign = side === 'left' ? -1 : 1;
  return {
    side, x: sign * .66, y: .61, angle: sign * .20, thumbRight: side === 'left',
    fingers, openness: (fingers[1] + fingers[2] + fingers[3] + fingers[4]) / 4, pinch, opacity: 1,
  };
}

const handGestures: readonly Expression[] = [
  { label: 'Open palms', pose: { hands: [previewHand('left', [.9, 1, 1, 1, .95]), previewHand('right', [.9, 1, 1, 1, .95])] } },
  { label: 'Point', pose: { hands: [previewHand('right', [.26, 1, .12, .10, .10])] } },
  { label: 'Pinch', pose: { hands: [previewHand('right', [.62, .52, .42, .33, .29], .94)] } },
  { label: 'Fist', pose: { hands: [previewHand('left', [.18, .08, .06, .06, .07])] } },
];

const previewGroups: readonly (readonly [string, readonly Expression[]])[] = [
  ...faceExpressionGroupsV2,
  ['Head and neck', headMovements],
  ['Hand gestures', handGestures],
];

type Motion = {
  label: string;
  channel: 'turn' | 'nod' | 'lean' | 'combined';
  duration: number;
  range: number;
};

const headDemos: readonly Motion[] = [
  { label: 'Turn side to side', channel: 'turn', duration: 2200, range: .8 },
  { label: 'Nod up and down', channel: 'nod', duration: 1760, range: .74 },
  { label: 'Tilt side to side', channel: 'lean', duration: 2040, range: .34 },
  { label: 'Combined head motion', channel: 'combined', duration: 2700, range: .8 },
];

interface Bridge {
  getBundledAvatarId(): string | null;
  hasBundledAvatarArt(id: string): boolean;
  paintExpressionPreview(pose: Partial<Channels>, target: HTMLCanvasElement): void;
}

const emoteSize = 28;
// Keep the face and upper shoulders in frame as the head moves.
const emoteCrop = { left: 48, top: 4, size: 192 };

function atIntensity(pose: Partial<Channels>, strength: number): Partial<Channels> {
  const { eyes = [0, 0], brows = [0, 0], hands } = pose;
  return {
    eyes: [eyes[0] * strength, eyes[1] * strength],
    brows: [brows[0] * strength, brows[1] * strength],
    gazeX: (pose.gazeX ?? 0) * strength,
    gazeY: (pose.gazeY ?? 0) * strength,
    jaw: (pose.jaw ?? 0) * strength,
    mouthWide: (pose.mouthWide ?? 0) * strength,
    lipPress: (pose.lipPress ?? 0) * strength,
    smile: (pose.smile ?? 0) * strength,
    pucker: (pose.pucker ?? 0) * strength,
    tongue: (pose.tongue ?? 0) * strength,
    lean: (pose.lean ?? 0) * strength,
    turn: (pose.turn ?? 0) * strength,
    nod: (pose.nod ?? 0) * strength,
    ...(hands ? { hands: hands.map(hand => ({ ...hand, opacity: hand.opacity * strength })) } : {}),
  };
}

const smooth = (progress: number) => progress * progress * (3 - 2 * progress);

function animateHandGesture(hand: PreviewHand, reach: number, amount: number, opacity: number): PreviewHand {
  const relaxed: PreviewHand['fingers'] = [.43, .53, .46, .40, .35];
  const bend = (finger: number) => relaxed[finger] + (hand.fingers[finger] - relaxed[finger]) * amount;
  const fingers: PreviewHand['fingers'] = [bend(0), bend(1), bend(2), bend(3), bend(4)];
  return {
    ...hand,
    y: hand.y + .13 * (1 - reach),
    angle: hand.angle + (hand.side === 'left' ? .32 : -.32) * (1 - reach),
    openness: (fingers[1] + fingers[2] + fingers[3] + fingers[4]) / 4,
    pinch: hand.pinch * amount,
    opacity: hand.opacity * opacity,
    fingers,
  };
}

function poseAt(expression: Expression, strength: number, elapsed: number, duration: number) {
  const envelope = Math.max(0, Math.min(1, elapsed / 220, (duration - elapsed) / 340));
  const ease = smooth(envelope);
  if (expression.pose.hands) {
    // Curl the fingers after the wrist lifts, hold the pose, then relax before lowering.
    const amount = smooth(Math.max(0, Math.min(1, (elapsed - 100) / 280, (duration - elapsed - 125) / 310)));
    return { hands: expression.pose.hands.map(hand => animateHandGesture(hand, ease, amount, ease * strength)) };
  }
  const sample = expression.sample?.(elapsed, duration);
  return atIntensity(sample ? { ...expression.pose, ...sample } : expression.pose, ease * strength);
}

function demoAt(demo: Motion, progress: number, strength: number): Partial<Channels> {
  if (demo.channel === 'combined') {
    const sweep = Math.PI * 2 * progress;
    const motion = strength * smooth(Math.max(0, Math.min(1, progress / .19, (1 - progress) / .19)));
    return { turn: Math.cos(sweep) * demo.range * motion, nod: .78 * Math.sin(sweep) * motion,
      lean: .34 * Math.cos(sweep - .50) * motion };
  }
  // Read each direction before crossing the centre. Return on the same axis.
  const stops = [[0, 0], [.23, -1], [.32, -1], [.68, 1], [.77, 1], [1, 0]] as const;
  const end = stops.findIndex(([time]) => time > progress);
  if (end < 1) return {};
  const [startTime, from] = stops[end - 1];
  const [endTime, to] = stops[end];
  const tween = smooth((progress - startTime) / (endTime - startTime));
  return { [demo.channel]: (from + (to - from) * tween) * demo.range * strength };
}

function installExpressionPreview(bridge: Bridge, avatarTab: HTMLElement) {
  const panel = document.createElement('details');
  panel.className = 'v2-expression-preview';
  panel.innerHTML = `
    <summary>Expression preview</summary>
    <div class="v2-expression-layout">
      <div class="v2-expression-visual">
        <canvas width="288" height="230" role="img" aria-label="Private expression preview"></canvas>
        <figure class="v2-expression-emote" hidden>
          <canvas width="${emoteSize}" height="${emoteSize}" role="img" aria-label="28 by 28 pixel expression preview"></canvas>
          <figcaption class="v2-secondary" aria-hidden="true">28 × 28 px</figcaption>
        </figure>
      </div>
      <div class="v2-expression-controls">
        <label class="field"><span>Expression</span><select></select></label>
        <label class="field">
          <span class="split"><span>Intensity</span><output aria-hidden="true">85%</output></span>
          <input type="range" min="0" max="100" value="85" step="1" aria-label="Intensity">
        </label>
        <div class="v2-actions">
          <button class="button mini primary" type="button">Play expression</button>
          <button class="button mini" type="button" disabled>Reset preview</button>
        </div>
        <fieldset class="v2-head-demo">
          <legend>Head motion</legend>
          <div class="v2-actions" data-head-demos></div>
        </fieldset>
        <p class="v2-secondary">The preview is private. Your stream keeps following its live inputs.</p>
        <p class="v2-secondary" role="status" hidden></p>
      </div>
    </div>`;
  const previousPanel = avatarTab.querySelector('.v2-colour-controls') ?? avatarTab.querySelector('.v2-studio');
  if (previousPanel) previousPanel.after(panel);
  else avatarTab.prepend(panel);
  const [scene, emote] = panel.querySelectorAll('canvas');
  const emotePreview = panel.querySelector<HTMLElement>('.v2-expression-emote')!;
  const emoteBrush = emote.getContext('2d');
  if (emoteBrush) emoteBrush.imageSmoothingQuality = 'high';
  const choice = panel.querySelector('select')!;
  const intensity = panel.querySelector('input')!;
  const amount = panel.querySelector('output')!;
  const [play, reset] = panel.querySelectorAll('button');
  const feedback = panel.querySelector<HTMLParagraphElement>('[role="status"]')!;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const choices = previewGroups.flatMap(([, entries]) => entries);
  const demoControls = panel.querySelector<HTMLElement>('[data-head-demos]')!;
  const selected = () => choices[choice.selectedIndex];
  const strength = () => intensity.valueAsNumber / 100;
  for (const [label, entries] of previewGroups) {
    const group = document.createElement('optgroup');
    group.label = label;
    group.append(...entries.map(expression => new Option(expression.label)));
    choice.append(group);
  }
  let frame = 0;
  let petArtFrame = 0;
  let touched = false;
  let selectedDemo: Motion | undefined;
  let visiblePose: Partial<Channels> = {};

  function status(message: string) {
    feedback.hidden = !message;
    feedback.textContent = message;
  }

  function halt() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    play.textContent = 'Play expression';
  }

  function paint(pose: Partial<Channels>) {
    visiblePose = pose;
    bridge.paintExpressionPreview(pose, scene);
    const id = bridge.getBundledAvatarId();
    emotePreview.hidden = !emoteBrush || (id !== 'CARTOON_EMOTE' && id !== 'BASIL') || !bridge.hasBundledAvatarArt(id);
    if (!emoteBrush || emotePreview.hidden) return;
    const { left, top, size } = emoteCrop;
    emoteBrush.clearRect(0, 0, emoteSize, emoteSize);
    emoteBrush.drawImage(scene, left, top, size, size, 0, 0, emoteSize, emoteSize);
  }

  function renderStill() {
    if (!panel.open || avatarTab.hidden) return;
    if (frame) {
      paint(visiblePose);
    } else if (selectedDemo) {
      paint(selectedDemo.channel === 'combined' ? demoAt(selectedDemo, .17, strength())
        : { [selectedDemo.channel]: -selectedDemo.range * strength() });
    } else {
      paint(touched ? atIntensity(selected().pose, strength()) : {});
    }
  }

  function showExpression() {
    halt();
    selectedDemo = undefined;
    status('');
    touched = true;
    reset.disabled = false;
    renderStill();
  }

  function clear() {
    halt();
    touched = false;
    selectedDemo = undefined;
    reset.disabled = true;
    status('');
    renderStill();
  }

  function animate(message: string, duration: number, pose: (elapsed: number) => Partial<Channels>) {
    halt();
    touched = true;
    reset.disabled = false;
    const start = performance.now();
    status(message);
    play.textContent = 'Stop preview';
    let previous = -Infinity;
    const tick = (now: number) => {
      if (!panel.open || avatarTab.hidden || document.hidden) { clear(); return; }
      const elapsed = now - start;
      if (elapsed >= duration) {
        clear();
      } else {
        if (now - previous >= 30) {
          paint(pose(elapsed));
          previous = now;
        }
        frame = requestAnimationFrame(tick);
      }
    };
    frame = requestAnimationFrame(tick);
  }

  function demoButton(label: string, action: () => void) {
    const button = document.createElement('button');
    button.className = 'button mini';
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', action);
    demoControls.append(button);
  }

  for (const demo of headDemos) {
    demoButton(demo.label, () => {
      const from = visiblePose;
      halt();
      selectedDemo = demo;
      reset.disabled = false;
      if (reduced.matches) {
        status(demo.label + ' shown as a still preview.');
        renderStill();
        return;
      }
      // Finish the current pose first when switching between demos.
      const transition = 170;
      const level = strength();
      animate('Playing ' + demo.label.toLowerCase() + '.', demo.duration + transition, elapsed =>
        elapsed < transition
          ? atIntensity(from, 1 - smooth(elapsed / transition))
          : demoAt(demo, (elapsed - transition) / demo.duration, level));
    });
  }
  demoButton('Center head', () => {
    selectedDemo = undefined;
    if (reduced.matches) { clear(); return; }
    const from = visiblePose;
    const duration = 250;
    animate('Centering the head.', duration, elapsed => atIntensity(from, 1 - smooth(elapsed / duration)));
  });

  play.addEventListener('click', () => {
    if (frame) { clear(); return; }
    selectedDemo = undefined;
    const expression = selected();
    const level = strength();
    touched = true;
    reset.disabled = false;
    if (reduced.matches) {
      status(expression.label + ' shown as a still preview.');
      renderStill();
      return;
    }
    const duration = expression.duration ?? 1360;
    animate('Playing ' + expression.label.toLowerCase() + '.', duration, elapsed => poseAt(expression, level, elapsed, duration));
  });
  reset.addEventListener('click', clear);
  choice.addEventListener('change', showExpression);
  intensity.addEventListener('input', () => {
    amount.textContent = intensity.value + '%';
    if (selectedDemo) {
      halt();
      renderStill();
      status(selectedDemo.label + ' shown as a still preview.');
      return;
    }
    showExpression();
  });
  panel.addEventListener('toggle', () => {
    if (panel.open) renderStill();
    else clear();
  });
  window.addEventListener('facecast-v2-avatar-selected', clear);
  window.addEventListener('facecast-v2-rig-ready', renderStill);
  window.addEventListener('facecast-v2-preview-hands', () => {
    panel.open = true;
    choice.value = handGestures[0].label;
    showExpression();
    choice.focus();
  });
  window.addEventListener('facecast-v2-eye-fit', renderStill);
  window.addEventListener('facecast-v2-effect-style', renderStill);
  window.addEventListener('facecast-v2-colour', renderStill);
  window.addEventListener('facecast-v2-pet-art-ready', () => {
    if (!panel.open || avatarTab.hidden || frame || petArtFrame) return;
    petArtFrame = requestAnimationFrame(() => {
      petArtFrame = 0;
      if (!frame) renderStill();
    });
  });
  reduced.addEventListener('change', () => { if (reduced.matches && frame) clear(); });
  window.addEventListener('pagehide', () => {
    halt();
    if (petArtFrame) cancelAnimationFrame(petArtFrame);
    petArtFrame = 0;
  });
}

const bridge = (window as Window & { MymioFacecastV2?: Bridge }).MymioFacecastV2;
const avatarTab = document.getElementById('avatar');
if (bridge && avatarTab && !new URLSearchParams(location.search).has('view')) installExpressionPreview(bridge, avatarTab);
