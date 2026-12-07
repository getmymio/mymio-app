export type FaceChannelsV2 = {
  eyes: [number, number];
  brows: [number, number];
  gazeX: number;
  gazeY: number;
  jaw: number;
  mouthWide: number;
  lipPress: number;
  smile: number;
  pucker: number;
  lean: number;
  turn: number;
  nod: number;
  tongue: number;
};

export type FaceExpressionV2 = {
  label: string;
  pose: Partial<FaceChannelsV2>;
  duration?: number;
  sample?: (elapsed: number, duration: number) => Partial<FaceChannelsV2>;
};

type ExpressionGroup = readonly [label: string, expressions: readonly FaceExpressionV2[]];

function laugh(elapsed: number): Partial<FaceChannelsV2> {
  const bounce = .5 + .5 * Math.sin(elapsed / 61);
  return { eyes: [.73 + .15 * bounce, .80 + .12 * bounce], jaw: .49 + .38 * bounce, nod: -.12 + .18 * bounce };
}

const speechShapes = [
  [0, .02, .02, 0, .8],
  [.17, .79, .12, .09, 0],
  [.34, .34, .95, .02, 0],
  [.51, .45, .02, .9, 0],
  [.68, .12, .06, .03, .94],
  [.84, .59, .43, .13, 0],
  [1, .02, 0, 0, .65],
] as const;

function speak(elapsed: number, duration: number): Partial<FaceChannelsV2> {
  const progress = Math.min(1, Math.max(0, elapsed / duration));
  const next = speechShapes.findIndex(([time]) => time >= progress);
  if (next < 1) return { jaw: .02, mouthWide: 0, pucker: 0, lipPress: .8 };
  const from = speechShapes[next - 1], to = speechShapes[next];
  const phase = (progress - from[0]) / (to[0] - from[0]);
  const ease = phase * phase * (3 - 2 * phase);
  const blend = (index: 1 | 2 | 3 | 4) => from[index] + (to[index] - from[index]) * ease;
  return { jaw: blend(1), mouthWide: blend(2), pucker: blend(3), lipPress: blend(4) };
}

function yawn(elapsed: number, duration: number): Partial<FaceChannelsV2> {
  const stretch = Math.sin(Math.PI * elapsed / duration);
  return { eyes: [.48 + .45 * stretch, .53 + .39 * stretch], jaw: .30 + .67 * stretch, nod: -.26 * stretch };
}

function sigh(elapsed: number, duration: number): Partial<FaceChannelsV2> {
  const progress = elapsed / duration;
  const exhale = Math.sin(Math.PI * progress);
  return { jaw: .08 + .38 * exhale, pucker: .45 * (1 - progress), nod: -.16 + .38 * progress };
}

export const faceExpressionGroupsV2: readonly ExpressionGroup[] = [
  ['Bright and playful', [
    { label: 'Joy', pose: { eyes: [.19, .16], brows: [.28, .24], smile: .94, jaw: .28, nod: .08 } },
    { label: 'Big grin', pose: { eyes: [.49, .44], brows: [.10, .14], smile: 1, jaw: .06, lean: .07 } },
    { label: 'Laughing', pose: { eyes: [.88, .92], brows: [.20, .24], smile: 1, jaw: .83, nod: -.10 }, duration: 1750, sample: laugh },
    { label: 'Content', pose: { eyes: [.96, .96], brows: [.12, .10], smile: .60, lean: -.10, nod: .15 } },
    { label: 'Wink left', pose: { eyes: [1, 0], brows: [-.20, .24], smile: .70 }, duration: 940 },
    { label: 'Wink right', pose: { eyes: [0, 1], brows: [.24, -.20], smile: .70 }, duration: 940 },
    { label: 'Tongue out', pose: { eyes: [.27, .82], brows: [.45, -.09], jaw: .55, smile: .48, tongue: 1, lean: -.14 } },
  ]],
  ['Surprise and concern', [
    { label: 'Surprised', pose: { brows: [.85, .80], pucker: .66, jaw: .66, lean: -.08, nod: -.20 }, duration: 1140 },
    { label: 'Shocked', pose: { brows: [1, 1], jaw: 1, pucker: .93, nod: -.43 }, duration: 1180 },
    { label: 'Concerned', pose: { eyes: [.12, .17], brows: [.38, .47], smile: -.78, nod: .16, lean: .12 } },
    { label: 'Worried', pose: { eyes: [.38, .08], brows: [.76, .23], smile: -.52, jaw: .15, turn: -.13, nod: .18 } },
    { label: 'Disappointed', pose: { eyes: [.70, .65], brows: [.19, .13], smile: -.91, nod: .43, lean: -.04 } },
  ]],
  ['Attitude', [
    { label: 'Curious', pose: { brows: [.71, -.13], turn: .23, lean: -.16, pucker: .21, smile: .24 } },
    { label: 'Annoyed', pose: { eyes: [.29, .24], brows: [-.68, -.73], smile: -.64, pucker: .06, nod: .13 } },
    { label: 'Determined', pose: { eyes: [.36, .36], brows: [-.88, -.87], smile: -.24, nod: .24 } },
    { label: 'Skeptical', pose: { eyes: [.07, .55], brows: [.89, -.48], smile: -.34, lean: .12 } },
    { label: 'Side-eye', pose: { eyes: [.58, .18], brows: [-.38, .34], gazeX: .90, turn: -.40, smile: -.36, pucker: .22 } },
    { label: 'Pout', pose: { eyes: [.20, .22], brows: [.30, .37], smile: -.60, pucker: .77, jaw: .14, nod: .24 } },
  ]],
  ['Eyes and brows', [
    { label: 'Glance left', pose: { gazeX: -.95 } },
    { label: 'Glance right', pose: { gazeX: .95 } },
    { label: 'Glance up', pose: { gazeY: -.90 } },
    { label: 'Glance down', pose: { gazeY: .90 } },
    { label: 'Raise left eyebrow', pose: { brows: [1, 0] } },
    { label: 'Raise right eyebrow', pose: { brows: [0, 1] } },
    { label: 'Raise both eyebrows', pose: { brows: [.92, .92] } },
    { label: 'Furrow brows', pose: { brows: [-.86, -.86] } },
  ]],
  ['Mouth and motion', [
    { label: 'Speaking', pose: { jaw: .60, mouthWide: .60, brows: [.12, .18], turn: .10 }, duration: 2250, sample: speak },
    { label: 'Wide vowel', pose: { jaw: .38, mouthWide: 1 } },
    { label: 'Rounded vowel', pose: { jaw: .44, pucker: .91 } },
    { label: 'Press lips together', pose: { jaw: .28, lipPress: 1 } },
    { label: 'Kiss', pose: { eyes: [.63, .57], brows: [.10, .13], jaw: .12, pucker: 1, lean: .09 } },
    { label: 'Yawn', pose: { eyes: [.93, .92], brows: [.39, .41], jaw: .96, pucker: .34, nod: -.26 }, duration: 2250, sample: yawn },
    { label: 'Sigh', pose: { eyes: [.78, .74], brows: [-.08, -.10], jaw: .45, pucker: .37, smile: -.50, nod: .15 }, duration: 1720, sample: sigh },
    { label: 'Sleepy', pose: { eyes: [1, .95], brows: [-.11, -.16], jaw: .08, nod: .34, lean: .15 } },
  ]],
];
